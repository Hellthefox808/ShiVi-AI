import { describe, it, expect, vi, afterEach } from 'vitest';
import { ApiError, ShiViControlPlaneClient, ShiViWebApp } from '../index.js';

describe('Web Main App Suite', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should initialize ShiViWebApp successfully', () => {
    const app = new ShiViWebApp({ basePath: '/' });
    expect(app).toBeDefined();
  });

  it('attaches Bearer token and last-event-id header without hardcoded localhost', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ events: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
    );
    const client = new ShiViControlPlaneClient({
      baseUrl: 'https://control.example.invalid/',
      getToken: () => 'tok-test-123',
    });
    const res = await client.getEvents('run/with slash', 7);
    expect(res).toEqual({ events: [] });
    expect(fetchSpy).toHaveBeenCalledWith('https://control.example.invalid/api/v1/runs/run%2Fwith%20slash/events', {
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer tok-test-123',
        'last-event-id': '7',
      },
    });
  });

  it('throws structured ApiError on 409 JSON and non-JSON 502 with zero silent fallback', async () => {
    const client = new ShiViControlPlaneClient({
      baseUrl: 'https://control.example.invalid',
      getToken: () => null,
    });

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'IDEMPOTENCY_CONFLICT', message: 'Body mismatch' }), { status: 409 })
    );
    await expect(client.startStalledDealRun('DEAL-101', 'idem-1')).rejects.toMatchObject({
      status: 409,
      code: 'IDEMPOTENCY_CONFLICT',
      message: 'Body mismatch',
    });

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('Bad Gateway', { status: 502 }));
    await expect(client.getRun('run_1')).rejects.toBeInstanceOf(ApiError);
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('Bad Gateway', { status: 502 }));
    await expect(client.getRun('run_1')).rejects.toMatchObject({
      status: 502,
      code: 'REQUEST_FAILED',
      message: 'Bad Gateway',
    });
  });

  it('propagates network failures directly instead of returning simulated runs', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'));
    const client = new ShiViControlPlaneClient({
      baseUrl: 'https://control.example.invalid',
      getToken: () => 'tok',
    });
    await expect(client.submitDecision('apr_1', 'APPROVE', 'hash_1')).rejects.toThrow('Failed to fetch');
  });
});
