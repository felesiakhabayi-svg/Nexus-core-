export interface RuntimeConfig {
  databaseUrl: string;
  supabaseUrl: string;
  supabaseAnonKey: string;
  openRouterApiKey?: string;
  port: number;
  databasePoolMax: number;
}

type Environment = Record<string, string | undefined>;

function required(environment: Environment, name: string): string {
  const value = environment[name]?.trim();
  if (!value) throw new Error(`Required environment variable ${name} is missing.`);
  return value;
}

function positiveInteger(
  environment: Environment,
  name: string,
  fallback: number,
  max: number
): number {
  const raw = environment[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new Error(`${name} must be an integer between 1 and ${max}.`);
  }
  return value;
}

/** Parse and validate server configuration without opening network connections. */
export function loadRuntimeConfig(environment: Environment): RuntimeConfig {
  const databaseUrl = required(environment, "DATABASE_URL");
  let database: URL;
  try {
    database = new URL(databaseUrl);
  } catch {
    throw new TypeError("DATABASE_URL must be a valid PostgreSQL connection URL.");
  }
  if (!["postgres:", "postgresql:"].includes(database.protocol) ||
      !database.hostname || !database.username || !database.password || database.hash) {
    throw new TypeError("DATABASE_URL must include a PostgreSQL host and credentials.");
  }

  const supabaseUrl = required(environment, "SUPABASE_URL");
  let supabase: URL;
  try {
    supabase = new URL(supabaseUrl);
  } catch {
    throw new TypeError("SUPABASE_URL must be a valid HTTPS project URL.");
  }
  if (supabase.protocol !== "https:" || !supabase.hostname ||
      supabase.username || supabase.password || supabase.search || supabase.hash ||
      (supabase.pathname !== "/" && supabase.pathname !== "")) {
    throw new TypeError("SUPABASE_URL must be a clean HTTPS project URL.");
  }

  const supabaseAnonKey = required(environment, "SUPABASE_ANON_KEY");
  const openRouterApiKey = environment.OPENROUTER_API_KEY?.trim() || undefined;
  return {
    databaseUrl,
    supabaseUrl,
    supabaseAnonKey,
    ...(openRouterApiKey ? { openRouterApiKey } : {}),
    port: positiveInteger(environment, "PORT", 8080, 65535),
    databasePoolMax: positiveInteger(environment, "DATABASE_POOL_MAX", 5, 20)
  };
}
