-- AI mature: a bot maturing user that forwards Strong lookup matches to CS.
--
-- A trial to compare CS results of numbers the bot forwards on its own with
-- numbers the team forwards. The bot is the existing maturing user
-- aimature@gmail.com ("ND Ai mature 21 Dec"); nobody signs in as it.
--
-- Flow: cron (every 2 minutes, only while the bot is on) calls the
-- ai-mature-bot Edge Function -> it reads unworked Yes leads whose automatic
-- lookup has finished (public.ai_mature_candidates) -> Strong matches with a
-- picked number are forwarded as the bot (public.ai_mature_forward); every
-- other lead is left in the queue for the team and only recorded
-- (public.ai_mature_record). Every lead the bot looked at has one row in
-- public.ai_mature_decisions, so the comparison keeps the whole record.
--
-- Settings live in shared_state 'ai_mature_bot':
--   {"enabled": false, "limit": 100, "matches": ["Strong"],
--    "userId": "<bot user id>", "startedAt": "<first switched on>"}
-- The bot stops by itself after `limit` forwarded leads. It only looks at
-- leads looked up after startedAt, so old leads are never forwarded.
--
-- The cron job reuses the lookup's Vault secrets: lead_enrichment_url with
-- /batch-enricher replaced by /ai-mature-bot, and lead_enrichment_key (the
-- function checks it against its LEAD_ENRICHMENT_KEY secret).

CREATE SCHEMA IF NOT EXISTS private;

-- 1. Settings: off until an admin turns it on ------------------------------------
INSERT INTO public.shared_state (key, value, updated_at)
SELECT 'ai_mature_bot',
       jsonb_build_object(
         'enabled', false,
         'limit', 100,
         'matches', jsonb_build_array('Strong'),
         'userId', (SELECT p.user_id FROM public.profiles p
                     WHERE lower(p.email) = 'aimature@gmail.com' LIMIT 1),
         'startedAt', NULL),
       now()
ON CONFLICT (key) DO NOTHING;

-- 2. The whole record: one row per lead the bot looked at --------------------------
CREATE TABLE IF NOT EXISTS public.ai_mature_decisions (
  raw_lead_cache_id uuid PRIMARY KEY
    REFERENCES public.raw_lead_cache(id) ON DELETE CASCADE,
  decided_at timestamptz NOT NULL DEFAULT now(),
  decision text NOT NULL
    CONSTRAINT ai_mature_decisions_decision_check
    CHECK (decision IN ('forwarded', 'human_review')),
  reason text NOT NULL,
  best_match text,
  best_phone text,
  line_status text,
  people_found integer,
  service text,
  context text,
  qualified_lead_id uuid REFERENCES public.qualified_leads(id) ON DELETE SET NULL
);

COMMENT ON TABLE public.ai_mature_decisions IS
  'AI mature bot trial: every lead the bot looked at, forwarded by the bot or left for the team (human_review), with the reason.';

CREATE INDEX IF NOT EXISTS idx_ai_mature_decisions_decided_at
  ON public.ai_mature_decisions (decided_at);
CREATE INDEX IF NOT EXISTS idx_ai_mature_decisions_qualified
  ON public.ai_mature_decisions (qualified_lead_id)
  WHERE qualified_lead_id IS NOT NULL;

ALTER TABLE public.ai_mature_decisions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.ai_mature_decisions FROM anon, authenticated;
GRANT SELECT ON TABLE public.ai_mature_decisions TO authenticated;
GRANT ALL ON TABLE public.ai_mature_decisions TO service_role;

DROP POLICY IF EXISTS "ai_mature_decisions: admins read" ON public.ai_mature_decisions;
CREATE POLICY "ai_mature_decisions: admins read" ON public.ai_mature_decisions
  FOR SELECT TO authenticated
  USING (
    (SELECT public.current_user_has_role_text('admin'))
    OR (SELECT public.current_user_has_role_text('sub_admin'))
  );

-- 3. Settings helper -----------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.ai_mature_settings()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce(
    (SELECT s.value FROM public.shared_state s WHERE s.key = 'ai_mature_bot'),
    '{}'::jsonb);
$$;

REVOKE ALL ON FUNCTION private.ai_mature_settings() FROM PUBLIC, anon, authenticated;

-- 4. Leads the bot may look at --------------------------------------------------------
-- Unworked, unclaimed Yes leads with no phone whose lookup has finished since
-- the bot was first turned on, and that the bot has not looked at yet.
CREATE OR REPLACE FUNCTION public.ai_mature_candidates(p_limit integer)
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
  people_found integer
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_settings jsonb := private.ai_mature_settings();
  v_started timestamptz;
