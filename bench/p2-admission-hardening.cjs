'use strict';
// v0.9.3 Admission & Protocol-Loop Hardening regression suite (D-01 through D-05, Gate A/B/C):
// - D-01 / Gate 1: verification.status + per-CLI adapterFingerprint lock (single-CLI invalidation)
// - D-04 / Gate B: contractSpec dry-run (mcode minimax/ vs forbidden minimax_api/) & verifyModelLive 1-shot probe
// - D-03 / Gate A + Gate 4: versioned canonical rawBenchmarks, price anomaly gate (--ack-anomaly), hard-capability enum lock
// - D-02 / Gate C: canary cold-start (low-risk only, <=0.85 cap, wave concurrency=1, graduate at 3, trip at 2) & adapter_fault isolation
// - Incremental recalculatePartition()
// - D-05: pendingEvaluation firstSeenAt / seenCount / stale (>7d) TTL & routelab_status.hasActionablePending
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const A = require('../adapters.cjs');
const MF = require('../model-filter.cjs');
const OPS = require('../registry-ops.cjs');
const R = require('../router.js');
const T = require('../telemetry.cjs');
const { session } = require('../mcp.cjs');
const { openLedger } = require('../ledger.cjs');

const NOW = Date.UTC(2026, 11, 25, 10, 0, 0);

function baseTelemetry(nowMs = NOW) {
  return {
    at: new Date(nowMs).toISOString(),
    agy: {
      state: 'ok',
      plan: 'personal-window',
      selectedGroup: 'Gemini Models',
      groups: ['Gemini Models'],
      models: ['gemini-helium-low', 'gemini-helium-high', 'gemini-4-carbon-high'],
      windows: [
        { group: 'Gemini Models', minutes: 300, remaining: 80, reset: new Date(nowMs + 180 * 60000).toISOString() },
        { group: 'Gemini Models', minutes: 10080, remaining: 80, reset: new Date(nowMs + 5000 * 60000).toISOString() }
      ],
      groupWindows: [],
      capabilities: { model: true, effort: true, structured: true, xhigh: true }
    },
    codex: { state: 'missing', models: [], windows: [] },
    dsh: {
      state: 'ok',
      models: ['deepseek-flash', 'deepseek-v4-pro'],
      capabilities: { headless: true, patch: true, json: true, structured: true },
      protocolCheck: { headless: true, disableToolsVerified: true, officialUsageReceipt: true }
    },
    mcode: {
      state: 'ok',
      version: '0.9.2',
      cliReady: true,
      loginState: 'operator_confirmed',
      models: ['MiniMax-M3.1-Flash', 'MiniMax-M4'],
      quotaMode: 'ledger',
      capabilities: { headless: true, lightweight: true, noPtc: true, maxSteps: true, schema: true, effort: true, model: true, structured: true },
      protocolCheck: { headless: true, disableToolsVerified: true, officialUsageReceipt: true }
    },
    ds: { state: 'noKey', models: [] }
  };
}

