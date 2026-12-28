-- AI mature: reserve a fresh Yes lead the moment its lookup is queued.
--
-- The reserve job runs every 20 seconds, so a quick click could claim a new lead
-- first. The lookup row is added in the same transaction as the AI's yes: now the
-- lead is reserved there too, before anyone else can see it as a Yes lead. The
-- job stays, to give leads back and to catch any lead the trigger missed.
-- A lead a person already claimed is never touched.
--
-- The team must not run out of work because of it:
--  - a lead the bot can't use goes back the moment its lookup result is final;
--  - with fewer than 5 free Yes leads, the bot gives back its oldest leads that
--    have waited 10 minutes for their lookup;
--  - no lead is held longer than 20 minutes (45 before).
-- A lead given back can still be sent by the bot while nobody has claimed it.

-- 1. One rule for when the bot reserves -----------------------------------------------
CREATE OR REPLACE FUNCTION private.ai_mature_reserving()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce((x.s ->> 'enabled')::boolean, false)
         AND x.s ->> 'userId' IS NOT NULL
         AND x.s ->> 'startedAt' IS NOT NULL
         -- Without the automatic lookup the bot would only hold leads back.
         AND coalesce((SELECT e.value ->> 'autoEnabled' = 'true' FROM public.shared_state e
                        WHERE e.key = 'lead_enrichment_settings'), false)
         AND private.ai_mature_sent_today() < coalesce((x.s ->> 'limit')::integer, 100)
    FROM (SELECT private.ai_mature_settings() AS s) x;
$$;
REVOKE ALL ON FUNCTION private.ai_mature_reserving() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.ai_mature_reserve()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_settings jsonb := private.ai_mature_settings();
  v_bot uuid := (v_settings ->> 'userId')::uuid;
  v_started timestamptz := (v_settings ->> 'startedAt')::timestamptz;
  v_on boolean;
  v_released integer := 0;
  v_reserved integer := 0;
  v_free integer;
  v_given integer := 0;
BEGIN
  IF v_bot IS NULL THEN
    RETURN jsonb_build_object('on', false, 'released', 0, 'reserved', 0);
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('ai_mature_reserve'));

  v_on := private.ai_mature_reserving();

  UPDATE public.raw_lead_cache r
     SET assigned_to = NULL, assigned_myself_at = NULL
    FROM public.ai_mature_reservations v
   WHERE v.raw_lead_cache_id = r.id
     AND r.assigned_to = v_bot
     AND r.category IS NULL
     AND (NOT v_on
          OR v.reserved_at < now() - interval '20 minutes'
          OR r.lead IS DISTINCT FROM 'yes'
          OR EXISTS (SELECT 1 FROM public.ai_mature_decisions d WHERE d.raw_lead_cache_id = r.id)
          OR EXISTS (SELECT 1 FROM public.lead_enrichments e
                      WHERE e.raw_lead_cache_id = r.id
                        AND (e.status = 'skipped'
                             OR (e.status = 'failed' AND e.retry_count >= 3))
                        AND coalesce(btrim(r.phone), '') = ''));
  GET DIAGNOSTICS v_released = ROW_COUNT;

  IF v_on THEN
    -- Keep 5 free Yes leads for the team, as far as slow lookups allow it.
    SELECT count(*) INTO v_free FROM (
      SELECT 1 FROM public.raw_lead_cache f
       WHERE f.lead = 'yes' AND f.category IS NULL
         AND f.assigned_to IS NULL AND f.assigned_myself_at IS NULL
       LIMIT 5) x;
    IF v_free < 5 THEN
      WITH slow AS (
        SELECT r.id
          FROM public.ai_mature_reservations v
          JOIN public.raw_lead_cache r ON r.id = v.raw_lead_cache_id
          JOIN public.lead_enrichments e ON e.raw_lead_cache_id = r.id
         WHERE r.assigned_to = v_bot
           AND r.category IS NULL
           AND e.status IN ('pending', 'processing', 'failed')
           AND v.reserved_at < now() - interval '10 minutes'
         ORDER BY v.reserved_at, r.id
         LIMIT 5 - v_free
         FOR UPDATE OF r SKIP LOCKED
      )
      UPDATE public.raw_lead_cache r
         SET assigned_to = NULL, assigned_myself_at = NULL
        FROM slow
       WHERE r.id = slow.id;
      GET DIAGNOSTICS v_given = ROW_COUNT;
      v_released := v_released + v_given;
    END IF;

    WITH picked AS (
      SELECT r.id
        FROM public.lead_enrichments e
        JOIN public.raw_lead_cache r ON r.id = e.raw_lead_cache_id
       WHERE e.status IN ('pending', 'processing')
         AND r.created_at >= v_started
         AND r.lead = 'yes'
         AND r.category IS NULL
         AND r.assigned_to IS NULL
         AND r.assigned_myself_at IS NULL
         AND coalesce(r.duplicate_detected, false) = false
         AND coalesce(btrim(r.phone), '') = ''
         AND NOT EXISTS (SELECT 1 FROM public.ai_mature_reservations v
                          WHERE v.raw_lead_cache_id = r.id)
         AND NOT EXISTS (SELECT 1 FROM public.ai_mature_decisions d
                          WHERE d.raw_lead_cache_id = r.id)
       ORDER BY r.created_at, r.id
       LIMIT 100
       FOR UPDATE OF r SKIP LOCKED
    ), taken AS (
      UPDATE public.raw_lead_cache r
         SET assigned_to = v_bot, assigned_myself_at = now()
        FROM picked p
       WHERE r.id = p.id
      RETURNING r.id
    )
    INSERT INTO public.ai_mature_reservations (raw_lead_cache_id)
    SELECT t.id FROM taken t;
    GET DIAGNOSTICS v_reserved = ROW_COUNT;
  END IF;

  RETURN jsonb_build_object('on', v_on, 'released', v_released, 'reserved', v_reserved);
