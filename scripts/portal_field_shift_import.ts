import { readFile } from "node:fs/promises";
import { loadConfig } from "../src/config.ts";
import { createPool } from "../src/db/pool.ts";

const fieldEmployeeIds = new Set([5501, 9638, 11329]);
type Shift = { shiftId: number; employeeId: number; date: string; minutes: number };

function verifiedRows(input: unknown): Shift[] {
  if (!Array.isArray(input) || input.length === 0 || input.length > 250) {
    throw new Error("Provide 1–250 reviewed portal field shifts.");
  }
  const seen = new Set<number>();
  return input.map((raw) => {
    if (raw === null || typeof raw !== "object") throw new Error("Invalid shift row.");
    const { shiftId, employeeId, date, minutes } = raw as Shift;
    if (!Number.isSafeInteger(shiftId) || shiftId <= 0 || seen.has(shiftId)
      || !fieldEmployeeIds.has(employeeId) || !Number.isSafeInteger(minutes) || minutes <= 0 || minutes > 1440
      || typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)
      || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) {
      throw new Error("Duplicate ID, unverified field employee, or invalid date or duration.");
    }
    seen.add(shiftId);
    return { shiftId, employeeId, date, minutes };
  });
}

async function run() {
  const fileArg = process.argv.find((arg) => arg.startsWith("--file="));
  const apply = process.argv.includes("--apply");
  if (!fileArg) throw new Error("Usage: node --experimental-strip-types scripts/portal_field_shift_import.ts --file=<reviewed.json|-> [--apply]");
  const file = fileArg.slice("--file=".length);
  let content: string;
  if (file === "-") {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += data.length;
      if (size > 100_000) throw new Error("Shift manifest is too large.");
      chunks.push(data);
    }
    content = Buffer.concat(chunks).toString("utf8");
  } else {
    content = await readFile(file, "utf8");
  }
  const rows = verifiedRows(JSON.parse(content));
  const totalMinutes = rows.reduce((sum, row) => sum + row.minutes, 0);
  if (!apply) {
    console.log(JSON.stringify({ status: "validated_not_written", rows: rows.length, totalMinutes }));
    return;
  }
  const config = loadConfig();
  if (!config.databaseUrl) throw new Error("Reporting database connection is unavailable.");
  const pool = await createPool(config.databaseUrl);
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query("LOCK TABLE sweepandgo_portal_field_shifts IN SHARE ROW EXCLUSIVE MODE");
    let added = 0;
    for (const row of rows) {
      const args = [row.shiftId, row.employeeId, row.date, row.minutes];
      const result = await db.query(
        `INSERT INTO sweepandgo_portal_field_shifts (shift_id, employee_id, work_date, duration_minutes)
         VALUES ($1,$2,$3,$4) ON CONFLICT (shift_id) DO NOTHING`, args
      );
      added += result.rowCount ?? 0;
      const same = await db.query(
        `SELECT 1 FROM sweepandgo_portal_field_shifts
         WHERE shift_id=$1 AND employee_id=$2 AND work_date=$3 AND duration_minutes=$4`, args
      );
      if (same.rowCount !== 1) throw new Error("Conflicting existing shift; all writes rolled back for review.");
    }
    await db.query("COMMIT");
    console.log(JSON.stringify({ status: "applied", reviewed: rows.length, added, alreadyPresent: rows.length - added, totalMinutes }));
  } catch (error) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    db.release();
    await pool.end();
  }
}

await run().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Shift import failed.");
  process.exitCode = 1;
});

