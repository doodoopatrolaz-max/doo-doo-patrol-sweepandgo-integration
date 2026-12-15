import { recurringReturnMetrics, type RecurringReturn } from "./recurringReturns.ts";
import { enumerateDates, type DashboardDateRange } from "./dateRange.ts";
import { calculateCompletedJobRevenueMetrics, calculateCompletedJobRevenueMetricsFromFacts } from "./serviceRevenue.ts";
import {
  DASHBOARD_SOURCE_BUCKETS,
  addToDetailedBreakdown,
  classifyDashboardSource,
  emptyDetailedSourceBreakdown,
  higherPriorityDashboardSourceBucket,
  type DashboardDetailedSourceBreakdown,
  type DashboardSourceBucket
} from "./sourceAttribution.ts";
import type {
  DashboardCampaignRow,
  DashboardAdProviderStatus,
  DashboardCancellationMetrics,
  DashboardCloseRateMetrics,
  DashboardCostPerNewCustomerStatus,
  DashboardDataSource,
  DashboardOneTimeCleanupMetrics,
  DashboardRevenuePerHourMetrics,
  DashboardRevenuePerShiftHourMetrics,
  DashboardSourceBreakdown,
  DashboardSourceRow,
  DashboardSources,
  DashboardSummary,
  DashboardSyncHealth,
  DashboardTrendPoint
} from "./types.ts";

type Queryable = {
  query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
};

type LegacySource = keyof DashboardSourceBreakdown;

const SOURCES: DashboardSourceRow["source"][] = DASHBOARD_SOURCE_BUCKETS;
const DASHBOARD_LEAD_EXCLUSION_METRICS = "ARRAY['lead_denominator', 'dashboard_leads']";
const DASHBOARD_REPORTING_TIME_ZONE = "America/Phoenix";
export const TEMP_AVERAGE_MONTHLY_TICKET = 92;
const SWEEPGO_EMPLOYEE_NAMES: Record<string, string> = {
  "5501": "Bryan Long",
  "9638": "Alejandro Hinostroza",
  "11329": "Johnny Brown"
};
const OWNER_CONFIRMED_CHURN_BASELINES = [
  {
    startDate: "2026-07-01",
    endDate: "2026-07-31",
    activeCustomersAtStart: 252,
    note: "July churn uses owner-confirmed starting active count of 252 because historical active roster snapshot was not available."
  }
] as const;

type PayrollShiftRow = {
  employeeId?: string;
  shiftId?: string;
  shiftDate?: string;
  durationMinutes?: number;
  receivedAt?: string;
};

type NewRecurringCustomerMetrics = {
  total: number;
  mrrAdded: number | null;
  bySource: DashboardSourceBreakdown;
  sourceBreakdown: DashboardDetailedSourceBreakdown;
};

type SourceMetrics = {
  legacy: DashboardSourceBreakdown;
  detailed: DashboardDetailedSourceBreakdown;
};

type OneTimeCleanupSignup = {
  cleanupDate: string;
  dedupeKey: string;
  source: DashboardSourceBucket;
  sourceInput: Record<string, unknown>;
  rawRows: number;
};

type ChurnDenominator = {
  count: number;
  note?: string;
};

export class PostgresDashboardDataSource implements DashboardDataSource {
  private readonly pool: Queryable;

  constructor(pool: Queryable) {
    this.pool = pool;
  }

  async getSummary(range: DashboardDateRange): Promise<DashboardSummary> {
    const [
      adSpend,
      leads,
      customers,
      activeCustomers,
      oneTimeCleanupMetrics,
      cancellations,
      churnDenominator,
      revenuePerHourMetrics,
      closeRateMetricsBase,
      googleAdsStatus,
      returns
    ] = await Promise.all([
      this.adSpendByPlatform(range),
      this.leadsBySource(range),
      this.newRecurringCustomers(range),
      this.activeRecurringCustomers(),
      this.oneTimeCleanupMetrics(range),
      this.cancellations(range),
      this.activeCustomersAtRangeStart(range),
      this.revenuePerHourMetrics(range),
      this.closeRateMetrics(range),
      this.googleAdsStatus(),
      this.recurringReturns(range)
    ]);
    const priorPeriodLeadConversions = closeRateMetricsBase.totalPriorPeriodLeadConversions;

    const leadBreakdown = { ...leads.legacy };
    const leadSourceBreakdown = { ...leads.detailed };
    const recurringBreakdown = { ...customers.bySource };
    const recurringSourceBreakdown = { ...customers.sourceBreakdown };
    const facebookLeads = leadSourceBreakdown.facebook;
    const websiteLeads = leadSourceBreakdown.website_paid + leadSourceBreakdown.website_organic;
    const otherLeads = leadSourceBreakdown.referral + leadSourceBreakdown.truck_wrap + leadSourceBreakdown.other_unknown;
    const totalLeads = DASHBOARD_SOURCE_BUCKETS.reduce((sum, source) => sum + leadSourceBreakdown[source], 0);
    const newRecurringCustomers = customers.total;
    const totalAdSpend = adSpend.meta + adSpend.google;
    const estimatedMrrAdded = customers.mrrAdded === null ? null : roundMoney(customers.mrrAdded);
    const costPerNewCustomer = costPerNewRecurringCustomer(totalAdSpend, newRecurringCustomers);
    const churnRate = churnDenominator.count > 0 ? percentage(cancellations.countedCancellations, churnDenominator.count) : null;
    const churnRateDecimal = churnRate === null ? null : churnRate / 100;
    const lifetimeValue = churnRateDecimal && churnRateDecimal > 0
      ? roundMoney(TEMP_AVERAGE_MONTHLY_TICKET / churnRateDecimal)
      : null;
    const averageRevenuePerHour = revenuePerHourMetrics.status === "available" && revenuePerHourMetrics.serviceHours > 0
      ? roundMoney(revenuePerHourMetrics.serviceRevenue / revenuePerHourMetrics.serviceHours)
      : null;
    const revenuePerShiftHourMetrics = await this.revenuePerShiftHourMetrics(range, revenuePerHourMetrics);
    const averageRevenuePerShiftHour = revenuePerShiftHourMetrics.revenuePerShiftHour;
    const closeRateMetrics = {
      ...closeRateMetricsBase,
      costPerNewCustomerStatus: costPerNewCustomer.status
    };

    return {
      range,
      totalAdSpend: roundMoney(totalAdSpend),
      metaSpend: roundMoney(adSpend.meta),
      googleSpend: roundMoney(adSpend.google),
      googleAdsStatus,
      facebookLeads,
      websiteLeads,
      otherLeads,
      leadBreakdown,
      leadSourceBreakdown,
      totalLeads,
      totalActiveClients: activeCustomers.asOf ? activeCustomers.activeClients : null,
      totalActiveClientsSource: activeCustomers.source,
      totalActiveClientsAsOf: activeCustomers.asOf,
      totalActiveClientsNeedsVerification: activeCustomers.needsVerification,
      oneTimeCleanups: oneTimeCleanupMetrics.dedupedCount,
      oneTimeCleanupsReason: "One-time cleanup signups in the selected range. Separate from recurring active clients.",
      oneTimeCleanupMetrics,
      oneTimeCleanupSourceBreakdown: oneTimeCleanupMetrics.sourceBreakdown,
      newRecurringCustomers,
      newRecurringCustomerBreakdown: recurringBreakdown,
      newRecurringCustomerSourceBreakdown: recurringSourceBreakdown,
      costPerLead: totalLeads > 0 ? roundMoney(totalAdSpend / totalLeads) : null,
      costPerNewRecurringCustomer: costPerNewCustomer.value,
      costPerNewRecurringCustomerStatus: costPerNewCustomer.status,
      costPerNewRecurringCustomerNote: costPerNewCustomer.note,
      estimatedActiveMrr: null,
      estimatedActiveMrrReason: undefined,
      averageMonthlyTicket: TEMP_AVERAGE_MONTHLY_TICKET,
      averageMonthlyTicketReason: "Temporary configured constant. Update the dashboard config when the business chooses a new average ticket.",
      estimatedMrrAdded,
      cancellations: cancellations.countedCancellations,
      cancellationMetrics: cancellations,
      churnRate,
      churnRateDenominator: churnDenominator.count,
      churnRateReason: churnDenominator.count > 0
        ? `${cancellations.countedCancellations} counted cancellations divided by ${churnDenominator.count} customers active at the start of the selected range.`
        : "Churn unavailable because customers active at the start of the selected range could not be calculated.",
      lifetimeValue,
      lifetimeValueReason: lifetimeValue === null
        ? "Lifetime value unavailable when churn is zero or unavailable."
        : "Average Monthly Ticket divided by Monthly Churn Rate.",
      averageRevenuePerHour,
      averageRevenuePerHourReason: averageRevenuePerHour === null
        ? (revenuePerHourMetrics.unavailableReason ?? "Revenue Per Recurring Service Hour unavailable until stored Sweep&Go completed job rows include recurring service revenue and duration.")
        : "Recurring earned revenue, including paid skipped recurring jobs, divided by adjusted recurring service time. Initial and one-time cleanups are excluded.",
      revenuePerHourMetrics,
      averageRevenuePerShiftHour,
      averageRevenuePerShiftHourReason: averageRevenuePerShiftHour === null
        ? (revenuePerShiftHourMetrics.unavailableReason ?? "Revenue Per Recurring Shift Hour unavailable until stored Sweep&Go payroll shift rows include usable shift duration.")
        : "Field-assigned recurring earned revenue, including paid skips and excluding office assignments, divided by adjusted recurring field shift hours. Initial and one-time cleanup time is removed.",
      revenuePerShiftHourMetrics,
      priorPeriodLeadConversions,
      recurringReturnMetrics: returns,
      netRecurringCustomerGrowth: newRecurringCustomers + returns.growthContribution - cancellations.countedCancellations,
      closeRate: closeRateMetrics.totalCloseRate,
      closeRateMetrics,
      dataNotes: dataNotes({
        googleAdsStatus,
        totalLeads,
        newRecurringCustomers,
        churnRate,
        lifetimeValue,
        revenuePerHourMetrics,
        revenuePerShiftHourMetrics,
        closeRateMetrics,
        churnDenominatorNote: churnDenominator.note,
        cancellationMetrics: cancellations,
        costPerNewRecurringCustomerStatus: costPerNewCustomer.status,
        costPerNewRecurringCustomerNote: costPerNewCustomer.note,
        sweepAndGoLiveWebhookProcessingActive: true
      })
    };
  }

  async getTrends(range: DashboardDateRange): Promise<DashboardTrendPoint[]> {
    const [spendRows, reportingLeadRows, customerRows] = await Promise.all([
      this.pool.query(
        `SELECT report_date::text AS date,
                SUM(CASE WHEN platform = 'meta' THEN spend_amount ELSE 0 END)::float AS meta_spend,
                SUM(CASE WHEN platform IN ('google', 'google_ads') THEN spend_amount ELSE 0 END)::float AS google_spend
         FROM daily_ad_performance
         WHERE report_date BETWEEN $1::date AND $2::date
         GROUP BY report_date
         ORDER BY report_date`,
        [range.startDate, range.endDate]
      ),
      this.reportingLeadRows(range),
      this.pool.query(
        `SELECT first_recurring_date::text AS date,
                COUNT(*)::int AS new_recurring_customers
         FROM customers
         WHERE first_recurring_date BETWEEN $1::date AND $2::date
         GROUP BY first_recurring_date
         ORDER BY first_recurring_date`,
        [range.startDate, range.endDate]
      )
    ]);

    const spendByDate = indexByDate(spendRows.rows);
    const leadsByDate = new Map<string, SourceMetrics>();
    // Collapse before assigning dates so later evidence reattributes the original lead.
    for (const lead of collapseReportingRows(reportingLeadRows)) {
      if (!lead.date) continue;
      const entry = leadsByDate.get(lead.date) ?? { legacy: emptySourceBreakdown(), detailed: emptyDetailedSourceBreakdown() };
      entry.legacy[legacySourceFromBucket(lead.bucket)] += 1;
      addToDetailedBreakdown(entry.detailed, lead.bucket);
      leadsByDate.set(lead.date, entry);
    }
    const customersByDate = indexByDate(customerRows.rows);

    return enumerateDates(range.startDate, range.endDate).map((date) => {
      const spend = spendByDate.get(date) ?? {};
      const leads = leadsByDate.get(date);
      const customers = customersByDate.get(date) ?? {};
      const metaSpend = numberValue(spend.meta_spend);
      const googleSpend = numberValue(spend.google_spend);
      const totalSpend = metaSpend + googleSpend;
      const facebookLeads = leads?.legacy.facebook ?? 0;
      const websiteLeads = leads?.legacy.website ?? 0;
      const totalLeads = sumDetailed(leads?.detailed);
      const newRecurringCustomers = integerValue(customers.new_recurring_customers);

      return {
        date,
        metaSpend: roundMoney(metaSpend),
        googleSpend: roundMoney(googleSpend),
        totalSpend: roundMoney(totalSpend),
        facebookLeads,
        websiteLeads,
        totalLeads,
        newRecurringCustomers,
        costPerLead: totalLeads > 0 ? roundMoney(totalSpend / totalLeads) : null,
        costPerNewRecurringCustomer: newRecurringCustomers > 0 ? roundMoney(totalSpend / newRecurringCustomers) : null
      };
    });
  }

