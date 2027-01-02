-- People Directory: add the people already in the two CRMs.
--
--   people_directory            people from paid lookups (unchanged; the only table
--                               the automatic lookup reads)
--   people_directory_leads      JellyBean leads, rebuilt nightly from qualified_leads
--   people_directory_customers  Marshmallow customers, imported by hand
--
-- The two new tables are for the People Directory page only, so a number typed in on
-- a lead never answers a new lead by itself. Both are closed to the browser. Marshmallow
-- belongs to another CRM: only admin and sub_admin see its people and addresses.

-- 1. Name, place and phone rules ------------------------------------------------------
-- "first last" in lower case, like directoryKey() in _shared/people-directory.ts.
-- NULL without a full last name ("Jane D.") or with a digit in the name.
CREATE OR REPLACE FUNCTION private.directory_name_key(p_name text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  WITH t AS (
    SELECT regexp_replace(lower(translate(coalesce(p_name, ''), '’‘`', '''''''')),
                          '\(.*?\)', ' ', 'g') AS s
  ), cut AS (
    SELECT (regexp_split_to_array(btrim(t.s), '\s+[-–—]\s+|\s*[|/,·•]\s*'))[1] AS s FROM t
  ), words AS (
    SELECT array_agg(w ORDER BY n) AS a
      FROM cut, regexp_split_to_table(cut.s, '[\s&.]+') WITH ORDINALITY AS x(w, n)
     WHERE w ~ '[[:alpha:]]'
       AND w NOT IN ('mr', 'mrs', 'ms', 'miss', 'dr', 'jr', 'sr', 'ii', 'iii', 'iv', 'and')
  )
  SELECT CASE WHEN cardinality(a) > 1 AND length(a[cardinality(a)]) > 1
               AND array_to_string(a, ' ') !~ '[0-9]'
              THEN left(a[1] || ' ' || a[cardinality(a)], 200) END
    FROM words;
$$;

-- "city,st" from "City, ST", or NULL.
CREATE OR REPLACE FUNCTION private.directory_place_key(p_place text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE WHEN btrim(p_place) ~* '^[[:alpha:]][[:alpha:] .''’-]{1,80},\s*[a-z]{2}$'
    THEN regexp_replace(regexp_replace(lower(btrim(p_place)), '\s*,\s*', ','), '\s+', ' ', 'g')
  END;
$$;

-- Ten digits of a US number, or NULL.
CREATE OR REPLACE FUNCTION private.directory_digits(p_phone text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT substring(regexp_replace(coalesce(p_phone, ''), '[^0-9]', '', 'g')
                   FROM '^1?([2-9][0-9]{2}[2-9][0-9]{6})$');
$$;

-- The phones of a person, in the shape saved people have.
CREATE OR REPLACE FUNCTION private.directory_phones(p_digits text[])
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object('digits', d, 'kind', NULL, 'formatted',
           '(' || left(d, 3) || ') ' || substr(d, 4, 3) || '-' || right(d, 4)) ORDER BY n), '[]'::jsonb)
    FROM unnest(p_digits) WITH ORDINALITY AS x(d, n);
$$;

CREATE OR REPLACE FUNCTION private.directory_person_digits(p_person jsonb)
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT coalesce(array_agg(ph ->> 'digits'), '{}')
    FROM jsonb_array_elements(
      CASE WHEN jsonb_typeof(p_person -> 'phones') = 'array' THEN p_person -> 'phones'
           ELSE '[]'::jsonb END) ph
   WHERE ph ->> 'digits' IS NOT NULL;
$$;

-- Did an admin remove this person? (see people_directory_removed)
CREATE OR REPLACE FUNCTION private.directory_was_removed(p_name_key text, p_digits text[])
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (SELECT 1 FROM public.people_directory_removed r
    WHERE r.person_hash = ANY (private.person_hashes(p_name_key, jsonb_build_object(
            'phones', private.directory_phones(p_digits)))));
$$;

-- 2. Tables ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.people_directory_leads (
  name_key text NOT NULL,
  place_key text NOT NULL,
  person_key text NOT NULL CHECK (person_key ~ '^[0-9]{10}$'),
  name text NOT NULL,
  place text NOT NULL,
  phones text[] NOT NULL,
  reached boolean NOT NULL,
  found_at timestamptz NOT NULL,
  PRIMARY KEY (name_key, place_key, person_key)
);
COMMENT ON TABLE public.people_directory_leads IS
  'JellyBean leads for the People Directory page, rebuilt nightly by private.sync_directory_leads(). Server only; not used by the automatic lookup.';

CREATE TABLE IF NOT EXISTS public.people_directory_customers (
  person_key text PRIMARY KEY CHECK (person_key ~ '^[0-9]{10}$'),
  name_key text,
  place_key text,
  name text,
  place text,
  address text,
  found_at timestamptz NOT NULL
);
COMMENT ON TABLE public.people_directory_customers IS
  'Marshmallow customers for the People Directory page (admin and sub_admin only). Server only; not used by the automatic lookup.';

ALTER TABLE public.people_directory_leads ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.people_directory_customers ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.people_directory_leads, public.people_directory_customers
  FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.people_directory_leads, public.people_directory_customers
  TO service_role;

-- 3. JellyBean leads ---------------------------------------------------------------------
-- The whole set is compared every night and only differences are written: new leads come
-- in, and deleted leads, numbers CS marked bad and removed people go out.
CREATE OR REPLACE FUNCTION private.sync_directory_leads()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_changed integer;
  v_any_removed boolean := EXISTS (SELECT 1 FROM public.people_directory_removed);
BEGIN
  WITH src AS MATERIALIZED (
    SELECT private.directory_name_key(q.customer_name) AS name_key,
           private.directory_place_key(q.sub_area) AS place_key,
           private.directory_digits(q.customer_number) AS d1,
           private.directory_digits(q.customer_number_2) AS d2,
           btrim(q.customer_name) AS name, btrim(q.sub_area) AS place,
           q.cs_status::text AS status, q.created_at, q.updated_at
      FROM public.qualified_leads q
  ), verdict AS MATERIALIZED (
    -- The last clear CS answer per number, as in lead_lookup_number_verdicts().
    SELECT DISTINCT ON (o.d) o.d, private.cs_status_bad_number(o.status) AS bad, o.updated_at
      FROM (SELECT d1 AS d, status, updated_at FROM src
            UNION ALL SELECT d2, status, updated_at FROM src) o
     WHERE o.d IS NOT NULL
       AND (private.cs_status_reached(o.status) OR private.cs_status_bad_number(o.status))
     ORDER BY o.d, o.updated_at DESC
  ), good AS (
    SELECT s.name_key, s.place_key, s.name, s.place, s.created_at,
           CASE WHEN v1.bad THEN NULL ELSE s.d1 END AS d1,
           CASE WHEN v2.bad OR s.d2 = s.d1 THEN NULL ELSE s.d2 END AS d2,
           coalesce(NOT v1.bad AND v1.updated_at > now() - interval '365 days', false)
             OR coalesce(NOT v2.bad AND v2.updated_at > now() - interval '365 days', false)
             AS reached
      FROM src s
      LEFT JOIN verdict v1 ON v1.d = s.d1
      LEFT JOIN verdict v2 ON v2.d = s.d2
     WHERE s.name_key IS NOT NULL AND s.place_key IS NOT NULL
  ), wanted AS MATERIALIZED (
    SELECT DISTINCT ON (g.name_key, g.place_key, coalesce(g.d1, g.d2))
           g.name_key, g.place_key, coalesce(g.d1, g.d2) AS person_key, g.name, g.place,
           array_remove(ARRAY[g.d1, g.d2], NULL) AS phones, g.reached, g.created_at AS found_at
      FROM good g
     WHERE coalesce(g.d1, g.d2) IS NOT NULL
       AND NOT (v_any_removed AND private.directory_was_removed(
                  g.name_key, array_remove(ARRAY[g.d1, g.d2], NULL)))
     ORDER BY g.name_key, g.place_key, coalesce(g.d1, g.d2), g.created_at DESC
  ), gone AS (
    DELETE FROM public.people_directory_leads l
     WHERE NOT EXISTS (SELECT 1 FROM wanted w
       WHERE w.name_key = l.name_key AND w.place_key = l.place_key AND w.person_key = l.person_key)
    RETURNING 1
  ), saved AS (
    INSERT INTO public.people_directory_leads AS l
      (name_key, place_key, person_key, name, place, phones, reached, found_at)
    SELECT w.name_key, w.place_key, w.person_key, w.name, w.place, w.phones, w.reached, w.found_at
      FROM wanted w
    ON CONFLICT (name_key, place_key, person_key) DO UPDATE
      SET name = EXCLUDED.name, place = EXCLUDED.place, phones = EXCLUDED.phones,
          reached = EXCLUDED.reached, found_at = EXCLUDED.found_at
      WHERE (l.name, l.place, l.phones, l.reached, l.found_at) IS DISTINCT FROM
            (EXCLUDED.name, EXCLUDED.place, EXCLUDED.phones, EXCLUDED.reached, EXCLUDED.found_at)
    RETURNING 1
  )
  SELECT (SELECT count(*) FROM gone) + (SELECT count(*) FROM saved) INTO v_changed;
  RETURN v_changed;
END;
$$;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.unschedule('people-directory-leads-sync')
      WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'people-directory-leads-sync');
    PERFORM cron.schedule('people-directory-leads-sync', '24 4 * * *',
      'SELECT private.sync_directory_leads();');
  END IF;
