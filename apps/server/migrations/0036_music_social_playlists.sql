-- Collaborative / shared music playlists and live household listening presence.

create table if not exists music_playlist (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid references app_user(id) on delete set null,
  title text not null,
  description text,
  collaborative boolean not null default false,
  is_shared boolean not null default true,
  share_token text unique,
  cover_url text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_music_playlist_owner on music_playlist (owner_id, updated_at desc);

create table if not exists music_playlist_member (
  playlist_id uuid not null references music_playlist(id) on delete cascade,
  user_id uuid not null references app_user(id) on delete cascade,
  role text not null default 'editor' check (role in ('editor', 'viewer')),
  added_at timestamptz not null default now(),
  primary key (playlist_id, user_id)
);

create table if not exists music_playlist_track (
  id uuid primary key default gen_random_uuid(),
  playlist_id uuid not null references music_playlist(id) on delete cascade,
  position int not null,
  work_id uuid references work(id) on delete set null,
  file_id uuid references file(id) on delete set null,
  mbid text,
  album_mbid text,
  title text not null,
  artist_name text not null,
  album_title text,
  cover_url text,
  duration_ms int,
  added_by uuid references app_user(id) on delete set null,
  added_at timestamptz not null default now()
);

create index if not exists idx_music_playlist_track_pos on music_playlist_track (playlist_id, position asc);

create table if not exists music_listening_state (
  user_id uuid primary key references app_user(id) on delete cascade,
  title text not null,
  artist_name text not null,
  album_title text,
  cover_url text,
  file_id uuid references file(id) on delete set null,
  mbid text,
  progress_sec double precision not null default 0,
  duration_sec double precision,
  is_playing boolean not null default true,
  updated_at timestamptz not null default now()
);
