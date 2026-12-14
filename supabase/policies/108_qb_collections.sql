-- ════════════════════════════════════════════════════════════════════
-- 108 · QuickBooks Online → Collections (Finance → Billing)
--
-- Read-only link to QuickBooks Online. The edge functions
--   qb-oauth             — Connect / Disconnect (Intuit OAuth 2.0)
--   qb-sync-collections  — pulls open invoices + unapplied credits
-- write these tables with the service role. The browser never sees
-- the QB tokens.
--
--   qb_connection       one row (id = 1): realm + tokens. NO client
--                       access at all (RLS on, no policies).
--   qb_oauth_state      short-lived CSRF nonces for Connect. No client
--                       access.
--   qb_connection_status  security-definer function: connected?,
--                       last sync, last error — admins only.
--   qb_open_invoices    every open A/R transaction (Invoice balance > 0,
--                       unapplied Payment / CreditMemo). Replaced on
--                       every sync. Admin read.
--   qb_customer_map     QB customer → is it a home health agency?
--                       Auto-filled by the sync (name match against
--                       home_health_agencies); admin can override.
--   collections_notes   the collections log (notes, promised dates,
--                       follow-ups). Admin read/write.
--
-- Collections in the portal = home health agencies only. Payers
-- (Medicare, commercial insurers), individual patients, staff
-- deposits and journal entries stay in QB but are excluded from the
-- Collections card and from anything sent to the AI assistant.
--
-- Idempotent — safe to re-run.
-- ════════════════════════════════════════════════════════════════════
BEGIN;

-- ── Tokens (service role only) ──────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.qb_connection (
  id               INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  realm_id         TEXT NOT NULL,
  company_name     TEXT,
  refresh_token    TEXT NOT NULL,
  access_token     TEXT,
  access_expires_at  TIMESTAMPTZ,
  refresh_expires_at TIMESTAMPTZ,
  connected_by     UUID,
  connected_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_sync_at     TIMESTAMPTZ,
  last_sync_error  TEXT,
  last_sync_summary JSONB
);
ALTER TABLE public.qb_connection ENABLE ROW LEVEL SECURITY;
-- (no policies on purpose: only the service role can read/write)

CREATE TABLE IF NOT EXISTS public.qb_oauth_state (
  state       TEXT PRIMARY KEY,
  user_id     UUID NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.qb_oauth_state ENABLE ROW LEVEL SECURITY;

-- ── Status for the UI (admins) ──────────────────────────────────────
CREATE OR REPLACE FUNCTION public.qb_connection_status()
RETURNS TABLE (
  connected          BOOLEAN,
  company_name       TEXT,
  connected_at       TIMESTAMPTZ,
  refresh_expires_at TIMESTAMPTZ,
  last_sync_at       TIMESTAMPTZ,
  last_sync_error    TEXT,
  last_sync_summary  JSONB
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT c.id IS NOT NULL, c.company_name, c.connected_at, c.refresh_expires_at,
         c.last_sync_at, c.last_sync_error, c.last_sync_summary
  FROM (SELECT 1) one
  LEFT JOIN public.qb_connection c ON c.id = 1
  WHERE EXISTS (SELECT 1 FROM public.user_roles ur
                WHERE ur.user_id = auth.uid() AND ur.role = 'admin');
$$;
REVOKE ALL ON FUNCTION public.qb_connection_status() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.qb_connection_status() TO authenticated;

-- ── Open A/R (replaced each sync) ───────────────────────────────────
CREATE TABLE IF NOT EXISTS public.qb_open_invoices (
  qb_key          TEXT PRIMARY KEY,          -- '<type>:<QB Id>'
  txn_type        TEXT NOT NULL,             -- Invoice | Payment | CreditMemo
  qb_id           TEXT NOT NULL,
  doc_number      TEXT,
  customer_qb_id  TEXT NOT NULL,
  customer_name   TEXT NOT NULL,
  txn_date        DATE,
  due_date        DATE,
  amount          NUMERIC(12,2) NOT NULL DEFAULT 0,  -- credits negative
  open_balance    NUMERIC(12,2) NOT NULL DEFAULT 0,  -- credits negative
  synced_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS qb_open_invoices_customer_idx ON public.qb_open_invoices (customer_qb_id);
ALTER TABLE public.qb_open_invoices ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "qb_open_invoices_admin_read" ON public.qb_open_invoices;
CREATE POLICY "qb_open_invoices_admin_read" ON public.qb_open_invoices
  FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_roles ur
                 WHERE ur.user_id = auth.uid() AND ur.role = 'admin'));

-- ── Which QB customers are home health agencies ─────────────────────
CREATE TABLE IF NOT EXISTS public.qb_customer_map (
  customer_qb_id   TEXT PRIMARY KEY,
  customer_name    TEXT NOT NULL,
  bill_email       TEXT,
  agency_name      TEXT,                     -- home_health_agencies.name it matched (text, no FK: agencies can be renamed / merged)
  is_agency        BOOLEAN,                  -- NULL = not decided yet
  manual_override  BOOLEAN NOT NULL DEFAULT false,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.qb_customer_map ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "qb_customer_map_admin_all" ON public.qb_customer_map;
CREATE POLICY "qb_customer_map_admin_all" ON public.qb_customer_map
  FOR ALL TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_roles ur
                 WHERE ur.user_id = auth.uid() AND ur.role = 'admin'))
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_roles ur
                      WHERE ur.user_id = auth.uid() AND ur.role = 'admin'));

-- ── Collections log ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.collections_notes (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_qb_id  TEXT NOT NULL,
  doc_number      TEXT,
  note            TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'open'
                  CHECK (status IN ('open', 'promised', 'disputed', 'paid', 'write_off')),
  follow_up_on    DATE,
  created_by      UUID DEFAULT auth.uid(),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS collections_notes_customer_idx
  ON public.collections_notes (customer_qb_id, created_at DESC);
ALTER TABLE public.collections_notes ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "collections_notes_admin_all" ON public.collections_notes;
CREATE POLICY "collections_notes_admin_all" ON public.collections_notes
  FOR ALL TO authenticated
  USING (EXISTS (SELECT 1 FROM public.user_roles ur
                 WHERE ur.user_id = auth.uid() AND ur.role = 'admin'))
  WITH CHECK (EXISTS (SELECT 1 FROM public.user_roles ur
                      WHERE ur.user_id = auth.uid() AND ur.role = 'admin'));

COMMIT;
