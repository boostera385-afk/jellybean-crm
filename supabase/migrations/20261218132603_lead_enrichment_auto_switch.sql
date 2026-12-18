-- Admin on/off switch for the automatic lead lookup (Settings > General).
--
-- * The setting lives in public.shared_state under 'lead_enrichment_settings'
--   as {"autoEnabled": bool}. No row means ON. batch-enricher reads it on every
--   cron call and claims nothing while it is off (no Apify run, no cost).
-- * Only admin and sub_admin change it, through this function. The browser
--   never writes the row directly. Every change is written to activity_logs.
-- * Turning it back on skips leads that waited more than 48 hours in the queue:
--   operators will have handled those by hand during the pause.
-- * The manual "Look up again" button is not affected (batch-enricher only
--   checks the switch for the cron).

CREATE OR REPLACE FUNCTION public.set_lead_enrichment_auto(p_enabled boolean)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_name text;
  v_role text;
  v_was boolean;
  v_skipped integer := 0;
BEGIN
  IF p_enabled IS NULL THEN
    RAISE EXCEPTION 'p_enabled is required' USING ERRCODE = '22004';
  END IF;
  IF v_uid IS NULL
     OR NOT (public.current_user_has_role_text('admin')
             OR public.current_user_has_role_text('sub_admin')) THEN
    RAISE EXCEPTION 'Only an admin can change automatic lookup' USING ERRCODE = '42501';
  END IF;

  SELECT coalesce((value ->> 'autoEnabled')::boolean, true)
    INTO v_was
    FROM public.shared_state
   WHERE key = 'lead_enrichment_settings'
   FOR UPDATE;
  v_was := coalesce(v_was, true);

  INSERT INTO public.shared_state (key, value, updated_at, updated_by)
  VALUES ('lead_enrichment_settings', jsonb_build_object('autoEnabled', p_enabled), now(), v_uid)
  ON CONFLICT (key) DO UPDATE
    SET value = EXCLUDED.value, updated_at = now(), updated_by = v_uid;

  -- Back on after a pause: leads queued over 48 hours ago are skipped.
  IF p_enabled AND NOT v_was THEN
    UPDATE public.lead_enrichments
       SET status = 'skipped',
           last_error = 'Not searched: stale',
           updated_at = now()
     WHERE status = 'pending'
       AND created_at < now() - interval '48 hours';
    GET DIAGNOSTICS v_skipped = ROW_COUNT;
  END IF;

  IF v_was IS DISTINCT FROM p_enabled THEN
    SELECT p.full_name INTO v_name FROM public.profiles p WHERE p.user_id = v_uid;
    v_role := CASE WHEN public.current_user_has_role_text('admin') THEN 'admin' ELSE 'sub_admin' END;
    INSERT INTO public.activity_logs (action, actor_id, actor_name, actor_role, entity_type, metadata)
    VALUES (
      CASE WHEN p_enabled THEN 'lead_lookup_auto_on' ELSE 'lead_lookup_auto_off' END,
      v_uid, v_name, v_role, 'settings',
      jsonb_build_object('stale_skipped', v_skipped)
    );
  END IF;

  RETURN jsonb_build_object('autoEnabled', p_enabled, 'staleSkipped', v_skipped);
END;
$$;

REVOKE ALL ON FUNCTION public.set_lead_enrichment_auto(boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_lead_enrichment_auto(boolean) TO authenticated;
