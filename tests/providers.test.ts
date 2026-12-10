import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { ProviderError, parseRetryAfterMs } from '../src/provider-error.ts';
import { fetchAnthropicQuota, parseClaudeQuota } from '../src/providers/anthropic.ts';
import { parseCopilotQuota } from '../src/providers/copilot.ts';
import { parseDeepSeekBalance } from '../src/providers/deepseek.ts';
import {
  encodeLengthDelimited,
  encodeVarint,
  extractDevinApiKey,
  parseDevinQuota,
  parseDevinUserStatus,
} from '../src/providers/devin.ts';
import { parseAgyQuota } from '../src/providers/gemini.ts';
import { fetchKimiGlobalQuota, fetchKimiQuota, parseKimiQuota } from '../src/providers/kimi.ts';
import { parseMiniMaxChinaQuota, parseMiniMaxQuota } from '../src/providers/minimax.ts';
import { parseOllamaCloudBalance } from '../src/providers/ollama.ts';
import { parseCodexAppServerRateLimits, parseCodexDirectQuota } from '../src/providers/openai.ts';
import { parseOpenCodeGoUsage } from '../src/providers/opencode.ts';
import { parseOpenRouterCredits } from '../src/providers/openrouter.ts';
import { parseQwenCodingPlanQuota, parseQwenTokenPlanQuota } from '../src/providers/qwen.ts';
import { parseVercelCredits } from '../src/providers/vercel.ts';
import { parseZaiQuota } from '../src/providers/zai.ts';

test('Gemini parses bucket ids from agy command_result', () => {
  const line = JSON.stringify({
    event: 'command_result',
    command: {
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', remaining_fraction: 0.8, reset_time: '2026-08-22T00:00:00Z' },
              { id: 'gemini-5h', remaining_fraction: 0.9, reset_time: '2026-08-18T12:00:00Z' },
            ],
          },
        ],
      },
    },
  });
  assert.deepEqual(
    parseAgyQuota(line).map((x) => [x.type, x.remainingPercent]),
    [
      ['1week', 80],
      ['5hour', 90],
    ],
  );
});

test('MiniMax parses model remains and rejects empty quota', () => {
  const snapshot = parseMiniMaxQuota({
    base_resp: { status_code: 0 },
    model_remains: [
      { current_interval_remaining_percent: 82, current_weekly_remaining_percent: 71 },
      { current_interval_remaining_percent: 76, current_weekly_remaining_percent: 90 },
    ],
  });
  assert.deepEqual(
    snapshot.windows.map((x) => [x.type, x.remainingPercent]),
    [
      ['1week', 71],
      ['5hour', 76],
    ],
  );

  assert.throws(
    () => parseMiniMaxQuota({ base_resp: { status_code: 0 }, model_remains: [{}] }),
    (e) => (e as { code?: string }).code === 'SCHEMA_CHANGED',
  );
});

test('MiniMax CN reads used counts against the total and offsets resets from now', () => {
  const before = Date.now();
  const snapshot = parseMiniMaxChinaQuota({
    base_resp: { status_code: 0, status_msg: 'success' },
    model_remains: [
      {
        model_name: 'MiniMax-M*',
        current_interval_total_count: 1500,
        current_interval_usage_count: 1200,
        remains_time: 3_600_000,
        current_weekly_total_count: 15_000,
        current_weekly_usage_count: 3000,
        weekly_remains_time: 86_400_000,
      },
    ],
  });
  const after = Date.now();
  assert.equal(snapshot.providerId, 'minimaxCn');
  assert.deepEqual(
    snapshot.windows.map((x) => [x.type, x.remainingPercent, x.usedPercent]),
    [
      ['1week', 80, 20],
      ['5hour', 20, 80],
    ],
  );
  const fiveHour = snapshot.windows.find((x) => x.type === '5hour');
  assert.ok(fiveHour?.resetAt);
  assert.ok(fiveHour.resetAt.getTime() >= before + 3_600_000);
  assert.ok(fiveHour.resetAt.getTime() <= after + 3_600_000);
});

