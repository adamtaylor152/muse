-- What an admin typed for a title (Edit details on its page) is kept in work.metadata.custom: title, year, overview,
-- poster_path, backdrop_path. A key that is there is locked: a refresh from the catalogue must not put the old value back.
-- Refreshes merge into metadata and never touch `custom`, so overview and artwork are safe; title and year are columns
-- every refresh writes, so this trigger puts the typed value back on any write. The catalogue's own title and year are
-- kept beside it in metadata.customWas: releases are named after them, and unlocking a field puts them back.
-- ponytail: the library, a title's page and the client API read the custom overview and artwork; rows built elsewhere
-- (Discover, collections' poster strips, the newsletter, statistics) still show the catalogue's picture. Add it there when asked.
create or replace function work_keep_custom() returns trigger language plpgsql as $$
declare
  c jsonb := coalesce(new.metadata->'custom', '{}');
  before jsonb := case when tg_op = 'UPDATE' then coalesce(old.metadata->'custom', '{}') else '{}' end;
  was jsonb := coalesce(new.metadata->'customWas', '{}');
begin
  if c = '{}' and before = '{}' then return new; end if;
  if c ? 'title' then
    if not before ? 'title' or new.title is distinct from old.title then was := was || jsonb_build_object('title', new.title); end if;
    new.title := c->>'title';
  elsif before ? 'title' then
    if new.title is not distinct from old.title then new.title := coalesce(was->>'title', new.title); end if;
    was := was - 'title';
  end if;
  if c ? 'year' then
    if not before ? 'year' or new.year is distinct from old.year then was := was || jsonb_build_object('year', new.year); end if;
    new.year := (c->>'year')::int;
  elsif before ? 'year' then
    if new.year is not distinct from old.year then new.year := (was->>'year')::int; end if;
    was := was - 'year';
  end if;
  new.metadata := jsonb_set(new.metadata, '{customWas}', was);
  return new;
end $$;
drop trigger if exists work_keep_custom on work;
create trigger work_keep_custom before insert or update on work for each row execute function work_keep_custom();
