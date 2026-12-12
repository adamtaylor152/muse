alter table app_user add column if not exists calendar_token_hash text unique;
