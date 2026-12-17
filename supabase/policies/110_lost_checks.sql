-- ════════════════════════════════════════════════════════════════════
-- 110 · Lost Check Monitor (Finance → Payroll → 🚫 Lost checks)
--
-- When a payee loses a check and we replace it (new check or Zelle), the
-- original is logged here. The edge function `lost-check-monitor` looks
-- each one up in QuickBooks Online (read-only, same connection as
-- migration 108): if the original check shows as Cleared / Reconciled
-- — i.e. someone matched it to a bank-feed item, meaning it was cashed —
-- the row flips to 🚨 alert. A same-amount bank item mentioning the check
-- number is flagged ⚠ possible.
--
-- qb_status: unchecked | uncleared | cleared | possible | not_found | error
-- status:    watching | alert | resolved
--
-- RLS: admin-only. Idempotent.
-- ════════════════════════════════════════════════════════════════════
BEGIN;

CREATE TABLE IF NOT EXISTS public.lost_checks (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  check_number       TEXT NOT NULL,
  payee              TEXT NOT NULL,
  amount             NUMERIC(12,2) NOT NULL,
  issue_date         DATE NOT NULL,
  reported_lost_on   DATE NOT NULL DEFAULT CURRENT_DATE,
  replacement_method TEXT NOT NULL DEFAULT 'none'
                     CHECK (replacement_method IN ('none', 'check', 'zelle', 'ach', 'other')),
  replacement_ref    TEXT,
  stop_placed        BOOLEAN NOT NULL DEFAULT false,
  stop_placed_on     DATE,
  notes              TEXT,
  status             TEXT NOT NULL DEFAULT 'watching'
                     CHECK (status IN ('watching', 'alert', 'resolved')),
  qb_status          TEXT NOT NULL DEFAULT 'unchecked',
  qb_detail          JSONB,
  last_checked_at    TIMESTAMPTZ,
  alerted_at         TIMESTAMPTZ,
  resolved_at        TIMESTAMPTZ,
  created_by         UUID DEFAULT auth.uid(),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS lost_checks_status_idx ON public.lost_checks (status);

ALTER TABLE public.lost_checks ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "lost_checks_admin_all" ON public.lost_checks;
CREATE POLICY "lost_checks_admin_all" ON public.lost_checks
  FOR ALL TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_roles ur
                 WHERE ur.user_id = auth.uid() AND ur.role = 'admin'))
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_roles ur
                      WHERE ur.user_id = auth.uid() AND ur.role = 'admin'));

COMMIT;
