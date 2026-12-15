-- ════════════════════════════════════════════════════════════════════
-- 109 · Collections — invoices put ⏸ On hold (Finance → Billing → 💰)
--
-- An invoice on hold stays in QuickBooks untouched but is set aside in
-- the portal: left out of the agency's open total + aging boxes, the
-- ✉ reminder drafts and the 🤖 assistant. It still shows (greyed) in
-- the agency's invoice list with ▶ Release to put it back.
--
-- Keyed by qb_open_invoices.qb_key ('Invoice:<QB Id>') so a sync never
-- undoes a hold. When the invoice is paid / written off in QB it drops
-- out of qb_open_invoices and the hold row is simply unused.
--
-- RLS: admin-only (same as migration 108). Idempotent.
-- ════════════════════════════════════════════════════════════════════
BEGIN;

CREATE TABLE IF NOT EXISTS public.collections_holds (
  qb_key          TEXT PRIMARY KEY,
  customer_qb_id  TEXT NOT NULL,
  doc_number      TEXT,
  reason          TEXT,
  created_by      UUID DEFAULT auth.uid(),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.collections_holds ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "collections_holds_admin_all" ON public.collections_holds;
CREATE POLICY "collections_holds_admin_all" ON public.collections_holds
  FOR ALL TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_roles ur
                 WHERE ur.user_id = auth.uid() AND ur.role = 'admin'))
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_roles ur
                      WHERE ur.user_id = auth.uid() AND ur.role = 'admin'));

COMMIT;
