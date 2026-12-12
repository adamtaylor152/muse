-- Milestone M6 (Phase 2 Native Mobile Launchpad):
-- Revocable per-device Bearer/Refresh sessions, single-use QR pairing codes,
-- and cursor-based Delta Sync tombstones & timestamp tracking.

create table if not exists mobile_device (
  id                          uuid primary key default gen_random_uuid(),
  user_id                     uuid references app_user (id) on delete cascade,
  owner_key                   text not null default 'local',
  client_device_id            text not null,
  device_name                 text not null,
  platform                    text not null check (platform in ('ios', 'ipados', 'watchos', 'android', 'wearos')),
  app_version                 text,
  token_family                uuid not null default gen_random_uuid(),
  access_token_hash           text not null unique,
  refresh_token_hash          text not null unique,
  previous_refresh_token_hash text,
  access_expires_at           timestamptz not null,
  refresh_expires_at          timestamptz not null,
  last_seen_at                timestamptz not null default now(),
  created_at                  timestamptz not null default now(),
  revoked_at                  timestamptz
);

create index if not exists idx_mobile_device_owner on mobile_device (owner_key, created_at desc);
create index if not exists idx_mobile_device_prev_refresh on mobile_device (previous_refresh_token_hash)
  where previous_refresh_token_hash is not null;

create table if not exists mobile_pairing_code (
  id                 uuid primary key default gen_random_uuid(),
  code_hash          text not null unique,
  user_id            uuid references app_user (id) on delete cascade,
  owner_key          text not null default 'local',
  server_name        text not null,
  lan_url            text not null,
  public_url         text,
  created_at         timestamptz not null default now(),
  expires_at         timestamptz not null,
  redeemed_at        timestamptz,
  redeemed_device_id uuid references mobile_device (id) on delete set null
);

create index if not exists idx_mobile_pairing_expires on mobile_pairing_code (expires_at);

create table if not exists music_sync_tombstone (
  seq         bigserial primary key,
  entity_type text not null check (entity_type in ('track', 'album', 'artist', 'playlist', 'like', 'radio', 'lyric_offset')),
  entity_id   text not null,
  owner_key   text,
  deleted_at  timestamptz not null default now()
);

create index if not exists idx_music_sync_tombstone_seq on music_sync_tombstone (seq asc);

-- Ensure music_like and music_radio_station track updated_at for incremental delta sync.
alter table music_like add column if not exists updated_at timestamptz not null default now();
update music_like set updated_at = created_at where updated_at > created_at;

alter table music_radio_station add column if not exists updated_at timestamptz not null default now();
update music_radio_station set updated_at = created_at where updated_at > created_at;

create or replace function muse_touch_updated_at() returns trigger as $$
begin
  new.updated_at := now();
  return new;
end;
$$ language plpgsql;

drop trigger if exists trg_music_like_touch on music_like;
create trigger trg_music_like_touch
  before update on music_like
  for each row execute function muse_touch_updated_at();

drop trigger if exists trg_music_radio_touch on music_radio_station;
create trigger trg_music_radio_touch
  before update on music_radio_station
  for each row execute function muse_touch_updated_at();

create or replace function muse_touch_playlist_from_track() returns trigger as $$
begin
  update music_playlist set updated_at = now() where id = coalesce(new.playlist_id, old.playlist_id);
  return null;
end;
$$ language plpgsql;

drop trigger if exists trg_music_playlist_track_touch on music_playlist_track;
create trigger trg_music_playlist_track_touch
  after insert or update or delete on music_playlist_track
  for each row execute function muse_touch_playlist_from_track();

-- Automatic delta-sync deletion tombstones
create or replace function muse_record_music_tombstone() returns trigger as $$
begin
  if tg_table_name = 'file' then
    insert into music_sync_tombstone (entity_type, entity_id, owner_key)
    values ('track', old.id::text, null);
  elsif tg_table_name = 'work' then
    if old.kind = 'album' then
      insert into music_sync_tombstone (entity_type, entity_id, owner_key)
      values ('album', old.id::text, null);
    elsif old.kind = 'artist' then
      insert into music_sync_tombstone (entity_type, entity_id, owner_key)
      values ('artist', old.id::text, null);
    end if;
  elsif tg_table_name = 'music_playlist' then
    insert into music_sync_tombstone (entity_type, entity_id, owner_key)
    values ('playlist', old.id::text, null);
  elsif tg_table_name = 'music_like' then
    insert into music_sync_tombstone (entity_type, entity_id, owner_key)
    values ('like', old.kind || ':' || old.target_id, old.owner_key);
  elsif tg_table_name = 'music_radio_station' then
    insert into music_sync_tombstone (entity_type, entity_id, owner_key)
    values ('radio', old.id::text, old.user_id);
  elsif tg_table_name = 'music_lyric_offset' then
    insert into music_sync_tombstone (entity_type, entity_id, owner_key)
    values ('lyric_offset', old.file_id::text, null);
  end if;
  return old;
end;
$$ language plpgsql;

drop trigger if exists trg_tombstone_file on file;
create trigger trg_tombstone_file
  after delete on file
  for each row execute function muse_record_music_tombstone();

drop trigger if exists trg_tombstone_work on work;
create trigger trg_tombstone_work
  after delete on work
  for each row execute function muse_record_music_tombstone();

drop trigger if exists trg_tombstone_playlist on music_playlist;
create trigger trg_tombstone_playlist
  after delete on music_playlist
  for each row execute function muse_record_music_tombstone();

drop trigger if exists trg_tombstone_like on music_like;
create trigger trg_tombstone_like
  after delete on music_like
  for each row execute function muse_record_music_tombstone();

drop trigger if exists trg_tombstone_radio on music_radio_station;
create trigger trg_tombstone_radio
  after delete on music_radio_station
  for each row execute function muse_record_music_tombstone();

drop trigger if exists trg_tombstone_lyric_offset on music_lyric_offset;
create trigger trg_tombstone_lyric_offset
  after delete on music_lyric_offset
  for each row execute function muse_record_music_tombstone();
