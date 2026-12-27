'use strict';
// Regression coverage for routing, resource accounting and admission.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const R = require('../router.js');
const MF = require('../model-filter.cjs');
const { createRoutingKernel } = require('../routing-kernel.cjs');

const task = { level: 'normal', role: 'coding' };

function makeFamily(name, slot, unit, ability = 90, extra = {}) {
  return {
    familyId: name,
    defaultSlug: name,
    rawIds: [name],
    status: 'active',
    slot,
    ability,
    poolId: 'codex',
    adapterId: 'codex',
    kind: 'subscription',
    quotaMode: 'ledger',
    billingModality: 'ledger_api',
    efforts: ['medium'],
    defaultEffort: 'medium',
    specialties: [],
    costPer1M: { input: unit, output: unit, cacheRead: unit },
    quotaWeight: 1,
    outputVerbosity: 1,
    rawContextWindow: 200000,
    rawMaxOutput: 8000,
    contextWindow: 200000,
    maxOutput: 8000,
    ...extra
  };
}

function makeSnapshot(families, calls, tokens = 100000, extra = {}) {
  const pools = {};
  for (const f of families) {
    const { poolId, adapterId } = f;
    const p = pools[poolId] ??= {
      enabled: true,
      poolId,
      adapterId,
      budgetGroupId: 'shared',
      kind: f.kind || 'subscription',
      quotaMode: f.quotaMode || 'ledger',
      remaining: { calls, tokens },
      activeFamilies: [],
      standbyFamilies: []
    };
    p.activeFamilies.push(f);
  }
  return {
    nowMs: 0,
    workflowBudget: { calls, tokens },
    budgetGroups: { shared: { remaining: { calls, tokens } } },
    pools,
    ...extra
  };
}

function compareQuoteAndActual(baseFam, others, calls, ruleVersion) {
  const snap = makeSnapshot([baseFam, ...others], calls);
  const first = R.rankCandidatesV2(task, snap, { ruleVersion }).ranked[0];
  assert.equal(first.modelId, baseFam.familyId);
  const after = structuredClone(snap);
  for (const balance of [after.workflowBudget, after.pools[first.poolId].remaining, after.budgetGroups.shared.remaining]) {
    balance.calls--;
    balance.tokens -= first.tokens.totalTokens;
  }
  const next = R.escalateCandidateV2(task, first, after, { ruleVersion });
  return { first, next };
}

