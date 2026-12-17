-- cs_status is an enum: compare it as text so coalesce(..., '') is valid.
-- 20261217113036 compared it as text-or-empty, which fails on the enum.

CREATE OR REPLACE FUNCTION private.raw_lead_known_phones(
  p_name text,
  p_place text,
  p_exclude_raw_id uuid DEFAULT NULL
)
RETURNS text[]
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  _name  text := private.raw_lead_name_key(p_name);
  _place text := private.raw_lead_place_key(p_place);
  _phones text[];
BEGIN
  IF _name IS NULL OR _place IS NULL THEN
    RETURN '{}'::text[];
  END IF;

  WITH candidates AS (
    SELECT private.raw_lead_format_phone(r.phone) AS phone
    FROM public.raw_lead_cache r
    WHERE r.phone IS NOT NULL
      AND r.category = 'forwarded'
      AND private.raw_lead_name_key(r.data->>'Account Name') = _name
      AND private.raw_lead_place_key(r.data->>'Sub Area / Neighborhood') = _place
      AND r.id IS DISTINCT FROM p_exclude_raw_id
    UNION
    SELECT private.raw_lead_format_phone(q.customer_number)
    FROM public.qualified_leads q
    WHERE q.customer_number IS NOT NULL AND q.customer_number <> ''
      AND private.raw_lead_name_key(q.customer_name) = _name
      AND private.raw_lead_place_key(q.sub_area) = _place
      AND coalesce(q.cs_status::text, '') NOT IN
        ('wrong_number', 'undeliver', 'wrong_lead', 'service_provider_himself')
  ),
  bad AS (
    SELECT private.raw_lead_format_phone(q.customer_number) AS phone
    FROM public.qualified_leads q
    WHERE q.customer_number IS NOT NULL AND q.customer_number <> ''
      AND private.raw_lead_name_key(q.customer_name) = _name
      AND private.raw_lead_place_key(q.sub_area) = _place
      AND q.cs_status::text IN ('wrong_number', 'undeliver')
  )
  SELECT coalesce(array_agg(DISTINCT c.phone), '{}'::text[])
  INTO _phones
  FROM candidates c
  WHERE c.phone IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM bad b WHERE b.phone = c.phone);

  RETURN _phones;
END;
$$;

CREATE OR REPLACE FUNCTION private.tg_qualified_leads_fill_waiting_raw()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  _name   text;
  _place  text;
  _phone  text;
  _new    text;
  _phones text[];
BEGIN
  IF NEW.raw_lead_cache_id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT r.data->>'Account Name', r.data->>'Sub Area / Neighborhood'
  INTO _name, _place
  FROM public.raw_lead_cache r
  WHERE r.id = NEW.raw_lead_cache_id;

  IF private.raw_lead_name_key(_name) IS NULL OR private.raw_lead_place_key(_place) IS NULL THEN
    RETURN NULL;
  END IF;

  -- The forwarded raw row may not be marked "forwarded" yet, so add the new
  -- qualified lead's own number, then fill only when one number is known.
  _phones := private.raw_lead_known_phones(_name, _place, NEW.raw_lead_cache_id);
  _new := private.raw_lead_format_phone(NEW.customer_number);
  IF _new IS NOT NULL
     AND coalesce(NEW.cs_status::text, '') NOT IN
       ('wrong_number', 'undeliver', 'wrong_lead', 'service_provider_himself')
     AND NOT (_new = ANY (_phones)) THEN
    _phones := _phones || _new;
  END IF;
  IF cardinality(_phones) <> 1 THEN
    RETURN NULL;
  END IF;
  _phone := _phones[1];

  UPDATE public.raw_lead_cache w
  SET phone = _phone,
      data = coalesce(w.data, '{}'::jsonb)
        || jsonb_build_object('Phone Source', 'Earlier lead, same name and place')
  WHERE w.category IS NULL
    AND w.lead = 'yes'
    AND coalesce(btrim(w.phone), '') = ''
    AND w.id <> NEW.raw_lead_cache_id
    AND w.captured_at > now() - interval '14 days'
    AND private.raw_lead_name_key(w.data->>'Account Name') = private.raw_lead_name_key(_name)
    AND private.raw_lead_place_key(w.data->>'Sub Area / Neighborhood') = private.raw_lead_place_key(_place);

  RETURN NULL;
END;
$$;
