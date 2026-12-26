import { describe, expect, it, beforeEach } from 'vitest';
import { KillSwitchController, ModelCostTracker, ModelRouter, ModelUnavailableError } from '../index.js';

describe('AI Gateway Single Boundary — Kill Switch, Privacy Fallback & Budget Reservation', () => {
  beforeEach(() => {
    ModelRouter.resetKillSwitches();
    KillSwitchController.resetStore();
    ModelCostTracker.resetLedger();
  });

  it('never falls back from privacy-restricted local model to external cloud', () => {
    const route = ModelRouter.selectRoute({
      tenantId: 't1',
      agentId: 'a1',
      taskComplexity: 'COMPLEX',
      privacyRestricted: true,
    });
    expect(route.primaryModel).toBe('ollama-llama3');
    expect(route.fallbackModel).toBeNull();
  });

  it('blocks tenant kill switch and provider kill switch with compliant fallback', () => {
    ModelRouter.setProviderKillSwitch('google', true);
    const route = ModelRouter.selectRoute({
      tenantId: 't1',
      agentId: 'a1',
      taskComplexity: 'COMPLEX',
    });
    expect(route.primaryModel).toBe('gpt-4o');
    expect(route.fallbackModel).toBeNull();

    ModelRouter.setTenantKillSwitch('t1', true);
    expect(() =>
      ModelRouter.selectRoute({ tenantId: 't1', agentId: 'a1', taskComplexity: 'SIMPLE' })
    ).toThrow(ModelUnavailableError);
  });

  it('enforces region allowlists and pre-dispatch budget reservation', () => {
    expect(() =>
      ModelRouter.selectRoute({
        tenantId: 't1',
        agentId: 'a1',
        taskComplexity: 'SIMPLE',
        requiredRegion: 'eu-west-1',
        allowedRegions: ['us-east-1'],
      })
    ).toThrow(ModelUnavailableError);

    ModelCostTracker.setTenantBudget('t1', 0.01);
    ModelCostTracker.reserveBudget('res-1', 't1', 0.008);
    expect(() => ModelCostTracker.reserveBudget('res-1', 't1', 0.001)).toThrow(/already active/i);
    expect(() => ModelCostTracker.reserveBudget('res-bad', 't1', -0.01)).toThrow(/invalid estimatedUSD/i);
    expect(() => ModelCostTracker.reserveBudget('res-nan', 't1', Number.NaN)).toThrow(/invalid estimatedUSD/i);
    expect(() => ModelCostTracker.reserveBudget('res-2', 't1', 0.005)).toThrow(/reservation rejected/i);
    ModelCostTracker.releaseReservation('res-1');
    ModelCostTracker.reserveBudget('res-2', 't1', 0.005);
    expect(ModelCostTracker.getTenantReservedSpend('t1')).toBeCloseTo(0.005, 6);
  });

  it('honors KillSwitchController MODEL, GLOBAL, and LOCKDOWN controls at routing time', () => {
    KillSwitchController.activate('t1', 'MODEL', 'gemini-1.5-pro', 'Model incident', 'ops');
    const fallbackRoute = ModelRouter.selectRoute({
      tenantId: 't1',
      agentId: 'a1',
      taskComplexity: 'COMPLEX',
    });
    expect(fallbackRoute.primaryModel).toBe('gpt-4o');
    expect(fallbackRoute.fallbackModel).toBeNull();

    KillSwitchController.activate('t1', 'GLOBAL', 'GLOBAL', 'Emergency stop', 'sec');
    expect(() =>
      ModelRouter.selectRoute({ tenantId: 't1', agentId: 'a1', taskComplexity: 'SIMPLE' })
    ).toThrow(ModelUnavailableError);

    KillSwitchController.resetStore();
    KillSwitchController.setSafeMode('t1', 'LOCKDOWN', 'Breach containment', 'ciso');
    expect(() =>
      ModelRouter.selectRoute({ tenantId: 't1', agentId: 'a1', taskComplexity: 'SIMPLE' })
    ).toThrow(ModelUnavailableError);
  });
});
