# Muse 360: server, worker, and web app in one container. Needs a Postgres 17 database (see compose.yaml).
FROM --platform=$BUILDPLATFORM node:24-alpine AS builder
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json ./
COPY packages packages
COPY apps apps
RUN CI=true pnpm install --frozen-lockfile \
 && pnpm build \
 && CI=true pnpm install --frozen-lockfile --prod \
 && rm -rf /root/.cache /root/.local/share/pnpm \
    packages/*/test apps/*/test apps/web/src apps/web/public

FROM node:24-alpine AS runtime
LABEL org.opencontainers.image.title="Muse 360" \
      org.opencontainers.image.description="Movies, TV, and Music. One living-room home." \
      org.opencontainers.image.url="https://muse360.tv" \
      org.opencontainers.image.source="https://github.com/adamtaylor152/muse" \
      org.opencontainers.image.licenses="PolyForm-Noncommercial-1.0.0"
# pg_dump/pg_restore matching Postgres 17 for backups; ffmpeg (ffprobe) for MediaInfo inspection; chromaprint (fpcalc) for music fingerprints; espeak-ng for TTS announcements; tzdata for TZ; 7zip for auto-unpacking RAR/7z downloads; su-exec + shadow for PUID/PGID/UMASK privilege dropping.
RUN apk add --no-cache postgresql17-client ffmpeg chromaprint espeak-ng tzdata 7zip su-exec shadow \
 && mkdir -p /config /cache \
 && chown -R node:node /config /cache
WORKDIR /app
COPY --from=builder --chown=node:node /app/package.json /app/pnpm-workspace.yaml /app/tsconfig.json ./
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/packages ./packages
COPY --from=builder --chown=node:node /app/apps ./apps
COPY docker-entrypoint.sh /usr/local/bin/muse-entrypoint.sh
RUN chmod +x /usr/local/bin/muse-entrypoint.sh
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4000 \
    MUSE_CONFIG_DIR=/config \
    MUSE_CACHE_DIR=/cache
EXPOSE 4000
VOLUME ["/config", "/cache"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 4000) + '/api/health').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
ENTRYPOINT ["/usr/local/bin/muse-entrypoint.sh"]
CMD ["node", "apps/server/src/main.ts"]
