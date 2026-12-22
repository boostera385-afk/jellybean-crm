-- AI mature: hold reserved fresh leads for 2 hours instead of 45 minutes.
--
-- Lookups run at about 60 leads an hour, so leads were going back to the team
-- before their lookup. Only the hold time in ai_mature_reserve() changes.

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
  v_total integer;
  v_live integer;
  v_on boolean;
  v_released integer := 0;
  v_reserved integer := 0;
BEGIN
  IF v_bot IS NULL THEN
    RETURN jsonb_build_object('on', false, 'released', 0, 'reserved', 0);
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('ai_mature_reserve'));

  SELECT count(*), count(*) FILTER (WHERE d.source = 'live') INTO v_total, v_live
    FROM public.ai_mature_decisions d WHERE d.decision = 'forwarded';
  v_on := coalesce((v_settings ->> 'enabled')::boolean, false)
          AND v_started IS NOT NULL
          AND v_total < coalesce((v_settings ->> 'target')::integer, 100)
          AND v_live < coalesce((v_settings ->> 'limit')::integer, 100)
          -- Without the automatic lookup the bot would only hold leads back.
          AND coalesce((SELECT s.value ->> 'autoEnabled' = 'true' FROM public.shared_state s
                         WHERE s.key = 'lead_enrichment_settings'), false);

  UPDATE public.raw_lead_cache r
     SET assigned_to = NULL, assigned_myself_at = NULL
    FROM public.ai_mature_reservations v
   WHERE v.raw_lead_cache_id = r.id
     AND r.assigned_to = v_bot
     AND r.category IS NULL
     AND (NOT v_on
          OR v.reserved_at < now() - interval '2 hours'
          OR r.lead IS DISTINCT FROM 'yes'
          OR EXISTS (SELECT 1 FROM public.ai_mature_decisions d WHERE d.raw_lead_cache_id = r.id)
          OR EXISTS (SELECT 1 FROM public.lead_enrichments e
                      WHERE e.raw_lead_cache_id = r.id
                        AND (e.status = 'skipped'
                             OR (e.status = 'failed' AND e.retry_count >= 3))
                        AND coalesce(btrim(r.phone), '') = ''));
  GET DIAGNOSTICS v_released = ROW_COUNT;

  IF v_on THEN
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

-- One time: forget the reservation of leads that already went back, are unclaimed
-- and still wait for their lookup, so the next run can reserve them again.
DELETE FROM public.ai_mature_reservations v
 USING public.raw_lead_cache r
 WHERE r.id = v.raw_lead_cache_id
   AND r.lead = 'yes'
   AND r.category IS NULL
   AND r.assigned_to IS NULL
   AND r.assigned_myself_at IS NULL
   AND EXISTS (SELECT 1 FROM public.lead_enrichments e
                WHERE e.raw_lead_cache_id = r.id
                  AND e.status IN ('pending', 'processing'))
   AND NOT EXISTS (SELECT 1 FROM public.ai_mature_decisions d
                    WHERE d.raw_lead_cache_id = r.id);
