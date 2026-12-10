# Provider Acquisition Specification

This document is the **current contract for how Built-in Providers acquire and normalize monitor data**.

`README.md` explains the product, `architecture.md` explains the current structure, and ADRs explain durable architectural decisions. Provider-specific credential paths, requests, parsing, normalization, and failure rules belong here instead of being duplicated across those documents.

## Scope

Built-in providers:

- OpenAI Codex
- Anthropic Claude
- Google Gemini / Antigravity
- MiniMax Token Plan
- Kimi Code
- Z.AI / GLM Coding Plan
- OpenRouter Credit
- Vercel AI Gateway Credit
- OpenCode Go
- DeepSeek
- Devin
- GitHub Copilot
- Alibaba Token Plan
- Alibaba Coding Plan

Custom Providers are intentionally outside this contract. They are opaque executable status sources and own their own credentials; see [`adr/0001-live-status-and-native-management.md`](adr/0001-live-status-and-native-management.md).

## Common normalized shape

Every successful Built-in Provider refresh returns a UI-neutral `ProviderSnapshot`:

```text
ProviderSnapshot
├─ QuotaSnapshot
│  ├─ presentedWindow: WindowType
│  └─ windows[]
│     ├─ type: WindowType
│     ├─ usedPercent
│     ├─ remainingPercent
│     └─ resetAt?
│
└─ CreditSnapshot
   ├─ currency
   ├─ totalCredits?
   ├─ usedCredits
   ├─ remainingCredits
   └─ formattedRemaining
```

`QuotaSnapshot` represents reset-window subscription limits. Supported window types are strictly enumerated as `WindowType` (`'5hour' | '1day' | '1week' | '1month'`). The status bar presentation target is designated by `presentedWindow`, determined via preemption rules (`remainingPercent` at or below the configured Low Quota Warning Threshold elevates an urgent shorter window; otherwise provider primary window, overridable per provider via `*PrimaryWindow` settings). `CreditSnapshot` represents monetary credit state; Remaining Credit is the primary product-facing credit metric. Credit is not converted into a percentage or reset window.

Implementation contract: `src/types.ts`. Codex, Claude, Gemini, MiniMax, Kimi, Z.AI, OpenCode Go, Devin, GitHub Copilot, Alibaba Token Plan, and Alibaba Coding Plan return `QuotaSnapshot`; OpenRouter, Vercel AI Gateway, and DeepSeek return `CreditSnapshot`. `totalCredits` is optional when the API does not report a real credit total; it must not be fabricated from balance plus lifetime usage.

A number must actually be present in the response. A missing value is never treated as zero:

```text
actual 0 / supported numeric "0" → valid zero
missing / null / blank             → invalid, never zero
NaN / non-numeric / out of range   → invalid, never zero
```

When a Provider section below documents **clamping** for a numeric field, the documented clamp replaces the out-of-range rejection for that field.

A valid zero remaining allowance is a successful snapshot and means the quota or credit is actually exhausted. It must not be confused with missing data. When a quota Provider exposes several supported windows, each window is normalized independently; the valid subset is retained, and `SCHEMA_CHANGED` is raised only when no supported valid window remains.

Acquisition is **current-data only**. Each Built-in Provider uses an ordered list of verified `Acquisition Paths`; a path is eligible only when it produces the same Provider Snapshot semantics. Refresh stops at the first successful path and becomes Errored only when every configured path fails. A previous successful snapshot does not make a currently failing Provider healthy. Live Status Bar/Hover presentation semantics are defined by ADR 0001.

Current `acquiredVia` path ids:

```text
Codex      codex-direct-api → codex-app-server
Claude     claude-oauth-api
Gemini     agy-cli
MiniMax    minimax-token-plan-api
Kimi       kimi-api-key
Z.AI       zai-quota-api
OpenRouter openrouter-credits-api
Vercel     vercel-ai-gateway-credits-api
OpenCode   opencode-go-usage-api
DeepSeek   deepseek-balance-api
Devin      devin-live-rpc → devin-local-cache
Copilot    gh-cli → secret-token
Qwen       qwen-token-plan-cli
QwenCoding qwen-coding-plan-cli
```

These ids are runtime diagnostic metadata, not user-facing Provider identities.

### Extension-owned API keys

MiniMax, Kimi, Z.AI, OpenRouter, Vercel AI Gateway, OpenCode Go, DeepSeek, and GitHub Copilot support API keys or tokens owned by this extension. Their setup flow is shared:

