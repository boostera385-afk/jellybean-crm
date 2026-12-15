-- CS no longer scores AI drafts or picks edit reasons by hand. Approving a
-- reply records the AI draft, CS's final text, the word-level changes and
-- which parts of the draft CS changed (greeting, opening, questions, ending,
-- or other when the draft didn't follow the usual layout). The server works
-- out the parts; CS only edits and approves.
--
-- Teach the AI now learns automatically: every edited approval is a teaching
-- example unless an admin or CS admin skips it. Earlier rows keep their
-- scores and reasons (rubric_version 1); new rows are rubric_version 2.

DO $$
DECLARE v_name text;
BEGIN
  FOR v_name IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'private.cs_reply_reviews'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%rubric_version%'
  LOOP
    EXECUTE format('ALTER TABLE private.cs_reply_reviews DROP CONSTRAINT %I', v_name);
  END LOOP;
END $$;

ALTER TABLE private.cs_reply_reviews
  ADD COLUMN changed_parts text[] NOT NULL DEFAULT '{}'
    CHECK (changed_parts <@ ARRAY['greeting','opening','questions','ending','other']::text[]),
  ADD CONSTRAINT cs_reply_reviews_rubric_check CHECK (
    (outcome = 'manual' AND run_id IS NULL AND rubric_version IS NULL
      AND accuracy IS NULL AND questions IS NULL AND wording IS NULL)
    OR (outcome <> 'manual' AND run_id IS NOT NULL AND (
      (rubric_version = 1 AND accuracy IS NOT NULL AND questions IS NOT NULL AND wording IS NOT NULL)
      OR (rubric_version = 2 AND accuracy IS NULL AND questions IS NULL AND wording IS NULL)))
  );

-- Save an approved reply without a manual score. Same checks as
-- cs_approve_reply (access, stale draft, retried request), which stays for
-- any client still sending scores.
CREATE FUNCTION public.cs_save_reply(
  p_lead_id uuid, p_actor_id uuid, p_run_id uuid, p_previous_id uuid,
  p_expected_at timestamptz, p_request_id uuid, p_text text,
  p_changes jsonb, p_changed_parts text[], p_manual boolean
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  v_lead public.qualified_leads;
  v_draft private.cs_reply_drafts;
  v_previous private.cs_reply_reviews;
  v_outcome text;
  v_reviewed_run uuid;
BEGIN
  SELECT * INTO v_lead FROM public.qualified_leads WHERE id = p_lead_id FOR UPDATE;
  IF NOT FOUND OR NOT private.cs_reply_can_review(v_lead, p_actor_id) THEN
    RAISE EXCEPTION 'Reply review access required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_previous FROM private.cs_reply_reviews WHERE lead_id = p_lead_id
    ORDER BY approved_at DESC, id DESC LIMIT 1;
  SELECT * INTO v_draft FROM private.cs_reply_drafts WHERE lead_id = p_lead_id
    AND (v_previous.outcome IS DISTINCT FROM 'manual' OR activated_at > v_previous.approved_at)
    ORDER BY activated_at DESC, run_id DESC LIMIT 1;

  v_reviewed_run := CASE WHEN NOT p_manual THEN p_run_id END;
  IF v_previous.id = p_request_id THEN
    RETURN v_previous.reviewer_id IS NOT DISTINCT FROM p_actor_id
      AND v_previous.run_id IS NOT DISTINCT FROM v_reviewed_run
      AND v_draft.run_id IS NOT DISTINCT FROM v_reviewed_run
      AND v_previous.final_text = p_text
      AND coalesce(v_lead.marketing_notes,'') = p_text;
  END IF;
  IF v_draft.run_id IS DISTINCT FROM p_run_id
     OR v_previous.id IS DISTINCT FROM p_previous_id
     OR v_lead.updated_at IS DISTINCT FROM p_expected_at THEN RETURN false; END IF;

  v_outcome := CASE WHEN v_reviewed_run IS NULL THEN 'manual'
    WHEN p_text = v_draft.original_text THEN 'as_is' ELSE 'edited' END;
  IF p_text IS NULL OR length(p_text) > 2000 OR (v_outcome <> 'manual' AND btrim(p_text) = '')
    OR p_changes IS NULL OR jsonb_typeof(p_changes) <> 'array'
    OR p_changed_parts IS NULL
    OR NOT (p_changed_parts <@ ARRAY['greeting','opening','questions','ending','other']::text[]) THEN
    RAISE EXCEPTION 'Write the reply before approving it' USING ERRCODE = '22023';
  END IF;
  INSERT INTO private.cs_reply_reviews (
    id, lead_id, run_id, reviewer_id, service, final_text, outcome,
    rubric_version, reasons, changes, changed_parts
  ) VALUES (
    p_request_id, p_lead_id, v_reviewed_run, p_actor_id,
    CASE WHEN v_reviewed_run IS NULL THEN v_lead.service ELSE v_draft.service END, p_text, v_outcome,
    CASE WHEN v_reviewed_run IS NOT NULL THEN 2 END, '{}',
    CASE WHEN v_outcome = 'edited' THEN p_changes ELSE '[]'::jsonb END,
    CASE WHEN v_outcome = 'edited' THEN p_changed_parts ELSE '{}'::text[] END
  );
  UPDATE public.qualified_leads SET marketing_notes = nullif(p_text,'') WHERE id = p_lead_id;
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.cs_save_reply(uuid,uuid,uuid,uuid,timestamptz,uuid,text,jsonb,text[],boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cs_save_reply(uuid,uuid,uuid,uuid,timestamptz,uuid,text,jsonb,text[],boolean) TO service_role;

-- The editor's history shows which parts CS changed.
CREATE OR REPLACE FUNCTION public.cs_reply_review_state(p_lead_id uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  v_lead public.qualified_leads;
  v_draft private.cs_reply_drafts;
  v_review private.cs_reply_reviews;
  v_reviews jsonb;
BEGIN
  SELECT * INTO v_lead FROM public.qualified_leads WHERE id = p_lead_id;
  IF NOT FOUND OR NOT private.cs_reply_can_review(v_lead, auth.uid()) THEN
    RAISE EXCEPTION 'Reply review access required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_review FROM private.cs_reply_reviews WHERE lead_id = p_lead_id
    ORDER BY approved_at DESC, id DESC LIMIT 1;
  SELECT * INTO v_draft FROM private.cs_reply_drafts WHERE lead_id = p_lead_id
    AND (v_review.outcome IS DISTINCT FROM 'manual' OR activated_at > v_review.approved_at)
    ORDER BY activated_at DESC, run_id DESC LIMIT 1;
  SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY r.approved_at DESC, r.id DESC), '[]')
    INTO v_reviews
  FROM (
    SELECT rv.id, rv.outcome, rv.approved_at, rv.score, rv.reasons, rv.changed_parts, rv.final_text,
      rv.quo_message_id, d.original_text,
      CASE WHEN m.lead_ids = ARRAY[p_lead_id] THEN m.status END AS quo_status,
      CASE WHEN m.lead_ids = ARRAY[p_lead_id] THEN m.body END AS quo_text,
      CASE WHEN m.lead_ids = ARRAY[p_lead_id] THEN m.message_created_at END AS quo_sent_at
    FROM private.cs_reply_reviews rv
    LEFT JOIN private.cs_reply_drafts d ON d.run_id = rv.run_id
    LEFT JOIN private.quo_messages m ON m.id = rv.quo_message_id
    WHERE rv.lead_id = p_lead_id
    ORDER BY rv.approved_at DESC, rv.id DESC LIMIT 20
  ) r;
  RETURN jsonb_build_object(
    'text', coalesce(v_lead.marketing_notes,''),
    'updatedAt', v_lead.updated_at,
    'runId', v_draft.run_id,
    'original', v_draft.original_text,
    'lastReviewId', v_review.id,
    'approvedId', CASE WHEN v_review.run_id IS NOT DISTINCT FROM v_draft.run_id
      AND v_review.final_text = coalesce(v_lead.marketing_notes,'') THEN v_review.id END,
    'history', v_reviews
  );
END;
$$;
-- Reply quality: adds how often CS changed each part. Scores and reasons
-- only come from earlier, hand-scored rows.
CREATE OR REPLACE FUNCTION public.cs_reply_review_summary(p_days integer)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''
AS $$
DECLARE v_result jsonb;
BEGIN
  IF NOT (public.current_user_has_role_text('admin') OR public.current_user_has_role_text('cs_admin')) THEN
    RAISE EXCEPTION 'CS admin access required' USING ERRCODE = '42501';
  END IF;
  IF p_days IS NULL OR p_days NOT IN (7,30) THEN
    RAISE EXCEPTION 'Select 7 or 30 days' USING ERRCODE = '22023';
  END IF;
  WITH reviews AS (
    SELECT r.service, run.prompt_version AS version, r.outcome, r.score, r.reasons,
      r.changed_parts, r.accuracy, r.questions, r.wording,
      (m.status = 'delivered' AND m.lead_ids = ARRAY[r.lead_id]) AS delivered,
      (replace(btrim(m.body), E'\r\n', E'\n') = replace(btrim(r.final_text), E'\r\n', E'\n')) AS exact
    FROM private.cs_reply_reviews r
    JOIN public.cs_compose_runs run ON run.id = r.run_id
    LEFT JOIN private.quo_messages m ON m.id = r.quo_message_id
    WHERE r.approved_at >= now() - make_interval(days => p_days) AND r.outcome <> 'manual'
  ), breakdown AS (
    SELECT service, version, count(*) AS total,
      count(*) FILTER (WHERE outcome = 'as_is') AS as_is,
      count(*) FILTER (WHERE outcome = 'edited') AS edited,
      round(avg(score),1) AS average,
      round(avg(accuracy),1) AS accuracy,
      round(avg(questions),1) AS questions,
      round(avg(wording),1) AS wording,
      count(*) FILTER (WHERE delivered) AS delivered,
      count(*) FILTER (WHERE delivered AND exact) AS delivered_exact
    FROM reviews GROUP BY service, version
  ), reasons AS (
    SELECT service, version, reason.tag, count(*) AS n
    FROM reviews CROSS JOIN LATERAL unnest(reviews.reasons) AS reason(tag)
    GROUP BY service, version, reason.tag
  ), parts AS (
    SELECT service, version, part.tag, count(*) AS n
    FROM reviews CROSS JOIN LATERAL unnest(reviews.changed_parts) AS part(tag)
    GROUP BY service, version, part.tag
  )
  SELECT coalesce(jsonb_agg(
    to_jsonb(b) || jsonb_build_object(
      'reasons', coalesce((
        SELECT jsonb_object_agg(r.tag,r.n) FROM reasons r
        WHERE r.service IS NOT DISTINCT FROM b.service AND r.version = b.version
      ), '{}'),
      'parts', coalesce((
        SELECT jsonb_object_agg(p.tag,p.n) FROM parts p
        WHERE p.service IS NOT DISTINCT FROM b.service AND p.version = b.version
      ), '{}')
    ) ORDER BY b.total DESC, b.service, b.version
  ), '[]') INTO v_result FROM breakdown b;
  RETURN v_result;
END;
$$;

-- Teach the AI is automatic: the composer uses every latest edited approval
-- that no one skipped, newest first.
CREATE OR REPLACE FUNCTION public.cs_approved_reply_examples(p_limit integer)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object(
      'review_id', c.review_id, 'lead_id', c.lead_id, 'service', c.service,
      'draft', c.draft, 'corrected', c.corrected, 'customer_name', c.customer_name,
      'reasons', to_jsonb(c.reasons), 'score', c.score, 'delivery', c.delivery,
      'input_snapshot', c.input_snapshot, 'version', c.version,
      'decided_at', coalesce(c.decided_at, c.approved_at)
    ) ORDER BY coalesce(c.decided_at, c.approved_at) DESC, c.review_id), '[]')
  FROM (
    SELECT * FROM private.cs_reply_example_candidates() c
    WHERE c.status IN ('approved','pending')
    ORDER BY coalesce(c.decided_at, c.approved_at) DESC, c.review_id
    LIMIT least(greatest(coalesce(p_limit, 80), 1), 500)
  ) c;
