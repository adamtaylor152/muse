-- Per-work file totals, per-unit file counts, and earliest missing aired episode date per series,
-- maintained by statement-level triggers on file and unit.
-- Keeps /api/library/index and status-filtered /api/library/page well under the 100 ms budget on 100k+ episode libraries
-- without scanning every episode and file on every read.

create table work_file_stats (
  work_id      uuid primary key references work (id) on delete cascade,
  file_count   int not null default 0,
  size_on_disk bigint not null default 0
);

create table work_missing_episode (
  work_id           uuid primary key references work (id) on delete cascade,
  earliest_air_date date not null
);

alter table unit add column file_count int not null default 0;

-- Backfill existing data.
insert into work_file_stats (work_id, file_count, size_on_disk)
select work_id, count(*)::int, coalesce(sum(size), 0)::bigint
from file
group by work_id;

update unit u set file_count = c.n
from (
  select uid, count(*)::int as n
  from (select f.id, unnest(f.unit_ids) as uid from file f where cardinality(f.unit_ids) > 0 group by 1, 2) x
  group by uid
) c
where u.id = c.uid;

-- Partial index over only missing monitored episodes: lets refresh_work_missing_episode find min(air_date)
-- per affected work with a single B-tree lookup.
create index unit_missing_episode on unit (work_id, air_date)
  where kind = 'episode' and monitored and file_count = 0 and air_date is not null;

insert into work_missing_episode (work_id, earliest_air_date)
select work_id, min(air_date)
from unit
where kind = 'episode' and monitored and file_count = 0 and air_date is not null
group by work_id;

create function refresh_work_missing_episode(ids uuid[]) returns void language plpgsql as $$
begin
  if ids is null or cardinality(ids) = 0 then return; end if;

  with target as (
    select distinct w.id as work_id
    from unnest(ids) as x(id)
    join work w on w.id = x.id
  ), calc as (
    select t.work_id,
           (select min(u.air_date)
            from unit u
            where u.work_id = t.work_id and u.kind = 'episode' and u.monitored and u.file_count = 0 and u.air_date is not null) as earliest
    from target t
  ), upserted as (
    insert into work_missing_episode (work_id, earliest_air_date)
    select work_id, earliest from calc where earliest is not null
    order by work_id
    on conflict (work_id) do update set earliest_air_date = excluded.earliest_air_date
  )
  delete from work_missing_episode w
  using calc c
  where w.work_id = c.work_id and c.earliest is null;
end;
$$;

create function unit_missing_after_insert() returns trigger language plpgsql as $$
declare ids uuid[];
begin
  select array_agg(distinct work_id) into ids
  from new_rows
  where kind = 'episode' and monitored and file_count = 0 and air_date is not null;
  perform refresh_work_missing_episode(ids);
  return null;
end;
$$;

create function unit_missing_after_delete() returns trigger language plpgsql as $$
declare ids uuid[];
begin
  select array_agg(distinct work_id) into ids
  from old_rows
  where kind = 'episode' and monitored and file_count = 0 and air_date is not null;
  perform refresh_work_missing_episode(ids);
  return null;
end;
$$;

create function unit_missing_after_update() returns trigger language plpgsql as $$
declare ids uuid[];
begin
  select array_agg(distinct work_id) into ids
  from (
    select n.work_id from new_rows n join old_rows o on o.id = n.id
    where (o.kind = 'episode' or n.kind = 'episode')
      and (o.work_id <> n.work_id or o.kind <> n.kind or o.monitored <> n.monitored
           or o.air_date is distinct from n.air_date or (o.file_count = 0) <> (n.file_count = 0))
    union
    select o.work_id from old_rows o join new_rows n on n.id = o.id
    where o.work_id <> n.work_id and o.kind = 'episode'
  ) s;
  perform refresh_work_missing_episode(ids);
  return null;
end;
$$;

create function file_stats_after_insert() returns trigger language plpgsql as $$
begin
  insert into work_file_stats (work_id, file_count, size_on_disk)
  select work_id, count(*)::int, coalesce(sum(size), 0)::bigint
  from new_rows
  group by work_id
  order by work_id
  on conflict (work_id) do update
    set file_count = work_file_stats.file_count + excluded.file_count,
        size_on_disk = work_file_stats.size_on_disk + excluded.size_on_disk;

  update unit u set file_count = u.file_count + d.n
  from (
    select uid, count(*)::int as n
    from (select f.id, unnest(f.unit_ids) as uid from new_rows f where cardinality(f.unit_ids) > 0 group by 1, 2) x
    group by uid
    order by uid
  ) d
  where u.id = d.uid;

  return null;
