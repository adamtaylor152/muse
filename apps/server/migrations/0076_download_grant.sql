-- A title kept on a device for watching offline. A grant says one person may keep one file on one device until it
-- expires. It carries no key and locks nothing: the server checks it, and the person's access as it is now, on every
-- request for the file's bytes. It ends with the device's sign-in, the person, the file or the title.
create table download_grant (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references app_user(id) on delete cascade,
  device_id uuid not null references mobile_device(id) on delete cascade,
  file_id uuid not null references file(id) on delete cascade,
  work_id uuid not null references work(id) on delete cascade,
  unit_id uuid references unit(id) on delete cascade,
  -- Null: the file as it is. Otherwise a converted copy at no more than this bitrate.
  max_kbps integer check (max_kbps between 200 and 1000000),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  unique (device_id, file_id)
);
create index download_grant_user on download_grant (user_id);
-- So removing a file, a title or an episode does not read every grant to find the ones that go with it.
create index download_grant_file on download_grant (file_id);
create index download_grant_work on download_grant (work_id);
create index download_grant_unit on download_grant (unit_id) where unit_id is not null;
