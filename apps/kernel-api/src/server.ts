/**
 * ShiVi X100+ Kernel REST API & Fastify Gateway Application
 * Standard: SAD v2.0 §12, TDA v1.1 §1439, FTL System 61
 */

import Fastify from 'fastify';
import { z } from 'zod';
import { TenancyManager, TenancyContext, AgentMemoryEngine, WorkflowEngine, AuthError, verifyBearerToken } from '@shivi/kernel';
import { AgentLifecycleManager, AgentExecutor } from '@shivi/agent-runtime';
import { McpGatewayServer, ToolRegistry, McpJsonRpcRequest } from '@shivi/mcp-gateway';
import { ModelRouter, ModelUnavailableError, VectorRetrievalEngine } from '@shivi/ai-sdk';
import { TenancyContextSchema, AgentExecutionTaskSchema, McpJsonRpcRequestSchema } from '@shivi/contracts';
import { registerSSERoutes } from './sse.js';
import { registerControlPlaneRoutes } from './control-plane-routes.js';
import { StalledDealControlPlane } from './stalled-deal.js';
import { PostgresPoolAdapter, RedisClientAdapter } from '@shivi/database';

const RegisterAgentBodySchema = z.object({
  agentId: z.string().min(1).max(128),
  agentVersion: z.string().min(1).max(64),
  tenantId: z.string().min(1).max(64),
  name: z.string().min(1).max(255),
  description: z.string().min(1).max(2000),
  allowedTools: z.array(z.string().min(1)).default([]),
  maxRiskLevel: z.enum(['T0', 'T1', 'T2', 'T3', 'T4', 'T5']).default('T2'),
});

const AiRouteBodySchema = z.object({
  tenantId: z.string().min(1).max(64),
  agentId: z.string().min(1).max(128),
  taskComplexity: z.enum(['SIMPLE', 'MEDIUM', 'COMPLEX']),
  privacyRestricted: z.boolean().optional(),
  allowedRegions: z.array(z.string()).optional(),
  requiredRegion: z.string().optional(),
});

