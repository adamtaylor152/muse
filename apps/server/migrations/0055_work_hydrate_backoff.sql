-- Works that metadata backfill couldn't match upstream, and when to try them again (1h, 6h, 1d, then weekly), so a few
-- unmatchable titles don't cost live aggregator lookups every 30 minutes. A successful match deletes the row.
create table if not exists work_hydrate_backoff (
  work_id      uuid primary key references work (id) on delete cascade,
  fail_count   integer not null default 1,
  retry_after  timestamptz not null
);
