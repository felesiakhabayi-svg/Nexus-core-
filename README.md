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
## External action idempotency and crash recovery

Executors should use `context.runExternalAction(actionKey, payload, execute)` for every external side effect (for example sending a message, creating a file, or provisioning a resource). The action key identifies one logical operation within a task and must remain stable across retries. The helper hashes a canonical JSON payload and derives a stable provider idempotency key from the task ID and action key; providers must receive that key unchanged.

The PostgreSQL `nexus.task_actions` ledger records intent before a provider call and stores a durable receipt after success:

- `prepared`: intent recorded; safe to begin when a valid task lease is held.
- `executing`: provider call may be in progress. If a newer worker lease takes over before a receipt is recorded, recovery changes this to `unknown`.
- `succeeded`: provider receipt/result is durable; retries return it without calling the provider again.
- `unknown`: provider may have performed the side effect. The worker refuses to replay it. Reconcile by looking up the provider's idempotency key/reference, then call `resolveUnknown` with either `succeeded` or `not_executed` only when supported by provider evidence.

If a provider supports idempotency keys, pass the stable key to it. If it does not, NEXUS cannot guarantee exactly-once external effects; ambiguous outcomes must be reconciled rather than blindly retried. A provider timeout is not proof that the provider did nothing.

The action ledger migration is committed to Git for review only. It has not been applied to hosted Supabase, and no live provider integrations are enabled.


## External action reconciliation

The worker package exports `reconcileUnknownActions` for provider adapters that can look up an operation by its stable idempotency key. The database repository exposes `listUnknown({ userId, limit })` to retrieve unresolved records within an owner scope.

A provider adapter must classify lookup results conservatively:

- `succeeded`: provider returns a durable receipt/result; NEXUS records it.
- `not_executed` with `definitive: true`: provider guarantees the idempotency key was not accepted; NEXUS returns the action to `prepared`.
- `not_executed` with `definitive: false`, or `indeterminate`: NEXUS leaves the action `unknown`.

A normal "not found" response from an eventually consistent provider is **not** proof that an operation did not happen. Provider adapters must never mark a result definitive unless the provider's API semantics justify that claim. No provider adapters or live external integrations are configured yet.

The worker now also checks cancellation immediately before making the provider request, and the database requires the same live worker lease when recording success. This narrows stale-worker races; provider-side idempotency keys remain essential because a lease can be lost at any time during a network request.

## Dependency security

CI runs `npm audit --audit-level=moderate`. Vitest was upgraded from the vulnerable 2.x line to the patched 4.1.12 release. The audit must pass before typechecking and tests can pass. The repository still needs a committed lockfile for fully reproducible dependency resolution; CI currently generates the dependency tree during installation.


## Authenticated mission API

The first API boundary is implemented in `packages/api/src` using Node's built-in HTTP server. It currently provides:

- `GET /healthz`: process liveness.
- `GET /readyz`: readiness hook for a database/dependency check.
- `POST /v1/missions`: create a durable mission from a validated, dependency-aware task definition.
- `GET /v1/missions/:id`: retrieve a mission only through the authenticated owner's repository scope.

Security properties:
- Authentication is injected through a required `authenticate` adapter. `createSupabaseAuthenticator` validates bearer tokens with Supabase Auth's `/auth/v1/user` endpoint over HTTPS; it never trusts locally decoded JWT claims. The API does not trust user IDs from request bodies.
- Mission ownership is derived exclusively from the authenticated principal.
- Request bodies are size-limited (64 KiB by default; configurable up to 1 MiB).
- Task keys, task types, dependencies, JSON payloads and cycles are validated before persistence.
- Unknown fields are rejected; internal errors are not returned to clients.
- Responses use no-store and basic content-sniffing/frame protections.

This is an API boundary, not a deployed service. The Supabase Auth adapter is implemented but must be configured with the project's HTTPS URL and public anon key. Network/TLS termination, rate limiting, database connection lifecycle, observability and deployment configuration are still required. No credentials or hosted infrastructure are configured by this change.


## Multi-model intelligence foundation

The `packages/intelligence` package now defines provider-neutral contracts for chat messages, model capabilities, usage metadata, provider adapters, model descriptors, a model registry, and capability/cost-aware model selection. This keeps orchestration independent from any one model vendor.