test('P01/P02/P03/P09 side-by-side: nested quote matches actual escalation & terminates cleanly', () => {
  const base = makeFamily('first', 'workhorse', 1);

  // P01: +0.05 candidate cannot satisfy >= +0.08 jump
  const p01Base = compareQuoteAndActual(base, [makeFamily('plus-five', 'balanced', 10)], 2, 'v1.0.0_baseline');
  assert.equal(p01Base.first.cEscalateTarget, 0.15);
  assert.equal(p01Base.next.reason, 'no_monotonic_jump_candidate');
  const p01New = compareQuoteAndActual(base, [makeFamily('plus-five', 'balanced', 10)], 2, 'v1.1_hardened');
  assert.equal(p01New.first.plannedBackup, null);
  assert.equal(p01New.first.cEscalateTarget, null);
  assert.equal(p01New.next.reason, 'no_monotonic_jump_candidate');

  // P02: calls=1 leaves 0 calls for backup
  const p02Base = compareQuoteAndActual(base, [makeFamily('plus-eight', 'frontier', 10)], 1, 'v1.0.0_baseline');
  assert.equal(p02Base.first.cEscalateTarget, 0.15);
  const p02New = compareQuoteAndActual(base, [makeFamily('plus-eight', 'frontier', 10)], 1, 'v1.1_hardened');
  assert.equal(p02New.first.plannedBackup, null);
  assert.equal(p02New.first.cEscalateTarget, null);
  assert.equal(p02New.next.reason, 'no_monotonic_jump_candidate');

  // P03: quoted backup MUST equal actual selected backup (no 25% low-price vs high-rank mismatch)
  const lowPrice = makeFamily('low-price', 'frontier', 4, 85, { poolId: 'dsh', adapterId: 'dsh' });
  const highRank = makeFamily('high-rank', 'frontier', 5, 100, { poolId: 'mcode', adapterId: 'mcode' });
  const p03Base = compareQuoteAndActual(base, [lowPrice, highRank], 2, 'v1.0.0_baseline');
  assert.equal(p03Base.first.cEscalateTarget, 0.06);
  assert.equal(p03Base.next.assignment.cShadow, 0.075);
  const p03New = compareQuoteAndActual(base, [lowPrice, highRank], 2, 'v1.1_hardened');
  assert.equal(p03New.first.plannedBackup.modelId, p03New.next.assignment.modelId);
  assert.equal(p03New.first.cEscalateTarget, p03New.next.assignment.cShadow);
  assert.equal(p03New.next.stateDriftDelta.backupChanged, false);
  assert.equal(p03New.next.stateDriftDelta.costDelta, 0);

  // P09: no backup -> termination branch uses decoupled unrecovered loss (strictly decreasing in passProb)
  const p09Base = R.rankCandidatesV2(task, makeSnapshot([base], 1), { ruleVersion: 'v1.0.0_baseline' }).ranked[0];
  assert.equal(p09Base.cEscalateTarget, p09Base.cShadow);
  const p09Low = R.rankCandidatesV2(task, makeSnapshot([makeFamily('lo', 'workhorse', 1)], 1), { ruleVersion: 'v1.1_hardened', failureWeight: 1 }).ranked[0];
  const p09High = R.rankCandidatesV2(task, makeSnapshot([makeFamily('hi', 'frontier', 1)], 1), { ruleVersion: 'v1.1_hardened', failureWeight: 1 }).ranked[0];
  assert.equal(p09Low.plannedBackup, null);
  assert.equal(p09Low.cEscalateTarget, null);
  assert(p09High.ecp < p09Low.ecp, 'Higher passProb must strictly reduce ECP when cost is equal and no backup exists');

  // High-risk non-cascadable hard task applies 1.8x default unrecoveredLoss (0.45 * 1.8 = 0.81),
  // while explicit policy.unrecoveredLoss override is honored verbatim.
  const hrTask = { level: 'hard', role: 'review', highRisk: true };
  const hrDef = R.rankCandidatesV2(hrTask, makeSnapshot([makeFamily('hr', 'frontier', 1)], 1), { ruleVersion: 'v1.1_hardened', failureWeight: 1 }).ranked[0];
  const hrExp = R.rankCandidatesV2(hrTask, makeSnapshot([makeFamily('hr', 'frontier', 1)], 1), { ruleVersion: 'v1.1_hardened', failureWeight: 1, unrecoveredLoss: 0.5 }).ranked[0];
  assert.equal(hrDef.risk.allowCascade, false);
  assert(Math.abs((hrDef.ecp - hrDef.expCost) - hrDef.terminalFailProb * 0.81) < 1e-5, `Expected 0.81 loss multiplier, got ecp=${hrDef.ecp}, expCost=${hrDef.expCost}, q=${hrDef.terminalFailProb}`);
  assert(Math.abs((hrExp.ecp - hrExp.expCost) - hrExp.terminalFailProb * 0.5) < 1e-5, `Expected verbatim override 0.5, got ecp=${hrExp.ecp}, expCost=${hrExp.expCost}, q=${hrExp.terminalFailProb}`);
});

test('P04 side-by-side: single-source plannedHold aligns check and virtual debit', () => {
  const base = makeFamily('first', 'workhorse', 1);
  const oldWave = R.solveWaveV2([task, task], makeSnapshot([base], 2, 2500), {
    ruleVersion: 'v1.0.0_baseline',
    constrain: () => ({ tokens: 1000 })
  });
  assert.equal(oldWave.shadowTrace[0].remainingAfter.tokens, 0);
  assert.equal(oldWave.unassignable[0].reason, 'insufficient_budget');

  const newWave = R.solveWaveV2([task, task], makeSnapshot([base], 2, 2500), {
    ruleVersion: 'v1.1_hardened',
    constrain: () => ({ tokens: 1000 })
  });
  assert.equal(newWave.unassignable.length, 0);
  assert.equal(newWave.shadowTrace[0].remainingAfter.tokens, 1500);
  assert.equal(newWave.shadowTrace[1].remainingAfter.tokens, 500);
});