end;
$$;

create function file_stats_after_delete() returns trigger language plpgsql as $$
begin
  update work_file_stats w
  set file_count = w.file_count - d.cnt,
      size_on_disk = greatest(0, w.size_on_disk - d.sz)
  from (
    select work_id, count(*)::int as cnt, coalesce(sum(size), 0)::bigint as sz
    from old_rows
    group by work_id
    order by work_id
  ) d
  where w.work_id = d.work_id;

  delete from work_file_stats
  where file_count <= 0
    and work_id in (select work_id from old_rows);

  update unit u set file_count = greatest(0, u.file_count - d.n)
  from (
    select uid, count(*)::int as n
    from (select f.id, unnest(f.unit_ids) as uid from old_rows f where cardinality(f.unit_ids) > 0 group by 1, 2) x
    group by uid
    order by uid
  ) d
  where u.id = d.uid;

  return null;
end;
$$;

create function file_stats_after_update() returns trigger language plpgsql as $$
begin
  if exists (select 1 from old_rows o join new_rows n on o.id = n.id where o.work_id <> n.work_id or o.size <> n.size) then
    with delta as (
      select work_id, sum(cnt)::int as cnt, sum(sz)::bigint as sz
      from (
        select n.work_id, 1 as cnt, n.size as sz from new_rows n join old_rows o on o.id = n.id where o.work_id <> n.work_id or o.size <> n.size
        union all
        select o.work_id, -1 as cnt, -o.size as sz from old_rows o join new_rows n on n.id = o.id where o.work_id <> n.work_id or o.size <> n.size
      ) s
      group by work_id
      having sum(cnt) <> 0 or sum(sz) <> 0
      order by work_id
    ), upd as (
      update work_file_stats w
      set file_count = w.file_count + d.cnt,
          size_on_disk = greatest(0, w.size_on_disk + d.sz)
      from delta d
      where w.work_id = d.work_id
      returning w.work_id
    )
    insert into work_file_stats (work_id, file_count, size_on_disk)
    select d.work_id, d.cnt, greatest(0, d.sz)
    from delta d
    where d.cnt > 0 and d.work_id not in (select work_id from upd)
    on conflict (work_id) do update
      set file_count = work_file_stats.file_count + excluded.file_count,
          size_on_disk = greatest(0, work_file_stats.size_on_disk + excluded.size_on_disk);

    delete from work_file_stats
    where file_count <= 0
      and work_id in (select work_id from old_rows);
  end if;

  if exists (select 1 from old_rows o join new_rows n on o.id = n.id where o.unit_ids is distinct from n.unit_ids) then
    update unit u set file_count = greatest(0, u.file_count + d.n)
    from (
      select uid, sum(delta)::int as n
      from (
        select uid, 1 as delta from (select n.id, unnest(n.unit_ids) as uid from new_rows n join old_rows o on o.id = n.id where o.unit_ids is distinct from n.unit_ids and cardinality(n.unit_ids) > 0 group by 1, 2) a
        union all
        select uid, -1 as delta from (select o.id, unnest(o.unit_ids) as uid from old_rows o join new_rows n on n.id = o.id where o.unit_ids is distinct from n.unit_ids and cardinality(o.unit_ids) > 0 group by 1, 2) b
      ) s
      group by uid
      having sum(delta) <> 0
      order by uid
    ) d
    where u.id = d.uid;
  end if;

  return null;
end;
$$;

create trigger unit_missing_ins after insert on unit
  referencing new table as new_rows for each statement execute function unit_missing_after_insert();
create trigger unit_missing_del after delete on unit
  referencing old table as old_rows for each statement execute function unit_missing_after_delete();
create trigger unit_missing_upd after update on unit
  referencing old table as old_rows new table as new_rows for each statement execute function unit_missing_after_update();

create trigger file_stats_ins after insert on file
  referencing new table as new_rows for each statement execute function file_stats_after_insert();
create trigger file_stats_del after delete on file
  referencing old table as old_rows for each statement execute function file_stats_after_delete();
create trigger file_stats_upd after update on file
  referencing old table as old_rows new table as new_rows for each statement execute function file_stats_after_update();
