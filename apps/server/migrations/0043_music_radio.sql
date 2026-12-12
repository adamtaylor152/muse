-- Milestone 4C: Saved Live Internet Radio Stations (Radio Browser directory & custom streams).
create table if not exists music_radio_station (
  id uuid primary key default gen_random_uuid(),
  user_id text not null default 'local',
  station_uuid text,
  name text not null,
  stream_url text not null,
  homepage text,
  favicon text,
  country text,
  language text,
  tags text[] not null default '{}',
  codec text,
  bitrate int,
  created_at timestamptz not null default now(),
  unique (user_id, stream_url)
);

create index if not exists music_radio_station_user_idx
  on music_radio_station (user_id, created_at desc);
