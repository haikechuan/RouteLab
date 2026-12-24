'use strict';
// Phase 1 verification for RouteLab Routing Kernel v2.0:
// - facts-only model-registry.json & validateFactProposal (zero roleScores, no forbidden keys, source required)
// - Gate 1-4 eligibility filter (protocol redline, retired/non-atomic, below bar, same-pool same-slot dominance)
// - demand-side classifyTaskRisk, shadowPriceOf bounds/reset=null/peak schedule
// - 9 real-world selection scenarios + dynamic agy normal shift (expiring -> tight)
// - wave reverse-priority reservation
// - integration: codex modelCatalog, agy orchestrator stripping, readings() agyPartner, kernel role-based ability
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const A = require('../adapters.cjs');
const R = require('../router.js');
const T = require('../telemetry.cjs');
const E = require('../execution.cjs');
const MF = require('../model-filter.cjs');
const { openLedger } = require('../ledger.cjs');
const { createRoutingKernel, loadModelRegistry } = require('../routing-kernel.cjs');

const OFF_PEAK_MS = Date.UTC(2026, 11, 25, 12, 0, 0); // Fri 2026-12-25 12:00 UTC (DeepSeek off-peak)
const PEAK_MS = Date.UTC(2026, 11, 25, 2, 0, 0); // Fri 2026-12-25 02:00 UTC (DeepSeek peak: UTC 01-04)

function fullTelemetry(overrides = {}, nowMs = OFF_PEAK_MS) {
  const agyWin = overrides.agyWin || [
    { group: 'Gemini Models', minutes: 300, remaining: 60, reset: new Date(nowMs + 180 * 60000).toISOString() },
    { group: 'Gemini Models', minutes: 10080, remaining: 60, reset: new Date(nowMs + 5000 * 60000).toISOString() }
  ];
  const partnerWin = overrides.partnerWin || [
    { group: 'Claude and GPT models', minutes: 300, remaining: 80, reset: new Date(nowMs + 180 * 60000).toISOString() },
    { group: 'Claude and GPT models', minutes: 10080, remaining: 50, reset: new Date(nowMs + 4000 * 60000).toISOString() }
  ];
  const codexWin = overrides.codexWin || [
    { minutes: 300, remaining: 70, reset: new Date(nowMs + 180 * 60000).toISOString() },
    { minutes: 10080, remaining: 60, reset: new Date(nowMs + 5000 * 60000).toISOString() }
  ];
  return {
    at: new Date(nowMs).toISOString(),
    agy: {
      state: 'ok',
      plan: 'personal-window',
      selectedGroup: 'Gemini Models',
      groups: ['Gemini Models', 'Claude and GPT models'],
      models: [
        'gemini-4-carbon-low', 'gemini-4-carbon-medium', 'gemini-4-carbon-high',
        'gemini-4-neon-low', 'gemini-4-neon-medium', 'gemini-4-neon-high', 'gemini-4-neon-xhigh',
        'gemini-helium-low', 'gemini-helium-medium', 'gemini-helium-high', 'gemini-helium-xhigh',
        'gemini-4-hydrogen-low', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-high',
        'gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator',
        'claude-opus-5-5-low', 'claude-opus-5-5-medium', 'claude-opus-5-5-high',
        'claude-sonnet-5-5-low', 'claude-sonnet-5-5-medium', 'claude-sonnet-5-5-high'
      ],
      windows: agyWin,
      groupWindows: [...agyWin, ...partnerWin],
      capabilities: { model: true, effort: true, structured: true, xhigh: true }
    },
    codex: {
      state: 'ok',
      models: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna', 'gpt-6.2-astra', 'gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-sol', 'gpt-5.6-luna'],
      windows: codexWin
    },
    dsh: {
      state: 'ok',
      models: ['deepseek-flash', 'deepseek-v4-pro', 'deepseek-chat', 'deepseek-reasoner'],
      capabilities: { headless: true, patch: true, json: true, structured: true },
      protocolCheck: { headless: true, disableToolsVerified: true, officialUsageReceipt: true }
    },
    ds: { state: 'noKey', models: [] }
  };
}

