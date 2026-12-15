-- Applied to the live database on 9 Sep 2026 from the SQL Editor and recorded
-- in the migration history then, but never committed. Added on 15 Dec 2026 so
-- the repo matches the database. The export view runs with the caller's
-- permissions, so row-level security applies to it.
ALTER VIEW public.processed_leads_export SET (security_invoker = on);
