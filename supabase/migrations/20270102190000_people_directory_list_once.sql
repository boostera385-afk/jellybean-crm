-- People Directory: list a person once, and say where the people come from.
--
-- The same name with the same number was listed once per city (a lead and a lookup can
-- give different cities). Now each search lists that person once: the paid lookup first,
-- then the newest lead. This is decided among the people a search finds, so they are
-- still found by their other city or second number. Two lookup people who only share a
-- later number (a parent and child with one landline) stay two people.
--
-- Opening a person adds the numbers and cities from our other lists (other_places).
-- The summary also counts people per source. No saved data changes.

DROP VIEW IF EXISTS private.people_directory_rows;
CREATE VIEW private.people_directory_rows AS
  SELECT 'lookup'::text AS source, d.name_key, d.place_key, d.person_key, d.found_at,
         private.directory_person_digits(d.person) AS digits,
         private.person_has_mobile(d.person) AS mobile,
         (d.name_key, d.place_key, d.person_key) IN (
           SELECT p.name_key, p.place_key, p.person_key
             FROM (SELECT o.name_key, o.place_key, o.person_key,
                          unnest(private.directory_person_digits(o.person)) AS x
                     FROM public.people_directory o) p
             JOIN (SELECT unnest(l.phones) AS x FROM public.people_directory_leads l
                    WHERE l.reached) k ON k.x = p.x) AS reached
    FROM public.people_directory d
  UNION ALL
  SELECT 'jellybean', l.name_key, l.place_key, l.person_key, l.found_at, l.phones, false, l.reached
    FROM public.people_directory_leads l
  UNION ALL
  SELECT 'marshmallow', c.name_key, c.place_key, c.person_key, c.found_at, ARRAY[c.person_key],
         false, c.person_key IN (
           SELECT unnest(l.phones) FROM public.people_directory_leads l WHERE l.reached)
    FROM public.people_directory_customers c
   WHERE c.name_key IS NOT NULL AND c.place_key IS NOT NULL;
REVOKE ALL ON private.people_directory_rows FROM PUBLIC, anon, authenticated;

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
    WITH everyone AS MATERIALIZED (
      SELECT r.* FROM private.people_directory_rows r
       WHERE r.source <> 'marshmallow' OR v_role IN ('admin', 'sub_admin')
    ), once AS MATERIALIZED (
      -- One pass over (person, number): compare rows only through sorted groups.
      SELECT n.source, n.name_key, n.place_key, n.person_key, n.found_at, n.mobile, n.reached,
             array_agg(n.x) AS digits
        FROM (
          SELECT f.source, f.name_key, f.place_key, f.person_key, f.found_at, f.mobile, f.reached, x,
                 bool_or(f.source = 'lookup') OVER (PARTITION BY f.name_key, x) AS has_lookup,
                 bool_or(f.source <> 'marshmallow') OVER (PARTITION BY x) AS has_own,
                 row_number() OVER (
                   PARTITION BY f.source, f.name_key, x,
                                CASE WHEN f.source = 'lookup' THEN f.person_key END
                   ORDER BY f.found_at DESC, f.place_key DESC, f.person_key DESC) AS nth
            FROM everyone f LEFT JOIN LATERAL unnest(f.digits) x ON true
        ) n
       GROUP BY n.source, n.name_key, n.place_key, n.person_key, n.found_at, n.mobile, n.reached
      HAVING NOT bool_or(CASE n.source WHEN 'lookup' THEN n.nth > 1 AND n.x = n.person_key
                                       WHEN 'jellybean' THEN n.has_lookup OR n.nth > 1
                                       ELSE n.has_own END)
    )
    SELECT jsonb_build_object(
      'people', count(*),
      'with_mobile', count(*) FILTER (WHERE r.mobile),
      'reached', count(*) FILTER (WHERE r.reached),
      'cities', count(DISTINCT r.place_key),
      'found_7d', count(*) FILTER (WHERE r.found_at > now() - interval '7 days'),
      'sources', jsonb_build_object(
        'lookup', count(*) FILTER (WHERE r.source = 'lookup'),
        'jellybean', count(*) FILTER (WHERE r.source = 'jellybean'),
        'marshmallow', count(*) FILTER (WHERE r.source = 'marshmallow')),
      'states', coalesce(
        jsonb_agg(DISTINCT upper(split_part(r.place_key, ',', 2))), '[]'::jsonb),
      'answered_free', (
        SELECT count(*) FROM public.lead_enrichments e
         WHERE e.source IN ('people_book', 'people_directory')))
      FROM once r);
