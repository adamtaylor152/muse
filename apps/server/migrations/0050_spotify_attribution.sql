-- Spotify attribution & branding compliance (MUSE-39):
-- 1) Persist Spotify ID and explicit content classifier separately from local/MusicBrainz reconciliation keys
--    so unowned Spotify-imported tracks retain open.spotify.com link-backs and explicit badges even after MBID matching.
-- 2) One-time cleanup of any legacy Spotify CDN (scdn.co / spotifycdn.com) cover art URLs previously persisted
--    into local tables detached from Spotify attribution (host-only match so custom URLs are untouched).

alter table music_like
  add column if not exists spotify_id text,
  add column if not exists explicit boolean not null default false;

alter table music_playlist_track
  add column if not exists spotify_id text,
  add column if not exists explicit boolean not null default false;

update music_like
   set cover_url = null
 where cover_url ~* '^https?://([^/?#]*\.)?(scdn\.co|spotifycdn\.com)([:/?#]|$)';

update music_playlist
   set cover_url = null
 where cover_url ~* '^https?://([^/?#]*\.)?(scdn\.co|spotifycdn\.com)([:/?#]|$)';

update music_playlist_track
   set cover_url = null
 where cover_url ~* '^https?://([^/?#]*\.)?(scdn\.co|spotifycdn\.com)([:/?#]|$)';

update music_watchlist_item
   set cover_url = null
 where cover_url ~* '^https?://([^/?#]*\.)?(scdn\.co|spotifycdn\.com)([:/?#]|$)';
