-- Media Ops Power Suite: Direct-Play Media Optimizer jobs, Custom Automation Hooks & run logs, and Indexer Health/Budgets.

create table if not exists media_optimize_job (
  id           uuid primary key default gen_random_uuid(),
  work_id      uuid references work (id) on delete cascade,
  file_id      uuid references file (id) on delete set null,
  file_path    text not null,
  action       text not null check (action in ('remux-mkv', 'remux-mp4-faststart', 'add-compat-audio', 'strip-streams', 'integrity-check')),
  status       text not null default 'completed' check (status in ('queued', 'running', 'completed', 'failed')),
  before_bytes bigint,
  after_bytes  bigint,
  detail       text,
  error        text,
  created_at   timestamptz not null default now(),
  completed_at timestamptz
);
create index if not exists media_optimize_job_created_idx on media_optimize_job (created_at desc);

create table if not exists automation_hook (
  id         uuid primary key default gen_random_uuid(),
  name       text not null,
  kind       text not null check (kind in ('webhook', 'script')),
  events     text[] not null default '{}',
  enabled    boolean not null default true,
  filters    jsonb not null default '{}',
  config     jsonb not null default '{}',
  timeout_ms int not null default 15000 check (timeout_ms >= 1000 and timeout_ms <= 60000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists automation_hook_run (
  id          bigserial primary key,
  hook_id     uuid not null references automation_hook (id) on delete cascade,
  event_type  text not null,
  work_id     uuid references work (id) on delete set null,
  status      text not null check (status in ('ok', 'error', 'timeout')),
  status_code int,
  duration_ms int not null default 0,
  output      text,
  created_at  timestamptz not null default now()
);
create index if not exists automation_hook_run_hook_idx on automation_hook_run (hook_id, created_at desc);

create table if not exists indexer_health (
  indexer_id           uuid primary key references indexer (id) on delete cascade,
  day                  date not null default (now() at time zone 'utc')::date,
  requests_today       int not null default 0,
  grabs_today          int not null default 0,
  consecutive_failures int not null default 0,
  last_error           text,
  cooldown_until       timestamptz,
  avg_latency_ms       int not null default 0,
  last_success_at      timestamptz,
  updated_at           timestamptz not null default now()
);
