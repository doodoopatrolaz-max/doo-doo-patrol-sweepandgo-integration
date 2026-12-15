import { loadConfig } from "../config.ts";
import { createPool } from "../db/pool.ts";
import { isOneTimeCleanupEmail, isSweepAndGoNewClientEmail, parseSweepAndGoNewClientEmail } from "./newClientSourceEmail.ts";
import { SweepAndGoClient } from "../sweepandgo/client.ts";
import { recoverReportingSignup } from "./reportingSignupRecovery.ts";
import { PostgresNewClientSourceEmailStore } from "./newClientSourceStore.ts";
import { createGmailReadOnlyClient, GmailReadOnlyClient } from "./readOnlyClient.ts";

type SyncSummary = {
  status: "success" | "skipped";
  reason?: string;
  sinceDays: number;
  messagesRead: number;
  parsedMessages: number;
  matched: number;
  needsReview: number;
  unmatched: number;
  skippedExisting: number;
};

async function main() {
  const config = loadConfig();
  const sinceDays = positiveIntegerArg("--since-days", 3);
  const maxResults = positiveIntegerArg("--max-results", 50);
  const targeted = process.argv.find(a => a.startsWith("--message-ids="));
  const targetIds = new Set(targeted?.slice("--message-ids=".length).split(",") ?? []);
  const dryRun = process.argv.includes("--dry-run");
  if (targeted && (targetIds.size === 0 || [...targetIds].some(id => !/^[a-f0-9]{12,32}$/i.test(id)))) throw new Error("Invalid Gmail message allowlist");
  if (dryRun && !targeted) throw new Error("Use --message-ids for a bounded dry run");
  const client = createGmailReadOnlyClient(config);
  const availability = new GmailReadOnlyClient(config).getAvailability();
  if (!client) {
    printSummary({
      status: "skipped",
      reason: `missing_gmail_readonly_variables:${availability.missingVariables.join(",")}`,
      sinceDays,
      messagesRead: 0,
      parsedMessages: 0,
      matched: 0,
      needsReview: 0,
      unmatched: 0,
      skippedExisting: 0
    });
    return;
  }
  if (!config.databaseUrl) {
    printSummary({
      status: "skipped",
      reason: "missing_DATABASE_URL",
      sinceDays,
      messagesRead: 0,
      parsedMessages: 0,
      matched: 0,
      needsReview: 0,
      unmatched: 0,
      skippedExisting: 0
    });
    return;
  }

  const pool = await createPool(config.databaseUrl);
  let syncRunId: string | undefined;
  try {
    const store = new PostgresNewClientSourceEmailStore(pool);
    const sweepGo = new SweepAndGoClient(config);
    const recoveryAvailable = Boolean((await pool.query("SELECT to_regclass('public.reporting_signup_recovery') AS table_name")).rows[0]?.table_name);
    const scanned = await client.searchNewClientEmails({
      query: buildFallbackQuery(recoveryAvailable ? Math.max(sinceDays, 14) : sinceDays),
      maxResults
    });
    const messages = targeted ? scanned.filter(message => targetIds.has(message.messageId)) : scanned;
    if (targeted && messages.length !== targetIds.size) throw new Error("All allowlisted Gmail messages must be found before reporting can change");
    if (targeted && !recoveryAvailable) throw new Error("Reporting signup migration must be applied before targeted recovery");
    if (dryRun) {
      const review = [];
      for (const message of messages) {
        if (!isSweepAndGoNewClientEmail(message) || !/(?:^|<|\s)noreply@sweepandgo\.com(?:>|\s|$)/i.test(message.from ?? "")) throw new Error("Allowlisted message is not a trusted signup notice");
        const eligible = await recoverReportingSignup(pool, sweepGo, parseSweepAndGoNewClientEmail(message), { rollback: true });
        review.push({messageId:message.messageId, eligible});
      }
      process.stdout.write(JSON.stringify({status:"dry_run", review}) + "\n");
      if (review.some(entry => !entry.eligible)) process.exitCode = 1;
      return;
    }
    syncRunId = await startSyncRun(pool, {sinceDays,maxResults,targeted: Boolean(targeted)});
    let recoveryAttempts = 0;
    const summary: SyncSummary = {
      status: "success",
      sinceDays,
      messagesRead: messages.length,
      parsedMessages: 0,
      matched: 0,
      needsReview: 0,
      unmatched: 0,
      skippedExisting: 0
    };

    const verifiedSenderIds = new Set(messages.filter(message => /(?:^|<|\s)noreply@sweepandgo\.com(?:>|\s|$)/i.test(message.from ?? "")).map(message => message.messageId));
    const parsedMessages = messages
      .filter(isSweepAndGoNewClientEmail)
      .map(parseSweepAndGoNewClientEmail);
    const recurringEmailCountsByDate = recurringSourceEmailCountsByDate(parsedMessages);

    for (const parsed of parsedMessages) {
      summary.parsedMessages += 1;
      if (recoveryAvailable && (await pool.query("SELECT 1 FROM reporting_signup_recovery WHERE gmail_message_id=$1", [parsed.messageId])).rowCount) {
        summary.skippedExisting += 1;
        continue;
      }
      const result = await store.apply(parsed, {
        allowSingletonRecurringDateFallback: !recoveryAvailable && !targeted && !isOneTimeCleanupEmail(parsed) &&
          recurringEmailCountsByDate.get(parsed.phoenixBusinessDate) === 1
      });
      let recovered = false;
      if (result.status === "unmatched" && recoveryAvailable && verifiedSenderIds.has(parsed.messageId) && (targeted || recoveryAttempts < 6)) {
        recoveryAttempts += 1;
        recovered = await recoverReportingSignup(pool, sweepGo, parsed);
      }
      if (result.status === "matched" || recovered) {
        summary.matched += 1;
      } else if (result.status === "needs_review") {
        summary.needsReview += 1;
      } else if (result.status === "unmatched") {
        summary.unmatched += 1;
      } else if (result.status === "skipped_existing") {
        summary.skippedExisting += 1;
      }
    }

    await completeSyncRun(pool, syncRunId, {
      recordsRead: summary.messagesRead,
      recordsWritten: summary.matched + summary.needsReview + summary.unmatched
    });
    printSummary(summary);
  } catch (error) {
    if (syncRunId) {
      await failSyncRun(pool, syncRunId, error instanceof Error ? error.message : String(error));
    }
    throw error;
  } finally {
    await pool.end();
  }
}

