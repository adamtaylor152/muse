-- Each person's own playback choices (playback-preferences.ts): languages, subtitles, quality, skipping.
-- device '' holds the choices for the whole account; any other value overrides them on that one device.
create table playback_preference (
  user_id    uuid not null references app_user(id) on delete cascade,
  device     text not null default '',
  prefs      jsonb not null default '{}',
  updated_at timestamptz not null default now(),
  primary key (user_id, device)
);
