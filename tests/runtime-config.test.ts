import { describe, expect, it } from "vitest";
import { loadRuntimeConfig } from "../packages/api/src/runtime-config.js";

const valid = {
  DATABASE_URL: "postgresql://nexus_user:private-password@db.example.com:5432/postgres",
  SUPABASE_URL: "https://example.supabase.co",
  SUPABASE_ANON_KEY: "public-anon-key"
};

describe("production runtime configuration", () => {
  it("loads required settings and safe defaults without requiring a model key", () => {
    expect(loadRuntimeConfig(valid)).toEqual({
      databaseUrl: valid.DATABASE_URL,
      supabaseUrl: valid.SUPABASE_URL,
      supabaseAnonKey: valid.SUPABASE_ANON_KEY,
      port: 8080,
      databasePoolMax: 5
    });
  });

  it("loads an optional OpenRouter key without exposing it in other settings", () => {
    expect(loadRuntimeConfig({ ...valid, OPENROUTER_API_KEY: " server-key " }))
      .toMatchObject({ openRouterApiKey: "server-key" });
  });

  it.each(["DATABASE_URL", "SUPABASE_URL", "SUPABASE_ANON_KEY"])(
    "rejects missing required setting %s",
    name => {
      const environment: Record<string, string | undefined> = { ...valid };
      delete environment[name];
      expect(() => loadRuntimeConfig(environment)).toThrow("is missing");
    }
  );

  it.each([
    ["DATABASE_URL", "https://db.example.com"],
    ["DATABASE_URL", "postgresql://db.example.com/postgres"],
    ["SUPABASE_URL", "http://example.supabase.co"],
    ["SUPABASE_URL", "https://user:pass@example.supabase.co"],
    ["SUPABASE_URL", "https://example.supabase.co/extra"]
  ])("rejects invalid %s", (name, value) => {
    expect(() => loadRuntimeConfig({ ...valid, [name]: value })).toThrow();
  });

  it.each([
    ["PORT", "0"],
    ["PORT", "65536"],
    ["PORT", "not-a-number"],
    ["DATABASE_POOL_MAX", "21"],
    ["DATABASE_POOL_MAX", "-1"]
  ])("rejects invalid %s value %s", (name, value) => {
    expect(() => loadRuntimeConfig({ ...valid, [name]: value })).toThrow();
  });

  it("accepts valid deployment overrides", () => {
    expect(loadRuntimeConfig({ ...valid, PORT: "9090", DATABASE_POOL_MAX: "12" }))
      .toMatchObject({ port: 9090, databasePoolMax: 12 });
  });
});
