-- Cache for the veriphone-check Edge Function: one row per number, so each
-- number uses one Veriphone credit, and the row count per month is how the
-- function stays inside the free plan's monthly limit.
-- Only the service role reads or writes it; the browser never sees the table.

CREATE TABLE IF NOT EXISTS public.phone_line_checks (
  digits text PRIMARY KEY CHECK (digits ~ '^[2-9][0-9]{2}[2-9][0-9]{6}$'),
  phone_valid boolean NOT NULL,
  phone_type text,
  carrier text,
  phone_region text,
  checked_at timestamptz NOT NULL DEFAULT now(),
  checked_by uuid REFERENCES auth.users (id) ON DELETE SET NULL
);

COMMENT ON TABLE public.phone_line_checks IS
  'Veriphone line type and carrier per US number, written by the veriphone-check Edge Function. Not proof that a phone is in service.';

CREATE INDEX IF NOT EXISTS idx_phone_line_checks_checked_at
  ON public.phone_line_checks (checked_at);

ALTER TABLE public.phone_line_checks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.phone_line_checks FROM PUBLIC, anon, authenticated;
