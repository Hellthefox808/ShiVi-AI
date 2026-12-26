/**
 * ShiVi X100+ AI SDK — Enterprise RAG & ACL Retrieval Pipeline
 * Standard: SAD v2.0 §21, TDA v1.1 §65
 */

import { TenancyContext, TenancyManager, DataClassification } from '@shivi/kernel';

export interface VectorDocumentChunk {
  documentId: string;
  chunkId: string;
  tenantId: string;
  classification: DataClassification;
  allowedRoles: string[];
  content: string;
  vectorEmbedding: number[];
  similarityScore?: number;
}

export class VectorRetrievalEngine {
  /**
   * Calculate cosine similarity between two equal-length numeric vectors
   */
  public static calculateCosineSimilarity(vecA: number[], vecB: number[]): number {
    if (vecA.length === 0 || vecB.length === 0 || vecA.length !== vecB.length) {
      return 0;
    }
    let dotProduct = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < vecA.length; i++) {
      dotProduct += vecA[i] * vecB[i];
      normA += vecA[i] * vecA[i];
      normB += vecB[i] * vecB[i];
    }
    if (normA === 0 || normB === 0) return 0;
    return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
  }

  /**
   * Index document chunk into vector index
   */
  public static async indexDocument(chunk: VectorDocumentChunk): Promise<void> {
    const { PostgresPoolAdapter } = await import('@shivi/database');
    await PostgresPoolAdapter.insertVector(
      chunk.chunkId,
      chunk.tenantId,
      chunk.documentId,
      chunk.classification,
      chunk.allowedRoles,
      chunk.content,
      chunk.vectorEmbedding
    );
  }

  /**
   * Search vector index with tenant boundary, classification ACL, role filtering, and similarity ranking
   */
  public static async queryVectorIndex(
    tenancyContext: TenancyContext,
    userRoles: string[],
    queryVector: number[],
    topK: number = 5
  ): Promise<VectorDocumentChunk[]> {
    const { PostgresPoolAdapter } = await import('@shivi/database');

    // Over-fetch before post-filtering by classification & role ACL so higher-ranked restricted chunks
    // do not starve authorized results, then slice back to topK.
    const fetchLimit = Math.max(topK * 4, 20);
    const rawResults = await PostgresPoolAdapter.searchVectors(
      tenancyContext.tenantId,
      queryVector,
      userRoles,
      fetchLimit
    );

    const filtered = rawResults.filter((res) => {
      if (res.tenantId !== tenancyContext.tenantId) {
        return false;
      }

      const classification = (res.classification || 'INTERNAL') as DataClassification;
      if (!TenancyManager.validateClassificationAccess(tenancyContext, classification)) {
        return false;
      }

      if (res.allowedRoles.length > 0 && !userRoles.some((role) => res.allowedRoles.includes(role))) {
        return false;
      }

      return true;
    });

    return filtered.slice(0, topK).map((res) => ({
      documentId: res.documentId,
      chunkId: res.embeddingId,
      tenantId: res.tenantId,
      classification: (res.classification || 'INTERNAL') as DataClassification,
      allowedRoles: res.allowedRoles,
      content: res.content,
      vectorEmbedding: [],
      similarityScore: res.similarityScore,
    }));
  }

  /**
   * Reset vector index (for test isolation; requires Postgres truncation in DB-backed mode)
   */
  public static resetIndex(): void {
    // Requires PostgresPoolAdapter.resetVectorStorage() when running against a live DB.
  }
}
