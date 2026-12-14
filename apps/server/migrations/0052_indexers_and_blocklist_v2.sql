-- Persistent indexer capabilities cache, RSS cursors, HTTP Retry-After cooldowns, and multi-key blocklist (MUSE-92).

alter table indexer
  add column if not exists caps jsonb,
  add column if not exists caps_fetched_at timestamptz,
  add column if not exists rss_cursor_guid text,
  add column if not exists rss_cursor_pub_date timestamptz,
  add column if not exists retry_after_until timestamptz;

alter table blocklist
  add column if not exists info_hash text,
  add column if not exists indexer_id uuid references indexer(id) on delete set null,
  add column if not exists indexer_name text,
  add column if not exists protocol text,
  add column if not exists size_bytes bigint,
  add column if not exists quality_label text,
  add column if not exists reason_code text,
  add column if not exists normalized_title text;

create index if not exists idx_blocklist_work_info_hash
  on blocklist (work_id, lower(info_hash))
  where info_hash is not null;

create index if not exists idx_blocklist_work_guid
  on blocklist (work_id, guid)
  where guid is not null;

create index if not exists idx_blocklist_work_norm_title
  on blocklist (work_id, normalized_title)
  where normalized_title is not null;
