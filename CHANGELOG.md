# Changelog

All notable changes are tracked accurately against verified Git commits.

## Unreleased (`fix/ci-dag-and-vercel`)
- Added `scripts/build-workspace.mjs` (zero-cycle 6-wave topological DAG build across all 165 packages) fixing fresh-clone `TS6059` (`rootDir`) errors in GitHub Actions and Vercel.
- Fixed `TS5055` self-imports in `services/audit/src/__tests__/compliance-oversight.test.ts` and `services/policy/src/__tests__/policy-engine.test.ts`.
- Upgraded GitHub Actions to `actions/checkout@v5`, `actions/setup-node@v5`, and `actions/cache@v5` for native Node 24 LTS, and enabled `push` CI triggers for `fix/**`.
- Configured `vercel.json` (`buildCommand`, `outputDirectory: "public"`), added `public/favicon.svg` + `public/favicon.ico`, and fixed `index.html` (removed hardcoded `localhost:3000`, fake `Math.random()` SHA-256 ledger hashes, fake `100%`/`152 vectors` claims, fake SSO alert, and `innerHTML` XSS).
- Added `.env.example`, `CONTRIBUTING.md`, `.github/CODEOWNERS`, PR template, and bug report issue template; bumped `package.json` `engines.node` to `>=24.0.0`.

## `cf4b4c5` — Merge PR #1 (`enterprise/phase0-2-hardening`)
- Phase 0–2 hardening: real evaluation harness (`E01–E07`), strict `TransitionEvidence` lifecycle gate, fail-closed `AgentExecutor`, RS256 OIDC verifier, canonical action matrix, durable stalled-deal control plane (`DEAL-101`, `R01–R16`), authenticated SSE `R11` with 20-cycle teardown, `EventWorker` `R16` outbox recovery, `withTenantTransaction` + `0001`/`0002` PostgreSQL RLS migrations, unified `POST /api/v1/workflows/execute`, browser-verified `deal-workspace.html`, Node 24 LTS `Dockerfile`/`ci.yml`, and K8s/Helm hardening.
