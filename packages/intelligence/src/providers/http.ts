import type { ModelGenerateRequest } from "../index.js";

export type ProviderFetch = typeof fetch;

export interface ProviderHttpOptions {
  apiKey: string;
  fetch?: ProviderFetch;
  baseUrl?: string;
  timeoutMs?: number;
}

export class ModelProviderHttpError extends Error {
  constructor(
    readonly providerId: string,
    readonly status: number,
    message = `${providerId} request failed with HTTP ${status}.`
  ) {
    super(message);
    this.name = "ModelProviderHttpError";
  }
}

export class ModelProviderResponseError extends Error {
  constructor(providerId: string) {
    super(`${providerId} returned an invalid or unsupported response.`);
    this.name = "ModelProviderResponseError";
  }
}

export function validateProviderOptions(options: ProviderHttpOptions, providerId: string): void {
  if (!options.apiKey.trim()) throw new TypeError(`${providerId} API key is required.`);
  const timeout = options.timeoutMs ?? 30_000;
  if (!Number.isInteger(timeout) || timeout < 1_000 || timeout > 120_000) {
    throw new RangeError("timeoutMs must be an integer between 1000 and 120000.");
  }
}

export async function providerFetch(
  providerId: string,
  options: ProviderHttpOptions,
  request: ModelGenerateRequest,
  url: string,
  init: Omit<RequestInit, "signal">
): Promise<Response> {
  if (request.signal?.aborted) throw new Error("Model request was cancelled before dispatch.");

  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? 30_000;
  const abortFromCaller = () => controller.abort(request.signal?.reason);
  request.signal?.addEventListener("abort", abortFromCaller, { once: true });
  const timer = setTimeout(() => controller.abort(new Error("Provider request timed out.")), timeoutMs);

  try {
    const fetcher = options.fetch ?? fetch;
    const response = await fetcher(url, { ...init, signal: controller.signal });
    // Keep the timeout and caller-cancellation signal active until the response
    // body has been fully received, not merely until the headers arrive.
    const body = await response.arrayBuffer();
    return new Response(
      response.status === 204 || response.status === 205 || response.status === 304 ? null : body,
      { status: response.status, statusText: response.statusText, headers: response.headers }
    );
  } catch (error) {
    if (request.signal?.aborted) throw new Error("Model request was cancelled.");
    if (controller.signal.aborted) throw new Error(`${providerId} request timed out or was aborted.`);
    throw new Error(`${providerId} network request failed.`);
  } finally {
    clearTimeout(timer);
    request.signal?.removeEventListener("abort", abortFromCaller);
  }
}

export async function readProviderJson(
  response: Response,
  providerId: string
): Promise<unknown> {
  if (!response.ok) {
    // Do not include provider response bodies: they can contain prompts or sensitive data.
    throw new ModelProviderHttpError(providerId, response.status);
  }
  try {
    return await response.json() as unknown;
  } catch {
    throw new ModelProviderResponseError(providerId);
  }
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function finishReason(value: unknown): "stop" | "length" | "tool_call" | "unknown" {
  if (typeof value !== "string") return "unknown";
  const normalized = value.toLowerCase();
  if (["stop", "end_turn", "stop_sequence", "max_tokens"].includes(normalized)) {
    return normalized === "max_tokens" ? "length" : "stop";
  }
  if (["length", "max_output_tokens"].includes(normalized)) return "length";
  if (["tool_calls", "function_call"].includes(normalized)) return "tool_call";
  return "unknown";
}

export function secureBaseUrl(value: string | undefined, fallback: string): string {
  const candidate = value ?? fallback;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new TypeError("Provider baseUrl must be a valid HTTPS URL.");
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new TypeError("Provider baseUrl must use HTTPS and cannot contain credentials, query parameters, or a fragment.");
  }
  const normalized = parsed.toString();
  return normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
}
