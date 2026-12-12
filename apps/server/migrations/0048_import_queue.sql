-- Persistent sequential service migration/import queue for massive libraries (300k+ episodes).
-- Stores encrypted source credentials and live chunked progress so multi-service imports survive
-- page reloads, setup completion, pause/resume, and server restarts without blocking setup.
create table if not exists import_queue (
  id            uuid primary key default gen_random_uuid(),
  position      int not null,
  app           text not null check (app in ('sonarr', 'radarr', 'lidarr', 'seerr', 'tautulli')),
  label         text not null,
  source_config jsonb not null default '{}',
  keep_syncing  boolean not null default true,
  status        text not null default 'queued'
                check (status in ('queued', 'running', 'paused', 'completed', 'failed', 'cancelled')),
  phase         text not null default 'queued',
  progress      jsonb not null default '{}',
  error         text,
  started_at    timestamptz,
  finished_at   timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

create index if not exists import_queue_status_pos on import_queue (status, position, created_at);
-- Enforce strict sequential execution across all worker processes at the database level.
create unique index if not exists import_queue_single_running on import_queue ((1)) where status = 'running';
