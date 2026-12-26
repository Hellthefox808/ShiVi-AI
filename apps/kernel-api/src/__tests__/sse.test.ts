/**
 * R11 — Authenticated, Ordered, Resumable SSE Stream & 20-Cycle Baseline Teardown Tests
 */

import http from 'node:http';
import Fastify from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const channelSubs = new Map<string, Set<(msg: string) => void>>();
let subscribeDelayMs = 0;

vi.mock('@shivi/database', () => ({
  RedisClientAdapter: {
    isConnected: true,
    subscribe: async (channel: string, fn: (msg: string) => void) => {
      if (subscribeDelayMs > 0) {
        await new Promise((r) => setTimeout(r, subscribeDelayMs));
      }
      let set = channelSubs.get(channel);
      if (!set) {
        set = new Set();
        channelSubs.set(channel, set);
      }
      set.add(fn);
    },
    unsubscribe: async (channel: string, fn: (msg: string) => void) => {
      const set = channelSubs.get(channel);
      if (!set) return;
      set.delete(fn);
      if (set.size === 0) channelSubs.delete(channel);
    },
    publish: async (channel: string, msg: string) => {
      const set = channelSubs.get(channel);
      if (!set) return 0;
      for (const fn of set) fn(msg);
      return set.size;
    },
  },
}));

import { registerSSERoutes } from '../sse.js';

function openSse(port: number, path: string, headers: Record<string, string> = {}) {
  return new Promise<{
    res: http.IncomingMessage;
    chunks: string[];
    close: () => Promise<void>;
  }>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, headers }, (res) => {
      const chunks: string[] = [];
      res.setEncoding('utf8');
      res.on('data', (d) => chunks.push(String(d)));
      resolve({
        res,
        chunks,
        close: () =>
          new Promise<void>((done) => {
            res.once('close', () => done());
            req.destroy();
            res.destroy();
          }),
      });
    });
    req.on('error', reject);
    req.end();
  });
}

describe('R11 — SSE Auth, Ordering, Resume Cursor & 20-Cycle Teardown', () => {
  beforeEach(() => {
    channelSubs.clear();
    subscribeDelayMs = 0;
  });

  it('fails closed with 503 when auth is unconfigured, and enforces 401/403 with authenticate()', async () => {
    const unauthApp = Fastify({ logger: false });
    registerSSERoutes(unauthApp, { heartbeatMs: 60_000 });
    await unauthApp.ready();
    const unconfigured = await unauthApp.inject({ method: 'GET', url: '/api/v1/agents/stream?tenantId=tenant-a' });
    expect(unconfigured.statusCode).toBe(503);
    expect(unconfigured.json().error).toBe('AUTH_NOT_CONFIGURED');
    await unauthApp.close();

    const authApp = Fastify({ logger: false });
    registerSSERoutes(authApp, {
      heartbeatMs: 60_000,
      authenticate: (req) => {
        if (req.headers.authorization !== 'Bearer valid-a') {
          throw Object.assign(new Error('Invalid token'), { code: 'UNAUTHENTICATED' });
        }
        return { tenantId: 'tenant-a' };
      },
    });
    await authApp.ready();

    const missing = await authApp.inject({ method: 'GET', url: '/api/v1/agents/stream' });
    expect(missing.statusCode).toBe(401);

    const crossTenant = await authApp.inject({
      method: 'GET',
      url: '/api/v1/agents/stream?tenantId=tenant-b',
      headers: { authorization: 'Bearer valid-a' },
    });
    expect(crossTenant.statusCode).toBe(403);
    expect(crossTenant.json().error).toBe('TENANT_MISMATCH');
    await authApp.close();
  });

  it('streams ordered id: events, skips already-seen seq on Last-Event-ID, and isolates two concurrent clients', async () => {
    const app = Fastify({ logger: false });
    registerSSERoutes(app, { heartbeatMs: 60_000, requireAuth: false });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address() as { port: number };
    const channel = 'agent-stream:tenant-a:run-1';

    const c1 = await openSse(addr.port, '/api/v1/agents/stream?tenantId=tenant-a&sessionId=run-1', { 'last-event-id': '2' });
    const c2 = await openSse(addr.port, '/api/v1/agents/stream?tenantId=tenant-a&sessionId=run-1');
    expect(c1.res.statusCode).toBe(200);
    expect(c1.res.headers['access-control-allow-origin']).toBeUndefined();

    await new Promise((r) => setTimeout(r, 30));
    expect(channelSubs.get(channel)?.size ?? 0).toBe(2);

    // Close client 2 and verify client 1 still receives new events
    await c2.close();
    await new Promise((r) => setTimeout(r, 30));
    expect(channelSubs.get(channel)?.size ?? 0).toBe(1);

    for (const fn of channelSubs.get(channel) ?? []) {
      fn(JSON.stringify({ seq: 2, eventType: 'AGENT_STEP', tenantId: 'tenant-a', sessionId: 'run-1', data: { step: 'dup' }, timestamp: 1 }));
      fn(JSON.stringify({ seq: 4, eventType: 'TASK_COMPLETED', tenantId: 'tenant-a', sessionId: 'run-1', data: { step: 'final' }, timestamp: 2 }));
    }
    await new Promise((r) => setTimeout(r, 25));

    const body = c1.chunks.join('');
    expect(body).toContain('id: 3\n');
    expect(body).not.toContain('"step":"dup"');
    expect(body).toContain('id: 4\n');
    expect(body).toContain('"step":"final"');

    await c1.close();
    await new Promise((r) => setTimeout(r, 30));
    expect(channelSubs.size).toBe(0);
    await app.close();
  });

  it('returns subscription count to 0 across 20 connect/disconnect cycles and racing mid-subscribe close', async () => {
    const app = Fastify({ logger: false });
    registerSSERoutes(app, { heartbeatMs: 60_000, requireAuth: false });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address() as { port: number };

    for (let i = 0; i < 20; i++) {
      const conn = await openSse(addr.port, `/api/v1/agents/stream?tenantId=tenant-cycle&sessionId=c${i}`);
      await conn.close();
    }
    await new Promise((r) => setTimeout(r, 50));
    expect(channelSubs.size).toBe(0);

    subscribeDelayMs = 40;
    const racing = await openSse(addr.port, '/api/v1/agents/stream?tenantId=tenant-race&sessionId=s1');
    await racing.close();
    await new Promise((r) => setTimeout(r, 100));
    expect(channelSubs.size).toBe(0);
    await app.close();
  });
});
