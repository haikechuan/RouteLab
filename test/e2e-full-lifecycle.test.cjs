'use strict';
// Wave 4.1 (#27): Full end-to-end offline lifecycle regression suite.
// Covers: unknown model discovery -> factRequest -> fact proposal -> human-approved atomic apply
// -> strict 1-shot simulated probe -> dynamic catalog visibility -> canary 3 low-risk graduations
// -> 2 consecutive adapter faults breaker -> workflow lookahead budget interception & expand_budget
// -> red-card gate rejection -> incremental rework -> summarizeRoundClosure -> completed
// -> 5D memory & effectiveAbility calibration verification.
// Zero real external CLI, Codex, or network calls.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const OPS = require('../registry-ops.cjs');
const MF = require('../model-filter.cjs');
const A = require('../adapters.cjs');
const T = require('../telemetry.cjs');
const R = require('../router.js');
const E = require('../execution.cjs');
const Q = require('../quality.cjs');
const WF = require('../workflow.cjs');
const { openLedger, consume } = require('../ledger.cjs');
const { openWorkflowStore, hash } = require('../workflow-store.cjs');
const { approve } = require('../approve.cjs');

const root = path.resolve(__dirname, '..');
const baseRegistrySource = fs.readFileSync(path.join(root, 'model-registry.json'), 'utf8');
const previewId = 'MiniMax-M4.5-Preview';
const protocolCheck = { headless: true, disableToolsVerified: true, officialUsageReceipt: true };
const mHelp = '--input --output-format --mode --no-ptc --output-schema --model --effort';
const nowMs = Date.now();

function makeTemp(t) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'rl-e2e-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

function makeSubWindows(remaining = 90) {
  const reset = new Date(nowMs + 3600_000).toISOString();
  return [300, 10080].map(minutes => ({ minutes, remaining, reset }));
}

function buildProposal(familyId = previewId) {
  return {
    brand: 'minimax',
    cli: 'mcode',
    verifiedAt: '2026-12-27',
    protocolCheck,
    models: [{
      familyId,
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
      sources: ['https://example.com/minimax-m4.5-preview']
    }]
  };
}

