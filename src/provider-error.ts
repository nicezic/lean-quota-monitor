export type ProviderErrorCode =
  | 'CLI_NOT_FOUND'
  | 'AUTH_REQUIRED'
  | 'KEY_MISSING'
  | 'KEY_INVALID'
  | 'PLAN_REQUIRED'
  | 'QUOTA_EXHAUSTED'
  | 'RATE_LIMITED'
  | 'SCHEMA_CHANGED'
  | 'SCRIPT_NOT_FOUND'
  | 'SCRIPT_FAILED'
  | 'SCRIPT_BAD_OUTPUT';

export class ProviderError extends Error {
  readonly code: ProviderErrorCode;
  readonly detail?: string;
  readonly retryAfterMs?: number;

  constructor(code: ProviderErrorCode, message: string, detail?: string, retryAfterMs?: number) {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
    this.detail = detail;
    this.retryAfterMs = retryAfterMs;
  }
}

export const RETRY_AFTER_MAX_MS = 3_600_000;

/** Parses a Retry-After header (delta-seconds or HTTP-date); missing/invalid/non-positive values yield undefined. */
export function parseRetryAfterMs(
  value: string | null | undefined,
  nowMs: number,
): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return seconds > 0 ? Math.min(seconds * 1000, RETRY_AFTER_MAX_MS) : undefined;
  }
  const at = Date.parse(trimmed);
  if (!Number.isFinite(at)) return undefined;
  const delay = at - nowMs;
  return delay > 0 ? Math.min(delay, RETRY_AFTER_MAX_MS) : undefined;
}

export function isProviderError(error: unknown): error is ProviderError {
  return error instanceof ProviderError;
}

export function hasErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === code
  );
}
