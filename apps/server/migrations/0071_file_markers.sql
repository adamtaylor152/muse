-- Markers per file: the chapters the file carries, and the parts a viewer may want to skip (intro, credits, recap,
-- preview). A segment comes from the file's own chapter names, from detection across a season, or from an admin.
create table file_marker (
  file_id  uuid not null references file (id) on delete cascade,
  kind     text not null check (kind in ('chapter', 'intro', 'credits', 'recap', 'preview')),
  start_ms int not null check (start_ms >= 0),
  end_ms   int not null,
  title    text,
  source   text not null check (source in ('file', 'detected', 'manual')),
  primary key (file_id, kind, start_ms),
  check (end_ms > start_ms)
);
-- The segment kinds an admin has set or cleared by hand on this file: nothing automatic touches those again.
alter table file add column markers_fixed text[] not null default '{}';
-- When the file's chapters were last read. Null for files probed before Muse read chapters: the sweep comes back for them.
alter table file add column chapters_read_at timestamptz;

-- Detection of intros and credits compares the sound of a season's episodes. What it heard is kept per file (the
-- start of the episode and its end), so a new episode is compared without reading the others again.
create table file_fingerprint (
  file_id  uuid not null references file (id) on delete cascade,
  part     text not null check (part in ('head', 'tail')),
  start_ms int not null,
  points   bytea not null,   -- Chromaprint's raw fingerprint: 32-bit little-endian numbers, one per 1365 samples at 11025 Hz
  primary key (file_id, part)
);
-- When detection last looked at this file. Null: waiting (new, or changed on disk).
alter table file add column markers_detected_at timestamptz;

-- A file replaced in place loses what was read or worked out from the old one. What an admin set by hand stays.
create or replace function file_streams_stale() returns trigger language plpgsql as $$
begin
  if new.size is distinct from old.size or (old.mtime is not null and new.mtime is distinct from old.mtime) then
    delete from file_stream where file_id = new.id;
    delete from file_keyframes where file_id = new.id;
    delete from file_marker where file_id = new.id and source <> 'manual';
    delete from file_fingerprint where file_id = new.id;
    new.streams_probed_at := null;
    new.chapters_read_at := null;
    new.markers_detected_at := null;
    new.keyframes_indexed_at := null;
    new.stream_probe_failed_at := null;
    new.stream_probe_failures := 0;
    new.duration_ms := null;
  end if;
  return new;
end $$;
