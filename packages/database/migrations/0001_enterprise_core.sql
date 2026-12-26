-- ShiVi AI Enterprise Core Migration 0001 (Expand-Only)
-- Target: PostgreSQL 16 + pgvector
-- Security: Tenant-scoped keys + FORCE ROW LEVEL SECURITY using non-owner role `shivi_app`
-- Session contract: Every transaction MUST execute `SET LOCAL app.tenant_id = '<tenant_id>';`

CREATE EXTENSION IF NOT EXISTS "pgcrypto";
CREATE EXTENSION IF NOT EXISTS "vector";

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'shivi_app') THEN
    CREATE ROLE shivi_app NOINHERIT LOGIN;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS organizations (
  tenant_id          VARCHAR(64) PRIMARY KEY,
  name               VARCHAR(255) NOT NULL,
  home_region        VARCHAR(32) NOT NULL,
  classification_cap VARCHAR(32) NOT NULL CHECK (classification_cap IN ('PUBLIC','INTERNAL','CONFIDENTIAL','RESTRICTED')),
  status             VARCHAR(32) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','SUSPENDED','OFFBOARDING')),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS organization_memberships (
  tenant_id              VARCHAR(64) NOT NULL REFERENCES organizations(tenant_id),
  principal_id           VARCHAR(128) NOT NULL,
  email                  VARCHAR(255) NOT NULL,
  role                   VARCHAR(32) NOT NULL CHECK (role IN ('SELLER','APPROVER','REVOPS','ADMIN','AUDITOR')),
  classification_ceiling VARCHAR(32) NOT NULL CHECK (classification_ceiling IN ('PUBLIC','INTERNAL','CONFIDENTIAL','RESTRICTED')),
  active                 BOOLEAN NOT NULL DEFAULT TRUE,
  revoked_at             TIMESTAMPTZ,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, principal_id)
);

CREATE TABLE IF NOT EXISTS opportunities (
  tenant_id        VARCHAR(64) NOT NULL REFERENCES organizations(tenant_id),
  external_id      VARCHAR(64) NOT NULL,
  name             VARCHAR(255) NOT NULL,
  currency         CHAR(3) NOT NULL DEFAULT 'USD',
  amount_minor     BIGINT NOT NULL CHECK (amount_minor >= 0),
  stage            VARCHAR(64) NOT NULL,
  probability_bps  INT NOT NULL CHECK (probability_bps BETWEEN 0 AND 10000),
  days_unchanged   INT NOT NULL DEFAULT 0,
  version          INT NOT NULL DEFAULT 1,
  booked_minor     BIGINT NOT NULL DEFAULT 0,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, external_id)
);

CREATE TABLE IF NOT EXISTS evidence_sources (
  tenant_id      VARCHAR(64) NOT NULL REFERENCES organizations(tenant_id),
  source_id      VARCHAR(64) NOT NULL,
  source_version VARCHAR(32) NOT NULL,
  classification VARCHAR(32) NOT NULL CHECK (classification IN ('PUBLIC','INTERNAL','CONFIDENTIAL','RESTRICTED')),
  allowed_roles  TEXT[] NOT NULL,
  excerpt        TEXT NOT NULL,
  content_hash   CHAR(64) NOT NULL,
  revoked        BOOLEAN NOT NULL DEFAULT FALSE,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, source_id, source_version)
);

