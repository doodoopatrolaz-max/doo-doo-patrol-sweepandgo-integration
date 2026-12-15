import type { DashboardDateRange } from "./dateRange.ts";
import type { DashboardRevenuePerHourMetrics } from "./types.ts";

export type CompletedJobRevenueInputRow = {
  payload: unknown;
  receivedAt?: unknown;
};

export type CompletedJobRevenueFactInputRow = {
  serviceDate?: unknown;
  technicianKey?: unknown;
  stopFingerprint?: unknown;
  jobStatus?: unknown;
  jobType?: unknown;
  allocatedServicePrice?: unknown;
  recordedDurationMinutes?: unknown;
  isSpray?: unknown;
  isInitial?: unknown;
};

type ParsedCompletedJob = {
  routeDate?: string;
  employeeId?: string;
  stopKey?: string;
  status: string;
  type: string;
  price?: number;
  durationMinutes?: number;
  isSpray: boolean;
  isInitial: boolean;
  isBoundary: boolean;
};

const SPRAY_PATTERN = /fresh poo|vipoo|king poo|spray|deodorizer|deodoriser|sanitize|sanitizer|doo doo destroyer/i;
const INITIAL_PATTERN = /\binitial\b|initial cleanup|initial clean|first cleanup|first clean|initial service/i;
const ONE_TIME_PATTERN = /\bone[_ -]?time\b|one time cleanup|one-time cleanup|single cleanup|single clean/i;
const CUSTOM_NON_RECURRING_PATTERN = /\bcustom\b|non[_ -]?recurring|special cleanup|manual cleanup|standalone cleanup/i;
const RECURRING_PATTERN = /\brecurring\b|reoccurring|weekly|bi-weekly|biweekly|monthly|regular plan|fresh poo|vipoo|king poo|spray|deodorizer|deodoriser|sanitize|sanitizer|doo doo destroyer/i;
const HARD_EXCLUDED_STATUS_PATTERN = /\b(missed|canceled|cancelled|incomplete|dispatched)\b/i;
const SKIPPED_STATUS_PATTERN = /\b(skip|skipped)\b/i;
const ROUTE_BOUNDARY_PATTERN = /^(start|finish|end)$/i;

export function calculateCompletedJobRevenueMetrics(
  rows: CompletedJobRevenueInputRow[],
  range: DashboardDateRange
): DashboardRevenuePerHourMetrics {
  return calculateParsedCompletedJobRevenueMetrics(rows
    .map(parseCompletedJob)
    .filter((job): job is ParsedCompletedJob => Boolean(job.routeDate))
    .filter((job) => job.routeDate! >= range.startDate && job.routeDate! <= range.endDate), range);
}

export function calculateCompletedJobRevenueMetricsFromFacts(
  rows: CompletedJobRevenueFactInputRow[],
  range: DashboardDateRange
): DashboardRevenuePerHourMetrics {
  return calculateParsedCompletedJobRevenueMetrics(rows.map((row) => ({
    routeDate: stringValue(row.serviceDate)?.slice(0, 10),
    employeeId: stringValue(row.technicianKey),
    stopKey: stringValue(row.stopFingerprint),
    status: (stringValue(row.jobStatus) ?? "unknown").toLowerCase(),
    type: (stringValue(row.jobType) ?? "").toLowerCase(),
    price: numberValue(row.allocatedServicePrice),
    durationMinutes: numberValue(row.recordedDurationMinutes),
    isSpray: booleanValue(row.isSpray),
    isInitial: booleanValue(row.isInitial),
    isBoundary: ROUTE_BOUNDARY_PATTERN.test((stringValue(row.jobType) ?? "").trim())
  })).filter((job) =>
    job.routeDate !== undefined
      && job.routeDate >= range.startDate
      && job.routeDate <= range.endDate
  ), range);
}

