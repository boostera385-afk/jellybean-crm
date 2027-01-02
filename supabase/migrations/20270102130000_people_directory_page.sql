-- People Directory page: admin, sub_admin and maturing can search the saved people.
--
-- public.people_directory itself stays closed to the browser (names, phones, emails
-- and home addresses). These functions are the only way in, and each checks the role:
--   people_directory_summary()  totals for the top of the page
--   people_directory_search()   25 people per page; needs 3+ letters or a full number
--   people_directory_person()   one person in full, with what CS said about each number
--   people_directory_remove()   admin only: removes a person and keeps them out
-- Searches, opened people and removals are written to activity_logs, without the
-- search text or any personal detail.

CREATE OR REPLACE FUNCTION private.people_directory_role()
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT CASE
    WHEN auth.uid() IS NULL THEN NULL
    WHEN public.current_user_has_role_text('admin') THEN 'admin'
    WHEN public.current_user_has_role_text('sub_admin') THEN 'sub_admin'
    WHEN public.current_user_has_role_text('maturing') THEN 'maturing'
  END;
$$;
REVOKE ALL ON FUNCTION private.people_directory_role() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION private.people_directory_log(p_role text, p_action text, p_metadata jsonb)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  INSERT INTO public.activity_logs (actor_id, actor_name, actor_role, action, entity_type, metadata)
  SELECT auth.uid(),
         (SELECT coalesce(nullif(p.full_name, ''), p.email) FROM public.profiles p
           WHERE p.user_id = auth.uid() LIMIT 1),
         p_role, p_action, 'people_directory', p_metadata;
$$;
REVOKE ALL ON FUNCTION private.people_directory_log(text, text, jsonb)
  FROM PUBLIC, anon, authenticated;

-- A number CS can text: the same kinds the lookup picks first.
CREATE OR REPLACE FUNCTION private.person_has_mobile(p_person jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM jsonb_array_elements(
      CASE WHEN jsonb_typeof(p_person -> 'phones') = 'array' THEN p_person -> 'phones'
           ELSE '[]'::jsonb END) ph
     WHERE ph ->> 'kind' ~* 'wireless|mobile|cell');
$$;
REVOKE ALL ON FUNCTION private.person_has_mobile(jsonb) FROM PUBLIC, anon, authenticated;

-- 1. Totals ------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.people_directory_summary()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF private.people_directory_role() IS NULL THEN
    RAISE EXCEPTION 'People Directory access required' USING ERRCODE = '42501';
  END IF;
  RETURN (
    SELECT jsonb_build_object(
      'people', count(*),
      'with_mobile', count(*) FILTER (WHERE private.person_has_mobile(d.person)),
      'cities', count(DISTINCT d.place_key),
      'found_7d', count(*) FILTER (WHERE d.found_at > now() - interval '7 days'),
      'states', coalesce(
        jsonb_agg(DISTINCT upper(split_part(d.place_key, ',', 2))), '[]'::jsonb),
      'answered_free', (
        SELECT count(*) FROM public.lead_enrichments e
         WHERE e.source IN ('people_book', 'people_directory')))
      FROM public.people_directory d);
END;
$$;

-- 2. Search ------------------------------------------------------------------------
-- p_filters: {phone} (10 digits), or {name, text, city}; plus {state, mobile}.
-- "text" is what was typed: it may be a city when no city was given apart.
CREATE OR REPLACE FUNCTION public.people_directory_search(p_filters jsonb, p_page integer DEFAULT 1)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_role text := private.people_directory_role();
  v_page integer := least(greatest(coalesce(p_page, 1), 1), 20);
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
  IF v_phone IS NOT NULL THEN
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
    SELECT d.name_key, d.place_key, d.person_key, d.person, d.found_at
      FROM public.people_directory d
     WHERE CASE
             WHEN v_phone IS NOT NULL THEN d.person @> jsonb_build_object(
               'phones', jsonb_build_array(jsonb_build_object('digits', v_phone)))
             ELSE d.name_key LIKE '%' || v_name || '%'
                  OR (v_city = '' AND d.place_key LIKE v_text || '%')
           END
       AND (v_city = '' OR d.place_key LIKE v_city || '%')
       AND (v_state = '' OR d.place_key LIKE '%,' || v_state)
       AND (NOT v_mobile OR private.person_has_mobile(d.person))
  ), shown AS (
    SELECT h.* FROM hits h
     ORDER BY h.name_key, h.place_key, h.person_key
     LIMIT 25 OFFSET (v_page - 1) * 25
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
             ORDER BY s.name_key, s.place_key, s.person_key)
        FROM shown s), '[]'::jsonb))
    INTO v_out;

  PERFORM private.people_directory_log(v_role, 'people_directory.search', jsonb_build_object(
    'by', CASE WHEN v_phone IS NULL THEN 'text' ELSE 'phone' END,
    'results', v_out -> 'total', 'page', v_page));
  RETURN v_out;
END;
$$;

