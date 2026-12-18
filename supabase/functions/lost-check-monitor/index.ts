// lost-check-monitor — 🚫 Lost Check Monitor (Finance → Payroll).
// Looks up every lost check in public.lost_checks (migration 110) in
// QuickBooks Online, read-only, using the QuickBooks connection from
// migration 108 (qb_connection).
//
// How "was it cashed?" is decided:
//   QB's TransactionList report can be filtered by cleared status. When a
//   bank-feed item ("CHECK # X0520") is MATCHED in QB Banking to the
//   original check / bill payment, QB marks that transaction Cleared; after
//   reconciliation it is Reconciled. So:
//     original check found in Cleared / Reconciled  → 🚨 cleared (cashed)
//     a different same-amount item mentioning the
//     check's last 4 digits (added from the feed)   → ⚠ possible
//     original found in Uncleared                   → ✓ still uncleared
//     not found at all                              → ? not_found
//   Limitation: items still sitting in QB Banking "For review" are not
//   visible to the API — they show up here once someone matches or adds
//   them. The card lists the check numbers to watch for in that screen.
//
// Callers: the card's "🔍 Check QuickBooks now" (signed-in admin), or a
// scheduled job with header x-cron-secret = QB_CRON_SECRET.
// Deploy: paste into Supabase → Edge Functions → lost-check-monitor (Verify JWT on).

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

const COLS = "tx_date,txn_type,doc_num,name,memo,account_name,subt_nat_amount";
const digits = (s: unknown) => String(s ?? "").replace(/\D+/g, "").replace(/^0+/, "");
const r2 = (n: number) => Math.round(n * 100) / 100;

interface TxRow { date: string; type: string; num: string; name: string; memo: string; account: string; amount: number; cleared: string }

// Flattens a QBO report (sections may nest) into keyed rows.
function reportRows(rep: any, cleared: string): TxRow[] {
  const cols: string[] = (rep?.Columns?.Column ?? []).map((c: any) => {
    const key = (c?.MetaData ?? []).find((m: any) => m?.Name === "ColKey")?.Value;
    return String(key || c?.ColTitle || "").toLowerCase();
  });
  const out: TxRow[] = [];
  const walk = (rows: any[]) => (rows ?? []).forEach((row: any) => {
    if (row?.Rows?.Row) walk(row.Rows.Row);
    const cd = row?.ColData;
    if (!Array.isArray(cd) || row?.type === "Section") return;
    const v = (k: string) => { const i = cols.indexOf(k); return i >= 0 ? String(cd[i]?.value ?? "") : ""; };
    const amt = Number(v("subt_nat_amount"));
    out.push({ date: v("tx_date"), type: v("txn_type"), num: v("doc_num"), name: v("name"),
               memo: v("memo"), account: v("account_name"), amount: Number.isFinite(amt) ? amt : NaN, cleared });
  });
  walk(rep?.Rows?.Row ?? []);
  return out.filter(r => r.date || r.num);
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const admin = serviceClient();
  try {
    const cronSecret = Deno.env.get("QB_CRON_SECRET") ?? "";
    const isCron = !!cronSecret && req.headers.get("x-cron-secret") === cronSecret;
    if (!isCron) {
      const who = await requireAdmin(req, admin);
      if (who instanceof Response) return who;
    }

    const { data: checks, error } = await admin.from("lost_checks").select("*").in("status", ["watching", "alert"]);
    if (error) throw new Error("lost_checks: " + error.message + " (run migration 110?)");
    if (!checks?.length) return json({ ok: true, checked: 0, alerts: 0 });

    const { token, realmId } = await getAccess(admin);
    const minIssue = checks.map((c: any) => c.issue_date).sort()[0];
    const start = new Date(new Date(minIssue + "T00:00:00Z").getTime() - 7 * 86400000).toISOString().slice(0, 10);
    const end = new Date().toISOString().slice(0, 10);

    const pull = async (cleared: string) => reportRows(await qbGet(token, realmId, "reports/TransactionList", {
      start_date: start, end_date: end, cleared, columns: COLS,
    }), cleared);
    const [clr, rec, unc] = await Promise.all([pull("Cleared"), pull("Reconciled"), pull("Uncleared")]);
    const clearedRows = [...clr, ...rec];
    const all = [...clearedRows, ...unc];

    const now = new Date().toISOString();
    let alerts = 0;
    for (const c of checks) {
      const num = digits(c.check_number);
      const amt = r2(Number(c.amount));
      const last4 = num.slice(-4);
      const sameAmt = (r: TxRow) => Number.isFinite(r.amount) && Math.abs(Math.abs(r.amount) - amt) < 0.01;
      const isOriginal = (r: TxRow) => num && digits(r.num) === num;

      const clearedHit = clearedRows.find(r => isOriginal(r) && sameAmt(r)) || clearedRows.find(isOriginal);
      const uncHit = unc.find(r => isOriginal(r) && sameAmt(r)) || unc.find(isOriginal);
      const possible = all.find(r => !isOriginal(r) && sameAmt(r) && r.date >= c.issue_date && last4.length >= 3 &&
        (digits(r.num).endsWith(last4) || new RegExp("(^|\\D)X?0*" + last4 + "(\\D|$)", "i").test(r.memo + " " + r.name)));

      let qbStatus = "not_found", detail: any = null;
      if (clearedHit) { qbStatus = "cleared"; detail = clearedHit; }
      else if (possible) { qbStatus = "possible"; detail = possible; }
      else if (uncHit) { qbStatus = "uncleared"; detail = uncHit; }

      const upd: any = { qb_status: qbStatus, qb_detail: detail, last_checked_at: now };
      if ((qbStatus === "cleared" || qbStatus === "possible") && c.status === "watching") {
        upd.status = "alert"; upd.alerted_at = now;
      }
      if (qbStatus === "cleared" || qbStatus === "possible") alerts++;
      const { error: uErr } = await admin.from("lost_checks").update(upd).eq("id", c.id);
      if (uErr) throw new Error("Saving result failed: " + uErr.message);
    }
    return json({ ok: true, checked: checks.length, alerts, rows_scanned: all.length, via: isCron ? "cron" : "manual" });
  } catch (e) {
    const msg = String((e as Error)?.message || e);
    console.error("[lost-check-monitor]", msg);
    await admin.from("lost_checks").update({ qb_status: "error", qb_detail: { error: msg }, last_checked_at: new Date().toISOString() })
      .in("status", ["watching", "alert"]).then(() => null, () => null);
    return json({ error: msg }, 500);
  }
});