function testAdapterContractsAndFingerprints() {
  const fps = A.allAdapterFingerprints();
  for (const id of ['codex', 'agy', 'agyPartner', 'dsh', 'mcode', 'qoder', 'opencode']) {
    assert(/^[a-f0-9]{64}$/.test(fps[id]), 'Missing fingerprint for ' + id);
  }
  assert.equal(fps.agy, fps.agyPartner, 'agyPartner shares base agy adapter fingerprint');
  assert.notEqual(fps.codex, fps.mcode);

  // mcode contract validates minimax/ prefix and rejects forbidden default minimax_api/
  const prevProv = process.env.ROUTELAB_MCODE_PROVIDER;
  try {
    delete process.env.ROUTELAB_MCODE_PROVIDER;
    const mc = A.validateAdapterContract('mcode', 'MiniMax-M3.1-Flash', 'low');
    assert.equal(mc.ok, true, JSON.stringify(mc.errors));
    assert.equal(mc.qualifiedModel, 'minimax/MiniMax-M3.1-Flash');

    // Explicit forbidden prefix check in dry-run contract validator via a temporary adapter
    A.register({
      id: 'tmp_bad_m',
      name: 'TmpBad',
      cli: 'tmpbad',
      kind: 'subscription',
      quotaMode: 'ledger',
      abilities: [80, 80, 80],
      models: ['m1'],
      contractSpec: {
        modelPrefixPattern: '^[a-z0-9_]+/[a-z0-9_.-]+$',
        forbiddenDefaultPrefixes: ['minimax_api/'],
        requiredFlags: ['--model']
      },
      invocation(model, msg) { return { args: ['--model', 'minimax_api/' + model], stdin: msg }; },
      decode() { return { content: 'ok', usage: { input: 1, output: 1, cached: 0, total: 2 } }; }
    });
    const bad = A.validateAdapterContract('tmp_bad_m', 'm1');
    assert.equal(bad.ok, false);
    assert(bad.errors.some(e => e.includes('minimax_api/')));
  } finally {
    if (prevProv === undefined) delete process.env.ROUTELAB_MCODE_PROVIDER;
    else process.env.ROUTELAB_MCODE_PROVIDER = prevProv;
  }

  // CLI --verify-model --dry-run
  const cliPath = path.resolve(__dirname, '../cli.cjs');
  const dry = spawnSync(process.execPath, [cliPath, '--verify-model', 'mcode:MiniMax-M3.1-Flash', '--effort', 'low', '--dry-run'], { encoding: 'utf8', windowsHide: true });
  assert.equal(dry.status, 0, dry.stderr);
  const dryJson = JSON.parse(dry.stdout);
  assert.equal(dryJson.ok, true);
  assert.equal(dryJson.dryRun, true);
  assert.equal(dryJson.contract.qualifiedModel, 'minimax/MiniMax-M3.1-Flash');
}

function testGate1VerificationAndSingleCliInvalidation() {
  const reg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../model-registry.json'), 'utf8'));
  const fps = A.allAdapterFingerprints();

  // Baseline matches fingerprints -> all active pools pass Gate 1
  const okSnap = MF.buildRoutingSnapshot({ telemetry: baseTelemetry(), registry: reg, nowMs: NOW, adapterFingerprints: fps });
  assert(okSnap.pools.mcode.activeFamilies.some(f => f.familyId === 'MiniMax-M3.1-Flash'));
  assert(okSnap.pools.agy.activeFamilies.some(f => f.familyId === 'gemini-helium'));
  assert(okSnap.pools.dsh.activeFamilies.some(f => f.familyId === 'deepseek-flash'));

  // Mutating ONLY mcode's fingerprint invalidates ONLY mcode, leaving agy and dsh intact
  const driftedFps = { ...fps, mcode: 'f'.repeat(64) };
  const driftSnap = MF.buildRoutingSnapshot({ telemetry: baseTelemetry(), registry: reg, nowMs: NOW, adapterFingerprints: driftedFps });
  assert.equal(driftSnap.pools.mcode.activeFamilies.length, 0);
  assert.equal(driftSnap.pools.mcode.enabled, false);
  assert(driftSnap.pools.mcode.excluded.some(x => x.disposition === 'excluded_unverified_adapter' && x.reason === 'adapter_fingerprint_mismatch'));
  assert(driftSnap.pools.agy.activeFamilies.some(f => f.familyId === 'gemini-helium'), 'agy must remain unaffected');
  assert(driftSnap.pools.dsh.activeFamilies.some(f => f.familyId === 'deepseek-flash'), 'dsh must remain unaffected');
}

