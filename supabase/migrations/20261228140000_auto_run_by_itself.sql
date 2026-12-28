-- Auto Run goes on without a person:
-- - a PC starts its next group when the last one has no waiting profile left;
-- - a pause made by the Bridge ends by itself, up to 3 times in a row;
-- - a plan's day ends clean, so the next one starts fresh;
-- - a launch by hand starts the 4 hour rest too;
-- - a plan can hold every profile without a group;
-- - each day has a summary.
-- A Bridge before 2.4.0 still gets one run at a time (status.many_runs is missing).

ALTER TABLE public.auto_runs
  ADD COLUMN IF NOT EXISTS resume_at timestamptz,
  ADD COLUMN IF NOT EXISTS auto_retries integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS reviewed boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN public.auto_runs.resume_at IS 'When a run the Bridge paused goes on by itself. Null: a person has to press Resume.';
COMMENT ON COLUMN public.auto_runs.auto_retries IS 'Pauses that ended by themselves since a profile was last done, or a person pressed Resume.';
COMMENT ON COLUMN public.auto_runs.reviewed IS 'The plan has looked at how this run ended.';
ALTER TABLE public.auto_run_items ADD COLUMN IF NOT EXISTS added integer NOT NULL DEFAULT 0;
COMMENT ON COLUMN public.auto_run_items.added IS 'Posts that were new in the CRM (Bridge 2.4.0).';

UPDATE public.auto_runs a SET reviewed = true
 WHERE a.status IN ('completed', 'stopped')
   AND NOT EXISTS (SELECT 1 FROM public.auto_cycles c WHERE c.run_id = a.id);

-- When a profile may be opened again. Null: now. A launch by hand counts as a
-- round, except when the profile needed a login: then someone was logging in.
CREATE OR REPLACE FUNCTION private.profile_ready_at(p_profile_id uuid)
RETURNS timestamptz LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT greatest(n.limited_until, n.last_round_at + interval '4 hours',
           CASE WHEN p.launched_by_name IS DISTINCT FROM 'Auto Run'
                 AND coalesce(n.page, 'ok') NOT IN ('logged_out', 'verify')
                THEN p.last_launched_at + interval '4 hours' END)
    FROM public.incogniton_profiles p LEFT JOIN public.nextdoor_state n ON n.profile_id = p.id
   WHERE p.id = p_profile_id;
$$;

-- As before, with the rest from profile_ready_at.
CREATE OR REPLACE FUNCTION private.add_auto_run(
  p_pc_id uuid, p_profile_ids uuid[], p_source text, p_user uuid, p_user_name text)
RETURNS jsonb LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_run uuid;
  v_added integer;
  v_resting uuid[];
  v_next timestamptz;
BEGIN
  SELECT array_agg(t.id), min(t.ready_at) INTO v_resting, v_next
    FROM (SELECT p.id, private.profile_ready_at(p.id) AS ready_at
            FROM public.incogniton_profiles p
           WHERE p.is_active AND p.id = ANY (p_profile_ids)) t
   WHERE t.ready_at > now();
  INSERT INTO public.auto_runs (pc_id, source, created_by, created_by_name)
  VALUES (p_pc_id, p_source, p_user, p_user_name) RETURNING id INTO v_run;
  INSERT INTO public.auto_run_items
    (run_id, profile_id, incogniton_profile_id, profile_name, account_area, group_name, position)
  SELECT v_run, p.id, p.incogniton_profile_id, p.profile_name, p.account_area, p.group_name, min(x.ord)
    FROM unnest(p_profile_ids) WITH ORDINALITY AS x(id, ord)
    JOIN public.incogniton_profiles p ON p.id = x.id AND p.is_active
   WHERE p.id <> ALL (coalesce(v_resting, '{}'))
   GROUP BY p.id
  ON CONFLICT (incogniton_profile_id)
    WHERE state NOT IN ('done', 'failed', 'skipped', 'cancelled') DO NOTHING;
  GET DIAGNOSTICS v_added = ROW_COUNT;
  IF v_added = 0 THEN
    DELETE FROM public.auto_runs WHERE id = v_run;
    v_run := NULL;
  END IF;
  RETURN jsonb_build_object('run_id', v_run, 'added', v_added,
    'resting', coalesce(cardinality(v_resting), 0), 'next_at', v_next);
