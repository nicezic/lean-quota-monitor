import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { BuiltInProviderDefinition } from '../provider-definition.ts';
import { hasErrorCode, ProviderError } from '../provider-error.ts';
import {
  pickPresentedWindow,
  type QuotaSnapshot,
  type QuotaWindow,
  type WindowType,
} from '../types.ts';

const execFileAsync = promisify(execFile);

// The Bailian CLI owns the console credential and the region: `bl auth login --oauth`
// saves the console site (CN / international), and usage commands follow it.
async function blUsageJson(
  command: 'token-plan' | 'coding-plan',
): Promise<Record<string, unknown>> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync('bl', ['usage', command, '--output', 'json'], {
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
    }));
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) {
      throw new ProviderError('CLI_NOT_FOUND', 'Bailian CLI (bl) not found in PATH');
    }
    const exitCode = (error as { code?: unknown }).code;
    if (exitCode === 3) {
      // Exit code 3 covers both "no console token" and a token the server has expired.
      throw new ProviderError('AUTH_REQUIRED', 'Bailian CLI console session missing or expired');
    }
    throw new Error(
      typeof exitCode === 'number' ? `bl usage exited with code ${exitCode}` : 'bl usage failed',
    );
  }
  let body: unknown;
  try {
    body = JSON.parse(stdout);
  } catch {
    throw new ProviderError('SCHEMA_CHANGED', 'Unexpected bl usage JSON output');
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new ProviderError('SCHEMA_CHANGED', 'Unexpected bl usage JSON output');
  }
  return body as Record<string, unknown>;
}

// Both plans report usage as a 0..1 ratio plus an epoch-millisecond reset time.
// Out-of-range ratios invalidate the window (fail closed); no clamping is applied.
function quotaWindow(type: WindowType, ratio: unknown, reset: unknown): QuotaWindow | undefined {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio < 0 || ratio > 1) {
    return undefined;
  }
  const usedPercent = ratio * 100;
  const resetAt = typeof reset === 'number' && Number.isFinite(reset) ? new Date(reset) : undefined;
  return {
    type,
    usedPercent,
    remainingPercent: 100 - usedPercent,
    resetAt: resetAt && Number.isFinite(resetAt.getTime()) ? resetAt : undefined,
  };
}

const TOKEN_PLAN_WINDOWS: readonly (readonly [string, WindowType])[] = [
  ['per5Hour', '5hour'],
  ['per1Day', '1day'],
  ['per1Week', '1week'],
  ['per1Month', '1month'],
];

export function parseQwenTokenPlanQuota(body: Record<string, unknown>): QuotaSnapshot {
  const windows: QuotaWindow[] = [];
  for (const [prefix, type] of TOKEN_PLAN_WINDOWS) {
    const window = quotaWindow(type, body[`${prefix}Percentage`], body[`${prefix}ResetTime`]);
    if (window) windows.push(window);
  }
  // hasQuotaData=false also covers "may be unlimited" responses, so it is not a
  // subscription signal; no valid window fails closed like the other quota providers.
  if (windows.length === 0) {
    throw new ProviderError('SCHEMA_CHANGED', 'No supported Alibaba Token Plan quota windows');
  }
  const presentedWindow = pickPresentedWindow(windows, '1month');
  return { kind: 'quota', providerId: 'qwen', presentedWindow, windows };
}

const CODING_PLAN_WINDOWS: readonly (readonly [string, WindowType])[] = [
  ['per5Hour', '5hour'],
  ['perWeek', '1week'],
  ['perBillMonth', '1month'],
];

export function parseQwenCodingPlanQuota(body: Record<string, unknown>): QuotaSnapshot {
  // CLI contract: an empty object means no VALID Coding Plan instance was found.
  if (Object.keys(body).length === 0) {
    throw new ProviderError('PLAN_REQUIRED', 'No active Alibaba Coding Plan subscription');
  }
  const windows: QuotaWindow[] = [];
  for (const [key, type] of CODING_PLAN_WINDOWS) {
    const source = body[key];
    if (typeof source !== 'object' || source === null) continue;
    const { percentage, resetTime } = source as { percentage?: unknown; resetTime?: unknown };
    const window = quotaWindow(type, percentage, resetTime);
    if (window) windows.push(window);
  }
  if (windows.length === 0) {
    throw new ProviderError('SCHEMA_CHANGED', 'No supported Alibaba Coding Plan quota windows');
  }
  const presentedWindow = pickPresentedWindow(windows, '1month');
  return { kind: 'quota', providerId: 'qwenCoding', presentedWindow, windows };
}

export async function fetchQwenTokenPlanQuota(): Promise<QuotaSnapshot> {
  return parseQwenTokenPlanQuota(await blUsageJson('token-plan'));
}

export async function fetchQwenCodingPlanQuota(): Promise<QuotaSnapshot> {
  return parseQwenCodingPlanQuota(await blUsageJson('coding-plan'));
}

// The CLI resolves the console site from the flag, else the saved config, else CN, so Re-login
// passes no site; the toast covers a first international login (verified in bailian-cli 2.20.0).
const BAILIAN_LOGIN = 'bl auth login --oauth';

const BAILIAN_OAUTH_SETUP = [
  'Install or update Bailian CLI (bl 2.16.0+ for --oauth).',
  'Then log in with OAuth (renews automatically; also covers OpenAPI management commands):',
  '  CN (China mainland, bailian.console.aliyun.com): bl auth login --oauth --console-site domestic',
  '  international (modelstudio.console.alibabacloud.com): bl auth login --oauth --console-site international',
  'Pick the site of the console you signed up for. Check the result with bl auth status. If bl reports an unknown option, run bl update. Headless hosts add --no-browser and paste the callback URL.',
].join('\n');

export const qwenProvider: BuiltInProviderDefinition = {
  id: 'qwen',
  statusBarName: 'QWEN',
  providerName: 'Alibaba Token Plan',
  snapshotPlan() {
    return {
      kind: 'available',
      paths: [
        {
          id: 'qwen-token-plan-cli',
          acquire: fetchQwenTokenPlanQuota,
          troubleshoot: {
            title: 'Bailian CLI (bl)',
            setup: BAILIAN_OAUTH_SETUP,
            lookup: { kind: 'executable', command: 'bl' },
            login: BAILIAN_LOGIN,
          },
        },
      ],
    };
  },
};

export const qwenCodingProvider: BuiltInProviderDefinition = {
  id: 'qwenCoding',
  statusBarName: 'QWC',
  providerName: 'Alibaba Coding Plan',
  snapshotPlan() {
    return {
      kind: 'available',
      paths: [
        {
          id: 'qwen-coding-plan-cli',
          acquire: fetchQwenCodingPlanQuota,
          troubleshoot: {
            title: 'Bailian CLI (bl)',
            setup: BAILIAN_OAUTH_SETUP,
            lookup: { kind: 'executable', command: 'bl' },
            login: BAILIAN_LOGIN,
          },
        },
      ],
    };
  },
};
