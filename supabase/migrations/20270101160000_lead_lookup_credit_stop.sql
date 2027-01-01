-- Automatic lookup: survive an Apify credit stop, and catch up by itself.
--
-- On 31 Dec 2026 Apify refused every run (HTTP 403, credit used up). Each lead
-- spent its 3 tries, 187 leads were never searched, and nobody was told why.
--
-- 1. batch-enricher remembers a refusal in shared_state 'lead_lookup_account'
--    ({"refusedAt", "reason"}; cleared by the first run that starts). Meanwhile
--    the AI mature bot reserves nothing and the team can claim every lead.
-- 2. Leads the team closed as "Number not found" during such a stop are searched
--    once when the queue is empty (claim_missed_leads_for_enrichment).
-- 3. When that late search gives a Ready number (Strong match, usable phone),
--    the lead is queued for the AI mature bot, which sends it to CS.
-- 4. lead_lookup_health tells admins about a refusal and about missing phones.

-- 1. Refusal state ------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.lead_lookup_refused()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.shared_state s
     WHERE s.key = 'lead_lookup_account' AND s.value ->> 'refusedAt' IS NOT NULL);
$$;
REVOKE ALL ON FUNCTION private.lead_lookup_refused() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION private.ai_mature_reserving()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce((x.s ->> 'enabled')::boolean, false)
         AND x.s ->> 'userId' IS NOT NULL
         AND x.s ->> 'startedAt' IS NOT NULL
         -- Without the automatic lookup the bot would only hold leads back.
         AND coalesce((SELECT e.value ->> 'autoEnabled' = 'true' FROM public.shared_state e
                        WHERE e.key = 'lead_enrichment_settings'), false)
         -- While Apify refuses us no lookup can finish: leave the leads to the team.
         AND NOT private.lead_lookup_refused()
         AND private.ai_mature_sent_today() < coalesce((x.s ->> 'limit')::integer, 100)
    FROM (SELECT private.ai_mature_settings() AS s) x;
