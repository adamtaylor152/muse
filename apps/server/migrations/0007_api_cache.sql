-- Provider responses for discovery pages (title, person, trending), so each is asked for once and then served from here.
create table api_cache (
  key text primary key,
  body jsonb not null,
  fetched_at timestamptz not null default now()
);
