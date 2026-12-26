/**
 * ShiVi X100+ AI SDK — Model Router & Single Multi-Provider Gateway
 * Enforces privacy/region restrictions on fallbacks, tenant/provider kill switches,
 * and fail-closed unavailable states when no compliant model qualifies.
 */

import { ModelCostTracker } from './cost.js';
import { KillSwitchController } from '../governance/kill-switch.js';

export type TaskComplexity = 'SIMPLE' | 'MEDIUM' | 'COMPLEX';

export interface RouteRequest {
  tenantId: string;
  agentId: string;
  taskComplexity: TaskComplexity;
  maxLatencyMs?: number;
  privacyRestricted?: boolean;
  allowedRegions?: string[];
  requiredRegion?: string;
}

export interface ModelRouteDecision {
  primaryModel: string;
  fallbackModel: string | null;
  estimatedCostPer1k: number;
  reason: string;
}

const MODEL_PROVIDER: Record<string, string> = {
  'gemini-1.5-pro': 'google',
  'gemini-1.5-flash': 'google',
  'claude-3-5-sonnet': 'anthropic',
  'gpt-4o': 'openai',
  'ollama-llama3': 'local',
};

export class ModelUnavailableError extends Error {
  public readonly code = 'MODEL_UNAVAILABLE';
  constructor(message: string) {
    super(message);
    this.name = 'ModelUnavailableError';
  }
}

export class ModelRouter {
  private static disabledTenants = new Set<string>();
  private static disabledProviders = new Set<string>();

  public static setTenantKillSwitch(tenantId: string, disabled: boolean): void {
    if (disabled) this.disabledTenants.add(tenantId);
    else this.disabledTenants.delete(tenantId);
  }

  public static setProviderKillSwitch(provider: string, disabled: boolean): void {
    if (disabled) this.disabledProviders.add(provider);
    else this.disabledProviders.delete(provider);
  }

  public static resetKillSwitches(): void {
    this.disabledTenants.clear();
    this.disabledProviders.clear();
  }

  private static isModelAllowed(model: string, request: RouteRequest): boolean {
    if (this.disabledTenants.has(request.tenantId)) return false;
    if (KillSwitchController.isActive(request.tenantId, 'GLOBAL', 'GLOBAL')) return false;
    if (KillSwitchController.getSafeMode(request.tenantId) === 'LOCKDOWN') return false;
    if (KillSwitchController.isActive(request.tenantId, 'MODEL', model)) return false;
    const provider = MODEL_PROVIDER[model] ?? 'unknown';
    if (this.disabledProviders.has(provider)) return false;
    if (request.privacyRestricted && provider !== 'local') return false;
    return true;
  }

  /**
   * Select optimal model respecting tenant kill switch, provider kill switch,
   * privacy restrictions (never fall back from local private to external cloud),
   * and region constraints.
   */
  public static selectRoute(request: RouteRequest): ModelRouteDecision {
    if (this.disabledTenants.has(request.tenantId)) {
      throw new ModelUnavailableError(`AI gateway disabled for tenant '${request.tenantId}' by kill switch.`);
    }
    if (KillSwitchController.isActive(request.tenantId, 'GLOBAL', 'GLOBAL')) {
      throw new ModelUnavailableError(`GLOBAL kill switch is active for tenant '${request.tenantId}'.`);
    }
    if (KillSwitchController.getSafeMode(request.tenantId) === 'LOCKDOWN') {
      throw new ModelUnavailableError(`Tenant '${request.tenantId}' safe mode is LOCKDOWN.`);
    }

    if (request.requiredRegion && request.allowedRegions && !request.allowedRegions.includes(request.requiredRegion)) {
      throw new ModelUnavailableError(
        `Region '${request.requiredRegion}' is not permitted for tenant '${request.tenantId}'.`
      );
    }

    // 1. Privacy Restricted workloads MUST stay local — never fall back to external cloud
    if (request.privacyRestricted) {
      if (!this.isModelAllowed('ollama-llama3', request)) {
        throw new ModelUnavailableError('No privacy-compliant local model is available.');
      }
      return {
        primaryModel: 'ollama-llama3',
        fallbackModel: null,
        estimatedCostPer1k: 0,
        reason: 'Privacy-restricted workload pinned to local Ollama instance (no cloud fallback).',
      };
    }

    const candidates: Array<{ model: string; reason: string }> =
      request.taskComplexity === 'SIMPLE'
        ? [
            { model: 'gemini-1.5-flash', reason: 'Simple task routed to low-latency, cost-efficient Flash model.' },
            { model: 'gpt-4o', reason: 'Fallback to GPT-4o because primary provider is unavailable.' },
          ]
        : request.taskComplexity === 'MEDIUM'
          ? [
              { model: 'claude-3-5-sonnet', reason: 'Medium complexity task routed to Sonnet with Gemini 1.5 Pro fallback.' },
              { model: 'gemini-1.5-pro', reason: 'Fallback to Gemini 1.5 Pro because primary provider is unavailable.' },
            ]
          : [
              { model: 'gemini-1.5-pro', reason: 'Complex reasoning task routed to high-capability Gemini 1.5 Pro model.' },
              { model: 'gpt-4o', reason: 'Fallback to GPT-4o because primary provider is unavailable.' },
            ];

    const eligible = candidates.filter((c) => this.isModelAllowed(c.model, request));
    if (eligible.length === 0) {
      throw new ModelUnavailableError(
        `No eligible model available for tenant '${request.tenantId}' and complexity '${request.taskComplexity}'.`
      );
    }

    const primary = eligible[0];
    const fallback = eligible.length > 1 ? eligible[1].model : null;

    return {
      primaryModel: primary.model,
      fallbackModel: fallback,
      estimatedCostPer1k: ModelCostTracker.calculateCost(primary.model, 1000, 0),
      reason: primary.reason,
    };
  }

  /**
   * Execute model request with compliant fallback support (never invokes disabled/null fallback).
   */
  public static async executeWithFallback<T>(
    route: ModelRouteDecision,
    primaryAction: (model: string) => Promise<T>,
    fallbackAction?: (model: string) => Promise<T>
  ): Promise<{ result: T; modelUsed: string; isFallback: boolean }> {
    try {
      const result = await primaryAction(route.primaryModel);
      return { result, modelUsed: route.primaryModel, isFallback: false };
    } catch (primaryErr) {
      if (fallbackAction && route.fallbackModel) {
        const result = await fallbackAction(route.fallbackModel);
        return { result, modelUsed: route.fallbackModel, isFallback: true };
      }
      throw primaryErr;
    }
  }
}
