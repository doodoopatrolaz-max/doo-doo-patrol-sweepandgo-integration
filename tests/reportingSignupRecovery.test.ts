import { test } from "node:test";
import assert from "node:assert/strict";
import { verifyNewAccount, hasConfirmedPayment, chooseReportingContact } from "../src/gmail/reportingSignupRecovery.ts";
import type { ParsedSweepAndGoNewClientEmail } from "../src/gmail/newClientSourceEmail.ts";

const email: ParsedSweepAndGoNewClientEmail = {
  messageId: "test-fixture", messageFingerprint: "fixture", emailReceivedAt: "2026-12-10T17:28:57Z",
  phoenixBusinessDate: "2026-12-10", firstName: "Mystery", lastName: "Walker",
  emailAddress: "mwalker@domain.invalid", cellPhoneNumber: "(623) 555-0145",
  cleanUpFrequency: "Once A Week", sourceBucket: "website_organic", sourceEvidence: {}
};
const record = {
  client: "rcl_confirmed", status: "active", email: email.emailAddress,
  first_name: email.firstName, last_name: email.lastName, cell_phone: "6235550145",
  created_at: "2026-12-10 17:28:56", cleanup_frequency: "Once a week"
};

test("accepts exact current signup and rejects ambiguous, old, and test accounts", () => {
  assert.equal(verifyNewAccount(email, [record])?.kind, "recurring");
  assert.equal(verifyNewAccount(email, [record, record]), undefined);
  assert.equal(verifyNewAccount(email, [{...record,created_at:"2026-11-10 17:28:56"}]), undefined);
  assert.equal(verifyNewAccount(email, [{...record,cell_phone:"6235550100"}]), undefined);
  assert.equal(verifyNewAccount({...email,emailAddress:"fake@example.com"}, [{...record,email:"fake@example.com"}]), undefined);
  assert.equal(verifyNewAccount({...email,cleanUpFrequency:"One Time"}, [record]), undefined);
});

test("one-time recovery requires its own verified positive successful payment", () => {
  const one = {...email,cleanUpFrequency:"One Time"};
  const verified = verifyNewAccount(one, [{...record,cleanup_frequency:""}])!;
  const payment = {date:"2026-12-14",amount:129,status:"Succeeded",type:"credit_card"};
  assert.equal(verified.kind, "one_time");
  assert.equal(hasConfirmedPayment([{...record,payments:[payment]}],verified,one), true);
  assert.equal(hasConfirmedPayment([{...record,payments:[{...payment,status:"declined"}]}],verified,one), false);
  assert.equal(hasConfirmedPayment([{...record,payments:[{...payment,type:"refund"}]}],verified,one), false);
  assert.equal(hasConfirmedPayment([{...record,payments:[{...payment,type:"credit_memo"}]}],verified,one), false);
  assert.equal(hasConfirmedPayment([{...record,payments:[{...payment,date:"2026-10-14"}]}],verified,one), false);
});

import { PostgresDashboardDataSource } from "../src/dashboard/service.ts";
import { parseDashboardDateRange } from "../src/dashboard/dateRange.ts";

test("dashboard uses verified original date and suppresses duplicate later exact-ID onboarding", async () => {
  const nativeSql: string[] = [];
  const pool = {
    async query(sql: string, params: unknown[] = []) {
      if (sql.includes("to_regclass('public.reporting_signup_recovery')")) {
        return { rows: [{table_name:"reporting_signup_recovery"}] };
      }
      if (sql.includes("one_time_cleanup_reporting_rows")) {
        nativeSql.push(sql);
        assert.match(sql,/rr\.sweepgo_client_id=oi\.client_identifier/);
        assert.match(sql,/abs\(.*rr\.signup_date\) <= 7/);
        return {rows:[]}; // SQL suppresses an exact-ID delayed webhook.
      }
      if (sql.includes("FROM reporting_signup_recovery r\n")) {
        return {rows: params[0] === "2026-12-10" ? [{
          cleanup_date:"2026-12-10",event_type:"reporting:gmail_verified_signup",service_type:"one_time",
          trigger_event_fingerprint:"reporting:gmail:fixture", customer_email:email.emailAddress, client_identifier:record.client,
          email_source_evidence:[{email_source:"sweepandgo_new_client_email", source_confidence:"owner_email_evidence", how_heard_about_us:"Search Engine", how_heard_about_us_details:"Google", source_bucket:"website_paid"}]
        }] : []};
      }
      return { rows: [] };
    }
  };
  const db = new PostgresDashboardDataSource(pool);
  const original = await db.getSummary(parseDashboardDateRange({range:"custom",start:"2026-12-10",end:"2026-12-10"}));
  const delayed = await db.getSummary(parseDashboardDateRange({range:"custom",start:"2026-12-13",end:"2026-12-13"}));
  assert.equal(original.oneTimeCleanups,1);
  assert.equal(original.newRecurringCustomers,0);
  assert.equal(original.leadSourceBreakdown.website_paid,1);
  assert.equal(delayed.oneTimeCleanups,0);
  assert.ok(nativeSql.length >= 2);
});

test("a verified provider row and separate exact CRM row do not require a contact merge", () => {
  const verified=verifyNewAccount(email,[record])!;
  const contacts=[
    {id:"crm",external_ghl_id:"ghl_id",primary_email:verified.email},
    {id:"provider",external_sweepgo_id:verified.id,primary_email:verified.email,primary_phone:verified.phone}
  ];
  assert.deepEqual(chooseReportingContact(contacts,verified),{safe:true,contactId:"provider"});
  assert.deepEqual(chooseReportingContact([contacts[0],{...contacts[1],primary_email:"another@domain.invalid"}],verified),{safe:false});
  assert.deepEqual(chooseReportingContact([contacts[0],{...contacts[1],external_sweepgo_id:"rcl_different"}],verified),{safe:false});
});
