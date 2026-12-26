-- NEXUS CORE Phase 2.2: worker leases, fencing, and crash recovery.
-- Commit to Git only. This migration is NOT applied to hosted Supabase.

alter table nexus.tasks
  add column lease_owner text,
  add column lease_expires_at timestamptz,
  add column heartbeat_at timestamptz,
  add column lease_generation bigint not null default 0
    check (lease_generation >= 0);

alter table nexus.tasks
  add constraint tasks_lease_fields_consistent
  check (
    (lease_owner is null) = (lease_expires_at is null)
    and (lease_owner is null) = (heartbeat_at is null)
  );

create index tasks_expired_lease_idx
  on nexus.tasks (lease_expires_at, id)
  where status = 'running' and lease_expires_at is not null;

comment on column nexus.tasks.lease_generation is
  'Monotonically increasing fencing token. Every successful claim increments it.';
comment on column nexus.tasks.lease_owner is
  'Trusted worker identifier holding the current task lease.';
comment on column nexus.tasks.lease_expires_at is
  'Lease deadline; expired running tasks may be reclaimed by another worker.';
