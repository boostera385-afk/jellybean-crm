-- AI mature: use numbers CS already confirmed, and send queued old leads.
--
-- 1. Confirmed numbers. When a customer replied on a number, or CS recorded a
--    real answer on it, the number is right: a new lead of the same person (same
--    name and place) is forwarded on it with no line check, even when the lookup
--    match is only Possible or Weak, and also when the CRM filled the number in
--    from an earlier lead. "Converted" alone is not proof: most of those leads
--    have no reply recorded. A number CS ever marked bad is never sent.
-- 2. Old leads (backlog). An admin can queue leads the team closed as "Number
--    not found" although a good number is known. The bot sends them with the same
--    checks. They carry source = 'backlog' and stay out of the trial's limit and
--    its comparison. This migration queues nothing.
-- 3. A number the line check calls VoIP is no longer Ready.
-- 4. "Assign N to me" leaves leads whose lookup is still running, for up to 30
--    minutes.
--
-- Deploy the ai-mature-bot Edge Function BEFORE applying this file: the older
-- version would record leads with a filled-in number as "no match".

-- 1. Live trial or queued old lead ------------------------------------------------
ALTER TABLE public.ai_mature_decisions
  ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'live';
ALTER TABLE public.ai_mature_decisions
  DROP CONSTRAINT IF EXISTS ai_mature_decisions_source_check,
  ADD CONSTRAINT ai_mature_decisions_source_check CHECK (source IN ('live', 'backlog'));
COMMENT ON COLUMN public.ai_mature_decisions.source IS
  'live = part of the trial; backlog = an old lead an admin queued (outside the limit and the comparison).';