END $$;

-- 4. Marshmallow customers ---------------------------------------------------------------
-- p_rows: [{phone, name, address, city, state, created_at}]. Safe to run again. Keeps only
-- what the page can show: a person with a full name and city, or a street address for a
-- number we already have.
CREATE OR REPLACE FUNCTION private.import_directory_customers(p_rows jsonb)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_saved integer;
BEGIN
  WITH src AS (
    SELECT private.directory_digits(r ->> 'phone') AS d,
           btrim(r ->> 'name') AS name,
           regexp_replace(btrim(coalesce(r ->> 'address', '')),
                          '[\s,]*(usa|united states)\.?$', '', 'i') AS address,
           nullif(btrim(r ->> 'city'), '') || ', ' || upper(btrim(r ->> 'state')) AS given,
           (r ->> 'created_at')::timestamptz AS created_at
      FROM jsonb_array_elements(p_rows) r
  ), placed AS (
    SELECT s.*, coalesce(
             CASE WHEN private.directory_place_key(s.given) IS NOT NULL THEN s.given END,
             (SELECT btrim(m[1]) || ', ' || upper(m[2]) FROM regexp_match(s.address,
                '(?:^|,)\s*([^,0-9]+),\s*([A-Za-z]{2})\.?(?:[\s,]+[0-9]{5}(?:-[0-9]{4})?)?$') m)
           ) AS place
      FROM src s
     WHERE s.d IS NOT NULL
  ), keyed AS (
    SELECT DISTINCT ON (p.d) p.d, private.directory_name_key(p.name) AS name_key,
           private.directory_place_key(p.place) AS place_key, p.name, p.place,
           CASE WHEN p.address ~ '^[0-9]+\S*\s+\S' THEN p.address END AS address, p.created_at
      FROM placed p
     ORDER BY p.d, p.created_at DESC
  ), saved AS (
    INSERT INTO public.people_directory_customers AS c
      (person_key, name_key, place_key, name, place, address, found_at)
    SELECT k.d, k.name_key, k.place_key, k.name, k.place, k.address, k.created_at
      FROM keyed k
     WHERE ((k.name_key IS NOT NULL AND k.place_key IS NOT NULL)
            OR (k.address IS NOT NULL AND (
                 k.d IN (SELECT unnest(l.phones) FROM public.people_directory_leads l)
                 OR k.d IN (SELECT unnest(private.directory_person_digits(d.person))
                              FROM public.people_directory d))))
       AND NOT (k.name_key IS NOT NULL
                AND private.directory_was_removed(k.name_key, ARRAY[k.d]))
    ON CONFLICT (person_key) DO UPDATE
      SET name_key = EXCLUDED.name_key, place_key = EXCLUDED.place_key, name = EXCLUDED.name,
          place = EXCLUDED.place, address = EXCLUDED.address, found_at = EXCLUDED.found_at
    RETURNING 1
  )
  SELECT count(*) INTO v_saved FROM saved;
  RETURN v_saved;
