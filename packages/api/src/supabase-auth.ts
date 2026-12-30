import type { IncomingMessage } from "node:http";
import type { AuthenticatedPrincipal } from "./server.js";

export interface SupabaseAuthenticatorOptions {
  supabaseUrl: string;
  anonKey: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Validates the caller's access token with Supabase Auth's /user endpoint.
 * The JWT is never decoded locally or trusted without server-side verification.
 */
export function createSupabaseAuthenticator(options: SupabaseAuthenticatorOptions) {
  const base = new URL(options.supabaseUrl);
  if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash) {
    throw new TypeError("supabaseUrl must be a clean HTTPS project URL.");
  }
  if (!options.anonKey.trim()) throw new TypeError("Supabase anon key is required.");
  const timeoutMs = options.timeoutMs ?? 5_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 500 || timeoutMs > 15_000) {
    throw new TypeError("timeoutMs must be an integer between 500 and 15000.");
  }
  const endpoint = new URL("/auth/v1/user", base);
  const fetcher = options.fetchImpl ?? fetch;

  return async (request: IncomingMessage): Promise<AuthenticatedPrincipal | null> => {
    const header = request.headers.authorization;
    if (typeof header !== "string" || header.length > 8_300) return null;
    const match = /^Bearer ([A-Za-z0-9._~-]+)$/.exec(header);
    if (!match) return null;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error("Supabase Auth request timed out.")), timeoutMs);
    try {
      const response = await fetcher(endpoint, {
        method: "GET",
        headers: {
          apikey: options.anonKey,
          authorization: `Bearer ${match[1]}`,
          accept: "application/json"
        },
        signal: controller.signal
      });
      if (response.status === 401 || response.status === 403) return null;
      if (!response.ok) throw new Error(`Supabase Auth returned HTTP ${response.status}.`);
      const user: unknown = await response.json();
      if (typeof user !== "object" || user === null || !("id" in user) || typeof user.id !== "string" ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(user.id)) {
        throw new Error("Supabase Auth returned an invalid user identity.");
      }
      return { userId: user.id };
    } finally {
      clearTimeout(timeout);
    }
  };
}