  async getSources(range: DashboardDateRange): Promise<DashboardSources> {
    const [leadRows, directSignupLeadRows, oneTimeCleanupRows, customerRows, campaignRows, unmatchedRows] = await Promise.all([
      this.pool.query(
        `SELECT o.original_lead_source,
                o.source,
                o.metadata,
                o.pipeline_name,
                o.stage_name,
                o.contact_id AS dashboard_contact_id,
                o.contact_external_id AS dashboard_ghl_contact_id,
                ct.external_ghl_id AS dashboard_contact_external_ghl_id,
                ct.primary_email AS dashboard_email,
                ct.primary_phone AS dashboard_phone,
                ${matchedCustomerSourceEvidenceSelect()}
         FROM opportunities o
         LEFT JOIN contacts ct ON ct.id = o.contact_id
         ${matchedCustomerSourceEvidenceJoin("o")}
         WHERE ${leadReportingDateSql("o.original_lead_date")} BETWEEN $1::date AND $2::date
           AND ${reportingLeadExclusionSql("o")}`,
        [range.startDate, range.endDate]
      ),
      this.directSignupLeadRows(range),
      this.oneTimeCleanupSignupRows(range),
      this.pool.query(
        `SELECT c.source,
                c.source_raw,
                c.metadata,
                c.contact_id AS dashboard_contact_id,
                c.external_sweepgo_id AS dashboard_sweepgo_customer_id,
                ct.external_ghl_id AS dashboard_ghl_contact_id,
                ct.primary_email AS dashboard_email,
                ct.primary_phone AS dashboard_phone,
                COALESCE(
                  jsonb_agg(
                    jsonb_build_object(
                      'source', cs.source,
                      'source_raw', cs.source_raw,
                      'source_provider', cs.source_provider,
                      'evidence', cs.evidence
                    )
                  ) FILTER (WHERE cs.id IS NOT NULL),
                  '[]'::jsonb
                ) AS source_evidence
         FROM customers c
         LEFT JOIN contacts ct ON ct.id = c.contact_id
         LEFT JOIN customer_sources cs ON cs.customer_id = c.id
         WHERE c.first_recurring_date BETWEEN $1::date AND $2::date
         GROUP BY c.id, ct.external_ghl_id, ct.primary_email, ct.primary_phone`,
        [range.startDate, range.endDate]
      ),
      this.pool.query(
        `SELECT provider,
                COUNT(DISTINCT external_campaign_id)::int AS campaign_count,
                SUM(spend_amount)::float AS spend,
                SUM(impressions)::int AS impressions,
                SUM(clicks)::int AS clicks,
                SUM(leads)::int AS leads,
                SUM(conversions)::int AS conversions,
                COALESCE(SUM(conversions_decimal), SUM(conversions)::numeric, 0)::float AS ad_platform_conversions
         FROM daily_ad_performance
         WHERE report_date BETWEEN $1::date AND $2::date
         GROUP BY provider
         ORDER BY provider`,
        [range.startDate, range.endDate]
      ),
      this.pool.query(
        `SELECT COUNT(*)::int AS count
         FROM opportunities o
         WHERE ${leadReportingDateSql("o.original_lead_date")} BETWEEN $1::date AND $2::date
           AND o.original_lead_source IN ('facebook', 'website')
           AND o.contact_id IS NULL
           AND ${reportingLeadExclusionSql("o")}`,
        [range.startDate, range.endDate]
      )
    ]);

    const leadCounts = rowsToSourceMetrics([
      ...leadRows.rows.map((row) => ({
      original_lead_source: row.original_lead_source,
      source: row.source,
      metadata: row.metadata,
      pipeline_name: row.pipeline_name,
      stage_name: row.stage_name,
      dashboard_contact_id: row.dashboard_contact_id,
      dashboard_ghl_contact_id: row.dashboard_ghl_contact_id,
      dashboard_contact_external_ghl_id: row.dashboard_contact_external_ghl_id,
      dashboard_email: row.dashboard_email,
      dashboard_phone: row.dashboard_phone,
      matched_customer_source_evidence: row.matched_customer_source_evidence
      })),
      ...directSignupLeadRows,
      ...oneTimeCleanupRows.map((row) => row.sourceInput)
    ]).detailed;
    const customerCounts = rowsToSourceMetrics(customerRows.rows.map((row) => ({
      source: row.source,
      source_raw: row.source_raw,
      metadata: row.metadata,
      source_evidence: row.source_evidence,
      dashboard_contact_id: row.dashboard_contact_id,
      dashboard_sweepgo_customer_id: row.dashboard_sweepgo_customer_id,
      dashboard_ghl_contact_id: row.dashboard_ghl_contact_id,
      dashboard_email: row.dashboard_email,
      dashboard_phone: row.dashboard_phone
    }))).detailed;
    const leadSources = SOURCES.map((source) => ({
      source,
      leads: leadCounts[source] ?? 0,
      newRecurringCustomers: customerCounts[source] ?? 0
    }));

    return {
      leadSources,
      campaignPerformance: campaignRows.rows.map((row) => {
        const provider = stringValue(row.provider) || "unknown";
        const spend = roundMoney(numberValue(row.spend));
        const clicks = integerValue(row.clicks);
        const adPlatformConversions = roundMetric(numberValue(row.ad_platform_conversions));
        return {
          provider,
          campaignCount: integerValue(row.campaign_count),
          spend,
          impressions: integerValue(row.impressions),
          clicks,
          averageCpc: clicks > 0 ? roundMoney(spend / clicks) : null,
          leads: integerValue(row.leads),
          conversions: integerValue(row.conversions),
          adPlatformConversions,
          costPerAdPlatformConversion: adPlatformConversions > 0 ? roundMoney(spend / adPlatformConversions) : null,
          dashboardLeads: campaignDashboardLeads(provider, leadCounts)
        };
      }) satisfies DashboardCampaignRow[],
      unmatchedLeads: {
        count: integerValue(unmatchedRows.rows[0]?.count),
        note: "Unmatched lead count uses GoHighLevel lead records without a linked BI contact."
      },
      matchingStatus: "Close rate uses stored stable lead-to-customer matches only."
    };
  }

  async getSyncHealth(range: DashboardDateRange): Promise<DashboardSyncHealth> {
    const [syncRows, eventRows, issueRows] = await Promise.all([
      this.pool.query(
        `SELECT DISTINCT ON (provider)
                provider,
                status,
                started_at,
                completed_at,
                records_read,
                records_written
         FROM sync_runs
         ORDER BY provider, started_at DESC`
      ),
      this.pool.query(
        `SELECT provider,
                COUNT(*)::int AS recent_events,
                COUNT(*) FILTER (WHERE processing_status = 'failed')::int AS failed_events
         FROM unified_webhook_events
         WHERE received_at::date BETWEEN $1::date AND $2::date
         GROUP BY provider`,
        [range.startDate, range.endDate]
      ),
      this.pool.query(
        `SELECT COUNT(*)::int AS open_reconciliation_issues
         FROM reconciliation_issues
         WHERE status = 'open'`
      )
    ]);

    const eventsByProvider = new Map(eventRows.rows.map((row) => [stringValue(row.provider), row]));
    const openIssues = integerValue(issueRows.rows[0]?.open_reconciliation_issues);

    return {
      rows: syncRows.rows.map((row) => {
        const provider = stringValue(row.provider) || "unknown";
        const events = eventsByProvider.get(provider) ?? {};
        const staleWarning = syncStaleWarning(provider, row.started_at);
        return {
          provider,
          latestStatus: stringValue(row.status) || "unknown",
          lastStartedAt: isoString(row.started_at),
          lastCompletedAt: isoString(row.completed_at),
          recordsRead: integerValue(row.records_read),
          recordsWritten: integerValue(row.records_written),
          recentEvents: integerValue(events.recent_events),
          failedEvents: integerValue(events.failed_events),
          openReconciliationIssues: openIssues,
          isStale: Boolean(staleWarning),
          staleWarning
        };
      })
    };
  }

  private async adSpendByPlatform(range: DashboardDateRange): Promise<{ meta: number; google: number }> {
    const result = await this.pool.query(
      `SELECT
          SUM(CASE WHEN platform = 'meta' THEN spend_amount ELSE 0 END)::float AS meta_spend,
          SUM(CASE WHEN platform IN ('google', 'google_ads') THEN spend_amount ELSE 0 END)::float AS google_spend
       FROM daily_ad_performance
       WHERE report_date BETWEEN $1::date AND $2::date`,
      [range.startDate, range.endDate]
    );
    return {
      meta: numberValue(result.rows[0]?.meta_spend),
      google: numberValue(result.rows[0]?.google_spend)
    };
  }

  private async googleAdsStatus(): Promise<DashboardAdProviderStatus> {
    const result = await this.pool.query(
      `SELECT
          EXISTS (
            SELECT 1
            FROM sync_runs
            WHERE provider = 'google_ads'
              AND status = 'completed'
          ) AS has_successful_sync,
          EXISTS (
            SELECT 1
            FROM daily_ad_performance
            WHERE platform IN ('google', 'google_ads')
          ) AS has_historical_performance,
          (
            SELECT status
            FROM sync_runs
            WHERE provider = 'google_ads'
            ORDER BY started_at DESC
            LIMIT 1
          ) AS latest_status
       `
    );
    const row = result.rows[0] ?? {};
    const hasSuccessfulSync = Boolean(row.has_successful_sync);
    const hasHistoricalPerformance = Boolean(row.has_historical_performance);
    const latestStatus = stringValue(row.latest_status);
    const latestFailed = latestStatus === "failed";
    const connected = hasSuccessfulSync || hasHistoricalPerformance;
    return {
      connected,
      latestStatus,
      latestFailed,
      hasHistoricalPerformance,
      warning: latestFailed
        ? "Latest Google Ads sync failed. Stored spend remains visible; check Sync Health for the current sync issue."
        : undefined
    };
  }

  private async leadsBySource(range: DashboardDateRange): Promise<SourceMetrics> {
    return rowsToSourceMetrics(await this.reportingLeadRows(range));
  }

  private async reportingLeadRows(range: DashboardDateRange): Promise<Array<Record<string, unknown>>> {
    const [result, directSignupLeadRows, oneTimeCleanupRows] = await Promise.all([
      this.pool.query(
      `SELECT o.original_lead_source,
              ${leadReportingDateSql("o.original_lead_date")}::text AS dashboard_lead_date,
              o.source,
              o.metadata,
              o.pipeline_name,
              o.stage_name,
              o.contact_id AS dashboard_contact_id,
              o.contact_external_id AS dashboard_ghl_contact_id,
              ct.external_ghl_id AS dashboard_contact_external_ghl_id,
              ct.primary_email AS dashboard_email,
              ct.primary_phone AS dashboard_phone,
              ${matchedCustomerSourceEvidenceSelect()}
       FROM opportunities o
       LEFT JOIN contacts ct ON ct.id = o.contact_id
       ${matchedCustomerSourceEvidenceJoin("o")}
       WHERE ${leadReportingDateSql("o.original_lead_date")} BETWEEN $1::date AND $2::date
         AND ${reportingLeadExclusionSql("o")}`,
      [range.startDate, range.endDate]
      ),
      this.directSignupLeadRows(range),
      this.oneTimeCleanupSignupRows(range)
    ]);
    return [
      ...result.rows.map((row) => ({
      dashboard_lead_date: row.dashboard_lead_date,
      original_lead_source: row.original_lead_source,
      source: row.source,
      metadata: row.metadata,
      pipeline_name: row.pipeline_name,
      stage_name: row.stage_name,
      dashboard_contact_id: row.dashboard_contact_id,
      dashboard_ghl_contact_id: row.dashboard_ghl_contact_id,
      dashboard_contact_external_ghl_id: row.dashboard_contact_external_ghl_id,
      dashboard_email: row.dashboard_email,
      dashboard_phone: row.dashboard_phone,
      matched_customer_source_evidence: row.matched_customer_source_evidence
      })),
      ...directSignupLeadRows.map((row) => ({ ...row, dashboard_lead_date: row.direct_signup_lead_date })),
      ...oneTimeCleanupRows.map((row) => ({ ...row.sourceInput, dashboard_lead_date: row.cleanupDate }))
    ];
  }

