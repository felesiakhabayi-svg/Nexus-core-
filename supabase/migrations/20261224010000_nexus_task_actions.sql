-- NEXUS CORE: durable external action ledger.
-- Git-only migration. Do NOT apply to hosted Supabase without explicit approval.

create table nexus.task_actions (
  id uuid primary key default gen_random_uuid(),
  task_id uuid not null references nexus.tasks(id) on delete cascade,
  action_key text not null check (length(btrim(action_key)) between 1 and 200),
  payload_hash text not null check (payload_hash ~ '^[a-f0-9]{64}$'),
  provider_idempotency_key text not null check (length(btrim(provider_idempotency_key)) between 1 and 255),
  status text not null default 'prepared'
    check (status in ('prepared', 'executing', 'succeeded', 'unknown')),
  lease_generation bigint not null check (lease_generation > 0),
  provider_reference text,
  result jsonb,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (task_id, action_key),
  unique (provider_idempotency_key),
  check (result is null or jsonb_typeof(result) in ('object', 'array', 'string', 'number', 'boolean', 'null'))
);

create index task_actions_task_status_idx
  on nexus.task_actions (task_id, status, updated_at);

alter table nexus.task_actions enable row level security;

create policy "Users can read action records for their own tasks"
  on nexus.task_actions for select to authenticated
  using (exists (
    select 1
    from nexus.tasks t
    join nexus.missions m on m.id = t.mission_id
    where t.id = task_id and m.user_id = (select auth.uid())
  ));

grant select on nexus.task_actions to authenticated;
grant select, insert, update on nexus.task_actions to service_role;
revoke insert, update, delete, truncate, references, trigger
  on nexus.task_actions from authenticated;
revoke delete, truncate, references, trigger
  on nexus.task_actions from service_role;

comment on table nexus.task_actions is
  'Durable intent/receipt ledger. An executing action recovered under a newer task lease becomes unknown and must be reconciled, never blindly replayed.';
comment on column nexus.task_actions.provider_idempotency_key is
  'Stable provider key reused across task retries for the same logical external action.';
