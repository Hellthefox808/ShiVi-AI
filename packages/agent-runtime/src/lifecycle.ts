/**
 * ShiVi X100+ Agent Runtime — Agent Lifecycle State Machine
 * Standard: SAD v2.0 §15, TDA v1.1 §42, FTL-KER-006
 */

export type AgentState =
  | 'DRAFT'
  | 'EVALUATING'
  | 'SECURITY_REVIEW'
  | 'STAGING'
  | 'CANARY'
  | 'ACTIVE'
  | 'DEGRADED'
  | 'QUARANTINED'
  | 'REVOKED'
  | 'RETIRED';

/**
 * Explicit mapping between internal lifecycle states and external UI/README labels.
 * Resolves the ACTIVE vs PRODUCTION terminology mismatch.
 */
export const EXTERNAL_STAGE_LABELS: Record<AgentState, string> = {
  DRAFT: 'DRAFT',
  EVALUATING: 'EVALUATING',
  SECURITY_REVIEW: 'SECURITY_REVIEW',
  STAGING: 'STAGING',
  CANARY: 'CANARY',
  ACTIVE: 'PRODUCTION',
  DEGRADED: 'DEGRADED',
  QUARANTINED: 'QUARANTINED',
  REVOKED: 'REVOKED',
  RETIRED: 'RETIRED',
};

export interface TransitionEvidence {
  evidenceId: string;
  actorId: string;
  agentVersion: string;
  reason?: string;
}

export interface AgentManifest {
  agentId: string;
  agentVersion: string;
  tenantId: string;
  name: string;
  description: string;
  maxTrajectorySteps: number;
  allowedTools: string[];
  maxRiskLevel: 'T0' | 'T1' | 'T2' | 'T3' | 'T4' | 'T5';
  state: AgentState;
  quarantineReason?: string;
  lastTransitionEvidence?: TransitionEvidence;
  createdAt: number;
  updatedAt: number;
}

const PROMOTION_STATES_REQUIRING_EVIDENCE = new Set<AgentState>([
  'SECURITY_REVIEW',
  'STAGING',
  'CANARY',
  'ACTIVE',
]);

export class AgentLifecycleManager {
  private static agentRegistry = new Map<string, AgentManifest>();

  /**
   * Register new agent strictly in DRAFT state
   */
  public static registerAgent(
    agentId: string,
    agentVersion: string,
    tenantId: string,
    name: string,
    description: string,
    allowedTools: string[],
    maxRiskLevel: 'T0' | 'T1' | 'T2' | 'T3' | 'T4' | 'T5'
  ): AgentManifest {
    const key = `${tenantId}:${agentId}:${agentVersion}`;
    const now = Date.now();

    const manifest: AgentManifest = {
      agentId,
      agentVersion,
      tenantId,
      name,
      description,
      maxTrajectorySteps: 10,
      allowedTools,
      maxRiskLevel,
      state: 'DRAFT',
      createdAt: now,
      updatedAt: now,
    };

    this.agentRegistry.set(key, manifest);
    return manifest;
  }

  /**
   * Get registered agent manifest
   */
  public static getAgent(tenantId: string, agentId: string, agentVersion: string): AgentManifest | undefined {
    return this.agentRegistry.get(`${tenantId}:${agentId}:${agentVersion}`);
  }

  /**
   * Get external display label (e.g., ACTIVE -> PRODUCTION)
   */
  public static getExternalLabel(state: AgentState): string {
    return EXTERNAL_STAGE_LABELS[state];
  }

  /**
   * Transition agent state with strict transition and version-bound evidence validation.
   * Failed transitions never mutate existing agent state.
   */
  public static transitionState(
    tenantId: string,
    agentId: string,
    agentVersion: string,
    targetState: AgentState,
    reasonOrEvidence?: string | TransitionEvidence
  ): AgentManifest {
    const agent = this.getAgent(tenantId, agentId, agentVersion);
    if (!agent) {
      throw new Error(`Agent '${agentId}' (${agentVersion}) not found for tenant '${tenantId}'`);
    }

    const reason = typeof reasonOrEvidence === 'string' ? reasonOrEvidence : reasonOrEvidence?.reason;
    const evidence = typeof reasonOrEvidence === 'object' ? reasonOrEvidence : undefined;

    // Emergency containment is always allowed from non-retired states
    if (targetState === 'QUARANTINED') {
      if (agent.state === 'RETIRED') {
        throw new Error(`Invalid lifecycle transition for agent '${agentId}': ${agent.state} -> ${targetState}`);
      }
      agent.state = 'QUARANTINED';
      agent.quarantineReason = reason ?? 'Safety policy breach trigger.';
      if (evidence) agent.lastTransitionEvidence = evidence;
      agent.updatedAt = Date.now();
      return agent;
    }

    const validTransitions: Record<AgentState, AgentState[]> = {
      DRAFT: ['EVALUATING', 'RETIRED'],
      EVALUATING: ['SECURITY_REVIEW', 'DRAFT', 'RETIRED'],
      SECURITY_REVIEW: ['STAGING', 'DRAFT', 'RETIRED'],
      STAGING: ['CANARY', 'RETIRED'],
      CANARY: ['ACTIVE', 'DEGRADED', 'RETIRED'],
      ACTIVE: ['DEGRADED', 'QUARANTINED', 'REVOKED', 'RETIRED'],
      DEGRADED: ['ACTIVE', 'QUARANTINED', 'REVOKED', 'RETIRED'],
      QUARANTINED: ['SECURITY_REVIEW', 'REVOKED', 'RETIRED'],
      REVOKED: ['RETIRED'],
      RETIRED: [],
    };

    const allowed = validTransitions[agent.state] || [];
    if (!allowed.includes(targetState)) {
      throw new Error(`Invalid lifecycle transition for agent '${agentId}': ${agent.state} -> ${targetState}`);
    }

    // Strictly require version-bound evidence when promoting through gated release stages
    if (PROMOTION_STATES_REQUIRING_EVIDENCE.has(targetState)) {
      if (!evidence || !evidence.evidenceId || !evidence.actorId) {
        throw new Error(
          `Transition '${agent.state} -> ${targetState}' requires version-bound TransitionEvidence (evidenceId, actorId, agentVersion).`
        );
      }
      if (evidence.agentVersion !== agent.agentVersion) {
        throw new Error(
          `Evidence version mismatch for '${agentId}': expected '${agent.agentVersion}', received '${evidence.agentVersion}'.`
        );
      }
    }

    agent.state = targetState;
    if (evidence) {
      agent.lastTransitionEvidence = evidence;
    }
    agent.updatedAt = Date.now();
    return agent;
  }
}