  private async recurringReturns(range: DashboardDateRange) {
    const exists = await this.pool.query("SELECT to_regclass('public.verified_recurring_returns') AS table_name");
    if (!exists.rows[0]?.table_name) return {...recurringReturnMetrics([], range), available:false};
    const result = await this.pool.query(`SELECT customer_id::text AS "customerId", episode_key AS "episodeKey",
      returned_at::text AS "returnedAt", verified, prior_recurring_verified AS "priorRecurringVerified",
      recurring_service_verified AS "recurringServiceVerified", kind, prior_loss_timing AS "priorLossTiming"
      FROM verified_recurring_returns
      WHERE returned_at >= ($1::date::timestamp AT TIME ZONE 'America/Phoenix')
        AND returned_at < (($2::date + 1)::timestamp AT TIME ZONE 'America/Phoenix')`, [range.startDate, range.endDate]);
    return recurringReturnMetrics(result.rows as RecurringReturn[], range);
  }

  private async newRecurringCustomers(range: DashboardDateRange): Promise<NewRecurringCustomerMetrics> {
    const result = await this.pool.query(
      `SELECT c.source,
              c.source_raw,
              c.metadata,
              c.monthly_recurring_revenue,
              c.contact_id AS dashboard_contact_id,
              c.external_sweepgo_id AS dashboard_sweepgo_customer_id,
              ct.external_ghl_id AS dashboard_ghl_contact_id,
              ct.primary_email AS dashboard_email,
              ct.primary_phone AS dashboard_phone,
              EXISTS (
                SELECT 1
                FROM lead_customer_matches lcm
                WHERE lcm.status = 'matched'
                  AND lcm.sweepgo_customer_id = c.id
                  AND lcm.lead_date < $1::date
                  AND lcm.conversion_date BETWEEN $1::date AND $2::date
              ) AS prior_period_lead_conversion,
              COALESCE(
                jsonb_agg(
                  jsonb_build_object(
                    'source', cs.source,
                    'source_raw', cs.source_raw,
                    'source_provider', cs.source_provider,
                    'evidence', cs.evidence
                  )
                ) FILTER (WHERE cs.id IS NOT NULL),
                '[]'::jsonb
              ) AS source_evidence,
              ${matchedLeadSourceEvidenceSelect("c", "ct")}
       FROM customers c
       LEFT JOIN contacts ct ON ct.id = c.contact_id
       LEFT JOIN customer_sources cs ON cs.customer_id = c.id
       WHERE c.first_recurring_date BETWEEN $1::date AND $2::date
       GROUP BY c.id, ct.external_ghl_id, ct.primary_email, ct.primary_phone`,
      [range.startDate, range.endDate]
    );
    const sourceMetrics = rowsToSourceMetrics(result.rows.map((row) => ({
      source: row.source,
      source_raw: row.source_raw,
      metadata: row.metadata,
      source_evidence: row.source_evidence,
      matched_lead_source_evidence: row.matched_lead_source_evidence,
      dashboard_contact_id: row.dashboard_contact_id,
      dashboard_sweepgo_customer_id: row.dashboard_sweepgo_customer_id,
      dashboard_ghl_contact_id: row.dashboard_ghl_contact_id,
      dashboard_email: row.dashboard_email,
      dashboard_phone: row.dashboard_phone
    })));
    const pricedCount = result.rows.filter((row) => row.monthly_recurring_revenue !== null && row.monthly_recurring_revenue !== undefined).length;
    const mrrAdded = result.rows.reduce((sum, row) => sum + numberValue(row.monthly_recurring_revenue), 0);
    return {
      total: result.rows.length,
      mrrAdded: pricedCount > 0 ? mrrAdded : null,
      bySource: sourceMetrics.legacy,
      sourceBreakdown: sourceMetrics.detailed
    };
  }

  private async oneTimeCleanupMetrics(range: DashboardDateRange): Promise<DashboardOneTimeCleanupMetrics> {
    const signups = await this.oneTimeCleanupSignupRows(range);
    const rawRows = signups.reduce((sum, row) => sum + row.rawRows, 0);
    const sourceBreakdown = emptyDetailedSourceBreakdown();
    for (const signup of signups) {
      sourceBreakdown[signup.source] += 1;
    }
    return {
      rawRows,
      dedupedCount: signups.length,
      duplicateGroups: signups.filter((row) => row.rawRows > 1).length,
      duplicateRowsRemoved: rawRows - signups.length,
      sourceBreakdown
    };
  }

  private async activeRecurringCustomers(): Promise<{
    activeClients: number;
    activeMrr: number;
    pricedActiveClients: number;
    source: string;
    needsVerification: boolean;
    asOf?: string;
  }> {
    const snapshotTable = await this.pool.query("SELECT to_regclass('public.sweepandgo_active_roster_snapshots') AS table_name");
    if (snapshotTable.rows[0]?.table_name) {
      const snapshotResult = await this.pool.query(
        `SELECT active_client_count,
                derived_active_recurring_count,
                updated_at
         FROM sweepandgo_active_roster_snapshots
         ORDER BY snapshot_date DESC, updated_at DESC
         LIMIT 1`
      );
      const snapshot = snapshotResult.rows[0];
      if (snapshot) {
        const mrrResult = await this.pool.query(
          `SELECT COALESCE(SUM(c.monthly_recurring_revenue), 0)::float AS active_mrr,
                  COUNT(DISTINCT c.id) FILTER (WHERE c.monthly_recurring_revenue IS NOT NULL)::int AS priced_active_clients
           FROM customers c
           WHERE c.status = 'active'
             AND EXISTS (
               SELECT 1
               FROM customer_services cs
               WHERE cs.customer_id = c.id
                 AND cs.cadence = 'recurring'
                 AND (cs.ended_on IS NULL OR cs.ended_on > CURRENT_DATE)
             )`
        );
        const mrrRow = mrrResult.rows[0] ?? {};
        return {
          activeClients: integerValue(snapshot.active_client_count),
          activeMrr: numberValue(mrrRow.active_mrr),
          pricedActiveClients: integerValue(mrrRow.priced_active_clients),
          source: "Latest Sweep&Go active roster snapshot from the official active client count.",
          needsVerification: false,
          asOf: isoString(snapshot.updated_at)
        };
      }
    }

    const result = await this.pool.query(
      `SELECT COUNT(DISTINCT c.id)::int AS active_clients,
              COALESCE(SUM(c.monthly_recurring_revenue), 0)::float AS active_mrr,
              COUNT(DISTINCT c.id) FILTER (WHERE c.monthly_recurring_revenue IS NOT NULL)::int AS priced_active_clients,
              (
                SELECT started_at
                FROM sync_runs
                WHERE provider = 'sweepandgo'
                  AND status = 'completed'
                ORDER BY started_at DESC
                LIMIT 1
              ) AS latest_sweepandgo_sync_started_at
       FROM customers c
       WHERE c.status = 'active'
         AND EXISTS (
           SELECT 1
           FROM customer_services cs
           WHERE cs.customer_id = c.id
             AND cs.cadence = 'recurring'
             AND (cs.ended_on IS NULL OR cs.ended_on > CURRENT_DATE)
         )`
    );
    const row = result.rows[0] ?? {};
    return {
      activeClients: integerValue(row.active_clients),
      activeMrr: numberValue(row.active_mrr),
      pricedActiveClients: integerValue(row.priced_active_clients),
      source: "Sweep&Go BI customers where status is active and at least one recurring service is present.",
      needsVerification: !row.latest_sweepandgo_sync_started_at,
      asOf: isoString(row.latest_sweepandgo_sync_started_at)
    };
  }

  private async cancellations(range: DashboardDateRange): Promise<DashboardCancellationMetrics> {
    const result = await this.pool.query(
      `WITH cancellation_rows AS (
         SELECT
           COALESCE(cn.customer_id::text, cn.external_sweepgo_id, cn.id::text) AS cancellation_key,
           COALESCE(c.status, 'missing') AS customer_status,
           COALESCE(cn.metadata->>'eventType', cn.metadata->>'event_type', '') AS event_type,
           EXISTS (
             SELECT 1
             FROM customer_services cs
             WHERE cs.customer_id = c.id
               AND cs.cadence = 'recurring'
               AND cs.ended_on IS NULL
           ) AS has_open_recurring_service
         FROM cancellations cn
         LEFT JOIN customers c ON c.id = cn.customer_id
         WHERE cn.cancelled_on BETWEEN $1::date AND $2::date
       ),
       grouped AS (
         SELECT
           cancellation_key,
           MAX(customer_status) AS customer_status,
           COUNT(*)::int AS row_count,
           BOOL_OR(event_type ILIKE '%pause%') AS has_pause_signal,
           BOOL_OR(event_type ILIKE '%subscription_cancel%') AS has_subscription_cancel_signal,
           BOOL_OR(has_open_recurring_service) AS has_open_recurring_service
         FROM cancellation_rows
         GROUP BY cancellation_key
       )
       SELECT
         COUNT(*) FILTER (WHERE customer_status = 'inactive')::int AS counted_cancellations,
         COALESCE(SUM(row_count), 0)::int AS raw_cancellation_rows,
         COUNT(*)::int AS unique_cancellation_candidates,
         COALESCE(SUM(row_count - 1), 0)::int AS duplicate_rows_excluded,
         COUNT(*) FILTER (
           WHERE customer_status = 'active'
              OR (
                customer_status <> 'inactive'
                AND has_subscription_cancel_signal
                AND has_open_recurring_service
              )
         )::int AS subscription_only_active_excluded,
         COUNT(*) FILTER (WHERE has_pause_signal AND customer_status <> 'inactive')::int AS pause_rows_excluded,
         COUNT(*) FILTER (
           WHERE customer_status NOT IN ('active', 'inactive')
             AND NOT (
               has_subscription_cancel_signal
               AND has_open_recurring_service
             )
         )::int AS needs_review
       FROM grouped`,
      [range.startDate, range.endDate]
    );
    const row = result.rows[0] ?? {};
    return {
      countedCancellations: integerValue(row.counted_cancellations),
      rawCancellationRows: integerValue(row.raw_cancellation_rows),
      uniqueCancellationCandidates: integerValue(row.unique_cancellation_candidates),
      duplicateRowsExcluded: integerValue(row.duplicate_rows_excluded),
      subscriptionOnlyActiveExcluded: integerValue(row.subscription_only_active_excluded),
      pauseRowsExcluded: integerValue(row.pause_rows_excluded),
      needsReview: integerValue(row.needs_review)
    };
  }

  private async activeCustomersAtRangeStart(range: DashboardDateRange): Promise<ChurnDenominator> {
    const snapshotTable = await this.pool.query("SELECT to_regclass('public.sweepandgo_active_roster_snapshots') AS table_name");
    if (snapshotTable.rows[0]?.table_name) {
      const snapshotResult = await this.pool.query(
        `SELECT active_client_count,
                snapshot_date::text AS snapshot_date
         FROM sweepandgo_active_roster_snapshots
         WHERE snapshot_date <= $1::date
         ORDER BY snapshot_date DESC, updated_at DESC
         LIMIT 1`,
        [range.startDate]
      );
      const snapshot = snapshotResult.rows[0];
      if (snapshot) {
        const count = integerValue(snapshot.active_client_count);
        return {
          count,
          note: `Churn denominator uses the Sweep&Go active roster snapshot from ${stringValue(snapshot.snapshot_date) ?? range.startDate}.`
        };
      }
    }

    const ownerBaseline = OWNER_CONFIRMED_CHURN_BASELINES.find((baseline) =>
      range.startDate >= baseline.startDate && range.startDate <= baseline.endDate
    );
    if (ownerBaseline) {
      return {
        count: ownerBaseline.activeCustomersAtStart,
        note: ownerBaseline.note
      };
    }

    const result = await this.pool.query(
      `SELECT COUNT(*)::int AS active_at_start
       FROM customers
       WHERE first_recurring_date IS NOT NULL
         AND first_recurring_date < $1::date
         AND (cancellation_date IS NULL OR cancellation_date >= $1::date)`,
      [range.startDate]
    );
    return {
      count: integerValue(result.rows[0]?.active_at_start),
      note: "Churn denominator uses BI customer first recurring and cancellation dates because no active roster snapshot was available for the selected start date."
    };
  }

