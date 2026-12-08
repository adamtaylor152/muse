-- MUSE core schema: one media model for movies, TV and music, with our own stable IDs.
-- Always in public: installed into whatever schema comes first on the search path, it would vanish with that schema.
create extension if not exists pg_trgm schema public;

-- A movie, series, artist or album. Our UUID never changes, whatever upstream does.
create table work (
  id          uuid primary key default gen_random_uuid(),
  kind        text not null check (kind in ('movie', 'series', 'artist', 'album')),
  title       text not null,
  year        int,
  status      text not null default 'active' check (status in ('active', 'orphaned', 'merged')),
  merged_into uuid references work (id),
  metadata    jsonb not null default '{}',
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  check ((status = 'merged') = (merged_into is not null))
);
create index work_title_trgm on work using gin (title gin_trgm_ops);

-- Seasons, episodes, discs, tracks. Numbering holds every ordering, e.g.
-- {"aired": {"season": 1, "episode": 5}, "dvd": {...}, "absolute": 42}
create table unit (
  id         uuid primary key default gen_random_uuid(),
  work_id    uuid not null references work (id) on delete cascade,
  parent_id  uuid references unit (id) on delete cascade,
  kind       text not null check (kind in ('season', 'episode', 'disc', 'track')),
  title      text,
  air_date   date,
  numbering  jsonb not null default '{}',
  status     text not null default 'active' check (status in ('active', 'orphaned')),
  metadata   jsonb not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index unit_work on unit (work_id);

-- Upstream IDs are aliases, never unique columns on work/unit: one work may hold
-- several IDs from the same provider (merged duplicates), and old IDs keep resolving.
create table external_id (
  provider    text not null,  -- tvdb, tmdb, imdb, tvmaze, wikidata, musicbrainz, anidb...
  namespace   text not null,  -- series, episode, movie, artist, release_group...
  value       text not null,
  work_id     uuid references work (id) on delete cascade,
  unit_id     uuid references unit (id) on delete cascade,
  status      text not null default 'current' check (status in ('current', 'redirected', 'deleted')),
  redirect_to text,
  first_seen  timestamptz not null default now(),
  last_seen   timestamptz not null default now(),
  primary key (provider, namespace, value),
  check ((work_id is null) <> (unit_id is null)),
  check ((status = 'redirected') = (redirect_to is not null))
);
create index external_id_work on external_id (work_id);
create index external_id_unit on external_id (unit_id);

-- Raw provider payloads. Provenance per provider lets licensed data be withheld
-- from the open feed export or switched off if terms change.
create table source_record (
  provider   text not null,
  namespace  text not null,
  value      text not null,
  payload    jsonb not null,
  fetched_at timestamptz not null default now(),
  primary key (provider, namespace, value)
);

-- Ingest checkpoints (e.g. TVDB /updates "since", TMDB changes date, TVmaze timestamp).
create table feed_cursor (
  source     text primary key,
  cursor     text not null,
  updated_at timestamptz not null default now()
);

-- Upstream deletes/redirects wait here before being applied (quarantine: TVDB often
-- deletes and recreates). A later sighting of the ID cancels a pending delete.
create table pending_change (
  id           bigint generated always as identity primary key,
  provider     text not null,
  namespace    text not null,
  value        text not null,
  kind         text not null check (kind in ('updated', 'redirected', 'deleted')),
  redirect_to  text,
  observed_at  timestamptz not null default now(),
  apply_after  timestamptz not null,
  applied_at   timestamptz,
  cancelled_at timestamptz,
  check ((kind = 'redirected') = (redirect_to is not null))
);
create index pending_change_due on pending_change (apply_after)
  where applied_at is null and cancelled_at is null;
