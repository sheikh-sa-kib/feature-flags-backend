# Switchboard dashboard (Next.js standalone). Build context: the 04-feature-flags folder.
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/eval-core/package.json packages/eval-core/
COPY packages/sdk/package.json packages/sdk/
COPY apps/delivery/package.json apps/delivery/
COPY apps/dashboard/package.json apps/dashboard/
RUN npm ci -w apps/dashboard -w packages/eval-core --include-workspace-root --no-audit --no-fund
COPY packages/eval-core packages/eval-core
RUN npm -w packages/eval-core run build
COPY apps/dashboard apps/dashboard
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm -w apps/dashboard run build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0
COPY --from=build --chown=node:node /app/apps/dashboard/.next/standalone ./
COPY --from=build --chown=node:node /app/apps/dashboard/.next/static ./apps/dashboard/.next/static
USER node
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/sign-in >/dev/null || exit 1
CMD ["node", "apps/dashboard/server.js"]