  private async revenuePerHourMetrics(range: DashboardDateRange): Promise<DashboardRevenuePerHourMetrics> {
    const completedJobsTable = await this.pool.query("SELECT to_regclass('public.sweepandgo_completed_jobs') AS table_name");
    if (completedJobsTable.rows[0]?.table_name) {
      const factRows = await this.pool.query(
        `SELECT service_date::text AS "serviceDate",
                technician_key AS "technicianKey",
                stop_fingerprint AS "stopFingerprint",
                job_status AS "jobStatus",
                job_type AS "jobType",
                allocated_service_price::float AS "allocatedServicePrice",
                recorded_duration_minutes::float AS "recordedDurationMinutes",
                is_spray AS "isSpray",
                is_initial AS "isInitial"
         FROM sweepandgo_completed_jobs
         WHERE service_date BETWEEN $1::date AND $2::date
         ORDER BY service_date, technician_key, stop_fingerprint`,
        [range.startDate, range.endDate]
      );
      return calculateCompletedJobRevenueMetricsFromFacts(factRows.rows, range);
    }

    const result = await this.pool.query(
      `SELECT payload,
              received_at AS "receivedAt"
       FROM webhook_events
       WHERE event_type = 'job:completed'
         AND processing_status <> 'failed'
       ORDER BY received_at`,
      []
    );

    return calculateCompletedJobRevenueMetrics(result.rows.map((row) => ({
      payload: row.payload,
      receivedAt: row.receivedAt
    })), range);
  }

  private async revenuePerShiftHourMetrics(
    range: DashboardDateRange,
    revenuePerHourMetrics: DashboardRevenuePerHourMetrics
  ): Promise<DashboardRevenuePerShiftHourMetrics> {
    const result = await this.pool.query(
      `SELECT id::text AS id,
              event_type AS "eventType",
              received_at::text AS "receivedAt",
              processing_status AS "processingStatus",
              payload,
              event_fingerprint AS "eventFingerprint"
       FROM webhook_events
       WHERE event_type IN ('payroll:shift_info', 'staff:staff_clock_in')
         AND processing_status <> 'failed'
         AND (
           payload->'data'->>'shift_date' BETWEEN $1::text AND $2::text
           OR (
             payload->'data'->>'shift_date' IS NULL
             AND received_at::date BETWEEN $1::date AND $2::date
           )
         )
       ORDER BY received_at`,
      [range.startDate, range.endDate]
    );

    const payrollRows = result.rows.filter((row) =>
      stringValue(row.eventType) === "payroll:shift_info" && parsePayrollShiftRow(row).employeeId !== "5528");
    const portalTable = await this.pool.query("SELECT to_regclass('public.sweepandgo_portal_field_shifts') AS table_name");
    if (portalTable.rows[0]?.table_name) {
      const portal = await this.pool.query(
        `SELECT shift_id::text AS "shiftId", employee_id::text AS "employeeId",
                work_date::text AS "shiftDate", duration_minutes AS "durationMinutes",
                observed_at::text AS "receivedAt"
         FROM sweepandgo_portal_field_shifts
         WHERE work_date BETWEEN $1::date AND $2::date`,
        [range.startDate, range.endDate]
      );
      for (const shift of portal.rows) {
        payrollRows.push({
          receivedAt: shift.receivedAt,
          payload: { data: {
            employee_id: shift.employeeId, shift_id: shift.shiftId,
            shift_date: shift.shiftDate, duration_time: Number(shift.durationMinutes)
          } }
        });
      }
    }
    const fieldRevenue = revenuePerHourMetrics.fieldAssignedRecurringRevenue;
    const rawShiftRows = payrollRows.length;
    if (rawShiftRows === 0) {
      return {
        serviceRevenue: fieldRevenue ?? 0,
        shiftHours: 0,
        unadjustedShiftHours: 0,
        initialCleanupHoursSubtracted: 0,
        oneTimeCleanupHoursSubtracted: 0,
        otherNonRecurringHoursSubtracted: 0,
        rawShiftRows,
        dedupedShiftRows: 0,
        duplicateShiftRowsExcluded: 0,
        technicianShiftHours: [],
        revenuePerShiftHour: null,
        status: "unavailable",
        unavailableReason: "No stored Sweep&Go payroll shift rows were available for the selected range."
      };
    }

    const dedupedShifts = dedupePayrollShifts(payrollRows
      .map(parsePayrollShiftRow)
      .filter((shift) => shift.shiftDate && shift.shiftDate >= range.startDate && shift.shiftDate <= range.endDate));
    const shiftMinutes = dedupedShifts.reduce((sum, shift) => sum + (shift.durationMinutes ?? 0), 0);
    const unadjustedShiftHours = roundMoney(shiftMinutes / 60);
    const initialCleanupHoursSubtracted = revenuePerHourMetrics.fieldCleanupHoursExcluded?.initial ?? revenuePerHourMetrics.initialCleanupHoursExcluded;
    const oneTimeCleanupHoursSubtracted = revenuePerHourMetrics.fieldCleanupHoursExcluded?.oneTime ?? revenuePerHourMetrics.oneTimeCleanupHoursExcluded;
    const otherNonRecurringHoursSubtracted = revenuePerHourMetrics.fieldCleanupHoursExcluded?.custom ?? revenuePerHourMetrics.customNonRecurringHoursExcluded;
    const shiftHours = roundMoney(Math.max(
      0,
      unadjustedShiftHours
        - initialCleanupHoursSubtracted
        - oneTimeCleanupHoursSubtracted
        - otherNonRecurringHoursSubtracted
    ));
    const dedupedShiftRows = dedupedShifts.length;
    const technicianShiftHours = technicianShiftHourBreakdown(dedupedShifts);
    const coveredShiftDates = new Set(dedupedShifts.flatMap((shift) =>
      shift.shiftDate && (shift.durationMinutes ?? 0) > 0 ? [shift.shiftDate] : []));
    const coveredShiftTechnicianDates = new Set(dedupedShifts.flatMap((shift) =>
      shift.shiftDate && shift.employeeId && (shift.durationMinutes ?? 0) > 0
        ? [shift.shiftDate + "|" + shift.employeeId] : []));
    const missingShiftDates = [...new Set([
      ...(revenuePerHourMetrics.completedWorkDates ?? []).filter((date) => !coveredShiftDates.has(date)),
      ...(revenuePerHourMetrics.completedWorkTechnicianDates ?? [])
        .filter((key) => !coveredShiftTechnicianDates.has(key)).map((key) => key.split("|")[0])
    ])].sort();
    const revenuePerShiftHour = missingShiftDates.length === 0 && fieldRevenue !== undefined && fieldRevenue > 0 && shiftHours > 0
      ? roundMoney(fieldRevenue / shiftHours)
      : null;

    return {
      serviceRevenue: fieldRevenue ?? 0,
      shiftHours,
      unadjustedShiftHours,
      initialCleanupHoursSubtracted,
      oneTimeCleanupHoursSubtracted,
      otherNonRecurringHoursSubtracted,
      rawShiftRows,
      dedupedShiftRows,
      duplicateShiftRowsExcluded: rawShiftRows - dedupedShiftRows,
      technicianShiftHours,
      revenuePerShiftHour,
      status: revenuePerShiftHour === null ? "unavailable" : "available",
      unavailableReason: missingShiftDates.length > 0
        ? `Field shift hours are incomplete for ${missingShiftDates.join(", ")} despite completed work.`
        : fieldRevenue === undefined
          ? "Field-assigned recurring revenue is unavailable because one or more service records lack technician identifiers."
          : revenuePerShiftHour === null
          ? "Adjusted recurring shift hours were not positive after removing non-recurring cleanup time."
          : undefined
    };
  }

