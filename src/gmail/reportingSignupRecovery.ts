import type { Pool } from "pg";
import type { SweepAndGoClient } from "../sweepandgo/client.ts";
import { isOneTimeCleanupEmail, type ParsedSweepAndGoNewClientEmail } from "./newClientSourceEmail.ts";
import { PostgresNewClientSourceEmailStore } from "./newClientSourceStore.ts";

type Row = Record<string, unknown>;
const normEmail = (value: unknown) => typeof value === "string" ? value.trim().toLowerCase() : "";
const normPhone = (value: unknown) => String(value ?? "").replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
const normName = (value: unknown) => String(value ?? "").normalize("NFKC").trim().toLowerCase();
export function rows(value: unknown): Row[] {
  if (!value || typeof value !== "object") return [];
  if (Array.isArray(value)) return value.filter((r): r is Row => Boolean(r && typeof r === "object"));
  if ("data" in value) return rows(value.data);
  return [value as Row];
}

export function verifyNewAccount(message: ParsedSweepAndGoNewClientEmail, response: unknown) {
  const email = normEmail(message.emailAddress);
  const frequency = String(message.cleanUpFrequency ?? "").trim();
  const ownerName = `${message.firstName ?? ""} ${message.lastName ?? ""}`.trim();
  if (!email || !frequency || !ownerName || /\b(test|demo|sample|dummy|retest)\b/i.test(`${email} ${ownerName}`) || /@(?:example\.(?:com|org|net)|test\.com|doodoopatrol(?:az)?\.com)$/i.test(email) || /^doodoopatrolaz(?:\+.*)?@gmail\.com$/i.test(email)) return;
  const candidates = rows(response).filter(row => normEmail(row.email) === email);
  if (candidates.length !== 1) return;
  const row = candidates[0];
  const id = typeof row.client === "string" ? row.client : "";
  const activeFrequency = String(row.cleanup_frequency ?? "").trim();
  const created = String(row.created_at ?? "").replace(" ", "T");
  const createdUtc = Date.parse(/Z$|[+-]\d\d:?\d\d$/.test(created) ? created : created + "Z");
  const delta = Math.abs(createdUtc - Date.parse(message.emailReceivedAt));
  const phone = normPhone(message.cellPhoneNumber);
  const providerPhone = normPhone(row.cell_phone);
  if (!/^rcl_[\w-]+$/i.test(id) || row.status !== "active" || !Number.isFinite(delta) || delta > 15 * 60_000 || (phone && providerPhone && phone !== providerPhone) || normName(ownerName) !== normName(`${row.first_name ?? ""} ${row.last_name ?? ""}`)) return;
  const oneTime = isOneTimeCleanupEmail(message);
  if (oneTime ? Boolean(activeFrequency) : (!/week|month/i.test(frequency) || normName(frequency) !== normName(activeFrequency))) return;
  return { id, email, phone, ownerName, kind: oneTime ? "one_time" as const : "recurring" as const };
}

// Preserve separate provider and CRM contact rows when both represent this exact identity.
export function chooseReportingContact(contacts: Row[], verified: NonNullable<ReturnType<typeof verifyNewAccount>>) {
  const conflicts = contacts.some(row =>
    (Boolean(row.external_sweepgo_id) && row.external_sweepgo_id !== verified.id) ||
    (Boolean(normEmail(row.primary_email)) && normEmail(row.primary_email) !== verified.email) ||
    (Boolean(normPhone(row.primary_phone)) && Boolean(verified.phone) && normPhone(row.primary_phone) !== verified.phone)
  );
  if (conflicts || contacts.length > 2) return {safe:false as const};
  if (contacts.length < 2) return {safe:true as const, contactId:contacts[0]?.id};
  const provider = contacts.find(row => row.external_sweepgo_id === verified.id);
  const crm = contacts.find(row => !row.external_sweepgo_id && Boolean(row.external_ghl_id));
  return provider && crm ? {safe:true as const, contactId:provider.id} : {safe:false as const};
}

export function hasConfirmedPayment(response: unknown, verified: NonNullable<ReturnType<typeof verifyNewAccount>>, message: ParsedSweepAndGoNewClientEmail) {
  const exact = rows(response).filter(r => r.client === verified.id && normEmail(r.email) === verified.email);
  if (exact.length !== 1) return false;
  const payments = rows(exact[0].payments);
  return payments.some(p => {
    const day = String(p.date ?? p.created_at ?? "").slice(0, 10);
    const lag = (Date.parse(day) - Date.parse(message.phoenixBusinessDate)) / 86_400_000;
    return lag >= -1 && lag <= 30 && Number(p.amount) > 0 && /^(paid|succeeded|success|successful|completed)$/i.test(String(p.status ?? "").trim()) && !/refund|void|account_credit|store_credit|credit_memo|^credit$/i.test(String(p.type ?? ""));
  });
}