BEGIN
  IF coalesce((v_settings ->> 'enabled')::boolean, false) IS NOT TRUE
     OR v_settings ->> 'userId' IS NULL
     OR v_settings ->> 'startedAt' IS NULL THEN
    RETURN;
  END IF;
  v_started := (v_settings ->> 'startedAt')::timestamptz;

  RETURN QUERY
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
         e.people_found
    FROM public.lead_enrichments e
    JOIN public.raw_lead_cache r ON r.id = e.raw_lead_cache_id
   WHERE e.status IN ('completed', 'not_found')
     AND e.enriched_at >= v_started
     AND r.lead = 'yes'
     AND r.category IS NULL
     AND r.assigned_to IS NULL
     AND r.assigned_myself_at IS NULL
     AND coalesce(r.duplicate_detected, false) = false
     AND coalesce(btrim(r.phone), '') = ''
     AND NOT EXISTS (
       SELECT 1 FROM public.ai_mature_decisions d WHERE d.raw_lead_cache_id = r.id)
   ORDER BY e.enriched_at ASC, r.id
   LIMIT least(greatest(coalesce(p_limit, 0), 0), 50);
END;
$$;

REVOKE ALL ON FUNCTION public.ai_mature_candidates(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ai_mature_candidates(integer) TO service_role;

-- 5. Leave a lead for the team, and record why -----------------------------------------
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
    raw_lead_cache_id, decision, reason, best_match, best_phone, line_status, people_found)
  VALUES (
    p_raw_id, 'human_review', coalesce(nullif(btrim(p_reason), ''), 'other'),
    p_snapshot ->> 'bestMatch', p_snapshot ->> 'bestPhone', p_snapshot ->> 'lineStatus',
    (p_snapshot ->> 'peopleFound')::integer)
  ON CONFLICT (raw_lead_cache_id) DO NOTHING;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n > 0;
END;
$$;

REVOKE ALL ON FUNCTION public.ai_mature_record(uuid, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ai_mature_record(uuid, text, jsonb) TO service_role;

-- 6. Forward one lead as the bot -----------------------------------------------------------
-- Everything in one transaction: the lead is checked again under a row lock,
-- the limit is checked under an advisory lock, then the qualified lead, the raw
-- lead's category, the activity log and the decision row are written together.
-- Returns {"ok": true, "qualifiedLeadId": ...} or {"ok": false, "reason": ...}.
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
    FROM public.ai_mature_decisions WHERE decision = 'forwarded';
  IF v_done >= v_limit THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'limit_reached');
  END IF;

  SELECT * INTO v_raw FROM public.raw_lead_cache WHERE id = p_raw_id FOR UPDATE;
  IF NOT FOUND
     OR v_raw.lead IS DISTINCT FROM 'yes'
     OR v_raw.category IS NOT NULL
     OR v_raw.assigned_to IS NOT NULL
     OR v_raw.assigned_myself_at IS NOT NULL
     OR coalesce(btrim(v_raw.phone), '') <> '' THEN
    -- The team took it first: not the bot's lead, nothing recorded.
    RETURN jsonb_build_object('ok', false, 'reason', 'taken');
  END IF;
  IF EXISTS (SELECT 1 FROM public.ai_mature_decisions d WHERE d.raw_lead_cache_id = p_raw_id) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'already_decided');
  END IF;

  v_name := nullif(btrim(coalesce(v_raw.data ->> 'Account Name', '')), '');
  v_digits := private.us_phone_digits(p_phone);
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
      raw_lead_cache_id, decision, reason, best_match, best_phone, line_status, people_found)
    VALUES (
      p_raw_id, 'human_review', v_reason,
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
     jsonb_build_object('row_key', v_raw.row_key, 'category', 'forwarded', 'ai_mature', true));

  INSERT INTO public.ai_mature_decisions (
    raw_lead_cache_id, decision, reason, best_match, best_phone, line_status, people_found,
    service, context, qualified_lead_id)
  VALUES (
    p_raw_id, 'forwarded', 'strong_match', p_snapshot ->> 'bestMatch', v_digits,
    p_snapshot ->> 'lineStatus', (p_snapshot ->> 'peopleFound')::integer,
    v_service, v_context, v_qid);

  RETURN jsonb_build_object('ok', true, 'qualifiedLeadId', v_qid, 'customerNumber', v_phone,
                            'customerName', v_name, 'area', v_area, 'forwarded', v_done + 1,
                            'limit', v_limit, 'botName', v_bot_name);
