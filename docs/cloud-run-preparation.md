# Cloud Run preparation

This repository contains a container entrypoint for the NEXUS CORE Node.js API.
This document is a deployment checklist, not a statement that a service has
already been deployed.

## Runtime configuration

Configure these values in the hosting platform's server-side secret/environment
configuration. Never commit them, place them in a mobile app, or paste them into
ChatGPT.

| Variable | Purpose |
| --- | --- |
| `PORT` | HTTP port; Cloud Run supplies this automatically. Defaults to `8080`. |
| `DATABASE_URL` | Private PostgreSQL connection string for the NEXUS database. |
| `SUPABASE_URL` | HTTPS URL of the Supabase project. |
| `SUPABASE_ANON_KEY` | Supabase public anon/publishable key used with Auth's `/user` endpoint. |
| `OPENROUTER_API_KEY` | Server-side OpenRouter key for the configured free-model route. |
| `DATABASE_POOL_MAX` | Optional PostgreSQL pool size, default `5`, maximum `20`. |

Use a private database connection string, preferably the Supabase pooler URI
appropriate for the hosting environment. Do not use a browser/mobile credential.
The database account must be provisioned with only the privileges required by
the NEXUS schema and server operations; review the migration grants and RLS
boundary before creating that account.

## Health and readiness

- `GET /healthz` confirms that the Node process is responding.
- `GET /readyz` checks that the database is reachable and
  `nexus.missions` exists. It returns unavailable until the NEXUS migrations
  have been applied.
- The chat endpoint requires a configured OpenRouter key and a valid Supabase
  access token.

## Before any deployment

1. Review the Docker build and startup entrypoint on the development branch.
2. Run GitHub Actions typecheck, unit tests, dependency audit and PostgreSQL
   integration tests.
3. Review and apply the NEXUS SQL migrations to a separate test project first;
   the migrations in this repository are not automatically applied.
4. Create a least-privilege database connection and configure all runtime
   values as server-side secrets.
5. Set a small Cloud Run instance limit, request/concurrency limits, and billing
   alerts before creating a service.
6. Deploy only after the owner explicitly approves the cloud resource creation.

No cloud service, database migration, billing setting, or production secret is
created or changed by this repository preparation.
