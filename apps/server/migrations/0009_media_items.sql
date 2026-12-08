-- Everything on each media server: movies, shows and episodes, matched to the library or not.
create table media_item (
  server_id   uuid not null references media_server (id) on delete cascade,
  key         text not null,                -- the server's own ID (Plex ratingKey, Jellyfin item ID)
  section_key text not null,
  type        text not null check (type in ('movie', 'show', 'episode')),
  parent_key  text,                         -- an episode's show
  title       text not null,
  year        int,
  season      int,
  episode     int,
  duration_ms int,
  guids       jsonb not null default '[]',
  files       text[] not null default '{}',
  work_id     uuid references work (id) on delete set null,
  unit_id     uuid references unit (id) on delete set null,
  -- matched/unmatched: found by ID; manual: picked by hand; ignored: someone said leave it.
  match       text not null default 'unmatched' check (match in ('matched', 'unmatched', 'manual', 'ignored')),
  added_at    timestamptz,
  seen_at     timestamptz not null default now(),
  primary key (server_id, key)
);
create index media_item_work on media_item (work_id);
create index media_item_parent on media_item (server_id, parent_key) where type = 'episode';
create index media_item_unmatched on media_item (server_id) where match = 'unmatched' and type <> 'episode';
