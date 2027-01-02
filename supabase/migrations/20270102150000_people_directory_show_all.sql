-- People Directory: "Show all" for admin and sub_admin, and a sort choice.
--
-- Replaces people_directory_search() only; no saved person changes. New filters:
--   all   true: everyone, with no text needed; state and mobile still apply.
--         Admin and sub_admin only. Other searches still stop at page 20.
--   sort  'newest' (last found first) or 'name' (the default, as before).
-- Each page opened is still written to activity_logs, here with by = 'all'.

CREATE OR REPLACE FUNCTION public.people_directory_search(p_filters jsonb, p_page integer DEFAULT 1)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_role text := private.people_directory_role();
  v_all boolean := coalesce((p_filters ->> 'all')::boolean, false);
  v_newest boolean := coalesce(p_filters ->> 'sort', 'name') = 'newest';
  v_page integer := least(greatest(coalesce(p_page, 1), 1), CASE WHEN v_all THEN 4000 ELSE 20 END);
  v_phone text := nullif(p_filters ->> 'phone', '');
  v_name text := lower(btrim(coalesce(p_filters ->> 'name', '')));
  v_text text := lower(btrim(coalesce(p_filters ->> 'text', '')));
  v_city text := lower(btrim(coalesce(p_filters ->> 'city', '')));
  v_state text := lower(btrim(coalesce(p_filters ->> 'state', '')));
  v_mobile boolean := coalesce((p_filters ->> 'mobile')::boolean, false);
  v_out jsonb;
BEGIN
  IF v_role IS NULL THEN
    RAISE EXCEPTION 'People Directory access required' USING ERRCODE = '42501';
  END IF;
  IF v_all THEN
    IF v_role NOT IN ('admin', 'sub_admin') THEN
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
    SELECT d.name_key, d.place_key, d.person_key, d.found_at
      FROM public.people_directory d
     WHERE CASE
             WHEN v_all THEN true
             WHEN v_phone IS NOT NULL THEN d.person @> jsonb_build_object(
               'phones', jsonb_build_array(jsonb_build_object('digits', v_phone)))
             ELSE d.name_key LIKE '%' || v_name || '%'
                  OR (v_city = '' AND d.place_key LIKE v_text || '%')
           END
       AND (v_city = '' OR d.place_key LIKE v_city || '%')
       AND (v_state = '' OR d.place_key LIKE '%,' || v_state)
       AND (NOT v_mobile OR private.person_has_mobile(d.person))
  ), shown AS (
    SELECT p.*, d.person
      FROM (
        SELECT h.*, row_number() OVER (
                 ORDER BY CASE WHEN v_newest THEN h.found_at END DESC,
                          h.name_key, h.place_key, h.person_key) AS n
          FROM hits h
         ORDER BY n
         LIMIT 25 OFFSET (v_page - 1) * 25
      ) p
      JOIN public.people_directory d USING (name_key, place_key, person_key)
  )
  SELECT jsonb_build_object(
    'total', (SELECT count(*) FROM hits),
    'page', v_page,
    'people', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'name_key', s.name_key, 'place_key', s.place_key, 'person_key', s.person_key,
               'name', s.person ->> 'name', 'age', s.person -> 'age',
               'place', s.person -> 'places' ->> 0,
               'phones', coalesce(s.person -> 'phones', '[]'::jsonb), 'found_at', s.found_at)
             ORDER BY s.n)
        FROM shown s), '[]'::jsonb))
    INTO v_out;

  PERFORM private.people_directory_log(v_role, 'people_directory.search', jsonb_build_object(
    'by', CASE WHEN v_all THEN 'all' WHEN v_phone IS NULL THEN 'text' ELSE 'phone' END,
    'results', v_out -> 'total', 'page', v_page));
  RETURN v_out;
END;
$$;

REVOKE ALL ON FUNCTION public.people_directory_search(jsonb, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.people_directory_search(jsonb, integer) TO authenticated;