async function testGateAProposalAndGateBVerifyLive(base) {
  const regPath = path.join(base, 'model-registry.json');
  const snapDir = path.join(base, 'snaps');
  const origRaw = fs.readFileSync(path.resolve(__dirname, '../model-registry.json'), 'utf8');
  fs.writeFileSync(regPath, origRaw, 'utf8');
  const reg = JSON.parse(origRaw);

  const validProp = {
    brand: 'minimax',
    cli: 'mcode',
    verifiedAt: '2026-12-26',
    protocolCheck: { headless: true, disableToolsVerified: true, officialUsageReceipt: true },
    models: [{
      familyId: 'MiniMax-M4.5-Preview',
      vendor: 'minimax',
      pool: 'mcode',
      adapterId: 'mcode',
      slot: 'workhorse',
      status: 'active',
      thinkingMode: 'switchable',
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'low',
      costPer1M: { input: 0.3, output: 1.0, cacheRead: 0.05 },
      quotaWeight: 0.35,
      rawBenchmarks: { terminalBench: { score: 72.5, version: '2026.12' } },
      sources: ['https://www.minimax.io/']
    }]
  };

  // Reject verified status injection in proposal
  const injectVerified = JSON.parse(JSON.stringify(validProp));
  injectVerified.models[0].verification = { status: 'verified', stage: 'graduated', adapterFingerprint: 'a'.repeat(64) };
  assert.equal(MF.validateFactProposal(injectVerified, reg).ok, false);

  // Reject unversioned benchmark or unknown benchmark key
  const unversionedBench = JSON.parse(JSON.stringify(validProp));
  unversionedBench.models[0].rawBenchmarks = { terminalBench: 72.5 };
  assert.equal(MF.validateFactProposal(unversionedBench, reg).ok, false);
  const unknownBench = JSON.parse(JSON.stringify(validProp));
  unknownBench.models[0].rawBenchmarks = { myCustomBench: { score: 99, version: '1.0' } };
  assert.equal(MF.validateFactProposal(unknownBench, reg).ok, false);

  // Price anomaly (>3x same-pool/same-slot peer median) blocks unless ackAnomaly=true
  const anomalyProp = JSON.parse(JSON.stringify(validProp));
  anomalyProp.models[0].costPer1M.output = 9.9; // peer MiniMax-M3.1-Flash output=0.93 -> >10x
  const anomPlan = MF.planFactProposalApply(anomalyProp, reg);
  assert.equal(anomPlan.ok, false);
  assert.equal(anomPlan.anomalyBlocked, true);
  assert(anomPlan.diff.anomalies.length > 0);
  const anomAcked = MF.planFactProposalApply(anomalyProp, reg, { ackAnomaly: true });
  assert.equal(anomAcked.ok, true);

  // Apply valid proposal -> MUST land as unverified / canary and be blocked by Gate 1
  const preview = OPS.applyFactProposal({ proposal: validProp, registryPath: regPath, snapshotDir: snapDir });
  assert.equal(preview.ok, true);
  assert.equal(preview.applied, false);
  const applied = OPS.applyFactProposal({ proposal: validProp, registryPath: regPath, snapshotDir: snapDir, confirmDiff: preview.diffDigest });
  assert.equal(applied.applied, true);
  const afterApply = MF.loadModelRegistry(regPath);
  assert.equal(afterApply.families['MiniMax-M4.5-Preview'].verification.status, 'unverified');
  assert.equal(afterApply.families['MiniMax-M4.5-Preview'].verification.stage, 'canary');

  const telWithNew = baseTelemetry();
  telWithNew.mcode.models.push('MiniMax-M4.5-Preview');
  const blockedSnap = MF.buildRoutingSnapshot({ telemetry: telWithNew, registry: afterApply, nowMs: NOW });
  assert(!blockedSnap.pools.mcode.activeFamilies.some(f => f.familyId === 'MiniMax-M4.5-Preview'));
  assert(blockedSnap.pools.mcode.excluded.some(x => x.familyId === 'MiniMax-M4.5-Preview' && x.disposition === 'excluded_unverified_adapter' && x.reason === 'adapter_unverified'));

  // Gate B: verifyModelLive rejects excess outputTokens, wrong echo, and tool errors
  const overOut = await OPS.verifyModelLive({
    poolId: 'mcode', modelId: 'MiniMax-M4.5-Preview', effort: 'low', registryPath: regPath, snapshotDir: snapDir,
    runner: async () => ({ content: 'ROUTELAB_PROBE_OK', usage: { input: 200, output: 200, cached: 0, total: 400 }, durationMs: 1200 })
  });
  assert.equal(overOut.verified, false);
  assert.equal(overOut.error, 'probe_output_budget_exceeded');

  const badEcho = await OPS.verifyModelLive({
    poolId: 'mcode', modelId: 'MiniMax-M4.5-Preview', effort: 'low', registryPath: regPath, snapshotDir: snapDir,
    runner: async () => ({ content: 'WRONG_TOKEN', usage: { input: 200, output: 12, cached: 0, total: 212 }, durationMs: 800 })
  });
  assert.equal(badEcho.verified, false);
  assert.equal(badEcho.error, 'probe_echo_mismatch');

  const toolErr = await OPS.verifyModelLive({
    poolId: 'mcode', modelId: 'MiniMax-M4.5-Preview', effort: 'low', registryPath: regPath, snapshotDir: snapDir,
    runner: async () => ({ error: 'worker_tool', usage: null, durationMs: 500 })
  });
  assert.equal(toolErr.verified, false);
  assert.equal(toolErr.error, 'worker_tool');

  // Passing 1-shot probe writes verified + stage=canary + adapterFingerprint atomically
  const okVerify = await OPS.verifyModelLive({
    poolId: 'mcode', modelId: 'MiniMax-M4.5-Preview', effort: 'low', registryPath: regPath, snapshotDir: snapDir,
    runner: async () => ({ content: 'ROUTELAB_PROBE_OK', usage: { input: 420, output: 18, cached: 0, total: 438 }, stream: { usageSource: 'completed_responses' }, durationMs: 950 })
  });
  assert.equal(okVerify.ok, true);
  assert.equal(okVerify.verified, true);
  const afterVerify = MF.loadModelRegistry(regPath);
  assert.equal(afterVerify.families['MiniMax-M4.5-Preview'].verification.status, 'verified');
  assert.equal(afterVerify.families['MiniMax-M4.5-Preview'].verification.stage, 'canary');
  assert.equal(afterVerify.families['MiniMax-M4.5-Preview'].verification.adapterFingerprint, A.computeAdapterFingerprint('mcode'));

  const canarySnap = MF.buildRoutingSnapshot({ telemetry: telWithNew, registry: afterVerify, nowMs: NOW });
  const cEntry = canarySnap.pools.mcode.activeFamilies.find(f => f.familyId === 'MiniMax-M4.5-Preview');
  assert(cEntry && cEntry.stage === 'canary', 'Verified new model must enter stage=canary');
}