```text
Troubleshoot (first-time setup / recovery)
Monitor → Provider (while Healthy)
  → masked key input
  → trim
  → VS Code SecretStorage
```

Raw key values are not stored in normal settings or rendered/logged. Each Provider section below defines the key type and Provider-specific acquisition contract.

---

## OpenAI Codex

Implementation: `src/providers/openai.ts`

### Credential authority

```text
$CODEX_HOME/auth.json
        or
~/.codex/auth.json

└─ tokens.access_token
└─ tokens.account_id?     optional
```

The extension reuses the credential produced by a local Codex login. It does not copy the token into VS Code settings or its own credential store. Linux/macOS use `~/.codex/auth.json` by default; native Windows uses `%USERPROFILE%\.codex\auth.json`. `CODEX_HOME` overrides the containing directory on all supported platforms.

### Quota request

```text
GET https://chatgpt.com/backend-api/wham/usage
Authorization: Bearer <access_token>
chatgpt-account-id: <account_id>   # when present
```

HTTP timeout: 15 seconds.

### Parse / normalize

Source fields:

```text
rate_limit.primary_window
rate_limit.secondary_window

window.used_percent
window.limit_window_seconds
window.reset_at
```

Normalization:

```text
used_percent
  → clamp 0..100
  → usedPercent
  → remainingPercent = 100 - usedPercent

limit_window_seconds = 18,000
  → 5hour

limit_window_seconds = 604,800
  → 1week

other duration
  → rejected (fails closed)

reset_at
  → Unix seconds → Date
```

A response with no valid quota windows is an error.

### `codex-app-server` Acquisition Path

If `codex-direct-api` fails, the Codex Provider plan tries the installed Codex CLI as its next verified Acquisition Path on Linux/WSL, native Windows, and macOS. The extension does not require the CLI when the direct path succeeds.

```text
codex app-server --listen stdio://
  → initialize
  → initialized
  → account/rateLimits/read
```

The app-server process is started only for the request and is terminated after a rate-limit snapshot is received or after a 15-second timeout. Lean Quota Monitor does not invoke login, logout, configuration writes, or other mutating app-server methods.

Rate-limit source fields:

```text
rateLimitsByLimitId.codex
  or rateLimits when limitId = codex

primary / secondary
  ├─ usedPercent
  ├─ windowDurationMins
  └─ resetsAt
```

Normalization is duration-based rather than position-based:

```text
300 minutes    → 5hour
10,080 minutes → 1week
other duration → rejected (fails closed)
```

`primary` and `secondary` are not assumed to mean 5hour and 1week respectively. A weekly-only snapshot in `primary` is valid.

---

## Anthropic Claude

Implementation: `src/providers/anthropic.ts`

### Credential authority

```text
$CLAUDE_CONFIG_DIR/.credentials.json
        or
~/.claude/.credentials.json

└─ claudeAiOauth.accessToken
```

The extension reuses the OAuth credential produced by Claude Code login. No browser cookie/session scraping or local statusLine/cache bridge is used. Linux uses `~/.claude/.credentials.json`; native Windows uses `%USERPROFILE%\.claude\.credentials.json`; `CLAUDE_CONFIG_DIR` overrides the containing directory on those file-backed platforms. macOS Claude quota acquisition is intentionally not enabled because Claude Code stores OAuth credentials in macOS Keychain, and Lean Quota Monitor does not directly extract that credential.

### Quota request

```text
GET https://api.anthropic.com/api/oauth/usage
Authorization: Bearer <claudeAiOauth.accessToken>
anthropic-beta: oauth-2025-04-20
```

HTTP timeout: 15 seconds.

### Parse / normalize

Source fields:

```text
five_hour.utilization
five_hour.resets_at

seven_day.utilization
seven_day.resets_at
```

Normalization:

```text
five_hour → 5hour
seven_day → 1week

utilization
  → valid range 0..100
  → usedPercent
  → remainingPercent = 100 - usedPercent

resets_at
  → Date
```

A response with no valid `five_hour` or `seven_day` window is an error.

The OAuth usage route is treated as a verified live Acquisition Path, not as a guaranteed public-stability API contract. HTTP/auth failure exhausts the current Claude path; last-known-good/stale state is a separate concern.

---

## Google Gemini / Antigravity

Implementation: `src/providers/gemini.ts`

### Credential authority

The extension does not own a Gemini credential. Authentication and subscription status remain inside the installed **AGY CLI**. The official AGY CLI supports macOS/Linux and native Windows and uses the system keyring / Google Sign-In flow, so Lean Quota Monitor only requires the `agy` executable to be findable by the active Extension Host.

