import { describe, it, expect, vi } from 'vitest';
import { EnterpriseSearchDomainEngine } from '../index.js';
import { VectorRetrievalEngine } from '@shivi/ai-sdk';

interface StoredVector {
  embeddingId: string;
  tenantId: string;
  documentId: string;
  classification: string;
  allowedRoles: string[];
  content: string;
  vector: number[];
}

const mockVectors: StoredVector[] = [];

vi.mock('@shivi/database', () => ({
  PostgresPoolAdapter: {
    insertVector: async (
      embeddingId: string,
      tenantId: string,
      documentId: string,
      classification: string,
      allowedRoles: string[],
      content: string,
      vector: number[]
    ) => {
      mockVectors.push({ embeddingId, tenantId, documentId, classification, allowedRoles, content, vector });
    },
    searchVectors: async (tenantId: string, queryVector: number[], userRoles: string[], topK: number = 5) => {
      return mockVectors
        .filter((v) => v.tenantId === tenantId && v.allowedRoles.some((r) => userRoles.includes(r)))
        .map((v) => ({
          embeddingId: v.embeddingId,
          tenantId: v.tenantId,
          documentId: v.documentId,
          classification: v.classification,
          allowedRoles: v.allowedRoles,
          content: v.content,
          similarityScore: Number(VectorRetrievalEngine.calculateCosineSimilarity(queryVector, v.vector).toFixed(4)),
        }))
        .sort((a, b) => b.similarityScore - a.similarityScore)
        .slice(0, topK);
    },
  },
}));

describe('ShiVi System 12: Enterprise Search Domain Suite', () => {
  it('should execute search and return authorized vector chunks', async () => {
    mockVectors.length = 0;
    VectorRetrievalEngine.resetIndex();
    await VectorRetrievalEngine.indexDocument({
      documentId: 'doc-search-1',
      chunkId: 'chk-s1',
      tenantId: 'tenant-search-1',
      classification: 'INTERNAL',
      allowedRoles: ['analyst'],
      content: 'Quarterly financial report details',
      vectorEmbedding: [1, 0, 0],
    });

    const res = await EnterpriseSearchDomainEngine.executeSearch({
      tenantId: 'tenant-search-1',
      queryText: 'financial results',
      queryVector: [1, 0, 0],
      userRoles: ['analyst'],
    });

    expect(res.totalHits).toBe(1);
    expect(res.chunks[0].chunkId).toBe('chk-s1');
  });
});
