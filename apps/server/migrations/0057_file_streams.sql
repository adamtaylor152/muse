-- One row per video, audio and subtitle track of a file, plus a keyframe index, so playback can pick tracks and
-- write HLS playlists up front without probing at play time. file.facts keeps its summary (resolution, codecs, HDR).
create table file_stream (
  file_id         uuid not null references file (id) on delete cascade,
  idx             int not null,                -- the stream's index in the container, as ffmpeg addresses it (0:idx)
  kind            text not null check (kind in ('video', 'audio', 'subtitle')),
  codec           text,                        -- ffprobe codec name: hevc, h264, av1, eac3, truehd, subrip, hdmv_pgs_subtitle...
  profile         text,
  level           int,
  language        text,                        -- as tagged in the file (usually ISO 639-2), lower case; null when untagged
  title           text,
  is_default      boolean not null default false,
  is_forced       boolean not null default false,
  bit_rate        bigint,                      -- bits per second, when the container says
  -- video
  width           int,
  height          int,
  bit_depth       int,
  frame_rate      real,
  pix_fmt         text,
  color_transfer  text,
  color_primaries text,
  hdr             text[] not null default '{}', -- any of dv, hdr10plus, hdr10, hlg; empty = SDR or unknown
  dv_profile      int,                         -- Dolby Vision profile (5, 7, 8...) when hdr has dv
  -- audio
  channels        int,
  channel_layout  text,
  sample_rate     int,
  atmos           boolean not null default false,
  -- subtitle
  is_text         boolean,                     -- text-based (convertible to WebVTT) rather than image-based
  is_hearing_impaired boolean not null default false,
  primary key (file_id, idx)
);

-- Presentation times of the main video stream's keyframes, in ms from the start of the file, ascending: where
-- segments can be cut without re-encoding.
create table file_keyframes (
  file_id    uuid primary key references file (id) on delete cascade,
  stream_idx int not null,
  pts_ms     int[] not null,
  indexed_at timestamptz not null default now()
);

alter table file
  add column duration_ms            bigint,
  add column streams_probed_at      timestamptz, -- null: stream rows are missing (never probed, or the file was replaced)
  add column keyframes_indexed_at   timestamptz, -- null: keyframes still to index (set without a row when there is no video)
  add column stream_probe_failed_at timestamptz, -- last time ffprobe could not read the file
  add column stream_probe_failures  int not null default 0; -- in a row; each one doubles the wait before the next try
-- What the background sweep still has to visit, newest files first.
create index file_streams_unprobed on file (imported_at desc) where streams_probed_at is null;
create index file_keyframes_unindexed on file (imported_at desc) where keyframes_indexed_at is null;

-- A file replaced in place (same path, new size or mtime) by any writer no longer has the tracks and keyframes on
-- record: drop them, so nothing is served for the old file, and send it back to the sweep. A first mtime for a file
-- that had none (imports from other apps record size only) is not a replacement.
create function file_streams_stale() returns trigger language plpgsql as $$
begin
  if new.size is distinct from old.size or (old.mtime is not null and new.mtime is distinct from old.mtime) then
    delete from file_stream where file_id = new.id;
    delete from file_keyframes where file_id = new.id;
    new.streams_probed_at := null;
    new.keyframes_indexed_at := null;
    new.stream_probe_failed_at := null;
    new.stream_probe_failures := 0;
    new.duration_ms := null;
  end if;
  return new;
end $$;
create trigger file_streams_stale before update of size, mtime on file
  for each row execute function file_streams_stale();