  private async closeRateMetrics(range: DashboardDateRange): Promise<DashboardCloseRateMetrics> {
    const [leadRows, directSignupLeadRows, oneTimeCleanupRows, customerRows, matchRows, futureMatchRows] = await Promise.all([
      this.pool.query(
        `SELECT o.original_lead_source,
                o.source,
                o.metadata,
                o.pipeline_name,
                o.stage_name,
                o.contact_id AS dashboard_contact_id,
                o.contact_external_id AS dashboard_ghl_contact_id,
                ct.external_ghl_id AS dashboard_contact_external_ghl_id,
                ct.primary_email AS dashboard_email,
                ct.primary_phone AS dashboard_phone,
                ${matchedCustomerSourceEvidenceSelect()}
         FROM opportunities o
         LEFT JOIN contacts ct ON ct.id = o.contact_id
         ${matchedCustomerSourceEvidenceJoin("o")}
         WHERE ${leadReportingDateSql("o.original_lead_date")} BETWEEN $1::date AND $2::date
           AND ${reportingLeadExclusionSql("o")}`,
        [range.startDate, range.endDate]
      ),
      this.directSignupLeadRows(range),
      this.oneTimeCleanupSignupRows(range),
      this.pool.query(
        `SELECT c.source,
                c.source_raw,
                c.metadata,
                c.contact_id AS dashboard_contact_id,
                c.external_sweepgo_id AS dashboard_sweepgo_customer_id,
                ct.external_ghl_id AS dashboard_ghl_contact_id,
                ct.primary_email AS dashboard_email,
                ct.primary_phone AS dashboard_phone,
                COALESCE(
                  jsonb_agg(
                    jsonb_build_object(
                      'source', cs.source,
                      'source_raw', cs.source_raw,
                      'source_provider', cs.source_provider,
                      'evidence', cs.evidence
                    )
                  ) FILTER (WHERE cs.id IS NOT NULL),
                  '[]'::jsonb
                ) AS source_evidence,
                ${matchedLeadSourceEvidenceSelect("c", "ct")}
         FROM customers c
         LEFT JOIN contacts ct ON ct.id = c.contact_id
         LEFT JOIN customer_sources cs ON cs.customer_id = c.id
         WHERE c.first_recurring_date BETWEEN $1::date AND $2::date
           AND NOT EXISTS (
             SELECT 1
             FROM lead_customer_matches lcm
             WHERE lcm.status = 'matched'
               AND lcm.sweepgo_customer_id = c.id
               AND lcm.lead_date < $1::date
               AND lcm.conversion_date BETWEEN $1::date AND $2::date
           )
         GROUP BY c.id, ct.external_ghl_id, ct.primary_email, ct.primary_phone`,
        [range.startDate, range.endDate]
      ),
      this.pool.query(
        `SELECT
           COUNT(*) FILTER (WHERE status = 'matched' AND lead_source = 'facebook' AND lead_date BETWEEN $1::date AND $2::date AND conversion_date > $2::date)::int AS facebook_future_lead_month_credit,
           COUNT(*) FILTER (WHERE status = 'matched' AND lead_source = 'website' AND lead_date BETWEEN $1::date AND $2::date AND conversion_date > $2::date)::int AS website_future_lead_month_credit,
           COUNT(*) FILTER (WHERE status = 'matched' AND COALESCE(lead_source, 'unknown') NOT IN ('facebook', 'website') AND lead_date BETWEEN $1::date AND $2::date AND conversion_date > $2::date)::int AS other_unknown_future_lead_month_credit,
           COUNT(*) FILTER (WHERE status = 'matched' AND lead_date BETWEEN $1::date AND $2::date AND conversion_date > $2::date)::int AS total_future_lead_month_credit,
           COUNT(*) FILTER (WHERE status = 'review' AND conversion_date BETWEEN $1::date AND $2::date)::int AS manual_review,
           COUNT(*) FILTER (WHERE status = 'matched' AND lead_source = 'facebook' AND lead_date < $1::date AND conversion_date BETWEEN $1::date AND $2::date)::int AS facebook_prior_period,
           COUNT(*) FILTER (WHERE status = 'matched' AND lead_source = 'website' AND lead_date < $1::date AND conversion_date BETWEEN $1::date AND $2::date)::int AS website_prior_period,
           COUNT(*) FILTER (WHERE status = 'matched' AND lead_date < $1::date AND conversion_date BETWEEN $1::date AND $2::date)::int AS total_prior_period
         FROM lead_customer_matches
         WHERE lead_date BETWEEN $1::date AND $2::date
            OR conversion_date BETWEEN $1::date AND $2::date`,
        [range.startDate, range.endDate]
      ),
      this.pool.query(
        `SELECT /* matched_future_conversion_source_rows */
                lcm.lead_source AS original_lead_source,
                o.source,
                COALESCE(o.metadata, '{}'::jsonb) || COALESCE(lcm.metadata, '{}'::jsonb) AS metadata,
                o.pipeline_name,
                o.stage_name,
                o.contact_id AS dashboard_contact_id,
                o.contact_external_id AS dashboard_ghl_contact_id,
                ct.external_ghl_id AS dashboard_contact_external_ghl_id,
                ct.primary_email AS dashboard_email,
                ct.primary_phone AS dashboard_phone,
                ${matchedCustomerSourceEvidenceSelect()}
         FROM lead_customer_matches lcm
         LEFT JOIN opportunities o
           ON o.id = lcm.bi_lead_opportunity_id
           OR o.external_opportunity_id = lcm.ghl_lead_opportunity_id
         LEFT JOIN contacts ct ON ct.id = o.contact_id
         ${matchedCustomerSourceEvidenceJoin("o")}
         WHERE lcm.status = 'matched'
           AND lcm.lead_date BETWEEN $1::date AND $2::date
           AND lcm.conversion_date > $2::date`,
        [range.startDate, range.endDate]
      )
    ]);
    const directSignupLeadBreakdown = rowsToSourceMetrics(directSignupLeadRows).detailed;
    const oneTimeCleanupBreakdown = rowsToSourceMetrics(oneTimeCleanupRows.map((row) => row.sourceInput)).detailed;
    const leadBreakdown = rowsToSourceMetrics([
      ...leadRows.rows.map((row) => ({
      original_lead_source: row.original_lead_source,
      source: row.source,
      metadata: row.metadata,
      pipeline_name: row.pipeline_name,
      stage_name: row.stage_name,
      dashboard_contact_id: row.dashboard_contact_id,
      dashboard_ghl_contact_id: row.dashboard_ghl_contact_id,
      dashboard_contact_external_ghl_id: row.dashboard_contact_external_ghl_id,
      dashboard_email: row.dashboard_email,
      dashboard_phone: row.dashboard_phone,
      matched_customer_source_evidence: row.matched_customer_source_evidence
      })),
      ...directSignupLeadRows,
      ...oneTimeCleanupRows.map((row) => row.sourceInput)
    ]).detailed;
    const customerBreakdown = rowsToSourceMetrics(customerRows.rows.map((row) => ({
      source: row.source,
      source_raw: row.source_raw,
      metadata: row.metadata,
      source_evidence: row.source_evidence,
      matched_lead_source_evidence: row.matched_lead_source_evidence,
      dashboard_contact_id: row.dashboard_contact_id,
      dashboard_sweepgo_customer_id: row.dashboard_sweepgo_customer_id,
      dashboard_ghl_contact_id: row.dashboard_ghl_contact_id,
      dashboard_email: row.dashboard_email,
      dashboard_phone: row.dashboard_phone
    }))).detailed;
    const matchRow = matchRows.rows[0] ?? {};
    const futureCredits = rowsToSourceMetrics(futureMatchRows.rows.map((row) => ({
      original_lead_source: row.original_lead_source,
      source: row.source,
      metadata: row.metadata,
      pipeline_name: row.pipeline_name,
      stage_name: row.stage_name,
      dashboard_contact_id: row.dashboard_contact_id,
      dashboard_ghl_contact_id: row.dashboard_ghl_contact_id,
      dashboard_contact_external_ghl_id: row.dashboard_contact_external_ghl_id,
      dashboard_email: row.dashboard_email,
      dashboard_phone: row.dashboard_phone,
      matched_customer_source_evidence: row.matched_customer_source_evidence
    }))).detailed;
    const conversionBreakdown = emptyDetailedSourceBreakdown();
    for (const bucket of DASHBOARD_SOURCE_BUCKETS) {
      conversionBreakdown[bucket] = customerBreakdown[bucket] + futureCredits[bucket] + oneTimeCleanupBreakdown[bucket];
    }
    const facebookLeads = leadBreakdown.facebook;
    const websiteLeads = leadBreakdown.website_paid + leadBreakdown.website_organic;
    const otherUnknownLeads = leadBreakdown.referral + leadBreakdown.truck_wrap + leadBreakdown.other_unknown;
    const facebookMatchedConversions = conversionBreakdown.facebook;
    const websiteMatchedConversions = conversionBreakdown.website_paid + conversionBreakdown.website_organic;
    const otherUnknownMatchedConversions = conversionBreakdown.referral + conversionBreakdown.truck_wrap + conversionBreakdown.other_unknown;
    const totalMatchedConversions = facebookMatchedConversions + websiteMatchedConversions + otherUnknownMatchedConversions;
    const sourceBreakdown = Object.fromEntries(DASHBOARD_SOURCE_BUCKETS.map((bucket) => [
      bucket,
      {
        leads: leadBreakdown[bucket],
        conversions: conversionBreakdown[bucket],
        closeRate: percentage(conversionBreakdown[bucket], leadBreakdown[bucket])
      }
    ])) as Record<DashboardSourceBucket, { leads: number; conversions: number; closeRate: number | null }>;

    return {
      facebookMatchedConversions,
      websiteMatchedConversions,
      totalMatchedConversions,
      manualReviewConversions: integerValue(matchRow.manual_review),
      directSignupReportingLeads: sumDetailed(directSignupLeadBreakdown),
      oneTimeCleanupReportingLeads: sumDetailed(oneTimeCleanupBreakdown),
      oneTimeCleanupConversions: sumDetailed(oneTimeCleanupBreakdown),
      facebookPriorPeriodLeadConversions: integerValue(matchRow.facebook_prior_period),
      websitePriorPeriodLeadConversions: integerValue(matchRow.website_prior_period),
      totalPriorPeriodLeadConversions: integerValue(matchRow.total_prior_period),
      facebookCloseRate: percentage(facebookMatchedConversions, facebookLeads),
      websiteCloseRate: percentage(websiteMatchedConversions, websiteLeads),
      otherUnknownCloseRate: percentage(otherUnknownMatchedConversions, otherUnknownLeads),
      totalCloseRate: percentage(totalMatchedConversions, facebookLeads + websiteLeads + otherUnknownLeads),
      sourceBreakdown,
      costPerNewCustomerStatus: "unavailable_incomplete_spend_coverage"
    };
  }

  private async directSignupLeadRows(range: DashboardDateRange): Promise<Array<Record<string, unknown>>> {
    const result = await this.pool.query(
      `SELECT /* direct_signup_reporting_leads */
              c.first_recurring_date::text AS direct_signup_lead_date,
              c.source,
              c.source_raw,
              c.metadata,
              c.contact_id AS dashboard_contact_id,
              c.external_sweepgo_id AS dashboard_sweepgo_customer_id,
              ct.external_ghl_id AS dashboard_ghl_contact_id,
              ct.primary_email AS dashboard_email,
              ct.primary_phone AS dashboard_phone,
              COALESCE(
                jsonb_agg(
                  jsonb_build_object(
                    'source', cs.source,
                    'source_raw', cs.source_raw,
                    'source_provider', cs.source_provider,
                    'evidence', cs.evidence
                  )
                ) FILTER (WHERE cs.id IS NOT NULL),
                '[]'::jsonb
               ) AS source_evidence
       FROM customers c
       LEFT JOIN contacts ct ON ct.id = c.contact_id
       LEFT JOIN customer_sources cs ON cs.customer_id = c.id
       WHERE c.first_recurring_date BETWEEN $1::date AND $2::date
         AND NOT EXISTS (
           SELECT 1
           FROM lead_customer_matches lcm
           WHERE lcm.status = 'matched'
             AND lcm.sweepgo_customer_id = c.id
             AND lcm.lead_date IS NOT NULL
         )
         AND NOT EXISTS (
           SELECT 1
           FROM opportunities o
           LEFT JOIN contacts oct ON oct.id = o.contact_id
           WHERE ${reportingLeadExclusionSql("o")}
             AND o.original_lead_date IS NOT NULL
             AND ${recentOpportunityLeadForSignupSql("o", "c")}
             AND ${safeCustomerOpportunityIdentityMatchSql("c", "ct", "o", "oct")}
         )
       GROUP BY c.id, ct.external_ghl_id, ct.primary_email, ct.primary_phone`,
      [range.startDate, range.endDate]
    );

    return result.rows.map((row) => ({
      ...row,
      reportingLeadType: "direct_recurring_signup"
    }));
  }

  private async oneTimeCleanupSignupRows(range: DashboardDateRange): Promise<OneTimeCleanupSignup[]> {
    const hasEmailSourceEvidenceTable = await this.hasEmailSourceEvidenceTable();
    const recurringCustomerIdentityKeys = await this.recurringCustomerSameDayIdentityKeys(range);
    const emailSourceEvidenceSelect = hasEmailSourceEvidenceTable
      ? "COALESCE(email_sources.source_evidence, '[]'::jsonb) AS email_source_evidence"
      : "'[]'::jsonb AS email_source_evidence";
    const emailSourceEvidenceJoin = hasEmailSourceEvidenceTable
      ? `LEFT JOIN LATERAL (
         SELECT jsonb_agg(
                  jsonb_build_object(
                    'email_source', email_source,
                    'source_confidence', source_confidence,
                    'clean_up_frequency', clean_up_frequency,
                    'how_heard_about_us', how_heard_about_us,
                    'how_heard_about_us_details', how_heard_about_us_details,
                    'source_bucket', source_bucket,
                    'email_received_at', email_received_at,
                    'source_evidence_captured_at', updated_at
                  )
                ) AS source_evidence
         FROM sweepandgo_new_client_email_sources es
         WHERE es.onboarding_intake_id = oi.id
           AND es.match_status = 'matched'
       ) email_sources ON TRUE`
      : "";
    const recoveryTable = await this.pool.query("SELECT to_regclass('public.reporting_signup_recovery') AS table_name");
    const nativeExclusion = recoveryTable.rows[0]?.table_name ? `AND NOT EXISTS (
           SELECT 1 FROM reporting_signup_recovery rr
           WHERE rr.kind='one_time' AND (
             (rr.sweepgo_client_id=oi.client_identifier AND
              abs((COALESCE(we.received_at,oi.created_at) AT TIME ZONE 'America/Phoenix')::date - rr.signup_date) <= 7)
             OR
             (rr.customer_email=lower(trim(oi.customer_email)) AND
              (COALESCE(we.received_at,oi.created_at) AT TIME ZONE 'America/Phoenix')::date = rr.signup_date)
           )
         )` : "";
    const result = await this.pool.query(
      `SELECT /* one_time_cleanup_reporting_rows */
              (COALESCE(we.received_at, oi.created_at) AT TIME ZONE '${DASHBOARD_REPORTING_TIME_ZONE}')::date::text AS cleanup_date,
              oi.event_type,
              oi.trigger_event_fingerprint,
              oi.customer_email,
              oi.customer_name,
              oi.client_identifier,
              oi.service_type,
              oi.verified_details,
              oi.payload,
              we.payload AS webhook_payload,
              oi.sweepandgo_details,
              ${emailSourceEvidenceSelect}
       FROM onboarding_intakes oi
       LEFT JOIN webhook_events we ON we.id = oi.webhook_event_id
       ${emailSourceEvidenceJoin}
       WHERE (COALESCE(we.received_at, oi.created_at) AT TIME ZONE '${DASHBOARD_REPORTING_TIME_ZONE}')::date BETWEEN $1::date AND $2::date
         AND (
           oi.event_type = 'client:client_onboarding_onetime'
           OR oi.service_type ILIKE '%one%time%'
           OR oi.service_type ILIKE '%one_time%'
         )
         ${nativeExclusion}`,
      [range.startDate, range.endDate]
    );
    const recovered = recoveryTable.rows[0]?.table_name ? await this.pool.query(
      `SELECT r.signup_date::text AS cleanup_date,
              'reporting:gmail_verified_signup' AS event_type,
              concat('reporting:gmail:', r.gmail_message_id) AS trigger_event_fingerprint,
              r.customer_email, r.sweepgo_client_id AS client_identifier,
              'one_time' AS service_type,
              jsonb_build_object('phone',r.customer_phone) AS payload,
              jsonb_build_array(jsonb_build_object(
                'email_source',es.email_source,
                'source_confidence',es.source_confidence,
                'clean_up_frequency',es.clean_up_frequency,
                'how_heard_about_us',es.how_heard_about_us,
                'how_heard_about_us_details',es.how_heard_about_us_details,
                'source_bucket',es.source_bucket,
                'email_received_at',es.email_received_at
              )) AS email_source_evidence
       FROM reporting_signup_recovery r
       JOIN sweepandgo_new_client_email_sources es USING (gmail_message_id)
       WHERE r.kind='one_time' AND r.signup_date BETWEEN $1::date AND $2::date
         `,
      [range.startDate, range.endDate]
    ) : { rows: [] };
    const grouped = new Map<string, OneTimeCleanupSignup>();

    for (const row of [...result.rows, ...recovered.rows]) {
      const cleanupDate = stringValue(row.cleanup_date);
      if (!cleanupDate) {
        continue;
      }
      const identityKeys = oneTimeCleanupIdentityKeys(row);
      if (identityKeys.some((key) => recurringCustomerIdentityKeys.has(`${cleanupDate}|${key}`))) {
        continue;
      }
      const dedupeKey = oneTimeCleanupDedupeKey(row, cleanupDate);
      const sourceInput = oneTimeCleanupSourceInput(row);
      const source = classifyDashboardSource(sourceInput).bucket;
      const existing = grouped.get(dedupeKey);
      if (existing) {
        existing.rawRows += 1;
        if (existing.source === "other_unknown" && source !== "other_unknown") {
          existing.source = source;
          existing.sourceInput = sourceInput;
        }
        continue;
      }
      grouped.set(dedupeKey, {
        cleanupDate,
        dedupeKey,
        source,
        sourceInput,
        rawRows: 1
      });
    }

    return [...grouped.values()];
  }

