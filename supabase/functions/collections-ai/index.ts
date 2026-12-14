// collections-ai — 🤖 Collections assistant (Finance → Billing → 💰 Collections).
// Admin only. Uses Claude (Anthropic API, secret ANTHROPIC_API_KEY).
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
import Anthropic from "npm:@anthropic-ai/sdk";
import { CORS, json, serviceClient, requireAdmin } from "../_shared/qb.ts";

const MODEL = "claude-opus-5-5";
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
    .select("customer_qb_id, txn_type, doc_number, txn_date, due_date, amount, open_balance")
    .in("customer_qb_id", ids).limit(10000);
  if (iErr) throw new Error("qb_open_invoices: " + iErr.message);

  const { data: notes } = await admin.from("collections_notes")
    .select("customer_qb_id, doc_number, note, status, follow_up_on, created_at")
    .in("customer_qb_id", ids).order("created_at", { ascending: false }).limit(2000);

  const today = new Date();
  const totals: Record<string, number> = { "current": 0, "1-30": 0, "31-60": 0, "61-90": 0, "90+": 0 };
  const agencies = (map ?? []).map((m: any) => {
    const items = (inv ?? []).filter((r: any) => r.customer_qb_id === m.customer_qb_id).map((r: any) => {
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

function textOf(msg: any): string {
  return (msg?.content ?? []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n").trim();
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
    const apiKey = Deno.env.get("ANTHROPIC_API_KEY") ?? "";
    if (!apiKey) return json({ error: "Server missing ANTHROPIC_API_KEY secret" }, 500);
    const admin = serviceClient();
    const who = await requireAdmin(req, admin);
    if (who instanceof Response) return who;

    const body = await req.json().catch(() => ({}));
    const mode = String(body?.mode || "");
    const book = await loadAgencyBook(admin);
    if (!book.agencies.length) return json({ error: "No open agency balances synced yet — run 🔄 Sync now first" }, 400);

    const client = new Anthropic({ apiKey });
    const system = BASE_SYSTEM.replace("{TODAY}", new Date().toISOString().slice(0, 10));

    if (mode === "summary") {
      const snapshot = { aging_totals: book.totals, grand_total: book.grand, agencies: book.agencies };
      const msg = await client.messages.create({
        model: MODEL,
        max_tokens: 8000,
        thinking: { type: "adaptive" },
        system,
        messages: [{
          role: "user",
          content: `Snapshot:\n${JSON.stringify(snapshot)}\n\nWrite this week's collections brief:\n1. "Chase first" — the 5 to 8 agencies to contact first, each with one line: open total, oldest days past due, and why (size, age, broken promise, follow-up due).\n2. "Due for follow-up" — any notes with follow_up_on today or earlier.\n3. "Oddities to clean up in QB" — tiny leftover balances (under $50) on mostly-paid invoices, invoices over 365 days, unapplied payments/credits that could be applied.\n4. One closing line with the aging totals.\nKeep it under 350 words.`,
        }],
      });
      return json({ text: textOf(msg), model: MODEL });
    }

    if (mode === "draft_email") {
      const id = String(body?.customer_qb_id || "");
      const ag = book.agencies.find((a: any) => a.customer_qb_id === id);
      if (!ag) return json({ error: "That customer is not a synced agency with an open balance" }, 400);
      const msg = await client.messages.create({
        model: MODEL,
        max_tokens: 4000,
        thinking: { type: "adaptive" },
        system,
        messages: [{
          role: "user",
          content: `Agency account:\n${JSON.stringify(ag)}\n\nDraft a courteous past-due reminder email from the ${COMPANY} billing team to this agency's accounts payable.\n- List every open invoice with an open balance > 0 that is past due, as lines "Invoice #<num> — dated <date> — $<open> open (<days> days past due)". Use the exact numbers.\n- Mention any unapplied payment/credit on account and offer to apply it.\n- If a note shows a dispute or a promised payment date, acknowledge it instead of demanding payment.\n- Ask them to reply with payment status or remittance details. No threats, no late fees.\n- Sign off as "Billing Team, ${COMPANY}".\nReturn ONLY JSON: {"subject": "...", "body": "..."} (body is plain text with line breaks).`,
        }],
      });
      const raw = textOf(msg);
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
      const msg = await client.messages.create({
        model: MODEL,
        max_tokens: 6000,
        thinking: { type: "adaptive" },
        system: system + `\n\nCurrent snapshot (agencies only):\n${JSON.stringify(snapshot)}\n\nAnswer the user's questions about collections from this snapshot. Be brief.`,
        messages: [...history, { role: "user", content: question }],
      });
      return json({ text: textOf(msg), model: MODEL });
    }

    return json({ error: "Unknown mode" }, 400);
  } catch (e) {
    console.error("[collections-ai]", e);
    return json({ error: String((e as Error)?.message || e) }, 500);
  }
});
