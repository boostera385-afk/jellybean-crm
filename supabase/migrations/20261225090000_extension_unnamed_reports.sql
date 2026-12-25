-- Posts that JellyJar sent without an Incogniton profile name.
--
-- extension_heartbeats is keyed by profile name, so these posts could not be
-- counted there and their JellyJar version was lost. The webhook adds them up
-- here per Pakistan day and version ('' = a build older than 7.5.0, which
-- sends no version). Browser Profiles shows today's count. Kept for 90 days.

CREATE TABLE IF NOT EXISTS public.extension_unnamed_reports (
  day date NOT NULL,
  version text NOT NULL DEFAULT ''
    CONSTRAINT extension_unnamed_reports_version_check
    CHECK (version = '' OR version ~ '^[0-9]{1,4}(\.[0-9]{1,4}){0,3}$'),
  captures integer NOT NULL DEFAULT 0
    CONSTRAINT extension_unnamed_reports_captures_check CHECK (captures >= 0),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (day, version)
);

COMMENT ON TABLE public.extension_unnamed_reports IS
  'Posts received without an Incogniton profile name, per Pakistan day and JellyJar version (empty = older than 7.5.0). Written by the Nextdoor webhook only.';

ALTER TABLE public.extension_unnamed_reports ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.extension_unnamed_reports FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.extension_unnamed_reports TO authenticated;
GRANT ALL ON TABLE public.extension_unnamed_reports TO service_role;

-- The same roles as the Browser Profiles page.
DROP POLICY IF EXISTS "extension_unnamed_reports: profile roles read" ON public.extension_unnamed_reports;
CREATE POLICY "extension_unnamed_reports: profile roles read" ON public.extension_unnamed_reports
  FOR SELECT TO authenticated
  USING (
    (SELECT public.current_user_has_role_text('admin'))
    OR (SELECT public.current_user_has_role_text('sub_admin'))
    OR (SELECT public.current_user_has_role_text('scraping'))
    OR (SELECT public.current_user_has_role_text('acc_handler'))
    OR (SELECT public.current_user_has_role_text('maturing'))
  );

-- One request from the webhook. A bad version string counts as unknown.
CREATE OR REPLACE FUNCTION public.record_unnamed_extension_report(
  p_version text,
  p_captures integer
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_version text := CASE
    WHEN btrim(coalesce(p_version, '')) ~ '^[0-9]{1,4}(\.[0-9]{1,4}){0,3}$' THEN btrim(p_version)
    ELSE ''
  END;
  v_n integer := least(greatest(coalesce(p_captures, 0), 0), 10000);
BEGIN
  IF v_n = 0 THEN
    RETURN;
  END IF;
  INSERT INTO public.extension_unnamed_reports AS u (day, version, captures)
  VALUES ((now() AT TIME ZONE 'Asia/Karachi')::date, v_version, v_n)
  ON CONFLICT (day, version) DO UPDATE
     SET captures = u.captures + EXCLUDED.captures,
         last_seen_at = now();
END;
$$;

REVOKE ALL ON FUNCTION public.record_unnamed_extension_report(text, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_unnamed_extension_report(text, integer)
  TO service_role;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.unschedule('extension-unnamed-reports-cleanup')
      WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'extension-unnamed-reports-cleanup');
    PERFORM cron.schedule('extension-unnamed-reports-cleanup', '58 3 * * *', $cron$
      DELETE FROM public.extension_unnamed_reports WHERE day < current_date - 90;
    $cron$);
  END IF;
END $$;
