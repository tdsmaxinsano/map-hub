// qb-sync-collections — pulls open A/R from QuickBooks Online into
// public.qb_open_invoices and classifies customers in qb_customer_map
// (migration 108). Read-only on the QB side.
//
// Callers:
//   • Finance → Billing → 💰 Collections "🔄 Sync now" (signed-in admin)
//   • nightly pg_cron job, sending header x-cron-secret = QB_CRON_SECRET
//
// What counts as open A/R:
//   Invoice      Balance > 0                    → open_balance = Balance
//   Payment      UnappliedAmt > 0               → open_balance = -UnappliedAmt
//   CreditMemo   RemainingCredit > 0            → open_balance = -RemainingCredit
// (Bank deposits / journal entries against customers are not pulled —
//  they are never agencies; the reconcile line shows QB's own A/R total.)
//
// Agency classification (never overrides an admin's manual choice):
//   name matches home_health_agencies  → agency
//   payer / insurer / "Last, First"    → not an agency
//   "home health" / "home care" / "healthcare" wording → agency
//   otherwise                          → undecided (admin picks in the UI)
//
// Deploy: supabase functions deploy qb-sync-collections --project-ref jpemlcuxjvynlbeygukb

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient, SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

// ── QuickBooks / auth helpers (inlined so this file deploys on its own
//    from the Supabase dashboard editor — keep the copies in
//    qb-oauth / qb-sync-collections / collections-ai identical) ──
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}

const QB_SCOPE = "com.intuit.quickbooks.accounting";
const QB_AUTHORIZE_URL = "https://appcenter.intuit.com/connect/oauth2";
const QB_TOKEN_URL = "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer";
const QB_REVOKE_URL = "https://developer.api.intuit.com/v2/oauth2/tokens/revoke";
const MINOR_VERSION = "75";

function qbConfig() {
  const clientId = Deno.env.get("QB_CLIENT_ID") ?? "";
  const clientSecret = Deno.env.get("QB_CLIENT_SECRET") ?? "";
  const env = (Deno.env.get("QB_ENV") ?? "production").toLowerCase();
  const redirectUri = Deno.env.get("QB_REDIRECT_URI") ??
    "https://www.dependablecareportal.com/finance.html";
  const apiBase = env === "sandbox"
    ? "https://sandbox-quickbooks.api.intuit.com"
    : "https://quickbooks.api.intuit.com";
  return { clientId, clientSecret, env, redirectUri, apiBase };
}

function serviceClient(): SupabaseClient {
  const url = Deno.env.get("SUPABASE_URL") ?? "";
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  if (!url || !key) throw new Error("Server missing Supabase config");
  return createClient(url, key);
}

// Caller must be a signed-in ADMIN (verify_jwt alone only proves "some
// signed-in user"). Returns the user id, or a Response to send back.
async function requireAdmin(req: Request, admin: SupabaseClient): Promise<string | Response> {
  const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const { data: caller, error } = await admin.auth.getUser(jwt);
  if (error || !caller?.user) return json({ error: "Not signed in" }, 401);
  const { data: roleRow } = await admin
    .from("user_roles").select("role").eq("user_id", caller.user.id).maybeSingle();
  if (!roleRow || roleRow.role !== "admin") return json({ error: "Admins only" }, 403);
  return caller.user.id;
}

function basicAuth(): string {
  const { clientId, clientSecret } = qbConfig();
  return "Basic " + btoa(clientId + ":" + clientSecret);
}

interface TokenSet {
  access_token: string;
  refresh_token: string;
  expires_in: number;                    // seconds (≈3600)
  x_refresh_token_expires_in: number;    // seconds (≈100 days)
}