test('Budget pacing: pure phiScarcity, rhoAbs=5 at 20% budget, lookahead lambdaAfterPrimary', () => {
  const base = makeFamily('first', 'workhorse', 1);
  assert.equal(R.phiScarcity(0), 0.15);
  assert.equal(R.phiScarcity(1), 1.0);
  assert.equal(R.phiScarcity(100), 25.0);
  assert.equal(R.phiScarcity(Infinity), 25.0);
  assert(R.phiScarcity(0.5) < R.phiScarcity(1.0) && R.phiScarcity(1.0) < R.phiScarcity(2.0));

  const rhoAbs20 = R.computeAbsoluteScarcity({ remainingTasks: 10, referenceCostUsd: 1.0, remainingBudgetUsd: 2.0 });
  assert.equal(rhoAbs20, 5.0);
  const p20 = R.shadowPriceOf({ kind: 'subscription', quotaMode: 'ledger' }, base, 0, 'neutral', {
    remainingTasks: 10, totalTasks: 10, referenceCostUsd: 1.0, remainingBudgetUsd: 2.0, totalBudgetUsd: 10.0
  });
  assert.equal(p20.rhoAbs, 5.0);
  assert(p20.lambda > 1.0);

  // A tight budget should increase the effective price from the first task.
  const snapPaced = makeSnapshot([base, makeFamily('top', 'frontier', 8)], 2, 100000, {
    simUsdRemaining: 2.0,
    pacing: { remainingTasks: 10, totalTasks: 10, referenceCostUsd: 1.0, remainingBudgetUsd: 2.0, totalBudgetUsd: 10.0 }
  });
  const pacedRes = R.rankCandidatesV2(task, snapPaced, {
    ruleVersion: 'v1.1_hardened',
    minPassProb: 0.5,
    maxCascadeSteps: 1,
    includeTrace: true
  });
  assert.equal(pacedRes.decision, 'ALLOW');
  assert(pacedRes.trace.lambdaCurrent > 1);
  assert(pacedRes.trace.lambdaAfterPrimary >= pacedRes.trace.lambdaCurrent);
});

