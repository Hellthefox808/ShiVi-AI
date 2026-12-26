/**
 * ShiVi Typed Browser API Client for the Connected Control Plane
 * Zero hardcoded localhost URLs; zero silent demo fallback in connected mode.
 */

export interface ApiClientConfig {
  baseUrl: string;
  getToken: () => string | null;
}

export class ApiError extends Error {
  public readonly status: number;
  public readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export class ShiViControlPlaneClient {
  constructor(private readonly config: ApiClientConfig) {}

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const token = this.config.getToken();
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...(init.headers as Record<string, string> | undefined),
    };
    if (token) headers.authorization = `Bearer ${token}`;

    const res = await fetch(`${this.config.baseUrl.replace(/\/$/, '')}${path}`, {
      ...init,
      headers,
    });
    const text = await res.text();
    let body: any = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = { message: text };
      }
    }
    if (!res.ok) {
      throw new ApiError(res.status, body?.error ?? 'REQUEST_FAILED', body?.message ?? `HTTP ${res.status}`);
    }
    return body as T;
  }

  public startStalledDealRun(resourceId: string, idempotencyKey: string) {
    return this.request<{ accepted: boolean; run: { runId: string; status: string }; approval: { approvalId: string; proposalHash: string }; statusUrl: string }>(
      '/api/v1/stalled-deals/runs',
      { method: 'POST', body: JSON.stringify({ resourceId, idempotencyKey }) }
    );
  }

  public getRun(runId: string) {
    return this.request<Record<string, unknown>>(`/api/v1/runs/${encodeURIComponent(runId)}`);
  }

  public submitDecision(approvalId: string, decision: 'APPROVE' | 'REJECT' | 'CANCEL', proposalHash: string, reason?: string) {
    return this.request<Record<string, unknown>>(
      `/api/v1/approvals/${encodeURIComponent(approvalId)}/decisions`,
      { method: 'POST', body: JSON.stringify({ decision, proposalHash, reason }) }
    );
  }

  public getEvidence(runId: string) {
    return this.request<Record<string, unknown>>(`/api/v1/runs/${encodeURIComponent(runId)}/evidence`);
  }

  public getEvents(runId: string, lastEventSeq?: number) {
    const headers: Record<string, string> = {};
    if (lastEventSeq !== undefined) headers['last-event-id'] = String(lastEventSeq);
    return this.request<Record<string, unknown>>(`/api/v1/runs/${encodeURIComponent(runId)}/events`, { headers });
  }
}
