-- What a person picked in a player for one title: the language to hear and the subtitles to read (or none). It is
-- followed for that title's other episodes and plays, over their general choices (playback_preference).
create table title_playback_choice (
  user_id uuid not null references app_user(id) on delete cascade,
  work_id uuid not null references work(id) on delete cascade,
  choice jsonb not null default '{}',
  updated_at timestamptz not null default now(),
  primary key (user_id, work_id)
);
