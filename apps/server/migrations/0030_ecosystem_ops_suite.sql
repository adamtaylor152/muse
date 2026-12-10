-- Ecosystem & Operations Suite: household request upvoting and non-destructive poster overlay backups.

create table request_vote (
  request_id uuid not null references request(id) on delete cascade,
  user_id uuid not null references app_user(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (request_id, user_id)
);
create index request_vote_request_idx on request_vote (request_id);

create table poster_overlay_backup (
  work_id uuid not null references work(id) on delete cascade,
  server_id uuid not null references media_server(id) on delete cascade,
  item_key text not null,
  original_poster_url text,
  original_poster_b64 text,
  applied_badges text[] not null default '{}',
  applied_at timestamptz not null default now(),
  primary key (work_id, server_id, item_key)
);
create index poster_overlay_backup_server_idx on poster_overlay_backup (server_id);
