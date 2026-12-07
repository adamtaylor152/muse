-- A work is "in the library" once added (added_at set). Works without it are
-- metadata only (e.g. known to the feed, or removed by the user; aliases are kept).
alter table work add column added_at timestamptz;
alter table work add column monitored boolean not null default false;
create index work_in_library on work (added_at desc) where added_at is not null;