test('#27 E2E full lifecycle: discovery -> proposal -> apply -> verify -> canary -> breaker -> lookahead -> red-card rework -> 5D memory & calibration', async t => {
  const dir = makeTemp(t);
  const registryPath = path.join(dir, 'model-registry.json');
  const snapshotDir = path.join(dir, 'snapshots');
  const ledgerDir = path.join(dir, 'ledger');
  const outDir = path.join(dir, 'outputs');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(registryPath, baseRegistrySource);

  const prevReg = process.env.ROUTELAB_MODEL_REGISTRY;
  const prevMcodeLogin = process.env.ROUTELAB_MCODE_LOGIN_CONFIRMED;
  process.env.ROUTELAB_MODEL_REGISTRY = registryPath;
  process.env.ROUTELAB_MCODE_LOGIN_CONFIRMED = '1';
  t.after(() => {
    if (prevReg === undefined) delete process.env.ROUTELAB_MODEL_REGISTRY;
    else process.env.ROUTELAB_MODEL_REGISTRY = prevReg;
    if (prevMcodeLogin === undefined) delete process.env.ROUTELAB_MCODE_LOGIN_CONFIRMED;
    else process.env.ROUTELAB_MCODE_LOGIN_CONFIRMED = prevMcodeLogin;
  });

  const ledger = openLedger({ dir: ledgerDir, env: { ROUTELAB_POOL_CALLS: '50', ROUTELAB_POOL_TOKENS: '600000' } });

  // ---------------------------------------------------------------------------
  // 1. Unknown model discovery -> factRequest
  // ---------------------------------------------------------------------------
  const initialReg = MF.loadModelRegistry(registryPath);
  const discoveryTelemetry = {
    at: new Date(nowMs).toISOString(),
    codex: { state: 'ok', models: ['gpt-6.1-terra'], windows: makeSubWindows(90), capabilities: { model: true, effort: true, structured: true } },
    agy: { state: 'ok', models: ['gemini-4-neon-high', 'gemini-helium-high'], windows: makeSubWindows(85), capabilities: { model: true, effort: true, structured: true } },
    mcode: { state: 'ok', models: ['MiniMax-M4', previewId], cliReady: true, loginState: 'operator_confirmed', protocolCheck, capabilities: { structured: true } },
    ds: { state: 'noKey', models: [] }
  };
  const initialSnap = MF.buildRoutingSnapshot({ telemetry: discoveryTelemetry, ledgerView: ledger.view(), registry: initialReg, nowMs });
  const pendingFromSnap = Object.values(initialSnap.pools).flatMap(p => p.pendingEvaluation || []);
  const pendingModels = pendingFromSnap.map(x => ({
    poolId: x.poolId, familyId: x.familyId, modelId: x.modelId ?? x.familyId, firstSeenAt: new Date(nowMs).toISOString(), seenCount: 1
  }));
  const reqs = MF.buildFactRequests({
    telemetry: { ...discoveryTelemetry, pendingEvaluation: { models: pendingModels, clis: [] } },
    registry: initialReg,
    nowMs
  });
  assert.ok(Array.isArray(reqs.requests));
  assert.ok(reqs.requests.some(r => JSON.stringify(r).includes(previewId)), 'unknown model must emit factRequest');

  // ---------------------------------------------------------------------------
  // 2. Fact proposal -> read-only diff -> human-approved atomic apply
  // ---------------------------------------------------------------------------
  const proposal = buildProposal(previewId);
  const dryPlan = MF.planFactProposalApply(proposal, initialReg);
  assert.equal(dryPlan.ok, true);
  assert.ok(dryPlan.diffDigest && dryPlan.diffDigest.length >= 16);

  const previewApply = OPS.applyFactProposal({ proposal, registryPath, snapshotDir, nowMs });
  assert.equal(previewApply.ok, true);
  assert.equal(previewApply.applied, false);

  const applied = OPS.applyFactProposal({
    proposal, registryPath, snapshotDir, confirmDiff: previewApply.diffDigest, nowMs
  });
  assert.equal(applied.ok, true);
  assert.equal(applied.applied, true);
  assert.ok(applied.snapshotFile);

  // Saved family starts unverified & NOT admitted into activeFamilies
  const unverifiedReg = MF.loadModelRegistry(registryPath);
  assert.equal(unverifiedReg.families[previewId].verification.status, 'unverified');
  assert.equal(unverifiedReg.families[previewId].verification.stage, 'canary');
  const unverifiedSnap = MF.buildRoutingSnapshot({ telemetry: discoveryTelemetry, ledgerView: ledger.view(), registry: unverifiedReg, nowMs });
  assert.equal((unverifiedSnap.pools.mcode.activeFamilies || []).some(f => f.familyId === previewId), false);

  // ---------------------------------------------------------------------------
  // 3. Strict 1-shot simulated verification -> dynamic catalog immediate visibility
  // ---------------------------------------------------------------------------
  let probeCalls = 0;
  const probeRes = await OPS.verifyModelLive({
    poolId: 'mcode',
    modelId: previewId,
    effort: 'low',
    registryPath,
    snapshotDir,
    cliVersion: '0.9.2',
    nowMs,
    runner: async () => {
      probeCalls++;
      return {
        content: 'ROUTELAB_PROBE_OK',
        actualModel: 'minimax/' + previewId,
        usage: { input: 400, output: 16, total: 416 }
      };
    }
  });
  assert.equal(probeCalls, 1);
  assert.equal(probeRes.verified, true);
  assert.equal(probeRes.probeSummary.verifyRuleVersion, 'strict-1shot-v2');
  assert.equal(probeRes.probeSummary.actualModel, 'minimax/' + previewId);
  assert.equal(probeRes.probeSummary.outputTokens, 16);

  // Dynamic catalog discovery immediately sees verified MiniMax-M4.5-Preview without CLI directory
  const mcodeLive = await T.readMcode('mock-mcode', async (_, args) => {
    if (args[0] === '--version') return { ok: true, out: '0.9.2' };
    return { ok: true, out: mHelp };
  }, { ROUTELAB_MODEL_REGISTRY: registryPath, ROUTELAB_MCODE_LOGIN_CONFIRMED: '1' });
  assert.ok(mcodeLive.models.includes(previewId));

  const verifiedReg = MF.loadModelRegistry(registryPath);
  const canarySnap0 = MF.buildRoutingSnapshot({
    telemetry: { ...discoveryTelemetry, mcode: mcodeLive },
    ledgerView: ledger.view(),
    registry: verifiedReg,
    nowMs
  });
  const previewFam0 = canarySnap0.pools.mcode.activeFamilies.find(f => f.familyId === previewId);
  assert.ok(previewFam0, 'verified model must appear in activeFamilies immediately');
  assert.equal(previewFam0.stage, 'canary');

  // ---------------------------------------------------------------------------
  // 4. Canary 3 low-risk calls -> automatic graduation
  // ---------------------------------------------------------------------------
  const canaryOnlyTelemetry = () => ({
    at: new Date(nowMs).toISOString(),
    codex: { state: 'missing', models: [], windows: [] },
    agy: { state: 'missing', models: [], windows: [] },
    mcode: { ...mcodeLive, models: [previewId] },
    ds: { state: 'noKey', models: [] }
  });
  const canaryRunner = E.executor({
    dir: outDir, ledger,
    scan: async () => canaryOnlyTelemetry(),
    work: async args => {
      assert.equal(args.id, 'mcode');
      assert.equal(args.model, previewId);
      return { content: 'const ok = true;', usage: { input: 1200, output: 300, total: 1500 } };
    }
  });
  for (let i = 1; i <= 3; i++) {
    const pid = randomUUID();
    approve(outDir, pid);
    canaryRunner.begin(pid, { parts: [{ text: 'small helper ' + i, role: 2, level: 'easy', after: [], format: 'js' }] });
    await canaryRunner.wait();
    const job = canaryRunner.status(pid);
    assert.equal(job.state, 'completed', `canary call ${i} must complete`);
    assert.equal(ledger.view().canaryStats[previewId].confirmedCalls, i);
  }
  const graduatedSnap = MF.buildRoutingSnapshot({
    telemetry: { ...discoveryTelemetry, mcode: mcodeLive },
    ledgerView: ledger.view(),
    registry: verifiedReg,
    nowMs
  });
  const graduatedFam = graduatedSnap.pools.mcode.activeFamilies.find(f => f.familyId === previewId);
  assert.ok(graduatedFam);
  assert.notEqual(graduatedFam.stage, 'canary', 'family must graduate after 3 confirmed calls');

  // ---------------------------------------------------------------------------
  // 5. 2 consecutive adapter faults -> automatic circuit breaker (without quality pollution)
  // ---------------------------------------------------------------------------
  const residualsBeforeFaults = structuredClone(ledger.view().abilityResidualDetails || {});
  let faultCall = 0;
  const faultRunner = E.executor({
    dir: outDir, ledger,
    scan: async () => ({
      ...discoveryTelemetry,
      codex: { state: 'ok', models: ['gpt-6.1-terra'], windows: makeSubWindows(90), capabilities: { model: true, effort: true, structured: true } },
      agy: { state: 'missing', models: [], windows: [] },
      mcode: { ...mcodeLive, models: [previewId] }
    }),
    work: async args => {
      if (args.id === 'mcode') {
        faultCall++;
        return { error: 'protocol_error', usage: { input: 500, output: 50, total: 550 } };
      }
      return { content: 'const recovered = 1;', usage: { input: 800, output: 200, total: 1000 } };
    }
  });
  for (let i = 0; i < 2; i++) {
    const pid = randomUUID();
    const singleFaultRunner = E.executor({
      dir: outDir, ledger,
      scan: async () => canaryOnlyTelemetry(),
      work: async () => {
        faultCall++;
        return { error: 'protocol_error', usage: { input: 500, output: 50, total: 550 } };
      }
    });
    approve(outDir, pid);
    singleFaultRunner.begin(pid, { parts: [{ text: 'trigger fault ' + i, role: 2, level: 'easy', after: [], format: 'js' }] });
    await singleFaultRunner.wait();
    const job = singleFaultRunner.status(pid);
    assert.equal(job.receipts[0].errorCategory, 'protocol_error');
    assert.equal(job.receipts[0].retryStrategy, 'circuit_break_or_reroute');
  }
  assert.ok(faultCall >= 2);
  const faultStat = ledger.view().canaryStats[previewId];
  assert.ok(faultStat.adapterFaults >= 2, `expected >=2 adapterFaults, got ${JSON.stringify(faultStat)}`);
  assert.equal(faultStat.canaryTripped, true);
  assert.deepEqual(ledger.view().abilityResidualDetails || {}, residualsBeforeFaults,
    'adapter faults must never pollute quality ability residuals');

  // Verify subsequent dispatch does not select tripped previewId
  const afterFaultSnap = MF.buildRoutingSnapshot({
    telemetry: { ...discoveryTelemetry, mcode: mcodeLive },
    ledgerView: ledger.view(),
    registry: verifiedReg,
    nowMs
  });
  assert.equal((afterFaultSnap.pools.mcode.activeFamilies || []).some(f => f.familyId === previewId), false);
  // Keep faultRunner unused reference harmless
  assert.ok(faultRunner);

  // ---------------------------------------------------------------------------
  // 6. Workflow lookahead budget interception -> expand_budget release
  // ---------------------------------------------------------------------------
  const wfId = randomUUID();
  const wfReq = 'Build atomic config writer utility';
  const wfStore = openWorkflowStore({ base: dir, workflowId: wfId });
  wfStore.append(0, {
    type: 'create', workflowId: wfId, workflowLimits: { calls: 2, tokens: 300000 },
    requestHash: hash(wfReq), privacy: 'any', level: 'normal', highRisk: false, zeroDependencies: true
  });
  const largeRound1Candidate = '// atomic candidate\n' + '// padding line\n'.repeat(950) + 'const atomicWriter = 1;\n'; // ~15.2KB valid JS <= 40KB
  let wfPhaseCall = 0;
  let round1AccInjected = false;
  let round2ImplDeps = null;
  const wfSeen = [];
  const wfRunner = WF.createWave({
    store: wfStore,
    ledger,
    scan: async () => ({
      at: new Date(nowMs).toISOString(),
      codex: { state: 'ok', models: ['gpt-6.1-terra'], windows: makeSubWindows(90), capabilities: { model: true, effort: true, structured: true } },
      agy: { state: 'ok', models: ['gemini-4-neon-high', 'gemini-helium-high'], windows: makeSubWindows(85), capabilities: { model: true, effort: true, structured: true } },
      ds: { state: 'noKey', models: [] }
    }),
    authorize: plan => ({
      batchId: plan.batchId,
      consents: plan.decisions.map(d => ({ workflowId: plan.workflowId, branchId: d.branchId, grant: d.grant }))
    }),
    work: async args => {
      assert.equal(consume(args.grant, args), true);
      args.onSubmission(true);
      wfSeen.push(args);
      wfPhaseCall++;
      const s = wfStore.snapshot();
      if (s.phase === 'proposals') {
        return { content: 'independent proposal ' + wfPhaseCall, usage: { input: 1500, output: 600, total: 2100 } };
      }
      if (s.phase === 'plan_review') {
        const spec = Q.reviewSpec(s, wfPhaseCall % 2 === 1 ? 1 : 2);
        const match = args.task.request.match(/结构为 (\{.*?\})。/);
        const parsed = match ? JSON.parse(match[1]) : spec;
        for (const k of Object.keys(parsed.checks)) parsed.checks[k] = 'verified fixture for ' + k;
        parsed.findings = [];
        return { content: JSON.stringify(parsed), usage: { input: 1800, output: 500, total: 2300 } };
      }
      if (s.phase === 'implementation') {
        if (s.executionRound === 2) round2ImplDeps = args.task.dependencies;
        const body = s.executionRound === 1 ? largeRound1Candidate : 'const atomicWriter = true;\n';
        return { content: body, usage: { input: 2000, output: 1200, total: 3200 } };
      }
      if (s.phase === 'acceptance') {
        const match = args.task.request.match(/结构为 (\{.*?\})。/);
        const parsed = JSON.parse(match[1]);
        for (const k of Object.keys(parsed.checks)) parsed.checks[k] = 'checked ' + k;
        if (s.executionRound === 1 && !round1AccInjected) {
          round1AccInjected = true;
          // Reviewer attempts to downgrade unsafe_write red card to suggestion!
          parsed.findings = [
            { rule: 'unsafe_write', location: 'writer.js:12', candidate: 'write tmp + rename', covers: 'atomic write', severity: 'suggestion' },
            { rule: 'pure', lines: 10, location: 'writer.js:3', candidate: 'tidy comment', covers: 'readability', severity: 'suggestion' }
          ];
        } else {
          parsed.findings = [];
        }
        return { content: JSON.stringify(parsed), usage: { input: 2200, output: 600, total: 2800 } };
      }
      throw Error('unexpected phase ' + s.phase);
    }
  });

  // Intercepted BEFORE confirmation when calls=2 < 6
  const blockedP1 = await wfRunner.preview(wfReq);
  assert.equal(blockedP1.state, 'budget_stop');
  assert.equal(blockedP1.decision, 'HOLD_AND_ESCALATE');
  assert.equal(blockedP1.reason, 'insufficient_workflow_budget');
  assert.equal(blockedP1.lookahead.minCalls, 6);
  assert.equal(blockedP1.shortfall.calls, 4);
  assert.ok(blockedP1.lookahead.tokens.low <= blockedP1.lookahead.tokens.expected);
  assert.ok(blockedP1.lookahead.tokens.expected <= blockedP1.lookahead.tokens.high);
  assert.equal(wfSeen.length, 0);

  // Expand budget -> release workflow
  wfStore.append(wfStore.snapshot().revision, { type: 'expand_budget', workflowLimits: { calls: 12, tokens: 300000 } });
  const p1Plan = await wfRunner.preview(wfReq);
  assert.equal(p1Plan.state, 'awaiting_confirmation');
  const p1Res = await wfRunner.run(p1Plan.batchId);
  assert.equal(p1Res.state, 'awaiting_draft');

  // Submit draft -> P2 plan_review (clean pass) -> approve
  const draftPacket = { plan: 'Use temp file and atomic rename', repository: 'No external deps', packages: [] };
  wfStore.material(wfStore.snapshot().revision, 'draft', draftPacket);
  const p2Plan = await wfRunner.preview(wfReq);
  assert.equal(p2Plan.state, 'awaiting_confirmation');
  const p2Res = await wfRunner.run(p2Plan.batchId);
  assert.equal(p2Res.state, 'awaiting_approval');
  const sApr = wfStore.snapshot();
  wfStore.append(sApr.revision, { type: 'approve', version: sApr.version, planHash: sApr.planHash });

  // P3 implementation round 1 (~15.2KB <= 40KB) -> evidence
  const p3r1Plan = await wfRunner.preview(wfReq);
  assert.equal(p3r1Plan.state, 'awaiting_confirmation');
  const p3r1Res = await wfRunner.run(p3r1Plan.batchId);
  assert.equal(p3r1Res.state, 'awaiting_evidence');
  const cand1Hash = p3r1Res.artifacts[0].sha256;
  wfStore.material(wfStore.snapshot().revision, 'evidence', {
    candidateHash: cand1Hash, diff: '+atomic candidate', dependencies: 'none',
    tests: { status: 'passed', summary: 'unit tests passed' }, packages: []
  });

  // ---------------------------------------------------------------------------
  // 7. Red-card rejection (unsafe_write cannot be downgraded) -> incremental rework
  //    -> summarizeRoundClosure() closure -> attest -> recordAcceptance -> handoff -> completed
  // ---------------------------------------------------------------------------
  const p4r1Plan = await wfRunner.preview(wfReq);
  assert.equal(p4r1Plan.state, 'awaiting_confirmation');
  const p4r1Res = await wfRunner.run(p4r1Plan.batchId);
  assert.equal(p4r1Res.phase, 'implementation');
  assert.equal(wfStore.snapshot().executionRound, 2);
  const r1Report = JSON.parse(wfStore.byHash(wfStore.snapshot().reviews.at(-1).reportHash));
  assert.equal(r1Report.verdict, 'reject');
  const redFinding = r1Report.findings.find(f => f.rule === 'unsafe_write');
  assert.equal(redFinding.severity, 'blocker', 'unsafe_write floor must block reviewer downgrade to suggestion');

  // Rework round 2: verify incremental context shrinks prompt >50% and omits previous.txt
  const p3r2Plan = await wfRunner.preview(wfReq);
  assert.equal(p3r2Plan.state, 'awaiting_confirmation');
  assert.ok(p3r2Plan.incrementalContext.reductionRatio > 0.5);
  const p3r2Res = await wfRunner.run(p3r2Plan.batchId);
  assert.equal(p3r2Res.state, 'awaiting_evidence');
  assert.ok(round2ImplDeps, 'round 2 implementation deps must be captured');
  assert.equal(round2ImplDeps.some(d => d.file === 'previous.txt'), false);
  const corrPacket = JSON.parse(round2ImplDeps.find(d => d.file === 'corrections.json').content);
  assert.equal(corrPacket.openDefects.length, 1);
  assert.equal(corrPacket.openDefects[0].rule, 'unsafe_write');

  // Round-2 acceptance: blocker closed -> allClosed === true, verdict === 'verify'
  const cand2Hash = p3r2Res.artifacts[0].sha256;
  wfStore.material(wfStore.snapshot().revision, 'evidence', {
    candidateHash: cand2Hash, diff: '+atomicWriter=true', dependencies: 'none',
    tests: { status: 'passed', summary: 'all tests passed' }, packages: []
  });
  const p4r2Plan = await wfRunner.preview(wfReq);
  assert.equal(p4r2Plan.state, 'awaiting_confirmation');
  const p4r2Res = await wfRunner.run(p4r2Plan.batchId);
  assert.equal(p4r2Res.state, 'awaiting_verification');
  assert.ok(p4r2Res.roundClosure);
  assert.equal(p4r2Res.roundClosure.counts.closed, 1);
  assert.equal(p4r2Res.roundClosure.counts.remaining, 0);
  assert.equal(p4r2Res.roundClosure.counts.introduced, 0);
  assert.equal(p4r2Res.roundClosure.allClosed, true);

  // Human attestation binds exact reportHash -> triggers recordAcceptance() -> handoff -> completed
  const sAtt = wfStore.snapshot();
  const reportHash = sAtt.reviews.at(-1).reportHash;
  wfStore.append(sAtt.revision, { type: 'attest', reportHash });
  wfRunner.recordAcceptance();
  const sHan = wfStore.snapshot();
  wfStore.append(sHan.revision, { type: 'handoff', evidenceHash: sHan.evidenceHash });
  assert.equal(wfStore.snapshot().state, 'completed');

  // ---------------------------------------------------------------------------
  // 8. Settlement updates 5D memory & effectiveAbility calibration
  // ---------------------------------------------------------------------------
  const finalView = ledger.view();
  const mem5dKeys = Object.keys(finalView.memory5d);
  assert.ok(mem5dKeys.length > 0, 'memory5d must be populated after confirmed lifecycle runs');
  const firstMem = finalView.memory5d[mem5dKeys[0]];
  assert.ok(Number.isSafeInteger(firstMem.ewmaInput) && firstMem.ewmaInput > 0);
  assert.ok(Number.isSafeInteger(firstMem.ewmaOutput) && firstMem.ewmaOutput > 0);

  const residualEntries = Object.entries(finalView.abilityResidualDetails || {});
  assert.ok(residualEntries.length > 0, 'abilityResidualDetails must record attested acceptance outcome');
  const [, resStat] = residualEntries[0];
  const calibrated = R.effectiveAbility(90, resStat);
  assert.ok(Number.isSafeInteger(calibrated) && calibrated >= 0 && calibrated <= 100);
});
