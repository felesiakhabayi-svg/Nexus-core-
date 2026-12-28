import { Pool } from "pg";
import { PostgresMissionRepository } from "../../db/src/postgres-repository.js";
import { createSupabaseAuthenticator } from "./supabase-auth.js";
import { createNexusApiServer } from "./server.js";
import { PgExecutor } from "./pg-executor.js";

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Required environment variable ${name} is missing.`);
  return value;
}

function positiveIntegerEnv(name: string, fallback: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new Error(`${name} must be an integer between 1 and ${max}.`);
  }
  return value;
}

async function start(): Promise<void> {
  const databaseUrl = requiredEnv("DATABASE_URL");
  const supabaseUrl = requiredEnv("SUPABASE_URL");
  const supabaseAnonKey = requiredEnv("SUPABASE_ANON_KEY");
  // Fail fast rather than starting a service that cannot satisfy its first live chat request.
  requiredEnv("OPENROUTER_API_KEY");

  const port = positiveIntegerEnv("PORT", 8080, 65535);
  const pool = new Pool({
    connectionString: databaseUrl,
    max: positiveIntegerEnv("DATABASE_POOL_MAX", 5, 20),
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 30_000,
    application_name: "nexus-core-api"
  });

  const repository = new PostgresMissionRepository(new PgExecutor(pool));
  const authenticate = createSupabaseAuthenticator({
    supabaseUrl,
    anonKey: supabaseAnonKey
  });
  const server = createNexusApiServer({
    repository,
    authenticate,
    readiness: async () => {
      const result = await pool.query<{ missions: string | null }>(
        "select to_regclass('nexus.missions')::text as missions"
      );
      if (!result.rows[0]?.missions) {
        throw new Error("NEXUS database migrations have not been applied.");
      }
    }
  });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stdout.write(`NEXUS API received ${signal}; shutting down.\n`);
    const closeServer = new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    });
    try {
      await closeServer;
    } finally {
      await pool.end();
    }
  };

  server.on("error", error => {
    process.stderr.write(`NEXUS API server error: ${error.message}\n`);
    process.exitCode = 1;
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "0.0.0.0", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  process.stdout.write(`NEXUS CORE API listening on port ${port}.\n`);

  process.once("SIGTERM", () => { void shutdown("SIGTERM").catch(() => { process.exitCode = 1; }); });
  process.once("SIGINT", () => { void shutdown("SIGINT").catch(() => { process.exitCode = 1; }); });
}

start().catch(error => {
  const message = error instanceof Error ? error.message : "Unknown startup error.";
  process.stderr.write(`NEXUS API startup failed: ${message}\n`);
  process.exitCode = 1;
});
