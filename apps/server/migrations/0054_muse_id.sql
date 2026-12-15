-- First-class canonical MuseID links on local works and units (seasons/episodes/discs/tracks).
-- Also stored in external_id (provider = 'muse') so lookups, merges, and media-server matching work uniformly.
alter table work add column if not exists muse_id text;
alter table unit add column if not exists muse_id text;

create index if not exists work_muse_id_idx on work (muse_id) where muse_id is not null;
create index if not exists unit_muse_id_idx on unit (muse_id) where muse_id is not null;
