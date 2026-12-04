-- The Nextdoor webhook now saves the author's profile link on each new lead
-- (data->>'Profile Link') and reuses a phone already saved on an earlier lead
-- from the same profile. This partial index keeps that lookup to the ~40k
-- rows that have a phone, so each webhook batch stays a quick index probe.
CREATE INDEX IF NOT EXISTS idx_rlc_profile_link_with_phone
  ON public.raw_lead_cache ((data->>'Profile Link'))
  WHERE phone IS NOT NULL;
