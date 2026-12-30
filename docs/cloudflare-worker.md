# Cloudflare Workers multi-model AI gateway

This is the first hosted NEXUS inference service. It is a Fetch-native Worker
and is intentionally separate from the Node HTTP mission API and durable worker.
Those mission services are not ported or deployed by this change.

## Required Worker secrets

Set these in Cloudflare Worker settings; never commit them:

- `SUPABASE_URL`: the HTTPS URL of the existing Supabase project.
- `SUPABASE_ANON_KEY`: the Supabase public anon/publishable key.
- `OPENROUTER_API_KEY`: the OpenRouter server-side API key.

The Worker verifies each bearer access token with Supabase Auth's
`/auth/v1/user` endpoint before calling OpenRouter.

## Model catalog

`NEXUS_MODEL_CATALOG` is an optional, non-secret JSON array of up to 30
OpenRouter model descriptors. Every model ID must end in `:free`. The Worker
enforces free-only mode, so a paid model cannot be selected accidentally.
If this variable is absent, NVIDIA Nemotron is enabled by default.

Example:

```json
[
  {
    "modelId": "nvidia/nemotron-3.5-lightning:free",
    "displayName": "NVIDIA Nemotron 3.5 Lightning",
    "capabilities": ["chat", "reasoning", "coding"]
  },
  {
    "modelId": "provider/another-model:free",
    "displayName": "Another free model",
    "capabilities": ["chat", "coding"]
  }
]
```

Only add model IDs verified in the current OpenRouter catalog. Free availability,
quotas, and provider routing can change. Capabilities in this catalog are
operator declarations, not independent guarantees.

## Endpoints

- `GET /healthz`: process liveness.
- `GET /readyz`: checks whether required environment configuration exists.
- `POST /v1/chat/completions`: requires a valid Supabase access token and
  accepts `messages`, optional exact `model`, `temperature`, and
  `maxOutputTokens`.

The caller can select only a model in the server-side catalog. Exact model
selection never silently falls back to another model. If no model is supplied,
the router chooses deterministically from the enabled free catalog.

## Deployment checklist

1. Connect repository `felesiakhabhayi-svg/Nexus-core-` to Cloudflare Workers.
2. Select branch `nexus-core-foundation`.
3. Set repository root as the build root and use `wrangler.jsonc`.
4. Configure the three required secrets in Worker settings.
5. Optionally configure `NEXUS_MODEL_CATALOG` as a plain Worker variable.
6. Deploy a preview and test health, readiness, authentication, and a real chat.
7. Deploy production only after review and explicit approval.

## Scope and limitations

This gateway provides live model inference only. Durable mission persistence,
PostgreSQL repository operations, task scheduling, and background execution
remain on the existing Node/PostgreSQL architecture and need a separate
Cloudflare-compatible migration. The free-only catalog is intentional until
paid model usage has separate approval and billing controls.
