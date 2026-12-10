-- Music power suite: Navidrome/Subsonic media servers, ListenBrainz scrobbling, synced music playlists, and release radar tracking.

alter table media_server drop constraint if exists media_server_kind_check;
alter table media_server add constraint media_server_kind_check check (kind in ('plex', 'jellyfin', 'emby', 'subsonic'));

create table if not exists listenbrainz_scrobble (
  user_id      uuid not null references app_user (id) on delete cascade,
  play_key     text not null,
  submitted_at timestamptz not null default now(),
  primary key (user_id, play_key)
);

create table if not exists music_list_playlist (
  subscription_id uuid not null references music_list_subscription (id) on delete cascade,
  server_id       uuid not null references media_server (id) on delete cascade,
  playlist_key    text not null,
  title           text not null,
  updated_at      timestamptz not null default now(),
  primary key (subscription_id, server_id)
);

create table if not exists music_radar_seen (
  mbid    text primary key,
  seen_at timestamptz not null default now()
);
