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

export interface OpenRouterOptions extends ProviderHttpOptions {
  /** Reject every model ID that is not explicitly marked as a free endpoint. */
  freeOnly?: boolean;
  /** Optional application URL sent as HTTP-Referer for OpenRouter rankings. */
  siteUrl?: string;
  /** Optional application name sent as X-Title. */
  appName?: string;
}

/** OpenRouter adapter using its OpenAI-compatible chat completions endpoint. */
export class OpenRouterProvider implements ModelProvider {
  readonly providerId = "openrouter";
  private readonly options: OpenRouterOptions;

  constructor(options: OpenRouterOptions) {
    validateProviderOptions(options, this.providerId);
    if (options.siteUrl !== undefined) {
      const site = new URL(options.siteUrl);
      if (site.protocol !== "https:" || site.username || site.password) {
        throw new TypeError("OpenRouter siteUrl must be an HTTPS URL without credentials.");
      }
    }
    if (options.appName !== undefined && /[\\r\\n]/.test(options.appName)) {
      throw new TypeError("OpenRouter appName cannot contain newline characters.");
    }
    this.options = {
      ...options,
      baseUrl: secureBaseUrl(options.baseUrl, "https://openrouter.ai/api/v1"),
      apiKey: options.apiKey.trim()
    };
  }

  async generate(model: ModelDescriptor, request: ModelGenerateRequest): Promise<ModelGenerateResult> {
    if (model.providerId !== this.providerId) {
      throw new TypeError("OpenRouter adapter received a model for another provider.");
    }
    if (!model.modelId.trim()) throw new TypeError("OpenRouter model ID is required.");
    if (this.options.freeOnly && !model.modelId.endsWith(":free")) {
      throw new Error("OpenRouter free-only mode refuses model IDs without the :free suffix.");
    }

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
          accept: "application/json",
          ...(this.options.siteUrl ? { "http-referer": this.options.siteUrl } : {}),
          ...(this.options.appName ? { "x-title": this.options.appName } : {})
        },
        body: JSON.stringify({
          model: model.modelId,
          messages: request.messages.map(message => ({ role: message.role, content: message.content })),
          ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
          ...(request.maxOutputTokens !== undefined ? { max_tokens: request.maxOutputTokens } : {})
        })
      }
    );

    const payload = asRecord(await readProviderJson(response, this.providerId));
    const choices = payload?.choices;
    const choice = Array.isArray(choices) ? asRecord(choices[0]) : undefined;
    const message = asRecord(choice?.message);
    const content = message?.content;
    const text = typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.map(part => asRecord(part)?.text).filter((part): part is string => typeof part === "string").join("")
        : undefined;
    if (typeof text !== "string") throw new Error("OpenRouter returned no text response.");

    const usage = asRecord(payload?.usage);
    const inputTokens = finiteNumber(usage?.prompt_tokens);
    const outputTokens = finiteNumber(usage?.completion_tokens);
    const totalTokens = finiteNumber(usage?.total_tokens);

    return {
      providerId: this.providerId,
      modelId: model.modelId,
      text,
      finishReason: finishReason(choice?.finish_reason),
      ...(typeof payload?.id === "string" ? { providerRequestId: payload.id } : {}),
      ...(inputTokens !== undefined || outputTokens !== undefined || totalTokens !== undefined
        ? {
            usage: {
              ...(inputTokens !== undefined ? { inputTokens } : {}),
              ...(outputTokens !== undefined ? { outputTokens } : {}),
              ...(totalTokens !== undefined ? { totalTokens } : {})
            }
          }
        : {})
    };
  }
}
