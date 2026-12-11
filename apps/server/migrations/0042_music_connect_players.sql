-- Milestone 4A: Multi-room hardware player configs (static cross-VLAN speakers + protocol/room overrides)
-- and Muse Jam collaborative LAN live listening rooms.

create table if not exists music_player_config (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('static', 'override')),
  player_id text,
  protocol text not null,
  name text not null,
  host text,
  port integer,
  preferred_protocol text,
  enabled boolean not null default true,
  options jsonb not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists idx_music_player_config_override
  on music_player_config (player_id)
  where kind = 'override' and player_id is not null;

create table if not exists music_jam_session (
  id uuid primary key default gen_random_uuid(),
  code text not null unique,
  host_user_id text not null,
  host_name text not null,
  target_player_id text,
  title text not null,
  queue jsonb not null default '[]',
  queue_index integer not null default 0,
  playing boolean not null default false,
  position_sec double precision not null default 0,
  allow_guest_control boolean not null default true,
  participants jsonb not null default '[]',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '12 hours')
);

create index if not exists idx_music_jam_expires on music_jam_session (expires_at);
