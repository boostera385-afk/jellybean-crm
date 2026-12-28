-- AI mature: a daily limit, and a mark for the leads the bot transfers by itself.
--
-- The trial stopped for good after 100 live leads, and a hidden 'target' that
-- also counted old leads stopped the reserving even earlier. Now the limit is per
-- Pakistan day (live leads only) for forwarding and reserving alike, and 'target'
-- is gone. Reserved leads are held 45 minutes: lookups take about 7.
-- The functions below are the current ones; only how the limit is counted (and
-- the hold time) changes.

-- 1. The day and its count ------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.ai_mature_day_start()
RETURNS timestamptz
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT date_trunc('day', now() AT TIME ZONE 'Asia/Karachi') AT TIME ZONE 'Asia/Karachi';
$$;

CREATE OR REPLACE FUNCTION private.ai_mature_sent_today()
RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT count(*)::integer FROM public.ai_mature_decisions d
   WHERE d.decision = 'forwarded' AND d.source = 'live'
     AND d.decided_at >= private.ai_mature_day_start();
$$;

REVOKE ALL ON FUNCTION private.ai_mature_day_start() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.ai_mature_sent_today() FROM PUBLIC, anon, authenticated;

-- 2. 60 a day, no hidden target. On or off stays as it is.
UPDATE public.shared_state
   SET value = (value - 'target') || jsonb_build_object('limit', 60), updated_at = now()
 WHERE key = 'ai_mature_bot';

-- 3. Reserve, candidates, forward, status ------------------------------------------------
CREATE OR REPLACE FUNCTION public.ai_mature_reserve()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_settings jsonb := private.ai_mature_settings();
  v_bot uuid := (v_settings ->> 'userId')::uuid;
  v_started timestamptz := (v_settings ->> 'startedAt')::timestamptz;
  v_on boolean;
  v_released integer := 0;
  v_reserved integer := 0;
BEGIN
  IF v_bot IS NULL THEN
    RETURN jsonb_build_object('on', false, 'released', 0, 'reserved', 0);
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('ai_mature_reserve'));

  v_on := coalesce((v_settings ->> 'enabled')::boolean, false)
          AND v_started IS NOT NULL
          AND private.ai_mature_sent_today() < coalesce((v_settings ->> 'limit')::integer, 100)
          -- Without the automatic lookup the bot would only hold leads back.
          AND coalesce((SELECT s.value ->> 'autoEnabled' = 'true' FROM public.shared_state s
                         WHERE s.key = 'lead_enrichment_settings'), false);

  UPDATE public.raw_lead_cache r
     SET assigned_to = NULL, assigned_myself_at = NULL
    FROM public.ai_mature_reservations v
   WHERE v.raw_lead_cache_id = r.id
     AND r.assigned_to = v_bot
     AND r.category IS NULL
     AND (NOT v_on
          OR v.reserved_at < now() - interval '45 minutes'
          OR r.lead IS DISTINCT FROM 'yes'
          OR EXISTS (SELECT 1 FROM public.ai_mature_decisions d WHERE d.raw_lead_cache_id = r.id)
          OR EXISTS (SELECT 1 FROM public.lead_enrichments e
                      WHERE e.raw_lead_cache_id = r.id
                        AND (e.status = 'skipped'
                             OR (e.status = 'failed' AND e.retry_count >= 3))
                        AND coalesce(btrim(r.phone), '') = ''));
  GET DIAGNOSTICS v_released = ROW_COUNT;

  IF v_on THEN
    WITH picked AS (
      SELECT r.id
        FROM public.lead_enrichments e
        JOIN public.raw_lead_cache r ON r.id = e.raw_lead_cache_id
       WHERE e.status IN ('pending', 'processing')
         AND r.created_at >= v_started
         AND r.lead = 'yes'
         AND r.category IS NULL
         AND r.assigned_to IS NULL
         AND r.assigned_myself_at IS NULL
         AND coalesce(r.duplicate_detected, false) = false
         AND coalesce(btrim(r.phone), '') = ''
         AND NOT EXISTS (SELECT 1 FROM public.ai_mature_reservations v
                          WHERE v.raw_lead_cache_id = r.id)
         AND NOT EXISTS (SELECT 1 FROM public.ai_mature_decisions d
                          WHERE d.raw_lead_cache_id = r.id)
       ORDER BY r.created_at, r.id
       LIMIT 100
       FOR UPDATE OF r SKIP LOCKED
    ), taken AS (
      UPDATE public.raw_lead_cache r
         SET assigned_to = v_bot, assigned_myself_at = now()
        FROM picked p
       WHERE r.id = p.id
      RETURNING r.id
    )
    INSERT INTO public.ai_mature_reservations (raw_lead_cache_id)
    SELECT t.id FROM taken t;
    GET DIAGNOSTICS v_reserved = ROW_COUNT;
  END IF;

  RETURN jsonb_build_object('on', v_on, 'released', v_released, 'reserved', v_reserved);
END;
$$;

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
  v_bot uuid;