Required executable:

```text
agy
```

### Quota request

The extension executes AGY directly with `execFile`, not through a shell:

```bash
agy -p '/quota' --output-format stream-json --print-timeout 30s
```

Process timeout: 45 seconds. Maximum captured stdout: 2 MiB.

### Parse / normalize

AGY emits stream-json / NDJSON. The parser scans JSON lines until it finds:

```text
event = command_result
  → command.data.groups[]
  → name = "Gemini Models"
  → buckets[]
```

Only these buckets are used:

```text
gemini-5h      → 5hour
gemini-weekly  → 1week
```

Normalization:

```text
remaining_fraction × 100
  → clamp 0..100
  → remainingPercent
  → usedPercent = 100 - remainingPercent

reset_time
  → Date
```

No matching quota buckets is an error.

A direct Cloud Code `v1internal` quota route is **not configured as an Acquisition Path**. AGY `/quota` remains the Gemini subscription-quota authority for this extension.

---

## MiniMax Token Plan

Implementation: `src/providers/minimax.ts` and MiniMax credential handling in `src/monitor-ui.ts`.

### Credential authority

MiniMax uses a **MiniMax Token Plan API Key** stored in VS Code `SecretStorage`.

### Quota request

```text
GET https://www.minimax.io/v1/token_plan/remains
Authorization: Bearer <Token Plan API Key>
```

HTTP timeout: 15 seconds.

`www.minimax.io` is the selected implementation host. An alternate host is not configured as another Acquisition Path.

### Parse / normalize

Source collection:

```text
model_remains[]
```

Per model:

```text
current_interval_remaining_percent
current_weekly_remaining_percent
end_time
weekly_end_time
```

MiniMax can return quota for multiple models. The extension independently selects the **most consumed model** for each window — in other words, the model with the lowest remaining percentage.

```text
interval models
  → highest used %
  → 5hour representative window

weekly models
  → highest used %
  → 1week representative window
```

Normalization:

```text
remaining %
  → require a finite value in 0..100
  → remainingPercent
  → usedPercent = 100 - remainingPercent

end_time / weekly_end_time
  → Date when valid
```

The 5-hour and weekly windows are independent. A response containing only one valid supported window remains a valid `QuotaSnapshot`; only a response with no valid MiniMax quota window raises `SCHEMA_CHANGED`. A non-zero MiniMax `base_resp.status_code` is an API error.

---

## MiniMax CN Token Plan

Implementation: `src/providers/minimax.ts` (CN section) and MiniMax CN credential handling in `src/monitor-ui.ts`. The CN plan is a separate Built-in Provider with its own API Key, setting keys, and Status Bar name (`M4CN`); the international MiniMax provider above is unchanged.

### Credential authority

MiniMax CN uses a **CN Token Plan API Key** stored in VS Code `SecretStorage`. CN and international keys are issued separately and are not interchangeable.

### Quota request

```text
GET https://api.minimaxi.com/v1/token_plan/remains
Authorization: Bearer <CN Token Plan API Key>
```

HTTP timeout: 15 seconds.

### Parse / normalize

Source collection:

```text
model_remains[]
```

Per model:

```text
current_interval_total_count
current_interval_usage_count
current_weekly_total_count
current_weekly_usage_count
remains_time
weekly_remains_time
current_interval_remaining_percent
current_weekly_remaining_percent
```

CN count semantics differ from the international plan: the CN usage count is what has been **used**, so remaining is `total − used` and `remainingPercent` is rounded to a whole percent. Resets are millisecond offsets from the response time (`remains_time` / `weekly_remains_time`), converted to an absolute `resetAt`.

Canonical model selection follows the CN response shape: the `MiniMax-M*` wildcard row when it reports quota, otherwise the coding model with the least remaining percent across its windows. Models that are not `MiniMax-M*` coding models or the `general` bucket are ignored.

Normalization:

```text
total > 0 and usage count present
  → remainingPercent = round((total − used) / total × 100), clamped to 0..100

no usable counts on the `general` bucket
  → remainingPercent from current_*_remaining_percent (0..100)

percent on per-model rows without counts
  → not used (CN plans report counts there); the window is omitted
```

A non-zero MiniMax `base_resp.status_code` is an API error. A response with no usable CN quota window raises `SCHEMA_CHANGED`.

---

## Kimi Code

Implementation: `src/providers/kimi.ts` and Kimi credential handling in `src/monitor-ui.ts`.

Kimi Code has two regional providers with separate API Keys and endpoints. Both share one parser.

