# Changelog

## 0.1.10 - 2026-12-09

- A failed built-in refresh keeps the last successful value visible in Troubleshoot; the Status Bar and Hover still hide the provider until the next success.
- Consecutive built-in refresh failures now add an automatic backoff (starting at 60 seconds, doubling up to 15 minutes, never below the refresh interval). Manual Refresh retries right away instead of waiting for backoff.
- Claude checks now share attempt and backoff state across VS Code windows and honor `Retry-After` on HTTP 429, so multiple windows share one polling rate instead of multiplying it.
- Refresh intervals under 180 seconds now warn that providers may temporarily limit frequent checks.
- The minimum refresh interval is now 60 seconds; lower stored values are treated as 60 seconds. The maximum is now 86400 seconds (1 day); larger stored values are treated as 86400.
- Refresh All now also reruns custom providers instead of joining an in-flight custom refresh.
- Use the official Provider Names `Alibaba Token Plan` and `Alibaba Coding Plan`. Setting keys and status bar names (`QWEN` / `QWC`) are unchanged.
- Add Ollama Cloud provider with API Key setup in VS Code SecretStorage (or `OLLAMA_API_KEY`): credit plans show the monthly included-credit window, legacy plans show the 5-hour session and weekly windows, and a purchased balance shows as credit when no included window is usable.
- Add MiniMax CN Token Plan provider with a separate CN API Key in VS Code SecretStorage. CN counts report usage against the total, and resets are offsets from the response time.
- The existing Kimi provider is the CN (`api.kimi.com`) provider: its ID, stored key, and setting keys are unchanged, and only display names now say Kimi Code (CN) (`KIMICN`). Add a separate global Kimi Code provider (`api.kimi.ai`) with its own API Key for non-CN accounts.
- Kimi quota parsing now also reads monthly usage ratios and `data`-wrapped responses.

## 0.1.9 - 2026-12-09

- Alibaba providers log in with OAuth (`bl auth login --oauth`, `bl` 2.16.0+), which renews automatically instead of expiring every 24 hours. Setup, Re-login, and Troubleshoot use it, and Re-login tells a user on an older `bl` to run `bl update`.

## 0.1.8 - 2026-12-07

- Monitor Quick Pick lists every quota window from longest to shortest (`1m 97% 30d | 1w 80% 2d | 5h 40% 2h`), warns on each window below the threshold, and shows Status Bar visibility as `👁️` / `🙈`.
- Re-login notification tells first-time international-site users to run the Setup command with `--console-site international`.

## 0.1.7 - 2026-11-30

- Rename the default Provider Names to `Alibaba Token Plan` and `Alibaba Coding Plan`: Alibaba Cloud Model Studio sells them, and they include non-Qwen models. Setting keys and status bar names (`QWEN` / `QWC`) are unchanged.
- The Bailian CLI console session expires after 24 hours: add Troubleshoot → Re-login, which runs `bl auth login --console` in a terminal and refreshes every Alibaba provider. AK/SK auto-renewal is not used because it stores an account-level key in plain text.

## 0.1.6 - 2026-11-12

- Move build tooling to Node 26 LTS, pnpm 12, and vsce 4.
- Pin runtime type definitions to the minimum supported VS Code (1.96, Node 20) so newer APIs are caught at compile time.

## 0.1.5 - 2026-11-12

- Add Qwen Token Plan provider (monthly quota via Bailian CLI console login).
- Add Qwen Coding Plan provider (5h / 1w / 1m windows via Bailian CLI console login).

## 0.1.4 - 2026-10-20

- Add Vercel AI Gateway credit balance provider with API Key setup in VS Code SecretStorage.
- Refine Marketplace keywords for quota, provider, and vibe coding searches.

## 0.1.3 - 2026-09-13

- Add GitHub Copilot provider with premium model interactions quota (`1month` window).
- Add configurable Low Quota Warning Threshold (`⚠️` indicator on Status Bar).
- Add Default Quota Window On Status Bar picker to provider settings.
- Add DeepSeek credit balance provider and currency formatting.
- Add Devin (Cognition) provider with live Connect-RPC and local cache fallback (1w / 1d windows).
- Compact single-line display for credit and custom providers in Hover.
- Add positive-only random jitter (+0s ~ +15s) to distribute background refresh requests.
- Refresh interval UI minimums (30s) and defaults (180s) without 1-hour cap.
- Secondary quota windows separated by middle dot (` · `) for clearer visual grouping.
- Refine Hover footer links with consistent spacing and clarity (`🎚️ Quick Configure`, `🔄 Refresh All`).
- Built-in and custom provider rename inputs show default name hints and clearer prompts.

## 0.1.2 - 2026-08-24

- Add OpenCode Go provider ($10/month quota: 5h / weekly / monthly windows).
- Add Refresh Interval picker to Configure.
- Show key setup results in Quick Pick; Troubleshoot auto-closes after the last fix.
- Classify custom script failures with stable SCRIPT_* codes.
- Verify release tag matches package.json version before publishing.

## 0.1.1 - 2026-08-22

- Add GitHub Actions CI.

## 0.1.0 - 2026-08-22

- Initial public release.

## 0.0.1 - 2026-08-19

- Initial internal development version.
