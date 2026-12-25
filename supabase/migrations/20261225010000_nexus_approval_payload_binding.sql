-- Bind approvals to the exact task payload that was persisted at creation.
-- Existing rows remain NULL and cannot be approved until recreated with a hash.
alter table nexus.tasks
  add column payload_hash text
  check (payload_hash is null or payload_hash ~ '^[a-f0-9]{64}$');

-- Once a task has a payload hash, its payload and hash are immutable. A changed
-- action must be represented by a new task and a new approval request.
create or replace function nexus.guard_hashed_task_payload()
returns trigger
language plpgsql
as $$
begin
  if old.payload_hash is not null
     and (new.payload is distinct from old.payload
          or new.payload_hash is distinct from old.payload_hash) then
    raise exception 'A hashed task payload is immutable; create a new task for changed work.';
  end if;
  return new;
end;
$$;

create trigger nexus_tasks_payload_immutable
before update of payload, payload_hash on nexus.tasks
for each row execute function nexus.guard_hashed_task_payload();

create index tasks_payload_hash_idx
  on nexus.tasks (id, payload_hash)
  where payload_hash is not null;