END;
$$;

REVOKE ALL ON FUNCTION public.ai_mature_forward(uuid, text, text, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ai_mature_forward(uuid, text, text, text, jsonb) TO service_role;

-- 7. The services the team used lately, for the bot's service choice --------------------------
CREATE OR REPLACE FUNCTION public.ai_mature_service_choices()
RETURNS text[]
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce(array_agg(s.service ORDER BY s.n DESC, s.service), '{}'::text[])
    FROM (
      SELECT btrim(q.service) AS service, count(*) AS n
        FROM public.qualified_leads q
       WHERE q.created_at > now() - interval '90 days'
         AND q.raw_lead_cache_id IS NOT NULL
         AND coalesce(btrim(q.service), '') <> ''
       GROUP BY btrim(q.service)
       ORDER BY count(*) DESC, btrim(q.service)
       LIMIT 80
    ) s;
$$;

REVOKE ALL ON FUNCTION public.ai_mature_service_choices() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ai_mature_service_choices() TO service_role;

-- 8. Admin switch and limit --------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.set_ai_mature_bot(p_enabled boolean, p_limit integer)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_old jsonb;
  v_new jsonb;
  v_name text;
BEGIN
  IF p_enabled IS NULL THEN
    RAISE EXCEPTION 'p_enabled is required' USING ERRCODE = '22004';
  END IF;
  IF p_limit IS NOT NULL AND (p_limit < 1 OR p_limit > 1000) THEN
    RAISE EXCEPTION 'The limit must be between 1 and 1000' USING ERRCODE = '22023';
  END IF;
  IF v_uid IS NULL
     OR NOT (public.current_user_has_role_text('admin')
             OR public.current_user_has_role_text('sub_admin')) THEN
    RAISE EXCEPTION 'Only an admin can change the AI mature bot' USING ERRCODE = '42501';
  END IF;

  SELECT s.value INTO v_old FROM public.shared_state s WHERE s.key = 'ai_mature_bot' FOR UPDATE;
  v_old := coalesce(v_old, '{}'::jsonb);
  IF p_enabled AND v_old ->> 'userId' IS NULL THEN
    RAISE EXCEPTION 'The AI mature user (aimature@gmail.com) was not found' USING ERRCODE = 'P0002';
  END IF;

  v_new := v_old
    || jsonb_build_object('enabled', p_enabled,
                          'limit', coalesce(p_limit, (v_old ->> 'limit')::integer, 100))
    -- The trial starts the first time it is turned on and keeps that start.
    || CASE WHEN p_enabled AND v_old ->> 'startedAt' IS NULL
            THEN jsonb_build_object('startedAt', now())
            ELSE '{}'::jsonb END;

  INSERT INTO public.shared_state (key, value, updated_at, updated_by)
  VALUES ('ai_mature_bot', v_new, now(), v_uid)
  ON CONFLICT (key) DO UPDATE
    SET value = EXCLUDED.value, updated_at = now(), updated_by = v_uid;

  IF v_old IS DISTINCT FROM v_new THEN
    SELECT p.full_name INTO v_name FROM public.profiles p WHERE p.user_id = v_uid;
    INSERT INTO public.activity_logs (action, actor_id, actor_name, actor_role, entity_type, metadata)
    VALUES (
      CASE WHEN p_enabled THEN 'ai_mature_bot_on' ELSE 'ai_mature_bot_off' END,
      v_uid, v_name,
      CASE WHEN public.current_user_has_role_text('admin') THEN 'admin' ELSE 'sub_admin' END,
      'settings',
      jsonb_build_object('limit', v_new -> 'limit'));
  END IF;

  RETURN v_new - 'userId';
END;
$$;

REVOKE ALL ON FUNCTION public.set_ai_mature_bot(boolean, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_ai_mature_bot(boolean, integer) TO authenticated;

-- 9. Status for the Settings card --------------------------------------------------------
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
    'forwarded', (SELECT count(*) FROM public.ai_mature_decisions WHERE decision = 'forwarded'),
    'leftForTeam', (SELECT count(*) FROM public.ai_mature_decisions WHERE decision = 'human_review'),
    'lastDecisionAt', (SELECT max(decided_at) FROM public.ai_mature_decisions),
    'updatedAt', (SELECT s.updated_at FROM public.shared_state s WHERE s.key = 'ai_mature_bot'));
END;
$$;

REVOKE ALL ON FUNCTION public.ai_mature_bot_status() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ai_mature_bot_status() TO authenticated;

-- 10. The comparison: AI mature vs the team --------------------------------------------------
-- CS outcome groups use the same rules as the lookup verdicts
-- (private.cs_status_reached / private.cs_status_bad_number).
CREATE OR REPLACE FUNCTION private.ai_mature_outcomes(p_ids uuid[])
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH l AS (
    SELECT q.cs_status::text AS s
      FROM public.qualified_leads q
     WHERE q.id = ANY (coalesce(p_ids, '{}'::uuid[]))
  )
  SELECT jsonb_build_object(
    'forwarded', (SELECT count(*) FROM l),
    'reached', (SELECT count(*) FROM l WHERE private.cs_status_reached(l.s)),
    'interested', (SELECT count(*) FROM l
                    WHERE l.s IN ('interested', 'cx_interested', 'converted', 'closed_won')),
    'badNumber', (SELECT count(*) FROM l WHERE l.s IN ('wrong_number', 'undeliver', 'wrong_person')),
    'wrongLead', (SELECT count(*) FROM l WHERE l.s IN ('wrong_lead', 'service_provider_himself')),
    'byStatus', coalesce((SELECT jsonb_object_agg(x.s, x.n)
                            FROM (SELECT l.s, count(*) AS n FROM l GROUP BY l.s) x), '{}'::jsonb));
$$;

REVOKE ALL ON FUNCTION private.ai_mature_outcomes(uuid[]) FROM PUBLIC, anon, authenticated;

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
       WHERE d.decision = 'forwarded' AND d.qualified_lead_id IS NOT NULL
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
                 WHERE d.decision = 'human_review'
                   AND d.decided_at >= v_from AND d.decided_at < v_to),
      'byReason', coalesce((
        SELECT jsonb_object_agg(x.reason, x.n) FROM (
          SELECT d.reason, count(*) AS n FROM public.ai_mature_decisions d
           WHERE d.decision = 'human_review'
             AND d.decided_at >= v_from AND d.decided_at < v_to
           GROUP BY d.reason) x), '{}'::jsonb),
      'teamResult', coalesce((
        SELECT jsonb_object_agg(x.k, x.n) FROM (
          SELECT coalesce(r.category, 'open') AS k, count(*) AS n
            FROM public.ai_mature_decisions d
            JOIN public.raw_lead_cache r ON r.id = d.raw_lead_cache_id
           WHERE d.decision = 'human_review'
             AND d.decided_at >= v_from AND d.decided_at < v_to
           GROUP BY 1) x), '{}'::jsonb),
      'outcomes', private.ai_mature_outcomes(ARRAY(
        SELECT q.id FROM public.ai_mature_decisions d
          JOIN public.qualified_leads q ON q.raw_lead_cache_id = d.raw_lead_cache_id
         WHERE d.decision = 'human_review'
           AND d.decided_at >= v_from AND d.decided_at < v_to))));
