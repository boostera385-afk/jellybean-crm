-- Teach the AI: a CS lead approves the fixes CS made to AI drafts, and the
-- composer's review step uses approved fixes as examples for new drafts.
--
-- Nothing is learned automatically. An edited approval only becomes an
-- example once an admin or CS admin marks it "approved"; "skipped" keeps it
-- out. Only the latest approval of a draft counts, so a re-approval replaces
-- the earlier one.

CREATE TABLE private.cs_reply_examples (
  review_id uuid PRIMARY KEY REFERENCES private.cs_reply_reviews(id) ON DELETE CASCADE,
  status text NOT NULL CHECK (status IN ('approved','skipped')),
  decided_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  decided_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX cs_reply_examples_status_idx ON private.cs_reply_examples (status, decided_at DESC);
ALTER TABLE private.cs_reply_examples ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.cs_reply_examples FROM PUBLIC, anon, authenticated;
GRANT SELECT ON private.cs_reply_examples TO service_role;

-- What each composer step produced, and the review model, per run.
ALTER TABLE public.cs_compose_runs
  ADD COLUMN IF NOT EXISTS review_model text,
  ADD COLUMN IF NOT EXISTS stages jsonb CHECK (stages IS NULL OR jsonb_typeof(stages) = 'object');

-- Edited AI approvals that are the latest approval of their draft.
CREATE FUNCTION private.cs_reply_example_candidates()
RETURNS TABLE (
  review_id uuid, lead_id uuid, service text, approved_at timestamptz,
  draft text, corrected text, score smallint, reasons text[], note text,
  delivery text, status text, decided_at timestamptz, customer_name text,
  input_snapshot jsonb, version text
)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = ''
AS $$
  SELECT r.id, r.lead_id, r.service, r.approved_at, d.original_text, r.final_text,
    r.score, r.reasons, r.note,
    CASE
      WHEN r.quo_message_id IS NULL OR m.id IS NULL OR m.lead_ids IS DISTINCT FROM ARRAY[r.lead_id]
        THEN 'not_linked'
      WHEN m.status IS DISTINCT FROM 'delivered' THEN 'not_delivered'
      WHEN replace(btrim(m.body), E'\r\n', E'\n') = replace(btrim(r.final_text), E'\r\n', E'\n')
        THEN 'exact'
      ELSE 'differs'
    END,
    coalesce(e.status, 'pending'), e.decided_at, l.customer_name, d.input_snapshot,
    run.prompt_version
  FROM private.cs_reply_reviews r
  JOIN private.cs_reply_drafts d ON d.run_id = r.run_id
  JOIN public.qualified_leads l ON l.id = r.lead_id
  LEFT JOIN public.cs_compose_runs run ON run.id = r.run_id
  LEFT JOIN private.quo_messages m ON m.id = r.quo_message_id
  LEFT JOIN private.cs_reply_examples e ON e.review_id = r.id
  WHERE r.outcome = 'edited'
    AND NOT EXISTS (
      SELECT 1 FROM private.cs_reply_reviews later
      WHERE later.run_id = r.run_id
        AND (later.approved_at, later.id) > (r.approved_at, r.id)
    );
$$;
REVOKE ALL ON FUNCTION private.cs_reply_example_candidates() FROM PUBLIC, anon, authenticated;

-- The "Teach the AI" list for admins and CS admins.
CREATE FUNCTION public.cs_reply_example_queue(p_status text, p_limit integer)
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
    WHERE c.status = p_status
    ORDER BY coalesce(c.decided_at, c.approved_at) DESC, c.review_id
    LIMIT p_limit
  ) c;
  RETURN v_result;
END;
$$;
REVOKE ALL ON FUNCTION public.cs_reply_example_queue(text, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cs_reply_example_queue(text, integer) TO authenticated;

-- Approve, skip, or undo ("pending") one fix.
CREATE FUNCTION public.cs_decide_reply_example(p_review_id uuid, p_status text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
BEGIN
  IF NOT (public.current_user_has_role_text('admin') OR public.current_user_has_role_text('cs_admin')) THEN
    RAISE EXCEPTION 'CS admin access required' USING ERRCODE = '42501';
  END IF;
  IF p_status IS NULL OR p_status NOT IN ('pending','approved','skipped') THEN
    RAISE EXCEPTION 'Choose pending, approved or skipped' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM private.cs_reply_example_candidates() c WHERE c.review_id = p_review_id) THEN
    RETURN false;
  END IF;
  IF p_status = 'pending' THEN
    DELETE FROM private.cs_reply_examples WHERE review_id = p_review_id;
  ELSE
    INSERT INTO private.cs_reply_examples (review_id, status, decided_by)
    VALUES (p_review_id, p_status, auth.uid())
    ON CONFLICT (review_id) DO UPDATE
      SET status = EXCLUDED.status, decided_by = EXCLUDED.decided_by, decided_at = clock_timestamp();
  END IF;
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.cs_decide_reply_example(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cs_decide_reply_example(uuid, text) TO authenticated;

-- Approved fixes for the composer and the export script (server only). The
-- caller masks names before any text reaches a model or a file.
CREATE FUNCTION public.cs_approved_reply_examples(p_limit integer)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object(
      'review_id', c.review_id, 'lead_id', c.lead_id, 'service', c.service,
      'draft', c.draft, 'corrected', c.corrected, 'customer_name', c.customer_name,
      'reasons', to_jsonb(c.reasons), 'score', c.score, 'delivery', c.delivery,
      'input_snapshot', c.input_snapshot, 'version', c.version, 'decided_at', c.decided_at
    ) ORDER BY c.decided_at DESC, c.review_id), '[]')
  FROM (
    SELECT * FROM private.cs_reply_example_candidates() c
    WHERE c.status = 'approved'
    ORDER BY c.decided_at DESC, c.review_id
    LIMIT least(greatest(coalesce(p_limit, 80), 1), 500)
  ) c;
$$;
REVOKE ALL ON FUNCTION public.cs_approved_reply_examples(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cs_approved_reply_examples(integer) TO service_role;
