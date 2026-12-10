-- First-class cross-library tags on works (movies, shows, artists, albums) + GIN index.
alter table work add column if not exists tags text[] not null default '{}';
create index if not exists work_tags_gin_idx on work using gin (tags);

-- Monitored TMDB movie franchises ("Complete the Series").
create table if not exists movie_collection_monitor (
  tmdb_collection_id integer primary key,
  name text not null,
  poster_path text,
  backdrop_path text,
  monitored boolean not null default true,
  target_id uuid references quality_target(id) on delete set null,
  root_folder_id uuid references root_folder(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
