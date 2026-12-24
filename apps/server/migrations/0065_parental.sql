-- Parental controls (access.ts): rating limits in other countries' systems, tags, and whether unrated titles show.

-- A title's age rating in one country, from its saved TMDB record (the one-argument form reads the US one).
create function tmdb_certification(payload jsonb, country text) returns text language sql immutable as $$
  select coalesce(
    (select d->>'certification' from jsonb_array_elements(payload->'release_dates'->'results') r, jsonb_array_elements(r->'release_dates') d
     where r->>'iso_3166_1' = country and d->>'certification' <> '' limit 1),
    (select r->>'rating' from jsonb_array_elements(payload->'content_ratings'->'results') r where r->>'iso_3166_1' = country and r->>'rating' <> '' limit 1))
$$;

-- { allowUnrated?: true, blockedTags?: string[], allowedTags?: string[] }. Empty = as before: with a rating limit,
-- titles with no rating stay hidden, and tags limit nothing. A limit in another country's system is kept in
-- rating_cap as "GB:12" (country, colon, rating); a plain value is a US rating, as it always was.
alter table app_user add column parental jsonb not null default '{}';
