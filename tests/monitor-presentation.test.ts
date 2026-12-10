import assert from 'node:assert/strict';
import test from 'node:test';
import { AcquisitionPathsError } from '../src/acquisition.ts';
import {
  applyClaudeSharedResult,
  type ClaudeSharedState,
  type CustomProviderState,
  claudeSeedDisposition,
  customDetail,
  customHasCurrentData,
  decideClaudeShare,
  deserializeClaudeSnapshot,
  lastSuccessSummary,
  type ProviderState,
  providerDetail,
  providerHasCurrentData,
  providerStatusText,
  quickProviderDescription,
  recordProviderFailure,
  recordProviderSuccess,
  serializeClaudeSnapshot,
  shouldAdoptSharedResult,
} from '../src/monitor-presentation.ts';
import { ProviderError } from '../src/provider-error.ts';
import { pickPresentedWindow, type QuotaSnapshot } from '../src/types.ts';

test('quota presentation formats status text, detail, and respects preemption and thresholds', () => {
  const now = Date.parse('2026-08-19T00:00:00Z');
  const normalState: ProviderState = {
    snapshot: {
      kind: 'quota',
      providerId: 'openai',
      presentedWindow: '1week',
      windows: [
        { type: '5hour', usedPercent: 20, remainingPercent: 80 },
        { type: '1day', usedPercent: 30, remainingPercent: 70 },
        {
          type: '1week',
          usedPercent: 40,
          remainingPercent: 60,
          resetAt: new Date(now + 2 * 60 * 60_000),
        },
      ],
    },
  };

  // Normal status text and detail joining secondary windows with middle dot
  assert.equal(providerStatusText('GPT', normalState, undefined, now), 'GPT 60% 1w 2h');
  const detail = providerDetail('Codex', 'GPT', normalState, undefined, now);
  assert.match(detail.block, /\[1day\] 70% · \[5hour\] 80%/);

  // Empty windows fallback
  assert.equal(
    providerStatusText('GPT', {
      snapshot:
        normalState.snapshot?.kind === 'quota'
          ? { ...normalState.snapshot, windows: [] }
          : undefined,
    }),
    'GPT --',
  );

  // User primary window override (without urgency)
  assert.equal(providerStatusText('GPT', normalState, '5hour', now), 'GPT 80% 5h');

  // Urgent preemption (<= 20%) overrides primary window and adds warning icon
  const urgentState: ProviderState = {
    snapshot: {
      kind: 'quota',
      providerId: 'openai',
      presentedWindow: '1week',
      windows: [
        { type: '5hour', usedPercent: 85, remainingPercent: 15 },
        { type: '1week', usedPercent: 40, remainingPercent: 60 },
      ],
    },
  };
  assert.equal(providerStatusText('GPT', urgentState, '1week'), '⚠️ GPT 15% 5h');

  // Low quota warning thresholds: disabled (null) and custom (10%)
  assert.equal(providerStatusText('GPT', urgentState, '1week', null), 'GPT 60% 1w');
  assert.equal(providerStatusText('GPT', urgentState, '1week', 10), 'GPT 60% 1w');
});

test('quick pick description lists every window from longest to shortest', () => {
  const now = Date.parse('2026-08-19T00:00:00Z');
  const state: ProviderState = {
    snapshot: {
      kind: 'quota',
      providerId: 'opencode',
      presentedWindow: '1month',
      windows: [
        {
          type: '5hour',
          usedPercent: 60,
          remainingPercent: 40,
          resetAt: new Date(now + 2 * 60 * 60_000),
        },
        {
          type: '1month',
          usedPercent: 3,
          remainingPercent: 97,
          resetAt: new Date(now + 30 * 24 * 60 * 60_000),
        },
        {
          type: '1week',
          usedPercent: 20,
          remainingPercent: 80,
          resetAt: new Date(now + 2 * 24 * 60 * 60_000),
        },
      ],
    },
  };

  // All windows, longest first, regardless of the presented window
  assert.equal(quickProviderDescription(state, 20, now), '1m 97% 30d | 1w 80% 2d | 5h 40% 2h');

  // Every window at or below the threshold carries its own warning marker
  assert.equal(quickProviderDescription(state, 45, now), '1m 97% 30d | 1w 80% 2d | ⚠️ 5h 40% 2h');
});

