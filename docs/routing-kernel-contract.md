# RouteLab L1 Routing Kernel Contract

> Entry module: `routing-kernel.cjs` (zero external dependencies)  
> Scope: L1 only. The kernel is orchestrator-agnostic and contains no hardcoded workflow stage names.

## 1. Factory

```js
const { createRoutingKernel } = require('./routing-kernel.cjs');
const kernel = createRoutingKernel({ ledger, adapters, clock });
```

All dynamic keys (`poolId`, `adapterId`, `budgetGroupId`, `callId`, `meta`) are stored internally in `Map` instances and reject `__proto__`, `constructor`, and `prototype` (`code: 'FORBIDDEN_KEY'`). Finite quotas, token counts, and call counts require safe non-negative integers (`code: 'INVALID_SAFE_INTEGER'`).

## 2. Hook 1 — `advise(taskProfile, budgetContext)`

### Input
- `taskProfile`:
  - `role`: `'proposal' | 'review' | 'implementation' | 'acceptance' | 'general'`
  - `difficulty`: `'low' | 'medium' | 'high'` (default `'medium'`)
  - `criticality`: `'normal' | 'high' | 'blocking'` (default `'normal'`)
  - `dependencyTokens`: safe integer `>= 0` (default `0`)
  - `preferredPool` / `excludePools` / `minAbility` (`0..100`) / `runId` / `reasoningEffort` (optional)
  - `meta`: optional plain object passed through unchanged
- `budgetContext`:
  - `candidates` (optional): `{ poolId, adapterId, budgetGroupId, model, ability, startupTokens, availableEfforts, paramCapabilities, remaining: { calls, tokens }, frozen }`
  - `workflowBudget` / `workflowId` / `workflowLimits` / `resets` / `memory5d` (optional)
  - `budgetView` (optional dual-horizon lookahead):
    - `{ mode: 'explicit_stages', remainingMandatoryStages: [{ role, difficulty?, criticality?, count?, estimatedTokens? }] }`
    - `{ mode: 'envelope_watermark', envelope: { calls: number | null, tokens: number | null }, watermarkRatio?: number }` (`[0, 1]`, default `0.30`)

### Output
- `decision`: `'ALLOW' | 'DEGRADE_OR_REROUTE' | 'HOLD_AND_ESCALATE'`
- `reason`: machine-readable string
- `selection`: `{ adapterId, poolId, budgetGroupId, model, reasoningEffort, maxOutputTokens, paramDelivery, paramDetails, outputContract, collaborationType }` (or `null`)
  - `paramDelivery`: `'native_param' | 'prompt_guard'`
  - `outputContract`: role-scoped compact JSON schema from `ROLE_OUTPUT_CONTRACTS`
- `budgetBreakdown`: `{ viewMode, available: { calls, tokens }, currentStepEstimate: { calls, tokens, inputTokens, outputTokens, fallbackLevel, samples, weight }, mandatoryFutureReserve: { calls, tokens }, reworkAllowance: { calls, tokens }, completionFeasible, watermarkRatio, bottleneck }`
- `stopOptions`: `[]` when feasible, else `['wait_quota_reset', 'switch_budget_group', 'expand_budget']`
- `routingPolicy`: `{ lockedReason, escalated, effortSource }`

## 3. Hook 2 — `reserve(callId, plan)` / `submit(callId, args)` / `settle(callId, receipt)`

- State machine: `reserved -> submitted -> confirmed | manual_estimated | unknown_frozen | not_submitted` (cancelling before submit releases via `not_submitted`).
- `reserve(callId, plan)` accepts an `advise()` result or explicit `{ poolId, tokens, estimate, ... }` and returns `{ ok, status, code, callId }`.
- `submit(callId, args)` atomically marks a reservation submitted and returns a single-use grant token.
- `settle(callId, receipt)` enforces:
  - `receipt.state`: `'confirmed' | 'manual_estimated' | 'unknown_frozen' | 'unknown' | 'not_submitted' | 'released'`
  - CLI boundary: `exitCode === 0` with missing `usage` (or empty output without `usage`) is forced to `unknown_frozen` and never confirms.
  - Learning purity: only `usageSource` in `['official_receipt', 'verified_bill']` sets `learned: true` and updates `memory` / `floors` / `memory5d`.
  - `manual_estimated` maps to `usageSource: 'manual_estimate'` (conservative debit, zero learning).
  - `unknown_frozen` freezes the entire `budgetGroupId` and blocks silent retry.
- Common error codes: `DUPLICATE_CALL_ID`, `IDEMPOTENT_CONFLICT`, `BUDGET_GROUP_FROZEN`, `BUDGET_GROUP_EXHAUSTED`, `REVISION_CHANGED`, `INVALID_SAFE_INTEGER`, `INVALID_USAGE_SOURCE`, `FORBIDDEN_KEY`.

## 4. Hook 3 — `recordQualityFeedback(callId, outcome)`

- Input: `{ passed: boolean, failureType?: 'none' | 'output_truncated' | 'schema_invalid' | 'quality_rejected', blockerCount?: number, runId?, role?, reasoningEffort?, maxOutputTokens? }`.
- Deterministic policy:
  - `output_truncated`: widens `maxOutputTokens` ceiling (`1.35x`, capped at `65536`); steps down `reasoningEffort` only on repeated truncation or near ceiling. Never escalates `reasoningEffort`.
  - `schema_invalid` / `quality_rejected`: escalates and locks `(runId, role)` to `'high'` for the remainder of `runId`.
  - `criticality === 'blocking'` or zero rework call margin locks `'high'` upfront before dispatch.

## 5. Minimal Call Sequence

```js
const plan = kernel.advise({ role: 'review', difficulty: 'medium', runId }, { workflowBudget, budgetView });
if (plan.decision === 'HOLD_AND_ESCALATE') return plan.stopOptions;
const hold = kernel.reserve(callId, plan);
if (!hold.ok) return hold.code;
const grant = kernel.submit(callId, { task });
const receipt = await runWorker({ ...plan.selection, grant });
kernel.settle(callId, { state: receipt.usage ? 'confirmed' : 'unknown_frozen', exitCode: receipt.exitCode, usage: receipt.usage, content: receipt.content });
kernel.recordQualityFeedback(callId, { passed: receipt.passed, failureType: receipt.failureType, blockerCount: receipt.blockerCount });
```

## 6. Reference Implementation & Diagnostics

- Runnable L3 reference example (zero dependencies, offline): `examples/l3-orchestrator-example.cjs` (`node examples/l3-orchestrator-example.cjs`).
- Headless DSH usage-split root-cause note (`@deepseek-ai/dsh 0.3.0-rc.4`): `docs/dsh-usage-root-cause.md`.
