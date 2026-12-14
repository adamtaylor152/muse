-- Client-inventory-first tracked downloads & live client telemetry state (MUSE-90).
-- Tracks both Muse-grabbed downloads and external/migrated items present in watched client categories,
-- with explicit import state machine, structured status messages, byte-progress stall tracking, and crash-safe import watchdog.

create table if not exists tracked_download (
  id uuid primary key default gen_random_uuid(),
  client_id uuid not null references download_client(id) on delete cascade,
  client_item_id text not null,
  protocol text not null,
  origin text not null default 'external',
  grab_id uuid references grab(id) on delete set null,
  work_id uuid references work(id) on delete set null,
  unit_ids uuid[] not null default '{}',
  title text not null,
  category text,
  state text not null default 'queued',
  status text not null default 'ok',
  status_messages jsonb not null default '[]'::jsonb,
  stage text,
  size_bytes bigint not null default 0,
  downloaded_bytes bigint not null default 0,
  progress double precision not null default 0,
  speed_bytes_sec bigint not null default 0,
  upload_speed_bytes_sec bigint not null default 0,
  eta_seconds integer,
  seeders integer,
  leechers integer,
  ratio double precision,
  seeding_seconds integer,
  output_path text,
  local_path text,
  last_progress_bytes bigint not null default 0,
  last_progress_at timestamptz not null default now(),
  importing_started_at timestamptz,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (client_id, client_item_id)
);

create index if not exists idx_tracked_download_state on tracked_download (state, updated_at desc);
create index if not exists idx_tracked_download_work on tracked_download (work_id) where work_id is not null;
create index if not exists idx_tracked_download_grab on tracked_download (grab_id) where grab_id is not null;
create index if not exists idx_tracked_download_client_seen on tracked_download (client_id, last_seen_at desc);

create table if not exists download_client_state (
  client_id uuid primary key references download_client(id) on delete cascade,
  reachable boolean not null default true,
  paused boolean not null default false,
  version text,
  download_speed_bps bigint not null default 0,
  upload_speed_bps bigint not null default 0,
  free_space_bytes bigint,
  active_count integer not null default 0,
  ready_count integer not null default 0,
  seeding_count integer not null default 0,
  last_error text,
  polled_at timestamptz not null default now()
);