test('pickPresentedWindow resolves selection rules', () => {
  // 1. Primary window selected when all above threshold
  assert.equal(
    pickPresentedWindow(
      [
        { type: '5hour', usedPercent: 50, remainingPercent: 50 },
        { type: '1week', usedPercent: 30, remainingPercent: 70 },
      ],
      '1week',
    ),
    '1week',
  );

  // 2. Preempted by non-primary window at or below 20%
  assert.equal(
    pickPresentedWindow(
      [
        { type: '5hour', usedPercent: 85, remainingPercent: 15 },
        { type: '1week', usedPercent: 40, remainingPercent: 60 },
      ],
      '1week',
    ),
    '5hour',
  );

  // 3. Ties favor shorter duration
  assert.equal(
    pickPresentedWindow(
      [
        { type: '5hour', usedPercent: 90, remainingPercent: 10 },
        { type: '1week', usedPercent: 90, remainingPercent: 10 },
      ],
      '1week',
    ),
    '5hour',
  );

  // 4. Fallback to windows[0] when primary is missing
  assert.equal(
    pickPresentedWindow([{ type: '5hour', usedPercent: 50, remainingPercent: 50 }], '1week'),
    '5hour',
  );
});

test('credit and custom providers format status and detail', () => {
  const creditState: ProviderState = {
    snapshot: {
      kind: 'credit',
      providerId: 'deepseek',
      currency: 'CNY',
      totalCredits: 110,
      usedCredits: 0,
      remainingCredits: 110,
      formattedRemaining: '¥110.00',
    },
  };
  assert.equal(providerStatusText('DS', creditState), 'DS ¥110.00');
  assert.match(
    providerDetail('DeepSeek', 'DS', creditState).block,
    /\*\*DeepSeek\*\* `DS` \*\*¥110\.00\*\*/,
  );

  const customState: CustomProviderState = { output: '42' };
  assert.match(
    customDetail('My Script', customState, Date.now(), 'my').block,
    /\*\*My Script\*\* `my` \*\*42\*\*/,
  );
});

test('errors hide stale provider and custom data', () => {
  const providerState: ProviderState = {
    snapshot: {
      kind: 'credit',
      providerId: 'openrouter',
      currency: 'USD',
      totalCredits: 100,
      usedCredits: 80,
      remainingCredits: 20,
      formattedRemaining: '$20.00',
    },
    error: new Error('request failed'),
  };
  const customState: CustomProviderState = { output: '$20', error: new Error('request failed') };

  assert.equal(providerHasCurrentData(providerState), false);
  assert.equal(providerStatusText('OR', providerState), 'OR --');
  assert.equal(customHasCurrentData(customState), false);
  assert.doesNotMatch(customDetail('Balance', customState).block, /\$20/);
});

test('failure retains the last successful snapshot for Troubleshoot with backoff state', () => {
  const okAt = new Date('2026-08-19T01:00:00Z');
  const snapshot: QuotaSnapshot = {
    kind: 'quota',
    providerId: 'openai',
    observedAt: okAt,
    presentedWindow: '1week',
    windows: [{ type: '1week', usedPercent: 40, remainingPercent: 60 }],
  };
  const success = recordProviderSuccess(snapshot, 'codex-direct-api');
  assert.equal(providerHasCurrentData(success), true);
  assert.equal(success.lastOkAt, okAt);
  assert.equal(success.failures, undefined);

  const failedAt = new Date(okAt.getTime() + 180_000);
  const failed = recordProviderFailure(success, new Error('HTTP 500'), failedAt, 180_000);
  assert.equal(failed.snapshot, snapshot);
  assert.equal(failed.lastOkAt, okAt);
  assert.equal(providerHasCurrentData(failed), false);
  assert.equal(providerStatusText('GPT', failed), 'GPT --');
  assert.equal(failed.failures, 1);
  assert.equal(failed.nextDueAt?.getTime(), failedAt.getTime() + 180_000);
  assert.match(lastSuccessSummary(failed) ?? '', /last success .*60% 1w/);

  const failedAgainAt = new Date(failedAt.getTime() + 180_000);
  const failedAgain = recordProviderFailure(failed, new Error('HTTP 500'), failedAgainAt, 180_000);
  assert.equal(failedAgain.failures, 2);
  assert.equal(failedAgain.nextDueAt?.getTime(), failedAgainAt.getTime() + 180_000);

  const recovered = recordProviderSuccess(snapshot, 'codex-direct-api');
  assert.equal(recovered.error, undefined);
  assert.equal(recovered.failures, undefined);
  assert.equal(recovered.nextDueAt, undefined);
  assert.equal(providerHasCurrentData(recovered), true);
});

