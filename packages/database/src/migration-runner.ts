/**
 * ShiVi Database Migration Runner (expand-only versioned SQL migrations)
 * Applies files under `packages/database/migrations/*.sql` transactionally against PostgreSQL.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';

export async function runSqlMigrations(connectionString: string, migrationsDir?: string): Promise<string[]> {
  const dir =
    migrationsDir ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../migrations');
  if (!fs.existsSync(dir)) {
    throw new Error(`Migrations directory not found: ${dir}`);
  }

  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  const pool = new Pool({ connectionString });
  const applied: string[] = [];

  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename VARCHAR(255) PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    const existing = await pool.query<{ filename: string }>('SELECT filename FROM schema_migrations');
    const seen = new Set(existing.rows.map((r) => r.filename));

    for (const file of files) {
      if (seen.has(file)) continue;
      const sql = fs.readFileSync(path.join(dir, file), 'utf8');
      const client = await pool.connect();
      let txError: unknown;
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [file]);
        await client.query('COMMIT');
        applied.push(file);
      } catch (err) {
        txError = err;
        try {
          await client.query('ROLLBACK');
        } catch {
          // Preserve original migration failure if connection broke mid-transaction
        }
        throw err;
      } finally {
        client.release(txError instanceof Error ? txError : undefined);
      }
    }
    return applied;
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && process.argv[1].endsWith('migration-runner.js')) {
  const conn = process.env.DATABASE_URL;
  if (!conn) {
    console.error('DATABASE_URL is required to run migrations.');
    process.exit(1);
  }
  runSqlMigrations(conn)
    .then((applied) => {
      console.log(`Applied ${applied.length} migration(s):`, applied);
    })
    .catch((err) => {
      console.error('Migration failed:', err);
      process.exit(1);
    });
}
