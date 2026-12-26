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

const W = require('../workers.cjs');
const E = require('../execution.cjs');
const R = require('../router.js');
const { approve } = require('../approve.cjs');

test('3.2 #15 unified 40KB candidate cap rejects 45KB/65002B with PAYLOAD_BUDGET_EXCEEDED', async t => {
  assert.equal(W.MAX_PROMPT_BYTES, 64000);
  assert.equal(W.REVIEW_OVERHEAD_RESERVE_BYTES, 24000);
  assert.equal(W.MAX_CANDIDATE_FILE_BYTES, 40000);
  assert.equal(W.checkCandidateBudget('a'.repeat(40000)).ok, true);
  assert.equal(W.checkCandidateBudget('a'.repeat(45000)).code, 'PAYLOAD_BUDGET_EXCEEDED');
  assert.equal(W.checkCandidateBudget('a'.repeat(65002)).code, 'PAYLOAD_BUDGET_EXCEEDED');

  // Upstream serial executor: 39,500B passes; 45,000B and 65,002B return PAYLOAD_BUDGET_EXCEEDED.
  for (const [size, expectOk] of [[39500, true], [45000, false], [65002, false]]) {
    const dir = makeTemp(t);
    const ledger = openLedger({ dir: path.join(dir, 'ledger'), env: {} });
    const runner = E.executor({
      dir, ledger,
      scan: async () => makeTelemetry(),
      work: async () => ({
        content: '//' + 'x'.repeat(size - 2),
        usage: { input: 200, output: 100, total: 300 }
      })
    });
    const id = randomUUID();
    approve(dir, id);
    runner.begin(id, { parts: [{ text: 'generate helper', role: 2, level: 'easy', after: [], format: 'js' }] });
    await runner.wait();
    const job = runner.status(id);
    if (expectOk) {
      assert.equal(job.state, 'completed');
    } else {
      assert.equal(job.state, 'paused');
      assert.equal(job.errorCode, 'PAYLOAD_BUDGET_EXCEEDED');
      assert.equal(job.decision.reason, 'PAYLOAD_BUDGET_EXCEEDED');
      assert.equal(job.receipts[0].errorCode, 'PAYLOAD_BUDGET_EXCEEDED');
    }
  }

  // Downstream workflow acceptance preview: <=40KB passes; 45KB and 65,002B fail explicitly.
  for (const [size, expectOk] of [[39500, true], [45000, false], [65002, false]]) {
    const rig = createWorkflowRig(t);
    const body = '//' + 'x'.repeat(size - 2);
    const propSaved = rig.store.save('proposal');
    const draftObj = { plan: 'p', repository: 'r', packages: [] };
    const draftSaved = rig.store.save(JSON.stringify(draftObj));
    const candSaved = rig.store.save(body);
    const evSaved = rig.store.save(JSON.stringify({
      candidateHash: candSaved.sha256, diff: '+ok', dependencies: 'none',
      tests: { status: 'passed', summary: 'ok' }, packages: []
    }));
    const s = rig.store.snapshot();
    const p1 = randomUUID();
    rig.store.append(s.revision, { type: 'begin', planId: p1, phase: 'proposals', inputHash: hash('i1') });
    rig.store.append(rig.store.snapshot().revision, {
      type: 'finish', planId: p1,
      artifacts: [
        { slot: 1, pool: 'codex', sha256: propSaved.sha256, file: propSaved.file },
        { slot: 2, pool: 'agy', sha256: propSaved.sha256, file: propSaved.file }
      ]
    });
    rig.store.append(rig.store.snapshot().revision, { type: 'draft', sha256: draftSaved.sha256, planHash: hash(draftObj.plan) });
    const p2 = randomUUID();
    rig.store.append(rig.store.snapshot().revision, { type: 'begin', planId: p2, phase: 'plan_review', inputHash: hash('i2') });
    const sRev = rig.store.snapshot();
    const Q = require('../quality.cjs');
    const makeReview = slot => {
      const spec = Q.reviewSpec(sRev, slot);
      for (const k of Object.keys(spec.checks)) spec.checks[k] = 'verified fixture for ' + k;
      return rig.store.save(JSON.stringify(spec));
    };
    const r1 = makeReview(1), r2 = makeReview(2);
    rig.store.append(rig.store.snapshot().revision, {
      type: 'finish', planId: p2,
      artifacts: [
        { slot: 1, pool: 'codex', sha256: r1.sha256, file: r1.file },
        { slot: 2, pool: 'agy', sha256: r2.sha256, file: r2.file }
      ]
    });
    const graded = rig.store.grade(rig.store.snapshot().revision);
    assert.equal(graded.state, 'awaiting_approval');
    rig.store.append(graded.revision, { type: 'approve', version: graded.version, planHash: graded.planHash });
    const p3 = randomUUID();
    rig.store.append(rig.store.snapshot().revision, { type: 'begin', planId: p3, phase: 'implementation', inputHash: hash('i3') });
    rig.store.append(rig.store.snapshot().revision, {
      type: 'finish', planId: p3,
      artifacts: [{ slot: 1, pool: 'codex', sha256: candSaved.sha256, file: candSaved.file }]
    });
    rig.store.append(rig.store.snapshot().revision, { type: 'evidence', sha256: evSaved.sha256, candidateHash: candSaved.sha256 });
    const preview = await rig.runner.preview(rig.request);
    if (expectOk) {
      assert.equal(preview.state, 'awaiting_confirmation');
    } else {
      assert.equal(preview.state, 'paused');
      assert.equal(preview.reason, 'PAYLOAD_BUDGET_EXCEEDED');
      assert.equal(preview.errorCode, 'PAYLOAD_BUDGET_EXCEEDED');
      assert.equal(preview.payloadBudget.bytes, size);
      assert.equal(preview.payloadBudget.maxBytes, 40000);
    }
  }
});