BEGIN
  IF coalesce((v_settings ->> 'enabled')::boolean, false) IS NOT TRUE
     OR v_settings ->> 'userId' IS NULL
     OR v_settings ->> 'startedAt' IS NULL THEN
    RETURN;
  END IF;
  v_started := (v_settings ->> 'startedAt')::timestamptz;
  v_bot := (v_settings ->> 'userId')::uuid;
  v_live := private.ai_mature_sent_today()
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
       AND ((r.assigned_to IS NULL AND r.assigned_myself_at IS NULL) OR r.assigned_to = v_bot)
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
       AND ((r.assigned_to IS NULL AND r.assigned_myself_at IS NULL) OR r.assigned_to = v_bot)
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

  v_done := private.ai_mature_sent_today();
  v_backlog := EXISTS (
    SELECT 1 FROM public.ai_mature_backlog b WHERE b.raw_lead_cache_id = p_raw_id);
  -- Old leads an admin queued are outside the daily limit.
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
                            -- Free, or reserved for the bot itself.
                            OR (v_raw.assigned_to IS DISTINCT FROM v_bot
                                AND (v_raw.assigned_to IS NOT NULL
                                     OR v_raw.assigned_myself_at IS NOT NULL))))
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
    'forwardedToday', private.ai_mature_sent_today(),
    'leftToday', (SELECT count(*) FROM public.ai_mature_decisions
                   WHERE decision = 'human_review' AND source = 'live'
                     AND decided_at >= private.ai_mature_day_start()),
    'backlogForwarded', (SELECT count(*) FROM public.ai_mature_decisions
                          WHERE decision = 'forwarded' AND source = 'backlog'),
    'backlogWaiting', (SELECT count(*) FROM public.ai_mature_backlog b
                        WHERE NOT EXISTS (SELECT 1 FROM public.ai_mature_decisions d
                                           WHERE d.raw_lead_cache_id = b.raw_lead_cache_id)),
    'lastDecisionAt', (SELECT max(decided_at) FROM public.ai_mature_decisions),
    'updatedAt', (SELECT s.updated_at FROM public.shared_state s WHERE s.key = 'ai_mature_bot'));
END;
$$;

-- 4. Who the bot is: every signed-in user may know, for the "Auto" mark on leads ---------
CREATE OR REPLACE FUNCTION public.ai_mature_bot_user()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT jsonb_build_object('userId', p.user_id, 'name', p.full_name)
    FROM public.profiles p
   WHERE auth.uid() IS NOT NULL
     AND p.user_id = (private.ai_mature_settings() ->> 'userId')::uuid
   LIMIT 1;
$$;
REVOKE ALL ON FUNCTION public.ai_mature_bot_user() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ai_mature_bot_user() TO authenticated, service_role;

-- 5. Report: day by day (Pakistan days, newest first, 31 at most) -------------------------
CREATE OR REPLACE FUNCTION public.report_ai_mature_daily(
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
  v_from timestamptz := coalesce(
    p_from, (private.ai_mature_settings() ->> 'startedAt')::timestamptz, '-infinity');
  v_to timestamptz := coalesce(p_to, 'infinity');
BEGIN
  IF NOT (public.current_user_has_role_text('admin')
          OR public.current_user_has_role_text('sub_admin')) THEN
    RAISE EXCEPTION 'Not authorized' USING ERRCODE = '42501';
  END IF;

  RETURN coalesce((
    WITH strong AS (
      SELECT (e.enriched_at AT TIME ZONE 'Asia/Karachi')::date AS day, count(*) AS n
        FROM public.lead_enrichments e
       WHERE e.best_match = 'Strong' AND e.enriched_at >= v_from AND e.enriched_at < v_to
       GROUP BY 1
    ), bot AS (
      SELECT (d.decided_at AT TIME ZONE 'Asia/Karachi')::date AS day,
             count(*) FILTER (WHERE d.decision = 'forwarded') AS sent,
             count(*) FILTER (WHERE d.decision = 'human_review') AS left_team,
             coalesce(array_agg(d.qualified_lead_id)
               FILTER (WHERE d.qualified_lead_id IS NOT NULL), '{}'::uuid[]) AS ids
        FROM public.ai_mature_decisions d
       WHERE d.decided_at >= v_from AND d.decided_at < v_to
       GROUP BY 1
    ), days AS (
      SELECT coalesce(b.day, s.day) AS day, coalesce(s.n, 0) AS strong,
             coalesce(b.sent, 0) AS sent, coalesce(b.left_team, 0) AS left_team,
             private.ai_mature_outcomes(b.ids) AS o
        FROM bot b FULL JOIN strong s ON s.day = b.day
       ORDER BY 1 DESC
       LIMIT 31
    )
    SELECT jsonb_agg(jsonb_build_object(
             'day', x.day, 'strong', x.strong, 'sent', x.sent, 'leftForTeam', x.left_team,
             'reached', x.o -> 'reached', 'interested', x.o -> 'interested',
             'badNumber', x.o -> 'badNumber') ORDER BY x.day DESC)
      FROM days x), '[]'::jsonb);
END;
$$;
REVOKE ALL ON FUNCTION public.report_ai_mature_daily(timestamptz, timestamptz) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.report_ai_mature_daily(timestamptz, timestamptz)
  TO authenticated, service_role;

-- 6. Cron: run while today's limit is not reached, or queued old leads wait ---------------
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
             AND (private.ai_mature_sent_today()
                  < coalesce((s.value ->> 'limit')::integer, 100)
                  OR EXISTS (
                    SELECT 1 FROM public.ai_mature_backlog b
                     WHERE NOT EXISTS (SELECT 1 FROM public.ai_mature_decisions d
                                        WHERE d.raw_lead_cache_id = b.raw_lead_cache_id))));
    $cron$);
  END IF;
END $$;
