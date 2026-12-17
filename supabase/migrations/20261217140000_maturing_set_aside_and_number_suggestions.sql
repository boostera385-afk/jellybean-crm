-- Maturing: work the leads that can be found, and reuse what the CRM knows.
--
-- 1. "Set aside" outcome. When the AI marks a lead "yes" and it has no phone,
--    leads that are almost never found go straight to a new "set_aside"
--    category instead of the claim queue:
--      - initial_only: first name and last initial ("Jane D."), forwarded
--        about 1% of the time over the last 30 days;
--      - business: a company, trade or public office as the poster (0.8%);
--      - sponsored: a paid ad ("Sponsored by …" as the neighborhood) (0.4%).
--    The reason is saved in data->>'Set Aside Reason'. An operator can open
--    the lead from the "Set aside" tab and forward it or send it back to the
--    queue, so nothing is lost. "set_aside" is a new identifier; the existing
--    category identifiers are unchanged.
-- 2. The bulk claim hands out leads that already have a number first.
-- 3. public.raw_lead_phone_suggestions: numbers on earlier forwarded leads
--    with the same full name in the same state. They are shown to the
--    operator as suggestions only, never filled in, because names repeat.
-- 4. public.phone_active_checks: cache for the ipqs-check Edge Function
--    (IPQualityScore active-line check).

-- ── 1. Set aside ─────────────────────────────────────────────────────────────
ALTER TABLE public.raw_lead_cache DROP CONSTRAINT IF EXISTS raw_lead_cache_category_chk;
ALTER TABLE public.raw_lead_cache ADD CONSTRAINT raw_lead_cache_category_chk
  CHECK (category IS NULL OR category IN ('forwarded', 'not_found', 'wrong', 'duplicate', 'set_aside'));

-- Why a lead is unlikely to be found, or NULL. Only clear signals: legal
-- suffixes, trade words, public offices, digits (radio stations, ads) and
-- sponsored posts. Words that are also surnames ("Lawn", "Pool") are left out.
CREATE OR REPLACE FUNCTION private.raw_lead_set_aside_reason(p_name text, p_place text)
RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = ''
AS $$
  SELECT CASE
    WHEN btrim(coalesce(p_place, '')) ~* '^sponsored\M' THEN 'sponsored'
    WHEN n = '' THEN NULL
    WHEN n ~ '[0-9]'
      OR n ~ '\mcity of\M'
      OR n ~ ('\m(llc|inc|corp|company|services|roofing|cleaning|construction|plumbing|'
              'electrical|movers|painting|landscaping|hauling|contracting|contractors|'
              'remodeling|hvac|handyman|enterprises|realty|drywall|flooring|upholstery|'
              'gutters|fencing|concrete|masonry|detailing|improvements?|solutions|'
              'appliances|department|county|commission|agency|authority|emergency|'
              'police|sheriff)\M')
      THEN 'business'
    WHEN n ~ '^\S+\s+[[:alpha:]]\.?$' THEN 'initial_only'
    ELSE NULL
  END
  FROM (SELECT lower(regexp_replace(btrim(coalesce(p_name, '')), '\s+', ' ', 'g')) AS n) s;
$$;

-- Runs after raw_lead_cache_fill_known (triggers fire in name order), so a
-- lead that just got a known number stays in the queue.
CREATE OR REPLACE FUNCTION private.tg_raw_lead_cache_set_aside()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  _reason text;
BEGIN
  IF NEW.lead IS DISTINCT FROM 'yes' OR NEW.category IS NOT NULL
     OR NEW.assigned_to IS NOT NULL OR coalesce(btrim(NEW.phone), '') <> '' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.lead IS NOT DISTINCT FROM 'yes' THEN
    RETURN NEW;
  END IF;

  _reason := private.raw_lead_set_aside_reason(
    NEW.data->>'Account Name',
    coalesce('Sponsored by ' || nullif(btrim(NEW.data->>'Sponsored By'), ''), NEW.data->>'Sub Area / Neighborhood')
  );
  IF _reason IS NOT NULL THEN
    NEW.category := 'set_aside';
    NEW.data := coalesce(NEW.data, '{}'::jsonb) || jsonb_build_object('Set Aside Reason', _reason);
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS raw_lead_cache_set_aside ON public.raw_lead_cache;
CREATE TRIGGER raw_lead_cache_set_aside
  BEFORE INSERT OR UPDATE OF lead ON public.raw_lead_cache
  FOR EACH ROW EXECUTE FUNCTION private.tg_raw_lead_cache_set_aside();

-- Tab counts and reports learn the new category.
CREATE OR REPLACE FUNCTION public.raw_lead_count_key(_category text, _assigned_myself_at timestamp with time zone)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path TO 'public'
AS $$
  SELECT CASE
    WHEN _category IS NULL AND _assigned_myself_at IS NULL THEN 'new'
    WHEN _category IS NULL AND _assigned_myself_at IS NOT NULL THEN 'assigned_myself'
    WHEN _category IN ('forwarded', 'not_found', 'wrong', 'duplicate', 'set_aside') THEN _category
    ELSE NULL
  END
