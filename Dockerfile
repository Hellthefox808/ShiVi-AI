# Multi-stage production Dockerfile for ShiVi Enterprise Platform
# Node.js 24 LTS (Maintenance LTS until April 30, 2028; replaces EOL Node.js 20)
FROM node:24-alpine AS base
WORKDIR /app
RUN npm install -g pnpm@9.15.9

# Dependencies stage — include all workspace manifests declared in pnpm-workspace.yaml
FROM base AS dependencies
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY tsconfig.base.json ./
COPY contracts/ ./contracts/
COPY packages/ ./packages/
COPY domains/ ./domains/
COPY services/ ./services/
COPY workers/ ./workers/
COPY apps/ ./apps/
COPY frontend/ ./frontend/
RUN pnpm install --frozen-lockfile

# Build stage — compile all packages in topological DAG order, then prune devDependencies safely in place
FROM dependencies AS builder
COPY . .
RUN node scripts/build-workspace.mjs && pnpm prune --prod --config.confirm-modules-purge=false

# Production runner stage — non-root user, pruned runtime dependencies, minimal attack surface
FROM base AS runner
ENV NODE_ENV=production
ENV PORT=3000
WORKDIR /app

COPY --from=builder --chown=node:node /app/package.json ./
COPY --from=builder --chown=node:node /app/pnpm-workspace.yaml ./
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/contracts ./contracts
COPY --from=builder --chown=node:node /app/packages ./packages
COPY --from=builder --chown=node:node /app/domains ./domains
COPY --from=builder --chown=node:node /app/services ./services
COPY --from=builder --chown=node:node /app/workers ./workers
COPY --from=builder --chown=node:node /app/apps ./apps
COPY --from=builder --chown=node:node /app/frontend ./frontend
COPY --from=builder --chown=node:node /app/public ./public

# Run as non-root node user for SecOps compliance
USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://127.0.0.1:3000/livez || exit 1

CMD ["node", "apps/kernel-api/dist/server.js"]
