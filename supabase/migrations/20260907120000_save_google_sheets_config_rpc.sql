-- Migration: RPC function and policy for the Google Sheets sync configuration
--
-- This migration was never applied to the live database (checked 15 Dec 2026).
-- As first written it let anyone with the public app key, and any signed-in
-- user, set the webhook address that new leads' names and numbers are sent to.
-- Rewritten before it is ever applied: only admins and sub admins, the roles
-- that can open the Google Sheets page, may change it.

-- 1. SECURITY DEFINER function to upsert google_sheets_sync_config into shared_state
CREATE OR REPLACE FUNCTION public.save_google_sheets_config(
  p_webhook_url TEXT,
  p_auto_sync BOOLEAN DEFAULT TRUE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NULL
     OR NOT (public.has_role(auth.uid(), 'admin') OR public.has_role(auth.uid(), 'sub_admin')) THEN
    RAISE EXCEPTION 'Only admins can change the Google Sheets sync settings'
      USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.shared_state (key, value, updated_at)
  VALUES (
    'google_sheets_sync_config',
    jsonb_build_object(
      'webhookUrl', TRIM(p_webhook_url),
      'autoSync', COALESCE(p_auto_sync, TRUE),
      'updated_at', NOW()
    ),
    NOW()
  )
  ON CONFLICT (key) DO UPDATE
  SET
    value = EXCLUDED.value,
    updated_at = NOW();

  RETURN jsonb_build_object('success', true, 'webhookUrl', TRIM(p_webhook_url));
END;
$$;

REVOKE ALL ON FUNCTION public.save_google_sheets_config(TEXT, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_google_sheets_config(TEXT, BOOLEAN) TO authenticated;

-- 2. Let admins and sub admins write the google_sheets_sync_config row directly
DROP POLICY IF EXISTS "shared_state: google sheets sync config write" ON public.shared_state;
CREATE POLICY "shared_state: google sheets sync config write"
ON public.shared_state FOR ALL TO authenticated
USING (
  key = 'google_sheets_sync_config'
  AND (public.has_role((SELECT auth.uid()), 'admin') OR public.has_role((SELECT auth.uid()), 'sub_admin'))
)
WITH CHECK (
  key = 'google_sheets_sync_config'
  AND (public.has_role((SELECT auth.uid()), 'admin') OR public.has_role((SELECT auth.uid()), 'sub_admin'))
);
