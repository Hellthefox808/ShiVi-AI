/**
 * ShiVi Enterprise Control Plane — Authenticated HTTP Route Registration
 * Wires Phase 2 Stalled-Deal Durable Journey into Fastify while preserving existing /api/v1 routes.
 */

import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AuthError, OidcVerifierConfig, verifyBearerToken } from '@shivi/kernel';
import { ControlPlaneError, StalledDealControlPlane } from './stalled-deal.js';

const StartRunBodySchema = z.object({
  resourceId: z.string().min(1).max(64),
  idempotencyKey: z.string().min(1).max(128),
  proposedStage: z.string().min(1).max(64).optional(),
  proposedProbabilityBps: z.number().int().min(0).max(10000).optional(),
  approvalTtlMs: z.number().int().min(1000).max(86_400_000).optional(),
});

const DecisionBodySchema = z.object({
  decision: z.enum(['APPROVE', 'REJECT', 'CANCEL']),
  proposalHash: z.string().length(64),
  reason: z.string().max(500).optional(),
});

export interface ControlPlaneRouteOptions {
  controlPlane: StalledDealControlPlane;
  oidcConfig: Pick<OidcVerifierConfig, 'issuer' | 'audience' | 'publicKeyPem'>;
}

export function registerControlPlaneRoutes(server: FastifyInstance, options: ControlPlaneRouteOptions): void {
  const { controlPlane, oidcConfig } = options;

  const authenticate = (request: FastifyRequest, reply: FastifyReply) => {
    try {
      return verifyBearerToken(request.headers.authorization, {
        ...oidcConfig,
        lookupMembership: (t, p) => controlPlane.lookupMembership(t, p),
        isSessionRevoked: (s) => controlPlane.isSessionRevoked(s),
      });
    } catch (err) {
      if (err instanceof AuthError) {
        reply.status(401).send({ error: err.code, message: err.message });
        return null;
      }
      reply.status(401).send({ error: 'UNAUTHENTICATED', message: 'Authentication failed.' });
      return null;
    }
  };

  const handleError = (reply: FastifyReply, err: unknown) => {
    if (err instanceof ControlPlaneError) {
      return reply.status(err.statusCode).send({ error: err.code, message: err.message });
    }
    return reply.status(500).send({ error: 'INTERNAL_ERROR', message: (err as Error).message });
  };

  server.post('/api/v1/stalled-deals/runs', async (request, reply) => {
    const principal = authenticate(request, reply);
    if (!principal) return;
    const parsed = StartRunBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'INVALID_PAYLOAD', details: parsed.error.issues });
    }
    try {
      const result = controlPlane.startStalledDealRun(principal, parsed.data);
      return reply.status(202).send(result);
    } catch (err) {
      return handleError(reply, err);
    }
  });

  server.get('/api/v1/runs/:id', async (request, reply) => {
    const principal = authenticate(request, reply);
    if (!principal) return;
    const { id } = request.params as { id: string };
    try {
      return reply.send(controlPlane.getRunView(principal, id));
    } catch (err) {
      return handleError(reply, err);
    }
  });

  server.post('/api/v1/approvals/:id/decisions', async (request, reply) => {
    const principal = authenticate(request, reply);
    if (!principal) return;
    const { id } = request.params as { id: string };
    const parsed = DecisionBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'INVALID_PAYLOAD', details: parsed.error.issues });
    }
    try {
      return reply.send(controlPlane.submitApprovalDecision(principal, id, parsed.data));
    } catch (err) {
      return handleError(reply, err);
    }
  });

  server.get('/api/v1/runs/:id/evidence', async (request, reply) => {
    const principal = authenticate(request, reply);
    if (!principal) return;
    const { id } = request.params as { id: string };
    try {
      return reply.send(controlPlane.getRunEvidence(principal, id));
    } catch (err) {
      return handleError(reply, err);
    }
  });

  server.get('/api/v1/runs/:id/events', async (request, reply) => {
    const principal = authenticate(request, reply);
    if (!principal) return;
    const { id } = request.params as { id: string };
    const rawCursor = request.headers['last-event-id'] ?? (request.query as { lastEventSeq?: string })?.lastEventSeq;
    const cursor = rawCursor !== undefined ? Number.parseInt(String(rawCursor), 10) : undefined;
    try {
      return reply.send(
        controlPlane.readEventStream(principal, id, Number.isNaN(cursor) ? undefined : cursor)
      );
    } catch (err) {
      return handleError(reply, err);
    }
  });
}