test('3.2 #18 bilingual EN/ZH high-risk keyword matrix escalates reviewFloor and classifyTaskRisk', () => {
  const highRiskPairs = [
    ['Implement user authentication flow', '实现用户认证流程'],
    ['Add role authorization middleware', '添加角色授权鉴权中间件'],
    ['Configure AES-256 encryption layer', '配置数据加密层'],
    ['Rotate service credential storage', '轮换服务密钥与凭据存储'],
    ['Check privilege escalation boundaries', '检查越权与权限边界'],
    ['Protect forms against CSRF attacks', '防护跨站请求伪造 CSRF 攻击'],
    ['Sanitize template output to prevent XSS', '清理模板输出防止 XSS'],
    ['Fix SQL injection in search query', '修复搜索查询中的 SQL 注入']
  ];
  for (const [en, zh] of highRiskPairs) {
    assert.equal(R.reviewFloor('normal', en), 90, `reviewFloor EN: ${en}`);
    assert.equal(R.reviewFloor('normal', zh), 90, `reviewFloor ZH: ${zh}`);
    const rEn = R.classifyTaskRisk({ text: en, role: 'coding', level: 'normal' });
    const rZh = R.classifyTaskRisk({ text: zh, role: 'coding', level: 'normal' });
    assert.equal(rEn.effectiveLevel, 'hard', `classifyTaskRisk EN level: ${en}`);
    assert.equal(rEn.allowCascade, false, `classifyTaskRisk EN cascade: ${en}`);
    assert.ok(rEn.reasons.includes('security_or_migration'), `reason EN: ${en}`);
    assert.equal(rZh.effectiveLevel, 'hard', `classifyTaskRisk ZH level: ${zh}`);
    assert.equal(rZh.allowCascade, false, `classifyTaskRisk ZH cascade: ${zh}`);
  }
  // Benign tasks (including non-security uses of token/hash words) stay normal / floor 80.
  for (const benign of [
    'Format spacing and button color tokens',
    'Compute deterministic cache hash for static assets',
    '调整页面间距与按钮样式说明'
  ]) {
    assert.equal(R.reviewFloor('normal', benign), 80, `benign floor: ${benign}`);
    const r = R.classifyTaskRisk({ text: benign, role: 'coding', level: 'normal' });
    assert.equal(r.effectiveLevel, 'normal', `benign level: ${benign}`);
    assert.equal(r.allowCascade, true, `benign cascade: ${benign}`);
  }
});

