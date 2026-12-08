-- The accounts each person signs in with (Plex, Jellyfin, single sign-on), with their Plex token encrypted.
-- app_user.plex_id / jellyfin_id / oidc_sub stay the keys everything joins on; a trigger keeps this table in step with them.
create table identity (
  user_id      uuid not null references app_user (id) on delete cascade,
  provider     text not null check (provider in ('plex', 'jellyfin', 'oidc')),
  external_id  text not null,
  uuid         text,                  -- Plex account UUID
  username     text,
  email        text,
  thumb        text,
  token        text,                  -- sealed (secrets.ts); the token in use
  token_kind   text check (token_kind in ('legacy', 'jwt')),
  legacy_token text,                  -- sealed; kept as a fallback once a Plex JWT is in use
  device_key   text,                  -- sealed Ed25519 private key (PEM) for Plex JWT sign-in
  key_id       text,
  expires_at   timestamptz,           -- when a Plex JWT runs out
  checked_at   timestamptz,           -- last ping or refresh
  jwt_failed   boolean not null default false,
  created_at   timestamptz not null default now(),
  primary key (user_id, provider),
  unique (provider, external_id)
);

insert into identity (user_id, provider, external_id) select id, 'plex', plex_id from app_user where plex_id is not null;
insert into identity (user_id, provider, external_id) select id, 'jellyfin', jellyfin_id from app_user where jellyfin_id is not null;
insert into identity (user_id, provider, external_id) select id, 'oidc', oidc_sub from app_user where oidc_sub is not null;

-- Plex tokens move here from settings (still plain text; the server seals them when it starts).
update identity i set token = s.value #>> '{}', token_kind = 'legacy'
from setting s where s.key = 'plex.userToken:' || i.user_id and i.provider = 'plex';
delete from setting where key like 'plex.userToken:%';

create function sync_identity() returns trigger language plpgsql as $$
declare p text; v text; old_v text;
begin
  foreach p in array array['plex', 'jellyfin', 'oidc'] loop
    v := case p when 'plex' then new.plex_id when 'jellyfin' then new.jellyfin_id else new.oidc_sub end;
    old_v := case when tg_op = 'UPDATE' then (case p when 'plex' then old.plex_id when 'jellyfin' then old.jellyfin_id else old.oidc_sub end) end;
    if v is distinct from old_v then
      delete from identity where user_id = new.id and provider = p;
      if v is not null then insert into identity (user_id, provider, external_id) values (new.id, p, v); end if;
    end if;
  end loop;
  return new;
end $$;
create trigger app_user_identity after insert or update of plex_id, jellyfin_id, oidc_sub on app_user
  for each row execute function sync_identity();