END;
$$;

-- 2. Reserve at once ----------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.tg_ai_mature_reserve_now()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_settings jsonb;
BEGIN
  IF private.ai_mature_reserving() IS NOT TRUE THEN
    RETURN NULL;
  END IF;
  v_settings := private.ai_mature_settings();

  WITH taken AS (
    UPDATE public.raw_lead_cache r
       SET assigned_to = (v_settings ->> 'userId')::uuid, assigned_myself_at = now()
     WHERE r.id = NEW.raw_lead_cache_id
       AND r.created_at >= (v_settings ->> 'startedAt')::timestamptz
       AND r.lead = 'yes'
       AND r.category IS NULL
       AND r.assigned_to IS NULL
       AND r.assigned_myself_at IS NULL
       AND coalesce(r.duplicate_detected, false) = false
       AND coalesce(btrim(r.phone), '') = ''
       AND NOT EXISTS (SELECT 1 FROM public.ai_mature_reservations v
                        WHERE v.raw_lead_cache_id = r.id)
       AND NOT EXISTS (SELECT 1 FROM public.ai_mature_decisions d
                        WHERE d.raw_lead_cache_id = r.id)
    RETURNING r.id
  )
  INSERT INTO public.ai_mature_reservations (raw_lead_cache_id)
  SELECT t.id FROM taken t;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  -- Never stop a lead from being saved: the reserve job picks it up.
  RAISE WARNING 'ai_mature_reserve_now: %', SQLERRM;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION private.tg_ai_mature_reserve_now() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS ai_mature_reserve_now ON public.lead_enrichments;
CREATE TRIGGER ai_mature_reserve_now
  AFTER INSERT ON public.lead_enrichments
  FOR EACH ROW WHEN (NEW.status = 'pending')
  EXECUTE FUNCTION private.tg_ai_mature_reserve_now();

-- 3. Give a lead back the moment the bot can't use it --------------------------------------
-- A found result is final once the smart pick is saved (smart_checked_at), which
-- comes after status = 'completed'. Leads with a usable or CS-confirmed number, and
-- unclear cases, are left to the bot's next run. The reasons are the bot's own
-- (decide() in supabase/functions/_shared/ai-mature-bot.ts).
CREATE OR REPLACE FUNCTION private.tg_ai_mature_return_now()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_settings jsonb := private.ai_mature_settings();
  v_reason text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.raw_lead_cache r
     WHERE r.id = NEW.raw_lead_cache_id AND r.category IS NULL
       AND r.assigned_to = (v_settings ->> 'userId')::uuid
       AND coalesce(btrim(r.phone), '') = '') THEN
    RETURN NULL;
  END IF;

  IF NEW.status = 'skipped' OR (NEW.status = 'failed' AND NEW.retry_count >= 3) THEN
    UPDATE public.raw_lead_cache r
       SET assigned_to = NULL, assigned_myself_at = NULL
     WHERE r.id = NEW.raw_lead_cache_id;
    RETURN NULL;
  END IF;

  IF NEW.status = 'not_found' THEN
    v_reason := 'no_match';
  ELSIF NEW.status = 'completed' AND NEW.smart_checked_at IS NOT NULL THEN
    v_reason := CASE
      WHEN NEW.best_match IS NULL THEN 'no_match'
      WHEN NOT coalesce(v_settings -> 'matches', '["Strong"]'::jsonb) ? NEW.best_match
        THEN lower(NEW.best_match) || '_match'
      WHEN NEW.line_check ->> 'status' = 'none_active' THEN 'no_active_number'
      WHEN NEW.line_check ->> 'status' = 'no_mobile' THEN 'no_mobile'
    END;
  END IF;
  IF v_reason IS NULL OR private.ai_mature_trusted_phone(NEW.raw_lead_cache_id) IS NOT NULL THEN
    RETURN NULL;
  END IF;

  -- Recording "left for the team" gives the lead back (trigger ai_mature_release).
  PERFORM public.ai_mature_record(NEW.raw_lead_cache_id, v_reason, jsonb_build_object(
    'bestMatch', NEW.best_match, 'bestPhone', NEW.best_phone,
    'lineStatus', NEW.line_check ->> 'status', 'peopleFound', NEW.people_found));
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  -- Never lose a lookup result: the bot's next run or the reserve job does it.
  RAISE WARNING 'ai_mature_return_now: %', SQLERRM;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION private.tg_ai_mature_return_now() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS ai_mature_return_now ON public.lead_enrichments;
