import { AcquisitionPathsError } from './acquisition.ts';
import { type CustomProviderConfig, formatCustomStatus } from './custom-provider.ts';
import { isProviderError, ProviderError, type ProviderErrorCode } from './provider-error.ts';
import { failureDelayMs } from './refresh-coordinator.ts';
import {
  type ProviderSnapshot,
  pickPresentedWindow,
  type QuotaSnapshot,
  type QuotaWindow,
  WINDOW_PRIORITY,
  WINDOW_TYPES,
  type WindowType,
} from './types.ts';

export interface ProviderState {
  snapshot?: ProviderSnapshot;
  error?: unknown;
  updatedAt?: Date;
  acquiredVia?: string;
  /** When the retained snapshot last refreshed successfully. */
  lastOkAt?: Date;
  failures?: number;
  nextDueAt?: Date;
}

export interface CustomProviderState {
  output?: string;
  error?: unknown;
  updatedAt?: Date;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function displayError(error: unknown): string {
  if (error instanceof AcquisitionPathsError && error.failures.length === 1) {
    return displayError(error.failures[0].error);
  }
  if (isProviderError(error)) return error.message;
  if (typeof error === 'object' && error !== null && 'code' in error) {
    if ((error as { code?: unknown }).code === 'ENOENT') return 'Not Found';
  }
  const message = errorMessage(error);
  if (/\bnot found\b/i.test(message) || /no such file or directory/i.test(message)) {
    return 'Not Found';
  }
  return message;
}

export function providerErrorSummary(error: unknown): string {
  if (error instanceof AcquisitionPathsError && error.failures.length > 1) {
    const pathIds = error.failures.map(({ pathId }) => pathId).join(', ');
    return `${error.failures.length} setup methods[ ${pathIds} ] failed`;
  }
  return displayError(error);
}

function shortPercent(value: number): string {
  return `${Math.round(value)}%`;
}

function presentedWindow(
  snapshot: QuotaSnapshot,
  primaryWindow?: WindowType,
  warningThreshold: number | null = 20,
): QuotaWindow | undefined {
  const primary =
    primaryWindow && snapshot.windows.some((window) => window.type === primaryWindow)
      ? primaryWindow
      : snapshot.presentedWindow;
  const type = pickPresentedWindow(snapshot.windows, primary, warningThreshold);
  return snapshot.windows.find((window) => window.type === type) ?? snapshot.windows[0];
}

function resetRemaining(resetAt: Date | undefined, nowMs = Date.now()): string {
  if (!resetAt || Number.isNaN(resetAt.getTime())) return '';
  const remainingMs = resetAt.getTime() - nowMs;
  if (remainingMs <= 0) return 'now';

  const hours = Math.floor(remainingMs / 3_600_000);
  if (hours >= 24) return `${Math.floor(hours / 24)}d`;
  if (hours >= 1) return `${hours}h`;
  return `${Math.max(1, Math.ceil(remainingMs / 60_000))}m`;
}

export function providerHasCurrentData(state: ProviderState): boolean {
  return Boolean(state.snapshot) && !state.error;
}

/** A successful refresh replaces the state and clears any failure backoff. */
export function recordProviderSuccess(
  snapshot: ProviderSnapshot,
  acquiredVia: string | undefined,
): ProviderState {
  const updatedAt = snapshot.observedAt ?? new Date();
  return { snapshot, acquiredVia, updatedAt, lastOkAt: updatedAt };
}

/** Every structured provider error carried by a failure, including acquisition-wrapped paths. */
function* providerErrorsOf(error: unknown): Generator<ProviderError> {
  if (isProviderError(error)) {
    yield error;
  } else if (error instanceof AcquisitionPathsError) {
    for (const { error: pathError } of error.failures) {
      if (isProviderError(pathError)) yield pathError;
    }
  }
}

/** Retry-After waits carried by a failure, including paths wrapped by acquisition. */
function retryAfterMsOf(error: unknown): number | undefined {
  let longest: number | undefined;
  for (const providerError of providerErrorsOf(error)) {
    if (providerError.retryAfterMs !== undefined) {
      longest =
        longest === undefined
          ? providerError.retryAfterMs
          : Math.max(longest, providerError.retryAfterMs);
    }
  }
  return longest;
}

/** The first structured provider error carried by a failure, if any. */
export function providerErrorOf(error: unknown): ProviderError | undefined {
  for (const providerError of providerErrorsOf(error)) return providerError;
  return undefined;
}

/**
 * A failed refresh keeps the last successful snapshot (every reader checks
 * `error` first) and schedules the next automatic attempt after a backoff.
 */
export function recordProviderFailure(
  state: ProviderState,
  error: unknown,
  now: Date,
  baseMs: number,
): ProviderState {
  const failures = (state.failures ?? 0) + 1;
  const backoffMs = failureDelayMs(failures, baseMs);
  const retryAfterMs = retryAfterMsOf(error);
  const delayMs = retryAfterMs !== undefined ? Math.max(backoffMs, retryAfterMs) : backoffMs;
  return {
    ...state,
    error,
    updatedAt: now,
    failures,
    nextDueAt: new Date(now.getTime() + delayMs),
  };
}

/** The retained snapshot shown as last-known in Troubleshoot, never as current data. */
export function lastSuccessSummary(
  state: ProviderState,
  primaryWindow?: WindowType,
  warningThreshold?: number | null,
): string | undefined {
  if (!state.snapshot || !state.lastOkAt) return undefined;
  const value = providerStatusText(
    '',
    { snapshot: state.snapshot },
    primaryWindow,
    warningThreshold,
  ).trim();
  if (!value || value === '--') return undefined;
  return `last success ${formatDateTime(state.lastOkAt)} · ${value}`;
}

/** Cross-window Claude attempt state shared through globalState (JSON-safe values only). */
export interface ClaudeSharedResult {
  at: number;
  /** When the writing window started this attempt; recency is compared by starts, not finishes. */
  startedAt?: number;
  ok: boolean;
  snapshot?: string;
  /** When the shared snapshot last refreshed successfully. */
  snapshotAt?: number;
  errorMessage?: string;
  errorCode?: ProviderErrorCode;
  acquiredVia?: string;
  failures: number;
}

export interface ClaudeSharedState {
  attemptAt: number;
  nextDueAt?: number;
  result?: ClaudeSharedResult;
}

export type ClaudeShareDecision =
  | { action: 'fetch' }
  | { action: 'skip' }
  | { action: 'adopt'; snapshot?: ProviderSnapshot };

export function serializeClaudeSnapshot(snapshot: ProviderSnapshot): string {
  return JSON.stringify(snapshot);
}

export function deserializeClaudeSnapshot(json: string | undefined): ProviderSnapshot | undefined {
  if (!json) return undefined;
  try {
    const raw = JSON.parse(json) as ProviderSnapshot;
    if (!raw || typeof raw !== 'object') return undefined;
    if (raw.kind !== 'quota' && raw.kind !== 'credit') return undefined;
    const observedAt = raw.observedAt ? new Date(raw.observedAt as unknown as string) : undefined;
    if (observedAt && Number.isNaN(observedAt.getTime())) return undefined;
    if (raw.kind === 'quota') {
      if (!Array.isArray(raw.windows)) return undefined;
      // Keep only windows this version can render; an unknown type from a
      // mixed-version window must never reach the presentation lookups.
      const windows = raw.windows
        .filter((window) => {
          if (!window || typeof window !== 'object') return false;
          const candidate = window as {
            type?: unknown;
            usedPercent?: unknown;
            remainingPercent?: unknown;
          };
          return (
            typeof candidate.type === 'string' &&
            Object.hasOwn(WINDOW_TYPES, candidate.type) &&
            Number.isFinite(candidate.usedPercent) &&
            Number.isFinite(candidate.remainingPercent)
          );
        })
        .map((window) => ({
          ...window,
          resetAt: window.resetAt ? new Date(window.resetAt as unknown as string) : undefined,
        }));
      if (windows.length === 0) return undefined;
      return { ...raw, observedAt, windows };
    }
    if (typeof (raw as { formattedRemaining?: unknown }).formattedRemaining !== 'string') {
      return undefined;
    }
    return { ...raw, observedAt };
  } catch {
    return undefined;
  }
}

/**
 * Whether this window may fetch, must wait, or should adopt the shared result.
 * Fetching is allowed only once both the shared attempt is at least baseMs old
 * and its backoff deadline (nextDueAt) has passed.
 */
export function decideClaudeShare(
  shared: ClaudeSharedState | undefined,
  nowMs: number,
  baseMs: number,
  myResultAtMs: number | undefined,
): ClaudeShareDecision {
  if (!shared || !Number.isFinite(shared.attemptAt)) return { action: 'fetch' };
  const nextDueAt =
    shared.nextDueAt !== undefined && Number.isFinite(shared.nextDueAt) ? shared.nextDueAt : 0;
  const allowedAt = Math.max(shared.attemptAt + baseMs, nextDueAt);
  if (nowMs >= allowedAt) return { action: 'fetch' };
  const result = shared.result;
  if (result && (myResultAtMs === undefined || result.at > myResultAtMs)) {
    return { action: 'adopt', snapshot: deserializeClaudeSnapshot(result.snapshot) };
  }
  return { action: 'skip' };
}

/**
 * Whether a stored result should displace this window's own result: only when
 * its attempt started after ours. A slow earlier attempt finishing late must
 * not overwrite a later attempt's result, and legacy values without
 * startedAt never displace.
 */
export function shouldAdoptSharedResult(
  current: ClaudeSharedState | undefined,
  shareAttemptAt: number | undefined,
): boolean {
  const startedAt = current?.result?.startedAt;
  return startedAt !== undefined && shareAttemptAt !== undefined && startedAt > shareAttemptAt;
}

/**
 * Whether a newer shared result should become this window's current state
 * ('apply'), be held only as the fallback base for a failed fetch ('hold'),
 * or be ignored ('none'). A shared success is held when this window is about
 * to fetch, so a stale value never poses as current while waiting; a shared
 * failure is an error state either way and applies immediately.
 */
export type ClaudeSeedDisposition = 'apply' | 'hold' | 'none';

export function claudeSeedDisposition(
  shared: ClaudeSharedState | undefined,
  willFetch: boolean,
  myResultAtMs: number | undefined,
): ClaudeSeedDisposition {
  const result = shared?.result;
  if (!result || (myResultAtMs !== undefined && result.at <= myResultAtMs)) return 'none';
  if (result.ok && willFetch) return 'hold';
  return 'apply';
}

/** Applies a shared result this window has not seen yet; failure keeps the last snapshot. */
export function applyClaudeSharedResult(
  state: ProviderState,
  shared: ClaudeSharedState,
  snapshot: ProviderSnapshot | undefined,
): ProviderState {
  const result = shared.result;
  if (!result) return state;
  if (result.ok) {
    if (!snapshot) return state;
    const applied = recordProviderSuccess(snapshot, result.acquiredVia);
    if (result.snapshotAt === undefined) return applied;
    const at = new Date(result.snapshotAt);
    return { ...applied, updatedAt: at, lastOkAt: at };
  }
  return {
    ...state,
    snapshot: snapshot ?? state.snapshot,
    error: result.errorCode
      ? new ProviderError(result.errorCode, result.errorMessage ?? 'Refresh failed')
      : new Error(result.errorMessage ?? 'Refresh failed'),
    updatedAt: new Date(result.at),
    lastOkAt:
      result.snapshotAt !== undefined
        ? new Date(result.snapshotAt)
        : (snapshot?.observedAt ?? state.lastOkAt),
    failures: result.failures,
    nextDueAt:
      shared.nextDueAt !== undefined && Number.isFinite(shared.nextDueAt)
        ? new Date(shared.nextDueAt)
        : undefined,
  };
}

export function customHasCurrentData(state: CustomProviderState): boolean {
  return Boolean(state.output) && !state.error;
}

export function providerStatusText(
  statusBarName: string,
  state: ProviderState,
  primaryWindow?: WindowType,
  warningThreshold: number | null = 20,
  nowMs = Date.now(),
): string {
  if (typeof warningThreshold === 'number' && warningThreshold > 100) {
    nowMs = warningThreshold;
    warningThreshold = 20;
  }

  if (state.error) return `${statusBarName} --`;
  if (!state.snapshot) return `${statusBarName} …`;

  if (state.snapshot.kind === 'credit') {
    return `${statusBarName} ${state.snapshot.formattedRemaining}`;
  }

  const window = presentedWindow(state.snapshot, primaryWindow, warningThreshold);
  if (!window) return `${statusBarName} --`;

  const reset = resetRemaining(window.resetAt, nowMs);
  const short = WINDOW_TYPES[window.type].short;
  const isWarning = warningThreshold !== null && window.remainingPercent <= warningThreshold;
  const warningPrefix = isWarning ? '⚠️ ' : '';
  return `${warningPrefix}${statusBarName} ${shortPercent(window.remainingPercent)} ${short}${reset ? ` ${reset}` : ''}`;
}

export function customStatusText(config: CustomProviderConfig, state: CustomProviderState): string {
  if (state.error) {
    const message = displayError(state.error);
    return formatCustomStatus(config.statusBarName, message === 'Not Found' ? message : '--');
  }
  if (!state.output) return formatCustomStatus(config.statusBarName, '…');
  return formatCustomStatus(config.statusBarName, state.output);
}

export function formatDateTime(value: Date | undefined): string {
  if (!value || Number.isNaN(value.getTime())) return '--';
  const pad = (part: number) => String(part).padStart(2, '0');
  return `${pad(value.getMonth() + 1)}/${pad(value.getDate())} ${pad(value.getHours())}:${pad(value.getMinutes())}`;
}

function updatedAgo(updatedAt: Date | undefined, nowMs = Date.now()): string {
  if (!updatedAt || Number.isNaN(updatedAt.getTime())) return 'not yet';
  const seconds = Math.max(0, Math.floor((nowMs - updatedAt.getTime()) / 1000));
  if (seconds < 60) return `${seconds}s ago`;

  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s ago`;

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m ago`;

  const days = Math.floor(hours / 24);
  return `${days}d ${hours % 24}h ago`;
}

function progressBar(remainingPercent: number): string {
  const width = 20;
  const clamped = Math.max(0, Math.min(100, remainingPercent));
  const filled = Math.round((clamped / 100) * width);
  return `${'█'.repeat(filled)}${'░'.repeat(width - filled)}`;
}

function quickProgressBar(remainingPercent: number): string {
  const width = 10;
  const clamped = Math.max(0, Math.min(100, remainingPercent));
  const filled = Math.floor((clamped / 100) * width);
  return `${'█'.repeat(filled)}${'░'.repeat(width - filled)}`;
}

export const CREDIT_BADGE = '░░░░░░ credit ░░░░░░';
export const CUSTOM_BADGE = '░░░░░░ custom ░░░░░░';

export function quickProviderPrefix(
  state: ProviderState,
  primaryWindow?: WindowType,
  warningThreshold: number | null = 20,
): string | undefined {
  if (state.error || !state.snapshot) return undefined;
  if (state.snapshot.kind === 'credit') return '[credit]';
  const window = presentedWindow(state.snapshot, primaryWindow, warningThreshold);
  return window ? quickProgressBar(window.remainingPercent) : undefined;
}

export function quickProviderDescription(
  state: ProviderState,
  warningThreshold: number | null = 20,
  nowMs = Date.now(),
): string {
  if (state.error) return providerErrorSummary(state.error);
  if (!state.snapshot) return 'Loading…';
  if (state.snapshot.kind === 'credit') {
    return `Remaining ${state.snapshot.formattedRemaining}`;
  }
  const windows = [...state.snapshot.windows].sort(
    (a, b) => WINDOW_PRIORITY[b.type] - WINDOW_PRIORITY[a.type],
  );
  if (windows.length === 0) return '--';

  return windows
    .map((window) => {
      const reset = resetRemaining(window.resetAt, nowMs);
      const isWarning = warningThreshold !== null && window.remainingPercent <= warningThreshold;
      const warningPrefix = isWarning ? '⚠️ ' : '';
      const short = WINDOW_TYPES[window.type].short;
      return `${warningPrefix}${short} ${shortPercent(window.remainingPercent)}${reset ? ` ${reset}` : ''}`;
    })
    .join(' | ');
}

function resetDuration(resetAt: Date | undefined, nowMs = Date.now()): string {
  if (!resetAt || Number.isNaN(resetAt.getTime())) return '';
  const remainingMs = resetAt.getTime() - nowMs;
  if (remainingMs <= 0) return 'now';
  const remainingMinutes = Math.ceil(remainingMs / 60_000);
  const days = Math.floor(remainingMinutes / 1_440);
  const hours = Math.floor((remainingMinutes % 1_440) / 60);
  const minutes = remainingMinutes % 60;
  if (days > 0) {
    return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  }
  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  return `${minutes}m`;
}

export function providerDetail(
  providerName: string,
  statusBarName: string,
  state: ProviderState,
  primaryWindow?: WindowType,
  warningThreshold: number | null = 20,
  nowMs = Date.now(),
): { block: string; updated: string } {
  if (typeof warningThreshold === 'number' && warningThreshold > 100) {
    nowMs = warningThreshold;
    warningThreshold = 20;
  }

  if (state.error) {
    const message = displayError(state.error);
    return {
      block:
        message === 'Not Found'
          ? `${providerName.padEnd(7)}Not Found`
          : `${providerName.padEnd(7)}--\n${'Error'.padEnd(7)}${message}`,
      updated: '',
    };
  }

  if (!state.snapshot) {
    return { block: `${providerName.padEnd(7)}Loading…`, updated: '' };
  }

  if (state.snapshot.kind === 'credit') {
    return {
      block: `\`${CREDIT_BADGE}\`  **${providerName}** \`${statusBarName}\` **${state.snapshot.formattedRemaining}**`,
      updated: updatedAgo(state.updatedAt, nowMs),
    };
  }

  const window = presentedWindow(state.snapshot, primaryWindow, warningThreshold);
  if (!window) {
    return { block: `${providerName.padEnd(7)}--`, updated: updatedAgo(state.updatedAt, nowMs) };
  }

  const percent = shortPercent(window.remainingPercent);
  const reset = formatDateTime(window.resetAt);
  const duration = resetDuration(window.resetAt, nowMs);
  const resetPart = reset !== '--' && duration ? `  at ${reset} (**${duration} left**)` : '';

  const lines = [
    `\`${progressBar(window.remainingPercent)}\`  **${providerName}** \`${statusBarName}\` [${window.type}] **${percent}**${resetPart}`,
  ];

  const otherWindows = state.snapshot.windows.filter((w) => w !== window);
  if (otherWindows.length > 0) {
    const otherSummary = otherWindows
      .map((w) => {
        const d = resetDuration(w.resetAt, nowMs);
        return `[${w.type}] ${shortPercent(w.remainingPercent)}${d ? ` (${d} left)` : ''}`;
      })
      .join(' · ');
    lines.push(otherSummary);
  }

  return {
    block: lines.join('\n'),
    updated: updatedAgo(state.updatedAt, nowMs),
  };
}

export function customDetail(
  name: string,
  state: CustomProviderState,
  nowMs = Date.now(),
  statusBarName?: string,
): { block: string; updated: string } {
  const error = state.error ? displayError(state.error) : undefined;
  const value = error === 'Not Found' ? error : state.error ? '--' : (state.output ?? 'Loading…');
  const labelPart = statusBarName ? ` \`${statusBarName}\`` : '';
  const lines = [`\`${CUSTOM_BADGE}\`  **${name}**${labelPart} **${value}**`];
  if (state.error && error !== 'Not Found') {
    lines.push(`Error: ${error}`);
  }
  return { block: lines.join('\n'), updated: updatedAgo(state.updatedAt, nowMs) };
}
