/**
 * R11 — Ordered Resumable SSE Stream & Subscription Teardown Tests
 * Verifies explicit tenantId scoping, ordered `id:` event IDs, Last-Event-ID dedup on reconnect,
 * zero wildcard CORS by default, and listener count returning strictly to 0 baseline on disconnect.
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

describe('R11 — SSE Stream Ordering, Resume Cursor & Baseline Teardown', () => {
  beforeEach(() => {
    channelSubs.clear();
    subscribeDelayMs = 0;
  });

  it('rejects missing tenantId with 400 and omits wildcard CORS by default', async () => {
    const app = Fastify({ logger: false });
    registerSSERoutes(app, { heartbeatMs: 60_000 });
    await app.ready();

    const bad = await app.inject({ method: 'GET', url: '/api/v1/agents/stream' });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toBe('MISSING_TENANT_ID');
    await app.close();
  });

  it('streams ordered id: events, skips already-seen seq on Last-Event-ID, and returns listener count to 0', async () => {
    const app = Fastify({ logger: false });
    registerSSERoutes(app, { heartbeatMs: 60_000 });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address() as { port: number };
    const channel = 'agent-stream:tenant-a:run-1';

    const conn = await openSse(addr.port, '/api/v1/agents/stream?tenantId=tenant-a&sessionId=run-1', {
      'last-event-id': '2',
    });
    expect(conn.res.statusCode).toBe(200);
    expect(conn.res.headers['access-control-allow-origin']).toBeUndefined();

    // Wait briefly for subscribe to attach
    await new Promise((r) => setTimeout(r, 40));
    expect(channelSubs.get(channel)?.size ?? 0).toBe(1);

    // Emit duplicate seq=2 (must be skipped) and new seq=4 (must be delivered with id: 4)
    for (const fn of channelSubs.get(channel) ?? []) {
      fn(JSON.stringify({ seq: 2, eventType: 'AGENT_STEP', tenantId: 'tenant-a', sessionId: 'run-1', data: { step: 'dup' }, timestamp: 1 }));
      fn(JSON.stringify({ seq: 4, eventType: 'TASK_COMPLETED', tenantId: 'tenant-a', sessionId: 'run-1', data: { step: 'final' }, timestamp: 2 }));
    }
    await new Promise((r) => setTimeout(r, 30));

    const body = conn.chunks.join('');
    expect(body).toContain('id: 3\n'); // Initial STATE_CHANGED resumed after cursor 2
    expect(body).not.toContain('"step":"dup"');
    expect(body).toContain('id: 4\n');
    expect(body).toContain('"step":"final"');

    await conn.close();
    await new Promise((r) => setTimeout(r, 40));
    expect(channelSubs.size).toBe(0);
    await app.close();
  });

  it('cleans up leaked subscription even if client disconnects while subscribe() is awaiting', async () => {
    subscribeDelayMs = 60;
    const app = Fastify({ logger: false });
    registerSSERoutes(app, { heartbeatMs: 60_000 });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address() as { port: number };

    const conn = await openSse(addr.port, '/api/v1/agents/stream?tenantId=tenant-race&sessionId=s1');
    await conn.close();
    await new Promise((r) => setTimeout(r, 120));
    expect(channelSubs.size).toBe(0);
    await app.close();
  });
});
