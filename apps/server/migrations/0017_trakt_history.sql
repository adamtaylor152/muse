-- Sending what people watch to Trakt, for those who turn it on. history_from: plays started then or later are sent
-- ('-infinity' sends everything). Sent plays are remembered per person so none is sent twice, even after reconnecting;
-- play_id is the play's account, item and start (stable when sessions merge), found false when Trakt didn't know it.
alter table identity add column history_from timestamptz;
create table trakt_history_sent (
  user_id   uuid not null references app_user (id) on delete cascade,
  server_id uuid not null,
  play_id   text not null,
  found     boolean not null default true,
  sent_at   timestamptz not null default now(),
  primary key (user_id, server_id, play_id)
);
