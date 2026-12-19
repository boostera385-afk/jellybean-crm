-- Smart pick for the automatic lookup.
--
-- When lookup results arrive, apify-webhook ranks the people found. For a
-- Strong match it picks the best mobile number (wireless first, never a
-- landline, never a number CS marked bad), checks it with IPQualityScore,
-- moves on to the next number when it is not active, and stores the result
-- here. Lead Details then opens with the number filled in and already checked.
-- Nothing is forwarded automatically.

-- 1. Smart pick columns --------------------------------------------------------
ALTER TABLE public.lead_enrichments
  ADD COLUMN IF NOT EXISTS best_phone text,
  ADD COLUMN IF NOT EXISTS best_match text,
  ADD COLUMN IF NOT EXISTS best_score smallint,
  ADD COLUMN IF NOT EXISTS best_reasons jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS line_check jsonb,
  ADD COLUMN IF NOT EXISTS smart_checked_at timestamptz;

ALTER TABLE public.lead_enrichments
  DROP CONSTRAINT IF EXISTS lead_enrichments_best_match_check,
  ADD CONSTRAINT lead_enrichments_best_match_check
    CHECK (best_match IS NULL OR best_match IN ('Strong', 'Possible', 'Weak')),
  DROP CONSTRAINT IF EXISTS lead_enrichments_best_phone_check,
  ADD CONSTRAINT lead_enrichments_best_phone_check
    CHECK (best_phone IS NULL OR best_phone ~ '^[0-9]{10}$'),
  DROP CONSTRAINT IF EXISTS lead_enrichments_best_reasons_array,
  ADD CONSTRAINT lead_enrichments_best_reasons_array
    CHECK (jsonb_typeof(best_reasons) = 'array');

-- Ready: a Strong match whose picked mobile number was checked and is active.
ALTER TABLE public.lead_enrichments
  ADD COLUMN IF NOT EXISTS ready boolean
    GENERATED ALWAYS AS (
      best_match IS NOT DISTINCT FROM 'Strong'
      AND best_phone IS NOT NULL
      AND coalesce(line_check ->> 'status', '') = 'active'
    ) STORED;

COMMENT ON COLUMN public.lead_enrichments.best_phone IS
  'Digits of the number the smart pick chose (Strong match only; wireless first, never a landline).';
COMMENT ON COLUMN public.lead_enrichments.best_match IS
  'Match label of the top person found (Strong / Possible / Weak).';
COMMENT ON COLUMN public.lead_enrichments.line_check IS
  'Smart pick line check: status (active, unknown, unchecked, none_active, no_mobile), summary, IPQualityScore answer and skipped numbers.';
COMMENT ON COLUMN public.lead_enrichments.ready IS
  'Strong match with an active mobile number: ready to check and forward.';

-- Raw Leads "Ready" filter.
CREATE INDEX IF NOT EXISTS idx_lead_enrichments_ready
  ON public.lead_enrichments (raw_lead_cache_id)
  WHERE ready;

-- 2. Numbers CS already found bad ---------------------------------------------
-- Same outcomes as raw_lead_phone_suggestions. Uses the lead_ai_phone indexes.
CREATE OR REPLACE FUNCTION public.lead_lookup_bad_numbers(p_digits text[])
RETURNS SETOF text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH wanted AS (
    SELECT DISTINCT d, '+1' || d AS e164
    FROM unnest(coalesce(p_digits, '{}'::text[])) AS d
    WHERE d ~ '^[0-9]{10}$'
    LIMIT 200
  )
  SELECT w.d
  FROM wanted w
  WHERE EXISTS (
    SELECT 1 FROM public.qualified_leads q
    WHERE q.cs_status IN ('wrong_number', 'undeliver', 'wrong_lead', 'service_provider_himself')
      AND (public.lead_ai_phone(q.customer_number) = w.e164
           OR public.lead_ai_phone(q.customer_number_2) = w.e164)
  )
$$;

REVOKE ALL ON FUNCTION public.lead_lookup_bad_numbers(text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.lead_lookup_bad_numbers(text[]) TO service_role;

-- 3. Match strength recorded by the database when the browser sent none -------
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
  ELSIF NEW.lookup_match IS NULL THEN
    -- The smart pick's label, when the forwarded number is the picked one.
    SELECT e.best_match INTO NEW.lookup_match
    FROM public.lead_enrichments e
    WHERE e.raw_lead_cache_id = NEW.raw_lead_cache_id
      AND e.best_phone = private.us_phone_digits(NEW.customer_number);
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.tg_qualified_leads_number_source() FROM PUBLIC;