CREATE TABLE IF NOT EXISTS workflow_definitions (
  workflow_id    VARCHAR(64) PRIMARY KEY,
  version        INT NOT NULL DEFAULT 1,
  name           VARCHAR(255) NOT NULL,
  risk_level     VARCHAR(4) NOT NULL CHECK (risk_level IN ('T0','T1','T2','T3','T4','T5')),
  active         BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS workflow_runs (
  run_id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            VARCHAR(64) NOT NULL REFERENCES organizations(tenant_id),
  workflow_id          VARCHAR(64) NOT NULL,
  resource_id          VARCHAR(64) NOT NULL,
  requested_by         VARCHAR(128) NOT NULL,
  idempotency_key      VARCHAR(128) NOT NULL,
  request_fingerprint  CHAR(64) NOT NULL,
  status               VARCHAR(32) NOT NULL CHECK (
    status IN ('PENDING','WAITING_APPROVAL','EXECUTING','RECONCILING','COMPLETED','REJECTED','CANCELLED','EXPIRED','PARTIAL_FAILURE','MANUAL_REVIEW','FAILED')
  ),
  state_version        INT NOT NULL DEFAULT 1,
  lease_owner          VARCHAR(128),
  lease_expires_at     TIMESTAMPTZ,
  fence_token          BIGINT NOT NULL DEFAULT 0,
  policy_version       VARCHAR(32) NOT NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, workflow_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS workflow_approvals (
  approval_id     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       VARCHAR(64) NOT NULL REFERENCES organizations(tenant_id),
  run_id          UUID NOT NULL REFERENCES workflow_runs(run_id),
  target_resource VARCHAR(64) NOT NULL,
  target_version  INT NOT NULL,
  proposed_diff   JSONB NOT NULL,
  proposal_hash   CHAR(64) NOT NULL,
  source_refs     JSONB NOT NULL,
  policy_version  VARCHAR(32) NOT NULL,
  expires_at      TIMESTAMPTZ NOT NULL,
  decision        VARCHAR(16) CHECK (decision IN ('APPROVE','REJECT','CANCEL')),
  decided_by      VARCHAR(128),
  decided_at      TIMESTAMPTZ,
  decision_reason TEXT,
  UNIQUE (tenant_id, run_id)
);

CREATE TABLE IF NOT EXISTS effect_receipts (
  receipt_id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id               VARCHAR(64) NOT NULL REFERENCES organizations(tenant_id),
  run_id                  UUID NOT NULL REFERENCES workflow_runs(run_id),
  effect_type             VARCHAR(64) NOT NULL,
  provider_idempotency_key VARCHAR(128) NOT NULL,
  remote_id               VARCHAR(128),
  status                  VARCHAR(32) NOT NULL CHECK (status IN ('PENDING','SUCCEEDED','AMBIGUOUS','FAILED','COMPENSATED')),
  verified_at             TIMESTAMPTZ,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, provider_idempotency_key)
);

CREATE TABLE IF NOT EXISTS outbox_events (
  seq              BIGSERIAL NOT NULL,
  event_id         UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id        VARCHAR(64) NOT NULL REFERENCES organizations(tenant_id),
  run_id           UUID NOT NULL,
  event_type       VARCHAR(64) NOT NULL,
  payload          JSONB NOT NULL,
  attempts         INT NOT NULL DEFAULT 0,
  next_attempt_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  delivered_at     TIMESTAMPTZ,
  dead_lettered_at TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, seq),
  UNIQUE (tenant_id, event_id)
);

CREATE TABLE IF NOT EXISTS inbox_events (
  tenant_id    VARCHAR(64) NOT NULL REFERENCES organizations(tenant_id),
  consumer     VARCHAR(64) NOT NULL,
  event_id     UUID NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, consumer, event_id)
);

CREATE TABLE IF NOT EXISTS evidence_ledger (
  tenant_id     VARCHAR(64) NOT NULL REFERENCES organizations(tenant_id),
  seq           BIGINT NOT NULL,
  record_id     UUID NOT NULL DEFAULT gen_random_uuid(),
  run_id        UUID,
  actor_id      VARCHAR(128) NOT NULL,
  action        VARCHAR(128) NOT NULL,
  risk_level    VARCHAR(4) NOT NULL,
  policy_result VARCHAR(32) NOT NULL,
  payload       JSONB NOT NULL,
  previous_hash CHAR(64) NOT NULL,
  hash          CHAR(64) NOT NULL,
  trace_id      VARCHAR(64),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, seq),
  UNIQUE (tenant_id, record_id)
);

CREATE TABLE IF NOT EXISTS opportunity_projections (
  tenant_id           VARCHAR(64) NOT NULL REFERENCES organizations(tenant_id),
  external_id         VARCHAR(64) NOT NULL,
  projection_version  INT NOT NULL DEFAULT 1,
  weighted_minor      BIGINT NOT NULL,
  booked_minor        BIGINT NOT NULL DEFAULT 0,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, external_id)
);

-- Enforce tenant Row-Level Security across every tenant-owned table
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'organization_memberships',
    'opportunities',
    'evidence_sources',
    'workflow_runs',
    'workflow_approvals',
    'effect_receipts',
    'outbox_events',
    'inbox_events',
    'evidence_ledger',
    'opportunity_projections'
  ]
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_%I ON %I', tbl, tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_%I ON %I USING (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')) WITH CHECK (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), ''''))',
      tbl, tbl
    );
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO shivi_app', tbl);
  END LOOP;
END $$;

REVOKE UPDATE, DELETE ON evidence_ledger FROM shivi_app;
