// ghl-tag-contact — adds an allowed tag to an existing GoHighLevel contact.
//
// Called by the calendar app (POST /api/onboard/start-up) when the Avanti Start-Up Package form is submitted, so the
// owner's GHL workflow can stop its reminders on the tag "startup brief submitted" (owner 2026-12-17).
// The calendar app has no GHL credentials; they live here as Supabase secrets GHL_API_KEY / GHL_LOCATION_ID.
//
// POST { emails: string[], phones: string[], tag } with header x-key = app_settings startup_form_key.
// Finds the contact by exact email first, then phone (GHL "duplicate contact" lookup), and adds the tag.
// Never creates a contact (that could start other GHL workflows). Only tags in ALLOWED_TAGS are accepted.
// verify_jwt: false (the key above protects it).

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const GHL_API_BASE = "https://services.leadconnectorhq.com";
const ALLOWED_TAGS = new Set(["startup brief submitted"]);

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

async function keyOk(key: string | null): Promise<boolean> {
  if (!key) return false;
  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const { data } = await db.from("app_settings").select("value").eq("key", "startup_form_key").maybeSingle();
  return Boolean(data?.value) && data!.value === key;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  if (!(await keyOk(req.headers.get("x-key")))) return json({ error: "Forbidden" }, 403);

  const b = await req.json().catch(() => null);
  const tag = String(b?.tag || "").trim();
  if (!ALLOWED_TAGS.has(tag)) return json({ error: "Tag not allowed" }, 400);

  const clean = (list: unknown, max: number) =>
    [...new Set((Array.isArray(list) ? list : []).map((v) => String(v || "").trim()).filter(Boolean))].slice(0, max);
  const emails = clean(b?.emails, 3).map((e) => e.toLowerCase()).filter((e) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e));
  // GHL wants E.164 (+13055551234); 10-digit numbers are taken as US.
  const e164 = (p: string) => {
    const d = p.replace(/\D/g, "");
    if (p.trim().startsWith("+")) return d.length >= 8 ? `+${d}` : "";
    if (d.length === 10) return `+1${d}`;
    if (d.length === 11 && d.startsWith("1")) return `+${d}`;
    return d.length >= 8 ? `+${d}` : "";
  };
  const phones = [...new Set(clean(b?.phones, 3).map(e164).filter(Boolean))];
  if (!emails.length && !phones.length) return json({ ok: false, reason: "no email or phone" });

  const apiKey = Deno.env.get("GHL_API_KEY");
  const locationId = Deno.env.get("GHL_LOCATION_ID");
  if (!apiKey || !locationId) return json({ ok: false, reason: "GHL secrets missing" }, 500);
  const headers = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", Version: "2021-07-28" };

  // Exact lookup: GHL's duplicate-contact search matches the whole email / phone (unlike the fuzzy ?query= search).
  let contactId: string | null = null;
  let matchedBy = "";
  const lookups: [string, string][] = [...emails.map((e) => ["email", e] as [string, string]), ...phones.map((p) => ["number", p] as [string, string])];
  for (const [param, value] of lookups) {
    const r = await fetch(`${GHL_API_BASE}/contacts/search/duplicate?` + new URLSearchParams({ locationId, [param]: value }), { headers });
    if (!r.ok) { console.error(`[ghl-tag] lookup ${param} HTTP ${r.status}: ${await r.text()}`); continue; }
    const d = await r.json().catch(() => ({}));
    if (d?.contact?.id) { contactId = d.contact.id; matchedBy = param === "email" ? "email" : "phone"; break; }
  }
  if (!contactId) return json({ ok: false, reason: "contact not found" });

  const t = await fetch(`${GHL_API_BASE}/contacts/${contactId}/tags`, { method: "POST", headers, body: JSON.stringify({ tags: [tag] }) });
  if (!t.ok) {
    const msg = await t.text();
    console.error(`[ghl-tag] tag HTTP ${t.status}: ${msg}`);
    return json({ ok: false, reason: `tag failed (HTTP ${t.status})` }, 502);
  }
  console.log(`[ghl-tag] ${contactId} tagged "${tag}" (matched by ${matchedBy})`);
  return json({ ok: true, contactId, matchedBy });
});
