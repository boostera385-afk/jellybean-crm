-- The original model output and each approved revision are separate from the
-- editable marketing_notes projection. Quo remains the source of send evidence.
CREATE TABLE private.cs_reply_drafts (
  run_id uuid PRIMARY KEY REFERENCES public.cs_compose_runs(id) ON DELETE CASCADE,
  lead_id uuid NOT NULL REFERENCES public.qualified_leads(id) ON DELETE CASCADE,
  original_text text NOT NULL CHECK (length(original_text) BETWEEN 1 AND 2000),
  service text,
  input_snapshot jsonb NOT NULL,
  activated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX cs_reply_drafts_lead_idx ON private.cs_reply_drafts (lead_id, activated_at DESC, run_id);

CREATE TABLE private.cs_reply_reviews (
  id uuid PRIMARY KEY, -- client request ID; safe to retry after a lost response
  lead_id uuid NOT NULL REFERENCES public.qualified_leads(id) ON DELETE CASCADE,
  run_id uuid REFERENCES private.cs_reply_drafts(run_id) ON DELETE CASCADE,
  reviewer_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  service text,
  approved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  final_text text NOT NULL CHECK (length(final_text) <= 2000),
  outcome text NOT NULL CHECK (outcome IN ('as_is','edited','manual')),
  accuracy smallint CHECK (accuracy IN (0,2,4)),
  questions smallint CHECK (questions IN (0,2,4)),
  wording smallint CHECK (wording IN (0,1,2)),
  score smallint GENERATED ALWAYS AS (accuracy + questions + wording) STORED,
  rubric_version smallint,
  reasons text[] NOT NULL DEFAULT '{}',
  note text CHECK (length(note) <= 500),
  changes jsonb NOT NULL CHECK (jsonb_typeof(changes) = 'array'),
  quo_message_id text UNIQUE REFERENCES private.quo_messages(id) ON DELETE SET NULL,
  quo_linked_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  quo_linked_at timestamptz,
  CHECK (
    (outcome = 'manual' AND run_id IS NULL AND rubric_version IS NULL
      AND accuracy IS NULL AND questions IS NULL AND wording IS NULL)
    OR (outcome <> 'manual' AND run_id IS NOT NULL AND rubric_version IS NOT NULL
      AND accuracy IS NOT NULL AND questions IS NOT NULL AND wording IS NOT NULL)
  )
);
CREATE INDEX cs_reply_reviews_lead_idx ON private.cs_reply_reviews (lead_id, approved_at DESC, id);
CREATE INDEX cs_reply_reviews_approved_idx ON private.cs_reply_reviews (approved_at DESC);

ALTER TABLE private.cs_reply_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.cs_reply_reviews ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.cs_reply_drafts, private.cs_reply_reviews FROM PUBLIC, anon, authenticated;
GRANT SELECT ON private.cs_reply_drafts, private.cs_reply_reviews TO service_role;

-- Keep earlier examples as the baseline; live edits now enter the explicit
-- review table instead of silently becoming examples for the next model call.
DROP TRIGGER IF EXISTS trg_qualified_leads_capture_compose_correction ON public.qualified_leads;

CREATE FUNCTION private.cs_reply_can_review(p_lead public.qualified_leads, p_user uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.user_roles ur WHERE ur.user_id = p_user
    AND (
      ur.role::text IN ('admin','cs_admin')
      OR (ur.role::text = 'cs' AND (
        p_lead.assigned_to IS NULL OR p_lead.assigned_to = p_user OR p_lead.created_by = p_user
      ))
    )
  );
$$;
REVOKE ALL ON FUNCTION private.cs_reply_can_review(public.qualified_leads, uuid) FROM PUBLIC, anon, authenticated;

CREATE FUNCTION public.cs_activate_reply_draft(
  p_lead_id uuid, p_run_id uuid, p_actor_id uuid, p_expected_at timestamptz,
  p_original text, p_auto boolean
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  v_lead public.qualified_leads;
BEGIN
  SELECT * INTO v_lead FROM public.qualified_leads WHERE id = p_lead_id FOR UPDATE;
  IF NOT FOUND OR v_lead.updated_at IS DISTINCT FROM p_expected_at THEN RETURN false; END IF;
  IF p_auto THEN
    IF length(btrim(coalesce(v_lead.marketing_notes,''))) > 0
      OR NOT (
        private.cs_reply_can_review(v_lead, p_actor_id)
        OR (v_lead.created_by IS NOT DISTINCT FROM p_actor_id AND v_lead.cs_status = 'new')
        OR EXISTS (SELECT 1 FROM public.user_roles
          WHERE user_id = p_actor_id AND role::text = 'sub_admin')
      ) THEN RETURN false; END IF;
  ELSIF NOT private.cs_reply_can_review(v_lead, p_actor_id) THEN
    RETURN false;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.cs_compose_runs WHERE id = p_run_id AND lead_id = p_lead_id
      AND actor_id = p_actor_id AND outcome = 'success'
  ) THEN RETURN false; END IF;

  -- Save the inputs as they stood for this draft, so later notes and lead
  -- edits cannot leak future information into a tuning/evaluation example.
  -- Do not copy phone fields or attachment URLs. Source text stays private.
  INSERT INTO private.cs_reply_drafts (run_id, lead_id, original_text, service, input_snapshot)
  VALUES (
    p_run_id, p_lead_id, p_original, v_lead.service,
    jsonb_build_object(
      'postText', v_lead.post_text, 'context', v_lead.context, 'reference', v_lead.reference,
      'mainArea', v_lead.main_area, 'subArea', v_lead.sub_area,
      'notes', coalesce((
        SELECT jsonb_agg(note.value->>'text' ORDER BY note.position)
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v_lead.cs_notes) = 'array'
          THEN v_lead.cs_notes ELSE '[]' END) WITH ORDINALITY AS note(value, position)
        WHERE jsonb_typeof(note.value->'text') = 'string'
      ), '[]'),
      'imageCount', CASE WHEN jsonb_typeof(to_jsonb(v_lead.images)) = 'array'
        THEN jsonb_array_length(to_jsonb(v_lead.images)) ELSE 0 END,
      'suggestedRequirements', array_remove(ARRAY[v_lead.requirement_1,v_lead.requirement_2], NULL)
    )
  )
  ON CONFLICT (run_id) DO NOTHING;
  IF NOT FOUND THEN RETURN false; END IF;

  UPDATE public.qualified_leads SET marketing_notes = p_original WHERE id = p_lead_id;
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.cs_activate_reply_draft(uuid,uuid,uuid,timestamptz,text,boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cs_activate_reply_draft(uuid,uuid,uuid,timestamptz,text,boolean) TO service_role;

CREATE FUNCTION public.cs_reply_review_state(p_lead_id uuid)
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
    SELECT rv.id, rv.outcome, rv.approved_at, rv.score, rv.reasons, rv.final_text,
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
REVOKE ALL ON FUNCTION public.cs_reply_review_state(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cs_reply_review_state(uuid) TO authenticated;

CREATE FUNCTION public.cs_approve_reply(
  p_lead_id uuid, p_actor_id uuid, p_run_id uuid, p_previous_id uuid,
  p_expected_at timestamptz, p_request_id uuid, p_text text,
  p_accuracy integer, p_questions integer, p_wording integer,
  p_reasons text[], p_note text, p_changes jsonb, p_manual boolean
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
  -- An earlier successful request can be retried only while its approved
  -- revision is still the current text. Never authorize copying a stale reply.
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
    OR p_reasons IS NULL OR cardinality(p_reasons) > 6
    OR NOT (p_reasons <@ ARRAY['wrong_service','missed_detail','already_answered','wrong_question','tone','other'])
    OR (v_outcome = 'edited' AND cardinality(p_reasons) = 0)
    OR ('other' = ANY(p_reasons) AND coalesce(btrim(p_note),'') = '')
    OR coalesce(length(p_note),0) > 500 THEN
    RAISE EXCEPTION 'Complete the reply review before approving' USING ERRCODE = '22023';
  END IF;
  INSERT INTO private.cs_reply_reviews (
    id, lead_id, run_id, reviewer_id, service, final_text, outcome,
    accuracy, questions, wording, rubric_version, reasons, note, changes
  ) VALUES (
    p_request_id, p_lead_id, v_reviewed_run, p_actor_id,
    CASE WHEN v_reviewed_run IS NULL THEN v_lead.service ELSE v_draft.service END, p_text, v_outcome,
    p_accuracy, p_questions, p_wording, CASE WHEN v_reviewed_run IS NOT NULL THEN 1 END,
    p_reasons, nullif(btrim(p_note),''), p_changes
  );
  UPDATE public.qualified_leads SET marketing_notes = nullif(p_text,'') WHERE id = p_lead_id;
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.cs_approve_reply(uuid,uuid,uuid,uuid,timestamptz,uuid,text,integer,integer,integer,text[],text,jsonb,boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cs_approve_reply(uuid,uuid,uuid,uuid,timestamptz,uuid,text,integer,integer,integer,text[],text,jsonb,boolean) TO service_role;

-- Confirm send evidence explicitly in CS. A shared phone or ambiguous lead
-- association is never considered verified. Status is always read from Quo.
CREATE FUNCTION public.cs_reply_quo_candidates(p_review_id uuid)
RETURNS TABLE (id text, body text, status text, sent_at timestamptz, exact boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  v_review private.cs_reply_reviews;
  v_lead public.qualified_leads;
BEGIN
  SELECT * INTO v_review FROM private.cs_reply_reviews WHERE cs_reply_reviews.id = p_review_id;
  SELECT * INTO v_lead FROM public.qualified_leads WHERE qualified_leads.id = v_review.lead_id;
  IF NOT FOUND OR NOT private.cs_reply_can_review(v_lead, auth.uid()) THEN
    RAISE EXCEPTION 'Reply review access required' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT m.id, m.body, m.status, m.message_created_at,
      replace(btrim(m.body), E'\r\n', E'\n') = replace(btrim(v_review.final_text), E'\r\n', E'\n')
    FROM private.quo_messages m
    WHERE m.lead_ids @> ARRAY[v_review.lead_id] AND cardinality(m.lead_ids) = 1
      AND m.direction = 'outgoing' AND m.status IN ('sent','delivered','undelivered')
      AND btrim(m.body) <> '' AND btrim(v_review.final_text) <> ''
      AND m.message_created_at >= v_review.approved_at
      AND m.message_created_at <= v_review.approved_at + interval '1 day'
      AND NOT EXISTS (
        SELECT 1 FROM private.cs_reply_reviews r WHERE r.quo_message_id = m.id AND r.id <> v_review.id
      )
    ORDER BY 5 DESC, m.message_created_at, m.id LIMIT 20;
END;
$$;
REVOKE ALL ON FUNCTION public.cs_reply_quo_candidates(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cs_reply_quo_candidates(uuid) TO authenticated;

CREATE FUNCTION public.cs_link_reply_quo(p_review_id uuid, p_message_id text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.cs_reply_quo_candidates(p_review_id) c WHERE c.id = p_message_id
  ) THEN RETURN false; END IF;
  UPDATE private.cs_reply_reviews
  SET quo_message_id = p_message_id, quo_linked_by = auth.uid(), quo_linked_at = clock_timestamp()
  WHERE id = p_review_id AND quo_message_id IS NULL;
  IF FOUND THEN RETURN true; END IF;
  RETURN EXISTS (
    SELECT 1 FROM private.cs_reply_reviews WHERE id = p_review_id AND quo_message_id = p_message_id
  );
EXCEPTION WHEN unique_violation THEN RETURN false;
END;
$$;
REVOKE ALL ON FUNCTION public.cs_link_reply_quo(uuid,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cs_link_reply_quo(uuid,text) TO authenticated;

CREATE FUNCTION public.cs_reply_review_summary(p_days integer)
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
      r.accuracy, r.questions, r.wording,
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
  )
  SELECT coalesce(jsonb_agg(
    to_jsonb(b) || jsonb_build_object('reasons', coalesce((
      SELECT jsonb_object_agg(r.tag,r.n) FROM reasons r
      WHERE r.service IS NOT DISTINCT FROM b.service AND r.version = b.version
    ), '{}')) ORDER BY b.total DESC, b.service, b.version
  ), '[]') INTO v_result FROM breakdown b;
  RETURN v_result;
END;
$$;
REVOKE ALL ON FUNCTION public.cs_reply_review_summary(integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cs_reply_review_summary(integer) TO authenticated;
