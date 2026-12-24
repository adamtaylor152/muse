-- Where a collection or playlist was brought in from (migration.ts): '<server id>:<the server's own id for it>'.
-- Bringing the same one in again finds it by this instead of making a second copy.
alter table collection add column source text unique;
alter table video_playlist add column source text;
create unique index video_playlist_source on video_playlist (owner_id, source) where source is not null;