function testGate4HardCapabilityEnumLock() {
  const fps = A.allAdapterFingerprints();
  const reg = {
    schemaVersion: 2,
    verifiedAt: '2026-12-25',
    retired: [],
    nonAtomicPatterns: ['orchestrator'],
    families: {
      'strong-base': {
        vendor: 'minimax', pool: 'mcode', adapterId: 'mcode', slot: 'workhorse', status: 'active',
        thinkingMode: 'switchable', efforts: ['low'], defaultEffort: 'low',
        contextWindow: 256000, maxOutput: 65536,
        costPer1M: { input: 0.2, output: 0.8, cacheRead: 0.05 }, quotaWeight: 0.3,
        specialties: ['coding'],
        rawBenchmarks: { terminalBench: { score: 75, version: '2026.12' } },
        sources: ['https://example.com/a'],
        verification: { status: 'verified', stage: 'graduated', adapterFingerprint: fps.mcode, verifiedAt: '2026-12-25' }
      },
      'weak-soft-tag': {
        vendor: 'minimax', pool: 'mcode', adapterId: 'mcode', slot: 'workhorse', status: 'active',
        thinkingMode: 'switchable', efforts: ['low'], defaultEffort: 'low',
        contextWindow: 256000, maxOutput: 65536,
        costPer1M: { input: 0.5, output: 2.0, cacheRead: 0.1 }, quotaWeight: 0.5,
        specialties: ['fast_cn_edit', 'super_magic_tag'],
        rawBenchmarks: { terminalBench: { score: 65, version: '2026.12' } },
        sources: ['https://example.com/b'],
        verification: { status: 'verified', stage: 'graduated', adapterFingerprint: fps.mcode, verifiedAt: '2026-12-25' }
      },
      'weak-hard-vision': {
        vendor: 'minimax', pool: 'mcode', adapterId: 'mcode', slot: 'workhorse', status: 'active',
        thinkingMode: 'switchable', efforts: ['low'], defaultEffort: 'low',
        contextWindow: 256000, maxOutput: 65536,
        costPer1M: { input: 0.5, output: 2.0, cacheRead: 0.1 }, quotaWeight: 0.5,
        specialties: ['vision'],
        rawBenchmarks: { terminalBench: { score: 65, version: '2026.12' } },
        sources: ['https://example.com/c'],
        verification: { status: 'verified', stage: 'graduated', adapterFingerprint: fps.mcode, verifiedAt: '2026-12-25' }
      }
    }
  };
  const g = MF.filterPoolModels({
    poolId: 'mcode', adapterId: 'mcode',
    rawModels: ['strong-base', 'weak-soft-tag', 'weak-hard-vision'],
    protocolCheck: { headless: true, disableToolsVerified: true, officialUsageReceipt: true },
    registry: reg,
    adapterFingerprints: fps
  });
  assert(g.standby.some(x => x.familyId === 'weak-soft-tag' && x.dominatedBy === 'strong-base'), 'Soft tag must NOT prevent Pareto dominance');
  assert(g.active.some(x => x.familyId === 'weak-hard-vision'), 'Hard capability enum (vision) MUST be protected');

  // Missing explicit raw windows MUST NOT serve as dominance evidence
  const regMissing = structuredClone(reg);
  for (const id of ['strong-base', 'weak-soft-tag']) {
    delete regMissing.families[id].contextWindow;
    delete regMissing.families[id].maxOutput;
  }
  const gMissing = MF.filterPoolModels({
    poolId: 'mcode', adapterId: 'mcode',
    rawModels: ['strong-base', 'weak-soft-tag'],
    protocolCheck: { headless: true, disableToolsVerified: true, officialUsageReceipt: true },
    registry: regMissing,
    adapterFingerprints: fps
  });
  assert(gMissing.active.some(x => x.familyId === 'weak-soft-tag'), 'Missing raw windows must keep weak-soft-tag active');
  assert(!gMissing.standby.some(x => x.familyId === 'weak-soft-tag'), 'Missing raw windows must not place weak-soft-tag in standby');
  const missCover = MF.satisfiesCapabilityAndWindowCover(regMissing.families['strong-base'], regMissing.families['weak-soft-tag']);
  assert.equal(missCover.ok, false);
  assert.equal(missCover.reason, 'incomparable_missing_raw_window');
}

