-- Auto Run plans: groups (or picked profiles) that run one after the other on a
-- PC during its working hours, once a day or in a cycle. bridge_sync starts the
-- next one when the PC has nothing else to do, so it goes on after a restart and
-- with every CRM window closed. Rest and limits stay as in nextdoor_state.

CREATE TABLE IF NOT EXISTS public.auto_cycles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  pc_id uuid NOT NULL REFERENCES public.bridge_pcs(id) ON DELETE CASCADE,
  -- In order: {"key", "name", "group"} or {"key", "name", "profiles": [ids]}
  steps jsonb NOT NULL,
  repeat boolean NOT NULL DEFAULT true,
  start_time time NOT NULL DEFAULT '12:00',
  end_time time NOT NULL DEFAULT '22:00',
  days_off integer[] NOT NULL DEFAULT '{0}',
  status text NOT NULL DEFAULT 'active' CONSTRAINT auto_cycles_status_check
    CHECK (status IN ('active', 'paused', 'stopped')),
  alert text,
  run_id uuid REFERENCES public.auto_runs(id) ON DELETE SET NULL,
  next_at timestamptz,
  created_by uuid,
  created_by_name text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT auto_cycles_hours_check CHECK (start_time < end_time),
  CONSTRAINT auto_cycles_days_check
    CHECK (days_off <@ ARRAY[0, 1, 2, 3, 4, 5, 6] AND cardinality(days_off) <= 6)
);
COMMENT ON COLUMN public.auto_cycles.start_time IS 'Pakistan time, like end_time and days_off (0 = Sunday).';
COMMENT ON COLUMN public.auto_cycles.run_id IS 'The run whose result still has to be looked at.';
CREATE UNIQUE INDEX IF NOT EXISTS uq_auto_cycles_pc ON public.auto_cycles (pc_id) WHERE status <> 'stopped';

ALTER TABLE public.auto_cycles ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.auto_cycles FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.auto_cycles TO authenticated;
GRANT ALL ON TABLE public.auto_cycles TO service_role;
DROP POLICY IF EXISTS "auto_cycles: profile roles read" ON public.auto_cycles;
CREATE POLICY "auto_cycles: profile roles read" ON public.auto_cycles FOR SELECT TO authenticated
  USING ((SELECT public.can_use_browser_profiles()));

ALTER TABLE public.auto_runs
  ADD COLUMN IF NOT EXISTS cycle_id uuid REFERENCES public.auto_cycles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS step_key text,
  ADD COLUMN IF NOT EXISTS label text;
ALTER TABLE public.auto_runs DROP CONSTRAINT IF EXISTS auto_runs_source_check;
ALTER TABLE public.auto_runs ADD CONSTRAINT auto_runs_source_check
  CHECK (source IN ('manual', 'daily', 'cycle'));
CREATE INDEX IF NOT EXISTS idx_auto_runs_cycle ON public.auto_runs (cycle_id, created_at DESC)
  WHERE cycle_id IS NOT NULL;

-- The start of the shift that is on now, or of the next one (Pakistan time).
CREATE OR REPLACE FUNCTION private.auto_cycle_shift(
  p_start time, p_end time, p_days_off integer[], p_local timestamp)
RETURNS timestamp LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT d.day + p_start
    FROM (SELECT p_local::date + n AS day FROM generate_series(0, 7) n) d
   WHERE extract(dow FROM d.day)::integer <> ALL (p_days_off) AND d.day + p_end > p_local
   ORDER BY d.day LIMIT 1;
$$;