```text
Kimi Code (CN)  id `kimi`       GET https://api.kimi.com/coding/v1/usages
Kimi Code       id `kimiGlobal` GET https://api.kimi.ai/coding/v1/usages
```

The pre-existing `kimi` provider pointed at `api.kimi.com` from the start, so it is the CN provider: its provider id, SecretStorage key, and setting keys are unchanged, and only the display names gained the `(CN)` label (Status Bar name `KIMICN`, following the MiniMax CN `M4CN` convention). The legacy `kimi` id belongs to CN in opencode-quota's regional split (commits `185c915c` and `e738f292`, 2026-09-23/24, "fix(kimi): support regional code plans", issue #284 / PR #285), where Global uses `api.kimi.ai` and CN uses `api.kimi.com` with isolated credentials. CN and global keys are not interchangeable.

### Credential authority

Each regional provider uses its own **Kimi Code API Key** stored in VS Code `SecretStorage`.

Kimi Code CLI OAuth credentials are intentionally not configured as an Acquisition Path. The first-party CLI stores managed OAuth credentials under `$KIMI_CODE_HOME/credentials/`, but third-party reuse of the managed OAuth/device flow is not treated as a stable supported contract here. Browser cookies are also not used.

### Quota request

```text
GET https://api.kimi.com/coding/v1/usages   (CN)
GET https://api.kimi.ai/coding/v1/usages    (Global)
Authorization: Bearer <Kimi Code API Key>
```

HTTP timeout: 15 seconds.

Kimi's official membership documentation defines a shared weekly Kimi Code quota plus a rolling 5-hour window, shared across CLI, VS Code, API Keys, and third-party tools. The `/coding/v1/usages` route and response shape are based on currently maintained third-party monitors. Kimi does not publish this route as a stable public usage API.

### Parse / normalize

The response may wrap its fields in `data`; both shapes are accepted.

Weekly source:

```text
usage.limit
usage.used
usage.remaining
usage.resetTime (also reset_at / resetAt / reset_time, or reset_in seconds)
  → 1week
```

Limit windows come from `limits[]`, selected by window duration rather than array position:

```text
window.duration × window.timeUnit, in seconds
  → 18000 (5h) 5hour · 86400 (1d) 1day · 604800 (1w) 1week · 2592000 (30d) 1month
  → detail.limit / used / remaining / reset
```

Ratio pools in `usages` fill windows the limits array does not already report (deduplicated by window type):

```text
usages.limit_5h.used_ratio          → 5hour, remainingPercent = clamp(100 − ratio × 100)
usages.limit_month_total.used_ratio → 1month, remainingPercent = clamp(100 − ratio × 100)
```

`usages.limit_month_code` is a breakdown of the monthly total, not a separate window, and is not mapped.

Numeric strings are converted to numbers. `usedPercent` is computed from `used / limit`; when `used` is absent but `remaining` is valid, it is derived from `(limit - remaining) / limit`. Percentages are clamped to `0..100`. Invalid reset timestamps are omitted. A response with no valid window is an error.

Current references:

