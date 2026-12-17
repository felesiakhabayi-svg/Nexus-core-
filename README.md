# NEXUS CORE

NEXUS is a private, Android-first AI operating platform developed under ZURI CORP. NEXUS CORE is the orchestration layer responsible for understanding missions, planning work, coordinating agents and tools, managing durable execution, enforcing approvals, and verifying results.

## Development principles

- Free-first development; no paid services or API usage without explicit approval.
- Provider-independent model adapters.
- Durable, resumable background tasks that continue independently of the user's phone.
- Human approval for sensitive or external actions.
- Least-privilege access, secure secrets handling, and database row-level security.
- Independent verification before reporting a task as complete.
- Android-first, private initial release.

## Initial milestone

Build and test a deterministic TypeScript orchestration foundation using mock providers before connecting live AI APIs or cloud workers. The first milestone should accept a mission, produce a dependency-aware task plan, execute mock tasks in order, persist and resume task state, enforce approval gates, support cancellation, and produce a verification report.

## Planned architecture

- `packages/core`: orchestrator, planner, scheduler, decision engine
- `packages/intelligence`: model router and provider adapters
- `packages/agents`: agent registry and coordinator
- `packages/execution`: task engine, checkpoints, recovery
- `packages/memory`: memory interfaces and storage adapters
- `packages/verification`: result verification and reporting
- `packages/security`: permissions, approvals, and emergency stop
- `apps/api`: API service and integration boundary
- `docs`: architecture decisions and setup guides
- `tests`: unit, integration, and recovery tests

## Status

Architecture and implementation planning stage. No live cloud workers, paid APIs, or production automation are enabled.