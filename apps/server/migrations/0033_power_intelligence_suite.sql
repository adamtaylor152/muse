-- Power Intelligence Suite:
-- 1. TRaSH Guides / Community Quality Pack sync tracking
-- 2. XEM & custom Scene-to-TVDB episode numbering mappings
-- 3. Household Movie Night / Watch-Together voting sessions

create table if not exists quality_pack_sync (
  target_id uuid primary key references quality_target(id) on delete cascade,
  pack_id text not null,
  pack_version text not null,
  synced_at timestamptz not null default now()
);

create table if not exists scene_mapping (
  id uuid primary key default gen_random_uuid(),
  work_id uuid not null references work(id) on delete cascade,
  source text not null default 'manual' check (source in ('xem', 'manual')),
  scene_season int not null check (scene_season >= 0),
  scene_episode_start int not null check (scene_episode_start >= 1),
  scene_episode_end int check (scene_episode_end is null or scene_episode_end >= scene_episode_start),
  canonical_season int not null check (canonical_season >= 0),
  canonical_episode_start int not null check (canonical_episode_start >= 1),
  absolute_start int check (absolute_start is null or absolute_start >= 1),
  note text,
  created_at timestamptz not null default now()
);
create index if not exists idx_scene_mapping_work on scene_mapping (work_id, source, scene_season, scene_episode_start);

create table if not exists movie_night_session (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  created_by uuid references app_user(id) on delete set null,
  participant_ids uuid[] not null default '{}',
  candidates jsonb not null default '[]',
  votes jsonb not null default '{}',
  winner_work_id uuid references work(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
