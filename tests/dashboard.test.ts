import assert from "node:assert/strict";
import fs from "node:fs";
import { Readable } from "node:stream";
import { describe, it } from "node:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AppConfig } from "../src/config.ts";
import { parseDashboardDateRange } from "../src/dashboard/dateRange.ts";
import { renderDashboard } from "../src/dashboard/render.ts";
import { EmptyDashboardDataSource, PostgresDashboardDataSource } from "../src/dashboard/service.ts";
import { calculateCompletedJobRevenueMetrics } from "../src/dashboard/serviceRevenue.ts";
import { emptyDetailedSourceBreakdown } from "../src/dashboard/sourceAttribution.ts";
import type { DashboardData, DashboardDataSource, DashboardSummary } from "../src/dashboard/types.ts";
import { createRequestHandler } from "../src/http/app.ts";
import { InMemoryWebhookEventStore } from "../src/webhooks/inMemoryStore.ts";

class FakePool {
  readonly queries: Array<{ sql: string; params: unknown[] }> = [];

  async query(sql: string, params: unknown[] = []) {
    this.queries.push({ sql, params });
    if (sql.includes("has_successful_sync")) {
      return {
        rows: [{
          has_successful_sync: true,
          has_historical_performance: true,
          latest_status: "completed"
        }]
      };
    }
    if (sql.includes("FROM daily_ad_performance")) {
      return { rows: [{ meta_spend: 100, google_spend: 50 }] };
    }
    if (sql.includes("matched_future_conversion_source_rows")) {
      return { rows: [] };
    }
    if (sql.includes("COUNT(*) FILTER") && sql.includes("FROM lead_customer_matches")) {
      return {
        rows: [{
          facebook_future_lead_month_credit: 0,
          website_future_lead_month_credit: 0,
          other_unknown_future_lead_month_credit: 0,
          total_future_lead_month_credit: 0,
          manual_review: 1
        }]
      };
    }
    if (sql.includes("direct_signup_reporting_leads")) {
      return { rows: [] };
    }
    if (sql.includes("recurring_customer_same_day_identity_keys")) {
      return { rows: [] };
    }
    if (sql.includes("one_time_cleanup_reporting_rows")) {
      return { rows: [] };
    }
    if (sql.includes("FROM opportunities") && sql.includes("original_lead_source,") && sql.includes("pipeline_name")) {
      return {
        rows: [
          ...Array.from({ length: 7 }, () => ({ original_lead_source: "facebook", source: "facebook", metadata: { workflowLeadSource: "facebook" }, pipeline_name: "New Lead to Onboarding", stage_name: "Facebook New Lead" })),
          ...Array.from({ length: 10 }, () => ({ original_lead_source: "website", source: "website", metadata: { workflowLeadSource: "website" }, pipeline_name: "New Lead to Onboarding", stage_name: "Website Quote Lead" }))
        ]
      };
    }
    if (sql.includes("FROM customers c") && sql.includes("c.first_recurring_date BETWEEN")) {
      return {
        rows: Array.from({ length: 3 }, () => ({
          source: "website",
          source_raw: "website",
          metadata: {},
          monthly_recurring_revenue: 30,
          source_evidence: []
        }))
      };
    }
    if (sql.includes("FROM customers c")) {
      return {
        rows: [{
          active_clients: 4,
          active_mrr: 316,
          priced_active_clients: 4,
          latest_sweepandgo_sync_started_at: "2026-06-22T11:00:00.000Z"
        }]
      };
    }
    if (sql.includes("active_at_start")) {
      return { rows: [{ active_at_start: 20 }] };
    }
    if (sql.includes("FROM cancellations")) {
      return {
        rows: [{
          counted_cancellations: 1,
          raw_cancellation_rows: 3,
          unique_cancellation_candidates: 2,
          duplicate_rows_excluded: 1,
          subscription_only_active_excluded: 1,
          pause_rows_excluded: 0,
          needs_review: 0
        }]
      };
    }
    if (sql.includes("event_type = 'job:completed'")) {
      return {
        rows: [
          { receivedAt: "2026-06-01T12:00:00.000Z", payload: { data: { date: "2026-06-01", status_name: "completed", type: "recurring", assigned_to_id: 1, client_id: "yard-1", price: "60.00", duration: "00:30" } } },
          { receivedAt: "2026-06-01T12:05:00.000Z", payload: { data: { date: "2026-06-01", status_name: "completed", type: "recurring", assigned_to_id: 1, client_id: "yard-1", pricing_plan_name: "Fresh Poo", price: "20.00", duration: "00:00" } } },
          { receivedAt: "2026-06-01T12:10:00.000Z", payload: { data: { date: "2026-06-01", status_name: "skipped", type: "recurring", assigned_to_id: 1, client_id: "yard-2", price: "50.00", duration: "00:10" } } }
        ]
      };
    }
    return { rows: [] };
  }
}

function strongPriorSourceCustomer(email: string, matchedLeadSourceEvidence: Array<Record<string, unknown>>): Record<string, unknown> {
  return {
    source: "unknown",
    source_raw: "Other",
    metadata: {},
    monthly_recurring_revenue: null,
    dashboard_email: email,
    source_evidence: [{
      source: "other",
      source_raw: "Other",
      source_provider: "sweepandgo_new_client_email",
      evidence: { how_heard_about_us: "Other" }
    }],
    matched_lead_source_evidence: matchedLeadSourceEvidence
  };
}

class GoogleSpendPool extends FakePool {
  private readonly input: {
    metaSpend: number;
    googleSpend: number;
    hasSuccessfulSync: boolean;
    hasHistoricalPerformance: boolean;
    latestStatus?: string;
  };

  constructor(
    input: {
      metaSpend: number;
      googleSpend: number;
      hasSuccessfulSync: boolean;
      hasHistoricalPerformance: boolean;
      latestStatus?: string;
    }
  ) {
    super();
    this.input = input;
  }

  override async query(sql: string, params: unknown[] = []) {
    this.queries.push({ sql, params });
    if (sql.includes("has_successful_sync")) {
      return {
        rows: [{
          has_successful_sync: this.input.hasSuccessfulSync,
          has_historical_performance: this.input.hasHistoricalPerformance,
          latest_status: this.input.latestStatus
        }]
      };
    }
    if (sql.includes("FROM daily_ad_performance")) {
      return { rows: [{ meta_spend: this.input.metaSpend, google_spend: this.input.googleSpend }] };
    }
    return await super.query(sql, params);
  }
}

class CampaignPerformancePool extends FakePool {
  private readonly input: {
    spend: number;
    clicks: number;
    conversions: number;
    dashboardLeads: number;
  };

  constructor(input: { spend: number; clicks: number; conversions: number; dashboardLeads: number }) {
    super();
    this.input = input;
  }

  override async query(sql: string, params: unknown[] = []) {
    this.queries.push({ sql, params });
    if (sql.includes("COUNT(DISTINCT external_campaign_id)") && sql.includes("ad_platform_conversions")) {
      return {
        rows: [{
          provider: "google_ads",
          campaign_count: 2,
          spend: this.input.spend,
          impressions: 1000,
          clicks: this.input.clicks,
          leads: 0,
          conversions: Math.floor(this.input.conversions),
          ad_platform_conversions: this.input.conversions
        }]
      };
    }
    if (sql.includes("FROM opportunities") && sql.includes("original_lead_source,") && sql.includes("pipeline_name")) {
      return {
        rows: Array.from({ length: this.input.dashboardLeads }, () => ({
          original_lead_source: "website",
          source: "website_paid",
          metadata: { utm_medium: "cpc" },
          pipeline_name: "New Lead to Onboarding",
          stage_name: "Website Quote Lead"
        }))
      };
    }
    return await super.query(sql, params);
  }
}

class ActiveRosterSnapshotPool extends FakePool {
  override async query(sql: string, params: unknown[] = []) {
    this.queries.push({ sql, params });
    if (sql.includes("to_regclass('public.sweepandgo_active_roster_snapshots')")) {
      return { rows: [{ table_name: "sweepandgo_active_roster_snapshots" }] };
    }
    if (sql.includes("FROM sweepandgo_active_roster_snapshots")) {
      return {
        rows: [{
          active_client_count: 258,
          derived_active_recurring_count: 183,
          updated_at: "2026-07-18T11:00:00.000Z"
        }]
      };
    }
    if (sql.includes("FROM customers c")) {
      return {
        rows: [{
          active_mrr: 0,
          priced_active_clients: 0
        }]
      };
    }
    return await super.query(sql, params);
  }
}

class CompletedJobsFactPool extends FakePool {
  override async query(sql: string, params: unknown[] = []) {
    this.queries.push({ sql, params });
    if (sql.includes("to_regclass('public.sweepandgo_completed_jobs')")) {
      return { rows: [{ table_name: "sweepandgo_completed_jobs" }] };
    }
    if (sql.includes("FROM sweepandgo_completed_jobs")) {
      return {
        rows: [
          {
            serviceDate: "2026-07-01",
            technicianKey: "tech-1",
            stopFingerprint: "stop-1",
            jobStatus: "completed",
            jobType: "recurring",
            allocatedServicePrice: 60,
            recordedDurationMinutes: 30,
            isSpray: false,
            isInitial: false
          },
          {
            serviceDate: "2026-07-01",
            technicianKey: "tech-1",
            stopFingerprint: "stop-1",
            jobStatus: "completed",
            jobType: "recurring",
            allocatedServicePrice: 20,
            recordedDurationMinutes: 0,
            isSpray: true,
            isInitial: false
          },
          {
            serviceDate: "2026-07-01",
            technicianKey: "tech-1",
            stopFingerprint: "stop-2",
            jobStatus: "skipped",
            jobType: "recurring",
            allocatedServicePrice: 50,
            recordedDurationMinutes: 15,
            isSpray: false,
            isInitial: false
          }
        ]
      };
    }
    return await super.query(sql, params);
  }
}

class CompletedJobsWithShiftPool extends CompletedJobsFactPool {
  override async query(sql: string, params: unknown[] = []) {
    this.queries.push({ sql, params });
    if (sql.includes("event_type IN ('payroll:shift_info'")) {
      return {
        rows: [
          payrollShiftRow({ employee_id: 9638, shift_id: 101, shift_date: "2026-07-01", duration_time: 120 }, "2026-07-01T18:00:00.000Z"),
          payrollShiftRow({ employee_id: 9638, shift_id: 101, shift_date: "2026-07-01", duration_time: 120 }, "2026-07-01T18:01:00.000Z"),
          payrollShiftRow({ employee_id: 5501, shift_id: 102, shift_date: "2026-07-01", duration_time: "01:30" }, "2026-07-01T18:02:00.000Z")
        ]
      };
    }
    return await super.query(sql, params);
  }
}

class SyncHealthPool {
  async query(sql: string) {
    if (sql.includes("FROM sync_runs")) {
      return {
        rows: [{
          provider: "sweepandgo",
          status: "completed",
          started_at: "2000-01-01T00:00:00.000Z",
          completed_at: "2000-01-01T00:01:00.000Z",
          records_read: 60,
          records_written: 60
        }]
      };
    }
    if (sql.includes("FROM unified_webhook_events")) {
      return { rows: [{ provider: "sweepandgo", recent_events: 0, failed_events: 0 }] };
    }
    if (sql.includes("FROM reconciliation_issues")) {
      return { rows: [{ open_reconciliation_issues: 0 }] };
    }
    return { rows: [] };
  }
}

const summaryOnlyDataSource: DashboardDataSource = {
  async getSummary(range) {
    return {
      range,
      totalAdSpend: 10,
      metaSpend: 10,
      googleSpend: 0,
      googleAdsStatus: {
        connected: true,
        latestStatus: "completed",
        latestFailed: false,
        hasHistoricalPerformance: true
      },
      facebookLeads: 1,
      websiteLeads: 0,
      otherLeads: 0,
      leadBreakdown: { facebook: 1, website: 0, other: 0, unknown: 0 },
      leadSourceBreakdown: { ...emptyDetailedSourceBreakdown(), facebook: 1 },
      totalLeads: 1,
      totalActiveClients: 12,
      totalActiveClientsSource: "Sweep&Go BI customers where status is active and at least one recurring service is present.",
      totalActiveClientsAsOf: "2026-06-22T11:00:00.000Z",
      totalActiveClientsNeedsVerification: false,
      oneTimeCleanups: 0,
      oneTimeCleanupsReason: "One-time cleanup signups in the selected range. Separate from recurring active clients.",
      oneTimeCleanupMetrics: {
        rawRows: 0,
        dedupedCount: 0,
        duplicateGroups: 0,
        duplicateRowsRemoved: 0,
        sourceBreakdown: emptyDetailedSourceBreakdown()
      },
      oneTimeCleanupSourceBreakdown: emptyDetailedSourceBreakdown(),
      newRecurringCustomers: 0,
      newRecurringCustomerBreakdown: { facebook: 0, website: 0, other: 0, unknown: 0 },
      newRecurringCustomerSourceBreakdown: emptyDetailedSourceBreakdown(),
      costPerLead: 10,
      costPerNewRecurringCustomer: null,
      costPerNewRecurringCustomerStatus: "no_new_customers",
      costPerNewRecurringCustomerNote: "No new customers",
      estimatedActiveMrr: null,
      estimatedActiveMrrReason: undefined,
      averageMonthlyTicket: 92,
      averageMonthlyTicketReason: "Temporary configured constant. Update the dashboard config when the business chooses a new average ticket.",
      estimatedMrrAdded: null,
      cancellations: 0,
      cancellationMetrics: {
        countedCancellations: 0,
        rawCancellationRows: 0,
        uniqueCancellationCandidates: 0,
        duplicateRowsExcluded: 0,
        subscriptionOnlyActiveExcluded: 0,
        pauseRowsExcluded: 0,
        needsReview: 0
      },
      churnRate: 0,
      churnRateDenominator: 12,
      churnRateReason: "Cancellations divided by 12 customers active at the start of the selected range.",
      lifetimeValue: null,
      lifetimeValueReason: "Lifetime value unavailable when churn is zero or unavailable.",
      averageRevenuePerHour: null,
      averageRevenuePerHourReason: "No stored Sweep&Go completed job rows were available for the selected range.",
      revenuePerHourMetrics: {
        rawCompletedJobRows: 0,
        eligibleRows: 0,
        excludedRows: 0,
        sameStopGroupsCreated: 0,
        scoopSprayCombinedStopGroups: 0,
        zeroDurationRows: 0,
        zeroDurationRowsAttachedToValidStop: 0,
        zeroDurationRowsExcluded: 0,
        missingPriceRows: 0,
        nonRecurringRowsExcluded: 0,
        initialCleanupRowsExcluded: 0,
        oneTimeCleanupRowsExcluded: 0,
        customNonRecurringRowsExcluded: 0,
        unknownClassificationRowsExcluded: 0,
        nonRecurringServiceHoursExcluded: 0,
        initialCleanupHoursExcluded: 0,
        oneTimeCleanupHoursExcluded: 0,
        customNonRecurringHoursExcluded: 0,
        completedRecurringRevenue: 0,
        skippedRecurringRevenue: 0,
        skippedRecurringJobs: 0,
        skippedRecurringMissingPriceRows: 0,
        missedCanceledDispatchedRowsExcluded: 0,
        serviceRevenue: 0,
        serviceHours: 0,
        completedJobs: 0,
        completedStops: 0,
        pricedCompletedJobs: 0,
        timedCompletedJobs: 0,
        zeroDurationRevenueJobs: 0,
        scoopingRevenue: 0,
        sprayRevenue: 0,
        initialCleanupRevenue: 0,
        revenuePerStop: null,
        averageMinutesPerStop: null,
        status: "unavailable",
        unavailableReason: "No stored Sweep&Go completed job rows were available for the selected range."
      },
      averageRevenuePerShiftHour: null,
      averageRevenuePerShiftHourReason: "No stored Sweep&Go payroll shift rows were available for the selected range.",
      revenuePerShiftHourMetrics: {
        serviceRevenue: 0,
        shiftHours: 0,
        unadjustedShiftHours: 0,
        initialCleanupHoursSubtracted: 0,
        oneTimeCleanupHoursSubtracted: 0,
        otherNonRecurringHoursSubtracted: 0,
        rawShiftRows: 0,
        dedupedShiftRows: 0,
        duplicateShiftRowsExcluded: 0,
        technicianShiftHours: [],
        revenuePerShiftHour: null,
        status: "unavailable",
        unavailableReason: "No stored Sweep&Go payroll shift rows were available for the selected range."
      },
      priorPeriodLeadConversions: 0,
      netRecurringCustomerGrowth: 0,
      closeRate: null,
      closeRateMetrics: {
        facebookMatchedConversions: 0,
        websiteMatchedConversions: 0,
        totalMatchedConversions: 0,
        manualReviewConversions: 0,
        directSignupReportingLeads: 0,
        oneTimeCleanupReportingLeads: 0,
        oneTimeCleanupConversions: 0,
        facebookPriorPeriodLeadConversions: 0,
        websitePriorPeriodLeadConversions: 0,
        totalPriorPeriodLeadConversions: 0,
        facebookCloseRate: null,
        websiteCloseRate: null,
        otherUnknownCloseRate: null,
        totalCloseRate: null,
        sourceBreakdown: {
          website_paid: { leads: 0, conversions: 0, closeRate: null },
          website_organic: { leads: 0, conversions: 0, closeRate: null },
          facebook: { leads: 0, conversions: 0, closeRate: null },
          referral: { leads: 0, conversions: 0, closeRate: null },
          truck_wrap: { leads: 0, conversions: 0, closeRate: null },
          other_unknown: { leads: 0, conversions: 0, closeRate: null }
        },
        costPerNewCustomerStatus: "no_new_customers"
      },
      dataNotes: ["Average Monthly Ticket is currently configured at $92.00."]
    } satisfies DashboardSummary;
  },
  async getTrends() {
    return [];
  },
  async getSources() {
    return {
      leadSources: [],
      campaignPerformance: [],
      unmatchedLeads: { count: 0, note: "Lead to customer matching is coming next." },
      matchingStatus: "Lead to customer matching: coming next"
    };
  },
  async getSyncHealth() {
    return { rows: [] };
  }
};