function calculateParsedCompletedJobRevenueMetrics(
  parsedJobs: ParsedCompletedJob[],
  _range: DashboardDateRange
): DashboardRevenuePerHourMetrics {
  const hardExcludedJobs = parsedJobs.filter(isHardExcludedJob);
  const productivityCandidates = parsedJobs.filter((job) => !isHardExcludedJob(job));
  const completedJobs = productivityCandidates.filter(isCompletedJob);
  const skippedJobs = productivityCandidates.filter(isSkippedJob);
  const completedMissingPriceRows = completedJobs.filter((job) => isRecurringJob(job) && job.price === undefined).length;
  const skippedRecurringMissingPriceRows = skippedJobs.filter((job) => isRecurringJob(job) && job.price === undefined).length;
  const missingPriceRows = completedMissingPriceRows + skippedRecurringMissingPriceRows;
  const initialCleanupJobs = completedJobs.filter(isInitialCleanupJob);
  const oneTimeCleanupJobs = completedJobs.filter(isOneTimeCleanupJob);
  const customNonRecurringJobs = completedJobs.filter(isCustomNonRecurringJob);
  const unknownClassificationJobs = completedJobs.filter((job) =>
    !isRecurringJob(job)
      && !isInitialCleanupJob(job)
      && !isOneTimeCleanupJob(job)
      && !isCustomNonRecurringJob(job)
  );
  const recurringCompletedJobs = completedJobs.filter((job) => isRecurringJob(job) && job.price !== undefined);
  const skippedRecurringJobs = skippedJobs.filter((job) => isRecurringJob(job) && job.price !== undefined);
  const recurringRevenueJobs = [...recurringCompletedJobs, ...skippedRecurringJobs];
  const stopGroups = groupJobsByStop(recurringCompletedJobs);
  const timedCompletedJobs = recurringCompletedJobs.filter((job) => (job.durationMinutes ?? 0) > 0);
  const completedRecurringRevenue = recurringCompletedJobs.reduce((sum, job) => sum + (job.price ?? 0), 0);
  const skippedRecurringRevenue = skippedRecurringJobs.reduce((sum, job) => sum + (job.price ?? 0), 0);
  const serviceRevenue = completedRecurringRevenue + skippedRecurringRevenue;
  const serviceMinutes = timedCompletedJobs.reduce((sum, job) => sum + (job.durationMinutes ?? 0), 0);
  const serviceHours = serviceMinutes / 60;
  const completedStopKeys = new Set(recurringCompletedJobs.map(stopGroupKey));
  const scoopSprayCombinedStopGroups = [...stopGroups.values()].filter((jobs) =>
    jobs.some((job) => job.isSpray) && jobs.some((job) => !job.isSpray && !job.isInitial)
  ).length;
  const zeroDurationRows = recurringCompletedJobs.filter((job) => (job.durationMinutes ?? 0) <= 0);
  const zeroDurationRowsAttachedToValidStop = zeroDurationRows.filter((job) =>
    stopGroups.get(stopGroupKey(job))?.some((groupJob) => (groupJob.durationMinutes ?? 0) > 0)
  ).length;
  const zeroDurationRowsExcluded = 0;
  const sprayRevenue = recurringRevenueJobs
    .filter((job) => job.isSpray)
    .reduce((sum, job) => sum + (job.price ?? 0), 0);
  const scoopingRevenue = recurringRevenueJobs
    .filter((job) => !job.isSpray && !job.isInitial)
    .reduce((sum, job) => sum + (job.price ?? 0), 0);
  const initialCleanupHoursExcluded = serviceHoursFor(initialCleanupJobs);
  const oneTimeCleanupHoursExcluded = serviceHoursFor(oneTimeCleanupJobs);
  const customNonRecurringHoursExcluded = serviceHoursFor(customNonRecurringJobs);
  const nonRecurringServiceHoursExcluded = initialCleanupHoursExcluded
    + oneTimeCleanupHoursExcluded
    + customNonRecurringHoursExcluded;

  return {
    rawCompletedJobRows: parsedJobs.length,
    completedWorkDates: [...new Set(completedJobs.flatMap((job) => job.routeDate ? [job.routeDate] : []))].sort(),
    completedWorkTechnicianDates: [...new Set(completedJobs.flatMap((job) =>
      job.routeDate && job.employeeId && /^\d+$/.test(job.employeeId) && job.employeeId !== "5528"
        ? [job.routeDate + "|" + job.employeeId] : []))].sort(),
    eligibleRows: recurringRevenueJobs.length,
    excludedRows: hardExcludedJobs.length,
    sameStopGroupsCreated: completedStopKeys.size,
    scoopSprayCombinedStopGroups,
    zeroDurationRows: zeroDurationRows.length,
    zeroDurationRowsAttachedToValidStop,
    zeroDurationRowsExcluded,
    missingPriceRows,
    nonRecurringRowsExcluded: initialCleanupJobs.length + oneTimeCleanupJobs.length + customNonRecurringJobs.length,
    initialCleanupRowsExcluded: initialCleanupJobs.length,
    oneTimeCleanupRowsExcluded: oneTimeCleanupJobs.length,
    customNonRecurringRowsExcluded: customNonRecurringJobs.length,
    unknownClassificationRowsExcluded: unknownClassificationJobs.length,
    nonRecurringServiceHoursExcluded: roundMoney(nonRecurringServiceHoursExcluded),
    initialCleanupHoursExcluded: roundMoney(initialCleanupHoursExcluded),
    oneTimeCleanupHoursExcluded: roundMoney(oneTimeCleanupHoursExcluded),
    customNonRecurringHoursExcluded: roundMoney(customNonRecurringHoursExcluded),
    completedRecurringRevenue: roundMoney(completedRecurringRevenue),
    skippedRecurringRevenue: roundMoney(skippedRecurringRevenue),
    skippedRecurringJobs: skippedRecurringJobs.length,
    skippedRecurringMissingPriceRows,
    missedCanceledDispatchedRowsExcluded: hardExcludedJobs.length,
    serviceRevenue: roundMoney(serviceRevenue),
    fieldAssignedRecurringRevenue: recurringRevenueJobs.every((job) => Boolean(job.employeeId))
      ? roundMoney(recurringRevenueJobs.filter((job) => job.employeeId !== "5528").reduce((sum, job) => sum + (job.price ?? 0), 0))
      : undefined,
    fieldCleanupHoursExcluded: {
      initial: roundMoney(serviceHoursFor(initialCleanupJobs.filter((job) => job.employeeId !== "5528"))),
      oneTime: roundMoney(serviceHoursFor(oneTimeCleanupJobs.filter((job) => job.employeeId !== "5528"))),
      custom: roundMoney(serviceHoursFor(customNonRecurringJobs.filter((job) => job.employeeId !== "5528")))
    },
    serviceHours: roundMoney(serviceHours),
    completedJobs: recurringCompletedJobs.length,
    completedStops: completedStopKeys.size,
    pricedCompletedJobs: recurringCompletedJobs.length,
    timedCompletedJobs: timedCompletedJobs.length,
    zeroDurationRevenueJobs: zeroDurationRows.length,
    scoopingRevenue: roundMoney(scoopingRevenue),
    sprayRevenue: roundMoney(sprayRevenue),
    initialCleanupRevenue: 0,
    revenuePerStop: completedStopKeys.size > 0 ? roundMoney(serviceRevenue / completedStopKeys.size) : null,
    averageMinutesPerStop: completedStopKeys.size > 0 ? roundMoney(serviceMinutes / completedStopKeys.size) : null,
    status: serviceRevenue > 0 && serviceHours > 0 ? "available" : "unavailable",
    unavailableReason: parsedJobs.length === 0
      ? "No stored Sweep&Go completed job rows were available for the selected range."
      : serviceHours <= 0
        ? "Stored completed job rows did not include usable positive service duration."
        : serviceRevenue <= 0
          ? "Stored completed job rows did not include usable positive service revenue."
          : undefined
  };
}

