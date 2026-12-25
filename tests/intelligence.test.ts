import { describe, expect, it } from "vitest";
import {
  ModelRegistry,
  ModelRouter,
  type ModelProvider
} from "../packages/intelligence/src/index.js";

function setup() {
  const registry = new ModelRegistry();
  const calls: string[] = [];
  const provider = (providerId: string): ModelProvider => ({
    providerId,
    async generate(model, request) {
      calls.push(`${providerId}/${model.modelId}:${request.messages.length}`);
      return {
        providerId,
        modelId: model.modelId,
        text: `response from ${providerId}`,
        finishReason: "stop"
      };
    }
  });
  registry.registerProvider(provider("google"));
  registry.registerProvider(provider("nvidia"));
  registry.registerModel({
    providerId: "google",
    modelId: "gemini-test",
    displayName: "Gemini test model",
    capabilities: ["chat", "reasoning", "vision"],
    costTier: "low",
    enabled: true
  });
  registry.registerModel({
    providerId: "nvidia",
    modelId: "nemotron-test",
    displayName: "NVIDIA test model",
    capabilities: ["chat", "reasoning", "coding"],
    costTier: "free",
    enabled: true
  });
  return { registry, calls };
}

describe("NEXUS multi-model foundation", () => {
  it("registers providers before their models", () => {
    const registry = new ModelRegistry();
    expect(() => registry.registerModel({
      providerId: "unknown",
      modelId: "model",
      displayName: "Model",
      capabilities: ["chat"],
      costTier: "unknown",
      enabled: true
    })).toThrow("is not registered");
  });

  it("rejects duplicate providers and model identifiers", () => {
    const { registry } = setup();
    expect(() => registry.registerProvider({
      providerId: "google",
      generate: async () => ({ providerId: "google", modelId: "x", text: "", finishReason: "stop" })
    })).toThrow("already registered");
    expect(() => registry.registerModel({
      providerId: "google",
      modelId: "gemini-test",
      displayName: "Duplicate",
      capabilities: ["chat"],
      costTier: "low",
      enabled: true
    })).toThrow("already registered");
  });

  it("selects a model by capabilities, provider preference and cost ceiling", () => {
    const { registry } = setup();
    const router = new ModelRouter(registry);
    expect(router.select({
      requiredCapabilities: ["reasoning", "coding"],
      preferredProviderIds: ["google", "nvidia"],
      maxCostTier: "free"
    }).providerId).toBe("nvidia");
    expect(router.select({
      requiredCapabilities: ["vision"],
      maxCostTier: "low"
    }).providerId).toBe("google");
  });

  it("does not select disabled models or models above the cost ceiling", () => {
    const { registry } = setup();
    registry.registerModel({
      providerId: "google",
      modelId: "disabled",
      displayName: "Disabled",
      capabilities: ["chat"],
      costTier: "free",
      enabled: false
    });
    const router = new ModelRouter(registry);
    expect(() => router.select({ requiredCapabilities: ["chat"], maxCostTier: "free", excludedProviderIds: ["nvidia"] }))
      .toThrow("No enabled model");
  });

  it("routes a request through the selected provider and validates its response identity", async () => {
    const { registry, calls } = setup();
    const router = new ModelRouter(registry);
    const result = await router.generate(
      { requiredCapabilities: ["vision"], preferredProviderIds: ["google"] },
      { messages: [{ role: "user", content: "Describe this image." }] }
    );
    expect(result.text).toBe("response from google");
    expect(calls).toEqual(["google/gemini-test:1"]);
  });

  it("rejects empty requests and pre-aborted requests before provider dispatch", async () => {
    const { registry, calls } = setup();
    const router = new ModelRouter(registry);
    await expect(router.generate({}, { messages: [] })).rejects.toThrow("At least one chat message");
    const controller = new AbortController();
    controller.abort();
    await expect(router.generate({}, {
      messages: [{ role: "user", content: "hello" }],
      signal: controller.signal
    })).rejects.toThrow("cancelled before dispatch");
    expect(calls).toHaveLength(0);
  });

  it("rejects provider responses that claim a different model identity", async () => {
    const registry = new ModelRegistry();
    registry.registerProvider({
      providerId: "bad",
      generate: async () => ({
        providerId: "bad",
        modelId: "not-the-requested-model",
        text: "wrong",
        finishReason: "stop"
      })
    });
    registry.registerModel({
      providerId: "bad",
      modelId: "requested",
      displayName: "Requested",
      capabilities: ["chat"],
      costTier: "low",
      enabled: true
    });
    await expect(new ModelRouter(registry).generate({}, {
      messages: [{ role: "user", content: "hello" }]
    })).rejects.toThrow("different model");
  });
});
