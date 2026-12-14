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
import {
  CORS, json, qbConfig, serviceClient, requireAdmin, tokenRequest, tokenRow,
  qbGet, QB_AUTHORIZE_URL, QB_REVOKE_URL, QB_SCOPE,
} from "../_shared/qb.ts";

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
