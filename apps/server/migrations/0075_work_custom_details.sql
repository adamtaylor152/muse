-- What an admin typed for a title (Edit details on its page) is kept in work.metadata.custom: title, year, overview,
-- poster_path, backdrop_path. A key that is there is locked: a refresh from the catalogue must not put the old value back.
-- Refreshes merge into metadata and never touch `custom`, so overview and artwork are safe; title and year are columns
-- every refresh writes, so this trigger puts the typed value back on any write.
-- ponytail: the library, a title's page and the client API read the custom overview and artwork; rows built elsewhere
-- (Discover, collections' poster strips, the newsletter, statistics) still show the catalogue's picture. Add it there when asked.
create or replace function work_keep_custom() returns trigger language plpgsql as $$
declare c jsonb := new.metadata->'custom';
begin
  if c is null then return new; end if;
  if c ? 'title' then new.title := c->>'title'; end if;
  if c ? 'year' then new.year := (c->>'year')::int; end if;
  return new;
end $$;
drop trigger if exists work_keep_custom on work;
create trigger work_keep_custom before insert or update on work for each row execute function work_keep_custom();