export function buildServer() {
  const server = Fastify({ logger: false });

  // Shared durable control plane instance (unified across /api/v1/stalled-deals/runs and /api/v1/workflows/execute)
  const oidcIssuer = process.env.OIDC_ISSUER;
  const oidcAudience = process.env.OIDC_AUDIENCE;
  const oidcPublicKeyPem = process.env.OIDC_PUBLIC_KEY_PEM;
  const oidcConfigured = Boolean(oidcIssuer && oidcAudience && oidcPublicKeyPem);
  const sharedControlPlane = oidcConfigured
    ? new StalledDealControlPlane({
        persistPath: process.env.SHIVI_CONTROL_PLANE_STATE_PATH || undefined,
      })
    : null;

  // Register authenticated SSE streaming route (fails closed when OIDC env vars are unset)
  registerSSERoutes(server, {
    requireAuth: true,
    authenticate:
      sharedControlPlane && oidcIssuer && oidcAudience && oidcPublicKeyPem
        ? (request) =>
            verifyBearerToken(request.headers.authorization, {
              issuer: oidcIssuer,
              audience: oidcAudience,
              publicKeyPem: oidcPublicKeyPem,
              lookupMembership: (t, p) => sharedControlPlane.lookupMembership(t, p),
              isSessionRevoked: (s) => sharedControlPlane.isSessionRevoked(s),
            })
        : undefined,
  });

  // OpenAPI 3.1 contract summary derived from canonical /api/v1 endpoints
  server.get('/api/v1/openapi.json', async () => ({
    openapi: '3.1.0',
    info: { title: 'ShiVi AI Control Plane API', version: '1.0.0' },
    paths: {
      '/livez': { get: { summary: 'Process liveness probe' } },
      '/readyz': { get: { summary: 'Database and Redis readiness probe' } },
      '/health': { get: { summary: 'Legacy health check' } },
      '/api/v1/agents/register': { post: { summary: 'Register agent version (always starts in DRAFT)' } },
      '/api/v1/agents/stream': { get: { summary: 'Authenticated tenant-scoped SSE stream with Last-Event-ID resume' } },
      '/api/v1/workflows/execute': { post: { summary: 'Unified workflow dispatch (wf_stalled_deal_recovery -> 202 Accepted)' } },
      '/api/v1/stalled-deals/runs': { post: { summary: 'Start idempotent stalled-deal recovery run (202 Accepted)' } },
      '/api/v1/runs/{id}': { get: { summary: 'Read authorized run state, proposal, receipts, and allowed actions' } },
      '/api/v1/approvals/{id}/decisions': { post: { summary: 'Submit single-use independent approval decision' } },
      '/api/v1/runs/{id}/evidence': { get: { summary: 'Verify and read canonical evidence chain and permitted sources' } },
      '/api/v1/runs/{id}/events': { get: { summary: 'Read ordered resumable event log (Last-Event-ID)' } },
    },
  }));

  if (sharedControlPlane && oidcIssuer && oidcAudience && oidcPublicKeyPem) {
    registerControlPlaneRoutes(server, {
      controlPlane: sharedControlPlane,
      oidcConfig: { issuer: oidcIssuer, audience: oidcAudience, publicKeyPem: oidcPublicKeyPem },
    });
  } else {
    const notConfigured = async (_req: unknown, reply: { status: (code: number) => { send: (body: unknown) => unknown } }) =>
      reply.status(503).send({
        error: 'AUTH_NOT_CONFIGURED',
        message: 'Set OIDC_ISSUER, OIDC_AUDIENCE, and OIDC_PUBLIC_KEY_PEM to enable authenticated control-plane routes.',
      });
    server.post('/api/v1/stalled-deals/runs', notConfigured);
    server.get('/api/v1/runs/:id', notConfigured);
    server.post('/api/v1/approvals/:id/decisions', notConfigured);
    server.get('/api/v1/runs/:id/evidence', notConfigured);
    server.get('/api/v1/runs/:id/events', notConfigured);
  }

  // Initialize tool registry
  ToolRegistry.bootstrapLegacyNexTools();


  // Process Liveness (never depends on DB/Redis so kubelet won't restart on transient outage)
  server.get('/livez', async () => {
    return { status: 'ALIVE', timestamp: new Date().toISOString() };
  });

  // Dependency Readiness
  server.get('/readyz', async (_request, reply) => {
    const dbReady = PostgresPoolAdapter.isConnected;
    const redisReady = RedisClientAdapter.isConnected;
    const ready = dbReady && redisReady;
    return reply.status(ready ? 200 : 503).send({
      status: ready ? 'READY' : 'NOT_READY',
      dbConnected: dbReady,
      redisConnected: redisReady,
      timestamp: new Date().toISOString(),
    });
  });

  // Health Check (preserved for /api/v1 & docker-compose backward compatibility)
  server.get('/health', async () => {
    return {
      status: 'HEALTHY',
      system: 'ShiVi X100+ Kernel API',
      dbConnected: PostgresPoolAdapter.isConnected,
      redisConnected: RedisClientAdapter.isConnected,
      timestamp: new Date().toISOString(),
    };
  });

  // Register Tenant Context
  server.post('/api/v1/tenants', async (request, reply) => {
    const parseRes = TenancyContextSchema.safeParse(request.body);
    if (!parseRes.success) {
      return reply.status(400).send({ error: 'INVALID_TENANT_PAYLOAD', details: parseRes.error.issues });
    }
    TenancyManager.registerTenant(parseRes.data as TenancyContext);
    return reply.status(201).send({ status: 'REGISTERED', tenantId: parseRes.data.tenantId });
  });

  // Register Agent (strictly validated; always starts in DRAFT)
  server.post('/api/v1/agents/register', async (request, reply) => {
    const parseRes = RegisterAgentBodySchema.safeParse(request.body);
    if (!parseRes.success) {
      return reply.status(400).send({ error: 'INVALID_AGENT_PAYLOAD', details: parseRes.error.issues });
    }
    const body = parseRes.data;
    const agent = AgentLifecycleManager.registerAgent(
      body.agentId,
      body.agentVersion,
      body.tenantId,
      body.name,
      body.description,
      body.allowedTools,
      body.maxRiskLevel
    );

    // Registration always starts in DRAFT; promotion requires version-bound evaluation & review.
    return reply.status(201).send({ status: 'REGISTERED', agent });
  });

  // Execute Agent Task
  server.post('/api/v1/agents/execute', async (request, reply) => {
    const parseRes = AgentExecutionTaskSchema.safeParse(request.body);
    if (!parseRes.success) {
      return reply.status(400).send({ error: 'INVALID_TASK_PAYLOAD', details: parseRes.error.issues });
    }

    const tenant = TenancyManager.getTenant(parseRes.data.tenantId);
    if (!tenant) {
      return reply.status(404).send({ error: 'TENANT_NOT_FOUND', tenantId: parseRes.data.tenantId });
    }

    try {
      const result = await AgentExecutor.executeTask(tenant, parseRes.data);
      return reply.send(result);
    } catch (err) {
      return reply.status(400).send({ error: 'EXECUTION_FAILED', message: (err as Error).message });
    }
  });

  // Unified Agent Memory API - Store
  server.post('/api/v1/memory/store', async (request, reply) => {
    const body = request.body as any;
    try {
      const item = await AgentMemoryEngine.storeMemory(body);
      return reply.status(201).send({ status: 'STORED', memoryItem: item });
    } catch (err: any) {
      return reply.status(400).send({ error: 'MEMORY_STORE_FAILED', message: err.message });
    }
  });

  // Unified Agent Memory API - Query
  server.get('/api/v1/memory/query', async (request, reply) => {
    const query = request.query as { tenantId: string; agentId: string; tier?: string; key?: string };
    if (!query.tenantId || !query.agentId) {
      return reply.status(400).send({ error: 'MISSING_PARAMS', message: 'tenantId and agentId are required.' });
    }
    const items = await AgentMemoryEngine.queryMemory(query.tenantId, query.agentId, query.tier as any, query.key);
    return reply.send({ tenantId: query.tenantId, agentId: query.agentId, count: items.length, items });
  });

  // Unified Workflow Execution API
  // Routes `wf_stalled_deal_recovery` to the authenticated durable control plane (202 Accepted).
  // Legacy non-CRM workflows require a registered tenant (no implicit tenant creation).
  server.post('/api/v1/workflows/execute', async (request, reply) => {
    const body = (request.body ?? {}) as {
      tenantId?: string;
      workflowId?: string;
      definitionName?: string;
      resourceId?: string;
      idempotencyKey?: string;
      proposedStage?: string;
      proposedProbabilityBps?: number;
      approvalTtlMs?: number;
      input?: Record<string, unknown>;
    };

    const catalogId = body.workflowId ?? body.definitionName;
    if (!catalogId || !body.idempotencyKey) {
      return reply.status(400).send({
        error: 'MISSING_PARAMS',
        message: 'workflowId (or definitionName) and idempotencyKey are required.',
      });
    }

    if (catalogId === 'wf_stalled_deal_recovery') {
      if (!sharedControlPlane || !oidcIssuer || !oidcAudience || !oidcPublicKeyPem) {
        return reply.status(503).send({
          error: 'AUTH_NOT_CONFIGURED',
          message: 'Set OIDC_ISSUER, OIDC_AUDIENCE, and OIDC_PUBLIC_KEY_PEM to dispatch durable CRM workflows.',
        });
      }
      const resourceId = body.resourceId ?? (body.input?.resourceId as string | undefined);
      if (!resourceId) {
        return reply.status(400).send({ error: 'MISSING_RESOURCE_ID', message: 'resourceId is required for wf_stalled_deal_recovery.' });
      }
      try {
        const principal = verifyBearerToken(request.headers.authorization, {
          issuer: oidcIssuer,
          audience: oidcAudience,
          publicKeyPem: oidcPublicKeyPem,
          lookupMembership: (t, p) => sharedControlPlane.lookupMembership(t, p),
          isSessionRevoked: (s) => sharedControlPlane.isSessionRevoked(s),
        });
        const accepted = sharedControlPlane.startStalledDealRun(principal, {
          resourceId,
          idempotencyKey: body.idempotencyKey,
          proposedStage: body.proposedStage ?? (body.input?.proposedStage as string | undefined),
          proposedProbabilityBps:
            body.proposedProbabilityBps ?? (body.input?.proposedProbabilityBps as number | undefined),
          approvalTtlMs: body.approvalTtlMs ?? (body.input?.approvalTtlMs as number | undefined),
        });
        return reply.status(202).send(accepted);
      } catch (err) {
        if (err instanceof AuthError) {
          return reply.status(401).send({ error: err.code, message: err.message });
        }
        const statusCode = (err as { statusCode?: number }).statusCode ?? 500;
        const code = (err as { code?: string }).code ?? 'WORKFLOW_FAILED';
        return reply.status(statusCode).send({ error: code, message: (err as Error).message });
      }
    }

    if (!body.tenantId) {
      return reply.status(400).send({ error: 'MISSING_PARAMS', message: 'tenantId is required.' });
    }
    const tenant = TenancyManager.getTenant(body.tenantId);
    if (!tenant) {
      return reply.status(404).send({ error: 'TENANT_NOT_FOUND', tenantId: body.tenantId });
    }

    const steps = [
      {
        stepId: 'step-1',
        name: 'Process Workflow Payload',
        action: async (inp: Record<string, unknown>) => ({ processed: true, timestamp: Date.now(), ...inp }),
      },
    ];

    const instance = await WorkflowEngine.executeWorkflow(
      body.tenantId,
      catalogId,
      body.idempotencyKey,
      steps,
      body.input || {}
    );
    return reply.status(200).send(instance);
  });

  // AI Gateway Model Router API (fails closed with 503 when kill switch/policy blocks all models)
  server.post('/api/v1/ai/route', async (request, reply) => {
    const parseRes = AiRouteBodySchema.safeParse(request.body);
    if (!parseRes.success) {
      return reply.status(400).send({ error: 'INVALID_ROUTE_PAYLOAD', details: parseRes.error.issues });
    }
    try {
      const route = ModelRouter.selectRoute(parseRes.data);
      return reply.send({ status: 'ROUTED', route });
    } catch (err) {
      if (err instanceof ModelUnavailableError) {
        return reply.status(503).send({ error: err.code, message: err.message });
      }
      return reply.status(500).send({ error: 'ROUTE_FAILED', message: (err as Error).message });
    }
  });

  // Vector Retrieval ACL Search API (no implicit tenant creation)
  server.post('/api/v1/rag/query', async (request, reply) => {
    const body = request.body as { tenantId?: string; userRoles?: string[]; queryVector?: number[]; topK?: number };
    if (!body?.tenantId) {
      return reply.status(400).send({ error: 'MISSING_TENANT_ID', message: 'tenantId is required.' });
    }
    const tenant = TenancyManager.getTenant(body.tenantId);
    if (!tenant) {
      return reply.status(404).send({ error: 'TENANT_NOT_FOUND', tenantId: body.tenantId });
    }

    const results = await VectorRetrievalEngine.queryVectorIndex(tenant, body.userRoles || [], body.queryVector || [], body.topK || 5);
    return reply.send({ tenantId: body.tenantId, count: results.length, results });
  });

  // MCP JSON-RPC 2.0 Router (no implicit tenant creation or default tenant fallback)
  server.post('/api/v1/mcp/rpc', async (request, reply) => {
    const tenantId = request.headers['x-shivi-tenant-id'];
    if (typeof tenantId !== 'string' || !tenantId.trim()) {
      return reply.status(400).send({ error: 'MISSING_TENANT_HEADER', message: 'x-shivi-tenant-id header is required.' });
    }
    const tenant = TenancyManager.getTenant(tenantId.trim());
    if (!tenant) {
      return reply.status(404).send({ error: 'TENANT_NOT_FOUND', tenantId: tenantId.trim() });
    }

    const parseRes = McpJsonRpcRequestSchema.safeParse(request.body);
    if (!parseRes.success) {
      return reply.status(400).send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
    }

    const mcpRes = await McpGatewayServer.handleRequest(tenant, parseRes.data as McpJsonRpcRequest);
    return reply.send(mcpRes);
  });

  return server;
}

if (process.env.NODE_ENV !== 'test') {
  const PORT = parseInt(process.env.PORT || '3000', 10);
  
  (async () => {
    console.log('[ShiVi Kernel] Connecting to Database & Cache...');
    await PostgresPoolAdapter.connect();
    await RedisClientAdapter.connect();
    
    const server = buildServer();
    server.listen({ port: PORT, host: '0.0.0.0' }, (err, address) => {
      if (err) {
        console.error(err);
        process.exit(1);
      }
      console.log(`[ShiVi Kernel REST API] Server listening on ${address}`);
    });
  })();
}