END;
$$;

-- 5. Everyone, for the page ---------------------------------------------------------------
-- The IN (SELECT unnest ...) lists below are each read once per query, not once per person.
-- known: the same person is already listed from a better source, so they show once.
CREATE OR REPLACE VIEW private.people_directory_rows AS
  SELECT 'lookup'::text AS source, d.name_key, d.place_key, d.person_key, d.found_at,
         private.directory_person_digits(d.person) AS digits,
         private.person_has_mobile(d.person) AS mobile,
         (d.name_key, d.place_key, d.person_key) IN (
           SELECT p.name_key, p.place_key, p.person_key
             FROM (SELECT o.name_key, o.place_key, o.person_key,
                          unnest(private.directory_person_digits(o.person)) AS x
                     FROM public.people_directory o) p
             JOIN (SELECT unnest(l.phones) AS x FROM public.people_directory_leads l
                    WHERE l.reached) k ON k.x = p.x) AS reached,
         false AS known
    FROM public.people_directory d
  UNION ALL
  SELECT 'jellybean', l.name_key, l.place_key, l.person_key, l.found_at, l.phones, false, l.reached,
         EXISTS (SELECT 1 FROM public.people_directory d
                  WHERE d.name_key = l.name_key AND d.place_key = l.place_key
                    AND private.directory_person_digits(d.person) && l.phones)
    FROM public.people_directory_leads l
  UNION ALL
  SELECT 'marshmallow', c.name_key, c.place_key, c.person_key, c.found_at, ARRAY[c.person_key],
         false, c.person_key IN (
           SELECT unnest(l.phones) FROM public.people_directory_leads l WHERE l.reached),
         c.person_key IN (SELECT unnest(l.phones) FROM public.people_directory_leads l)
         OR c.person_key IN (
           SELECT unnest(private.directory_person_digits(d.person)) FROM public.people_directory d)
    FROM public.people_directory_customers c
   WHERE c.name_key IS NOT NULL AND c.place_key IS NOT NULL;
