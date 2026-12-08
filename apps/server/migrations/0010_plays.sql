-- What people watch. Each row is one moment of a stream as MUSE saw it (or one view imported from Plex's history);
-- plays are worked out from these by the views below, so the rules can change without rewriting anything.
create table play_event (
  id            bigint generated always as identity primary key,
  server_id     uuid not null references media_server (id) on delete cascade,
  session       text not null,              -- MUSE's ID for one stream (Plex session key + item + start), or history:<key>
  item_key      text not null,              -- the server's item ID
  account       text not null,              -- the plex.tv account ID of the person watching
  account_name  text,
  account_thumb text,
  media_type    text,                       -- movie or episode
  title         text,
  show_title    text,
  season        int,
  episode       int,
  work_id       uuid references work (id) on delete set null,
  unit_id       uuid references unit (id) on delete set null,
  state         text not null check (state in ('playing', 'paused', 'buffering', 'stopped')),
  position_ms   int not null default 0,
  duration_ms   int,
  decision      text,                       -- direct play, direct stream or transcode
  player        jsonb not null default '{}',
  source        text not null default 'live' check (source in ('live', 'plex_history')),
  at            timestamptz not null default now()
);
create index play_event_session on play_event (server_id, session, at);
create unique index play_event_imported on play_event (server_id, session) where source = 'plex_history';

-- One row per stream. Time watched only counts while playing, and never more than the clock moved (skips don't count).
create view play_session as
with e as (
  select pe.*, lag(position_ms) over w as prev_pos, lag(at) over w as prev_at, lag(state) over w as prev_state
  from play_event pe window w as (partition by server_id, session order by at, id)
)
select server_id, session, min(item_key) as item_key, min(account) as account,
  (array_agg(account_name order by at desc, id desc))[1] as account_name,
  (array_agg(account_thumb order by at desc, id desc))[1] as account_thumb,
  min(media_type) as media_type, max(title) as title, max(show_title) as show_title, max(season) as season, max(episode) as episode,
  (array_agg(work_id) filter (where work_id is not null))[1] as work_id,
  (array_agg(unit_id) filter (where unit_id is not null))[1] as unit_id,
  min(at) as started_at, max(at) as stopped_at,
  (array_agg(position_ms order by at desc, id desc))[1] as position_ms,
  max(duration_ms) as duration_ms,
  case when bool_or(source = 'plex_history') then max(coalesce(duration_ms, position_ms))
       else sum(case when prev_state = 'playing' then least(greatest(position_ms - prev_pos, 0), (extract(epoch from at - prev_at) * 1000)::bigint + 5000) else 0 end)
  end::bigint as watched_ms,
  (array_agg(decision order by at desc, id desc) filter (where decision is not null))[1] as decision,
  (array_agg(player order by at desc, id desc))[1] as player,
  min(source) as source,
  bool_or(state = 'stopped') as ended
from e group by server_id, session;

-- Plays: a stream picked up again within 6 hours, before it was finished, is the same play. Finished = 90% watched.
create view play as
with s as (
  select ps.*, coalesce(position_ms >= 0.9 * nullif(duration_ms, 0), source = 'plex_history') as complete,
    lag(stopped_at) over w as prev_stop,
    lag(coalesce(position_ms >= 0.9 * nullif(duration_ms, 0), source = 'plex_history')) over w as prev_complete
  from play_session ps window w as (partition by server_id, account, item_key order by started_at)
), g as (
  select *, sum(case when prev_stop is null or prev_complete or started_at - prev_stop > interval '6 hours' then 1 else 0 end)
    over (partition by server_id, account, item_key order by started_at) as grp
  from s
)
select server_id, min(session) as id, account, item_key,
  (array_agg(account_name order by started_at desc))[1] as account_name,
  (array_agg(account_thumb order by started_at desc))[1] as account_thumb,
  min(media_type) as media_type, max(title) as title, max(show_title) as show_title, max(season) as season, max(episode) as episode,
  (array_agg(work_id) filter (where work_id is not null))[1] as work_id,
  (array_agg(unit_id) filter (where unit_id is not null))[1] as unit_id,
  min(started_at) as started_at, max(stopped_at) as stopped_at,
  (array_agg(position_ms order by started_at desc))[1] as position_ms,
  max(duration_ms) as duration_ms, sum(watched_ms)::bigint as watched_ms,
  (array_agg(decision order by started_at desc) filter (where decision is not null))[1] as decision,
  (array_agg(player order by started_at desc))[1] as player,
  min(source) as source, bool_or(complete) as complete, bool_and(ended) as ended, count(*)::int as sessions
from g group by server_id, account, item_key, grp;

-- What pages and stats read: the plays, with the library title filled in from the server's item where the play didn't
-- know it yet. Refreshed every few minutes (and after a stream stops).
create materialized view play_history as
select p.server_id, p.id, p.account, p.item_key, p.account_name, p.account_thumb, p.media_type, p.title, p.show_title, p.season, p.episode,
  coalesce(p.work_id, mi.work_id) as work_id, coalesce(p.unit_id, mi.unit_id) as unit_id,
  p.started_at, p.stopped_at, p.position_ms, coalesce(p.duration_ms, mi.duration_ms) as duration_ms, p.watched_ms, p.decision, p.player,
  p.source, p.complete, p.ended, p.sessions
from play p left join media_item mi on mi.server_id = p.server_id and mi.key = p.item_key;
create unique index play_history_id on play_history (server_id, id);
create index play_history_work on play_history (work_id, started_at desc);
create index play_history_account on play_history (account, started_at desc);
create index play_history_started on play_history (started_at desc);

-- Whether other people can see what this person watches (admins always can).
alter table app_user add column share_activity boolean not null default false;
