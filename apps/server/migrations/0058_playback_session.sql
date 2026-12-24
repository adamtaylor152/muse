-- One row per stream played through Muse itself (no Plex or Jellyfin involved). Clients start a session, report
-- progress, and stop it; each session also writes play_event rows (server_id null, account 'muse:<user id>') so
-- history, watchers and stats keep reading one place.
create table playback_session (
  id                  uuid primary key default gen_random_uuid(),
  user_id             uuid not null references app_user (id) on delete cascade,
  file_id             uuid references file (id) on delete set null,
  work_id             uuid references work (id) on delete set null,
  unit_id             uuid references unit (id) on delete set null,
  state               text not null check (state in ('playing', 'paused', 'buffering', 'stopped')),
  position_ms         int not null default 0 check (position_ms >= 0),
  duration_ms         int check (duration_ms > 0),
  decision            text not null default 'direct play' check (decision in ('direct play', 'direct stream', 'transcode')),
  audio_stream_idx    int,   -- file_stream.idx of the chosen audio track
  subtitle_stream_idx int,   -- file_stream.idx of the chosen subtitle track; null = off
  player              jsonb not null default '{}', -- { id, title, product, platform, version, address }, as play_event.player
  started_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(), -- last report from the client (progress, pause or heartbeat)
  stopped_at          timestamptz,
  event_at            timestamptz not null default now()  -- when a play_event was last written for this session
);
create index playback_session_active on playback_session (updated_at) where stopped_at is null;
create index playback_session_user on playback_session (user_id, started_at desc);
