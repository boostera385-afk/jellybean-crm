-- Duplicates, part 2. See docs/duplicate-handling.md.
--
--   1. One CS lead per raw lead, for leads forwarded from now on.
--   2. An index to find earlier posts by the same person quickly.
--   3. raw_lead_earlier_posts(): "Posted before" on the Raw Leads page.
--
-- No existing row is changed or deleted.

SELECT set_config('statement_timeout', '10min', true);

-- 1. A double click, or two people at once, used to create two CS leads.
-- 265 older raw leads already have more than one, so the rule starts now. A CS
-- lead that is deleted frees its raw lead again.
DO $$
BEGIN
  EXECUTE format(
    'CREATE UNIQUE INDEX IF NOT EXISTS uq_qualified_leads_one_per_raw_lead
       ON public.qualified_leads (raw_lead_cache_id)
       WHERE raw_lead_cache_id IS NOT NULL AND created_at >= %L::timestamptz',
    now());
END;
$$;

-- 2. Used by the repost check in the Nextdoor webhook and by the function below.
CREATE INDEX IF NOT EXISTS idx_rlc_account_name_created
  ON public.raw_lead_cache ((data ->> 'Account Name'), created_at DESC);

-- 3. Earlier posts by what may be the same person: same name and area, 90 days.
-- It only informs. SECURITY DEFINER because row rules would keep the name index
-- from being used; the role check and the row rules are repeated here.
CREATE OR REPLACE FUNCTION public.raw_lead_earlier_posts(p_ids uuid[])
RETURNS TABLE (
  raw_id uuid,
  earlier_posts integer,
  last_posted_at timestamptz,
  last_category text,
  last_claimed boolean,
  last_text text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_sees_all boolean;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.user_roles u
    WHERE u.user_id = v_uid
      AND u.role::text IN ('admin', 'sub_admin', 'scraping', 'maturing', 'acc_handler')
  ) THEN
    RAISE EXCEPTION 'Forbidden' USING ERRCODE = '42501';
  END IF;
  v_sees_all := EXISTS (
    SELECT 1 FROM public.user_roles u
    WHERE u.user_id = v_uid AND u.role::text IN ('admin', 'sub_admin', 'scraping')
  );

  RETURN QUERY
  SELECT c.id, e.posts::integer, l.created_at, l.category,
         l.assigned_myself_at IS NOT NULL,
         -- The text only when this person may open that lead.
         CASE WHEN v_sees_all OR l.assigned_to IS NULL OR l.assigned_to = v_uid
              THEN left(l.data ->> 'Post Text', 300) END
  FROM public.raw_lead_cache c
  CROSS JOIN LATERAL (
    SELECT count(DISTINCT coalesce(o.canonical_post_id, o.id::text)) AS posts,
           (array_agg(o.id ORDER BY o.created_at DESC, o.id))[1] AS last_id
    FROM public.raw_lead_cache o
    WHERE o.data ->> 'Account Name' = c.data ->> 'Account Name'
      AND o.created_at < c.created_at
      AND o.created_at > c.created_at - interval '90 days'
      AND o.id <> c.id
      AND o.duplicate_detected IS NOT TRUE
      AND (c.canonical_post_id IS NULL
           OR o.canonical_post_id IS DISTINCT FROM c.canonical_post_id)
      AND lower(btrim(o.data ->> 'Sub Area / Neighborhood'))
          = lower(btrim(c.data ->> 'Sub Area / Neighborhood'))
  ) e
  JOIN public.raw_lead_cache l ON l.id = e.last_id
  WHERE c.id = ANY (p_ids[1:200])
    AND (v_sees_all OR c.assigned_to IS NULL OR c.assigned_to = v_uid)
    AND btrim(coalesce(c.data ->> 'Account Name', '')) <> ''
    AND btrim(coalesce(c.data ->> 'Sub Area / Neighborhood', '')) <> '';
END;
$$;

REVOKE ALL ON FUNCTION public.raw_lead_earlier_posts(uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.raw_lead_earlier_posts(uuid[]) TO authenticated;
