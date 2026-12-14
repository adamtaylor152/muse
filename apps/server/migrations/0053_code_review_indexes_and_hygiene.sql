-- Wave 4 code review remediation (MUSE-99):
-- 1. Missing high-traffic indexes on blocklist, grab, and high-cardinality foreign keys.
-- 2. Cascading work.merged_into FK (preserving status='merged' check invariant) + CHECK constraints on tracked_download.
-- 3. Drop redundant indexes, scope file tombstone trigger to audio files, and convert playlist touch trigger to statement-level.

-- Hot lookup indexes for blocklist & grab
create index if not exists idx_blocklist_work on blocklist (work_id);
create index if not exists idx_blocklist_created on blocklist (created_at desc);
create index if not exists idx_grab_work on grab (work_id);
create index if not exists idx_grab_client_item_updated on grab (client_id, updated_at desc) where client_item_id is not null;
create index if not exists idx_grab_status_updated on grab (status, updated_at desc);

-- High-cardinality FK indexes to speed up joins and ON DELETE CASCADE scans
create index if not exists idx_unit_parent on unit (parent_id) where parent_id is not null;
create index if not exists idx_media_item_unit on media_item (unit_id) where unit_id is not null;
create index if not exists idx_play_event_work on play_event (work_id) where work_id is not null;
create index if not exists idx_play_event_unit on play_event (unit_id) where unit_id is not null;
create index if not exists idx_request_work on request (work_id);
create index if not exists idx_activity_work on activity (work_id) where work_id is not null;
create index if not exists idx_attention_work on attention (work_id) where work_id is not null;
create index if not exists idx_session_user on session (user_id);

-- Drop redundant indexes (already covered by primary keys)
drop index if exists idx_music_sync_tombstone_seq;
drop index if exists request_vote_request_idx;

-- Allow deleting a canonical work that older merged stubs point to (cascades merged stubs without violating status='merged' check)
do $$
declare
  fk_name text;
begin
  select c.conname into fk_name
    from pg_constraint c
    join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any (c.conkey)
   where c.conrelid = 'work'::regclass
     and c.contype = 'f'
     and a.attname = 'merged_into'
   limit 1;
  if fk_name is not null then
    execute format('alter table work drop constraint %I', fk_name);
  end if;
  alter table work add constraint work_merged_into_fkey
    foreign key (merged_into) references work (id) on delete cascade;
end $$;

-- Enforce valid enum domains on tracked_download
do $$
begin
  if not exists (select 1 from pg_constraint where conrelid = 'tracked_download'::regclass and conname = 'tracked_download_protocol_chk') then
    alter table tracked_download add constraint tracked_download_protocol_chk
      check (protocol in ('torrent', 'usenet', 'soulseek'));
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'tracked_download'::regclass and conname = 'tracked_download_origin_chk') then
    alter table tracked_download add constraint tracked_download_origin_chk
      check (origin in ('muse', 'external'));
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'tracked_download'::regclass and conname = 'tracked_download_state_chk') then
    alter table tracked_download add constraint tracked_download_state_chk
      check (state in ('queued', 'downloading', 'post_processing', 'import_pending', 'import_blocked', 'importing', 'imported', 'failed_pending', 'failed', 'ignored'));
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'tracked_download'::regclass and conname = 'tracked_download_status_chk') then
    alter table tracked_download add constraint tracked_download_status_chk
      check (status in ('ok', 'warning', 'error'));
  end if;
end $$;

-- Scope file deletion tombstones to audio works/files so video file churn never bloats music_sync_tombstone
create or replace function muse_record_music_tombstone() returns trigger as $$
begin
  if tg_table_name = 'file' then
    if old.path ~* '\.(flac|alac|wav|aiff|aif|ape|wv|dsf|dff|mp3|m4a|aac|ogg|opus|wma)$'
       or exists (select 1 from work w where w.id = old.work_id and w.kind in ('album', 'track')) then
      insert into music_sync_tombstone (entity_type, entity_id, owner_key)
      values ('track', old.id::text, null);
    end if;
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

-- Statement-level playlist touch triggers (one UPDATE per statement instead of one per track row)
drop trigger if exists trg_music_playlist_track_touch on music_playlist_track;

create or replace function muse_touch_playlist_from_track_ins() returns trigger as $$
begin
  update music_playlist set updated_at = now()
   where id in (select distinct playlist_id from new_rows);
  return null;
end;
$$ language plpgsql;

create or replace function muse_touch_playlist_from_track_upd() returns trigger as $$
begin
  update music_playlist set updated_at = now()
   where id in (
     select playlist_id from new_rows
     union
     select playlist_id from old_rows
   );
  return null;
end;
$$ language plpgsql;

create or replace function muse_touch_playlist_from_track_del() returns trigger as $$
begin
  update music_playlist set updated_at = now()
   where id in (select distinct playlist_id from old_rows);
  return null;
end;
$$ language plpgsql;

drop trigger if exists trg_music_playlist_track_touch_ins on music_playlist_track;
create trigger trg_music_playlist_track_touch_ins
  after insert on music_playlist_track
  referencing new table as new_rows
  for each statement execute function muse_touch_playlist_from_track_ins();

drop trigger if exists trg_music_playlist_track_touch_upd on music_playlist_track;
create trigger trg_music_playlist_track_touch_upd
  after update on music_playlist_track
  referencing old table as old_rows new table as new_rows
  for each statement execute function muse_touch_playlist_from_track_upd();

drop trigger if exists trg_music_playlist_track_touch_del on music_playlist_track;
create trigger trg_music_playlist_track_touch_del
  after delete on music_playlist_track
  referencing old table as old_rows
  for each statement execute function muse_touch_playlist_from_track_del();
