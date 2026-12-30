import { describe, expect, it } from "vitest";
import { hashJsonPayload } from "../packages/db/src/payload-hash.js";

describe("canonical task payload hashes", () => {
  it("is independent of object key insertion order", () => {
    expect(hashJsonPayload({ alpha: 1, nested: { x: true, y: "z" } }))
      .toBe(hashJsonPayload({ nested: { y: "z", x: true }, alpha: 1 }));
  });

  it("preserves array order and value types", () => {
    expect(hashJsonPayload({ values: [1, 2] })).not.toBe(hashJsonPayload({ values: [2, 1] }));
    expect(hashJsonPayload({ value: 1 })).not.toBe(hashJsonPayload({ value: "1" }));
  });

  it("returns a lowercase SHA-256 digest", () => {
    expect(hashJsonPayload({ action: "send", options: { safe: true } })).toMatch(/^[a-f0-9]{64}$/);
  });

  it("rejects non-JSON payload values", () => {
    expect(() => hashJsonPayload({ invalid: Number.NaN })).toThrow("Non-finite number");
  });
});
