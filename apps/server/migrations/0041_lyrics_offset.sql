-- Milestone 3: Per-track lyric timing offsets (±15s) + idempotent in-app/offline scrobble deduplication.
create table if not exists music_lyric_offset (
  file_id uuid primary key references file(id) on delete cascade,
  offset_ms integer not null default 0 check (offset_ms between -15000 and 15000),
  updated_by text,
  updated_at timestamptz not null default now()
);

create unique index if not exists play_event_muse_session_uidx
  on play_event (account, session)
  where source = 'muse_player';
