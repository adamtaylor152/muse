-- Plex suite v2: expiring Plex share lifecycle & guided Direct Play onboarding.

alter table invite add column plex_libraries text[] not null default '{}';
alter table invite add column access_days int;

create table plex_share_expiry (
  user_id     uuid primary key references app_user (id) on delete cascade,
  expires_at  timestamptz not null,
  note        text,
  revoked_at  timestamptz,
  created_at  timestamptz not null default now()
);
create index plex_share_expiry_due on plex_share_expiry (expires_at) where revoked_at is null;

alter table app_user add column onboarded_at timestamptz;