END $$;

-- As before. A person's pause also ends the automatic retry, and a person's
-- Resume gives the run its 3 retries back.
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
  IF p_action = 'pause' AND v_run.status IN ('queued', 'running', 'paused') THEN
    UPDATE public.auto_runs SET status = 'paused', resume_at = NULL WHERE id = p_run_id;
  ELSIF p_action = 'resume' AND v_run.status = 'paused' THEN
    UPDATE public.auto_runs SET alert = NULL, resume_at = NULL, auto_retries = 0,
      status = CASE WHEN started_at IS NULL THEN 'queued' ELSE 'running' END WHERE id = p_run_id;
  ELSIF p_action = 'stop' THEN
    SELECT last_seen_at INTO v_seen FROM public.bridge_pcs WHERE id = v_run.pc_id;
    IF v_run.started_at IS NULL OR v_seen IS NULL OR v_seen < now() - interval '3 minutes' THEN
      PERFORM private.end_auto_run(p_run_id, NULL);  -- the PC isn't there to close them
    ELSE
      UPDATE public.auto_runs SET status = 'stopping', resume_at = NULL WHERE id = p_run_id;
    END IF;
  ELSIF p_action IS NULL OR p_action NOT IN ('pause', 'resume', 'stop') THEN
    RAISE EXCEPTION 'Unknown action.';
  END IF;
END $$;

-- As before, for every open group of the plan: the end of one and the start of
-- the next can be open together.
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
  PERFORM public.control_auto_run(id, p_action) FROM public.auto_runs
    WHERE cycle_id = c.id AND status NOT IN ('completed', 'stopped');
END $$;

-- May this PC start one more run? Only while everything it has goes well, and
-- no profile of it waits any more. One that was open by hand is only looked at
-- again later: it doesn't hold up the next group.
CREATE OR REPLACE FUNCTION private.pc_takes_next_run(p_pc_id uuid, p_many boolean)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT count(*) = 0 OR (coalesce(p_many, false) AND count(*) < 2 AND bool_and(
           a.status = 'running' AND NOT EXISTS (
             SELECT 1 FROM public.auto_run_items i WHERE i.run_id = a.id AND i.state = 'waiting'
                AND i.problem IS DISTINCT FROM 'already_open')))
    FROM public.auto_runs a
   WHERE a.pc_id = p_pc_id AND a.status IN ('running', 'paused', 'stopping');
$$;

-- One run as the Bridge gets it.
CREATE OR REPLACE FUNCTION private.auto_run_payload(p_run public.auto_runs)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT jsonb_build_object('id', p_run.id, 'status', p_run.status,
    'items', (SELECT coalesce(jsonb_agg(jsonb_build_object(
        'id', i.id, 'incogniton_profile_id', i.incogniton_profile_id, 'name', i.profile_name,
        'area', coalesce(i.account_area, ''), 'position', i.position, 'state', i.state,
        'attempts', i.attempts, 'command', i.command) ORDER BY i.position), '[]'::jsonb)
      FROM public.auto_run_items i WHERE i.run_id = p_run.id
       AND i.state NOT IN ('done', 'failed', 'skipped', 'cancelled')));
$$;

