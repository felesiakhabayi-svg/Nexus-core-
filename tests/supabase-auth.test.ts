import { describe, expect, it, vi } from "vitest";
import type { IncomingMessage } from "node:http";
import { createSupabaseAuthenticator } from "../packages/api/src/supabase-auth.js";

const userId = "11111111-1111-4111-8111-111111111111";
function request(authorization?: string) {
  return { headers: authorization ? { authorization } : {} } as IncomingMessage;
}

describe("Supabase Auth adapter", () => {
  it("requires a clean HTTPS project URL and anon key", () => {
    expect(() => createSupabaseAuthenticator({ supabaseUrl: "http://project.supabase.co", anonKey: "key" })).toThrow("HTTPS");
    expect(() => createSupabaseAuthenticator({ supabaseUrl: "https://project.supabase.co", anonKey: " " })).toThrow("anon key");
  });

  it("validates the bearer token with Supabase and returns only the verified user ID", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      expect(String(input)).toBe("https://project.supabase.co/auth/v1/user");
      expect(new Headers(init?.headers).get("apikey")).toBe("public-anon-key");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer valid.jwt.token");
      return new Response(JSON.stringify({ id: userId, email: "private@example.test" }), { status: 200 });
    });
    const authenticate = createSupabaseAuthenticator({
      supabaseUrl: "https://project.supabase.co",
      anonKey: "public-anon-key",
      fetchImpl
    });
    await expect(authenticate(request("Bearer valid.jwt.token"))).resolves.toEqual({ userId });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("rejects missing and malformed bearer headers without calling Supabase", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const authenticate = createSupabaseAuthenticator({
      supabaseUrl: "https://project.supabase.co", anonKey: "key", fetchImpl
    });
    await expect(authenticate(request())).resolves.toBeNull();
    await expect(authenticate(request("Basic abc"))).resolves.toBeNull();
    await expect(authenticate(request("Bearer token with spaces"))).resolves.toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("returns unauthenticated for revoked or invalid tokens", async () => {
    const authenticate = createSupabaseAuthenticator({
      supabaseUrl: "https://project.supabase.co",
      anonKey: "key",
      fetchImpl: vi.fn<typeof fetch>(async () => new Response("unauthorized", { status: 401 }))
    });
    await expect(authenticate(request("Bearer expired.jwt.token"))).resolves.toBeNull();
  });

  it("fails closed when Supabase is unavailable", async () => {
    const authenticate = createSupabaseAuthenticator({
      supabaseUrl: "https://project.supabase.co",
      anonKey: "key",
      fetchImpl: vi.fn<typeof fetch>(async () => new Response("unavailable", { status: 503 }))
    });
    await expect(authenticate(request("Bearer valid.jwt.token"))).rejects.toThrow("HTTP 503");
  });

  it("rejects malformed user identities returned by the auth service", async () => {
    const authenticate = createSupabaseAuthenticator({
      supabaseUrl: "https://project.supabase.co",
      anonKey: "key",
      fetchImpl: vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ id: "not-a-uuid" }), { status: 200 }))
    });
    await expect(authenticate(request("Bearer valid.jwt.token"))).rejects.toThrow("invalid user identity");
  });
});