END;
$$;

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

  WITH found AS MATERIALIZED (
    SELECT r.source, r.name_key, r.place_key, r.person_key, r.found_at, r.digits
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
       AND (v_source = '' OR r.source = v_source)
  ), hits AS MATERIALIZED (
    -- One pass over (person, number): compare rows only through sorted groups.
    SELECT n.source, n.name_key, n.place_key, n.person_key, n.found_at,
           array_agg(n.x) AS digits
      FROM (
        SELECT f.source, f.name_key, f.place_key, f.person_key, f.found_at, x,
               bool_or(f.source = 'lookup') OVER (PARTITION BY f.name_key, x) AS has_lookup,
               bool_or(f.source <> 'marshmallow') OVER (PARTITION BY x) AS has_own,
               row_number() OVER (
                 PARTITION BY f.source, f.name_key, x,
                              CASE WHEN f.source = 'lookup' THEN f.person_key END
                 ORDER BY f.found_at DESC, f.place_key DESC, f.person_key DESC) AS nth
          FROM found f LEFT JOIN LATERAL unnest(f.digits) x ON true
      ) n
     GROUP BY n.source, n.name_key, n.place_key, n.person_key, n.found_at
    HAVING NOT bool_or(CASE n.source WHEN 'lookup' THEN n.nth > 1 AND n.x = n.person_key
                                     WHEN 'jellybean' THEN n.has_lookup OR n.nth > 1
                                     ELSE n.has_own END)
  ), page AS (
    SELECT h.*, row_number() OVER (
             ORDER BY CASE WHEN v_newest THEN h.found_at END DESC,
                      h.name_key, h.place_key, h.person_key, h.source) AS n
      FROM hits h
     ORDER BY n
     LIMIT 25 OFFSET (v_page - 1) * 25
  ), filled AS MATERIALIZED (
    SELECT p.source, p.name_key, p.place_key, p.person_key, p.found_at, p.digits, p.n,
           d.person ->> 'age' AS age,
           coalesce(d.person ->> 'name', l.name, c.name) AS name,
           coalesce(d.person -> 'places' ->> 0, l.place, c.place) AS place,
           coalesce(d.person -> 'phones',
                    private.directory_phones(coalesce(l.phones, ARRAY[c.person_key]))) AS phones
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
  v_found record;
  v_digits text[];
  v_more text[];
  v_places jsonb;
  v_out jsonb;
BEGIN
  IF v_role IS NULL THEN
    RAISE EXCEPTION 'People Directory access required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_found
    FROM private.directory_find(p_name_key, p_place_key, p_person_key, v_full);
  IF v_found.person IS NULL THEN
    RETURN NULL;
  END IF;
  v_digits := private.directory_person_digits(v_found.person);

  -- The same person from our other lists: numbers and cities this record does not have.
  SELECT coalesce(array_agg(DISTINCT x) FILTER (WHERE x <> ALL (v_digits)), '{}') INTO v_more
    FROM public.people_directory_leads l, unnest(l.phones) x
   WHERE l.name_key = p_name_key AND l.phones && v_digits;
  SELECT coalesce(jsonb_agg(DISTINCT o.place), '[]'::jsonb) INTO v_places FROM (
    SELECT l.place, l.place_key FROM public.people_directory_leads l
     WHERE l.name_key = p_name_key AND l.phones && v_digits
    UNION ALL
    SELECT d.person -> 'places' ->> 0, d.place_key FROM public.people_directory d
     WHERE d.name_key = p_name_key
       AND CASE v_found.source
             WHEN 'lookup' THEN d.person_key = p_person_key
             ELSE private.directory_person_digits(d.person) && v_digits END
    UNION ALL
    SELECT c.place, c.place_key FROM public.people_directory_customers c
     WHERE v_full AND c.name_key = p_name_key AND c.person_key = ANY (v_digits)
  ) o WHERE o.place IS NOT NULL AND o.place_key <> p_place_key;

  v_digits := v_digits || v_more;
  v_out := jsonb_build_object(
    'person', v_found.person || jsonb_build_object('phones',
      coalesce(v_found.person -> 'phones', '[]'::jsonb) || private.directory_phones(v_more)),
    'found_at', v_found.found_at,
    'source', v_found.source,
    'other_places', v_places,
    'customer_addresses', coalesce((
      SELECT jsonb_agg(c.address ORDER BY c.found_at DESC)
        FROM public.people_directory_customers c
       WHERE v_full AND c.address IS NOT NULL AND c.person_key = ANY (v_digits)), '[]'::jsonb),
    'verdicts', coalesce((
      SELECT jsonb_object_agg(v.digits, v.verdict)
        FROM public.lead_lookup_number_verdicts(v_digits) v), '{}'::jsonb));
  PERFORM private.people_directory_log(v_role, 'people_directory.open', '{}'::jsonb);
  RETURN v_out;
END;
$$;

REVOKE ALL ON FUNCTION public.people_directory_summary(),
  public.people_directory_search(jsonb, integer),
  public.people_directory_person(text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.people_directory_summary(),
  public.people_directory_search(jsonb, integer),
  public.people_directory_person(text, text, text) TO authenticated;