describe("dashboard date ranges", () => {
  const now = new Date("2026-06-22T12:00:00.000Z");

  it("parses today, yesterday, last 7 days, month presets, and custom ranges in Arizona time", () => {
    assert.deepEqual(parseDashboardDateRange({ range: "today" }, now).startDate, "2026-06-22");
    assert.deepEqual(parseDashboardDateRange({ range: "yesterday" }, now).startDate, "2026-06-21");
    assert.deepEqual(parseDashboardDateRange({ range: "last7" }, now).startDate, "2026-06-16");
    assert.deepEqual(parseDashboardDateRange({ range: "thisMonth" }, now).startDate, "2026-06-01");
    assert.deepEqual(parseDashboardDateRange({ range: "lastMonth" }, now), {
      key: "lastMonth",
      label: "Last month",
      startDate: "2026-05-01",
      endDate: "2026-05-31",
      timeZone: "America/Phoenix"
    });
    assert.deepEqual(parseDashboardDateRange({ range: "custom", start: "2026-06-01", end: "2026-06-07" }, now), {
      key: "custom",
      label: "Custom",
      startDate: "2026-06-01",
      endDate: "2026-06-07",
      timeZone: "America/Phoenix"
    });
  });

  it("falls back to last 7 days when a custom range is invalid", () => {
    const parsed = parseDashboardDateRange({ range: "custom", start: "2026-06-10", end: "2026-06-01" }, now);
    assert.equal(parsed.key, "last7");
    assert.equal(parsed.startDate, "2026-06-16");
  });
});

