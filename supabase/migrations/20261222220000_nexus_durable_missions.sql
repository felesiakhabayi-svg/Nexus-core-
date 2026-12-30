-- NEXUS CORE Phase 2: durable mission, task, event, and approval records.
-- This migration is intentionally prepared in Git only; it has NOT been applied
-- to any hosted Supabase project.

create schema if not exists nexus;

create table nexus.missions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  goal text not null check (length(btrim(goal)) > 0),
  status text not null default 'pending'
    check (status in ('pending', 'running', 'waiting_approval', 'completed', 'failed', 'cancelled')),
  version bigint not null default 1 check (version > 0),
  metadata jsonb not null default '{}'::jsonb
    check (jsonb_typeof(metadata) = 'object'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index missions_user_updated_idx
  on nexus.missions (user_id, updated_at desc);

create table nexus.tasks (
  id uuid primary key default gen_random_uuid(),
  mission_id uuid not null references nexus.missions(id) on delete cascade,
  task_key text not null check (length(btrim(task_key)) > 0),
  title text not null check (length(btrim(title)) > 0),
  task_type text not null check (length(btrim(task_type)) > 0),
  payload jsonb not null default '{}'::jsonb
    check (jsonb_typeof(payload) = 'object'),
  depends_on text[] not null default '{}',
  requires_approval boolean not null default false,
  status text not null default 'pending'
    check (status in ('pending', 'running', 'retry_wait', 'waiting_approval', 'completed', 'failed', 'cancelled')),
  attempts integer not null default 0 check (attempts >= 0),
  max_attempts integer not null default 3 check (max_attempts >= 1),
  output jsonb,
  error text,
  available_at timestamptz not null default now(),
  started_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (mission_id, task_key)
);

create index tasks_mission_status_idx on nexus.tasks (mission_id, status);
create index tasks_ready_idx on nexus.tasks (status, available_at)
  where status in ('pending', 'retry_wait');

create table nexus.mission_events (
  id uuid primary key default gen_random_uuid(),
  mission_id uuid not null references nexus.missions(id) on delete cascade,
  task_id uuid references nexus.tasks(id) on delete set null,
  event_type text not null check (length(btrim(event_type)) > 0),
  payload jsonb not null default '{}'::jsonb
    check (jsonb_typeof(payload) = 'object'),
  created_at timestamptz not null default now()
);

create index mission_events_timeline_idx
  on nexus.mission_events (mission_id, created_at, id);

create table nexus.approvals (
  id uuid primary key default gen_random_uuid(),
  mission_id uuid not null references nexus.missions(id) on delete cascade,
  task_id uuid not null references nexus.tasks(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  requested_payload_hash text not null
    check (requested_payload_hash ~ '^[a-f0-9]{64}$'),
  status text not null default 'pending'
    check (status in ('pending', 'approved', 'rejected', 'expired')),
  decision_reason text,
  approved_by uuid references auth.users(id) on delete set null,
  expires_at timestamptz,
  decided_at timestamptz,
  created_at timestamptz not null default now()
);

create index approvals_user_status_idx on nexus.approvals (user_id, status, created_at desc);
create index approvals_task_status_idx on nexus.approvals (task_id, status);

-- Defense in depth: user-facing reads are restricted to the owning user.
-- Writes are reserved for trusted server-side workers using service_role.
alter table nexus.missions enable row level security;
alter table nexus.tasks enable row level security;
alter table nexus.mission_events enable row level security;
alter table nexus.approvals enable row level security;

create policy "Users can read their own missions"
  on nexus.missions for select to authenticated
  using (user_id = (select auth.uid()));

create policy "Users can read tasks in their own missions"
  on nexus.tasks for select to authenticated
  using (exists (
    select 1 from nexus.missions m
    where m.id = mission_id and m.user_id = (select auth.uid())
  ));

create policy "Users can read events in their own missions"
  on nexus.mission_events for select to authenticated
  using (exists (
    select 1 from nexus.missions m
    where m.id = mission_id and m.user_id = (select auth.uid())
  ));

create policy "Users can read their own approvals"
  on nexus.approvals for select to authenticated
  using (user_id = (select auth.uid()));

grant usage on schema nexus to authenticated, service_role;
grant select on all tables in schema nexus to authenticated;
grant all privileges on nexus.missions, nexus.tasks, nexus.approvals to service_role;
grant select, insert on nexus.mission_events to service_role;
revoke insert, update, delete, truncate, references, trigger
  on nexus.mission_events from authenticated;
revoke update, delete, truncate, references, trigger
  on nexus.mission_events from service_role;
