import { ModelRegistry, type ModelDescriptor } from "../index.js";
import { GeminiProvider, type GeminiOptions } from "./gemini.js";
import { NvidiaNimProvider, type NvidiaNimOptions } from "./nvidia-nim.js";
import { OpenRouterProvider, type OpenRouterOptions } from "./openrouter.js";

export interface ProviderRegistration<TOptions> {
  options: TOptions;
  model: ModelDescriptor;
}

export interface NvidiaGeminiRegistration {
  nvidia: ProviderRegistration<NvidiaNimOptions>;
  gemini: ProviderRegistration<GeminiOptions>;
}

export interface OpenRouterFreeRegistration {
  options: Omit<OpenRouterOptions, "freeOnly">;
  model: ModelDescriptor;
}

/**
 * Registers both live provider adapters and their explicitly configured model IDs.
 * Call only in a trusted server process; never pass secrets from a mobile client.
 */
export function registerNvidiaAndGemini(
  registry: ModelRegistry,
  config: NvidiaGeminiRegistration
): void {
  if (config.nvidia.model.providerId !== "nvidia") {
    throw new TypeError("NVIDIA model descriptor must use providerId 'nvidia'.");
  }
  if (config.gemini.model.providerId !== "google") {
    throw new TypeError("Gemini model descriptor must use providerId 'google'.");
  }

  const nvidia = new NvidiaNimProvider(config.nvidia.options);
  const gemini = new GeminiProvider(config.gemini.options);

  // Validate all input before mutating the registry, then register providers/models.
  const descriptors: ModelDescriptor[] = [config.nvidia.model, config.gemini.model];
  for (const model of descriptors) {
    if (!model.modelId.trim() || !model.displayName.trim()) {
      throw new TypeError("Configured provider models require a model ID and display name.");
    }
  }
  if (registry.getProvider("nvidia") || registry.getProvider("google")) {
    throw new Error("NVIDIA or Gemini provider is already registered.");
  }
  if (registry.getModel("nvidia", config.nvidia.model.modelId) || registry.getModel("google", config.gemini.model.modelId)) {
    throw new Error("A configured NVIDIA or Gemini model is already registered.");
  }
  registry.registerProvider(nvidia);
  registry.registerProvider(gemini);
  registry.registerModel(config.nvidia.model);
  registry.registerModel(config.gemini.model);
}

/**
 * Registers one explicitly named OpenRouter free endpoint. The adapter refuses
 * model IDs without the :free suffix; the descriptor is also constrained to
 * costTier=free so the local router can enforce maxCostTier=free.
 */
export function registerOpenRouterFreeModel(
  registry: ModelRegistry,
  config: OpenRouterFreeRegistration
): void {
  const model = config.model;
  if (model.providerId !== "openrouter") {
    throw new TypeError("OpenRouter model descriptor must use providerId 'openrouter'.");
  }
  if (!model.modelId.trim().endsWith(":free")) {
    throw new TypeError("OpenRouter free model ID must end with :free.");
  }
  if (model.costTier !== "free") {
    throw new TypeError("OpenRouter free model descriptor must use costTier 'free'.");
  }
  if (!model.enabled) {
    throw new TypeError("OpenRouter free model must be enabled to register.");
  }
  if (registry.getProvider("openrouter") || registry.getModel("openrouter", model.modelId)) {
    throw new Error("OpenRouter provider or model is already registered.");
  }

  const provider = new OpenRouterProvider({ ...config.options, freeOnly: true });
  registry.registerProvider(provider);
  registry.registerModel(model);
}
