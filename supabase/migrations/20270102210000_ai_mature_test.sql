-- AI mature test: fresh Yes leads split between the bot and the team, side by side.
--
-- While a test runs, each fresh Yes lead the bot could take goes to the group with fewer
-- leads, so both get the same kind of leads at the same hours:
--   bot   reserved for the AI mature user as usual; what it can't use goes back to the
--         team, and still counts in this group
--   team  the bot never touches it; the team works it as usual
-- An admin starts and stops it. Nothing stops it by itself: an admin decides, from the
-- numbers in Reports. Outside a test nothing changes.

-- 1. Tables ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.ai_mature_tests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  started_at timestamptz NOT NULL DEFAULT now(),
  started_by uuid,
  stopped_at timestamptz,
  stopped_by uuid
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_ai_mature_tests_one_running
  ON public.ai_mature_tests ((true)) WHERE stopped_at IS NULL;

CREATE TABLE IF NOT EXISTS public.ai_mature_test_leads (
  raw_lead_cache_id uuid PRIMARY KEY REFERENCES public.raw_lead_cache(id) ON DELETE CASCADE,
  test_id uuid NOT NULL REFERENCES public.ai_mature_tests(id) ON DELETE CASCADE,
  grp text NOT NULL CHECK (grp IN ('bot', 'team')),
  added_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ai_mature_test_leads_test
  ON public.ai_mature_test_leads (test_id, grp);

ALTER TABLE public.ai_mature_tests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_mature_test_leads ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.ai_mature_tests, public.ai_mature_test_leads
  FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.ai_mature_tests, public.ai_mature_test_leads TO service_role;

-- 2. Split a fresh lead ------------------------------------------------------------------
-- Runs just before ai_mature_reserve_now (triggers run in name order), with the same
-- conditions, so both groups hold only leads the bot would have taken.
CREATE OR REPLACE FUNCTION private.tg_ai_mature_test_split()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_test uuid;
BEGIN
  SELECT t.id INTO v_test FROM public.ai_mature_tests t WHERE t.stopped_at IS NULL;
  IF v_test IS NULL OR private.ai_mature_reserving() IS NOT TRUE THEN
    RETURN NULL;
  END IF;

  INSERT INTO public.ai_mature_test_leads (raw_lead_cache_id, test_id, grp)
  SELECT r.id, v_test,
         CASE WHEN (SELECT count(*) FILTER (WHERE l.grp = 'bot')
                           <= count(*) FILTER (WHERE l.grp = 'team')
                      FROM public.ai_mature_test_leads l WHERE l.test_id = v_test)
              THEN 'bot' ELSE 'team' END
    FROM public.raw_lead_cache r
   WHERE r.id = NEW.raw_lead_cache_id
     AND r.created_at >= (private.ai_mature_settings() ->> 'startedAt')::timestamptz
     AND r.lead = 'yes'
     AND r.category IS NULL
     AND r.assigned_to IS NULL
     AND r.assigned_myself_at IS NULL
     AND coalesce(r.duplicate_detected, false) = false
     AND coalesce(btrim(r.phone), '') = ''
  ON CONFLICT (raw_lead_cache_id) DO NOTHING;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  -- Never stop a lead from being saved: it is just not part of the test.
  RAISE WARNING 'ai_mature_test_split: %', SQLERRM;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION private.tg_ai_mature_test_split() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS ai_mature_a_test_split ON public.lead_enrichments;
CREATE TRIGGER ai_mature_a_test_split
  AFTER INSERT ON public.lead_enrichments
  FOR EACH ROW WHEN (NEW.status = 'pending')
  EXECUTE FUNCTION private.tg_ai_mature_test_split();

-- 3. The bot leaves the team's half alone ---------------------------------------------------
-- The three functions below are as before, plus the check on ai_mature_test_leads.
CREATE OR REPLACE FUNCTION private.tg_ai_mature_reserve_now()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_settings jsonb;
BEGIN
  IF private.ai_mature_reserving() IS NOT TRUE THEN
    RETURN NULL;
  END IF;
  v_settings := private.ai_mature_settings();

  WITH taken AS (
    UPDATE public.raw_lead_cache r
       SET assigned_to = (v_settings ->> 'userId')::uuid, assigned_myself_at = now()
     WHERE r.id = NEW.raw_lead_cache_id
       AND r.created_at >= (v_settings ->> 'startedAt')::timestamptz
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
       AND NOT EXISTS (SELECT 1 FROM public.ai_mature_test_leads t
                        WHERE t.raw_lead_cache_id = r.id AND t.grp = 'team')
    RETURNING r.id
  )
  INSERT INTO public.ai_mature_reservations (raw_lead_cache_id)
  SELECT t.id FROM taken t;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  -- Never stop a lead from being saved: the reserve job picks it up.
  RAISE WARNING 'ai_mature_reserve_now: %', SQLERRM;
  RETURN NULL;
END;
$$;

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
  v_free integer;
  v_given integer := 0;
BEGIN
  IF v_bot IS NULL THEN
    RETURN jsonb_build_object('on', false, 'released', 0, 'reserved', 0);
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('ai_mature_reserve'));

  v_on := private.ai_mature_reserving();

  UPDATE public.raw_lead_cache r
     SET assigned_to = NULL, assigned_myself_at = NULL
    FROM public.ai_mature_reservations v
   WHERE v.raw_lead_cache_id = r.id
     AND r.assigned_to = v_bot
     AND r.category IS NULL
     AND (NOT v_on
          OR v.reserved_at < now() - interval '20 minutes'
          OR r.lead IS DISTINCT FROM 'yes'
          OR EXISTS (SELECT 1 FROM public.ai_mature_decisions d WHERE d.raw_lead_cache_id = r.id)
          OR EXISTS (SELECT 1 FROM public.lead_enrichments e
                      WHERE e.raw_lead_cache_id = r.id
                        AND (e.status = 'skipped'
                             OR (e.status = 'failed' AND e.retry_count >= 3))
                        AND coalesce(btrim(r.phone), '') = ''));
  GET DIAGNOSTICS v_released = ROW_COUNT;

  IF v_on THEN
    -- Keep 5 free Yes leads for the team, as far as slow lookups allow it.
    SELECT count(*) INTO v_free FROM (
      SELECT 1 FROM public.raw_lead_cache f
       WHERE f.lead = 'yes' AND f.category IS NULL
         AND f.assigned_to IS NULL AND f.assigned_myself_at IS NULL
       LIMIT 5) x;
    IF v_free < 5 THEN
      WITH slow AS (
        SELECT r.id
          FROM public.ai_mature_reservations v
          JOIN public.raw_lead_cache r ON r.id = v.raw_lead_cache_id
          JOIN public.lead_enrichments e ON e.raw_lead_cache_id = r.id
         WHERE r.assigned_to = v_bot
           AND r.category IS NULL
           AND e.status IN ('pending', 'processing', 'failed')
           AND v.reserved_at < now() - interval '10 minutes'
         ORDER BY v.reserved_at, r.id
         LIMIT 5 - v_free
         FOR UPDATE OF r SKIP LOCKED
      )
      UPDATE public.raw_lead_cache r
         SET assigned_to = NULL, assigned_myself_at = NULL
        FROM slow
       WHERE r.id = slow.id;
      GET DIAGNOSTICS v_given = ROW_COUNT;
      v_released := v_released + v_given;
    END IF;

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
         AND NOT EXISTS (SELECT 1 FROM public.ai_mature_test_leads t
                          WHERE t.raw_lead_cache_id = r.id AND t.grp = 'team')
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
       -- A saved person is checked by the team, unless CS history confirms the number.
       AND (e.source <> 'people_directory' OR private.ai_mature_trusted_phone(r.id) IS NOT NULL)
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
       -- The team's half of a test is never the bot's.
       AND NOT EXISTS (SELECT 1 FROM public.ai_mature_test_leads t
                       WHERE t.raw_lead_cache_id = p.rid AND t.grp = 'team')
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

