-- Finished means reaching the end credits when the server knows where they start (Plex credits markers, Jellyfin outro
-- segments); 90% otherwise. Plays now come from Jellyfin and Emby too, so the views are rebuilt.
alter table play_event add column credits_ms int;
drop materialized view play_history;
drop view play;
drop view play_session;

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
  max(duration_ms) as duration_ms, max(credits_ms) as credits_ms,
  case when bool_or(source = 'plex_history') then max(coalesce(duration_ms, position_ms))
       else sum(case when prev_state = 'playing' then least(greatest(position_ms - prev_pos, 0), (extract(epoch from at - prev_at) * 1000)::bigint + 5000) else 0 end)
  end::bigint as watched_ms,
  (array_agg(decision order by at desc, id desc) filter (where decision is not null))[1] as decision,
  (array_agg(player order by at desc, id desc))[1] as player,
  min(source) as source,
  bool_or(state = 'stopped') as ended
from e group by server_id, session;

-- Plays: a stream picked up again within 6 hours, before it was finished, is the same play. Finished = reached the end
-- credits (when the server marks them), otherwise 90% watched.
create view play as
with c as (
  select ps.*, coalesce(position_ms >= coalesce(credits_ms, 0.9 * nullif(duration_ms, 0)), source = 'plex_history') as complete from play_session ps
), s as (
  select c.*, lag(stopped_at) over w as prev_stop, lag(complete) over w as prev_complete
  from c window w as (partition by server_id, account, item_key order by started_at)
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

