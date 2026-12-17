-- Maturing: fill what the CRM already knows when the AI marks a raw lead "yes".
--
-- 1. Known phone. If the same person (same full name, same place) was forwarded
--    before and exactly one usable number is on record, put that number on the
--    new lead and mark data->>'Phone Source' so the operator checks it before
--    forwarding. Names with only a last initial ("Jane D.") never match, and
--    numbers that CS marked wrong or undeliverable are left out.
-- 2. Poster city. When the post's "Sub Area / Neighborhood" is a plain
--    neighborhood name (not "City, ST"), look up the city CS chose for earlier
--    leads from that neighborhood and save it as data->>'Poster City'. The
--    TruePeopleSearch link uses it. The map is rebuilt nightly by pg_cron.
-- 3. When a lead is forwarded, other waiting "yes" leads from the same person
--    get the number too.
--
-- Everything runs inside the database: no outside service and no per-lead cost.

-- ── Keys ────────────────────────────────────────────────────────────────────
-- Full-name key: lower case, single spaces. NULL for one-word names and for
-- names whose last part is a single letter, so "Jane D." never matches.
CREATE OR REPLACE FUNCTION private.raw_lead_name_key(p_name text)
RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = ''
AS $$
  SELECT CASE
    WHEN k IS NULL OR k = '' THEN NULL
    WHEN k !~ ' ' THEN NULL
    WHEN k ~ ' [[:alpha:]]\.?$' THEN NULL
    ELSE k
  END
  FROM (
    SELECT lower(regexp_replace(btrim(coalesce(p_name, '')), '\s+', ' ', 'g')) AS k
  ) s;
$$;

CREATE OR REPLACE FUNCTION private.raw_lead_place_key(p_place text)
RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = ''
AS $$
  SELECT nullif(lower(regexp_replace(btrim(coalesce(p_place, '')), '\s*,\s*|\s+', ' ', 'g')), '');
$$;

-- US number as "(555) 123-4567", or NULL when it is not 10 digits.
CREATE OR REPLACE FUNCTION private.raw_lead_format_phone(p_phone text)
RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = ''
AS $$
  -- Only numbers that can exist under the North American numbering plan:
  -- area code and exchange start with 2-9, are not N11 service codes, the
  -- area code's middle digit is not 9, and 555-01xx is reserved for fiction.
  SELECT CASE
    WHEN d ~ '^[2-9][0-8][0-9][2-9][0-9]{6}$'
      AND substr(d, 2, 2) <> '11'
      AND substr(d, 5, 2) <> '11'
      AND NOT (substr(d, 4, 3) = '555' AND substr(d, 7, 2) = '01')
      AND d !~ '^(\d)\1{9}$'
    THEN '(' || substr(d, 1, 3) || ') ' || substr(d, 4, 3) || '-' || substr(d, 7, 4)
  END
  FROM (
    SELECT CASE
      WHEN length(x) = 11 AND left(x, 1) = '1' THEN substr(x, 2)
      ELSE x
    END AS d
    FROM (SELECT regexp_replace(coalesce(p_phone, ''), '\D', '', 'g') AS x) a
  ) b;
$$;

-- ── Indexes for the lookups (partial, so they stay small) ─────────────────────
CREATE INDEX IF NOT EXISTS idx_rlc_forwarded_person_phone
  ON public.raw_lead_cache (
    (private.raw_lead_name_key(data->>'Account Name')),
    (private.raw_lead_place_key(data->>'Sub Area / Neighborhood'))
  )
  WHERE phone IS NOT NULL AND category = 'forwarded';

CREATE INDEX IF NOT EXISTS idx_qualified_leads_person_phone
  ON public.qualified_leads (
    (private.raw_lead_name_key(customer_name)),
    (private.raw_lead_place_key(sub_area))
  )
  WHERE customer_number IS NOT NULL AND customer_number <> '';

