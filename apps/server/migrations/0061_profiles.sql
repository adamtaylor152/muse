-- Household profiles: a managed profile is an app_user row under an account (parent_id). It has no email or
-- password and is reached by switching to it from the account's session. Each profile, the account's own
-- included, can have a PIN (only a hash is stored).
alter table app_user add column parent_id uuid references app_user (id) on delete cascade;
alter table app_user add column pin_hash text;
-- A managed profile sits directly under an account and is never an admin.
alter table app_user add constraint app_user_managed check (parent_id is null or (parent_id <> id and not ('admin' = any (roles))));
create index app_user_parent on app_user (parent_id) where parent_id is not null;