-- Looks at the plan's finished runs, then starts the group that waited longest.
-- Returns what the Bridge should know: stay awake, and a notice for Windows.
DROP FUNCTION IF EXISTS private.advance_auto_cycle(uuid);
CREATE OR REPLACE FUNCTION private.advance_auto_cycle(p_pc_id uuid, p_many boolean)
RETURNS jsonb LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  c public.auto_cycles;
  v_run public.auto_runs;
  v_run_id uuid;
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

  -- The shift is over: working profiles finish, no more are opened, and nobody
  -- is there to help. 45 minutes later, or when the PC comes back on another
  -- day, everything left is closed.
  UPDATE public.auto_run_items i SET state = 'cancelled', command = NULL, finished_at = now(), updated_at = now()
    FROM public.auto_runs a
   WHERE a.id = i.run_id AND a.cycle_id = c.id AND a.status NOT IN ('completed', 'stopped')
     AND i.state NOT IN ('done', 'failed', 'skipped', 'cancelled')
     AND ((NOT v_on AND i.state IN ('waiting', 'needs_help'))
          OR (a.created_at AT TIME ZONE 'Asia/Karachi')::date + c.end_time + interval '45 minutes' <= v_local);

  FOR v_run IN SELECT * FROM public.auto_runs
    WHERE cycle_id = c.id AND status IN ('completed', 'stopped') AND NOT reviewed ORDER BY finished_at
  LOOP
    v_alert := NULL;
    SELECT count(*) FILTER (WHERE state = 'done'), count(*) FILTER (WHERE state = 'failed'),
           string_agg(profile_name, ', ' ORDER BY position) FILTER (WHERE state = 'failed')
      INTO v_done, v_failed, v_names FROM public.auto_run_items WHERE run_id = v_run.id;
    UPDATE public.auto_runs SET reviewed = true, alert = CASE WHEN v_failed > 0
      THEN left(v_failed || ' failed: ' || v_names, 300) ELSE alert END WHERE id = v_run.id;
    IF c.status = 'active' AND v_run.status = 'stopped' THEN
      v_alert := v_run.label || ' was stopped. Press Resume to go on with the next group.';
    ELSIF c.status = 'active' AND v_done = 0 AND v_failed >= 2 THEN
      v_alert := 'No profile of ' || v_run.label || ' worked. Check that PC, then press Resume.';
    END IF;
    UPDATE public.auto_cycles SET updated_at = now(), alert = coalesce(v_alert, alert),
           run_id = CASE WHEN run_id = v_run.id THEN NULL ELSE run_id END,
           status = CASE WHEN v_alert IS NULL THEN status ELSE 'paused' END
     WHERE id = c.id RETURNING * INTO c;
    IF v_alert IS NOT NULL THEN
      v_notice := jsonb_build_object('title', 'The Auto Run plan is paused', 'text', v_alert);
    ELSIF v_notice IS NULL THEN
      v_notice := jsonb_build_object('title', v_run.label || ' is finished',
        'text', v_done || ' done' || CASE WHEN v_failed > 0 THEN ', ' || v_failed || ' failed' ELSE '' END);
    END IF;
  END LOOP;
  v_reply := jsonb_build_object('awake', c.status = 'active' AND v_on, 'notice', v_notice);

  -- Runs started by hand go first.
  IF c.status <> 'active' OR EXISTS (SELECT 1 FROM public.auto_runs
       WHERE pc_id = p_pc_id AND status = 'queued')
     OR NOT private.pc_takes_next_run(p_pc_id, p_many) THEN RETURN v_reply; END IF;

  IF v_on THEN
    FOR s IN
      WITH step AS (
        SELECT t.ord, t.step ->> 'key' AS key, t.step ->> 'name' AS name, t.step ->> 'group' AS grp,
               coalesce((t.step ->> 'rest')::boolean, false) AS rest,
               ARRAY(SELECT jsonb_array_elements_text(coalesce(t.step -> 'profiles', '[]'))::uuid) AS ids,
               (SELECT max(a.created_at) FROM public.auto_runs a
                 WHERE a.cycle_id = c.id AND a.step_key = t.step ->> 'key') AS last_at
          FROM jsonb_array_elements(c.steps) WITH ORDINALITY AS t(step, ord)
      ), member AS (
        SELECT step.ord, p.id, p.last_launched_at, p.profile_name, coalesce(n.page, 'ok') AS page,
               private.profile_ready_at(p.id) AS ready_at
          FROM step JOIN public.incogniton_profiles p
            ON p.is_active AND (p.group_name = step.grp OR p.id = ANY (step.ids)
                                OR (step.rest AND coalesce(btrim(p.group_name), '') = ''))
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
          INTO v_run_id;
        IF v_run_id IS NOT NULL THEN
          UPDATE public.auto_runs SET cycle_id = c.id, step_key = s.key, label = s.name WHERE id = v_run_id;
          UPDATE public.auto_cycles SET run_id = v_run_id, next_at = NULL, updated_at = now() WHERE id = c.id;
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

-- As before, and a step can also be every profile without a group: {"rest": true}.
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
      SELECT ord, CASE
        WHEN t.s -> 'rest' = 'true'::jsonb
          THEN jsonb_build_object('key', 'rest', 'name', 'Profiles without a group', 'rest', true)
        WHEN coalesce(t.s ->> 'group', '') <> ''
          THEN jsonb_build_object('key', 'g:' || (t.s ->> 'group'), 'name', t.s ->> 'group', 'group', t.s ->> 'group')
        ELSE jsonb_build_object('key', 'p:' || md5((t.s -> 'profiles')::text),
          'name', left(coalesce(nullif(btrim(t.s ->> 'name'), ''), 'Picked profiles'), 80),
          'profiles', t.s -> 'profiles') END AS step
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_steps) = 'array' THEN p_steps ELSE '[]' END)
             WITH ORDINALITY AS t(s, ord)
       WHERE t.s -> 'rest' = 'true'::jsonb OR coalesce(t.s ->> 'group', '') <> ''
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