REVOKE ALL ON private.people_directory_rows FROM PUBLIC, anon, authenticated;

-- 6. Page functions: same names and roles as before ------------------------------------------
CREATE OR REPLACE FUNCTION public.people_directory_summary()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_role text := private.people_directory_role();
BEGIN
  IF v_role IS NULL THEN
    RAISE EXCEPTION 'People Directory access required' USING ERRCODE = '42501';
  END IF;
  RETURN (
    SELECT jsonb_build_object(
      'people', count(*),
      'with_mobile', count(*) FILTER (WHERE r.mobile),
      'reached', count(*) FILTER (WHERE r.reached),
      'cities', count(DISTINCT r.place_key),
      'found_7d', count(*) FILTER (WHERE r.found_at > now() - interval '7 days'),
      'states', coalesce(
        jsonb_agg(DISTINCT upper(split_part(r.place_key, ',', 2))), '[]'::jsonb),
      'answered_free', (
        SELECT count(*) FROM public.lead_enrichments e
         WHERE e.source IN ('people_book', 'people_directory')))
      FROM private.people_directory_rows r
     WHERE NOT r.known
       AND (r.source <> 'marshmallow' OR v_role IN ('admin', 'sub_admin')));
END;
$$;

-- New filters: source ('lookup', 'jellybean', 'marshmallow') and reached (true).
CREATE OR REPLACE FUNCTION public.people_directory_search(p_filters jsonb, p_page integer DEFAULT 1)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_role text := private.people_directory_role();
  v_full boolean := coalesce(private.people_directory_role() IN ('admin', 'sub_admin'), false);
  v_all boolean := coalesce((p_filters ->> 'all')::boolean, false);
  v_newest boolean := coalesce(p_filters ->> 'sort', 'name') = 'newest';
  v_page integer := least(greatest(coalesce(p_page, 1), 1), CASE WHEN v_all THEN 40000 ELSE 20 END);
  v_phone text := nullif(p_filters ->> 'phone', '');
  v_name text := lower(btrim(coalesce(p_filters ->> 'name', '')));
  v_text text := lower(btrim(coalesce(p_filters ->> 'text', '')));
  v_city text := lower(btrim(coalesce(p_filters ->> 'city', '')));
  v_state text := lower(btrim(coalesce(p_filters ->> 'state', '')));
  v_source text := coalesce(p_filters ->> 'source', '');
  v_mobile boolean := coalesce((p_filters ->> 'mobile')::boolean, false);
  v_reached boolean := coalesce((p_filters ->> 'reached')::boolean, false);
  v_out jsonb;
