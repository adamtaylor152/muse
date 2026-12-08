# MUSE code conventions

- Monorepo (pnpm workspace): `packages/*` are pure libraries, `apps/server` (Fastify + Postgres), `apps/web` (React).
- TypeScript run directly by Node 22 type stripping: **erasable syntax only** (no enums, namespaces, parameter properties), import with `.ts` extensions, `import type` for types.
- Package shape: `package.json` `{ "name": "@muse/<x>", "private": true, "type": "module", "exports": "./src/index.ts" }`, code in `src/`, tests in `test/*.test.ts` using `node:test` + `node:assert/strict`.
- No new npm dependencies without a strong reason; stdlib (`fetch`, `node:crypto`, `node:net`, `node:tls`) first.
- HTTP clients take an injectable `fetch` (`opts.fetch ?? fetch`) so tests stub it; never hit the network in tests unless gated by an env var (e.g. `LIVE_X`).
- Clean room: written from public API docs and observed behaviour; never copy code from Sonarr/Radarr/Lidarr/Prowlarr/Seerr (GPL).
- Secrets never logged or included in error messages.
- Plain-language user-facing strings, sentence case.
- Checks: `pnpm typecheck` and `pnpm test` from the repo root.
- Keep the references current in the same commit as the change: [API.md](API.md) for any route added, removed, renamed or with a changed body, query or permission; [INTEGRATIONS.md](INTEGRATIONS.md) for any integration, provider, client, channel, importer, env var, rate or licence rule; [DEMO.md](DEMO.md) when the local demos change.
