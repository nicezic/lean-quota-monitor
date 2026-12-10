import assert from 'node:assert/strict';
import test from 'node:test';
import {
  failureDelayMs,
  normalizeRefreshIntervalSeconds,
  RefreshCoordinator,
} from '../src/refresh-coordinator.ts';

function deferred() {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test('concurrent refresh joins the active run', async () => {
  const coordinator = new RefreshCoordinator();
  const gate = deferred();
  let runs = 0;
  const task = () => {
    runs += 1;
    return gate.promise;
  };

  const active = coordinator.run('provider', task);
  await Promise.resolve();
  const joined = coordinator.run('provider', task);

  assert.equal(joined, active);
  gate.resolve();
  await active;
  assert.equal(runs, 1);
});

test('rerun keeps only the latest task queued behind the active run', async () => {
  const coordinator = new RefreshCoordinator();
  const gate = deferred();
  const calls: string[] = [];
  const active = coordinator.run('provider', async () => {
    calls.push('active');
    await gate.promise;
  });
  await Promise.resolve();

  coordinator.run(
    'provider',
    () => {
      calls.push('superseded');
      return Promise.resolve();
    },
    'rerun',
  );
  coordinator.run(
    'provider',
    () => {
      calls.push('latest');
      return Promise.resolve();
    },
    'rerun',
  );
  gate.resolve();

  await active;
  assert.deepEqual(calls, ['active', 'latest']);
});

test('failureDelayMs follows the 60s doubling backoff under the base interval', () => {
  assert.equal(failureDelayMs(0, 180_000), 180_000);
  assert.equal(failureDelayMs(1, 180_000), 180_000);
  assert.equal(failureDelayMs(2, 180_000), 180_000);
  assert.equal(failureDelayMs(3, 180_000), 240_000);
  assert.equal(failureDelayMs(4, 180_000), 480_000);
  assert.equal(failureDelayMs(5, 180_000), 900_000);
  assert.equal(failureDelayMs(6, 180_000), 900_000);
  assert.equal(failureDelayMs(1, 30_000), 60_000);
  assert.equal(failureDelayMs(2, 30_000), 120_000);
  assert.equal(failureDelayMs(6, 30_000), 900_000);
});

test('normalizeRefreshIntervalSeconds falls back to 180 and clamps to 60..86400', () => {
  assert.equal(normalizeRefreshIntervalSeconds('abc'), 180);
  assert.equal(normalizeRefreshIntervalSeconds(Number.NaN), 180);
  assert.equal(normalizeRefreshIntervalSeconds(undefined), 180);
  assert.equal(normalizeRefreshIntervalSeconds(Number.POSITIVE_INFINITY), 180);
  assert.equal(normalizeRefreshIntervalSeconds(30), 60);
  assert.equal(normalizeRefreshIntervalSeconds(180), 180);
  assert.equal(normalizeRefreshIntervalSeconds(86_400), 86_400);
  assert.equal(normalizeRefreshIntervalSeconds(1e9), 86_400);
});
