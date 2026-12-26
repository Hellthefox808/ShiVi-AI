/**
 * ShiVi Phase 3 — Deterministic RevOps Workflow Engines (No Hardcoded Narratives)
 * Uses exact integer minor-unit money ({ currency, minorUnits, period, rateSource, asOf }).
 */

export interface ExactMoney {
  currency: 'USD';
  minorUnits: number; // e.g., $100,000.00 = 10_000_000
  period: 'ANNUAL' | 'QUARTERLY' | 'ONE_TIME';
  rateSource: string;
  asOf: string;
}

export function usd(dollars: number, period: ExactMoney['period'] = 'ANNUAL', asOf = '2026-Q3'): ExactMoney {
  return {
    currency: 'USD',
    minorUnits: Math.round(dollars * 100),
    period,
    rateSource: 'USD_EXACT_MINOR',
    asOf,
  };
}

// ── 1. Vertex Labs Inbound Qualification ──────────────────────────────────────

export interface LeadInput {
  tenantId?: string;
  email: string;
  company: string;
  employees?: number | null;
  fundingUsd?: number | null;
  techStack?: string[];
  territory: string;
  receivedAtMs: number;
}

export interface QualifiedLeadResult {
  dedupKey: string;
  score: number | null;
  confidence: 'HIGH' | 'MEDIUM' | 'LOW';
  rubricVersion: 'icp-v2';
  tier: 'TIER_1_STRATEGIC' | 'TIER_2_STANDARD' | 'INSUFFICIENT_DATA';
  assignedOwner: string;
  slaDueAtMs: number;
  slaRemainingMs: number;
  missingFields: string[];
  replayed: boolean;
}

export class LeadQualificationWorkflow {
  private assignments = new Map<string, QualifiedLeadResult>();
  private readonly repByTerritory: Record<string, string> = {
    'US-West': 'rep_jordan_hayes',
    'US-East': 'rep_morgan_lee',
  };

  public qualify(lead: LeadInput, nowMs: number): QualifiedLeadResult {
    const emailKey = lead.email.trim().toLowerCase();
    const dedupKey = lead.tenantId ? `${lead.tenantId}:${emailKey}` : emailKey;
    const existing = this.assignments.get(dedupKey);
    if (existing) {
      return {
        ...existing,
        slaRemainingMs: Math.max(0, existing.slaDueAtMs - nowMs),
        replayed: true,
      };
    }

    const missingFields: string[] = [];
    let score = 0;

    // Versioned rubric icp-v2: 30 (employees >= 500) + 30 (funding >= 25M) + 34 (stack match AWS/K8s/Postgres) = 94
    if (typeof lead.employees === 'number') {
      score += lead.employees >= 500 ? 30 : lead.employees >= 100 ? 18 : 8;
    } else {
      missingFields.push('employees');
    }

    if (typeof lead.fundingUsd === 'number') {
      score += lead.fundingUsd >= 25_000_000 ? 30 : lead.fundingUsd >= 5_000_000 ? 18 : 8;
    } else {
      missingFields.push('fundingUsd');
    }

    if (lead.techStack && lead.techStack.length > 0) {
      const targetStack = ['AWS', 'Kubernetes', 'Postgres'];
      const hits = targetStack.filter((s) => lead.techStack!.includes(s)).length;
      score += hits === 3 ? 34 : hits * 11;
    } else {
      missingFields.push('techStack');
    }

    const confidence: QualifiedLeadResult['confidence'] =
      missingFields.length === 0 ? 'HIGH' : missingFields.length === 1 ? 'MEDIUM' : 'LOW';
    const tier: QualifiedLeadResult['tier'] =
      missingFields.length >= 2 ? 'INSUFFICIENT_DATA' : score >= 80 ? 'TIER_1_STRATEGIC' : 'TIER_2_STANDARD';
    const assignedOwner = this.repByTerritory[lead.territory] ?? 'rep_unassigned_queue';
    const slaDueAtMs = lead.receivedAtMs + 60 * 60 * 1000; // 1 hour SLA

    const result: QualifiedLeadResult = {
      dedupKey,
      score: missingFields.length >= 2 ? null : score,
      confidence,
      rubricVersion: 'icp-v2',
      tier,
      assignedOwner,
      slaDueAtMs,
      slaRemainingMs: Math.max(0, slaDueAtMs - nowMs),
      missingFields,
      replayed: false,
    };
    this.assignments.set(dedupKey, result);
    return result;
  }
}