function testRegistryAndFactProposal() {
  const reg = loadModelRegistry();
  assert(reg && reg.schemaVersion === 2);
  const vendors = new Set(Object.values(reg.families).map(f => f.vendor));
  for (const v of ['google', 'anthropic', 'openai', 'deepseek', 'minimax']) {
    assert(vendors.has(v), 'Missing vendor: ' + v);
  }
  for (const [fid, fam] of Object.entries(reg.families)) {
    assert(!Object.hasOwn(fam, 'roleScores'), 'Forbidden roleScores on ' + fid);
    assert(Array.isArray(fam.sources) && fam.sources.length > 0, 'Missing sources on ' + fid);
  }
  assert(reg.retired.includes('deepseek-chat'));
  assert(reg.retired.includes('deepseek-reasoner'));

  // Reject forbidden keys
  assert.throws(() => MF.validateRegistry(JSON.parse('{"schemaVersion":2,"verifiedAt":"2026-12-25","retired":[],"families":{"__proto__":{}}}')));
  // Reject subjective roleScores in registry
  const badReg = JSON.parse(JSON.stringify(reg));
  badReg.families['gemini-helium'].roleScores = [90, 90, 90, 90, 90, 90, 90];
  assert.throws(() => MF.validateRegistry(badReg));

  // Fact proposal validator: reject sourceless, roleScores, forbidden keys
  const baseProp = {
    brand: 'test-vendor',
    cli: 'testcli',
    verifiedAt: '2026-12-25',
    protocolCheck: { headless: true, disableToolsVerified: true, officialUsageReceipt: true },
    models: [{
      familyId: 'test-model-1',
      slot: 'workhorse',
      status: 'active',
      thinkingMode: 'switchable',
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
      costPer1M: { input: 1.0, output: 4.0, cacheRead: 0.1 },
      quotaWeight: 0.4,
      sources: ['https://example.com/models']
    }]
  };
  const okRes = MF.validateFactProposal(baseProp, reg);
  assert.equal(okRes.ok, true);
  assert.equal(okRes.diff.added.length, 1);
  assert.equal(okRes.diff.added[0].familyId, 'test-model-1');

  const noSrc = JSON.parse(JSON.stringify(baseProp));
  noSrc.models[0].sources = [];
  assert.equal(MF.validateFactProposal(noSrc, reg).ok, false);

  const withRoleScores = JSON.parse(JSON.stringify(baseProp));
  withRoleScores.models[0].roleScores = [95, 95, 95, 95, 95, 95, 95];
  assert.equal(MF.validateFactProposal(withRoleScores, reg).ok, false);

  const protoBlocked = JSON.parse(JSON.stringify(baseProp));
  protoBlocked.protocolCheck.officialUsageReceipt = false;
  const pbRes = MF.validateFactProposal(protoBlocked, reg);
  assert.equal(pbRes.protocolOk, false);
  assert.equal(pbRes.diff.blockedByProtocol.length, 1);

  assert.equal(MF.validateFactProposal(JSON.parse('{"__proto__":{}}'), reg).ok, false);
}