$$;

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
     WHERE s.key = 'lead_enrichment_settings'), false)
    -- No lookup is about to finish while Apify refuses us.
    AND NOT private.lead_lookup_refused();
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
      -- minutes at most, so a stuck lookup can't hold it. One the AI mature bot
      -- gave back is free now, even with its lookup still running.
      AND NOT (
        _lookup_on
        AND coalesce(btrim(phone), '') = ''
        AND EXISTS (
          SELECT 1 FROM public.lead_enrichments w
           WHERE w.raw_lead_cache_id = rc.id
             AND w.status IN ('pending', 'processing')
             AND w.created_at > now() - interval '30 minutes')
        AND NOT EXISTS (
          SELECT 1 FROM public.ai_mature_reservations v WHERE v.raw_lead_cache_id = rc.id)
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

-- 2. Leads missed during a stop -------------------------------------------------
ALTER TABLE public.lead_enrichments ADD COLUMN IF NOT EXISTS rescued_at timestamptz;
COMMENT ON COLUMN public.lead_enrichments.rescued_at IS
  'When a lead closed during an Apify refusal was searched after all.';

CREATE OR REPLACE FUNCTION public.claim_missed_leads_for_enrichment(
  batch_size integer DEFAULT 1,
  max_runs integer DEFAULT 2
)
RETURNS TABLE(lead_id uuid, full_name text, poster_city text, neighborhood text,
              account_area text, attempt integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_limit integer := least(greatest(coalesce(batch_size, 1), 1), 10);
  v_runs integer := least(greatest(coalesce(max_runs, 2), 1), 10);
  v_active integer;
BEGIN
  -- The same lock as claim_leads_for_enrichment, so the run cap holds for both.
  PERFORM pg_advisory_xact_lock(hashtext('lead_enrichment_claim'));
  SELECT count(DISTINCT coalesce(e.apify_run_id, '')) INTO v_active
    FROM public.lead_enrichments e
   WHERE e.status = 'processing' AND e.claimed_at >= now() - interval '15 minutes';
  IF v_active >= v_runs THEN
    RETURN;
  END IF;

  RETURN QUERY
  WITH picked AS (
    SELECT e.raw_lead_cache_id AS id
      FROM public.lead_enrichments e
      JOIN public.raw_lead_cache r ON r.id = e.raw_lead_cache_id
     WHERE e.status IN ('skipped', 'failed')
       -- Never searched: the run did not start. A started search clears this text.
       AND (e.last_error LIKE 'Apify refused the account%'
            OR e.last_error ~ '^Apify did not start the run \(HTTP (401|402|403|429|5[0-9][0-9])\)$')
       AND e.created_at > now() - interval '7 days'
       AND r.lead = 'yes'
       AND r.category = 'not_found'
       AND coalesce(r.duplicate_detected, false) = false
       AND coalesce(btrim(r.phone), '') = ''
     ORDER BY e.created_at DESC, e.raw_lead_cache_id
     LIMIT v_limit
     FOR UPDATE OF e SKIP LOCKED
  ), claimed AS (
    -- One try already counts as spent: the first answer is final. The old error is
    -- cleared, so a run that started is never paid for twice.
    UPDATE public.lead_enrichments e
       SET status = 'processing', claimed_at = now(), next_attempt_at = NULL,
           apify_run_id = NULL, retry_count = 1, last_error = NULL,
           rescued_at = now()
      FROM picked p
     WHERE e.raw_lead_cache_id = p.id
    RETURNING e.raw_lead_cache_id AS id, e.retry_count AS tries
  )
  SELECT c.id, r.data ->> 'Account Name', r.data ->> 'Poster City',
         r.data ->> 'Sub Area / Neighborhood', r.data ->> 'Account Area', c.tries
    FROM claimed c
    JOIN public.raw_lead_cache r ON r.id = c.id;
END;
$$;
REVOKE ALL ON FUNCTION public.claim_missed_leads_for_enrichment(integer, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_missed_leads_for_enrichment(integer, integer) TO service_role;

-- 3. A rescued Ready lead goes to the bot ----------------------------------------
-- The bot itself still applies its own rules (bad numbers, sent in the last 48
-- hours, post already sent) before anything reaches CS.
CREATE OR REPLACE FUNCTION private.tg_lead_rescue_to_bot()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.ai_mature_backlog (raw_lead_cache_id, kind)
  SELECT r.id, 'strong'
    FROM public.raw_lead_cache r
   WHERE r.id = NEW.raw_lead_cache_id
     AND r.lead = 'yes'
     AND r.category = 'not_found'
     AND coalesce(btrim(r.phone), '') = ''
     AND NOT EXISTS (SELECT 1 FROM public.ai_mature_decisions d WHERE d.raw_lead_cache_id = r.id)
     AND NOT EXISTS (SELECT 1 FROM public.qualified_leads q WHERE q.raw_lead_cache_id = r.id)
  ON CONFLICT (raw_lead_cache_id) DO NOTHING;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  -- Never lose a lookup result.
  RAISE WARNING 'lead_rescue_to_bot: %', SQLERRM;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION private.tg_lead_rescue_to_bot() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS lead_rescue_to_bot ON public.lead_enrichments;
CREATE TRIGGER lead_rescue_to_bot
  AFTER UPDATE ON public.lead_enrichments
  FOR EACH ROW WHEN (
    NEW.rescued_at IS NOT NULL AND NEW.status = 'completed' AND NEW.ready
    AND NEW.smart_checked_at IS DISTINCT FROM OLD.smart_checked_at)
  EXECUTE FUNCTION private.tg_lead_rescue_to_bot();

-- 4. Health for admins ----------------------------------------------------------
CREATE OR REPLACE FUNCTION public.lead_lookup_health()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_out jsonb;
BEGIN
  IF auth.uid() IS NULL
     OR NOT (public.current_user_has_role_text('admin')
             OR public.current_user_has_role_text('sub_admin')
             OR public.current_user_has_role_text('maturing')) THEN
    RAISE EXCEPTION 'Lead lookup access required' USING ERRCODE = '42501';
  END IF;

  SELECT jsonb_build_object(
    'checked_at', now(),
    'finished_last_hour', (
      SELECT count(*) FROM public.lead_enrichments
       WHERE status IN ('completed', 'not_found', 'failed')
         AND updated_at > now() - interval '1 hour'),
    'failed_last_hour', (
      SELECT count(*) FROM public.lead_enrichments
       WHERE status = 'failed' AND updated_at > now() - interval '1 hour'
         AND last_error IS DISTINCT FROM 'People found, but no phone numbers came back'),
    -- Searches that found people, and how many of them gave no phone at all.
    'found_last_hour', (
      SELECT count(*) FROM public.lead_enrichments
       WHERE source = 'apify' AND updated_at > now() - interval '1 hour'
         AND (status = 'completed'
              OR last_error = 'People found, but no phone numbers came back')),
    'no_phone_last_hour', (
      SELECT count(*) FROM public.lead_enrichments
       WHERE source = 'apify' AND updated_at > now() - interval '1 hour'
         AND ((status = 'completed' AND phones = '[]'::jsonb)
              OR last_error = 'People found, but no phone numbers came back')),
    'refused_at', (
      SELECT value ->> 'refusedAt' FROM public.shared_state
       WHERE key = 'lead_lookup_account'),
    'active_runs', (
      SELECT count(DISTINCT apify_run_id) FROM public.lead_enrichments
       WHERE status = 'processing' AND claimed_at >= now() - interval '15 minutes'),
    'waiting', (
      SELECT count(*) FROM public.lead_enrichments
       WHERE status = 'pending' OR (status = 'failed' AND retry_count < 3)),
    'oldest_waiting_at', (
      SELECT min(created_at) FROM public.lead_enrichments
       WHERE status = 'pending' OR (status = 'failed' AND retry_count < 3)),
    'last_result_at', (
      SELECT max(enriched_at) FROM public.lead_enrichments),
    'from_book_24h', (
      SELECT count(*) FROM public.lead_enrichments
       WHERE source = 'people_book' AND enriched_at > now() - interval '24 hours'),
    'active_checks_24h', (
      SELECT count(*) FROM public.phone_active_checks
       WHERE checked_at > now() - interval '24 hours'),
    'check_errors_24h', (
      SELECT coalesce(jsonb_object_agg(err, n), '{}'::jsonb)
        FROM (SELECT line_check ->> 'check_error' AS err, count(*) AS n
                FROM public.lead_enrichments
               WHERE smart_checked_at > now() - interval '24 hours'
                 AND coalesce(line_check ->> 'check_error', '') <> ''
               GROUP BY 1) x),
    'auto_enabled', coalesce((
      SELECT (value ->> 'autoEnabled')::boolean FROM public.shared_state
       WHERE key = 'lead_enrichment_settings'), true)
  ) INTO v_out;
  RETURN v_out;
END;
$$;
