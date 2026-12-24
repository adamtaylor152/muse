-- A device signed in from a code that another signed-in app made (the QR code) is tied to that app: when the app is
-- signed out or its tokens are revoked, what it paired goes with it. A stolen app token could otherwise leave behind
-- a device of its own that outlives the theft being noticed.
alter table mobile_pairing_code add column if not exists made_by_device uuid references mobile_device (id) on delete set null;
alter table mobile_device add column if not exists paired_by uuid references mobile_device (id) on delete set null;
create index if not exists idx_mobile_device_paired_by on mobile_device (paired_by) where paired_by is not null;

-- In the database, so every way a device ends (removed, signed out everywhere, a replayed refresh token, signed in
-- again) ends what it paired. The update fires this trigger again for each of those, so a chain ends as a whole.
create or replace function revoke_paired_devices() returns trigger language plpgsql as $$
begin
  update mobile_device set revoked_at = new.revoked_at where paired_by = new.id and revoked_at is null;
  return null;
end $$;
drop trigger if exists mobile_device_revoke_paired on mobile_device;
create trigger mobile_device_revoke_paired after update of revoked_at on mobile_device
  for each row when (old.revoked_at is null and new.revoked_at is not null) execute function revoke_paired_devices();
