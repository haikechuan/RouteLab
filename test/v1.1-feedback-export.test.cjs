'use strict';
// Offline acceptance suite (Batch 1: T1-T10) for RouteLab v1.1 Feedback Export Module.
// Verifies strict allowlists, k-anonymity (k_min=3 + anti-single-bucket differencing),
// 3-state/source separation, 5D effort folding disclosures, feedback coverage without
// default-pass, adapter_fault isolation, counterfactual dual-frontier pricing,
// Batch 1 rework placeholder & local feedback channel, zero ledger mutation, sensitive-content
// fail-closed scanning, CLI strict parsing, window filtering, and byte-level determinism.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');

const { openLedger } = require('../ledger.cjs');
const { toEffort5D } = require('../execution.cjs');
const FE = require('../feedback-export.cjs');

const CLI_PATH = path.resolve(__dirname, '../cli.cjs');
const NOW_MS = Date.UTC(2026, 11, 28, 12, 0, 0);

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'rl-fb-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

function makeCallId(planId, taskIdx = 1, attempt = 1) {
  return `${planId}:${taskIdx}:${attempt}`;
}

function runConfirmedCall(ledger, {
  id,
  pool = 'codex',
  model = 'gpt-6.2-sol',
  familyId,
  tokens = 10000,
  estimate = 10000,
  apiCents = 0,
  usageSource = 'official_receipt',
  inputTokens,
  outputTokens,
  role = 'implementation',
  difficulty = 'medium',
  reasoningEffort = 'medium'
}) {
  const status = ledger.reserve({
    id, pool, tokens, estimate, apiCents, model, familyId, role, difficulty, reasoningEffort
  });
  assert.equal(status, 'reserved', `reserve failed for ${pool}/${model}`);
  ledger.submit(id, { id: pool, model, effort: reasoningEffort, task: 't' });
  const settled = ledger.settleCall(id, {
    state: 'confirmed',
    tokens,
    apiCents,
    usageSource,
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {})
  });
  assert.equal(settled.ok, true);
}

function hashDirSnapshot(dir) {
  const map = {};
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const buf = fs.readFileSync(full);
    map[name] = createHash('sha256').update(buf).digest('hex');
  }
  return map;
}

function runCli(args, env = {}) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, ...env }
  });
}

test('T1: strict enum allowlist maps custom pool and custom model to other with zero leakage', () => {
  withTempDir(base => {
    const ledgerDir = path.join(base, 'ledger');
    let now = NOW_MS;
    const ledger = openLedger({
      dir: ledgerDir,
      clock: () => now,
      limits: { calls: 50, tokens: 1000000, apiCents: 1000 },
      poolGroups: { acme_secret_pool: 'acme_secret_pool' }
    });
    for (let i = 0; i < 6; i++) {
      now += 1000;
      runConfirmedCall(ledger, {
        id: makeCallId(randomUUID(), 1, 1),
        pool: i < 3 ? 'acme_secret_pool' : 'codex',
        model: i < 3 ? 'corp-llm-99' : 'gpt-6.2-sol',
        familyId: i < 3 ? 'corp-llm-99' : 'gpt-6.2-sol',
        tokens: 1000,
        estimate: 1000,
        inputTokens: 700,
        outputTokens: 300
      });
    }
    const res = FE.exportFeedbackToDir({ localDetails: true, ledgerDir, nowMs: now });
    assert.doesNotMatch(res.jsonText, /acme_secret_pool|corp-llm-99/);
    assert.doesNotMatch(res.mdText, /acme_secret_pool|corp-llm-99/);
    const otherRow = res.report.distributions.byPoolFamily.rows.find(r => r.pool === 'other' && r.familyId === 'other');
    assert(otherRow && otherRow.calls === 3);
    assert.equal(res.report.counterfactualSimulation.unpricedConfirmedCalls, 3);
    assert.equal(res.report.counterfactualSimulation.unpricedConfirmedTokens, 3000);
    assert.equal(res.report.counterfactualSimulation.pricedCalls, 3);
  });
});

test('T2: k-anonymity merges <3 buckets, prevents single-bucket differencing, and suppresses tiny tables', () => {
  // [1, 2, 10] -> [10, other_low_freq:3]
  const m1 = FE.applyKAnonymity([
    { pool: 'codex', familyId: 'gpt-6.2-sol', calls: 10, confirmedTokens: 10000 },
    { pool: 'agy', familyId: 'gemini-helium', calls: 2, confirmedTokens: 2000 },
    { pool: 'dsh', familyId: 'deepseek-flash', calls: 1, confirmedTokens: 1000 }
  ], ['pool', 'familyId'], ['calls', 'confirmedTokens'], 3);
  assert.equal(m1.suppressedForSmallSample, false);
  assert.equal(m1.suppressedBucketCount, 2);
  assert.equal(m1.rows.length, 2);
  assert.equal(m1.rows[0].calls, 10);
  assert.equal(m1.rows[1].pool, 'other_low_freq');
  assert.equal(m1.rows[1].calls, 3);
  assert.equal(m1.rows[1].confirmedTokens, 3000);

  // [1, 4, 10] -> anti-single-bucket differencing absorbs 4 into other_low_freq:5
  const m2 = FE.applyKAnonymity([
    { pool: 'codex', familyId: 'gpt-6.2-sol', calls: 10, confirmedTokens: 10000 },
    { pool: 'agy', familyId: 'gemini-helium', calls: 4, confirmedTokens: 4000 },
    { pool: 'dsh', familyId: 'deepseek-flash', calls: 1, confirmedTokens: 1000 }
  ], ['pool', 'familyId'], ['calls', 'confirmedTokens'], 3);
  assert.equal(m2.suppressedForSmallSample, false);
  assert.equal(m2.suppressedBucketCount, 2);
  assert.equal(m2.rows.length, 2);
  assert.equal(m2.rows[0].calls, 10);
  assert.equal(m2.rows[1].calls, 5);

  // [1, 1] -> total < k_min -> entire table suppressed
  const m3 = FE.applyKAnonymity([
    { pool: 'codex', familyId: 'gpt-6.2-sol', calls: 1, confirmedTokens: 1000 },
    { pool: 'agy', familyId: 'gemini-helium', calls: 1, confirmedTokens: 1000 }
  ], ['pool', 'familyId'], ['calls', 'confirmedTokens'], 3);
  assert.equal(m3.suppressedForSmallSample, true);
  assert.equal(m3.rows.length, 0);

  // [1, 3] -> cannot keep 3 without exposing single small bucket 1 -> entire table suppressed
  const m4 = FE.applyKAnonymity([
    { pool: 'codex', familyId: 'gpt-6.2-sol', calls: 3, confirmedTokens: 3000 },
    { pool: 'agy', familyId: 'gemini-helium', calls: 1, confirmedTokens: 1000 }
  ], ['pool', 'familyId'], ['calls', 'confirmedTokens'], 3);
  assert.equal(m4.suppressedForSmallSample, true);
  assert.equal(m4.rows.length, 0);

  // End-to-end lowSampleWarning when totalConfirmedCalls < 5
  withTempDir(base => {
    const ledgerDir = path.join(base, 'ledger');
    let now = NOW_MS;
    const ledger = openLedger({ dir: ledgerDir, clock: () => now, limits: { calls: 10, tokens: 100000, apiCents: 0 } });
    for (let i = 0; i < 2; i++) {
      now += 1000;
      runConfirmedCall(ledger, { id: makeCallId(randomUUID(), 1, 1), tokens: 1000, estimate: 1000 });
    }
    const report = FE.buildFeedbackReport({ ledgerDir, nowMs: now });
    assert.equal(report.privacy.lowSampleWarning, true);
    assert.equal(report.distributions.byPoolFamily.suppressedForSmallSample, true);
  });
});

