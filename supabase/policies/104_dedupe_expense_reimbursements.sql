-- 104 — one-off cleanup: duplicate expense reimbursements
--
-- A double-click on "Approve all" in time-tracker.html could create two
-- pay_period_adjustments rows for the same staff_expenses row. The
-- expense's adjustment_id points at only ONE of them; the other is an
-- orphan copy. This removes orphan 'Expense: …' reimbursements that are an
-- exact copy (same staff, period, note, original amount) of a linked one.
-- Legit separate expenses are never touched — each keeps its own link.
--
-- Step 1 (preview): run the SELECT alone and check the rows.
-- Step 2: run the whole file.

SELECT a.id, a.user_id, a.period_start, a.note, a.original_amount, a.original_currency, a.amount
FROM public.pay_period_adjustments a
WHERE a.kind = 'reimbursement'
  AND a.note LIKE 'Expense:%'
  AND NOT EXISTS (SELECT 1 FROM public.staff_expenses e WHERE e.adjustment_id = a.id)
  AND EXISTS (
    SELECT 1 FROM public.pay_period_adjustments b
    JOIN public.staff_expenses e ON e.adjustment_id = b.id
    WHERE b.id <> a.id AND b.user_id = a.user_id AND b.period_start = a.period_start
      AND b.note = a.note AND b.original_amount IS NOT DISTINCT FROM a.original_amount)
ORDER BY a.user_id, a.note;

BEGIN;
DELETE FROM public.pay_period_adjustments a
WHERE a.kind = 'reimbursement'
  AND a.note LIKE 'Expense:%'
  AND NOT EXISTS (SELECT 1 FROM public.staff_expenses e WHERE e.adjustment_id = a.id)
  AND EXISTS (
    SELECT 1 FROM public.pay_period_adjustments b
    JOIN public.staff_expenses e ON e.adjustment_id = b.id
    WHERE b.id <> a.id AND b.user_id = a.user_id AND b.period_start = a.period_start
      AND b.note = a.note AND b.original_amount IS NOT DISTINCT FROM a.original_amount);
COMMIT;