CREATE TRIGGER ai_mature_return_now
  AFTER UPDATE ON public.lead_enrichments
  FOR EACH ROW WHEN (
    NEW.status IN ('completed', 'not_found', 'skipped', 'failed')
    AND (NEW.status IS DISTINCT FROM OLD.status
         OR NEW.smart_checked_at IS DISTINCT FROM OLD.smart_checked_at))
  EXECUTE FUNCTION private.tg_ai_mature_return_now();

-- 4. "Assign N to me" may take the leads the bot gave back ----------------------------------
CREATE OR REPLACE FUNCTION public.assign_raw_leads_to_me(p_limit integer)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _uid uuid := auth.uid();
  _n   integer;
  _lookup_on boolean := coalesce((
    SELECT s.value ->> 'autoEnabled' = 'true' FROM public.shared_state s
     WHERE s.key = 'lead_enrichment_settings'), false);
BEGIN
  IF _uid IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  IF NOT (
    public.current_user_has_role_text('admin')
    OR public.current_user_has_role_text('sub_admin')
    OR public.current_user_has_role_text('scraping')
    OR public.current_user_has_role_text('maturing')
    OR public.current_user_has_role_text('acc_handler')
  ) THEN
    RAISE EXCEPTION 'Not authorized';
  END IF;

  IF p_limit IS NULL OR p_limit < 1 THEN
    RETURN 0;
  END IF;
  p_limit := least(p_limit, 100);

  -- A lead that already has a number takes seconds to check, so it goes
  -- first, then leads whose automatic lookup is Ready (Strong + active or
  -- verified number). Names with only a last initial go last.
  WITH picked AS (
    SELECT id
    FROM public.raw_lead_cache rc
    WHERE lead = 'yes'
      AND category IS NULL
      AND assigned_to IS NULL
      AND assigned_myself_at IS NULL
      -- A lead whose automatic lookup is about to finish is left alone, for 30
      -- minutes at most, so a stuck lookup can't hold it. One the AI mature bot
      -- gave back is free now, even with its lookup still running.
      AND NOT (
        _lookup_on
        AND coalesce(btrim(phone), '') = ''
        AND EXISTS (
          SELECT 1 FROM public.lead_enrichments w
           WHERE w.raw_lead_cache_id = rc.id
             AND w.status IN ('pending', 'processing')
             AND w.created_at > now() - interval '30 minutes')
        AND NOT EXISTS (
          SELECT 1 FROM public.ai_mature_reservations v WHERE v.raw_lead_cache_id = rc.id)
      )
    ORDER BY
      (coalesce(btrim(phone), '') = '') ASC,
      EXISTS (
        SELECT 1 FROM public.lead_enrichments e
         WHERE e.raw_lead_cache_id = rc.id AND e.ready
      ) DESC,
      (btrim(coalesce(data->>'Account Name', '')) ~ '^\S+\s+[[:alpha:]]\.?$') ASC,
      captured_at DESC NULLS LAST,
      id DESC
    LIMIT p_limit
    FOR UPDATE OF rc SKIP LOCKED
  )
  UPDATE public.raw_lead_cache AS r
  SET assigned_to = _uid,
      assigned_myself_at = now()
  FROM picked
  WHERE r.id = picked.id;

  GET DIAGNOSTICS _n = ROW_COUNT;
  RETURN _n;
END;
$$;
