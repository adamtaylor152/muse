-- The library's size, one row a day. Growth can't be worked out later once files are deleted, so it's written down.
create table library_snapshot (
  day           date primary key,
  titles        int not null,
  by_kind       jsonb not null,   -- {"movie": {"titles": 10, "bytes": 123}, ...}
  episodes      int not null,     -- episodes with a file
  files         int not null,
  bytes         bigint not null,
  by_resolution jsonb not null    -- {"1080p": {"files": 3, "bytes": 123}, ...}
);
