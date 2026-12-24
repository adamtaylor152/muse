-- A library groups one or more root folders of one kind under a display name ("Movies", "Kids' films").
-- Per-library options live in `options`; per-user access and home-screen visibility will reference library.id.
create table library (
  id         uuid primary key default gen_random_uuid(),
  name       text not null check (btrim(name) <> ''),
  kind       text not null check (kind in ('movie', 'series', 'music')),
  options    jsonb not null default '{}' check (jsonb_typeof(options) = 'object'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, kind) -- target of root_folder's composite key, so a folder can only sit in a library of its own kind
);
create unique index library_name on library (lower(name));

alter table root_folder add column library_id uuid;

-- The first library of a kind is its default: folders added without a library land there, and it is created on demand.
create function default_library_id(k text) returns uuid language plpgsql as $$
declare
  found uuid;
  label text := case k when 'movie' then 'Movies' when 'series' then 'TV shows' else 'Music' end;
begin
  -- Serialise per kind so two concurrent first folders cannot create two default libraries.
  perform pg_advisory_xact_lock(hashtext('muse.default_library.' || k));
  select id into found from library where kind = k order by created_at, id limit 1;
  if found is not null then return found; end if;
  insert into library (name, kind) values (label, k) on conflict do nothing returning id into found;
  if found is null then -- the plain name is taken by a library of another kind
    insert into library (name, kind) values (label || ' (' || gen_random_uuid()::text || ')', k) returning id into found;
  end if;
  return found;
end $$;

-- Every existing writer inserts (path, kind) only; this keeps them valid and keeps kind and library in step.
create function root_folder_assign_library() returns trigger language plpgsql as $$
begin
  if new.library_id is null
     or (tg_op = 'UPDATE' and new.kind is distinct from old.kind and new.library_id is not distinct from old.library_id) then
    new.library_id := default_library_id(new.kind);
  end if;
  return new;
end $$;
create trigger root_folder_library before insert or update of kind, library_id on root_folder
  for each row execute function root_folder_assign_library();

-- Existing installs: one library per kind in use, no user action.
update root_folder set library_id = default_library_id(kind);

alter table root_folder alter column library_id set not null;
alter table root_folder add constraint root_folder_library_fkey
  foreign key (library_id, kind) references library (id, kind) on delete restrict;
create index root_folder_library on root_folder (library_id);