test('Retry-After extends the failure deadline beyond the backoff', () => {
  const now = new Date('2026-12-10T00:00:00Z');
  // Errors reach recordProviderFailure wrapped by acquisition, as in refreshBuiltIn.
  const limited = new AcquisitionPathsError([
    {
      pathId: 'claude-oauth-api',
      error: new ProviderError('RATE_LIMITED', 'HTTP 429', undefined, 600_000),
    },
  ]);
  const failed = recordProviderFailure({}, limited, now, 180_000);
  assert.equal(failed.nextDueAt?.getTime(), now.getTime() + 600_000);

  // A shorter Retry-After never shrinks the backoff: third failure waits 240s.
  const small = new AcquisitionPathsError([
    {
      pathId: 'claude-oauth-api',
      error: new ProviderError('RATE_LIMITED', 'HTTP 429', undefined, 60_000),
    },
  ]);
  const third = recordProviderFailure(
    recordProviderFailure(recordProviderFailure({}, small, now, 180_000), small, now, 180_000),
    small,
    now,
    180_000,
  );
  assert.equal(third.failures, 3);
  assert.equal(third.nextDueAt?.getTime(), now.getTime() + 240_000);
});

test('Claude cross-window share decides fetch, adopt, and skip', () => {
  const t0 = Date.parse('2026-12-10T00:00:00Z');
  const snapshot: QuotaSnapshot = {
    kind: 'quota',
    providerId: 'anthropic',
    observedAt: new Date(t0),
    presentedWindow: '1week',
    windows: [
      {
        type: '1week',
        usedPercent: 40,
        remainingPercent: 60,
        resetAt: new Date(t0 + 3600_000),
      },
    ],
  };
  const sharedOk: ClaudeSharedState = {
    attemptAt: t0,
    result: {
      at: t0,
      ok: true,
      snapshot: serializeClaudeSnapshot(snapshot),
      acquiredVia: 'claude-oauth-api',
      failures: 0,
    },
  };

  // Recent attempt by another window: adopt its newer success instead of fetching.
  const adopt = decideClaudeShare(sharedOk, t0 + 60_000, 180_000, undefined);
  assert.equal(adopt.action, 'adopt');
  if (adopt.action === 'adopt') {
    assert.equal(adopt.snapshot?.kind, 'quota');
    assert.ok(adopt.snapshot?.windows[0].resetAt instanceof Date);
    const applied = applyClaudeSharedResult({}, sharedOk, adopt.snapshot);
    assert.equal(providerHasCurrentData(applied), true);
    assert.equal(applied.lastOkAt?.getTime(), t0);
    assert.equal(applied.acquiredVia, 'claude-oauth-api');
  }

  // An old shared success is held back when this window is about to fetch:
  // it must not become the current value before the fetch settles.
  assert.equal(claudeSeedDisposition(sharedOk, true, undefined), 'hold');
  assert.equal(claudeSeedDisposition(sharedOk, false, undefined), 'apply');
  assert.equal(claudeSeedDisposition(sharedOk, true, t0 + 30_000), 'none');

  // My result is newer: skip.
  assert.equal(decideClaudeShare(sharedOk, t0 + 60_000, 180_000, t0 + 30_000).action, 'skip');
  // Attempt is old enough and no backoff deadline: fetch.
  assert.equal(decideClaudeShare(sharedOk, t0 + 180_000, 180_000, undefined).action, 'fetch');
  assert.equal(decideClaudeShare(undefined, t0, 180_000, undefined).action, 'fetch');
  // A malformed shared value must not skip fetching forever.
  assert.equal(
    decideClaudeShare({ attemptAt: Number.NaN }, t0, 180_000, undefined).action,
    'fetch',
  );
  assert.equal(
    decideClaudeShare({ attemptAt: t0, nextDueAt: Number.NaN }, t0 + 180_000, 180_000, undefined)
      .action,
    'fetch',
  );
  assert.equal(deserializeClaudeSnapshot('not json'), undefined);
  assert.equal(deserializeClaudeSnapshot('{"kind":"bogus"}'), undefined);

  // A newer shared failure is adopted as an error state; my snapshot is retained.
  const mine = recordProviderSuccess(
    { ...snapshot, observedAt: new Date(t0 - 600_000) },
    'claude-oauth-api',
  );
  const sharedFail: ClaudeSharedState = {
    attemptAt: t0,
    nextDueAt: t0 + 900_000,
    result: { at: t0, ok: false, errorMessage: 'HTTP 429', failures: 3 },
  };
  const failDecision = decideClaudeShare(sharedFail, t0 + 60_000, 180_000, t0 - 600_000);
  assert.equal(failDecision.action, 'adopt');
  if (failDecision.action === 'adopt') {
    const applied = applyClaudeSharedResult(mine, sharedFail, failDecision.snapshot);
    assert.equal(providerHasCurrentData(applied), false);
    assert.equal(applied.snapshot, mine.snapshot);
    assert.equal((applied.error as Error).message, 'HTTP 429');
    assert.equal(applied.failures, 3);
    assert.equal(applied.nextDueAt?.getTime(), t0 + 900_000);
  }

  // A fresh window adopting a shared failure keeps the last-success attribution and error code.
  const sharedFailWithSnapshot: ClaudeSharedState = {
    attemptAt: t0,
    nextDueAt: t0 + 900_000,
    result: {
      at: t0,
      ok: false,
      errorMessage: 'HTTP 429',
      errorCode: 'RATE_LIMITED',
      snapshot: serializeClaudeSnapshot(snapshot),
      snapshotAt: t0,
      failures: 2,
    },
  };
  const fresh = applyClaudeSharedResult(
    {},
    sharedFailWithSnapshot,
    deserializeClaudeSnapshot(sharedFailWithSnapshot.result?.snapshot),
  );
  assert.equal(providerHasCurrentData(fresh), false);
  assert.match(lastSuccessSummary(fresh) ?? '', /last success .*60% 1w/);
  assert.ok(fresh.error instanceof ProviderError);
  assert.equal((fresh.error as ProviderError).code, 'RATE_LIMITED');
  // A shared failure applies immediately even when this window is about to fetch.
  assert.equal(claudeSeedDisposition(sharedFailWithSnapshot, true, undefined), 'apply');
  assert.equal(claudeSeedDisposition(undefined, true, undefined), 'none');

  // Adopted success timestamps come from snapshotAt, not adoption time.
  const sharedOkTimed: ClaudeSharedState = {
    attemptAt: t0,
    result: {
      at: t0 + 10_000,
      ok: true,
      snapshot: serializeClaudeSnapshot(snapshot),
      snapshotAt: t0 + 5_000,
      failures: 0,
    },
  };
  const timed = applyClaudeSharedResult(
    {},
    sharedOkTimed,
    deserializeClaudeSnapshot(sharedOkTimed.result?.snapshot),
  );
  assert.equal(timed.updatedAt?.getTime(), t0 + 5_000);
  assert.equal(timed.lastOkAt?.getTime(), t0 + 5_000);
});