test('MiniMax CN reads percent-only rows on the general bucket', () => {
  const snapshot = parseMiniMaxChinaQuota({
    base_resp: { status_code: 0 },
    model_remains: [
      {
        model_name: 'general',
        remains_time: 3_600_000,
        weekly_remains_time: 86_400_000,
        current_interval_remaining_percent: 86,
        current_weekly_remaining_percent: 90,
      },
    ],
  });
  assert.deepEqual(
    snapshot.windows.map((x) => [x.type, x.remainingPercent]),
    [
      ['1week', 90],
      ['5hour', 86],
    ],
  );
});

test('MiniMax CN ignores percent beside zero counts on per-model rows', () => {
  assert.throws(
    () =>
      parseMiniMaxChinaQuota({
        base_resp: { status_code: 0 },
        model_remains: [
          {
            model_name: 'MiniMax-M*',
            remains_time: 3_600_000,
            current_interval_total_count: 0,
            current_interval_usage_count: 0,
            current_interval_remaining_percent: 70,
          },
        ],
      }),
    (e) => (e as { code?: string }).code === 'SCHEMA_CHANGED',
  );
});

test('MiniMax CN prefers the wildcard row and ignores non-coding models', () => {
  const snapshot = parseMiniMaxChinaQuota({
    base_resp: { status_code: 0 },
    model_remains: [
      {
        model_name: 'MiniMax-M2.7',
        remains_time: 3_600_000,
        current_interval_total_count: 100,
        current_interval_usage_count: 2,
      },
      {
        model_name: 'video',
        remains_time: 3_600_000,
        current_interval_total_count: 100,
        current_interval_usage_count: 99,
      },
      {
        model_name: 'MiniMax-M*',
        remains_time: 3_600_000,
        current_interval_total_count: 100,
        current_interval_usage_count: 90,
      },
    ],
  });
  assert.deepEqual(
    snapshot.windows.map((x) => [x.type, x.remainingPercent]),
    [['5hour', 10]],
  );
});

test('MiniMax CN rejects API errors and responses with no coding quota', () => {
  assert.throws(
    () =>
      parseMiniMaxChinaQuota({
        base_resp: { status_code: 2049, status_msg: 'Invalid API key' },
        model_remains: [],
      }),
    /Invalid API key/,
  );
  assert.throws(
    () =>
      parseMiniMaxChinaQuota({
        base_resp: { status_code: 0 },
        model_remains: [
          {
            model_name: 'video',
            remains_time: 3_600_000,
            current_interval_total_count: 100,
            current_interval_usage_count: 1,
          },
        ],
      }),
    (e) => (e as { code?: string }).code === 'SCHEMA_CHANGED',
  );
});

test('Kimi parses weekly and 5h quota and rejects invalid windows', () => {
  const snapshot = parseKimiQuota({
    usage: { limit: '2048', used: '214', remaining: '1834', resetTime: '2026-08-25T00:00:00Z' },
    limits: [
      {
        window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' },
        detail: { limit: '200', used: '139', remaining: '61', resetTime: '2026-08-19T09:00:00Z' },
      },
    ],
  });

  assert.deepEqual(
    snapshot.windows.map((x) => [x.type, Math.round(x.remainingPercent)]),
    [
      ['1week', 90],
      ['5hour', 31],
    ],
  );

  assert.throws(
    () => parseKimiQuota({ usage: { limit: '0', used: '0' }, limits: [] }),
    (e) => (e as { code?: string }).code === 'SCHEMA_CHANGED',
  );
});

