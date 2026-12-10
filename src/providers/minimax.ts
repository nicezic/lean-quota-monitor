import { defineSecretProvider } from '../provider-definition.ts';
import { ProviderError } from '../provider-error.ts';
import { pickPresentedWindow, type QuotaSnapshot, type QuotaWindow } from '../types.ts';

interface MiniMaxModel {
  current_interval_remaining_percent?: number;
  current_weekly_remaining_percent?: number;
  end_time?: number;
  weekly_end_time?: number;
}

interface MiniMaxResponse {
  model_remains?: MiniMaxModel[];
  base_resp?: { status_code?: number; status_msg?: string };
}

function aggregate(models: MiniMaxModel[], kind: 'interval' | 'weekly'): QuotaWindow | undefined {
  const remainingKey =
    kind === 'interval' ? 'current_interval_remaining_percent' : 'current_weekly_remaining_percent';
  const endKey = kind === 'interval' ? 'end_time' : 'weekly_end_time';
  let selectedRemaining: number | undefined;
  let selectedEndTime: number | undefined;
  let selectedUsed = -1;

  for (const model of models) {
    const remaining = model[remainingKey];
    if (
      typeof remaining !== 'number' ||
      !Number.isFinite(remaining) ||
      remaining < 0 ||
      remaining > 100
    ) {
      continue;
    }
    const used = 100 - remaining;
    if (used > selectedUsed) {
      selectedRemaining = remaining;
      const rawEndTime = model[endKey];
      selectedEndTime =
        typeof rawEndTime === 'number' && Number.isFinite(rawEndTime) && rawEndTime > 0
          ? rawEndTime
          : undefined;
      selectedUsed = used;
    }
  }

  if (selectedRemaining === undefined) return undefined;
  return {
    type: kind === 'interval' ? '5hour' : '1week',
    usedPercent: 100 - selectedRemaining,
    remainingPercent: selectedRemaining,
    resetAt: selectedEndTime !== undefined ? new Date(selectedEndTime) : undefined,
  };
}

export function parseMiniMaxQuota(body: MiniMaxResponse): QuotaSnapshot {
  if (body.base_resp?.status_code && body.base_resp.status_code !== 0) {
    throw new Error(body.base_resp.status_msg || `API ${body.base_resp.status_code}`);
  }
  const models = body.model_remains ?? [];
  const windows = [aggregate(models, 'interval'), aggregate(models, 'weekly')].filter(
    (value): value is QuotaWindow => Boolean(value),
  );
  if (windows.length === 0) {
    throw new ProviderError('SCHEMA_CHANGED', 'No MiniMax model quota');
  }
  const presentedWindow = pickPresentedWindow(windows, '1week');
  return {
    kind: 'quota',
    providerId: 'minimax',
    presentedWindow,
    windows,
  };
}

