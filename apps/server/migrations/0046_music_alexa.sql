-- Self-hosted Amazon Alexa Custom Skill (AudioPlayer) per-device playback queue & voice activity log.

create table if not exists music_alexa_session (
  device_id            text primary key,
  queue                jsonb not null default '[]'::jsonb,
  original_queue       jsonb not null default '[]'::jsonb,
  queue_index          int not null default 0,
  offset_ms            bigint not null default 0,
  shuffle              boolean not null default false,
  loop_mode            text not null default 'off' check (loop_mode in ('off', 'all', 'one')),
  context_label        text,
  current_token        text,
  enqueued_token       text,
  is_playing           boolean not null default false,
  consecutive_failures int not null default 0,
  updated_at           timestamptz not null default now()
);

create index if not exists idx_music_alexa_session_updated
  on music_alexa_session (updated_at desc);

create table if not exists music_alexa_activity (
  id            uuid primary key default gen_random_uuid(),
  device_id     text not null,
  request_type  text not null,
  intent_name   text,
  slots         jsonb not null default '{}'::jsonb,
  speech        text,
  track_summary text,
  ok            boolean not null default true,
  error         text,
  created_at    timestamptz not null default now()
);

create index if not exists idx_music_alexa_activity_created
  on music_alexa_activity (created_at desc);
