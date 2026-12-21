-- JellyJar version tracking per Incogniton profile.
--
-- From JellyJar 7.5.0 every request to the Nextdoor webhook carries
-- client = { extensionVersion, incogAccount, accountArea }, and a run cannot
-- start without the Incogniton profile name. The webhook records one row per
-- profile name here (record_extension_heartbeat, service role only). Older
-- builds send no version; for them the name comes from the captured rows and
-- the version stays NULL, which Browser Profiles shows as "older than 7.5.0".
--
-- Browser Profiles links a row to public.incogniton_profiles by name (case and
-- spacing ignored). Rows not seen for 90 days are deleted nightly.

CREATE TABLE IF NOT EXISTS public.extension_heartbeats (
  account_key text PRIMARY KEY
    CONSTRAINT extension_heartbeats_account_key_check CHECK (length(account_key) BETWEEN 1 AND 200),
  incog_account text NOT NULL,
  extension_version text
    CONSTRAINT extension_heartbeats_version_check
    CHECK (extension_version IS NULL OR extension_version ~ '^[0-9]{1,4}(\.[0-9]{1,4}){0,3}$'),
  account_area text,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  last_capture_at timestamptz,
  captures_day date,
  captures_today integer NOT NULL DEFAULT 0
    CONSTRAINT extension_heartbeats_captures_check CHECK (captures_today >= 0)
);

COMMENT ON TABLE public.extension_heartbeats IS
  'Last JellyJar report per Incogniton profile name: version, Account area, last seen and captures today (Pakistan day). Written by the Nextdoor webhook only.';

CREATE INDEX IF NOT EXISTS idx_extension_heartbeats_last_seen
  ON public.extension_heartbeats (last_seen_at);

ALTER TABLE public.extension_heartbeats ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.extension_heartbeats FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.extension_heartbeats TO authenticated;
GRANT ALL ON TABLE public.extension_heartbeats TO service_role;

-- The same roles as the Browser Profiles page.
DROP POLICY IF EXISTS "extension_heartbeats: profile roles read" ON public.extension_heartbeats;
CREATE POLICY "extension_heartbeats: profile roles read" ON public.extension_heartbeats
  FOR SELECT TO authenticated
  USING (
    (SELECT public.current_user_has_role_text('admin'))
    OR (SELECT public.current_user_has_role_text('sub_admin'))
    OR (SELECT public.current_user_has_role_text('scraping'))
    OR (SELECT public.current_user_has_role_text('acc_handler'))
    OR (SELECT public.current_user_has_role_text('maturing'))
  );

-- Name key: lower case, single spaces, trimmed.
CREATE OR REPLACE FUNCTION private.extension_account_key(p_name text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT nullif(lower(btrim(regexp_replace(coalesce(p_name, ''), '\s+', ' ', 'g'))), '');
$$;

-- One report from the webhook. A bad version string is stored as NULL.
CREATE OR REPLACE FUNCTION public.record_extension_heartbeat(
  p_incog_account text,
  p_version text,
  p_account_area text,
  p_captures integer DEFAULT 0
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_key text := left(private.extension_account_key(p_incog_account), 200);
  v_name text := left(btrim(regexp_replace(coalesce(p_incog_account, ''), '\s+', ' ', 'g')), 200);
  v_version text := CASE
    WHEN btrim(coalesce(p_version, '')) ~ '^[0-9]{1,4}(\.[0-9]{1,4}){0,3}$' THEN btrim(p_version)
  END;
  v_area text := nullif(left(btrim(coalesce(p_account_area, '')), 200), '');
  v_n integer := least(greatest(coalesce(p_captures, 0), 0), 10000);
  v_day date := (now() AT TIME ZONE 'Asia/Karachi')::date;
BEGIN
  IF v_key IS NULL THEN
    RETURN;
  END IF;
  INSERT INTO public.extension_heartbeats AS h
    (account_key, incog_account, extension_version, account_area,
     last_capture_at, captures_day, captures_today)
  VALUES
    (v_key, v_name, v_version, v_area,
     CASE WHEN v_n > 0 THEN now() END, v_day, v_n)
  ON CONFLICT (account_key) DO UPDATE
     SET incog_account = EXCLUDED.incog_account,
         extension_version = EXCLUDED.extension_version,
         account_area = coalesce(EXCLUDED.account_area, h.account_area),
         last_seen_at = now(),
         last_capture_at = CASE WHEN v_n > 0 THEN now() ELSE h.last_capture_at END,
         captures_day = v_day,
         captures_today = CASE WHEN h.captures_day = v_day THEN h.captures_today + v_n ELSE v_n END;
END;
$$;

REVOKE ALL ON FUNCTION public.record_extension_heartbeat(text, text, text, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_extension_heartbeat(text, text, text, integer)
  TO service_role;

-- Backfill: profiles that captured in the last 30 days, version unknown (they
-- run a build older than 7.5.0 until they report one).
INSERT INTO public.extension_heartbeats
  (account_key, incog_account, extension_version, account_area,
   first_seen_at, last_seen_at, last_capture_at)
SELECT private.extension_account_key(r.data ->> 'Incog Account'),
       left(btrim(regexp_replace(max(r.data ->> 'Incog Account'), '\s+', ' ', 'g')), 200),
       NULL,
       left(nullif(btrim(max(r.data ->> 'Account Area')), ''), 200),
       min(r.captured_at), max(r.captured_at), max(r.captured_at)
  FROM public.raw_lead_cache r
 WHERE r.captured_at > now() - interval '30 days'
   AND private.extension_account_key(r.data ->> 'Incog Account') IS NOT NULL
 GROUP BY 1
ON CONFLICT (account_key) DO NOTHING;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.unschedule('extension-heartbeats-cleanup')
      WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'extension-heartbeats-cleanup');
    PERFORM cron.schedule('extension-heartbeats-cleanup', '57 3 * * *', $cron$
      DELETE FROM public.extension_heartbeats WHERE last_seen_at < now() - interval '90 days';
    $cron$);
  END IF;
END $$;