The first tests use mock Google- and NVIDIA-labelled providers only. They do **not** call Gemini, NVIDIA NIM, or any external API. Live adapters will be added after the provider contracts are validated and secure server-side secret handling, request limits, timeouts, cancellation, usage accounting, and provider-specific error normalization are in place.

Provider selection is explicit and deterministic. The initial router does not silently switch providers after a failed request; fallback requires a separate policy so that a failure cannot unexpectedly change privacy, cost, model capability, or data residency. Cost tiers are configuration labels, not live price quotes. Do not put API keys in source code, mobile clients, or GitHub.


## NVIDIA NIM and Google Gemini adapters

The intelligence package includes server-side provider adapters and a `registerNvidiaAndGemini` helper that registers both into the existing `ModelRegistry` in one server-side setup call. Model IDs are explicitly configured rather than hard-coded:

- `NvidiaNimProvider` calls NVIDIA's OpenAI-compatible `/chat/completions` endpoint.
- `GeminiProvider` calls Google's `models/{model}:generateContent` endpoint and maps system instructions and assistant turns to Gemini's request format.
- Both use shared transport for HTTPS-only endpoint validation, bounded timeouts, caller cancellation, normalized HTTP errors, and response parsing that does not expose provider error bodies.
- API keys are constructor-injected at runtime. Keep them in a server-side secret manager or environment (for example `NVIDIA_NIM_API_KEY` and `GEMINI_API_KEY`); never place them in source files, mobile apps, logs, or Git commits.
- Tests use mocked fetch responses. They validate request mapping, response/usage mapping, cancellation, wrong-provider rejection, and safe error handling without contacting either provider or consuming API credits.

Example server-side setup:

```ts
import { ModelRegistry, registerNvidiaAndGemini } from "./packages/intelligence/src/index.js";

const registry = new ModelRegistry();
registerNvidiaAndGemini(registry, {
  nvidia: {
    options: { apiKey: process.env.NVIDIA_NIM_API_KEY ?? "" },
    model: {
      providerId: "nvidia",
      modelId: process.env.NVIDIA_NIM_MODEL_ID ?? "",
      displayName: "Configured NVIDIA NIM model",
      capabilities: ["chat", "reasoning", "coding"],
      costTier: "unknown",
      enabled: true
    }
  },
  gemini: {
    options: { apiKey: process.env.GEMINI_API_KEY ?? "" },
    model: {
      providerId: "google",
      modelId: process.env.GEMINI_MODEL_ID ?? "",
      displayName: "Configured Gemini model",
      capabilities: ["chat", "reasoning", "coding"],
      costTier: "unknown",
      enabled: true
    }
  }
});
```

The adapters are not yet wired to a deployed API service, and no provider credentials are configured. Live calls require server-side secret configuration and explicit approval of any provider usage or costs. Model IDs and pricing must be selected from each provider's current catalog; cost-tier labels in NEXUS are advisory only.


## OpenRouter adapter

The intelligence package includes an `OpenRouterProvider` adapter for OpenRouter's OpenAI-compatible `/chat/completions` endpoint. Configure the API key only in the server environment as `OPENROUTER_API_KEY`; never commit it, embed it in the Android app, or paste it into chat.

NEXUS now has a dedicated free-only registration path for the NVIDIA Nemotron endpoint selected from OpenRouter:

- Provider: `openrouter`
- Model ID: `nvidia/nemotron-3.5-lightning:free`
- Descriptor cost tier: `free`
- Free-only adapter mode rejects model IDs without the `:free` suffix before any network request.
- Select it through `ModelRouter.select({ preferredProviderIds: ["openrouter"], maxCostTier: "free" })`.

The `:free` suffix and OpenRouter's current catalogue price are necessary checks, but they are not a permanent billing guarantee: availability, provider routing, and limits can change. Verify the model's live input and output prices in OpenRouter before using it. The API key is not configured, and no live provider request is made by tests. Tests use mocked HTTP responses and do not consume OpenRouter credits. Keep all credentials in a server-side secret manager or environment; never place them in source files, mobile apps, logs, or Git commits.
