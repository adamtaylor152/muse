-- Single-use invite links. Only a hash of the token is stored; the link is shown once.
create table invite (
  id          uuid primary key default gen_random_uuid(),
  token_hash  text not null unique,
  email       text,
  note        text,
  roles       text[] not null default '{request,create_issues}',
  created_by  uuid references app_user (id) on delete set null,
  expires_at  timestamptz not null,
  used_by     uuid references app_user (id) on delete set null,
  used_at     timestamptz,
  created_at  timestamptz not null default now()
);
