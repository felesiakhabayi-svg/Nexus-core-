import type { RetryPolicy } from "./types.js";

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxRetries: 3,
  baseDelayMs: 1_000,
  maxDelayMs: 30_000,
  jitter: 0.2
};

export function resolveRetryPolicy(override?: Partial<RetryPolicy>): RetryPolicy {
  const policy = { ...DEFAULT_RETRY_POLICY, ...override };
  if (!Number.isInteger(policy.maxRetries) || policy.maxRetries < 0) throw new Error("retry.maxRetries must be a non-negative integer.");
  if (!Number.isFinite(policy.baseDelayMs) || policy.baseDelayMs < 0) throw new Error("retry.baseDelayMs must be a non-negative number.");
  if (!Number.isFinite(policy.maxDelayMs) || policy.maxDelayMs < 0) throw new Error("retry.maxDelayMs must be a non-negative number.");
  if (!Number.isFinite(policy.jitter) || policy.jitter < 0 || policy.jitter > 1) throw new Error("retry.jitter must be between 0 and 1.");
  return policy;
}

export function calculateRetryDelay(retryNumber: number, policy: RetryPolicy, random: () => number = Math.random): number {
  const exponential = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** Math.max(0, retryNumber - 1));
  const jitterMultiplier = 1 + (random() * 2 - 1) * policy.jitter;
  return Math.max(0, Math.round(exponential * jitterMultiplier));
}
