import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { createLocalOidcIssuer } from '@shivi/kernel';
import { registerControlPlaneRoutes } from '../control-plane-routes.js';
import { StalledDealControlPlane } from '../stalled-deal.js';

const tmpFiles: string[] = [];

afterEach(() => {
  for (const f of tmpFiles.splice(0)) {
    if (fs.existsSync(f)) fs.unlinkSync(f);
  }
});

describe('Phase 2 HTTP Control Plane Routes (OIDC + 202 + 401/403/404/409 + Cursor)', () => {
  it('enforces auth, idempotency conflict, cross-tenant isolation, approval, evidence & event cursor over HTTP', async () => {
    const persistPath = path.join(os.tmpdir(), `shivi-http-${Date.now()}.json`);
    tmpFiles.push(persistPath);

    const oidc = createLocalOidcIssuer('https://local-oidc.shivi.test', 'shivi-kernel-api');
    const cp = new StalledDealControlPlane({ persistPath });
    const app = Fastify({ logger: false });
    registerControlPlaneRoutes(app, {
      controlPlane: cp,
      oidcConfig: { issuer: oidc.issuer, audience: oidc.audience, publicKeyPem: oidc.publicKeyPem },
    });
    await app.ready();

    const sellerJwt = oidc.signToken({ sub: 'user-seller-a', tenant_id: 'tenant-a', email: 'seller@tenant-a.test', sid: 's1' });
    const approverAJwt = oidc.signToken({ sub: 'user-approver-a', tenant_id: 'tenant-a', email: 'approver@tenant-a.test', sid: 's2' });
    const approverBJwt = oidc.signToken({ sub: 'user-approver-b', tenant_id: 'tenant-b', email: 'approver@tenant-b.test', sid: 's3' });

    // Unauthenticated rejected (401)
    const unauth = await app.inject({ method: 'POST', url: '/api/v1/stalled-deals/runs', payload: { resourceId: 'DEAL-101', idempotencyKey: 'k1' } });
    expect(unauth.statusCode).toBe(401);

    // Accepted (202) with statusUrl
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/stalled-deals/runs',
      headers: { authorization: `Bearer ${sellerJwt}` },
      payload: { resourceId: 'DEAL-101', idempotencyKey: 'http-idem-1' },
    });
    expect(createRes.statusCode).toBe(202);
    const created = createRes.json();
    expect(created.statusUrl).toBe(`/api/v1/runs/${created.run.runId}`);

    // Conflicting body on same key -> 409
    const conflictRes = await app.inject({
      method: 'POST',
      url: '/api/v1/stalled-deals/runs',
      headers: { authorization: `Bearer ${sellerJwt}` },
      payload: { resourceId: 'DEAL-101', idempotencyKey: 'http-idem-1', proposedProbabilityBps: 9000 },
    });
    expect(conflictRes.statusCode).toBe(409);

    // Cross-tenant read -> 404
    const crossTenant = await app.inject({
      method: 'GET',
      url: `/api/v1/runs/${created.run.runId}`,
      headers: { authorization: `Bearer ${approverBJwt}` },
    });
    expect(crossTenant.statusCode).toBe(404);

    // Self-approval -> 403
    const selfApprove = await app.inject({
      method: 'POST',
      url: `/api/v1/approvals/${created.approval.approvalId}/decisions`,
      headers: { authorization: `Bearer ${sellerJwt}` },
      payload: { decision: 'APPROVE', proposalHash: created.approval.proposalHash },
    });
    expect(selfApprove.statusCode).toBe(403);

    // Independent approval -> 200 COMPLETED
    const approveRes = await app.inject({
      method: 'POST',
      url: `/api/v1/approvals/${created.approval.approvalId}/decisions`,
      headers: { authorization: `Bearer ${approverAJwt}` },
      payload: { decision: 'APPROVE', proposalHash: created.approval.proposalHash },
    });
    expect(approveRes.statusCode).toBe(200);
    expect(approveRes.json().run.status).toBe('COMPLETED');

    // Evidence verified live
    const evdRes = await app.inject({
      method: 'GET',
      url: `/api/v1/runs/${created.run.runId}/evidence`,
      headers: { authorization: `Bearer ${approverAJwt}` },
    });
    expect(evdRes.statusCode).toBe(200);
    expect(evdRes.json().chainIntegrityVerified).toBe(true);

    // Ordered events endpoint with Last-Event-ID
    const evRes = await app.inject({
      method: 'GET',
      url: `/api/v1/runs/${created.run.runId}/events`,
      headers: { authorization: `Bearer ${approverAJwt}`, 'last-event-id': '0' },
    });
    expect(evRes.statusCode).toBe(200);
    expect(evRes.json().events.length).toBeGreaterThanOrEqual(2);
    await app.close();
  });
});
