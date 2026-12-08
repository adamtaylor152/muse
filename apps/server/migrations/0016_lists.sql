-- Lists people subscribe to: MUSE's own (from the aggregator, ids muse-…, trakt-…, tmdb-…) or their own Trakt lists
-- (me-…). A subscription shows the list on Home, puts its titles on the watchlist, or adds/asks for them.
create table list_subscription (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references app_user (id) on delete cascade,
  list_id    text not null,
  title      text not null,
  mode       text not null check (mode in ('shelf', 'watchlist', 'add')),
  options    jsonb not null default '{}',  -- { types, minRating, yearFrom, yearTo, perSync, onLeave }
  synced_at  timestamptz,
  result     jsonb,                        -- what the last sync did, or why it failed
  created_at timestamptz not null default now(),
  unique (user_id, list_id)
);

-- Titles a subscription has dealt with, so each is acted on once and leaving the list can be followed.
create table list_subscription_item (
  subscription_id uuid not null references list_subscription (id) on delete cascade,
  type     text not null check (type in ('movie', 'tv')),
  tmdb_id  int  not null,
  acted    text not null check (acted in ('owned', 'added', 'requested', 'watchlisted', 'refused')),
  at       timestamptz not null default now(),
  left_at  timestamptz,                    -- gone from the list since
  primary key (subscription_id, type, tmdb_id)
);
create index list_subscription_item_title on list_subscription_item (type, tmdb_id);

-- Titles no list may add again: someone removed one a list had added, or excluded it by hand.
create table list_exclusion (
  type       text not null check (type in ('movie', 'tv')),
  tmdb_id    int  not null,
  title      text not null,
  reason     text not null,
  created_at timestamptz not null default now(),
  primary key (type, tmdb_id)
);

-- Trakt sign-ins: tokens sealed like Plex's. Access tokens last a day; the refresh token changes with each refresh.
alter table identity drop constraint identity_provider_check;
alter table identity add constraint identity_provider_check check (provider in ('plex', 'jellyfin', 'oidc', 'trakt'));
alter table identity add column refresh_token text;  -- sealed (Trakt)

-- Watchlists kept in step with Trakt too, and titles put there by a list.
alter table watchlist_item drop constraint watchlist_item_source_check;
alter table watchlist_item add constraint watchlist_item_source_check check (source in ('muse', 'plex', 'seerr', 'trakt', 'list'));
alter table watchlist_item add column on_trakt boolean not null default false;  -- on their Trakt watchlist too; gone from Trakt then means removed there
