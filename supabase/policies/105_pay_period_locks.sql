-- 105 — Paid & closed pay periods (hard lock, admins included)
-- =========================================================================
-- Migration 65 locks an APPROVED period for the employee only; admins can
-- still change anything. Once a payroll has been sent, an accidental edit
-- or 🗑 delete (hours, shifts, adjustments, reimbursements, approvals) would
-- silently change a period that's already paid.
--
-- pay_period_locks: one row per closed period (period_start = the client's
-- period.start.toISOString().slice(0,10); 14-day periods). While a row
-- exists, triggers refuse every INSERT / UPDATE / DELETE that touches that
-- period in:
--   * time_entries            (by the UTC day of clock_in, old and new)
--   * pay_period_adjustments  (by period_start, old and new)
--   * pay_period_submissions  (by period_start — approve / send back)
-- for EVERYONE, admins included. Only exception: clocking OUT of a shift
-- that was left open (clock_out NULL → set, nothing else changed), so a
-- forgotten clock-in can still be closed.
-- Unlock = an admin deletes the lock row (🔓 Unlock in Pay Period).
--
-- Idempotent — safe to re-run.

BEGIN;

CREATE TABLE IF NOT EXISTS public.pay_period_locks (
  period_start DATE PRIMARY KEY,
  locked_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_by    UUID,
  note         TEXT
);

ALTER TABLE public.pay_period_locks ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "ppl_select" ON public.pay_period_locks;
CREATE POLICY "ppl_select" ON public.pay_period_locks
  FOR SELECT TO authenticated USING (true);

DROP POLICY IF EXISTS "ppl_admin_write" ON public.pay_period_locks;
CREATE POLICY "ppl_admin_write" ON public.pay_period_locks
  FOR ALL TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_roles WHERE user_id = auth.uid() AND role = 'admin'))
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_roles WHERE user_id = auth.uid() AND role = 'admin'));

-- Is the 14-day period containing `d` locked?
CREATE OR REPLACE FUNCTION public.pay_period_is_locked(d DATE)
RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT d IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.pay_period_locks l
    WHERE l.period_start <= d AND d < l.period_start + 14);
$$;

-- ── time_entries ─────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.enforce_pay_period_lock_entries()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  -- Closing a shift that was left open is always allowed.
  IF TG_OP = 'UPDATE' AND OLD.clock_out IS NULL AND NEW.clock_out IS NOT NULL
     AND NEW.clock_in = OLD.clock_in AND NEW.user_id = OLD.user_id THEN
    RETURN NEW;
  END IF;
  IF TG_OP IN ('UPDATE', 'DELETE') AND public.pay_period_is_locked((OLD.clock_in AT TIME ZONE 'UTC')::date) THEN
    RAISE EXCEPTION 'This pay period is paid and locked — unlock it in Pay Period (🔓) before changing it.';
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') AND public.pay_period_is_locked((NEW.clock_in AT TIME ZONE 'UTC')::date) THEN
    RAISE EXCEPTION 'This pay period is paid and locked — unlock it in Pay Period (🔓) before changing it.';
  END IF;
  RETURN COALESCE(NEW, OLD);
END $$;

DROP TRIGGER IF EXISTS trg_pay_period_lock_entries ON public.time_entries;
CREATE TRIGGER trg_pay_period_lock_entries
  BEFORE INSERT OR UPDATE OR DELETE ON public.time_entries
  FOR EACH ROW EXECUTE FUNCTION public.enforce_pay_period_lock_entries();

-- ── pay_period_adjustments + pay_period_submissions (period_start) ──
CREATE OR REPLACE FUNCTION public.enforce_pay_period_lock_by_start()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') AND public.pay_period_is_locked(OLD.period_start) THEN
    RAISE EXCEPTION 'This pay period is paid and locked — unlock it in Pay Period (🔓) before changing it.';
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') AND public.pay_period_is_locked(NEW.period_start) THEN
    RAISE EXCEPTION 'This pay period is paid and locked — unlock it in Pay Period (🔓) before changing it.';
  END IF;
  RETURN COALESCE(NEW, OLD);
END $$;

DROP TRIGGER IF EXISTS trg_pay_period_lock_adjustments ON public.pay_period_adjustments;
CREATE TRIGGER trg_pay_period_lock_adjustments
  BEFORE INSERT OR UPDATE OR DELETE ON public.pay_period_adjustments
  FOR EACH ROW EXECUTE FUNCTION public.enforce_pay_period_lock_by_start();

DROP TRIGGER IF EXISTS trg_pay_period_lock_submissions ON public.pay_period_submissions;
CREATE TRIGGER trg_pay_period_lock_submissions
  BEFORE INSERT OR UPDATE OR DELETE ON public.pay_period_submissions
  FOR EACH ROW EXECUTE FUNCTION public.enforce_pay_period_lock_by_start();

COMMIT;

NOTIFY pgrst, 'reload schema';
