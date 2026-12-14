// qb-oauth — Connect / Disconnect QuickBooks Online (Finance → Billing →
// 💰 Collections). Admin only. Read-only use: the portal only reads
// invoices / payments / customers.
//
// POST { action: "start" }
//   → { url }  Intuit consent page. The browser goes there; Intuit sends
//     the user back to QB_REDIRECT_URI (finance.html) with
//     ?code=…&state=…&realmId=…
// POST { action: "callback", code, state, realmId }
//   → finance.html posts those back here; we check the state nonce,
//     swap the code for tokens and store them (service role only).
// POST { action: "disconnect" }
//   → revokes the token at Intuit and deletes the stored connection.
//
// The callback goes through finance.html (not straight to this function)
// so verify_jwt stays ON and the signed-in admin is re-checked.
// Deploy: supabase functions deploy qb-oauth --project-ref jpemlcuxjvynlbeygukb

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

const STATE_TTL_MS = 15 * 60 * 1000;

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const cfg = qbConfig();
    if (!cfg.clientId || !cfg.clientSecret) {
      return json({ error: "Server missing QB_CLIENT_ID / QB_CLIENT_SECRET secrets" }, 500);
    }
    const admin = serviceClient();
    const who = await requireAdmin(req, admin);
    if (who instanceof Response) return who;
    const userId = who;

    const body = await req.json().catch(() => ({}));
    const action = String(body?.action || "");

    if (action === "start") {
      const state = crypto.randomUUID();
      // tidy old nonces, then store this one
      await admin.from("qb_oauth_state").delete()
        .lt("created_at", new Date(Date.now() - STATE_TTL_MS).toISOString());
      const { error } = await admin.from("qb_oauth_state").insert({ state, user_id: userId });
      if (error) return json({ error: "Could not start: " + error.message + " (run migration 108?)" }, 500);
      const url = QB_AUTHORIZE_URL + "?" + new URLSearchParams({
        client_id: cfg.clientId,
        response_type: "code",
        scope: QB_SCOPE,
        redirect_uri: cfg.redirectUri,
        state,
      }).toString();
      return json({ url });
    }

    if (action === "callback") {
      const code = String(body?.code || "");
      const state = String(body?.state || "");
      const realmId = String(body?.realmId || "");
      if (!code || !state || !/^\d+$/.test(realmId)) return json({ error: "Missing code / state / realmId" }, 400);

      const { data: st } = await admin.from("qb_oauth_state").select("*").eq("state", state).maybeSingle();
      await admin.from("qb_oauth_state").delete().eq("state", state);   // single use
      if (!st || st.user_id !== userId ||
          Date.now() - new Date(st.created_at).getTime() > STATE_TTL_MS) {
        return json({ error: "Connect link expired or was started by someone else — click Connect again" }, 400);
      }

      const t = await tokenRequest({
        grant_type: "authorization_code",
        code,
        redirect_uri: cfg.redirectUri,
      });

      let companyName: string | null = null;
      try {
        const info = await qbGet(t.access_token, realmId, `companyinfo/${realmId}`);
        companyName = info?.CompanyInfo?.CompanyName ?? null;
      } catch (_) { /* name is cosmetic */ }

      const { error } = await admin.from("qb_connection").upsert({
        id: 1,
        realm_id: realmId,
        company_name: companyName,
        connected_by: userId,
        connected_at: new Date().toISOString(),
        last_sync_error: null,
        ...tokenRow(t),
      });
      if (error) return json({ error: "Could not save the connection: " + error.message }, 500);
      return json({ ok: true, company_name: companyName, env: cfg.env });
    }

    if (action === "disconnect") {
      const { data: conn } = await admin.from("qb_connection").select("refresh_token").eq("id", 1).maybeSingle();
      if (conn?.refresh_token) {
        await fetch(QB_REVOKE_URL, {
          method: "POST",
          headers: {
            "Authorization": "Basic " + btoa(cfg.clientId + ":" + cfg.clientSecret),
            "Content-Type": "application/json",
            "Accept": "application/json",
          },
          body: JSON.stringify({ token: conn.refresh_token }),
        }).catch(() => null);
      }
      const { error } = await admin.from("qb_connection").delete().eq("id", 1);
      if (error) return json({ error: error.message }, 500);
      return json({ ok: true });
    }

    return json({ error: "Unknown action" }, 400);
  } catch (e) {
    console.error("[qb-oauth]", e);
    return json({ error: String((e as Error)?.message || e) }, 500);
  }
});
