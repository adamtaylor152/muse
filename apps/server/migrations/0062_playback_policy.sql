-- What a person may do when they play something (playback-policy.ts): play at all, play away from home, have a title
-- converted for their device, download, how many streams at once, and a bitrate limit away from home.
-- Empty means everything is allowed, so existing accounts keep what they had.
alter table app_user add column playback jsonb not null default '{}';
-- An invitation can carry the libraries and playback rules its new account starts with. Null libraries = every library.
alter table invite add column library_ids uuid[];
alter table invite add column playback jsonb not null default '{}';
