-- Browsers as devices (devices.ts): a signed-in browser gets an id, a name its person can change, and when and
-- where it was last seen. Existing sessions keep working and show from now on.
alter table session add column id uuid not null default gen_random_uuid();
create unique index session_id on session (id);
alter table session add column name text;
alter table session add column user_agent text;
alter table session add column address text;
alter table session add column last_seen_at timestamptz not null default now();

-- What an admin told the viewer when ending their playback.
alter table playback_session add column end_message text;

-- Sign-ins, failed sign-ins and sign-outs, for the activity log. No passwords, PINs or tokens; kept 90 days.
create table auth_event (
  id      bigint generated always as identity primary key,
  at      timestamptz not null default now(),
  user_id uuid references app_user (id) on delete cascade,
  kind    text not null check (kind in ('sign-in', 'sign-in-failed', 'sign-out', 'signed-out')),
  device  text,
  address text
);
create index auth_event_at on auth_event (at desc);