-- Looks at the plan's last run, then starts the group that waited longest.
-- Returns what the Bridge should know: stay awake, and a notice for Windows.
CREATE OR REPLACE FUNCTION private.advance_auto_cycle(p_pc_id uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  c public.auto_cycles;
  v_run public.auto_runs;
  v_local timestamp := now() AT TIME ZONE 'Asia/Karachi';
  v_shift timestamp;
  v_on boolean;
  v_done integer;
  v_failed integer;
  v_names text;
  v_alert text;
  v_notice jsonb;
  v_next timestamptz;
  v_reply jsonb;
  s record;
BEGIN
  SELECT * INTO c FROM public.auto_cycles WHERE pc_id = p_pc_id AND status <> 'stopped' FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  v_shift := private.auto_cycle_shift(c.start_time, c.end_time, c.days_off, v_local);
  v_on := v_shift <= v_local;

  -- The shift is over: open profiles finish, no more are opened.
  IF NOT v_on THEN
    UPDATE public.auto_run_items i SET state = 'cancelled', finished_at = now(), updated_at = now()
      FROM public.auto_runs a
     WHERE a.id = i.run_id AND a.id = c.run_id AND i.state = 'waiting'
       AND a.status NOT IN ('completed', 'stopped');
  END IF;

  SELECT * INTO v_run FROM public.auto_runs WHERE id = c.run_id;
  IF v_run.status IN ('completed', 'stopped') THEN
    SELECT count(*) FILTER (WHERE state = 'done'), count(*) FILTER (WHERE state = 'failed'),
           string_agg(profile_name, ', ' ORDER BY position) FILTER (WHERE state = 'failed')
      INTO v_done, v_failed, v_names FROM public.auto_run_items WHERE run_id = v_run.id;
    IF v_failed > 0 THEN
      UPDATE public.auto_runs SET alert = left(v_failed || ' failed: ' || v_names, 300) WHERE id = v_run.id;
    END IF;
    IF c.status = 'active' AND v_run.status = 'stopped' THEN
      v_alert := v_run.label || ' was stopped. Press Resume to go on with the next group.';
    ELSIF c.status = 'active' AND v_done = 0 AND v_failed >= 2 THEN
      v_alert := 'No profile of ' || v_run.label || ' worked. Check that PC, then press Resume.';
    END IF;
    UPDATE public.auto_cycles SET run_id = NULL, updated_at = now(), alert = coalesce(v_alert, alert),
           status = CASE WHEN v_alert IS NULL THEN status ELSE 'paused' END
     WHERE id = c.id RETURNING * INTO c;
    v_notice := CASE WHEN v_alert IS NOT NULL
      THEN jsonb_build_object('title', 'The Auto Run plan is paused', 'text', v_alert)
      ELSE jsonb_build_object('title', v_run.label || ' is finished',
        'text', v_done || ' done' || CASE WHEN v_failed > 0 THEN ', ' || v_failed || ' failed' ELSE '' END) END;
  END IF;
  v_reply := jsonb_build_object('awake', c.status = 'active' AND v_on, 'notice', v_notice);

  -- Runs started by hand go first.
  IF c.status <> 'active' OR EXISTS (SELECT 1 FROM public.auto_runs
       WHERE pc_id = p_pc_id AND status NOT IN ('completed', 'stopped')) THEN RETURN v_reply; END IF;

  IF v_on THEN
    FOR s IN
      WITH step AS (
        SELECT t.ord, t.step ->> 'key' AS key, t.step ->> 'name' AS name, t.step ->> 'group' AS grp,
               ARRAY(SELECT jsonb_array_elements_text(coalesce(t.step -> 'profiles', '[]'))::uuid) AS ids,
               (SELECT max(a.created_at) FROM public.auto_runs a
                 WHERE a.cycle_id = c.id AND a.step_key = t.step ->> 'key') AS last_at
          FROM jsonb_array_elements(c.steps) WITH ORDINALITY AS t(step, ord)
      ), member AS (
        SELECT step.ord, p.id, p.last_launched_at, p.profile_name, n.page,
               greatest(n.limited_until, n.last_round_at + interval '4 hours') AS ready_at
          FROM step JOIN public.incogniton_profiles p
            ON p.is_active AND (p.group_name = step.grp OR p.id = ANY (step.ids))
          LEFT JOIN public.nextdoor_state n ON n.profile_id = p.id
         -- A login or check nobody did: once a day is enough.
         WHERE NOT (coalesce(n.page, 'ok') IN ('logged_out', 'verify')
                    AND (n.updated_at AT TIME ZONE 'Asia/Karachi')::date = v_local::date)
           AND NOT EXISTS (SELECT 1 FROM public.auto_run_items i
                 WHERE i.incogniton_profile_id = p.incogniton_profile_id
                   AND i.state NOT IN ('done', 'failed', 'skipped', 'cancelled'))
      )
      SELECT step.key, step.name,
             array_agg(m.id ORDER BY m.last_launched_at NULLS FIRST, m.profile_name)
               FILTER (WHERE m.ready_at IS NULL OR m.ready_at <= now()) AS ids,
             -- Nearly rested profiles are waited for, so a group stays together.
             max(m.ready_at) FILTER (WHERE m.ready_at > now() AND m.page <> 'limited'
               AND m.ready_at <= now() + interval '45 minutes') AS soon,
             min(m.ready_at) FILTER (WHERE m.ready_at > now()) AS first_ready,
             -- Also when profiles failed and so never began their rest: no endless retries.
             step.last_at + interval '4 hours' AS due
        FROM step JOIN member m ON m.ord = step.ord
       WHERE c.repeat OR step.last_at IS NULL
          OR (step.last_at AT TIME ZONE 'Asia/Karachi')::date < v_local::date
       GROUP BY step.ord, step.key, step.name, step.last_at
       ORDER BY step.last_at NULLS FIRST, step.ord
    LOOP
      IF s.ids IS NOT NULL AND s.soon IS NULL AND coalesce(s.due <= now(), true) THEN
        SELECT (private.add_auto_run(p_pc_id, s.ids, 'cycle', c.created_by, c.created_by_name) ->> 'run_id')::uuid
          INTO v_run.id;
        IF v_run.id IS NOT NULL THEN
          UPDATE public.auto_runs SET cycle_id = c.id, step_key = s.key, label = s.name WHERE id = v_run.id;
          UPDATE public.auto_cycles SET run_id = v_run.id, next_at = NULL, updated_at = now() WHERE id = c.id;
          RETURN v_reply;
        END IF;
      END IF;
      v_next := least(v_next, greatest(s.due, coalesce(s.soon,
        CASE WHEN s.ids IS NULL THEN s.first_ready END)));
    END LOOP;
    IF v_next IS NULL OR v_next AT TIME ZONE 'Asia/Karachi' >= v_local::date + c.end_time THEN
      v_shift := private.auto_cycle_shift(c.start_time, c.end_time, c.days_off, v_local::date + c.end_time);
      v_next := NULL;
    END IF;
  END IF;
  v_next := coalesce(v_next, v_shift AT TIME ZONE 'Asia/Karachi');
  IF v_next IS DISTINCT FROM c.next_at THEN
    UPDATE public.auto_cycles SET next_at = v_next WHERE id = c.id;
  END IF;
  RETURN v_reply;
END $$;

-- Starts a PC's plan, or changes the one it has. An open group finishes first.
CREATE OR REPLACE FUNCTION public.save_auto_cycle(
  p_pc_id uuid, p_steps jsonb, p_repeat boolean, p_start time, p_end time,
  p_days_off integer[], p_user_name text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_steps jsonb;
  v_id uuid;
BEGIN
  IF NOT public.can_use_browser_profiles() THEN
    RAISE EXCEPTION 'You can''t change the plan.' USING ERRCODE = '42501';
  END IF;
  -- Also makes a second person pressing Start wait for the first.
  PERFORM 1 FROM public.bridge_pcs WHERE id = p_pc_id AND revoked_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'This PC is not connected.'; END IF;
  IF p_start >= p_end THEN RAISE EXCEPTION 'The end time must be after the start time.'; END IF;
  IF cardinality(p_days_off) > 6 THEN RAISE EXCEPTION 'Leave at least one working day.'; END IF;
  SELECT jsonb_agg(x.step ORDER BY x.ord) INTO v_steps FROM (
    SELECT DISTINCT ON (step ->> 'key') ord, step FROM (
      SELECT ord, CASE WHEN coalesce(t.s ->> 'group', '') <> ''
        THEN jsonb_build_object('key', 'g:' || (t.s ->> 'group'), 'name', t.s ->> 'group', 'group', t.s ->> 'group')
        ELSE jsonb_build_object('key', 'p:' || md5((t.s -> 'profiles')::text),
          'name', left(coalesce(nullif(btrim(t.s ->> 'name'), ''), 'Picked profiles'), 80),
          'profiles', t.s -> 'profiles') END AS step
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_steps) = 'array' THEN p_steps ELSE '[]' END)
             WITH ORDINALITY AS t(s, ord)
       WHERE coalesce(t.s ->> 'group', '') <> ''
          OR (jsonb_typeof(t.s -> 'profiles') = 'array' AND jsonb_array_length(t.s -> 'profiles') BETWEEN 1 AND 1000)
    ) made ORDER BY step ->> 'key', ord) x;
  IF coalesce(jsonb_array_length(v_steps), 0) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'Pick at least one group or profile.';
  END IF;
  PERFORM jsonb_array_elements_text(s -> 'profiles')::uuid
     FROM jsonb_array_elements(v_steps) s WHERE s ? 'profiles';
  UPDATE public.auto_cycles
     SET steps = v_steps, repeat = p_repeat, start_time = p_start, end_time = p_end,
         days_off = p_days_off, next_at = NULL, updated_at = now()
   WHERE pc_id = p_pc_id AND status <> 'stopped' RETURNING id INTO v_id;
  IF v_id IS NULL THEN
    INSERT INTO public.auto_cycles
      (pc_id, steps, repeat, start_time, end_time, days_off, created_by, created_by_name)
    VALUES (p_pc_id, v_steps, p_repeat, p_start, p_end, p_days_off, auth.uid(), left(p_user_name, 120))
    RETURNING id INTO v_id;
  END IF;
  RETURN v_id;
