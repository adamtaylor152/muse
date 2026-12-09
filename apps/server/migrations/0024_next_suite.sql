-- Roadmap suite: single-episode requests and request override routing rules.

alter table request
  add column if not exists episodes jsonb not null default '{}';

create table if not exists request_rule (
  id              uuid primary key default gen_random_uuid(),
  name            text not null,
  priority        int not null default 100,
  enabled         boolean not null default true,
  media_type      text check (media_type in ('movie', 'tv', 'music')),
  is_4k           boolean,
  genres          text[] not null default '{}',
  languages       text[] not null default '{}',
  user_ids        uuid[] not null default '{}',
  target_id       uuid references quality_target (id) on delete set null,
  root_folder_id  uuid references root_folder (id) on delete set null,
  auto_approve    boolean,
  created_at      timestamptz not null default now()
);

create index if not exists request_rule_priority_idx on request_rule (priority, created_at);