function recurringSourceEmailCountsByDate(
  parsedMessages: Array<ReturnType<typeof parseSweepAndGoNewClientEmail>>
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const parsed of parsedMessages) {
    if (isOneTimeCleanupEmail(parsed)) {
      continue;
    }
    counts.set(parsed.phoenixBusinessDate, (counts.get(parsed.phoenixBusinessDate) ?? 0) + 1);
  }
  return counts;
}

async function startSyncRun(pool: any, metadata: Record<string, unknown>): Promise<string> {
  const result = await pool.query(
    `INSERT INTO sync_runs (provider, sync_type, status, started_at, metadata)
     VALUES ('gmail_new_client_source', 'new_client_source_email_scan', 'started', NOW(), $1::jsonb)
     RETURNING id`,
    [JSON.stringify(metadata)]
  );
  return String(result.rows[0].id);
}

async function completeSyncRun(
  pool: any,
  syncRunId: string,
  input: { recordsRead: number; recordsWritten: number }
): Promise<void> {
  await pool.query(
    `UPDATE sync_runs
     SET status = 'completed',
         completed_at = NOW(),
         records_read = $2,
         records_written = $3
     WHERE id = $1`,
    [syncRunId, input.recordsRead, input.recordsWritten]
  );
}

async function failSyncRun(pool: any, syncRunId: string, errorMessage: string): Promise<void> {
  await pool.query(
    `UPDATE sync_runs
     SET status = 'failed',
         completed_at = NOW(),
         error_message = $2
     WHERE id = $1`,
    [syncRunId, errorMessage.slice(0, 1000)]
  );
}

function buildFallbackQuery(sinceDays: number): string {
  const end = new Date();
  end.setUTCDate(end.getUTCDate() + 1);
  const start = new Date();
  start.setUTCDate(start.getUTCDate() - sinceDays);
  return [
    "from:noreply@sweepandgo.com",
    'subject:"created new account"',
    `after:${gmailDate(start)}`,
    `before:${gmailDate(end)}`,
    "-in:trash"
  ].join(" ");
}

function gmailDate(date: Date): string {
  return date.toISOString().slice(0, 10).replace(/-/g, "/");
}

function positiveIntegerArg(name: string, fallback: number): number {
  const direct = process.argv.find((arg) => arg.startsWith(`${name}=`));
  const raw = direct?.slice(name.length + 1);
  const parsed = raw ? Number(raw) : fallback;
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function printSummary(summary: SyncSummary): void {
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}

await main().catch((error) => {
  process.stderr.write(JSON.stringify({
    status: "failed",
    error: error instanceof Error ? error.message : String(error)
  }, null, 2));
  process.exit(1);
});