-- One report from a Bridge, and what it should do next. Safe to repeat.
CREATE OR REPLACE FUNCTION public.bridge_sync(p_key text, p_report jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_pc public.bridge_pcs;
  v_run public.auto_runs;
  v_local timestamp := now() AT TIME ZONE 'Asia/Karachi';
  v_ids uuid[];
  v_cycle jsonb;
  v_items jsonb := CASE WHEN jsonb_typeof(p_report -> 'items') = 'array'
                        THEN p_report -> 'items' ELSE '[]'::jsonb END;
  v_many boolean := coalesce(p_report -> 'status' -> 'many_runs' = 'true'::jsonb, false);
  v_retry integer;
  v_notice jsonb;
BEGIN
  SELECT pc.* INTO v_pc FROM public.bridge_secrets s JOIN public.bridge_pcs pc ON pc.id = s.pc_id
   WHERE s.hash = private.bridge_hash(p_key) AND s.kind = 'key' AND pc.revoked_at IS NULL
   FOR UPDATE OF pc;
  IF NOT FOUND THEN RETURN NULL; END IF;

  UPDATE public.bridge_pcs SET last_seen_at = now(),
    status = CASE WHEN jsonb_typeof(p_report -> 'status') = 'object'
                  THEN p_report -> 'status' ELSE status END
   WHERE id = v_pc.id;

  -- What changed on the profiles. Finished ones never change again. The start
  -- is that of the last try, so the time shown is one real round.
  UPDATE public.auto_run_items i
     SET state = r.state, attempts = coalesce(r.attempts, i.attempts),
         posts = greatest(coalesce(r.posts, i.posts), 0), added = greatest(coalesce(r.added, i.added), 0),
         progress = left(r.progress, 200), problem = left(r.problem, 60),
         problem_detail = left(r.problem_detail, 500), position = coalesce(r.position, i.position),
         command = CASE WHEN i.command IS NOT DISTINCT FROM r.command_done THEN NULL ELSE i.command END,
         started_at = CASE WHEN r.state <> 'waiting' THEN coalesce(i.started_at, now()) END,
         finished_at = CASE WHEN r.state IN ('done', 'failed', 'skipped', 'cancelled') THEN now() END,
         updated_at = now()
    FROM jsonb_to_recordset(v_items)
         AS r(id uuid, state text, attempts integer, posts integer, added integer, progress text,
              problem text, problem_detail text, position integer, command_done text),
         public.auto_runs a
   WHERE i.id = r.id AND a.id = i.run_id AND a.pc_id = v_pc.id
     AND i.state NOT IN ('done', 'failed', 'skipped', 'cancelled');

  -- A profile worked: a later pause gets its 3 retries again.
  UPDATE public.auto_runs a SET auto_retries = 0
   WHERE a.pc_id = v_pc.id AND a.auto_retries > 0 AND a.status = 'running'
     AND EXISTS (SELECT 1 FROM public.auto_run_items i JOIN jsonb_to_recordset(v_items) AS r(id uuid, state text)
                   ON r.id = i.id AND r.state = 'done' WHERE i.run_id = a.id);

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

  -- Launched by hand while it waited here: that was its round.
  UPDATE public.auto_run_items i
     SET state = 'skipped', problem = 'by_hand', problem_detail = NULL, command = NULL,
         finished_at = now(), updated_at = now()
    FROM public.auto_runs a, public.incogniton_profiles p
   WHERE a.id = i.run_id AND a.pc_id = v_pc.id AND a.status IN ('queued', 'running', 'paused')
     AND i.state = 'waiting' AND p.id = i.profile_id AND p.last_launched_at > a.created_at
     AND p.launched_by_name IS DISTINCT FROM 'Auto Run'
     AND NOT EXISTS (SELECT 1 FROM public.nextdoor_state n
                      WHERE n.profile_id = p.id AND n.page IN ('logged_out', 'verify'));

  -- A pause the Bridge made is over.
  UPDATE public.auto_runs SET alert = NULL, resume_at = NULL,
         status = CASE WHEN started_at IS NULL THEN 'queued' ELSE 'running' END
   WHERE pc_id = v_pc.id AND status = 'paused' AND resume_at <= now();

  -- The Bridge pauses when something is wrong with the whole PC, so all its runs
  -- wait. They go on by themselves, up to 3 times. After that a person is asked.
  IF EXISTS (SELECT 1 FROM public.auto_runs
              WHERE id = (p_report -> 'pause' ->> 'run_id')::uuid AND pc_id = v_pc.id
                AND status IN ('queued', 'running')) THEN
    IF p_report -> 'pause' ->> 'retry_minutes' ~ '^\d{1,4}$' THEN
      v_retry := least(greatest((p_report -> 'pause' ->> 'retry_minutes')::integer, 1), 1440);
    END IF;
    UPDATE public.auto_runs SET status = 'paused', alert = left(p_report -> 'pause' ->> 'reason', 300),
           resume_at = CASE WHEN auto_retries < 3 THEN now() + make_interval(mins => v_retry) END,
           auto_retries = auto_retries + CASE WHEN auto_retries < 3 AND v_retry IS NOT NULL THEN 1 ELSE 0 END
     WHERE pc_id = v_pc.id
       AND (status = 'running' OR (status = 'queued' AND id = (p_report -> 'pause' ->> 'run_id')::uuid));
    IF EXISTS (SELECT 1 FROM public.auto_runs
                WHERE pc_id = v_pc.id AND status = 'paused' AND alert IS NOT NULL AND resume_at IS NULL) THEN
      v_notice := jsonb_build_object('title', 'Auto Run is paused',
        'text', left((p_report -> 'pause' ->> 'reason') || ' Then press Resume.', 200));
    END IF;
  END IF;

  -- Runs whose profiles are all finished.
  UPDATE public.auto_runs a
     SET status = CASE WHEN a.status = 'stopping' THEN 'stopped' ELSE 'completed' END,
         finished_at = now(), resume_at = NULL
   WHERE a.pc_id = v_pc.id AND a.status IN ('queued', 'running', 'paused', 'stopping')
     AND NOT EXISTS (SELECT 1 FROM public.auto_run_items i WHERE i.run_id = a.id
                      AND i.state NOT IN ('done', 'failed', 'skipped', 'cancelled'));

  -- The daily run: up to 2 hours late, never on top of an unfinished run.
  -- A plan replaces the daily run.
  IF v_pc.daily_start IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.auto_cycles WHERE pc_id = v_pc.id AND status <> 'stopped')
     AND v_pc.last_daily_on IS DISTINCT FROM v_local::date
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

  v_cycle := private.advance_auto_cycle(v_pc.id, v_many);

  -- The oldest queued run starts when the PC has nothing else to open.
  IF private.pc_takes_next_run(v_pc.id, v_many) THEN
    UPDATE public.auto_runs SET status = 'running', started_at = coalesce(started_at, now())
     WHERE id = (SELECT id FROM public.auto_runs WHERE pc_id = v_pc.id AND status = 'queued'
                  ORDER BY created_at LIMIT 1);
  END IF;

  SELECT * INTO v_run FROM public.auto_runs
   WHERE pc_id = v_pc.id AND status IN ('running', 'paused', 'stopping')
   ORDER BY created_at LIMIT 1;

  RETURN coalesce(v_cycle, '{}'::jsonb)
    || CASE WHEN v_notice IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('notice', v_notice) END
    || jsonb_build_object(
    -- Asleep, the PC could not go on by itself.
    'awake', coalesce((v_cycle ->> 'awake')::boolean, false) OR EXISTS (SELECT 1 FROM public.auto_runs
      WHERE pc_id = v_pc.id AND status = 'paused' AND resume_at IS NOT NULL),
    'pc', jsonb_build_object('id', v_pc.id, 'name', v_pc.name,
      'start_capacity', v_pc.start_capacity, 'max_capacity', v_pc.max_capacity),
    'run', CASE WHEN v_run.id IS NOT NULL THEN private.auto_run_payload(v_run) END)
    || CASE WHEN v_many THEN jsonb_build_object('runs', (
         SELECT coalesce(jsonb_agg(private.auto_run_payload(a) ORDER BY a.created_at), '[]'::jsonb)
           FROM public.auto_runs a
          WHERE a.pc_id = v_pc.id AND a.status IN ('running', 'paused', 'stopping')))
       ELSE '{}'::jsonb END;
