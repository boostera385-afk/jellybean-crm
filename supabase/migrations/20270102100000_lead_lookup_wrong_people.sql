-- Automatic lookup: tell admins when the search returns the wrong people.
--
-- Since 23 Dec 2026 the lookup service often answers with complete strangers: on
-- 30 Dec 97% of the best people had neither the lead's first nor last name. Those
-- answers still cost money, and nobody was told. lead_lookup_health now counts them.

CREATE OR REPLACE FUNCTION public.lead_lookup_health()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_out jsonb;
BEGIN
  IF auth.uid() IS NULL
     OR NOT (public.current_user_has_role_text('admin')
             OR public.current_user_has_role_text('sub_admin')
             OR public.current_user_has_role_text('maturing')) THEN
    RAISE EXCEPTION 'Lead lookup access required' USING ERRCODE = '42501';
  END IF;

  SELECT jsonb_build_object(
    'checked_at', now(),
    'finished_last_hour', (
      SELECT count(*) FROM public.lead_enrichments
       WHERE status IN ('completed', 'not_found', 'failed')
         AND updated_at > now() - interval '1 hour'),
    'failed_last_hour', (
      SELECT count(*) FROM public.lead_enrichments
       WHERE status = 'failed' AND updated_at > now() - interval '1 hour'
         AND last_error IS DISTINCT FROM 'People found, but no phone numbers came back'),
    -- Searches that found people, and how many of them gave no phone at all.
    'found_last_hour', (
      SELECT count(*) FROM public.lead_enrichments
       WHERE source = 'apify' AND updated_at > now() - interval '1 hour'
         AND (status = 'completed'
              OR last_error = 'People found, but no phone numbers came back')),
    'no_phone_last_hour', (
      SELECT count(*) FROM public.lead_enrichments
       WHERE source = 'apify' AND updated_at > now() - interval '1 hour'
         AND ((status = 'completed' AND phones = '[]'::jsonb)
              OR last_error = 'People found, but no phone numbers came back')),
    -- Searches that found people in 24 hours, and those where the best person has
    -- neither the lead's first nor last name: the search site answered wrongly.
    'found_24h', (
      SELECT count(*) FROM public.lead_enrichments
       WHERE source = 'apify' AND status = 'completed' AND smart_checked_at IS NOT NULL
         AND enriched_at > now() - interval '24 hours'),
    'strangers_24h', (
      SELECT count(*) FROM public.lead_enrichments
       WHERE source = 'apify' AND status = 'completed' AND smart_checked_at IS NOT NULL
         AND enriched_at > now() - interval '24 hours'
         AND best_reasons::text !~ '(first|last) name'),
    'refused_at', (
      SELECT value ->> 'refusedAt' FROM public.shared_state
       WHERE key = 'lead_lookup_account'),
    'active_runs', (
      SELECT count(DISTINCT apify_run_id) FROM public.lead_enrichments
       WHERE status = 'processing' AND claimed_at >= now() - interval '15 minutes'),
    'waiting', (
      SELECT count(*) FROM public.lead_enrichments
       WHERE status = 'pending' OR (status = 'failed' AND retry_count < 3)),
    'oldest_waiting_at', (
      SELECT min(created_at) FROM public.lead_enrichments
       WHERE status = 'pending' OR (status = 'failed' AND retry_count < 3)),
    'last_result_at', (
      SELECT max(enriched_at) FROM public.lead_enrichments),
    'from_book_24h', (
      SELECT count(*) FROM public.lead_enrichments
       WHERE source = 'people_book' AND enriched_at > now() - interval '24 hours'),
    'active_checks_24h', (
      SELECT count(*) FROM public.phone_active_checks
       WHERE checked_at > now() - interval '24 hours'),
    'check_errors_24h', (
      SELECT coalesce(jsonb_object_agg(err, n), '{}'::jsonb)
        FROM (SELECT line_check ->> 'check_error' AS err, count(*) AS n
                FROM public.lead_enrichments
               WHERE smart_checked_at > now() - interval '24 hours'
                 AND coalesce(line_check ->> 'check_error', '') <> ''
               GROUP BY 1) x),
    'auto_enabled', coalesce((
      SELECT (value ->> 'autoEnabled')::boolean FROM public.shared_state
       WHERE key = 'lead_enrichment_settings'), true)
  ) INTO v_out;
  RETURN v_out;
END;
$$;