function testFourGateFilter() {
  const reg = MF.loadModelRegistry();

  // Gate 1: protocol redline (kimi / doubao style missing usage receipt / disable tools)
  const g1 = MF.filterPoolModels({
    poolId: 'kimi',
    adapterId: 'kimi',
    rawModels: ['kimi-k3'],
    protocolCheck: { headless: true, disableToolsVerified: false, officialUsageReceipt: false },
    registry: reg
  });
  assert.equal(g1.active.length, 0);
  assert.equal(g1.excluded[0].disposition, 'excluded_protocol');

  // Gate 2 & 4: agy strips orchestrator, moves hydrogen to standby_dominated, isolates unknown model
  const gAgy = MF.filterPoolModels({
    poolId: 'agy',
    adapterId: 'agy',
    rawModels: [
      'gemini-4-carbon-low', 'gemini-4-carbon-high',
      'gemini-4-neon-medium',
      'gemini-helium-low', 'gemini-helium-high',
      'gemini-4-hydrogen-low', 'gemini-4-hydrogen-high',
      'gemini-pro-orchestrator-neon',
      'gemini-5-nova-high'
    ],
    protocolCheck: { headless: true, disableToolsVerified: true, officialUsageReceipt: true },
    registry: reg
  });
  assert(gAgy.excluded.some(x => x.id === 'gemini-pro-orchestrator-neon' && x.disposition === 'excluded_non_atomic'));
  assert(gAgy.standby.some(x => x.familyId === 'gemini-4-hydrogen' && x.disposition === 'standby_dominated' && x.dominatedBy === 'gemini-helium'));
  assert(gAgy.pendingEvaluation.some(x => x.familyId === 'gemini-5-nova' && x.disposition === 'pending_evaluation'));
  assert(gAgy.active.every(x => !x.familyId.includes('orchestrator') && x.familyId !== 'gemini-5-nova'));

  // Degrading gemini-helium auto-promotes standby gemini-4-hydrogen!
  const gPromoted = MF.filterPoolModels({
    poolId: 'agy',
    adapterId: 'agy',
    rawModels: ['gemini-helium-low', 'gemini-4-hydrogen-low'],
    protocolCheck: { headless: true, disableToolsVerified: true, officialUsageReceipt: true },
    registry: reg,
    degradedFamilies: new Set(['gemini-helium'])
  });
  assert(gPromoted.active.some(x => x.familyId === 'gemini-4-hydrogen' && x.activatedFromStandby === true));

  // Gate 2: dsh retires deepseek-chat/reasoner and isolates deepseek-v5
  const gDsh = MF.filterPoolModels({
    poolId: 'dsh',
    adapterId: 'dsh',
    rawModels: ['deepseek-flash', 'deepseek-v4-pro', 'deepseek-chat', 'deepseek-reasoner', 'deepseek-v5'],
    protocolCheck: { headless: true, disableToolsVerified: true, officialUsageReceipt: true },
    registry: reg
  });
  assert(gDsh.excluded.some(x => x.id === 'deepseek-chat' && x.disposition === 'excluded_retired'));
  assert(gDsh.excluded.some(x => x.id === 'deepseek-reasoner' && x.disposition === 'excluded_retired'));
  assert(gDsh.pendingEvaluation.some(x => x.id === 'deepseek-v5'));

  // Gate 4: codex legacy models strictly same-pool standby_dominated, never cross-pool eliminated
  const gCodex = MF.filterPoolModels({
    poolId: 'codex',
    adapterId: 'codex',
    rawModels: ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-luna'],
    protocolCheck: { headless: true, disableToolsVerified: true, officialUsageReceipt: true },
    registry: reg
  });
  for (const legacyId of ['gpt-6.2-astra', 'gpt-6-sol', 'gpt-5.6-luna']) {
    assert(gCodex.standby.some(x => x.familyId === legacyId && x.disposition === 'standby_dominated'), legacyId + ' must be standby_dominated');
  }
  assert(gCodex.active.some(x => x.familyId === 'gpt-6.3-astra'));
  assert(gCodex.active.some(x => x.familyId === 'gpt-6.2-sol'));
  assert(gCodex.active.some(x => x.familyId === 'gpt-6-luna'));
}

function testRiskGuardAndShadowPrice() {
  // Demand-side escalation
  const sec = R.classifyTaskRisk({ text: '修改用户鉴权与支付回调', role: 'backend', level: 'normal' });
  assert.equal(sec.effectiveLevel, 'hard');
  assert.equal(sec.allowCascade, false);

  const manyFiles = R.classifyTaskRisk({ text: '统一重命名导出', role: 'coding', level: 'easy', estimatedFiles: 8 });
  assert.equal(manyFiles.effectiveLevel, 'hard');
  assert.equal(manyFiles.allowCascade, false);

  const vis = R.classifyTaskRisk({ text: '检查页面对齐', role: 'frontend', level: 'normal', attachments: ['screen.png'] });
  assert(vis.requiredSpecialties.includes('vision'));

  const ctx = R.classifyTaskRisk({ text: '分析仓库', role: 'architecture', level: 'normal', contextTokens: 500000 });
  assert.equal(ctx.blockHighUsage1M, true);
  assert(ctx.requiredSpecialties.includes('long_ctx'));

  // Shadow price bounds, reset=null safety, exhausted block, DeepSeek peak/off-peak
  const expiring = R.shadowPriceOf({ kind: 'subscription', quotaMode: 'live', windows: [{ minutes: 300, remaining: 85, reset: new Date(OFF_PEAK_MS + 20 * 60000).toISOString() }] }, null, OFF_PEAK_MS);
  const tight = R.shadowPriceOf({ kind: 'subscription', quotaMode: 'live', windows: [{ minutes: 300, remaining: 1, reset: new Date(OFF_PEAK_MS + 299 * 60000).toISOString() }] }, null, OFF_PEAK_MS);
  assert(expiring.lambda < 0.4);
  assert.equal(tight.lambda, 25.0);

  const nullReset = R.shadowPriceOf({ kind: 'subscription', quotaMode: 'live', windows: [{ minutes: 300, remaining: 50, reset: null }] }, null, OFF_PEAK_MS);
  assert(Number.isFinite(nullReset.lambda) && !Number.isNaN(nullReset.lambda));

  const zero = R.shadowPriceOf({ kind: 'subscription', quotaMode: 'live', windows: [{ minutes: 300, remaining: 0, reset: null }] }, null, OFF_PEAK_MS);
  assert.equal(zero.blocked, true);

  const reg = MF.loadModelRegistry();
  const dsFam = reg.families['deepseek-flash'];
  assert.equal(R.shadowPriceOf({ kind: 'subscription', quotaMode: 'ledger' }, dsFam, PEAK_MS).peakMultiplier, 2.0);
  assert.equal(R.shadowPriceOf({ kind: 'subscription', quotaMode: 'ledger' }, dsFam, OFF_PEAK_MS).peakMultiplier, 1.0);
  // Weekend UTC 02:00 must be off-peak (1.0x)
  const satMs = Date.UTC(2026, 11, 26, 2, 0, 0);
  assert.equal(R.shadowPriceOf({ kind: 'subscription', quotaMode: 'ledger' }, dsFam, satMs).peakMultiplier, 1.0);
}

