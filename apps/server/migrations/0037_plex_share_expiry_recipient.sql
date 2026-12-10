-- Bind Plex share expirations to the actual invited recipient and enforce unredeemed time-limited Plex invites.

alter table invite add column if not exists plex_access_expires_at timestamptz;
alter table invite add column if not exists plex_access_revoked_at timestamptz;
alter table plex_share_expiry add column if not exists target_email text;