END $$;

-- What Auto Run did on each of the last days (Pakistan time), newest first. RLS
-- of the tables applies: other roles get no rows.
CREATE OR REPLACE FUNCTION public.auto_run_days(p_days integer DEFAULT 7)
RETURNS TABLE (day date, pc_name text, done integer, failed integer, skipped integer,
               posts integer, added integer, average_minutes integer, logins integer)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT (i.finished_at AT TIME ZONE 'Asia/Karachi')::date, pc.name,
         (count(*) FILTER (WHERE i.state = 'done'))::integer,
         (count(*) FILTER (WHERE i.state = 'failed'))::integer,
         (count(*) FILTER (WHERE i.state = 'skipped'))::integer,
         coalesce(sum(i.posts), 0)::integer, coalesce(sum(i.added), 0)::integer,
         round(extract(epoch FROM avg(i.finished_at - i.started_at) FILTER (WHERE i.state = 'done')) / 60)::integer,
         (count(DISTINCT i.profile_id) FILTER (WHERE i.problem IN ('logged_out', 'verify')))::integer
    FROM public.auto_run_items i
    JOIN public.auto_runs a ON a.id = i.run_id
    JOIN public.bridge_pcs pc ON pc.id = a.pc_id
   WHERE i.finished_at >= ((now() AT TIME ZONE 'Asia/Karachi')::date
           - (least(greatest(p_days, 1), 31) - 1))::timestamp AT TIME ZONE 'Asia/Karachi'
     AND i.state <> 'cancelled'
   GROUP BY 1, pc.id, pc.name
   ORDER BY 1 DESC, 2;
$$;

REVOKE ALL ON FUNCTION public.auto_run_days(integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.auto_run_days(integer) TO authenticated;
DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'private.profile_ready_at(uuid)', 'private.pc_takes_next_run(uuid, boolean)',
    'private.auto_run_payload(public.auto_runs)', 'private.advance_auto_cycle(uuid, boolean)']
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
  END LOOP;
END $$;
