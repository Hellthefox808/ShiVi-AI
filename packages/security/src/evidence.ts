/**
 * ShiVi X100+ Security — Cryptographic Evidence Ledger
 * Canonical sorted-key JSON encoding ensures deterministic SHA-256 hash chaining.
 * Note: In-process array retained for unit compatibility; durable PostgreSQL storage
 * lives in `packages/database/migrations/0001_enterprise_core.sql` (`evidence_ledger`).
 */

import * as crypto from 'node:crypto';

export interface EvidenceRecord {
  recordId: string;
  tenantId: string;
  principalId: string;
  action: string;
  riskLevel: 'T0' | 'T1' | 'T2' | 'T3' | 'T4' | 'T5';
  payload: Record<string, unknown>;
  timestamp: number;
  previousHash: string;
  hash: string;
}

/**
 * Deterministic canonical JSON encoder (sorted object keys recursively).
 */
export function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonStringify(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJsonStringify(v)}`).join(',')}}`;
}

export class EvidenceLedger {
  private static ledger: EvidenceRecord[] = [];
  private static GENESIS_HASH = '0000000000000000000000000000000000000000000000000000000000000000';

  /**
   * Calculate SHA-256 hash using canonical sorted-key payload encoding
   */
  public static calculateHash(
    recordId: string,
    tenantId: string,
    principalId: string,
    action: string,
    riskLevel: string,
    payload: Record<string, unknown>,
    timestamp: number,
    previousHash: string
  ): string {
    const dataToHash = `${recordId}|${tenantId}|${principalId}|${action}|${riskLevel}|${canonicalJsonStringify(payload)}|${timestamp}|${previousHash}`;
    return crypto.createHash('sha256').update(dataToHash).digest('hex');
  }

  /**
   * Record a tamper-evident audit entry in the evidence ledger
   */
  public static appendEvidence(
    tenantId: string,
    principalId: string,
    action: string,
    riskLevel: 'T0' | 'T1' | 'T2' | 'T3' | 'T4' | 'T5',
    payload: Record<string, unknown>
  ): EvidenceRecord {
    const previousRecord = this.ledger[this.ledger.length - 1];
    const previousHash = previousRecord ? previousRecord.hash : this.GENESIS_HASH;

    const recordId = `evd_${crypto.randomUUID()}`;
    const timestamp = Date.now();

    const hash = this.calculateHash(
      recordId,
      tenantId,
      principalId,
      action,
      riskLevel,
      payload,
      timestamp,
      previousHash
    );

    const record: EvidenceRecord = {
      recordId,
      tenantId,
      principalId,
      action,
      riskLevel,
      payload,
      timestamp,
      previousHash,
      hash,
    };

    this.ledger.push(record);
    return record;
  }

  /**
   * Verify integrity of the entire evidence ledger chain
   */
  public static verifyChainIntegrity(): boolean {
    for (let i = 0; i < this.ledger.length; i++) {
      const current = this.ledger[i];
      const previous = i > 0 ? this.ledger[i - 1] : undefined;

      const expectedPrevHash = previous ? previous.hash : this.GENESIS_HASH;
      if (current.previousHash !== expectedPrevHash) {
        return false;
      }

      const recalculatedHash = this.calculateHash(
        current.recordId,
        current.tenantId,
        current.principalId,
        current.action,
        current.riskLevel,
        current.payload,
        current.timestamp,
        current.previousHash
      );

      if (current.hash !== recalculatedHash) {
        return false;
      }
    }
    return true;
  }

  /**
   * Get all evidence records for a tenant
   */
  public static getTenantEvidence(tenantId: string): EvidenceRecord[] {
    return this.ledger.filter((r) => r.tenantId === tenantId);
  }
}
