-- Music automation depth: concert tour alert deduplication & playlist source keys for ListenBrainz Weekly auto-import.

create table if not exists music_concert_alert (
  event_key   text primary key,
  artist_mbid text not null,
  artist_name text not null,
  event_name  text not null,
  event_date  text,
  venue       text,
  city        text,
  country     text,
  url         text,
  notified_at timestamptz not null default now()
);

create index if not exists idx_music_concert_alert_at on music_concert_alert (notified_at desc);

alter table music_playlist add column if not exists source_key text;
create unique index if not exists idx_music_playlist_source_key on music_playlist (source_key) where source_key is not null;
