-- Milestone 1 (Muse Music Studio): per-user Likes (tracks/albums/artists/playlists) with optional 1–5 star rating,
-- plus playlist studio organization (pinned, folder_name, smart_rules).

create table if not exists music_like (
  owner_key   text not null,
  user_id     uuid references app_user (id) on delete cascade,
  kind        text not null check (kind in ('track', 'album', 'artist', 'playlist')),
  target_id   text not null,
  rating      smallint check (rating is null or (rating between 1 and 5)),
  title       text not null,
  artist_name text,
  album_title text,
  cover_url   text,
  file_id     uuid references file (id) on delete set null,
  work_id     uuid references work (id) on delete set null,
  mbid        text,
  album_mbid  text,
  duration_ms int,
  created_at  timestamptz not null default now(),
  primary key (owner_key, kind, target_id)
);

create index if not exists idx_music_like_owner_kind_at on music_like (owner_key, kind, created_at desc);
create index if not exists idx_music_like_file on music_like (file_id) where file_id is not null;

alter table music_playlist add column if not exists pinned boolean not null default false;
alter table music_playlist add column if not exists folder_name text;
alter table music_playlist add column if not exists smart_rules jsonb;

create index if not exists idx_music_playlist_pinned on music_playlist (pinned desc, updated_at desc);
