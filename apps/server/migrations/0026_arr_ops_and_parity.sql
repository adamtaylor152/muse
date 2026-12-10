-- Pending releases held by a Quality Target's release delay ("wait for a better release").
create table if not exists pending_release (
  id uuid primary key default gen_random_uuid(),
  work_id uuid not null references work(id) on delete cascade,
  unit_ids uuid[] not null default '{}',
  version text,
  want_label text not null,
  release jsonb not null,
  verdict text not null,
  reason text not null,
  grab_after timestamptz not null,
  status text not null default 'pending' check (status in ('pending', 'grabbed', 'cancelled', 'expired')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists pending_release_due_idx on pending_release (status, grab_after);
create index if not exists pending_release_work_idx on pending_release (work_id, status);