describe("dashboard KPI aggregation", () => {
  it("calculates summary KPIs from aggregate ad, lead, customer, and cancellation rows", async () => {
    const pool = new FakePool();
    const service = new PostgresDashboardDataSource(pool);
    const summary = await service.getSummary(parseDashboardDateRange({ range: "custom", start: "2026-06-01", end: "2026-06-07" }));

    assert.equal(summary.metaSpend, 100);
    assert.equal(summary.googleSpend, 50);
    assert.equal(summary.googleAdsStatus.connected, true);
    assert.equal(summary.totalAdSpend, 150);
    assert.equal(summary.facebookLeads, 7);
    assert.equal(summary.websiteLeads, 10);
    assert.equal(summary.otherLeads, 0);
    assert.deepEqual(summary.leadBreakdown, { facebook: 7, website: 10, other: 0, unknown: 0 });
    assert.deepEqual(summary.leadSourceBreakdown, {
      website_paid: 0,
      website_organic: 10,
      facebook: 7,
      referral: 0,
      truck_wrap: 0,
      other_unknown: 0
    });
    assert.equal(summary.totalLeads, 17);
    assert.equal(summary.totalActiveClients, 4);
    assert.equal(summary.totalActiveClientsNeedsVerification, false);
    assert.equal(summary.totalActiveClientsAsOf, "2026-06-22T11:00:00.000Z");
    assert.equal(summary.oneTimeCleanups, 0);
    assert.deepEqual(summary.oneTimeCleanupSourceBreakdown, emptyDetailedSourceBreakdown());
    assert.equal(summary.oneTimeCleanupsReason, "One-time cleanup signups in the selected range. Separate from recurring active clients.");
    assert.equal(summary.newRecurringCustomers, 3);
    assert.deepEqual(summary.newRecurringCustomerBreakdown, { facebook: 0, website: 3, other: 0, unknown: 0 });
    assert.deepEqual(summary.newRecurringCustomerSourceBreakdown, {
      website_paid: 0,
      website_organic: 3,
      facebook: 0,
      referral: 0,
      truck_wrap: 0,
      other_unknown: 0
    });
    assert.equal(summary.costPerLead, 8.82);
    assert.equal(summary.costPerNewRecurringCustomer, 50);
    assert.equal(summary.costPerNewRecurringCustomerStatus, "available");
    assert.equal(summary.costPerNewRecurringCustomerNote, "Ad spend divided by new recurring customers");
    assert.equal(summary.estimatedActiveMrr, null);
    assert.equal(summary.averageMonthlyTicket, 92);
    assert.equal(summary.estimatedMrrAdded, 90);
    assert.equal(summary.cancellations, 1);
    assert.deepEqual(summary.cancellationMetrics, {
      countedCancellations: 1,
      rawCancellationRows: 3,
      uniqueCancellationCandidates: 2,
      duplicateRowsExcluded: 1,
      subscriptionOnlyActiveExcluded: 1,
      pauseRowsExcluded: 0,
      needsReview: 0
    });
    assert.equal(summary.churnRate, 5);
    assert.equal(summary.churnRateDenominator, 20);
    assert.equal(summary.lifetimeValue, 1840);
    assert.equal(summary.averageRevenuePerHour, 260);
    assert.equal(summary.averageRevenuePerHourReason, "Recurring earned revenue, including paid skipped recurring jobs, divided by adjusted recurring service time. Initial and one-time cleanups are excluded.");
    assert(summary.dataNotes.includes("Revenue Per Recurring Service Hour uses recurring earned revenue, including paid skipped recurring jobs, divided by adjusted recurring service time. Initial, one-time, custom, missed, canceled, dispatched, and missing-price jobs are excluded."));
    assert.equal(summary.revenuePerHourMetrics.completedRecurringRevenue, 80);
    assert.equal(summary.revenuePerHourMetrics.skippedRecurringRevenue, 50);
    assert.equal(summary.revenuePerHourMetrics.skippedRecurringJobs, 1);
    assert.equal(summary.revenuePerHourMetrics.serviceRevenue, 130);
    assert.equal(summary.revenuePerHourMetrics.serviceHours, 0.5);
    assert.equal(summary.revenuePerHourMetrics.completedStops, 1);
    assert.equal(summary.revenuePerHourMetrics.sprayRevenue, 20);
    assert.equal(summary.revenuePerHourMetrics.zeroDurationRevenueJobs, 1);
    assert.equal(summary.netRecurringCustomerGrowth, 2);
    assert.equal(summary.closeRateMetrics.facebookMatchedConversions, 0);
    assert.equal(summary.closeRateMetrics.websiteMatchedConversions, 3);
    assert.equal(summary.closeRateMetrics.totalMatchedConversions, 3);
    assert.equal(summary.closeRateMetrics.manualReviewConversions, 1);
    assert.equal(summary.closeRateMetrics.facebookCloseRate, 0);
    assert.equal(summary.closeRateMetrics.websiteCloseRate, 30);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.website_organic.closeRate, 30);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.website_paid.closeRate, 0);
    assert.equal(summary.closeRateMetrics.totalCloseRate, 17.65);
    assert(summary.dataNotes.some((note) => note.includes("manual review rows are not counted")));
    assert(summary.dataNotes.some((note) => note.includes("Cancellation quality check")));
    assert(!summary.dataNotes.some((note) => note.includes("Google Ads is not connected yet")));
    const leadQueries = pool.queries.filter((query) =>
      query.sql.includes("FROM opportunities")
      && query.sql.includes("original_lead_date")
      && query.sql.includes("SELECT o.original_lead_source")
    );
    assert(leadQueries.some((query) => query.sql.includes("reporting_exclusions")));
    assert(leadQueries.every((query) => query.sql.includes("AT TIME ZONE 'America/Phoenix'")));
    assert(leadQueries.every((query) => !query.sql.includes("ILIKE")));
  });

  it("excludes subscription cancellations from churn review when open recurring service evidence remains", async () => {
    class SubscriptionModificationPool extends FakePool {
      override async query(sql: string, params: unknown[] = []) {
        this.queries.push({ sql, params });
        if (sql.includes("FROM cancellations")) {
          assert(sql.includes("has_open_recurring_service"));
          assert(sql.includes("has_subscription_cancel_signal"));
          assert(sql.includes("customer_services cs"));
          return {
            rows: [{
              counted_cancellations: 0,
              raw_cancellation_rows: 1,
              unique_cancellation_candidates: 1,
              duplicate_rows_excluded: 0,
              subscription_only_active_excluded: 1,
              pause_rows_excluded: 0,
              needs_review: 0
            }]
          };
        }
        return await super.query(sql, params);
      }
    }

    const summary = await new PostgresDashboardDataSource(new SubscriptionModificationPool())
      .getSummary(parseDashboardDateRange({ range: "custom", start: "2026-09-02", end: "2026-09-02" }));

    assert.equal(summary.cancellations, 0);
    assert.equal(summary.cancellationMetrics.needsReview, 0);
    assert.equal(summary.cancellationMetrics.subscriptionOnlyActiveExcluded, 1);
    assert.equal(summary.churnRate, 0);
  });

  it("counts one-time cleanups separately without changing recurring KPIs", async () => {
    class OneTimeCleanupPool extends FakePool {
      override async query(sql: string, params: unknown[] = []) {
        this.queries.push({ sql, params });
        if (sql.includes("one_time_cleanup_reporting_rows")) {
          assert(sql.includes("client:client_onboarding_onetime"));
          assert(sql.includes("AT TIME ZONE 'America/Phoenix'"));
          return {
            rows: [{
              cleanup_date: "2026-07-24",
              event_type: "client:client_onboarding_onetime",
              trigger_event_fingerprint: "safe-one-time-fingerprint",
              customer_email: null,
              customer_name: "Test One Time",
              client_identifier: null,
              service_type: "one-time",
              verified_details: {
                customerName: { value: "Test One Time" },
                serviceAddress: { value: "123 Test St" },
                serviceType: { value: "one-time" },
                how_heard_answer: { value: "Vehicle Signage" }
              },
              payload: {},
              sweepandgo_details: {}
            }]
          };
        }
        return await super.query(sql, params);
      }
    }

    const summary = await new PostgresDashboardDataSource(new OneTimeCleanupPool())
      .getSummary(parseDashboardDateRange({ range: "custom", start: "2026-07-24", end: "2026-07-24" }));

    assert.equal(summary.oneTimeCleanups, 1);
    assert.deepEqual(summary.oneTimeCleanupSourceBreakdown, {
      website_paid: 0,
      website_organic: 0,
      facebook: 0,
      referral: 0,
      truck_wrap: 1,
      other_unknown: 0
    });
    assert.equal(summary.totalLeads, 18);
    assert.equal(summary.otherLeads, 1);
    assert.equal(summary.leadSourceBreakdown.truck_wrap, 1);
    assert.equal(summary.closeRateMetrics.oneTimeCleanupReportingLeads, 1);
    assert.equal(summary.closeRateMetrics.oneTimeCleanupConversions, 1);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.truck_wrap.leads, 1);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.truck_wrap.conversions, 1);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.truck_wrap.closeRate, 100);
    assert.equal(summary.totalActiveClients, 4);
    assert.equal(summary.newRecurringCustomers, 3);
    assert.equal(summary.churnRate, 0.4);
    assert.equal(summary.netRecurringCustomerGrowth, 2);
    assert.equal(summary.closeRateMetrics.totalMatchedConversions, 4);
    assert.equal(summary.revenuePerHourMetrics.oneTimeCleanupRowsExcluded, 0);
  });

  it("dedupes same name, same address, same day one-time cleanup rows to one", async () => {
    class DuplicateOneTimeCleanupPool extends FakePool {
      override async query(sql: string, params: unknown[] = []) {
        this.queries.push({ sql, params });
        if (sql.includes("one_time_cleanup_reporting_rows")) {
          return {
            rows: [
              oneTimeCleanupIntakeRow({ fingerprint: "duplicate-a", name: "Test Cleanup", address: "123 Test St", source: "Vehicle Signage" }),
              oneTimeCleanupIntakeRow({ fingerprint: "duplicate-b", name: "Test Cleanup", address: "123 Test St", source: "Vehicle Signage" })
            ]
          };
        }
        return await super.query(sql, params);
      }
    }

    const summary = await new PostgresDashboardDataSource(new DuplicateOneTimeCleanupPool())
      .getSummary(parseDashboardDateRange({ range: "custom", start: "2026-07-26", end: "2026-07-26" }));

    assert.equal(summary.oneTimeCleanupMetrics.rawRows, 2);
    assert.equal(summary.oneTimeCleanups, 1);
    assert.equal(summary.oneTimeCleanupMetrics.duplicateGroups, 1);
    assert.equal(summary.oneTimeCleanupMetrics.duplicateRowsRemoved, 1);
    assert.equal(summary.oneTimeCleanupSourceBreakdown.truck_wrap, 1);
    assert.equal(summary.leadSourceBreakdown.truck_wrap, 1);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.truck_wrap.closeRate, 100);
  });

  it("uses linked webhook payload fields for one-time cleanup dedupe when intake fields are sparse", async () => {
    class SparseIntakeOneTimeCleanupPool extends FakePool {
      override async query(sql: string, params: unknown[] = []) {
        this.queries.push({ sql, params });
        if (sql.includes("one_time_cleanup_reporting_rows")) {
          return {
            rows: [
              oneTimeCleanupIntakeRow({ fingerprint: "sparse-a", name: "Test Cleanup", address: "123 Test St", source: "Vehicle Signage", sparseIntake: true }),
              oneTimeCleanupIntakeRow({ fingerprint: "sparse-b", name: "Test Cleanup", address: "123 Test St", source: "Vehicle Signage", sparseIntake: true })
            ]
          };
        }
        return await super.query(sql, params);
      }
    }

    const summary = await new PostgresDashboardDataSource(new SparseIntakeOneTimeCleanupPool())
      .getSummary(parseDashboardDateRange({ range: "custom", start: "2026-07-26", end: "2026-07-26" }));

    assert.equal(summary.oneTimeCleanupMetrics.rawRows, 2);
    assert.equal(summary.oneTimeCleanups, 1);
    assert.equal(summary.oneTimeCleanupMetrics.duplicateRowsRemoved, 1);
    assert.equal(summary.oneTimeCleanupSourceBreakdown.truck_wrap, 1);
  });

  it("does not dedupe one-time cleanups on different days", async () => {
    class DifferentDayOneTimeCleanupPool extends FakePool {
      override async query(sql: string, params: unknown[] = []) {
        this.queries.push({ sql, params });
        if (sql.includes("one_time_cleanup_reporting_rows")) {
          return {
            rows: [
              oneTimeCleanupIntakeRow({ date: "2026-07-25", fingerprint: "different-day-a", name: "Test Cleanup", address: "123 Test St", source: "Vehicle Signage" }),
              oneTimeCleanupIntakeRow({ date: "2026-07-26", fingerprint: "different-day-b", name: "Test Cleanup", address: "123 Test St", source: "Vehicle Signage" })
            ]
          };
        }
        return await super.query(sql, params);
      }
    }

    const summary = await new PostgresDashboardDataSource(new DifferentDayOneTimeCleanupPool())
      .getSummary(parseDashboardDateRange({ range: "custom", start: "2026-07-25", end: "2026-07-26" }));

    assert.equal(summary.oneTimeCleanupMetrics.rawRows, 2);
    assert.equal(summary.oneTimeCleanups, 2);
    assert.equal(summary.oneTimeCleanupMetrics.duplicateRowsRemoved, 0);
    assert.equal(summary.oneTimeCleanupSourceBreakdown.truck_wrap, 2);
  });

  it("dedupes same-day one-time cleanup rows by customer identity before visit IDs", async () => {
    class DistinctVisitOneTimeCleanupPool extends FakePool {
      override async query(sql: string, params: unknown[] = []) {
        this.queries.push({ sql, params });
        if (sql.includes("one_time_cleanup_reporting_rows")) {
          return {
            rows: [
              oneTimeCleanupIntakeRow({ fingerprint: "visit-a", name: "Test Cleanup", address: "123 Test St", source: "Vehicle Signage", visitId: "visit-1" }),
              oneTimeCleanupIntakeRow({ fingerprint: "visit-b", name: "Test Cleanup", address: "123 Test St", source: "Vehicle Signage", visitId: "visit-2" })
            ]
          };
        }
        return await super.query(sql, params);
      }
    }

    const summary = await new PostgresDashboardDataSource(new DistinctVisitOneTimeCleanupPool())
      .getSummary(parseDashboardDateRange({ range: "custom", start: "2026-07-26", end: "2026-07-26" }));

    assert.equal(summary.oneTimeCleanupMetrics.rawRows, 2);
    assert.equal(summary.oneTimeCleanups, 1);
    assert.equal(summary.oneTimeCleanupMetrics.duplicateRowsRemoved, 1);
    assert.equal(summary.oneTimeCleanupSourceBreakdown.truck_wrap, 1);
  });

  it("dedupes same-day one-time cleanup rows by contact evidence before client IDs", async () => {
    class SplitClientIdentifierCleanupPool extends FakePool {
      override async query(sql: string, params: unknown[] = []) {
        this.queries.push({ sql, params });
        if (sql.includes("one_time_cleanup_reporting_rows")) {
          return {
            rows: [
              oneTimeCleanupIntakeRow({ fingerprint: "client-a", name: "Test Cleanup", address: "123 Test St", source: "Vehicle Signage", clientIdentifier: "client-1", email: "cleanup@example.invalid" }),
              oneTimeCleanupIntakeRow({ fingerprint: "client-b", name: "Test Cleanup", address: "123 Test St", source: "Vehicle Signage", clientIdentifier: "client-2", email: "cleanup@example.invalid" })
            ]
          };
        }
        return await super.query(sql, params);
      }
    }

    const summary = await new PostgresDashboardDataSource(new SplitClientIdentifierCleanupPool())
      .getSummary(parseDashboardDateRange({ range: "custom", start: "2026-07-26", end: "2026-07-26" }));

    assert.equal(summary.oneTimeCleanupMetrics.rawRows, 2);
    assert.equal(summary.oneTimeCleanups, 1);
    assert.equal(summary.oneTimeCleanupMetrics.duplicateRowsRemoved, 1);
    assert.equal(summary.oneTimeCleanupSourceBreakdown.truck_wrap, 1);
  });

  it("uses matched new-client email evidence for one-time cleanup source attribution", async () => {
    class EmailEvidenceOneTimeCleanupPool extends FakePool {
      override async query(sql: string, params: unknown[] = []) {
        this.queries.push({ sql, params });
        if (sql.includes("to_regclass('public.sweepandgo_new_client_email_sources')")) {
          return { rows: [{ table_name: "sweepandgo_new_client_email_sources" }] };
        }
        if (sql.includes("one_time_cleanup_reporting_rows")) {
          return {
            rows: [
              {
                ...oneTimeCleanupIntakeRow({ fingerprint: "email-source", name: "Test Cleanup", address: "123 Test St", source: "" }),
                email_source_evidence: []
              },
              {
                ...oneTimeCleanupIntakeRow({ fingerprint: "email-source-duplicate", name: "Test Cleanup", address: "123 Test St", source: "" }),
                email_source_evidence: [{
                  email_source: "sweepandgo_new_client_email",
                  source_confidence: "owner_email_evidence",
                  clean_up_frequency: "One Time",
                  how_heard_about_us: "Vehicle Signage"
                }]
              }
            ]
          };
        }
        return await super.query(sql, params);
      }
    }

    const summary = await new PostgresDashboardDataSource(new EmailEvidenceOneTimeCleanupPool())
      .getSummary(parseDashboardDateRange({ range: "custom", start: "2026-07-26", end: "2026-07-26" }));

    assert.equal(summary.oneTimeCleanups, 1);
    assert.equal(summary.oneTimeCleanupMetrics.rawRows, 2);
    assert.equal(summary.oneTimeCleanupSourceBreakdown.truck_wrap, 1);
    assert.equal(summary.leadSourceBreakdown.truck_wrap, 1);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.truck_wrap.leads, 1);
    assert.equal(summary.newRecurringCustomers, 3);
  });

  it("uses Social Media plus Facebook email evidence for one-time cleanup Facebook attribution", async () => {
    class FacebookEmailEvidenceOneTimeCleanupPool extends FakePool {
      override async query(sql: string, params: unknown[] = []) {
        this.queries.push({ sql, params });
        if (sql.includes("to_regclass('public.sweepandgo_new_client_email_sources')")) {
          return { rows: [{ table_name: "sweepandgo_new_client_email_sources" }] };
        }
        if (sql.includes("one_time_cleanup_reporting_rows")) {
          return {
            rows: [
              {
                ...oneTimeCleanupIntakeRow({ fingerprint: "facebook-source", name: "Test Cleanup", address: "123 Test St", source: "" }),
                email_source_evidence: [{
                  email_source: "sweepandgo_new_client_email",
                  source_confidence: "owner_email_evidence",
                  clean_up_frequency: "One Time",
                  how_heard_about_us: "Social Media",
                  how_heard_about_us_details: "Facebook"
                }]
              },
              {
                ...oneTimeCleanupIntakeRow({ fingerprint: "facebook-source-duplicate", name: "Test Cleanup", address: "123 Test St", source: "" }),
                email_source_evidence: []
              }
            ]
          };
        }
        return await super.query(sql, params);
      }
    }

    const baseline = await new PostgresDashboardDataSource(new FakePool())
      .getSummary(parseDashboardDateRange({ range: "custom", start: "2026-07-27", end: "2026-07-27" }));
    const summary = await new PostgresDashboardDataSource(new FacebookEmailEvidenceOneTimeCleanupPool())
      .getSummary(parseDashboardDateRange({ range: "custom", start: "2026-07-27", end: "2026-07-27" }));

    assert.equal(summary.oneTimeCleanups, 1);
    assert.equal(summary.oneTimeCleanupMetrics.rawRows, 2);
    assert.equal(summary.oneTimeCleanupMetrics.duplicateRowsRemoved, 1);
    assert.equal(summary.oneTimeCleanupSourceBreakdown.facebook, 1);
    assert.equal(summary.oneTimeCleanupSourceBreakdown.other_unknown, 0);
    assert.equal(summary.leadSourceBreakdown.facebook, baseline.leadSourceBreakdown.facebook + 1);
    assert.equal(summary.leadSourceBreakdown.other_unknown, baseline.leadSourceBreakdown.other_unknown);
    assert.equal(
      summary.closeRateMetrics.sourceBreakdown.facebook.leads,
      baseline.closeRateMetrics.sourceBreakdown.facebook.leads + 1
    );
    assert.equal(
      summary.closeRateMetrics.sourceBreakdown.facebook.conversions,
      baseline.closeRateMetrics.sourceBreakdown.facebook.conversions + 1
    );
    assert.equal(summary.newRecurringCustomers, baseline.newRecurringCustomers);
    assert.equal(summary.cancellations, baseline.cancellations);
    assert.equal(summary.revenuePerHourMetrics.serviceRevenue, baseline.revenuePerHourMetrics.serviceRevenue);
    assert.equal(summary.revenuePerShiftHourMetrics.serviceRevenue, baseline.revenuePerShiftHourMetrics.serviceRevenue);
  });

  it("counts a same-day one-time intake plus recurring signup as recurring instead of one-time", async () => {
    class OneTimeConvertedToRecurringPool extends FakePool {
      override async query(sql: string, params: unknown[] = []) {
        this.queries.push({ sql, params });
        if (sql.includes("recurring_customer_same_day_identity_keys")) {
          return {
            rows: [{
              recurring_date: "2026-07-24",
              external_sweepgo_id: "client-converted",
              primary_email: "converted-cleanup@example.invalid",
              primary_phone: "5550102000"
            }]
          };
        }
        if (sql.includes("one_time_cleanup_reporting_rows")) {
          return {
            rows: [
              oneTimeCleanupIntakeRow({
                date: "2026-07-24",
                fingerprint: "converted-one-time",
                source: "Vehicle Signage",
                clientIdentifier: "client-converted",
                email: "converted-cleanup@example.invalid"
              })
            ]
          };
        }
        if (sql.includes("direct_signup_reporting_leads")) {
          return {
            rows: [{
              direct_signup_lead_date: "2026-07-24",
              source: "other",
              source_raw: "Vehicle Signage",
              metadata: {},
              dashboard_sweepgo_customer_id: "client-converted",
              dashboard_email: "converted-cleanup@example.invalid",
              dashboard_phone: "5550102000",
              source_evidence: [{ source: "other", source_raw: "Vehicle Signage", evidence: { how_heard_about_us: "Vehicle Signage" } }]
            }]
          };
        }
        if (sql.includes("FROM opportunities") && sql.includes("original_lead_source,") && sql.includes("pipeline_name")) {
          return { rows: [] };
        }
        if (sql.includes("FROM customers c") && sql.includes("c.first_recurring_date BETWEEN")) {
          return {
            rows: [{
              source: "other",
              source_raw: "Vehicle Signage",
              metadata: {},
              monthly_recurring_revenue: null,
              dashboard_sweepgo_customer_id: "client-converted",
              dashboard_email: "converted-cleanup@example.invalid",
              dashboard_phone: "5550102000",
              source_evidence: [{ source: "other", source_raw: "Vehicle Signage", evidence: { how_heard_about_us: "Vehicle Signage" } }],
              matched_lead_source_evidence: []
            }]
          };
        }
        return await super.query(sql, params);
      }
    }

    const summary = await new PostgresDashboardDataSource(new OneTimeConvertedToRecurringPool())
      .getSummary(parseDashboardDateRange({ range: "custom", start: "2026-07-24", end: "2026-07-24" }));

    assert.equal(summary.oneTimeCleanups, 0);
    assert.equal(summary.closeRateMetrics.oneTimeCleanupReportingLeads, 0);
    assert.equal(summary.newRecurringCustomers, 1);
    assert.equal(summary.totalLeads, 1);
    assert.equal(summary.leadSourceBreakdown.truck_wrap, 1);
    assert.equal(summary.newRecurringCustomerSourceBreakdown.truck_wrap, 1);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.truck_wrap.leads, 1);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.truck_wrap.conversions, 1);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.truck_wrap.closeRate, 100);
    assert.equal(summary.closeRateMetrics.totalCloseRate, 100);
  });

  it("maps a Search Engine plus Google new recurring customer to Website Paid without changing unrelated KPIs", async () => {
    class GoogleSearchNewRecurringPool extends FakePool {
      override async query(sql: string, params: unknown[] = []) {
        this.queries.push({ sql, params });
        if (sql.includes("FROM opportunities") && sql.includes("original_lead_source,") && sql.includes("pipeline_name")) {
          return { rows: [] };
        }
        if (sql.includes("FROM customers c") && sql.includes("c.first_recurring_date BETWEEN")) {
          return {
            rows: [{
              source: "unknown",
              source_raw: "unknown",
              metadata: {},
              monthly_recurring_revenue: 95,
              source_evidence: [{
                source: "website",
                source_raw: "Search Engine",
                source_provider: "owner_confirmed_new_client_email",
                evidence: {
                  how_heard_answer: "Search Engine",
                  how_heard_about_us_details: "Google"
                }
              }]
            }]
          };
        }
        return await super.query(sql, params);
      }
    }

    const baseline = await new PostgresDashboardDataSource(new FakePool())
      .getSummary(parseDashboardDateRange({ range: "custom", start: "2026-07-26", end: "2026-07-26" }));
    const summary = await new PostgresDashboardDataSource(new GoogleSearchNewRecurringPool())
      .getSummary(parseDashboardDateRange({ range: "custom", start: "2026-07-26", end: "2026-07-26" }));

    assert.equal(summary.totalLeads, 1);
    assert.equal(summary.websiteLeads, 1);
    assert.deepEqual(summary.leadSourceBreakdown, {
      website_paid: 1,
      website_organic: 0,
      facebook: 0,
      referral: 0,
      truck_wrap: 0,
      other_unknown: 0
    });
    assert.equal(summary.newRecurringCustomers, 1);
    assert.deepEqual(summary.newRecurringCustomerBreakdown, { facebook: 0, website: 1, other: 0, unknown: 0 });
    assert.deepEqual(summary.newRecurringCustomerSourceBreakdown, {
      website_paid: 1,
      website_organic: 0,
      facebook: 0,
      referral: 0,
      truck_wrap: 0,
      other_unknown: 0
    });
    assert.equal(summary.closeRateMetrics.sourceBreakdown.website_paid.leads, 1);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.website_paid.conversions, 1);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.website_paid.closeRate, 100);
    assert.equal(summary.closeRateMetrics.totalCloseRate, 100);
    assert.equal(summary.closeRateMetrics.directSignupReportingLeads, 1);
    assert(summary.dataNotes.some((note) => note.includes("direct recurring signup")));
    assert.equal(summary.oneTimeCleanups, baseline.oneTimeCleanups);
    assert.equal(summary.cancellations, baseline.cancellations);
    assert.equal(summary.totalActiveClients, baseline.totalActiveClients);
    assert.equal(summary.revenuePerHourMetrics.serviceRevenue, baseline.revenuePerHourMetrics.serviceRevenue);
  });

  it("maps Social Media new recurring customer evidence without platform details to Facebook", async () => {
    class SocialMediaNewRecurringPool extends FakePool {
      override async query(sql: string, params: unknown[] = []) {
        this.queries.push({ sql, params });
        if (sql.includes("FROM opportunities") && sql.includes("original_lead_source,") && sql.includes("pipeline_name")) {
          return { rows: [] };
        }
        if (sql.includes("direct_signup_reporting_leads")) {
          return {
            rows: [{
              source: "unknown",
              source_raw: "unknown",
              metadata: {},
              dashboard_email: "social-media-recurring@example.invalid",
              source_evidence: [{
                source: "other",
                source_raw: "Social Media",
                source_provider: "sweepandgo_new_client_email",
                evidence: {
                  clean_up_frequency: "Twice Per Month",
                  how_heard_about_us: "Social Media"
                }
              }]
            }]
          };
        }
        if (sql.includes("FROM customers c") && sql.includes("c.first_recurring_date BETWEEN")) {
          return {
            rows: [{
              source: "unknown",
              source_raw: "unknown",
              metadata: {},
              monthly_recurring_revenue: 92,
              dashboard_email: "social-media-recurring@example.invalid",
              source_evidence: [{
                source: "other",
                source_raw: "Social Media",
                source_provider: "sweepandgo_new_client_email",
                evidence: {
                  clean_up_frequency: "Twice Per Month",
                  how_heard_about_us: "Social Media"
                }
              }]
            }]
          };
        }
        return await super.query(sql, params);
      }
    }

    const baseline = await new PostgresDashboardDataSource(new FakePool())
      .getSummary(parseDashboardDateRange({ range: "custom", start: "2026-08-17", end: "2026-08-17" }));
    const summary = await new PostgresDashboardDataSource(new SocialMediaNewRecurringPool())
      .getSummary(parseDashboardDateRange({ range: "custom", start: "2026-08-17", end: "2026-08-17" }));

    assert.equal(summary.totalLeads, 1);
    assert.equal(summary.leadSourceBreakdown.facebook, 1);
    assert.equal(summary.leadSourceBreakdown.other_unknown, 0);
    assert.equal(summary.newRecurringCustomers, 1);
    assert.equal(summary.newRecurringCustomerSourceBreakdown.facebook, 1);
    assert.equal(summary.newRecurringCustomerSourceBreakdown.other_unknown, 0);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.facebook.leads, 1);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.facebook.conversions, 1);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.facebook.closeRate, 100);
    assert.equal(summary.closeRateMetrics.totalCloseRate, 100);
    assert.equal(summary.oneTimeCleanups, baseline.oneTimeCleanups);
    assert.equal(summary.cancellations, baseline.cancellations);
    assert.equal(summary.totalActiveClients, baseline.totalActiveClients);
    assert.equal(summary.revenuePerHourMetrics.serviceRevenue, baseline.revenuePerHourMetrics.serviceRevenue);
  });

  it("does not let a prior-year opportunity suppress current direct recurring signup lead credit", async () => {
    class PriorYearOpportunitySignupPool extends FakePool {
      override async query(sql: string, params: unknown[] = []) {
        this.queries.push({ sql, params });
        if (sql.includes("FROM opportunities") && sql.includes("original_lead_source,") && sql.includes("pipeline_name")) {
          return { rows: [] };
        }
        if (sql.includes("direct_signup_reporting_leads")) {
          assert(sql.includes("INTERVAL '180 days'"));
          assert(sql.includes("EXTRACT(YEAR"));
          return {
            rows: [{
              source: "unknown",
              source_raw: "unknown",
              metadata: {},
              dashboard_email: "reactivated-direct-signup@example.invalid",
              source_evidence: [{
                source: "website",
                source_raw: "Search Engine",
                source_provider: "sweepandgo_new_client_email",
                evidence: {
                  clean_up_frequency: "Once A Week",
                  how_heard_about_us: "Search Engine",
                  how_heard_about_us_details: "Google"
                }
              }]
            }]
          };
        }
        if (sql.includes("FROM customers c") && sql.includes("c.first_recurring_date BETWEEN")) {
          return {
            rows: [{
              source: "unknown",
              source_raw: "unknown",
              metadata: {},
              monthly_recurring_revenue: 92,
              dashboard_email: "reactivated-direct-signup@example.invalid",
              source_evidence: [{
                source: "website",
                source_raw: "Search Engine",
                source_provider: "sweepandgo_new_client_email",
                evidence: {
                  clean_up_frequency: "Once A Week",
                  how_heard_about_us: "Search Engine",
                  how_heard_about_us_details: "Google"
                }
              }]
            }]
          };
        }
        return await super.query(sql, params);
      }
    }

    const summary = await new PostgresDashboardDataSource(new PriorYearOpportunitySignupPool())
      .getSummary(parseDashboardDateRange({ range: "custom", start: "2026-08-17", end: "2026-08-17" }));

    assert.equal(summary.totalLeads, 1);
    assert.equal(summary.leadSourceBreakdown.website_paid, 1);
    assert.equal(summary.closeRateMetrics.directSignupReportingLeads, 1);
    assert.equal(summary.newRecurringCustomers, 1);
    assert.equal(summary.newRecurringCustomerSourceBreakdown.website_paid, 1);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.website_paid.closeRate, 100);
  });

  it("uses Website Paid over Website Organic for the same safe identity without double-counting leads", async () => {
    class SourcePrecedencePool extends FakePool {
      override async query(sql: string, params: unknown[] = []) {
        this.queries.push({ sql, params });
        if (sql.includes("FROM opportunities") && sql.includes("original_lead_source,") && sql.includes("pipeline_name")) {
          return {
            rows: [
              {
                original_lead_source: "website",
                source: "website",
                metadata: { workflowLeadSource: "website" },
                pipeline_name: "New Lead to Onboarding",
                stage_name: "Website Quote Lead",
                dashboard_contact_id: "contact-organic-ghl",
                dashboard_email: "paid-organic@example.invalid"
              },
              {
                original_lead_source: "website",
                source: "website",
                metadata: { workflowLeadSource: "website" },
                pipeline_name: "New Lead to Onboarding",
                stage_name: "Website Quote Lead",
                dashboard_contact_id: "contact-organic-only"
              }
            ]
          };
        }
        if (sql.includes("FROM customers c") && sql.includes("c.first_recurring_date BETWEEN")) {
          return {
            rows: [{
              source: "unknown",
              source_raw: "unknown",
              metadata: {},
              monthly_recurring_revenue: 92,
              dashboard_contact_id: "contact-paid-customer",
              dashboard_email: "paid-organic@example.invalid",
              source_evidence: [{
                source: "website",
                source_raw: "Search Engine",
                source_provider: "owner_confirmed_new_client_email",
                evidence: {
                  how_heard_answer: "Search Engine",
                  how_heard_about_us_details: "Google"
                }
              }]
            }]
          };
        }
        return await super.query(sql, params);
      }
    }

    const baseline = await new PostgresDashboardDataSource(new FakePool())
      .getSummary(parseDashboardDateRange({ range: "custom", start: "2026-08-09", end: "2026-08-09" }));
    const summary = await new PostgresDashboardDataSource(new SourcePrecedencePool())
      .getSummary(parseDashboardDateRange({ range: "custom", start: "2026-08-09", end: "2026-08-09" }));

    assert.equal(summary.totalLeads, 2);
    assert.deepEqual(summary.leadSourceBreakdown, {
      website_paid: 1,
      website_organic: 1,
      facebook: 0,
      referral: 0,
      truck_wrap: 0,
      other_unknown: 0
    });
    assert.equal(summary.newRecurringCustomers, 1);
    assert.deepEqual(summary.newRecurringCustomerSourceBreakdown, {
      website_paid: 1,
      website_organic: 0,
      facebook: 0,
      referral: 0,
      truck_wrap: 0,
      other_unknown: 0
    });
    assert.equal(summary.closeRateMetrics.sourceBreakdown.website_paid.leads, 1);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.website_paid.conversions, 1);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.website_paid.closeRate, 100);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.website_organic.leads, 1);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.website_organic.conversions, 0);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.website_organic.closeRate, 0);
    assert.equal(summary.closeRateMetrics.totalCloseRate, 50);
    assert.equal(summary.cancellations, baseline.cancellations);
    assert.equal(summary.oneTimeCleanups, baseline.oneTimeCleanups);
    assert.equal(summary.revenuePerHourMetrics.serviceRevenue, baseline.revenuePerHourMetrics.serviceRevenue);
  });

  it("normalizes US country code phone matches before applying Website Paid over Website Organic", async () => {
    class CountryCodePhoneSourcePrecedencePool extends FakePool {
      override async query(sql: string, params: unknown[] = []) {
        this.queries.push({ sql, params });
        if (sql.includes("FROM opportunities") && sql.includes("original_lead_source,") && sql.includes("pipeline_name")) {
          return {
            rows: [
              {
                original_lead_source: "website",
                source: "website",
                metadata: { workflowLeadSource: "website" },
                pipeline_name: "New Lead to Onboarding",
                stage_name: "Website Quote Lead",
                dashboard_contact_id: "contact-organic-ghl",
                dashboard_phone: "+1 (602) 555-0100"
              },
              {
                original_lead_source: "website",
                source: "website",
                metadata: { workflowLeadSource: "website" },
                pipeline_name: "New Lead to Onboarding",
                stage_name: "Website Quote Lead",
                dashboard_contact_id: "contact-organic-only",
                dashboard_phone: "(602) 555-0101"
              }
            ]
          };
        }
        if (sql.includes("FROM customers c") && sql.includes("c.first_recurring_date BETWEEN")) {
          return {
            rows: [{
              source: "unknown",
              source_raw: "unknown",
              metadata: {},
              monthly_recurring_revenue: 92,
              dashboard_contact_id: "contact-paid-customer",
              dashboard_phone: "602.555.0100",
              source_evidence: [{
                source: "website",
                source_raw: "Search Engine",
                source_provider: "owner_confirmed_new_client_email",
                evidence: {
                  how_heard_answer: "Search Engine",
                  how_heard_about_us_details: "Google"
                }
              }]
            }]
          };
        }
        return await super.query(sql, params);
      }
    }

    const summary = await new PostgresDashboardDataSource(new CountryCodePhoneSourcePrecedencePool())
      .getSummary(parseDashboardDateRange({ range: "custom", start: "2026-08-22", end: "2026-08-22" }));

    assert.equal(summary.totalLeads, 2);
    assert.deepEqual(summary.leadSourceBreakdown, {
      website_paid: 1,
      website_organic: 1,
      facebook: 0,
      referral: 0,
      truck_wrap: 0,
      other_unknown: 0
    });
    assert.equal(summary.newRecurringCustomers, 1);
    assert.equal(summary.newRecurringCustomerSourceBreakdown.website_paid, 1);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.website_paid.leads, 1);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.website_paid.conversions, 1);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.website_paid.closeRate, 100);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.website_organic.leads, 1);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.website_organic.conversions, 0);
    assert.equal(summary.closeRateMetrics.totalCloseRate, 50);
  });

  it("links an existing organic lead to a later paid direct signup without creating a second lead", async () => {
    class ExistingLeadLaterSignupPool extends FakePool {
      override async query(sql: string, params: unknown[] = []) {
        this.queries.push({ sql, params });
        const rangeStart = String(params[0] ?? "");
        const rangeEnd = String(params[1] ?? "");
        if (sql.includes("matched_future_conversion_source_rows")) {
          if (rangeStart === "2026-08-02" && rangeEnd === "2026-08-02") {
            return {
              rows: [{
                original_lead_source: "website",
                source: "website",
                metadata: { workflowLeadSource: "website" },
                pipeline_name: "New Lead to Onboarding",
                stage_name: "Website Quote Lead",
                matched_customer_source_evidence: [{
                  source: "website",
                  source_raw: "Search Engine",
                  source_provider: "sweepandgo_new_client_email",
                  evidence: {
                    how_heard_about_us: "Search Engine",
                    how_heard_about_us_details: "Google"
                  }
                }]
              }]
            };
          }
          return { rows: [] };
        }
        if (sql.includes("direct_signup_reporting_leads")) {
          assert(sql.includes("NOT EXISTS"));
          assert(sql.includes("lead_customer_matches"));
          assert(sql.includes("regexp_replace"));
          assert(sql.includes("substring("));
          return { rows: [] };
        }
        if (sql.includes("FROM opportunities") && sql.includes("original_lead_source,") && sql.includes("pipeline_name")) {
          if (rangeStart === "2026-08-02") {
            return {
              rows: [{
                original_lead_source: "website",
                source: "website",
                metadata: { workflowLeadSource: "website" },
                pipeline_name: "New Lead to Onboarding",
                stage_name: "Website Quote Lead",
                dashboard_email: "existing-lead@example.invalid",
                matched_customer_source_evidence: [{
                  source: "website",
                  source_raw: "Search Engine",
                  source_provider: "sweepandgo_new_client_email",
                  evidence: {
                    how_heard_about_us: "Search Engine",
                    how_heard_about_us_details: "Google"
                  }
                }]
              }]
            };
          }
          return { rows: [] };
        }
        if (sql.includes("FROM customers c") && sql.includes("c.first_recurring_date BETWEEN")) {
          if (
            rangeStart === "2026-08-09"
            || (rangeStart === "2026-08-02" && rangeEnd === "2026-08-09")
          ) {
            if (sql.includes("AND NOT EXISTS")) {
              return rangeStart === "2026-08-09"
                ? { rows: [] }
                : {
                    rows: [{
                      source: "unknown",
                      source_raw: "unknown",
                      metadata: {},
                      monthly_recurring_revenue: null,
                      dashboard_email: "existing-lead@example.invalid",
                      source_evidence: [{
                        source: "website",
                        source_raw: "Search Engine",
                        source_provider: "sweepandgo_new_client_email",
                        evidence: {
                          how_heard_about_us: "Search Engine",
                          how_heard_about_us_details: "Google"
                        }
                      }]
                    }]
                  };
            }
            return {
              rows: [{
                source: "unknown",
                source_raw: "unknown",
                metadata: {},
                monthly_recurring_revenue: null,
                dashboard_email: "existing-lead@example.invalid",
                prior_period_lead_conversion: sql.includes("AS prior_period_lead_conversion") && rangeStart === "2026-08-09",
                source_evidence: [{
                  source: "website",
                  source_raw: "Search Engine",
                  source_provider: "sweepandgo_new_client_email",
                  evidence: {
                    how_heard_about_us: "Search Engine",
                    how_heard_about_us_details: "Google"
                  }
                }]
              }]
            };
          }
          return { rows: [] };
        }
        if (sql.includes("COUNT(*) FILTER") && sql.includes("FROM lead_customer_matches")) {
          if (rangeStart === "2026-08-09") {
            return {
              rows: [{
                manual_review: 0,
                facebook_prior_period: 0,
                website_prior_period: 1,
                total_prior_period: 1
              }]
            };
          }
          return {
            rows: [{
              manual_review: 0,
              facebook_prior_period: 0,
              website_prior_period: 0,
              total_prior_period: 0
            }]
          };
        }
        return await super.query(sql, params);
      }
    }

    const service = new PostgresDashboardDataSource(new ExistingLeadLaterSignupPool());
    const originalLeadDay = await service.getSummary(parseDashboardDateRange({ range: "custom", start: "2026-08-02", end: "2026-08-02" }));
    const signupDay = await service.getSummary(parseDashboardDateRange({ range: "custom", start: "2026-08-09", end: "2026-08-09" }));
    const fullRange = await service.getSummary(parseDashboardDateRange({ range: "custom", start: "2026-08-02", end: "2026-08-09" }));

    assert.equal(originalLeadDay.totalLeads, 1);
    assert.equal(originalLeadDay.leadSourceBreakdown.website_paid, 1);
    assert.equal(originalLeadDay.leadSourceBreakdown.website_organic, 0);
    assert.equal(originalLeadDay.newRecurringCustomers, 0);
    assert.equal(originalLeadDay.closeRateMetrics.websiteMatchedConversions, 1);
    assert.equal(originalLeadDay.closeRateMetrics.websiteCloseRate, 100);

    assert.equal(signupDay.totalLeads, 0);
    assert.equal(signupDay.newRecurringCustomers, 1);
    assert.equal(signupDay.newRecurringCustomerSourceBreakdown.website_paid, 1);
    assert.equal(signupDay.priorPeriodLeadConversions, 1);
    assert.equal(signupDay.closeRateMetrics.directSignupReportingLeads, 0);
    assert.equal(signupDay.closeRateMetrics.websiteMatchedConversions, 0);
    assert.equal(signupDay.closeRateMetrics.websiteCloseRate, 0);
    assert.equal(signupDay.closeRateMetrics.totalCloseRate, 0);

    assert.equal(fullRange.totalLeads, 1);
    assert.equal(fullRange.leadSourceBreakdown.website_paid, 1);
    assert.equal(fullRange.newRecurringCustomers, 1);
    assert.equal(fullRange.newRecurringCustomerSourceBreakdown.website_paid, 1);
    assert.equal(fullRange.priorPeriodLeadConversions, 0);
    assert.equal(fullRange.closeRateMetrics.websiteMatchedConversions, 1);
    assert.equal(fullRange.closeRateMetrics.websiteCloseRate, 100);
  });

  it("keeps Website Organic when later official signup evidence is only Other/Unknown for the same identity", async () => {
    const officialLocalEventEvidence = [{
      source: "other",
      source_raw: "Local Event",
      source_provider: "sweepandgo_new_client_email",
      evidence: {
        clean_up_frequency: "Twice Per Month",
        how_heard_about_us: "Local Event"
      }
    }];

    class ExistingOrganicLeadLaterLocalEventSignupPool extends FakePool {
      override async query(sql: string, params: unknown[] = []) {
        this.queries.push({ sql, params });
        const rangeStart = String(params[0] ?? "");
        const rangeEnd = String(params[1] ?? "");
        if (sql.includes("matched_future_conversion_source_rows")) {
          if (rangeStart === "2026-08-02" && rangeEnd === "2026-08-02") {
            return {
              rows: [{
                original_lead_source: "website",
                source: "website",
                metadata: { workflowLeadSource: "website" },
                pipeline_name: "New Lead to Onboarding",
                stage_name: "Website Quote Lead",
                dashboard_email: "existing-local-event-lead@example.invalid",
                matched_customer_source_evidence: [{
                  source: "unknown",
                  source_raw: "unknown",
                  source_evidence: officialLocalEventEvidence
                }]
              }]
            };
          }
          return { rows: [] };
        }
        if (sql.includes("direct_signup_reporting_leads")) {
          assert(sql.includes("NOT EXISTS"));
          assert(sql.includes("lead_customer_matches"));
          return { rows: [] };
        }
        if (sql.includes("FROM opportunities") && sql.includes("original_lead_source,") && sql.includes("pipeline_name")) {
          if (rangeStart === "2026-08-02") {
            return {
              rows: [{
                original_lead_source: "website",
                source: "website",
                metadata: { workflowLeadSource: "website" },
                pipeline_name: "New Lead to Onboarding",
                stage_name: "Website Quote Lead",
                dashboard_email: "existing-local-event-lead@example.invalid",
                matched_customer_source_evidence: [{
                  source: "unknown",
                  source_raw: "unknown",
                  source_evidence: officialLocalEventEvidence
                }]
              }]
            };
          }
          return { rows: [] };
        }
        if (sql.includes("FROM customers c") && sql.includes("c.first_recurring_date BETWEEN")) {
          if (
            rangeStart === "2026-08-09"
            || (rangeStart === "2026-08-02" && rangeEnd === "2026-08-09")
          ) {
            const customerRow = {
              source: "unknown",
              source_raw: "unknown",
              metadata: {},
              monthly_recurring_revenue: null,
              dashboard_email: "existing-local-event-lead@example.invalid",
              prior_period_lead_conversion: sql.includes("AS prior_period_lead_conversion") && rangeStart === "2026-08-09",
              source_evidence: officialLocalEventEvidence,
              matched_lead_source_evidence: [{
                original_lead_source: "website",
                source: "website",
                metadata: { workflowLeadSource: "website" },
                pipeline_name: "New Lead to Onboarding",
                stage_name: "Website Quote Lead"
              }]
            };
            if (sql.includes("AND NOT EXISTS")) {
              return rangeStart === "2026-08-09"
                ? { rows: [] }
                : { rows: [customerRow] };
            }
            return { rows: [customerRow] };
          }
          return { rows: [] };
        }
        if (sql.includes("COUNT(*) FILTER") && sql.includes("FROM lead_customer_matches")) {
          if (rangeStart === "2026-08-09") {
            return {
              rows: [{
                manual_review: 0,
                facebook_prior_period: 0,
                website_prior_period: 0,
                total_prior_period: 1
              }]
            };
          }
          return {
            rows: [{
              manual_review: 0,
              facebook_prior_period: 0,
              website_prior_period: 0,
              total_prior_period: 0
            }]
          };
        }
        return await super.query(sql, params);
      }
    }

    const service = new PostgresDashboardDataSource(new ExistingOrganicLeadLaterLocalEventSignupPool());
    const originalLeadDay = await service.getSummary(parseDashboardDateRange({ range: "custom", start: "2026-08-02", end: "2026-08-02" }));
    const signupDay = await service.getSummary(parseDashboardDateRange({ range: "custom", start: "2026-08-09", end: "2026-08-09" }));
    const fullRange = await service.getSummary(parseDashboardDateRange({ range: "custom", start: "2026-08-02", end: "2026-08-09" }));

    assert.equal(originalLeadDay.totalLeads, 1);
    assert.equal(originalLeadDay.leadSourceBreakdown.website_organic, 1);
    assert.equal(originalLeadDay.leadSourceBreakdown.other_unknown, 0);
    assert.equal(originalLeadDay.newRecurringCustomers, 0);
    assert.equal(originalLeadDay.closeRateMetrics.sourceBreakdown.website_organic.conversions, 1);

    assert.equal(signupDay.totalLeads, 0);
    assert.equal(signupDay.newRecurringCustomers, 1);
    assert.equal(signupDay.newRecurringCustomerSourceBreakdown.other_unknown, 0);
    assert.equal(signupDay.priorPeriodLeadConversions, 1);
    assert.equal(signupDay.closeRateMetrics.directSignupReportingLeads, 0);

    assert.equal(fullRange.totalLeads, 1);
    assert.equal(fullRange.leadSourceBreakdown.website_organic, 1);
    assert.equal(fullRange.leadSourceBreakdown.other_unknown, 0);
    assert.equal(fullRange.newRecurringCustomers, 1);
    assert.equal(fullRange.newRecurringCustomerSourceBreakdown.website_organic, 1);
    assert.equal(fullRange.newRecurringCustomerSourceBreakdown.other_unknown, 0);
    assert.equal(fullRange.priorPeriodLeadConversions, 0);
    assert.equal(fullRange.closeRateMetrics.sourceBreakdown.website_organic.leads, 1);
    assert.equal(fullRange.closeRateMetrics.sourceBreakdown.website_organic.conversions, 1);
    assert.equal(fullRange.closeRateMetrics.sourceBreakdown.website_organic.closeRate, 100);
    assert.equal(fullRange.closeRateMetrics.totalCloseRate, 100);
  });

  it("lets official Previous Client signup evidence move a weak Website Organic lead to Referral for the same identity", async () => {
    const officialPreviousClientEvidence = [{
      source: "other",
      source_raw: "Previous Client",
      source_provider: "sweepandgo_new_client_email",
      evidence: {
        clean_up_frequency: "Once A Week",
        how_heard_about_us: "Previous Client"
      }
    }];

    class ExistingOrganicLeadLaterPreviousClientSignupPool extends FakePool {
      override async query(sql: string, params: unknown[] = []) {
        this.queries.push({ sql, params });
        const rangeStart = String(params[0] ?? "");
        const rangeEnd = String(params[1] ?? "");
        if (sql.includes("matched_future_conversion_source_rows")) {
          if (rangeStart === "2026-08-02" && rangeEnd === "2026-08-02") {
            return {
              rows: [{
                original_lead_source: "website",
                source: "website",
                metadata: { workflowLeadSource: "website" },
                pipeline_name: "New Lead to Onboarding",
                stage_name: "Website Quote Lead",
                dashboard_email: "existing-previous-client-lead@example.invalid",
                matched_customer_source_evidence: [{
                  source: "unknown",
                  source_raw: "unknown",
                  source_evidence: officialPreviousClientEvidence
                }]
              }]
            };
          }
          return { rows: [] };
        }
        if (sql.includes("direct_signup_reporting_leads")) {
          assert(sql.includes("NOT EXISTS"));
          assert(sql.includes("lead_customer_matches"));
          return { rows: [] };
        }
        if (sql.includes("FROM opportunities") && sql.includes("original_lead_source,") && sql.includes("pipeline_name")) {
          if (rangeStart === "2026-08-02") {
            return {
              rows: [{
                original_lead_source: "website",
                source: "website",
                metadata: { workflowLeadSource: "website" },
                pipeline_name: "New Lead to Onboarding",
                stage_name: "Website Quote Lead",
                dashboard_email: "existing-previous-client-lead@example.invalid",
                matched_customer_source_evidence: [{
                  source: "unknown",
                  source_raw: "unknown",
                  source_evidence: officialPreviousClientEvidence
                }]
              }]
            };
          }
          return { rows: [] };
        }
        if (sql.includes("FROM customers c") && sql.includes("c.first_recurring_date BETWEEN")) {
          if (
            rangeStart === "2026-08-09"
            || (rangeStart === "2026-08-02" && rangeEnd === "2026-08-09")
          ) {
            const customerRow = {
              source: "unknown",
              source_raw: "unknown",
              metadata: {},
              monthly_recurring_revenue: null,
              dashboard_email: "existing-previous-client-lead@example.invalid",
              prior_period_lead_conversion: sql.includes("AS prior_period_lead_conversion") && rangeStart === "2026-08-09",
              source_evidence: officialPreviousClientEvidence,
              matched_lead_source_evidence: [{
                original_lead_source: "website",
                source: "website",
                metadata: { workflowLeadSource: "website" },
                pipeline_name: "New Lead to Onboarding",
                stage_name: "Website Quote Lead"
              }]
            };
            if (sql.includes("AND NOT EXISTS")) {
              return rangeStart === "2026-08-09"
                ? { rows: [] }
                : { rows: [customerRow] };
            }
            return { rows: [customerRow] };
          }
          return { rows: [] };
        }
        if (sql.includes("COUNT(*) FILTER") && sql.includes("FROM lead_customer_matches")) {
          if (rangeStart === "2026-08-09") {
            return {
              rows: [{
                manual_review: 0,
                facebook_prior_period: 0,
                website_prior_period: 0,
                total_prior_period: 1
              }]
            };
          }
          return {
            rows: [{
              manual_review: 0,
              facebook_prior_period: 0,
              website_prior_period: 0,
              total_prior_period: 0
            }]
          };
        }
        return await super.query(sql, params);
      }
    }

    const service = new PostgresDashboardDataSource(new ExistingOrganicLeadLaterPreviousClientSignupPool());
    const originalLeadDay = await service.getSummary(parseDashboardDateRange({ range: "custom", start: "2026-08-02", end: "2026-08-02" }));
    const signupDay = await service.getSummary(parseDashboardDateRange({ range: "custom", start: "2026-08-09", end: "2026-08-09" }));
    const fullRange = await service.getSummary(parseDashboardDateRange({ range: "custom", start: "2026-08-02", end: "2026-08-09" }));

    assert.equal(originalLeadDay.totalLeads, 1);
    assert.equal(originalLeadDay.leadSourceBreakdown.referral, 1);
    assert.equal(originalLeadDay.leadSourceBreakdown.website_organic, 0);
    assert.equal(originalLeadDay.newRecurringCustomers, 0);

    assert.equal(signupDay.totalLeads, 0);
    assert.equal(signupDay.newRecurringCustomers, 1);
    assert.equal(signupDay.newRecurringCustomerSourceBreakdown.referral, 1);
    assert.equal(signupDay.priorPeriodLeadConversions, 1);
    assert.equal(signupDay.closeRateMetrics.directSignupReportingLeads, 0);

    assert.equal(fullRange.totalLeads, 1);
    assert.equal(fullRange.leadSourceBreakdown.referral, 1);
    assert.equal(fullRange.leadSourceBreakdown.website_organic, 0);
    assert.equal(fullRange.leadSourceBreakdown.other_unknown, 0);
    assert.equal(fullRange.newRecurringCustomers, 1);
    assert.equal(fullRange.newRecurringCustomerSourceBreakdown.referral, 1);
    assert.equal(fullRange.newRecurringCustomerSourceBreakdown.other_unknown, 0);
    assert.equal(fullRange.priorPeriodLeadConversions, 0);
    assert.equal(fullRange.closeRateMetrics.sourceBreakdown.referral.leads, 1);
    assert.equal(fullRange.closeRateMetrics.sourceBreakdown.referral.conversions, 1);
    assert.equal(fullRange.closeRateMetrics.sourceBreakdown.referral.closeRate, 100);
    assert.equal(fullRange.closeRateMetrics.totalCloseRate, 100);
  });

  it("keeps Other/Unknown below Facebook, Referral, and Truck Wrap evidence for the same identity", async () => {
    class StrongPriorSourceLaterUnknownSignupPool extends FakePool {
      override async query(sql: string, params: unknown[] = []) {
        this.queries.push({ sql, params });
        if (sql.includes("FROM opportunities") && sql.includes("original_lead_source,") && sql.includes("pipeline_name")) {
          return { rows: [] };
        }
        if (sql.includes("FROM customers c") && sql.includes("c.first_recurring_date BETWEEN")) {
          return {
            rows: [
              strongPriorSourceCustomer("facebook-prior@example.invalid", [{ source: "facebook" }]),
              strongPriorSourceCustomer("referral-prior@example.invalid", [{ metadata: { how_heard_about_us: "Referral" } }]),
              strongPriorSourceCustomer("truck-prior@example.invalid", [{ metadata: { how_heard_about_us: "Saw truck wrap" } }])
            ]
          };
        }
        return await super.query(sql, params);
      }
    }

    const summary = await new PostgresDashboardDataSource(new StrongPriorSourceLaterUnknownSignupPool())
      .getSummary(parseDashboardDateRange({ range: "custom", start: "2026-08-26", end: "2026-08-26" }));

    assert.equal(summary.newRecurringCustomers, 3);
    assert.equal(summary.newRecurringCustomerSourceBreakdown.facebook, 1);
    assert.equal(summary.newRecurringCustomerSourceBreakdown.referral, 1);
    assert.equal(summary.newRecurringCustomerSourceBreakdown.truck_wrap, 1);
    assert.equal(summary.newRecurringCustomerSourceBreakdown.other_unknown, 0);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.facebook.conversions, 1);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.referral.conversions, 1);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.truck_wrap.conversions, 1);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.other_unknown.conversions, 0);
  });

  it("lets official Social Media signup evidence move a weak Website Organic lead to Facebook for the same identity", async () => {
    const officialSocialMediaEvidence = [{
      source: "facebook",
      source_raw: "Social Media",
      source_provider: "sweepandgo_new_client_email",
      evidence: {
        clean_up_frequency: "Once A Week",
        how_heard_about_us: "Social Media"
      }
    }];

    class ExistingOrganicLeadLaterSocialMediaSignupPool extends FakePool {
      override async query(sql: string, params: unknown[] = []) {
        this.queries.push({ sql, params });
        const rangeStart = String(params[0] ?? "");
        if (sql.includes("matched_future_conversion_source_rows")) {
          return { rows: [] };
        }
        if (sql.includes("direct_signup_reporting_leads")) {
          assert(sql.includes("NOT EXISTS"));
          assert(sql.includes("opportunities o"));
          assert(sql.includes("regexp_replace"));
          return { rows: [] };
        }
        if (sql.includes("FROM opportunities") && sql.includes("original_lead_source,") && sql.includes("pipeline_name")) {
          assert(sql.includes("FROM customers mc"));
          assert(sql.includes("LEFT JOIN contacts mct"));
          assert(sql.includes("LEFT JOIN contacts oct_source"));
          if (rangeStart === "2026-08-18") {
            return {
              rows: [
                {
                  original_lead_source: "website",
                  source: "website",
                  metadata: { workflowLeadSource: "website" },
                  pipeline_name: "New Lead to Onboarding",
                  stage_name: "Website Quote Lead",
                  dashboard_email: "same-person@example.invalid",
                  matched_customer_source_evidence: [{
                    source: "unknown",
                    source_raw: "unknown",
                    source_evidence: officialSocialMediaEvidence
                  }]
                },
                {
                  original_lead_source: "website",
                  source: "website",
                  metadata: { workflowLeadSource: "website" },
                  pipeline_name: "New Lead to Onboarding",
                  stage_name: "Website Quote Lead",
                  dashboard_email: "organic-only@example.invalid"
                }
              ]
            };
          }
          return { rows: [] };
        }
        if (sql.includes("FROM customers c") && sql.includes("c.first_recurring_date BETWEEN")) {
          if (rangeStart === "2026-08-18") {
            return {
              rows: [{
                source: "unknown",
                source_raw: "unknown",
                metadata: {},
                monthly_recurring_revenue: null,
                dashboard_email: "same-person@example.invalid",
                prior_period_lead_conversion: false,
                source_evidence: officialSocialMediaEvidence
              }]
            };
          }
          return { rows: [] };
        }
        if (sql.includes("COUNT(*) FILTER") && sql.includes("FROM lead_customer_matches")) {
          return {
            rows: [{
              manual_review: 0,
              facebook_prior_period: 0,
              website_prior_period: 0,
              total_prior_period: 0
            }]
          };
        }
        return await super.query(sql, params);
      }
    }

    const summary = await new PostgresDashboardDataSource(new ExistingOrganicLeadLaterSocialMediaSignupPool())
      .getSummary(parseDashboardDateRange({ range: "custom", start: "2026-08-18", end: "2026-08-18" }));

    assert.equal(summary.totalLeads, 2);
    assert.equal(summary.leadSourceBreakdown.website_organic, 1);
    assert.equal(summary.leadSourceBreakdown.facebook, 1);
    assert.equal(summary.leadSourceBreakdown.other_unknown, 0);
    assert.equal(summary.newRecurringCustomers, 1);
    assert.equal(summary.newRecurringCustomerSourceBreakdown.facebook, 1);
    assert.equal(summary.closeRateMetrics.facebookMatchedConversions, 1);
    assert.equal(summary.closeRateMetrics.facebookCloseRate, 100);
    assert.equal(summary.closeRateMetrics.totalCloseRate, 50);
  });

  it("does not let official unknown signup evidence override stronger paid lead proof", async () => {
    class PaidLeadLaterUnknownSignupPool extends FakePool {
      override async query(sql: string, params: unknown[] = []) {
        this.queries.push({ sql, params });
        const rangeStart = String(params[0] ?? "");
        const rangeEnd = String(params[1] ?? "");
        if (sql.includes("matched_future_conversion_source_rows")) {
          return { rows: [] };
        }
        if (sql.includes("direct_signup_reporting_leads")) {
          return { rows: [] };
        }
        if (sql.includes("FROM opportunities") && sql.includes("original_lead_source,") && sql.includes("pipeline_name")) {
          if (rangeStart === "2026-08-02") {
            return {
              rows: [{
                original_lead_source: "website",
                source: "website",
                metadata: { utm_medium: "cpc" },
                pipeline_name: "New Lead to Onboarding",
                stage_name: "Website Quote Lead",
                dashboard_email: "existing-paid-lead@example.invalid",
                matched_customer_source_evidence: [{
                  source: "unknown",
                  source_raw: "unknown",
                  source_evidence: [{
                    source: "other",
                    source_raw: "Local Event",
                    source_provider: "sweepandgo_new_client_email",
                    evidence: {
                      how_heard_about_us: "Local Event"
                    }
                  }]
                }]
              }]
            };
          }
          return { rows: [] };
        }
        if (sql.includes("FROM customers c") && sql.includes("c.first_recurring_date BETWEEN")) {
          if (rangeStart === "2026-08-02" && rangeEnd === "2026-08-09") {
            return {
              rows: [{
                source: "unknown",
                source_raw: "unknown",
                metadata: {},
                monthly_recurring_revenue: null,
                dashboard_email: "existing-paid-lead@example.invalid",
                source_evidence: [{
                  source: "other",
                  source_raw: "Local Event",
                  source_provider: "sweepandgo_new_client_email",
                  evidence: {
                    how_heard_about_us: "Local Event"
                  }
                }]
              }]
            };
          }
          return { rows: [] };
        }
        if (sql.includes("COUNT(*) FILTER") && sql.includes("FROM lead_customer_matches")) {
          return {
            rows: [{
              manual_review: 0,
              facebook_prior_period: 0,
              website_prior_period: 0,
              total_prior_period: 0
            }]
          };
        }
        return await super.query(sql, params);
      }
    }

    const summary = await new PostgresDashboardDataSource(new PaidLeadLaterUnknownSignupPool())
      .getSummary(parseDashboardDateRange({ range: "custom", start: "2026-08-02", end: "2026-08-09" }));

    assert.equal(summary.totalLeads, 1);
    assert.equal(summary.leadSourceBreakdown.website_paid, 1);
    assert.equal(summary.leadSourceBreakdown.other_unknown, 0);
  });

  it("uses Vehicle Signage email evidence for direct recurring Truck Wrap attribution", async () => {
    class VehicleSignageNewRecurringPool extends FakePool {
      override async query(sql: string, params: unknown[] = []) {
        this.queries.push({ sql, params });
        if (sql.includes("FROM opportunities") && sql.includes("original_lead_source,") && sql.includes("pipeline_name")) {
          return { rows: [] };
        }
        if (sql.includes("FROM customers c") && sql.includes("c.first_recurring_date BETWEEN")) {
          return {
            rows: [{
              source: "unknown",
              source_raw: "unknown",
              metadata: {},
              monthly_recurring_revenue: 95,
              source_evidence: [{
                source: "other",
                source_raw: "Vehicle Signage",
                source_provider: "sweepandgo_new_client_email",
                evidence: {
                  clean_up_frequency: "Twice Per Month",
                  how_heard_about_us: "Vehicle Signage"
                }
              }]
            }]
          };
        }
        return await super.query(sql, params);
      }
    }

    const baseline = await new PostgresDashboardDataSource(new FakePool())
      .getSummary(parseDashboardDateRange({ range: "custom", start: "2026-07-28", end: "2026-07-28" }));
    const summary = await new PostgresDashboardDataSource(new VehicleSignageNewRecurringPool())
      .getSummary(parseDashboardDateRange({ range: "custom", start: "2026-07-28", end: "2026-07-28" }));

    assert.equal(summary.totalLeads, 1);
    assert.equal(summary.newRecurringCustomers, 1);
    assert.equal(summary.leadSourceBreakdown.truck_wrap, 1);
    assert.equal(summary.leadSourceBreakdown.other_unknown, 0);
    assert.equal(summary.newRecurringCustomerSourceBreakdown.truck_wrap, 1);
    assert.equal(summary.newRecurringCustomerSourceBreakdown.other_unknown, 0);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.truck_wrap.leads, 1);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.truck_wrap.conversions, 1);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.truck_wrap.closeRate, 100);
    assert.equal(summary.closeRateMetrics.totalCloseRate, 100);
    assert.equal(summary.oneTimeCleanups, baseline.oneTimeCleanups);
    assert.equal(summary.cancellations, baseline.cancellations);
    assert.equal(summary.revenuePerHourMetrics.serviceRevenue, baseline.revenuePerHourMetrics.serviceRevenue);
    assert.equal(summary.revenuePerShiftHourMetrics.serviceRevenue, baseline.revenuePerShiftHourMetrics.serviceRevenue);
  });

  it("uses Vehicle Signage email evidence when a stale normalized source says Facebook", async () => {
    class VehicleSignageConflictingSourcePool extends FakePool {
      override async query(sql: string, params: unknown[] = []) {
        this.queries.push({ sql, params });
        if (sql.includes("FROM opportunities") && sql.includes("original_lead_source,") && sql.includes("pipeline_name")) {
          return { rows: [] };
        }
        if (sql.includes("FROM customers c") && sql.includes("c.first_recurring_date BETWEEN")) {
          return {
            rows: [{
              source: "unknown",
              source_raw: "unknown",
              metadata: {},
              monthly_recurring_revenue: 92,
              source_evidence: [{
                source: "facebook",
                source_raw: "Vehicle Signage",
                source_provider: "sweepandgo_new_client_email",
                evidence: {
                  clean_up_frequency: "Once A Week",
                  how_heard_about_us: "Vehicle Signage"
                }
              }]
            }]
          };
        }
        return await super.query(sql, params);
      }
    }

    const summary = await new PostgresDashboardDataSource(new VehicleSignageConflictingSourcePool())
      .getSummary(parseDashboardDateRange({ range: "custom", start: "2026-10-05", end: "2026-10-05" }));

    assert.equal(summary.totalLeads, 1);
    assert.equal(summary.newRecurringCustomers, 1);
    assert.equal(summary.leadSourceBreakdown.truck_wrap, 1);
    assert.equal(summary.leadSourceBreakdown.facebook, 0);
    assert.equal(summary.newRecurringCustomerSourceBreakdown.truck_wrap, 1);
    assert.equal(summary.newRecurringCustomerSourceBreakdown.facebook, 0);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.truck_wrap.leads, 1);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.truck_wrap.conversions, 1);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.truck_wrap.closeRate, 100);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.facebook.leads, 0);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.facebook.conversions, 0);
  });

  it("uses referral email evidence for direct recurring Referral attribution without changing unrelated KPIs", async () => {
    class ReferralNewRecurringPool extends FakePool {
      override async query(sql: string, params: unknown[] = []) {
        this.queries.push({ sql, params });
        if (sql.includes("FROM opportunities") && sql.includes("original_lead_source,") && sql.includes("pipeline_name")) {
          return { rows: [] };
        }
        if (sql.includes("FROM customers c") && sql.includes("c.first_recurring_date BETWEEN")) {
          return {
            rows: [{
              source: "unknown",
              source_raw: "unknown",
              metadata: {},
              monthly_recurring_revenue: null,
              source_evidence: [{
                source: "other",
                source_raw: "Referred By Family Or Friend",
                source_provider: "sweepandgo_new_client_email",
                evidence: {
                  clean_up_frequency: "Once A Week",
                  how_heard_about_us: "Referred By Family Or Friend",
                  how_heard_about_us_details: "Safe Referrer"
                }
              }]
            }]
          };
        }
        return await super.query(sql, params);
      }
    }

    const baseline = await new PostgresDashboardDataSource(new FakePool())
      .getSummary(parseDashboardDateRange({ range: "custom", start: "2026-08-03", end: "2026-08-03" }));
    const summary = await new PostgresDashboardDataSource(new ReferralNewRecurringPool())
      .getSummary(parseDashboardDateRange({ range: "custom", start: "2026-08-03", end: "2026-08-03" }));

    assert.equal(summary.totalLeads, 1);
    assert.equal(summary.newRecurringCustomers, 1);
    assert.equal(summary.leadSourceBreakdown.referral, 1);
    assert.equal(summary.leadSourceBreakdown.other_unknown, 0);
    assert.equal(summary.newRecurringCustomerSourceBreakdown.referral, 1);
    assert.equal(summary.newRecurringCustomerSourceBreakdown.other_unknown, 0);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.referral.leads, 1);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.referral.conversions, 1);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.referral.closeRate, 100);
    assert.equal(summary.closeRateMetrics.totalCloseRate, 100);
    assert.equal(summary.oneTimeCleanups, baseline.oneTimeCleanups);
    assert.equal(summary.cancellations, baseline.cancellations);
    assert.equal(summary.totalActiveClients, baseline.totalActiveClients);
    assert.equal(summary.revenuePerHourMetrics.serviceRevenue, baseline.revenuePerHourMetrics.serviceRevenue);
    assert.equal(summary.revenuePerShiftHourMetrics.serviceRevenue, baseline.revenuePerShiftHourMetrics.serviceRevenue);
  });

  it("counts direct recurring signups in organic, referral, truck wrap, and unknown buckets", async () => {
    class DirectSignupBucketsPool extends FakePool {
      override async query(sql: string, params: unknown[] = []) {
        this.queries.push({ sql, params });
        if (sql.includes("FROM opportunities") && sql.includes("original_lead_source,") && sql.includes("pipeline_name")) {
          return { rows: [] };
        }
        if (sql.includes("FROM customers c") && sql.includes("c.first_recurring_date BETWEEN")) {
          return {
            rows: [
              {
                source: "website",
                source_raw: "website",
                metadata: {},
                monthly_recurring_revenue: null,
                source_evidence: [{ source: "website", source_raw: "website", evidence: { lead_source: "website" } }]
              },
              {
                source: "other",
                source_raw: "Referral",
                metadata: {},
                monthly_recurring_revenue: null,
                source_evidence: [{ source: "other", source_raw: "Referral", evidence: { how_heard_answer: "Referral" } }]
              },
              {
                source: "other",
                source_raw: "Truck Wrap",
                metadata: {},
                monthly_recurring_revenue: null,
                source_evidence: [{ source: "other", source_raw: "Truck Wrap", evidence: { how_heard_answer: "Saw your truck wrap" } }]
              },
              {
                source: "unknown",
                source_raw: "unknown",
                metadata: {},
                monthly_recurring_revenue: null,
                source_evidence: []
              }
            ]
          };
        }
        return await super.query(sql, params);
      }
    }

    const summary = await new PostgresDashboardDataSource(new DirectSignupBucketsPool())
      .getSummary(parseDashboardDateRange({ range: "custom", start: "2026-07-26", end: "2026-07-26" }));

    assert.equal(summary.totalLeads, 4);
    assert.equal(summary.newRecurringCustomers, 4);
    assert.deepEqual(summary.leadSourceBreakdown, {
      website_paid: 0,
      website_organic: 1,
      facebook: 0,
      referral: 1,
      truck_wrap: 1,
      other_unknown: 1
    });
    assert.deepEqual(summary.newRecurringCustomerSourceBreakdown, summary.leadSourceBreakdown);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.website_organic.closeRate, 100);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.referral.closeRate, 100);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.truck_wrap.closeRate, 100);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.other_unknown.closeRate, 100);
    assert.equal(summary.closeRateMetrics.totalCloseRate, 100);
  });

  it("keeps unknown direct recurring signups out of no-data close-rate state", async () => {
    class UnknownDirectSignupPool extends FakePool {
      override async query(sql: string, params: unknown[] = []) {
        this.queries.push({ sql, params });
        if (sql.includes("FROM opportunities") && sql.includes("original_lead_source,") && sql.includes("pipeline_name")) {
          return { rows: [] };
        }
        if (sql.includes("FROM customers c") && sql.includes("c.first_recurring_date BETWEEN")) {
          return {
            rows: [{
              source: "unknown",
              source_raw: "unknown",
              metadata: {},
              monthly_recurring_revenue: null,
              source_evidence: []
            }]
          };
        }
        return await super.query(sql, params);
      }
    }

    const summary = await new PostgresDashboardDataSource(new UnknownDirectSignupPool())
      .getSummary(parseDashboardDateRange({ range: "custom", start: "2026-07-28", end: "2026-07-28" }));

    assert.equal(summary.totalLeads, 1);
    assert.equal(summary.newRecurringCustomers, 1);
    assert.equal(summary.leadSourceBreakdown.other_unknown, 1);
    assert.equal(summary.newRecurringCustomerSourceBreakdown.other_unknown, 1);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.other_unknown.leads, 1);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.other_unknown.conversions, 1);
    assert.equal(summary.closeRateMetrics.sourceBreakdown.other_unknown.closeRate, 100);
    assert.equal(summary.closeRateMetrics.totalCloseRate, 100);
  });

  it("keeps lead exclusions explicit and migration-backed", () => {
    const migration = fs.readFileSync("migrations/008_create_reporting_exclusions.sql", "utf8");

    assert(migration.includes("CREATE TABLE IF NOT EXISTS reporting_exclusions"));
    assert(migration.includes("uniq_reporting_exclusions_entity_reason_source"));
    assert(migration.includes("applies_to_metric TEXT[]"));
    assert(migration.includes("008_create_reporting_exclusions"));
  });

  it("returns safe no-data values without throwing", async () => {
    const service = new EmptyDashboardDataSource();
    const summary = await service.getSummary(parseDashboardDateRange({ range: "today" }));

    assert.equal(summary.totalAdSpend, 0);
    assert.equal(summary.googleAdsStatus.connected, false);
    assert.equal(summary.totalLeads, 0);
    assert.equal(summary.totalActiveClients, null);
    assert.equal(summary.totalActiveClientsNeedsVerification, true);
    assert.equal(summary.oneTimeCleanups, 0);
    assert.equal(summary.costPerLead, null);
    assert.equal(summary.costPerNewRecurringCustomer, 0);
    assert.equal(summary.costPerNewRecurringCustomerStatus, "no_ad_spend");
    assert.equal(summary.estimatedActiveMrr, null);
    assert.equal(summary.averageMonthlyTicket, 92);
    assert.equal(summary.closeRateMetrics.totalMatchedConversions, 0);
    assert(summary.dataNotes.some((note) => note.includes("No database")));
  });

  it("renders the cleaned owner scoreboard order with configured owner KPIs", async () => {
    const summary = await new PostgresDashboardDataSource(new FakePool())
      .getSummary(parseDashboardDateRange({ range: "thisMonth" }));
    const html = renderDashboard(dashboardData(summary));

    assert(html.includes("Owner Scoreboard"));
    const ownerLabels = ["Active clients", "Net recurring growth", "Unique leads", "Lead closing rate", "Customer churn", "Recurring earned revenue", "Revenue / shift hour", "Lead &amp; acquisition cost"];
    for (let i = 1; i < ownerLabels.length; i++) assert(html.indexOf(`aria-label="${ownerLabels[i-1]}"`) < html.indexOf(`aria-label="${ownerLabels[i]}"`));
    assert(html.includes("One-time cleanup signups in the selected range. Separate from recurring active clients."));
    assert(html.includes('class="metric-details"'));
    assert(html.includes('class="table-scroll"'));
    assert(!html.includes("<span>Estimated MRR</span>"));
    assert(html.includes('<span class="card-label">Average Monthly Ticket</span>'));
    assert(html.includes("$92.00"));
    assert(html.includes("As of latest Sweep&amp;Go active roster snapshot"));
    assert(html.includes("/assets/doo-doo-patrol-logo.png"));
    assert(html.includes("<dt>Website Paid</dt>"));
    assert(html.includes("<dt>Website Organic</dt>"));
    assert(html.includes("<dt>Facebook</dt>"));
    assert(html.includes("<dt>Referral</dt>"));
    assert(html.includes("<dt>Truck Wrap</dt>"));
    assert(html.includes("<dt>Other/Unknown</dt>"));
  });

  it("uses the owner-confirmed July 2026 churn baseline when no historical active roster snapshot exists", async () => {
    const summary = await new PostgresDashboardDataSource(new FakePool())
      .getSummary(parseDashboardDateRange({ range: "custom", start: "2026-07-01", end: "2026-07-19" }));

    assert.equal(summary.churnRateDenominator, 252);
    assert.equal(summary.churnRate, 0.4);
    assert(summary.dataNotes.some((note) => note.includes("owner-confirmed starting active count of 252")));
  });

  it("uses a historical active roster snapshot for churn when one exists before the selected start date", async () => {
    class HistoricalSnapshotPool extends FakePool {
      override async query(sql: string, params: unknown[] = []) {
        this.queries.push({ sql, params });
        if (sql.includes("to_regclass('public.sweepandgo_active_roster_snapshots')")) {
          return { rows: [{ table_name: "sweepandgo_active_roster_snapshots" }] };
        }
        if (sql.includes("FROM sweepandgo_active_roster_snapshots") && sql.includes("snapshot_date <=")) {
          return { rows: [{ active_client_count: 252, snapshot_date: "2026-07-01" }] };
        }
        if (sql.includes("FROM sweepandgo_active_roster_snapshots")) {
          return { rows: [] };
        }
        return await super.query(sql, params);
      }
    }
    const summary = await new PostgresDashboardDataSource(new HistoricalSnapshotPool())
      .getSummary(parseDashboardDateRange({ range: "custom", start: "2026-07-01", end: "2026-07-19" }));

    assert.equal(summary.churnRateDenominator, 252);
    assert(summary.dataNotes.some((note) => note.includes("active roster snapshot from 2026-07-01")));
    assert(!summary.dataNotes.some((note) => note.includes("owner-confirmed starting active count")));
  });

  it("uses the latest Sweep&Go active roster snapshot for Total Active Clients", async () => {
    const pool = new ActiveRosterSnapshotPool();
    const service = new PostgresDashboardDataSource(pool);
    const summary = await service.getSummary(parseDashboardDateRange({ range: "thisMonth" }));

    assert.equal(summary.totalActiveClients, 258);
    assert.equal(summary.totalActiveClientsNeedsVerification, false);
    assert.equal(summary.totalActiveClientsSource, "Latest Sweep&Go active roster snapshot from the official active client count.");
    assert.equal(summary.estimatedActiveMrr, null);
    assert.equal(summary.averageMonthlyTicket, 92);
  });

  it("keeps MRR hidden while showing configured average ticket and revenue-per-hour notes", async () => {
    class MissingPricePool extends FakePool {
      override async query(sql: string, params: unknown[] = []) {
        this.queries.push({ sql, params });
        if (sql.includes("FROM customers c")) {
          return {
            rows: [{
              active_clients: 4,
              active_mrr: 158,
              priced_active_clients: 2,
              latest_sweepandgo_sync_started_at: "2026-06-22T11:00:00.000Z"
            }]
          };
        }
        if (sql.includes("event_type = 'job:completed'")) {
          return { rows: [] };
        }
        return await super.query(sql, params);
      }
    }
    const summary = await new PostgresDashboardDataSource(new MissingPricePool())
      .getSummary(parseDashboardDateRange({ range: "thisMonth" }));
    const html = renderDashboard(dashboardData(summary));

    assert.equal(summary.averageMonthlyTicket, 92);
    assert.equal(summary.estimatedActiveMrr, null);
    assert.equal(summary.averageMonthlyTicketReason, "Temporary configured constant. Update the dashboard config when the business chooses a new average ticket.");
    assert(html.includes('<span class="card-label">Average Monthly Ticket</span>'));
    assert(!html.includes("<span>Estimated MRR</span>"));
    assert(!html.includes("<strong>Unavailable</strong>"));
    assert(summary.dataNotes.some((note) => note.includes("Average Monthly Ticket is currently configured")));
    assert(summary.dataNotes.some((note) => note.includes("No stored Sweep&Go completed job rows")));
    assert(!html.includes("Estimated MRR is hidden for now"));
  });

  it("shows Facebook close rate as 0% when Facebook leads and conversions are both zero", async () => {
    class NoFacebookLeadPool extends FakePool {
      override async query(sql: string, params: unknown[] = []) {
        this.queries.push({ sql, params });
        if (sql.includes("FROM opportunities") && sql.includes("original_lead_source,") && sql.includes("pipeline_name")) {
          return {
            rows: Array.from({ length: 10 }, () => ({
              original_lead_source: "website",
              source: "website",
              metadata: { workflowLeadSource: "website" },
              pipeline_name: "New Lead to Onboarding",
              stage_name: "Website Quote Lead"
            }))
          };
        }
        return await super.query(sql, params);
      }
    }
    const summary = await new PostgresDashboardDataSource(new NoFacebookLeadPool())
      .getSummary(parseDashboardDateRange({ range: "thisMonth" }));

    assert.equal(summary.closeRateMetrics.facebookCloseRate, 0);
    assert(renderDashboard(dashboardData(summary)).includes("0%"));
  });

  it("uses selected-period attributed new recurring customers for owner-facing close rate", async () => {
    class JulyWebsiteCloseRatePool extends FakePool {
      override async query(sql: string, params: unknown[] = []) {
        this.queries.push({ sql, params });
        if (sql.includes("direct_signup_reporting_leads")) {
          return { rows: [] };
        }
        if (sql.includes("FROM opportunities") && sql.includes("original_lead_source,") && sql.includes("pipeline_name")) {
          return {
            rows: Array.from({ length: 14 }, () => ({
              original_lead_source: "website",
              source: "website",
              metadata: { workflowLeadSource: "website" },
              pipeline_name: "New Lead to Onboarding",
              stage_name: "Website Quote Lead"
            }))
          };
        }
        if (sql.includes("FROM customers c") && sql.includes("c.first_recurring_date BETWEEN")) {
          return {
            rows: Array.from({ length: 5 }, () => ({
              source: "website",
              source_raw: "website",
              metadata: {},
              monthly_recurring_revenue: null,
              source_evidence: []
            }))
          };
        }
        if (sql.includes("FROM cancellations")) {
          return {
            rows: [{
              counted_cancellations: 3,
              raw_cancellation_rows: 3,
              unique_cancellation_candidates: 3,
              duplicate_rows_excluded: 0,
              subscription_only_active_excluded: 0,
              pause_rows_excluded: 0,
              needs_review: 0
            }]
          };
        }
        if (sql.includes("matched_future_conversion_source_rows")) {
          return { rows: [] };
        }
        if (sql.includes("COUNT(*) FILTER") && sql.includes("FROM lead_customer_matches")) {
          return {
            rows: [{
              facebook_future_lead_month_credit: 0,
              website_future_lead_month_credit: 0,
              other_unknown_future_lead_month_credit: 0,
              total_future_lead_month_credit: 0,
              manual_review: 0,
              facebook_prior_period: 0,
              website_prior_period: 1,
              total_prior_period: 1
            }]
          };
        }
        return await super.query(sql, params);
      }
    }
    const summary = await new PostgresDashboardDataSource(new JulyWebsiteCloseRatePool())
      .getSummary(parseDashboardDateRange({ range: "custom", start: "2026-07-01", end: "2026-07-19" }));
    const html = renderDashboard(dashboardData(summary));

    assert.equal(summary.websiteLeads, 14);
    assert.equal(summary.newRecurringCustomers, 5);
    assert.deepEqual(summary.newRecurringCustomerBreakdown, { facebook: 0, website: 5, other: 0, unknown: 0 });
    assert.equal(summary.closeRateMetrics.websiteMatchedConversions, 5);
    assert.equal(summary.closeRateMetrics.websitePriorPeriodLeadConversions, 1);
    assert.equal(summary.priorPeriodLeadConversions, 1);
    assert.equal(summary.cancellations, 3);
    assert.equal(summary.netRecurringCustomerGrowth, 2);
    assert.equal(summary.closeRateMetrics.websiteCloseRate, 35.71);
    assert.equal(summary.closeRateMetrics.facebookCloseRate, 0);
    assert.equal(summary.closeRateMetrics.totalCloseRate, 35.71);
    assert(summary.dataNotes.some((note) => note.includes("leads created before the selected period")));
    assert(summary.dataNotes.some((note) => note.includes("source-attributed closed signups in the selected period divided by source-attributed leads/signups")));
    assert(html.includes("New Recurring Customers"));
    assert(html.includes("Other/Unknown"));
    assert(html.includes("Prior-period lead"));
    assert(html.includes("1 prior-period lead conversion(s) are shown separately from the selected-period numerator."));
    assert(html.includes("Recurring and one-time signups are included"));
  });

  it("updates Facebook and total close rates when Facebook recurring customers exist", async () => {
    class FutureFacebookCloseRatePool extends FakePool {
      override async query(sql: string, params: unknown[] = []) {
        this.queries.push({ sql, params });
        if (sql.includes("direct_signup_reporting_leads")) {
          return { rows: [] };
        }
        if (sql.includes("FROM opportunities") && sql.includes("original_lead_source,") && sql.includes("pipeline_name")) {
          return {
            rows: [
              ...Array.from({ length: 4 }, () => ({
                original_lead_source: "facebook",
                source: "facebook",
                metadata: { workflowLeadSource: "facebook" },
                pipeline_name: "New Lead to Onboarding",
                stage_name: "Facebook New Lead"
              })),
              ...Array.from({ length: 6 }, () => ({
                original_lead_source: "website",
                source: "website",
                metadata: { workflowLeadSource: "website" },
                pipeline_name: "New Lead to Onboarding",
                stage_name: "Website Quote Lead"
              }))
            ]
          };
        }
        if (sql.includes("FROM customers c") && sql.includes("c.first_recurring_date BETWEEN")) {
          return {
            rows: [
              ...Array.from({ length: 2 }, () => ({
                source: "facebook",
                source_raw: "facebook",
                metadata: {},
                monthly_recurring_revenue: null,
                source_evidence: []
              })),
              ...Array.from({ length: 3 }, () => ({
                source: "website",
                source_raw: "website",
                metadata: {},
                monthly_recurring_revenue: null,
                source_evidence: []
              }))
            ]
          };
        }
        if (sql.includes("matched_future_conversion_source_rows")) {
          return { rows: [] };
        }
        if (sql.includes("COUNT(*) FILTER") && sql.includes("FROM lead_customer_matches")) {
          return {
            rows: [{
              facebook_future_lead_month_credit: 0,
              website_future_lead_month_credit: 0,
              other_unknown_future_lead_month_credit: 0,
              total_future_lead_month_credit: 0,
              manual_review: 0,
              facebook_prior_period: 0,
              website_prior_period: 0,
              total_prior_period: 0
            }]
          };
        }
        return await super.query(sql, params);
      }
    }
    const summary = await new PostgresDashboardDataSource(new FutureFacebookCloseRatePool())
      .getSummary(parseDashboardDateRange({ range: "custom", start: "2026-07-01", end: "2026-07-19" }));

    assert.equal(summary.closeRateMetrics.facebookCloseRate, 50);
    assert.equal(summary.closeRateMetrics.websiteCloseRate, 50);
    assert.equal(summary.closeRateMetrics.totalCloseRate, 50);
    assert.equal(summary.closeRateMetrics.totalMatchedConversions, 5);
  });

  it("credits the original lead month for a preserved future conversion without inflating that month leads", async () => {
    class OriginalLeadMonthCreditPool extends FakePool {
      override async query(sql: string, params: unknown[] = []) {
        this.queries.push({ sql, params });
        if (sql.includes("FROM opportunities") && sql.includes("original_lead_source,") && sql.includes("pipeline_name")) {
          return {
            rows: Array.from({ length: 10 }, () => ({
              original_lead_source: "website",
              source: "website",
              metadata: { workflowLeadSource: "website" },
              pipeline_name: "New Lead to Onboarding",
              stage_name: "Website Quote Lead"
            }))
          };
        }
        if (sql.includes("FROM customers c") && sql.includes("c.first_recurring_date BETWEEN")) {
          return { rows: [] };
        }
        if (sql.includes("matched_future_conversion_source_rows")) {
          return {
            rows: [{
              original_lead_source: "website",
              source: "website",
              metadata: { workflowLeadSource: "website" },
              pipeline_name: "New Lead to Onboarding",
              stage_name: "Website Quote Lead",
              matched_customer_source_evidence: []
            }]
          };
        }
        if (sql.includes("COUNT(*) FILTER") && sql.includes("FROM lead_customer_matches")) {
          return {
            rows: [{
              facebook_future_lead_month_credit: 0,
              website_future_lead_month_credit: 1,
              other_unknown_future_lead_month_credit: 0,
              total_future_lead_month_credit: 1,
              manual_review: 0,
              facebook_prior_period: 0,
              website_prior_period: 0,
              total_prior_period: 0
            }]
          };
        }
        return await super.query(sql, params);
      }
    }
    const summary = await new PostgresDashboardDataSource(new OriginalLeadMonthCreditPool())
      .getSummary(parseDashboardDateRange({ range: "lastMonth" }));

    assert.equal(summary.websiteLeads, 10);
    assert.equal(summary.closeRateMetrics.websiteMatchedConversions, 1);
    assert.equal(summary.closeRateMetrics.websiteCloseRate, 10);
    assert.equal(summary.priorPeriodLeadConversions, 0);
  });

  it("calculates recurring revenue per service hour from completed Sweep&Go job rows", () => {
    const metrics = calculateCompletedJobRevenueMetrics([
      completedJobRow({ client_id: "same-yard", price: "60.00", duration: "00:30", type: "recurring" }),
      completedJobRow({ client_id: "same-yard", price: "20.00", duration: "00:00", pricing_plan_name: "Fresh Poo" }),
      completedJobRow({ client_id: "skipped-yard", price: "50.00", duration: "00:10", status_name: "skipped", type: "recurring" }),
      completedJobRow({ client_id: "skipped-spray-yard", price: "10.00", duration: "00:00", status_name: "skipped", pricing_plan_name: "Fresh Poo" }),
      completedJobRow({ client_id: "skipped-missing-price-yard", duration: "00:10", status_name: "skipped", type: "recurring" }),
      completedJobRow({ client_id: "missed-yard", price: "50.00", duration: "00:10", status_name: "missed" }),
      completedJobRow({ client_id: "canceled-yard", price: "50.00", duration: "00:10", status_name: "canceled" }),
      completedJobRow({ client_id: "dispatched-yard", price: "50.00", duration: "00:10", status_name: "dispatched" }),
      completedJobRow({ client_id: "free-initial", price: "0.00", duration: "01:00", type: "initial" }),
      completedJobRow({ client_id: "one-time-yard", price: "120.00", duration: "00:45", type: "one_time" }),
      completedJobRow({ client_id: "custom-yard", price: "40.00", duration: "00:15", type: "custom" })
    ], parseDashboardDateRange({ range: "custom", start: "2026-07-01", end: "2026-07-19" }));

    assert.equal(metrics.status, "available");
    assert.equal(metrics.completedRecurringRevenue, 80);
    assert.equal(metrics.skippedRecurringRevenue, 60);
    assert.equal(metrics.serviceRevenue, 140);
    assert.equal(metrics.serviceHours, 0.5);
    assert.equal(metrics.completedStops, 1);
    assert.equal(metrics.completedJobs, 2);
    assert.equal(metrics.rawCompletedJobRows, 11);
    assert.equal(metrics.eligibleRows, 4);
    assert.equal(metrics.excludedRows, 3);
    assert.equal(metrics.missedCanceledDispatchedRowsExcluded, 3);
    assert.equal(metrics.nonRecurringRowsExcluded, 3);
    assert.equal(metrics.initialCleanupRowsExcluded, 1);
    assert.equal(metrics.oneTimeCleanupRowsExcluded, 1);
    assert.equal(metrics.customNonRecurringRowsExcluded, 1);
    assert.equal(metrics.missingPriceRows, 1);
    assert.equal(metrics.skippedRecurringMissingPriceRows, 1);
    assert.equal(metrics.skippedRecurringJobs, 2);
    assert.equal(metrics.initialCleanupHoursExcluded, 1);
    assert.equal(metrics.oneTimeCleanupHoursExcluded, 0.75);
    assert.equal(metrics.customNonRecurringHoursExcluded, 0.25);
    assert.equal(metrics.sameStopGroupsCreated, 1);
    assert.equal(metrics.scoopSprayCombinedStopGroups, 1);
    assert.equal(metrics.pricedCompletedJobs, 2);
    assert.equal(metrics.timedCompletedJobs, 1);
    assert.equal(metrics.zeroDurationRevenueJobs, 1);
    assert.equal(metrics.zeroDurationRows, 1);
    assert.equal(metrics.zeroDurationRowsAttachedToValidStop, 1);
    assert.equal(metrics.zeroDurationRowsExcluded, 0);
    assert.equal(metrics.scoopingRevenue, 110);
    assert.equal(metrics.sprayRevenue, 30);
    assert.equal(metrics.revenuePerStop, 140);
    assert.equal(metrics.averageMinutesPerStop, 30);
  });

  it("excludes completed missing-price jobs from recurring revenue and service time", () => {
    const metrics = calculateCompletedJobRevenueMetrics([
      completedJobRow({ client_id: "priced-yard", price: "80.00", duration: "00:40", type: "recurring" }),
      completedJobRow({ client_id: "missing-price-yard", duration: "00:20", type: "recurring" })
    ], parseDashboardDateRange({ range: "custom", start: "2026-07-01", end: "2026-07-19" }));

    assert.equal(metrics.status, "available");
    assert.equal(metrics.serviceRevenue, 80);
    assert.equal(metrics.serviceHours, 0.67);
    assert.equal(metrics.missingPriceRows, 1);
    assert.equal(metrics.completedStops, 1);
    assert.equal(metrics.pricedCompletedJobs, 1);
    assert.equal(metrics.timedCompletedJobs, 1);
    assert.equal(metrics.revenuePerStop, 80);
  });

  it("uses stored completed job facts for dashboard service-hour revenue when available", async () => {
    const pool = new CompletedJobsFactPool();
    const summary = await new PostgresDashboardDataSource(pool)
      .getSummary(parseDashboardDateRange({ range: "custom", start: "2026-07-01", end: "2026-07-19" }));

    assert.equal(summary.averageRevenuePerHour, 260);
    assert.equal(summary.revenuePerHourMetrics.completedRecurringRevenue, 80);
    assert.equal(summary.revenuePerHourMetrics.skippedRecurringRevenue, 50);
    assert.equal(summary.revenuePerHourMetrics.skippedRecurringJobs, 1);
    assert.equal(summary.revenuePerHourMetrics.serviceRevenue, 130);
    assert.equal(summary.revenuePerHourMetrics.completedStops, 1);
    assert.equal(summary.revenuePerHourMetrics.sprayRevenue, 20);
    assert.equal(summary.averageRevenuePerShiftHour, null);
    assert.equal(summary.revenuePerShiftHourMetrics.status, "unavailable");
    assert(pool.queries.some((query) => query.sql.includes("FROM sweepandgo_completed_jobs")));
  });

  it("keeps service-hour revenue unavailable when completed jobs have no usable service time", () => {
    const metrics = calculateCompletedJobRevenueMetrics([
      completedJobRow({ client_id: "same-yard", price: "20.00", duration: "00:00", pricing_plan_name: "Fresh Poo" })
    ], parseDashboardDateRange({ range: "custom", start: "2026-07-01", end: "2026-07-19" }));

    assert.equal(metrics.status, "unavailable");
    assert.equal(metrics.serviceRevenue, 20);
    assert.equal(metrics.serviceHours, 0);
    assert.equal(metrics.zeroDurationRows, 1);
    assert.equal(metrics.zeroDurationRowsAttachedToValidStop, 0);
    assert.equal(metrics.zeroDurationRowsExcluded, 0);
    assert.equal(metrics.unavailableReason, "Stored completed job rows did not include usable positive service duration.");
  });

  it("includes skipped recurring revenue without creating service time or completed stops", () => {
    const metrics = calculateCompletedJobRevenueMetrics([
      completedJobRow({ client_id: "skipped-yard", price: "50.00", duration: "00:20", type: "recurring", status_name: "skipped" }),
      completedJobRow({ client_id: "skipped-spray-yard", price: "10.00", duration: "00:00", pricing_plan_name: "Fresh Poo", status_name: "skipped" })
    ], parseDashboardDateRange({ range: "custom", start: "2026-07-01", end: "2026-07-19" }));

    assert.equal(metrics.status, "unavailable");
    assert.equal(metrics.completedRecurringRevenue, 0);
    assert.equal(metrics.skippedRecurringRevenue, 60);
    assert.equal(metrics.serviceRevenue, 60);
    assert.equal(metrics.serviceHours, 0);
    assert.equal(metrics.completedStops, 0);
    assert.equal(metrics.completedJobs, 0);
    assert.equal(metrics.revenuePerStop, null);
    assert.equal(metrics.averageMinutesPerStop, null);
    assert.equal(metrics.unavailableReason, "Stored completed job rows did not include usable positive service duration.");
  });

  it("calculates average revenue per shift hour from deduped payroll shift rows", async () => {
    const summary = await new PostgresDashboardDataSource(new CompletedJobsWithShiftPool())
      .getSummary(parseDashboardDateRange({ range: "custom", start: "2026-07-01", end: "2026-07-19" }));
    const html = renderDashboard(dashboardData(summary));

    assert.equal(summary.revenuePerHourMetrics.serviceRevenue, 130);
    assert.equal(summary.revenuePerShiftHourMetrics.rawShiftRows, 3);
    assert.equal(summary.revenuePerShiftHourMetrics.dedupedShiftRows, 2);
    assert.equal(summary.revenuePerShiftHourMetrics.duplicateShiftRowsExcluded, 1);
    assert.deepEqual(summary.revenuePerShiftHourMetrics.technicianShiftHours, [
      { technician: "Alejandro Hinostroza", hours: 2 },
      { technician: "Bryan Long", hours: 1.5 }
    ]);
    assert.equal(summary.revenuePerShiftHourMetrics.shiftHours, 3.5);
    assert.equal(summary.revenuePerShiftHourMetrics.unadjustedShiftHours, 3.5);
    assert.equal(summary.averageRevenuePerShiftHour, 37.14);
    assert.equal(summary.averageRevenuePerShiftHourReason, "Field-assigned recurring earned revenue, including paid skips and excluding office assignments, divided by adjusted recurring field shift hours. Initial and one-time cleanup time is removed.");
    assert(summary.dataNotes.includes("Revenue Per Recurring Shift Hour uses field-assigned recurring earned revenue, including paid skips and excluding office assignments, divided by deduped field shift hours after subtracting initial, one-time, and custom cleanup job time."));
    assert(html.includes("Revenue Per Recurring Shift Hour"));
    assert(html.includes("Recurring Route Productivity"));
    assert(html.includes("Skipped recurring revenue included"));
    assert(html.includes("Paid skipped recurring jobs count as revenue only."));
  });

  it("withholds a shift-hour rate when completed work is on a date without a shift", async () => {
    const range = parseDashboardDateRange({ range: "custom", start: "2026-07-01", end: "2026-07-02" });
    class MissingLaborPool extends CompletedJobsWithShiftPool {
      override async query(sql: string, params: unknown[] = []) {
        const result = await super.query(sql, params);
        if (!sql.includes("FROM sweepandgo_completed_jobs")) return result;
        return { rows: [...result.rows, {
          serviceDate: "2026-07-02", technicianKey: "9638", stopFingerprint: "stop-3",
          jobStatus: "completed", jobType: "recurring", allocatedServicePrice: 70,
          recordedDurationMinutes: 20, isSpray: false, isInitial: false
        }, {
          serviceDate: "2026-07-02", technicianKey: "5528", stopFingerprint: "office-stop",
          jobStatus: "completed", jobType: "recurring", allocatedServicePrice: 27,
          recordedDurationMinutes: 20, isSpray: false, isInitial: false
        }] };
      }
    }
    const result = await new PostgresDashboardDataSource(new MissingLaborPool()).getSummary(range);
    assert.equal(result.revenuePerHourMetrics.serviceRevenue, 227);
    assert.equal(result.averageRevenuePerShiftHour, null);
    assert.match(result.revenuePerShiftHourMetrics.unavailableReason ?? "", /2026-07-02/);

    class PortalLaborPool extends MissingLaborPool {
      override async query(sql: string, params: unknown[] = []) {
        if (sql.includes("to_regclass('public.sweepandgo_portal_field_shifts')")) {
          return { rows: [{ table_name: "sweepandgo_portal_field_shifts" }] };
        }
        if (sql.includes("FROM sweepandgo_portal_field_shifts")) {
          return { rows: [
            { shiftId: "101", employeeId: "9638", shiftDate: "2026-07-01", durationMinutes: 120, receivedAt: "2026-07-03T14:00:00Z" },
            { shiftId: "103", employeeId: "9638", shiftDate: "2026-07-02", durationMinutes: 60, receivedAt: "2026-07-03T14:00:00Z" }
          ] };
        }
        return await super.query(sql, params);
      }
    }
    const repaired = await new PostgresDashboardDataSource(new PortalLaborPool()).getSummary(range);
    assert.equal(repaired.revenuePerShiftHourMetrics.shiftHours, 4.5);
    assert.equal(repaired.revenuePerShiftHourMetrics.serviceRevenue, 200);
    assert.equal(repaired.averageRevenuePerShiftHour, 44.44);
  });

  it("subtracts non-recurring cleanup duration from recurring shift-hour productivity", async () => {
    class NonRecurringShiftPool extends CompletedJobsWithShiftPool {
      override async query(sql: string, params: unknown[] = []) {
        this.queries.push({ sql, params });
        if (sql.includes("FROM sweepandgo_completed_jobs")) {
          return {
            rows: [
              {
                serviceDate: "2026-07-01",
                technicianKey: "tech-1",
                stopFingerprint: "recurring-stop",
                jobStatus: "completed",
                jobType: "recurring",
                allocatedServicePrice: 80,
                recordedDurationMinutes: 60,
                isSpray: false,
                isInitial: false
              },
              {
                serviceDate: "2026-07-01",
                technicianKey: "tech-1",
                stopFingerprint: "initial-stop",
                jobStatus: "completed",
                jobType: "initial",
                allocatedServicePrice: 150,
                recordedDurationMinutes: 60,
                isSpray: false,
                isInitial: true
              },
              {
                serviceDate: "2026-07-01",
                technicianKey: "tech-1",
                stopFingerprint: "one-time-stop",
                jobStatus: "completed",
                jobType: "one_time",
                allocatedServicePrice: 120,
                recordedDurationMinutes: 30,
                isSpray: false,
                isInitial: false
              },
              {
                serviceDate: "2026-07-01",
                technicianKey: "tech-1",
                stopFingerprint: "custom-stop",
                jobStatus: "completed",
                jobType: "custom",
                allocatedServicePrice: 40,
                recordedDurationMinutes: 30,
                isSpray: false,
                isInitial: false
              }
            ]
          };
        }
        return await super.query(sql, params);
      }
    }

    const summary = await new PostgresDashboardDataSource(new NonRecurringShiftPool())
      .getSummary(parseDashboardDateRange({ range: "custom", start: "2026-07-01", end: "2026-07-19" }));

    assert.equal(summary.revenuePerHourMetrics.serviceRevenue, 80);
    assert.equal(summary.revenuePerHourMetrics.serviceHours, 1);
    assert.equal(summary.revenuePerHourMetrics.initialCleanupHoursExcluded, 1);
    assert.equal(summary.revenuePerHourMetrics.oneTimeCleanupHoursExcluded, 0.5);
    assert.equal(summary.revenuePerHourMetrics.customNonRecurringHoursExcluded, 0.5);
    assert.equal(summary.revenuePerShiftHourMetrics.unadjustedShiftHours, 3.5);
    assert.equal(summary.revenuePerShiftHourMetrics.initialCleanupHoursSubtracted, 1);
    assert.equal(summary.revenuePerShiftHourMetrics.oneTimeCleanupHoursSubtracted, 0.5);
    assert.equal(summary.revenuePerShiftHourMetrics.otherNonRecurringHoursSubtracted, 0.5);
    assert.equal(summary.revenuePerShiftHourMetrics.shiftHours, 1.5);
    assert.equal(summary.averageRevenuePerShiftHour, 53.33);
  });

  it("keeps adjusted recurring shift hours from going negative", async () => {
    class NegativeAdjustmentPool extends CompletedJobsWithShiftPool {
      override async query(sql: string, params: unknown[] = []) {
        this.queries.push({ sql, params });
        if (sql.includes("FROM sweepandgo_completed_jobs")) {
          return {
            rows: [
              {
                serviceDate: "2026-07-01",
                technicianKey: "tech-1",
                stopFingerprint: "recurring-stop",
                jobStatus: "completed",
                jobType: "recurring",
                allocatedServicePrice: 80,
                recordedDurationMinutes: 15,
                isSpray: false,
                isInitial: false
              },
              {
                serviceDate: "2026-07-01",
                technicianKey: "tech-1",
                stopFingerprint: "initial-stop",
                jobStatus: "completed",
                jobType: "initial",
                allocatedServicePrice: 150,
                recordedDurationMinutes: 300,
                isSpray: false,
                isInitial: true
              }
            ]
          };
        }
        if (sql.includes("event_type IN ('payroll:shift_info'")) {
          return {
            rows: [
              payrollShiftRow({ employee_id: 9638, shift_id: 101, shift_date: "2026-07-01", duration_time: 60 }, "2026-07-01T18:00:00.000Z")
            ]
          };
        }
        return await super.query(sql, params);
      }
    }

    const summary = await new PostgresDashboardDataSource(new NegativeAdjustmentPool())
      .getSummary(parseDashboardDateRange({ range: "custom", start: "2026-07-01", end: "2026-07-19" }));

    assert.equal(summary.revenuePerShiftHourMetrics.unadjustedShiftHours, 1);
    assert.equal(summary.revenuePerShiftHourMetrics.initialCleanupHoursSubtracted, 5);
    assert.equal(summary.revenuePerShiftHourMetrics.shiftHours, 0);
    assert.equal(summary.averageRevenuePerShiftHour, null);
    assert.equal(summary.revenuePerShiftHourMetrics.status, "unavailable");
  });

  it("uses safe cost per new customer display rules", async () => {
    class CostPool extends FakePool {
      private readonly input: { spend: number; customers: number };

      constructor(input: { spend: number; customers: number }) {
        super();
        this.input = input;
      }

      override async query(sql: string, params: unknown[] = []) {
        this.queries.push({ sql, params });
        if (sql.includes("FROM daily_ad_performance")) {
          return { rows: [{ meta_spend: this.input.spend, google_spend: 0 }] };
        }
        if (sql.includes("FROM customers c") && sql.includes("c.first_recurring_date BETWEEN")) {
          return {
            rows: Array.from({ length: this.input.customers }, () => ({
              source: "website",
              source_raw: "website",
              metadata: {},
              monthly_recurring_revenue: null,
              source_evidence: []
            }))
          };
        }
        return await super.query(sql, params);
      }
    }

    const noSpendNoCustomers = await new PostgresDashboardDataSource(new CostPool({ spend: 0, customers: 0 }))
      .getSummary(parseDashboardDateRange({ range: "today" }));
    assert.equal(noSpendNoCustomers.costPerNewRecurringCustomer, 0);
    assert.equal(noSpendNoCustomers.costPerNewRecurringCustomerNote, "No ad spend");

    const spendNoCustomers = await new PostgresDashboardDataSource(new CostPool({ spend: 100, customers: 0 }))
      .getSummary(parseDashboardDateRange({ range: "today" }));
    assert.equal(spendNoCustomers.costPerNewRecurringCustomer, null);
    assert.equal(spendNoCustomers.costPerNewRecurringCustomerNote, "No new customers");

    const spendAndCustomers = await new PostgresDashboardDataSource(new CostPool({ spend: 100, customers: 4 }))
      .getSummary(parseDashboardDateRange({ range: "today" }));
    assert.equal(spendAndCustomers.costPerNewRecurringCustomer, 25);
    assert.equal(spendAndCustomers.costPerNewRecurringCustomerStatus, "available");
  });

  it("flags stale Sweep&Go sync runs in sync health", async () => {
    const service = new PostgresDashboardDataSource(new SyncHealthPool());
    const syncHealth = await service.getSyncHealth(parseDashboardDateRange({ range: "today" }));

    assert.equal(syncHealth.rows[0]?.provider, "sweepandgo");
    assert.equal(syncHealth.rows[0]?.isStale, true);
    assert(syncHealth.rows[0]?.staleWarning?.includes("older than 24 hours"));
  });

  it("calculates Google Ads campaign CPC, conversions, conversion cost, and dashboard leads separately", async () => {
    const service = new PostgresDashboardDataSource(new CampaignPerformancePool({
      spend: 207.54,
      clicks: 34,
      conversions: 0,
      dashboardLeads: 2
    }));
    const sources = await service.getSources(parseDashboardDateRange({ range: "thisMonth" }));
    const [row] = sources.campaignPerformance;

    assert.equal(row?.provider, "google_ads");
    assert.equal(row?.campaignCount, 2);
    assert.equal(row?.spend, 207.54);
    assert.equal(row?.clicks, 34);
    assert.equal(row?.averageCpc, 6.1);
    assert.equal(row?.adPlatformConversions, 0);
    assert.equal(row?.costPerAdPlatformConversion, null);
    assert.equal(row?.leads, 0);
    assert.equal(row?.dashboardLeads, 2);
  });

  it("renders campaign performance with ad conversions and Dashboard Leads labels", async () => {
    const summary = await new PostgresDashboardDataSource(new FakePool())
      .getSummary(parseDashboardDateRange({ range: "thisMonth" }));
    const sources = await new PostgresDashboardDataSource(new CampaignPerformancePool({
      spend: 207.54,
      clicks: 34,
      conversions: 2.5,
      dashboardLeads: 2
    })).getSources(parseDashboardDateRange({ range: "thisMonth" }));
    const html = renderDashboard({
      ...dashboardData(summary),
      sources
    });

    assert(html.includes("Avg CPC"));
    assert(html.includes("Ad Conv."));
    assert(html.includes("Cost / Conv."));
    assert(html.includes("Dash Leads"));
    assert(html.includes("$207.54"));
    assert(html.includes("$6.10"));
    assert(html.includes(">2.5<"));
    assert(html.includes("$83.02"));
    assert(html.includes(">2</td>"));
    assert(!html.includes("<th>Clicks</th><th>Leads</th>"));
  });

  it("renders unavailable campaign CPC and conversion cost without misleading zero-dollar values", async () => {
    const summary = await new PostgresDashboardDataSource(new FakePool())
      .getSummary(parseDashboardDateRange({ range: "thisMonth" }));
    const sources = await new PostgresDashboardDataSource(new CampaignPerformancePool({
      spend: 25,
      clicks: 0,
      conversions: 0,
      dashboardLeads: 0
    })).getSources(parseDashboardDateRange({ range: "thisMonth" }));
    const html = renderDashboard({
      ...dashboardData(summary),
      sources
    });

    assert(html.includes("No clicks"));
    assert(html.includes("No conversions"));
    assert(!html.includes("$0.00</td><td>0</td><td>$0.00"));
  });

  it("treats Google as connected when monthly spend is stored", async () => {
    const service = new PostgresDashboardDataSource(new GoogleSpendPool({
      metaSpend: 0,
      googleSpend: 51.69,
      hasSuccessfulSync: true,
      hasHistoricalPerformance: true,
      latestStatus: "completed"
    }));
    const summary = await service.getSummary(parseDashboardDateRange({ range: "thisMonth" }));

    assert.equal(summary.googleSpend, 51.69);
    assert.equal(summary.googleAdsStatus.connected, true);
    assert(!summary.dataNotes.some((note) => note.includes("not connected")));
  });

  it("shows zero Google spend when connected but selected day has no spend", async () => {
    const service = new PostgresDashboardDataSource(new GoogleSpendPool({
      metaSpend: 0,
      googleSpend: 0,
      hasSuccessfulSync: true,
      hasHistoricalPerformance: true,
      latestStatus: "completed"
    }));
    const summary = await service.getSummary(parseDashboardDateRange({ range: "today" }));
    const html = renderDashboard(dashboardData(summary));

    assert.equal(summary.googleSpend, 0);
    assert.equal(summary.googleAdsStatus.connected, true);
    assert(html.includes("Google Spend"));
    assert(html.includes("$0.00"));
    assert(!html.includes("Not connected yet"));
  });

  it("marks Google as not connected only when no successful sync or performance rows exist", async () => {
    const service = new PostgresDashboardDataSource(new GoogleSpendPool({
      metaSpend: 0,
      googleSpend: 0,
      hasSuccessfulSync: false,
      hasHistoricalPerformance: false
    }));
    const summary = await service.getSummary(parseDashboardDateRange({ range: "today" }));
    const html = renderDashboard(dashboardData(summary));

    assert.equal(summary.googleAdsStatus.connected, false);
    assert(summary.dataNotes.some((note) => note.includes("Google Ads is not connected yet")));
    assert(html.includes("Not connected yet"));
  });

  it("keeps historical Google spend visible when the latest sync failed", async () => {
    const service = new PostgresDashboardDataSource(new GoogleSpendPool({
      metaSpend: 0,
      googleSpend: 51.69,
      hasSuccessfulSync: true,
      hasHistoricalPerformance: true,
      latestStatus: "failed"
    }));
    const summary = await service.getSummary(parseDashboardDateRange({ range: "thisMonth" }));
    const html = renderDashboard(dashboardData(summary));

    assert.equal(summary.googleAdsStatus.connected, true);
    assert.equal(summary.googleAdsStatus.latestFailed, true);
    assert.equal(summary.googleSpend, 51.69);
    assert(html.includes("$51.69"));
    assert(!html.includes("Not connected yet"));
    assert(summary.dataNotes.some((note) => note.includes("Latest Google Ads sync failed")));
  });

  it("renders Meta and connected Google zero-spend cards consistently", async () => {
    const summary = await new PostgresDashboardDataSource(new GoogleSpendPool({
      metaSpend: 0,
      googleSpend: 0,
      hasSuccessfulSync: true,
      hasHistoricalPerformance: false,
      latestStatus: "completed"
    })).getSummary(parseDashboardDateRange({ range: "today" }));
    const html = renderDashboard(dashboardData(summary));

    const zeroMoneyOccurrences = html.match(/\$0\.00/g)?.length ?? 0;
    assert(zeroMoneyOccurrences >= 3);
    assert(!html.includes("Not connected yet"));
  });
});

