# Scalia HR worker — production image (pg-boss consumer).
# Build from the repo root:  docker build -f apps/worker/Dockerfile .
# No build arguments and no secrets: WORKER_DATABASE_URL and the email settings
# are read at runtime.

ARG NODE_IMAGE=node:22-alpine
ARG TURBO_VERSION=2.11.17

FROM ${NODE_IMAGE} AS base
WORKDIR /repo

# ─── Prune the monorepo to @scaliahr/worker ──────────────────────────────────
FROM base AS pruner
ARG TURBO_VERSION
COPY . .
RUN npx --yes "turbo@${TURBO_VERSION}" prune @scaliahr/worker --docker

# ─── Build with dev dependencies ─────────────────────────────────────────────
FROM base AS builder
COPY --from=pruner /repo/out/json/ ./
COPY --from=pruner /repo/out/package-lock.json ./package-lock.json
RUN npm ci --no-audit --no-fund
COPY --from=pruner /repo/out/full/ ./
# turbo prune copies workspaces only; the shared compiler options live at the root.
COPY --from=pruner /repo/tsconfig.base.json ./tsconfig.base.json
RUN npm run build -w @scaliahr/email && npm run build -w @scaliahr/storage && npm run build -w @scaliahr/worker

# ─── Production dependencies only ────────────────────────────────────────────
FROM base AS deps
COPY --from=pruner /repo/out/json/ ./
COPY --from=pruner /repo/out/package-lock.json ./package-lock.json
RUN npm ci --omit=dev --no-audit --no-fund && mkdir -p packages/email/node_modules packages/storage/node_modules

# ─── Runtime: compiled worker, non-root ──────────────────────────────────────
FROM ${NODE_IMAGE} AS runner
WORKDIR /app
ENV NODE_ENV=production
COPY --from=deps /repo/node_modules ./node_modules
# node_modules/@scaliahr/email links to packages/email (D20).
COPY --from=deps /repo/packages/email/node_modules ./packages/email/node_modules
COPY --from=builder /repo/packages/email/package.json ./packages/email/package.json
COPY --from=builder /repo/packages/email/dist ./packages/email/dist
# node_modules/@scaliahr/storage links to packages/storage (D75, PR 7a).
COPY --from=deps /repo/packages/storage/node_modules ./packages/storage/node_modules
COPY --from=builder /repo/packages/storage/package.json ./packages/storage/package.json
COPY --from=builder /repo/packages/storage/dist ./packages/storage/dist
# Per-tenant exports (D23) go to the volume mounted here; node must own it.
RUN mkdir -p /backups && chown node:node /backups
COPY --from=builder /repo/apps/worker/package.json ./apps/worker/package.json
COPY --from=builder /repo/apps/worker/dist ./apps/worker/dist
USER node
WORKDIR /app/apps/worker
CMD ["node", "dist/index.js"]