function testCanaryColdStartAndAdapterFaultIsolation(base) {
  const dir = path.join(base, 'ledger-canary');
  let now = NOW;
  const ledger = openLedger({ dir, env: {}, clock: () => now });

  // 2 consecutive adapter_fault events trip canary WITHOUT polluting abilityResiduals or driftBreaker
  for (let i = 0; i < 2; i++) {
    now += 1000;
    ledger.recordQualityFeedback({
      id: randomUUID() + ':1:1', pool: 'mcode', model: 'MiniMax-Canary', familyId: 'MiniMax-Canary',
      role: 'coding', difficulty: 'easy', effort: 'low', passed: false, priorPassProb: 0.85,
      signalSource: 'explicit_quality', faultKind: 'adapter_fault'
    });
  }
  const vTripped = ledger.view();
  assert.equal(vTripped.canaryStats['MiniMax-Canary'].canaryTripped, true);
  assert.equal(vTripped.abilityResiduals['MiniMax-Canary|coding_exec'], undefined, 'adapter_fault must NOT pollute abilityResiduals');
  assert.equal(vTripped.driftBreaker['MiniMax-Canary'], undefined, 'adapter_fault must NOT pollute driftBreaker');

  // Tripped canary is excluded by Gate 1
  const fps = A.allAdapterFingerprints();
  const cReg = {
    schemaVersion: 2, verifiedAt: '2026-12-25', retired: [], nonAtomicPatterns: ['orchestrator'],
    families: {
      'MiniMax-Canary': {
        vendor: 'minimax', pool: 'mcode', adapterId: 'mcode', slot: 'workhorse', status: 'active',
        thinkingMode: 'switchable', efforts: ['low'], defaultEffort: 'low',
        costPer1M: { input: 0.1, output: 0.3, cacheRead: 0.02 }, quotaWeight: 0.2,
        specialties: ['coding'], rawBenchmarks: { terminalBench: { score: 90, version: '2026.12' } },
        sources: ['https://example.com/c'],
        verification: { status: 'verified', stage: 'canary', adapterFingerprint: fps.mcode, verifiedAt: '2026-12-25' }
      }
    }
  };
  const tel = baseTelemetry();
  tel.mcode.models = ['MiniMax-Canary'];
  const trippedSnap = MF.buildRoutingSnapshot({ telemetry: tel, ledgerView: vTripped, registry: cReg, nowMs: now, adapterFingerprints: fps });
  assert(trippedSnap.pools.mcode.excluded.some(x => x.familyId === 'MiniMax-Canary' && x.reason === 'canary_tripped'));

  // Fresh canary model (0 calls): blocked on hard/highRisk, capped <= 0.85 on low risk, concurrency 1 per wave
  const freshSnap = MF.buildRoutingSnapshot({ telemetry: tel, registry: cReg, nowMs: now, adapterFingerprints: fps });
  const hardWave = R.solveWaveV2([{ text: '重构并发事务', role: 'backend', level: 'hard', highRisk: true, preferredPool: 'mcode' }], freshSnap);
  assert.equal(hardWave.assignments[0], null);

  const twoEasy = R.solveWaveV2([
    { text: '写个小工具函数 A', role: 'coding', level: 'easy', preferredPool: 'mcode' },
    { text: '写个小工具函数 B', role: 'coding', level: 'easy', preferredPool: 'mcode' }
  ], freshSnap);
  assert(twoEasy.assignments[0] && twoEasy.assignments[0].stage === 'canary');
  assert(twoEasy.assignments[0].passProb <= 0.85, 'Canary passProb must be capped <= 0.85');
  assert.equal(twoEasy.assignments[1], null, 'Canary concurrency must be capped at 1 per wave');

  // After 3 confirmed calls -> graduated to active_eligible (no longer capped or concurrency-limited)
  const dir2 = path.join(base, 'ledger-canary-grad');
  const l2 = openLedger({ dir: dir2, env: {}, clock: () => now });
  for (let i = 0; i < 3; i++) {
    now += 1000;
    const id = randomUUID() + ':1:1';
    assert.equal(l2.reserve({ id, pool: 'mcode', tokens: 2000, estimate: 1500, model: 'MiniMax-Canary', familyId: 'MiniMax-Canary' }), 'reserved');
    l2.submit(id, { id: 'mcode' });
    assert.equal(l2.settleCall(id, { state: 'confirmed', tokens: 1200, inputTokens: 900, outputTokens: 300, usageSource: 'official_receipt' }).ok, true);
  }
  const gradSnap = MF.buildRoutingSnapshot({ telemetry: tel, ledgerView: l2.view(), registry: cReg, nowMs: now, adapterFingerprints: fps });
  const gEntry = gradSnap.pools.mcode.activeFamilies.find(f => f.familyId === 'MiniMax-Canary');
  assert.equal(gEntry.stage, 'active_eligible');
  // Negative case: graduating a workhorse/low model removes canary_low_risk_only,
  // but it must still be rejected on hard/highRisk by the pass-probability risk gate.
  const gradHardLow = R.solveWaveV2([{ text: '重构并发事务', role: 'backend', level: 'hard', highRisk: true, preferredPool: 'mcode' }], gradSnap);
  assert.equal(gradHardLow.assignments[0], null);
  assert.equal(gradHardLow.unassignable[0].reason, 'below_min_pass');

  // Positive case: a frontier/high canary is blocked while canary, then admitted on hard/highRisk after 3 confirmed calls.
  const dir3 = path.join(base, 'ledger-canary-grad-frontier');
  const l3 = openLedger({ dir: dir3, env: {}, clock: () => now });
  const fReg = structuredClone(cReg);
  fReg.families['MiniMax-Canary'].slot = 'frontier';
  fReg.families['MiniMax-Canary'].efforts = ['high'];
  fReg.families['MiniMax-Canary'].defaultEffort = 'high';
  const freshFrontier = MF.buildRoutingSnapshot({ telemetry: tel, registry: fReg, nowMs: now, adapterFingerprints: fps });
  const blockedFrontier = R.solveWaveV2([{ text: '重构并发事务', role: 'backend', level: 'hard', highRisk: true, preferredPool: 'mcode' }], freshFrontier);
  assert.equal(blockedFrontier.assignments[0], null);
  assert.equal(blockedFrontier.unassignable[0].reason, 'canary_low_risk_only');
  for (let i = 0; i < 3; i++) {
    now += 1000;
    const id = randomUUID() + ':1:1';
    assert.equal(l3.reserve({ id, pool: 'mcode', tokens: 2000, estimate: 1500, model: 'MiniMax-Canary', familyId: 'MiniMax-Canary' }), 'reserved');
    l3.submit(id, { id: 'mcode' });
    assert.equal(l3.settleCall(id, { state: 'confirmed', tokens: 1200, inputTokens: 900, outputTokens: 300, usageSource: 'official_receipt' }).ok, true);
  }
  const gradFrontier = MF.buildRoutingSnapshot({ telemetry: tel, ledgerView: l3.view(), registry: fReg, nowMs: now, adapterFingerprints: fps });
  const gradHard = R.solveWaveV2([{ text: '重构并发事务', role: 'backend', level: 'hard', highRisk: true, preferredPool: 'mcode' }], gradFrontier);
  assert(gradHard.assignments[0], 'Graduated frontier/high model should serve hard/highRisk tasks');
}

