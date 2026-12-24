-- What each person has watched and where they stopped, kept by Muse itself: one row per person and film or episode.
-- Written by Mark watched, by Muse's own playback sessions, and from plays and marks on Plex/Jellyfin for people who
-- linked an account (the peers). Nobody needs a Plex account to have a row here.
create table watch_state (
  user_id     uuid not null references app_user (id) on delete cascade,
  work_id     uuid not null references work (id) on delete cascade,
  unit_id     uuid references unit (id) on delete cascade, -- the episode; null for a film
  item_id     uuid generated always as (coalesce(unit_id, work_id)) stored,
  watched     boolean not null default false,
  watched_at  timestamptz,
  position_ms int not null default 0 check (position_ms >= 0), -- where to resume; 0 = from the start
  duration_ms int,
  updated_at  timestamptz not null default now(), -- when this state last changed; older plays on a peer never override it
  primary key (user_id, item_id)
);
create index watch_state_work on watch_state (user_id, work_id);
create index watch_state_recent on watch_state (user_id, updated_at desc);

-- How far Plex/Jellyfin play events have been folded into watch_state (see foldPeerPlays). Existing history is folded
-- on the first refresh-plays run after this migration.
create table watch_state_cursor (
  id            boolean primary key default true check (id),
  last_event_id bigint not null default 0
);
insert into watch_state_cursor default values;
