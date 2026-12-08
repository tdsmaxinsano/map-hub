-- ════════════════════════════════════════════════════════════════════
-- 106 · Private-pay continuation packets (contracts.html 🩺 card)
--
-- A Medicare patient whose PT goals are met can continue visits on a
-- private-pay basis only with a signed ABN (CMS-R-131, Option 2). The
-- 🩺 card generates the packet (PT non-skilled determination, ABN,
-- private-pay agreement, physician letter); once signed, the office
-- scans it and uploads it here. Keep for 5 years after care ends
-- (CMS Claims Processing Manual 100-04, Ch. 30).
--
-- One row per signed packet; the file lives in the PRIVATE
-- private-pay-packets bucket as <row id>.<ext> (no PHI in the path).
-- Contains PHI → admin-only RLS on both the table and the bucket.
-- Idempotent — safe to re-run.
-- ════════════════════════════════════════════════════════════════════
BEGIN;

CREATE TABLE IF NOT EXISTS public.private_pay_packet_files (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_name    TEXT NOT NULL,
  physician_name  TEXT,
  pt_name         TEXT,
  packet_date     DATE,                   -- date the ABN / packet was signed
  file_path       TEXT,                   -- private-pay-packets bucket object
  notes           TEXT,
  uploaded_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by      UUID
);

ALTER TABLE public.private_pay_packet_files ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "pppacket_admin_all" ON public.private_pay_packet_files;
CREATE POLICY "pppacket_admin_all" ON public.private_pay_packet_files
  FOR ALL TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_roles
                 WHERE user_id = auth.uid() AND role = 'admin'))
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_roles
                      WHERE user_id = auth.uid() AND role = 'admin'));

-- ── Private bucket for the scanned / signed packets ─────────────────
INSERT INTO storage.buckets (id, name, public)
VALUES ('private-pay-packets', 'private-pay-packets', false)
ON CONFLICT (id) DO NOTHING;

DROP POLICY IF EXISTS "pppacket_bucket_admin_all" ON storage.objects;
CREATE POLICY "pppacket_bucket_admin_all" ON storage.objects
  FOR ALL TO authenticated
  USING (bucket_id = 'private-pay-packets'
         AND EXISTS (SELECT 1 FROM public.user_roles
                     WHERE user_id = auth.uid() AND role = 'admin'))
  WITH CHECK (bucket_id = 'private-pay-packets'
              AND EXISTS (SELECT 1 FROM public.user_roles
                          WHERE user_id = auth.uid() AND role = 'admin'));

NOTIFY pgrst, 'reload schema';

COMMIT;
