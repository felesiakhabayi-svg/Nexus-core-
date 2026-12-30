import { Pool } from "pg";
import { PostgresMissionRepository } from "../../db/src/postgres-repository.js";
import { createSupabaseAuthenticator } from "./supabase-auth.js";
import { createNexusApiServer } from "./server.js";
import { PgExecutor } from "./pg-executor.js";
import { loadRuntimeConfig } from "./runtime-config.js";

async function start(): Promise<void> {
  const config = loadRuntimeConfig(process.env);
  const pool = new Pool({
    connectionString: config.databaseUrl,
    max: config.databasePoolMax,
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 30_000,
    application_name: "nexus-core-api"
  });

  const repository = new PostgresMissionRepository(new PgExecutor(pool));
  const authenticate = createSupabaseAuthenticator({
    supabaseUrl: config.supabaseUrl,
    anonKey: config.supabaseAnonKey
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
    server.listen(config.port, "0.0.0.0", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  process.stdout.write(`NEXUS CORE API listening on port ${config.port}.\n`);

  process.once("SIGTERM", () => { void shutdown("SIGTERM").catch(() => { process.exitCode = 1; }); });
  process.once("SIGINT", () => { void shutdown("SIGINT").catch(() => { process.exitCode = 1; }); });
}

start().catch(error => {
  const message = error instanceof Error ? error.message : "Unknown startup error.";
  process.stderr.write(`NEXUS API startup failed: ${message}\n`);
  process.exitCode = 1;
});