test('P06/P07/P10/F3 side-by-side: atomic dominance, suicide lock, modality, raw window, dynamic revocation', () => {
  const alpha = makeFamily('alpha', 'balanced', 2);
  const bravo = makeFamily('bravo', 'balanced', 2);

  // P06: incomparable versioned benchmarks (terminalBench vs cweBench)
  const p06Old = MF.filterPoolModels({
    poolId: 'codex', ruleVersion: 'v1.0.0_baseline', enforceVerification: false,
    registry: { families: { alpha: { ...alpha, rawBenchmarks: { terminalBench: { score: 90, version: '4.1' } } }, bravo: { ...bravo, rawBenchmarks: { cweBench: { score: 80, version: '1' } } } }, retired: [], nonAtomicPatterns: [] },
    rawModels: ['alpha', 'bravo']
  });
  assert.deepEqual(p06Old.standby.map(f => f.familyId), ['bravo']);
  const p06New = MF.filterPoolModels({
    poolId: 'codex', ruleVersion: 'v1.1_hardened', enforceVerification: false,
    registry: { families: { alpha: { ...alpha, rawBenchmarks: { terminalBench: { score: 90, version: '4.1' } } }, bravo: { ...bravo, rawBenchmarks: { cweBench: { score: 80, version: '1' } } } }, retired: [], nonAtomicPatterns: [] },
    rawModels: ['alpha', 'bravo']
  });
  assert.equal(p06New.standby.length, 0);
  assert.deepEqual(p06New.active.map(f => f.familyId).sort(), ['alpha', 'bravo']);

  // P07: legacy with extra vision/larger window MUST stay active under v1.1_hardened
  const p07Old = MF.filterPoolModels({
    poolId: 'codex', ruleVersion: 'v1.0.0_baseline', enforceVerification: false,
    registry: { families: { alpha, bravo: { ...bravo, status: 'legacy', specialties: ['vision'], contextWindow: 1000000 } }, retired: [], nonAtomicPatterns: [] },
    rawModels: ['alpha', 'bravo']
  });
  assert.deepEqual(p07Old.standby.map(f => f.familyId), ['bravo']);
  const p07New = MF.filterPoolModels({
    poolId: 'codex', ruleVersion: 'v1.1_hardened', enforceVerification: false,
    registry: { families: { alpha, bravo: { ...bravo, status: 'legacy', specialties: ['vision'], contextWindow: 1000000 } }, retired: [], nonAtomicPatterns: [] },
    rawModels: ['alpha', 'bravo']
  });
  assert.equal(p07New.standby.length, 0);
  assert(p07New.active.some(f => f.familyId === 'bravo' && f.activatedFromStandby === true));

  // P10: canary NEVER globally dominates graduated
  const fact = (id, score, stage) => makeFamily(id, 'frontier', 2, 90, {
    rawBenchmarks: { terminalBench: { score, version: '4.1' } },
    verification: { status: 'verified', adapterFingerprint: 'synthetic', stage }
  });
  const stable = fact('stable', 80, 'graduated');
  const trial = fact('trial', 90, 'canary');
  const p10Old = MF.filterPoolModels({
    poolId: 'codex', ruleVersion: 'v1.0.0_baseline', enforceVerification: true,
    adapterFingerprints: { codex: 'synthetic' },
    registry: { families: { stable, trial }, retired: [], nonAtomicPatterns: [] },
    rawModels: ['stable', 'trial']
  });
  assert.deepEqual(p10Old.standby.map(f => f.familyId), ['stable']);
  const p10New = MF.filterPoolModels({
    poolId: 'codex', ruleVersion: 'v1.1_hardened', enforceVerification: true,
    adapterFingerprints: { codex: 'synthetic' },
    registry: { families: { stable, trial }, retired: [], nonAtomicPatterns: [] },
    rawModels: ['stable', 'trial']
  });
  assert.equal(p10New.standby.length, 0);
  const p10HighRisk = R.rankCandidatesV2({ ...task, highRisk: true }, makeSnapshot(p10New.active, 2), { ruleVersion: 'v1.1_hardened' });
  assert.equal(p10HighRisk.decision, 'ALLOW');
  assert.equal(p10HighRisk.ranked[0].familyId, 'stable');

  // Same-family suicide lock: low cannot dominate high when only family-level benchmark exists
  const lowUnit = { ...alpha, effort: 'low', costPer1M: { input: 1, output: 1, cacheRead: 0.1 }, rawBenchmarks: { terminalBench: { score: 85, version: '4.1' } } };
  const highUnit = { ...alpha, effort: 'high', costPer1M: { input: 2, output: 2, cacheRead: 0.2 }, rawBenchmarks: { terminalBench: { score: 85, version: '4.1' } } };
  const suicideCheck = MF.compareAtomicDominance(lowUnit, highUnit);
  assert.equal(suicideCheck.dominates, false);
  assert.equal(suicideCheck.reason, 'incomparable_same_family_no_per_effort_benchmark');

  // Cross-billing modality protection
  const crossMod = MF.compareAtomicDominance(
    { ...lowUnit, effort: 'medium', familyId: 'a', billingModality: 'live_sub' },
    { ...highUnit, effort: 'medium', familyId: 'b', billingModality: 'ledger_api' }
  );
  assert.equal(crossMod.dominates, false);
  assert.equal(crossMod.reason, 'incomparable_cross_billing_modality');

  // Missing raw window protection
  const noWin = MF.compareAtomicDominance(
    { ...lowUnit, effort: 'medium', familyId: 'a', rawContextWindow: null },
    { ...highUnit, effort: 'medium', familyId: 'b', rawContextWindow: 200000 }
  );
  assert.equal(noWin.dominates, false);
  assert.equal(noWin.reason, 'incomparable_missing_raw_window');

  // Dynamic witness revocation (F3): when witness is blocked by highRisk, standby revives
  const dom = makeFamily('dom', 'frontier', 1, 90, { rawBenchmarks: { terminalBench: { score: 90, version: '4.1' } } });
  const sub = makeFamily('sub', 'frontier', 3, 90, { rawBenchmarks: { terminalBench: { score: 80, version: '4.1' } } });
  const filtRev = MF.filterPoolModels({
    poolId: 'codex', ruleVersion: 'v1.1_hardened', enforceVerification: false,
    registry: { families: { dom, sub }, retired: [], nonAtomicPatterns: [] },
    rawModels: ['dom', 'sub']
  });
  assert.deepEqual(filtRev.standby.map(f => f.familyId), ['sub']);
  const revSnap = makeSnapshot(filtRev.active, 2);
  revSnap.pools.codex.standbyFamilies = filtRev.standby;
  // Make witness ineligible via constrain -> sub MUST revive dynamically!
  const revived = R.rankCandidatesV2(task, revSnap, {
    ruleVersion: 'v1.1_hardened',
    includeTrace: true,
    constrain: ({ family }) => family.familyId === 'dom' ? null : {}
  });
  assert.equal(revived.decision, 'ALLOW');
  assert.equal(revived.ranked[0].familyId, 'sub');
  assert(revived.dominatedRevokedIds.includes('codex|sub|medium'));
  assert(revived.trace.dominatedRevokedIds.includes('codex|sub|medium'));
});