describe("dashboard HTTP access", () => {
  it("disables the dashboard when DASHBOARD_PASSWORD is missing", async () => {
    const handler = testHandler({ dashboardPassword: undefined }, summaryOnlyDataSource);
    const response = await request({ handler, method: "GET", url: "/dashboard" });

    assert.equal(response.status, 503);
    assert(response.text.includes("DASHBOARD_PASSWORD"));
  });

  it("requires dashboard authentication before returning HTML or API data", async () => {
    const handler = testHandler({ dashboardPassword: "dashboard-secret" }, summaryOnlyDataSource);

    const htmlResponse = await request({ handler, method: "GET", url: "/dashboard" });
    const apiResponse = await request({ handler, method: "GET", url: "/api/dashboard/summary" });

    assert.equal(htmlResponse.status, 401);
    assert.equal(apiResponse.status, 401);
    assert.deepEqual(JSON.parse(apiResponse.text), { error: "dashboard_auth_required" });
  });

  it("returns protected aggregate dashboard API data with the password header", async () => {
    const handler = testHandler({ dashboardPassword: "dashboard-secret" }, summaryOnlyDataSource);
    const response = await request({
      handler,
      method: "GET",
      url: "/api/dashboard/summary?range=custom&start=2026-06-01&end=2026-06-07",
      headers: { "x-dashboard-password": "dashboard-secret" }
    });

    const body = JSON.parse(response.text);
    assert.equal(response.status, 200);
    assert.equal(body.totalAdSpend, 10);
    assert.equal(body.range.startDate, "2026-06-01");
    assert(!response.text.includes("dashboard-secret"));
  });
});

