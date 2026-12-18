-- Where a forwarded lead's number came from (Plan A of the lead-enrichment
-- work): the automatic lookup, the post text, an earlier lead, or the operator.
--
-- number_source is set by the database, never trusted from the client: on
-- insert, and when the number or the raw lead link changes, it compares the
-- number's digits with what the lookup found for that raw lead.
--   auto_lookup   the number is one the automatic lookup found
--   post_text     the number was prefilled from the post text
--   earlier_lead  the number was prefilled from an earlier lead
--   manual        anything else from Raw Leads
--   NULL          not forwarded from Raw Leads, or forwarded before tracking
-- lookup_match (Strong / Possible / Weak) comes from the app's ranking at
-- forward time and is kept only when number_source is auto_lookup.

CREATE SCHEMA IF NOT EXISTS private;

ALTER TABLE public.qualified_leads
  ADD COLUMN IF NOT EXISTS number_source text,
  ADD COLUMN IF NOT EXISTS lookup_match text;

ALTER TABLE public.qualified_leads
  DROP CONSTRAINT IF EXISTS qualified_leads_number_source_check,
  ADD CONSTRAINT qualified_leads_number_source_check
    CHECK (number_source IS NULL
           OR number_source IN ('auto_lookup', 'post_text', 'earlier_lead', 'manual')),
  DROP CONSTRAINT IF EXISTS qualified_leads_lookup_match_check,
  ADD CONSTRAINT qualified_leads_lookup_match_check
    CHECK (lookup_match IS NULL OR lookup_match IN ('Strong', 'Possible', 'Weak'));

COMMENT ON COLUMN public.qualified_leads.number_source IS
  'Where the number came from: auto_lookup, post_text, earlier_lead or manual. Set by trigger; NULL = not from Raw Leads or before tracking.';
COMMENT ON COLUMN public.qualified_leads.lookup_match IS
  'Match strength of the looked-up person (Strong/Possible/Weak) when number_source = auto_lookup.';

-- Ten US digits, without a leading country code 1.
CREATE OR REPLACE FUNCTION private.us_phone_digits(p_value text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE
    WHEN length(d) = 11 AND left(d, 1) = '1' THEN substr(d, 2)
    ELSE d
  END
  FROM (SELECT regexp_replace(coalesce(p_value, ''), '\D', '', 'g') AS d) s
$$;

-- The source of one number on one raw lead. SECURITY DEFINER: CS users who
-- edit a number cannot read lead_enrichments, but the source must still be right.
CREATE OR REPLACE FUNCTION private.qualified_lead_number_source(p_raw_id uuid, p_number text)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_digits text := private.us_phone_digits(p_number);
  v_source text;
  v_raw_phone text;
BEGIN
  IF p_raw_id IS NULL OR length(v_digits) <> 10 THEN
    RETURN NULL;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.lead_enrichments e,
         jsonb_array_elements(CASE WHEN jsonb_typeof(e.phones) = 'array'
                                   THEN e.phones ELSE '[]'::jsonb END) p
    WHERE e.raw_lead_cache_id = p_raw_id
      AND p ->> 'digits' = v_digits
  ) THEN
    RETURN 'auto_lookup';
  END IF;

  SELECT r.data ->> 'Phone Source', private.us_phone_digits(r.phone)
    INTO v_source, v_raw_phone
  FROM public.raw_lead_cache r
  WHERE r.id = p_raw_id;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  -- A prefilled number counts only while the forwarded number is that number.
  IF v_raw_phone = v_digits THEN
    IF v_source = 'Post text' THEN
      RETURN 'post_text';
    ELSIF v_source LIKE 'Earlier lead%' THEN
      RETURN 'earlier_lead';
    END IF;
  END IF;
  RETURN 'manual';
END;
$$;

