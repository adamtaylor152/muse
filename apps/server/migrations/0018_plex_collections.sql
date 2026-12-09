-- Lists kept as collections on Plex: the collections MUSE made, one per subscription, server and library. MUSE only
-- ever changes or deletes the collections listed here.
create table plex_collection (
  subscription_id uuid not null references list_subscription (id) on delete cascade,
  server_id       uuid not null references media_server (id) on delete cascade,
  section_key     text not null,
  rating_key      text not null,
  primary key (subscription_id, server_id, section_key)
);