test('T3: three-state usage and source separation preserve conservation', () => {
  withTempDir(base => {
    const ledgerDir = path.join(base, 'ledger');
    let now = NOW_MS;
    const ledger = openLedger({
      dir: ledgerDir,
      clock: () => now,
      env: { ROUTELAB_POOL_CALLS: '50', ROUTELAB_POOL_TOKENS: '500000' },
      limits: { calls: 20, tokens: 500000, apiCents: 1000 }
    });
    // 1. official_receipt on ds with apiCents=42
    now += 1000;
    runConfirmedCall(ledger, {
      id: makeCallId(randomUUID(), 1, 1),
      pool: 'ds', model: 'deepseek-flash', tokens: 2000, estimate: 2000, apiCents: 42,
      usageSource: 'official_receipt', inputTokens: 1500, outputTokens: 500
    });
    // 2. verified_bill on codex
    now += 1000;
    runConfirmedCall(ledger, {
      id: makeCallId(randomUUID(), 1, 1),
      pool: 'codex', model: 'gpt-6.2-sol', tokens: 3000, estimate: 3000,
      usageSource: 'verified_bill', inputTokens: 2000, outputTokens: 1000
    });
    // 3. manual_estimate (via unknown -> manual confirm)
    now += 1000;
    const idManual = makeCallId(randomUUID(), 1, 1);
    assert.equal(ledger.reserve({ id: idManual, pool: 'codex', tokens: 4000, estimate: 4000, model: 'gpt-6.2-sol' }), 'reserved');
    ledger.submit(idManual, { id: 'codex', model: 'gpt-6.2-sol', effort: 'medium', task: 't' });
    assert.equal(ledger.settleCall(idManual, { state: 'unknown' }).ok, true);
    assert.equal(ledger.settleCall(idManual, { state: 'confirmed', tokens: 3500, manual: true, usageSource: 'manual_estimate' }).ok, true);
    // 4. unknown (still held)
    now += 1000;
    const idUnk = makeCallId(randomUUID(), 1, 1);
    assert.equal(ledger.reserve({ id: idUnk, pool: 'dsh', tokens: 5000, estimate: 5000, model: 'deepseek-flash' }), 'reserved');
    ledger.submit(idUnk, { id: 'dsh', model: 'deepseek-flash', effort: 'low', task: 't' });
    assert.equal(ledger.settleCall(idUnk, { state: 'unknown' }).ok, true);
    // 5. not_submitted (use agy so dsh's unknown_frozen pool doesn't block this unrelated test record)
    now += 1000;
    const idNs = makeCallId(randomUUID(), 1, 1);
    assert.equal(ledger.reserve({ id: idNs, pool: 'agy', tokens: 1200, estimate: 1200, model: 'gemini-helium-low' }), 'reserved');
    assert.equal(ledger.settleCall(idNs, { state: 'not_submitted', tokens: 0, apiCents: 0 }).ok, true);

    const report = FE.buildFeedbackReport({ ledgerDir, nowMs: now });
    const u = report.actualUsage;
    assert.equal(u.totalReservedEvents, 5);
    assert.equal(u.officialReceiptCalls, 1);
    assert.equal(u.officialReceiptTokens, 2000);
    assert.equal(u.verifiedBillCalls, 1);
    assert.equal(u.verifiedBillTokens, 3000);
    assert.equal(u.confirmedOfficialCalls, 2);
    assert.equal(u.confirmedOfficialTokens, 5000);
    assert.equal(u.confirmedManualEstimatedCalls, 1);
    assert.equal(u.confirmedManualEstimatedTokens, 3500);
    assert.equal(u.unknownCalls, 1);
    assert.equal(u.unknownHeldTokens, 5000);
    assert.equal(u.notSubmittedCalls, 1);
    assert.equal(u.actualMeteredApiCents, 42);
    assert.equal(u.unsplitTokens, 3500);
    assert.equal(u.splitCoverageRate, 0.6667);
  });
});

test('T4: 5D effort folding via toEffort5D is explicitly disclosed in JSON and Markdown', () => {
  withTempDir(base => {
    const ledgerDir = path.join(base, 'ledger');
    let now = NOW_MS;
    const ledger = openLedger({
      dir: ledgerDir,
      clock: () => now,
      env: { ROUTELAB_POOL_CALLS: '50', ROUTELAB_POOL_TOKENS: '500000' },
      limits: { calls: 20, tokens: 500000, apiCents: 0 }
    });
    const foldedEfforts = [
      toEffort5D('max'),
      toEffort5D('ultra'),
      toEffort5D('xhigh'),
      toEffort5D('minimal'),
      toEffort5D('low'),
      toEffort5D('low')
    ];
    for (const effort of foldedEfforts) {
      now += 1000;
      runConfirmedCall(ledger, {
        id: makeCallId(randomUUID(), 1, 1),
        tokens: 1000, estimate: 1000,
        role: 'implementation', difficulty: 'high', reasoningEffort: effort
      });
    }
    const res = FE.exportFeedbackToDir({ localDetails: true, ledgerDir, nowMs: now });
    assert.match(res.report.schemaNotes.effortFolding, /xhigh\/max\/ultra/);
    assert.match(res.report.schemaNotes.effortFolding, /minimal/);
    assert.match(res.mdText, /effortBucket5D\.xhigh may fold xhigh\/max\/ultra/);
    const rows = res.report.distributions.byRoleDifficultyEffort5D.rows;
    const xhighRow = rows.find(r => r.effortBucket5D === 'xhigh');
    const lowRow = rows.find(r => r.effortBucket5D === 'low');
    assert.equal(xhighRow.calls, 3);
    assert.equal(lowRow.calls, 3);
  });
});