REVOKE ALL ON FUNCTION private.qualified_lead_number_source(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION private.us_phone_digits(text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION private.tg_qualified_leads_number_source()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     AND NEW.customer_number IS NOT DISTINCT FROM OLD.customer_number
     AND NEW.raw_lead_cache_id IS NOT DISTINCT FROM OLD.raw_lead_cache_id THEN
    -- Number unchanged: keep the stored values; ignore client edits to them.
    NEW.number_source := OLD.number_source;
    NEW.lookup_match := OLD.lookup_match;
    RETURN NEW;
  END IF;

  NEW.number_source := private.qualified_lead_number_source(
    NEW.raw_lead_cache_id, NEW.customer_number);
  IF NEW.number_source IS DISTINCT FROM 'auto_lookup' THEN
    NEW.lookup_match := NULL;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.tg_qualified_leads_number_source() FROM PUBLIC;

DROP TRIGGER IF EXISTS qualified_leads_number_source ON public.qualified_leads;
CREATE TRIGGER qualified_leads_number_source
  BEFORE INSERT OR UPDATE OF customer_number, raw_lead_cache_id, number_source, lookup_match
  ON public.qualified_leads
  FOR EACH ROW EXECUTE FUNCTION private.tg_qualified_leads_number_source();

-- Forwarded Leads filter "Number source: Automatic lookup".
CREATE INDEX IF NOT EXISTS qualified_leads_auto_lookup_idx
  ON public.qualified_leads (created_at DESC)
  WHERE number_source = 'auto_lookup';

-- Backfill only rows whose source is not manual (a few hundred), so the
-- other 30k+ rows are not rewritten: no Realtime burst, no "Updated" change.
-- The updated_at trigger is paused for this statement only, and so is the
-- number-source trigger (it would restore the old NULL; the value is computed
-- here with the same function).
ALTER TABLE public.qualified_leads DISABLE TRIGGER trg_qualified_leads_updated_at;
ALTER TABLE public.qualified_leads DISABLE TRIGGER qualified_leads_number_source;

WITH candidates AS (
  SELECT q.id, private.qualified_lead_number_source(q.raw_lead_cache_id, q.customer_number) AS src
  FROM public.qualified_leads q
  WHERE q.number_source IS NULL
    AND q.raw_lead_cache_id IS NOT NULL
    AND (
      EXISTS (SELECT 1 FROM public.lead_enrichments e
              WHERE e.raw_lead_cache_id = q.raw_lead_cache_id)
      OR EXISTS (SELECT 1 FROM public.raw_lead_cache r
                 WHERE r.id = q.raw_lead_cache_id AND r.data ? 'Phone Source')
    )
)
UPDATE public.qualified_leads q
SET number_source = c.src
FROM candidates c
WHERE q.id = c.id
  AND c.src IS NOT NULL
  AND c.src <> 'manual';

ALTER TABLE public.qualified_leads ENABLE TRIGGER qualified_leads_number_source;
ALTER TABLE public.qualified_leads ENABLE TRIGGER trg_qualified_leads_updated_at;

-- ── Reports: the automatic lookup card ─────────────────────────────────────
-- Lookups started in the range (by lead_enrichments.created_at), and leads
-- forwarded in the range (by assigned_at) split by number source, with the CS
-- outcome and the forwarder for each split. SECURITY INVOKER: the same RLS as
-- the other report_* functions (lookup counts are visible only to the roles
-- that can read lead_enrichments).
CREATE OR REPLACE FUNCTION public.report_lead_lookup(
  p_from timestamptz DEFAULT NULL,
  p_to timestamptz DEFAULT NULL
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  WITH forwarded AS (
    SELECT q.cs_status::text AS status,
           q.created_by,
           CASE WHEN q.number_source = 'auto_lookup' THEN 'auto_lookup' ELSE 'other' END AS src
    FROM public.qualified_leads q
    WHERE (p_from IS NULL OR q.assigned_at >= p_from)
      AND (p_to IS NULL OR q.assigned_at < p_to)
  )
  SELECT jsonb_build_object(
    'lookups', (
      SELECT COALESCE(jsonb_object_agg(status, n), '{}'::jsonb)
      FROM (
        SELECT e.status, count(*) AS n
        FROM public.lead_enrichments e
        WHERE (p_from IS NULL OR e.created_at >= p_from)
          AND (p_to IS NULL OR e.created_at < p_to)
        GROUP BY e.status
      ) s
    ),
    'forwarded', (
      SELECT COALESCE(jsonb_object_agg(src, n), '{}'::jsonb)
      FROM (SELECT src, count(*) AS n FROM forwarded GROUP BY src) s
    ),
    'outcomes', (
      SELECT COALESCE(jsonb_object_agg(src, statuses), '{}'::jsonb)
      FROM (
        SELECT src, jsonb_object_agg(status, n) AS statuses
        FROM (SELECT src, status, count(*) AS n FROM forwarded GROUP BY src, status) s
        GROUP BY src
      ) t
    ),
    'by_user', (
      SELECT COALESCE(jsonb_agg(u ORDER BY (u ->> 'auto_lookup')::int DESC,
                                       (u ->> 'other')::int DESC), '[]'::jsonb)
      FROM (
        SELECT jsonb_build_object(
          'user_id', f.created_by,
          'name', COALESCE(p.full_name, p.email, 'Unknown'),
          'auto_lookup', count(*) FILTER (WHERE f.src = 'auto_lookup'),
          'other', count(*) FILTER (WHERE f.src = 'other')
        ) AS u
        FROM forwarded f
        LEFT JOIN public.profiles p ON p.user_id = f.created_by
        WHERE f.created_by IS NOT NULL
        GROUP BY f.created_by, p.full_name, p.email
        HAVING count(*) FILTER (WHERE f.src = 'auto_lookup') > 0
      ) x
    )
  );
$$;

REVOKE ALL ON FUNCTION public.report_lead_lookup(timestamptz, timestamptz) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.report_lead_lookup(timestamptz, timestamptz)
  TO authenticated, service_role;
