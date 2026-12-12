-- Spotify library & playlist importer (MUSE-37):
-- 1) Allow per-user Spotify OAuth tokens in identity.
-- 2) Track external source + snapshot_id on music_playlist for idempotent re-syncs.
-- 3) Persist Spotify import jobs (progress, stats, unmatched tracks review).

alter table identity drop constraint if exists identity_provider_check;
alter table identity add constraint identity_provider_check
  check (provider in ('plex', 'jellyfin', 'oidc', 'trakt', 'spotify'));

alter table music_watchlist_item drop constraint if exists music_watchlist_item_source_check;
alter table music_watchlist_item add constraint music_watchlist_item_source_check
  check (source in ('muse', 'list', 'listenbrainz', 'spotify'));

alter table music_playlist add column if not exists external_source text;
alter table music_playlist add column if not exists external_id text;
alter table music_playlist add column if not exists external_snapshot_id text;
alter table music_playlist add column if not exists last_synced_at timestamptz;

create unique index if not exists idx_music_playlist_external_owner
  on music_playlist (coalesce(owner_id, '00000000-0000-0000-0000-000000000000'::uuid), external_source, external_id)
  where external_source is not null and external_id is not null;

-- When a user account is deleted (ON DELETE SET NULL on owner_id), unlink external sync identity
-- so two deleted users who imported the same Spotify playlist never collide on the ownerless unique key.
create or replace function clear_orphaned_playlist_external_link() returns trigger language plpgsql as $$
begin
  if old.owner_id is not null and new.owner_id is null then
    new.external_source := null;
    new.external_id := null;
    new.external_snapshot_id := null;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_music_playlist_orphan_unlink on music_playlist;
create trigger trg_music_playlist_orphan_unlink
  before update of owner_id on music_playlist
  for each row execute function clear_orphaned_playlist_external_link();

-- Index normalized MusicBrainz IDs for fast set-based liked-song & playlist file resolution.
create index if not exists idx_external_id_mb_lower
  on external_id (namespace, lower(value))
  where provider = 'musicbrainz' and status = 'current';
create index if not exists idx_unit_recording_mbid_lower
  on unit (lower(metadata->>'recordingMbid'))
  where metadata->>'recordingMbid' is not null;

create table if not exists music_spotify_import (
  id           uuid primary key default gen_random_uuid(),
  owner_key    text not null,
  user_id      uuid references app_user (id) on delete cascade,
  source       text not null check (source in ('oauth', 'file')),
  status       text not null default 'queued' check (status in ('queued', 'running', 'done', 'error')),
  policy       text not null default 'match_only' check (policy in ('match_only', 'wantlist', 'acquire')),
  options      jsonb not null default '{}',
  payload      jsonb not null default '{}',
  stats        jsonb not null default '{}',
  unmatched    jsonb not null default '[]',
  error        text,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  completed_at timestamptz
);

create index if not exists idx_music_spotify_import_owner
  on music_spotify_import (owner_key, created_at desc);