// ── 2. $250K Renewal Churn Risk ───────────────────────────────────────────────

export interface RenewalTelemetryEvent {
  eventId: string;
  tenantId?: string;
  accountId: string;
  renewalArr: ExactMoney;
  usageDropPct: number; // 0-100
  openSev1Count: number;
  telemetryAsOfMs: number;
}

export interface RenewalEvaluation {
  accountId: string;
  computedHealthScore: number; // 100 - usageDropPct - (openSev1Count * 8.5), clamped [0, 100]
  status: 'HEALTHY' | 'WATCH' | 'AT_RISK' | 'UNCERTAIN_STALE_DATA';
  staleTelemetry: boolean;
  escalationCreated: boolean;
  escalationId: string | null;
  renewalExposure: ExactMoney;
  savedRevenue: ExactMoney; // strictly separate — 0 until renewal actually closes
  replayed: boolean;
}

export class RenewalRiskWorkflow {
  private seenResults = new Map<string, RenewalEvaluation>();
  private escalations = new Map<string, RenewalEvaluation>();

  public evaluate(event: RenewalTelemetryEvent, nowMs: number, maxAgeMs = 24 * 60 * 60 * 1000): RenewalEvaluation {
    const eventScopeKey = `${event.tenantId ?? 'default'}:${event.accountId}:${event.eventId}`;
    const priorEvent = this.seenResults.get(eventScopeKey);
    if (priorEvent) {
      return { ...priorEvent, replayed: true };
    }

    const staleTelemetry = nowMs - event.telemetryAsOfMs > maxAgeMs;
    // Transparent documented formula: base 100 - usageDropPct - (openSev1Count * 8.5), clamped [0, 100]
    // For 35% usage drop + 2 open Sev-1s: 100 - 35 - 17 = 48
    const computedHealthScore = Math.max(0, Math.min(100, Math.round(100 - event.usageDropPct - event.openSev1Count * 8.5)));
    const status: RenewalEvaluation['status'] = staleTelemetry
      ? 'UNCERTAIN_STALE_DATA'
      : computedHealthScore < 60
        ? 'AT_RISK'
        : computedHealthScore < 80
          ? 'WATCH'
          : 'HEALTHY';

    const shouldEscalate = !staleTelemetry && computedHealthScore < 60;
    const accountScopeKey = `${event.tenantId ?? 'default'}:${event.accountId}`;
    const existing = this.escalations.get(accountScopeKey);
    const escalationId = shouldEscalate ? existing?.escalationId ?? `esc_${event.accountId}` : null;

    const result: RenewalEvaluation = {
      accountId: event.accountId,
      computedHealthScore,
      status,
      staleTelemetry,
      escalationCreated: shouldEscalate,
      escalationId,
      renewalExposure: event.renewalArr,
      savedRevenue: usd(0, 'ANNUAL', event.renewalArr.asOf),
      replayed: false,
    };
    this.seenResults.set(eventScopeKey, result);
    this.escalations.set(accountScopeKey, result);
    return result;
  }
}

// ── 3. CRM Hygiene & Duplicate Cluster Repair ─────────────────────────────────

export interface CrmContactRecord {
  contactId: string;
  email: string;
  fullName: string;
  consentOptIn: boolean;
  opportunityIds: string[];
  updatedAt: number;
}

export interface CrmDuplicateCluster {
  emailKey: string;
  survivorId: string;
  mergedIds: string[];
  conflictingFields: string[];
  preservedOpportunityIds: string[];
  consentPreserved: boolean;
}

export interface CrmRepairPlan {
  scannedRecords: number;
  clusters: CrmDuplicateCluster[];
  recoverySnapshot: CrmContactRecord[];
  uniqueEmailsBefore: number;
  uniqueEmailsAfter: number;
  integrityNumerator: number;
  integrityDenominator: number;
  measuredIntegrityPct: number;
}

