import process from 'node:process';
import { defineSecretProvider } from '../provider-definition.ts';
import { ProviderError } from '../provider-error.ts';
import { type ProviderSnapshot, pickPresentedWindow, type QuotaWindow } from '../types.ts';

interface OllamaBalanceResponse {
  included?: {
    balance_usd?: number;
    allowance_usd?: number;
    period?: { from?: string; until?: string };
    session?: { remaining_percent?: number; resets_at?: string };
    weekly?: { remaining_percent?: number; resets_at?: string };
  };
  purchased?: { balance_usd?: number };
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function parseDate(value: string | undefined): Date | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function creditSnapshot(balanceUsd: number): ProviderSnapshot {
  return {
    kind: 'credit',
    providerId: 'ollamaCloud',
    currency: 'USD',
    totalCredits: balanceUsd,
    usedCredits: 0,
    remainingCredits: balanceUsd,
    formattedRemaining: `$${balanceUsd.toFixed(2)}`,
  };
}

function legacyWindow(
  type: QuotaWindow['type'],
  limit: { remaining_percent?: number; resets_at?: string } | undefined,
): QuotaWindow | undefined {
  const remainingPercent = finiteNumber(limit?.remaining_percent);
  if (remainingPercent === undefined || remainingPercent < 0 || remainingPercent > 100) {
    return undefined;
  }
  return {
    type,
    usedPercent: 100 - remainingPercent,
    remainingPercent,
    resetAt: parseDate(limit?.resets_at),
  };
}

export function parseOllamaCloudBalance(body: OllamaBalanceResponse): ProviderSnapshot {
  const included = body.included;
  const balanceUsd = finiteNumber(included?.balance_usd);
  const allowanceUsd = finiteNumber(included?.allowance_usd);
  const purchasedUsd = finiteNumber(body.purchased?.balance_usd);

  const windows: QuotaWindow[] = [];
  // A depleted included balance (0 or less) with purchased credit shows the
  // purchased balance instead of a 0% warning window.
  const depletedWithPurchased =
    balanceUsd !== undefined && balanceUsd <= 0 && purchasedUsd !== undefined && purchasedUsd > 0;
  if (
    !depletedWithPurchased &&
    balanceUsd !== undefined &&
    allowanceUsd !== undefined &&
    allowanceUsd > 0
  ) {
    const remainingPercent = Math.min(100, Math.max(0, (balanceUsd / allowanceUsd) * 100));
    windows.push({
      type: '1month',
      usedPercent: 100 - remainingPercent,
      remainingPercent,
      resetAt: parseDate(included?.period?.until),
    });
  }

  // Legacy plans: the session limit is the 5-hour coding session window.
  for (const window of [
    legacyWindow('5hour', included?.session),
    legacyWindow('1week', included?.weekly),
  ]) {
    if (window) windows.push(window);
  }

  if (windows.length > 0) {
    return {
      kind: 'quota',
      providerId: 'ollamaCloud',
      presentedWindow: pickPresentedWindow(windows, '1month'),
      windows,
    };
  }

  if (purchasedUsd !== undefined && purchasedUsd >= 0) {
    return creditSnapshot(purchasedUsd);
  }

  throw new ProviderError('SCHEMA_CHANGED', 'Invalid Ollama Cloud balance response');
}

export async function fetchOllamaCloudBalance(rawKey: string): Promise<ProviderSnapshot> {
  const key = rawKey.trim() || process.env.OLLAMA_API_KEY?.trim() || '';
  if (!key) throw new ProviderError('KEY_MISSING', 'Ollama Cloud API Key required');

  const response = await fetch('https://ollama.com/api/balance', {
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${key}`,
      'User-Agent': 'lean-quota-monitor',
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return parseOllamaCloudBalance((await response.json()) as OllamaBalanceResponse);
}

export const ollamaCloudProvider = defineSecretProvider({
  id: 'ollamaCloud',
  statusBarName: 'OLC',
  providerName: 'Ollama Cloud',
  secret: {
    storageKey: 'leanQuotaMonitor.ollamaCloud.apiKey',
    pathId: 'ollama-cloud-balance-api',
    title: 'Ollama Cloud API Key',
    setup: 'Set or replace the API Key from this Troubleshoot method.',
    inputPrompt:
      'Required by the Ollama Cloud balance API. Stored securely in VS Code SecretStorage.',
    inputPlaceholder: 'Paste Ollama Cloud API Key',
    actionLabel: 'Set / Replace API Key',
    menuDescription: 'VS Code SecretStorage · required for balance',
    acquire: fetchOllamaCloudBalance,
  },
});