test('shared result adoption compares attempt starts, not finish times', () => {
  // A slow earlier attempt (started 0, failed at 15s) must not displace my later-started result.
  const slowEarlier: ClaudeSharedState = {
    attemptAt: 0,
    result: { at: 15_000, startedAt: 0, ok: false, failures: 1 },
  };
  assert.equal(shouldAdoptSharedResult(slowEarlier, 1_000), false);

  // A later-started attempt's result is respected.
  const laterStarter: ClaudeSharedState = {
    attemptAt: 5_000,
    result: { at: 6_000, startedAt: 5_000, ok: true, failures: 0 },
  };
  assert.equal(shouldAdoptSharedResult(laterStarter, 1_000), true);

  // Legacy shared values without startedAt never displace mine.
  assert.equal(
    shouldAdoptSharedResult({ attemptAt: 0, result: { at: 9_999, ok: true, failures: 0 } }, 1_000),
    false,
  );
  assert.equal(shouldAdoptSharedResult(undefined, 1_000), false);
  assert.equal(shouldAdoptSharedResult(laterStarter, undefined), false);
});

test('deserializeClaudeSnapshot drops unknown window types and unusable credit snapshots', () => {
  const unknownOnly = JSON.stringify({
    kind: 'quota',
    providerId: 'anthropic',
    windows: [{ type: 'from-a-newer-version', usedPercent: 1, remainingPercent: 99 }],
  });
  assert.equal(deserializeClaudeSnapshot(unknownOnly), undefined);
  assert.equal(
    deserializeClaudeSnapshot(
      JSON.stringify({
        kind: 'quota',
        providerId: 'anthropic',
        windows: [{ type: 'toString', usedPercent: 1, remainingPercent: 99 }],
      }),
    ),
    undefined,
  );

  const mixed = deserializeClaudeSnapshot(
    JSON.stringify({
      kind: 'quota',
      providerId: 'anthropic',
      windows: [
        { type: 'from-a-newer-version', usedPercent: 1, remainingPercent: 99 },
        { type: '1week', usedPercent: 40, remainingPercent: 60 },
        { type: '1day', usedPercent: 'lots', remainingPercent: 60 },
      ],
    }),
  );
  assert.equal(mixed?.kind, 'quota');
  if (mixed?.kind === 'quota')
    assert.deepEqual(
      mixed.windows.map((w) => w.type),
      ['1week'],
    );

  assert.equal(
    deserializeClaudeSnapshot(JSON.stringify({ kind: 'credit', providerId: 'openrouter' })),
    undefined,
  );
});
