// collections-ai — 🤖 Collections assistant (Finance → Billing → 💰 Collections).
// Admin only. Uses OpenAI (ChatGPT API, secret OPENAI_API_KEY — the same
// key the clinician-profile AI already uses).
//
// POST { mode: "summary" }
//   → { text }  ranked "chase first" list + what changed + oddities
// POST { mode: "draft_email", customer_qb_id }
//   → { subject, body, to }  past-due reminder for ONE agency. Shown in the
//     portal for copy / edit — nothing is ever sent from here.
// POST { mode: "chat", question, history?: [{role, content}] }
//   → { text }
//
// PRIVACY: only customers marked is_agency = true in qb_customer_map are
// read, filtered server-side. Payers, individual patients and anything
// undecided never reach the model. What is sent: agency name, invoice
// numbers, dates, amounts, balances, days past due, and the admin's own
// collections notes for those agencies.
//
// All money math (totals, aging buckets, days past due) is done here in
// code; the model only ranks, explains and writes.
//
// Deploy: supabase functions deploy collections-ai --project-ref jpemlcuxjvynlbeygukb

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

const MODEL = "gpt-4o";   // same model as clinician-profile-ai; change here only
const MAX_QUESTION = 2000;
const MAX_HISTORY = 12;

const COMPANY = "Dependable Care Staffing";

function daysPastDue(due: string | null, today: Date): number {
  if (!due) return 0;
  const d = new Date(due + "T00:00:00Z").getTime();
  const t = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  return Math.max(0, Math.round((t - d) / 86400000));
}
function bucket(dpd: number): string {
  if (dpd <= 0) return "current";
  if (dpd <= 30) return "1-30";
  if (dpd <= 60) return "31-60";
  if (dpd <= 90) return "61-90";
  return "90+";
}
const r2 = (n: number) => Math.round(n * 100) / 100;

async function loadAgencyBook(admin: any) {
  const { data: map, error: mErr } = await admin.from("qb_customer_map")
    .select("customer_qb_id, customer_name, bill_email").eq("is_agency", true);
  if (mErr) throw new Error("qb_customer_map: " + mErr.message);
  const ids = (map ?? []).map((m: any) => m.customer_qb_id);
  if (!ids.length) return { agencies: [], totals: {} as Record<string, number>, grand: 0 };

  const { data: inv, error: iErr } = await admin.from("qb_open_invoices")
    .select("qb_key, customer_qb_id, txn_type, doc_number, txn_date, due_date, amount, open_balance")
    .in("customer_qb_id", ids).limit(10000);
  if (iErr) throw new Error("qb_open_invoices: " + iErr.message);

  // ⏸ On-hold invoices (migration 109) are left out entirely — never in a
  // summary, a reminder draft or a chat answer. Missing table = no holds.
  const { data: holds } = await admin.from("collections_holds").select("qb_key");
  const held = new Set((holds ?? []).map((h: any) => h.qb_key));
  const invOpen = (inv ?? []).filter((r: any) => !held.has(r.qb_key));

  const { data: notes } = await admin.from("collections_notes")
    .select("customer_qb_id, doc_number, note, status, follow_up_on, created_at")
    .in("customer_qb_id", ids).order("created_at", { ascending: false }).limit(2000);

  const today = new Date();
  const totals: Record<string, number> = { "current": 0, "1-30": 0, "31-60": 0, "61-90": 0, "90+": 0 };
  const agencies = (map ?? []).map((m: any) => {
    const items = invOpen.filter((r: any) => r.customer_qb_id === m.customer_qb_id).map((r: any) => {
      const dpd = r.txn_type === "Invoice" ? daysPastDue(r.due_date, today) : 0;
      return {
        type: r.txn_type, num: r.doc_number, date: r.txn_date, due: r.due_date,
        amount: Number(r.amount), open: Number(r.open_balance), days_past_due: dpd, bucket: bucket(dpd),
      };
    }).sort((a: any, b: any) => b.days_past_due - a.days_past_due);
    const ag: Record<string, number> = { "current": 0, "1-30": 0, "31-60": 0, "61-90": 0, "90+": 0 };
    items.forEach((it: any) => { ag[it.bucket] = r2(ag[it.bucket] + it.open); totals[it.bucket] = r2(totals[it.bucket] + it.open); });
    const open = r2(items.reduce((t: number, it: any) => t + it.open, 0));
    return {
      customer_qb_id: m.customer_qb_id,
      agency: m.customer_name,
      email: m.bill_email,
      open_total: open,
      oldest_days_past_due: items.length ? items[0].days_past_due : 0,
      aging: ag,
      items,
      notes: (notes ?? []).filter((n: any) => n.customer_qb_id === m.customer_qb_id).slice(0, 5)
        .map((n: any) => ({ date: String(n.created_at).slice(0, 10), status: n.status, follow_up_on: n.follow_up_on, invoice: n.doc_number, note: n.note })),
    };
  }).filter((a: any) => Math.abs(a.open_total) > 0.004 || a.items.length)
    .sort((a: any, b: any) => b.open_total - a.open_total);
  const grand = r2(agencies.reduce((t: number, a: any) => t + a.open_total, 0));
  return { agencies, totals, grand };
}

