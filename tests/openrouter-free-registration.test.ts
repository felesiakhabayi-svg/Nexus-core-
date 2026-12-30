import { describe, expect, it, vi } from "vitest";
import { ModelRegistry, ModelRouter, registerOpenRouterFreeModel } from "../packages/intelligence/src/index.js";

const model = {
  providerId: "openrouter",
  modelId: "nvidia/nemotron-3.5-lightning:free",
  displayName: "NVIDIA Nemotron 3.5 Lightning (OpenRouter free)",
  capabilities: ["chat", "reasoning", "coding"] as const,
  costTier: "free" as const,
  enabled: true
};

describe("OpenRouter free-only NVIDIA registration", () => {
  it("registers the exact free model and makes it selectable under the free cost ceiling", () => {
    const registry = new ModelRegistry();
    registerOpenRouterFreeModel(registry, {
      options: { apiKey: "test-only-key" },
      model
    });

    expect(registry.getModel("openrouter", model.modelId)).toMatchObject(model);
    expect(new ModelRouter(registry).select({
      preferredProviderIds: ["openrouter"],
      maxCostTier: "free",
      requiredCapabilities: ["reasoning"]
    }).modelId).toBe("nvidia/nemotron-3.5-lightning:free");
  });

  it("rejects a model without the explicit free suffix before making a request", async () => {
    const registry = new ModelRegistry();
    registerOpenRouterFreeModel(registry, {
      options: { apiKey: "test-only-key" },
      model
    });
    const provider = registry.getProvider("openrouter");
    if (!provider) throw new Error("Provider registration failed");

    const fetchMock = vi.fn<typeof fetch>();
    // A separate provider instance proves the transport guard itself is enforced.
    const { OpenRouterProvider } = await import("../packages/intelligence/src/providers/openrouter.js");
    const guarded = new OpenRouterProvider({ apiKey: "test-only-key", freeOnly: true, fetch: fetchMock });
    await expect(guarded.generate({
      ...model,
      modelId: "nvidia/nemotron-3.5-lightning"
    }, { messages: [{ role: "user", content: "test" }] })).rejects.toThrow("free-only mode");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects paid-tier or non-free model descriptors at registration", () => {
    const registry = new ModelRegistry();
    expect(() => registerOpenRouterFreeModel(registry, {
      options: { apiKey: "test-only-key" },
      model: { ...model, costTier: "low" }
    })).toThrow("costTier 'free'");

    expect(() => registerOpenRouterFreeModel(registry, {
      options: { apiKey: "test-only-key" },
      model: { ...model, modelId: "nvidia/nemotron-3.5-lightning" }
    })).toThrow("must end with :free");
  });
});
