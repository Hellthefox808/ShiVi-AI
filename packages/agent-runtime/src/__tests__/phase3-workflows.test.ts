/**
 * Phase 3 — Deterministic RevOps Workflows Verification Suite
 * Covers Vertex Labs qualification, $250K renewal, 1,200-contact CRM repair (14 clusters),
 * and $260K executive forecast briefing with exact minor-unit money math.
 */

import { describe, expect, it } from 'vitest';
import {
  CrmContactRecord,
  CrmRepairWorkflow,
  ExecutiveForecastWorkflow,
  LeadQualificationWorkflow,
  RenewalRiskWorkflow,
  usd,
} from '../index.js';

describe('Phase 3 — Deterministic RevOps Workflows', () => {
  it('Vertex Labs qualification: reproduces 94/100 only when inputs justify it, dedups owner, lowers confidence on missing data, checks <1h SLA via fake clock', () => {
    const wf = new LeadQualificationWorkflow();
    const t0 = 1_700_000_000_000;

    const first = wf.qualify(
      {
        email: 'cto@vertexlabs.io',
        company: 'Vertex Labs',
        employees: 850,
        fundingUsd: 45_000_000,
        techStack: ['AWS', 'Kubernetes', 'Postgres'],
        territory: 'US-West',
        receivedAtMs: t0,
      },
      t0 + 10 * 60 * 1000
    );
    expect(first.score).toBe(94);
    expect(first.tier).toBe('TIER_1_STRATEGIC');
    expect(first.confidence).toBe('HIGH');
    expect(first.assignedOwner).toBe('rep_jordan_hayes');
    expect(first.slaRemainingMs).toBe(50 * 60 * 1000);

    // Repeated lead keeps single owner & marks replayed
    const dup = wf.qualify(
      {
        email: 'CTO@VERTEXLABS.IO',
        company: 'Vertex Labs',
        territory: 'US-East',
        receivedAtMs: t0 + 15 * 60 * 1000,
      },
      t0 + 15 * 60 * 1000
    );
    expect(dup.replayed).toBe(true);
    expect(dup.assignedOwner).toBe('rep_jordan_hayes');

    // Missing data lowers confidence & refuses Tier-1 score
    const sparse = wf.qualify(
      { email: 'info@unknown.test', company: 'Unknown Co', territory: 'US-East', receivedAtMs: t0 },
      t0
    );
    expect(sparse.confidence).toBe('LOW');
    expect(sparse.tier).toBe('INSUFFICIENT_DATA');
    expect(sparse.score).toBeNull();
  });

  it('$250K renewal: computes health 48 from 35% drop + 2 Sev-1s, deduplicates replay, marks stale uncertainty, keeps savedRevenue $0', () => {
    const wf = new RenewalRiskWorkflow();
    const now = 1_700_000_000_000;

    const e1 = wf.evaluate(
      {
        eventId: 'tel-1',
        accountId: 'acc_northstar',
        renewalArr: usd(250_000),
        usageDropPct: 35,
        openSev1Count: 2,
        telemetryAsOfMs: now - 3600_000,
      },
      now
    );
    expect(e1.computedHealthScore).toBe(48);
    expect(e1.status).toBe('AT_RISK');
    expect(e1.escalationCreated).toBe(true);
    expect(e1.renewalExposure.minorUnits).toBe(25_000_000);
    expect(e1.savedRevenue.minorUnits).toBe(0);

    // Replayed telemetry yields same escalation
    const replay = wf.evaluate(
      {
        eventId: 'tel-1',
        accountId: 'acc_northstar',
        renewalArr: usd(250_000),
        usageDropPct: 35,
        openSev1Count: 2,
        telemetryAsOfMs: now - 3600_000,
      },
      now
    );
    expect(replay.replayed).toBe(true);
    expect(replay.escalationId).toBe(e1.escalationId);

    // Stale telemetry flags uncertainty & avoids blind escalation
    const stale = wf.evaluate(
      {
        eventId: 'tel-stale',
        accountId: 'acc_stale',
        renewalArr: usd(100_000),
        usageDropPct: 40,
        openSev1Count: 2,
        telemetryAsOfMs: now - 72 * 3600_000,
      },
      now
    );
    expect(stale.staleTelemetry).toBe(true);
    expect(stale.status).toBe('UNCERTAIN_STALE_DATA');
    expect(stale.escalationCreated).toBe(false);
  });

  it('CRM repair: scans 1,200 seeded contacts with 14 duplicate clusters, preserves FKs & conservative consent, measures real denominator', () => {
    const contacts: CrmContactRecord[] = [];
    const uniqueBase = 1186; // 1186 + 14 duplicate extras = 1200 records
    for (let i = 0; i < uniqueBase; i++) {
      contacts.push({
        contactId: `c-${i}`,
        email: `user${i}@corp.test`,
        fullName: `User ${i}`,
        consentOptIn: true,
        opportunityIds: [`opp-${i}`],
        updatedAt: 1000,
      });
    }
    for (let d = 0; d < 14; d++) {
      contacts.push({
        contactId: `dup-${d}`,
        email: `user${d}@corp.test`,
        fullName: `User ${d} Duplicate`,
        consentOptIn: d === 0 ? false : true, // Conflict on cluster 0
        opportunityIds: [`opp-extra-${d}`],
        updatedAt: 2000,
      });
    }

    expect(contacts.length).toBe(1200);
    const plan = new CrmRepairWorkflow().scanAndPlan(contacts);
    expect(plan.scannedRecords).toBe(1200);
    expect(plan.clusters.length).toBe(14);
    expect(plan.integrityNumerator).toBe(1186);
    expect(plan.integrityDenominator).toBe(1200);
    expect(plan.measuredIntegrityPct).toBeCloseTo(98.83, 2);

    const cluster0 = plan.clusters.find((c) => c.emailKey === 'user0@corp.test')!;
    expect(cluster0.survivorId).toBe('dup-0');
    expect(cluster0.conflictingFields).toContain('consentOptIn');
    expect(cluster0.consentPreserved).toBe(false); // Opt-out wins conservatively
    expect(cluster0.preservedOpportunityIds).toEqual(expect.arrayContaining(['opp-0', 'opp-extra-0']));
    expect(plan.recoverySnapshot.length).toBe(1200);
  });

  it('Executive forecast: reconciles $120K + $80K + $60K = $260K, deduplicates overlaps, recomputes on source revocation', () => {
    const wf = new ExecutiveForecastWorkflow();
    const opps = [
      { dealId: 'd1', tenantId: 't1', exposure: usd(120_000, 'QUARTERLY'), owner: 'Alice', reason: 'Unengaged VP', dueDate: '2026-09-15', sourceId: 's1', accessible: true },
      { dealId: 'd1', tenantId: 't1', exposure: usd(120_000, 'QUARTERLY'), owner: 'Alice', reason: 'Duplicate feed', dueDate: '2026-09-15', sourceId: 's1', accessible: true },
      { dealId: 'd2', tenantId: 't1', exposure: usd(80_000, 'QUARTERLY'), owner: 'Bob', reason: 'Security review', dueDate: '2026-09-20', sourceId: 's2', accessible: true },
      { dealId: 'd3', tenantId: 't1', exposure: usd(60_000, 'QUARTERLY'), owner: 'Cara', reason: 'Legal redlines', dueDate: '2026-09-25', sourceId: 's3', accessible: true },
    ];

    const full = wf.computeBriefing('t1', opps);
    expect(full.totalUniqueExposure.minorUnits).toBe(26_000_000); // $260,000
    expect(full.rankedActions.length).toBe(3);
    expect(full.rankedActions[0].dealId).toBe('d1');

    // Revoking source s2 recomputes total cleanly to $180K
    opps[2].accessible = false;
    const afterRevoke = wf.computeBriefing('t1', opps);
    expect(afterRevoke.totalUniqueExposure.minorUnits).toBe(18_000_000); // $180,000
    expect(afterRevoke.excludedUnavailableCount).toBe(1);
  });

  it('Renewal risk: isolates identical eventIds across different accounts/tenants without crashing', () => {
    const wf = new RenewalRiskWorkflow();
    const now = 1_700_000_000_000;
    const a = wf.evaluate({
      eventId: 'evt-shared',
      tenantId: 'tenant-a',
      accountId: 'acc-a',
      renewalArr: usd(250_000),
      usageDropPct: 35,
      openSev1Count: 2,
      telemetryAsOfMs: now - 1000,
    }, now);
    const b = wf.evaluate({
      eventId: 'evt-shared',
      tenantId: 'tenant-b',
      accountId: 'acc-b',
      renewalArr: usd(100_000),
      usageDropPct: 5,
      openSev1Count: 0,
      telemetryAsOfMs: now - 1000,
    }, now);
    expect(a.computedHealthScore).toBe(48);
    expect(b.computedHealthScore).toBe(95);
    expect(b.replayed).toBe(false);
  });
});
