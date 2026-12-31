-- AI usage log: one row per OpenAI call, so each feature's tokens and failures
-- can be seen. Holds counts only: no prompts, answers, customer data or error text.
--
-- Written by the server with the service role. The app has no access. Rows older
-- than 90 days are deleted nightly. Idempotent.
--
-- Read it: SELECT * FROM public.ai_usage_daily ORDER BY day DESC, input_tokens DESC;
-- ROLLBACK: SELECT cron.unschedule('ai-usage-log-cleanup');
--   DROP VIEW public.ai_usage_daily; DROP TABLE public.ai_usage_log;
--   The CRM functions keep working without the table.

CREATE TABLE IF NOT EXISTS public.ai_usage_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  feature text NOT NULL,
  model text,
  status integer NOT NULL,
  input_tokens integer NOT NULL DEFAULT 0,
  cached_tokens integer NOT NULL DEFAULT 0,
  output_tokens integer NOT NULL DEFAULT 0,
  error_kind text CHECK (error_kind IN ('no_credits', 'rate_limited', 'other'))
);
CREATE INDEX IF NOT EXISTS ai_usage_log_created_at_idx ON public.ai_usage_log (created_at);

ALTER TABLE public.ai_usage_log ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.ai_usage_log FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON public.ai_usage_log TO service_role;

CREATE OR REPLACE VIEW public.ai_usage_daily WITH (security_invoker = true) AS
SELECT (created_at AT TIME ZONE 'UTC')::date AS day, feature, model,
  count(*) AS calls,
  count(*) FILTER (WHERE error_kind IS NOT NULL) AS failed_calls,
  count(*) FILTER (WHERE error_kind = 'no_credits') AS no_credit_calls,
  sum(input_tokens) AS input_tokens, sum(cached_tokens) AS cached_tokens,
  sum(output_tokens) AS output_tokens
FROM public.ai_usage_log
GROUP BY 1, 2, 3;
REVOKE ALL ON public.ai_usage_daily FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.ai_usage_daily TO service_role;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.schedule('ai-usage-log-cleanup', '43 3 * * *',
      $cron$DELETE FROM public.ai_usage_log WHERE created_at < now() - interval '90 days'$cron$);
  END IF;
END $$;