// One chat-completions call. Returns the reply text or throws.
async function chat(apiKey: string, system: string, messages: { role: string; content: string }[],
                    maxTokens: number, jsonMode = false): Promise<string> {
  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: maxTokens,
      temperature: 0.2,
      ...(jsonMode ? { response_format: { type: "json_object" } } : {}),
      messages: [{ role: "system", content: system }, ...messages],
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = (data && data.error && data.error.message) || res.statusText;
    throw new Error(`AI service error (${res.status}): ${msg}`);
  }
  const text = String(data?.choices?.[0]?.message?.content ?? "").trim();
  if (!text) throw new Error("Empty response from the AI service");
  return text;
}

const BASE_SYSTEM = `You are the collections assistant for ${COMPANY}, a therapy staffing company that bills home health agencies for PT/OT/ST visits. You work from a JSON snapshot of open accounts receivable pulled from QuickBooks Online (agencies only). Today is {TODAY}.

Rules:
- Use only the numbers in the snapshot. Never invent invoices, amounts, dates, contacts or payment history. If something is not in the data, say so.
- Totals, aging buckets and days past due are already computed; quote them, do not recompute them differently.
- Negative open amounts are unapplied payments or credits the agency already has on account.
- "notes" are the team's own collections log; respect promised dates and disputes.
- Plain, direct business language. No markdown headings; short bullets are fine.`;

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const apiKey = Deno.env.get("OPENAI_API_KEY") ?? "";
    if (!apiKey) return json({ error: "Server missing OPENAI_API_KEY secret" }, 500);
    const admin = serviceClient();
    const who = await requireAdmin(req, admin);
    if (who instanceof Response) return who;

    const body = await req.json().catch(() => ({}));
    const mode = String(body?.mode || "");
    const book = await loadAgencyBook(admin);
    if (!book.agencies.length) return json({ error: "No open agency balances synced yet — run 🔄 Sync now first" }, 400);

    const system = BASE_SYSTEM.replace("{TODAY}", new Date().toISOString().slice(0, 10));

    if (mode === "summary") {
      const snapshot = { aging_totals: book.totals, grand_total: book.grand, agencies: book.agencies };
      const text = await chat(apiKey, system, [{
        role: "user",
        content: `Snapshot:\n${JSON.stringify(snapshot)}\n\nWrite this week's collections brief:\n1. "Chase first" — the 5 to 8 agencies to contact first, each with one line: open total, oldest days past due, and why (size, age, broken promise, follow-up due).\n2. "Due for follow-up" — any notes with follow_up_on today or earlier.\n3. "Oddities to clean up in QB" — tiny leftover balances (under $50) on mostly-paid invoices, invoices over 365 days, unapplied payments/credits that could be applied.\n4. One closing line with the aging totals.\nKeep it under 350 words.`,
      }], 1500);
      return json({ text, model: MODEL });
    }

    if (mode === "draft_email") {
      const id = String(body?.customer_qb_id || "");
      const ag = book.agencies.find((a: any) => a.customer_qb_id === id);
      if (!ag) return json({ error: "That customer is not a synced agency with an open balance" }, 400);
      const raw = await chat(apiKey, system, [{
        role: "user",
        content: `Agency account:\n${JSON.stringify(ag)}\n\nDraft a courteous past-due reminder email from the ${COMPANY} billing team to this agency's accounts payable.\n- List every open invoice with an open balance > 0 that is past due, as lines "Invoice #<num> — dated <date> — $<open> open (<days> days past due)". Use the exact numbers.\n- Mention any unapplied payment/credit on account and offer to apply it.\n- If a note shows a dispute or a promised payment date, acknowledge it instead of demanding payment.\n- Ask them to reply with payment status or remittance details. No threats, no late fees.\n- Sign off as "Billing Team, ${COMPANY}".\nReturn ONLY JSON: {"subject": "...", "body": "..."} (body is plain text with line breaks).`,
      }], 1500, true);
      let subject = "", text = raw;
      try {
        const m = raw.match(/\{[\s\S]*\}/);
        const parsed = m ? JSON.parse(m[0]) : null;
        if (parsed?.body) { subject = String(parsed.subject || ""); text = String(parsed.body); }
      } catch (_) { /* fall back to raw text */ }
      return json({ subject, body: text, to: ag.email || "", model: MODEL });
    }

    if (mode === "chat") {
      const question = String(body?.question || "").slice(0, MAX_QUESTION).trim();
      if (!question) return json({ error: "Ask a question" }, 400);
      const history = (Array.isArray(body?.history) ? body.history : [])
        .filter((h: any) => (h?.role === "user" || h?.role === "assistant") && typeof h?.content === "string")
        .slice(-MAX_HISTORY)
        .map((h: any) => ({ role: h.role, content: String(h.content).slice(0, 4000) }));
      // history must start with a user turn
      while (history.length && history[0].role !== "user") history.shift();
      const snapshot = { aging_totals: book.totals, grand_total: book.grand, agencies: book.agencies };
      const text = await chat(apiKey, system + `\n\nCurrent snapshot (agencies only):\n${JSON.stringify(snapshot)}\n\nAnswer the user's questions about collections from this snapshot. Be brief.`,
        [...history, { role: "user", content: question }], 1200);
      return json({ text, model: MODEL });
    }

    return json({ error: "Unknown mode" }, 400);
  } catch (e) {
    console.error("[collections-ai]", e);
    return json({ error: String((e as Error)?.message || e) }, 500);
  }
});
