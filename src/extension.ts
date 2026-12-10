import * as vscode from 'vscode';
import {
  builtInProvider,
  createBuiltInRecord,
  isBuiltInProviderId as isProviderId,
  BUILT_IN_PROVIDERS as PROVIDERS,
} from './built-in-provider.ts';
import { type CustomProviderConfig, runCustomScript } from './custom-provider.ts';
import { configuredCustomProviders, refreshIntervalSeconds } from './monitor-config.ts';
import {
  applyClaudeSharedResult,
  type ClaudeSharedResult,
  type ClaudeSharedState,
  type CustomProviderState,
  claudeSeedDisposition,
  decideClaudeShare,
  deserializeClaudeSnapshot,
  displayError,
  type ProviderState,
  providerErrorOf,
  recordProviderFailure,
  recordProviderSuccess,
  serializeClaudeSnapshot,
  shouldAdoptSharedResult,
} from './monitor-presentation.ts';
import { createMonitorUI } from './monitor-ui.ts';
import { currentPlatform } from './platform.ts';
import { acquireProviderPlan, type BuiltInProviderContext } from './provider-definition.ts';
import type { MoveDirection } from './provider-order.ts';
import { type ConcurrentRefreshPolicy, RefreshCoordinator } from './refresh-coordinator.ts';
import type { ProviderId } from './types.ts';

let refreshTimer: NodeJS.Timeout | undefined;
let displayTimer: NodeJS.Timeout | undefined;

