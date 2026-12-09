-- v1 Experience suite: smart collections with seasonal pinning & release radar alert tracking.

create table if not exists smart_collection (
  id             uuid primary key default gen_random_uuid(),
  name           text not null,
  description    text,
  media_type     text not null default 'movie' check (media_type in ('movie', 'series')),
  rules          jsonb not null default '{}',
  season_start   text check (season_start is null or season_start ~ '^\d{2}-\d{2}$'),
  season_end     text check (season_end is null or season_end ~ '^\d{2}-\d{2}$'),
  pin_to_home    boolean not null default false,
  sync_servers   boolean not null default true,
  enabled        boolean not null default true,
  sort_by        text not null default 'added' check (sort_by in ('added', 'rating', 'year', 'title')),
  limit_count    int not null default 50 check (limit_count between 1 and 500),
  last_synced_at timestamptz,
  created_at     timestamptz not null default now()
);

create table if not exists release_alert_sent (
  id         bigserial primary key,
  work_id    uuid not null references work (id) on delete cascade,
  user_id    uuid references app_user (id) on delete cascade,
  milestone  text not null check (milestone in ('theatrical', 'digital', 'physical')),
  sent_at    timestamptz not null default now()
);

create unique index if not exists release_alert_sent_uniq
  on release_alert_sent (work_id, milestone, coalesce(user_id, '00000000-0000-0000-0000-000000000000'::uuid));