test('Kimi CN parses the opencode usage reply including monthly ratio windows', () => {
  const snapshot = parseKimiQuota({
    usage: { limit: '100', used: '45', remaining: '55', resetTime: '2026-10-16T15:36:21.718434Z' },
    limits: [
      {
        window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' },
        detail: { limit: '100', used: '22', remaining: '78', resetTime: '2026-10-10T16:36:21Z' },
      },
    ],
    usages: {
      limit_5h: { used_ratio: 0.22, reset_time: '2026-10-10T16:36:21Z' },
      limit_month_total: { used_ratio: 0.15, reset_time: '2026-11-01T00:00:00Z' },
      limit_month_code: { used_ratio: 0.05, reset_time: '2026-11-01T00:00:00Z' },
    },
  });
  assert.equal(snapshot.providerId, 'kimi');
  assert.deepEqual(
    snapshot.windows.map((x) => [x.type, x.remainingPercent]),
    [
      ['1month', 85],
      ['1week', 55],
      ['5hour', 78],
    ],
  );
});

test('Kimi global parses the same reply shape and accepts a data wrapper', () => {
  const reply = {
    usage: { limit: '100', used: '45', remaining: '55', resetTime: '2026-10-16T15:36:21.718434Z' },
    limits: [
      {
        window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' },
        detail: { limit: '100', used: '22', remaining: '78', resetTime: '2026-10-10T16:36:21Z' },
      },
    ],
    usages: {
      limit_month_total: { used_ratio: 0.15, reset_time: '2026-11-01T00:00:00Z' },
    },
  };
  for (const body of [reply, { data: reply }]) {
    const snapshot = parseKimiQuota(body, 'kimiGlobal');
    assert.equal(snapshot.providerId, 'kimiGlobal');
    assert.deepEqual(
      snapshot.windows.map((x) => [x.type, x.remainingPercent]),
      [
        ['1month', 85],
        ['1week', 55],
        ['5hour', 78],
      ],
    );
  }
});

test('Kimi presented window is 1month when present and falls back to 1week', () => {
  const withMonthly = parseKimiQuota({
    usage: { limit: '100', used: '45' },
    usages: { limit_month_total: { used_ratio: 0.15 } },
  });
  assert.equal(withMonthly.presentedWindow, '1month');

  const withoutMonthly = parseKimiQuota({
    usage: { limit: '100', used: '45' },
    limits: [
      {
        window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' },
        detail: { limit: '100', used: '22' },
      },
    ],
  });
  assert.equal(withoutMonthly.presentedWindow, '1week');
});

test('Kimi limits map duration and time unit to window types', () => {
  const cases: Array<[{ duration: number; timeUnit: string }, string]> = [
    [{ duration: 300, timeUnit: 'TIME_UNIT_MINUTE' }, '5hour'],
    [{ duration: 5, timeUnit: 'TIME_UNIT_HOUR' }, '5hour'],
    [{ duration: 18000, timeUnit: 'TIME_UNIT_SECOND' }, '5hour'],
    [{ duration: 30, timeUnit: 'TIME_UNIT_DAY' }, '1month'],
    [{ duration: 1, timeUnit: 'TIME_UNIT_DAY' }, '1day'],
    [{ duration: 7, timeUnit: 'TIME_UNIT_DAY' }, '1week'],
  ];
  for (const [window, type] of cases) {
    const snapshot = parseKimiQuota({
      limits: [{ window, detail: { limit: 100, used: 22 } }],
    });
    assert.deepEqual(
      snapshot.windows.map((x) => [x.type, x.remainingPercent]),
      [[type, 78]],
    );
  }
});

test('Kimi limit_month_code limit entry does not shadow the monthly total ratio', () => {
  const snapshot = parseKimiQuota({
    usage: { limit: '100', used: '45' },
    limits: [
      {
        key: 'limit_month_code',
        window: { duration: 30, timeUnit: 'TIME_UNIT_DAY' },
        detail: { limit: '100', used: '95' },
      },
    ],
    usages: {
      limit_month_total: { used_ratio: 0.15 },
    },
  });
  assert.deepEqual(
    snapshot.windows.map((x) => [x.type, x.remainingPercent]),
    [
      ['1month', 85],
      ['1week', 55],
    ],
  );
});