test('3.3 unified 5D memory writes and cost estimation across serial executor and workflow preview', async t => {
  const dir = makeTemp(t);
  const ledger = openLedger({ dir: path.join(dir, 'ledger'), env: { ROUTELAB_POOL_TOKENS: '500000' } });
  const runner = E.executor({
    dir, ledger,
    scan: async () => makeTelemetry({ agy: { state: 'missing', models: [], windows: [] } }),
    work: async () => ({
      content: 'const answer = 42;',
      usage: { input: 28000, output: 9000, total: 37000 }
    })
  });
  const part = { text: 'implement utility', role: 2, level: 'normal', after: [], format: 'js' };

  // Run 1: serial executor populates memory5d with split ewmaInput / ewmaOutput.
  const id1 = randomUUID();
  approve(dir, id1);
  runner.begin(id1, { parts: [part] });
  await runner.wait();
  const job1 = runner.status(id1);
  assert.equal(job1.state, 'completed');
  assert.equal(job1.receipts[0].estimateBand.source, 'prior');
  const keys1 = Object.keys(ledger.view().memory5d);
  assert.ok(keys1.some(k => k.startsWith('codex|') && k.includes('|implementation|medium|')));

  // Run 2: second confirmed sample builds samples=2 in memory5d.
  const id2 = randomUUID();
  approve(dir, id2);
  runner.begin(id2, { parts: [part] });
  await runner.wait();
  const job2 = runner.status(id2);
  assert.equal(job2.state, 'completed');

  // Run 3: serial executor reservation now visibly shifts to source='memory5d' reflecting higher EWMA.
  const id3 = randomUUID();
  approve(dir, id3);
  runner.begin(id3, { parts: [part] });
  await runner.wait();
  const job3 = runner.status(id3);
  assert.equal(job3.state, 'completed');
  const band3 = job3.receipts[0].estimateBand;
  assert.equal(band3.source, 'memory5d');
  assert.ok(band3.samples >= 2);
  assert.ok(band3.expected > job1.receipts[0].estimateBand.expected,
    `Expected memory5d estimate ${band3.expected} > cold start ${job1.receipts[0].estimateBand.expected}`);

  // Workflow preview also uses the exact same 5D memory estimator and passes reserveWave.
  const wfBase = makeTemp(t);
  const wfId = randomUUID();
  const wfLedger = openLedger({ dir: path.join(wfBase, 'ledger'), env: { ROUTELAB_POOL_TOKENS: '500000' } });
  for (let i = 0; i < 3; i++) {
    const cid = randomUUID() + ':1:1';
    assert.equal(wfLedger.reserve({
      id: cid, pool: 'codex', tokens: 45000, estimate: 18000, level: 'normal',
      model: 'gpt-6.1-terra', role: 'proposal', difficulty: 'medium', reasoningEffort: 'low',
      dependencyTokens: 0
    }), 'reserved');
    wfLedger.submit(cid, { id: 'codex' });
    wfLedger.settle(cid, 'confirmed', 42000, 0, false, {
      usageSource: 'official_receipt', inputTokens: 30000, outputTokens: 12000
    });
  }
  const store = openWorkflowStore({ base: wfBase, workflowId: wfId });
  const req = 'Design modular scheduler';
  store.append(0, {
    type: 'create', workflowId: wfId, workflowLimits: { calls: 10, tokens: 300000 },
    requestHash: hash(req), privacy: 'any', level: 'normal', highRisk: false, zeroDependencies: true
  });
  const wfRunner = WF.createWave({
    store, ledger: wfLedger,
    scan: async () => makeTelemetry(),
    authorize: plan => ({ batchId: plan.batchId, consents: [] }),
    work: async args => {
      assert.equal(consume(args.grant, args), true);
      args.onSubmission(true);
      return { content: 'proposal ok', usage: { input: 1000, output: 500, total: 1500 } };
    }
  });
  const plan = await wfRunner.preview(req);
  assert.equal(plan.state, 'awaiting_confirmation');
  const codexAssign = plan.assignments.find(a => a.pool === 'codex');
  assert.ok(codexAssign, 'codex branch expected');
  const est5d = WF.estimate([{ phase: 'proposals', pool: 'codex', level: 'normal', estimate: 18000, model: codexAssign.model, reasoningEffort: codexAssign.effort }], wfLedger.view());
  assert.ok(est5d.first.expected > 20000);
  const done = await wfRunner.run(plan.batchId);
  assert.equal(done.state, 'awaiting_draft');
});