function testIncrementalPartitionAndPendingTtl(base) {
  const reg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../model-registry.json'), 'utf8'));
  const fps = A.allAdapterFingerprints();
  const tel = baseTelemetry();
  const prev = MF.buildRoutingSnapshot({ telemetry: tel, registry: reg, nowMs: NOW, adapterFingerprints: fps });
  const prevAgyRef = JSON.stringify(prev.pools.agy);

  // Recalculate only (mcode, workhorse)
  const next = MF.recalculatePartition({
    prevSnapshot: prev, poolId: 'mcode', slot: 'workhorse', telemetry: tel, registry: reg, nowMs: NOW + 5000, adapterFingerprints: fps
  });
  assert.deepEqual(next.recalculatedPartition.poolId, 'mcode');
  assert.deepEqual(next.recalculatedPartition.slot, 'workhorse');
  assert.equal(JSON.stringify(next.pools.agy), prevAgyRef, 'Unaffected pool must stay identical');

  // Pending evaluation TTL (>7 days -> stale) & hasActionablePending
  const tracker = new Map();
  const t0 = NOW - 8 * 86400000;
  const first = T.detectPendingEvaluation({ codex: { models: ['gpt-9-old'] }, agy: { models: [] }, dsh: { models: [] }, mcode: { models: [] }, seenMap: tracker, nowMs: t0 });
  assert.equal(first.models[0].seenCount, 1);
  assert.equal(first.models[0].stale, false);
  const later = T.detectPendingEvaluation({ codex: { models: ['gpt-9-old'] }, agy: { models: [] }, dsh: { models: [] }, mcode: { models: [] }, seenMap: tracker, nowMs: NOW });
  assert.equal(later.models[0].seenCount, 2);
  assert.equal(later.models[0].stale, true);

  const frStale = MF.buildFactRequests({ registry: reg, nowMs: NOW, telemetry: { pendingEvaluation: later } });
  assert.equal(frStale.hasActionablePending, false, 'Stale >7d pending only must not set hasActionablePending');
  assert.equal(frStale.stalePending.models.length, 1);
  assert.equal(frStale.requests.length, 0);

  const freshModel = T.detectPendingEvaluation({ codex: { models: ['gpt-9-old', 'gpt-9-new'] }, agy: { models: [] }, dsh: { models: [] }, mcode: { models: [] }, seenMap: tracker, nowMs: NOW });
  const mcp = session({ live: true, telemetry: { ...tel, pendingEvaluation: freshModel } });
  mcp({ id: 0, jsonrpc: '2.0', method: 'initialize', params: { protocolVersion: '2025-11-25' } });
  const st = mcp({ id: 1, jsonrpc: '2.0', method: 'tools/call', params: { name: 'routelab_status', arguments: {} } }).result.structuredContent;
  assert.equal(st.hasActionablePending, true);
  assert.equal(st.stalePending.models.length, 1);
}

async function main() {
  const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'rl-p2-adm-'));
  try {
    testAdapterContractsAndFingerprints();
    testGate1VerificationAndSingleCliInvalidation();
    await testGateAProposalAndGateBVerifyLive(base);
    testGate4HardCapabilityEnumLock();
    testCanaryColdStartAndAdapterFaultIsolation(base);
    testIncrementalPartitionAndPendingTtl(base);
    console.log('v0.9.3 · 准入闭环加固（D-01–D-05 / Gate A-C / 指纹锁 / 1-shot 探活 / 金丝雀 / 增量重算 / TTL）全部通过。');
  } finally {
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  }
}
main().catch(err => { console.error(err); process.exitCode = 1; });
