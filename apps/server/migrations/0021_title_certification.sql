-- A title's US age rating from its saved TMDB record: a film's first certification, a show's content rating.
-- Used to show people with a rating cap only what's within it.
create function tmdb_certification(payload jsonb) returns text language sql immutable as $$
  select coalesce(
    (select d->>'certification' from jsonb_array_elements(payload->'release_dates'->'results') r, jsonb_array_elements(r->'release_dates') d
     where r->>'iso_3166_1' = 'US' and d->>'certification' <> '' limit 1),
    (select r->>'rating' from jsonb_array_elements(payload->'content_ratings'->'results') r where r->>'iso_3166_1' = 'US' and r->>'rating' <> '' limit 1))
$$;

-- Shows were saved without their content ratings: read each show in the library again, once, at low priority.
insert into job (kind, payload, dedupe_key, priority)
select 'refresh-metadata', jsonb_build_object('workId', w.id), 'refresh-metadata:' || w.id, -10
from work w where w.kind = 'series' and w.added_at is not null and w.status = 'active'
on conflict do nothing;
