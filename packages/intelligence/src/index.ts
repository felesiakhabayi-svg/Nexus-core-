export type ModelCapability =
  | "chat"
  | "reasoning"
  | "coding"
  | "vision"
  | "embeddings"
  | "tool_calling"
  | "structured_output";

export type ModelCostTier = "free" | "low" | "medium" | "high" | "unknown";

export interface ModelDescriptor {
  /** Stable internal provider key, e.g. "google", "nvidia", or "openai". */
  providerId: string;
  /** Exact model identifier expected by the provider API. */
  modelId: string;
  displayName: string;
  capabilities: readonly ModelCapability[];
  /** Optional context-window size when confirmed by the provider. */
  contextWindow?: number;
  /** Cost classification is advisory; live pricing must be checked separately. */
  costTier: ModelCostTier;
  enabled: boolean;
}

export type ChatRole = "system" | "user" | "assistant";

export interface ChatMessage {
  role: ChatRole;
  content: string;
}

export interface ModelGenerateRequest {
  messages: readonly ChatMessage[];
  temperature?: number;
  maxOutputTokens?: number;
  /** Caller cancellation must be forwarded to the provider transport. */
  signal?: AbortSignal;
  /** Stable request identifier for provider-side idempotency where supported. */
  requestId?: string;
}

export interface ModelUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export interface ModelGenerateResult {
  providerId: string;
  modelId: string;
  text: string;
  finishReason: "stop" | "length" | "tool_call" | "unknown";
  usage?: ModelUsage;
  /** Provider response identifier, when available. */
  providerRequestId?: string;
}

export interface ModelProvider {
  readonly providerId: string;
  generate(model: ModelDescriptor, request: ModelGenerateRequest): Promise<ModelGenerateResult>;
}

export interface ModelSelection {
  /** Select this exact registered model; never substitute another model. */
  modelId?: string;
  requiredCapabilities?: readonly ModelCapability[];
  preferredProviderIds?: readonly string[];
  excludedProviderIds?: readonly string[];
  maxCostTier?: Exclude<ModelCostTier, "unknown">;
}

export class ModelRegistry {
  private readonly providers = new Map<string, ModelProvider>();
  private readonly models = new Map<string, ModelDescriptor>();

  registerProvider(provider: ModelProvider): void {
    const key = provider.providerId.trim().toLowerCase();
    if (!key) throw new TypeError("Provider ID cannot be empty.");
    if (this.providers.has(key)) throw new Error(`Provider '${key}' is already registered.`);
    this.providers.set(key, provider);
  }

  registerModel(model: ModelDescriptor): void {
    const providerId = model.providerId.trim().toLowerCase();
    const modelId = model.modelId.trim();
    if (!providerId || !modelId) throw new TypeError("Model providerId and modelId are required.");
    if (!this.providers.has(providerId)) throw new Error(`Provider '${providerId}' is not registered.`);
    if (!model.displayName.trim()) throw new TypeError("Model displayName is required.");
    if (model.contextWindow !== undefined && (!Number.isInteger(model.contextWindow) || model.contextWindow <= 0)) {
      throw new TypeError("contextWindow must be a positive integer.");
    }
    const key = ModelRegistry.key(providerId, modelId);
    if (this.models.has(key)) throw new Error(`Model '${providerId}/${modelId}' is already registered.`);
    this.models.set(key, { ...model, providerId, modelId, capabilities: [...new Set(model.capabilities)] });
  }

  getModel(providerId: string, modelId: string): ModelDescriptor | undefined {
    const model = this.models.get(ModelRegistry.key(providerId, modelId));
    return model ? { ...model, capabilities: [...model.capabilities] } : undefined;
  }

  listModels(): ModelDescriptor[] {
    return [...this.models.values()].map(model => ({ ...model, capabilities: [...model.capabilities] }));
  }

  getProvider(providerId: string): ModelProvider | undefined {
    return this.providers.get(providerId.trim().toLowerCase());
  }

  private static key(providerId: string, modelId: string): string {
    return `${providerId.trim().toLowerCase()}/${modelId.trim()}`;
  }
}

const COST_ORDER: Record<Exclude<ModelCostTier, "unknown">, number> = {
  free: 0, low: 1, medium: 2, high: 3
};

export class ModelRouter {
  constructor(private readonly registry: ModelRegistry) {}

  select(selection: ModelSelection = {}): ModelDescriptor {
    const required = selection.requiredCapabilities ?? [];
    const excluded = new Set((selection.excludedProviderIds ?? []).map(id => id.toLowerCase()));
    const preferred = selection.preferredProviderIds ?? [];
    const maxCost = selection.maxCostTier ? COST_ORDER[selection.maxCostTier] : undefined;

    const candidates = this.registry.listModels().filter(model =>
      model.enabled &&
      (selection.modelId === undefined || model.modelId === selection.modelId) &&
      !excluded.has(model.providerId.toLowerCase()) &&
      required.every(capability => model.capabilities.includes(capability)) &&
      (maxCost === undefined || (model.costTier !== "unknown" && COST_ORDER[model.costTier] <= maxCost))
    );
    candidates.sort((a, b) => {
      const aPreference = preferred.indexOf(a.providerId);
      const bPreference = preferred.indexOf(b.providerId);
      const aRank = aPreference < 0 ? Number.MAX_SAFE_INTEGER : aPreference;
      const bRank = bPreference < 0 ? Number.MAX_SAFE_INTEGER : bPreference;
      return aRank - bRank || a.providerId.localeCompare(b.providerId) || a.modelId.localeCompare(b.modelId);
    });
    const selected = candidates[0];
    if (!selected) throw new Error("No enabled model satisfies the requested capabilities and cost constraints.");
    return selected;
  }

  async generate(selection: ModelSelection, request: ModelGenerateRequest): Promise<ModelGenerateResult> {
    if (request.messages.length === 0) throw new TypeError("At least one chat message is required.");
    const model = this.select(selection);
    const provider = this.registry.getProvider(model.providerId);
    if (!provider) throw new Error(`Provider '${model.providerId}' is not available.`);
    if (request.signal?.aborted) throw new Error("Model request was cancelled before dispatch.");
    const result = await provider.generate(model, request);
    if (result.providerId !== model.providerId || result.modelId !== model.modelId) {
      throw new Error("Provider returned a result for a different model than the one requested.");
    }
    if (typeof result.text !== "string") throw new TypeError("Provider returned an invalid text result.");
    return result;
  }
}

export { GeminiProvider } from "./providers/gemini.js";
export { NvidiaNimProvider } from "./providers/nvidia-nim.js";
export { ModelProviderHttpError, ModelProviderResponseError } from "./providers/http.js";

export {
  registerNvidiaAndGemini,
  registerOpenRouterFreeModel,
  type NvidiaGeminiRegistration,
  type OpenRouterFreeRegistration,
  type ProviderRegistration
} from "./providers/register.js";

export { OpenRouterProvider, type OpenRouterOptions } from "./providers/openrouter.js";