test('Kimi CN and global fetchers call their regional usages endpoints', async () => {
  const prevFetch = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = ((url: string | URL | Request) => {
    urls.push(String(url));
    return Promise.resolve(Response.json({ usage: { limit: 100, used: 1 } }));
  }) as typeof fetch;
  try {
    const cn = await fetchKimiQuota('cn-key');
    const global = await fetchKimiGlobalQuota('global-key');
    assert.equal(cn.providerId, 'kimi');
    assert.equal(global.providerId, 'kimiGlobal');
    assert.deepEqual(urls, [
      'https://api.kimi.com/coding/v1/usages',
      'https://api.kimi.ai/coding/v1/usages',
    ]);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('Codex parses app-server and direct quotas, rejecting non-positive duration', () => {
  const appServer = parseCodexAppServerRateLimits({
    rateLimitsByLimitId: {
      codex: {
        limitId: 'codex',
        primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: 1_787_000_000 },
        secondary: { usedPercent: 35, windowDurationMins: 10_080, resetsAt: 1_787_500_000 },
      },
    },
  });
  assert.deepEqual(
    appServer.windows.map((x) => [x.type, x.remainingPercent]),
    [
      ['1week', 65],
      ['5hour', 80],
    ],
  );

  const direct = parseCodexDirectQuota({
    rate_limit: { primary_window: { used_percent: 10, limit_window_seconds: 604_800 } },
  });
  assert.deepEqual(
    direct.windows.map((x) => [x.type, x.remainingPercent]),
    [['1week', 90]],
  );

  assert.throws(
    () => parseCodexDirectQuota({ rate_limit: { primary_window: { used_percent: 25 } } }),
    (e) => (e as { code?: string }).code === 'SCHEMA_CHANGED',
  );
});

test('Z.AI parses token windows by type and duration, rejecting invalid shapes', () => {
  const snapshot = parseZaiQuota({
    data: {
      limits: [
        { type: 'TIME_LIMIT', unit: 5, number: 1, percentage: 12.3, nextResetTime: 1788000000000 },
        {
          type: 'TOKENS_LIMIT',
          unit: 6,
          number: 1,
          percentage: '52',
          nextResetTime: '1787500000000',
        },
        {
          type: 'TOKENS_LIMIT',
          unit: 3,
          number: 5,
          percentage: 40.5,
          nextResetTime: 1787000000000,
        },
      ],
    },
  });

  assert.deepEqual(
    snapshot.windows.map((x) => [x.type, x.remainingPercent]),
    [
      ['1week', 48],
      ['5hour', 59.5],
    ],
  );
  assert.equal(snapshot.windows[0].resetAt?.toISOString(), new Date(1787500000000).toISOString());

  assert.throws(
    () => parseZaiQuota({ data: { limits: [{ type: 'POINTS_LIMIT', percentage: 10 }] } }),
    (e) => (e as { code?: string }).code === 'SCHEMA_CHANGED',
  );
});

test('OpenRouter parses remaining credits and rejects invalid numeric fields', () => {
  const snapshot = parseOpenRouterCredits({
    data: { total_credits: 100.5, total_usage: 25.75 },
  });
  assert.equal(snapshot.kind, 'credit');
  assert.equal(snapshot.remainingCredits, 74.75);
  assert.equal(snapshot.totalCredits, 100.5);
  assert.equal(snapshot.usedCredits, 25.75);

  assert.throws(
    () => parseOpenRouterCredits({ data: {} }),
    (e) => (e as { code?: string }).code === 'SCHEMA_CHANGED',
  );
});

test('Vercel AI Gateway parses credit balance and rejects invalid amounts', () => {
  const snapshot = parseVercelCredits({ balance: '95.50', total_used: '4.50' });
  assert.equal(snapshot.kind, 'credit');
  assert.equal(snapshot.providerId, 'vercel');
  assert.equal(snapshot.remainingCredits, 95.5);
  assert.equal(snapshot.usedCredits, 4.5);
  assert.equal(snapshot.formattedRemaining, '$95.50');
  assert.equal(snapshot.totalCredits, undefined);

  assert.equal(parseVercelCredits({ balance: '0', total_used: '5' }).formattedRemaining, '$0.00');
  assert.throws(
    () => parseVercelCredits({ balance: '', total_used: '5' }),
    (e) => (e as { code?: string }).code === 'SCHEMA_CHANGED',
  );
});

test('OpenCode Go parses rolling/weekly/monthly windows and rejects invalid responses', () => {
  const snapshot = parseOpenCodeGoUsage({
    usage: {
      rolling: { percent: 25, resetsAt: '2026-08-24T12:00:00.000Z' },
      weekly: { percent: 52.5, resetsAt: '2026-08-28T00:00:00.000Z' },
      monthly: { percent: 100, resetsAt: '2026-09-01T00:00:00.000Z' },
    },
  });

  assert.equal(snapshot.kind, 'quota');
  assert.deepEqual(
    snapshot.windows.map((x) => [x.type, x.usedPercent, x.remainingPercent]),
    [
      ['1month', 100, 0],
      ['1week', 52.5, 47.5],
      ['5hour', 25, 75],
    ],
  );

  assert.throws(
    () => parseOpenCodeGoUsage({ usage: { rolling: {} } }),
    (e) => (e as { code?: string }).code === 'SCHEMA_CHANGED',
  );
});

test('Claude parses OAuth 5-hour and 7-day usage windows', () => {
  const snapshot = parseClaudeQuota({
    five_hour: { utilization: 23, resets_at: '2026-08-18T15:00:00Z' },
    seven_day: { utilization: 41, resets_at: '2026-08-24T00:00:00Z' },
  });
  assert.deepEqual(
    snapshot.windows.map((x) => [x.type, x.remainingPercent]),
    [
      ['1week', 59],
      ['5hour', 77],
    ],
  );
  assert.equal(snapshot.windows[0].resetAt?.toISOString(), '2026-08-24T00:00:00.000Z');
});

test('DeepSeek parses CNY and USD balances with currency formatting and rejects empty balance', () => {
  const cny = parseDeepSeekBalance({
    is_available: true,
    balance_infos: [
      {
        currency: 'CNY',
        total_balance: '110.00',
        granted_balance: '10.00',
        topped_up_balance: '100.00',
      },
    ],
  });
  assert.equal(cny.kind, 'credit');
  assert.equal(cny.providerId, 'deepseek');
  assert.equal(cny.currency, 'CNY');
  assert.equal(cny.remainingCredits, 110);
  assert.equal(cny.formattedRemaining, '¥110.00');

  const usd = parseDeepSeekBalance({
    is_available: true,
    balance_infos: [{ currency: 'USD', total_balance: '15.50' }],
  });
  assert.equal(usd.currency, 'USD');
  assert.equal(usd.remainingCredits, 15.5);
  assert.equal(usd.formattedRemaining, '$15.50');

  assert.throws(
    () => parseDeepSeekBalance({ is_available: true, balance_infos: [] }),
    (e) => (e as { code?: string }).code === 'SCHEMA_CHANGED',
  );
});

test('Ollama Cloud parses credit-plan monthly quota from included balance', () => {
  const snapshot = parseOllamaCloudBalance({
    included: {
      balance_usd: 72.5,
      allowance_usd: 100,
      period: { from: '2026-09-15T09:30:00Z', until: '2026-10-15T09:30:00Z' },
    },
    purchased: { balance_usd: 25 },
  });
  assert.equal(snapshot.kind, 'quota');
  assert.equal(snapshot.providerId, 'ollamaCloud');
  if (snapshot.kind !== 'quota') return;
  assert.equal(snapshot.presentedWindow, '1month');
  assert.equal(snapshot.windows.length, 1);
  assert.equal(snapshot.windows[0].type, '1month');
  assert.equal(snapshot.windows[0].remainingPercent, 72.5);
  assert.equal(snapshot.windows[0].usedPercent, 27.5);
  assert.equal(snapshot.windows[0].resetAt?.toISOString(), '2026-10-15T09:30:00.000Z');
});

test('Ollama Cloud clamps credit-plan remaining percent and falls back to purchased credit', () => {
  const clamped = parseOllamaCloudBalance({
    included: { balance_usd: 150, allowance_usd: 100 },
    purchased: { balance_usd: 25 },
  });
  assert.equal(clamped.kind, 'quota');
  if (clamped.kind === 'quota') assert.equal(clamped.windows[0].remainingPercent, 100);

  const purchased = parseOllamaCloudBalance({
    included: { balance_usd: 0, allowance_usd: 0 },
    purchased: { balance_usd: 25 },
  });
  assert.equal(purchased.kind, 'credit');
  assert.equal(purchased.providerId, 'ollamaCloud');
  assert.equal(purchased.remainingCredits, 25);
  assert.equal(purchased.formattedRemaining, '$25.00');

  const zeroAllowance = parseOllamaCloudBalance({
    included: {
      balance_usd: 0,
      allowance_usd: 0,
      period: { from: '2026-09-15T09:30:00Z', until: '2026-10-15T09:30:00Z' },
    },
    purchased: { balance_usd: 25 },
  });
  assert.equal(zeroAllowance.kind, 'credit');
});

test('Ollama Cloud depleted included balance: purchased credit wins, else 0% warning', () => {
  const withPurchased = parseOllamaCloudBalance({
    included: { balance_usd: -5, allowance_usd: 100 },
    purchased: { balance_usd: 25 },
  });
  assert.equal(withPurchased.kind, 'credit');
  assert.equal(withPurchased.remainingCredits, 25);
  assert.equal(withPurchased.formattedRemaining, '$25.00');

  const withoutPurchased = parseOllamaCloudBalance({
    included: { balance_usd: -5, allowance_usd: 100 },
  });
  assert.equal(withoutPurchased.kind, 'quota');
  if (withoutPurchased.kind !== 'quota') return;
  assert.equal(withoutPurchased.windows[0].type, '1month');
  assert.equal(withoutPurchased.windows[0].remainingPercent, 0);
  assert.equal(withoutPurchased.windows[0].usedPercent, 100);
});

test('Ollama Cloud keeps monthly and legacy windows together when both arrive', () => {
  const snapshot = parseOllamaCloudBalance({
    included: {
      balance_usd: 50,
      allowance_usd: 100,
      session: { remaining_percent: 75 },
      weekly: { remaining_percent: 40 },
    },
    purchased: { balance_usd: 25 },
  });
  assert.equal(snapshot.kind, 'quota');
  if (snapshot.kind !== 'quota') return;
  assert.equal(snapshot.presentedWindow, '1month');
  assert.deepEqual(
    snapshot.windows.map((x) => [x.type, x.remainingPercent]),
    [
      ['1month', 50],
      ['1week', 40],
      ['5hour', 75],
    ],
  );
});

test('Ollama Cloud parses legacy session and weekly quota windows', () => {
  const snapshot = parseOllamaCloudBalance({
    included: {
      session: { remaining_percent: 75, resets_at: '2026-10-01T07:00:00Z' },
      weekly: { remaining_percent: 40, resets_at: '2026-10-05T00:00:00Z' },
    },
    purchased: { balance_usd: 25 },
  });
  assert.equal(snapshot.kind, 'quota');
  if (snapshot.kind !== 'quota') return;
  assert.equal(snapshot.presentedWindow, '1week');
  assert.deepEqual(
    snapshot.windows.map((x) => [x.type, x.remainingPercent]),
    [
      ['1week', 40],
      ['5hour', 75],
    ],
  );
  const session = snapshot.windows.find((x) => x.type === '5hour');
  assert.equal(session?.resetAt?.toISOString(), '2026-10-01T07:00:00.000Z');
});

test('Ollama Cloud accepts a session-only legacy response', () => {
  const snapshot = parseOllamaCloudBalance({
    included: {
      session: { remaining_percent: 75, resets_at: '2026-10-01T07:00:00Z' },
    },
  });
  assert.equal(snapshot.kind, 'quota');
  if (snapshot.kind !== 'quota') return;
  assert.equal(snapshot.presentedWindow, '5hour');
  assert.deepEqual(
    snapshot.windows.map((x) => [x.type, x.remainingPercent]),
    [['5hour', 75]],
  );
});

test('Ollama Cloud rejects responses with no usable included or purchased balance', () => {
  for (const body of [
    {},
    { included: { weekly: { remaining_percent: 150 } } },
    { included: { weekly: { remaining_percent: -1 } }, purchased: { balance_usd: -5 } },
    { purchased: { balance_usd: '25' as unknown as number } },
  ]) {
    assert.throws(
      () => parseOllamaCloudBalance(body),
      (e) => (e as { code?: string }).code === 'SCHEMA_CHANGED',
    );
  }
});

test('Devin parses protobuf status into daily/weekly windows and extracts apiKey', () => {
  const planStatusParts: number[] = [
    ...encodeVarint(14 * 8),
    ...encodeVarint(100),
    ...encodeVarint(15 * 8),
    ...encodeVarint(98),
    ...encodeVarint(17 * 8),
    ...encodeVarint(1789286400),
    ...encodeVarint(18 * 8),
    ...encodeVarint(1789286400),
  ];
  const planStatus = new Uint8Array(planStatusParts);
  const userStatus = encodeLengthDelimited(13, planStatus);
  const responseMsg = encodeLengthDelimited(1, userStatus);

  const raw = parseDevinUserStatus(responseMsg);
  const snapshot = parseDevinQuota(raw);

  assert.equal(snapshot.providerId, 'devin');
  assert.equal(snapshot.presentedWindow, '1week');
  assert.deepEqual(
    snapshot.windows.map((x) => [x.type, x.usedPercent, x.remainingPercent]),
    [
      ['1week', 2, 98],
      ['1day', 0, 100],
    ],
  );

  assert.throws(
    () => parseDevinQuota({}),
    (e) => (e as { code?: string }).code === 'SCHEMA_CHANGED',
  );

  assert.equal(
    extractDevinApiKey('devin_api_url = "https://api.devin.ai"\nwindsurf_api_key = "tok-123"\n'),
    'tok-123',
  );
});

test('Copilot parses premium interactions and rejects free tier with PLAN_REQUIRED', () => {
  const snapshot = parseCopilotQuota({
    copilot_plan: 'individual',
    quota_reset_date: '2026-10-01',
    quota_snapshots: {
      premium_interactions: {
        entitlement: 200,
        remaining: 191,
        percent_remaining: 95.5,
        has_quota: true,
      },
    },
  });

  assert.equal(snapshot.providerId, 'copilot');
  assert.equal(snapshot.presentedWindow, '1month');
  assert.equal(snapshot.windows.length, 1);
  assert.equal(snapshot.windows[0].type, '1month');
  assert.equal(snapshot.windows[0].remainingPercent, 95.5);
  assert.equal(snapshot.windows[0].usedPercent, 4.5);
  assert.equal(snapshot.windows[0].resetAt?.toISOString(), new Date('2026-10-01').toISOString());

  assert.throws(
    () =>
      parseCopilotQuota({
        copilot_plan: 'individual',
        quota_snapshots: {
          premium_interactions: { entitlement: 0, remaining: 0, has_quota: false },
        },
      }),
    (e) => (e as { code?: string }).code === 'PLAN_REQUIRED',
  );
});

test('Alibaba Token Plan parses the measured monthly response and rejects missing quota data', () => {
  // Live-verified `bl usage token-plan --output json` response (international console, 2026-11-12).
  const snapshot = parseQwenTokenPlanQuota({
    per1MonthPercentage: 0.0016239421280377778,
    per1MonthResetTime: 1797091200000,
    hasQuotaData: true,
  });

  assert.equal(snapshot.providerId, 'qwen');
  assert.equal(snapshot.presentedWindow, '1month');
  assert.deepEqual(
    snapshot.windows.map((x) => [x.type, x.usedPercent, x.remainingPercent]),
    [['1month', 0.16239421280377778, 99.83760578719622]],
  );
  assert.equal(snapshot.windows[0].resetAt?.toISOString(), new Date(1797091200000).toISOString());

  // hasQuotaData=false is a defined no-data contract (also covers "may be unlimited").
  assert.throws(
    () => parseQwenTokenPlanQuota({ hasQuotaData: false }),
    (e) => (e as { code?: string }).code === 'SCHEMA_CHANGED',
  );
});

test('Alibaba Coding Plan parses CLI fixture windows and flags missing subscription', () => {
  // Upstream bailian-cli fixture (coding-plan-usage.test.ts); not live-verified yet.
  const snapshot = parseQwenCodingPlanQuota({
    instanceType: 'pro',
    per5Hour: { usedQuota: 38, totalQuota: 100, percentage: 0.38, resetTime: 1786000000000 },
    perWeek: { usedQuota: 500, totalQuota: 1000, percentage: 0.5, resetTime: 1786100000000 },
    perBillMonth: { usedQuota: 950, totalQuota: 1000, percentage: 0.95, resetTime: 1786200000000 },
  });

  assert.equal(snapshot.providerId, 'qwenCoding');
  assert.equal(snapshot.presentedWindow, '1month');
  assert.deepEqual(
    snapshot.windows.map((x) => [x.type, x.usedPercent, x.remainingPercent]),
    [
      ['1month', 95, 5],
      ['1week', 50, 50],
      ['5hour', 38, 62],
    ],
  );
  assert.equal(snapshot.windows[0].resetAt?.toISOString(), new Date(1786200000000).toISOString());

  // CLI contract: {} means no VALID Coding Plan instance (live-verified).
  assert.throws(
    () => parseQwenCodingPlanQuota({}),
    (e) => (e as { code?: string }).code === 'PLAN_REQUIRED',
  );

  // Defined contract: an instance without valid quota counters fails closed.
  assert.throws(
    () =>
      parseQwenCodingPlanQuota({
        instanceType: 'pro',
        per5Hour: {},
        perWeek: {},
        perBillMonth: {},
      }),
    (e) => (e as { code?: string }).code === 'SCHEMA_CHANGED',
  );
});

test('parseRetryAfterMs accepts seconds and HTTP dates, rejects junk, caps at one hour', () => {
  const now = Date.parse('2026-12-10T00:00:00Z');
  assert.equal(parseRetryAfterMs('600', now), 600_000);
  assert.equal(parseRetryAfterMs('0', now), undefined);
  assert.equal(parseRetryAfterMs('-5', now), undefined);
  assert.equal(parseRetryAfterMs('garbage', now), undefined);
  assert.equal(parseRetryAfterMs(null, now), undefined);
  assert.equal(parseRetryAfterMs('7200', now), 3_600_000);
  const parsed = parseRetryAfterMs(new Date(now + 120_000).toUTCString(), now);
  assert.ok(parsed !== undefined && parsed > 119_000 && parsed <= 120_000);
  assert.equal(parseRetryAfterMs(new Date(now - 1000).toUTCString(), now), undefined);
});

test('Anthropic HTTP 429 carries Retry-After into a RATE_LIMITED error', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lean-anthropic-429-'));
  const prevDir = process.env.CLAUDE_CONFIG_DIR;
  const prevFetch = globalThis.fetch;
  try {
    fs.writeFileSync(
      path.join(dir, '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'test-token' } }),
    );
    process.env.CLAUDE_CONFIG_DIR = dir;
    let retryAfter: string | undefined = '600';
    globalThis.fetch = (async () =>
      new Response('Too Many Requests', {
        status: 429,
        headers: retryAfter ? { 'Retry-After': retryAfter } : {},
      })) as typeof fetch;
    try {
      await assert.rejects(fetchAnthropicQuota(), (error) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.code, 'RATE_LIMITED');
        assert.equal(error.message, 'HTTP 429');
        assert.equal(error.retryAfterMs, 600_000);
        return true;
      });
      retryAfter = undefined;
      await assert.rejects(fetchAnthropicQuota(), (error) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.retryAfterMs, undefined);
        return true;
      });
    } finally {
      globalThis.fetch = prevFetch;
    }
  } finally {
    if (prevDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
