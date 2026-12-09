-- Each person's own star rating of a film or show, 1–10 like Plex (5 stars, halves allowed). Kept in step with the
-- rating on their Plex account both ways. A rating cleared in MUSE stays as a row with no rating, so a read from Plex
-- that began before the clear can't bring the old rating back.
create table user_rating (
  user_id  uuid not null references app_user (id) on delete cascade,
  work_id  uuid not null references work (id) on delete cascade,
  rating   smallint check (rating between 1 and 10),  -- null: cleared in MUSE at rated_at
  rated_at timestamptz not null default now(),
  primary key (user_id, work_id)
);
