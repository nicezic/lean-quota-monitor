import { AcquisitionPathsError } from './acquisition.ts';
import { type CustomProviderConfig, formatCustomStatus } from './custom-provider.ts';
import { isProviderError } from './provider-error.ts';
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
  return {
    ...state,
    error,
    updatedAt: now,
    failures,
    nextDueAt: new Date(now.getTime() + failureDelayMs(failures, baseMs)),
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
