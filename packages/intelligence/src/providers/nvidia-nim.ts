import type {
  ModelDescriptor,
  ModelGenerateRequest,
  ModelGenerateResult,
  ModelProvider
} from "../index.js";
import {
  asRecord,
  finiteNumber,
  finishReason,
  providerFetch,
  readProviderJson,
  secureBaseUrl,
  validateProviderOptions,
  type ProviderHttpOptions
} from "./http.js";

export interface NvidiaNimOptions extends ProviderHttpOptions {
  baseUrl?: string;
}

/** NVIDIA NIM adapter using its OpenAI-compatible chat-completions API. */
export class NvidiaNimProvider implements ModelProvider {
  readonly providerId = "nvidia";
  private readonly options: NvidiaNimOptions;

  constructor(options: NvidiaNimOptions) {
    validateProviderOptions(options, this.providerId);
    this.options = {
      ...options,
      baseUrl: secureBaseUrl(options.baseUrl, "https://integrate.api.nvidia.com/v1"),
      apiKey: options.apiKey.trim()
    };
  }

  async generate(model: ModelDescriptor, request: ModelGenerateRequest): Promise<ModelGenerateResult> {
    if (model.providerId !== this.providerId) throw new TypeError("NVIDIA adapter received a model for another provider.");
    if (!model.modelId.trim()) throw new TypeError("NVIDIA model ID is required.");

    const body: Record<string, unknown> = {
      model: model.modelId,
      messages: request.messages.map(message => ({ role: message.role, content: message.content }))
    };
    if (request.temperature !== undefined) body.temperature = request.temperature;
    if (request.maxOutputTokens !== undefined) body.max_tokens = request.maxOutputTokens;

    const response = await providerFetch(
      this.providerId,
      this.options,
      request,
      `${this.options.baseUrl}/chat/completions`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.options.apiKey}`,
          "content-type": "application/json",
          accept: "application/json"
        },
        body: JSON.stringify(body)
      }
    );
    const payload = asRecord(await readProviderJson(response, this.providerId));
    const choices = payload?.choices;
    const firstChoice = Array.isArray(choices) ? asRecord(choices[0]) : undefined;
    const message = asRecord(firstChoice?.message);
    const text = message?.content;
    if (typeof text !== "string") throw new Error("NVIDIA returned an unsupported chat response.");

    const usage = asRecord(payload?.usage);
    const promptTokens = finiteNumber(usage?.prompt_tokens);
    const completionTokens = finiteNumber(usage?.completion_tokens);
    const totalTokens = finiteNumber(usage?.total_tokens);

    return {
      providerId: this.providerId,
      modelId: model.modelId,
      text,
      finishReason: finishReason(firstChoice?.finish_reason),
      ...(promptTokens !== undefined || completionTokens !== undefined || totalTokens !== undefined
        ? { usage: {
            ...(promptTokens !== undefined ? { inputTokens: promptTokens } : {}),
            ...(completionTokens !== undefined ? { outputTokens: completionTokens } : {}),
            ...(totalTokens !== undefined ? { totalTokens } : {})
          } }
        : {}),
      ...(typeof payload?.id === "string" ? { providerRequestId: payload.id } : {})
    };
  }
}
