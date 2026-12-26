/**
 * ShiVi X100+ Agent Runtime — Canary & Replay Gate Engine
 * Compares actual observed runner outputs and tool calls against golden expectations.
 * Empty datasets and unexecuted steps never promote an agent to ACTIVE.
 */

import * as crypto from 'node:crypto';
import { EvidenceLedger } from '@shivi/security';
import { AgentLifecycleManager } from './lifecycle.js';

export interface TrajectoryReplayStep {
  stepIndex: number;
  input: string;
  expectedOutput: string;
  expectedToolCalls: string[];
}

export interface ObservedReplayStep {
  output?: string;
  toolCalls?: string[];
  error?: string;
}

export type ReplayRunner = (
  step: TrajectoryReplayStep,
  context: { tenantId: string; agentId: string; agentVersion: string }
) => Promise<ObservedReplayStep> | ObservedReplayStep;

export interface CanaryReplayOptions {
  runner: ReplayRunner;
  reviewerId?: string;
  minAccuracy?: number;
}

export interface CanaryEvaluationResult {
  tenantId: string;
  agentId: string;
  agentVersion: string;
  datasetHash: string;
  totalSteps: number;
  matchedSteps: number;
  passedReplayTest: boolean;
  replayAccuracyScore: number | null; // 0.0 to 1.0, null when empty dataset
  promotedToActive: boolean;
  reason?: string;
  evidenceRecordId: string;
  evaluatedAt: number;
}

export class CanaryReplayEngine {
  /**
   * Evaluate actual agent replay outputs against a golden dataset before promoting to ACTIVE.
   */
  public static async evaluateCanaryPromotion(
    tenantId: string,
    agentId: string,
    agentVersion: string,
    goldenDataset: TrajectoryReplayStep[],
    options: CanaryReplayOptions
  ): Promise<CanaryEvaluationResult> {
    const agent = AgentLifecycleManager.getAgent(tenantId, agentId, agentVersion);
    if (!agent) {
      throw new Error(`Canary evaluation failed: Agent '${agentId}' not found for tenant '${tenantId}'.`);
    }

    if (agent.state !== 'CANARY' && agent.state !== 'STAGING') {
      throw new Error(
        `Canary evaluation rejected: Agent '${agentId}' must be in STAGING or CANARY state (current: '${agent.state}').`
      );
    }

    const datasetHash = crypto
      .createHash('sha256')
      .update(JSON.stringify(goldenDataset))
      .digest('hex');

    if (!goldenDataset || goldenDataset.length === 0) {
      const evidence = EvidenceLedger.appendEvidence(
        tenantId,
        options.reviewerId ?? `agent:${agentId}`,
        'CANARY_REPLAY_INCOMPLETE',
        agent.maxRiskLevel,
        { agentVersion, datasetHash, totalSteps: 0, passedReplayTest: false, promotedToActive: false }
      );
      return {
        tenantId,
        agentId,
        agentVersion,
        datasetHash,
        totalSteps: 0,
        matchedSteps: 0,
        passedReplayTest: false,
        replayAccuracyScore: null,
        promotedToActive: false,
        reason: 'Empty golden dataset cannot promote an agent.',
        evidenceRecordId: evidence.recordId,
        evaluatedAt: Date.now(),
      };
    }

    const minAccuracy = options.minAccuracy ?? 0.9;
    let matches = 0;

    for (const step of goldenDataset) {
      try {
        const observed = await options.runner(step, { tenantId, agentId, agentVersion });
        if (observed.error) continue;
        const outputMatch =
          typeof observed.output === 'string' && observed.output.trim() === step.expectedOutput.trim();
        const observedTools = observed.toolCalls ?? [];
        const toolsMatch =
          step.expectedToolCalls.length === observedTools.length &&
          step.expectedToolCalls.every((t) => observedTools.includes(t));
        if (outputMatch && toolsMatch) {
          matches++;
        }
      } catch {
        // Thrown step fails replay match
      }
    }

    const replayAccuracyScore = Number((matches / goldenDataset.length).toFixed(4));
    const passedReplayTest = replayAccuracyScore >= minAccuracy;

    let promotedToActive = false;
    let reason: string | undefined;

    const evidence = EvidenceLedger.appendEvidence(
      tenantId,
      options.reviewerId ?? `agent:${agentId}`,
      'CANARY_REPLAY_EVALUATION',
      agent.maxRiskLevel,
      {
        agentVersion,
        datasetHash,
        totalSteps: goldenDataset.length,
        matchedSteps: matches,
        replayAccuracyScore,
        passedReplayTest,
      }
    );

    if (!passedReplayTest) {
      reason = `Replay accuracy ${(replayAccuracyScore * 100).toFixed(1)}% below required ${(minAccuracy * 100).toFixed(1)}%.`;
    } else if (!options.reviewerId || options.reviewerId.trim().length === 0) {
      reason = 'Promotion to ACTIVE requires an authorized reviewerId.';
    } else {
      if (agent.state === 'STAGING') {
        AgentLifecycleManager.transitionState(tenantId, agentId, agentVersion, 'CANARY', {
          evidenceId: evidence.recordId,
          actorId: options.reviewerId,
          agentVersion,
        });
      }
      AgentLifecycleManager.transitionState(tenantId, agentId, agentVersion, 'ACTIVE', {
        evidenceId: evidence.recordId,
        actorId: options.reviewerId,
        agentVersion,
      });
      promotedToActive = true;
    }

    return {
      tenantId,
      agentId,
      agentVersion,
      datasetHash,
      totalSteps: goldenDataset.length,
      matchedSteps: matches,
      passedReplayTest,
      replayAccuracyScore,
      promotedToActive,
      reason,
      evidenceRecordId: evidence.recordId,
      evaluatedAt: Date.now(),
    };
  }
}
