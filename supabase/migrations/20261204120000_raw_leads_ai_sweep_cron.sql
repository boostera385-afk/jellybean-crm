-- Scheduled AI check for Raw Leads.
--
-- Every minute, ask the CRM to classify the newest unchecked New leads (up to
-- 50 per run) so the AI Yes/No no longer waits for someone to keep a Raw Leads
-- page open with 50+ unchecked posts. The CRM route reuses the page's
-- classifier, saved prompt and claims, so both can run at the same time.
--
-- The job does nothing until both Vault secrets exist:
--   raw_leads_ai_sweep_url  e.g. https://<crm-host>/api/public/raw-leads-ai-sweep
--   raw_leads_ai_sweep_key  same value as the CRM's RAW_LEADS_AI_SWEEP_SECRET
-- It also skips a minute when there is nothing to check.

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron')
    AND EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_net') THEN
    PERFORM cron.unschedule('raw-leads-ai-sweep')
      WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'raw-leads-ai-sweep');
    PERFORM cron.schedule('raw-leads-ai-sweep', '* * * * *', $cron$
      SELECT net.http_post(
        url := (SELECT decrypted_secret FROM vault.decrypted_secrets
                WHERE name = 'raw_leads_ai_sweep_url'),
        headers := jsonb_build_object(
          'Content-Type', 'application/json',
          'Authorization', 'Bearer ' || (SELECT decrypted_secret FROM vault.decrypted_secrets
                                         WHERE name = 'raw_leads_ai_sweep_key')),
        body := '{}'::jsonb,
        timeout_milliseconds := 55000)
      WHERE EXISTS (SELECT 1 FROM vault.decrypted_secrets WHERE name = 'raw_leads_ai_sweep_url')
        AND EXISTS (SELECT 1 FROM vault.decrypted_secrets WHERE name = 'raw_leads_ai_sweep_key')
        AND EXISTS (
          SELECT 1 FROM public.raw_lead_cache
          WHERE category IS NULL AND lead IS NULL AND duplicate_detected = false
            AND captured_at >= now() - interval '3 days'
        );
    $cron$);
  END IF;
END $$;