export async function recoverReportingSignup(pool: Pool, sweepGo: SweepAndGoClient, message: ParsedSweepAndGoNewClientEmail, options: {rollback?: boolean} = {}) {
  const email = normEmail(message.emailAddress);
  if (!email) return false;
  const prior = await pool.query("SELECT match_status FROM sweepandgo_new_client_email_sources WHERE gmail_message_id=$1 AND NOT EXISTS (SELECT 1 FROM reporting_signup_recovery WHERE gmail_message_id=$1)", [message.messageId]);
  if (prior.rows[0]?.match_status !== "unmatched") return false;
  const verified = verifyNewAccount(message, await sweepGo.searchClientByEmail({email, status:"active"}));
  if (!verified) return false;
  if (verified.kind === "one_time" && !hasConfirmedPayment(await sweepGo.getClientDetailsAndPayments(verified.id), verified, message)) return false;
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", ["reporting-signup:" + verified.id]);
    const claim = await c.query(`INSERT INTO reporting_signup_recovery(sweepgo_client_id,signup_date,gmail_message_id,kind,customer_email,customer_phone)
      VALUES($1,$2,$3,$4,$5,NULLIF($6,'')) ON CONFLICT DO NOTHING RETURNING kind`,
      [verified.id,message.phoenixBusinessDate,message.messageId,verified.kind,verified.email,verified.phone]);
    if (!claim.rowCount) { await c.query("ROLLBACK"); return false; }
    if (verified.kind === "recurring") {
      const matches = await c.query(`SELECT id,external_sweepgo_id,external_ghl_id,primary_email,primary_phone FROM contacts
        WHERE external_sweepgo_id=$1 OR lower(trim(primary_email))=$2 OR ($3<>'' AND right(regexp_replace(primary_phone,'[^0-9]','','g'),10)=$3)
        FOR UPDATE`, [verified.id,verified.email,verified.phone]);
      const choice = chooseReportingContact(matches.rows, verified);
      if (!choice.safe) {
        await c.query("ROLLBACK"); return false;
      }
      const contactId = choice.contactId ?? (await c.query(`INSERT INTO contacts(external_sweepgo_id,primary_email,primary_phone,first_name,last_name,full_name)
        VALUES($1,$2,NULLIF($3,''),$4,$5,$6) ON CONFLICT(external_sweepgo_id) DO NOTHING RETURNING id`,
        [verified.id,verified.email,verified.phone,message.firstName ?? null,message.lastName ?? null,verified.ownerName])).rows[0]?.id;
      if (!contactId) { await c.query("ROLLBACK"); return false; }
      const known = await c.query("SELECT id FROM customers WHERE (external_sweepgo_id=$1 AND contact_id IS DISTINCT FROM $2::uuid) OR (contact_id=$2::uuid AND external_sweepgo_id IS DISTINCT FROM $1) FOR UPDATE", [verified.id,contactId]);
      if (known.rowCount) { await c.query("ROLLBACK"); return false; }
      await c.query(`UPDATE contacts SET external_sweepgo_id=$1,
         primary_email=COALESCE(NULLIF(trim(primary_email),''),$3),
         primary_phone=COALESCE(NULLIF(trim(primary_phone),''),NULLIF($4,'')),
         updated_at=now() WHERE id=$2
         AND (external_sweepgo_id IS NULL OR NULLIF(trim(primary_email),'') IS NULL OR (NULLIF(trim(primary_phone),'') IS NULL AND $4<>''))`,
        [verified.id,contactId,verified.email,verified.phone]);
      await c.query(`INSERT INTO customers(contact_id,external_sweepgo_id,status,first_recurring_date,metadata)
        VALUES($1,$2,'active',$3,jsonb_build_object('firstRecurringDateEvidence','verified_gmail_sweepandgo_reporting_recovery'))
        ON CONFLICT(external_sweepgo_id) DO UPDATE SET
          first_recurring_date=COALESCE(customers.first_recurring_date,excluded.first_recurring_date), updated_at=now()`,
        [contactId,verified.id,message.phoenixBusinessDate]);
      const linked = await new PostgresNewClientSourceEmailStore(c).apply(message);
      if (linked.status !== "matched" && linked.status !== "skipped_existing") { await c.query("ROLLBACK"); return false; }
    }
    await c.query(options.rollback ? "ROLLBACK" : "COMMIT");
    return true;
  } catch (err) {
    await c.query("ROLLBACK");
    throw err;
  } finally { c.release(); }
}