$$;

CREATE OR REPLACE FUNCTION public.raw_lead_cache_category_counts_json(_user_id uuid DEFAULT NULL::uuid, _is_admin boolean DEFAULT false)
RETURNS jsonb
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT jsonb_build_object(
    'new',       COALESCE((SELECT total FROM public.raw_lead_cache_counts WHERE category_key = 'new'       AND assigned_to = '00000000-0000-0000-0000-000000000000'::uuid), 0),
    'forwarded', COALESCE((SELECT total FROM public.raw_lead_cache_counts WHERE category_key = 'forwarded' AND assigned_to = '00000000-0000-0000-0000-000000000000'::uuid), 0),
    'not_found', COALESCE((SELECT total FROM public.raw_lead_cache_counts WHERE category_key = 'not_found' AND assigned_to = '00000000-0000-0000-0000-000000000000'::uuid), 0),
    'wrong',     COALESCE((SELECT total FROM public.raw_lead_cache_counts WHERE category_key = 'wrong'     AND assigned_to = '00000000-0000-0000-0000-000000000000'::uuid), 0),
    'duplicate', COALESCE((SELECT total FROM public.raw_lead_cache_counts WHERE category_key = 'duplicate' AND assigned_to = '00000000-0000-0000-0000-000000000000'::uuid), 0),
    'set_aside', COALESCE((SELECT total FROM public.raw_lead_cache_counts WHERE category_key = 'set_aside' AND assigned_to = '00000000-0000-0000-0000-000000000000'::uuid), 0),
    'assigned_myself', COALESCE((SELECT total FROM public.raw_lead_cache_counts WHERE category_key = 'assigned_myself' AND assigned_to = auth.uid()), 0)
  );
$$;

CREATE OR REPLACE FUNCTION public.report_raw_status_counts(p_from timestamp with time zone DEFAULT NULL::timestamp with time zone, p_to timestamp with time zone DEFAULT NULL::timestamp with time zone)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path TO ''
AS $$
DECLARE
  result jsonb;
BEGIN
  IF p_from IS NULL AND p_to IS NULL THEN
    SELECT COALESCE(jsonb_object_agg(status, total), '{}'::jsonb)
    INTO result
    FROM (
      SELECT CASE WHEN category_key IN ('new', 'assigned_myself')
                  THEN 'new' ELSE category_key END AS status,
             sum(total)::bigint AS total
      FROM public.raw_lead_cache_counts
      GROUP BY 1
    ) AS counts;
  ELSE
    SELECT COALESCE(jsonb_object_agg(status, total), '{}'::jsonb)
    INTO result
    FROM (
      SELECT COALESCE(r.category, 'new') AS status, count(*)::bigint AS total
      FROM public.raw_lead_cache AS r
      WHERE (p_from IS NULL OR r.captured_at >= p_from)
        AND (p_to IS NULL OR r.captured_at < p_to)
        AND (r.category IS NULL
             OR r.category IN ('forwarded', 'not_found', 'wrong', 'duplicate', 'set_aside'))
      GROUP BY r.category
    ) AS counts;
  END IF;
  RETURN result;
END;
$$;

-- Leads already waiting and unclaimed get the same treatment.
UPDATE public.raw_lead_cache r
SET category = 'set_aside',
    data = coalesce(r.data, '{}'::jsonb) || jsonb_build_object('Set Aside Reason', s.reason)
FROM (
  SELECT id,
         private.raw_lead_set_aside_reason(
           data->>'Account Name',
           coalesce('Sponsored by ' || nullif(btrim(data->>'Sponsored By'), ''), data->>'Sub Area / Neighborhood')
         ) AS reason
  FROM public.raw_lead_cache
  WHERE lead = 'yes'
    AND category IS NULL
    AND assigned_to IS NULL
    AND coalesce(btrim(phone), '') = ''
) s
WHERE r.id = s.id AND s.reason IS NOT NULL;

