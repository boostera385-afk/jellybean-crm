-- Give the maturing role the same Browser Profiles access as acc_handler:
-- read, add, edit and launch profiles (launching records via UPDATE), and read
-- extension settings. Delete stays admin / sub_admin only.
-- Each policy is recreated with its existing roles unchanged plus maturing.

DROP POLICY IF EXISTS "incog: read" ON public.incogniton_profiles;
CREATE POLICY "incog: read"
ON public.incogniton_profiles FOR SELECT TO authenticated
USING (
  (SELECT public.current_user_has_role('admin'::public.app_role))
  OR (SELECT public.current_user_has_role('scraping'::public.app_role))
  OR (SELECT public.current_user_has_role('cs'::public.app_role))
  OR (SELECT public.current_user_has_role('acc_handler'::public.app_role))
  OR (SELECT public.current_user_has_role('maturing'::public.app_role))
  OR (SELECT public.current_user_has_role_text('processor'::text))
  OR (SELECT public.current_user_has_role_text('sub_admin'::text))
);

DROP POLICY IF EXISTS "incog: insert" ON public.incogniton_profiles;
CREATE POLICY "incog: insert"
ON public.incogniton_profiles FOR INSERT TO authenticated
WITH CHECK (
  (SELECT public.current_user_has_role('admin'::public.app_role))
  OR (SELECT public.current_user_has_role('scraping'::public.app_role))
  OR (SELECT public.current_user_has_role('acc_handler'::public.app_role))
  OR (SELECT public.current_user_has_role('maturing'::public.app_role))
  OR (SELECT public.current_user_has_role_text('sub_admin'::text))
);

DROP POLICY IF EXISTS "incog: update" ON public.incogniton_profiles;
CREATE POLICY "incog: update"
ON public.incogniton_profiles FOR UPDATE TO authenticated
USING (
  (SELECT public.current_user_has_role('admin'::public.app_role))
  OR (SELECT public.current_user_has_role('scraping'::public.app_role))
  OR (SELECT public.current_user_has_role('cs'::public.app_role))
  OR (SELECT public.current_user_has_role('acc_handler'::public.app_role))
  OR (SELECT public.current_user_has_role('maturing'::public.app_role))
  OR (SELECT public.current_user_has_role_text('sub_admin'::text))
)
WITH CHECK (
  (SELECT public.current_user_has_role('admin'::public.app_role))
  OR (SELECT public.current_user_has_role('scraping'::public.app_role))
  OR (SELECT public.current_user_has_role('cs'::public.app_role))
  OR (SELECT public.current_user_has_role('acc_handler'::public.app_role))
  OR (SELECT public.current_user_has_role('maturing'::public.app_role))
  OR (SELECT public.current_user_has_role_text('sub_admin'::text))
);

DROP POLICY IF EXISTS "extension_settings: read" ON public.extension_settings;
CREATE POLICY "extension_settings: read"
ON public.extension_settings FOR SELECT TO authenticated
USING (
  public.current_user_has_role('admin'::public.app_role)
  OR public.current_user_has_role_text('sub_admin'::text)
  OR public.current_user_has_role_text('scraping'::text)
  OR public.current_user_has_role_text('acc_handler'::text)
  OR public.current_user_has_role_text('maturing'::text)
);
