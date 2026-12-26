/**
 * ShiVi PostgreSQL RLS Transaction Helper
 * Enforces transaction-local `app.tenant_id` context matching `migrations/0001_enterprise_core.sql`
 * so pooled connections can never leak tenant scope across requests.
 */

export interface PgQueryableClient {
  query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  release(err?: Error | boolean): void;
}

export interface PgPoolLike {
  connect(): Promise<PgQueryableClient>;
}

const TENANT_ID_PATTERN = /^[a-zA-Z0-9._:-]{1,64}$/;

export function assertValidTenantId(tenantId: string): void {
  if (typeof tenantId !== 'string' || !TENANT_ID_PATTERN.test(tenantId)) {
    throw new Error(`Invalid tenantId for RLS transaction context: '${String(tenantId)}'.`);
  }
}

export async function withTenantTransaction<T>(
  pool: PgPoolLike,
  tenantId: string,
  work: (client: PgQueryableClient) => Promise<T>
): Promise<T> {
  assertValidTenantId(tenantId);
  const client = await pool.connect();
  let began = false;
  let txError: unknown;
  try {
    await client.query('BEGIN');
    began = true;
    // Third arg `true` makes the setting strictly transaction-local (cleared on COMMIT/ROLLBACK)
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    txError = err;
    if (began) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Preserve original failure; release(true) below marks pooled connection broken
      }
    }
    throw err;
  } finally {
    client.release(txError instanceof Error ? txError : undefined);
  }
}
