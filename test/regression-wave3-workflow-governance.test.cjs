'use strict';
// Wave 3 regression suite: workflow lookahead budget (#09), payload capacity & EN risk (#15/#18),
// 5D memory/estimation unification, output governance & 4-way error taxonomy,
// incremental rework context & round closure & scheduling rationale, and model profile startup loading.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const { openLedger, consume } = require('../ledger.cjs');
const { openWorkflowStore, hash } = require('../workflow-store.cjs');
const WF = require('../workflow.cjs');
const B = require('../bridge.cjs');

function makeTemp(t) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'rl-wave3-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

function makeTelemetry(overrides = {}) {
  const future = new Date(Date.now() + 3600_000).toISOString();
  const wins = (remaining = 90) => [300, 10080].map(minutes => ({ minutes, remaining, reset: future }));
  return {
    at: new Date().toISOString(),
    codex: {
      state: 'ok',
      models: ['gpt-6.1-terra', 'gpt-6.3-astra'],
      windows: wins(90),
      capabilities: { model: true, effort: true, structured: true },
      ...overrides.codex
    },
    agy: {
      state: 'ok',
      models: ['gemini-4-neon-low', 'gemini-4-neon-high', 'gemini-helium-high'],
      windows: wins(85),
      capabilities: { model: true, effort: true, structured: true },
      ...overrides.agy
    },
    ds: { state: 'noKey', models: [], ...overrides.ds },
    ...overrides.extra
  };
}

function createWorkflowRig(t, { calls = 10, tokens = 260000, level = 'normal', highRisk = false, request = 'Build a modular local utility', telemetry, worker, authorize, allowPartialPhases } = {}) {
  const base = makeTemp(t);
  const workflowId = randomUUID();
  const scope = { workflowId, workflowLimits: { calls, tokens } };
  const store = openWorkflowStore({ base, workflowId });
  const createEvent = {
    type: 'create', ...scope, requestHash: hash(request),
    privacy: 'any', level, highRisk, zeroDependencies: true,
    ...(allowPartialPhases !== undefined ? { allowPartialPhases } : {})
  };
  store.append(0, createEvent);
  const ledger = openLedger({ dir: path.join(base, 'ledger'), env: {} });
  const seen = [];
  const authFn = authorize ?? (plan => ({
    batchId: plan.batchId,
    consents: plan.decisions.map(d => ({ workflowId: plan.workflowId, branchId: d.branchId, grant: d.grant }))
  }));
  const runner = WF.createWave({
    store, ledger,
    scan: async () => telemetry ?? makeTelemetry(),
    authorize: authFn,
    work: async args => {
      assert.equal(consume(args.grant, args), true);
      args.onSubmission(true);
      seen.push(args);
      if (worker) return worker(args, seen.length);
      return { content: 'proposal ' + seen.length, usage: { input: 200, output: 100, total: 300 } };
    }
  });
  return { base, workflowId, scope, store, ledger, seen, runner, request };
}

test('3.1 #09 2-call budget workflow is intercepted before confirmation with 3-tier token range', async t => {
  const rig = createWorkflowRig(t, { calls: 2, tokens: 260000 });
  const res = await rig.runner.preview(rig.request);
  assert.equal(res.state, 'budget_stop');
  assert.equal(res.decision, 'HOLD_AND_ESCALATE');
  assert.equal(res.reason, 'insufficient_workflow_budget');
  assert.equal(res.lookahead.minCalls, 6);
  assert.equal(res.lookahead.currentCalls, 2);
  assert.equal(res.lookahead.futureCalls, 4);
  assert.equal(res.lookahead.feasible, false);
  assert.equal(res.lookahead.bottleneck, 'calls');
  assert.equal(res.shortfall.calls, 4);
  assert.ok(res.lookahead.tokens.low <= res.lookahead.tokens.expected);
  assert.ok(res.lookahead.tokens.expected <= res.lookahead.tokens.high);
  assert.deepEqual(res.options, ['expand_budget', 'terminate', 'partial_phase_only']);
  assert.equal(rig.seen.length, 0);
  assert.equal(rig.ledger.view().revision, 0);
});

test('3.1 #09 expand_budget unblocks P1 preview; partialPhaseOnly and cancel also work', async t => {
  // Expand budget path
  const rig = createWorkflowRig(t, { calls: 2, tokens: 260000 });
  const blocked = await rig.runner.preview(rig.request);
  assert.equal(blocked.state, 'budget_stop');
  const expanded = rig.store.append(rig.store.snapshot().revision, {
    type: 'expand_budget', workflowLimits: { calls: 6, tokens: 260000 }
  });
  assert.equal(expanded.workflowLimits.calls, 6);
  const okPlan = await rig.runner.preview(rig.request);
  assert.equal(okPlan.state, 'awaiting_confirmation');
  assert.equal(okPlan.lookahead.minCalls, 6);
  assert.equal(okPlan.lookahead.feasible, true);
  assert.equal(rig.seen.length, 0);

  // Explicit partialPhaseOnly path
  const partialRig = createWorkflowRig(t, { calls: 2, tokens: 260000 });
  const partialPlan = await partialRig.runner.preview(partialRig.request, { partialPhaseOnly: true });
  assert.equal(partialPlan.state, 'awaiting_confirmation');
  assert.equal(partialPlan.lookahead.allowPartialPhases, true);
  assert.equal(partialPlan.lookahead.minCalls, 6);
  assert.equal(partialRig.seen.length, 0);

  // Terminate path
  const cancelRig = createWorkflowRig(t, { calls: 2, tokens: 260000 });
  const cancelBlocked = await cancelRig.runner.preview(cancelRig.request);
  assert.equal(cancelBlocked.state, 'budget_stop');
  const cancelled = cancelRig.store.append(cancelRig.store.snapshot().revision, { type: 'cancel' });
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(cancelRig.seen.length, 0);
});

test('3.1 #09 bridge.previewWorkflow always includes minFirstPassCalls=6, tokenRange, shortfall and options', t => {
  const base = makeTemp(t);
  const ledger = openLedger({ dir: path.join(base, 'ledger'), env: {} });
  const scope = { workflowId: randomUUID(), workflowLimits: { calls: 2, tokens: 260000 } };
  const nodes = ['proposals', 'proposals', 'plan_review', 'plan_review', 'implementation', 'acceptance']
    .map((phase, i) => ({ phase, pool: i % 2 ? 'agy' : 'codex', level: 'normal', estimate: 2000 }));
  const preview = B.previewWorkflow(ledger, scope, nodes);
  assert.equal(preview.executed, false);
  assert.equal(preview.minFirstPassCalls, 6);
  assert.ok(preview.tokenRange.low <= preview.tokenRange.expected);
  assert.ok(preview.tokenRange.expected <= preview.tokenRange.high);
  assert.equal(preview.shortfall.calls, 4);
  assert.deepEqual(preview.options, ['expand_budget', 'terminate', 'partial_phase_only']);
  assert.equal(preview.lookahead.feasible, false);
  assert.equal(preview.lookahead.bottleneck, 'calls');
});