BEGIN
  IF v_role IS NULL THEN
    RAISE EXCEPTION 'People Directory access required' USING ERRCODE = '42501';
  END IF;
  IF v_source = 'marshmallow' AND NOT v_full THEN
    RAISE EXCEPTION 'Only an admin or sub-admin can see Marshmallow customers'
      USING ERRCODE = '42501';
  END IF;
  IF v_all THEN
    IF NOT v_full THEN
      RAISE EXCEPTION 'Only an admin or sub-admin can show all people' USING ERRCODE = '42501';
    END IF;
    v_phone := NULL;
    v_city := '';
  ELSIF v_phone IS NOT NULL THEN
    IF v_phone !~ '^[0-9]{10}$' THEN
      RAISE EXCEPTION 'Enter the full 10-digit number' USING ERRCODE = '22023';
    END IF;
  ELSIF length(v_name) < 3 OR length(v_text) < 3 THEN
    RAISE EXCEPTION 'Enter at least 3 letters' USING ERRCODE = '22023';
  END IF;
  -- LIKE signs in the text are plain characters.
  v_name := regexp_replace(v_name, '([\\%_])', '\\\1', 'g');
  v_text := regexp_replace(v_text, '([\\%_])', '\\\1', 'g');
  v_city := regexp_replace(v_city, '([\\%_])', '\\\1', 'g');
  v_state := regexp_replace(v_state, '([\\%_])', '\\\1', 'g');

  WITH hits AS MATERIALIZED (
    SELECT r.source, r.name_key, r.place_key, r.person_key, r.found_at
      FROM private.people_directory_rows r
     WHERE (v_full OR r.source <> 'marshmallow')
       AND CASE
             WHEN v_all THEN true
             WHEN v_phone IS NOT NULL THEN v_phone = ANY (r.digits)
             ELSE r.name_key LIKE '%' || v_name || '%'
                  OR (v_city = '' AND r.place_key LIKE v_text || '%')
           END
       AND (v_city = '' OR r.place_key LIKE v_city || '%')
       AND (v_state = '' OR r.place_key LIKE '%,' || v_state)
       AND (NOT v_mobile OR r.mobile)
       AND (NOT v_reached OR r.reached)
       -- One source: its whole list. All sources: each person once.
       AND CASE WHEN v_source = '' THEN NOT r.known ELSE r.source = v_source END
  ), page AS (
    SELECT h.*, row_number() OVER (
             ORDER BY CASE WHEN v_newest THEN h.found_at END DESC,
                      h.name_key, h.place_key, h.person_key, h.source) AS n
      FROM hits h
     ORDER BY n
     LIMIT 25 OFFSET (v_page - 1) * 25
  ), filled AS MATERIALIZED (
    SELECT p.*, d.person ->> 'age' AS age,
           coalesce(d.person ->> 'name', l.name, c.name) AS name,
           coalesce(d.person -> 'places' ->> 0, l.place, c.place) AS place,
           coalesce(d.person -> 'phones',
                    private.directory_phones(coalesce(l.phones, ARRAY[c.person_key]))) AS phones,
           CASE p.source WHEN 'lookup' THEN private.directory_person_digits(d.person)
                         WHEN 'jellybean' THEN l.phones
                         ELSE ARRAY[c.person_key] END AS digits
      FROM page p
      LEFT JOIN public.people_directory d ON p.source = 'lookup' AND d.name_key = p.name_key
           AND d.place_key = p.place_key AND d.person_key = p.person_key
      LEFT JOIN public.people_directory_leads l ON p.source = 'jellybean' AND l.name_key = p.name_key
           AND l.place_key = p.place_key AND l.person_key = p.person_key
      LEFT JOIN public.people_directory_customers c ON p.source = 'marshmallow'
           AND c.person_key = p.person_key
  ), reached AS MATERIALIZED (
    SELECT DISTINCT a.x
      FROM (SELECT unnest(f.digits) AS x FROM filled f) a
      JOIN (SELECT unnest(l.phones) AS x FROM public.people_directory_leads l
             WHERE l.reached) k ON k.x = a.x
  ), shown AS (
    SELECT f.*, EXISTS (SELECT 1 FROM reached k WHERE k.x = ANY (f.digits)) AS reached
      FROM filled f
  )
  SELECT jsonb_build_object(
    'total', (SELECT count(*) FROM hits),
    'page', v_page,
    'people', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'name_key', s.name_key, 'place_key', s.place_key, 'person_key', s.person_key,
               'name', s.name, 'age', s.age::numeric, 'place', s.place, 'phones', s.phones,
               'found_at', s.found_at, 'source', s.source, 'reached', s.reached)
             ORDER BY s.n)
        FROM shown s), '[]'::jsonb))
    INTO v_out;

  PERFORM private.people_directory_log(v_role, 'people_directory.search', jsonb_build_object(
    'by', CASE WHEN v_all THEN 'all' WHEN v_phone IS NULL THEN 'text' ELSE 'phone' END,
    'results', v_out -> 'total', 'page', v_page));
  RETURN v_out;