test('T5 & T6: feedback coverage never defaults missing to pass, isolates adapter_fault, and tracks mechanical retry', () => {
  withTempDir(base => {
    const ledgerDir = path.join(base, 'ledger');
    let now = NOW_MS;
    const ledger = openLedger({
      dir: ledgerDir,
      clock: () => now,
      env: { ROUTELAB_POOL_CALLS: '50', ROUTELAB_POOL_TOKENS: '500000' },
      limits: { calls: 30, tokens: 500000, apiCents: 0 }
    });
    const retriedPlan = randomUUID();
    const ids = [];
    for (let i = 0; i < 10; i++) {
      now += 1000;
      const id = i === 9 ? makeCallId(retriedPlan, 1, 2) : (i === 0 ? makeCallId(retriedPlan, 1, 1) : makeCallId(randomUUID(), 1, 1));
      ids.push(id);
      runConfirmedCall(ledger, { id, tokens: 1000, estimate: 1000 });
    }
    // Only 2 model quality feedback events: 1 pass, 1 fail
    now += 1000;
    ledger.recordQualityFeedback({
      id: ids[0], pool: 'codex', model: 'gpt-6.2-sol', role: 'coding',
      difficulty: 'medium', effort: 'medium', passed: true, priorPassProb: 0.85, signalSource: 'p3_acceptance'
    });
    now += 1000;
    ledger.recordQualityFeedback({
      id: ids[1], pool: 'codex', model: 'gpt-6.2-sol', role: 'coding',
      difficulty: 'medium', effort: 'medium', passed: false, priorPassProb: 0.85, signalSource: 'p2_review'
    });
    // 1 adapter_fault event (must NOT enter qualityObservedCalls or pass rate denominator)
    now += 1000;
    ledger.recordQualityFeedback({
      id: ids[2], pool: 'codex', model: 'gpt-6.2-sol', role: 'coding',
      difficulty: 'medium', effort: 'medium', passed: false, priorPassProb: 0.5,
      signalSource: 'explicit_quality', faultKind: 'adapter_fault'
    });
    // 3 isolated quota_samples so quotaBurn produces a valid median row
    for (const d5 of [1.0, 2.0, 5.0]) {
      now += 1000;
      ledger.recordQuotaSample({
        id: makeCallId(randomUUID(), 1, 1),
        pool: 'agy', familyId: 'gemini-helium', tokens: 10000, delta5h: d5, delta7d: d5 * 0.2,
        isolatedCalls: 1, crossedReset: false
      });
    }

    const res = FE.exportFeedbackToDir({ localDetails: true, ledgerDir, nowMs: now });
    const qAll = res.report.quality.allConfirmed;
    assert.equal(qAll.totalConfirmedCalls, 10);
    assert.equal(qAll.qualityObservedCalls, 2);
    assert.equal(qAll.qualityMissingCalls, 8);
    assert.equal(qAll.feedbackCoverageRate, 0.2);
    assert.equal(qAll.observedQualityPassRate, 0.5);
    assert.equal(res.report.quality.adapterFaultCalls, 1);

    // First attempt excludes ids[9] (attempt=2)
    const qFirst = res.report.quality.firstAttempt;
    assert.equal(qFirst.totalConfirmedCalls, 9);
    assert.equal(qFirst.qualityObservedCalls, 2);
    assert.equal(qFirst.qualityMissingCalls, 7);

    // 9 distinct tasks, 1 reached attempt=2
    assert.equal(res.report.quality.mechanicalRetryRate, 0.1111);
    assert.doesNotMatch(res.jsonText, new RegExp(retriedPlan));

    // Quota burn median (trimmed [1,2,5] -> 2.0)
    assert.equal(res.report.quotaBurn.status, 'ok');
    assert.equal(res.report.quotaBurn.rows[0].pct5hPer10k, 2);
  });
});

test('T7 & T8: counterfactual dual-frontier pricing, bounds, unpriced isolation, Batch 1 rework placeholder & local feedback channel', () => {
  withTempDir(base => {
    const ledgerDir = path.join(base, 'ledger');
    let now = NOW_MS;
    const ledger = openLedger({
      dir: ledgerDir,
      clock: () => now,
      limits: { calls: 20, tokens: 500000, apiCents: 0 },
      poolGroups: { custom_pool: 'custom_pool' }
    });
    // 1. Exact split on deepseek-flash ($0.15 / $0.60): 1M total (800k in, 200k out) -> $0.24
    // (Use 10k scale so it stays well within ledger limit)
    now += 1000;
    runConfirmedCall(ledger, {
      id: makeCallId(randomUUID(), 1, 1),
      pool: 'dsh', model: 'deepseek-flash', tokens: 10000, estimate: 10000,
      inputTokens: 8000, outputTokens: 2000
    });
    // 2. Partial split on deepseek-flash: 10000 total (5000 in, 1000 out, 4000 unattributed)
    now += 1000;
    runConfirmedCall(ledger, {
      id: makeCallId(randomUUID(), 1, 1),
      pool: 'dsh', model: 'deepseek-flash', tokens: 10000, estimate: 10000,
      inputTokens: 5000, outputTokens: 1000
    });
    // 3. Unsplit on gpt-6.2-sol ($2 / $10): 10000 total -> 80/20 assumed = $0.036, bounds [$0.02, $0.10]
    now += 1000;
    runConfirmedCall(ledger, {
      id: makeCallId(randomUUID(), 1, 1),
      pool: 'codex', model: 'gpt-6.2-sol', tokens: 10000, estimate: 10000
    });
    // 4. Unpriced custom model
    now += 1000;
    runConfirmedCall(ledger, {
      id: makeCallId(randomUUID(), 1, 1),
      pool: 'custom_pool', model: 'private-x', tokens: 7000, estimate: 7000
    });

    const report = FE.buildFeedbackReport({ ledgerDir, nowMs: now });
    const cf = report.counterfactualSimulation;
    assert.equal(cf.isCounterfactual, true);
    assert.match(cf.pricingCatalogSha256, /^[a-f0-9]{64}$/);
    assert.equal(cf.pricedCalls, 3);
    assert.equal(cf.unpricedConfirmedCalls, 1);
    assert.equal(cf.unpricedConfirmedTokens, 7000);
    assert.equal(report.actualUsage.unattributedTokens, 4000);
    assert.equal(report.actualUsage.unsplitTokens, 17000); // 10000 gpt-6.2-sol + 7000 unpriced private-x
    assert.equal(cf.assumedSplitAppliedCalls, 1);
    assert.equal(cf.assumedSplit80_20Usd, 0.036);
    assert.deepEqual(cf.assumedSplitBoundsUsd, { allInputUsd: 0.02, allOutputUsd: 0.1 });

    // Dual frontier defaults: gemini-4-carbon ($4/$20) and gpt-6.3-astra ($8/$40)
    assert.deepEqual(cf.baselines.map(b => b.familyId), ['gemini-4-carbon', 'gpt-6.3-astra']);
    assert(cf.baselines[1].baselineUsd > cf.baselines[0].baselineUsd);
    assert(cf.baselines[0].savingsUsd > 0);
    assert(cf.sensitivityBoundsUsd.low < cf.actualAtListPriceUsd);
    assert(cf.sensitivityBoundsUsd.high > cf.actualAtListPriceUsd);
    assert.match(report.schemaNotes.cacheAssumption, /cacheRead=0/);

    // Batch 1 rework placeholder & local feedback channel
    assert.equal(report.estimatedReworkSavings.status, 'not_persisted');
    assert.equal(report.estimatedReworkSavings.estimatedSavedTokens, null);
    assert.deepEqual(Object.keys(report.feedbackChannel), ['publicIssuesUrl']);
    assert.equal(report.privacy.localOnly, true);

    // Single baseline override + invalid baseline rejection
    const single = FE.buildFeedbackReport({ ledgerDir, baselineModel: 'MiniMax-M4', nowMs: now });
    assert.deepEqual(single.counterfactualSimulation.baselines.map(b => b.familyId), ['MiniMax-M4']);
    assert.throws(
      () => FE.buildFeedbackReport({ ledgerDir, baselineModel: 'deepseek-flash', nowMs: now }),
      err => err.code === 'INVALID_BASELINE_MODEL'
    );
  });
});

