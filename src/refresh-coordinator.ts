export type ConcurrentRefreshPolicy = 'join' | 'rerun';

/**
 * Stored refresh intervals are clamped between the 60s floor and the 86400s
 * (1 day) ceiling; non-numeric values fall back to 180s. The ceiling keeps
 * the timer delay below the 2^31-1ms setTimeout overflow point.
 */
export function normalizeRefreshIntervalSeconds(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(86_400, Math.max(60, value))
    : 180;
}

export const BACKOFF_FIRST_MS = 60_000;
export const BACKOFF_MAX_MS = 15 * 60_000;

/**
 * Delay after the n-th consecutive failure: starts at 60 seconds, doubles each
 * failure up to 15 minutes, and never below the base refresh interval.
 */
export function failureDelayMs(failures: number, baseMs: number): number {
  if (failures <= 0) return baseMs;
  return Math.max(baseMs, Math.min(BACKOFF_MAX_MS, BACKOFF_FIRST_MS * 2 ** (failures - 1)));
}

export class RefreshCoordinator {
  readonly #running = new Map<string, Promise<void>>();
  readonly #rerunTasks = new Map<string, () => Promise<void>>();

  run(
    key: string,
    task: () => Promise<void>,
    policy: ConcurrentRefreshPolicy = 'join',
  ): Promise<void> {
    const active = this.#running.get(key);
    if (active) {
      if (policy === 'rerun') this.#rerunTasks.set(key, task);
      return active;
    }

    let running: Promise<void>;
    running = Promise.resolve()
      .then(async () => {
        let lastError: unknown;
        let currentTask = task;
        for (;;) {
          try {
            await currentTask();
            lastError = undefined;
          } catch (error) {
            lastError = error;
          }
          const rerunTask = this.#rerunTasks.get(key);
          if (!rerunTask) break;
          this.#rerunTasks.delete(key);
          currentTask = rerunTask;
        }
        if (lastError !== undefined) throw lastError;
      })
      .finally(() => {
        if (this.#running.get(key) === running) this.#running.delete(key);
        this.#rerunTasks.delete(key);
      });
    this.#running.set(key, running);
    return running;
  }
}