END;
$$;

-- One person from the best source that has them; NULL when this role may not see them.
CREATE OR REPLACE FUNCTION private.directory_find(
  p_name_key text, p_place_key text, p_person_key text, p_full boolean)
RETURNS TABLE (source text, person jsonb, found_at timestamptz)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT x.source, x.person, x.found_at FROM (
    SELECT 1 AS n, 'lookup' AS source, d.person, d.found_at
      FROM public.people_directory d
     WHERE d.name_key = p_name_key AND d.place_key = p_place_key AND d.person_key = p_person_key
    UNION ALL
    SELECT 2, 'jellybean', jsonb_build_object('name', l.name, 'places', jsonb_build_array(l.place),
             'phones', private.directory_phones(l.phones)), l.found_at
      FROM public.people_directory_leads l
     WHERE l.name_key = p_name_key AND l.place_key = p_place_key AND l.person_key = p_person_key
    UNION ALL
    SELECT 3, 'marshmallow', jsonb_build_object('name', c.name, 'places', jsonb_build_array(c.place),
             'phones', private.directory_phones(ARRAY[c.person_key])), c.found_at
      FROM public.people_directory_customers c
     WHERE p_full AND c.name_key = p_name_key AND c.place_key = p_place_key
       AND c.person_key = p_person_key
  ) x ORDER BY x.n LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.people_directory_person(
  p_name_key text, p_place_key text, p_person_key text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_role text := private.people_directory_role();
  v_full boolean := coalesce(private.people_directory_role() IN ('admin', 'sub_admin'), false);
  v_out jsonb;
BEGIN
  IF v_role IS NULL THEN
    RAISE EXCEPTION 'People Directory access required' USING ERRCODE = '42501';
  END IF;
  SELECT jsonb_build_object(
           'person', f.person,
           'found_at', f.found_at,
           'source', f.source,
           'customer_addresses', coalesce((
             SELECT jsonb_agg(c.address ORDER BY c.found_at DESC)
               FROM public.people_directory_customers c
              WHERE v_full AND c.address IS NOT NULL
                AND c.person_key = ANY (private.directory_person_digits(f.person))), '[]'::jsonb),
           'verdicts', coalesce((
             SELECT jsonb_object_agg(v.digits, v.verdict)
               FROM public.lead_lookup_number_verdicts(private.directory_person_digits(f.person)) v),
             '{}'::jsonb))
    INTO v_out
    FROM private.directory_find(p_name_key, p_place_key, p_person_key, v_full) f;
  IF v_out IS NOT NULL THEN
    PERFORM private.people_directory_log(v_role, 'people_directory.open', '{}'::jsonb);
  END IF;
  RETURN v_out;
END;
$$;

-- Removes the person from every source. The lead itself stays in the CRM.
CREATE OR REPLACE FUNCTION public.people_directory_remove(
  p_name_key text, p_place_key text, p_person_key text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_person jsonb;
  v_digits text[];
  v_names text[];
BEGIN
  IF private.people_directory_role() IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Only an admin can remove a person' USING ERRCODE = '42501';
  END IF;
  SELECT f.person INTO v_person
    FROM private.directory_find(p_name_key, p_place_key, p_person_key, true) f;
  IF v_person IS NULL THEN
    RETURN false;
  END IF;
  -- Every number we hold for them, from any source, is remembered (as a hash).
  SELECT array_agg(DISTINCT d) INTO v_digits FROM (
    SELECT unnest(private.directory_person_digits(v_person)) AS d
    UNION
    SELECT unnest(private.directory_person_digits(x.person)) FROM public.people_directory x
     WHERE x.name_key = p_name_key
       AND private.directory_person_digits(x.person) && private.directory_person_digits(v_person)
    UNION
    SELECT unnest(l.phones) FROM public.people_directory_leads l
     WHERE l.name_key = p_name_key AND l.phones && private.directory_person_digits(v_person)) a;
  INSERT INTO public.people_directory_removed (person_hash, removed_by)
  SELECT DISTINCT h, auth.uid()
    FROM unnest(private.person_hashes(p_name_key, jsonb_build_object(
           'phones', private.directory_phones(v_digits)))) h
  ON CONFLICT (person_hash) DO NOTHING;

  WITH gone AS (
    DELETE FROM public.people_directory d
     WHERE d.name_key = p_name_key AND private.directory_person_digits(d.person) && v_digits
    RETURNING d.person ->> 'name' AS name)
  SELECT array_agg(DISTINCT n) INTO v_names
    FROM (SELECT name AS n FROM gone UNION SELECT v_person ->> 'name') a;
  DELETE FROM public.people_directory_leads l
   WHERE l.name_key = p_name_key AND l.phones && v_digits;
  DELETE FROM public.people_directory_customers c WHERE c.person_key = ANY (v_digits);
  -- Saved searches that hold them: a repeat of that search is simply done again.
  DELETE FROM public.people_book b
   WHERE EXISTS (SELECT 1 FROM unnest(v_names) n, unnest(v_digits) d
     WHERE b.people @> jsonb_build_array(jsonb_build_object(
       'name', n, 'phones', jsonb_build_array(jsonb_build_object('digits', d)))));
  PERFORM private.people_directory_log('admin', 'people_directory.remove', '{}'::jsonb);
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION
  private.directory_name_key(text), private.directory_place_key(text),
  private.directory_digits(text), private.directory_phones(text[]),
  private.directory_person_digits(jsonb), private.directory_was_removed(text, text[]),
  private.sync_directory_leads(), private.import_directory_customers(jsonb),
  private.directory_find(text, text, text, boolean)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.people_directory_summary(),
  public.people_directory_search(jsonb, integer),
  public.people_directory_person(text, text, text),
  public.people_directory_remove(text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.people_directory_summary(),
  public.people_directory_search(jsonb, integer),
  public.people_directory_person(text, text, text),
  public.people_directory_remove(text, text, text) TO authenticated;
