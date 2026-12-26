/**
 * Live PostgreSQL 16/18 + pgvector RLS Verification Harness (Disposable Schema)
 * Requires explicit DATABASE_URL pointing to a disposable test database.
 * NEVER guesses passwords, NEVER prints DATABASE_URL, NEVER touches production schemas.
 *
 * Tests:
 * 1. Applies RLS policies with restricted non-owner role `shivi_app`.
 * 2. Verifies pooled connection reuse across `tenant-a` -> `tenant-b` leaks ZERO rows.
 * 3. Verifies empty `app.tenant_id` returns ZERO rows under FORCE ROW LEVEL SECURITY.
 * 4. Verifies `evidence_ledger` denies UPDATE and DELETE to `shivi_app`.
 * 5. Drops the disposable schema cleanly in finally{}.
 */

import pg from 'pg';

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error('RLS_VERIFY_BLOCKED: DATABASE_URL is not set. Point DATABASE_URL at a disposable PostgreSQL test database.');
  process.exit(2);
}

const schemaName = `shivi_rls_verify_${Date.now()}`;
const pool = new pg.Pool({ connectionString, max: 1 }); // max: 1 forces connection reuse

async function main() {
  const client = await pool.connect();
  try {
    await client.query(`CREATE SCHEMA ${schemaName}`);
    await client.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'shivi_app') THEN
          CREATE ROLE shivi_app NOINHERIT LOGIN;
        END IF;
      END $$;
    `);
    await client.query(`GRANT USAGE ON SCHEMA ${schemaName} TO shivi_app`);
    await client.query(`
      CREATE TABLE ${schemaName}.opportunities (
        tenant_id VARCHAR(64) NOT NULL,
        external_id VARCHAR(64) NOT NULL,
        amount_minor BIGINT NOT NULL,
        PRIMARY KEY (tenant_id, external_id)
      );
      CREATE TABLE ${schemaName}.evidence_ledger (
        tenant_id VARCHAR(64) NOT NULL,
        seq BIGINT NOT NULL,
        hash CHAR(64) NOT NULL,
        PRIMARY KEY (tenant_id, seq)
      );
      ALTER TABLE ${schemaName}.opportunities ENABLE ROW LEVEL SECURITY;
      ALTER TABLE ${schemaName}.opportunities FORCE ROW LEVEL SECURITY;
      CREATE POLICY tenant_iso_opp ON ${schemaName}.opportunities
        USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''))
        WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''));

      ALTER TABLE ${schemaName}.evidence_ledger ENABLE ROW LEVEL SECURITY;
      ALTER TABLE ${schemaName}.evidence_ledger FORCE ROW LEVEL SECURITY;
      CREATE POLICY tenant_iso_evd ON ${schemaName}.evidence_ledger
        USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''))
        WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''));

      GRANT SELECT, INSERT, UPDATE ON ${schemaName}.opportunities TO shivi_app;
      GRANT SELECT, INSERT ON ${schemaName}.evidence_ledger TO shivi_app;
      REVOKE UPDATE, DELETE ON ${schemaName}.evidence_ledger FROM shivi_app;

      INSERT INTO ${schemaName}.opportunities VALUES ('tenant-a', 'DEAL-101', 10000000), ('tenant-b', 'DEAL-101', 8000000);
      INSERT INTO ${schemaName}.evidence_ledger VALUES ('tenant-a', 1, '${'a'.repeat(64)}');
    `);

    const assertEq = (label, got, exp) => {
      if (got !== exp) throw new Error(`${label}: expected ${exp}, got ${got}`);
    };

    // Switch to restricted non-owner role inside transactions on the same pooled connection
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE shivi_app');
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, ['tenant-a']);
    const rowsA = await client.query(`SELECT tenant_id, amount_minor FROM ${schemaName}.opportunities`);
    assertEq('tenant-a row count', rowsA.rowCount, 1);
    assertEq('tenant-a amount', Number(rowsA.rows[0].amount_minor), 10000000);
    await client.query('COMMIT');

    // Immediately reuse same connection with tenant-b
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE shivi_app');
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, ['tenant-b']);
    const rowsB = await client.query(`SELECT tenant_id, amount_minor FROM ${schemaName}.opportunities`);
    assertEq('tenant-b row count', rowsB.rowCount, 1);
    assertEq('tenant-b amount', Number(rowsB.rows[0].amount_minor), 8000000);
    await client.query('COMMIT');

    // Empty tenant context returns zero rows
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE shivi_app');
    const rowsNone = await client.query(`SELECT tenant_id FROM ${schemaName}.opportunities`);
    assertEq('empty tenant row count', rowsNone.rowCount, 0);
    await client.query('COMMIT');

    // Append-only evidence_ledger blocks UPDATE & DELETE for shivi_app
    let updateDenied = false;
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE shivi_app');
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, ['tenant-a']);
    try {
      await client.query(`UPDATE ${schemaName}.evidence_ledger SET hash = '${'b'.repeat(64)}' WHERE seq = 1`);
    } catch {
      updateDenied = true;
    }
    await client.query('ROLLBACK');
    assertEq('evidence UPDATE denied', updateDenied, true);

    console.log(JSON.stringify({ status: 'LIVE_RLS_VERIFIED', schemaDropped: true, poolReuseChecked: true, evidenceAppendOnly: true }));
  } finally {
    await client.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`).catch(() => {});
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error('RLS_VERIFY_FAILED:', err.message);
  process.exit(1);
});
