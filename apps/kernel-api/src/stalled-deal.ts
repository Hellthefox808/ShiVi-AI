/**
 * ShiVi Phase 2 — Durable Stalled-Deal Control Plane & Isolated CRM Sandbox Adapter
 *
 * Implements the full DEAL-101 recovery journey (R01–R14, R16) with:
 * - Server-derived OIDC principal/tenant authority (no implicit tenant creation)
 * - Canonical action matrix + separation of duties (seller != approver)
 * - Idempotency keys + SHA-256 request body fingerprinting (409 on conflict)
 * - Single-use approval bound to (proposalHash, targetVersion, policyVersion, expiresAt)
 * - Transactional outbox + inbox deduplication + atomic disk-backed restart persistence
 * - Distinct CRM effects (CREATE_TASK, UPDATE_STAGE) with timeout reconciliation & partial failure
 * - Canonical sorted-key SHA-256 append-only evidence chain verified on read
 * - Resumable ordered event stream with bounded buffer & snapshot fallback
 *
 * Storage note: Uses atomic file persistence matching `packages/database/migrations/0001_enterprise_core.sql`
 * as the local isolated adapter. Live PostgreSQL/pgvector + Redis execution requires running Docker Compose.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  evaluateActionMatrix,
  MembershipRecord,
  VerifiedPrincipal,
} from '@shivi/kernel';
import { canonicalJsonStringify } from '@shivi/security';

export type DurableRunStatus =
  | 'PENDING'
  | 'WAITING_APPROVAL'
  | 'EXECUTING'
  | 'RECONCILING'
  | 'COMPLETED'
  | 'REJECTED'
  | 'CANCELLED'
  | 'EXPIRED'
  | 'PARTIAL_FAILURE'
  | 'MANUAL_REVIEW'
  | 'FAILED';

export interface OpportunityRecord {
  tenantId: string;
  externalId: string;
  name: string;
  currency: 'USD';
  amountMinor: number; // exact minor units ($100,000 = 10_000_000)
  stage: string;
  probabilityBps: number; // 40% = 4000 bps, 75% = 7500 bps
  daysUnchanged: number;
  version: number;
  bookedMinor: number;
  region: string;
  classification: 'PUBLIC' | 'INTERNAL' | 'CONFIDENTIAL' | 'RESTRICTED';
}

export interface EvidenceSourceRecord {
  tenantId: string;
  sourceId: string;
  sourceVersion: string;
  opportunityId?: string;
  classification: 'PUBLIC' | 'INTERNAL' | 'CONFIDENTIAL' | 'RESTRICTED';
  allowedRoles: string[];
  excerpt: string;
  contentHash: string;
  revoked: boolean;
}

export interface ProposedDiff {
  taskTitle: string;
  taskOwnerRole: string;
  fromStage: string;
  toStage: string;
  fromProbabilityBps: number;
  toProbabilityBps: number;
  expectedWeightedDeltaMinor: number;
}

export interface ApprovalRecord {
  approvalId: string;
  tenantId: string;
  runId: string;
  targetResource: string;
  targetVersion: number;
  proposedDiff: ProposedDiff;
  proposalHash: string;
  sourceRefs: Array<{ sourceId: string; sourceVersion: string; contentHash: string }>;
  policyVersion: string;
  expiresAt: number;
  decision: 'APPROVE' | 'REJECT' | 'CANCEL' | null;
  decidedBy: string | null;
  decidedAt: number | null;
  decisionReason: string | null;
}

export interface EffectReceipt {
  tenantId: string;
  runId: string;
  effectType: 'CREATE_TASK' | 'UPDATE_STAGE';
  providerIdempotencyKey: string;
  remoteId: string | null;
  status: 'PENDING' | 'SUCCEEDED' | 'AMBIGUOUS' | 'FAILED';
  verifiedAt: number | null;
  error?: string;
}

export interface OutboxEvent {
  seq: number;
  eventId: string;
  tenantId: string;
  runId: string;
  eventType: string;
  payload: Record<string, unknown>;
  delivered: boolean;
  attempts: number;
  createdAt: number;
}

export interface DurableEvidenceEntry {
  seq: number;
  recordId: string;
  tenantId: string;
  runId: string;
  actorId: string;
  action: string;
  riskLevel: 'T0' | 'T1' | 'T2' | 'T3' | 'T4' | 'T5';
  policyResult: string;
  payload: Record<string, unknown>;
  previousHash: string;
  hash: string;
  createdAt: number;
}

export interface DurableWorkflowRun {
  runId: string;
  tenantId: string;
  workflowId: 'wf_stalled_deal_recovery';
  resourceId: string;
  requestedBy: string;
  idempotencyKey: string;
  requestFingerprint: string;
  status: DurableRunStatus;
  stateVersion: number;
  policyVersion: string;
  approvalId: string;
  createdAt: number;
  updatedAt: number;
  error?: string;
}

export interface CrmTask {
  remoteId: string;
  tenantId: string;
  opportunityId: string;
  title: string;
  providerIdempotencyKey: string;
  createdAt: number;
}

export interface CrmFaultInjection {
  timeoutAfterTaskAccept?: boolean;
  failStageUpdate?: boolean;
  unreconcilableTaskTimeout?: boolean;
}

interface PersistedState {
  policyVersion: string;
  memberships: MembershipRecord[];
  revokedSessions: string[];
  opportunities: OpportunityRecord[];
  sources: EvidenceSourceRecord[];
  runs: DurableWorkflowRun[];
  approvals: ApprovalRecord[];
  receipts: EffectReceipt[];
  outbox: OutboxEvent[];
  inboxKeys: string[];
  evidence: DurableEvidenceEntry[];
  crmTasks: CrmTask[];
  projections: Array<{
    tenantId: string;
    externalId: string;
    weightedMinor: number;
    bookedMinor: number;
    version: number;
  }>;
  eventSeqByTenant: Record<string, number>;
  evidenceSeqByTenant: Record<string, number>;
}

const GENESIS_HASH = '0'.repeat(64);
const MAX_STREAM_BUFFER = 50;
const CLASSIFICATION_RANK: Record<'PUBLIC' | 'INTERNAL' | 'CONFIDENTIAL' | 'RESTRICTED', number> = {
  PUBLIC: 0,
  INTERNAL: 1,
  CONFIDENTIAL: 2,
  RESTRICTED: 3,
};

export class ControlPlaneError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function sha256(input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function computeWeightedMinor(amountMinor: number, probabilityBps: number): number {
  return Math.round((amountMinor * probabilityBps) / 10000);
}

export function seedDefaultState(): PersistedState {
  const noteA7Text = 'Meeting note A7: Procurement review pending security package from VP Infra Sarah Chen.';
  const noteB2Text = 'Note B2: Product fit discovery scheduled for next week.';
  const oppA: OpportunityRecord = {
    tenantId: 'tenant-a',
    externalId: 'DEAL-101',
    name: 'Acme Enterprise Expansion',
    currency: 'USD',
    amountMinor: 10_000_000, // $100,000.00
    stage: 'Proposal',
    probabilityBps: 4000, // 40%
    daysUnchanged: 34,
    version: 17,
    bookedMinor: 0,
    region: 'us-east-1',
    classification: 'CONFIDENTIAL',
  };
  const oppB: OpportunityRecord = {
    tenantId: 'tenant-b',
    externalId: 'DEAL-101',
    name: 'Beta Corp Evaluation',
    currency: 'USD',
    amountMinor: 8_000_000, // $80,000.00
    stage: 'Qualification',
    probabilityBps: 2000, // 20%
    daysUnchanged: 7,
    version: 4,
    bookedMinor: 0,
    region: 'us-east-1',
    classification: 'CONFIDENTIAL',
  };
  return {
    policyVersion: 'policy-v1.0',
    memberships: [
      { tenantId: 'tenant-a', principalId: 'user-seller-a', email: 'seller@tenant-a.test', roles: ['SELLER'], classificationCeiling: 'CONFIDENTIAL', region: 'us-east-1', active: true },
      { tenantId: 'tenant-a', principalId: 'user-approver-a', email: 'approver@tenant-a.test', roles: ['APPROVER'], classificationCeiling: 'CONFIDENTIAL', region: 'us-east-1', active: true },
      { tenantId: 'tenant-a', principalId: 'user-auditor-a', email: 'auditor@tenant-a.test', roles: ['AUDITOR'], classificationCeiling: 'CONFIDENTIAL', region: 'us-east-1', active: true },
      { tenantId: 'tenant-b', principalId: 'user-approver-b', email: 'approver@tenant-b.test', roles: ['APPROVER'], classificationCeiling: 'CONFIDENTIAL', region: 'us-east-1', active: true },
    ],
    revokedSessions: [],
    opportunities: [oppA, oppB],
    sources: [
      {
        tenantId: 'tenant-a',
        sourceId: 'note-A7',
        sourceVersion: 'v17',
        opportunityId: 'DEAL-101',
        classification: 'CONFIDENTIAL',
        allowedRoles: ['SELLER', 'APPROVER', 'AUDITOR'],
        excerpt: noteA7Text,
        contentHash: sha256(noteA7Text),
        revoked: false,
      },
      {
        tenantId: 'tenant-b',
        sourceId: 'note-B2',
        sourceVersion: 'v4',
        opportunityId: 'DEAL-101',
        classification: 'CONFIDENTIAL',
        allowedRoles: ['SELLER', 'APPROVER', 'AUDITOR'],
        excerpt: noteB2Text,
        contentHash: sha256(noteB2Text),
        revoked: false,
      },
    ],
    runs: [],
    approvals: [],
    receipts: [],
    outbox: [],
    inboxKeys: [],
    evidence: [],
    crmTasks: [],
    projections: [
      { tenantId: 'tenant-a', externalId: 'DEAL-101', weightedMinor: computeWeightedMinor(oppA.amountMinor, oppA.probabilityBps), bookedMinor: 0, version: 1 },
      { tenantId: 'tenant-b', externalId: 'DEAL-101', weightedMinor: computeWeightedMinor(oppB.amountMinor, oppB.probabilityBps), bookedMinor: 0, version: 1 },
    ],
    eventSeqByTenant: {},
    evidenceSeqByTenant: {},
  };
}

export class StalledDealControlPlane {
  private state: PersistedState;
  private readonly persistPath?: string;
  private readonly environment: 'development' | 'staging' | 'production';
  private nowFn: () => number;

  constructor(options?: { persistPath?: string; nowFn?: () => number; environment?: 'development' | 'staging' | 'production' }) {
    this.persistPath = options?.persistPath;
    this.nowFn = options?.nowFn ?? (() => Date.now());
    const envName = process.env.NODE_ENV;
    this.environment =
      options?.environment ??
      (envName === 'production' || envName === 'staging' ? envName : 'development');
    if (this.persistPath && fs.existsSync(this.persistPath)) {
      this.state = JSON.parse(fs.readFileSync(this.persistPath, 'utf8')) as PersistedState;
    } else {
      this.state = seedDefaultState();
      this.persist();
    }
  }

  public setClock(nowFn: () => number): void {
    this.nowFn = nowFn;
  }

  private persist(): void {
    if (!this.persistPath) return;
    const dir = path.dirname(this.persistPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmp = `${this.persistPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeFileSync(fd, JSON.stringify(this.state, null, 2), 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, this.persistPath);
  }

  public lookupMembership(tenantId: string, principalId: string): MembershipRecord | undefined {
    return this.state.memberships.find((m) => m.tenantId === tenantId && m.principalId === principalId);
  }

  public revokeMembership(tenantId: string, principalId: string): void {
    const m = this.lookupMembership(tenantId, principalId);
    if (m) {
      m.active = false;
      this.persist();
    }
  }

  public revokeSession(sessionId: string): void {
    if (!this.state.revokedSessions.includes(sessionId)) {
      this.state.revokedSessions.push(sessionId);
      this.persist();
    }
  }

  public isSessionRevoked(sessionId: string): boolean {
    return this.state.revokedSessions.includes(sessionId);
  }

  public revokeSource(tenantId: string, sourceId: string): void {
    const s = this.state.sources.find((x) => x.tenantId === tenantId && x.sourceId === sourceId);
    if (s) {
      s.revoked = true;
      this.persist();
    }
  }

  public bumpPolicyVersion(version: string): void {
    this.state.policyVersion = version;
    this.persist();
  }

  /** Simulate an independent concurrent CRM update (for stale-version test R07). */
  public externalUpdateOpportunity(tenantId: string, externalId: string, stage: string): OpportunityRecord {
    const opp = this.state.opportunities.find((o) => o.tenantId === tenantId && o.externalId === externalId);
    if (!opp) throw new ControlPlaneError(404, 'OPPORTUNITY_NOT_FOUND', 'Opportunity not found.');
    opp.stage = stage;
    opp.version += 1;
    this.persist();
    return { ...opp };
  }

  private emitEvent(tenantId: string, runId: string, eventType: string, payload: Record<string, unknown>): OutboxEvent {
    const nextSeq = (this.state.eventSeqByTenant[tenantId] ?? 0) + 1;
    this.state.eventSeqByTenant[tenantId] = nextSeq;
    const evt: OutboxEvent = {
      seq: nextSeq,
      eventId: `evt_${tenantId}_${nextSeq}`,
      tenantId,
      runId,
      eventType,
      payload,
      delivered: false,
      attempts: 0,
      createdAt: this.nowFn(),
    };
    this.state.outbox.push(evt);
    return evt;
  }

  private appendEvidence(
    tenantId: string,
    runId: string,
    actorId: string,
    action: string,
    riskLevel: 'T0' | 'T1' | 'T2' | 'T3' | 'T4' | 'T5',
    policyResult: string,
    payload: Record<string, unknown>
  ): DurableEvidenceEntry {
    const prevSeq = this.state.evidenceSeqByTenant[tenantId] ?? 0;
    const nextSeq = prevSeq + 1;
    this.state.evidenceSeqByTenant[tenantId] = nextSeq;
    const prev = this.state.evidence.find((e) => e.tenantId === tenantId && e.seq === prevSeq);
    const previousHash = prev ? prev.hash : GENESIS_HASH;
    const recordId = `evd_${crypto.randomUUID()}`;
    const createdAt = this.nowFn();
    const hash = sha256(
      `${nextSeq}|${recordId}|${tenantId}|${runId}|${actorId}|${action}|${riskLevel}|${policyResult}|${canonicalJsonStringify(payload)}|${createdAt}|${previousHash}`
    );
    const entry: DurableEvidenceEntry = {
      seq: nextSeq,
      recordId,
      tenantId,
      runId,
      actorId,
      action,
      riskLevel,
      policyResult,
      payload,
      previousHash,
      hash,
      createdAt,
    };
    this.state.evidence.push(entry);
    return entry;
  }

  public verifyTenantEvidenceChain(tenantId: string): boolean {
    const records = this.state.evidence
      .filter((e) => e.tenantId === tenantId)
      .sort((a, b) => a.seq - b.seq);
    for (let i = 0; i < records.length; i++) {
      const r = records[i];
      const expectedPrev = i === 0 ? GENESIS_HASH : records[i - 1].hash;
      if (r.previousHash !== expectedPrev) return false;
      const expectedHash = sha256(
        `${r.seq}|${r.recordId}|${r.tenantId}|${r.runId}|${r.actorId}|${r.action}|${r.riskLevel}|${r.policyResult}|${canonicalJsonStringify(r.payload)}|${r.createdAt}|${r.previousHash}`
      );
      if (r.hash !== expectedHash) return false;
    }
    return true;
  }

  /**
   * Start a stalled-deal recovery run (idempotent command).
   * Returns 202-style acceptance payload; pauses in WAITING_APPROVAL with zero CRM writes.
   */
  public startStalledDealRun(
    principal: VerifiedPrincipal,
    input: { resourceId: string; idempotencyKey: string; proposedStage?: string; proposedProbabilityBps?: number; approvalTtlMs?: number }
  ): { accepted: true; replayed: boolean; run: DurableWorkflowRun; approval: ApprovalRecord; statusUrl: string } {
    const opp = this.state.opportunities.find(
      (o) => o.tenantId === principal.tenantId && o.externalId === input.resourceId
    );
    if (!opp) {
      throw new ControlPlaneError(404, 'OPPORTUNITY_NOT_FOUND', `Opportunity '${input.resourceId}' not found.`);
    }

    const decision = evaluateActionMatrix({
      action: 'PROPOSE_DEAL_RECOVERY',
      resourceType: 'OPPORTUNITY',
      actorRoles: principal.roles,
      actorClassificationCeiling: principal.classificationCeiling,
      resourceClassification: opp.classification,
      actorRegion: principal.region,
      resourceRegion: opp.region,
      environment: this.environment,
    });
    if (decision.effect === 'DENY') {
      throw new ControlPlaneError(403, 'FORBIDDEN', decision.reason);
    }

    const targetStage = input.proposedStage ?? 'Negotiation';
    const targetBps = input.proposedProbabilityBps ?? 7500;
    const fingerprint = sha256(
      canonicalJsonStringify({
        workflowId: 'wf_stalled_deal_recovery',
        resourceId: input.resourceId,
        targetStage,
        targetBps,
      })
    );

    const existing = this.state.runs.find(
      (r) =>
        r.tenantId === principal.tenantId &&
        r.workflowId === 'wf_stalled_deal_recovery' &&
        r.idempotencyKey === input.idempotencyKey
    );
    if (existing) {
      if (existing.requestFingerprint !== fingerprint) {
        throw new ControlPlaneError(
          409,
          'IDEMPOTENCY_CONFLICT',
          'Idempotency key was already used with a different request payload.'
        );
      }
      const approval = this.state.approvals.find((a) => a.approvalId === existing.approvalId)!;
      return {
        accepted: true,
        replayed: true,
        run: { ...existing },
        approval: { ...approval },
        statusUrl: `/api/v1/runs/${existing.runId}`,
      };
    }

    const sources = this.state.sources.filter(
      (s) =>
        s.tenantId === principal.tenantId &&
        !s.revoked &&
        (!s.opportunityId || s.opportunityId === opp.externalId) &&
        CLASSIFICATION_RANK[s.classification] <= CLASSIFICATION_RANK[principal.classificationCeiling] &&
        s.allowedRoles.some((r) => principal.roles.includes(r))
    );
    const beforeWeighted = computeWeightedMinor(opp.amountMinor, opp.probabilityBps);
    const afterWeighted = computeWeightedMinor(opp.amountMinor, targetBps);
    const proposedDiff: ProposedDiff = {
      taskTitle: `Executive briefing for ${opp.name} (${opp.externalId})`,
      taskOwnerRole: 'CRO',
      fromStage: opp.stage,
      toStage: targetStage,
      fromProbabilityBps: opp.probabilityBps,
      toProbabilityBps: targetBps,
      expectedWeightedDeltaMinor: afterWeighted - beforeWeighted,
    };

    const runId = `run_${crypto.randomUUID()}`;
    const approvalId = `apr_${crypto.randomUUID()}`;
    const now = this.nowFn();
    const sourceRefs = sources.map((s) => ({
      sourceId: s.sourceId,
      sourceVersion: s.sourceVersion,
      contentHash: s.contentHash,
    }));
    const proposalHash = sha256(
      canonicalJsonStringify({
        targetResource: opp.externalId,
        targetVersion: opp.version,
        proposedDiff,
        sourceRefs,
        policyVersion: this.state.policyVersion,
      })
    );

    const run: DurableWorkflowRun = {
      runId,
      tenantId: principal.tenantId,
      workflowId: 'wf_stalled_deal_recovery',
      resourceId: opp.externalId,
      requestedBy: principal.principalId,
      idempotencyKey: input.idempotencyKey,
      requestFingerprint: fingerprint,
      status: 'WAITING_APPROVAL',
      stateVersion: 1,
      policyVersion: this.state.policyVersion,
      approvalId,
      createdAt: now,
      updatedAt: now,
    };

    const approval: ApprovalRecord = {
      approvalId,
      tenantId: principal.tenantId,
      runId,
      targetResource: opp.externalId,
      targetVersion: opp.version,
      proposedDiff,
      proposalHash,
      sourceRefs,
      policyVersion: this.state.policyVersion,
      expiresAt: now + (input.approvalTtlMs ?? 3_600_000),
      decision: null,
      decidedBy: null,
      decidedAt: null,
      decisionReason: null,
    };

    this.state.runs.push(run);
    this.state.approvals.push(approval);
    this.emitEvent(principal.tenantId, runId, 'RUN_WAITING_APPROVAL', {
      runId,
      approvalId,
      targetVersion: opp.version,
    });
    this.appendEvidence(principal.tenantId, runId, principal.principalId, 'RUN_CREATED', 'T1', 'REQUIRE_APPROVAL', {
      resourceId: opp.externalId,
      targetVersion: opp.version,
      proposalHash,
    });
    this.persist();

    return {
      accepted: true,
      replayed: false,
      run: { ...run },
      approval: { ...approval },
      statusUrl: `/api/v1/runs/${runId}`,
    };
  }

  /**
   * Single-use approval decision bound to exact proposal, target version, policy version, and independent reviewer.
   * Rejection, cancellation, expiry, stale record, and revoked access produce ZERO CRM writes.
   */
  public submitApprovalDecision(
    principal: VerifiedPrincipal,
    approvalId: string,
    input: { decision: 'APPROVE' | 'REJECT' | 'CANCEL'; proposalHash: string; reason?: string },
    faults?: CrmFaultInjection
  ): { run: DurableWorkflowRun; approval: ApprovalRecord; receipts: EffectReceipt[] } {
    const approval = this.state.approvals.find(
      (a) => a.approvalId === approvalId && a.tenantId === principal.tenantId
    );
    if (!approval) {
      throw new ControlPlaneError(404, 'APPROVAL_NOT_FOUND', 'Approval not found.');
    }
    const run = this.state.runs.find((r) => r.runId === approval.runId && r.tenantId === principal.tenantId)!;
    const opp = this.state.opportunities.find(
      (o) => o.tenantId === principal.tenantId && o.externalId === approval.targetResource
    )!;

    // Sellers may CANCEL their own pending proposal (matches getRunView allowedActions);
    // APPROVE/REJECT remain strictly restricted to independent APPROVER/ADMIN roles.
    const isSelfCancel = input.decision === 'CANCEL' && principal.principalId === run.requestedBy;
    if (!isSelfCancel) {
      const authz = evaluateActionMatrix({
        action: 'DECIDE_APPROVAL',
        resourceType: 'APPROVAL',
        actorRoles: principal.roles,
        actorClassificationCeiling: principal.classificationCeiling,
        resourceClassification: opp.classification,
        actorRegion: principal.region,
        resourceRegion: opp.region,
        environment: this.environment,
      });
      if (authz.effect === 'DENY') {
        throw new ControlPlaneError(403, 'FORBIDDEN', authz.reason);
      }
    }

    // Separation of duties: seller cannot self-approve
    if (input.decision === 'APPROVE' && principal.principalId === run.requestedBy) {
      throw new ControlPlaneError(403, 'SELF_APPROVAL_DENIED', 'Requester cannot approve their own proposal.');
    }

    // Always validate proposalHash before replaying an already-decided approval
    if (approval.proposalHash !== input.proposalHash) {
      throw new ControlPlaneError(409, 'PROPOSAL_HASH_MISMATCH', 'Proposal has changed; approval invalidated.');
    }

    // Identical retry on an already-decided approval returns the existing decision & receipts (idempotent)
    if (approval.decision !== null) {
      if (approval.decision === input.decision && approval.decidedBy === principal.principalId) {
        return {
          run: { ...run },
          approval: { ...approval },
          receipts: this.state.receipts.filter((rc) => rc.runId === run.runId),
        };
      }
      throw new ControlPlaneError(409, 'APPROVAL_ALREADY_DECIDED', `Approval already decided as '${approval.decision}'.`);
    }

    const now = this.nowFn();
    if (now >= approval.expiresAt) {
      run.status = 'EXPIRED';
      run.stateVersion += 1;
      run.updatedAt = now;
      this.emitEvent(principal.tenantId, run.runId, 'RUN_EXPIRED', { runId: run.runId });
      this.appendEvidence(principal.tenantId, run.runId, principal.principalId, 'APPROVAL_EXPIRED', 'T3', 'DENY', { approvalId });
      this.persist();
      throw new ControlPlaneError(409, 'APPROVAL_EXPIRED', 'Approval window has expired.');
    }

    if (input.decision === 'REJECT' || input.decision === 'CANCEL') {
      approval.decision = input.decision;
      approval.decidedBy = principal.principalId;
      approval.decidedAt = now;
      approval.decisionReason = input.reason ?? null;
      run.status = input.decision === 'REJECT' ? 'REJECTED' : 'CANCELLED';
      run.stateVersion += 1;
      run.updatedAt = now;
      this.emitEvent(principal.tenantId, run.runId, `RUN_${run.status}`, { runId: run.runId });
      this.appendEvidence(principal.tenantId, run.runId, principal.principalId, `APPROVAL_${input.decision}`, 'T3', 'DENY', {
        approvalId,
        reason: input.reason ?? null,
      });
      this.persist();
      return { run: { ...run }, approval: { ...approval }, receipts: [] };
    }

    // Recheck policy version & record version immediately before any side effect
    if (approval.policyVersion !== this.state.policyVersion) {
      run.status = 'WAITING_APPROVAL';
      run.error = `Policy changed from '${approval.policyVersion}' to '${this.state.policyVersion}'.`;
      this.appendEvidence(principal.tenantId, run.runId, principal.principalId, 'POLICY_CHANGED_STOP', 'T3', 'DENY', {
        approvalPolicyVersion: approval.policyVersion,
        currentPolicyVersion: this.state.policyVersion,
      });
      this.persist();
      throw new ControlPlaneError(409, 'POLICY_CHANGED', run.error);
    }

    if (opp.version !== approval.targetVersion) {
      this.appendEvidence(principal.tenantId, run.runId, principal.principalId, 'STALE_VERSION_REJECTED', 'T3', 'DENY', {
        expectedVersion: approval.targetVersion,
        currentVersion: opp.version,
      });
      this.persist();
      throw new ControlPlaneError(
        409,
        'STALE_TARGET_VERSION',
        `Opportunity '${opp.externalId}' changed from v${approval.targetVersion} to v${opp.version}.`
      );
    }

    approval.decision = 'APPROVE';
    approval.decidedBy = principal.principalId;
    approval.decidedAt = now;
    approval.decisionReason = input.reason ?? null;
    run.status = 'EXECUTING';
    run.stateVersion += 1;
    run.updatedAt = now;

    this.appendEvidence(principal.tenantId, run.runId, principal.principalId, 'APPROVAL_GRANTED', 'T3', 'ALLOW', {
      approvalId,
      proposalHash: approval.proposalHash,
      targetVersion: opp.version,
    });
    this.emitEvent(principal.tenantId, run.runId, 'EXECUTION_STARTED', { runId: run.runId, approvalId });
    this.persist();

    // Execute two distinct CRM effects with provider idempotency & reconciliation
    this.executeDistinctEffects(run, approval, opp, principal.principalId, faults);

    return {
      run: { ...run },
      approval: { ...approval },
      receipts: this.state.receipts.filter((rc) => rc.runId === run.runId),
    };
  }

  private executeDistinctEffects(
    run: DurableWorkflowRun,
    approval: ApprovalRecord,
    opp: OpportunityRecord,
    actorId: string,
    faults?: CrmFaultInjection
  ): void {
    const taskKey = `${run.tenantId}:${run.runId}:CREATE_TASK`;
    let taskReceipt = this.state.receipts.find((r) => r.providerIdempotencyKey === taskKey);
    if (!taskReceipt) {
      taskReceipt = {
        tenantId: run.tenantId,
        runId: run.runId,
        effectType: 'CREATE_TASK',
        providerIdempotencyKey: taskKey,
        remoteId: null,
        status: 'PENDING',
        verifiedAt: null,
      };
      this.state.receipts.push(taskReceipt);
    }

    if (taskReceipt.status !== 'SUCCEEDED') {
      if (faults?.unreconcilableTaskTimeout) {
        taskReceipt.status = 'AMBIGUOUS';
        taskReceipt.error = 'Provider timed out; reconciliation read-back unavailable.';
        run.status = 'MANUAL_REVIEW';
        run.error = taskReceipt.error;
        run.stateVersion += 1;
        run.updatedAt = this.nowFn();
        this.emitEvent(run.tenantId, run.runId, 'RUN_MANUAL_REVIEW', { runId: run.runId });
        this.appendEvidence(run.tenantId, run.runId, actorId, 'TASK_EFFECT_AMBIGUOUS', 'T3', 'ESCALATE', { taskKey });
        this.persist();
        return;
      }

      // Check existing remote task first (simulates idempotent CRM adapter)
      let remoteTask = this.state.crmTasks.find(
        (t) => t.tenantId === run.tenantId && t.providerIdempotencyKey === taskKey
      );
      if (!remoteTask) {
        remoteTask = {
          remoteId: `task_${crypto.randomUUID()}`,
          tenantId: run.tenantId,
          opportunityId: opp.externalId,
          title: approval.proposedDiff.taskTitle,
          providerIdempotencyKey: taskKey,
          createdAt: this.nowFn(),
        };
        this.state.crmTasks.push(remoteTask);
      }

      if (faults?.timeoutAfterTaskAccept) {
        // Simulate timeout after provider persisted the task; reconcile via read-back without creating a duplicate
        run.status = 'RECONCILING';
        this.emitEvent(run.tenantId, run.runId, 'TASK_TIMEOUT_RECONCILING', { runId: run.runId, taskKey });
        const reconciled = this.state.crmTasks.find(
          (t) => t.tenantId === run.tenantId && t.providerIdempotencyKey === taskKey
        );
        if (!reconciled) {
          taskReceipt.status = 'AMBIGUOUS';
          run.status = 'MANUAL_REVIEW';
          this.persist();
          return;
        }
        taskReceipt.remoteId = reconciled.remoteId;
        taskReceipt.status = 'SUCCEEDED';
        taskReceipt.verifiedAt = this.nowFn();
        this.appendEvidence(run.tenantId, run.runId, actorId, 'TASK_RECONCILED', 'T3', 'ALLOW', {
          remoteId: reconciled.remoteId,
          taskKey,
        });
      } else {
        taskReceipt.remoteId = remoteTask.remoteId;
        taskReceipt.status = 'SUCCEEDED';
        taskReceipt.verifiedAt = this.nowFn();
        this.appendEvidence(run.tenantId, run.runId, actorId, 'TASK_CREATED', 'T3', 'ALLOW', {
          remoteId: remoteTask.remoteId,
          taskKey,
        });
      }
    }

    // Effect 2: Stage change + weighted projection update (only after task succeeded)
    const stageKey = `${run.tenantId}:${run.runId}:UPDATE_STAGE`;
    let stageReceipt = this.state.receipts.find((r) => r.providerIdempotencyKey === stageKey);
    if (!stageReceipt) {
      stageReceipt = {
        tenantId: run.tenantId,
        runId: run.runId,
        effectType: 'UPDATE_STAGE',
        providerIdempotencyKey: stageKey,
        remoteId: null,
        status: 'PENDING',
        verifiedAt: null,
      };
      this.state.receipts.push(stageReceipt);
    }

    if (faults?.failStageUpdate) {
      stageReceipt.status = 'FAILED';
      stageReceipt.error = 'CRM stage update rejected (503). Forecast projection unchanged.';
      run.status = 'PARTIAL_FAILURE';
      run.error = stageReceipt.error;
      run.stateVersion += 1;
      run.updatedAt = this.nowFn();
      this.emitEvent(run.tenantId, run.runId, 'RUN_PARTIAL_FAILURE', { runId: run.runId, taskRemoteId: taskReceipt.remoteId });
      this.appendEvidence(run.tenantId, run.runId, actorId, 'STAGE_UPDATE_FAILED', 'T3', 'ESCALATE', {
        taskSucceeded: true,
        stageKey,
        error: stageReceipt.error,
      });
      this.persist();
      return;
    }

    if (stageReceipt.status !== 'SUCCEEDED') {
      opp.stage = approval.proposedDiff.toStage;
      opp.probabilityBps = approval.proposedDiff.toProbabilityBps;
      opp.daysUnchanged = 0;
      opp.version += 1;

      const proj = this.state.projections.find(
        (p) => p.tenantId === run.tenantId && p.externalId === opp.externalId
      )!;
      proj.weightedMinor = computeWeightedMinor(opp.amountMinor, opp.probabilityBps);
      proj.bookedMinor = opp.bookedMinor; // Booked revenue strictly unchanged
      proj.version += 1;

      stageReceipt.remoteId = `${opp.externalId}@v${opp.version}`;
      stageReceipt.status = 'SUCCEEDED';
      stageReceipt.verifiedAt = this.nowFn();
      this.appendEvidence(run.tenantId, run.runId, actorId, 'STAGE_UPDATED', 'T3', 'ALLOW', {
        remoteId: stageReceipt.remoteId,
        weightedMinor: proj.weightedMinor,
        bookedMinor: proj.bookedMinor,
      });
    }

    run.status = 'COMPLETED';
    run.stateVersion += 1;
    run.updatedAt = this.nowFn();
    this.emitEvent(run.tenantId, run.runId, 'RUN_COMPLETED', {
      runId: run.runId,
      taskRemoteId: taskReceipt.remoteId,
      stageRemoteId: stageReceipt.remoteId,
    });
    this.persist();
  }

  /**
   * Transactional outbox drain with inbox deduplication (simulates worker restart recovery R16).
   */
  public drainOutbox(consumerName: string): { processed: number; deduplicated: number } {
    let processed = 0;
    let deduplicated = 0;
    for (const evt of this.state.outbox) {
      if (evt.delivered) continue;
      const inboxKey = `${evt.tenantId}:${consumerName}:${evt.eventId}`;
      evt.attempts += 1;
      if (this.state.inboxKeys.includes(inboxKey)) {
        evt.delivered = true;
        deduplicated++;
        continue;
      }
      this.state.inboxKeys.push(inboxKey);
      evt.delivered = true;
      processed++;
    }
    this.persist();
    return { processed, deduplicated };
  }

  public getRunView(principal: VerifiedPrincipal, runId: string) {
    const run = this.state.runs.find((r) => r.runId === runId && r.tenantId === principal.tenantId);
    if (!run) throw new ControlPlaneError(404, 'RUN_NOT_FOUND', 'Run not found.');
    const approval = this.state.approvals.find((a) => a.approvalId === run.approvalId)!;
    const receipts = this.state.receipts.filter((rc) => rc.runId === run.runId);
    const projection = this.state.projections.find(
      (p) => p.tenantId === principal.tenantId && p.externalId === run.resourceId
    );
    const allowedActions: string[] = [];
    if (run.status === 'WAITING_APPROVAL') {
      if (principal.roles.includes('APPROVER') && principal.principalId !== run.requestedBy) {
        allowedActions.push('APPROVE', 'REJECT');
      }
      if (principal.principalId === run.requestedBy || principal.roles.includes('ADMIN')) {
        allowedActions.push('CANCEL');
      }
    }
    return { run: { ...run }, approval: { ...approval }, receipts, projection, allowedActions };
  }

  public getRunEvidence(principal: VerifiedPrincipal, runId: string) {
    const run = this.state.runs.find((r) => r.runId === runId && r.tenantId === principal.tenantId);
    if (!run) throw new ControlPlaneError(404, 'RUN_NOT_FOUND', 'Run not found.');
    const approval = this.state.approvals.find((a) => a.approvalId === run.approvalId)!;
    const accessibleSources = approval.sourceRefs
      .map((ref) =>
        this.state.sources.find((s) => s.tenantId === principal.tenantId && s.sourceId === ref.sourceId)
      )
      .filter(
        (s): s is EvidenceSourceRecord =>
          Boolean(s) &&
          !s!.revoked &&
          CLASSIFICATION_RANK[s!.classification] <= CLASSIFICATION_RANK[principal.classificationCeiling] &&
          s!.allowedRoles.some((r) => principal.roles.includes(r))
      );

    return {
      runId,
      policyVersion: run.policyVersion,
      chainIntegrityVerified: this.verifyTenantEvidenceChain(principal.tenantId),
      entries: this.state.evidence.filter((e) => e.tenantId === principal.tenantId && e.runId === runId),
      sources: accessibleSources.map((s) => ({
        sourceId: s.sourceId,
        sourceVersion: s.sourceVersion,
        excerpt: s.excerpt,
        contentHash: s.contentHash,
      })),
    };
  }

  /** Ordered resumable event fetch (`Last-Event-ID` cursor with bounded buffer & snapshot fallback R11). */
  public readEventStream(
    principal: VerifiedPrincipal,
    runId: string,
    lastEventSeq?: number
  ): { resyncRequired: boolean; events: OutboxEvent[]; snapshot?: ReturnType<StalledDealControlPlane['getRunView']> } {
    const run = this.state.runs.find((r) => r.runId === runId && r.tenantId === principal.tenantId);
    if (!run) throw new ControlPlaneError(404, 'RUN_NOT_FOUND', 'Run not found.');

    const allEvents = this.state.outbox
      .filter((e) => e.tenantId === principal.tenantId && e.runId === runId)
      .sort((a, b) => a.seq - b.seq);
    const bounded = allEvents.slice(-MAX_STREAM_BUFFER);
    const oldestSeq = bounded.length > 0 ? bounded[0].seq : 0;

    if (lastEventSeq !== undefined && bounded.length > 0 && lastEventSeq < oldestSeq - 1) {
      return {
        resyncRequired: true,
        events: bounded,
        snapshot: this.getRunView(principal, runId),
      };
    }

    const filtered = lastEventSeq !== undefined ? bounded.filter((e) => e.seq > lastEventSeq) : bounded;
    return { resyncRequired: false, events: filtered };
  }

  public getTenantSnapshot(tenantId: string) {
    return {
      opportunities: this.state.opportunities.filter((o) => o.tenantId === tenantId),
      projections: this.state.projections.filter((p) => p.tenantId === tenantId),
      crmTasks: this.state.crmTasks.filter((t) => t.tenantId === tenantId),
    };
  }
}
