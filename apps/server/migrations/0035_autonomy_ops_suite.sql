-- Autonomy & Ops Suite:
-- 1. Smart Missing & Upgrade Backlog Hunter state & run log
-- 2. Dual-Version 4K + 1080p Companion automation state
-- 3. Rich Household Newsletter delivery log

create table if not exists work_hunt_state (
  work_id        uuid primary key references work(id) on delete cascade,
  last_hunted_at timestamptz not null default now(),
  last_kind      text not null check (last_kind in ('missing', 'upgrade')),
  last_result    text not null default 'queued',
  hunt_count     int not null default 1
);

create index if not exists idx_work_hunt_state_last on work_hunt_state (last_hunted_at asc);

create table if not exists hunter_run (
  id                bigserial primary key,
  started_at        timestamptz not null default now(),
  finished_at       timestamptz,
  mode              text not null default 'scheduled',
  searched_missing  int not null default 0,
  searched_upgrades int not null default 0,
  skipped_reason    text,
  items             jsonb not null default '[]'
);

create table if not exists companion_4k_state (
  work_id             uuid primary key references work(id) on delete cascade,
  companion_target_id uuid references quality_target(id) on delete set null,
  reason              text not null,
  added_at            timestamptz not null default now(),
  last_remote_play_at timestamptz
);

create table if not exists newsletter_log (
  id              bigserial primary key,
  sent_at         timestamptz not null default now(),
  recipient_count int not null default 0,
  item_count      int not null default 0,
  subject         text not null,
  status          text not null,
  detail          text
);
