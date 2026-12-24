# Muse 360: server, worker, and web app in one container. Needs a Postgres 17 database (see compose.yaml).
FROM --platform=$BUILDPLATFORM node:24-trixie-slim AS builder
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

# Muse's own ffmpeg, ffprobe and fpcalc, built from the pinned sources in docker/ffmpeg/sources.txt
# (codecs, licences and rebuild steps: docs/FFMPEG.md). It runs on the target platform so the result is
# native; the layer only rebuilds when docker/ffmpeg/build.sh or sources.txt change.
FROM debian:trixie-slim AS ffmpeg
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      build-essential nasm cmake meson ninja-build pkg-config autoconf automake libtool clang \
      curl ca-certificates xz-utils bzip2 \
      libass-dev libfontconfig-dev libfreetype-dev libfribidi-dev libharfbuzz-dev libgnutls28-dev zlib1g-dev libbz2-dev \
      libva-dev libdrm-dev \
 && if [ "$(dpkg --print-architecture)" = amd64 ]; then apt-get install -y --no-install-recommends libvpl-dev; fi \
 && rm -rf /var/lib/apt/lists/*
COPY docker/ffmpeg/sources.txt docker/ffmpeg/build.sh /build/
RUN /build/build.sh

# The exact source tarballs the ffmpeg stage compiled (GPL corresponding source). CI pushes this stage as
# ghcr.io/adamtaylor152/muse:ffmpeg-sources-<commit> for every published image. To export it locally:
#   docker build --target ffmpeg-sources --output type=local,dest=./ffmpeg-sources .
FROM scratch AS ffmpeg-sources
COPY --from=ffmpeg /src/dist /

# Debian (glibc) rather than Alpine: the NVIDIA driver libraries that NVENC loads at run time and
# Intel's media drivers are built for glibc and do not load on musl.
FROM node:24-trixie-slim AS runtime
LABEL org.opencontainers.image.title="Muse 360" \
      org.opencontainers.image.description="Movies, TV, and Music. One living-room home." \
      org.opencontainers.image.url="https://muse360.tv" \
      org.opencontainers.image.source="https://github.com/adamtaylor152/muse" \
      org.opencontainers.image.licenses="PolyForm-Noncommercial-1.0.0"
# pg_dump/pg_restore matching Postgres 17 for backups; espeak-ng for TTS announcements; tzdata for TZ; 7zip for
# auto-unpacking RAR/7z downloads. ffmpeg, ffprobe (MediaInfo inspection, transcoding) and fpcalc (music
# fingerprints) come from the ffmpeg stage; the libraries below are what they load at run time: libass, the
# text stack and a default font for subtitle burn-in, gnutls for https inputs, libva/libdrm for VA-API and, on amd64, the
# Intel VA-API drivers and the Quick Sync (oneVPL) runtime. NVENC needs nothing here: the NVIDIA container
# runtime injects the driver libraries.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      postgresql-client-17 espeak-ng tzdata 7zip procps \
      libass9 libfontconfig1 libfreetype6 libfribidi0 libharfbuzz0b fonts-dejavu-core \
      libgnutls30t64 zlib1g libbz2-1.0 libva2 libva-drm2 libdrm2 \
 && if [ "$(dpkg --print-architecture)" = amd64 ]; then \
      apt-get install -y --no-install-recommends libvpl2 libmfx-gen1.2 intel-media-va-driver i965-va-driver; \
    fi \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /config /cache \
 && chown -R node:node /config /cache
COPY --from=ffmpeg /out/ /
COPY docker/ffmpeg/NOTICE /usr/local/share/licenses/muse-ffmpeg/NOTICE
COPY docker/ffmpeg/check.sh /usr/local/bin/muse-ffmpeg-check
COPY docker/ffmpeg/smoke.sh /usr/local/bin/muse-ffmpeg-smoke
RUN ldconfig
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

# CI target: runs the ffmpeg smoke test inside the finished image (docker build --target ffmpeg-smoke .).
FROM runtime AS ffmpeg-smoke
RUN muse-ffmpeg-smoke

# Default target: the image itself, without the smoke-test layer. Keep this stage last.
FROM runtime