function testHandler(configOverrides: Partial<AppConfig>, dashboardDataSource: DashboardDataSource) {
  return createRequestHandler({
    config: {
      nodeEnv: "test",
      port: 0,
      host: "127.0.0.1",
      webhookPathSecret: "test-secret",
      databaseUrl: undefined,
      sweepgoApiToken: undefined,
      sweepgoBaseUrl: "https://openapi.sweepandgo.com",
      dailyDashboardEnabled: false,
      dailyDashboardRecipient: "placeholder@example.invalid",
      dailyDashboardFrom: undefined,
      dailyDashboardTimeZone: "America/Phoenix",
      smtpHost: undefined,
      smtpPort: 587,
      smtpSecure: false,
      smtpUser: undefined,
      smtpPassword: undefined,
      goHighLevelWebhookSecret: undefined,
      goHighLevelPrivateIntegrationToken: undefined,
      goHighLevelApiBaseUrl: "https://services.leadconnectorhq.com",
      goHighLevelApiVersion: "2021-07-28",
      goHighLevelLocationId: undefined,
      goHighLevelPipelineId: undefined,
      goHighLevelPipelineName: "Fresh Leads to Onboarding",
      goHighLevelFacebookStageId: undefined,
      goHighLevelFacebookStageName: "Facebook New Lead",
      goHighLevelWebsiteStageId: undefined,
      goHighLevelWebsiteStageName: "Website Quote Lead",
      gmailWebhookSecret: undefined,
      metaAdsWebhookSecret: undefined,
      metaAccessToken: undefined,
      metaAdAccountId: undefined,
      metaApiVersion: "v23.0",
      metaApiBaseUrl: "https://graph.facebook.com",
      metaAppId: undefined,
      metaAppSecret: undefined,
      metaBusinessId: undefined,
      googleAdsWebhookSecret: undefined,
      googleAdsDeveloperToken: undefined,
      googleAdsCustomerId: undefined,
      googleAdsLoginCustomerId: undefined,
      googleAdsClientId: undefined,
      googleAdsClientSecret: undefined,
      googleAdsRefreshToken: undefined,
      googleAdsApiVersion: "v24",
      googleAdsApiBaseUrl: "https://googleads.googleapis.com",
      googleAdsOAuthTokenUrl: "https://oauth2.googleapis.com/token",
      dashboardPassword: "dashboard-secret",
      ...configOverrides
    },
    webhookStore: new InMemoryWebhookEventStore(),
    dashboardDataSource
  });
}