test('T9: read-only zero mutation, missing/corrupt ledger exit codes, overlap guard, and sensitive scanner', () => {
  withTempDir(base => {
    // 1. Missing ledger dir -> exit code 2, never creates directory
    const missingDir = path.join(base, 'no-such-ledger');
    const missRun = runCli(['--export-feedback', '--ledger-dir', missingDir]);
    assert.equal(missRun.status, 2);
    assert.equal(fs.existsSync(missingDir), false);

    // 2. Populated ledger -> byte-for-byte unchanged before/after export
    const ledgerDir = path.join(base, 'ledger');
    const outDir = path.join(base, 'export-out');
    let now = NOW_MS;
    const ledger = openLedger({ dir: ledgerDir, clock: () => now, limits: { calls: 10, tokens: 100000, apiCents: 0 } });
    for (let i = 0; i < 3; i++) {
      now += 1000;
      runConfirmedCall(ledger, { id: makeCallId(randomUUID(), 1, 1), tokens: 1500, estimate: 1500 });
    }
    const before = hashDirSnapshot(ledgerDir);
    const okRun = runCli(['--export-feedback', '--ledger-dir', ledgerDir, '--out', outDir]);
    assert.equal(okRun.status, 0, okRun.stderr);
    const after = hashDirSnapshot(ledgerDir);
    assert.deepEqual(after, before);
    assert(fs.readdirSync(ledgerDir).every(n => !n.startsWith('.pending-')));

    // 3. Refuse overwriting existing non-empty target files
    const overwriteRun = runCli(['--export-feedback', '--ledger-dir', ledgerDir, '--out', outDir]);
    assert.equal(overwriteRun.status, 1);

    // 4. Refuse output dir overlapping ledger dir
    const overlapRun = runCli(['--export-feedback', '--ledger-dir', ledgerDir, '--out', path.join(ledgerDir, 'sub')]);
    assert.equal(overlapRun.status, 1);

    // 5. Corrupt ledger -> exit code 1 mentioning recovery.cjs
    const firstEvent = path.join(ledgerDir, '000000001.json');
    fs.writeFileSync(firstEvent, fs.readFileSync(firstEvent, 'utf8').replace('1500', '1501'));
    const corruptRun = runCli(['--export-feedback', '--ledger-dir', ledgerDir, '--out', path.join(base, 'out2')]);
    assert.equal(corruptRun.status, 1);
    assert.match(corruptRun.stderr, /recovery\.cjs/);
  });

  // 6. Fail-closed sensitive scanner catches all forbidden patterns without false positives
  assert.deepEqual(FE.scanSensitiveText('https://github.com/haikechuan/RouteLab/issues v1.0.0 MiniMax-M3.1-Flash gpt-6.3-astra'), []);
  for (const [sample, tag] of [
    ['550e8400-e29b-41d4-a716-446655440000', 'uuid_v4'],
    ['C:\\Users\\alice\\secret.txt', 'windows_path'],
    [' /home/alice/project/file.js', 'posix_path'],
    ['sk-1234567890abcdef', 'api_key_sk'],
    ['Bearer eyJhbGciOiJIUzI1NiJ9', 'bearer_token'],
    ['user@example.com', 'email'],
    ['192.168.1.42', 'ipv4']
  ]) {
    assert(FE.scanSensitiveText(sample).includes(tag), `Scanner missed ${tag} in ${sample}`);
  }
  const fakeReport = { schemaVersion: 'feedback-report-v1', unexpectedKey: true };
  assert.throws(() => FE.assertSafeFeedbackOutput(fakeReport, '{}', ''), err => err.code === 'FEEDBACK_SCHEMA_VIOLATION');
});

