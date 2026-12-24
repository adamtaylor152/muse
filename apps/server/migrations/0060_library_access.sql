-- Per-library access per person. 'all' (the default, and what every existing account gets) means every library,
-- including ones added later; 'selected' means only the libraries listed in user_library. Admins always see
-- everything, whatever is stored here. Enforced in one place: apps/server/src/access.ts.
alter table app_user add column library_access text not null default 'all' check (library_access in ('all', 'selected'));

create table user_library (
  user_id    uuid not null references app_user (id) on delete cascade,
  library_id uuid not null references library (id) on delete cascade,
  granted_at timestamptz not null default now(),
  primary key (user_id, library_id)
);
create index user_library_library on user_library (library_id);
