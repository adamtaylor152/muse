-- Where a collection or playlist was brought in from, so that moving in from a server a second time finds it again
-- (migration.ts). A source is '<media server id>:<the server's own id for it>'. A collection can come from several
-- servers that each have it; a playlist belongs to one person on one server.
alter table collection add column sources text[] not null default '{}';
alter table video_playlist add column source text;
create unique index video_playlist_source on video_playlist (owner_id, source) where source is not null;
