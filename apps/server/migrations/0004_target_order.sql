-- Quality rules rank by key order ("earlier key = higher"). jsonb re-sorts keys, so store the config as
-- json, which keeps the text as written. Targets saved before this keep jsonb's order until saved again.
alter table quality_target alter column config type json using config::json;