-- 4. Start and stop (admin) --------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.ai_mature_test_set(p_run boolean)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_changed integer;
BEGIN
  IF v_uid IS NULL OR NOT public.current_user_has_role_text('admin') THEN
    RAISE EXCEPTION 'Only an admin can start or stop the test' USING ERRCODE = '42501';
  END IF;
  IF p_run IS NULL THEN
    RAISE EXCEPTION 'Start or stop?' USING ERRCODE = '22023';
  END IF;

  IF p_run THEN
    IF private.ai_mature_reserving() IS NOT TRUE THEN
      RAISE EXCEPTION 'AI mature is not taking leads now. Check that AI mature and the automatic lookup are on, and that today''s limit is not reached.'
        USING ERRCODE = '55000';
    END IF;
    INSERT INTO public.ai_mature_tests (started_by) VALUES (v_uid)
    ON CONFLICT ((true)) WHERE stopped_at IS NULL DO NOTHING;
  ELSE
    UPDATE public.ai_mature_tests SET stopped_at = now(), stopped_by = v_uid
     WHERE stopped_at IS NULL;
  END IF;
  GET DIAGNOSTICS v_changed = ROW_COUNT;

  IF v_changed > 0 THEN
    INSERT INTO public.activity_logs (action, actor_id, actor_name, actor_role, entity_type, metadata)
    VALUES (CASE WHEN p_run THEN 'ai_mature_test_started' ELSE 'ai_mature_test_stopped' END,
            v_uid, (SELECT coalesce(nullif(p.full_name, ''), p.email) FROM public.profiles p
                     WHERE p.user_id = v_uid LIMIT 1),
            'admin', 'ai_mature_test', '{}'::jsonb);
  END IF;
END;
$$;