  private async recurringCustomerSameDayIdentityKeys(range: DashboardDateRange): Promise<Set<string>> {
    const result = await this.pool.query(
      `SELECT /* recurring_customer_same_day_identity_keys */
              c.first_recurring_date::text AS recurring_date,
              c.external_sweepgo_id,
              ct.primary_email,
              ct.primary_phone
       FROM customers c
       LEFT JOIN contacts ct ON ct.id = c.contact_id
       WHERE c.first_recurring_date BETWEEN $1::date AND $2::date`,
      [range.startDate, range.endDate]
    );
    const keys = new Set<string>();
    for (const row of result.rows) {
      const recurringDate = stringValue(row.recurring_date);
      if (!recurringDate) {
        continue;
      }
      const externalSweepGoId = stringValue(row.external_sweepgo_id);
      if (externalSweepGoId) {
        keys.add(`${recurringDate}|client:${normalizeKeyPart(externalSweepGoId)}`);
      }
      const email = normalizeEmail(stringValue(row.primary_email));
      if (email) {
        keys.add(`${recurringDate}|email:${email}`);
      }
      const phone = normalizePhone(stringValue(row.primary_phone));
      if (phone) {
        keys.add(`${recurringDate}|phone:${phone}`);
      }
    }
    return keys;
  }

  private async hasEmailSourceEvidenceTable(): Promise<boolean> {
    const result = await this.pool.query("SELECT to_regclass('public.sweepandgo_new_client_email_sources') AS table_name");
    return Boolean(result.rows[0]?.table_name);
  }
}

function leadReportingDateSql(column: string): string {
  return `(${column} AT TIME ZONE '${DASHBOARD_REPORTING_TIME_ZONE}')::date`;
}

function matchedCustomerSourceEvidenceSelect(): string {
  return "COALESCE(matched_customer_sources.source_evidence, '[]'::jsonb) AS matched_customer_source_evidence";
}

function matchedLeadSourceEvidenceSelect(customerAlias: string, customerContactAlias: string): string {
  return `COALESCE(
                (
                  SELECT jsonb_agg(
                           jsonb_build_object(
                             'original' || '_lead_source', matched_leads.matched_original_lead_source,
                             'source', matched_leads.matched_source,
                             'metadata', matched_leads.metadata,
                             'pipeline' || '_name', matched_leads.matched_pipeline,
                             'stage' || '_name', matched_leads.matched_stage
                           )
                         )
                  FROM (
                    SELECT DISTINCT o.id,
                                    o.original_lead_source AS matched_original_lead_source,
                                    o.source AS matched_source,
                                    o.metadata,
                                    o.pipeline_name AS matched_pipeline,
                                    o.stage_name AS matched_stage
                    FROM public.opportunities o
                    LEFT JOIN contacts oct ON oct.id = o.contact_id
                    WHERE ${reportingLeadExclusionSql("o")}
                      AND o.original_lead_date IS NOT NULL
                      AND ${recentOpportunityLeadForSignupSql("o", customerAlias)}
                      AND ${safeCustomerOpportunityIdentityMatchSql(customerAlias, customerContactAlias, "o", "oct")}
                  ) matched_leads
                ),
                '[]'::jsonb
              ) AS matched_lead_source_evidence`;
}

function matchedCustomerSourceEvidenceJoin(opportunityAlias: string): string {
  return `LEFT JOIN LATERAL (
           SELECT jsonb_agg(
                    jsonb_build_object(
                      'source', mc.source,
                      'source_raw', mc.source_raw,
                      'metadata', mc.metadata,
                      'source_evidence', COALESCE(matched_customer_evidence.source_evidence, '[]'::jsonb)
                    )
                  ) AS source_evidence
           FROM (
             SELECT DISTINCT mc.*
             FROM lead_customer_matches lcm_source
             JOIN customers mc ON mc.id = lcm_source.sweepgo_customer_id
             WHERE lcm_source.status = 'matched'
               AND (
                 lcm_source.bi_lead_opportunity_id = ${opportunityAlias}.id
                 OR lcm_source.ghl_lead_opportunity_id = ${opportunityAlias}.external_opportunity_id
               )
             UNION
             SELECT DISTINCT mc.*
             FROM customers mc
             LEFT JOIN contacts mct ON mct.id = mc.contact_id
             LEFT JOIN contacts oct_source ON oct_source.id = ${opportunityAlias}.contact_id
             WHERE mc.first_recurring_date IS NOT NULL
               AND ${recentOpportunityLeadForSignupSql(opportunityAlias, "mc")}
               AND ${safeCustomerOpportunityIdentityMatchSql("mc", "mct", opportunityAlias, "oct_source")}
           ) mc
           LEFT JOIN LATERAL (
             SELECT jsonb_agg(
                      jsonb_build_object(
                        'source', cs.source,
                        'source_raw', cs.source_raw,
                        'source_provider', cs.source_provider,
                        'evidence', cs.evidence
                      )
                    ) AS source_evidence
             FROM customer_sources cs
             WHERE cs.customer_id = mc.id
           ) matched_customer_evidence ON TRUE
         ) matched_customer_sources ON TRUE`;
}

function safeCustomerOpportunityIdentityMatchSql(
  customerAlias: string,
  customerContactAlias: string,
  opportunityAlias: string,
  opportunityContactAlias: string
): string {
  const customerPhone = normalizedPhoneSql(`${customerContactAlias}.primary_phone`);
  const opportunityPhone = normalizedPhoneSql(`${opportunityContactAlias}.primary_phone`);
  return `(
              (${customerAlias}.contact_id IS NOT NULL AND ${opportunityAlias}.contact_id = ${customerAlias}.contact_id)
              OR (
                ${customerContactAlias}.external_ghl_id IS NOT NULL
                AND ${opportunityAlias}.contact_external_id = ${customerContactAlias}.external_ghl_id
              )
              OR (
                ${customerContactAlias}.primary_email IS NOT NULL
                AND ${opportunityContactAlias}.primary_email IS NOT NULL
                AND lower(trim(${customerContactAlias}.primary_email)) = lower(trim(${opportunityContactAlias}.primary_email))
              )
              OR (
                ${customerPhone} IS NOT NULL
                AND ${opportunityPhone} IS NOT NULL
                AND ${customerPhone} = ${opportunityPhone}
              )
            )`;
}

function recentOpportunityLeadForSignupSql(opportunityAlias: string, customerAlias: string): string {
  const opportunityDate = leadReportingDateSql(`${opportunityAlias}.original_lead_date`);
  return `(
              ${opportunityDate} >= (${customerAlias}.first_recurring_date - INTERVAL '180 days')::date
              AND EXTRACT(YEAR FROM ${opportunityDate}) = EXTRACT(YEAR FROM ${customerAlias}.first_recurring_date)
            )`;
}

function normalizedPhoneSql(column: string): string {
  const digits = `NULLIF(regexp_replace(${column}, '\\D', '', 'g'), '')`;
  return `(CASE
                WHEN ${digits} IS NULL THEN NULL
                WHEN length(${digits}) = 11 AND left(${digits}, 1) = '1' THEN substring(${digits} from 2)
                ELSE ${digits}
              END)`;
}

export class EmptyDashboardDataSource implements DashboardDataSource {
  async getSummary(range: DashboardDateRange): Promise<DashboardSummary> {
    return {
      range,
      totalAdSpend: 0,
      metaSpend: 0,
      googleSpend: 0,
      googleAdsStatus: disconnectedGoogleAdsStatus(),
      facebookLeads: 0,
      websiteLeads: 0,
      otherLeads: 0,
      leadBreakdown: emptySourceBreakdown(),
      leadSourceBreakdown: emptyDetailedSourceBreakdown(),
      totalLeads: 0,
      totalActiveClients: null,
      totalActiveClientsSource: "No database connection is configured.",
      totalActiveClientsNeedsVerification: true,
      oneTimeCleanups: 0,
      oneTimeCleanupsReason: "One-time cleanup signups unavailable because no database connection is configured.",
      oneTimeCleanupMetrics: emptyOneTimeCleanupMetrics(),
      oneTimeCleanupSourceBreakdown: emptyDetailedSourceBreakdown(),
      newRecurringCustomers: 0,
      newRecurringCustomerBreakdown: emptySourceBreakdown(),
      newRecurringCustomerSourceBreakdown: emptyDetailedSourceBreakdown(),
      costPerLead: null,
      costPerNewRecurringCustomer: 0,
      costPerNewRecurringCustomerStatus: "no_ad_spend",
      costPerNewRecurringCustomerNote: "No ad spend",
      estimatedActiveMrr: null,
      estimatedActiveMrrReason: undefined,
      averageMonthlyTicket: TEMP_AVERAGE_MONTHLY_TICKET,
      averageMonthlyTicketReason: "Temporary configured constant. Update the dashboard config when the business chooses a new average ticket.",
      estimatedMrrAdded: null,
      cancellations: 0,
      cancellationMetrics: emptyCancellationMetrics(),
      churnRate: null,
      churnRateDenominator: 0,
      churnRateReason: "Churn unavailable because no database connection is configured.",
      lifetimeValue: null,
      lifetimeValueReason: "Lifetime value unavailable when churn is zero or unavailable.",
      averageRevenuePerHour: null,
      averageRevenuePerHourReason: "Revenue Per Recurring Service Hour unavailable because no database connection is configured.",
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
        unavailableReason: "No database connection is configured."
      },
      averageRevenuePerShiftHour: null,
      averageRevenuePerShiftHourReason: "Revenue Per Recurring Shift Hour unavailable because no database connection is configured.",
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
        unavailableReason: "No database connection is configured."
      },
      priorPeriodLeadConversions: 0,
      netRecurringCustomerGrowth: 0,
      closeRate: null,
      closeRateMetrics: emptyCloseRateMetrics(),
      dataNotes: ["No database connection is configured."]
    };
  }

  async getTrends(range: DashboardDateRange): Promise<DashboardTrendPoint[]> {
    return enumerateDates(range.startDate, range.endDate).map((date) => ({
      date,
      metaSpend: 0,
      googleSpend: 0,
      totalSpend: 0,
      facebookLeads: 0,
      websiteLeads: 0,
      totalLeads: 0,
      newRecurringCustomers: 0,
      costPerLead: null,
      costPerNewRecurringCustomer: null
    }));
  }

  async getSources(): Promise<DashboardSources> {
    return {
      leadSources: SOURCES.map((source) => ({ source, leads: 0, newRecurringCustomers: 0 })),
      campaignPerformance: [],
      unmatchedLeads: {
        count: 0,
        note: "No database connection is configured."
      },
      matchingStatus: "No database connection is configured."
    };
  }

  async getSyncHealth(): Promise<DashboardSyncHealth> {
    return { rows: [] };
  }
}

function indexByDate(rows: Array<Record<string, unknown>>): Map<string, Record<string, unknown>> {
  return new Map(rows.map((row) => [String(row.date), row]));
}

