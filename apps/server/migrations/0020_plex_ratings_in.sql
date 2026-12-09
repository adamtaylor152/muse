-- Bringing ratings in from Plex is each person's choice, off by default: tools like Kometa fill Plex's personal rating
-- with IMDb or critic scores in bulk, which aren't anyone's own ratings. Sending MUSE ratings to Plex doesn't depend on it.
alter table app_user add column plex_ratings_in boolean not null default false;