function isRecurringJob(job: ParsedCompletedJob): boolean {
  return !isInitialCleanupJob(job)
    && !isOneTimeCleanupJob(job)
    && !isCustomNonRecurringJob(job)
    && (RECURRING_PATTERN.test(job.type) || job.isSpray);
}

function isInitialCleanupJob(job: ParsedCompletedJob): boolean {
  return job.isInitial || INITIAL_PATTERN.test(job.type);
}

function isOneTimeCleanupJob(job: ParsedCompletedJob): boolean {
  return ONE_TIME_PATTERN.test(job.type);
}

function isCustomNonRecurringJob(job: ParsedCompletedJob): boolean {
  return CUSTOM_NON_RECURRING_PATTERN.test(job.type);
}

function serviceHoursFor(jobs: ParsedCompletedJob[]): number {
  return jobs.reduce((sum, job) => sum + Math.max(0, job.durationMinutes ?? 0), 0) / 60;
}

function isCompletedJob(job: ParsedCompletedJob): boolean {
  return job.status === "completed" && !SKIPPED_STATUS_PATTERN.test(job.type);
}

function isSkippedJob(job: ParsedCompletedJob): boolean {
  return SKIPPED_STATUS_PATTERN.test(job.status) || SKIPPED_STATUS_PATTERN.test(job.type);
}

function groupJobsByStop(jobs: ParsedCompletedJob[]): Map<string, ParsedCompletedJob[]> {
  const groups = new Map<string, ParsedCompletedJob[]>();
  for (const job of jobs) {
    const key = stopGroupKey(job);
    groups.set(key, [...(groups.get(key) ?? []), job]);
  }
  return groups;
}

