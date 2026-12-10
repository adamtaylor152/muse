#!/usr/bin/env bash
# One-command launcher for the Muse 360 Tour Demo (100% copyright-safe, offline, reusable).
# Usage:
#   ./scripts/tour-demo/start.sh            # start tour-fakes (4185), tour-server (4115), tour-web (5177)
#   ./scripts/tour-demo/start.sh --reseed   # regenerate missing art, wipe & reseed muse_tour DB, then start
#   ./scripts/tour-demo/start.sh --seed-only # regenerate missing art & reseed muse_tour DB, then exit

set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

export PATH="/opt/homebrew/bin:$PATH"
RESEED=0
SEED_ONLY=0
for arg in "$@"; do
  case "$arg" in
    --reseed) RESEED=1 ;;
    --seed-only) RESEED=1; SEED_ONLY=1 ;;
  esac
done

# Ensure generated artwork exists (idempotent; fast no-op if already generated)
node scripts/tour-demo/generate-art.mjs

PIDS=()
cleanup() {
  for pid in "${PIDS[@]:-}"; do
    kill "$pid" 2>/dev/null || true
  done
}
trap cleanup EXIT INT TERM

# Start offline fakes & aggregator on 4185
node scripts/tour-demo/fakes.ts &
PIDS+=($!)

for _ in $(seq 1 30); do
  if curl -sf http://127.0.0.1:4185/health >/dev/null 2>&1; then break; fi
  sleep 0.25
done

if [[ "$RESEED" -eq 1 ]]; then
  node --env-file=.env scripts/tour-demo/seed.ts
  if [[ "$SEED_ONLY" -eq 1 ]]; then
    exit 0
  fi
fi

set -a
# shellcheck source=/dev/null
. ./.env
set +a

DATABASE_URL="${DATABASE_URL%/*}/muse_tour" \
TMDB_API_KEY= \
MUSE_AGGREGATOR_URL=http://127.0.0.1:4185 \
MUSE_AGGREGATOR_TOKEN=tour-demo-aggregator-token \
MUSE_PLEX_TV_URL=http://127.0.0.1:4185/plextv \
MUSE_CACHE_DIR=.tour-demo/cache \
PORT=4115 \
node apps/server/src/main.ts &
PIDS+=($!)

MUSE_API=http://127.0.0.1:4115 \
pnpm --filter @muse/web exec vite --port 5177 --strictPort --bypass-lock &
PIDS+=($!)

echo ""
echo "Muse 360 Tour Demo is running:"
echo "  Web UI         : http://localhost:5177"
echo "  API Server     : http://127.0.0.1:4115 (DB: muse_tour)"
echo "  Offline Fakes  : http://127.0.0.1:4185"
echo "Press Ctrl+C to stop all three processes."
wait