-- 5. Results --------------------------------------------------------------------------------------
-- Times count from the moment the AI said Yes (the lookup row is created then).
-- Apify cost is an estimate from its price list since 23 December 2026: $0.0005 a search
-- and $0.0015 a person returned. Saved answers cost nothing.
CREATE OR REPLACE FUNCTION private.ai_mature_test_metrics(p_ids uuid[])
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH x AS (
    SELECT e.created_at AS yes_at, e.status, e.source, e.best_match, r.category,
           CASE WHEN e.status IN ('completed', 'not_found') THEN e.enriched_at END AS done_at,
           -- The rule of lead_lookup_health(): nobody has the first or last name.
           e.source = 'apify' AND e.status = 'completed' AND e.smart_checked_at IS NOT NULL AS checked,
           e.best_reasons::text !~ '(first|last) name' AS strangers,
           CASE WHEN jsonb_typeof(e.candidates) = 'array'
                THEN jsonb_array_length(e.candidates) ELSE 0 END AS people,
           q.id AS qid, q.created_at AS sent_at, coalesce(d.decision = 'forwarded', false) AS by_bot
      FROM unnest(p_ids) i
      JOIN public.raw_lead_cache r ON r.id = i
      JOIN public.lead_enrichments e ON e.raw_lead_cache_id = r.id
      LEFT JOIN LATERAL (
        SELECT l.id, l.created_at FROM public.qualified_leads l
         WHERE l.raw_lead_cache_id = r.id ORDER BY l.created_at LIMIT 1) q ON true
      LEFT JOIN public.ai_mature_decisions d
        ON d.raw_lead_cache_id = r.id AND d.qualified_lead_id = q.id
  )
  SELECT jsonb_build_object(
    'leads', count(*),
    'answered', count(x.done_at),
    'lookupMinutes', round((percentile_cont(0.5) WITHIN GROUP (
        ORDER BY extract(epoch FROM x.done_at - x.yes_at) / 60))::numeric, 1),
    'lookupMinutes90', round((percentile_cont(0.9) WITHIN GROUP (
        ORDER BY extract(epoch FROM x.done_at - x.yes_at) / 60))::numeric, 1),
    'strong', count(*) FILTER (WHERE x.done_at IS NOT NULL AND x.best_match = 'Strong'),
    'notFound', count(*) FILTER (WHERE x.status = 'not_found'),
    'peopleFound', count(*) FILTER (WHERE x.checked),
    'wrongPeople', count(*) FILTER (WHERE x.checked AND x.strangers),
    'sentByBot', count(*) FILTER (WHERE x.by_bot),
    'sentMinutes', round((percentile_cont(0.5) WITHIN GROUP (
        ORDER BY extract(epoch FROM x.sent_at - x.yes_at) / 60))::numeric, 1),
    'open', count(*) FILTER (WHERE x.qid IS NULL AND x.category IS NULL),
    'costUsd', round(coalesce(sum(0.0005 + 0.0015 * x.people)
        FILTER (WHERE x.done_at IS NOT NULL AND x.source = 'apify'), 0), 4),
    'outcomes', private.ai_mature_outcomes(
        coalesce(array_agg(x.qid) FILTER (WHERE x.qid IS NOT NULL), '{}'::uuid[])))
    FROM x;
$$;
REVOKE ALL ON FUNCTION private.ai_mature_test_metrics(uuid[]) FROM PUBLIC, anon, authenticated;

-- The running test, or the last one; NULL when there was none. "before" is every lead
-- looked up on 29-31 December 2026 (Pakistan time), before Apify's paid plan.
CREATE OR REPLACE FUNCTION public.report_ai_mature_test()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_test public.ai_mature_tests;
BEGIN
  IF NOT (public.current_user_has_role_text('admin')
          OR public.current_user_has_role_text('sub_admin')) THEN
    RAISE EXCEPTION 'Not authorized' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_test FROM public.ai_mature_tests t
   ORDER BY t.started_at DESC LIMIT 1;
  IF v_test.id IS NULL THEN
    RETURN NULL;
  END IF;
  RETURN jsonb_build_object(
    'startedAt', v_test.started_at,
    'stoppedAt', v_test.stopped_at,
    'bot', private.ai_mature_test_metrics(ARRAY(
      SELECT l.raw_lead_cache_id FROM public.ai_mature_test_leads l
       WHERE l.test_id = v_test.id AND l.grp = 'bot')),
    'team', private.ai_mature_test_metrics(ARRAY(
      SELECT l.raw_lead_cache_id FROM public.ai_mature_test_leads l
       WHERE l.test_id = v_test.id AND l.grp = 'team')),
    'before', private.ai_mature_test_metrics(ARRAY(
      SELECT e.raw_lead_cache_id FROM public.lead_enrichments e
       WHERE e.created_at >= timestamptz '2026-12-29 00:00+05'
         AND e.created_at < timestamptz '2027-01-01 00:00+05')));
END;
$$;

REVOKE ALL ON FUNCTION public.ai_mature_test_set(boolean),
  public.report_ai_mature_test() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ai_mature_test_set(boolean),
  public.report_ai_mature_test() TO authenticated;
