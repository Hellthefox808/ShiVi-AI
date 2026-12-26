/**
 * ShiVi System 12: Enterprise Search & Governed RAG Pipeline Domain Engine
 * Standard: SAD v2.0 §21, TDA v1.1 §65, FTL System 12
 */

import { TenancyContext, TenancyManager } from '@shivi/kernel';
import { VectorRetrievalEngine, VectorDocumentChunk } from '@shivi/ai-sdk';
import { Logger } from '@shivi/telemetry';

export interface SearchQuery {
  tenantId: string;
  queryText: string;
  queryVector: number[];
  userRoles: string[];
  topK?: number;
}

export interface SearchResult {
  queryText: string;
  tenantId: string;
  totalHits: number;
  chunks: VectorDocumentChunk[];
  executedAt: number;
}

export class EnterpriseSearchDomainEngine {
  /**
   * Execute enterprise search with multi-tenant isolation and ACL role filters
   */
  public static async executeSearch(query: SearchQuery): Promise<SearchResult> {
    const tenancyCtx: TenancyContext | undefined = TenancyManager.getTenant(query.tenantId);
    if (!tenancyCtx) {
      throw new Error(`TENANT_NOT_FOUND: Tenant '${query.tenantId}' is not registered.`);
    }

    Logger.info(`[System 12: Enterprise Search] Query '${query.queryText}' for tenant '${query.tenantId}'`);

    const chunks = await VectorRetrievalEngine.queryVectorIndex(
      tenancyCtx,
      query.userRoles,
      query.queryVector,
      query.topK ?? 5
    );

    return {
      queryText: query.queryText,
      tenantId: query.tenantId,
      totalHits: chunks.length,
      chunks,
      executedAt: Date.now(),
    };
  }
}
