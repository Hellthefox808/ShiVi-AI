/**
 * ShiVi Canonical Action Matrix — Reconciles policy effects with T0–T5 capabilities.
 * Rule: Highest applicable restriction wins. Unknown mappings ALWAYS fail closed (DENY).
 */

import { RiskLevel } from './capability.js';

export type MatrixEffect = 'ALLOW' | 'DENY' | 'REQUIRE_APPROVAL' | 'REDACT' | 'ESCALATE';
export type Classification = 'PUBLIC' | 'INTERNAL' | 'CONFIDENTIAL' | 'RESTRICTED';

export interface ActionRule {
  action: string;
  resourceType: string;
  riskLevel: RiskLevel;
  defaultEffect: MatrixEffect;
  allowedRoles: string[];
  requiresIndependentApprover: boolean;
  maxClassification: Classification;
}

const CLASSIFICATION_RANK: Record<Classification, number> = {
  PUBLIC: 0,
  INTERNAL: 1,
  CONFIDENTIAL: 2,
  RESTRICTED: 3,
};

const EFFECT_SEVERITY: Record<MatrixEffect, number> = {
  ALLOW: 0,
  REDACT: 1,
  REQUIRE_APPROVAL: 2,
  ESCALATE: 3,
  DENY: 4,
};

export const CANONICAL_ACTION_MATRIX: readonly ActionRule[] = [
  {
    action: 'READ_OPPORTUNITY',
    resourceType: 'OPPORTUNITY',
    riskLevel: 'T0',
    defaultEffect: 'ALLOW',
    allowedRoles: ['SELLER', 'APPROVER', 'REVOPS', 'ADMIN', 'AUDITOR'],
    requiresIndependentApprover: false,
    maxClassification: 'CONFIDENTIAL',
  },
  {
    action: 'READ_EVIDENCE',
    resourceType: 'EVIDENCE',
    riskLevel: 'T0',
    defaultEffect: 'ALLOW',
    allowedRoles: ['SELLER', 'APPROVER', 'REVOPS', 'ADMIN', 'AUDITOR'],
    requiresIndependentApprover: false,
    maxClassification: 'CONFIDENTIAL',
  },
  {
    action: 'PROPOSE_DEAL_RECOVERY',
    resourceType: 'OPPORTUNITY',
    riskLevel: 'T1',
    defaultEffect: 'ALLOW',
    allowedRoles: ['SELLER', 'REVOPS', 'ADMIN'],
    requiresIndependentApprover: false,
    maxClassification: 'CONFIDENTIAL',
  },
  {
    action: 'CREATE_CRM_TASK',
    resourceType: 'CRM_TASK',
    riskLevel: 'T3',
    defaultEffect: 'REQUIRE_APPROVAL',
    allowedRoles: ['SELLER', 'APPROVER', 'REVOPS', 'ADMIN'],
    requiresIndependentApprover: true,
    maxClassification: 'CONFIDENTIAL',
  },
  {
    action: 'UPDATE_CRM_STAGE',
    resourceType: 'OPPORTUNITY',
    riskLevel: 'T3',
    defaultEffect: 'REQUIRE_APPROVAL',
    allowedRoles: ['SELLER', 'APPROVER', 'REVOPS', 'ADMIN'],
    requiresIndependentApprover: true,
    maxClassification: 'CONFIDENTIAL',
  },
  {
    action: 'MERGE_CRM_CONTACTS',
    resourceType: 'CRM_CONTACT',
    riskLevel: 'T3',
    defaultEffect: 'REQUIRE_APPROVAL',
    allowedRoles: ['REVOPS', 'ADMIN'],
    requiresIndependentApprover: true,
    maxClassification: 'CONFIDENTIAL',
  },
  {
    action: 'DECIDE_APPROVAL',
    resourceType: 'APPROVAL',
    riskLevel: 'T3',
    defaultEffect: 'ALLOW',
    allowedRoles: ['APPROVER', 'ADMIN'],
    requiresIndependentApprover: true,
    maxClassification: 'CONFIDENTIAL',
  },
  {
    action: 'SEND_OUTBOUND_EMAIL',
    resourceType: 'EMAIL',
    riskLevel: 'T4',
    defaultEffect: 'REQUIRE_APPROVAL',
    allowedRoles: ['SELLER', 'APPROVER', 'ADMIN'],
    requiresIndependentApprover: true,
    maxClassification: 'INTERNAL',
  },
  {
    action: 'BULK_DELETE_CRM',
    resourceType: 'CRM_CONTACT',
    riskLevel: 'T5',
    defaultEffect: 'DENY',
    allowedRoles: ['ADMIN'],
    requiresIndependentApprover: true,
    maxClassification: 'RESTRICTED',
  },
];

