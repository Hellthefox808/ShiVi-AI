/**
 * ShiVi X100+ Database — PostgreSQL Pool, PgVector & Schema Migration Engine
 * Standard: SAD v2.0 §24, TDA v1.1 §155
 */

import { Pool, PoolConfig } from 'pg';
import { DatabaseSchemaRepository } from './schema.js';
import { withTenantTransaction } from './tenant-tx.js';

export interface PostgresConfig extends PoolConfig {
  connectionString?: string;
}

export interface VectorSearchResult {
  embeddingId: string;
  tenantId: string;
  documentId: string;
  classification: string;
  allowedRoles: string[];
  content: string;
  similarityScore: number;
}

export class PostgresPoolAdapter {
  private static pool: Pool | null = null;
  public static isConnected = false;

  public static async connect(config?: PostgresConfig): Promise<boolean> {
    if (this.pool) return true;
    
    this.pool = new Pool({
      connectionString: process.env.DATABASE_URL || config?.connectionString,
      max: config?.max || 20,
      ssl: config?.ssl,
    });

    try {
      await this.pool.query('SELECT 1');
      this.isConnected = true;
      return true;
    } catch (err) {
      console.error('ShiVi DB Error: Failed to connect to PostgreSQL', err);
      return false;
    }
  }

  public static async runMigrations(): Promise<{ success: boolean; executedDDL: string }> {
    if (!this.pool) await this.connect();
    
    const ddl = DatabaseSchemaRepository.getPostgresDDL();
    try {
      await this.pool!.query(ddl);
      return {
        success: true,
        executedDDL: ddl,
      };
    } catch (err) {
      console.error('ShiVi DB Error: Migration failed', err);
      return {
        success: false,
        executedDDL: '',
      };
    }
  }

  /**
   * Insert vector embedding into multi-tenant vector table inside a tenant-scoped RLS transaction
   */
  public static async insertVector(
    embeddingId: string,
    tenantId: string,
    documentId: string,
    classification: string,
    allowedRoles: string[],
    content: string,
    vector: number[]
  ): Promise<void> {
    if (!this.pool) await this.connect();

    const vectorStr = `[${vector.join(',')}]`;

    await withTenantTransaction(this.pool!, tenantId, async (client) => {
      await client.query(
        `INSERT INTO vector_embeddings
         (embedding_id, tenant_id, document_id, classification, allowed_roles, content, embedding)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [embeddingId, tenantId, documentId, classification, allowedRoles, content, vectorStr]
      );
    });
  }

  /**
   * Execute cosine similarity search inside a tenant-scoped RLS transaction
   */
  public static async searchVectors(
    tenantId: string,
    queryVector: number[],
    userRoles: string[],
    topK: number = 5
  ): Promise<VectorSearchResult[]> {
    if (!this.pool) await this.connect();

    const vectorStr = `[${queryVector.join(',')}]`;

    return withTenantTransaction(this.pool!, tenantId, async (client) => {
      const result = await client.query(
        `SELECT
           embedding_id,
           tenant_id,
           document_id,
           classification,
           allowed_roles,
           content,
           1 - (embedding <=> $1) as similarity_score
         FROM vector_embeddings
         WHERE tenant_id = $2
           AND allowed_roles && $3
         ORDER BY embedding <=> $1
         LIMIT $4`,
        [vectorStr, tenantId, userRoles, topK]
      );

      return result.rows.map((row) => ({
        embeddingId: String(row.embedding_id),
        tenantId: String(row.tenant_id),
        documentId: String(row.document_id),
        classification: String(row.classification ?? 'INTERNAL'),
        allowedRoles: Array.isArray(row.allowed_roles) ? (row.allowed_roles as string[]) : [],
        content: String(row.content),
        similarityScore: Number(Number(row.similarity_score).toFixed(4)),
      }));
    });
  }

  public static async resetVectorStorage(): Promise<void> {
    if (!this.pool) await this.connect();
    await this.pool!.query(`TRUNCATE TABLE vector_embeddings`);
  }
}
