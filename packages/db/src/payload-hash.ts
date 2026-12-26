import { createHash } from "node:crypto";
import { assertJsonValue, type JsonValue } from "./types.js";

/** Canonical JSON encoding: object keys are sorted recursively; array order is preserved. */
function canonicalize(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value).sort().map((key) => [key, canonicalize(value[key]!)])
    );
  }
  return value;
}

/** SHA-256 digest used to bind a human approval to the exact immutable task payload. */
export function hashJsonPayload(payload: Record<string, JsonValue>): string {
  assertJsonValue(payload, "payload");
  return createHash("sha256")
    .update(JSON.stringify(canonicalize(payload)), "utf8")
    .digest("hex");
}
