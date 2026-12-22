# Switchboard API (management + SDK delivery/SSE), worker and migrations: one image, three commands.
# Build context: the 04-feature-flags folder.
FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/eval-core/package.json packages/eval-core/
COPY packages/sdk/package.json packages/sdk/
COPY apps/delivery/package.json apps/delivery/
COPY apps/dashboard/package.json apps/dashboard/
# shortcut: devDependencies kept because the API runs TypeScript through tsx; bundle with tsup to slim it
RUN npm ci -w apps/delivery -w packages/eval-core --include-workspace-root --no-audit --no-fund && npm cache clean --force
COPY packages/eval-core packages/eval-core
RUN npm -w packages/eval-core run build
COPY apps/delivery apps/delivery
ENV NODE_ENV=production
USER node
EXPOSE 4500
HEALTHCHECK --interval=15s --timeout=3s --start-period=15s --retries=3 \
  CMD wget -qO- http://127.0.0.1:4500/healthz >/dev/null || exit 1
WORKDIR /app/apps/delivery
CMD ["node", "--import", "tsx", "src/server.ts"]
