# NEXUS persistence boundary

This package defines the provider-neutral persistence contract for NEXUS CORE.

## Phase 2 foundation

- Serializable mission and task definitions.
- JSON-safe payload validation.
- A repository port for mission creation, reads, version-checked mission transitions, task transitions, event append, and approval decisions.
- Supabase/PostgreSQL schema migration at `supabase/migrations/20261222220000_nexus_durable_missions.sql`.

## Important boundary

The repository interface is a contract, not a connected database implementation yet. Runtime task callbacks are never persisted. A future worker will resolve each persisted `taskType` through a trusted executor registry.

The migration has been committed to Git only. It has not been applied to any hosted Supabase project. No credentials, database URL, or service-role key belong in this package or in client-side code.

## Transaction requirements for the adapter

- Create a mission, its task rows, and its initial event atomically.
- Use optimistic version checks for mission transitions.
- Use expected task status when changing task state.
- Append events rather than rewriting event history.
- Bind every user-facing read to the authenticated owner.
- Keep worker-only writes server-side.