-- ── Known phones for a person ────────────────────────────────────────────────
-- Every usable number on record for this name and place: forwarded raw leads
-- and qualified leads, minus numbers CS marked wrong or undeliverable.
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
      AND coalesce(q.cs_status, '') NOT IN
        ('wrong_number', 'undeliver', 'wrong_lead', 'service_provider_himself')
  ),
  bad AS (
    SELECT private.raw_lead_format_phone(q.customer_number) AS phone
    FROM public.qualified_leads q
    WHERE q.customer_number IS NOT NULL AND q.customer_number <> ''
      AND private.raw_lead_name_key(q.customer_name) = _name
      AND private.raw_lead_place_key(q.sub_area) = _place
      AND q.cs_status IN ('wrong_number', 'undeliver')
  )
  SELECT coalesce(array_agg(DISTINCT c.phone), '{}'::text[])
  INTO _phones
  FROM candidates c
  WHERE c.phone IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM bad b WHERE b.phone = c.phone);

  RETURN _phones;
END;
$$;

-- The one number on record, or NULL when there is none or more than one.
CREATE OR REPLACE FUNCTION private.raw_lead_known_phone(
  p_name text,
  p_place text,
  p_exclude_raw_id uuid DEFAULT NULL
)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT CASE WHEN cardinality(p) = 1 THEN p[1] END
  FROM (SELECT private.raw_lead_known_phones(p_name, p_place, p_exclude_raw_id) AS p) s;
$$;

