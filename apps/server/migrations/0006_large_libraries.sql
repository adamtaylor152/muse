-- Large libraries (100k+ titles, millions of episodes).
-- Jobs: urgent work (download checks, imports) runs ahead of bulk metadata refreshes and background searches.
alter table job add column priority smallint not null default 0;
drop index job_due;
create index job_due on job (priority desc, run_after) where status = 'queued';
create index job_finished on job (finished_at) where status in ('done', 'failed');

-- Background searches for missing titles go oldest-searched first, a few per run.
alter table work add column last_search_at timestamptz;

-- Calendar and "aired" checks look episodes up by air date.
create index unit_air_date on unit (air_date) where kind = 'episode';
