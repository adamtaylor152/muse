-- Muse's own playback sessions under the playback rules, and watch state that keeps up with plays that arrive late.

-- A session a playback rule ends says why in end_message (0063_devices.sql), as one an admin ends does.
-- paused_at is when the current pause began, for the "paused too long" rule. policy_previewed_at marks a session a rule
-- would have ended while rules are in dry run, so that is written down once.
alter table playback_session
  add column paused_at timestamptz,
  add column policy_previewed_at timestamptz;

-- When the person last said "not watched": finished plays older than this never bring it back, newer ones do, even
-- when they arrive late and the resume point has moved on since.
alter table watch_state add column cleared_at timestamptz;
-- Rows that are unwatched today may have been cleared by hand (and perhaps started again since): treat them as
-- cleared when they last changed, so a finished play from before then does not bring "watched" back.
update watch_state set cleared_at = updated_at where not watched;

-- Media server items whose title was found (or changed) after their plays were folded into watch_state: the next two
-- folds read their plays again (two, because a match can land while the history is being rebuilt).
create table watch_state_refold (
  server_id uuid not null,
  item_key  text not null,
  folds     int not null default 0,
  primary key (server_id, item_key)
);
create function queue_watch_state_refold() returns trigger language plpgsql as $$
begin
  insert into watch_state_refold (server_id, item_key) values (new.server_id, new.key)
  on conflict (server_id, item_key) do update set folds = 0;
  return null;
end $$;
-- Films and episodes only: they are what watch_state holds (a music sync matches thousands of tracks at a time).
create trigger media_item_matched after update of work_id, unit_id on media_item
  for each row when (new.type in ('movie', 'episode') and new.work_id is not null and (new.work_id, new.unit_id) is distinct from (old.work_id, old.unit_id))
  execute function queue_watch_state_refold();
-- The fold finds an item's plays by server and item.
create index play_event_item on play_event (server_id, item_key);
