-- What Auto Run last saw of Nextdoor in each profile: working, logged out,
-- asking for a check, or limited ("Throttled, wait 3600 seconds").
--
-- A limited profile is left out of runs until its wait is over, and every
-- profile rests 4 hours between two rounds (NEXTDOOR_REST_HOURS in auto-run.ts).
-- Filled by a trigger, from what the Bridge already reports about a run.

CREATE TABLE IF NOT EXISTS public.nextdoor_state (
  profile_id uuid PRIMARY KEY REFERENCES public.incogniton_profiles(id) ON DELETE CASCADE,
  page text NOT NULL DEFAULT 'ok' CONSTRAINT nextdoor_state_page_check
    CHECK (page IN ('ok', 'logged_out', 'verify', 'limited')),
  limited_until timestamptz,
  last_round_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.nextdoor_state ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.nextdoor_state FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.nextdoor_state TO authenticated;
GRANT ALL ON TABLE public.nextdoor_state TO service_role;
DROP POLICY IF EXISTS "nextdoor_state: profile roles read" ON public.nextdoor_state;
CREATE POLICY "nextdoor_state: profile roles read" ON public.nextdoor_state FOR SELECT TO authenticated
  USING ((SELECT public.can_use_browser_profiles()));

CREATE OR REPLACE FUNCTION private.track_nextdoor_state()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_wait integer;
BEGIN
  IF NEW.profile_id IS NULL THEN RETURN NULL; END IF;
  IF NEW.problem = 'limited' THEN
    -- The Bridge sends the seconds Nextdoor asked to wait; an hour when unreadable.
    v_wait := CASE WHEN NEW.problem_detail ~ '^\d{1,6}$' THEN NEW.problem_detail::integer ELSE 3600 END;
    INSERT INTO public.nextdoor_state AS s (profile_id, page, limited_until, updated_at)
    VALUES (NEW.profile_id, 'limited', now() + make_interval(secs => least(greatest(v_wait, 60), 86400)), now())
    ON CONFLICT (profile_id) DO UPDATE
      SET page = 'limited', limited_until = excluded.limited_until, updated_at = now();
  ELSIF NEW.problem IN ('logged_out', 'verify') THEN
    INSERT INTO public.nextdoor_state AS s (profile_id, page, updated_at)
    VALUES (NEW.profile_id, NEW.problem, now())
    ON CONFLICT (profile_id) DO UPDATE SET page = excluded.page, updated_at = now();
  ELSIF NEW.state IN ('running', 'sending', 'done') AND NEW.state IS DISTINCT FROM OLD.state THEN
    INSERT INTO public.nextdoor_state AS s (profile_id, last_round_at, updated_at)
    VALUES (NEW.profile_id, now(), now())
    ON CONFLICT (profile_id) DO UPDATE
      SET page = 'ok', limited_until = NULL, last_round_at = now(), updated_at = now();
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION private.track_nextdoor_state() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS track_nextdoor_state ON public.auto_run_items;
CREATE TRIGGER track_nextdoor_state AFTER UPDATE ON public.auto_run_items
  FOR EACH ROW WHEN (NEW.state IS DISTINCT FROM OLD.state OR NEW.problem IS DISTINCT FROM OLD.problem)
  EXECUTE FUNCTION private.track_nextdoor_state();

-- As before, and now also leaves out profiles that are limited or resting.
CREATE OR REPLACE FUNCTION private.add_auto_run(
  p_pc_id uuid, p_profile_ids uuid[], p_source text, p_user uuid, p_user_name text)
RETURNS jsonb LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_run uuid;
  v_added integer;
  v_resting uuid[];
  v_next timestamptz;
BEGIN
  SELECT array_agg(t.profile_id), min(t.ready_at) INTO v_resting, v_next
    FROM (SELECT s.profile_id, greatest(s.limited_until, s.last_round_at + interval '4 hours') AS ready_at
            FROM public.nextdoor_state s JOIN public.incogniton_profiles p ON p.id = s.profile_id AND p.is_active
           WHERE s.profile_id = ANY (p_profile_ids)) t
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
