-- Lead enrichment queue (Phase 2 of CLAUDE_BUILD_PLAN.md).
--
-- AI "yes" leads with no phone are queued for an automatic lookup. Results
-- live in a small side table, not on public.raw_lead_cache, which is the
-- largest and busiest table and is kept out of Realtime on purpose.
--
-- Flow: raw lead becomes yes with no phone -> trigger queues a pending row ->
-- cron (every 2 minutes) calls the batch-enricher Edge Function -> it claims
-- rows with public.claim_leads_for_enrichment() -> apify-webhook writes the
-- results back. Nothing here forwards a lead or writes raw_lead_cache.phone.
--
-- The cron job does nothing until both Vault secrets exist:
--   lead_enrichment_url  https://<project>.supabase.co/functions/v1/batch-enricher
--   lead_enrichment_key  same value as the LEAD_ENRICHMENT_KEY function secret

CREATE SCHEMA IF NOT EXISTS private;

-- 1. Queue and results table ------------------------------------------------
CREATE TABLE IF NOT EXISTS public.lead_enrichments (
  raw_lead_cache_id uuid PRIMARY KEY
    REFERENCES public.raw_lead_cache(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'pending'
    CONSTRAINT lead_enrichments_status_check
    CHECK (status IN ('pending', 'processing', 'completed', 'not_found', 'failed', 'skipped')),
  retry_count integer NOT NULL DEFAULT 0
    CONSTRAINT lead_enrichments_retry_count_check CHECK (retry_count >= 0),
  phones jsonb NOT NULL DEFAULT '[]'::jsonb
    CONSTRAINT lead_enrichments_phones_array CHECK (jsonb_typeof(phones) = 'array'),
  emails jsonb NOT NULL DEFAULT '[]'::jsonb
    CONSTRAINT lead_enrichments_emails_array CHECK (jsonb_typeof(emails) = 'array'),
  addresses jsonb NOT NULL DEFAULT '[]'::jsonb
    CONSTRAINT lead_enrichments_addresses_array CHECK (jsonb_typeof(addresses) = 'array'),
  candidates jsonb NOT NULL DEFAULT '[]'::jsonb
    CONSTRAINT lead_enrichments_candidates_array CHECK (jsonb_typeof(candidates) = 'array'),
  apify_run_id text,
  claimed_at timestamptz,
  enriched_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.lead_enrichments IS
  'Automatic lookup queue and results for AI yes leads with no phone. One row per raw_lead_cache row. Rows older than 90 days are deleted nightly.';

-- Rows the claim can still pick, oldest first.
CREATE INDEX IF NOT EXISTS idx_lead_enrichments_claimable
  ON public.lead_enrichments (status, created_at)
  WHERE status IN ('pending', 'failed', 'processing');

-- The webhook finds a run's rows by run id.
CREATE INDEX IF NOT EXISTS idx_lead_enrichments_run
  ON public.lead_enrichments (apify_run_id)
  WHERE apify_run_id IS NOT NULL;

-- Nightly 90-day clean-up.
CREATE INDEX IF NOT EXISTS idx_lead_enrichments_created_at
  ON public.lead_enrichments (created_at);

DROP TRIGGER IF EXISTS lead_enrichments_updated_at ON public.lead_enrichments;
CREATE TRIGGER lead_enrichments_updated_at
  BEFORE UPDATE ON public.lead_enrichments
  FOR EACH ROW EXECUTE FUNCTION public.tg_set_updated_at();

-- 2. Access: read for admin, sub_admin, maturing; writes by service role ----
ALTER TABLE public.lead_enrichments ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.lead_enrichments FROM anon, authenticated;
GRANT SELECT ON TABLE public.lead_enrichments TO authenticated;
GRANT ALL ON TABLE public.lead_enrichments TO service_role;

DROP POLICY IF EXISTS "lead_enrichments: lookup roles read" ON public.lead_enrichments;
CREATE POLICY "lead_enrichments: lookup roles read" ON public.lead_enrichments
  FOR SELECT TO authenticated
  USING (
    (SELECT public.current_user_has_role_text('admin'))
    OR (SELECT public.current_user_has_role_text('sub_admin'))
    OR (SELECT public.current_user_has_role_text('maturing'))
  );

-- 3. Queue trigger: watches lead only ---------------------------------------
-- BEFORE triggers on raw_lead_cache (fill_known, set_aside, route_duplicates)
-- have already run, so a known phone or a set-aside category is visible here.
-- A lead that later gets a phone or a category is skipped by the claim.
CREATE OR REPLACE FUNCTION private.tg_raw_lead_cache_queue_enrichment()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.lead_enrichments (raw_lead_cache_id)
  VALUES (NEW.id)
  ON CONFLICT (raw_lead_cache_id) DO NOTHING;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION private.tg_raw_lead_cache_queue_enrichment() FROM PUBLIC;

DROP TRIGGER IF EXISTS raw_lead_cache_queue_enrichment ON public.raw_lead_cache;
CREATE TRIGGER raw_lead_cache_queue_enrichment
  AFTER INSERT OR UPDATE OF lead ON public.raw_lead_cache
  FOR EACH ROW
  WHEN (
    NEW.lead = 'yes'
    AND NEW.category IS NULL
    AND coalesce(NEW.phone, '') = ''
    AND coalesce(NEW.duplicate_detected, false) = false
  )
  EXECUTE FUNCTION private.tg_raw_lead_cache_queue_enrichment();

-- 4. Claim a batch -----------------------------------------------------------
-- Claimable: pending; failed with fewer than 2 retries; processing for more
-- than 15 minutes (a run that never reported back) with fewer than 2 retries.
-- Leads worked in the meantime (phone, any category including not_found, or
-- no longer yes) are marked skipped first. Stuck rows out of retries fail.
-- SKIP LOCKED: two callers never get the same lead.
CREATE OR REPLACE FUNCTION public.claim_leads_for_enrichment(batch_size integer DEFAULT 20)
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
  v_limit integer := least(greatest(coalesce(batch_size, 20), 1), 50);
  v_stale timestamptz := now() - interval '15 minutes';
BEGIN
  UPDATE public.lead_enrichments e
     SET status = 'skipped', claimed_at = NULL
    FROM public.raw_lead_cache r
   WHERE r.id = e.raw_lead_cache_id
     AND (e.status = 'pending'
          OR (e.status = 'failed' AND e.retry_count < 2)
          OR (e.status = 'processing' AND e.claimed_at < v_stale))
     AND (r.category IS NOT NULL
          OR coalesce(r.phone, '') <> ''
          OR r.lead IS DISTINCT FROM 'yes');

  UPDATE public.lead_enrichments e
     SET status = 'failed',
         claimed_at = NULL,
         last_error = coalesce(e.last_error, 'Run did not report back')
   WHERE e.status = 'processing'
     AND e.claimed_at < v_stale
     AND e.retry_count >= 2;

  RETURN QUERY
  WITH picked AS (
    SELECT e.raw_lead_cache_id AS id
      FROM public.lead_enrichments e
     WHERE e.status = 'pending'
        OR (e.status = 'failed' AND e.retry_count < 2)
        OR (e.status = 'processing' AND e.claimed_at < v_stale AND e.retry_count < 2)
     ORDER BY e.created_at, e.raw_lead_cache_id
     LIMIT v_limit
     FOR UPDATE SKIP LOCKED
  ), claimed AS (
    UPDATE public.lead_enrichments e
       SET retry_count = e.retry_count + CASE WHEN e.status = 'processing' THEN 1 ELSE 0 END,
           status = 'processing',
           claimed_at = now(),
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

REVOKE ALL ON FUNCTION public.claim_leads_for_enrichment(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_leads_for_enrichment(integer) TO service_role;

-- 5. Realtime: the small results table only ---------------------------------
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime')
    AND NOT EXISTS (
      SELECT 1 FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime' AND schemaname = 'public'
        AND tablename = 'lead_enrichments'
    ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.lead_enrichments;
  END IF;
END $$;

-- 6. Cron jobs (same pattern as raw-leads-ai-sweep) -------------------------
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
          WHERE status = 'pending'
             OR (status = 'failed' AND retry_count < 2)
             OR (status = 'processing' AND claimed_at < now() - interval '15 minutes')
        );
    $cron$);
  END IF;

  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.unschedule('lead-enrichments-cleanup')
      WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'lead-enrichments-cleanup');
    PERFORM cron.schedule('lead-enrichments-cleanup', '47 3 * * *', $cron$
      DELETE FROM public.lead_enrichments WHERE created_at < now() - interval '90 days';
    $cron$);
  END IF;
END $$;

-- 7. Backfill: last 3 days of unworked yes leads with no phone --------------
INSERT INTO public.lead_enrichments (raw_lead_cache_id)
SELECT r.id
  FROM public.raw_lead_cache r
 WHERE r.lead = 'yes'
   AND r.category IS NULL
   AND coalesce(r.phone, '') = ''
   AND coalesce(r.duplicate_detected, false) = false
   AND r.captured_at >= now() - interval '3 days'
ON CONFLICT (raw_lead_cache_id) DO NOTHING;
