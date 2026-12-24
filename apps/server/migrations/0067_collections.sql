-- Collections and playlists that live in Muse (native-collections.ts).
-- A collection is shared by the household: titles an admin put together, in the order they chose.
-- Rule-based collections stay in smart_collection, and list collections in list_subscription; both show beside these.
create table collection (
  id          uuid primary key default gen_random_uuid(),
  name        text not null check (length(btrim(name)) between 1 and 120),
  description text check (description is null or length(description) <= 1000),
  sort        text not null default 'manual' check (sort in ('manual', 'title', 'year', 'added')),
  created_by  uuid references app_user (id) on delete set null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create table collection_item (
  collection_id uuid not null references collection (id) on delete cascade,
  work_id       uuid not null references work (id) on delete cascade,
  position      int  not null,
  added_at      timestamptz not null default now(),
  primary key (collection_id, work_id)
);
create index collection_item_work on collection_item (work_id);

-- A playlist belongs to one person: films and episodes in the order they will play.
create table video_playlist (
  id         uuid primary key default gen_random_uuid(),
  owner_id   uuid references app_user (id) on delete cascade, -- null only on an install with no accounts
  name       text not null check (length(btrim(name)) between 1 and 120),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index video_playlist_owner on video_playlist (owner_id, updated_at desc);
create table video_playlist_item (
  id          uuid primary key default gen_random_uuid(),
  playlist_id uuid not null references video_playlist (id) on delete cascade,
  work_id     uuid not null references work (id) on delete cascade,
  unit_id     uuid references unit (id) on delete cascade, -- the episode; null for a film, or for a show "whatever is next"
  position    int  not null
);
create index video_playlist_item_playlist on video_playlist_item (playlist_id, position);
