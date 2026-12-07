# MUSE: server, worker and web app in one container. Needs a Postgres 17 database (see compose.yaml).
FROM node:22-alpine
# pg_dump/pg_restore matching Postgres 17 for backups; fpcalc (chromaprint) for audio fingerprints.
RUN apk add --no-cache postgresql17-client chromaprint && corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json ./
COPY packages packages
COPY apps apps
RUN CI=true pnpm install --frozen-lockfile && pnpm build && CI=true pnpm install --frozen-lockfile --prod && rm -rf /root/.cache /root/.local/share/pnpm
ENV NODE_ENV=production HOST=0.0.0.0 PORT=4000
EXPOSE 4000
USER node
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:4000/api/health').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
CMD ["node", "apps/server/src/main.ts"]
