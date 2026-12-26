## Summary
Describe the root cause, scope, and customer/operator-visible behavior change.

## Verification Evidence (attach exact command output)
- [ ] `pnpm run build` (6-wave topological DAG)
- [ ] `pnpm run typecheck`
- [ ] `pnpm --filter @shivi/app-web run check:entry`
- [ ] `pnpm exec vitest run`
- [ ] Live DB/RLS (`verify:rls`), Redis, or browser checks (or explicitly marked `BLOCKED` / `NOT RUN`)

## Safety Checklist
- [ ] Zero secrets, `.env*`, tokens, or local user paths committed
- [ ] No simulated success, suppressed errors, or unverified readiness claims
- [ ] Preserves `/api/v1` compatibility and tenant isolation