test('T10: dual-dir CLI determinism, canonical UTF-8/LF/sorted JSON, empty ledger, window filter, and strict CLI flags', () => {
  withTempDir(base => {
    const ledgerDir = path.join(base, 'ledger');
    // Empty ledger (exists with 0 events) -> legal empty export with null rates & lowSampleWarning=true
    fs.mkdirSync(ledgerDir, { recursive: true });
    const emptyRes = FE.buildFeedbackReport({ ledgerDir, nowMs: NOW_MS });
    assert.equal(emptyRes.privacy.lowSampleWarning, true);
    assert.equal(emptyRes.actualUsage.splitCoverageRate, null);
    assert.equal(emptyRes.quality.allConfirmed.observedQualityPassRate, null);
    assert.equal(emptyRes.window.dateFromUtc, null);

    // Populate with old (40d ago) + mid (15d ago) + recent (2d ago) records
    const makeDay = daysAgo => NOW_MS - daysAgo * 86400000;
    let clock = makeDay(40);
    const ledger = openLedger({ dir: ledgerDir, clock: () => clock, limits: { calls: 20, tokens: 500000, apiCents: 0 } });
    for (const daysAgo of [40, 15, 2, 2, 1]) {
      clock = makeDay(daysAgo);
      runConfirmedCall(ledger, {
        id: makeCallId(randomUUID(), 1, 1),
        tokens: 1000, estimate: 1000, inputTokens: 600, outputTokens: 400
      });
    }
    assert.equal(FE.buildFeedbackReport({ ledgerDir, window: '7d', nowMs: NOW_MS }).actualUsage.confirmedOfficialCalls, 3);
    assert.equal(FE.buildFeedbackReport({ ledgerDir, window: '30d', nowMs: NOW_MS }).actualUsage.confirmedOfficialCalls, 4);
    assert.equal(FE.buildFeedbackReport({ ledgerDir, window: 'all', nowMs: NOW_MS }).actualUsage.confirmedOfficialCalls, 5);

    // Two independent output directories via CLI -> byte-for-byte identical JSON & MD
    const out1 = path.join(base, 'dir-a');
    const out2 = path.join(base, 'dir-b');
    const r1 = runCli(['--export-feedback', '--window', '30d', '--ledger-dir', ledgerDir, '--out', out1]);
    const r2 = runCli(['--export-feedback', '--window', '30d', '--ledger-dir', ledgerDir, '--out', out2]);
    assert.equal(r1.status, 0, r1.stderr);
    assert.equal(r2.status, 0, r2.stderr);

    const j1 = fs.readFileSync(path.join(out1, FE.JSON_FILENAME));
    const j2 = fs.readFileSync(path.join(out2, FE.JSON_FILENAME));
    const m1 = fs.readFileSync(path.join(out1, FE.MD_FILENAME));
    const m2 = fs.readFileSync(path.join(out2, FE.MD_FILENAME));
    assert.equal(createHash('sha256').update(j1).digest('hex'), createHash('sha256').update(j2).digest('hex'));
    assert.equal(createHash('sha256').update(m1).digest('hex'), createHash('sha256').update(m2).digest('hex'));

    // UTF-8 no BOM, pure LF, sorted root keys
    assert.notEqual(j1[0], 0xef);
    assert.equal(j1.includes(13), false);
    assert.equal(m1.includes(13), false);
    const parsedKeys = Object.keys(JSON.parse(j1.toString('utf8')));
    const sortedKeys = [...parsedKeys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    assert.deepEqual(parsedKeys, sortedKeys);

    // Strict CLI rejections
    for (const badArgs of [
      ['--format', 'json'],
      ['--export-feedback', '--demo'],
      ['--export-feedback', '--format', 'xml'],
      ['--export-feedback', '--window', '90d'],
      ['--export-feedback', '--export-feedback']
    ]) {
      const bad = runCli(badArgs);
      assert.equal(bad.status, 1, `Expected failure for ${badArgs.join(' ')}`);
    }
  });
});

test('T8 Batch 2: empty-context 7-token bias fixed and round-2 workflow persists numeric-only rework_compression', async t => {
  const K = require('../routing-kernel.cjs');
  const WF = require('../workflow.cjs');
  const Q = require('../quality.cjs');
  const { openWorkflowStore, hash } = require('../workflow-store.cjs');
  const { consume } = require('../ledger.cjs');

  // 1. Empty context produces exact zero savings (no 7-token JSON key overhead artifact)
  const emptyInc = K.assembleIncrementalContext();
  assert.equal(emptyInc.stats.estimator, 'utf8_bytes_div_3_payload_delta');
  assert.equal(emptyInc.stats.savedBytes, 0);
  assert.equal(emptyInc.stats.estimatedSavedTokens, 0);
  assert.equal(emptyInc.stats.savedTokens, 0);
  assert.equal(emptyInc.stats.reductionRatio, 0);
  assert.equal(emptyInc.stats.baselineBytes, emptyInc.stats.incrementalBytes);

  // 2. Non-empty request + 1 blocker + empty previousFullHistory + 0 dropped defects -> 0 savings
  const noTrimInc = K.assembleIncrementalContext({
    baseRequest: 'Fix parser bug',
    openDefects: [{ severity: 'blocker', location: 'a.js:1', summary: 'null deref' }],
    keyDiff: '+if (!x) return;',
    anchors: ['a.js:1'],
    previousFullHistory: ''
  });
  assert.equal(noTrimInc.stats.droppedDefects, 0);
  assert.equal(noTrimInc.stats.savedBytes, 0);
  assert.equal(noTrimInc.stats.estimatedSavedTokens, 0);
  assert.equal(noTrimInc.stats.reductionRatio, 0);

  // 3. Round-2 workflow rework persists pure-numeric rework_compression event on confirmation
  const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'rl-fb-b2-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 }));
  const workflowId = randomUUID();
  const request = 'UNIQUE_SECRET_REQ_MARKER_981';
  const scope = { workflowId, workflowLimits: { calls: 12, tokens: 300000 } };
  const store = openWorkflowStore({ base, workflowId });
  store.append(0, { type: 'create', ...scope, requestHash: hash(request), privacy: 'any', level: 'normal', highRisk: false, zeroDependencies: true });
  const ledgerDir = path.join(base, 'ledger');
  const ledger = openLedger({ dir: ledgerDir, env: {} });
  const future = new Date(Date.now() + 3600_000).toISOString();
  const wins = [300, 10080].map(minutes => ({ minutes, remaining: 90, reset: future }));
  const tel = {
    at: new Date().toISOString(),
    codex: { state: 'ok', models: ['gpt-6.1-terra', 'gpt-6.3-astra'], windows: wins, capabilities: { model: true, effort: true, structured: true } },
    agy: { state: 'ok', models: ['gemini-4-neon-low', 'gemini-4-neon-high', 'gemini-helium-high'], windows: wins, capabilities: { model: true, effort: true, structured: true } },
    ds: { state: 'noKey', models: [] }
  };
  const runner = WF.createWave({
    store, ledger,
    scan: async () => tel,
    authorize: plan => ({ batchId: plan.batchId, consents: plan.decisions.map(d => ({ workflowId: plan.workflowId, branchId: d.branchId, grant: d.grant })) }),
    work: async args => {
      assert.equal(consume(args.grant, args), true);
      args.onSubmission(true);
      return { content: 'const fixed = 1;', usage: { input: 200, output: 100, total: 300 } };
    }
  });

  const propSaved = store.save('proposal');
  const draftObj = { plan: 'Implement feature X', repository: 'Existing helpers', packages: [] };
  const draftSaved = store.save(JSON.stringify(draftObj));
  const cand1Saved = store.save('//' + 'a'.repeat(12000));
  const p1 = randomUUID();
  store.append(store.snapshot().revision, { type: 'begin', planId: p1, phase: 'proposals', inputHash: hash('p1') });
  store.append(store.snapshot().revision, {
    type: 'finish', planId: p1,
    artifacts: [
      { slot: 1, pool: 'codex', sha256: propSaved.sha256, file: propSaved.file },
      { slot: 2, pool: 'agy', sha256: propSaved.sha256, file: propSaved.file }
    ]
  });
  store.append(store.snapshot().revision, { type: 'draft', sha256: draftSaved.sha256, planHash: hash(draftObj.plan) });
  const p2 = randomUUID();
  store.append(store.snapshot().revision, { type: 'begin', planId: p2, phase: 'plan_review', inputHash: hash('p2') });
  const sRev = store.snapshot();
  const makeReview = slot => {
    const spec = Q.reviewSpec(sRev, slot);
    for (const k of Object.keys(spec.checks)) spec.checks[k] = 'verified fixture for ' + k;
    spec.findings = [];
    return store.save(JSON.stringify(spec));
  };
  const r1a = makeReview(1), r1b = makeReview(2);
  store.append(store.snapshot().revision, {
    type: 'finish', planId: p2,
    artifacts: [
      { slot: 1, pool: 'codex', sha256: r1a.sha256, file: r1a.file },
      { slot: 2, pool: 'agy', sha256: r1b.sha256, file: r1b.file }
    ]
  });
  const approved = store.grade(store.snapshot().revision);
  store.append(approved.revision, { type: 'approve', version: approved.version, planHash: approved.planHash });
  const p3 = randomUUID();
  store.append(store.snapshot().revision, { type: 'begin', planId: p3, phase: 'implementation', inputHash: hash('p3') });
  store.append(store.snapshot().revision, {
    type: 'finish', planId: p3,
    artifacts: [{ slot: 1, pool: 'codex', sha256: cand1Saved.sha256, file: cand1Saved.file }]
  });
  const ev1 = store.save(JSON.stringify({
    candidateHash: cand1Saved.sha256, diff: '+UNIQUE_DIFF_MARKER_981', dependencies: 'none',
    tests: { status: 'passed', summary: 'ok' }, packages: []
  }));
  store.append(store.snapshot().revision, { type: 'evidence', sha256: ev1.sha256, candidateHash: cand1Saved.sha256 });
  const p4 = randomUUID();
  store.append(store.snapshot().revision, { type: 'begin', planId: p4, phase: 'acceptance', inputHash: hash('p4') });
  const accSpec = Q.reviewSpec(store.snapshot(), 1);
  for (const k of Object.keys(accSpec.checks)) accSpec.checks[k] = 'checked ' + k;
  accSpec.findings = [
    { rule: 'unsafe_write', location: 'UNIQUE_FILE_981.js:12', candidate: 'UNIQUE_DEFECT_981', covers: 'atomic', severity: 'blocker' },
    { rule: 'pure', lines: 10, location: 'file.js:3', candidate: 'polish', covers: 'style', severity: 'suggestion' }
  ];
  const accSaved = store.save(JSON.stringify(accSpec));
  store.append(store.snapshot().revision, {
    type: 'finish', planId: p4,
    artifacts: [{ slot: 1, pool: 'agy', sha256: accSaved.sha256, file: accSaved.file }]
  });
  store.grade(store.snapshot().revision);

  const preview = await runner.preview(request);
  assert.equal(preview.state, 'awaiting_confirmation');
  assert(preview.incrementalContext.savedBytes > 0);
  const runRes = await runner.run(preview.batchId);
  assert.equal(runRes.receipts[0].usageStatus, 'confirmed');

  // Verify raw ledger rework_compression event contains ZERO free-text/diff/defect/path strings
  const rawEvents = fs.readdirSync(ledgerDir)
    .filter(f => /^\d{9}\.json$/.test(f))
    .map(f => fs.readFileSync(path.join(ledgerDir, f), 'utf8'));
  const reworkRaw = rawEvents.find(r => r.includes('"type":"rework_compression"'));
  assert(reworkRaw, 'Expected persisted rework_compression event in ledger');
  assert.doesNotMatch(reworkRaw, /UNIQUE_SECRET_REQ_MARKER_981|UNIQUE_DIFF_MARKER_981|UNIQUE_FILE_981|UNIQUE_DEFECT_981/);

  // Verify feedback export picks up persisted rework metrics in both JSON and Markdown
  const exported = FE.exportFeedbackToDir({ localDetails: true, ledgerDir });
  const rw = exported.report.estimatedReworkSavings;
  assert.equal(rw.status, 'persisted');
  assert.equal(rw.estimator, 'utf8_bytes_div_3_payload_delta');
  assert.equal(rw.rounds, 1);
  assert(rw.savedBytes > 0);
  assert(rw.estimatedSavedTokens > 0);
  assert(rw.reductionRatio > 0.5);
  assert.match(exported.mdText, /已持久化返工轮数 \| 1/);
  assert.match(exported.mdText, /utf8_bytes_div_3_payload_delta/);
});

test('T10 Batch 2: workbench export preview/save, hostToken 403 isolation, review gate, and CLI parity', async t => {
  const { start } = require('../local-server.cjs');
  const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'rl-fb-wb-'));
  const ledgerDir = path.join(base, 'ledger');
  let now = NOW_MS;
  const ledger = openLedger({
    dir: ledgerDir,
    clock: () => now,
    env: { ROUTELAB_POOL_CALLS: '50', ROUTELAB_POOL_TOKENS: '500000' },
    limits: { calls: 20, tokens: 500000, apiCents: 0 }
  });
  for (let i = 0; i < 4; i++) {
    now += 1000;
    runConfirmedCall(ledger, {
      id: makeCallId(randomUUID(), 1, 1),
      pool: 'codex', model: 'gpt-6.2-sol', tokens: 2000, estimate: 2000,
      inputTokens: 1400, outputTokens: 600
    });
  }
  const ledgerBefore = hashDirSnapshot(ledgerDir);
  const service = await start({
    base, ledger,
    scan: async () => ({ at: new Date(now).toISOString(), codex: { state: 'missing', models: [], windows: [] }, agy: { state: 'missing', models: [], windows: [] }, dsh: { state: 'missing', models: [], capabilities: {} }, ds: { state: 'noKey', models: [] } }),
    work: async () => ({ error: 'unused' })
  });
  t.after(async () => {
    await service.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  });

  const opToken = service.operatorUrl.split('#')[1];
  const post = async (route, token, body, origin = service.origin) => {
    const res = await fetch(service.origin + route, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    return { status: res.status, body: await res.json() };
  };

  // 1. HTML/JS include export UI with strict CSP and zero token leakage
  for (const asset of ['/', '/local.js']) {
    const r = await fetch(service.origin + asset);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('Content-Security-Policy'), /frame-ancestors 'none'/);
    const body = await r.text();
    assert(body.includes('export-feedback'), `${asset} missing export-feedback UI`);
    assert(!body.includes(opToken));
    assert(!body.includes(service.hostToken));
  }

  // 2. hostToken MUST get 403 on both /host and /operator for export actions
  for (const action of ['export_feedback_preview', 'export_feedback_save']) {
    const hRes = await post('/host', service.hostToken, { action });
    assert.equal(hRes.status, 403, `/host ${action}`);
    assert.equal(hRes.body.code, 'HOST_APPROVAL_FORBIDDEN');
    const oRes = await post('/operator', service.hostToken, { action });
    assert.equal(oRes.status, 403, `/operator ${action}`);
    assert.equal(oRes.body.code, 'HOST_TOKEN_FORBIDDEN');
  }

  // 3. Preview via operatorToken -> 200, zero disk writes, zero ledger mutation
  const prevRes = await post('/operator', opToken, { action: 'export_feedback_preview', window: 'all' });
  assert.equal(prevRes.status, 200);
  assert.equal(prevRes.body.status, 'preview');
  assert.match(prevRes.body.previewDigest, /^[a-f0-9]{64}$/);
  assert.equal(fs.existsSync(path.join(base, 'feedback-exports')), false);
  assert.deepEqual(hashDirSnapshot(ledgerDir), ledgerBefore);

  // 4. Reject save without reviewed=true or with stale previewDigest
  const unreviewed = await post('/operator', opToken, {
    action: 'export_feedback_save', window: 'all', format: 'both',
    previewDigest: prevRes.body.previewDigest, reviewed: false
  });
  assert.equal(unreviewed.status, 400);
  const badDigest = await post('/operator', opToken, {
    action: 'export_feedback_save', window: 'all', format: 'both',
    previewDigest: '0'.repeat(64), reviewed: true
  });
  assert.equal(badDigest.status, 400);
  assert.equal(fs.existsSync(path.join(base, 'feedback-exports')), false);

  assert.equal(prevRes.body.report.schemaVersion, FE.SUMMARY_VERSION);
  const swapped = await post('/operator', opToken, {
    action: 'export_feedback_save', window: 'all', format: 'both', localDetails: true,
    previewDigest: prevRes.body.previewDigest, reviewed: true
  });
  assert.equal(swapped.status, 400);
  assert.equal(fs.existsSync(path.join(base, 'feedback-exports')), false);

  // 5. Save only the reviewed serialization.
  const saveRes = await post('/operator', opToken, {
    action: 'export_feedback_save', window: 'all', format: 'both',
    previewDigest: prevRes.body.previewDigest, reviewed: true
  });
  assert.equal(saveRes.status, 200);
  assert.equal(saveRes.body.status, 'exported');
  assert.match(saveRes.body.exportSubdir, /^feedback-exports\//);
  assert.deepEqual(saveRes.body.written.sort(), [FE.JSON_FILENAME, FE.MD_FILENAME].sort());
  assert.equal(saveRes.body.jsonSha256, prevRes.body.jsonSha256);
  assert.equal(saveRes.body.mdSha256, prevRes.body.mdSha256);
  assert.deepEqual(hashDirSnapshot(ledgerDir), ledgerBefore);

  // 6. Byte-for-byte parity with CLI export on same ledger
  const cliOut = path.join(base, 'cli-out');
  const cliRes = runCli(['--export-feedback', '--window', 'all', '--ledger-dir', ledgerDir, '--out', cliOut]);
  assert.equal(cliRes.status, 0, cliRes.stderr);
  const cliJson = JSON.parse(cliRes.stdout);
  assert.equal(cliJson.jsonSha256, saveRes.body.jsonSha256);
  assert.equal(cliJson.mdSha256, saveRes.body.mdSha256);
});

