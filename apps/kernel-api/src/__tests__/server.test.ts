import { describe, it, expect, beforeAll, vi } from 'vitest';

const kvStore = new Map<string, string>();
const channelSubs = new Map<string, Set<(msg: string) => void>>();

vi.mock('@shivi/database', () => ({
  PostgresPoolAdapter: {
    isConnected: true,
    connect: async () => true,
    insertVector: async () => {},
    searchVectors: async () => [],
  },
  RedisClientAdapter: {
    isConnected: true,
    connect: async () => true,
    set: async (tenantId: string, key: string, value: string) => {
      kvStore.set(`tenant:${tenantId}:${key}`, value);
    },
    get: async (tenantId: string, key: string) => {
      return kvStore.get(`tenant:${tenantId}:${key}`) ?? null;
    },
    publish: async (channel: string, message: string) => {
      const subs = channelSubs.get(channel);
      if (!subs) return 0;
      for (const fn of subs) fn(message);
      return subs.size;
    },
    subscribe: async (channel: string, fn: (msg: string) => void) => {
      let subs = channelSubs.get(channel);
      if (!subs) {
        subs = new Set();
        channelSubs.set(channel, subs);
      }
      subs.add(fn);
    },
    unsubscribe: async (channel: string, fn: (msg: string) => void) => {
      const subs = channelSubs.get(channel);
      if (!subs) return;
      subs.delete(fn);
      if (subs.size === 0) channelSubs.delete(channel);
    },
    disconnect: async () => {
      channelSubs.clear();
    },
  },
}));

import { buildServer } from '../server.js';
import { FastifyInstance } from 'fastify';