- https://www.kimi.com/code/docs/en/kimi-code/membership.html
- https://github.com/MoonshotAI/kimi-code/blob/main/docs/en/configuration/data-locations.md
- https://github.com/steipete/CodexBar/blob/main/docs/kimi.md
- https://github.com/MoonshotAI/kimi-code/issues/1795
- opencode-quota commits `185c915c` / `e738f292` (regional Global/CN split, issue #284, PR #285)

---

## Z.AI / GLM Coding Plan

Implementation: `src/providers/zai.ts` and Z.AI credential handling in `src/monitor-ui.ts`.

### Credential authority

Z.AI uses a **Z.AI Coding Plan API Key** stored in VS Code `SecretStorage`.

The first implementation targets the Global Z.AI host only. BigModel China uses the same monitor path on a different host, but region selection is not yet exposed as product configuration.

### Quota request

```text
GET https://api.z.ai/api/monitor/usage/quota/limit
Authorization: <Z.AI API Key>
Accept-Language: en-US,en
Content-Type: application/json
```

HTTP timeout: 15 seconds.

The header shape follows Z.AI's official `glm-plan-usage` plugin, which sends `ANTHROPIC_AUTH_TOKEN` directly in the `Authorization` header for the monitor endpoint.

### Parse / normalize

The current known V2-compatible response contains `data.limits[]`. Lean Quota Monitor recognizes token windows by **type + duration fields**, never by array position:

```text
TOKENS_LIMIT + unit=3 + number=5
  → 5hour

TOKENS_LIMIT + unit=6 + number=1
  → 1week

percentage
  → usedPercent
  → remainingPercent = 100 - usedPercent

nextResetTime
  → epoch milliseconds → Date
```

`TIME_LIMIT` entries represent monthly MCP/tool usage and are intentionally not mixed into this token-quota `QuotaSnapshot` yet.

GLM Coding Plan V3 launched with a points/token-metered plan model, but a confirmed public V3 quota response fixture is not yet available. Unknown token-limit shapes therefore fail closed with `No supported Z.AI quota windows` instead of being guessed or displayed as zero.

Current references:

- https://docs.z.ai/devpack/overview
- https://docs.z.ai/devpack/extension/usage-query-plugin
- https://github.com/zai-org/zai-coding-plugins/blob/main/plugins/glm-plan-usage/skills/usage-query-skill/scripts/query-usage.mjs
- https://github.com/steipete/CodexBar/blob/main/docs/zai.md
- https://github.com/steipete/CodexBar/issues/2522

---

## OpenRouter Credit

Implementation: `src/providers/openrouter.ts` and OpenRouter credential handling in `src/monitor-ui.ts`.

### Credential authority

OpenRouter credit monitoring uses an OpenRouter **Management Key** stored in VS Code `SecretStorage`.

A normal inference API key is not silently substituted. Authentication failures are surfaced as the current Provider error.

### Credit request

```text
GET https://openrouter.ai/api/v1/credits
Authorization: Bearer <Management Key>
```

HTTP timeout: 15 seconds.

### Parse / normalize

Source fields:

```text
data.total_credits
data.total_usage
```

Normalization:

```text
total_credits → totalCredits
total_usage   → usedCredits
remainingCredits = totalCredits - usedCredits
currency = USD
```

The resulting `CreditSnapshot` retains total and used values as source facts, but **Remaining Credit** is the primary product-facing metric used by Status Bar, Quick Pick, and Hover. Credit is not converted into a percentage or reset window.

Official references:

- https://openrouter.ai/docs/api/api-reference/credits/get-credits
- https://openrouter.ai/docs/guides/overview/auth/management-api-keys

---

## Vercel AI Gateway Credit

Implementation: `src/providers/vercel.ts`.

### Credential authority

Vercel AI Gateway uses an **AI Gateway API Key** stored in VS Code `SecretStorage` (key: `leanQuotaMonitor.vercel.aiGatewayApiKey`). A general Vercel access token is not substituted.

### Credit request

```text
GET https://ai-gateway.vercel.sh/v1/credits
Authorization: Bearer <AI Gateway API Key>
```

HTTP timeout: 15 seconds. This is the team-level AI Gateway balance, not general Vercel hosting bills or external BYOK provider balances.

### Parse / normalize

Source fields are USD amount strings:

```text
balance    → remainingCredits
total_used → usedCredits (lifetime usage)
currency   = USD
```

`formattedRemaining` displays the balance as `$0.00`-style text. `totalCredits` is omitted because Vercel does not report the total purchased/granted amount. Blank, missing, nonnumeric, negative, or nonfinite amounts raise `SCHEMA_CHANGED`; a real zero balance is valid.

An absent key raises `KEY_MISSING`, HTTP 401 raises `KEY_INVALID`, and other HTTP failures remain unclassified.

Official references:

- https://vercel.com/docs/ai-gateway/sdks-and-apis/rest-api
- https://vercel.com/docs/ai-gateway/authentication-and-byok

---

## OpenCode Go

Implementation: `src/providers/opencode.ts`.

### Credential authority

OpenCode Go quota monitoring uses an **OpenCode Go API Key** stored in VS Code `SecretStorage`. The key is issued by the OpenCode console at `https://opencode.ai/zen` after subscribing to Go. A Zen pay-as-you-go key without a Go subscription is a valid key but returns a subscription-required error.

### Quota request

```text
GET https://opencode.ai/zen/go/v1/usage
Authorization: Bearer <OpenCode Go API Key>
User-Agent: lean-quota-monitor
```

HTTP timeout: 15 seconds.

Failure classification: HTTP 401 raises `KEY_INVALID`; HTTP 403 raises `PLAN_REQUIRED`; other HTTP failures stay unclassified.

### Parse / normalize

Source fields:

```text
usage.rolling.percent / resetsAt
usage.weekly.percent / resetsAt
usage.monthly.percent / resetsAt
```

`percent` is the used percent of the dollar-value limit ($12 rolling 5h, $30 weekly, $60 monthly).

Normalization:

```text
rolling  → 5hour
weekly   → 1week
monthly  → 1month

percent
  → clamp 0..100
  → usedPercent
  → remainingPercent = 100 - usedPercent

resetsAt (ISO 8601 string) → Date
```

Each window is normalized independently; the valid subset is retained. `status: "rate-limited"` still yields a valid window (`usedPercent` 100 from the source value). A response with no valid window raises `SCHEMA_CHANGED`.

The usage endpoint is not part of the official public OpenCode API documentation; it is the same endpoint the OpenCode console serves. Shape changes are treated as `SCHEMA_CHANGED`.

Official reference:

- https://opencode.ai/docs/go/

---

## DeepSeek

### Discovery

Single candidate path:

```text
DeepSeek API Key (VS Code SecretStorage or DEEPSEEK_API_KEY environment variable)
```

### Acquire

```text
GET https://api.deepseek.com/user/balance
Authorization: Bearer <DeepSeek API Key>
User-Agent: lean-quota-monitor
```

HTTP timeout: 15 seconds.

### Parse / normalize

Source fields:

```text
balance_infos[0].currency
balance_infos[0].total_balance
```

DeepSeek returns monetary balance entries. Currency symbol formatting is handled directly by the provider (`CNY` -> `¥`, other -> `$`), and returned as `formattedRemaining` on `CreditSnapshot`.

Official reference:

- https://api-docs.deepseek.com/api/get-user-balance

---

## Ollama Cloud

### Credential authority

Ollama Cloud uses a **Cloud API Key** stored in VS Code `SecretStorage`, or the `OLLAMA_API_KEY` environment variable.

### Acquire

```text
GET https://ollama.com/api/balance
Authorization: Bearer <Ollama Cloud API Key>
User-Agent: lean-quota-monitor
```

HTTP timeout: 15 seconds. The endpoint allows 10 requests per minute per user, which the minimum 60-second refresh interval respects.

### Parse / normalize

Credit plans report included credits:

```text
included.balance_usd
included.allowance_usd
included.period.until
  → 1month window, remainingPercent = clamp(balance_usd / allowance_usd × 100, 0, 100)
  → resetAt = period.until when valid
```

Legacy plans report session and weekly limits. The session limit is the 5-hour coding session window:

```text
included.session.remaining_percent
included.session.resets_at
  → 5hour window

included.weekly.remaining_percent
included.weekly.resets_at
  → 1week window
```

Either legacy window alone is a valid snapshot. A snapshot holds either a quota or a credit value, so `purchased.balance_usd` becomes a `CreditSnapshot` only when no included quota window is usable (for example a zero allowance). A response with no usable included window and no valid purchased balance raises `SCHEMA_CHANGED`.

Official references:

- https://docs.ollama.com/api/balance
- https://ollama.com/blog/launch (legacy plans' 5-hour coding session window)
- https://ollama.com/blog/transparent-pricing (new plans drop the 5-hour and weekly limits)

---

## Devin

Implementation: `src/providers/devin.ts`

### Credential authority

```text
$DEVIN_DATA_DIR/credentials.toml
        or
~/.local/share/devin/credentials.toml (Linux/macOS)
%APPDATA%\devin\credentials.toml (Windows)

└─ windsurf_api_key (or WINDSURF_API_KEY / DEVIN_API_KEY env)
```

The extension reuses the login token produced by `devin auth login`.

### Acquisition Paths

#### Path 1: `devin-live-rpc` (Primary)

Direct Connect-RPC request to Codeium seat management service:

```text
POST https://server.codeium.com/exa.seat_management_pb.SeatManagementService/GetUserStatus
Authorization: Basic <windsurf_api_key>
Content-Type: application/proto
Connect-Protocol-Version: 1
User-Agent: lean-quota-monitor
```

Body: Protobuf metadata envelope with client `chisel`, version `0.0.0-dev`, session token, and client fingerprint.
HTTP timeout: 15 seconds.

#### Path 2: `devin-local-cache` (Fallback)

If `devin-live-rpc` fails or offline, the provider falls back to reading the latest local cache file:

```text
$DEVIN_CACHE_DIR/user_status.*.bin
        or
~/.cache/devin/cli/user_status.*.bin (Linux/macOS)
%LOCALAPPDATA%\devin\user_status.*.bin (Windows)

└─ payload (base64-encoded UserStatus protobuf)
```

### Parse / normalize

Source fields (from Protobuf `UserStatus.plan_status`):

```text
Field 14: daily_quota_remaining_percent (0..100)
Field 15: weekly_quota_remaining_percent (0..100)
Field 17: daily_quota_reset_at_unix (Unix seconds -> Date)
Field 18: weekly_quota_reset_at_unix (Unix seconds -> Date)
```

Normalization:

```text
daily_quota_remaining_percent  → 1day window
weekly_quota_remaining_percent → 1week window
primaryWindow: 1week (preempted by 1day when daily remaining <= 20%)
```

---

## GitHub Copilot

Implementation: `src/providers/copilot.ts`

### Credential authority

1. Local GitHub CLI (`gh auth login`) via `gh auth token`
2. Extension-owned token: `leanQuotaMonitor.copilotToken` in VS Code SecretStorage

### Quota request

```text
GET https://api.github.com/copilot_internal/user
Authorization: token <github_token>
Accept: application/json
Editor-Version: vscode/1.96.2
Editor-Plugin-Version: copilot-chat/0.26.7
User-Agent: GitHubCopilotChat/0.26.7
X-Github-Api-Version: 2025-04-01
```

HTTP timeout: 15 seconds.

### Acquisition Paths

#### Path 1: `gh-cli` (Default local CLI)

Executes `gh auth token` via `execFile('gh', ['auth', 'token'])`.
- Fails with `CLI_NOT_FOUND` if `gh` is not found in PATH.
- Fails with `AUTH_REQUIRED` if `gh` command exits non-zero (not logged in).

#### Path 2: `secret-token` (SecretStorage fallback/alternative)

Reads `leanQuotaMonitor.copilotToken` from VS Code SecretStorage.
- Fails with `KEY_MISSING` if no token is configured.

### Parse / normalize

Source fields:

```text
quota_snapshots.premium_interactions.percent_remaining
quota_snapshots.premium_interactions.remaining
quota_snapshots.premium_interactions.entitlement
quota_snapshots.premium_interactions.unlimited
quota_snapshots.premium_interactions.has_quota
quota_reset_date_utc (or quota_reset_date)
```

Normalization:

- **Metric selection**: `premium_interactions` only (`chat` and `completions` are omitted per Ponytail YAGNI).
- **Entitlement / Plan check**: If `entitlement === 0 && !has_quota && !unlimited`, raises `PLAN_REQUIRED` ("Copilot plan does not include premium models").
- **Remaining percentage**:
  - If `unlimited: true` → `100%`
  - Else if `percent_remaining` is a valid finite number → clamped to `0..100`
  - Else if `remaining` and `entitlement` (> 0) exist → `(remaining / entitlement) * 100` clamped to `0..100`
  - Otherwise raises `SCHEMA_CHANGED`.
- **Window mapping**: Normalized to a `1month` window (`WINDOW_TYPES['1month']`, short `1m`).
- **Reset time**: Parsed from `quota_reset_date_utc` (or `quota_reset_date`) as `Date`.
- **HTTP status**: 401 or 403 raises `AUTH_REQUIRED` ("GitHub token rejected or expired").

---

## Alibaba Token Plan

Implementation: `src/providers/qwen.ts`

### Credential authority

The extension does not own an Alibaba credential. Authentication and region stay inside the installed **Bailian CLI** (`bl`), the official Alibaba Cloud Model Studio CLI. OAuth login saves the console site, and usage commands follow it:

```text
bl auth login --oauth --console-site domestic       # CN (bailian.console.aliyun.com)
bl auth login --oauth --console-site international  # international (modelstudio.console.alibabacloud.com)
```

`--console-site` applies to `--oauth`, `--console`, and `--open-api`. Without it the CLI resolves the site as flag → saved config → CN (`bailian-cli-core` 2.20.0), so Re-login passes no site; the Re-login toast tells first-time international users to run `bl auth login --oauth --console-site international` instead. Headless and Remote SSH hosts add `--no-browser` and paste the callback URL. OAuth requires `bl` 2.16.0 or newer (CLI changelog), so Troubleshoot tells a user who sees an unknown-option error to run `bl update`.

Region is a property of the CLI login, not product configuration. The international site is live-verified; the CN site uses the same command path but is not live-verified yet. A model API key is not a quota credential: the console gateway rejects it with `BailianGateway.Login.NotLogined`, and the CLI has no API-key path for usage commands.

**OAuth is the login route** (`bl auth login --oauth`), as the CLI documents: one authorization covers the console and OpenAPI management commands, it stays valid for days and renews automatically, and `bl auth status` reports `Aliyun OAuth: configured`. A `--console` login is the older compatible route (one-day session per the installation guide), and polling does not extend it; Re-login switches the login route to OAuth (existing credentials can coexist). When the session is missing or expired `bl usage` exits with code 3 → `AUTH_REQUIRED`; Troubleshoot → 🔑 Re-login runs `bl auth login --oauth` in a VS Code terminal.

**AK/SK is not used.** The CLI also logs in from Alibaba Cloud OpenAPI AK/SK (`bl auth login --open-api`), but AK/SK is an account-level credential that the CLI stores in plain text in `~/.bailian/config.json`, and the command can leave it in shell history. `docs/troubleshooting.md` names the route and this reason. OAuth additionally issues temporary STS credentials for OpenAPI signing.

Accounts with a Token Plan can read the credits of the **team edition** through OpenAPI (`GetSubscriptionStats`, `GET /tokenplan/subscription/stats`). Personal-plan usage is console-only, so the CLI stays the only quota source here.

Required executable:

```text
bl
```

### Quota request

The extension executes the CLI directly with `execFile`, not through a shell:

```bash
bl usage token-plan --output json
```

Process timeout: 30 seconds. Maximum captured stdout: 1 MiB.

### Parse / normalize

The CLI keeps the console API's `per*` fields. Windows are recognized by field name, never by position:

```text
per5HourPercentage  / per5HourResetTime   → 5hour
per1DayPercentage   / per1DayResetTime    → 1day
per1WeekPercentage  / per1WeekResetTime   → 1week
per1MonthPercentage / per1MonthResetTime  → 1month
```

Personal plans are currently metered monthly; the other keys are recognized because the CLI discovers windows dynamically.

```text
Percentage
  → finite 0..1 usage ratio (out of range → window invalid)
  → usedPercent = ratio × 100
  → remainingPercent = 100 - usedPercent

ResetTime
  → epoch milliseconds → Date (omitted when invalid)
```

`hasQuotaData: false` is not a subscription signal: the CLI also sets it when a response carries only a reset time ("may be unlimited"). A response with no valid window raises `SCHEMA_CHANGED`.

### Failure classification

```text
bl not in PATH (ENOENT)        → CLI_NOT_FOUND
missing or expired session     → AUTH_REQUIRED (exit code 3)
other non-zero exit            → unclassified (exit code only; raw stderr is not collected)
invalid JSON output            → SCHEMA_CHANGED
```

Current references:

- https://www.alibabacloud.com/help/en/model-studio/cli/usage-quota
- https://www.alibabacloud.com/help/en/model-studio/token-plan-overview
- https://github.com/modelstudioai/cli (`packages/commands/src/commands/usage/token-plan.ts`)

---

## Alibaba Coding Plan

Implementation: `src/providers/qwen.ts`

### Credential authority

The same Bailian CLI OAuth login as Token Plan, including Re-login and the AK/SK decision. The CLI selects the Coding Plan commodity code from the saved console site (`sfm_codingplan_public_cn` / `sfm_codingplan_public_intl`), so no region configuration exists here either.

### Quota request

```bash
bl usage coding-plan --output json
```

Process timeout: 30 seconds. Maximum captured stdout: 1 MiB.

### Parse / normalize

```text
per5Hour.percentage     / resetTime → 5hour
perWeek.percentage      / resetTime → 1week
perBillMonth.percentage / resetTime → 1month
```

`percentage` is a 0..1 usage ratio that the CLI computes only when used and total quota are both present with a positive total. Windows without a valid ratio are skipped; usage is never fabricated as 0%.

```text
{} (empty object)                     → PLAN_REQUIRED (CLI contract: no VALID instance)
instance present, no valid window     → SCHEMA_CHANGED
```

Verification status: the no-subscription response (`{}` → `PLAN_REQUIRED`) is live-verified. The success-window parser follows the upstream CLI response contract and fixtures; a live success response is not verified yet because no active Coding Plan subscription was available at implementation time. Unknown shapes fail closed.

Current references:

- https://www.alibabacloud.com/help/en/model-studio/cli/usage-quota
- https://github.com/modelstudioai/cli (`packages/commands/src/commands/usage/coding-plan.ts`)
- https://github.com/steipete/CodexBar/blob/main/docs/alibaba-coding-plan.md (console endpoint context; its browser-cookie path is intentionally not used here)

---

Cross-cutting failure classification, lookup targets, recovery behavior, and redacted diagnostics are defined in [`troubleshooting.md`](troubleshooting.md). Durable acquisition and credential trade-offs are recorded in [`adr/0002-provider-acquisition-boundary.md`](adr/0002-provider-acquisition-boundary.md).
