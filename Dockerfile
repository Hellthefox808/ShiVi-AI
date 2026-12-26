# Multi-stage production Dockerfile for ShiVi X100+ Enterprise Platform
FROM node:20-alpine AS base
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

# Build stage
FROM dependencies AS builder
COPY . .
RUN pnpm --recursive run build

# Production runner stage
FROM base AS runner
ENV NODE_ENV=production
ENV PORT=3000
WORKDIR /app

COPY --from=builder /app/package.json ./
COPY --from=builder /app/pnpm-workspace.yaml ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/contracts ./contracts
COPY --from=builder /app/packages ./packages
COPY --from=builder /app/domains ./domains
COPY --from=builder /app/services ./services
COPY --from=builder /app/workers ./workers
COPY --from=builder /app/apps ./apps
COPY --from=builder /app/frontend ./frontend
COPY --from=builder /app/public ./public

# Run as non-root node user for SecOps compliance
USER node

EXPOSE 3000

CMD ["node", "apps/kernel-api/dist/server.js"]
