# NEXUS persistence boundary

This package defines the provider-neutral persistence contract for NEXUS CORE.

## Phase 2 foundation

- Serializable mission and task definitions.
- JSON-safe payload validation.
- A repository port for mission creation, reads, version-checked mission transitions, task transitions, event append, and approval decisions.
- Supabase/PostgreSQL schema migrations for durable missions and worker leases.
- Atomic task claiming with `FOR UPDATE SKIP LOCKED`, lease heartbeats, lease expiry recovery, monotonically increasing fencing tokens, and stable task-ID idempotency keys.
- Dependency-aware claiming: a task is not claimable until every declared prerequisite is completed.
- Lease-guarded completion and retry/failure transitions; expired workers cannot renew or finalize work.

## Important boundary

The PostgreSQL adapter implements the persistence contract through an injected, trusted server-side SQL executor. Runtime task callbacks are never persisted; workers resolve each persisted `taskType` through a trusted executor registry.

The migrations have been committed to Git only. They have not been applied to any hosted Supabase project. Worker execution is at-least-once: external side effects must use the stable `idempotencyKey` supplied with a claim. Fencing prevents stale workers from changing NEXUS task state, but cannot undo an external side effect already sent by a stale worker. No credentials, database URL, or service-role key belong in this package or in client-side code.

## Transaction requirements for the adapter

- Create a mission, its task rows, and its initial event atomically.
- Use optimistic version checks for mission transitions.
- Use expected task status when changing task state.
- Append events rather than rewriting event history.
- Bind every user-facing read to the authenticated owner.
- Keep worker-only writes server-side.

## Phase 2.3 worker runtime

The provider-neutral worker runtime lives in `packages/worker`. It resolves persisted task types only through an explicitly registered trusted executor, claims work through the repository lease API, renews leases while executing, and finalizes only while the lease remains valid.

- Bounded worker concurrency and configurable polling.
- Graceful shutdown: stop claiming, allow a bounded completion window, then abort cooperative executors.
- Stable task-ID idempotency key passed to every executor.
- Explicit retry classification: only `RetryableTaskError` retries with capped exponential backoff and jitter, bounded by both the worker retry policy and each task's `maxAttempts`; unknown/permanent errors become terminal.
- Missing executor registrations fail closed as non-retryable errors.
- Lost/uncertain leases abort cooperative work and leave recovery to lease expiry; stale results cannot be committed.

The runtime is not deployed or connected to hosted Supabase. Executors must honor `AbortSignal`; external side effects still require downstream idempotency support. CPU-heavy work should use a separate process/worker-thread strategy rather than blocking this event loop.