test('3.4 applyOutputGovernance is wired into work() and 4-way error classes diverge cleanly', async t => {
  // 1. Direct governance verification on prompt_guard vs native_param adapters.
  const dshGov = W.applyOutputGovernance('dsh', { effort: 'medium', maxOutputTokens: 16384, outputContract: { type: 'object', required: ['content'] } }, 'base');
  assert.equal(dshGov.nativeEffort, 'low');
  assert.match(dshGov.message, /\[OUTPUT_GOVERNANCE\]/);
  assert.match(dshGov.message, /max_output_tokens_budget: 16384/);
  const dsGov = W.applyOutputGovernance('ds', { effort: 'enabled', maxOutputTokens: 8192 }, 'base');
  assert.equal(dsGov.nativeMaxOutputTokens, 8192);
  assert.equal(dsGov.message, 'base');

  // Verify work() records outputGovernance metadata and runs applyOutputGovernance (via ds mock fetch).
  const oldKey = process.env.DEEPSEEK_API_KEY;
  const oldFetch = global.fetch;
  let capturedBody = null;
  try {
    process.env.DEEPSEEK_API_KEY = 'fixture-key';
    global.fetch = async (_, init) => {
      capturedBody = JSON.parse(init.body);
      return {
        ok: true,
        body: (async function* () {
          yield Buffer.from(JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ content: 'ok' }) }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
          }));
        })()
      };
    };
    const wDir = makeTemp(t);
    const wLedger = openLedger({ dir: path.join(wDir, 'ledger'), env: {}, limits: { calls: 10, tokens: 100000, apiCents: 100 } });
    const cid = randomUUID() + ':1:1';
    assert.equal(wLedger.reserve({ id: cid, pool: 'ds', tokens: 200, apiCents: 1 }), 'reserved');
    const taskObj = { target: 'a.txt', request: 'hi' };
    const grant = wLedger.submit(cid, { id: 'ds', model: 'deepseek-flash', effort: 'off', task: taskObj });
    const wRes = await W.work({
      id: 'ds', model: 'deepseek-flash', effort: 'off',
      task: taskObj,
      signal: new AbortController().signal, timeoutSeconds: 5, grant,
      governance: { maxOutputTokens: 6144, outputContract: { type: 'object', required: ['content'] } }
    });
    assert.equal(wRes.error, undefined, JSON.stringify(wRes));
    assert.equal(capturedBody.max_tokens, 6144);
    assert.equal(wRes.outputGovernance.recorded, true);
    assert.equal(wRes.outputGovernance.nativeMaxOutputTokens, 6144);
  } finally {
    global.fetch = oldFetch;
    if (oldKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = oldKey;
  }

  // 2. 4-way taxonomy helper checks.
  assert.deepEqual(W.DISPATCH_ERROR_CATEGORIES, ['truncation', 'format_error', 'quality_failure', 'protocol_error']);
  assert.equal(W.classifyDispatchOutputError({ finishReason: 'length', content: '{"a":1}' }).category, 'truncation');
  assert.equal(W.classifyDispatchOutputError({ content: '{"content":"partial', outputsValid: false }).category, 'truncation');
  assert.equal(W.classifyDispatchOutputError({ error: 'format_error' }).category, 'format_error');
  assert.equal(W.classifyDispatchOutputError({ error: 'quality_failure' }).category, 'quality_failure');
  assert.equal(W.classifyDispatchOutputError({ error: 'protocol_error' }).category, 'protocol_error');

  const okResp = { content: 'const ok = 1;', usage: { input: 200, output: 100, total: 300 } };
  const usage = { input: 200, output: 100, total: 300 };

  // Branch A: truncation retries on SAME model/effort with widened maxOutputTokens (no effort escalation).
  {
    const dir = makeTemp(t);
    const ledger = openLedger({ dir: path.join(dir, 'ledger'), env: { ROUTELAB_POOL_TOKENS: '500000' } });
    let calls = 0;
    const runner = E.executor({
      dir, ledger,
      scan: async () => makeTelemetry({ codex: { models: ['gpt-6.1-terra'] }, agy: { state: 'missing', models: [], windows: [] } }),
      work: async () => ++calls === 1
        ? { error: 'truncation', finishReason: 'length', usage }
        : okResp
    });
    const id = randomUUID();
    approve(dir, id);
    runner.begin(id, { parts: [{ text: 'write helper', role: 2, level: 'normal', after: [], format: 'js' }] });
    await runner.wait();
    const job = runner.status(id);
    assert.equal(job.state, 'completed');
    assert.equal(job.receipts.length, 2);
    assert.equal(job.receipts[0].errorCategory, 'truncation');
    assert.equal(job.receipts[0].retryStrategy, 'widen_output_ceiling');
    assert.equal(job.receipts[0].outputGovernance.applied, true);
    assert.equal(job.receipts[1].model, job.receipts[0].model);
    assert.equal(job.receipts[1].effort, job.receipts[0].effort);
    assert.ok(job.receipts[1].outputGovernance.maxOutputTokens > job.receipts[0].outputGovernance.maxOutputTokens);
  }

  // Branch B: format_error tags retry_with_schema_hint and retries cleanly.
  {
    const dir = makeTemp(t);
    const ledger = openLedger({ dir: path.join(dir, 'ledger'), env: { ROUTELAB_POOL_TOKENS: '500000' } });
    let calls = 0;
    const runner = E.executor({
      dir, ledger,
      scan: async () => makeTelemetry({ codex: { models: ['gpt-6.1-terra'] }, agy: { state: 'missing', models: [], windows: [] } }),
      work: async () => ++calls === 1 ? { error: 'format_error', usage } : okResp
    });
    const id = randomUUID();
    approve(dir, id);
    runner.begin(id, { parts: [{ text: 'write helper', role: 2, level: 'normal', after: [], format: 'js' }] });
    await runner.wait();
    const job = runner.status(id);
    assert.equal(job.state, 'completed');
    assert.equal(job.receipts[0].errorCategory, 'format_error');
    assert.equal(job.receipts[0].retryStrategy, 'retry_with_schema_hint');
  }

  // Branch C: quality_failure triggers escalate_capability with passProbJump >= 0.08.
  {
    const dir = makeTemp(t);
    const ledger = openLedger({ dir: path.join(dir, 'ledger'), env: { ROUTELAB_POOL_TOKENS: '500000' } });
    let calls = 0;
    const runner = E.executor({
      dir, ledger,
      scan: async () => makeTelemetry({ codex: { models: ['gpt-6-luna'] }, agy: { models: ['gemini-4-neon-high'] } }),
      work: async () => ++calls === 1 ? { error: 'quality_failure', usage } : okResp
    });
    const id = randomUUID();
    approve(dir, id);
    runner.begin(id, { parts: [{ text: 'write helper', role: 2, level: 'easy', after: [], format: 'js' }] });
    await runner.wait();
    const job = runner.status(id);
    assert.equal(job.state, 'completed');
    assert.equal(job.receipts[0].errorCategory, 'quality_failure');
    assert.equal(job.receipts[0].retryStrategy, 'escalate_capability');
    assert.ok(job.receipts[1].v2.passProbJump >= 0.08);
  }

  // Branch D: protocol_error avoids faulting pool and records adapter fault (never quality upgrade).
  {
    const dir = makeTemp(t);
    const ledger = openLedger({ dir: path.join(dir, 'ledger'), env: { ROUTELAB_POOL_TOKENS: '500000' } });
    let calls = 0;
    const runner = E.executor({
      dir, ledger,
      scan: async () => makeTelemetry({ codex: { models: ['gpt-6.1-terra'] }, agy: { models: ['gemini-helium-high'] } }),
      work: async () => ++calls === 1 ? { error: 'protocol_error', usage } : okResp
    });
    const id = randomUUID();
    approve(dir, id);
    runner.begin(id, { parts: [{ text: 'write helper', role: 2, level: 'normal', after: [], format: 'js' }] });
    await runner.wait();
    const job = runner.status(id);
    assert.equal(job.state, 'completed');
    assert.equal(job.receipts[0].errorCategory, 'protocol_error');
    assert.equal(job.receipts[0].retryStrategy, 'circuit_break_or_reroute');
    assert.notEqual(job.receipts[1].pool, job.receipts[0].pool);
    assert.equal(job.receipts[1].v2.passProbJump, undefined);
  }
});

