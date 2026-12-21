-- Automatic lookup: reliability, People Book and verified numbers.
--
-- 1. Retries with back-off. A failed lookup waits 10, 30 then 60 minutes
--    (next_attempt_at, set by the Edge Functions) and gets 3 tries instead of
--    2. A run that could not start because Apify or the site was busy puts the
--    lead back to "pending" with a wait and does not spend a try.
-- 2. At most 2 runs at once. The claim returns nothing while 2 runs are still
--    under way (max_runs, secret ENRICHMENT_MAX_RUNS), so runs no longer pile
--    up and get the search site to block us. One claimer at a time (advisory
--    lock), so two cron calls never both pass the cap.
-- 3. People Book (public.people_book). One row per search ("first last,
--    city, st"), holding the people TruePeopleSearch returned. A repeat poster
--    is answered from the book: no Apify run, no cost, results at once. Rows
--    unused for 12 months are deleted nightly. Service role only: the browser
--    never reads it, there is no list or export.
-- 4. Number verdicts from CS outcomes. A number CS reached a customer on in
--    the last 12 months is "verified" and tried first; one whose latest
--    outcome was wrong number, undeliverable, wrong person, wrong lead or
--    service provider is "blocked" and never offered. A verified Strong pick
--    counts as Ready.
-- 5. Health for admins (lead_lookup_health), the report by match strength,
--    and Strong-ready leads claimed first by operators.
--
-- Nothing here forwards a lead or writes raw_lead_cache.phone.

CREATE SCHEMA IF NOT EXISTS private;

-- 1. Queue columns -------------------------------------------------------------
ALTER TABLE public.lead_enrichments
  ADD COLUMN IF NOT EXISTS next_attempt_at timestamptz,
  ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'apify',
  ADD COLUMN IF NOT EXISTS people_found integer,
  ADD COLUMN IF NOT EXISTS search_key text;

ALTER TABLE public.lead_enrichments
  DROP CONSTRAINT IF EXISTS lead_enrichments_source_check,
  ADD CONSTRAINT lead_enrichments_source_check CHECK (source IN ('apify', 'people_book')),
  DROP CONSTRAINT IF EXISTS lead_enrichments_people_found_check,
  ADD CONSTRAINT lead_enrichments_people_found_check
    CHECK (people_found IS NULL OR people_found >= 0);

COMMENT ON COLUMN public.lead_enrichments.next_attempt_at IS
  'A failed or deferred lookup is not claimed before this time (back-off).';
COMMENT ON COLUMN public.lead_enrichments.source IS
  'Where the results came from: apify (a TruePeopleSearch run) or people_book (an earlier search).';
COMMENT ON COLUMN public.lead_enrichments.people_found IS
  'People the search returned (0 = nobody on TruePeopleSearch); NULL when not searched.';
COMMENT ON COLUMN public.lead_enrichments.search_key IS
  'The normalised search text ("first last,city,st"), the People Book key.';

-- Ready also covers a Strong pick whose number CS verified earlier.
DROP INDEX IF EXISTS public.idx_lead_enrichments_ready;
ALTER TABLE public.lead_enrichments DROP COLUMN IF EXISTS ready;
ALTER TABLE public.lead_enrichments
  ADD COLUMN ready boolean
    GENERATED ALWAYS AS (
      best_match IS NOT DISTINCT FROM 'Strong'
      AND best_phone IS NOT NULL
      AND coalesce(line_check ->> 'status', '') IN ('active', 'verified')
    ) STORED;
COMMENT ON COLUMN public.lead_enrichments.ready IS
  'Strong match with an active (or CS-verified) mobile number: ready to check and forward.';
CREATE INDEX IF NOT EXISTS idx_lead_enrichments_ready
  ON public.lead_enrichments (raw_lead_cache_id)
  WHERE ready;

-- 2. Claim with back-off, 3 tries and a cap on runs at once ---------------------
DROP FUNCTION IF EXISTS public.claim_leads_for_enrichment(integer);

CREATE OR REPLACE FUNCTION public.claim_leads_for_enrichment(
  batch_size integer DEFAULT 5,
  max_runs integer DEFAULT 2
)
RETURNS TABLE (
  lead_id uuid,
  full_name text,
  poster_city text,
  neighborhood text,
  account_area text,
  attempt integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_limit integer := least(greatest(coalesce(batch_size, 5), 1), 50);
  v_runs integer := least(greatest(coalesce(max_runs, 2), 1), 10);
  v_stale timestamptz := now() - interval '15 minutes';
  v_active integer;
BEGIN
  -- One claimer at a time, so two callers never both pass the run cap.
  PERFORM pg_advisory_xact_lock(hashtext('lead_enrichment_claim'));

  -- Leads worked in the meantime are skipped (any category, a phone, or no
  -- longer yes), whatever their wait.
  UPDATE public.lead_enrichments e
     SET status = 'skipped', claimed_at = NULL, next_attempt_at = NULL
    FROM public.raw_lead_cache r
   WHERE r.id = e.raw_lead_cache_id
     AND (e.status = 'pending'
          OR (e.status = 'failed' AND e.retry_count < 3)
          OR (e.status = 'processing' AND e.claimed_at < v_stale))
     AND (r.category IS NOT NULL
          OR coalesce(r.phone, '') <> ''
          OR r.lead IS DISTINCT FROM 'yes');

  -- A run that never reported back, out of tries.
  UPDATE public.lead_enrichments e
     SET status = 'failed',
         claimed_at = NULL,
         next_attempt_at = NULL,
         last_error = coalesce(e.last_error, 'Run did not report back')
   WHERE e.status = 'processing'
     AND e.claimed_at < v_stale
     AND e.retry_count >= 3;

  -- Runs still under way (a claim whose run id is not saved yet counts as one).
  SELECT count(DISTINCT coalesce(e.apify_run_id, ''))
    INTO v_active
    FROM public.lead_enrichments e
   WHERE e.status = 'processing'
     AND e.claimed_at >= v_stale;
  IF v_active >= v_runs THEN
    RETURN;
  END IF;

  RETURN QUERY
  WITH picked AS (
    SELECT e.raw_lead_cache_id AS id
      FROM public.lead_enrichments e
     WHERE (e.status = 'pending'
            AND (e.next_attempt_at IS NULL OR e.next_attempt_at <= now()))
        OR (e.status = 'failed' AND e.retry_count < 3
            AND (e.next_attempt_at IS NULL OR e.next_attempt_at <= now()))
        OR (e.status = 'processing' AND e.claimed_at < v_stale AND e.retry_count < 3)
     ORDER BY e.created_at, e.raw_lead_cache_id
     LIMIT v_limit
     FOR UPDATE SKIP LOCKED
  ), claimed AS (
    UPDATE public.lead_enrichments e
       SET retry_count = e.retry_count + CASE WHEN e.status = 'processing' THEN 1 ELSE 0 END,
           status = 'processing',
           claimed_at = now(),
           next_attempt_at = NULL,
           apify_run_id = NULL
      FROM picked p
     WHERE e.raw_lead_cache_id = p.id
    RETURNING e.raw_lead_cache_id AS id, e.retry_count AS tries
  )
  SELECT c.id,
         r.data ->> 'Account Name',
         r.data ->> 'Poster City',
         r.data ->> 'Sub Area / Neighborhood',
         r.data ->> 'Account Area',
         c.tries
    FROM claimed c
    JOIN public.raw_lead_cache r ON r.id = c.id;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_leads_for_enrichment(integer, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_leads_for_enrichment(integer, integer) TO service_role;

-- 3. People Book ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.people_book (
  search_key text PRIMARY KEY
    CONSTRAINT people_book_search_key_check CHECK (length(search_key) BETWEEN 3 AND 300),
  people jsonb NOT NULL DEFAULT '[]'::jsonb
    CONSTRAINT people_book_people_array CHECK (jsonb_typeof(people) = 'array'),
  people_count integer NOT NULL DEFAULT 0
    CONSTRAINT people_book_people_count_check CHECK (people_count >= 0),
  searched_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz NOT NULL DEFAULT now(),
  hits integer NOT NULL DEFAULT 0
    CONSTRAINT people_book_hits_check CHECK (hits >= 0),
  source_run_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.people_book IS
  'People found per search text by the automatic lookup, reused for repeat posters. Service role only; rows unused for 12 months are deleted nightly.';

CREATE INDEX IF NOT EXISTS idx_people_book_last_used ON public.people_book (last_used_at);

ALTER TABLE public.people_book ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.people_book FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.people_book TO service_role;

-- Saves searches (up to 50 per call). Keeps hits and created_at.
CREATE OR REPLACE FUNCTION public.people_book_save(p_entries jsonb)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_n integer;
BEGIN
  IF jsonb_typeof(coalesce(p_entries, 'null'::jsonb)) IS DISTINCT FROM 'array' THEN
    RETURN 0;
  END IF;
  INSERT INTO public.people_book AS b (search_key, people, people_count, searched_at, last_used_at, source_run_id)
  SELECT DISTINCT ON (x ->> 'search_key')
         x ->> 'search_key',
         CASE WHEN jsonb_typeof(x -> 'people') = 'array' THEN x -> 'people' ELSE '[]'::jsonb END,
         greatest(coalesce((x ->> 'people_count')::integer, 0), 0),
         now(), now(),
         nullif(x ->> 'source_run_id', '')
    FROM (SELECT x FROM jsonb_array_elements(p_entries) AS t(x) LIMIT 50) s
   WHERE length(coalesce(x ->> 'search_key', '')) BETWEEN 3 AND 300
  ON CONFLICT (search_key) DO UPDATE
     SET people = EXCLUDED.people,
         people_count = EXCLUDED.people_count,
         searched_at = now(),
         last_used_at = now(),
         source_run_id = EXCLUDED.source_run_id;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END;
$$;

-- Marks searches answered from the book.
CREATE OR REPLACE FUNCTION public.people_book_touch(p_keys text[])
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_n integer;
BEGIN
  UPDATE public.people_book
     SET hits = hits + 1, last_used_at = now()
   WHERE search_key = ANY ((coalesce(p_keys, '{}'::text[]))[1:50]);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END;
$$;

REVOKE ALL ON FUNCTION public.people_book_save(jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.people_book_touch(text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.people_book_save(jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.people_book_touch(text[]) TO service_role;

-- 4. Number verdicts from CS outcomes ------------------------------------------
-- Reached: the customer answered, so the number belongs to them.
CREATE OR REPLACE FUNCTION private.cs_status_reached(p_status text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT p_status IN (
    'cx_interested', 'interested', 'converted', 'closed_won', 'need_follow_up', 'follow_up',
    'cx_not_interested', 'not_interested', 'already_got_someone', 'already_done',
    'already_received_before', 'small_service', 'out_of_base', 'wrong_service'
  );
$$;

-- Bad: the number is wrong or the lead was.
CREATE OR REPLACE FUNCTION private.cs_status_bad_number(p_status text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT p_status IN (
    'wrong_number', 'undeliver', 'wrong_person', 'wrong_lead', 'service_provider_himself'
  );
$$;

-- The latest decisive CS outcome per number: verified (reached, last 12
-- months) or blocked (bad, any time). Uses the lead_ai_phone indexes.
CREATE OR REPLACE FUNCTION public.lead_lookup_number_verdicts(p_digits text[])
RETURNS TABLE (digits text, verdict text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH wanted AS (
    SELECT DISTINCT d, '+1' || d AS e164
      FROM unnest(coalesce(p_digits, '{}'::text[])) AS d
     WHERE d ~ '^[0-9]{10}$'
     LIMIT 200
  ), outcomes AS (
    SELECT w.d, q.cs_status::text AS s, q.updated_at
      FROM wanted w
      JOIN public.qualified_leads q ON public.lead_ai_phone(q.customer_number) = w.e164
    UNION ALL
    SELECT w.d, q.cs_status::text, q.updated_at
      FROM wanted w
      JOIN public.qualified_leads q ON public.lead_ai_phone(q.customer_number_2) = w.e164
  ), latest AS (
    SELECT DISTINCT ON (o.d) o.d, o.s, o.updated_at
      FROM outcomes o
     WHERE private.cs_status_reached(o.s) OR private.cs_status_bad_number(o.s)
     ORDER BY o.d, o.updated_at DESC
  )
  SELECT l.d,
         CASE WHEN private.cs_status_bad_number(l.s) THEN 'blocked' ELSE 'verified' END
    FROM latest l
   WHERE private.cs_status_bad_number(l.s)
      OR l.updated_at > now() - interval '365 days';
$$;

REVOKE ALL ON FUNCTION public.lead_lookup_number_verdicts(text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.lead_lookup_number_verdicts(text[]) TO service_role;

-- The bad-number list the smart pick already uses follows the same rule.
CREATE OR REPLACE FUNCTION public.lead_lookup_bad_numbers(p_digits text[])
RETURNS SETOF text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT v.digits FROM public.lead_lookup_number_verdicts(p_digits) v WHERE v.verdict = 'blocked';
$$;

REVOKE ALL ON FUNCTION public.lead_lookup_bad_numbers(text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.lead_lookup_bad_numbers(text[]) TO service_role;

-- Verdicts for one lead's found numbers, for the Lead Details chips. Only the
-- verdict is returned, never the earlier lead.
CREATE OR REPLACE FUNCTION public.lead_lookup_phone_verdicts(p_raw_id uuid)
RETURNS TABLE (digits text, verdict text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF auth.uid() IS NULL
     OR NOT (public.current_user_has_role_text('admin')
             OR public.current_user_has_role_text('sub_admin')
             OR public.current_user_has_role_text('maturing')) THEN
    RAISE EXCEPTION 'Lead lookup access required' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT v.digits, v.verdict
    FROM public.lead_lookup_number_verdicts(ARRAY(
      SELECT DISTINCT ph ->> 'digits'
        FROM public.lead_enrichments e,
             jsonb_array_elements(e.candidates) AS c,
             jsonb_array_elements(CASE WHEN jsonb_typeof(c -> 'phones') = 'array'
                                       THEN c -> 'phones' ELSE '[]'::jsonb END) AS ph
       WHERE e.raw_lead_cache_id = p_raw_id
       LIMIT 200
    )) v;
END;
$$;

REVOKE ALL ON FUNCTION public.lead_lookup_phone_verdicts(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lead_lookup_phone_verdicts(uuid) TO authenticated;

-- 5. Health for admins ---------------------------------------------------------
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
       WHERE status = 'failed' AND updated_at > now() - interval '1 hour'),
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

REVOKE ALL ON FUNCTION public.lead_lookup_health() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lead_lookup_health() TO authenticated;

-- 6. Report: outcomes by match strength and answers from the People Book ---------
CREATE OR REPLACE FUNCTION public.report_lead_lookup(
  p_from timestamptz DEFAULT NULL,
  p_to timestamptz DEFAULT NULL
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  WITH forwarded AS (
    SELECT q.cs_status::text AS status,
           q.created_by,
           q.raw_lead_cache_id,
           CASE WHEN q.number_source = 'auto_lookup' THEN 'auto_lookup' ELSE 'other' END AS src,
           CASE WHEN q.number_source = 'auto_lookup' THEN coalesce(q.lookup_match, 'Unknown') END
             AS strength
    FROM public.qualified_leads q
    WHERE (p_from IS NULL OR q.assigned_at >= p_from)
      AND (p_to IS NULL OR q.assigned_at < p_to)
  )
  SELECT jsonb_build_object(
    'lookups', (
      SELECT COALESCE(jsonb_object_agg(status, n), '{}'::jsonb)
      FROM (
        SELECT e.status, count(*) AS n
        FROM public.lead_enrichments e
        WHERE (p_from IS NULL OR e.created_at >= p_from)
          AND (p_to IS NULL OR e.created_at < p_to)
        GROUP BY e.status
      ) s
    ),
    'from_book', (
      SELECT count(*)
      FROM public.lead_enrichments e
      WHERE e.source = 'people_book'
        AND (p_from IS NULL OR e.created_at >= p_from)
        AND (p_to IS NULL OR e.created_at < p_to)
    ),
    'forwarded', (
      SELECT COALESCE(jsonb_object_agg(src, n), '{}'::jsonb)
      FROM (SELECT src, count(*) AS n FROM forwarded GROUP BY src) s
    ),
    'outcomes', (
      SELECT COALESCE(jsonb_object_agg(src, statuses), '{}'::jsonb)
      FROM (
        SELECT src, jsonb_object_agg(status, n) AS statuses
        FROM (SELECT src, status, count(*) AS n FROM forwarded GROUP BY src, status) s
        GROUP BY src
      ) t
    ),
    'by_strength', (
      SELECT COALESCE(jsonb_object_agg(strength, statuses), '{}'::jsonb)
      FROM (
        SELECT strength, jsonb_object_agg(status, n) AS statuses
        FROM (
          SELECT strength, status, count(*) AS n
          FROM forwarded WHERE strength IS NOT NULL GROUP BY strength, status
        ) s
        GROUP BY strength
      ) t
    ),
    'by_user', (
      SELECT COALESCE(jsonb_agg(u ORDER BY (u ->> 'auto_lookup')::int DESC,
                                       (u ->> 'other')::int DESC), '[]'::jsonb)
      FROM (
        SELECT jsonb_build_object(
          'user_id', f.created_by,
          'name', COALESCE(p.full_name, p.email, 'Unknown'),
          'auto_lookup', count(*) FILTER (WHERE f.src = 'auto_lookup'),
          'other', count(*) FILTER (WHERE f.src = 'other')
        ) AS u
        FROM forwarded f
        LEFT JOIN public.profiles p ON p.user_id = f.created_by
        WHERE f.created_by IS NOT NULL
        GROUP BY f.created_by, p.full_name, p.email
        HAVING count(*) FILTER (WHERE f.src = 'auto_lookup') > 0
      ) x
    )
  );
$$;

REVOKE ALL ON FUNCTION public.report_lead_lookup(timestamptz, timestamptz) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.report_lead_lookup(timestamptz, timestamptz)
  TO authenticated, service_role;

-- 7. Operators claim Strong-ready leads right after leads with a phone ----------
CREATE OR REPLACE FUNCTION public.assign_raw_leads_to_me(p_limit integer)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _uid uuid := auth.uid();
  _n   integer;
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

REVOKE EXECUTE ON FUNCTION public.assign_raw_leads_to_me(integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.assign_raw_leads_to_me(integer) TO authenticated;

-- 8. Cron: claim only what is due; nightly People Book clean-up ------------------
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron')
    AND EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_net') THEN
    PERFORM cron.unschedule('lead-enrichment-batch')
      WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'lead-enrichment-batch');
    PERFORM cron.schedule('lead-enrichment-batch', '*/2 * * * *', $cron$
      SELECT net.http_post(
        url := (SELECT decrypted_secret FROM vault.decrypted_secrets
                WHERE name = 'lead_enrichment_url'),
        headers := jsonb_build_object(
          'Content-Type', 'application/json',
          'Authorization', 'Bearer ' || (SELECT decrypted_secret FROM vault.decrypted_secrets
                                         WHERE name = 'lead_enrichment_key')),
        body := '{}'::jsonb,
        timeout_milliseconds := 30000)
      WHERE EXISTS (SELECT 1 FROM vault.decrypted_secrets WHERE name = 'lead_enrichment_url')
        AND EXISTS (SELECT 1 FROM vault.decrypted_secrets WHERE name = 'lead_enrichment_key')
        AND EXISTS (
          SELECT 1 FROM public.lead_enrichments
          WHERE (status = 'pending' AND (next_attempt_at IS NULL OR next_attempt_at <= now()))
             OR (status = 'failed' AND retry_count < 3
                 AND (next_attempt_at IS NULL OR next_attempt_at <= now()))
             OR (status = 'processing' AND claimed_at < now() - interval '15 minutes')
        );
    $cron$);
  END IF;

  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.unschedule('people-book-cleanup')
      WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'people-book-cleanup');
    PERFORM cron.schedule('people-book-cleanup', '52 3 * * *', $cron$
      DELETE FROM public.people_book WHERE last_used_at < now() - interval '365 days';
    $cron$);
  END IF;
END $$;