END $$;

-- Pause, resume or stop a plan, together with its group that is running.
CREATE OR REPLACE FUNCTION public.control_auto_cycle(p_cycle_id uuid, p_action text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE c public.auto_cycles;
BEGIN
  IF NOT public.can_use_browser_profiles() THEN
    RAISE EXCEPTION 'You can''t change the plan.' USING ERRCODE = '42501';
  END IF;
  IF p_action IS NULL OR p_action NOT IN ('pause', 'resume', 'stop') THEN
    RAISE EXCEPTION 'Unknown action.';
  END IF;
  -- The same order of locks as bridge_sync: first the PC, then its plan.
  PERFORM 1 FROM public.bridge_pcs
   WHERE id = (SELECT pc_id FROM public.auto_cycles WHERE id = p_cycle_id) FOR UPDATE;
  SELECT * INTO c FROM public.auto_cycles WHERE id = p_cycle_id FOR UPDATE;
  IF NOT FOUND OR c.status = 'stopped' THEN RETURN; END IF;
  UPDATE public.auto_cycles SET alert = NULL, next_at = NULL, updated_at = now(),
         status = CASE p_action WHEN 'pause' THEN 'paused' WHEN 'resume' THEN 'active' ELSE 'stopped' END
   WHERE id = c.id;
  IF c.run_id IS NOT NULL THEN PERFORM public.control_auto_run(c.run_id, p_action); END IF;
END $$;

-- As before, and now also stops the PC's plan.
CREATE OR REPLACE FUNCTION public.disconnect_bridge_pc(p_pc_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NOT public.can_manage_bridge() THEN
    RAISE EXCEPTION 'Only an admin can disconnect a PC.' USING ERRCODE = '42501';
  END IF;
  DELETE FROM public.bridge_secrets WHERE pc_id = p_pc_id;
  UPDATE public.bridge_pcs SET revoked_at = now() WHERE id = p_pc_id AND revoked_at IS NULL;
  UPDATE public.auto_cycles SET status = 'stopped', updated_at = now()
   WHERE pc_id = p_pc_id AND status <> 'stopped';
  PERFORM private.end_auto_run(id, 'The PC was disconnected.')
    FROM public.auto_runs WHERE pc_id = p_pc_id AND status NOT IN ('completed', 'stopped');
END $$;

-- As before, and now also moves the PC's plan forward.
CREATE OR REPLACE FUNCTION public.bridge_sync(p_key text, p_report jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_pc public.bridge_pcs;
  v_run public.auto_runs;
  v_local timestamp := now() AT TIME ZONE 'Asia/Karachi';
  v_ids uuid[];
  v_cycle jsonb;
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
  -- A plan replaces the daily run.
  IF v_pc.daily_start IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.auto_cycles WHERE pc_id = v_pc.id AND status <> 'stopped') AND v_pc.last_daily_on IS DISTINCT FROM v_local::date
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
  v_cycle := private.advance_auto_cycle(v_pc.id);

  SELECT * INTO v_run FROM public.auto_runs
   WHERE pc_id = v_pc.id AND status NOT IN ('completed', 'stopped')
   ORDER BY created_at LIMIT 1;
  IF v_run.status = 'queued' THEN
    UPDATE public.auto_runs SET status = 'running', started_at = now() WHERE id = v_run.id
    RETURNING * INTO v_run;
  END IF;

  RETURN coalesce(v_cycle, '{}'::jsonb) || jsonb_build_object(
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
    'public.save_auto_cycle(uuid, jsonb, boolean, time, time, integer[], text)',
    'public.control_auto_cycle(uuid, text)']
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated', f);
  END LOOP;
  FOREACH f IN ARRAY ARRAY[
    'private.auto_cycle_shift(time, time, integer[], timestamp)', 'private.advance_auto_cycle(uuid)']
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
  END LOOP;
END $$;