test('3.5 incremental rework context, round closure enforcement and scheduling rationale', async t => {
  const Q = require('../quality.cjs');

  // 1. Round-2 implementation rework omits previous.txt and shrinks prompt via assembleIncrementalContext.
  const rig = createWorkflowRig(t, {
    calls: 12, tokens: 300000,
    worker: args => ({ content: args.task.target.endsWith('.js') ? 'const fixed = 1;' : 'proposal', usage: { input: 200, output: 100, total: 300 } })
  });
  const largeCand = '//' + 'a'.repeat(15000);
  const propSaved = rig.store.save('proposal');
  const draftObj = { plan: 'Implement feature X', repository: 'Existing helpers', packages: [] };
  const draftSaved = rig.store.save(JSON.stringify(draftObj));
  const cand1Saved = rig.store.save(largeCand);
  const p1 = randomUUID();
  rig.store.append(rig.store.snapshot().revision, { type: 'begin', planId: p1, phase: 'proposals', inputHash: hash('p1') });
  rig.store.append(rig.store.snapshot().revision, {
    type: 'finish', planId: p1,
    artifacts: [
      { slot: 1, pool: 'codex', sha256: propSaved.sha256, file: propSaved.file },
      { slot: 2, pool: 'agy', sha256: propSaved.sha256, file: propSaved.file }
    ]
  });
  rig.store.append(rig.store.snapshot().revision, { type: 'draft', sha256: draftSaved.sha256, planHash: hash(draftObj.plan) });
  const p2 = randomUUID();
  rig.store.append(rig.store.snapshot().revision, { type: 'begin', planId: p2, phase: 'plan_review', inputHash: hash('p2') });
  const sRev = rig.store.snapshot();
  const makeReview = (slot, findings = []) => {
    const spec = Q.reviewSpec(sRev, slot);
    for (const k of Object.keys(spec.checks)) spec.checks[k] = 'verified fixture for ' + k;
    spec.findings = findings;
    return rig.store.save(JSON.stringify(spec));
  };
  const r1a = makeReview(1), r1b = makeReview(2);
  rig.store.append(rig.store.snapshot().revision, {
    type: 'finish', planId: p2,
    artifacts: [
      { slot: 1, pool: 'codex', sha256: r1a.sha256, file: r1a.file },
      { slot: 2, pool: 'agy', sha256: r1b.sha256, file: r1b.file }
    ]
  });
  const approved = rig.store.grade(rig.store.snapshot().revision);
  rig.store.append(approved.revision, { type: 'approve', version: approved.version, planHash: approved.planHash });
  const p3 = randomUUID();
  rig.store.append(rig.store.snapshot().revision, { type: 'begin', planId: p3, phase: 'implementation', inputHash: hash('p3') });
  rig.store.append(rig.store.snapshot().revision, {
    type: 'finish', planId: p3,
    artifacts: [{ slot: 1, pool: 'codex', sha256: cand1Saved.sha256, file: cand1Saved.file }]
  });
  const ev1 = rig.store.save(JSON.stringify({
    candidateHash: cand1Saved.sha256, diff: '+const x = 1;', dependencies: 'none',
    tests: { status: 'passed', summary: 'ok' }, packages: []
  }));
  rig.store.append(rig.store.snapshot().revision, { type: 'evidence', sha256: ev1.sha256, candidateHash: cand1Saved.sha256 });
  const p4 = randomUUID();
  rig.store.append(rig.store.snapshot().revision, { type: 'begin', planId: p4, phase: 'acceptance', inputHash: hash('p4') });
  const sAcc1 = rig.store.snapshot();
  const blocker1 = { rule: 'unsafe_write', location: 'file.js:12', candidate: 'use temp rename', covers: 'atomic write', severity: 'blocker' };
  const suggestion1 = { rule: 'pure', lines: 10, location: 'file.js:3', candidate: 'polish comment', covers: 'readability', severity: 'suggestion' };
  const accSpec1 = Q.reviewSpec(sAcc1, 1);
  for (const k of Object.keys(accSpec1.checks)) accSpec1.checks[k] = 'checked ' + k;
  accSpec1.findings = [blocker1, suggestion1];
  const acc1Saved = rig.store.save(JSON.stringify(accSpec1));
  rig.store.append(rig.store.snapshot().revision, {
    type: 'finish', planId: p4,
    artifacts: [{ slot: 1, pool: 'agy', sha256: acc1Saved.sha256, file: acc1Saved.file }]
  });
  const acc1Graded = rig.store.grade(rig.store.snapshot().revision);
  assert.equal(acc1Graded.phase, 'implementation');
  assert.equal(acc1Graded.executionRound, 2);

  // Preview round 2 implementation -> must expose incrementalContext (>50% reduction) and omit previous.txt.
  const r2Preview = await rig.runner.preview(rig.request);
  assert.equal(r2Preview.state, 'awaiting_confirmation');
  assert.ok(r2Preview.incrementalContext.reductionRatio > 0.5,
    `Expected >50% incremental reduction, got ${r2Preview.incrementalContext.reductionRatio}`);
  assert.ok(r2Preview.incrementalContext.incrementalBytes < r2Preview.incrementalContext.baselineBytes);
  assert.ok(r2Preview.routingReason);
  assert.ok(Array.isArray(r2Preview.schedulingRationale.rejectedCandidates));
  assert.ok(Array.isArray(r2Preview.schedulingRationale.rerouteReasons));

  // Execute round 2 implementation and verify task.dependencies omits previous.txt and filters suggestions.
  await rig.runner.run(r2Preview.batchId);
  const deps = rig.seen[0].task.dependencies;
  assert.equal(deps.some(d => d.file === 'previous.txt'), false, 'previous.txt must not be resent');
  const corr = JSON.parse(deps.find(d => d.file === 'corrections.json').content);
  assert.equal(corr.openDefects.length, 1);
  assert.equal(corr.openDefects[0].rule, 'unsafe_write');
  assert.equal(corr.keyDiff, '+const x = 1;');

  // Verify workflowView exposes routingReason, schedulingRationale, incrementalContext without leaking secrets.
  const wv = B.workflowView(rig.store.snapshot(), rig.ledger.view(rig.scope).workflow, {
    busy: false, stopping: false, preview: r2Preview
  });
  assert.equal(wv.preview.routingReason, r2Preview.routingReason);
  assert.deepEqual(wv.preview.incrementalContext, r2Preview.incrementalContext);
  assert.ok(wv.preview.schedulingRationale);
  assert(!/\"(?:nonce|ticket|consents|grant|batchId|operatorUrl|decisionId)\":/.test(JSON.stringify(wv)));

  // 2. summarizeRoundClosure enforced in round-2 acceptance grading.
  const cand2Saved = rig.store.snapshot().artifacts.at(-1);
  const ev2 = rig.store.save(JSON.stringify({
    candidateHash: cand2Saved.sha256, diff: '+atomic rename', dependencies: 'none',
    tests: { status: 'passed', summary: 'ok' }, packages: []
  }));
  rig.store.append(rig.store.snapshot().revision, { type: 'evidence', sha256: ev2.sha256, candidateHash: cand2Saved.sha256 });
  const p6 = randomUUID();
  rig.store.append(rig.store.snapshot().revision, { type: 'begin', planId: p6, phase: 'acceptance', inputHash: hash('p6') });
  const sAcc2 = rig.store.snapshot();
  // Case A: blocker1 closed, but new blocker2 introduced -> allClosed=false, reject.
  const accSpec2Bad = Q.reviewSpec(sAcc2, 1);
  for (const k of Object.keys(accSpec2Bad.checks)) accSpec2Bad.checks[k] = 'checked ' + k;
  accSpec2Bad.findings = [{ rule: 'security', location: 'file.js:40', candidate: 'escape html', covers: 'xss guard', severity: 'blocker' }];
  const acc2BadSaved = rig.store.save(JSON.stringify(accSpec2Bad));
  const reportBad = Q.evaluate(
    { ...sAcc2, state: 'awaiting_verdict', plans: [...sAcc2.plans], artifacts: [...sAcc2.artifacts, { slot: 1, pool: 'agy', sha256: acc2BadSaved.sha256, file: acc2BadSaved.file, planId: p6, phase: 'acceptance', round: 2 }] },
    h => h === acc2BadSaved.sha256 ? JSON.stringify(accSpec2Bad) : rig.store.byHash(h)
  );
  assert.equal(reportBad.verdict, 'reject');
  assert.equal(reportBad.roundClosure.counts.closed, 1);
  assert.equal(reportBad.roundClosure.counts.introduced, 1);
  assert.equal(reportBad.roundClosure.allClosed, false);

  // Case B: blocker1 closed, 0 remaining, 0 introduced -> allClosed=true, verify.
  const accSpec2Good = Q.reviewSpec(sAcc2, 1);
  for (const k of Object.keys(accSpec2Good.checks)) accSpec2Good.checks[k] = 'checked ' + k;
  accSpec2Good.findings = [];
  const acc2GoodSaved = rig.store.save(JSON.stringify(accSpec2Good));
  const reportGood = Q.evaluate(
    { ...sAcc2, state: 'awaiting_verdict', plans: [...sAcc2.plans], artifacts: [...sAcc2.artifacts, { slot: 1, pool: 'agy', sha256: acc2GoodSaved.sha256, file: acc2GoodSaved.file, planId: p6, phase: 'acceptance', round: 2 }] },
    h => h === acc2GoodSaved.sha256 ? JSON.stringify(accSpec2Good) : rig.store.byHash(h)
  );
  assert.equal(reportGood.verdict, 'verify');
  assert.equal(reportGood.roundClosure.counts.closed, 1);
  assert.equal(reportGood.roundClosure.counts.remaining, 0);
  assert.equal(reportGood.roundClosure.counts.introduced, 0);
  assert.equal(reportGood.roundClosure.allClosed, true);
});

test('3.6 ROUTELAB_MODEL_PROFILE loads and validates at startup; invalid explicit profile fails fast', t => {
  const { spawnSync } = require('node:child_process');
  const dir = makeTemp(t);
  const customPath = path.join(dir, 'custom-profile.json');
  fs.writeFileSync(customPath, JSON.stringify({
    version: '9.9',
    abilities: { codex: [91, 92, 93, 94, 95, 96, 97] },
    tierPatterns: { default: ['\\b(tiny)\\b', '\\b(mid)\\b', '\\b(omega)\\b'] },
    economyRules: [{ role: 'docs', poolId: 'mcode', bonus: 40 }]
  }));

  // Valid custom profile auto-loads and applies on module startup without manual applyModelProfile().
  const okRun = spawnSync(process.execPath, [
    '-e',
    "const K=require('./routing-kernel.cjs'),R=require('./router.js'); console.log(JSON.stringify({status:K.getModelProfileStatus(),codex:R.roleScores('codex')}));"
  ], {
    cwd: path.resolve(__dirname, '..'),
    env: { ...process.env, ROUTELAB_MODEL_PROFILE: customPath },
    encoding: 'utf8',
    windowsHide: true
  });
  assert.equal(okRun.status, 0, okRun.stderr);
  const out = JSON.parse(okRun.stdout.trim());
  assert.equal(out.status.loaded, true);
  assert.equal(out.status.explicit, true);
  assert.equal(out.status.version, '9.9');
  assert.deepEqual(out.codex, [91, 92, 93, 94, 95, 96, 97]);

  // Missing explicit profile fails fast.
  const missingRun = spawnSync(process.execPath, [
    '-e', "require('./routing-kernel.cjs');"
  ], {
    cwd: path.resolve(__dirname, '..'),
    env: { ...process.env, ROUTELAB_MODEL_PROFILE: path.join(dir, 'does-not-exist.json') },
    encoding: 'utf8',
    windowsHide: true
  });
  assert.notEqual(missingRun.status, 0);

  // Forbidden __proto__ key in explicit profile fails fast.
  const badKeyPath = path.join(dir, 'bad-key.json');
  fs.writeFileSync(badKeyPath, '{"version":"1.0","abilities":{"__proto__":[1,2,3,4,5,6,7]}}');
  const badKeyRun = spawnSync(process.execPath, [
    '-e', "require('./routing-kernel.cjs');"
  ], {
    cwd: path.resolve(__dirname, '..'),
    env: { ...process.env, ROUTELAB_MODEL_PROFILE: badKeyPath },
    encoding: 'utf8',
    windowsHide: true
  });
  assert.notEqual(badKeyRun.status, 0);

  // Invalid JSON fails fast.
  const badJsonPath = path.join(dir, 'bad-json.json');
  fs.writeFileSync(badJsonPath, '{not json');
  const badJsonRun = spawnSync(process.execPath, [
    '-e', "require('./routing-kernel.cjs');"
  ], {
    cwd: path.resolve(__dirname, '..'),
    env: { ...process.env, ROUTELAB_MODEL_PROFILE: badJsonPath },
    encoding: 'utf8',
    windowsHide: true
  });
  assert.notEqual(badJsonRun.status, 0);
});
