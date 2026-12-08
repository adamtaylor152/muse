-- Per-indexer and per-download-client behaviour, kept apart from connection settings (which hold secrets).
-- indexer: enableRss, enableAutomaticSearch, enableInteractiveSearch, minimumSeeders, downloadClientId
-- download_client: priority, addPaused, removeCompleted
alter table indexer add column options jsonb not null default '{}';
alter table download_client add column options jsonb not null default '{}';
