/**
 * Phase 2 Integration Matrix — Stalled Deal Journey (DEAL-101, R01–R14 & R16)
 * Uses real RS256 OIDC JWT verification (local test issuer), canonical action matrix,
 * atomic file-backed durable persistence (cross-instance restart test),
 * idempotency keys, distinct CRM effects, timeout reconciliation, partial failure,
 * append-only canonical SHA-256 evidence chain, and resumable event streaming.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createLocalOidcIssuer, verifyBearerToken, AuthError } from '@shivi/kernel';
import { StalledDealControlPlane, ControlPlaneError } from '../stalled-deal.js';

const ISSUER = 'https://local-oidc.shivi.test';
const AUDIENCE = 'shivi-kernel-api';
const tmpFiles: string[] = [];

function createTempStorePath(): string {
  const p = path.join(os.tmpdir(), `shivi-cp-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  tmpFiles.push(p);
  return p;
}

afterEach(() => {
  for (const f of tmpFiles.splice(0)) {
    if (fs.existsSync(f)) fs.unlinkSync(f);
  }
});

function setup() {
  const persistPath = createTempStorePath();
  let now = 1_700_000_000_000;
  const oidc = createLocalOidcIssuer(ISSUER, AUDIENCE);
  const cp = new StalledDealControlPlane({ persistPath, nowFn: () => now });

  const authFor = (tenantId: string, sub: string, email: string, sid: string) => {
    const jwt = oidc.signToken({
      sub,
      tenant_id: tenantId,
      email,
      sid,
      nowSeconds: Math.floor(now / 1000),
      ttlSeconds: 3600,
    });
    return verifyBearerToken(
      `Bearer ${jwt}`,
      {
        issuer: ISSUER,
        audience: AUDIENCE,
        publicKeyPem: oidc.publicKeyPem,
        lookupMembership: (t, p) => cp.lookupMembership(t, p),
        isSessionRevoked: (s) => cp.isSessionRevoked(s),
      },
      Math.floor(now / 1000)
    );
  };

  return {
    persistPath,
    oidc,
    cp,
    authFor,
    advanceMs: (ms: number) => {
      now += ms;
    },
    getNow: () => now,
  };
}

describe('Phase 2 — Stalled-Deal Durable Journey (DEAL-101, R01–R14, R16)', () => {
  it('R01 + R02: duplicate idempotency key returns same run; mutated body with same key conflicts (409)', () => {
    const { cp, authFor } = setup();
    const seller = authFor('tenant-a', 'user-seller-a', 'seller@tenant-a.test', 'sid-seller-1');

    const r1 = cp.startStalledDealRun(seller, { resourceId: 'DEAL-101', idempotencyKey: 'idem-001' });
    const r2 = cp.startStalledDealRun(seller, { resourceId: 'DEAL-101', idempotencyKey: 'idem-001' });

    expect(r1.replayed).toBe(false);
    expect(r2.replayed).toBe(true);
    expect(r2.run.runId).toBe(r1.run.runId);
    expect(r2.approval.approvalId).toBe(r1.approval.approvalId);
    expect(cp.getTenantSnapshot('tenant-a').crmTasks.length).toBe(0);

    expect(() =>
      cp.startStalledDealRun(seller, {
        resourceId: 'DEAL-101',
        idempotencyKey: 'idem-001',
        proposedProbabilityBps: 8500,
      })
    ).toThrow(ControlPlaneError);
  });

  it('R03 + R04 + R14 + R16: survives restart during review, single-use approve, double-delivery, reconciles $40K -> $75K (+$35K, $0 booked), Tenant B stays $16K', () => {
    const { persistPath, oidc, cp, authFor, getNow } = setup();
    const seller = authFor('tenant-a', 'user-seller-a', 'seller@tenant-a.test', 'sid-seller-1');
    const started = cp.startStalledDealRun(seller, { resourceId: 'DEAL-101', idempotencyKey: 'idem-restart' });

    expect(started.run.status).toBe('WAITING_APPROVAL');
    expect(cp.getTenantSnapshot('tenant-a').projections[0].weightedMinor).toBe(4_000_000); // $40,000

    // Simulate process restart by instantiating a brand-new control plane from persisted state
    const restarted = new StalledDealControlPlane({ persistPath, nowFn: getNow });
    const approver = verifyBearerToken(
      `Bearer ${oidc.signToken({
        sub: 'user-approver-a',
        tenant_id: 'tenant-a',
        email: 'approver@tenant-a.test',
        sid: 'sid-approver-1',
        nowSeconds: Math.floor(getNow() / 1000),
      })}`,
      {
        issuer: ISSUER,
        audience: AUDIENCE,
        publicKeyPem: oidc.publicKeyPem,
        lookupMembership: (t, p) => restarted.lookupMembership(t, p),
        isSessionRevoked: (s) => restarted.isSessionRevoked(s),
      },
      Math.floor(getNow() / 1000)
    );

    const view = restarted.getRunView(approver, started.run.runId);
    expect(view.run.status).toBe('WAITING_APPROVAL');
    expect(view.approval.targetVersion).toBe(17);
    expect(view.approval.sourceRefs[0].sourceId).toBe('note-A7');

    // Seller cannot self-approve
    expect(() =>
      restarted.submitApprovalDecision(seller, started.approval.approvalId, {
        decision: 'APPROVE',
        proposalHash: started.approval.proposalHash,
      })
    ).toThrow(ControlPlaneError);

    // Approve twice -> idempotent single task, single stage change, single forecast update
    const d1 = restarted.submitApprovalDecision(approver, started.approval.approvalId, {
      decision: 'APPROVE',
      proposalHash: started.approval.proposalHash,
    });
    const d2 = restarted.submitApprovalDecision(approver, started.approval.approvalId, {
      decision: 'APPROVE',
      proposalHash: started.approval.proposalHash,
    });

    expect(d1.run.status).toBe('COMPLETED');
    expect(d2.run.runId).toBe(d1.run.runId);

    // R16: Drain outbox twice -> worker processes once, deduplicates on replay
    const drain1 = restarted.drainOutbox('worker-projection');
    const drain2 = restarted.drainOutbox('worker-projection');
    expect(drain1.processed).toBeGreaterThan(0);
    expect(drain2.processed).toBe(0);

    // R14: Exact integer minor-unit projections
    const snapA = restarted.getTenantSnapshot('tenant-a');
    expect(snapA.crmTasks.length).toBe(1);
    expect(snapA.opportunities[0].stage).toBe('Negotiation');
    expect(snapA.opportunities[0].probabilityBps).toBe(7500);
    expect(snapA.projections[0].weightedMinor).toBe(7_500_000); // $75,000 (+$35,000)
    expect(snapA.projections[0].bookedMinor).toBe(0); // $0 booked

    const snapB = restarted.getTenantSnapshot('tenant-b');
    expect(snapB.opportunities[0].stage).toBe('Qualification');
    expect(snapB.projections[0].weightedMinor).toBe(1_600_000); // $16,000 unchanged

    // Canonical evidence integrity verified
    const evd = restarted.getRunEvidence(approver, started.run.runId);
    expect(evd.chainIntegrityVerified).toBe(true);
    expect(evd.sources[0].sourceId).toBe('note-A7');
  });

  it('R05: timeout after provider accepted task reconciles remote ID with zero duplicate tasks', () => {
    const { cp, authFor } = setup();
    const seller = authFor('tenant-a', 'user-seller-a', 'seller@tenant-a.test', 'sid-s');
    const approver = authFor('tenant-a', 'user-approver-a', 'approver@tenant-a.test', 'sid-a');
    const started = cp.startStalledDealRun(seller, { resourceId: 'DEAL-101', idempotencyKey: 'idem-timeout' });

    const res = cp.submitApprovalDecision(
      approver,
      started.approval.approvalId,
      { decision: 'APPROVE', proposalHash: started.approval.proposalHash },
      { timeoutAfterTaskAccept: true }
    );
    expect(res.run.status).toBe('COMPLETED');
    expect(cp.getTenantSnapshot('tenant-a').crmTasks.length).toBe(1);
    const evd = cp.getRunEvidence(approver, started.run.runId);
    expect(evd.entries.some((e) => e.action === 'TASK_RECONCILED')).toBe(true);
  });

  it('R06: task succeeds but stage update fails -> PARTIAL_FAILURE with forecast unchanged', () => {
    const { cp, authFor } = setup();
    const seller = authFor('tenant-a', 'user-seller-a', 'seller@tenant-a.test', 'sid-s');
    const approver = authFor('tenant-a', 'user-approver-a', 'approver@tenant-a.test', 'sid-a');
    const started = cp.startStalledDealRun(seller, { resourceId: 'DEAL-101', idempotencyKey: 'idem-partial' });

    const res = cp.submitApprovalDecision(
      approver,
      started.approval.approvalId,
      { decision: 'APPROVE', proposalHash: started.approval.proposalHash },
      { failStageUpdate: true }
    );
    expect(res.run.status).toBe('PARTIAL_FAILURE');
    expect(cp.getTenantSnapshot('tenant-a').crmTasks.length).toBe(1);
    expect(cp.getTenantSnapshot('tenant-a').opportunities[0].stage).toBe('Proposal');
    expect(cp.getTenantSnapshot('tenant-a').projections[0].weightedMinor).toBe(4_000_000);
  });

  it('R07: stale record update (v17 -> v18) rejects approval with zero writes', () => {
    const { cp, authFor } = setup();
    const seller = authFor('tenant-a', 'user-seller-a', 'seller@tenant-a.test', 'sid-s');
    const approver = authFor('tenant-a', 'user-approver-a', 'approver@tenant-a.test', 'sid-a');
    const started = cp.startStalledDealRun(seller, { resourceId: 'DEAL-101', idempotencyKey: 'idem-stale' });

    cp.externalUpdateOpportunity('tenant-a', 'DEAL-101', 'Value Prop');

    expect(() =>
      cp.submitApprovalDecision(approver, started.approval.approvalId, {
        decision: 'APPROVE',
        proposalHash: started.approval.proposalHash,
      })
    ).toThrow(/v17 to v18/);
    expect(cp.getTenantSnapshot('tenant-a').crmTasks.length).toBe(0);
    expect(cp.getTenantSnapshot('tenant-a').projections[0].weightedMinor).toBe(4_000_000);
  });

  it('R08: rejection and expiry produce zero CRM writes and no forecast change', () => {
    const { cp, authFor, advanceMs } = setup();
    const seller = authFor('tenant-a', 'user-seller-a', 'seller@tenant-a.test', 'sid-s');
    const approver = authFor('tenant-a', 'user-approver-a', 'approver@tenant-a.test', 'sid-a');

    const rRej = cp.startStalledDealRun(seller, { resourceId: 'DEAL-101', idempotencyKey: 'idem-reject' });
    const rejected = cp.submitApprovalDecision(approver, rRej.approval.approvalId, {
      decision: 'REJECT',
      proposalHash: rRej.approval.proposalHash,
      reason: 'Missing security bundle',
    });
    expect(rejected.run.status).toBe('REJECTED');

    const rExp = cp.startStalledDealRun(seller, {
      resourceId: 'DEAL-101',
      idempotencyKey: 'idem-expire',
      approvalTtlMs: 1000,
    });
    advanceMs(5000);
    expect(() =>
      cp.submitApprovalDecision(approver, rExp.approval.approvalId, {
        decision: 'APPROVE',
        proposalHash: rExp.approval.proposalHash,
      })
    ).toThrow(/expired/i);

    expect(cp.getTenantSnapshot('tenant-a').crmTasks.length).toBe(0);
    expect(cp.getTenantSnapshot('tenant-a').projections[0].weightedMinor).toBe(4_000_000);
  });

  it('R09 + R10 + R12: revoked reviewer, changed policy, cross-tenant isolation, and revoked source permission', () => {
    const { cp, authFor } = setup();
    const seller = authFor('tenant-a', 'user-seller-a', 'seller@tenant-a.test', 'sid-s');
    const approverA = authFor('tenant-a', 'user-approver-a', 'approver@tenant-a.test', 'sid-a');
    const approverB = authFor('tenant-b', 'user-approver-b', 'approver@tenant-b.test', 'sid-b');

    const started = cp.startStalledDealRun(seller, { resourceId: 'DEAL-101', idempotencyKey: 'idem-sec' });

    // R10: Tenant B cannot view or approve Tenant A's run
    expect(() => cp.getRunView(approverB, started.run.runId)).toThrow(/not found/i);
    expect(() =>
      cp.submitApprovalDecision(approverB, started.approval.approvalId, {
        decision: 'APPROVE',
        proposalHash: started.approval.proposalHash,
      })
    ).toThrow(/not found/i);

    // R12: Revoking source A7 immediately strips excerpt from evidence view
    cp.revokeSource('tenant-a', 'note-A7');
    const evdAfterRevoke = cp.getRunEvidence(approverA, started.run.runId);
    expect(evdAfterRevoke.sources.length).toBe(0);

    // R09: Policy bump halts execution
    cp.bumpPolicyVersion('policy-v2.0');
    expect(() =>
      cp.submitApprovalDecision(approverA, started.approval.approvalId, {
        decision: 'APPROVE',
        proposalHash: started.approval.proposalHash,
      })
    ).toThrow(/Policy changed/i);

    // Revoked session fails OIDC verification
    cp.revokeSession('sid-a');
    expect(() => authFor('tenant-a', 'user-approver-a', 'approver@tenant-a.test', 'sid-a')).toThrow(AuthError);
  });

  it('R11: ordered event stream supports Last-Event-ID resume cursor without gaps or duplicates', () => {
    const { cp, authFor } = setup();
    const seller = authFor('tenant-a', 'user-seller-a', 'seller@tenant-a.test', 'sid-s');
    const approver = authFor('tenant-a', 'user-approver-a', 'approver@tenant-a.test', 'sid-a');

    const started = cp.startStalledDealRun(seller, { resourceId: 'DEAL-101', idempotencyKey: 'idem-sse' });
    const stream1 = cp.readEventStream(approver, started.run.runId);
    expect(stream1.events.length).toBe(1);
    const cursor = stream1.events[0].seq;

    cp.submitApprovalDecision(approver, started.approval.approvalId, {
      decision: 'APPROVE',
      proposalHash: started.approval.proposalHash,
    });

    const stream2 = cp.readEventStream(approver, started.run.runId, cursor);
    expect(stream2.resyncRequired).toBe(false);
    expect(stream2.events.every((e) => e.seq > cursor)).toBe(true);
    expect(stream2.events.some((e) => e.eventType === 'RUN_COMPLETED')).toBe(true);
  });

  it('R05b + R08b: unreconcilable task timeout escalates to MANUAL_REVIEW; CANCEL produces zero writes', () => {
    const { cp, authFor } = setup();
    const seller = authFor('tenant-a', 'user-seller-a', 'seller@tenant-a.test', 'sid-s');
    const approver = authFor('tenant-a', 'user-approver-a', 'approver@tenant-a.test', 'sid-a');

    const rCancel = cp.startStalledDealRun(seller, { resourceId: 'DEAL-101', idempotencyKey: 'idem-cancel' });
    const cancelled = cp.submitApprovalDecision(approver, rCancel.approval.approvalId, {
      decision: 'CANCEL',
      proposalHash: rCancel.approval.proposalHash,
      reason: 'Customer deferred meeting',
    });
    expect(cancelled.run.status).toBe('CANCELLED');
    expect(cancelled.receipts.length).toBe(0);

    const rManual = cp.startStalledDealRun(seller, { resourceId: 'DEAL-101', idempotencyKey: 'idem-manual' });
    const escalated = cp.submitApprovalDecision(
      approver,
      rManual.approval.approvalId,
      { decision: 'APPROVE', proposalHash: rManual.approval.proposalHash },
      { unreconcilableTaskTimeout: true }
    );
    expect(escalated.run.status).toBe('MANUAL_REVIEW');
    expect(escalated.receipts[0].status).toBe('AMBIGUOUS');
    expect(cp.getTenantSnapshot('tenant-a').crmTasks.length).toBe(0);
    expect(cp.getTenantSnapshot('tenant-a').opportunities[0].stage).toBe('Proposal');
    expect(cp.getTenantSnapshot('tenant-a').projections[0].weightedMinor).toBe(4_000_000);
    const evd = cp.getRunEvidence(approver, rManual.run.runId);
    expect(evd.entries.some((e) => e.action === 'TASK_EFFECT_AMBIGUOUS')).toBe(true);
  });

  it('allows requester self-CANCEL and rejects mutated proposalHash replay on already-decided approval', () => {
    const { cp, authFor } = setup();
    const seller = authFor('tenant-a', 'user-seller-a', 'seller@tenant-a.test', 'sid-s');
    const approver = authFor('tenant-a', 'user-approver-a', 'approver@tenant-a.test', 'sid-a');

    const started = cp.startStalledDealRun(seller, { resourceId: 'DEAL-101', idempotencyKey: 'idem-self-cancel' });
    const cancelled = cp.submitApprovalDecision(seller, started.approval.approvalId, {
      decision: 'CANCEL',
      proposalHash: started.approval.proposalHash,
      reason: 'Withdrawing draft',
    });
    expect(cancelled.run.status).toBe('CANCELLED');

    const run2 = cp.startStalledDealRun(seller, { resourceId: 'DEAL-101', idempotencyKey: 'idem-hash-replay' });
    cp.submitApprovalDecision(approver, run2.approval.approvalId, {
      decision: 'APPROVE',
      proposalHash: run2.approval.proposalHash,
    });
    expect(() =>
      cp.submitApprovalDecision(approver, run2.approval.approvalId, {
        decision: 'APPROVE',
        proposalHash: 'f'.repeat(64),
      })
    ).toThrow(/Proposal has changed/i);
  });
});