function testScenariosAndDynamicFlip() {
  const reg = MF.loadModelRegistry();
  const normalSnap = MF.buildRoutingSnapshot({ telemetry: fullTelemetry(), registry: reg, nowMs: OFF_PEAK_MS, enabledPools: ['agy', 'agyPartner', 'codex', 'dsh'] });
  const expiringSnap = MF.buildRoutingSnapshot({
    telemetry: fullTelemetry({
      agyWin: [
        { group: 'Gemini Models', minutes: 300, remaining: 85, reset: new Date(OFF_PEAK_MS + 20 * 60000).toISOString() },
        { group: 'Gemini Models', minutes: 10080, remaining: 85, reset: new Date(OFF_PEAK_MS + 1440 * 60000).toISOString() }
      ]
    }),
    registry: reg, nowMs: OFF_PEAK_MS, enabledPools: ['agy', 'agyPartner', 'codex', 'dsh']
  });
  const tightSnap = MF.buildRoutingSnapshot({
    telemetry: fullTelemetry({
      agyWin: [
        { group: 'Gemini Models', minutes: 300, remaining: 25, reset: new Date(OFF_PEAK_MS + 250 * 60000).toISOString() },
        { group: 'Gemini Models', minutes: 10080, remaining: 30, reset: new Date(OFF_PEAK_MS + 8000 * 60000).toISOString() }
      ]
    }),
    registry: reg, nowMs: OFF_PEAK_MS, enabledPools: ['agy', 'agyPartner', 'codex', 'dsh']
  });

  const pick = (snap, task) => R.solveWaveV2([task], snap).assignments[0];

  // 1. agy easy -> gemini-helium-low
  assert.equal(pick(normalSnap, { text: '改按钮文案', role: 'frontend', level: 'easy', preferredPool: 'agy' }).modelId, 'gemini-helium-low');
  // 2. agy normal shifts dynamically with shadow price (expiring -> higher tier, balanced/tight -> helium)
  const normExp = pick(expiringSnap, { text: '开发商品查询模块', role: 'coding', level: 'normal', preferredPool: 'agy' });
  const normBal = pick(normalSnap, { text: '开发商品查询模块', role: 'coding', level: 'normal', preferredPool: 'agy' });
  const normTight = pick(tightSnap, { text: '开发商品查询模块', role: 'coding', level: 'normal', preferredPool: 'agy' });
  assert(normExp.passProb > normBal.passProb, 'expiring quota should buy higher passProb');
  assert.equal(normBal.familyId, 'gemini-helium');
  assert.equal(normTight.familyId, 'gemini-helium');
  assert(normTight.cShadow / normTight.shadowLambda <= normBal.cShadow / normBal.shadowLambda, 'tight quota should curb raw token spend');
  // 3. agy hard security/arch -> gemini-4-carbon-high
  assert.equal(pick(normalSnap, { text: '鉴权系统安全审计与架构重构', role: 'review', level: 'hard', highRisk: true, preferredPool: 'agy' }).modelId, 'gemini-4-carbon-high');
  // 4. agyPartner easy/normal -> claude-sonnet-5-5 (not opus)
  assert.equal(pick(normalSnap, { text: '补充单元测试', role: 'testing', level: 'easy', preferredPool: 'agyPartner' }).familyId, 'claude-sonnet-5-5');
  assert.equal(pick(normalSnap, { text: '实现解析器模块', role: 'coding', level: 'normal', preferredPool: 'agyPartner' }).familyId, 'claude-sonnet-5-5');
  // 5. agyPartner hard arch/security -> claude-opus-5-5
  assert.equal(pick(normalSnap, { text: '设计分布式系统架构并做安全审查', role: 'architecture', level: 'hard', highRisk: true, preferredPool: 'agyPartner' }).familyId, 'claude-opus-5-5');
  // 6. codex vision normal -> gpt-6.1-terra
  assert.equal(pick(normalSnap, { text: '根据截图进行UI对比修复', role: 'frontend', level: 'normal', attachments: ['ui.png'], preferredPool: 'codex' }).modelId, 'gpt-6.1-terra');
  // 7. codex coding normal -> gpt-6.2-sol
  assert.equal(pick(normalSnap, { text: '实现数据过滤模块', role: 'coding', level: 'normal', preferredPool: 'codex' }).modelId, 'gpt-6.2-sol');
  // 8. codex hard blocking -> gpt-6.3-astra
  assert.equal(pick(normalSnap, { text: '修复支付并发死锁', role: 'backend', level: 'hard', blocking: true, preferredPool: 'codex' }).modelId, 'gpt-6.3-astra');
  // 9. dsh easy docs -> deepseek-flash
  assert.equal(pick(normalSnap, { text: '润色README', role: 'docs', level: 'easy', preferredPool: 'dsh' }).modelId, 'deepseek-flash');

  // Codex effort guards
  assert.doesNotThrow(() => A.get('codex').invocation('gpt-6.3-astra', 'hi', 'xhigh'));
  assert.doesNotThrow(() => A.get('codex').invocation('gpt-6.3-astra', 'hi', 'max'));
  assert.doesNotThrow(() => A.get('codex').invocation('gpt-6.3-astra', 'hi', 'ultra'));
  assert.throws(() => A.get('codex').invocation('gpt-6-luna', 'hi', 'ultra'));
  assert.throws(() => A.get('codex').invocation('gemini-fixture-xhigh', 'hi', 'xhigh'));
  // Orchestrator non-atomic model blocked on agy invocation
  assert.throws(() => A.get('agy').invocation('gemini-pro-orchestrator-neon', 'hi', 'medium'));
}

