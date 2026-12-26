import { describe, expect, it } from 'vitest';
import { withTenantTransaction, PgPoolLike, PgQueryableClient } from '../tenant-tx.js';

function createMockPool() {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const releases: Array<Error | boolean | undefined> = [];
  let activeTenant: string | null = null;
  let currentConn: PgQueryableClient | null = null;

  const client: PgQueryableClient = {
    async query(text: string, params?: unknown[]) {
      calls.push({ text, params });
      if (text === `SELECT set_config('app.tenant_id', $1, true)`) {
        activeTenant = String(params?.[0] ?? '');
      } else if (text === 'COMMIT' || text === 'ROLLBACK') {
        activeTenant = null;
      }
      return { rows: [{ tenant_id: activeTenant }] };
    },
    release(err?: Error | boolean) {
      releases.push(err);
      currentConn = null;
    },
  };

  const pool: PgPoolLike = {
    async connect() {
      currentConn = client;
      return currentConn;
    },
  };

  return { pool, calls, releases, getActiveTenant: () => activeTenant };
}

describe('PostgreSQL RLS Transaction Helper (withTenantTransaction)', () => {
  it('sets transaction-local app.tenant_id and clears scope across reused connections', async () => {
    const mock = createMockPool();
    const resA = await withTenantTransaction(mock.pool, 'tenant-a', async (c) => {
      const r = await c.query('SELECT current_setting($1, true) AS tenant_id', ['app.tenant_id']);
      return r.rows[0].tenant_id;
    });
    expect(resA).toBe('tenant-a');
    expect(mock.getActiveTenant()).toBeNull();

    const resB = await withTenantTransaction(mock.pool, 'tenant-b', async (c) => {
      const r = await c.query('SELECT current_setting($1, true) AS tenant_id', ['app.tenant_id']);
      return r.rows[0].tenant_id;
    });
    expect(resB).toBe('tenant-b');
    expect(mock.getActiveTenant()).toBeNull();
    expect(mock.releases).toEqual([undefined, undefined]);
    expect(mock.calls.filter((c) => c.text.includes('set_config')).map((c) => c.params?.[0])).toEqual([
      'tenant-a',
      'tenant-b',
    ]);
  });

  it('rolls back and releases connection with error when work throws', async () => {
    const mock = createMockPool();
    await expect(
      withTenantTransaction(mock.pool, 'tenant-a', async () => {
        throw new Error('Constraint violation');
      })
    ).rejects.toThrow('Constraint violation');

    expect(mock.calls.map((c) => c.text)).toEqual([
      'BEGIN',
      `SELECT set_config('app.tenant_id', $1, true)`,
      'ROLLBACK',
    ]);
    expect(mock.getActiveTenant()).toBeNull();
    expect(mock.releases[0]).toBeInstanceOf(Error);
  });

  it('rejects invalid or empty tenant IDs before borrowing a pooled connection', async () => {
    const mock = createMockPool();
    await expect(withTenantTransaction(mock.pool, '', async () => 'x')).rejects.toThrow(/Invalid tenantId/);
    await expect(
      withTenantTransaction(mock.pool, "tenant-a'; DROP TABLE users;--", async () => 'x')
    ).rejects.toThrow(/Invalid tenantId/);
    expect(mock.calls.length).toBe(0);
  });
});