$$;
REVOKE ALL ON FUNCTION public.cs_approved_reply_examples(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cs_approved_reply_examples(integer) TO service_role;

-- "Teaching the AI" lists every fix the AI learns from: new ones and ones a
-- lead approved before learning became automatic.
CREATE OR REPLACE FUNCTION public.cs_reply_example_queue(p_status text, p_limit integer)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''
AS $$
DECLARE v_result jsonb;
BEGIN
  IF NOT (public.current_user_has_role_text('admin') OR public.current_user_has_role_text('cs_admin')) THEN
    RAISE EXCEPTION 'CS admin access required' USING ERRCODE = '42501';
  END IF;
  IF p_status IS NULL OR p_status NOT IN ('pending','approved','skipped') THEN
    RAISE EXCEPTION 'Choose pending, approved or skipped' USING ERRCODE = '22023';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'Limit must be 1 to 100' USING ERRCODE = '22023';
  END IF;
  SELECT coalesce(jsonb_agg(jsonb_build_object(
      'review_id', c.review_id, 'lead_id', c.lead_id, 'service', c.service,
      'approved_at', c.approved_at, 'draft', c.draft, 'corrected', c.corrected,
      'score', c.score, 'reasons', to_jsonb(c.reasons), 'note', c.note,
      'delivery', c.delivery, 'status', c.status, 'decided_at', c.decided_at
    ) ORDER BY coalesce(c.decided_at, c.approved_at) DESC, c.review_id), '[]')
  INTO v_result
  FROM (
    SELECT * FROM private.cs_reply_example_candidates() c
    WHERE c.status = p_status OR (p_status = 'pending' AND c.status = 'approved')
    ORDER BY coalesce(c.decided_at, c.approved_at) DESC, c.review_id
    LIMIT p_limit
  ) c;
  RETURN v_result;
END;
$$;