export async function fetchMiniMaxQuota(apiKey: string): Promise<QuotaSnapshot> {
  const key = apiKey.trim();
  if (!key) throw new ProviderError('KEY_MISSING', 'MiniMax Token Plan API Key required');

  const response = await fetch('https://www.minimax.io/v1/token_plan/remains', {
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${key}`,
      'User-Agent': 'lean-quota-monitor',
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return parseMiniMaxQuota((await response.json()) as MiniMaxResponse);
}

export const miniMaxProvider = defineSecretProvider({
  id: 'minimax',
  statusBarName: 'M4',
  providerName: 'MiniMax',
  secret: {
    storageKey: 'leanQuotaMonitor.minimax.apiKey',
    pathId: 'minimax-token-plan-api',
    title: 'MiniMax Token Plan API Key',
    setup: 'Set or replace the API Key from this Troubleshoot method.',
    inputPrompt: 'Stored securely in VS Code SecretStorage.',
    inputPlaceholder: 'Paste MiniMax Token Plan API Key',
    actionLabel: 'Set / Replace API Key',
    menuDescription: 'VS Code SecretStorage',
    acquire: fetchMiniMaxQuota,
  },
});

// --- MiniMax CN (China Token Plan) ---
// Separate CN key and endpoint. Unlike the international plan above, CN counts
// report what was used (not what remains) and resets are ms offsets from now.

interface MiniMaxCnModel {
  model_name?: string;
  current_interval_total_count?: number;
  current_interval_usage_count?: number;
  remains_time?: number;
  current_weekly_total_count?: number;
  current_weekly_usage_count?: number;
  weekly_remains_time?: number;
  current_interval_remaining_percent?: number;
  current_weekly_remaining_percent?: number;
}

interface MiniMaxCnResponse {
  model_remains?: MiniMaxCnModel[];
  base_resp?: { status_code?: number; status_msg?: string };
}

type MiniMaxCnWindowSpec = {
  type: QuotaWindow['type'];
  totalKey: 'current_interval_total_count' | 'current_weekly_total_count';
  usedKey: 'current_interval_usage_count' | 'current_weekly_usage_count';
  resetKey: 'remains_time' | 'weekly_remains_time';
  percentKey: 'current_interval_remaining_percent' | 'current_weekly_remaining_percent';
};

const MINIMAX_CN_WINDOW_SPECS: readonly MiniMaxCnWindowSpec[] = [
  {
    type: '5hour',
    totalKey: 'current_interval_total_count',
    usedKey: 'current_interval_usage_count',
    resetKey: 'remains_time',
    percentKey: 'current_interval_remaining_percent',
  },
  {
    type: '1week',
    totalKey: 'current_weekly_total_count',
    usedKey: 'current_weekly_usage_count',
    resetKey: 'weekly_remains_time',
    percentKey: 'current_weekly_remaining_percent',
  },
];

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function normalizedCnModelName(model: MiniMaxCnModel): string {
  return (model.model_name ?? '').trim().toLowerCase();
}

function isMiniMaxCnCodingModel(model: MiniMaxCnModel): boolean {
  const name = normalizedCnModelName(model);
  return name.startsWith('minimax-m') || name === 'general';
}

function isValidMiniMaxCnModel(model: MiniMaxCnModel): boolean {
  if (finiteNumber(model.remains_time) === undefined) return false;
  const hasCounts =
    finiteNumber(model.current_interval_total_count) !== undefined &&
    finiteNumber(model.current_interval_usage_count) !== undefined;
  return hasCounts || finiteNumber(model.current_interval_remaining_percent) !== undefined;
}

function miniMaxCnWindow(
  model: MiniMaxCnModel,
  spec: MiniMaxCnWindowSpec,
): QuotaWindow | undefined {
  const resetOffsetMs = finiteNumber(model[spec.resetKey]);
  if (resetOffsetMs === undefined) return undefined;
  const resetAt = new Date(Date.now() + Math.max(0, resetOffsetMs));

  const total = finiteNumber(model[spec.totalKey]);
  const usedCount = finiteNumber(model[spec.usedKey]);
  if (total !== undefined && total > 0 && usedCount !== undefined) {
    const remaining = total - Math.max(0, usedCount);
    const remainingPercent = Math.min(100, Math.max(0, Math.round((remaining / total) * 100)));
    return {
      type: spec.type,
      usedPercent: 100 - remainingPercent,
      remainingPercent,
      resetAt,
    };
  }

  // Percent-only rows exist on the general bucket; CN counts never fall back
  // to a percent on per-model rows.
  const percent = finiteNumber(model[spec.percentKey]);
  if (
    normalizedCnModelName(model) === 'general' &&
    percent !== undefined &&
    percent >= 0 &&
    percent <= 100
  ) {
    return { type: spec.type, usedPercent: 100 - percent, remainingPercent: percent, resetAt };
  }
  return undefined;
}

function miniMaxCnWindows(model: MiniMaxCnModel): QuotaWindow[] {
  return MINIMAX_CN_WINDOW_SPECS.flatMap((spec) => {
    const window = miniMaxCnWindow(model, spec);
    return window ? [window] : [];
  });
}

function selectCanonicalMiniMaxCnModel(models: MiniMaxCnModel[]): MiniMaxCnModel | undefined {
  const codingModels = models.filter(
    (model) => isValidMiniMaxCnModel(model) && isMiniMaxCnCodingModel(model),
  );
  const wildcard = codingModels.find((model) => normalizedCnModelName(model) === 'minimax-m*');
  if (wildcard && miniMaxCnWindows(wildcard).length > 0) return wildcard;

  const worstRemaining = (model: MiniMaxCnModel) =>
    Math.min(...miniMaxCnWindows(model).map((window) => window.remainingPercent), Infinity);
  return [...codingModels]
    .filter((model) => miniMaxCnWindows(model).length > 0)
    .sort((left, right) => {
      const diff = worstRemaining(left) - worstRemaining(right);
      if (diff !== 0) return diff;
      return normalizedCnModelName(left).localeCompare(normalizedCnModelName(right));
    })[0];
}

export function parseMiniMaxChinaQuota(body: MiniMaxCnResponse): QuotaSnapshot {
  if (body.base_resp?.status_code && body.base_resp.status_code !== 0) {
    throw new Error(body.base_resp.status_msg || `API ${body.base_resp.status_code}`);
  }
  const canonical = selectCanonicalMiniMaxCnModel(body.model_remains ?? []);
  const windows = canonical ? miniMaxCnWindows(canonical) : [];
  if (windows.length === 0) {
    throw new ProviderError('SCHEMA_CHANGED', 'No MiniMax CN model quota');
  }
  const presentedWindow = pickPresentedWindow(windows, '1week');
  return {
    kind: 'quota',
    providerId: 'minimaxCn',
    presentedWindow,
    windows,
  };
}

export async function fetchMiniMaxChinaQuota(rawKey: string): Promise<QuotaSnapshot> {
  const key = rawKey.trim();
  if (!key) throw new ProviderError('KEY_MISSING', 'MiniMax CN Token Plan API Key required');

  const response = await fetch('https://api.minimaxi.com/v1/token_plan/remains', {
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${key}`,
      'User-Agent': 'lean-quota-monitor',
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return parseMiniMaxChinaQuota((await response.json()) as MiniMaxCnResponse);
}

export const miniMaxCnProvider = defineSecretProvider({
  id: 'minimaxCn',
  statusBarName: 'M4CN',
  providerName: 'MiniMax CN',
  secret: {
    storageKey: 'leanQuotaMonitor.minimaxCn.apiKey',
    pathId: 'minimax-cn-token-plan-api',
    title: 'MiniMax CN Token Plan API Key',
    setup: 'Set or replace the API Key from this Troubleshoot method.',
    inputPrompt: 'Stored securely in VS Code SecretStorage.',
    inputPlaceholder: 'Paste MiniMax CN Token Plan API Key',
    actionLabel: 'Set / Replace API Key',
    menuDescription: 'VS Code SecretStorage',
    acquire: fetchMiniMaxChinaQuota,
  },
});