async function tokenRequest(params: Record<string, string>): Promise<TokenSet> {
  const res = await fetch(QB_TOKEN_URL, {
    method: "POST",
    headers: {
      "Authorization": basicAuth(),
      "Content-Type": "application/x-www-form-urlencoded",
      "Accept": "application/json",
    },
    body: new URLSearchParams(params).toString(),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.access_token) {
    throw new Error("Intuit token request failed (" + res.status + "): " +
      (data?.error_description || data?.error || "no access_token"));
  }
  return data as TokenSet;
}

function tokenRow(t: TokenSet) {
  const now = Date.now();
  return {
    access_token: t.access_token,
    refresh_token: t.refresh_token,
    access_expires_at: new Date(now + (t.expires_in - 120) * 1000).toISOString(),
    refresh_expires_at: new Date(now + t.x_refresh_token_expires_in * 1000).toISOString(),
  };
}

// Returns a valid access token + realm. Refreshes when needed and ALWAYS
// persists the rotated refresh token (Intuit rotates it; the old one stops
// working, and an unused one dies after 100 days).
async function getAccess(admin: SupabaseClient): Promise<{ token: string; realmId: string }> {
  const { data: conn, error } = await admin.from("qb_connection").select("*").eq("id", 1).maybeSingle();
  if (error) throw new Error("qb_connection read failed: " + error.message);
  if (!conn) throw new Error("QuickBooks is not connected");
  const fresh = conn.access_token && conn.access_expires_at &&
    new Date(conn.access_expires_at).getTime() > Date.now();
  if (fresh) return { token: conn.access_token, realmId: conn.realm_id };
  const t = await tokenRequest({ grant_type: "refresh_token", refresh_token: conn.refresh_token });
  const { error: upErr } = await admin.from("qb_connection").update(tokenRow(t)).eq("id", 1);
  if (upErr) throw new Error("Could not save the refreshed QB token: " + upErr.message);
  return { token: t.access_token, realmId: conn.realm_id };
}

async function qbGet(token: string, realmId: string, path: string, params: Record<string, string> = {}) {
  const { apiBase } = qbConfig();
  const qs = new URLSearchParams({ ...params, minorversion: MINOR_VERSION }).toString();
  const res = await fetch(`${apiBase}/v3/company/${encodeURIComponent(realmId)}/${path}?${qs}`, {
    headers: { "Authorization": "Bearer " + token, "Accept": "application/json" },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const fault = data?.Fault?.Error?.[0];
    throw new Error("QuickBooks API " + res.status + ": " +
      (fault ? (fault.Message + (fault.Detail ? " — " + fault.Detail : "")) : res.statusText));
  }
  return data;
}

// Runs a QBO query, paging 1000 at a time.
async function qbQueryAll(token: string, realmId: string, entity: string, where = ""): Promise<any[]> {
  const out: any[] = [];
  for (let start = 1; ; start += 1000) {
    const q = `SELECT * FROM ${entity}${where ? " WHERE " + where : ""} STARTPOSITION ${start} MAXRESULTS 1000`;
    const data = await qbGet(token, realmId, "query", { query: q });
    const rows = data?.QueryResponse?.[entity] ?? [];
    out.push(...rows);
    if (rows.length < 1000) break;
  }
  return out;
}
// ── end helpers ──

const PAYER_RE = /\b(medicare|medicaid|aetna|bcbs|blue\s*cross|humana|emblem|united\s*health|unitedhealth|cigna|anthem|wellcare|molina|meridian|tricare|insurance|continental\s+life|world\s+life|various)\b/i;
const AGENCY_WORDS_RE = /\b(home\s*health|home\s*care|homecare|health\s*care|healthcare|health\s*services|nursing|rehab|hospice|care\s+inc)\b/i;
const PERSON_RE = /^[A-Za-z'’-]+,\s*[A-Za-z'’ .-]+$/;   // "Lastname, First"
const CORP_SUFFIX_RE = /\b(inc|llc|ltd|corp|co|pc|pllc)\.?$/i;  // "Acme, Inc." is not a person

function normName(s: string): string {
  return String(s || "")
    .toLowerCase()
    .replace(/["“”]/g, "")
    .replace(/\bdba\b.*$/, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\b(inc|incorporated|llc|ltd|limited|corp|corporation|co|company|pc|p c|pllc|the|of)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

async function queryWithFallback(token: string, realmId: string, entity: string, where: string,
                                 keep: (r: any) => boolean): Promise<any[]> {
  try {
    return (await qbQueryAll(token, realmId, entity, where)).filter(keep);
  } catch (_) {
    // some fields are not filterable on every QBO edition — fall back to a full pull
    return (await qbQueryAll(token, realmId, entity)).filter(keep);
  }
}

// Grand total from QB's own Aged Receivables report (for the reconcile line).
function reportGrandTotal(rep: any): number | null {
  const rows = rep?.Rows?.Row;
  if (!Array.isArray(rows)) return null;
  for (let i = rows.length - 1; i >= 0; i--) {
    const cols = rows[i]?.Summary?.ColData;
    if (Array.isArray(cols) && cols.length) {
      const v = Number(cols[cols.length - 1]?.value);
      if (Number.isFinite(v)) return Math.round(v * 100) / 100;
    }
  }
  return null;
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const admin = serviceClient();
  try {
    // ── who may run this ──
    const cronSecret = Deno.env.get("QB_CRON_SECRET") ?? "";
    const isCron = !!cronSecret && req.headers.get("x-cron-secret") === cronSecret;
    if (!isCron) {
      const who = await requireAdmin(req, admin);
      if (who instanceof Response) return who;
    }

    const { token, realmId } = await getAccess(admin);

    // ── pull ──
    const [invoices, payments, credits, customers] = await Promise.all([
      queryWithFallback(token, realmId, "Invoice", "Balance > '0'", r => num(r.Balance) > 0),
      queryWithFallback(token, realmId, "Payment", "UnappliedAmt > '0'", r => num(r.UnappliedAmt) > 0),
      queryWithFallback(token, realmId, "CreditMemo", "RemainingCredit > '0'", r => num(r.RemainingCredit) > 0),
      qbQueryAll(token, realmId, "Customer"),
    ]);

    let qbTotal: number | null = null;
    try {
      qbTotal = reportGrandTotal(await qbGet(token, realmId, "reports/AgedReceivables"));
    } catch (_) { /* reconcile line is best-effort */ }

    const custById = new Map<string, any>();
    customers.forEach(c => custById.set(String(c.Id), c));
    const custName = (ref: any) => {
      const c = custById.get(String(ref?.value ?? ""));
      return String(c?.DisplayName || ref?.name || "(unknown customer)");
    };

    const now = new Date().toISOString();
    const rows: any[] = [];
    invoices.forEach(r => rows.push({
      qb_key: "Invoice:" + r.Id, txn_type: "Invoice", qb_id: String(r.Id),
      doc_number: r.DocNumber ?? null,
      customer_qb_id: String(r.CustomerRef?.value ?? ""), customer_name: custName(r.CustomerRef),
      txn_date: r.TxnDate ?? null, due_date: r.DueDate ?? r.TxnDate ?? null,
      amount: num(r.TotalAmt), open_balance: num(r.Balance), synced_at: now,
    }));
    payments.forEach(r => rows.push({
      qb_key: "Payment:" + r.Id, txn_type: "Payment", qb_id: String(r.Id),
      doc_number: r.PaymentRefNum ?? null,
      customer_qb_id: String(r.CustomerRef?.value ?? ""), customer_name: custName(r.CustomerRef),
      txn_date: r.TxnDate ?? null, due_date: r.TxnDate ?? null,
      amount: -num(r.TotalAmt), open_balance: -num(r.UnappliedAmt), synced_at: now,
    }));
    credits.forEach(r => rows.push({
      qb_key: "CreditMemo:" + r.Id, txn_type: "CreditMemo", qb_id: String(r.Id),
      doc_number: r.DocNumber ?? null,
      customer_qb_id: String(r.CustomerRef?.value ?? ""), customer_name: custName(r.CustomerRef),
      txn_date: r.TxnDate ?? null, due_date: r.TxnDate ?? null,
      amount: -num(r.TotalAmt), open_balance: -num(r.RemainingCredit), synced_at: now,
    }));

    // ── replace the open-A/R snapshot ──
    for (let i = 0; i < rows.length; i += 500) {
      const { error } = await admin.from("qb_open_invoices").upsert(rows.slice(i, i + 500));
      if (error) throw new Error("Saving open invoices failed: " + error.message);
    }
    const { error: delErr } = await admin.from("qb_open_invoices").delete().lt("synced_at", now);
    if (delErr) throw new Error("Clearing paid invoices failed: " + delErr.message);

    // ── classify customers that have open items ──
    const { data: agencies } = await admin.from("home_health_agencies").select("name").limit(5000);
    const agencyByNorm = new Map<string, string>();
    (agencies ?? []).forEach((a: any) => { const k = normName(a.name); if (k) agencyByNorm.set(k, a.name); });

    const { data: existing } = await admin.from("qb_customer_map").select("*");
    const existingById = new Map<string, any>();
    (existing ?? []).forEach((m: any) => existingById.set(m.customer_qb_id, m));

    const openCustIds = Array.from(new Set(rows.map(r => r.customer_qb_id).filter(Boolean)));
    const mapRows = openCustIds.map(id => {
      const c = custById.get(id);
      const name = rows.find(r => r.customer_qb_id === id)!.customer_name;
      const prev = existingById.get(id);
      const email = c?.PrimaryEmailAddr?.Address ?? prev?.bill_email ?? null;
      if (prev?.manual_override) {
        return { ...prev, customer_name: name, bill_email: email, updated_at: now };
      }
      const matched = agencyByNorm.get(normName(name)) ?? null;
      let isAgency: boolean | null = null;
      if (matched) isAgency = true;
      else if (PAYER_RE.test(name) || (PERSON_RE.test(name.trim()) && !CORP_SUFFIX_RE.test(name.trim()))) isAgency = false;
      else if (AGENCY_WORDS_RE.test(name)) isAgency = true;
      return {
        customer_qb_id: id, customer_name: name, bill_email: email,
        agency_name: matched, is_agency: isAgency, manual_override: false, updated_at: now,
      };
    });
    if (mapRows.length) {
      const { error } = await admin.from("qb_customer_map").upsert(mapRows);
      if (error) throw new Error("Saving customer map failed: " + error.message);
    }

    const syncedTotal = Math.round(rows.reduce((t, r) => t + r.open_balance, 0) * 100) / 100;
    const summary = {
      invoices: invoices.length, payments: payments.length, credit_memos: credits.length,
      customers_open: openCustIds.length,
      synced_total: syncedTotal, qb_ar_total: qbTotal,
      undecided: mapRows.filter(m => m.is_agency == null).length,
      via: isCron ? "cron" : "manual",
    };
    await admin.from("qb_connection")
      .update({ last_sync_at: now, last_sync_error: null, last_sync_summary: summary }).eq("id", 1);
    return json({ ok: true, ...summary });
  } catch (e) {
    const msg = String((e as Error)?.message || e);
    console.error("[qb-sync-collections]", msg);
    await admin.from("qb_connection").update({ last_sync_error: msg }).eq("id", 1).then(() => null, () => null);
    return json({ error: msg }, 500);
  }
});
