// Shared QuickBooks Online helpers for qb-oauth / qb-sync-collections /
// collections-ai. Tokens live only in public.qb_connection (service role,
// migration 108) — never returned to the browser.
//
// Secrets (Supabase → Edge Functions → Secrets):
//   QB_CLIENT_ID, QB_CLIENT_SECRET   Intuit developer app keys
//   QB_ENV                           "production" (default) | "sandbox"
//   QB_REDIRECT_URI                  default https://www.dependablecareportal.com/finance.html
//                                    (must match the Intuit app EXACTLY)

import { createClient, SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

export const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
};

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}

export const QB_SCOPE = "com.intuit.quickbooks.accounting";
export const QB_AUTHORIZE_URL = "https://appcenter.intuit.com/connect/oauth2";
export const QB_TOKEN_URL = "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer";
export const QB_REVOKE_URL = "https://developer.api.intuit.com/v2/oauth2/tokens/revoke";
const MINOR_VERSION = "75";

export function qbConfig() {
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

export function serviceClient(): SupabaseClient {
  const url = Deno.env.get("SUPABASE_URL") ?? "";
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  if (!url || !key) throw new Error("Server missing Supabase config");
  return createClient(url, key);
}

// Caller must be a signed-in ADMIN (verify_jwt alone only proves "some
// signed-in user"). Returns the user id, or a Response to send back.
export async function requireAdmin(req: Request, admin: SupabaseClient): Promise<string | Response> {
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

export interface TokenSet {
  access_token: string;
  refresh_token: string;
  expires_in: number;                    // seconds (≈3600)
  x_refresh_token_expires_in: number;    // seconds (≈100 days)
}

export async function tokenRequest(params: Record<string, string>): Promise<TokenSet> {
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

export function tokenRow(t: TokenSet) {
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
export async function getAccess(admin: SupabaseClient): Promise<{ token: string; realmId: string }> {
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

export async function qbGet(token: string, realmId: string, path: string, params: Record<string, string> = {}) {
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
export async function qbQueryAll(token: string, realmId: string, entity: string, where = ""): Promise<any[]> {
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