REVOKE ALL ON FUNCTION private.raw_lead_known_phones(text, text, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.raw_lead_known_phone(text, text, uuid) FROM PUBLIC, anon, authenticated;

-- ── Neighborhood → city map ──────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS private.raw_lead_neighborhood_cities (
  place_key    text PRIMARY KEY,
  city         text NOT NULL,
  leads        integer NOT NULL,
  share        numeric NOT NULL,
  refreshed_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE private.raw_lead_neighborhood_cities ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.raw_lead_neighborhood_cities FROM PUBLIC, anon, authenticated;

-- Learns, for each plain neighborhood name on a forwarded raw lead, the
-- "City, ST" that CS saved as the qualified lead's main area. A city is kept
-- only when it covers at least 80% of that neighborhood's leads, so a name used
-- in several towns ("Downtown") is left out.
CREATE OR REPLACE FUNCTION private.refresh_raw_lead_neighborhood_cities()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  _n integer;
BEGIN
  CREATE TEMP TABLE _hood_cities ON COMMIT DROP AS
  WITH pairs AS (
    SELECT private.raw_lead_place_key(r.data->>'Sub Area / Neighborhood') AS place_key,
           regexp_replace(btrim(q.main_area), '\s*,\s*', ', ') AS city,
           count(*) AS n
    FROM public.qualified_leads q
    JOIN public.raw_lead_cache r ON r.id = q.raw_lead_cache_id
    WHERE q.main_area ~ '^[^,]+,\s*[A-Za-z]{2}$'
      AND coalesce(r.data->>'Sub Area / Neighborhood', '') <> ''
      AND (r.data->>'Sub Area / Neighborhood') !~ '^[^,]+,\s*[A-Za-z]{2}$'
    GROUP BY 1, 2
  ),
  ranked AS (
    SELECT place_key, city, n,
           sum(n) OVER (PARTITION BY place_key) AS total,
           row_number() OVER (PARTITION BY place_key ORDER BY n DESC, city) AS rn
    FROM pairs
    WHERE place_key IS NOT NULL
  )
  SELECT place_key, city, n::integer AS leads, round(n::numeric / total, 3) AS share
  FROM ranked
  WHERE rn = 1 AND n::numeric / total >= 0.8;

  DELETE FROM private.raw_lead_neighborhood_cities t
  WHERE NOT EXISTS (SELECT 1 FROM _hood_cities h WHERE h.place_key = t.place_key);

  INSERT INTO private.raw_lead_neighborhood_cities (place_key, city, leads, share, refreshed_at)
  SELECT place_key, city, leads, share, now() FROM _hood_cities
  ON CONFLICT (place_key) DO UPDATE
    SET city = EXCLUDED.city,
        leads = EXCLUDED.leads,
        share = EXCLUDED.share,
        refreshed_at = EXCLUDED.refreshed_at;

  SELECT count(*) INTO _n FROM private.raw_lead_neighborhood_cities;
  RETURN _n;
END;
$$;

REVOKE ALL ON FUNCTION private.refresh_raw_lead_neighborhood_cities() FROM PUBLIC, anon, authenticated;

SELECT private.refresh_raw_lead_neighborhood_cities();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.unschedule(jobid) FROM cron.job WHERE jobname = 'raw-lead-neighborhood-cities';
    PERFORM cron.schedule(
      'raw-lead-neighborhood-cities',
      '35 3 * * *',
      'SELECT private.refresh_raw_lead_neighborhood_cities();'
    );
  END IF;
END;
$$;

-- ── Trigger: fill phone and city when a lead becomes "yes" ───────────────────
CREATE OR REPLACE FUNCTION private.tg_raw_lead_cache_fill_known()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  _place text := NEW.data->>'Sub Area / Neighborhood';
  _phone text;
  _city  text;
BEGIN
  IF NEW.lead IS DISTINCT FROM 'yes' OR NEW.category IS NOT NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.lead IS NOT DISTINCT FROM 'yes' THEN
    RETURN NEW;
  END IF;

  IF coalesce(btrim(NEW.phone), '') = '' THEN
    _phone := private.raw_lead_known_phone(NEW.data->>'Account Name', _place, NEW.id);
    IF _phone IS NOT NULL THEN
      NEW.phone := _phone;
      NEW.data := coalesce(NEW.data, '{}'::jsonb)
        || jsonb_build_object('Phone Source', 'Earlier lead, same name and place');
    END IF;
  END IF;

  IF coalesce(NEW.data->>'Poster City', '') = ''
     AND coalesce(_place, '') <> ''
     AND _place !~ '^[^,]+,\s*[A-Za-z]{2}$' THEN
    SELECT c.city INTO _city
    FROM private.raw_lead_neighborhood_cities c
    WHERE c.place_key = private.raw_lead_place_key(_place);
    IF _city IS NOT NULL THEN
      NEW.data := coalesce(NEW.data, '{}'::jsonb) || jsonb_build_object('Poster City', _city);
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS raw_lead_cache_fill_known ON public.raw_lead_cache;
CREATE TRIGGER raw_lead_cache_fill_known
  BEFORE INSERT OR UPDATE OF lead ON public.raw_lead_cache
  FOR EACH ROW EXECUTE FUNCTION private.tg_raw_lead_cache_fill_known();

-- ── Trigger: a forward fills the same person's other waiting leads ───────────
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
     AND coalesce(NEW.cs_status, '') NOT IN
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

DROP TRIGGER IF EXISTS qualified_leads_fill_waiting_raw ON public.qualified_leads;
CREATE TRIGGER qualified_leads_fill_waiting_raw
  AFTER INSERT ON public.qualified_leads
  FOR EACH ROW EXECUTE FUNCTION private.tg_qualified_leads_fill_waiting_raw();

-- ── Claim full names first ───────────────────────────────────────────────────
-- Leads with only a last initial are forwarded about 1% of the time, so the
-- bulk claim hands them out after every lead with a full name.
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

  -- Restrict to the roles that operate the Raw Leads page.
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
  -- Safety cap so a bad client can't claim the whole pool in one call.
  p_limit := least(p_limit, 100);

  WITH picked AS (
    SELECT id
    FROM public.raw_lead_cache
    WHERE lead = 'yes'
      AND category IS NULL
      AND assigned_to IS NULL
      AND assigned_myself_at IS NULL
    ORDER BY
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
