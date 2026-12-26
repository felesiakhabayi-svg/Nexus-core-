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

export interface GeminiOptions extends ProviderHttpOptions {
  baseUrl?: string;
}

/** Google Gemini adapter using the Generative Language generateContent API. */
export class GeminiProvider implements ModelProvider {
  readonly providerId = "google";
  private readonly options: GeminiOptions;

  constructor(options: GeminiOptions) {
    validateProviderOptions(options, this.providerId);
    this.options = {
      ...options,
      baseUrl: secureBaseUrl(options.baseUrl, "https://generativelanguage.googleapis.com/v1beta"),
      apiKey: options.apiKey.trim()
    };
  }

  async generate(model: ModelDescriptor, request: ModelGenerateRequest): Promise<ModelGenerateResult> {
    if (model.providerId !== this.providerId) throw new TypeError("Gemini adapter received a model for another provider.");
    if (!model.modelId.trim() || model.modelId.includes("/")) throw new TypeError("Gemini model ID is invalid.");

    const systemMessages = request.messages.filter(message => message.role === "system");
    const conversation = request.messages.filter(message => message.role !== "system");
    if (conversation.length === 0) throw new TypeError("Gemini requires at least one user or assistant message.");

    const body: Record<string, unknown> = {
      contents: conversation.map(message => ({
        role: message.role === "assistant" ? "model" : "user",
        parts: [{ text: message.content }]
      }))
    };
    if (systemMessages.length > 0) {
      body.systemInstruction = {
        parts: [{ text: systemMessages.map(message => message.content).join("\n\n") }]
      };
    }
    if (request.temperature !== undefined || request.maxOutputTokens !== undefined) {
      body.generationConfig = {
        ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
        ...(request.maxOutputTokens !== undefined ? { maxOutputTokens: request.maxOutputTokens } : {})
      };
    }

    const response = await providerFetch(
      this.providerId,
      this.options,
      request,
      `${this.options.baseUrl}/models/${encodeURIComponent(model.modelId)}:generateContent`,
      {
        method: "POST",
        headers: {
          "x-goog-api-key": this.options.apiKey,
          "content-type": "application/json",
          accept: "application/json"
        },
        body: JSON.stringify(body)
      }
    );
    const payload = asRecord(await readProviderJson(response, this.providerId));
    const candidates = payload?.candidates;
    const candidate = Array.isArray(candidates) ? asRecord(candidates[0]) : undefined;
    const content = asRecord(candidate?.content);
    const parts = content?.parts;
    const textParts = Array.isArray(parts)
      ? parts.map(part => asRecord(part)?.text).filter((part): part is string => typeof part === "string")
      : [];
    if (textParts.length === 0) throw new Error("Gemini returned no text candidate.");

    const usage = asRecord(payload?.usageMetadata);
    const promptTokens = finiteNumber(usage?.promptTokenCount);
    const candidateTokens = finiteNumber(usage?.candidatesTokenCount);
    const totalTokens = finiteNumber(usage?.totalTokenCount);

    return {
      providerId: this.providerId,
      modelId: model.modelId,
      text: textParts.join(""),
      finishReason: finishReason(candidate?.finishReason),
      ...(promptTokens !== undefined || candidateTokens !== undefined || totalTokens !== undefined
        ? { usage: {
            ...(promptTokens !== undefined ? { inputTokens: promptTokens } : {}),
            ...(candidateTokens !== undefined ? { outputTokens: candidateTokens } : {}),
            ...(totalTokens !== undefined ? { totalTokens } : {})
          } }
        : {})
    };
  }
}