-- ── 2. Claim leads with a number first ───────────────────────────────────────
CREATE OR REPLACE FUNCTION public.assign_raw_leads_to_me(p_limit integer)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _uid uuid := auth.uid();
  _n   integer;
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
  -- first. Names with only a last initial (when not set aside, for example
  -- after an operator sent one back) go last.
  WITH picked AS (
    SELECT id
    FROM public.raw_lead_cache
    WHERE lead = 'yes'
      AND category IS NULL
      AND assigned_to IS NULL
      AND assigned_myself_at IS NULL
    ORDER BY
      (coalesce(btrim(phone), '') = '') ASC,
      (btrim(coalesce(data->>'Account Name', '')) ~ '^\S+\s+[[:alpha:]]\.?$') ASC,
      captured_at DESC NULLS LAST,
      id DESC
    LIMIT p_limit
    FOR UPDATE SKIP LOCKED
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

REVOKE EXECUTE ON FUNCTION public.assign_raw_leads_to_me(integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.assign_raw_leads_to_me(integer) TO authenticated;

-- ── 3. Number suggestions: same full name, same state ────────────────────────
-- Two-letter state of a raw lead: "City, ST" from the learned poster city or
-- the neighborhood, else the end of the operator's Account Area.
CREATE OR REPLACE FUNCTION private.raw_lead_state(p_data jsonb)
RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = ''
AS $$
  SELECT upper(substring(v FROM ',\s*([A-Za-z]{2})\s*$'))
  FROM unnest(ARRAY[
    p_data->>'Poster City',
    p_data->>'Sub Area / Neighborhood',
    p_data->>'Account Area'
  ]) WITH ORDINALITY AS t(v, ord)
  WHERE v ~ ',\s*[A-Za-z]{2}\s*$'
  ORDER BY ord
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.raw_lead_phone_suggestions(p_raw_id uuid)
RETURNS TABLE (
  phone text,
  customer_name text,
  main_area text,
  forwarded_at timestamptz,
  cs_status text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  _name  text;
  _state text;
BEGIN
  IF auth.uid() IS NULL OR NOT (
    public.current_user_has_role_text('admin')
    OR public.current_user_has_role_text('sub_admin')
    OR public.current_user_has_role_text('scraping')
    OR public.current_user_has_role_text('maturing')
    OR public.current_user_has_role_text('acc_handler')
  ) THEN
    RAISE EXCEPTION 'Not authorized';
  END IF;

  SELECT private.raw_lead_name_key(r.data->>'Account Name'), private.raw_lead_state(r.data)
  INTO _name, _state
  FROM public.raw_lead_cache r
  WHERE r.id = p_raw_id;

  IF _name IS NULL OR _state IS NULL THEN
    RETURN;
  END IF;

  RETURN QUERY
  WITH matches AS (
    SELECT private.raw_lead_format_phone(q.customer_number) AS phone,
           q.customer_name,
           q.main_area,
           q.assigned_at,
           q.cs_status::text AS cs_status
    FROM public.qualified_leads q
    WHERE q.customer_number IS NOT NULL AND q.customer_number <> ''
      AND private.raw_lead_name_key(q.customer_name) = _name
      AND (
        upper(btrim(coalesce(q.state_code, ''))) = _state
        OR upper(substring(q.main_area FROM ',\s*([A-Za-z]{2})\s*$')) = _state
      )
      AND coalesce(q.raw_lead_cache_id, '00000000-0000-0000-0000-000000000000'::uuid) <> p_raw_id
  ),
  bad AS (
    SELECT DISTINCT m.phone FROM matches m
    WHERE m.cs_status IN ('wrong_number', 'undeliver', 'wrong_lead', 'service_provider_himself')
  ),
  usable AS (
    SELECT DISTINCT ON (m.phone) m.*
    FROM matches m
    WHERE m.phone IS NOT NULL AND NOT EXISTS (SELECT 1 FROM bad b WHERE b.phone = m.phone)
    ORDER BY m.phone, m.assigned_at DESC NULLS LAST
  )
  -- A common name in a big state brings many numbers; then none is useful.
  SELECT u.phone, u.customer_name, u.main_area, u.assigned_at, u.cs_status
  FROM usable u
  WHERE (SELECT count(*) FROM usable) <= 3
  ORDER BY u.assigned_at DESC NULLS LAST;
END;
$$;

REVOKE ALL ON FUNCTION public.raw_lead_phone_suggestions(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.raw_lead_phone_suggestions(uuid) TO authenticated;

-- ── 4. IPQualityScore active-line cache ──────────────────────────────────────
-- One row per number, written only by the ipqs-check Edge Function with the
-- service role. "active" and "active_status" are IPQualityScore's own answer;
-- the app shows them as given and never guesses a confidence.
CREATE TABLE IF NOT EXISTS public.phone_active_checks (
  digits        text PRIMARY KEY CHECK (digits ~ '^[2-9][0-9]{2}[2-9][0-9]{6}$'),
  valid         boolean NOT NULL,
  active        boolean,
  active_status text,
  line_type     text,
  carrier       text,
  checked_at    timestamptz NOT NULL DEFAULT now(),
  checked_by    uuid REFERENCES auth.users (id) ON DELETE SET NULL
);

COMMENT ON TABLE public.phone_active_checks IS
  'IPQualityScore active-line answers per US number, written by the ipqs-check Edge Function.';

CREATE INDEX IF NOT EXISTS idx_phone_active_checks_checked_at
  ON public.phone_active_checks (checked_at);

ALTER TABLE public.phone_active_checks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.phone_active_checks FROM PUBLIC, anon, authenticated;