END;
$$;

REVOKE ALL ON FUNCTION public.report_ai_mature_comparison(timestamptz, timestamptz) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.report_ai_mature_comparison(timestamptz, timestamptz)
  TO authenticated;

-- 11. Ready without IPQualityScore -------------------------------------------------------------
-- The automatic active-line check is off for now (its free plan is used up;
-- AUTO_ACTIVE_CHECK in supabase/functions/_shared/lookup-pick.ts). A Strong
-- match's best number now also counts as Ready when it is wireless and no
-- check ruled it out. Same rule as isReadyPick() in smart-pick-run.ts.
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
          AND (lower(coalesce(line_check ->> 'kind', '')) = 'wireless'
               OR lower(coalesce(line_check ->> 'line_type', '')) = 'wireless')
        )
      )
    ) STORED;
COMMENT ON COLUMN public.lead_enrichments.ready IS
  'Strong match with an active or CS-verified number, or (while the automatic active check is off) a wireless number not ruled out.';
CREATE INDEX IF NOT EXISTS idx_lead_enrichments_ready
  ON public.lead_enrichments (raw_lead_cache_id)
  WHERE ready;

-- 12. Cron: every 2 minutes, only while the bot is on and under its limit ------------------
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
             AND (SELECT count(*) FROM public.ai_mature_decisions d WHERE d.decision = 'forwarded')
                 < coalesce((s.value ->> 'limit')::integer, 100));
    $cron$);
  END IF;
END $$;