function testWaveReversePriorityReservation() {
  const reg = MF.loadModelRegistry();
  // Use peak-hour weekday + expiring-friendly agy snapshot with only 1 call left on agy
  const snap = MF.buildRoutingSnapshot({
    telemetry: fullTelemetry({
      agyWin: [
        { group: 'Gemini Models', minutes: 300, remaining: 80, reset: new Date(PEAK_MS + 60 * 60000).toISOString() },
        { group: 'Gemini Models', minutes: 10080, remaining: 75, reset: new Date(PEAK_MS + 4000 * 60000).toISOString() }
      ]
    }, PEAK_MS),
    registry: reg,
    nowMs: PEAK_MS,
    enabledPools: ['agy', 'dsh']
  });
  // Tight agy budget: only 1 call left on agy!
  snap.pools.agy.remaining.calls = 1;
  snap.pools.agy.remaining.tokens = 50000;
  const tasks = [
    { text: '改按钮颜色', role: 'frontend', level: 'easy' },
    { text: '补个标点', role: 'docs', level: 'easy' },
    { text: '鉴权系统安全审计与架构重构', role: 'review', level: 'hard', blocking: true }
  ];
  const res = R.solveWaveV2(tasks, snap);
  // Task index 2 (blocking hard) MUST be processed first and reserve the sole agy slot (gemini-4-carbon)
  assert.equal(res.order[0], 2);
  assert.equal(res.assignments[2].poolId, 'agy');
  assert.equal(res.assignments[2].familyId, 'gemini-4-carbon');
  assert.equal(res.assignments[0].poolId, 'dsh');
  assert.equal(res.assignments[1].poolId, 'dsh');
}