CREATE TABLE IF NOT EXISTS public.ai_mature_backlog (
  raw_lead_cache_id uuid PRIMARY KEY
    REFERENCES public.raw_lead_cache(id) ON DELETE CASCADE,
  kind text NOT NULL
    CONSTRAINT ai_mature_backlog_kind_check CHECK (kind IN ('confirmed', 'strong')),
  queued_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE public.ai_mature_backlog IS
  'Old "Number not found" leads queued for the AI mature bot (ai_mature_queue_backlog).';
ALTER TABLE public.ai_mature_backlog ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.ai_mature_backlog FROM anon, authenticated;
GRANT ALL ON TABLE public.ai_mature_backlog TO service_role;

-- 2. The number CS history confirms for a lead, or NULL ----------------------------
-- Looks at the number on the lead, or else at every number its lookup found.
CREATE OR REPLACE FUNCTION private.ai_mature_trusted_phone(p_raw_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH r AS (
    SELECT rc.id, rc.phone,
           private.raw_lead_name_key(rc.data ->> 'Account Name') AS name_key,
           ARRAY[
             private.raw_lead_place_key(split_part(rc.data ->> 'Sub Area / Neighborhood', ',', 1)),
             private.raw_lead_place_key(split_part(rc.data ->> 'Account Area', ',', 1)),
             private.raw_lead_place_key(split_part(rc.data ->> 'Poster City', ',', 1))
           ] AS places
      FROM public.raw_lead_cache rc
     WHERE rc.id = p_raw_id
  ), numbers AS (
    SELECT private.us_phone_digits(r.phone) AS d FROM r WHERE coalesce(btrim(r.phone), '') <> ''
    UNION
    SELECT ph ->> 'digits'
      FROM r
      JOIN public.lead_enrichments e
        ON e.raw_lead_cache_id = r.id AND e.status = 'completed'
     CROSS JOIN LATERAL jsonb_array_elements(
             CASE WHEN jsonb_typeof(e.candidates) = 'array' THEN e.candidates ELSE '[]'::jsonb END) AS c
     CROSS JOIN LATERAL jsonb_array_elements(
             CASE WHEN jsonb_typeof(c -> 'phones') = 'array' THEN c -> 'phones' ELSE '[]'::jsonb END) AS ph
     WHERE coalesce(btrim(r.phone), '') = ''
  ), history AS (
    SELECT n.d, q.customer_name, q.sub_area, q.main_area, q.cs_status::text AS s,
           q.quo_first_reply_at, q.updated_at
      FROM numbers n
      JOIN public.qualified_leads q ON public.lead_ai_phone(q.customer_number) = '+1' || n.d
    UNION ALL
    SELECT n.d, q.customer_name, q.sub_area, q.main_area, q.cs_status::text,
           NULL::timestamptz, q.updated_at
      FROM numbers n
      JOIN public.qualified_leads q ON public.lead_ai_phone(q.customer_number_2) = '+1' || n.d
  ), judged AS (
    SELECT h.d, h.updated_at,
           private.cs_status_bad_number(h.s) AS bad,
           (h.quo_first_reply_at IS NOT NULL
            OR (private.cs_status_reached(h.s) AND h.s <> 'converted'))
           AND h.updated_at > now() - interval '365 days'
           AND private.raw_lead_name_key(h.customer_name) = r.name_key
           AND (private.raw_lead_place_key(split_part(h.sub_area, ',', 1)) = ANY (r.places)
                OR private.raw_lead_place_key(split_part(h.main_area, ',', 1)) = ANY (r.places))
             AS confirmed
      FROM history h CROSS JOIN r
  )
  SELECT j.d
    FROM judged j
   GROUP BY j.d
  HAVING bool_or(j.confirmed) AND NOT bool_or(coalesce(j.bad, false))
   ORDER BY max(j.updated_at) FILTER (WHERE j.confirmed) DESC, j.d
   LIMIT 1;
$$;

REVOKE ALL ON FUNCTION private.ai_mature_trusted_phone(uuid) FROM PUBLIC, anon, authenticated;

-- 3. Leads the bot may look at ------------------------------------------------------
-- New: trusted_phone, known_phone (filled in from an earlier lead) and source.
DROP FUNCTION IF EXISTS public.ai_mature_candidates(integer);
CREATE FUNCTION public.ai_mature_candidates(p_limit integer)
RETURNS TABLE (
  raw_lead_cache_id uuid,
  account_name text,
  post_text text,
  lead_link text,
  account_area text,
  neighborhood text,
  poster_city text,
  canonical_post_id text,
  canonical_lead_link text,
  lookup_status text,
  best_match text,
  best_phone text,
  line_check jsonb,
  people_found integer,
  known_phone text,
  trusted_phone text,
  source text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_settings jsonb := private.ai_mature_settings();
  v_started timestamptz;
  v_live boolean;
BEGIN
  IF coalesce((v_settings ->> 'enabled')::boolean, false) IS NOT TRUE
     OR v_settings ->> 'userId' IS NULL
     OR v_settings ->> 'startedAt' IS NULL THEN
    RETURN;
  END IF;
  v_started := (v_settings ->> 'startedAt')::timestamptz;
  v_live := (SELECT count(*) FROM public.ai_mature_decisions d
              WHERE d.decision = 'forwarded' AND d.source = 'live')
            < coalesce((v_settings ->> 'limit')::integer, 100);

  RETURN QUERY
  WITH picked AS (
    -- Unworked leads whose lookup finished since the bot was first turned on.
    SELECT r.id AS rid, 'live'::text AS src, 1 AS grp, e.enriched_at AS at
      FROM public.lead_enrichments e
      JOIN public.raw_lead_cache r ON r.id = e.raw_lead_cache_id
     WHERE v_live
       AND e.status IN ('completed', 'not_found')
       AND e.enriched_at >= v_started
       AND r.lead = 'yes'
       AND r.category IS NULL
       AND r.assigned_to IS NULL
       AND r.assigned_myself_at IS NULL
       AND coalesce(r.duplicate_detected, false) = false
       AND coalesce(btrim(r.phone), '') = ''
    UNION ALL
    -- Unworked leads the CRM gave a number from an earlier lead (never looked up).
    SELECT r.id, 'live', 1, r.created_at
      FROM public.raw_lead_cache r
     WHERE v_live
       AND r.created_at >= v_started
       AND r.lead = 'yes'
       AND r.category IS NULL
       AND r.assigned_to IS NULL
       AND r.assigned_myself_at IS NULL
       AND coalesce(r.duplicate_detected, false) = false
       AND coalesce(btrim(r.phone), '') <> ''
       AND r.data ->> 'Phone Source' = 'Earlier lead, same name and place'
    UNION ALL
    -- Old leads an admin queued, after the live ones.
    SELECT r.id, 'backlog', 2, b.queued_at
      FROM public.ai_mature_backlog b
      JOIN public.raw_lead_cache r ON r.id = b.raw_lead_cache_id
     WHERE r.lead = 'yes' AND r.category = 'not_found'
  ), batch AS (
    SELECT p.* FROM picked p
     WHERE NOT EXISTS (
       SELECT 1 FROM public.ai_mature_decisions d WHERE d.raw_lead_cache_id = p.rid)
     ORDER BY p.grp, p.at, p.rid
     LIMIT least(greatest(coalesce(p_limit, 0), 0), 50)
  )
  SELECT r.id,
         r.data ->> 'Account Name',
         r.data ->> 'Post Text',
         coalesce(r.data ->> 'Lead Link', r.lead_link),
         r.data ->> 'Account Area',
         r.data ->> 'Sub Area / Neighborhood',
         r.data ->> 'Poster City',
         r.canonical_post_id,
         r.canonical_lead_link,
         e.status,
         e.best_match,
         e.best_phone,
         e.line_check,
         e.people_found,
         nullif(btrim(r.phone), ''),
         private.ai_mature_trusted_phone(r.id),
         b.src
    FROM batch b
    JOIN public.raw_lead_cache r ON r.id = b.rid
    LEFT JOIN public.lead_enrichments e ON e.raw_lead_cache_id = r.id
   ORDER BY b.grp, b.at, b.rid;
END;
$$;

REVOKE ALL ON FUNCTION public.ai_mature_candidates(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ai_mature_candidates(integer) TO service_role;

-- 4. Queue old leads ------------------------------------------------------------------
-- p_kind 'confirmed': "Number not found" leads since 1 Dec 2026 with a number CS
-- history confirms. p_kind 'strong': the ones with a Ready lookup number that was
-- never in CS and no other number saved. Dry run by default: only counts.
CREATE OR REPLACE FUNCTION public.ai_mature_queue_backlog(
  p_kind text,
  p_limit integer,
  p_dry_run boolean DEFAULT true
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_ids uuid[];
  v_queued integer := 0;
BEGIN
  IF p_kind IS NULL OR p_kind NOT IN ('confirmed', 'strong') THEN
    RAISE EXCEPTION 'p_kind must be confirmed or strong' USING ERRCODE = '22023';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100 THEN
    RAISE EXCEPTION 'p_limit must be between 1 and 100' USING ERRCODE = '22023';
  END IF;

  SELECT coalesce(array_agg(r.id ORDER BY r.created_at DESC, r.id), '{}'::uuid[]) INTO v_ids
    FROM public.raw_lead_cache r
    LEFT JOIN public.lead_enrichments e ON e.raw_lead_cache_id = r.id
   WHERE r.lead = 'yes'
     AND r.category = 'not_found'
     AND r.created_at >= '2026-12-01'
     AND coalesce(r.duplicate_detected, false) = false
     AND NOT EXISTS (SELECT 1 FROM public.ai_mature_decisions d WHERE d.raw_lead_cache_id = r.id)
     AND NOT EXISTS (SELECT 1 FROM public.ai_mature_backlog b WHERE b.raw_lead_cache_id = r.id)
     AND NOT EXISTS (SELECT 1 FROM public.qualified_leads q WHERE q.raw_lead_cache_id = r.id)
     AND CASE p_kind
           WHEN 'confirmed' THEN
             (coalesce(btrim(r.phone), '') <> '' OR e.status = 'completed')
             AND private.ai_mature_trusted_phone(r.id) IS NOT NULL
           ELSE
             e.ready IS TRUE
             AND coalesce(btrim(r.phone), '') = ''
             AND NOT EXISTS (
               SELECT 1 FROM public.qualified_leads q
                WHERE public.lead_ai_phone(q.customer_number) = '+1' || e.best_phone
                   OR public.lead_ai_phone(q.customer_number_2) = '+1' || e.best_phone)
         END;

  IF p_dry_run IS FALSE THEN
    INSERT INTO public.ai_mature_backlog (raw_lead_cache_id, kind)
    SELECT x.id, p_kind FROM unnest(v_ids[1:p_limit]) AS x(id)
    ON CONFLICT (raw_lead_cache_id) DO NOTHING;
    GET DIAGNOSTICS v_queued = ROW_COUNT;
  END IF;

  RETURN jsonb_build_object('kind', p_kind, 'eligible', cardinality(v_ids), 'queued', v_queued);
END;
$$;

REVOKE ALL ON FUNCTION public.ai_mature_queue_backlog(text, integer, boolean)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ai_mature_queue_backlog(text, integer, boolean) TO service_role;

-- 5. Record and forward know old leads and confirmed numbers ----------------------------
CREATE OR REPLACE FUNCTION public.ai_mature_record(p_raw_id uuid, p_reason text, p_snapshot jsonb)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_n integer;
BEGIN
  INSERT INTO public.ai_mature_decisions (
    raw_lead_cache_id, source, decision, reason, best_match, best_phone, line_status, people_found)
  VALUES (
    p_raw_id,
    CASE WHEN EXISTS (SELECT 1 FROM public.ai_mature_backlog b WHERE b.raw_lead_cache_id = p_raw_id)
         THEN 'backlog' ELSE 'live' END,
    'human_review', coalesce(nullif(btrim(p_reason), ''), 'other'),
    p_snapshot ->> 'bestMatch', p_snapshot ->> 'bestPhone', p_snapshot ->> 'lineStatus',
    (p_snapshot ->> 'peopleFound')::integer)
  ON CONFLICT (raw_lead_cache_id) DO NOTHING;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n > 0;
END;
$$;

CREATE OR REPLACE FUNCTION public.ai_mature_forward(
  p_raw_id uuid,
  p_phone text,
  p_service text,
  p_context text,
  p_snapshot jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_settings jsonb;
  v_bot uuid;
  v_limit integer;
  v_done integer;
  v_raw public.raw_lead_cache%ROWTYPE;
  v_digits text;
  v_phone text;
  v_area text;
  v_name text;
  v_bot_name text;
  v_service text := nullif(btrim(coalesce(p_service, '')), '');
  v_context text := nullif(btrim(coalesce(p_context, '')), '');
  v_qid uuid;
  v_reason text;
  v_backlog boolean;
  v_trusted text;
BEGIN
  -- One forward at a time, so the limit can't be passed by two runs at once.
  PERFORM pg_advisory_xact_lock(hashtext('ai_mature_forward'));

  v_settings := private.ai_mature_settings();
  IF coalesce((v_settings ->> 'enabled')::boolean, false) IS NOT TRUE
     OR v_settings ->> 'userId' IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'off');
  END IF;
  v_bot := (v_settings ->> 'userId')::uuid;
  v_limit := coalesce((v_settings ->> 'limit')::integer, 100);

  SELECT count(*) INTO v_done
    FROM public.ai_mature_decisions WHERE decision = 'forwarded' AND source = 'live';
  v_backlog := EXISTS (
    SELECT 1 FROM public.ai_mature_backlog b WHERE b.raw_lead_cache_id = p_raw_id);
  -- Old leads an admin queued are outside the trial and its limit.
  IF NOT v_backlog AND v_done >= v_limit THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'limit_reached');
  END IF;

  SELECT * INTO v_raw FROM public.raw_lead_cache WHERE id = p_raw_id FOR UPDATE;
  IF NOT FOUND OR v_raw.lead IS DISTINCT FROM 'yes' THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'taken');
  END IF;
  v_digits := private.us_phone_digits(p_phone);
  v_trusted := private.ai_mature_trusted_phone(p_raw_id);
  IF (v_backlog AND v_raw.category IS DISTINCT FROM 'not_found')
     OR (NOT v_backlog AND (v_raw.category IS NOT NULL
                            OR v_raw.assigned_to IS NOT NULL
                            OR v_raw.assigned_myself_at IS NOT NULL))
     -- A number already on the lead is only used when CS history confirms it.
     OR (coalesce(btrim(v_raw.phone), '') <> '' AND v_trusted IS DISTINCT FROM v_digits) THEN
    -- The team took it first: not the bot's lead, nothing recorded.
    RETURN jsonb_build_object('ok', false, 'reason', 'taken');
  END IF;
  IF EXISTS (SELECT 1 FROM public.ai_mature_decisions d WHERE d.raw_lead_cache_id = p_raw_id) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'already_decided');
  END IF;

  v_name := nullif(btrim(coalesce(v_raw.data ->> 'Account Name', '')), '');
  v_area := coalesce(
    nullif(btrim(coalesce(v_raw.data ->> 'Account Area', '')), ''),
    nullif(btrim(coalesce(v_raw.data ->> 'Sub Area / Neighborhood', '')), ''));

  IF v_digits IS NULL THEN
    v_reason := 'bad_number';
  ELSIF v_name IS NULL THEN
    v_reason := 'no_name';
  ELSIF v_service IS NULL OR v_context IS NULL THEN
    v_reason := 'no_service';
  ELSIF v_area IS NULL THEN
    v_reason := 'no_area';
  ELSIF EXISTS (
    SELECT 1 FROM public.qualified_leads q
     WHERE (public.lead_ai_phone(q.customer_number) = '+1' || v_digits
            OR public.lead_ai_phone(q.customer_number_2) = '+1' || v_digits)
       AND private.cs_status_bad_number(q.cs_status::text)) THEN
    v_reason := 'number_marked_bad';
  ELSIF EXISTS (
    SELECT 1 FROM public.qualified_leads q
     WHERE (public.lead_ai_phone(q.customer_number) = '+1' || v_digits
            OR public.lead_ai_phone(q.customer_number_2) = '+1' || v_digits)
       AND q.created_at > now() - interval '48 hours') THEN
    -- The Forward dialog warns a person about this; the bot leaves it to them.
    v_reason := 'number_forwarded_recently';
  ELSIF v_raw.canonical_post_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.qualified_leads q
     WHERE q.canonical_post_id = v_raw.canonical_post_id) THEN
    v_reason := 'post_already_forwarded';
  END IF;

  IF v_reason IS NOT NULL THEN
    INSERT INTO public.ai_mature_decisions (
      raw_lead_cache_id, source, decision, reason, best_match, best_phone, line_status, people_found)
    VALUES (
      p_raw_id, CASE WHEN v_backlog THEN 'backlog' ELSE 'live' END, 'human_review', v_reason,
      p_snapshot ->> 'bestMatch', coalesce(v_digits, p_snapshot ->> 'bestPhone'),
      p_snapshot ->> 'lineStatus', (p_snapshot ->> 'peopleFound')::integer);
    RETURN jsonb_build_object('ok', false, 'reason', v_reason);
  END IF;

  v_phone := '(' || substr(v_digits, 1, 3) || ') ' || substr(v_digits, 4, 3) || '-'
             || substr(v_digits, 7, 4);
  SELECT p.full_name INTO v_bot_name FROM public.profiles p WHERE p.user_id = v_bot;

  INSERT INTO public.qualified_leads (
    customer_name, customer_number, extra_numbers, post_text, context, service, pass_it_to,
    reference, sub_area, main_area, original_lead_link, canonical_post_id, canonical_lead_link,
    raw_lead_cache_id, assigned_by, created_by, cs_status, is_landline, is_important,
    pinned_important, submitted_by_role, lookup_match)
  VALUES (
    v_name, v_phone, '{}'::text[], coalesce(v_raw.data ->> 'Post Text', ''), v_context,
    v_service, v_service, 'ND', v_area, v_area,
    nullif(coalesce(v_raw.data ->> 'Lead Link', v_raw.lead_link), ''),
    v_raw.canonical_post_id, v_raw.canonical_lead_link,
    p_raw_id, v_bot, v_bot, 'new', false, false, false, 'maturing',
    p_snapshot ->> 'bestMatch')
  RETURNING id INTO v_qid;

  UPDATE public.raw_lead_cache
     SET category = 'forwarded',
         categorized_by = v_bot,
         categorized_at = now(),
         assigned_to = v_bot,
         assigned_myself_at = now()
   WHERE id = p_raw_id;

  INSERT INTO public.activity_logs (actor_id, actor_name, actor_role, action, entity_type, entity_id, metadata)
  VALUES
    (v_bot, v_bot_name, 'maturing', 'raw.forwarded_to_cs', 'qualified_lead', v_qid,
     jsonb_build_object('customer_name', v_name, 'customer_number', v_phone,
                        'area', v_area, 'reference', 'ND', 'ai_mature', true)),
    (v_bot, v_bot_name, 'maturing', 'raw.category.forwarded', 'raw_lead_cache', p_raw_id,
     jsonb_build_object('row_key', v_raw.row_key, 'category', 'forwarded', 'ai_mature', true)
       -- An old lead was closed by a person: keep who and how.
       || CASE WHEN v_backlog THEN jsonb_build_object(
            'backlog', true, 'previous_category', v_raw.category,
            'previous_categorized_by', v_raw.categorized_by,
            'previous_categorized_at', v_raw.categorized_at,
            'previous_assigned_to', v_raw.assigned_to)
          ELSE '{}'::jsonb END);

  INSERT INTO public.ai_mature_decisions (
    raw_lead_cache_id, source, decision, reason, best_match, best_phone, line_status, people_found,
    service, context, qualified_lead_id)
  VALUES (
    p_raw_id, CASE WHEN v_backlog THEN 'backlog' ELSE 'live' END, 'forwarded',
    CASE WHEN v_trusted = v_digits THEN 'confirmed_number' ELSE 'strong_match' END, p_snapshot ->> 'bestMatch', v_digits,
    p_snapshot ->> 'lineStatus', (p_snapshot ->> 'peopleFound')::integer,
    v_service, v_context, v_qid);

  RETURN jsonb_build_object('ok', true, 'qualifiedLeadId', v_qid, 'customerNumber', v_phone,
                            'customerName', v_name, 'area', v_area, 'forwarded', v_done + CASE WHEN v_backlog THEN 0 ELSE 1 END,
                            'limit', v_limit, 'botName', v_bot_name);
END;
$$;

-- 6. Settings card and report: the trial counts live leads only --------------------------
CREATE OR REPLACE FUNCTION public.ai_mature_bot_status()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_settings jsonb := private.ai_mature_settings();
BEGIN
  IF NOT (public.current_user_has_role_text('admin')
          OR public.current_user_has_role_text('sub_admin')) THEN
    RAISE EXCEPTION 'Not authorized' USING ERRCODE = '42501';
  END IF;

  RETURN jsonb_build_object(
    'enabled', coalesce((v_settings ->> 'enabled')::boolean, false),
    'limit', coalesce((v_settings ->> 'limit')::integer, 100),
    'startedAt', v_settings ->> 'startedAt',
    'botFound', v_settings ->> 'userId' IS NOT NULL,
    'botName', (SELECT p.full_name FROM public.profiles p
                 WHERE p.user_id = (v_settings ->> 'userId')::uuid),
    'forwarded', (SELECT count(*) FROM public.ai_mature_decisions WHERE decision = 'forwarded' AND source = 'live'),
    'leftForTeam', (SELECT count(*) FROM public.ai_mature_decisions WHERE decision = 'human_review' AND source = 'live'),
    'backlogForwarded', (SELECT count(*) FROM public.ai_mature_decisions
                          WHERE decision = 'forwarded' AND source = 'backlog'),
    'backlogWaiting', (SELECT count(*) FROM public.ai_mature_backlog b
                        WHERE NOT EXISTS (SELECT 1 FROM public.ai_mature_decisions d
                                           WHERE d.raw_lead_cache_id = b.raw_lead_cache_id)),
    'lastDecisionAt', (SELECT max(decided_at) FROM public.ai_mature_decisions),
    'updatedAt', (SELECT s.updated_at FROM public.shared_state s WHERE s.key = 'ai_mature_bot'));
END;
$$;

CREATE OR REPLACE FUNCTION public.report_ai_mature_comparison(
  p_from timestamptz DEFAULT NULL,
  p_to timestamptz DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_settings jsonb := private.ai_mature_settings();
  v_bot uuid := (v_settings ->> 'userId')::uuid;
  v_from timestamptz := coalesce(p_from, (v_settings ->> 'startedAt')::timestamptz, '-infinity');
  v_to timestamptz := coalesce(p_to, 'infinity');
BEGIN
  IF NOT (public.current_user_has_role_text('admin')
          OR public.current_user_has_role_text('sub_admin')) THEN
    RAISE EXCEPTION 'Not authorized' USING ERRCODE = '42501';
  END IF;

  RETURN jsonb_build_object(
    'from', v_from,
    'to', v_to,
    'botName', (SELECT p.full_name FROM public.profiles p WHERE p.user_id = v_bot),
    -- Leads the bot forwarded.
    'bot', private.ai_mature_outcomes(ARRAY(
      SELECT d.qualified_lead_id FROM public.ai_mature_decisions d
       WHERE d.decision = 'forwarded' AND d.source = 'live' AND d.qualified_lead_id IS NOT NULL
         AND d.decided_at >= v_from AND d.decided_at < v_to)),
    -- Old leads an admin queued: shown apart, never part of the comparison.
    'backlog', private.ai_mature_outcomes(ARRAY(
      SELECT d.qualified_lead_id FROM public.ai_mature_decisions d
       WHERE d.decision = 'forwarded' AND d.source = 'backlog' AND d.qualified_lead_id IS NOT NULL
         AND d.decided_at >= v_from AND d.decided_at < v_to)),
    -- Everything the team forwarded from Raw Leads in the same period.
    'team', private.ai_mature_outcomes(ARRAY(
      SELECT q.id FROM public.qualified_leads q
       WHERE q.raw_lead_cache_id IS NOT NULL
         AND q.created_by IS DISTINCT FROM v_bot
         AND q.created_at >= v_from AND q.created_at < v_to)),
    -- The fair match: team forwards of a Strong looked-up number.
    'teamStrong', private.ai_mature_outcomes(ARRAY(
      SELECT q.id FROM public.qualified_leads q
       WHERE q.raw_lead_cache_id IS NOT NULL
         AND q.created_by IS DISTINCT FROM v_bot
         AND q.number_source = 'auto_lookup'
         AND q.lookup_match = 'Strong'
         AND q.created_at >= v_from AND q.created_at < v_to)),
    -- Leads the bot left for the team, and what the team did with them.
    'leftForTeam', jsonb_build_object(
      'total', (SELECT count(*) FROM public.ai_mature_decisions d
                 WHERE d.decision = 'human_review' AND d.source = 'live'
                   AND d.decided_at >= v_from AND d.decided_at < v_to),
      'byReason', coalesce((
        SELECT jsonb_object_agg(x.reason, x.n) FROM (
          SELECT d.reason, count(*) AS n FROM public.ai_mature_decisions d
           WHERE d.decision = 'human_review' AND d.source = 'live'
             AND d.decided_at >= v_from AND d.decided_at < v_to
           GROUP BY d.reason) x), '{}'::jsonb),
      'teamResult', coalesce((
        SELECT jsonb_object_agg(x.k, x.n) FROM (
          SELECT coalesce(r.category, 'open') AS k, count(*) AS n
            FROM public.ai_mature_decisions d
            JOIN public.raw_lead_cache r ON r.id = d.raw_lead_cache_id
           WHERE d.decision = 'human_review' AND d.source = 'live'
             AND d.decided_at >= v_from AND d.decided_at < v_to
           GROUP BY 1) x), '{}'::jsonb),
      'outcomes', private.ai_mature_outcomes(ARRAY(
        SELECT q.id FROM public.ai_mature_decisions d
          JOIN public.qualified_leads q ON q.raw_lead_cache_id = d.raw_lead_cache_id
         WHERE d.decision = 'human_review' AND d.source = 'live'
           AND d.decided_at >= v_from AND d.decided_at < v_to))));
END;
$$;

-- 7. "Assign N to me" leaves leads whose lookup is still running --------------------------
CREATE OR REPLACE FUNCTION public.assign_raw_leads_to_me(p_limit integer)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _uid uuid := auth.uid();
  _n   integer;
  _lookup_on boolean := coalesce((
    SELECT s.value ->> 'autoEnabled' = 'true' FROM public.shared_state s
     WHERE s.key = 'lead_enrichment_settings'), false);
BEGIN
  IF _uid IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  IF NOT (
    public.current_user_has_role_text('admin')
    OR public.current_user_has_role_text('sub_admin')
    OR public.current_user_has_role_text('scraping')
    OR public.current_user_has_role_text('maturing')
    OR public.current_user_has_role_text('acc_handler')
  ) THEN
    RAISE EXCEPTION 'Not authorized';
  END IF;

  IF p_limit IS NULL OR p_limit < 1 THEN
    RETURN 0;
  END IF;
  p_limit := least(p_limit, 100);

  -- A lead that already has a number takes seconds to check, so it goes
  -- first, then leads whose automatic lookup is Ready (Strong + active or
  -- verified number). Names with only a last initial go last.
  WITH picked AS (
    SELECT id
    FROM public.raw_lead_cache rc
    WHERE lead = 'yes'
      AND category IS NULL
      AND assigned_to IS NULL
      AND assigned_myself_at IS NULL
      -- A lead whose automatic lookup is about to finish is left alone, for 30
      -- minutes at most, so a stuck lookup can't hold it.
      AND NOT (
        _lookup_on
        AND coalesce(btrim(phone), '') = ''
        AND EXISTS (
          SELECT 1 FROM public.lead_enrichments w
           WHERE w.raw_lead_cache_id = rc.id
             AND w.status IN ('pending', 'processing')
             AND w.created_at > now() - interval '30 minutes')
      )
    ORDER BY
      (coalesce(btrim(phone), '') = '') ASC,
      EXISTS (
        SELECT 1 FROM public.lead_enrichments e
         WHERE e.raw_lead_cache_id = rc.id AND e.ready
      ) DESC,
      (btrim(coalesce(data->>'Account Name', '')) ~ '^\S+\s+[[:alpha:]]\.?$') ASC,
      captured_at DESC NULLS LAST,
      id DESC
    LIMIT p_limit
    FOR UPDATE OF rc SKIP LOCKED
  )
  UPDATE public.raw_lead_cache AS r
  SET assigned_to = _uid,
      assigned_myself_at = now()
  FROM picked
  WHERE r.id = picked.id;

  GET DIAGNOSTICS _n = ROW_COUNT;
  RETURN _n;
END;
$$;

-- 8. Ready: never a number the line check calls VoIP ---------------------------------------
-- Same rule as isWirelessPick() in supabase/functions/_shared/lookup-pick.ts.
DROP INDEX IF EXISTS public.idx_lead_enrichments_ready;
ALTER TABLE public.lead_enrichments DROP COLUMN IF EXISTS ready;
ALTER TABLE public.lead_enrichments
  ADD COLUMN ready boolean
    GENERATED ALWAYS AS (
      best_match IS NOT DISTINCT FROM 'Strong'
      AND best_phone IS NOT NULL
      AND (
        coalesce(line_check ->> 'status', '') IN ('active', 'verified')
        OR (
          coalesce(line_check ->> 'status', '') IN ('unknown', 'unchecked')
          AND coalesce(line_check ->> 'active', '') <> 'false'
          AND coalesce(line_check ->> 'line_type', '') !~* 'voip'
          AND (lower(coalesce(line_check ->> 'kind', '')) = 'wireless'
               OR lower(coalesce(line_check ->> 'line_type', '')) = 'wireless')
        )
      )
    ) STORED;
COMMENT ON COLUMN public.lead_enrichments.ready IS
  'Strong match with an active or CS-verified number, or (while the automatic active check is off) a wireless number not ruled out and not VoIP by the line check.';
CREATE INDEX IF NOT EXISTS idx_lead_enrichments_ready
  ON public.lead_enrichments (raw_lead_cache_id)
  WHERE ready;

-- 9. Cron: also run while queued old leads wait ---------------------------------------------
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron')
     AND EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_net') THEN
    PERFORM cron.unschedule(jobid) FROM cron.job WHERE jobname = 'ai-mature-bot';
    PERFORM cron.schedule('ai-mature-bot', '1-59/2 * * * *', $cron$
      SELECT net.http_post(
        url := replace(
          (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'lead_enrichment_url'),
          '/batch-enricher', '/ai-mature-bot'),
        headers := jsonb_build_object(
          'Content-Type', 'application/json',
          'Authorization', 'Bearer ' || (SELECT decrypted_secret FROM vault.decrypted_secrets
                                         WHERE name = 'lead_enrichment_key')),
        body := '{}'::jsonb,
        timeout_milliseconds := 60000)
      WHERE EXISTS (SELECT 1 FROM vault.decrypted_secrets WHERE name = 'lead_enrichment_url')
        AND EXISTS (SELECT 1 FROM vault.decrypted_secrets WHERE name = 'lead_enrichment_key')
        AND EXISTS (
          SELECT 1 FROM public.shared_state s
           WHERE s.key = 'ai_mature_bot'
             AND (s.value ->> 'enabled')::boolean IS TRUE
             AND ((SELECT count(*) FROM public.ai_mature_decisions d
                    WHERE d.decision = 'forwarded' AND d.source = 'live')
                  < coalesce((s.value ->> 'limit')::integer, 100)
                  OR EXISTS (
                    SELECT 1 FROM public.ai_mature_backlog b
                     WHERE NOT EXISTS (SELECT 1 FROM public.ai_mature_decisions d
                                        WHERE d.raw_lead_cache_id = b.raw_lead_cache_id))));
    $cron$);
  END IF;
END $$;
