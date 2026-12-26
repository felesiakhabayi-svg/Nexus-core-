export class RetryableTaskError extends Error {
  readonly retryable = true;
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "RetryableTaskError";
  }
}
export class NonRetryableTaskError extends Error {
  readonly retryable = false;
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "NonRetryableTaskError";
  }
}
export class TaskTimeoutError extends RetryableTaskError {
  constructor(timeoutMs: number) {
    super(`Task exceeded its timeout of ${timeoutMs}ms.`);
    this.name = "TaskTimeoutError";
  }
}
export class TaskCancelledError extends Error {
  constructor(message = "Task was cancelled.") {
    super(message);
    this.name = "TaskCancelledError";
  }
}
export function isRetryableError(error: unknown): boolean {
  return error instanceof RetryableTaskError;
}
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
