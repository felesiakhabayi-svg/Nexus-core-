import { describe, expect, it } from "vitest";
import { providerFetch } from "../packages/intelligence/src/providers/http.js";

describe("provider HTTP cancellation", () => {
  it("keeps caller cancellation active while the response body is streaming", async () => {
    const caller = new AbortController();
    let transportSignal: AbortSignal | null = null;

    const pending = providerFetch(
      "test-provider",
      {
        apiKey: "test-only-key",
        fetch: async (_input, init) => {
          transportSignal = init?.signal ?? null;
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              const abort = () => controller.error(new Error("transport aborted"));
              if (transportSignal?.aborted) {
                abort();
              } else {
                transportSignal?.addEventListener("abort", abort, { once: true });
              }
            }
          });
          return new Response(stream, { status: 200 });
        }
      },
      { messages: [{ role: "user", content: "test" }], signal: caller.signal },
      "https://provider.example.test/chat",
      { method: "POST" }
    );

    await Promise.resolve();
    expect(transportSignal).not.toBeNull();
    caller.abort(new Error("client disconnected"));

    await expect(pending).rejects.toThrow("Model request was cancelled.");
  });
});