function dashboardData(summary: DashboardSummary): DashboardData {
  return {
    summary,
    trends: [],
    sources: {
      leadSources: [],
      campaignPerformance: [],
      unmatchedLeads: { count: 0, note: "No unmatched leads." },
      matchingStatus: "Stable matches only."
    },
    syncHealth: { rows: [] }
  };
}

function completedJobRow(data: Record<string, unknown>) {
  return {
    receivedAt: "2026-07-01T12:00:00.000Z",
    payload: {
      data: {
        date: "2026-07-01",
        status_name: "completed",
        assigned_to_id: 1,
        ...data
      }
    }
  };
}

function oneTimeCleanupIntakeRow(input: {
  date?: string;
  fingerprint: string;
  name: string;
  address: string;
  source: string;
  visitId?: string;
  clientIdentifier?: string;
  email?: string;
  sparseIntake?: boolean;
}) {
  return {
    cleanup_date: input.date ?? "2026-07-26",
    event_type: "client:client_onboarding_onetime",
    trigger_event_fingerprint: input.fingerprint,
    customer_email: input.email ?? null,
    customer_name: input.sparseIntake ? null : input.name,
    client_identifier: input.clientIdentifier ?? null,
    service_type: "one-time",
    verified_details: input.sparseIntake ? {} : {
      customerName: { value: input.name },
      serviceAddress: { value: input.address },
      serviceType: { value: "one-time" },
      how_heard_answer: { value: input.source }
    },
    payload: input.visitId ? { visit_id: input.visitId } : {},
    webhook_payload: {
      data: {
        customer_name: input.name,
        email: input.email,
        service_address: input.address,
        how_heard_answer: input.source
      }
    },
    sweepandgo_details: {}
  };
}

