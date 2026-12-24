# DSH `missing_usage` Root-Cause Analysis (`@deepseek-ai/dsh 0.3.0-rc.4`)

## 1. Observed Live Symptom

During controlled live trials (`v0.9.0` and `v0.9.1`), headless `dsh --profile headless --patch worker.patch.yml --json -` invocations intermittently settled as `missing_usage` / `unknown_frozen` despite exiting with `exitCode === 0` and returning complete response text:

- `v0.9.0` (`D:\App-Data\RouteLab-v09-trial\`): **6 / 14** calls (`43%`) hit `missing_usage`, concentrated on repeated warm-prompt runs.
- `v0.9.1` (`D:\App-Data\RouteLab-v091-trial\`): **2 / 4** `dsh` calls (`50%`, Run 2 and Run 3) exited with `exitCode === 0`, `outputPresent: true`, and `decoderDiagnostic.reason === 'missing_step_usage'`.

## 2. Source-Verified Root Causes

Direct inspection of the installed `@deepseek-ai/dsh 0.3.0-rc.4` source revealed two distinct causes:

### Cause 1 (Primary) — Anthropic-Style Cached Token Split Rejected by `normalizeUsage()`
- Source: `@deepseek-ai/dsh-llm-deepseek/src/translate.ts:173`
  ```ts
  usage.totalTokens = usage.inputTokens + usage.outputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
  ```
- DeepSeek Harness speaks the Anthropic Messages protocol, where `inputTokens` counts **uncached input only**, excluding `cacheReadTokens` and `cacheWriteTokens`.
- Previously, `adapters.cjs:tokens()` passed those raw fields directly to `normalizeUsage()`, which enforces OpenAI semantics (`cached <= input`).
- Whenever prompt cache hit exceeded **50%** (`cacheReadTokens > inputTokens`), `normalizeUsage()` returned `null`. `dsh.decode()` then misreported the valid official receipt as `missing_step_usage`, forcing `unknown_frozen`.
- This explains why cold Run 1 succeeded (`input: 2719, cached: 256` passed `256 <= 2719`, though `totalTokens: 29155` slightly differed from OpenAI semantics), whereas warm repeated Run 2 & Run 3 failed once cache reads dominated `inputTokens`.

### Cause 2 (Secondary) — Hidden Retries Strip `step_end.usage`
- Source: `@deepseek-ai/dsh-base/cordis.patch.yml:99` mounts `llm-retry` enabled by default in the base profile.
- Source: `@deepseek-ai/dsh-headless/src/json-stream.ts:206-286` (`addUsage()`) marks `complete = false` if any failed attempt omitted a usage frame, causing `step_end` to omit `usage` entirely even when a subsequent retry succeeds.
- Because RouteLab prohibits silent retries inside worker adapters, leaving `llm-retry` active both risked hidden unbudgeted requests and masked official receipts.

## 3. Mitigations Implemented in `adapters.cjs`

1. **`dshTokens()` dual-format normalization**:
   - When `rawInput + rawOutput + cacheRead + cacheWrite === rawTotal` (or `rawTotal === null`) with non-zero cache tokens, converts Anthropic-style uncached input into canonical RouteLab totals (`input = rawInput + cacheRead + cacheWrite`, `cached = cacheRead`, `total = splitTotal`).
   - Otherwise falls back to strict `tokens(u)` so OpenAI-style callers and tampered/mismatched receipts (e.g., `cached > input` with `total === input + output`) remain rejected.
2. **Disable `llm-retry` in `DSH_DISABLED_PLUGINS`**:
   - Ensures `dshPatch()` disables `@deepseek-ai/dsh-llm-retry` so failed attempts surface directly to RouteLab instead of triggering silent hidden retries that drop `step_end.usage`.
3. **Sharper decoder diagnostics**:
   - `dsh.decode()` now separates `missing_step_usage` (absent `s.usage` field) from `invalid_step_usage` (`s.usage` present but failed normalization), recording both `missingUsageSteps` and `invalidUsageSteps`.

## 4. Compatibility

- OpenAI-style `tokens()` validation (including `bench/workers.cjs` and `bench/adapters.cjs`) is completely unchanged.
- `exitCode === 0` with genuinely missing or invalid usage still strictly transitions to `unknown_frozen`.
