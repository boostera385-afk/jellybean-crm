-- Applied to the live database on 23 Oct 2026 and recorded in the migration
-- history then, but never committed. Added on 15 Dec 2026, copied from the
-- recorded statement, so the repo matches the history. Later migrations
-- (20261023150000_quo_ai_inbox_keys and after) replace this function.
CREATE OR REPLACE FUNCTION public.claim_quo_ai_job() RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE j private.quo_ai_sync_jobs; r public.lead_ai_status_runs; q public.qualified_leads; lease uuid;
BEGIN
  PERFORM pg_advisory_xact_lock(20261021,61);
  PERFORM public.expire_quo_ai_jobs();
  IF EXISTS(SELECT 1 FROM private.quo_ai_sync_jobs WHERE lease_until>now()) THEN RETURN NULL; END IF;
  FOR j IN SELECT * FROM private.quo_ai_sync_jobs WHERE next_attempt_at<=now()
    ORDER BY created_at,run_id FOR UPDATE SKIP LOCKED
  LOOP
    SELECT * INTO r FROM public.lead_ai_status_runs WHERE id=j.run_id;
    SELECT * INTO q FROM public.qualified_leads WHERE id=r.lead_id;
    IF NOT FOUND OR q.cs_status='need_follow_up' OR r.source_key<>public.lead_ai_source_key(q)
      OR (r.actor_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.user_roles
        WHERE user_id=r.actor_id AND role::text IN ('admin','sub_admin','cs_admin'))) THEN
      UPDATE public.lead_ai_status_runs SET outcome='stale',finished_at=now() WHERE id=j.run_id;
      DELETE FROM private.quo_ai_sync_jobs WHERE run_id=j.run_id;
      CONTINUE;
    END IF;
    lease := gen_random_uuid();
    UPDATE private.quo_ai_sync_jobs SET lease_token=lease,lease_until=now()+interval '2 minutes'
      WHERE run_id=j.run_id;
    RETURN jsonb_build_object('runId',j.run_id,'leaseToken',lease,'leadId',q.id,
      'inboxIds',j.inbox_ids,'checkpoint',j.encrypted_checkpoint,'snapshot',j.created_at,'failures',j.failures,
      'customerNumber',q.customer_number,'customerNumber2',q.customer_number_2,'extraNumbers',q.extra_numbers,
      'assignedAt',q.assigned_at,'createdAt',q.created_at,'service',q.service,
      -- True only when this job reads exactly the inbox the lead's number_name
      -- maps to. "Already received before" is judged only then.
      'inboxMatched',EXISTS(SELECT 1 FROM private.quo_inbox_keys k
        WHERE k.name_key = public.quo_name_key(q.number_name)
          AND j.inbox_ids = ARRAY[k.inbox_id]));
  END LOOP;
  RETURN NULL;
END $$;
