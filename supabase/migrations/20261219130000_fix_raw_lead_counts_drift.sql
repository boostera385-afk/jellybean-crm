-- Fix the Raw Leads "New" badge drifting above the real number of New leads.
--
-- 1. raw_lead_cache_maintain_counts was declared `UPDATE OF category,
--    assigned_myself_at, assigned_to`. Postgres decides whether a column
--    trigger fires from the UPDATE statement's SET list, not from changes a
--    BEFORE trigger makes. tg_raw_lead_cache_set_aside switches category to
--    'set_aside' during an `UPDATE ... SET lead = 'yes'`, so the counter never
--    saw the move: New kept its +1 for every such lead. The update trigger now
--    fires on any UPDATE and compares the final OLD/NEW values instead.
--
-- 2. assigned_to is `ON DELETE SET NULL`. When a user is deleted their
--    self-assigned leads kept assigned_myself_at and were stranded: hidden
--    from New and owned by nobody. Clearing assigned_to now also clears
--    assigned_myself_at, and stranded leads go back to New.
--
-- 3. raw_lead_cache_counts is rebuilt once from the live rows.

-- 2. Release self-assignments whose owner is gone.
CREATE OR REPLACE FUNCTION public.tg_raw_lead_cache_clear_orphan_assignment()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $function$
BEGIN
  IF NEW.assigned_to IS NULL AND NEW.assigned_myself_at IS NOT NULL THEN
    NEW.assigned_myself_at := NULL;
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS raw_lead_cache_clear_orphan_assignment ON public.raw_lead_cache;
CREATE TRIGGER raw_lead_cache_clear_orphan_assignment
  BEFORE INSERT OR UPDATE OF assigned_to ON public.raw_lead_cache
  FOR EACH ROW
  WHEN (NEW.assigned_to IS NULL AND NEW.assigned_myself_at IS NOT NULL)
  EXECUTE FUNCTION public.tg_raw_lead_cache_clear_orphan_assignment();

-- 1. Count every real change, whichever trigger made it.
DROP TRIGGER IF EXISTS raw_lead_cache_maintain_counts ON public.raw_lead_cache;
DROP TRIGGER IF EXISTS raw_lead_cache_maintain_counts_update ON public.raw_lead_cache;

CREATE TRIGGER raw_lead_cache_maintain_counts
  AFTER INSERT OR DELETE ON public.raw_lead_cache
  FOR EACH ROW
  EXECUTE FUNCTION public.tg_raw_lead_cache_counts();

CREATE TRIGGER raw_lead_cache_maintain_counts_update
  AFTER UPDATE ON public.raw_lead_cache
  FOR EACH ROW
  WHEN (
    OLD.category IS DISTINCT FROM NEW.category
    OR OLD.assigned_myself_at IS DISTINCT FROM NEW.assigned_myself_at
    OR OLD.assigned_to IS DISTINCT FROM NEW.assigned_to
  )
  EXECUTE FUNCTION public.tg_raw_lead_cache_counts();

-- Lock the table for the rest of this transaction so no write lands between
-- the cleanup, the recount and the swap.
LOCK TABLE public.raw_lead_cache IN SHARE ROW EXCLUSIVE MODE;

-- 2b. Return already-stranded leads to New. Runs after the new count
-- triggers exist, but the counts are rebuilt below anyway.
UPDATE public.raw_lead_cache
SET assigned_myself_at = NULL
WHERE assigned_to IS NULL
  AND assigned_myself_at IS NOT NULL;

-- 3. Rebuild the running totals from the real rows.
DELETE FROM public.raw_lead_cache_counts;

INSERT INTO public.raw_lead_cache_counts (category_key, assigned_to, total)
SELECT
  public.raw_lead_count_key(category, assigned_myself_at) AS category_key,
  CASE
    WHEN public.raw_lead_count_key(category, assigned_myself_at) = 'assigned_myself'
      THEN COALESCE(assigned_to, '00000000-0000-0000-0000-000000000000'::uuid)
    ELSE '00000000-0000-0000-0000-000000000000'::uuid
  END AS assigned_to,
  count(*) AS total
FROM public.raw_lead_cache
WHERE public.raw_lead_count_key(category, assigned_myself_at) IS NOT NULL
GROUP BY 1, 2;