function rowsToSourceMetrics(rows: Array<Record<string, unknown>>): SourceMetrics {
  const legacy = emptySourceBreakdown();
  const detailed = emptyDetailedSourceBreakdown();
  for (const bucket of collapseRowsBySourcePrecedence(rows)) {
    addToDetailedBreakdown(detailed, bucket);
    legacy[legacySourceFromBucket(bucket)] += 1;
  }
  return { legacy, detailed };
}

function collapseRowsBySourcePrecedence(rows: Array<Record<string, unknown>>): DashboardSourceBucket[] {
  return collapseReportingRows(rows).map((row) => row.bucket);
}

type CollapsedReportingRow = { bucket: DashboardSourceBucket; date?: string };

function collapseReportingRows(rows: Array<Record<string, unknown>>): CollapsedReportingRow[] {
  const unkeyedRows: CollapsedReportingRow[] = [];
  const groups: Array<{ keys: Set<string>; bucket: DashboardSourceBucket; date?: string }> = [];
  const groupsByKey = new Map<string, number>();

  for (const row of rows) {
    const bucket = reportingSourceBucket(row);
    const date = stringValue(row.dashboard_lead_date);
    const keys = sourceMetricIdentityKeys(row);
    if (keys.length === 0) {
      unkeyedRows.push({ bucket, date });
      continue;
    }

    const existingIndexes = [...new Set(keys.map((key) => groupsByKey.get(key)).filter((index): index is number => index !== undefined))];
    if (existingIndexes.length === 0) {
      const index = groups.length;
      groups.push({ keys: new Set(keys), bucket, date });
      for (const key of keys) {
        groupsByKey.set(key, index);
      }
      continue;
    }

    const primaryIndex = existingIndexes[0];
    const primary = groups[primaryIndex];
    primary.bucket = higherPriorityDashboardSourceBucket(primary.bucket, bucket);
    primary.date = earliestReportingDate(primary.date, date);
    for (const key of keys) {
      primary.keys.add(key);
    }

    for (const duplicateIndex of existingIndexes.slice(1).sort((a, b) => b - a)) {
      if (duplicateIndex === primaryIndex) {
        continue;
      }
      const duplicate = groups[duplicateIndex];
      primary.bucket = higherPriorityDashboardSourceBucket(primary.bucket, duplicate.bucket);
      primary.date = earliestReportingDate(primary.date, duplicate.date);
      for (const key of duplicate.keys) {
        primary.keys.add(key);
      }
      groups.splice(duplicateIndex, 1);
    }

    groupsByKey.clear();
    groups.forEach((group, index) => {
      for (const key of group.keys) {
        groupsByKey.set(key, index);
      }
    });
  }

  return [...groups.map(({ bucket, date }) => ({ bucket, date })), ...unkeyedRows];
}

function earliestReportingDate(current?: string, candidate?: string): string | undefined {
  return !current ? candidate : !candidate ? current : current < candidate ? current : candidate;
}

function reportingSourceBucket(row: Record<string, unknown>): DashboardSourceBucket {
  const officialSourceEvidenceBucket = reportingOfficialSourceEvidenceBucket(row.source_evidence)
    ?? reportingOfficialSourceEvidenceBucket(row.matched_customer_source_evidence);
  if (officialSourceEvidenceBucket && officialSourceEvidenceBucket !== "other_unknown") {
    return officialSourceEvidenceBucket;
  }

  return classifyDashboardSource(row).bucket;
}

function reportingOfficialSourceEvidenceBucket(evidence: unknown): DashboardSourceBucket | undefined {
  const rows = Array.isArray(evidence) ? evidence : [];
  let bucket: DashboardSourceBucket | undefined;
  for (const row of rows) {
    const evidenceBucket = officialSourceEvidenceRowBucket(row);
    if (!evidenceBucket || evidenceBucket === "other_unknown") {
      continue;
    }
    bucket = bucket
      ? higherPriorityDashboardSourceBucket(bucket, evidenceBucket)
      : evidenceBucket;
  }
  return bucket;
}

function officialSourceEvidenceRowBucket(row: unknown): DashboardSourceBucket | undefined {
  const record = asRecord(row);
  if (!record) {
    return undefined;
  }

  const rawEvidenceBucket = classifyDashboardSource({
    source_raw: record.source_raw,
    source_provider: record.source_provider,
    evidence: record.evidence
  }).bucket;
  if (rawEvidenceBucket !== "other_unknown") {
    return rawEvidenceBucket;
  }

  const nestedEvidence = asRecord(record.source_evidence);
  if (nestedEvidence) {
    return reportingOfficialSourceEvidenceBucket([nestedEvidence]);
  }

  if (Array.isArray(record.source_evidence)) {
    return reportingOfficialSourceEvidenceBucket(record.source_evidence);
  }

  return classifyDashboardSource(record).bucket;
}

function sourceMetricIdentityKeys(row: Record<string, unknown>): string[] {
  const keys = new Set<string>();
  addStringKey(keys, "contact", row.dashboard_contact_id);
  addStringKey(keys, "ghl_contact", row.dashboard_ghl_contact_id);
  addStringKey(keys, "ghl_contact", row.dashboard_contact_external_ghl_id);
  addStringKey(keys, "sweepgo_customer", row.dashboard_sweepgo_customer_id);

  const email = normalizeEmail(stringValue(row.dashboard_email) ?? findFirstNestedString(row, [
    "dashboard_email",
    "primary_email",
    "email",
    "customer_email",
    "customerEmail",
    "client_email",
    "clientEmail"
  ]));
  if (email) {
    keys.add(`email:${email}`);
  }

  const phone = normalizePhone(stringValue(row.dashboard_phone) ?? findFirstNestedString(row, [
    "dashboard_phone",
    "primary_phone",
    "phone",
    "phone_number",
    "phoneNumber",
    "cell_phone",
    "cellPhone",
    "cell_phone_number",
    "cellPhoneNumber",
    "mobile"
  ]));
  if (phone) {
    keys.add(`phone:${phone}`);
  }

  const explicitKeys = Array.isArray(row.dashboard_identity_keys) ? row.dashboard_identity_keys : [];
  for (const key of explicitKeys) {
    const normalized = stringValue(key)?.trim().toLowerCase();
    if (normalized) {
      keys.add(normalized.includes(":") ? normalized : `explicit:${normalized}`);
    }
  }

  return [...keys];
}

function addStringKey(keys: Set<string>, prefix: string, value: unknown): void {
  const normalized = stringValue(value)?.trim().toLowerCase();
  if (normalized) {
    keys.add(`${prefix}:${normalized}`);
  }
}

function addDetailedBreakdown(target: DashboardDetailedSourceBreakdown, addition: DashboardDetailedSourceBreakdown): void {
  for (const bucket of DASHBOARD_SOURCE_BUCKETS) {
    target[bucket] += addition[bucket];
  }
}

function addSourceMetricsFromDetailed(target: DashboardSourceBreakdown, addition: DashboardDetailedSourceBreakdown): void {
  for (const bucket of DASHBOARD_SOURCE_BUCKETS) {
    target[legacySourceFromBucket(bucket)] += addition[bucket];
  }
}

function sumDetailed(breakdown: DashboardDetailedSourceBreakdown | undefined): number {
  if (!breakdown) {
    return 0;
  }
  return DASHBOARD_SOURCE_BUCKETS.reduce((sum, bucket) => sum + breakdown[bucket], 0);
}

function oneTimeCleanupDedupeKey(row: Record<string, unknown>, cleanupDate: string): string {
  const email = normalizeEmail(stringValue(row.customer_email) ?? findFirstNestedString(row, [
    "email",
    "customer_email",
    "customerEmail",
    "client_email",
    "clientEmail"
  ]));
  if (email) {
    return `${cleanupDate}|one_time|email:${email}`;
  }

  const phone = normalizePhone(findFirstNestedString(row, [
    "phone",
    "phone_number",
    "phoneNumber",
    "cell_phone",
    "cellPhone",
    "cell_phone_number",
    "cellPhoneNumber",
    "mobile"
  ]));
  if (phone) {
    return `${cleanupDate}|one_time|phone:${phone}`;
  }

  const name = normalizeTextKey(stringValue(row.customer_name) ?? findFirstNestedString(row, [
    "customer_name",
    "customerName",
    "client_name",
    "clientName",
    "name",
    "full_name",
    "fullName"
  ]));
  const address = normalizeTextKey(findFirstNestedString(row, [
    "service_address",
    "serviceAddress",
    "address",
    "street_address",
    "streetAddress"
  ]));
  if (name && address) {
    return `${cleanupDate}|one_time|name_address:${name}|${address}`;
  }

  const clientIdentifier = stringValue(row.client_identifier) ?? findFirstNestedString(row, [
    "client",
    "client_id",
    "clientId",
    "customer",
    "customer_id",
    "customerId"
  ]);
  if (clientIdentifier) {
    return `${cleanupDate}|one_time|client:${normalizeKeyPart(clientIdentifier)}`;
  }

  const visitIdentifier = findFirstNestedString(row, [
    "job_id",
    "jobId",
    "visit_id",
    "visitId",
    "booking_id",
    "bookingId",
    "appointment_id",
    "appointmentId",
    "service_id",
    "serviceId"
  ]);
  if (visitIdentifier) {
    return `${cleanupDate}|one_time|visit:${normalizeKeyPart(visitIdentifier)}`;
  }

  return `${cleanupDate}|one_time|fingerprint:${normalizeKeyPart(stringValue(row.trigger_event_fingerprint) ?? "unknown")}`;
}

function oneTimeCleanupSourceInput(row: Record<string, unknown>): Record<string, unknown> {
  return {
    source: findFirstNestedString(row, ["lead_source", "original_source", "source", "customer_source", "acquisition_source", "tracking_field"]),
    source_raw: findFirstNestedString(row, ["source_raw", "sourceRaw"]),
    dashboard_identity_keys: oneTimeCleanupIdentityKeys(row),
    metadata: {
      event_type: row.event_type,
      service_type: row.service_type,
      verified_details: row.verified_details,
      payload: row.payload,
      webhook_payload: row.webhook_payload,
      sweepandgo_details: row.sweepandgo_details,
      email_source_evidence: row.email_source_evidence
    }
  };
}

function oneTimeCleanupIdentityKeys(row: Record<string, unknown>): string[] {
  const keys: string[] = [];
  const email = normalizeEmail(stringValue(row.customer_email) ?? findFirstNestedString(row, [
    "email",
    "customer_email",
    "customerEmail",
    "client_email",
    "clientEmail"
  ]));
  if (email) {
    keys.push(`email:${email}`);
  }

  const phone = normalizePhone(findFirstNestedString(row, [
    "phone",
    "phone_number",
    "phoneNumber",
    "cell_phone",
    "cellPhone",
    "cell_phone_number",
    "cellPhoneNumber",
    "mobile"
  ]));
  if (phone) {
    keys.push(`phone:${phone}`);
  }

  return keys;
}

function findFirstNestedString(value: unknown, keys: string[]): string | undefined {
  const normalizedKeys = new Set(keys.map(normalizeSearchKey));
  const found = findFirstNestedValue(value, normalizedKeys);
  if (typeof found === "string" && found.trim()) {
    return found.trim();
  }
  if (typeof found === "number" && Number.isFinite(found)) {
    return String(found);
  }
  return undefined;
}

function findFirstNestedValue(value: unknown, keys: Set<string>): unknown {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findFirstNestedValue(item, keys);
      if (found !== undefined && found !== null && found !== "") {
        return found;
      }
    }
    return undefined;
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (keys.has(normalizeSearchKey(key)) && nested !== undefined && nested !== null && nested !== "") {
      const verified = asRecord(nested);
      if (verified && "value" in verified) {
        return verified.value;
      }
      return nested;
    }
  }
  for (const nested of Object.values(value as Record<string, unknown>)) {
    const found = findFirstNestedValue(nested, keys);
    if (found !== undefined && found !== null && found !== "") {
      return found;
    }
  }
  return undefined;
}

function normalizeSearchKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function normalizeKeyPart(value: string): string {
  return value.trim().toLowerCase();
}

function normalizeEmail(value: string | undefined): string | undefined {
  const normalized = value?.trim().toLowerCase();
  return normalized && normalized.includes("@") ? normalized : undefined;
}

function normalizePhone(value: string | undefined): string | undefined {
  const digits = value?.replace(/\D/g, "") ?? "";
  const normalized = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
  return normalized.length >= 7 ? normalized : undefined;
}

