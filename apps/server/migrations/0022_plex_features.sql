-- Five Plex integration features:
-- 1. Leaving Soon retention queue (grace period in Plex Collections before recycling).
-- 2. Rich live stream metadata (bandwidth, codecs, transcode HW, Session.id for termination).
-- 3. Tautulli SQLite play history imports (source = 'tautulli', exact recorded watched_ms).
-- 4. Music / Plexamp library items (artist, album, track) and listening history (album_title).
-- 5. Request status 'imported' while waiting for the media server to index the file.

-- Music items in media_item
alter table media_item drop constraint if exists media_item_type_check;
alter table media_item add constraint media_item_type_check check (type in ('movie', 'show', 'episode', 'artist', 'album', 'track'));
alter table media_item add column if not exists parent_title text;
drop index if exists media_item_unmatched;
create index media_item_unmatched on media_item (server_id) where match = 'unmatched' and type not in ('episode', 'track');
drop index if exists media_item_parent;
create index media_item_parent on media_item (server_id, parent_key) where type in ('episode', 'track', 'album');

-- Request scanning status before Plex confirms availability
alter table request drop constraint if exists request_status_check;
alter table request add constraint request_status_check check (status in ('pending', 'approved', 'imported', 'declined', 'available'));

-- Leaving Soon retention lifecycle
create table if not exists retention_item (
  work_id    uuid primary key references work (id) on delete cascade,
  status     text not null default 'queued' check (status in ('queued', 'kept')),
  queued_at  timestamptz not null default now(),
  expires_at timestamptz not null,
  reason     text not null default '',
  updated_at timestamptz not null default now()
);
create index if not exists retention_item_status on retention_item (status, expires_at);

-- Play events: rich stream info, album title, imported watched_ms, and Tautulli source
alter table play_event add column if not exists stream jsonb not null default '{}';
alter table play_event add column if not exists watched_ms int;
alter table play_event add column if not exists album_title text;
alter table play_event drop constraint if exists play_event_source_check;
alter table play_event add constraint play_event_source_check check (source in ('live', 'plex_history', 'tautulli'));
create unique index if not exists play_event_tautulli on play_event (server_id, session) where source = 'tautulli';

-- Rebuild play views to carry stream details, album_title, and Tautulli durations
drop materialized view play_history;
drop view play;
drop view play_session;

create view play_session as
with e as (
  select pe.*, lag(position_ms) over w as prev_pos, lag(at) over w as prev_at, lag(state) over w as prev_state
  from play_event pe window w as (partition by server_id, session order by at, id)
)
select server_id, session, min(item_key) as item_key, min(account) as account,
  (array_agg(account_name order by at desc, id desc))[1] as account_name,
  (array_agg(account_thumb order by at desc, id desc))[1] as account_thumb,
  min(media_type) as media_type, max(title) as title, max(show_title) as show_title, max(album_title) as album_title, max(season) as season, max(episode) as episode,
  (array_agg(work_id) filter (where work_id is not null))[1] as work_id,
  (array_agg(unit_id) filter (where unit_id is not null))[1] as unit_id,
  min(at) as started_at, max(at) as stopped_at,
  (array_agg(position_ms order by at desc, id desc))[1] as position_ms,
  max(duration_ms) as duration_ms, max(credits_ms) as credits_ms,
  case when bool_or(source = 'tautulli') then max(coalesce(watched_ms, position_ms, duration_ms, 0))
       when bool_or(source = 'plex_history') then max(coalesce(duration_ms, position_ms, 0))
       else sum(case when prev_state = 'playing' then least(greatest(position_ms - prev_pos, 0), (extract(epoch from at - prev_at) * 1000)::bigint + 5000) else 0 end)
  end::bigint as watched_ms,
  (array_agg(decision order by at desc, id desc) filter (where decision is not null))[1] as decision,
  (array_agg(player order by at desc, id desc))[1] as player,
  (array_agg(stream order by at desc, id desc) filter (where stream <> '{}'::jsonb))[1] as stream,
  min(source) as source,
  bool_or(state = 'stopped') as ended
from e group by server_id, session;

create view play as
with c as (
  select ps.*,
    coalesce(
      position_ms >= coalesce(credits_ms, (case when media_type = 'track' then 0.8 else 0.9 end) * nullif(duration_ms, 0)),
      source = 'plex_history'
    ) as complete
  from play_session ps
), s as (
  select c.*, lag(stopped_at) over w as prev_stop, lag(complete) over w as prev_complete
  from c window w as (partition by server_id, account, item_key order by started_at)
), g as (
  select *, sum(case when prev_stop is null or prev_complete or started_at - prev_stop > interval '6 hours' or media_type = 'track' then 1 else 0 end)
    over (partition by server_id, account, item_key order by started_at) as grp
  from s
)
select server_id, min(session) as id, account, item_key,
  (array_agg(account_name order by started_at desc))[1] as account_name,
  (array_agg(account_thumb order by started_at desc))[1] as account_thumb,
  min(media_type) as media_type, max(title) as title, max(show_title) as show_title, max(album_title) as album_title, max(season) as season, max(episode) as episode,
  (array_agg(work_id) filter (where work_id is not null))[1] as work_id,
  (array_agg(unit_id) filter (where unit_id is not null))[1] as unit_id,
  min(started_at) as started_at, max(stopped_at) as stopped_at,
  (array_agg(position_ms order by started_at desc))[1] as position_ms,
  max(duration_ms) as duration_ms, sum(watched_ms)::bigint as watched_ms,
  (array_agg(decision order by started_at desc) filter (where decision is not null))[1] as decision,
  (array_agg(player order by started_at desc))[1] as player,
  (array_agg(stream order by started_at desc) filter (where stream is not null))[1] as stream,
  min(source) as source, bool_or(complete) as complete, bool_and(ended) as ended, count(*)::int as sessions
from g group by server_id, account, item_key, grp;

create materialized view play_history as
select p.server_id, p.id, p.account, p.item_key, p.account_name, p.account_thumb, p.media_type, p.title, p.show_title, p.album_title, p.season, p.episode,
  coalesce(p.work_id, mi.work_id) as work_id, coalesce(p.unit_id, mi.unit_id) as unit_id,
  p.started_at, p.stopped_at, p.position_ms, coalesce(p.duration_ms, mi.duration_ms) as duration_ms, p.watched_ms, p.decision, p.player, p.stream,
  p.source, p.complete, p.ended, p.sessions
from play p left join media_item mi on mi.server_id = p.server_id and mi.key = p.item_key;
create unique index play_history_id on play_history (server_id, id);
create index play_history_work on play_history (work_id, started_at desc);
create index play_history_account on play_history (account, started_at desc);
create index play_history_started on play_history (started_at desc);
create index play_history_type on play_history (media_type, started_at desc);