test('P08: pre-screen threshold injection and lockThresholds', () => {
  const top = makeFamily('top', 'frontier', 1);
  const locked = ['value', 'balanced', 'quality'].map(mode =>
    R.rankCandidatesV2(task, makeSnapshot([top], 2), { ruleVersion: 'v1.1_hardened', mode, minPassProb: 0.72, clampFloor: 0.60, includeTrace: true })
  );
  for (const res of locked) {
    assert.equal(res.trace.effectiveThreshold, 0.72);
    assert.equal(res.trace.clampFloor, 0.60);
    assert.equal(res.ranked[0].minPassAdj, 0.72);
  }
});

test('F1: K=2 nested ECP is strictly linear in failureWeight (no w^2) & 4-way failure isolation', () => {
  const c1 = makeFamily('c1', 'economy', 1);
  const c2 = makeFamily('c2', 'specialist', 2);
  const c3 = makeFamily('c3', 'frontier', 4);
  const snap = makeSnapshot([c1, c2, c3], 4, 200000);
  const evalAtW = w => R.rankCandidatesV2(task, snap, {
    ruleVersion: 'v1.1_hardened',
    minPassProb: 0.40,
    maxCascadeSteps: 2,
    failureWeight: w,
    verifyCost: 0.01,
    reworkCost: 0.05,
    unrecoveredLoss: 1.0
  }).ranked.find(r => r.familyId === 'c1');
  const r0 = evalAtW(0), r1 = evalAtW(1), r2 = evalAtW(2);
  const d01 = +(r1.ecp - r0.ecp).toFixed(6);
  const d12 = +(r2.ecp - r1.ecp).toFixed(6);
  assert(Math.abs(d01 - d12) < 1e-5, `Expected linear ECP in w, got d01=${d01}, d12=${d12}`);
  assert.equal(r1.plannedBackup.familyId, 'c2');
  assert(Math.abs(r1.terminalFailProb - (1-0.68)*(1-0.82)*(1-0.93)) < 1e-6);
  // 4-way failure isolation: truncated/format/protocol do NOT enter quality cascade
  for (const [ft, expectedClass] of [['output_truncated', 'output_truncated'], ['format_error', 'format_error'], ['protocol_error', 'protocol_error']]) {
    const res = R.escalateCandidateV2(task, { ...r1, cascadeStep: 0, failure: { failureType: ft } }, snap, { ruleVersion: 'v1.1_hardened' });
    assert.equal(res.ok, false);
    assert.equal(res.nonQualityFailure, true);
    assert.equal(res.failureClass, expectedClass);
    assert.equal(res.cascadeStep, 0);
  }
});