function normalizeTextKey(value: string | undefined): string | undefined {
  const normalized = value
    ?.normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
  return normalized || undefined;
}

function legacySourceFromBucket(bucket: DashboardSourceBucket): LegacySource {
  switch (bucket) {
    case "facebook":
      return "facebook";
    case "website_paid":
    case "website_organic":
      return "website";
    case "referral":
    case "truck_wrap":
      return "other";
    case "other_unknown":
      return "unknown";
  }
}

function reportingLeadExclusionSql(alias: string): string {
  return `NOT EXISTS (
    SELECT 1
    FROM reporting_exclusions re
    WHERE re.provider = 'gohighlevel'
      AND re.entity_type = 'opportunity'
      AND re.entity_external_id = ${alias}.external_opportunity_id
      AND re.applies_to_metric && ${DASHBOARD_LEAD_EXCLUSION_METRICS}
  )`;
}

function dataNotes(input: {
  googleAdsStatus: DashboardAdProviderStatus;
  totalLeads: number;
  newRecurringCustomers: number;
  churnRate: number | null;
  lifetimeValue: number | null;
  revenuePerHourMetrics: DashboardRevenuePerHourMetrics;
  revenuePerShiftHourMetrics: DashboardRevenuePerShiftHourMetrics;
  closeRateMetrics: DashboardCloseRateMetrics;
  churnDenominatorNote?: string;
  cancellationMetrics: DashboardCancellationMetrics;
  costPerNewRecurringCustomerStatus: DashboardCostPerNewCustomerStatus;
  costPerNewRecurringCustomerNote: string;
  sweepAndGoLiveWebhookProcessingActive?: boolean;
}): string[] {
  const notes: string[] = [];
  if (input.sweepAndGoLiveWebhookProcessingActive) {
    notes.push("Sweep&Go live webhook processing is active for safe customer status, subscription, and cancellation signals.");
  }
  if (!input.googleAdsStatus.connected) {
    notes.push("Google Ads is not connected yet. Add a successful sync or stored performance rows to enable Google spend reporting.");
  } else if (input.googleAdsStatus.latestFailed) {
    notes.push(input.googleAdsStatus.warning ?? "Latest Google Ads sync failed. Stored spend remains visible; check Sync Health for details.");
  }
  if (input.totalLeads === 0) {
    notes.push("No reporting leads or direct recurring signups found for this range.");
  }
  if (input.newRecurringCustomers === 0) {
    notes.push("No new recurring Sweep&Go customers found for this range.");
  }
  notes.push(`Average Monthly Ticket is currently configured at $${TEMP_AVERAGE_MONTHLY_TICKET.toFixed(2)}.`);
  if (input.churnRate === null) {
    notes.push("Churn Rate is unavailable until customers active at the start of the selected range can be calculated.");
  }
  if (input.churnDenominatorNote) {
    notes.push(input.churnDenominatorNote);
  }
  if (input.cancellationMetrics.rawCancellationRows !== input.cancellationMetrics.countedCancellations) {
    notes.push(`Cancellation quality check: ${input.cancellationMetrics.countedCancellations} counted, ${input.cancellationMetrics.subscriptionOnlyActiveExcluded} active subscription-only candidates excluded, ${input.cancellationMetrics.duplicateRowsExcluded} duplicate rows excluded, ${input.cancellationMetrics.needsReview} candidate needs review.`);
  }
  if (input.lifetimeValue === null) {
    notes.push("Lifetime Value uses Average Monthly Ticket divided by Monthly Churn Rate; it is unavailable when churn is zero or unavailable.");
  }
  if (input.revenuePerHourMetrics.status !== "available") {
    notes.push(input.revenuePerHourMetrics.unavailableReason ?? "Revenue Per Recurring Service Hour is unavailable until stored Sweep&Go completed job rows include recurring service revenue and duration.");
  } else {
    notes.push("Revenue Per Recurring Service Hour uses recurring earned revenue, including paid skipped recurring jobs, divided by adjusted recurring service time. Initial, one-time, custom, missed, canceled, dispatched, and missing-price jobs are excluded.");
  }
  if (input.revenuePerShiftHourMetrics.status !== "available") {
    notes.push(input.revenuePerShiftHourMetrics.unavailableReason ?? "Revenue Per Recurring Shift Hour is unavailable until stored Sweep&Go payroll shift rows include usable shift duration.");
  } else {
    notes.push("Revenue Per Recurring Shift Hour uses field-assigned recurring earned revenue, including paid skips and excluding office assignments, divided by deduped field shift hours after subtracting initial, one-time, and custom cleanup job time.");
  }
  notes.push("Initial and one-time cleanup jobs are excluded from recurring productivity.");
  if (input.closeRateMetrics.totalPriorPeriodLeadConversions > 0) {
    notes.push(`${input.closeRateMetrics.totalPriorPeriodLeadConversions} conversion(s) in this range came from leads created before the selected period; they do not increase the selected-period lead count.`);
  }
  if (input.closeRateMetrics.directSignupReportingLeads > 0) {
    notes.push(`${input.closeRateMetrics.directSignupReportingLeads} direct recurring signup(s) with source evidence counted as reporting leads for close-rate reporting.`);
  }
  if (input.closeRateMetrics.oneTimeCleanupReportingLeads > 0) {
    notes.push(`${input.closeRateMetrics.oneTimeCleanupReportingLeads} one-time cleanup signup(s) counted as source-attributed leads and closed signups for close-rate reporting. Recurring customer count remains separate.`);
  }
  if (input.costPerNewRecurringCustomerStatus !== "available") {
    notes.push(`Cost per new customer note: ${input.costPerNewRecurringCustomerNote}.`);
  }
  notes.push("Close rate uses source-attributed closed signups in the selected period divided by source-attributed leads/signups in the selected period. It includes recurring customer signups and one-time cleanup signups; manual review rows are not counted as conversions.");
  return notes;
}

function disconnectedGoogleAdsStatus(): DashboardAdProviderStatus {
  return {
    connected: false,
    latestFailed: false,
    hasHistoricalPerformance: false
  };
}

function emptyCloseRateMetrics(): DashboardCloseRateMetrics {
  const sourceBreakdown = Object.fromEntries(DASHBOARD_SOURCE_BUCKETS.map((bucket) => [
    bucket,
    { leads: 0, conversions: 0, closeRate: null }
  ])) as DashboardCloseRateMetrics["sourceBreakdown"];
  return {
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
    sourceBreakdown,
    costPerNewCustomerStatus: "no_ad_spend"
  };
}

function emptyOneTimeCleanupMetrics(): DashboardOneTimeCleanupMetrics {
  return {
    rawRows: 0,
    dedupedCount: 0,
    duplicateGroups: 0,
    duplicateRowsRemoved: 0,
    sourceBreakdown: emptyDetailedSourceBreakdown()
  };
}

function emptySourceBreakdown(): DashboardSourceBreakdown {
  return { facebook: 0, website: 0, other: 0, unknown: 0 };
}

function emptyCancellationMetrics(): DashboardCancellationMetrics {
  return {
    countedCancellations: 0,
    rawCancellationRows: 0,
    uniqueCancellationCandidates: 0,
    duplicateRowsExcluded: 0,
    subscriptionOnlyActiveExcluded: 0,
    pauseRowsExcluded: 0,
    needsReview: 0
  };
}

function integerValue(value: unknown): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 0;
}

function numberValue(value: unknown): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function campaignDashboardLeads(provider: string, leadCounts: DashboardDetailedSourceBreakdown): number {
  const normalized = provider.trim().toLowerCase();
  if (normalized === "google" || normalized === "google_ads") {
    return leadCounts.website_paid ?? 0;
  }
  if (normalized === "meta" || normalized === "meta_ads" || normalized === "facebook" || normalized === "facebook_ads") {
    return leadCounts.facebook ?? 0;
  }
  return 0;
}

function roundMetric(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function parsePayrollShiftRow(row: Record<string, unknown>): PayrollShiftRow {
  const payload = recordValue(row.payload);
  const data = recordValue(payload.data);
  return {
    employeeId: identifierValue(data.employee_id),
    shiftId: identifierValue(data.shift_id),
    shiftDate: stringValue(data.shift_date)?.slice(0, 10) ?? stringValue(row.receivedAt)?.slice(0, 10),
    durationMinutes: durationMinutes(data.duration_time),
    receivedAt: stringValue(row.receivedAt)
  };
}

function technicianShiftHourBreakdown(shifts: PayrollShiftRow[]): Array<{ technician: string; hours: number }> {
  const minutesByEmployee = new Map<string, number>();
  for (const shift of shifts) {
    const employeeId = shift.employeeId ?? "unknown";
    minutesByEmployee.set(employeeId, (minutesByEmployee.get(employeeId) ?? 0) + (shift.durationMinutes ?? 0));
  }

  return [...minutesByEmployee.entries()]
    .map(([employeeId, minutes]) => ({
      technician: SWEEPGO_EMPLOYEE_NAMES[employeeId] ?? "Unknown technician",
      hours: roundMoney(minutes / 60)
    }))
    .sort((left, right) => right.hours - left.hours || left.technician.localeCompare(right.technician));
}

function dedupePayrollShifts(shifts: PayrollShiftRow[]): PayrollShiftRow[] {
  const groups = new Map<string, PayrollShiftRow[]>();
  for (const shift of shifts) {
    const key = [
      shift.employeeId ?? "unknown",
      shift.shiftDate ?? "unknown",
      shift.shiftId ?? shift.receivedAt ?? "unknown"
    ].join(":");
    groups.set(key, [...(groups.get(key) ?? []), shift]);
  }
  return [...groups.values()].map((group) => [...group].sort(comparePayrollShifts)[0]);
}

function comparePayrollShifts(left: PayrollShiftRow, right: PayrollShiftRow): number {
  const leftHasDuration = (left.durationMinutes ?? 0) > 0 ? 1 : 0;
  const rightHasDuration = (right.durationMinutes ?? 0) > 0 ? 1 : 0;
  if (rightHasDuration !== leftHasDuration) {
    return rightHasDuration - leftHasDuration;
  }
  return timestampValue(right.receivedAt) - timestampValue(left.receivedAt);
}

function durationMinutes(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value;
  }
  const raw = stringValue(value);
  if (!raw) {
    return undefined;
  }
  const parts = raw.split(":").map((part) => Number(part));
  if ((parts.length === 2 || parts.length === 3) && parts.every(Number.isFinite)) {
    const [hours, minutes, seconds = 0] = parts;
    const total = hours * 60 + minutes + seconds / 60;
    return total > 0 ? total : undefined;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function timestampValue(value: unknown): number {
  const raw = stringValue(value);
  if (!raw) {
    return 0;
  }
  const parsed = new Date(raw).getTime();
  return Number.isFinite(parsed) ? parsed : 0;
}

function recordValue(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function percentage(part: number, total: number): number | null {
  if (total === 0 && part === 0) {
    return 0;
  }
  return total > 0 ? Math.round((part / total) * 10000) / 100 : null;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function identifierValue(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return stringValue(value);
}

function isoString(value: unknown): string | undefined {
  if (value instanceof Date) {
    return value.toISOString();
  }
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function syncStaleWarning(provider: string, startedAt: unknown): string | undefined {
  if (provider !== "sweepandgo") {
    return undefined;
  }

  const startedAtDate = dateValue(startedAt);
  if (!startedAtDate) {
    return "Sweep&Go customer sync has never run. Customer KPIs may be stale.";
  }

  const ageMs = Date.now() - startedAtDate.getTime();
  if (ageMs > 24 * 60 * 60 * 1000) {
    return "Sweep&Go customer sync is older than 24 hours. Customer KPIs may be stale.";
  }

  return undefined;
}

function dateValue(value: unknown): Date | undefined {
  if (value instanceof Date) {
    return value;
  }
  if (typeof value !== "string" || !value.trim()) {
    return undefined;
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function costPerNewRecurringCustomer(
  totalAdSpend: number,
  newRecurringCustomers: number
): { value: number | null; status: "available" | "no_ad_spend" | "no_new_customers"; note: string } {
  if (totalAdSpend === 0) {
    return {
      value: 0,
      status: "no_ad_spend",
      note: "No ad spend"
    };
  }
  if (newRecurringCustomers === 0) {
    return {
      value: null,
      status: "no_new_customers",
      note: "No new customers"
    };
  }
  return {
    value: roundMoney(totalAdSpend / newRecurringCustomers),
    status: "available",
    note: "Ad spend divided by new recurring customers"
  };
}