function payrollShiftRow(data: Record<string, unknown>, receivedAt: string) {
  return {
    eventType: "payroll:shift_info",
    receivedAt,
    processingStatus: "processed",
    payload: {
      data
    },
    eventFingerprint: `shift-${receivedAt}`
  };
}

async function request(input: {
  handler: ReturnType<typeof createRequestHandler>;
  method: string;
  url: string;
  body?: string;
  headers?: Record<string, string>;
}) {
  const chunks: Buffer[] = [];
  const requestBody = input.body === undefined ? [] : [Buffer.from(input.body)];
  const request = Readable.from(requestBody) as IncomingMessage;
  request.method = input.method;
  request.url = input.url;
  request.headers = input.headers ?? {};

  const response = {
    statusCode: 200,
    headers: {} as Record<string, string | number | string[]>,
    setHeader(key: string, value: string | string[]) {
      this.headers[key.toLowerCase()] = value;
      return this;
    },
    writeHead(statusCode: number, headers: Record<string, string | number>) {
      this.statusCode = statusCode;
      this.headers = { ...this.headers, ...headers };
      return this;
    },
    write(chunk: string | Buffer) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      return true;
    },
    end(chunk?: string | Buffer) {
      if (chunk) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      return this;
    }
  } as unknown as ServerResponse & {
    statusCode: number;
    headers: Record<string, string | number | string[]>;
  };

  await input.handler(request, response);
  return {
    status: response.statusCode,
    headers: response.headers,
    text: Buffer.concat(chunks).toString("utf8")
  };
}