export class CrmRepairWorkflow {
  public scanAndPlan(contacts: CrmContactRecord[]): CrmRepairPlan {
    const byEmail = new Map<string, CrmContactRecord[]>();
    for (const c of contacts) {
      const k = c.email.trim().toLowerCase();
      const group = byEmail.get(k) ?? [];
      group.push(c);
      byEmail.set(k, group);
    }

    const clusters: CrmDuplicateCluster[] = [];
    for (const [emailKey, group] of byEmail.entries()) {
      if (group.length < 2) continue;
      // Pick most recently updated as survivor
      const sorted = [...group].sort((a, b) => b.updatedAt - a.updatedAt);
      const survivor = sorted[0];
      const merged = sorted.slice(1);
      const conflictingFields: string[] = [];
      if (new Set(group.map((g) => g.fullName)).size > 1) conflictingFields.push('fullName');
      if (new Set(group.map((g) => g.consentOptIn)).size > 1) conflictingFields.push('consentOptIn');

      clusters.push({
        emailKey,
        survivorId: survivor.contactId,
        mergedIds: merged.map((m) => m.contactId),
        conflictingFields,
        preservedOpportunityIds: Array.from(new Set(group.flatMap((g) => g.opportunityIds))),
        // Conservative consent preservation: opt-out overrides opt-in if conflicting
        consentPreserved: group.every((g) => g.consentOptIn),
      });
    }

    const uniqueEmails = byEmail.size;
    const total = contacts.length;
    const duplicateExtraCount = total - uniqueEmails;
    const integrityNumerator = uniqueEmails;
    const measuredIntegrityPct = total > 0 ? Number(((integrityNumerator / total) * 100).toFixed(2)) : 100;

    return {
      scannedRecords: total,
      clusters,
      recoverySnapshot: contacts.map((c) => ({ ...c, opportunityIds: [...c.opportunityIds] })),
      uniqueEmailsBefore: uniqueEmails,
      uniqueEmailsAfter: total - duplicateExtraCount,
      integrityNumerator,
      integrityDenominator: total,
      measuredIntegrityPct,
    };
  }
}

// ── 4. Executive Forecast Risk Briefing ───────────────────────────────────────

export interface ForecastRiskOpportunity {
  dealId: string;
  tenantId: string;
  exposure: ExactMoney;
  owner: string;
  reason: string;
  dueDate: string;
  sourceId: string;
  accessible: boolean;
}

export interface ForecastRiskBriefing {
  tenantId: string;
  totalUniqueExposure: ExactMoney;
  excludedUnavailableCount: number;
  rankedActions: Array<{
    rank: number;
    dealId: string;
    exposure: ExactMoney;
    owner: string;
    reason: string;
    evidenceSourceId: string;
    dueDate: string;
  }>;
}

export class ExecutiveForecastWorkflow {
  public computeBriefing(
    tenantId: string,
    opps: ForecastRiskOpportunity[],
    asOf?: string
  ): ForecastRiskBriefing {
    const seen = new Set<string>();
    const permitted: ForecastRiskOpportunity[] = [];
    let excludedUnavailableCount = 0;

    for (const opp of opps) {
      if (opp.tenantId !== tenantId) continue;
      if (!opp.accessible) {
        excludedUnavailableCount++;
        continue;
      }
      if (seen.has(opp.dealId)) continue; // Avoid double-counting overlaps
      seen.add(opp.dealId);
      permitted.push(opp);
    }

    permitted.sort((a, b) => b.exposure.minorUnits - a.exposure.minorUnits);
    const totalMinor = permitted.reduce((sum, o) => sum + o.exposure.minorUnits, 0);
    const derivedAsOf = asOf ?? permitted[0]?.exposure.asOf ?? new Date().toISOString().slice(0, 10);

    return {
      tenantId,
      totalUniqueExposure: {
        currency: 'USD',
        minorUnits: totalMinor,
        period: 'QUARTERLY',
        rateSource: 'USD_EXACT_MINOR',
        asOf: derivedAsOf,
      },
      excludedUnavailableCount,
      rankedActions: permitted.slice(0, 3).map((o, idx) => ({
        rank: idx + 1,
        dealId: o.dealId,
        exposure: o.exposure,
        owner: o.owner,
        reason: o.reason,
        evidenceSourceId: o.sourceId,
        dueDate: o.dueDate,
      })),
    };
  }
}