test('T11 Batch 3: default-OFF opt-in plan-only counters, zero task text, demo/replan exclusion, window filter, and workbench 403 isolation', async t => {
  const B = require('../bridge.cjs');
  const R = require('../router.js');
  const { session } = require('../mcp.cjs');
  const { start } = require('../local-server.cjs');

  const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'rl-fb-b3-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 }));
  const prevHome = process.env.ROUTELAB_HOME;
  process.env.ROUTELAB_HOME = base;
  t.after(() => {
    if (prevHome === undefined) delete process.env.ROUTELAB_HOME;
    else process.env.ROUTELAB_HOME = prevHome;
  });

  const ledgerDir = path.join(base, 'ledger');
  const optInPath = path.join(base, FE.OPTIN_FILENAME);
  fs.mkdirSync(ledgerDir, { recursive: true });
  const ledgerSnap = hashDirSnapshot(ledgerDir);

  // 1. Default OFF: planning creates NO counter file and report shows status='disabled'
  const parts = R.split('SECRET_TASK_PROSE_441 修改按钮文字；实现后端接口');
  B.advise({ parts }, { demo: false, found: ['codex', 'agy'] });
  assert.equal(fs.existsSync(optInPath), false);
  const offStatus = JSON.parse(runCli(['--feedback-plan-stats', 'status'], { ROUTELAB_HOME: base }).stdout);
  assert.equal(offStatus.exists, false);
  assert.equal(offStatus.enabled, false);
  const offReport = FE.buildFeedbackReport({ ledgerDir, nowMs: NOW_MS });
  assert.equal(offReport.planOnlyOptIn.status, 'disabled');
  assert.equal(offReport.planOnlyOptIn.enabled, false);
  assert.equal(offReport.planOnlyOptIn.planRequests, null);

  // Strict CLI validation for --feedback-plan-stats
  assert.equal(runCli(['--feedback-plan-stats', 'invalid'], { ROUTELAB_HOME: base }).status, 1);
  assert.equal(runCli(['--feedback-plan-stats', 'on', '--demo'], { ROUTELAB_HOME: base }).status, 1);

  // 2. Explicit opt-in via CLI creates file outside ledger/ (ledger dir untouched)
  const onRun = runCli(['--feedback-plan-stats', 'on'], { ROUTELAB_HOME: base });
  assert.equal(onRun.status, 0, onRun.stderr);
  assert.equal(JSON.parse(onRun.stdout).enabled, true);
  assert.equal(fs.existsSync(optInPath), true);
  assert.deepEqual(hashDirSnapshot(ledgerDir), ledgerSnap);

  // 3. Real plan_only calls count; demo & routelab_replan do NOT count
  // Use mcp.cjs session with a static profile to exercise plan vs replan cleanly.
  const profPath = path.join(base, 'profile.json');
  const s = R.init();
  R.applyPreset(s, 'daily');
  fs.writeFileSync(profPath, JSON.stringify(R.profile(s)), 'utf8');

  // Direct bridge.advise with demo:true -> must NOT count
  B.advise({ parts }, { demo: true });
  // Direct bridge.advise with isReplan:true -> must NOT count
  B.advise({ parts }, { profile: profPath, isReplan: true });

  // MCP routelab_plan (counted) + routelab_replan (NOT counted)
  const mcp = session({ profile: profPath });
  mcp({ id: 0, jsonrpc: '2.0', method: 'initialize', params: { protocolVersion: '2025-11-25' } });
  const planReply = mcp({
    id: 1, jsonrpc: '2.0', method: 'tools/call',
    params: {
      name: 'routelab_plan',
      arguments: {
        tasks: [
          { text: 'SECRET_TASK_PROSE_441 前端按钮', role: '前端开发', level: '简单', after: [] },
          { text: 'SECRET_TASK_PROSE_441 后端接口', role: '后端开发', level: '复杂', after: [1] }
        ]
      }
    }
  });
  const planId = planReply.result.structuredContent.planId;
  mcp({
    id: 2, jsonrpc: '2.0', method: 'tools/call',
    params: { name: 'routelab_replan', arguments: { planId } }
  });
  // Two more real plan_only calls so we have 3 planRequests and 6 plannedTasks (>= k_min)
  for (let i = 0; i < 2; i++) {
    B.advise({ parts: [{ role: 0, level: 0, text: 'SECRET_TASK_PROSE_441 ' + i, after: [] }, { role: 1, level: 2, text: 'SECRET_TASK_PROSE_441 api ' + i, after: [] }] }, { profile: profPath });
  }

  // Raw counter file contains ZERO task prose or UUIDs
  const rawOptIn = fs.readFileSync(optInPath, 'utf8');
  assert.doesNotMatch(rawOptIn, /SECRET_TASK_PROSE_441/);
  assert.doesNotMatch(rawOptIn, new RegExp(planId));
  const parsedOptIn = JSON.parse(rawOptIn);
  assert.equal(parsedOptIn.totalPlanRequests, 3);
  assert.equal(parsedOptIn.totalPlannedTasks, 6);

  // Inject an old day (40d ago) via recordPlanOnlyStats to test window filtering
  FE.recordPlanOnlyStats(
    { items: [{ poolId: 'codex', roleId: 'backend', levelKey: 'hard' }], paused: 0, review: 0 },
    { filePath: optInPath, nowMs: Date.now() - 40 * 86400000 }
  );
  // Note: today's date in real clock might differ from NOW_MS; test with all vs 7d anchored on real today
  const realNowMs = Date.now();
  const rAll = FE.exportFeedbackToDir({ localDetails: true, ledgerDir, optInFile: optInPath, window: 'all', nowMs: realNowMs });
  assert.equal(rAll.report.planOnlyOptIn.status, 'enabled');
  assert.equal(rAll.report.planOnlyOptIn.planRequests, 4);
  assert.equal(rAll.report.planOnlyOptIn.plannedTasks, 7);
  assert.match(rAll.mdText, /纯规划模式统计/);
  assert.match(rAll.mdText, /规划请求数：4/);
  assert.doesNotMatch(rAll.jsonText, /SECRET_TASK_PROSE_441/);
  assert.doesNotMatch(rAll.mdText, /SECRET_TASK_PROSE_441/);
  const r7 = FE.buildFeedbackReport({ ledgerDir, optInFile: optInPath, window: '7d', nowMs: realNowMs });
  assert.equal(r7.planOnlyOptIn.planRequests, 3);
  assert.equal(r7.planOnlyOptIn.plannedTasks, 6);

  // 4. off stops counting without deleting history -> status='disabled_with_history'
  const offRun = runCli(['--feedback-plan-stats', 'off'], { ROUTELAB_HOME: base });
  assert.equal(offRun.status, 0);
  assert.equal(JSON.parse(offRun.stdout).enabled, false);
  const recWhileOff = FE.recordPlanOnlyStats({ items: [{ poolId: 'codex', roleId: 'backend', levelKey: 'easy' }], paused: 0, review: 0 }, { filePath: optInPath, nowMs: realNowMs });
  assert.equal(recWhileOff.recorded, false);
  const histReport = FE.buildFeedbackReport({ ledgerDir, optInFile: optInPath, window: 'all', nowMs: realNowMs });
  assert.equal(histReport.planOnlyOptIn.status, 'disabled_with_history');
  assert.equal(histReport.planOnlyOptIn.planRequests, 4);

  // 5. reset clears counters to 0 while preserving enabled=false
  const resetRun = runCli(['--feedback-plan-stats', 'reset'], { ROUTELAB_HOME: base });
  assert.equal(resetRun.status, 0);
  const resetJson = JSON.parse(resetRun.stdout);
  assert.equal(resetJson.enabled, false);
  assert.equal(resetJson.totalPlanRequests, 0);
  assert.equal(resetJson.totalPlannedTasks, 0);

  // 6. Workbench feedback_plan_stats enforces hostToken 403 and operator toggling
  const ledger = openLedger({ dir: ledgerDir, env: {} });
  const service = await start({
    base, ledger,
    scan: async () => ({ at: new Date().toISOString(), codex: { state: 'missing', models: [], windows: [] }, agy: { state: 'missing', models: [], windows: [] }, dsh: { state: 'missing', models: [], capabilities: {} }, ds: { state: 'noKey', models: [] } }),
    work: async () => ({ error: 'unused' })
  });
  t.after(async () => service.close());
  const opToken = service.operatorUrl.split('#')[1];
  const post = async (route, token, body) => {
    const res = await fetch(service.origin + route, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, Origin: service.origin, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    return { status: res.status, body: await res.json() };
  };
  const h403 = await post('/host', service.hostToken, { action: 'feedback_plan_stats', op: 'on' });
  assert.equal(h403.status, 403);
  assert.equal(h403.body.code, 'HOST_APPROVAL_FORBIDDEN');
  const o403 = await post('/operator', service.hostToken, { action: 'feedback_plan_stats', op: 'on' });
  assert.equal(o403.status, 403);
  assert.equal(o403.body.code, 'HOST_TOKEN_FORBIDDEN');
  const opOn = await post('/operator', opToken, { action: 'feedback_plan_stats', op: 'on' });
  assert.equal(opOn.status, 200);
  assert.equal(opOn.body.enabled, true);
  const prev = await post('/operator', opToken, { action: 'export_feedback_preview', window: 'all', localDetails: true });
  assert.equal(prev.status, 200);
  assert.equal(prev.body.report.planOnlyOptIn.status, 'enabled');
  assert.equal(prev.body.report.planOnlyOptIn.enabled, true);
  assert.deepEqual(hashDirSnapshot(ledgerDir), ledgerSnap);
});

test('Default export hides rare activity and exact values in both formats', () => {
  withTempDir(base => {
    const ledgerDir = path.join(base, 'ledger');
    const ledger = openLedger({dir: ledgerDir, clock: () => NOW_MS, limits: {calls: 10, tokens: 100000, apiCents: 0}});
    fs.mkdirSync(ledgerDir,{recursive:true});
    const opts = {ledgerDir, nowMs: NOW_MS};
    const empty = FE.exportFeedbackToDir(opts);
    assert.equal(empty.report.schemaVersion, FE.SUMMARY_VERSION);
    assert.deepEqual(Object.keys(empty.report).sort(), ['activityBand','coverageBand','routeLabVersion','schemaVersion','windowMode']);
    assert.equal(empty.report.activityBand, null);
    for (let n = 1; n <= 3; n++) {
      runConfirmedCall(ledger, {id: makeCallId(randomUUID()), tokens: 12347, estimate: 12347});
      const preview = FE.exportFeedbackToDir(opts);
      assert.equal(preview.report.coverageBand, null);
      assert.doesNotMatch(preview.mdText + preview.jsonText, /12347|24694|37041|2026-12|[Tt]okens|quotaBurn|environment|\bfee(?:s|[A-Z]\w*)?\b|actualUsage|estimatedReworkSavings|counterfactualSimulation|费用|计划成本|planOnlyOptIn|gpt-6/);
      if (n < 3) {
        assert.equal(preview.jsonText, empty.jsonText);
        assert.equal(preview.mdText, empty.mdText);
      } else assert.equal(preview.report.activityBand, '3–9');
    }
    const detail = FE.exportFeedbackToDir({...opts, localDetails: true});
    assert.equal(detail.report.actualUsage.confirmedOfficialTokens, 37041);
    assert.match(detail.mdText, /请勿上传/);
    assert.deepEqual(Object.keys(detail.report.feedbackChannel), ['publicIssuesUrl']);
    assert.throws(() => FE.exportFeedbackToDir({...opts, localDetails: 'true'}), {code:'INVALID_SCOPE'});
    assert.throws(() => FE.assertReportSchema({...empty.report, actualUsage: {}}), {code:'FEEDBACK_SCHEMA_VIOLATION'});
    const cliArgs = ['--export-feedback', '--format', 'json', '--ledger-dir', ledgerDir];
    const cli = runCli(cliArgs);
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal(JSON.parse(cli.stdout).schemaVersion, FE.SUMMARY_VERSION);
    assert.equal(JSON.parse(runCli([...cliArgs, '--local-details']).stdout).privacy.localOnly, true);
    assert.equal(runCli(['--local-details']).status, 1);
  });
});

test('Quota sample minimum is independent for each window', () => {
  withTempDir(base => {
    for (const [a,b] of [[3,1],[1,3],[2,2],[3,3],[0,3],[3,0]]) {
      const ledgerDir = path.join(base, 'window-'+a+'-'+b);
      const ledger = openLedger({dir:ledgerDir,clock:()=>NOW_MS,limits:{calls:10,tokens:100000,apiCents:0}});
      for (let i=0; i<Math.max(a,b); i++) {
        const out = ledger.recordQuotaSample({
          id: makeCallId(randomUUID()), pool:'agy', familyId:'gemini-helium', tokens:10000,
          delta5h:i<a ? i+1 : null, delta7d:i<b ? i+11 : null
        });
        assert.equal(out.recorded,true);
      }
      const {report} = FE.exportFeedbackToDir({ledgerDir,localDetails:true,nowMs:NOW_MS});
      const rows = report.quotaBurn.rows;
      assert.equal(rows.length, Math.max(a,b) >= 3 ? 1 : 0);
      if (!rows.length) continue;
      assert.equal(rows[0].pct5hPer10k, a>=3 ? 2 : null);
      assert.equal(rows[0].pct7dPer10k, b>=3 ? 12 : null);
      assert.equal(rows[0].samples5h, a>=3 ? a : null);
      assert.equal(rows[0].samples7d, b>=3 ? b : null);
    }
  });
});

test('7d and 30d include today exactly once and exclude future UTC dates', () => {
  withTempDir(base => {
    const ledgerDir = path.join(base,'ledger');
    const optInFile = FE.defaultOptInFile(base);
    const day = 86400000;
    let clock = NOW_MS - 30 * day;
    const ledger = openLedger({dir:ledgerDir,clock:()=>clock,limits:{calls:50,tokens:1000000,apiCents:0}});
    FE.managePlanOnlyOptIn({op:'on',filePath:optInFile,nowMs:clock});
    for (let i=30; i>=-1; i--) {
      clock=NOW_MS-i*day;
      runConfirmedCall(ledger,{id:makeCallId(randomUUID()),tokens:1000,estimate:1000});
      FE.recordPlanOnlyStats({items:[{poolId:'codex',roleId:'coding',levelKey:'easy'}],paused:0,review:0},{filePath:optInFile,nowMs:clock});
    }
    for (const [window,n] of [['7d',7],['30d',30],['all',31]]) {
      const r=FE.buildFeedbackReport({ledgerDir,optInFile,window,nowMs:NOW_MS});
      assert.equal(r.window.activeDays,n);
      assert.equal(r.actualUsage.confirmedOfficialCalls,n);
      assert.equal(r.planOnlyOptIn.planRequests,n);
      assert.equal(r.window.dateFromUtc,new Date(NOW_MS-(n-1)*day).toISOString().slice(0,10));
      assert.equal(r.window.dateToUtc,new Date(NOW_MS).toISOString().slice(0,10));
    }
  });
});

test('Save binds to reviewed bytes and rejects a Git working directory', () => {
  withTempDir(base => {
    const ledgerDir = path.join(base,'ledger');
    const ledger = openLedger({dir:ledgerDir,clock:()=>NOW_MS,limits:{calls:10,tokens:100000,apiCents:0}});
    fs.mkdirSync(ledgerDir,{recursive:true});
    const opts={ledgerDir,nowMs:NOW_MS,localDetails:true};
    const preview=FE.exportFeedbackToDir(opts);
    const outDir=path.join(base,'out');
    runConfirmedCall(ledger,{id:makeCallId(randomUUID()),tokens:1000,estimate:1000});
    assert.throws(()=>FE.exportFeedbackToDir({...opts,outDir,expectedDigest:preview.previewDigest}),{code:'STALE_PREVIEW'});
    assert.equal(fs.existsSync(outDir),false);
    const renewed=FE.exportFeedbackToDir(opts);
    assert.throws(()=>FE.exportFeedbackToDir({...opts,localDetails:false,outDir,expectedDigest:renewed.previewDigest}),{code:'STALE_PREVIEW'});
    const repo=path.join(base,'example');
    fs.mkdirSync(repo);
    fs.writeFileSync(path.join(repo,'.git'),'gitdir: elsewhere');
    const counter = path.join(repo,'data',FE.OPTIN_FILENAME);
    assert.throws(()=>FE.managePlanOnlyOptIn({op:'on',filePath:counter}),{code:'INVALID_OUT_DIR'});
    assert.equal(fs.existsSync(path.dirname(counter)),false);
    assert.throws(()=>FE.exportFeedbackToDir({...opts,outDir:path.join(repo,'test','report')}),{code:'INVALID_OUT_DIR'});
    assert.equal(fs.existsSync(path.join(repo,'test')),false);
    FE.exportFeedbackToDir({...opts,outDir,expectedDigest:renewed.previewDigest});
    assert.equal(fs.readFileSync(path.join(outDir,FE.JSON_FILENAME),'utf8'),renewed.jsonText);
    assert.equal(fs.readFileSync(path.join(outDir,FE.MD_FILENAME),'utf8'),renewed.mdText);
  });
});
