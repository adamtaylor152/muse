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

-- Signing a device out also ends the signed stream links its person holds (video.ts): links made before this stop working.
alter table app_user add column links_reset_at timestamptz;

-- Sign-ins, failed sign-ins and sign-outs, for the activity log. No passwords, PINs or tokens; kept 90 days.
-- Removing a person removes their lines too: the log is their data.
create table auth_event (
  id      bigint generated always as identity primary key,
  at      timestamptz not null default now(),
  user_id uuid references app_user (id) on delete cascade,
  kind    text not null check (kind in ('sign-in', 'sign-in-failed', 'sign-out', 'signed-out')),
  device  text,
  address text
);
create index auth_event_at on auth_event (at desc);
create index auth_event_user on auth_event (user_id);
