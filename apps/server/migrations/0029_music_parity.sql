-- Music parity: saved music wantlist, subscribable music lists/charts, list exclusions, and music smart collections.

create table if not exists music_watchlist_item (
  user_id     uuid not null references app_user (id) on delete cascade,
  kind        text not null check (kind in ('artist', 'album')),
  mbid        text not null,
  title       text not null,
  artist_name text,
  year        int,
  cover_url   text,
  source      text not null default 'muse' check (source in ('muse', 'list', 'listenbrainz')),
  added_at    timestamptz not null default now(),
  requested   boolean not null default false,
  primary key (user_id, kind, mbid)
);
create index if not exists music_watchlist_item_added on music_watchlist_item (user_id, added_at desc);

create table if not exists music_list_subscription (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references app_user (id) on delete cascade,
  list_id    text not null,
  title      text not null,
  mode       text not null check (mode in ('shelf', 'watchlist', 'add')),
  options    jsonb not null default '{}',
  synced_at  timestamptz,
  result     jsonb,
  created_at timestamptz not null default now(),
  unique (user_id, list_id)
);

create table if not exists music_list_subscription_item (
  subscription_id uuid not null references music_list_subscription (id) on delete cascade,
  kind            text not null check (kind in ('artist', 'album')),
  mbid            text not null,
  acted           text not null check (acted in ('owned', 'added', 'requested', 'watchlisted', 'refused')),
  at              timestamptz not null default now(),
  left_at         timestamptz,
  primary key (subscription_id, kind, mbid)
);
create index if not exists music_list_subscription_item_key on music_list_subscription_item (kind, mbid);

create table if not exists music_list_exclusion (
  kind        text not null check (kind in ('artist', 'album')),
  mbid        text not null,
  title       text not null,
  artist_name text,
  reason      text not null,
  created_at  timestamptz not null default now(),
  primary key (kind, mbid)
);

alter table smart_collection drop constraint if exists smart_collection_media_type_check;
alter table smart_collection add constraint smart_collection_media_type_check check (media_type in ('movie', 'series', 'album'));