test('F4: createBudgetTrackerV11 enforces conservation, unknown_frozen, and overdraft hard-stop', () => {
  const tracker = R.createBudgetTrackerV11({
    initialCalls: 4, initialTokens: 10000, initialUsd: 1.00,
    mandatoryReserve: { calls: 1, tokens: 1000, usd: 0.10 }
  });
  assert.deepEqual(tracker.effectiveAvailable(), { calls: 3, tokens: 9000, usd: 0.90 });

  // Reserve & abort releases cleanly
  assert.equal(tracker.reserve('h0', { calls: 1, tokens: 1000, usd: 0.20, budgetGroupId: 'g1' }).ok, true);
  assert.equal(tracker.effectiveAvailable().usd, 0.70);
  assert.equal(tracker.abort('h0').ok, true);
  assert.equal(tracker.effectiveAvailable().usd, 0.90);

  // unknown_frozen retains hold & freezes group
  assert.equal(tracker.reserve('h1', { calls: 1, tokens: 1000, usd: 0.20, budgetGroupId: 'g1' }).ok, true);
  assert.equal(tracker.freezeUnknown('h1').ok, true);
  assert.equal(tracker.reserve('h2', { calls: 1, tokens: 500, usd: 0.10, budgetGroupId: 'g1' }).reason, 'budget_group_frozen');
  assert.equal(tracker.abort('h1').reason, 'hold_frozen_unknown');

  // Overdraft hard-stop on another group preserves exact overdraftUsd (never truncated) and halts
  const t2 = R.createBudgetTrackerV11({ initialCalls: 5, initialTokens: 10000, initialUsd: 1.00 });
  assert.equal(t2.reserve('c1', { calls: 1, tokens: 1000, usd: 0.40 }).ok, true);
  const cm = t2.commit('c1', { calls: 1, tokens: 2000, usd: 1.35 });
  assert.equal(cm.halted, true);
  assert.equal(cm.haltReason, 'budget_overdraft');
  assert.equal(cm.overdraftUsd, 0.35);
  assert.equal(t2.reserve('c2', { calls: 1, tokens: 100, usd: 0.01 }).ok, false);

  // Caller snapshot must remain completely untouched by virtual holds
  const snap = makeSnapshot([makeFamily('a', 'balanced', 1), makeFamily('b', 'frontier', 3)], 3, 50000, {
    simUsdRemaining: 5.0,
    pacing: { remainingTasks: 5, totalTasks: 5, referenceCostUsd: 1.0, remainingBudgetUsd: 5.0, totalBudgetUsd: 5.0 }
  });
  const before = JSON.stringify(snap);
  R.rankCandidatesV2(task, snap, { ruleVersion: 'v1.1_hardened', maxCascadeSteps: 2 });
  assert.equal(JSON.stringify(snap), before);
});

test('Stable local ranking and cost estimates across candidate permutations', () => {
  const families = [makeFamily('m1', 'economy', 1), makeFamily('m2', 'specialist', 2), makeFamily('m3', 'frontier', 4)];
  const run = list => R.rankCandidatesV2(task, makeSnapshot(list, 3), { minPassProb: 0.50, includeTrace: true });
  const forward = run(families), reverse = run([...families].reverse());
  assert.equal(forward.ranked.length, 3);
  assert.equal(forward.trace.costEstimateSource, 'registry_list_usd');
  assert.deepEqual(forward.ranked, reverse.ranked);
  assert.deepEqual(forward.trace.selectedPrimary, reverse.trace.selectedPrimary);
  assert.deepEqual(forward.trace.plannedBackup, reverse.trace.plannedBackup);
});

test('Local trace completeness & non-intrusion via routing-kernel', () => {
  const kernel = createRoutingKernel();
  const captured = [];
  const defaultOut = kernel.advise({ role: 'review', difficulty: 'medium', runId: 'trace-check' }, {
    mode: 'offline_sim',
    candidates: [{ poolId: 'codex', adapterId: 'codex', budgetGroupId: 'codex', model: 'fixture-a', ability: 90 }],
    workflowBudget: { calls: 4, tokens: 100000 },
    onTrace: t => captured.push(t)
  });
  assert.equal(defaultOut.trace, undefined, 'Default advise return shape must stay non-invasive when includeTrace is unset');
  assert.equal(captured.length, 1);
  for (const field of [
    'ruleVersion',
    'rawThreshold', 'modeAdjustedThreshold', 'clampFloor', 'effectiveThreshold',
    'dominatedRevokedIds', 'rejectReasonByCandidate',
    'priorValueByCandidate', 'costEstimateSource', 'rhoAbs', 'lambdaCurrent', 'lambdaAfterPrimary',
    'expCostByCandidate', 'terminalFailProbByCandidate', 'ecpByCandidate',
    'selectedPrimary', 'plannedBackup', 'quoteLowerBound',
    'plannedHold'
  ]) {
    assert(Object.hasOwn(captured[0], field), 'Missing DecisionTraceV11 field: ' + field);
  }
});