describe('ShiVi Kernel REST API Server Integration Suite', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = buildServer();
    await app.ready();
  });

  it('should return 200 HEALTHY on GET /health', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/health',
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe('HEALTHY');
  });

  it('should register tenant context via POST /api/v1/tenants', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/tenants',
      payload: {
        tenantId: 'tenant-api-test',
        organizationId: 'org-api-test',
        environment: 'staging',
        homeRegion: 'us-east-1',
        policy: {
          allowedRegions: ['us-east-1'],
          maxRetentionDays: 30,
          dataClassificationLimit: 'CONFIDENTIAL',
          customEncryptionKeyRequired: false,
          vectorIsolationEnabled: true,
          agentMemoryIsolationEnabled: true,
        },
      },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().status).toBe('REGISTERED');
  });

  it('should register agent via POST /api/v1/agents/register', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/agents/register',
      payload: {
        agentId: 'agent-api-01',
        agentVersion: 'v1.0.0',
        tenantId: 'tenant-api-test',
        name: 'API Agent',
        description: 'Test agent via API',
        allowedTools: ['list_files_code'],
        maxRiskLevel: 'T1',
      },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().agent.state).toBe('DRAFT');
  });

  it('should handle MCP JSON-RPC tools/list request via POST /api/v1/mcp/rpc', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/mcp/rpc',
      headers: {
        'x-shivi-tenant-id': 'tenant-api-test',
      },
      payload: {
        jsonrpc: '2.0',
        id: 99,
        method: 'tools/list',
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().result.tools.length).toBeGreaterThan(0);
  });

  it('should store and query agent memory via REST endpoints', async () => {
    const storeRes = await app.inject({
      method: 'POST',
      url: '/api/v1/memory/store',
      payload: {
        id: 'mem-api-01',
        tenantId: 'tenant-api-test',
        agentId: 'agent-api-01',
        tier: 'WORKING',
        key: 'session_key',
        content: { val: 'abc' },
        confidence: 0.9,
        provenance: { sourceId: 'req-1', sourceType: 'USER_INPUT', timestamp: Date.now(), hash: 'xyz' },
        classification: 'INTERNAL',
      },
    });
    expect(storeRes.statusCode).toBe(201);
    expect(storeRes.json().status).toBe('STORED');

    const queryRes = await app.inject({
      method: 'GET',
      url: '/api/v1/memory/query?tenantId=tenant-api-test&agentId=agent-api-01&tier=WORKING',
    });
    expect(queryRes.statusCode).toBe(200);
    expect(queryRes.json().count).toBe(1);
  });

  it('should execute workflow via POST /api/v1/workflows/execute', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/workflows/execute',
      payload: {
        tenantId: 'tenant-api-test',
        definitionName: 'onboarding-flow',
        idempotencyKey: 'api-idem-100',
        input: { userId: 'u-123' },
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('COMPLETED');
  });

  it('should select AI route via POST /api/v1/ai/route and return 503 when kill-switched', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/ai/route',
      payload: {
        tenantId: 'tenant-api-test',
        agentId: 'agent-api-01',
        taskComplexity: 'COMPLEX',
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().route.primaryModel).toBe('gemini-1.5-pro');

    const { ModelRouter } = await import('@shivi/ai-sdk');
    ModelRouter.setTenantKillSwitch('tenant-api-test', true);
    try {
      const blocked = await app.inject({
        method: 'POST',
        url: '/api/v1/ai/route',
        payload: {
          tenantId: 'tenant-api-test',
          agentId: 'agent-api-01',
          taskComplexity: 'COMPLEX',
        },
      });
      expect(blocked.statusCode).toBe(503);
      expect(blocked.json().error).toBe('MODEL_UNAVAILABLE');
    } finally {
      ModelRouter.resetKillSwitches();
    }
  });

  it('denies implicit tenant creation on RAG and MCP routes and validates agent registration', async () => {
    const missingMcpHeader = await app.inject({
      method: 'POST',
      url: '/api/v1/mcp/rpc',
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    expect(missingMcpHeader.statusCode).toBe(400);
    expect(missingMcpHeader.json().error).toBe('MISSING_TENANT_HEADER');

    const unknownMcpTenant = await app.inject({
      method: 'POST',
      url: '/api/v1/mcp/rpc',
      headers: { 'x-shivi-tenant-id': 'tenant-ghost-999' },
      payload: { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    });
    expect(unknownMcpTenant.statusCode).toBe(404);
    expect(unknownMcpTenant.json().error).toBe('TENANT_NOT_FOUND');

    const unknownRagTenant = await app.inject({
      method: 'POST',
      url: '/api/v1/rag/query',
      payload: { tenantId: 'tenant-ghost-999', userRoles: ['SELLER'], queryVector: [1, 0, 0] },
    });
    expect(unknownRagTenant.statusCode).toBe(404);
    expect(unknownRagTenant.json().error).toBe('TENANT_NOT_FOUND');

    const invalidAgent = await app.inject({
      method: 'POST',
      url: '/api/v1/agents/register',
      payload: { agentId: '' },
    });
    expect(invalidAgent.statusCode).toBe(400);
    expect(invalidAgent.json().error).toBe('INVALID_AGENT_PAYLOAD');

    const unknownWfTenant = await app.inject({
      method: 'POST',
      url: '/api/v1/workflows/execute',
      payload: { tenantId: 'tenant-ghost-999', definitionName: 'onboarding-flow', idempotencyKey: 'k-ghost' },
    });
    expect(unknownWfTenant.statusCode).toBe(404);
    expect(unknownWfTenant.json().error).toBe('TENANT_NOT_FOUND');

    const unconfiguredCrmWf = await app.inject({
      method: 'POST',
      url: '/api/v1/workflows/execute',
      payload: { workflowId: 'wf_stalled_deal_recovery', resourceId: 'DEAL-101', idempotencyKey: 'k-unauth' },
    });
    expect(unconfiguredCrmWf.statusCode).toBe(503);
    expect(unconfiguredCrmWf.json().error).toBe('AUTH_NOT_CONFIGURED');
  });

  it('unifies POST /api/v1/workflows/execute for wf_stalled_deal_recovery with shared durable control plane (202)', async () => {
    const { createLocalOidcIssuer } = await import('@shivi/kernel');
    const oidc = createLocalOidcIssuer('https://local-oidc.shivi.test', 'shivi-kernel-api');
    const prevIssuer = process.env.OIDC_ISSUER;
    const prevAud = process.env.OIDC_AUDIENCE;
    const prevKey = process.env.OIDC_PUBLIC_KEY_PEM;
    process.env.OIDC_ISSUER = oidc.issuer;
    process.env.OIDC_AUDIENCE = oidc.audience;
    process.env.OIDC_PUBLIC_KEY_PEM = oidc.publicKeyPem;
    const unifiedApp = buildServer();
    await unifiedApp.ready();
    try {
      const sellerJwt = oidc.signToken({
        sub: 'user-seller-a',
        tenant_id: 'tenant-a',
        email: 'seller@tenant-a.test',
        sid: 'sid-unified-1',
      });
      const res = await unifiedApp.inject({
        method: 'POST',
        url: '/api/v1/workflows/execute',
        headers: { authorization: `Bearer ${sellerJwt}` },
        payload: { workflowId: 'wf_stalled_deal_recovery', resourceId: 'DEAL-101', idempotencyKey: 'uni-idem-1' },
      });
      expect(res.statusCode).toBe(202);
      const created = res.json();
      expect(created.statusUrl).toBe(`/api/v1/runs/${created.run.runId}`);

      const readRes = await unifiedApp.inject({
        method: 'GET',
        url: created.statusUrl,
        headers: { authorization: `Bearer ${sellerJwt}` },
      });
      expect(readRes.statusCode).toBe(200);
      expect(readRes.json().run.runId).toBe(created.run.runId);

      // Cross-route idempotency parity: same key via /api/v1/stalled-deals/runs returns same run
      const sameKeyDomain = await unifiedApp.inject({
        method: 'POST',
        url: '/api/v1/stalled-deals/runs',
        headers: { authorization: `Bearer ${sellerJwt}` },
        payload: { resourceId: 'DEAL-101', idempotencyKey: 'uni-idem-1' },
      });
      expect(sameKeyDomain.statusCode).toBe(202);
      expect(sameKeyDomain.json().run.runId).toBe(created.run.runId);
      expect(sameKeyDomain.json().replayed).toBe(true);

      // Conflicting proposedProbabilityBps forwarded through unified route must return 409
      const conflictUnified = await unifiedApp.inject({
        method: 'POST',
        url: '/api/v1/workflows/execute',
        headers: { authorization: `Bearer ${sellerJwt}` },
        payload: {
          workflowId: 'wf_stalled_deal_recovery',
          resourceId: 'DEAL-101',
          idempotencyKey: 'uni-idem-1',
          proposedProbabilityBps: 9000,
        },
      });
      expect(conflictUnified.statusCode).toBe(409);
      expect(conflictUnified.json().error).toBe('IDEMPOTENCY_CONFLICT');
    } finally {
      await unifiedApp.close();
      if (prevIssuer === undefined) delete process.env.OIDC_ISSUER; else process.env.OIDC_ISSUER = prevIssuer;
      if (prevAud === undefined) delete process.env.OIDC_AUDIENCE; else process.env.OIDC_AUDIENCE = prevAud;
      if (prevKey === undefined) delete process.env.OIDC_PUBLIC_KEY_PEM; else process.env.OIDC_PUBLIC_KEY_PEM = prevKey;
    }
  });
});

