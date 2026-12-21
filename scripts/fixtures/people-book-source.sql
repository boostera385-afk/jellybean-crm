-- Source rows for scripts/backfill-people-book.ts: finished automatic lookups
-- with the lead fields the search key is built from.
SELECT e.raw_lead_cache_id AS id,
       e.status,
       e.candidates,
       e.enriched_at,
       e.apify_run_id,
       r.data ->> 'Account Name' AS full_name,
       r.data ->> 'Poster City' AS poster_city,
       r.data ->> 'Sub Area / Neighborhood' AS neighborhood,
       r.data ->> 'Account Area' AS account_area
  FROM public.lead_enrichments e
  JOIN public.raw_lead_cache r ON r.id = e.raw_lead_cache_id
 WHERE e.status IN ('completed', 'not_found')
   AND e.enriched_at IS NOT NULL;
