# Contributing to ShiVi

## Prerequisites
- **Node.js >= 24 LTS** (Maintenance LTS through April 30, 2028)
- **pnpm 9.15.9**
- Optional for live integration tests: Docker Desktop or PostgreSQL 16+ with `pgvector` and Redis 7+.

## Required Local Checks
```bash
pnpm install --frozen-lockfile
pnpm run build            # 6-wave topological DAG build across 165 workspace packages
pnpm run typecheck        # tsc --noEmit across all workspace packages
pnpm --filter @shivi/app-web run check:entry
pnpm exec vitest run      # Unit & local integration suites
```

## Security & Quality Rules
- Never commit `.env*`, API keys, private keys, or personal local paths (`C:\Users\...`).
- Never use `git add .` blindly — stage reviewed paths only and verify with `git diff --cached --name-only`.
- Use a GitHub `@users.noreply.github.com` email address so `GH007` email privacy stays enabled.
- Never replace failing checks with fake passes, mocked success in production paths, or unverified readiness badges.
- Keep ordinary Vitest unit tests separate from live AI evaluation reports (`AgentEvaluationHarness.runEvaluation`).