export interface ActionEvaluationInput {
  action: string;
  resourceType: string;
  actorRoles: string[];
  actorClassificationCeiling: Classification;
  resourceClassification: Classification;
  actorRegion: string;
  resourceRegion: string;
  environment: 'development' | 'staging' | 'production';
  policyOverrideEffect?: MatrixEffect;
}

export interface ActionEvaluationOutput {
  effect: MatrixEffect;
  riskLevel: RiskLevel | null;
  requiresIndependentApprover: boolean;
  reason: string;
}

function strictestEffect(a: MatrixEffect, b: MatrixEffect): MatrixEffect {
  return EFFECT_SEVERITY[a] >= EFFECT_SEVERITY[b] ? a : b;
}

export function evaluateActionMatrix(input: ActionEvaluationInput): ActionEvaluationOutput {
  const rule = CANONICAL_ACTION_MATRIX.find(
    (r) => r.action === input.action && r.resourceType === input.resourceType
  );

  // Fail closed on any unknown mapping
  if (!rule) {
    return {
      effect: 'DENY',
      riskLevel: null,
      requiresIndependentApprover: true,
      reason: `Unknown action mapping '${input.action}' on '${input.resourceType}'.`,
    };
  }

  // Region boundary check
  if (input.actorRegion !== input.resourceRegion) {
    return {
      effect: 'DENY',
      riskLevel: rule.riskLevel,
      requiresIndependentApprover: rule.requiresIndependentApprover,
      reason: `Region mismatch: actor '${input.actorRegion}' cannot access '${input.resourceRegion}'.`,
    };
  }

  // Role check
  const hasRole = input.actorRoles.some((r) => rule.allowedRoles.includes(r));
  if (!hasRole) {
    return {
      effect: 'DENY',
      riskLevel: rule.riskLevel,
      requiresIndependentApprover: rule.requiresIndependentApprover,
      reason: `Role(s) [${input.actorRoles.join(', ')}] not permitted for '${input.action}'.`,
    };
  }

  // Classification ceiling check (highest restriction wins)
  const actorRank = CLASSIFICATION_RANK[input.actorClassificationCeiling];
  const resourceRank = CLASSIFICATION_RANK[input.resourceClassification];
  const ruleRank = CLASSIFICATION_RANK[rule.maxClassification];
  if (resourceRank > actorRank || resourceRank > ruleRank) {
    return {
      effect: 'DENY',
      riskLevel: rule.riskLevel,
      requiresIndependentApprover: rule.requiresIndependentApprover,
      reason: `Classification '${input.resourceClassification}' exceeds allowed ceiling.`,
    };
  }

  let effective = rule.defaultEffect;
  if (input.policyOverrideEffect) {
    effective = strictestEffect(effective, input.policyOverrideEffect);
  }

  return {
    effect: effective,
    riskLevel: rule.riskLevel,
    requiresIndependentApprover: rule.requiresIndependentApprover,
    reason: `Matched canonical matrix rule ${rule.action}:${rule.resourceType} (${rule.riskLevel}).`,
  };
}
