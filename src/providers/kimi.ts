import { defineSecretProvider } from '../provider-definition.ts';
import { ProviderError } from '../provider-error.ts';
import {
  type ProviderId,
  pickPresentedWindow,
  type QuotaSnapshot,
  type QuotaWindow,
  type WindowType,
} from '../types.ts';

interface KimiUsageDetail {
  limit?: string | number;
  used?: string | number;
  remaining?: string | number;
  resetTime?: string;
  reset_at?: string;
  resetAt?: string;
  reset_time?: string;
  reset_in?: number;
  resetIn?: number;
}

interface KimiUsageLimit {
  key?: string;
  window?: {
    duration?: number;
    timeUnit?: string;
  };
  detail?: KimiUsageDetail;
}

interface KimiUsageRatio {
  used_ratio?: number;
  usedRatio?: number;
  reset_time?: string;
  resetTime?: string;
  reset_at?: string;
  resetAt?: string;
  reset_in?: number;
  resetIn?: number;
}

interface KimiUsageResponse {
  data?: {
    usage?: KimiUsageDetail;
    limits?: KimiUsageLimit[];
    usages?: Record<string, KimiUsageRatio>;
  };
  usage?: KimiUsageDetail;
  limits?: KimiUsageLimit[];
  usages?: Record<string, KimiUsageRatio>;
}

function finiteNumeric(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function normalizeUsage(
  detail: KimiUsageDetail | undefined,
  type: WindowType,
): QuotaWindow | undefined {
  if (!detail) return undefined;
  const limit = finiteNumeric(detail.limit);
  const used = finiteNumeric(detail.used);
  const remaining = finiteNumeric(detail.remaining);
  if (limit === undefined || limit <= 0) return undefined;

  const rawUsedPercent =
    used !== undefined
      ? (used / limit) * 100
      : remaining !== undefined
        ? ((limit - remaining) / limit) * 100
        : Number.NaN;
  if (!Number.isFinite(rawUsedPercent)) return undefined;

  const usedPercent = Math.max(0, Math.min(100, rawUsedPercent));

  return {
    type,
    usedPercent,
    remainingPercent: 100 - usedPercent,
    resetAt: parseKimiResetAt(detail),
  };
}

function parseKimiResetAt(detail: KimiUsageDetail | KimiUsageRatio): Date | undefined {
  for (const value of [detail.resetTime, detail.reset_at, detail.resetAt, detail.reset_time]) {
    if (!value) continue;
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) return date;
  }
  const resetIn = finiteNumeric(detail.reset_in ?? detail.resetIn);
  if (resetIn !== undefined && resetIn > 0) {
    return new Date(Date.now() + Math.round(resetIn * 1000));
  }
  return undefined;
}

function windowTypeForKimiLimit(window: KimiUsageLimit['window']): WindowType | undefined {
  const duration = finiteNumeric(window?.duration);
  if (duration === undefined || duration <= 0) return undefined;
  const timeUnit = window?.timeUnit ?? '';
  const secondsPerUnit = timeUnit.includes('MINUTE')
    ? 60
    : timeUnit.includes('HOUR')
      ? 3600
      : timeUnit.includes('DAY')
        ? 86400
        : 1;
  switch (duration * secondsPerUnit) {
    case 18_000:
      return '5hour';
    case 86_400:
      return '1day';
    case 604_800:
      return '1week';
    case 2_592_000:
      return '1month';
    default:
      return undefined;
  }
}