export function activate(context: vscode.ExtensionContext): void {
  console.info('[lean-quota-monitor] activate');

  const providerContext: BuiltInProviderContext = {
    platform: currentPlatform(),
    readSecret: (key) => context.secrets.get(key),
  };
  const CLAUDE_SHARE_KEY = 'leanQuotaMonitor.anthropic.share';
  const providerPlans = createBuiltInRecord((id) =>
    builtInProvider(id).snapshotPlan(providerContext),
  );

  const states = createBuiltInRecord<ProviderState>(() => ({}));
  const customStates: Record<string, CustomProviderState> = {};
  const refreshCoordinator = new RefreshCoordinator();
  let previousCustomProviders = configuredCustomProviders();

  const ui = createMonitorUI({
    context,
    states,
    customStates,
    providerPlans,
    refreshBuiltIn,
    refreshCustom,
  });

  function refreshBuiltIn(id: ProviderId, concurrentPolicy: ConcurrentRefreshPolicy = 'join') {
    const isClaude = id === 'anthropic';
    const baseMs = refreshIntervalSeconds() * 1000;
    // Automatic refreshes honor a provider's failure backoff; explicit ones ('rerun') never wait.
    // Claude additionally shares attempt state across windows through globalState.
    if (!isClaude && concurrentPolicy !== 'rerun') {
      const nextDueAt = states[id].nextDueAt;
      if (nextDueAt && nextDueAt.getTime() > Date.now()) return Promise.resolve();
    }
    return refreshCoordinator.run(
      `builtin:${id}`,
      async () => {
        let shareAttemptAt: number | undefined;
        let fallbackState = states[id];
        const applyShared = (sharedState: ClaudeSharedState): ProviderState =>
          applyClaudeSharedResult(
            states[id],
            sharedState,
            deserializeClaudeSnapshot(sharedState.result?.snapshot),
          );
        // Stores this attempt's result unless a newer one landed meanwhile;
        // in that case adopts the newer shared result instead of overwriting it.
        const storeClaudeResult = async (
          result: ClaudeSharedResult,
          nextDueAt?: number,
        ): Promise<void> => {
          const current = context.globalState.get<ClaudeSharedState>(CLAUDE_SHARE_KEY);
          if (current?.result && shouldAdoptSharedResult(current, shareAttemptAt)) {
            states[id] = applyShared(current);
            return;
          }
          const next: ClaudeSharedState = {
            attemptAt: shareAttemptAt ?? Date.now(),
            result,
          };
          if (nextDueAt !== undefined) next.nextDueAt = nextDueAt;
          try {
            await context.globalState.update(CLAUDE_SHARE_KEY, next);
          } catch {
            // Sharing is best-effort; a storage error must not fail the refresh.
          }
        };
        try {
          if (isClaude) {
            const nowMs = Date.now();
            const shared = context.globalState.get<ClaudeSharedState>(CLAUDE_SHARE_KEY);
            const myResultAtMs = states[id].error
              ? states[id].updatedAt?.getTime()
              : states[id].lastOkAt?.getTime();
            const decision =
              concurrentPolicy === 'rerun'
                ? ({ action: 'fetch' } as const)
                : decideClaudeShare(shared, nowMs, baseMs, myResultAtMs);
            // Seed from a newer shared result. A shared success becomes the
            // current value only when this window is not about to fetch; when
            // fetching it is held as the failure fallback so stale values never
            // pose as current. A shared failure is an error state either way.
            const disposition = claudeSeedDisposition(
              shared,
              decision.action === 'fetch',
              myResultAtMs,
            );
            if (disposition !== 'none' && shared) {
              const seeded = applyShared(shared);
              if (disposition === 'apply') states[id] = seeded;
              fallbackState = seeded;
            }
            if (concurrentPolicy !== 'rerun') {
              if (decision.action === 'adopt' && shared) {
                // A shared success we cannot deserialize is no use: fall through and fetch.
                if (!(shared.result?.ok && !decision.snapshot)) return;
              } else if (decision.action === 'skip') return;
            }
            shareAttemptAt = nowMs;
            try {
              await context.globalState.update(CLAUDE_SHARE_KEY, { ...shared, attemptAt: nowMs });
            } catch {
              // Sharing is best-effort; a storage error must not fail the refresh.
            }
          }
          const { value: snapshot, acquiredVia } = await acquireProviderPlan(providerPlans[id]);
          states[id] = recordProviderSuccess(snapshot, acquiredVia);
          if (isClaude) {
            const resultAt = Date.now();
            await storeClaudeResult(
              {
                at: resultAt,
                startedAt: shareAttemptAt,
                ok: true,
                snapshot: serializeClaudeSnapshot(snapshot),
                snapshotAt: resultAt,
                acquiredVia,
                failures: 0,
              },
              undefined,
            );
          }
        } catch (error) {
          states[id] = recordProviderFailure(fallbackState, error, new Date(), baseMs);
          if (isClaude) {
            const current = states[id];
            await storeClaudeResult(
              {
                at: Date.now(),
                startedAt: shareAttemptAt,
                ok: false,
                errorMessage: displayError(error),
                errorCode: providerErrorOf(error)?.code,
                snapshot: current.snapshot ? serializeClaudeSnapshot(current.snapshot) : undefined,
                snapshotAt: current.lastOkAt?.getTime(),
                failures: current.failures ?? 0,
              },
              current.nextDueAt?.getTime(),
            );
          }
        } finally {
          ui.render();
        }
      },
      concurrentPolicy,
    );
  }

  function refreshCustom(
    name: string,
    config: CustomProviderConfig,
    concurrentPolicy: ConcurrentRefreshPolicy = 'join',
  ) {
    return refreshCoordinator.run(
      `custom:${name}`,
      async () => {
        try {
          const output = await runCustomScript(config.script);
          customStates[name] = { output, updatedAt: new Date() };
        } catch (error) {
          customStates[name] = { error, updatedAt: new Date() };
        } finally {
          ui.render();
        }
      },
      concurrentPolicy,
    );
  }

  async function refreshConfiguredCustoms(force = false) {
    const current = configuredCustomProviders();
    const previous = previousCustomProviders;
    previousCustomProviders = current;
    await Promise.all(
      Object.entries(current).map(([name, config]) =>
        refreshCustom(
          name,
          config,
          force || previous[name]?.script !== config.script ? 'rerun' : 'join',
        ),
      ),
    );
  }

  async function refresh(force = false) {
    await Promise.all([
      ...PROVIDERS.map(({ id }) => refreshBuiltIn(id, force ? 'rerun' : 'join')),
      refreshConfiguredCustoms(force),
    ]);
    console.info(`[lean-quota-monitor] refresh complete: ${ui.statusText()}`);
  }

  function scheduleNextRefresh() {
    if (refreshTimer) clearTimeout(refreshTimer);
    const baseSeconds = refreshIntervalSeconds();
    const jitter = Math.floor(Math.random() * 16);
    const delayMs = (baseSeconds + jitter) * 1000;
    refreshTimer = setTimeout(async () => {
      await refresh();
      scheduleNextRefresh();
    }, delayMs);
  }

  ui.render();
  ui.show();
  console.info(`[lean-quota-monitor] statusbar shown: ${ui.statusText()}`);

  context.subscriptions.push(
    vscode.commands.registerCommand('leanQuotaMonitor.openMonitor', ui.openMonitor),
    vscode.commands.registerCommand(
      'leanQuotaMonitor.openTroubleshoot',
      () => void ui.openTroubleshoot(),
    ),
    vscode.commands.registerCommand('leanQuotaMonitor.refresh', () => refresh(true)),
    vscode.commands.registerCommand('leanQuotaMonitor.refreshProvider', async (key: string) => {
      if (isProviderId(key)) {
        await refreshBuiltIn(key, 'rerun');
      } else {
        const custom = configuredCustomProviders()[key];
        if (custom) await refreshCustom(key, custom, 'rerun');
      }
      ui.render();
      await ui.refreshStatusVisibility();
    }),
    vscode.commands.registerCommand(
      'leanQuotaMonitor.moveProvider',
      async (key: string, direction: MoveDirection) => {
        if (direction !== 'up' && direction !== 'down') return;
        await ui.moveProviderOrder(key, direction);
      },
    ),

    vscode.commands.registerCommand('leanQuotaMonitor.openSettings', () =>
      vscode.commands.executeCommand(
        'workbench.action.openSettings',
        '@ext:nicezic.lean-quota-monitor',
      ),
    ),
    vscode.commands.registerCommand('leanQuotaMonitor.toggleProvider', async (key: string) => {
      await ui.toggleProviderVisibility(key);
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (!event.affectsConfiguration('leanQuotaMonitor')) return;
      if (event.affectsConfiguration('leanQuotaMonitor.statusBarAlignment')) {
        ui.updateStatusBarAlignment();
      }
      if (event.affectsConfiguration('leanQuotaMonitor.refreshIntervalSeconds')) {
        scheduleNextRefresh();
        for (const { id } of PROVIDERS) states[id].nextDueAt = undefined;
        const shared = context.globalState.get<ClaudeSharedState>(CLAUDE_SHARE_KEY);
        if (shared) {
          void context.globalState
            .update(CLAUDE_SHARE_KEY, { attemptAt: shared.attemptAt, result: shared.result })
            .then(undefined, () => undefined);
        }
      }
      if (event.affectsConfiguration('leanQuotaMonitor.customProviders')) {
        void refreshConfiguredCustoms();
      }
      ui.render();
    }),
  );

  scheduleNextRefresh();
  displayTimer = setInterval(ui.render, 30_000);
  void refresh();
}

export function deactivate(): void {
  if (refreshTimer) clearTimeout(refreshTimer);
  if (displayTimer) clearInterval(displayTimer);
}