function stopGroupKey(job: ParsedCompletedJob): string {
  return [job.employeeId ?? "unknown", job.routeDate, job.stopKey ?? "unknown"].join(":");
}

function parseCompletedJob(row: CompletedJobRevenueInputRow): ParsedCompletedJob {
  const payload = record(row.payload);
  const data = record(payload.data);
  const routeDate = routeDateFor(data, row.receivedAt);
  const status = (stringValue(data.status_name) ?? stringValue(data.status) ?? "completed").toLowerCase();
  const type = (stringValue(data.type) ?? stringValue(data.job_type) ?? "").toLowerCase();
  const classificationText = [
    data.type,
    data.job_type,
    data.pricing_plan_name,
    data.service_plan_name,
    data.service_label
  ].map((value) => stringValue(value) ?? "").join(" ");

  return {
    routeDate,
    employeeId: stringValue(data.assigned_to_id) ?? stringValue(data.employee_id),
    stopKey: stringValue(data.client_location_id)
      ?? stringValue(data.client_id)
      ?? stringValue([stringValue(data.first_name), stringValue(data.last_name)].filter(Boolean).join(" ").toLowerCase())
      ?? stringValue(data.job_id)
      ?? stringValue(data.id),
    status,
    type,
    price: moneyValue(data.price),
    durationMinutes: durationMinutes(data.duration) ?? durationBetween(data.start_time, data.end_time),
    isSpray: SPRAY_PATTERN.test(classificationText),
    isInitial: INITIAL_PATTERN.test(classificationText),
    isBoundary: ROUTE_BOUNDARY_PATTERN.test(type.trim())
  };
}

function isHardExcludedJob(job: ParsedCompletedJob): boolean {
  return job.isBoundary
    || HARD_EXCLUDED_STATUS_PATTERN.test(job.status)
    || HARD_EXCLUDED_STATUS_PATTERN.test(job.type)
    || (!isCompletedJob(job) && !isSkippedJob(job));
}

function routeDateFor(data: Record<string, unknown>, receivedAt: unknown): string | undefined {
  const explicitDate = stringValue(data.date)?.slice(0, 10);
  if (explicitDate && /^\d{4}-\d{2}-\d{2}$/.test(explicitDate)) {
    return explicitDate;
  }
  const received = stringValue(receivedAt)?.slice(0, 10);
  return received && /^\d{4}-\d{2}-\d{2}$/.test(received) ? received : undefined;
}

function durationMinutes(value: unknown): number | undefined {
  const raw = stringValue(value);
  if (!raw) {
    return undefined;
  }
  const parts = raw.split(":").map((part) => Number(part));
  if (parts.length === 2 && parts.every(Number.isFinite)) {
    return parts[0] * 60 + parts[1];
  }
  if (parts.length === 3 && parts.every(Number.isFinite)) {
    return parts[0] * 60 + parts[1] + parts[2] / 60;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function durationBetween(start: unknown, end: unknown): number | undefined {
  const startParts = timeParts(start);
  const endParts = timeParts(end);
  if (!startParts || !endParts) {
    return undefined;
  }
  const startMinutes = startParts.hours * 60 + startParts.minutes + startParts.seconds / 60;
  const endMinutes = endParts.hours * 60 + endParts.minutes + endParts.seconds / 60;
  return endMinutes >= startMinutes ? endMinutes - startMinutes : undefined;
}

function timeParts(value: unknown): { hours: number; minutes: number; seconds: number } | undefined {
  const raw = stringValue(value);
  const match = raw?.match(/(\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!match) {
    return undefined;
  }
  return {
    hours: Number(match[1]),
    minutes: Number(match[2]),
    seconds: Number(match[3] ?? 0)
  };
}

function moneyValue(value: unknown): number | undefined {
  const raw = stringValue(value);
  if (!raw) {
    return undefined;
  }
  const parsed = Number(raw.replace(/[^0-9.-]/g, ""));
  return Number.isFinite(parsed) ? parsed : undefined;
}

function numberValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  return moneyValue(value);
}

function booleanValue(value: unknown): boolean {
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    return value === 1;
  }
  if (typeof value === "string") {
    return ["1", "true", "yes"].includes(value.toLowerCase());
  }
  return false;
}

function stringValue(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) {
    return value.trim();
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return undefined;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}
