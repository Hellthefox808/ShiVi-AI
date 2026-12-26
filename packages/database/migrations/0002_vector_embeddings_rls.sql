-- ShiVi Forward Migration 0002 — Multi-Tenant Vector Embeddings RLS
-- Adds `vector_embeddings` with FORCE ROW LEVEL SECURITY for restricted role `shivi_app`.

CREATE TABLE IF NOT EXISTS vector_embeddings (
  embedding_id   VARCHAR(128) NOT NULL,
  tenant_id      VARCHAR(64) NOT NULL,
  document_id    VARCHAR(128) NOT NULL,
  classification VARCHAR(32) NOT NULL CHECK (classification IN ('PUBLIC','INTERNAL','CONFIDENTIAL','RESTRICTED')),
  allowed_roles  TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  content        TEXT NOT NULL,
  embedding      vector(1536) NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, embedding_id)
);

ALTER TABLE vector_embeddings ENABLE ROW LEVEL SECURITY;
ALTER TABLE vector_embeddings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_vector_embeddings ON vector_embeddings;
CREATE POLICY tenant_isolation_vector_embeddings ON vector_embeddings
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), ''));
GRANT SELECT, INSERT, UPDATE, DELETE ON vector_embeddings TO shivi_app;