-- 3. One person --------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.people_directory_person(
  p_name_key text, p_place_key text, p_person_key text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_role text := private.people_directory_role();
  v_out jsonb;
BEGIN
  IF v_role IS NULL THEN
    RAISE EXCEPTION 'People Directory access required' USING ERRCODE = '42501';
  END IF;
  SELECT jsonb_build_object(
           'person', d.person,
           'found_at', d.found_at,
           'verdicts', coalesce((
             SELECT jsonb_object_agg(v.digits, v.verdict)
               FROM public.lead_lookup_number_verdicts(ARRAY(
                 SELECT ph ->> 'digits' FROM jsonb_array_elements(d.person -> 'phones') ph)) v),
             '{}'::jsonb))
    INTO v_out
    FROM public.people_directory d
   WHERE d.name_key = p_name_key AND d.place_key = p_place_key AND d.person_key = p_person_key;
  IF v_out IS NOT NULL THEN
    PERFORM private.people_directory_log(v_role, 'people_directory.open', '{}'::jsonb);
  END IF;
  RETURN v_out;
END;
$$;

-- 4. Removal -----------------------------------------------------------------------
-- Only a hash of "name|number" is kept, to recognise the person if a later search
-- returns them again.
CREATE TABLE IF NOT EXISTS public.people_directory_removed (
  person_hash text PRIMARY KEY,
  removed_at timestamptz NOT NULL DEFAULT now(),
  removed_by uuid
);
COMMENT ON TABLE public.people_directory_removed IS
  'Hashes of people an admin removed from the People Directory, so they are not saved again. Server only.';
ALTER TABLE public.people_directory_removed ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.people_directory_removed FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.people_directory_removed TO service_role;

CREATE OR REPLACE FUNCTION private.person_hashes(p_name_key text, p_person jsonb)
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT coalesce(array_agg(encode(sha256(convert_to(
           p_name_key || '|' || (ph ->> 'digits'), 'UTF8')), 'hex')), '{}')
    FROM jsonb_array_elements(
      CASE WHEN jsonb_typeof(p_person -> 'phones') = 'array' THEN p_person -> 'phones'
           ELSE '[]'::jsonb END) ph
   WHERE ph ->> 'digits' IS NOT NULL;
$$;
REVOKE ALL ON FUNCTION private.person_hashes(text, jsonb) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION private.tg_people_directory_keep_removed()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.people_directory_removed r
              WHERE r.person_hash = ANY (private.person_hashes(NEW.name_key, NEW.person))) THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION private.tg_people_directory_keep_removed()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS people_directory_keep_removed ON public.people_directory;
CREATE TRIGGER people_directory_keep_removed
  BEFORE INSERT ON public.people_directory
  FOR EACH ROW EXECUTE FUNCTION private.tg_people_directory_keep_removed();

CREATE OR REPLACE FUNCTION public.people_directory_remove(
  p_name_key text, p_place_key text, p_person_key text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_person jsonb;
BEGIN
  IF private.people_directory_role() IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Only an admin can remove a person' USING ERRCODE = '42501';
  END IF;
  SELECT d.person INTO v_person FROM public.people_directory d
   WHERE d.name_key = p_name_key AND d.place_key = p_place_key AND d.person_key = p_person_key
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  INSERT INTO public.people_directory_removed (person_hash, removed_by)
  SELECT DISTINCT h, auth.uid() FROM unnest(private.person_hashes(p_name_key, v_person)) h
  ON CONFLICT (person_hash) DO NOTHING;
  -- The same person saved from another search or city goes too.
  DELETE FROM public.people_directory d
   WHERE d.name_key = p_name_key
     AND private.person_hashes(d.name_key, d.person)
         && private.person_hashes(p_name_key, v_person);
  -- Saved searches that hold them: a repeat of that search is simply done again.
  DELETE FROM public.people_book b
   WHERE b.people @> jsonb_build_array(jsonb_build_object(
     'name', v_person ->> 'name',
     'phones', jsonb_build_array(jsonb_build_object('digits', p_person_key))));
  PERFORM private.people_directory_log('admin', 'people_directory.remove', '{}'::jsonb);
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.people_directory_summary() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.people_directory_search(jsonb, integer) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.people_directory_person(text, text, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.people_directory_remove(text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.people_directory_summary() TO authenticated;
GRANT EXECUTE ON FUNCTION public.people_directory_search(jsonb, integer) TO authenticated;
GRANT EXECUTE ON FUNCTION public.people_directory_person(text, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.people_directory_remove(text, text, text) TO authenticated;

-- 5. Indexes -----------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_people_directory_person
  ON public.people_directory USING gin (person jsonb_path_ops);
DO $$
DECLARE
  v_schema text := (SELECT n.nspname FROM pg_extension x
                      JOIN pg_namespace n ON n.oid = x.extnamespace WHERE x.extname = 'pg_trgm');
BEGIN
  IF v_schema IS NOT NULL THEN
    EXECUTE format('CREATE INDEX IF NOT EXISTS idx_people_directory_name_trgm
      ON public.people_directory USING gin (name_key %I.gin_trgm_ops, place_key %I.gin_trgm_ops)',
      v_schema, v_schema);
  END IF;
END $$;
