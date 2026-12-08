-- A work's genre names, stored and indexed for library filters. TMDB's (`[{ id, name }]` in its details) win; else the
-- plain list an import left in work.metadata. Triggers keep it current however the details, metadata or IDs change.
create function work_genres(w_id uuid, meta jsonb) returns text[] language sql stable as $$
  select coalesce(
    nullif(array(select g->>'name' from external_id e
      join source_record s on s.provider = 'tmdb' and s.namespace = e.namespace and s.value = e.value
      cross join jsonb_array_elements(case jsonb_typeof(s.payload->'genres') when 'array' then s.payload->'genres' end) g
      where e.work_id = w_id and e.provider = 'tmdb' and e.status = 'current'), '{}'),
    array(select jsonb_array_elements_text(case jsonb_typeof(meta->'genres') when 'array' then meta->'genres' end)))
$$;

alter table work add column genres text[] not null default '{}';
update work set genres = work_genres(id, metadata);
create index work_genres on work using gin (genres);

create function work_genres_from_metadata() returns trigger language plpgsql as $$
begin
  new.genres := work_genres(new.id, new.metadata);
  return new;
end $$;
create trigger work_genres before insert or update of metadata on work
  for each row execute function work_genres_from_metadata();

create function work_genres_from_source() returns trigger language plpgsql as $$
begin
  update work w set genres = work_genres(w.id, w.metadata)
  from external_id e
  where e.work_id = w.id and e.provider = 'tmdb' and e.namespace = new.namespace and e.value = new.value;
  return null;
end $$;
create trigger work_genres after insert or update of payload on source_record
  for each row when (new.provider = 'tmdb') execute function work_genres_from_source();

create function work_genres_from_id() returns trigger language plpgsql as $$
begin
  if coalesce(new.provider, old.provider) <> 'tmdb' then return null; end if;
  if tg_op <> 'INSERT' and old.work_id is not null then
    update work set genres = work_genres(id, metadata) where id = old.work_id;
  end if;
  if tg_op <> 'DELETE' and new.work_id is not null then
    update work set genres = work_genres(id, metadata) where id = new.work_id;
  end if;
  return null;
end $$;
create trigger work_genres after insert or update of work_id, status or delete on external_id
  for each row execute function work_genres_from_id();
