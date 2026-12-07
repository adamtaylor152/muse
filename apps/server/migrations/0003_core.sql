-- Library on disk, acquisition, users and requests.

-- Where media lives. One kind per folder keeps scanning unambiguous.
create table root_folder (
  id         uuid primary key default gen_random_uuid(),
  path       text not null unique,
  kind       text not null check (kind in ('movie', 'series', 'music')),
  created_at timestamptz not null default now()
);

-- Quality Targets (config is the @muse/quality QualityTarget object).
create table quality_target (
  id         uuid primary key default gen_random_uuid(),
  name       text not null unique,
  config     jsonb not null,
  is_default boolean not null default false,
  created_at timestamptz not null default now()
);
create unique index quality_target_one_default on quality_target (is_default) where is_default;

alter table work add column root_folder_id uuid references root_folder (id) on delete set null;
alter table work add column path text;
alter table work add column target_id uuid references quality_target (id) on delete set null;
alter table unit add column monitored boolean not null default true;
create unique index work_path on work (path) where path is not null;

-- A file on disk. Parsed facts are stored at import time and never re-derived from a later rename.
create table file (
  id            uuid primary key default gen_random_uuid(),
  work_id       uuid not null references work (id) on delete cascade,
  unit_ids      uuid[] not null default '{}',
  path          text not null unique,
  size          bigint not null,
  mtime         timestamptz,
  release_title text,
  facts         jsonb not null default '{}',
  imported_at   timestamptz not null default now()
);
create index file_work on file (work_id);

-- Integrations share one shape: implementation + settings JSON (secrets stay server-side).
create table indexer (
  id             uuid primary key default gen_random_uuid(),
  name           text not null,
  implementation text not null,
  settings       jsonb not null default '{}',
  enabled        boolean not null default true,
  priority       int not null default 25,
  last_ok_at     timestamptz,
  last_error     text,
  latency_ms     int,
  failures       int not null default 0,
  disabled_until timestamptz,
  created_at     timestamptz not null default now()
);

create table download_client (
  id             uuid primary key default gen_random_uuid(),
  name           text not null,
  implementation text not null,
  settings       jsonb not null default '{}',
  enabled        boolean not null default true,
  category       text not null default 'muse',
  created_at     timestamptz not null default now()
);

create table media_server (
  id         uuid primary key default gen_random_uuid(),
  kind       text not null check (kind in ('plex', 'jellyfin', 'emby')),
  name       text not null,
  settings   jsonb not null default '{}',
  created_at timestamptz not null default now()
);

create table notification_channel (
  id         uuid primary key default gen_random_uuid(),
  name       text not null,
  kind       text not null,
  config     jsonb not null default '{}',
  event_types text[] not null default '{}',
  user_id    uuid,
  enabled    boolean not null default true,
  created_at timestamptz not null default now()
);

-- Background jobs: a small SKIP LOCKED queue.
create table job (
  id          bigint generated always as identity primary key,
  kind        text not null,
  payload     jsonb not null default '{}',
  status      text not null default 'queued' check (status in ('queued', 'running', 'done', 'failed')),
  run_after   timestamptz not null default now(),
  attempts    int not null default 0,
  error       text,
  dedupe_key  text,
  created_at  timestamptz not null default now(),
  finished_at timestamptz
);
create index job_due on job (run_after) where status = 'queued';
create unique index job_dedupe on job (dedupe_key) where dedupe_key is not null and status in ('queued', 'running');

-- What MUSE did and why, newest first. undo holds what is needed to reverse it.
create table activity (
  id      bigint generated always as identity primary key,
  at      timestamptz not null default now(),
  kind    text not null,
  work_id uuid references work (id) on delete set null,
  message text not null,
  data    jsonb not null default '{}',
  undo    jsonb
);
create index activity_at on activity (at desc);

-- A release sent to a download client, followed until imported or failed.
create table grab (
  id             uuid primary key default gen_random_uuid(),
  work_id        uuid not null references work (id) on delete cascade,
  unit_ids       uuid[] not null default '{}',
  release        jsonb not null,
  verdict        text,
  client_id      uuid references download_client (id) on delete set null,
  client_item_id text,
  status         text not null default 'grabbed' check (status in ('grabbed', 'downloading', 'importing', 'imported', 'failed')),
  error          text,
  grabbed_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);
create index grab_active on grab (status) where status in ('grabbed', 'downloading', 'importing');

create table blocklist (
  id         bigint generated always as identity primary key,
  work_id    uuid references work (id) on delete cascade,
  title      text not null,
  guid       text,
  reason     text not null,
  created_at timestamptz not null default now()
);

-- The single "Needs attention" inbox. Every item carries its own fix actions.
create table attention (
  id          uuid primary key default gen_random_uuid(),
  kind        text not null,
  tone        text not null default 'problem' check (tone in ('problem', 'info')),
  work_id     uuid references work (id) on delete cascade,
  title       text not null,
  detail      text not null default '',
  actions     jsonb not null default '[]',
  dedupe_key  text unique,
  created_at  timestamptz not null default now(),
  resolved_at timestamptz
);

-- People. Roles replace the old permission bitmask.
create table app_user (
  id            uuid primary key default gen_random_uuid(),
  username      text not null unique,
  email         text,
  password_hash text,
  plex_id       text unique,
  jellyfin_id   text unique,
  oidc_sub      text unique,
  roles         text[] not null default '{request}',
  rating_cap    text,
  quota         jsonb not null default '{}',
  api_key       text unique,
  avatar        text,
  created_at    timestamptz not null default now()
);

create table session (
  token      text primary key,
  user_id    uuid not null references app_user (id) on delete cascade,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create table request (
  id         uuid primary key default gen_random_uuid(),
  work_id    uuid not null references work (id) on delete cascade,
  user_id    uuid references app_user (id) on delete set null,
  status     text not null default 'pending' check (status in ('pending', 'approved', 'declined', 'available')),
  seasons    int[] not null default '{}',
  is_4k      boolean not null default false,
  note       text,
  decided_by uuid references app_user (id) on delete set null,
  decided_at timestamptz,
  created_at timestamptz not null default now()
);
create index request_status on request (status, created_at desc);

create table issue (
  id          uuid primary key default gen_random_uuid(),
  work_id     uuid not null references work (id) on delete cascade,
  unit_id     uuid references unit (id) on delete set null,
  file_id     uuid references file (id) on delete set null,
  user_id     uuid references app_user (id) on delete set null,
  kind        text not null check (kind in ('video', 'audio', 'subtitles', 'wrong', 'other')),
  message     text not null,
  status      text not null default 'open' check (status in ('open', 'resolved')),
  created_at  timestamptz not null default now(),
  resolved_at timestamptz
);

create table issue_comment (
  id         bigint generated always as identity primary key,
  issue_id   uuid not null references issue (id) on delete cascade,
  user_id    uuid references app_user (id) on delete set null,
  message    text not null,
  created_at timestamptz not null default now()
);

-- Free-form settings (feature toggles, Plex client id, VAPID keys, naming formats).
create table setting (
  key   text primary key,
  value jsonb not null
);
