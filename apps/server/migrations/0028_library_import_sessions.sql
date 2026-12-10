-- Persistent Library Import scan sessions so multi-thousand-item reviews and manual
-- confirmations survive browser refreshes and server restarts.
create table library_import_session (
  id         uuid primary key,
  path       text not null,
  kind       text not null check (kind in ('movie', 'series', 'music')),
  phase      text not null,
  state      jsonb not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index library_import_session_updated on library_import_session (updated_at desc);
