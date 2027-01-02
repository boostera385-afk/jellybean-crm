-- People directory: look among the people we already paid for before paying again.
--
-- One search returns several people; the People Book finds them again only for the
-- same name and place. people_directory has one row per person, so a person who came
-- back in somebody else's search can answer their own post later, at no cost.
-- The rules are in supabase/functions/_shared/people-directory.ts.
--
-- 1. The table. Service role only: no screen, no list, no export. People unused for
--    12 months are deleted nightly, as in the People Book.
-- 2. lead_enrichments.source may be 'people_directory'.
-- 3. The AI mature bot never sends such a lead by itself (we may not have saved a
--    second person with that name in that city), unless CS history confirms the
--    number. The lead goes to the team at once ("saved_person").
-- 4. Counts for the health check and the report.

-- 1. Table ------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.people_directory (
  name_key text NOT NULL CHECK (length(name_key) BETWEEN 3 AND 200),
  place_key text NOT NULL CHECK (length(place_key) BETWEEN 4 AND 120),
  person_key text NOT NULL CHECK (person_key ~ '^[0-9]{10}$'),
  person jsonb NOT NULL CHECK (jsonb_typeof(person) = 'object'),
  found_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz NOT NULL DEFAULT now(),
  source_run_id text,
  PRIMARY KEY (name_key, place_key, person_key)
);
COMMENT ON TABLE public.people_directory IS
  'People returned by paid searches, one row per person ("first last", "city,st", first number). Service role only; deleted after 12 months unused.';
CREATE INDEX IF NOT EXISTS idx_people_directory_last_used
  ON public.people_directory (last_used_at);
ALTER TABLE public.people_directory ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.people_directory FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.people_directory TO service_role;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.unschedule('people-directory-cleanup')
      WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'people-directory-cleanup');
    PERFORM cron.schedule('people-directory-cleanup', '54 3 * * *', $cron$
      DELETE FROM public.people_directory WHERE last_used_at < now() - interval '365 days';
    $cron$);
  END IF;
END $$;

-- 2. Source -----------------------------------------------------------------------
ALTER TABLE public.lead_enrichments
  DROP CONSTRAINT IF EXISTS lead_enrichments_source_check,
  ADD CONSTRAINT lead_enrichments_source_check
    CHECK (source IN ('apify', 'people_book', 'people_directory'));
COMMENT ON COLUMN public.lead_enrichments.source IS
  'Where the results came from: apify (a paid search), people_book (the same search earlier) or people_directory (a person from another search).';

-- 3. AI mature bot ----------------------------------------------------------------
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

CREATE OR REPLACE FUNCTION private.tg_ai_mature_return_now()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_settings jsonb := private.ai_mature_settings();
  v_reason text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.raw_lead_cache r
     WHERE r.id = NEW.raw_lead_cache_id AND r.category IS NULL
       AND r.assigned_to = (v_settings ->> 'userId')::uuid
       AND coalesce(btrim(r.phone), '') = '') THEN
    RETURN NULL;
  END IF;

  IF NEW.status = 'skipped' OR (NEW.status = 'failed' AND NEW.retry_count >= 3) THEN
    UPDATE public.raw_lead_cache r
       SET assigned_to = NULL, assigned_myself_at = NULL
     WHERE r.id = NEW.raw_lead_cache_id;
    RETURN NULL;
  END IF;

  IF NEW.status = 'not_found' THEN
    v_reason := 'no_match';
  ELSIF NEW.status = 'completed' AND NEW.smart_checked_at IS NOT NULL THEN
    v_reason := CASE
      WHEN NEW.best_match IS NULL THEN 'no_match'
      WHEN NOT coalesce(v_settings -> 'matches', '["Strong"]'::jsonb) ? NEW.best_match
        THEN lower(NEW.best_match) || '_match'
      WHEN NEW.line_check ->> 'status' = 'none_active' THEN 'no_active_number'
      WHEN NEW.line_check ->> 'status' = 'no_mobile' THEN 'no_mobile'
      WHEN NEW.source = 'people_directory' THEN 'saved_person'
    END;
  END IF;
  IF v_reason IS NULL OR private.ai_mature_trusted_phone(NEW.raw_lead_cache_id) IS NOT NULL THEN
    RETURN NULL;
  END IF;

  -- Recording "left for the team" gives the lead back (trigger ai_mature_release).
  PERFORM public.ai_mature_record(NEW.raw_lead_cache_id, v_reason, jsonb_build_object(
    'bestMatch', NEW.best_match, 'bestPhone', NEW.best_phone,
    'lineStatus', NEW.line_check ->> 'status', 'peopleFound', NEW.people_found));
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  -- Never lose a lookup result: the bot's next run or the reserve job does it.
  RAISE WARNING 'ai_mature_return_now: %', SQLERRM;
  RETURN NULL;
END;
$$;

-- 4. Health and report ------------------------------------------------------------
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
    -- Searches that found people in 24 hours, and those where the best person has
    -- neither the lead's first nor last name: the search site answered wrongly.
    'found_24h', (
      SELECT count(*) FROM public.lead_enrichments
       WHERE source = 'apify' AND status = 'completed' AND smart_checked_at IS NOT NULL
         AND enriched_at > now() - interval '24 hours'),
    'strangers_24h', (
      SELECT count(*) FROM public.lead_enrichments
       WHERE source = 'apify' AND status = 'completed' AND smart_checked_at IS NOT NULL
         AND enriched_at > now() - interval '24 hours'
         AND best_reasons::text !~ '(first|last) name'),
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
    'from_directory_24h', (
      SELECT count(*) FROM public.lead_enrichments
       WHERE source = 'people_directory' AND enriched_at > now() - interval '24 hours'),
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
    'from_directory', (
      SELECT count(*)
      FROM public.lead_enrichments e
      WHERE e.source = 'people_directory'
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