function testIntegrationTelemetryWaveAndKernel(base) {
  // 1) codexResult preserves rich modelCatalog
  const cr = T.codexResult(
    { rateLimits: { primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 3600 }, secondary: { usedPercent: 30, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 36000 } } },
    { summary: { lifetimeTokens: 12345 } },
    { data: [{ model: 'gpt-6.3-astra', displayName: 'GPT-6.3 Astra', description: 'Most capable model', isDefault: true, hidden: false, supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'xhigh' }, { reasoningEffort: 'ultra' }], defaultReasoningEffort: 'low', inputModalities: ['text', 'image'] }] }
  );
  assert.equal(cr.modelCatalog.length, 1);
  assert.equal(cr.modelCatalog[0].isDefault, true);
  assert.deepEqual(cr.modelCatalog[0].supportedEfforts, ['low', 'xhigh', 'ultra']);

  // 2) T.apply strips gemini-pro-orchestrator* from agy models
  const tel = fullTelemetry({}, Date.now());
  const s = R.init();
  const applied = T.apply(s, tel, { strict: true }).s;
  assert(applied.pools.agy.models.every(m => !/orchestrator/i.test(m)));

  // 3) E.readings captures agyPartner windows
  const rd = E.readings(tel);
  assert(Array.isArray(rd.agyPartner) && rd.agyPartner.length === 2);

  // 4) E.waveOptions picks helium/sonnet instead of neon/opus for easy/normal
  const prev = process.env.ROUTELAB_AGY_PARTNER;
  process.env.ROUTELAB_AGY_PARTNER = '1';
  try {
    const ledger = openLedger({ dir: path.join(base, 'ledger-v2'), env: {}, limits: { calls: 8, tokens: 300000, apiCents: 0 } });
    const resets = E.resetsOf(tel);
    const branches = [{ text: '实现独立数据过滤模块', role: 'coding', level: 'normal', format: 'js', materials: [] }];
    const opts = E.waveOptions({ ledger, limits: E.policy({ maxCalls: 8, stopAfterTokens: 300000 }), telemetry: tel, branches, shared: ledger.view({ resets }) });
    const agyOpt = opts[0].find(x => x.pool === 'agy');
    const partnerOpt = opts[0].find(x => x.pool === 'agyPartner');
    assert(agyOpt && agyOpt.route.model.startsWith('gemini-helium-'), 'Expected helium, got ' + agyOpt?.route?.model);
    assert(partnerOpt && partnerOpt.route.model.startsWith('claude-sonnet-5-5-'), 'Expected sonnet, got ' + partnerOpt?.route?.model);
  } finally {
    if (prev === undefined) delete process.env.ROUTELAB_AGY_PARTNER; else process.env.ROUTELAB_AGY_PARTNER = prev;
  }

  // 5) routing-kernel.cjs uses ROLE_ABILITY_INDEX[task.role] and stays free of P1-P4 strings
  const kernelSrc = fs.readFileSync(path.resolve(__dirname, '../routing-kernel.cjs'), 'utf8');
  assert.equal(/\bP[1-4]\b/.test(kernelSrc), false);
  assert(kernelSrc.includes('ROLE_ABILITY_INDEX[task?.role]'));
  const k = createRoutingKernel();
  const snap = MF.buildRoutingSnapshot({ telemetry: tel, registry: MF.loadModelRegistry(), nowMs: OFF_PEAK_MS, enabledPools: ['agy', 'codex'] });
  const adv = k.advise(
    { role: 'review', difficulty: 'high', criticality: 'blocking', meta: { text: '鉴权安全审计', highRisk: true } },
    {
      candidates: [
        { poolId: 'agy', adapterId: 'agy', budgetGroupId: 'agy', model: 'gemini-4-carbon-high', ability: 94 },
        { poolId: 'agy', adapterId: 'agy', budgetGroupId: 'agy', model: 'gemini-helium-low', ability: 90 }
      ],
      routingSnapshot: snap,
      workflowBudget: { calls: 4, tokens: 200000 }
    }
  );
  assert.equal(adv.selection.model, 'gemini-4-carbon-high');
}

const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'rl-p2-v2-'));
try {
  testRegistryAndFactProposal();
  testFourGateFilter();
  testRiskGuardAndShadowPrice();
  testScenariosAndDynamicFlip();
  testWaveReversePriorityReservation();
  testIntegrationTelemetryWaveAndKernel(base);
  console.log('v0.9.2 · Routing Kernel v2.0（事实注册表、四重准入筛选、ECP×影子价格、波次逆序预留与端到端接线）全部通过。');
} finally {
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 });
}
