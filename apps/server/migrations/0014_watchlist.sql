-- Each person's watchlist: titles they mean to watch, by TMDB ID. Kept in step with their Plex watchlist when Plex is linked.
create table watchlist_item (
  user_id    uuid not null references app_user (id) on delete cascade,
  type       text not null check (type in ('movie', 'tv')),
  tmdb_id    int  not null,
  title      text not null,
  year       int,
  added_at   timestamptz not null default now(),
  source     text not null default 'muse' check (source in ('muse', 'plex', 'seerr')),
  plex_key   text,                              -- Plex's key while it's on their Plex watchlist too; gone from Plex then means removed there
  removed_at timestamptz,                       -- removed in MUSE, still to come off Plex (kept until it has)
  requested  boolean not null default false,    -- "ask for what I add" has dealt with it
  primary key (user_id, type, tmdb_id)
);
create index watchlist_item_added on watchlist_item (user_id, added_at desc) where removed_at is null;
