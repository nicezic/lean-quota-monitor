# Troubleshooting Contract

For an available Built-in Provider plan, Lean Quota Monitor diagnoses each Acquisition Path from three facts:

```text
Resource Type + Failure Type + Actual Lookup Target
```

This document owns the reusable troubleshooting model and UI contract. Exact Provider endpoints, credential schemas, parser fields, and normalization remain in [`provider-acquisition-spec.md`](provider-acquisition-spec.md).

## 1. Resource Type

### API

Check:

```text
credential source
endpoint
HTTP result
supported response shape
```

Typical failures:

```text
key missing / mistyped / revoked / expired
endpoint unavailable or moved
required plan missing
quota or credit exhausted
response schema changed
```

Authentication failure and endpoint failure are different problems. Do not present a rejected key as a server outage or an outage as an invalid key.

For extension-owned keys, Troubleshoot may show the VS Code `SecretStorage` key name, never its value.

### Executable

Check:

```text
command name
current Extension Host PATH
candidate executable paths
process result
```

Typical failures:

```text
program not installed
installed but not on PATH
unsupported command/version
program login required
process failure / timeout
```

Show only the useful result of the current Extension Host lookup:

```text
Executable PATH:
  /home/user/.local/bin/agy
```

If the command cannot be resolved:

```text
Executable: agy
Result: Not found in PATH
```

Do not dump every `PATH`/`PATHEXT` candidate into the UI.

### Credential File

Check:

```text
exact expanded file path
file existence
expected credential field
whether the credential is still accepted
```

Typical failures:

```text
program never installed/initialized
login never completed
credential file missing
configured home/path points elsewhere
token/key field missing
credential expired/revoked
credential-file schema changed
```

Show the actual path used by the Extension Host, not only shorthand such as `~/.codex/auth.json`:

```text
File PATH:
  /home/user/.codex/auth.json
```

## 2. Failure Type

Use a structured `ProviderError` only when the failure meaning is verified. Unknown HTTP, network, process, or provider-specific failures may remain unclassified.

Current stable codes:

```text
CLI_NOT_FOUND
AUTH_REQUIRED
KEY_MISSING
KEY_INVALID
PLAN_REQUIRED
QUOTA_EXHAUSTED
RATE_LIMITED
SCHEMA_CHANGED
SCRIPT_NOT_FOUND
SCRIPT_FAILED
SCRIPT_BAD_OUTPUT
```

`SCRIPT_*` codes classify Custom Provider script failures: the script does not exist (`SCRIPT_NOT_FOUND`), it exited abnormally or was killed (`SCRIPT_FAILED`), or its stdout is not exactly one non-empty line (`SCRIPT_BAD_OUTPUT`). Script failure details use exit code or signal only; raw stderr is never collected.

Conceptually, failures fall into:

| Failure | Meaning |
| --- | --- |
| Missing | Required executable, file, key, or credential field does not exist |
| Invalid | Resource exists but is malformed, mistyped, revoked, or rejected |
| Expired | Previously valid credential is no longer accepted because of lifetime/expiry |
| Unavailable | Endpoint, network, or process cannot currently be reached/executed |
| Quota / Credit Exhausted | Authentication succeeded but usable allowance is zero |
| Plan Required | Account is authenticated but lacks the required product/plan |
| Schema Changed | Response exists but no supported normalized shape remains |

Do not guess. For example, a generic `401` is not automatically `Expired`, because it may also mean invalid/revoked credentials.

`SCHEMA_CHANGED` fails closed: do not guess new field positions, invent windows, or silently convert an unknown shape to zero.

Failure backoff applies to every built-in provider, not only Claude: consecutive failures delay automatic refreshes (see the Claude note below for the formula), and manual Refresh retries immediately.

## 3. Actual Lookup Target

Troubleshoot explains **where this Extension Host actually looked**.

```text
Credential File
→ exact expanded file PATH

Executable
→ resolved executable path, or `Not found in PATH`

SecretStorage-backed API
→ VS Code SecretStorage + storage key name
```

Lookup information always comes from the active VS Code Extension Host. In Remote WSL this means Linux paths; in native Windows Beta this means `%USERPROFILE%` and Windows PATH resolution; in macOS partial Beta it means macOS home paths and executable PATH resolution. Claude on macOS is an explicit exception: its subscription credential authority is macOS Keychain, which Lean Quota Monitor does not extract directly.

## Troubleshoot UX

Troubleshoot is organized around **ways to make the Provider work**, not exception stacks.

```text
Troubleshoot
→ Errored Built-in Provider
   → Setup Method 1
   → Setup Method 2
   → ...
   → Re-login (first method with a CLI login command)
   → Redacted Debug Info
```

