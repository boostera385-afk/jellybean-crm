-- Auto Run: open, run, check and close Incogniton profiles without a person.
--
-- The Bridge on each PC does the work. It is paired with a one-time code, then
-- calls /api/public/bridge with its own key (only the key's hash is stored).
-- The CRM creates runs and sends commands through the functions below; nobody
-- writes to these tables directly. A profile can be in one unfinished run only.

-- ─── Tables ────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.bridge_pcs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CONSTRAINT bridge_pcs_name_check CHECK (length(name) BETWEEN 1 AND 80),
  start_capacity integer NOT NULL DEFAULT 6
    CONSTRAINT bridge_pcs_start_check CHECK (start_capacity BETWEEN 1 AND 30),
  max_capacity integer NOT NULL DEFAULT 10
    CONSTRAINT bridge_pcs_max_check CHECK (max_capacity BETWEEN 1 AND 30),
  daily_start time,
  last_daily_on date,
  status jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_seen_at timestamptz,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  CONSTRAINT bridge_pcs_capacity_order CHECK (start_capacity <= max_capacity)
);
COMMENT ON COLUMN public.bridge_pcs.daily_start IS 'Pakistan time of the daily run of all active profiles; NULL = off.';

-- Kept apart from bridge_pcs, so no signed-in user can read a hash.
CREATE TABLE IF NOT EXISTS public.bridge_secrets (
  hash text PRIMARY KEY,
  kind text NOT NULL CONSTRAINT bridge_secrets_kind_check CHECK (kind IN ('code', 'key')),
  pc_id uuid REFERENCES public.bridge_pcs(id) ON DELETE CASCADE,
  pc_name text,
  created_by uuid,
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.auto_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  pc_id uuid NOT NULL REFERENCES public.bridge_pcs(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'queued' CONSTRAINT auto_runs_status_check
    CHECK (status IN ('queued', 'running', 'paused', 'stopping', 'completed', 'stopped')),
  source text NOT NULL DEFAULT 'manual' CONSTRAINT auto_runs_source_check
    CHECK (source IN ('manual', 'daily')),
  alert text,
  created_by uuid,
  created_by_name text,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_auto_runs_pc ON public.auto_runs (pc_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.auto_run_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL REFERENCES public.auto_runs(id) ON DELETE CASCADE,
  profile_id uuid REFERENCES public.incogniton_profiles(id) ON DELETE SET NULL,
  incogniton_profile_id text NOT NULL,
  profile_name text NOT NULL,
  account_area text,
  group_name text,
  position integer NOT NULL,
  state text NOT NULL DEFAULT 'waiting' CONSTRAINT auto_run_items_state_check
    CHECK (state IN ('waiting', 'opening', 'connected', 'running', 'sending', 'closing',
                     'needs_help', 'done', 'failed', 'skipped', 'cancelled')),
  attempts integer NOT NULL DEFAULT 0,
  posts integer NOT NULL DEFAULT 0,
  progress text,
  problem text,
  problem_detail text,
  command text CONSTRAINT auto_run_items_command_check
    CHECK (command IN ('retry', 'continue', 'skip')),
  started_at timestamptz,
  finished_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_auto_run_items_run ON public.auto_run_items (run_id, position);
CREATE INDEX IF NOT EXISTS idx_auto_run_items_help ON public.auto_run_items (updated_at)
  WHERE state = 'needs_help';
CREATE UNIQUE INDEX IF NOT EXISTS uq_auto_run_items_open_profile
  ON public.auto_run_items (incogniton_profile_id)
  WHERE state NOT IN ('done', 'failed', 'skipped', 'cancelled');

-- What happened, with Incogniton's own answers. Kept for 30 days.
CREATE TABLE IF NOT EXISTS public.auto_run_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  pc_id uuid NOT NULL REFERENCES public.bridge_pcs(id) ON DELETE CASCADE,
  run_id uuid REFERENCES public.auto_runs(id) ON DELETE CASCADE,
  item_id uuid REFERENCES public.auto_run_items(id) ON DELETE CASCADE,
  at timestamptz NOT NULL DEFAULT now(),
  kind text NOT NULL,
  detail text
);
CREATE INDEX IF NOT EXISTS idx_auto_run_events_item ON public.auto_run_events (item_id, at);
CREATE INDEX IF NOT EXISTS idx_auto_run_events_at ON public.auto_run_events (at);

-- ─── Access: read for the Browser Profiles roles, write through functions ────
CREATE OR REPLACE FUNCTION public.can_use_browser_profiles()
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT public.current_user_has_role_text('admin')
      OR public.current_user_has_role_text('sub_admin')
      OR public.current_user_has_role_text('scraping')
      OR public.current_user_has_role_text('acc_handler')
      OR public.current_user_has_role_text('maturing');
$$;
REVOKE ALL ON FUNCTION public.can_use_browser_profiles() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_use_browser_profiles() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.can_manage_bridge()
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT public.current_user_has_role_text('admin')
      OR public.current_user_has_role_text('sub_admin');
$$;
REVOKE ALL ON FUNCTION public.can_manage_bridge() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_manage_bridge() TO authenticated, service_role;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['bridge_pcs', 'bridge_secrets', 'auto_runs', 'auto_run_items', 'auto_run_events']
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated', t);
    EXECUTE format('GRANT ALL ON TABLE public.%I TO service_role', t);
    IF t <> 'bridge_secrets' THEN
      EXECUTE format('GRANT SELECT ON TABLE public.%I TO authenticated', t);
      EXECUTE format('DROP POLICY IF EXISTS "%s: profile roles read" ON public.%I', t, t);
      EXECUTE format('CREATE POLICY "%s: profile roles read" ON public.%I FOR SELECT TO authenticated '
        'USING ((SELECT public.can_use_browser_profiles()))', t, t);
    END IF;
  END LOOP;
END $$;

-- ─── CRM functions ───────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION private.bridge_hash(p_text text)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT encode(sha256(convert_to(p_text, 'UTF8')), 'hex');
$$;

-- A one-time code to connect a PC, valid for 10 minutes.
CREATE OR REPLACE FUNCTION public.create_bridge_code(p_pc_name text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_name text := left(btrim(regexp_replace(coalesce(p_pc_name, ''), '\s+', ' ', 'g')), 80);
  v_code text := upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 12));
BEGIN
  IF NOT public.can_manage_bridge() THEN
    RAISE EXCEPTION 'Only an admin can connect a PC.' USING ERRCODE = '42501';
  END IF;
  IF v_name = '' THEN RAISE EXCEPTION 'Give the PC a name.'; END IF;
  DELETE FROM public.bridge_secrets WHERE kind = 'code' AND expires_at < now();
  INSERT INTO public.bridge_secrets (hash, kind, pc_name, created_by, expires_at)
  VALUES (private.bridge_hash(v_code), 'code', v_name, auth.uid(), now() + interval '10 minutes');
  RETURN v_code;
END $$;

CREATE OR REPLACE FUNCTION public.update_bridge_pc(
  p_pc_id uuid, p_name text, p_start integer, p_max integer, p_daily_start time)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NOT public.can_manage_bridge() THEN
    RAISE EXCEPTION 'Only an admin can change a PC.' USING ERRCODE = '42501';
  END IF;
  UPDATE public.bridge_pcs
     SET name = left(btrim(p_name), 80), start_capacity = p_start, max_capacity = p_max,
         -- A time already past today starts tomorrow.
         last_daily_on = CASE
           WHEN p_daily_start IS DISTINCT FROM daily_start
             AND p_daily_start <= (now() AT TIME ZONE 'Asia/Karachi')::time
           THEN (now() AT TIME ZONE 'Asia/Karachi')::date ELSE last_daily_on END,
         daily_start = p_daily_start
   WHERE id = p_pc_id AND revoked_at IS NULL;
END $$;

-- Ends a run now: everything not finished is cancelled.
CREATE OR REPLACE FUNCTION private.end_auto_run(p_run_id uuid, p_alert text)
RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  UPDATE public.auto_run_items
     SET state = 'cancelled', command = NULL, finished_at = now(), updated_at = now()
   WHERE run_id = p_run_id AND state NOT IN ('done', 'failed', 'skipped', 'cancelled');
  UPDATE public.auto_runs
     SET status = 'stopped', finished_at = now(), alert = p_alert
   WHERE id = p_run_id AND status NOT IN ('completed', 'stopped');
END $$;

CREATE OR REPLACE FUNCTION public.disconnect_bridge_pc(p_pc_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NOT public.can_manage_bridge() THEN
    RAISE EXCEPTION 'Only an admin can disconnect a PC.' USING ERRCODE = '42501';
  END IF;
  DELETE FROM public.bridge_secrets WHERE pc_id = p_pc_id;
  UPDATE public.bridge_pcs SET revoked_at = now() WHERE id = p_pc_id AND revoked_at IS NULL;
  PERFORM private.end_auto_run(id, 'The PC was disconnected.')
    FROM public.auto_runs WHERE pc_id = p_pc_id AND status NOT IN ('completed', 'stopped');
END $$;

-- Adds a run. Profiles that are inactive or in another unfinished run are left out.
CREATE OR REPLACE FUNCTION private.add_auto_run(
  p_pc_id uuid, p_profile_ids uuid[], p_source text, p_user uuid, p_user_name text)
RETURNS jsonb LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_run uuid;
  v_added integer;
BEGIN
  INSERT INTO public.auto_runs (pc_id, source, created_by, created_by_name)
  VALUES (p_pc_id, p_source, p_user, p_user_name) RETURNING id INTO v_run;
  INSERT INTO public.auto_run_items
    (run_id, profile_id, incogniton_profile_id, profile_name, account_area, group_name, position)
  SELECT v_run, p.id, p.incogniton_profile_id, p.profile_name, p.account_area, p.group_name, min(x.ord)
    FROM unnest(p_profile_ids) WITH ORDINALITY AS x(id, ord)
    JOIN public.incogniton_profiles p ON p.id = x.id AND p.is_active
   GROUP BY p.id
  ON CONFLICT (incogniton_profile_id)
    WHERE state NOT IN ('done', 'failed', 'skipped', 'cancelled') DO NOTHING;
  GET DIAGNOSTICS v_added = ROW_COUNT;
  IF v_added = 0 THEN
    DELETE FROM public.auto_runs WHERE id = v_run;
    RETURN jsonb_build_object('run_id', NULL, 'added', 0);
  END IF;
  RETURN jsonb_build_object('run_id', v_run, 'added', v_added);
END $$;

CREATE OR REPLACE FUNCTION public.start_auto_run(p_pc_id uuid, p_profile_ids uuid[], p_user_name text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NOT public.can_use_browser_profiles() THEN
    RAISE EXCEPTION 'You can''t start runs.' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.bridge_pcs WHERE id = p_pc_id AND revoked_at IS NULL) THEN
    RAISE EXCEPTION 'This PC is not connected.';
  END IF;
  IF coalesce(cardinality(p_profile_ids), 0) NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'Pick at least one profile.';
  END IF;
  RETURN private.add_auto_run(p_pc_id, p_profile_ids, 'manual', auth.uid(), left(p_user_name, 120));
END $$;

CREATE OR REPLACE FUNCTION public.control_auto_run(p_run_id uuid, p_action text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_run public.auto_runs;
  v_seen timestamptz;
BEGIN
  IF NOT public.can_use_browser_profiles() THEN
    RAISE EXCEPTION 'You can''t change runs.' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_run FROM public.auto_runs WHERE id = p_run_id FOR UPDATE;
  IF NOT FOUND OR v_run.status IN ('completed', 'stopped') THEN RETURN; END IF;
  IF p_action = 'pause' AND v_run.status IN ('queued', 'running') THEN
    UPDATE public.auto_runs SET status = 'paused' WHERE id = p_run_id;
  ELSIF p_action = 'resume' AND v_run.status = 'paused' THEN
    UPDATE public.auto_runs SET alert = NULL,
      status = CASE WHEN started_at IS NULL THEN 'queued' ELSE 'running' END WHERE id = p_run_id;
  ELSIF p_action = 'stop' THEN
    SELECT last_seen_at INTO v_seen FROM public.bridge_pcs WHERE id = v_run.pc_id;
    IF v_run.started_at IS NULL OR v_seen IS NULL OR v_seen < now() - interval '3 minutes' THEN
      PERFORM private.end_auto_run(p_run_id, NULL);  -- the PC isn't there to close them
    ELSE
      UPDATE public.auto_runs SET status = 'stopping' WHERE id = p_run_id;
    END IF;
  ELSIF p_action NOT IN ('pause', 'resume', 'stop') THEN
    RAISE EXCEPTION 'Unknown action.';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.help_auto_run_item(p_item_id uuid, p_command text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NOT public.can_use_browser_profiles() THEN
    RAISE EXCEPTION 'You can''t change runs.' USING ERRCODE = '42501';
  END IF;
  UPDATE public.auto_run_items SET command = p_command, updated_at = now()
   WHERE id = p_item_id AND state = 'needs_help';
END $$;

-- ─── Bridge functions (service role, called by /api/public/bridge) ──────────
CREATE OR REPLACE FUNCTION public.bridge_pair(p_code text, p_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_code public.bridge_secrets;
  v_pc uuid;
BEGIN
  DELETE FROM public.bridge_secrets
   WHERE hash = private.bridge_hash(upper(btrim(coalesce(p_code, '')))) AND kind = 'code'
  RETURNING * INTO v_code;
  IF v_code.hash IS NULL OR v_code.expires_at < now() THEN RETURN NULL; END IF;
  INSERT INTO public.bridge_pcs (name, created_by, last_seen_at)
  VALUES (v_code.pc_name, v_code.created_by, now()) RETURNING id INTO v_pc;
  INSERT INTO public.bridge_secrets (hash, kind, pc_id, created_by)
  VALUES (private.bridge_hash(p_key), 'key', v_pc, v_code.created_by);
  RETURN jsonb_build_object('id', v_pc, 'name', v_code.pc_name);
END $$;

-- Is this the key of a connected PC? Asked before handing out program files.
CREATE OR REPLACE FUNCTION public.bridge_key_valid(p_key text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.bridge_secrets s JOIN public.bridge_pcs pc ON pc.id = s.pc_id
     WHERE s.hash = private.bridge_hash(p_key) AND s.kind = 'key' AND pc.revoked_at IS NULL);
$$;

-- One report from a Bridge, and what it should do next. Safe to repeat.
CREATE OR REPLACE FUNCTION public.bridge_sync(p_key text, p_report jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_pc public.bridge_pcs;
  v_run public.auto_runs;
  v_local timestamp := now() AT TIME ZONE 'Asia/Karachi';
  v_ids uuid[];
BEGIN
  SELECT pc.* INTO v_pc FROM public.bridge_secrets s JOIN public.bridge_pcs pc ON pc.id = s.pc_id
   WHERE s.hash = private.bridge_hash(p_key) AND s.kind = 'key' AND pc.revoked_at IS NULL
   FOR UPDATE OF pc;
  IF NOT FOUND THEN RETURN NULL; END IF;

  UPDATE public.bridge_pcs SET last_seen_at = now(),
    status = CASE WHEN jsonb_typeof(p_report -> 'status') = 'object'
                  THEN p_report -> 'status' ELSE status END
   WHERE id = v_pc.id;

  -- What changed on the profiles. Finished ones never change again.
  UPDATE public.auto_run_items i
     SET state = r.state, attempts = coalesce(r.attempts, i.attempts),
         posts = greatest(coalesce(r.posts, i.posts), 0),
         progress = left(r.progress, 200), problem = left(r.problem, 60),
         problem_detail = left(r.problem_detail, 500), position = coalesce(r.position, i.position),
         command = CASE WHEN i.command IS NOT DISTINCT FROM r.command_done THEN NULL ELSE i.command END,
         started_at = CASE WHEN r.state <> 'waiting' THEN coalesce(i.started_at, now()) ELSE i.started_at END,
         finished_at = CASE WHEN r.state IN ('done', 'failed', 'skipped', 'cancelled') THEN now() END,
         updated_at = now()
    FROM jsonb_to_recordset(CASE WHEN jsonb_typeof(p_report -> 'items') = 'array'
                                 THEN p_report -> 'items' ELSE '[]'::jsonb END)
         AS r(id uuid, state text, attempts integer, posts integer, progress text, problem text,
              problem_detail text, position integer, command_done text),
         public.auto_runs a
   WHERE i.id = r.id AND a.id = i.run_id AND a.pc_id = v_pc.id
     AND i.state NOT IN ('done', 'failed', 'skipped', 'cancelled');

  WITH e AS (
    INSERT INTO public.auto_run_events (pc_id, run_id, item_id, at, kind, detail)
    SELECT v_pc.id, i.run_id, i.id, least(coalesce(r.at, now()), now()), left(r.kind, 60), left(r.detail, 500)
      FROM jsonb_to_recordset(CASE WHEN jsonb_typeof(p_report -> 'events') = 'array'
                                   THEN p_report -> 'events' ELSE '[]'::jsonb END)
           AS r(item_id uuid, at timestamptz, kind text, detail text)
      LEFT JOIN (public.auto_run_items i JOIN public.auto_runs a ON a.id = i.run_id AND a.pc_id = v_pc.id)
        ON i.id = r.item_id
     WHERE r.kind IS NOT NULL
    RETURNING item_id, at, kind)
  -- An opened profile counts as a launch, as if someone had pressed Launch.
  UPDATE public.incogniton_profiles p
     SET last_launched_at = e.at, launched_by_name = 'Auto Run', launched_by_email = NULL,
         launch_history = (
           SELECT jsonb_agg(h ORDER BY n) FROM (
             SELECT h, n FROM jsonb_array_elements(
               jsonb_build_array(jsonb_build_object('at', e.at, 'by', 'Auto Run'))
               || CASE WHEN jsonb_typeof(p.launch_history) = 'array' THEN p.launch_history ELSE '[]'::jsonb END
             ) WITH ORDINALITY AS t(h, n) LIMIT 100) s)
    FROM e JOIN public.auto_run_items i ON i.id = e.item_id
   WHERE e.kind = 'opened' AND p.id = i.profile_id;

  -- The Bridge pauses a run when something is wrong with the whole PC.
  IF p_report -> 'pause' ->> 'run_id' IS NOT NULL THEN
    UPDATE public.auto_runs SET status = 'paused', alert = left(p_report -> 'pause' ->> 'reason', 300)
     WHERE id = (p_report -> 'pause' ->> 'run_id')::uuid AND pc_id = v_pc.id
       AND status IN ('queued', 'running');
  END IF;

  -- Runs whose profiles are all finished.
  UPDATE public.auto_runs a
     SET status = CASE WHEN a.status = 'stopping' THEN 'stopped' ELSE 'completed' END, finished_at = now()
   WHERE a.pc_id = v_pc.id AND a.status IN ('running', 'paused', 'stopping')
     AND NOT EXISTS (SELECT 1 FROM public.auto_run_items i WHERE i.run_id = a.id
                      AND i.state NOT IN ('done', 'failed', 'skipped', 'cancelled'));

  -- The daily run: up to 2 hours late, never on top of an unfinished run.
  IF v_pc.daily_start IS NOT NULL AND v_pc.last_daily_on IS DISTINCT FROM v_local::date
     AND v_local >= v_local::date + v_pc.daily_start
     AND v_local < v_local::date + v_pc.daily_start + interval '2 hours'
     AND NOT EXISTS (SELECT 1 FROM public.auto_runs WHERE pc_id = v_pc.id
                      AND status NOT IN ('completed', 'stopped')) THEN
    SELECT array_agg(id ORDER BY array_position(ARRAY['first', 'second'], profile_priority) NULLS LAST,
                     last_launched_at NULLS FIRST, profile_name)
      INTO v_ids FROM public.incogniton_profiles WHERE is_active;
    UPDATE public.bridge_pcs SET last_daily_on = v_local::date WHERE id = v_pc.id;
    PERFORM private.add_auto_run(v_pc.id, coalesce(v_ids, '{}'), 'daily', NULL, 'Daily start');
  END IF;

  -- The oldest unfinished run is the one to work on.
  SELECT * INTO v_run FROM public.auto_runs
   WHERE pc_id = v_pc.id AND status NOT IN ('completed', 'stopped')
   ORDER BY created_at LIMIT 1;
  IF v_run.status = 'queued' THEN
    UPDATE public.auto_runs SET status = 'running', started_at = now() WHERE id = v_run.id
    RETURNING * INTO v_run;
  END IF;

  RETURN jsonb_build_object(
    'pc', jsonb_build_object('id', v_pc.id, 'name', v_pc.name,
      'start_capacity', v_pc.start_capacity, 'max_capacity', v_pc.max_capacity),
    'run', CASE WHEN v_run.id IS NOT NULL THEN jsonb_build_object(
      'id', v_run.id, 'status', v_run.status,
      'items', (SELECT coalesce(jsonb_agg(jsonb_build_object(
          'id', i.id, 'incogniton_profile_id', i.incogniton_profile_id, 'name', i.profile_name,
          'area', coalesce(i.account_area, ''), 'position', i.position, 'state', i.state,
          'attempts', i.attempts, 'command', i.command) ORDER BY i.position), '[]'::jsonb)
        FROM public.auto_run_items i WHERE i.run_id = v_run.id
         AND i.state NOT IN ('done', 'failed', 'skipped', 'cancelled'))) END);
END $$;

DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'public.create_bridge_code(text)', 'public.update_bridge_pc(uuid, text, integer, integer, time)',
    'public.disconnect_bridge_pc(uuid)', 'public.start_auto_run(uuid, uuid[], text)',
    'public.control_auto_run(uuid, text)', 'public.help_auto_run_item(uuid, text)']
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated', f);
  END LOOP;
  FOREACH f IN ARRAY ARRAY[
    'public.bridge_pair(text, text)', 'public.bridge_key_valid(text)', 'public.bridge_sync(text, jsonb)']
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;
  FOREACH f IN ARRAY ARRAY[
    'private.bridge_hash(text)', 'private.end_auto_run(uuid, text)',
    'private.add_auto_run(uuid, uuid[], text, uuid, text)']
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
  END LOOP;
END $$;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.unschedule('auto-run-cleanup')
      WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'auto-run-cleanup');
    PERFORM cron.schedule('auto-run-cleanup', '53 3 * * *', $cron$
      DELETE FROM public.auto_run_events WHERE at < now() - interval '30 days';
      DELETE FROM public.auto_runs WHERE finished_at < now() - interval '90 days';
      DELETE FROM public.bridge_secrets WHERE kind = 'code' AND expires_at < now();
    $cron$);
  END IF;
END $$;
