-- Signing in a TV or other app by a short code (device-sign-in.ts): the device shows a code, someone already signed
-- in approves it, and the device collects its own token. Codes are kept hashed and last ten minutes.
create table device_sign_in (
  id               uuid primary key default gen_random_uuid(),
  user_code_hash   text not null unique, -- what the person types
  device_code_hash text not null unique, -- what the device asks with; never shown to the person
  client_device_id text not null,
  device_name      text not null,
  platform         text not null,
  app_version      text,
  address          text,
  created_at       timestamptz not null default now(),
  expires_at       timestamptz not null,
  approved_by      uuid references app_user (id) on delete cascade,
  decided_at       timestamptz,          -- approved (approved_by set) or refused (approved_by null)
  redeemed_at      timestamptz           -- the device has collected its token: a code works once
);
create index device_sign_in_expires on device_sign_in (expires_at);

-- TVs and other apps sign in as devices too.
alter table mobile_device drop constraint mobile_device_platform_check;
alter table mobile_device add constraint mobile_device_platform_check
  check (platform in ('ios', 'ipados', 'watchos', 'android', 'wearos', 'tvos', 'androidtv', 'firetv', 'other'));