When multiple equivalent Acquisition Paths exist:

```text
Set up any one method.
Lean Quota Monitor uses the first one that works.
```

For an available plan, selecting a method shows only that method's setup, actual lookup target, and current failure. **Each Setup Method shows exactly one Acquisition Path.** An aggregate Provider error may summarize that several paths failed, but it must never replace, merge, or rewrite an individual path failure. An unsupported plan has no Acquisition Path; Troubleshoot shows its Provider-level setup guidance directly. For SecretStorage-backed methods, the same method detail also offers the Set / Replace Key action so a failed or first-time Provider can be recovered without opening the Provider's monitor menu. When a method defines a login command, Troubleshoot also offers Re-login: it runs that command in a VS Code terminal and then offers Refresh. Login commands never contain secrets.

Example:

```text
Codex
├─ 1. Codex login
│  ├─ File PATH: /home/user/.codex/auth.json
│  └─ AUTH_REQUIRED
│
├─ 2. Codex app-server
│  ├─ Executable: codex
│  ├─ Result: Not found in PATH
│  └─ CLI_NOT_FOUND
│
└─ Redacted Debug Info
```

An exhausted valid quota is a valid Provider snapshot with zero remaining allowance; it is not an acquisition failure just because the value is zero.

### Codex: 5-hour limit not shown

[OpenAI Support confirmation](https://community.openai.com/t/has-the-5-hour-usage-session-been-removed-from-codex-cli/1387701/3) — The Codex 5-hour usage limit is temporarily lifted for Plus, Pro, and Business users, so weekly-only quota responses are currently expected.

### Alibaba: the provider asks to log in again

The extension holds no Alibaba credential. The Bailian CLI (`bl`) does, and `bl usage` reads whatever console session the CLI has, so a missing or expired session surfaces as `AUTH_REQUIRED` (`bl` exit code 3). Run Troubleshoot → 🔑 Re-login: it runs `bl auth login --oauth` in a VS Code terminal, then choose **Refresh** in the notification to re-read every Alibaba provider.

OAuth is the CLI's documented login route: one authorization covers the console and OpenAPI management commands, it stays valid for days and renews automatically, and `bl auth status` reports `Aliyun OAuth: configured`. The older `bl auth login --console` route has a one-day session per the installation guide and polling does not extend it; Re-login switches the login route to OAuth (existing credentials can coexist).

| Situation | Command |
| --- | --- |
| CN site (China mainland, `bailian.console.aliyun.com`) | `bl auth login --oauth --console-site domestic` |
| International site (`modelstudio.console.alibabacloud.com`) | `bl auth login --oauth --console-site international` |
| Headless / Remote SSH | `bl auth login --oauth --no-browser`, then paste the callback URL |
| Check what the CLI holds | `bl auth status` |
| Manual check of the raw payload | `bl usage token-plan --output json` |

Without `--console-site` the CLI reuses the saved site (flag → saved config → CN), so Re-login passes no site and re-authenticates whichever site is saved. On a first login or after switching sites, if the saved site is the wrong one run the matching `--console-site` command from the table directly instead — pick the site of the console you signed up for (CN or international). OAuth needs `bl` 2.16.0 or newer: if `bl` reports an unknown option, run `bl update`. AK/SK (`bl auth login --open-api`) is not used: it stores an account-level Alibaba Cloud key in plain text in `~/.bailian/config.json`.

### Claude: disappears from the Status Bar and comes back

Troubleshoot shows `HTTP 429`: the Claude usage endpoint rate-limits frequent polling ([anthropics/claude-code#30930](https://github.com/anthropics/claude-code/issues/30930)). A failed refresh hides Claude from the Status Bar and Hover until the next success (ADR 0001); Troubleshoot shows the last successful value. Most rate limits clear within a few minutes. Consecutive failures delay automatic refreshes with approximately a backoff starting at 60 seconds and doubling up to 15 minutes (never below the refresh interval, and honoring a longer `Retry-After`, capped at one hour), and VS Code windows share the attempt state instead of multiplying the polling rate. Some tokens stay stuck until Claude Code renews them; Refresh retries immediately, and signing in again is the way out. Keep `leanQuotaMonitor.refreshIntervalSeconds` at the default `180` or higher; intervals under 180 seconds raise the 429 risk, 60 seconds most of all.

## Security boundary

Troubleshooting must never expose:

```text
API key values
OAuth/access/refresh tokens
cookies
raw credential-file contents
raw provider response bodies
raw stdout/stderr collected only for debugging
```

Redacted Debug Info uses controlled metadata only:

```text
Provider
Acquisition Path id when applicable
ProviderError code
safe message/detail
updated time
```

The extension intentionally avoids collecting sensitive raw data and attempting to scrub it later.
