# Canonical Action Matrix & Authorization Policy

Reconciles `services/policy` effects with `packages/kernel` `T0–T5` risk tiers. Source of truth: [action-matrix.ts](file:///c:/Users/ravir/Desktop/PROJECT/Project/ShiVi/packages/kernel/src/action-matrix.ts).

**Invariants**
1. **Fail closed**: Any unmapped `(action, resourceType)` pair returns `DENY`.
2. **Highest restriction wins** across role, classification ceiling, region, resource, and policy overrides (`ALLOW < REDACT < REQUIRE_APPROVAL < ESCALATE < DENY`).
3. **Separation of duties**: `CREATE_CRM_TASK`, `UPDATE_CRM_STAGE`, `MERGE_CRM_CONTACTS`, and `SEND_OUTBOUND_EMAIL` require an independent approver (`decidedBy !== requestedBy`).

| Action | Resource Type | Risk Tier | Default Effect | Allowed Roles | Independent Approver | Max Classification |
|---|---|---|---|---|---|---|
| `READ_OPPORTUNITY` | `OPPORTUNITY` | `T0` | `ALLOW` | `SELLER`, `APPROVER`, `REVOPS`, `ADMIN`, `AUDITOR` | No | `CONFIDENTIAL` |
| `READ_EVIDENCE` | `EVIDENCE` | `T0` | `ALLOW` | `SELLER`, `APPROVER`, `REVOPS`, `ADMIN`, `AUDITOR` | No | `CONFIDENTIAL` |
| `PROPOSE_DEAL_RECOVERY` | `OPPORTUNITY` | `T1` | `ALLOW` | `SELLER`, `REVOPS`, `ADMIN` | No | `CONFIDENTIAL` |
| `CREATE_CRM_TASK` | `CRM_TASK` | `T3` | `REQUIRE_APPROVAL` | `SELLER`, `APPROVER`, `REVOPS`, `ADMIN` | Yes | `CONFIDENTIAL` |
| `UPDATE_CRM_STAGE` | `OPPORTUNITY` | `T3` | `REQUIRE_APPROVAL` | `SELLER`, `APPROVER`, `REVOPS`, `ADMIN` | Yes | `CONFIDENTIAL` |
| `MERGE_CRM_CONTACTS` | `CRM_CONTACT` | `T3` | `REQUIRE_APPROVAL` | `REVOPS`, `ADMIN` | Yes | `CONFIDENTIAL` |
| `DECIDE_APPROVAL` | `APPROVAL` | `T3` | `ALLOW` | `APPROVER`, `ADMIN` | Yes | `CONFIDENTIAL` |
| `SEND_OUTBOUND_EMAIL` | `EMAIL` | `T4` | `REQUIRE_APPROVAL` | `SELLER`, `APPROVER`, `ADMIN` | Yes | `INTERNAL` |
| `BULK_DELETE_CRM` | `CRM_CONTACT` | `T5` | `DENY` | `ADMIN` | Yes | `RESTRICTED` |