export function parseKimiQuota(
  body: KimiUsageResponse,
  providerId: ProviderId = 'kimi',
): QuotaSnapshot {
  const windows: QuotaWindow[] = [];
  const pushUnique = (window: QuotaWindow | undefined) => {
    if (window && !windows.some((existing) => existing.type === window.type)) {
      windows.push(window);
    }
  };

  pushUnique(normalizeUsage(body.data?.usage ?? body.usage, '1week'));
  for (const limit of body.data?.limits ?? body.limits ?? []) {
    // limit_month_code is a breakdown of the monthly total; its entry must not
    // shadow the limit_month_total ratio window below.
    if (limit.key === 'limit_month_code') continue;
    const type = windowTypeForKimiLimit(limit.window);
    if (type) pushUnique(normalizeUsage(limit.detail, type));
  }

  // Ratio pools the limits array does not already report, by window type.
  // limit_month_code is a breakdown of the monthly total, not a separate window.
  const usages = body.data?.usages ?? body.usages;
  const pushRatio = (key: string, type: WindowType) => {
    const ratio = finiteNumeric(usages?.[key]?.used_ratio ?? usages?.[key]?.usedRatio);
    if (ratio === undefined) return;
    const remainingPercent = Math.max(0, Math.min(100, 100 - ratio * 100));
    pushUnique({
      type,
      usedPercent: 100 - remainingPercent,
      remainingPercent,
      resetAt: usages?.[key] ? parseKimiResetAt(usages[key]) : undefined,
    });
  };
  pushRatio('limit_5h', '5hour');
  pushRatio('limit_month_total', '1month');

  if (windows.length === 0) {
    throw new ProviderError('SCHEMA_CHANGED', 'Unsupported Kimi quota response');
  }

  const presentedWindow = pickPresentedWindow(windows, '1month');
  return { kind: 'quota', providerId, presentedWindow, windows };
}

async function fetchKimiUsages(
  rawKey: string,
  baseUrl: string,
  providerId: ProviderId,
  keyLabel: string,
): Promise<QuotaSnapshot> {
  const key = rawKey.trim();
  if (!key) throw new ProviderError('KEY_MISSING', `${keyLabel} required`);

  const response = await fetch(`${baseUrl}/usages`, {
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${key}`,
      'User-Agent': 'lean-quota-monitor',
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return parseKimiQuota((await response.json()) as KimiUsageResponse, providerId);
}

export function fetchKimiQuota(rawKey: string): Promise<QuotaSnapshot> {
  return fetchKimiUsages(
    rawKey,
    'https://api.kimi.com/coding/v1',
    'kimi',
    'Kimi Code (CN) API Key',
  );
}

export function fetchKimiGlobalQuota(rawKey: string): Promise<QuotaSnapshot> {
  return fetchKimiUsages(
    rawKey,
    'https://api.kimi.ai/coding/v1',
    'kimiGlobal',
    'Kimi Code API Key',
  );
}

export const kimiProvider = defineSecretProvider({
  id: 'kimi',
  statusBarName: 'KIMICN',
  providerName: 'Kimi Code (CN)',
  secret: {
    storageKey: 'leanQuotaMonitor.kimi.apiKey',
    pathId: 'kimi-api-key',
    title: 'Kimi Code (CN) API Key',
    setup: 'Set or replace the API Key from this Troubleshoot method.',
    inputPrompt: 'Stored securely in VS Code SecretStorage.',
    inputPlaceholder: 'Paste Kimi Code (CN) API Key',
    actionLabel: 'Set / Replace API Key',
    menuDescription: 'VS Code SecretStorage · Kimi Code (CN) quota',
    acquire: fetchKimiQuota,
  },
});

export const kimiGlobalProvider = defineSecretProvider({
  id: 'kimiGlobal',
  statusBarName: 'KIMI',
  providerName: 'Kimi Code',
  secret: {
    storageKey: 'leanQuotaMonitor.kimiGlobal.apiKey',
    pathId: 'kimi-global-api-key',
    title: 'Kimi Code API Key',
    setup: 'Set or replace the API Key from this Troubleshoot method.',
    inputPrompt: 'Stored securely in VS Code SecretStorage.',
    inputPlaceholder: 'Paste Kimi Code API Key',
    actionLabel: 'Set / Replace API Key',
    menuDescription: 'VS Code SecretStorage · Kimi Code quota',
    acquire: fetchKimiGlobalQuota,
  },
});
