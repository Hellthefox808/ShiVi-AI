/**
 * ShiVi X100+ Realtime Gateway — Fastify SSE (Server-Sent Events) Endpoint
 * Implements R11: explicit tenant scoping (no tenant-default fallback), ordered `id:` event IDs,
 * Last-Event-ID awareness, bounded heartbeat timer, and race-safe Redis unsubscribe on disconnect.
 */

import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { SSEEventPayload } from '@shivi/contracts';
import { RedisClientAdapter } from '@shivi/database';

const DEFAULT_HEARTBEAT_MS = 15_000;

export interface SSERouteOptions {
  heartbeatMs?: number;
  allowedOrigin?: string;
}

export function registerSSERoutes(server: FastifyInstance, options: SSERouteOptions = {}) {
  const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  const allowedOrigin = options.allowedOrigin ?? process.env.SSE_ALLOWED_ORIGIN;

  server.get('/api/v1/agents/stream', async (request: FastifyRequest, reply: FastifyReply) => {
    const query = (request.query as { tenantId?: string; sessionId?: string }) ?? {};
    const tenantId = query.tenantId?.trim();
    if (!tenantId) {
      return reply.status(400).send({
        error: 'MISSING_TENANT_ID',
        message: 'tenantId query parameter is required for SSE streaming.',
      });
    }
    const sessionId = query.sessionId?.trim() || 'sess-stream-01';
    const channel = `agent-stream:${tenantId}:${sessionId}`;

    const rawCursor = request.headers['last-event-id'];
    const parsedCursor = rawCursor !== undefined ? Number.parseInt(String(rawCursor), 10) : 0;
    let seq = Number.isFinite(parsedCursor) && parsedCursor > 0 ? parsedCursor : 0;

    const headers: Record<string, string> = {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    };
    if (allowedOrigin) {
      headers['Access-Control-Allow-Origin'] = allowedOrigin;
    }

    reply.raw.writeHead(200, headers);

    const isClosed = () => reply.raw.writableEnded || reply.raw.destroyed;

    const sendSSE = (payload: SSEEventPayload, explicitId?: number) => {
      if (isClosed()) return;
      seq = explicitId !== undefined ? explicitId : seq + 1;
      reply.raw.write(`id: ${seq}\ndata: ${JSON.stringify(payload)}\n\n`);
    };

    // Initial State Event with ordered id:
    sendSSE({
      eventType: 'STATE_CHANGED',
      tenantId,
      sessionId,
      data: { state: 'ACTIVE', resumedFromId: parsedCursor > 0 ? parsedCursor : null },
      timestamp: Date.now(),
    });

    const onMessage = (message: string) => {
      if (isClosed()) return;
      try {
        const parsed = JSON.parse(message) as SSEEventPayload & { seq?: number };
        if (typeof parsed.seq === 'number' && parsedCursor > 0 && parsed.seq <= parsedCursor) {
          return; // Skip already-seen events on Last-Event-ID reconnect (R11)
        }
        sendSSE(parsed, typeof parsed.seq === 'number' ? parsed.seq : undefined);
        if (parsed.eventType === 'TASK_COMPLETED' || parsed.eventType === 'TASK_FAILED') {
          reply.raw.write('event: end\ndata: {"status":"complete"}\n\n');
        }
      } catch (err) {
        console.error('SSE JSON parse error', err);
      }
    };

    let cleanedUp = false;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      void RedisClientAdapter.unsubscribe(channel, onMessage).catch((err) => {
        console.error('SSE unsubscribe error', err);
      });
      if (!isClosed()) {
        reply.raw.end();
      }
    };

    heartbeatTimer = setInterval(() => {
      if (isClosed()) {
        cleanup();
        return;
      }
      reply.raw.write(': heartbeat\n\n');
    }, heartbeatMs);
    if (typeof heartbeatTimer.unref === 'function') {
      heartbeatTimer.unref();
    }

    request.raw.once('close', cleanup);
    await RedisClientAdapter.subscribe(channel, onMessage);

    // Guard against disconnect racing while Redis subscribe() was awaiting
    if (cleanedUp || isClosed()) {
      await RedisClientAdapter.unsubscribe(channel, onMessage).catch(() => {});
    }
  });
}
