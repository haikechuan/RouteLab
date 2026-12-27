'use strict';
// Phase 1 verification for RouteLab Routing Kernel v2.0:
// - facts-only model-registry.json & validateFactProposal (zero roleScores, no forbidden keys, source required)
// - Gate 1-4 eligibility filter (protocol redline, retired/non-atomic, below bar, same-pool same-slot dominance)
// - demand-side classifyTaskRisk, shadowPriceOf bounds/reset=null/peak schedule
// - 9 real-world selection scenarios + dynamic agy normal shift (expiring -> tight)
// - wave reverse-priority reservation
// - integration: codex modelCatalog, agy orchestrator stripping, readings() agyPartner, kernel role-based ability
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const A = require('../adapters.cjs');
const R = require('../router.js');
const T = require('../telemetry.cjs');
const E = require('../execution.cjs');
const MF = require('../model-filter.cjs');
const { session } = require('../mcp.cjs');
const { openLedger, DRIFT_COOLDOWN_MS } = require('../ledger.cjs');
const { createWave, transition } = require('../workflow.cjs');
const { openWorkflowStore } = require('../workflow-store.cjs');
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

  // Gate 2 & 4: agy strips orchestrator, moves hydrogen to lifecycle_legacy_standby, isolates unknown model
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
  assert(gAgy.standby.some(x => x.familyId === 'gemini-4-hydrogen' && x.disposition === 'lifecycle_legacy_standby' && x.dominatedBy === 'gemini-helium'));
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

  // Gate 4: codex legacy models strictly same-pool lifecycle_legacy_standby, never cross-pool eliminated
  const gCodex = MF.filterPoolModels({
    poolId: 'codex',
    adapterId: 'codex',
    rawModels: ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-luna'],
    protocolCheck: { headless: true, disableToolsVerified: true, officialUsageReceipt: true },
    registry: reg
  });
  for (const legacyId of ['gpt-6.2-astra', 'gpt-6-sol', 'gpt-5.6-luna']) {
    assert(gCodex.standby.some(x => x.familyId === legacyId && x.disposition === 'lifecycle_legacy_standby'), legacyId + ' must be lifecycle_legacy_standby');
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
  assert(ctx.reasons.includes('long_context'));
  assert.equal(ctx.requiredSpecialties.includes('long_ctx'), false);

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

  // 3) E.readings captures agyPartner windows when opted in; 4) E.waveOptions picks helium/sonnet instead of neon/opus for easy/normal
  const prev = process.env.ROUTELAB_AGY_PARTNER;
  process.env.ROUTELAB_AGY_PARTNER = '1';
  try {
    const rd = E.readings(tel);
    assert(Array.isArray(rd.agyPartner) && rd.agyPartner.length === 2);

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

async function testBugFix1A_PlanReviewRiskTemplate(base) {
  const prevPartner = process.env.ROUTELAB_AGY_PARTNER;
  process.env.ROUTELAB_AGY_PARTNER = '1';
  try {
    const tel = fullTelemetry({}, Date.now());
    // Isolate agy + agyPartner as the two available pools for the paired plan_review wave
    tel.codex = { state: 'missing', models: [], windows: [] };
    tel.dsh = { state: 'missing', models: [], quotaMode: 'ledger', capabilities: {} };
    const ledger = openLedger({ dir: path.join(base, 'ledger-1a'), env: {}, limits: { calls: 12, tokens: 400000, apiCents: 0 } });
    const reqHash = value => createHash('sha256').update(value).digest('hex');

    const runPreview = async (request, highRisk = false) => {
      const wfId = randomUUID();
      const store = openWorkflowStore({ base: path.join(base, 'wf-' + wfId.slice(0, 8)), workflowId: wfId });
      const requestSaved = store.save(request).sha256;
      store.append(0, { type: 'create', workflowId: wfId, workflowLimits: { calls: 10, tokens: 300000 }, requestHash: requestSaved, level: 'normal', privacy: 'any', highRisk, zeroDependencies: true });
      const s1 = store.append(1, { type: 'begin', planId: randomUUID(), phase: 'proposals', inputHash: reqHash('p1') });
      const a1 = store.save('proposal one');
      const a2 = store.save('proposal two');
      const s2 = store.append(s1.revision, { type: 'finish', planId: s1.plans.at(-1), artifacts: [{ slot: 1, pool: 'agy', ...a1 }, { slot: 2, pool: 'agyPartner', ...a2 }] });
      store.material(s2.revision, 'draft', { plan: 'Simple helper module design', repository: 'No external deps', packages: [] });
      const wave = createWave({ store, ledger, scan: async () => tel, work: async () => ({}), limits: E.policy({ maxCalls: 8, stopAfterTokens: 300000 }) });
      return wave.preview(request, { format: 'js' });
    };

    // Ordinary request in plan_review: quality.instruction("鉴权/密钥/红队...") MUST NOT inflate risk to hard!
    const normalPlan = await runPreview('编写一个数组去重纯函数并返回测试样例', false);
    assert(normalPlan.assignments && normalPlan.assignments.length === 2, 'Expected 2 plan_review assignments');
    const agyAssign = normalPlan.assignments.find(a => a.pool === 'agy');
    const partnerAssign = normalPlan.assignments.find(a => a.pool === 'agyPartner');
    assert(agyAssign && agyAssign.model.startsWith('gemini-helium-'), 'Ordinary plan_review should pick helium, got ' + agyAssign?.model);
    assert(partnerAssign && partnerAssign.model.startsWith('claude-sonnet-5-5-'), 'Ordinary plan_review should pick sonnet, got ' + partnerAssign?.model);

    // Real high-risk request mentioning 鉴权 MUST still escalate to frontier models
    const riskyPlan = await runPreview('重构用户鉴权与支付回调逻辑', true);
    const agyRisky = riskyPlan.assignments.find(a => a.pool === 'agy');
    const partnerRisky = riskyPlan.assignments.find(a => a.pool === 'agyPartner');
    assert(agyRisky && agyRisky.model.startsWith('gemini-4-carbon-'), 'High-risk plan_review should pick carbon, got ' + agyRisky?.model);
    assert(partnerRisky && partnerRisky.model.startsWith('claude-opus-5-5-'), 'High-risk plan_review should pick opus, got ' + partnerRisky?.model);

    // Implementation phase: normal/non-high-risk picks gemini-helium-*, high-risk/hard keeps gemini-4-carbon-*
    const runImplPreview = async (request, highRisk = false, level = 'normal') => {
      const wfId = randomUUID();
      const store = openWorkflowStore({ base: path.join(base, 'wf-impl-' + wfId.slice(0, 8)), workflowId: wfId });
      const requestSaved = store.save(request).sha256;
      store.append(0, { type: 'create', workflowId: wfId, workflowLimits: { calls: 10, tokens: 300000 }, requestHash: requestSaved, level, privacy: 'any', highRisk, zeroDependencies: true });
      const s1 = store.append(1, { type: 'begin', planId: randomUUID(), phase: 'proposals', inputHash: reqHash('p1') });
      const s2 = store.append(s1.revision, { type: 'finish', planId: s1.plans.at(-1), artifacts: [{ slot: 1, pool: 'agy', ...store.save('p1') }, { slot: 2, pool: 'agyPartner', ...store.save('p2') }] });
      const s3 = store.material(s2.revision, 'draft', { plan: 'Simple helper module design', repository: 'No external deps', packages: [] });
      const s4 = store.append(s3.revision, { type: 'begin', planId: randomUUID(), phase: 'plan_review', inputHash: reqHash('p2') });
      const Q = require('../quality.cjs');
      const fillSpec = slot => {
        const sp = Q.reviewSpec(s4, slot);
        const checks = Object.fromEntries(Object.keys(sp.checks).map(k => [k, 'verified ok detail ' + k]));
        return JSON.stringify({ ...sp, checks, externals: [], findings: [] });
      };
      const s5 = store.append(s4.revision, { type: 'finish', planId: s4.plans.at(-1), artifacts: [{ slot: 1, pool: 'agy', ...store.save(fillSpec(1)) }, { slot: 2, pool: 'agyPartner', ...store.save(fillSpec(2)) }] });
      const s6 = store.grade(s5.revision);
      assert.equal(s6.state, 'awaiting_approval');
      store.append(s6.revision, { type: 'approve', version: s6.version, planHash: s6.planHash });
      const telAgyOnly = { ...tel, codex: { state: 'missing', models: [], windows: [] }, dsh: { state: 'missing', models: [], quotaMode: 'ledger', capabilities: {} } };
      process.env.ROUTELAB_AGY_PARTNER = '0';
      try {
        const wave = createWave({ store, ledger, scan: async () => telAgyOnly, work: async () => ({}), limits: E.policy({ maxCalls: 8, stopAfterTokens: 300000 }) });
        return await wave.preview(request, { format: 'js' });
      } finally {
        process.env.ROUTELAB_AGY_PARTNER = '1';
      }
    };
    const normalImpl = await runImplPreview('编写一个数组去重纯函数并返回测试样例', false, 'normal');
    assert(normalImpl.assignments[0].model.startsWith('gemini-helium-'), 'Normal implementation should pick helium, got ' + normalImpl.assignments[0]?.model);
    const riskyImpl = await runImplPreview('重构用户鉴权与支付回调逻辑', true, 'normal');
    assert(riskyImpl.assignments[0].model.startsWith('gemini-4-carbon-'), 'High-risk implementation should pick carbon, got ' + riskyImpl.assignments[0]?.model);
  } finally {
    if (prevPartner === undefined) delete process.env.ROUTELAB_AGY_PARTNER; else process.env.ROUTELAB_AGY_PARTNER = prevPartner;
  }
}

function testBugFix1B_DeepSeekHarnessAlias(base) {
  const agentRoot = path.join(base, 'fake-agents');
  fs.mkdirSync(path.join(agentRoot, 'deepseek-harness'), { recursive: true });
  fs.mkdirSync(path.join(agentRoot, 'unknown-cli'), { recursive: true });
  const res = T.detectPendingEvaluation({ codex: { models: [] }, agy: { models: [] }, dsh: { models: [] }, agentRoot, scanAgentRoot: true });
  assert(!res.clis.some(c => c.name === 'deepseek-harness'), 'deepseek-harness must be treated as known dsh alias');
  assert(res.clis.some(c => c.name === 'unknown-cli' && c.source === 'local_agent_dir' && c.disposition === 'pending_evaluation'), 'unknown-cli must remain pending_evaluation');
}

function testAntiSimpsonsResidualAndHashChain(base) {
  const dir = path.join(base, 'ledger-simpson');
  let now = OFF_PEAK_MS;
  const ledger = openLedger({ dir, env: {}, limits: { calls: 50, tokens: 500000, apiCents: 0 }, clock: () => now });

  // Write legacy v1-v7 reserve/submit/confirmed sequence first
  const legacyId = randomUUID() + ':1:1';
  assert.equal(ledger.reserve({ id: legacyId, pool: 'agy', tokens: 10000, estimate: 8000, model: 'gemini-4-carbon-high', role: 'review', difficulty: 'high', reasoningEffort: 'high' }), 'reserved');
  ledger.submit(legacyId, { id: 'agy' });
  assert.equal(ledger.settleCall(legacyId, { state: 'confirmed', tokens: 9500, inputTokens: 6000, outputTokens: 3500, usageSource: 'official_receipt' }).ok, true);

  // Reject implicit or missing signalSource
  assert.throws(() => ledger.recordQualityFeedback({
    id: randomUUID() + ':1:1', familyId: 'gemini-helium', roleGroup: 'arch_review', passed: true, priorPassProb: 0.9, signalSource: 'exit_zero'
  }), err => err.code === 'INVALID_QUALITY_SIGNAL');
  assert.throws(() => ledger.recordQualityFeedback({
    id: randomUUID() + ':1:1', familyId: 'gemini-helium', roleGroup: 'arch_review', passed: true, priorPassProb: 0.9
  }), err => err.code === 'INVALID_QUALITY_SIGNAL');

  // Simpson's paradox setup:
  // gemini-4-carbon takes 10 HARD arch_review tasks (prior 0.84), passes 8/10 (80% raw)
  // gemini-helium takes 10 EASY arch_review tasks (prior 0.95), passes 9/10 (90% raw)
  for (let i = 0; i < 10; i++) {
    now += 1000;
    ledger.recordQualityFeedback({
      id: randomUUID() + ':1:1', pool: 'agy', model: 'gemini-4-carbon-high', role: 'review',
      difficulty: 'high', effort: 'high', passed: i < 8, priorPassProb: 0.84, signalSource: 'p2_review'
    });
    now += 1000;
    ledger.recordQualityFeedback({
      id: randomUUID() + ':1:1', pool: 'agy', model: 'gemini-helium-low', role: 'review',
      difficulty: 'low', effort: 'low', passed: i < 9, priorPassProb: 0.95, signalSource: 'p3_acceptance'
    });
  }

  // Reopen ledger from disk to verify persistence and v1-v7 + v8 hash-chain replay
  const reopened = openLedger({ dir, env: {}, limits: { calls: 50, tokens: 500000, apiCents: 0 }, clock: () => now });
  const v = reopened.view();
  const carbDetail = v.abilityResidualDetails['gemini-4-carbon|arch_review'];
  const helDetail = v.abilityResidualDetails['gemini-helium|arch_review'];
  assert.equal(carbDetail.samples, 10);
  assert.equal(helDetail.samples, 10);
  assert.equal(carbDetail.weight, 0.4); // min(0.40, 10 / 16)
  assert.equal(helDetail.weight, 0.4);
  assert(carbDetail.meanResidual > helDetail.meanResidual, 'Hard-task carbon residual should beat easy-task helium residual despite lower raw rate');

  const reg = MF.loadModelRegistry();
  const carbProb = R.priorPassRate(reg.families['gemini-4-carbon'], 'hard', 'high', { role: 'review' }, null, v.abilityResiduals['gemini-4-carbon|arch_review']);
  const helProb = R.priorPassRate(reg.families['gemini-helium'], 'hard', 'high', { role: 'review' }, null, v.abilityResiduals['gemini-helium|arch_review']);
  assert(carbProb > helProb, `Expected carbon (${carbProb}) > helium (${helProb}) on hard arch_review`);

  // Verify kernel forwarding into ledger
  const kernel = createRoutingKernel({ ledger: reopened });
  const kCall = randomUUID() + ':1:1';
  kernel.recordQualityFeedback(kCall, { passed: true, role: 'general', roleGroup: 'docs_light', model: 'deepseek-flash', pool: 'dsh', priorPassProb: 0.85, signalSource: 'explicit_quality' });
  assert.equal(reopened.view().abilityResidualDetails['deepseek-flash|docs_light'].samples, 1);

  // Tamper check on an appended v8 event file must throw corruption error
  const files = fs.readdirSync(dir).filter(f => /^\d{9}\.json$/.test(f)).sort();
  const lastFile = path.join(dir, files.at(-1));
  const orig = fs.readFileSync(lastFile, 'utf8');
  fs.writeFileSync(lastFile, orig.replace('"passed":true', '"passed":false'));
  assert.throws(() => openLedger({ dir, env: {}, clock: () => now }).view());
  fs.writeFileSync(lastFile, orig);
}

function testQuotaBurnMedianNoiseResistance(base) {
  const dir = path.join(base, 'ledger-burn');
  let now = OFF_PEAK_MS;
  const ledger = openLedger({ dir, env: {}, clock: () => now });

  // Non-isolated, crossedReset, and negative-delta samples MUST be ignored
  assert.equal(ledger.recordQuotaSample({ id: randomUUID() + ':1:1', pool: 'agy', model: 'gemini-helium-low', tokens: 10000, delta5h: 9.9, isolatedCalls: 2, crossedReset: false }).recorded, false);
  assert.equal(ledger.recordQuotaSample({ id: randomUUID() + ':1:1', pool: 'agy', model: 'gemini-helium-low', tokens: 10000, delta5h: 9.9, isolatedCalls: 1, crossedReset: true }).recorded, false);
  assert.equal(ledger.recordQuotaSample({ id: randomUUID() + ':1:1', pool: 'agy', model: 'gemini-helium-low', tokens: 10000, delta5h: -2.0, isolatedCalls: 1, crossedReset: false }).recorded, false);

  // 7 isolated samples: 5 normal (~1.0%/10k) + 2 extreme 5x external interference spikes (5.0%/10k)
  const deltas = [1.0, 5.0, 0.9, 1.0, 5.0, 1.1, 1.0];
  for (const d5 of deltas) {
    now += 1000;
    const res = ledger.recordQuotaSample({
      id: randomUUID() + ':1:1', pool: 'agy', model: 'gemini-helium-low',
      tokens: 10000, delta5h: d5, delta7d: d5 * 0.25, isolatedCalls: 1, crossedReset: false
    });
    assert.equal(res.recorded, true);
  }
  const reopened = openLedger({ dir, env: {}, clock: () => now });
  const med = reopened.view().quotaBurnMedians['agy|gemini-helium'];
  assert.equal(med.samples, 7);
  // Sorted: [0.9, 1.0, 1.0, 1.0, 1.1, 5.0, 5.0] -> trimmed: [1.0, 1.0, 1.0, 1.1, 5.0] -> median = 1.0
  assert.equal(med.pct5hPer10k, 1.0);
  assert.equal(med.pct7dPer10k, 0.25);
}

function testDriftBreakerAndAutoRecovery(base) {
  const dir = path.join(base, 'ledger-drift');
  let now = OFF_PEAK_MS;
  const ledger = openLedger({ dir, env: {}, clock: () => now });

  // 8 consecutive p3_acceptance failures for gemini-helium -> recent 8 mean residual = -0.85 < -0.18
  for (let i = 0; i < 8; i++) {
    now += 1000;
    ledger.recordQualityFeedback({
      id: randomUUID() + ':1:1', pool: 'agy', model: 'gemini-helium-low', role: 'coding',
      difficulty: 'medium', effort: 'low', passed: false, priorPassProb: 0.85, signalSource: 'p3_acceptance'
    });
  }
  const vDegraded = ledger.view();
  assert(vDegraded.degradedFamilies.includes('gemini-helium'), 'gemini-helium must be marked degraded');
  assert.equal(vDegraded.driftBreaker['gemini-helium'].degraded, true);

  const reg = MF.loadModelRegistry();
  const tel = fullTelemetry({}, now);
  const snapDeg = MF.buildRoutingSnapshot({ telemetry: tel, ledgerView: vDegraded, registry: reg, nowMs: now, enabledPools: ['agy'] });
  const promoted = snapDeg.pools.agy.activeFamilies.find(f => f.familyId === 'gemini-4-hydrogen');
  assert(promoted && promoted.activatedFromStandby === true, 'gemini-4-hydrogen must auto-promote from standby');
  const pickDeg = R.solveWaveV2([{ text: '实现简单辅助函数', role: 'coding', level: 'easy', preferredPool: 'agy' }], snapDeg).assignments[0];
  assert.equal(pickDeg.familyId, 'gemini-4-hydrogen', 'Degraded helium must yield to promoted hydrogen');

  // Advance clock beyond 24h cooldown -> auto-recovery
  now += DRIFT_COOLDOWN_MS + 1000;
  const vRecovered = ledger.view();
  assert(!vRecovered.degradedFamilies.includes('gemini-helium'), 'gemini-helium must recover after 24h cooldown');
  const snapRec = MF.buildRoutingSnapshot({ telemetry: fullTelemetry({}, now), ledgerView: vRecovered, registry: reg, nowMs: now, enabledPools: ['agy'] });
  assert(snapRec.pools.agy.standbyFamilies.some(f => f.familyId === 'gemini-4-hydrogen' && f.disposition === 'lifecycle_legacy_standby'));
}

function testMonotonicCascadeEscalation() {
  const reg = MF.loadModelRegistry();
  const snap = MF.buildRoutingSnapshot({ telemetry: fullTelemetry(), registry: reg, nowMs: OFF_PEAK_MS, enabledPools: ['agy', 'agyPartner', 'codex'] });
  const task = { text: '修复复杂解析器边界缺陷', role: 'coding', level: 'hard' };
  const start = R.solveWaveV2([{ ...task, preferredPool: 'agy' }], snap).assignments[0];
  const lowBase = { ...start, familyId: 'gemini-helium', modelId: 'gemini-helium-low', effort: 'low', passProb: 0.55, cascadeStep: 0 };

  const bigBody = 'x'.repeat(2000);
  const esc1 = R.escalateCandidateV2({ ...task, preferredPool: 'agy' }, {
    ...lowBase,
    failure: { failureType: 'quality_rejected', error: 'schema mismatch ' + bigBody, failedModel: 'gemini-helium-low', failedEffort: 'low', defects: ['missing field a', 'invalid range b'] }
  }, snap);
  assert.equal(esc1.ok, true);
  assert(esc1.assignment.passProb >= lowBase.passProb + 0.08);
  assert.equal(esc1.cascadeStep, 1);
  assert(esc1.compactError.chars <= 480);
  assert(!esc1.compactError.summaryText.includes(bigBody));

  // Second monotonic jump (step 2)
  const esc2 = R.escalateCandidateV2({ ...task, preferredPool: 'agy' }, { ...esc1.assignment, passProb: 0.72 }, snap);
  assert.equal(esc2.ok, true);
  assert(esc2.assignment.passProb >= 0.80);
  assert.equal(esc2.cascadeStep, 2);

  // Third escalation MUST stop at max_cascade_reached
  const esc3 = R.escalateCandidateV2({ ...task, preferredPool: 'agy' }, esc2.assignment, snap);
  assert.equal(esc3.ok, false);
  assert.equal(esc3.reason, 'max_cascade_reached');

  // High-risk task forbids cascade
  const forbidden = R.escalateCandidateV2({ text: '鉴权密钥轮换', role: 'backend', level: 'hard', highRisk: true }, lowBase, snap);
  assert.equal(forbidden.ok, false);
  assert.equal(forbidden.reason, 'cascade_forbidden');

  // No candidate satisfies >= +0.08 jump -> honest stop
  const noJump = R.escalateCandidateV2({ ...task, preferredPool: 'agy' }, { ...lowBase, passProb: 0.96 }, snap);
  assert.equal(noJump.ok, false);
  assert.equal(noJump.reason, 'no_monotonic_jump_candidate');
}

function testFactProposalProtocolAndRollback(base) {
  const regPath = path.join(base, 'model-registry.json');
  const snapDir = path.join(base, 'registry-snaps');
  const cliPath = path.resolve(__dirname, '../cli.cjs');
  const origRaw = fs.readFileSync(path.resolve(__dirname, '../model-registry.json'), 'utf8');
  const origSha = createHash('sha256').update(origRaw).digest('hex');
  fs.writeFileSync(regPath, origRaw, 'utf8');

  // 1) Stale registry + pending evaluation emits both read-only requests
  const staleReg = JSON.parse(origRaw);
  staleReg.verifiedAt = '2026-12-01';
  const fr = MF.buildFactRequests({
    registry: staleReg,
    nowMs: OFF_PEAK_MS,
    telemetry: {
      pendingEvaluation: {
        models: [{ poolId: 'agy', modelId: 'gemini-5-nova-high', familyId: 'gemini-5-nova' }],
        clis: [{ name: 'unknown-cli', source: 'local_agent_dir', disposition: 'pending_evaluation' }]
      }
    }
  });
  assert.equal(fr.registryStale, true);
  assert(fr.requests.some(r => r.kind === 'leaderboard_refresh_request' && r.readOnly === true && r.forbiddenFields.includes('roleScores')));
  assert(fr.requests.some(r => r.kind === 'unknown_discovery_request' && r.readOnly === true && r.pendingModels.length === 1 && r.pendingClis.length === 1));

  // 2) MCP status exposes factRequests without increasing default tool count; opt-in --fact-proposals exposes read-only validator
  const tel = fullTelemetry({}, OFF_PEAK_MS);
  tel.pendingEvaluation = { models: [{ poolId: 'dsh', modelId: 'deepseek-v5', familyId: 'deepseek-v5' }], clis: [] };
  const mcpDefault = session({ live: true, telemetry: tel });
  mcpDefault({ id: 0, jsonrpc: '2.0', method: 'initialize', params: { protocolVersion: '2025-11-25' } });
  assert.equal(mcpDefault({ id: 1, jsonrpc: '2.0', method: 'tools/list' }).result.tools.length, 3);
  const stRes = mcpDefault({ id: 2, jsonrpc: '2.0', method: 'tools/call', params: { name: 'routelab_status', arguments: {} } }).result.structuredContent;
  assert(Array.isArray(stRes.factRequests) && stRes.factRequests.some(r => r.kind === 'unknown_discovery_request'));

  const proposal = {
    brand: 'deepseek',
    cli: 'dsh',
    verifiedAt: '2026-12-26',
    protocolCheck: { headless: true, disableToolsVerified: true, officialUsageReceipt: true },
    models: [{
      familyId: 'deepseek-v5',
      vendor: 'deepseek',
      pool: 'dsh',
      adapterId: 'dsh',
      slot: 'frontier',
      status: 'active',
      thinkingMode: 'switchable',
      efforts: ['off', 'low', 'high'],
      defaultEffort: 'high',
      costPer1M: { input: 0.5, output: 1.5, cacheRead: 0.02 },
      quotaWeight: 0.9,
      sources: ['https://api-docs.deepseek.com/']
    }]
  };

  const mcpProp = session({ live: true, factProposals: true, telemetry: tel });
  mcpProp({ id: 0, jsonrpc: '2.0', method: 'initialize', params: { protocolVersion: '2025-11-25' } });
  const dry = mcpProp({ id: 1, jsonrpc: '2.0', method: 'tools/call', params: { name: 'routelab_propose_facts', arguments: { proposal } } }).result.structuredContent;
  assert.equal(dry.ok, true);
  assert.equal(dry.readOnly, true);
  assert.equal(dry.humanConfirmationRequired, true);
  assert(/^[a-f0-9]{64}$/.test(dry.diffDigest));

  // Reject roleScores in MCP dry-run
  const badProp = JSON.parse(JSON.stringify(proposal));
  badProp.models[0].roleScores = [99, 99, 99, 99, 99, 99, 99];
  const badDry = mcpProp({ id: 2, jsonrpc: '2.0', method: 'tools/call', params: { name: 'routelab_propose_facts', arguments: { proposal: badProp } } }).result.structuredContent;
  assert.equal(badDry.ok, false);
  assert.equal(badDry.diffDigest, null);

  // 3) CLI human-confirmed apply & rollback snapshot
  const propFile = path.join(base, 'proposal.json');
  fs.writeFileSync(propFile, JSON.stringify(proposal), 'utf8');

  // Without --confirm-diff -> confirmationRequired, disk unchanged
  const previewRun = spawnSync(process.execPath, [cliPath, '--apply-fact-proposal', propFile, '--registry', regPath, '--snapshot-dir', snapDir], { encoding: 'utf8', windowsHide: true });
  assert.equal(previewRun.status, 0, previewRun.stderr);
  const previewJson = JSON.parse(previewRun.stdout);
  assert.equal(previewJson.applied, false);
  assert.equal(previewJson.confirmationRequired, true);
  assert.equal(createHash('sha256').update(fs.readFileSync(regPath, 'utf8')).digest('hex'), origSha);

  // With wrong --confirm-diff -> rejected non-zero, disk unchanged
  const wrongRun = spawnSync(process.execPath, [cliPath, '--apply-fact-proposal', propFile, '--confirm-diff', '0'.repeat(64), '--registry', regPath, '--snapshot-dir', snapDir], { encoding: 'utf8', windowsHide: true });
  assert.notEqual(wrongRun.status, 0);
  assert.equal(createHash('sha256').update(fs.readFileSync(regPath, 'utf8')).digest('hex'), origSha);

  // With exact --confirm-diff -> applied atomically with snapshot
  const applyRun = spawnSync(process.execPath, [cliPath, '--apply-fact-proposal', propFile, '--confirm-diff', previewJson.diffDigest, '--registry', regPath, '--snapshot-dir', snapDir], { encoding: 'utf8', windowsHide: true });
  assert.equal(applyRun.status, 0, applyRun.stderr);
  const applyJson = JSON.parse(applyRun.stdout);
  assert.equal(applyJson.applied, true);
  assert(applyJson.snapshotFile);
  assert(Object.hasOwn(MF.loadModelRegistry(regPath).families, 'deepseek-v5'));

  // Rollback restores original registry byte-for-byte
  const rbRun = spawnSync(process.execPath, [cliPath, '--rollback-registry', '--registry', regPath, '--snapshot-dir', snapDir], { encoding: 'utf8', windowsHide: true });
  assert.equal(rbRun.status, 0, rbRun.stderr);
  assert.equal(JSON.parse(rbRun.stdout).rolledBack, true);
  assert.equal(createHash('sha256').update(fs.readFileSync(regPath, 'utf8')).digest('hex'), origSha);
  assert(!Object.hasOwn(MF.loadModelRegistry(regPath).families, 'deepseek-v5'));
}

async function testWeeklyExhaustionDisablesPoolSnapshot() {
  const nowMs = OFF_PEAK_MS;
  const tel = fullTelemetry({
    codexWin: [
      { minutes: 300, remaining: 60, reset: new Date(nowMs + 180 * 60000).toISOString() },
      { minutes: 10080, remaining: 0, reset: new Date(nowMs + 5000 * 60000).toISOString() }
    ],
    agyWin: [
      { group: 'Gemini Models', minutes: 300, remaining: 60, reset: new Date(nowMs + 180 * 60000).toISOString() },
      { group: 'Gemini Models', minutes: 10080, remaining: 0, reset: new Date(nowMs + 5000 * 60000).toISOString() }
    ]
  }, nowMs);
  const snap = MF.buildRoutingSnapshot({ telemetry: tel, nowMs });
  assert.equal(snap.pools.codex.enabled, false, 'codex should be disabled when weekly quota is 0%');
  assert.equal(snap.pools.agy.enabled, false, 'agy should be disabled when weekly quota is 0%');
  assert.equal(snap.pools.dsh.enabled, true, 'dsh ledger pool should remain enabled');
}

async function testWorkflowAcceptanceRecordsQualityFeedback(base) {
  const { reviewBody } = require('./quality.cjs');
  const { consume } = require('../ledger.cjs');
  const reqText = '编写一个去重纯函数';
  const reqHash = s => createHash('sha256').update(s).digest('hex');

  const runScenario = async (invalidAcceptance) => {
    const wfId = randomUUID();
    const wfBase = path.join(base, 'wf-p3fb-' + wfId.slice(0, 8));
    const store = openWorkflowStore({ base: wfBase, workflowId: wfId });
    const ledger = openLedger({
      dir: path.join(wfBase, 'ledger'),
      env: { ROUTELAB_POOL_CALLS: '12', ROUTELAB_POOL_TOKENS: '500000' }
    });
    const tel = fullTelemetry({}, Date.now());
    const prevPartner = process.env.ROUTELAB_AGY_PARTNER;
    process.env.ROUTELAB_AGY_PARTNER = '0';
    try {
      store.append(0, {
        type: 'create',
        workflowId: wfId,
        workflowLimits: { calls: 12, tokens: 300000 },
        requestHash: store.save(reqText).sha256,
        level: 'normal',
        privacy: 'any',
        highRisk: false,
        zeroDependencies: true
      });
      let implModel = null;
      const work = async args => {
        assert(consume(args.grant, args));
        args.onSubmission(true);
        const sNow = store.snapshot();
        if (sNow.phase === 'implementation') {
          implModel = args.model;
          return { content: 'module.exports = a => [...new Set(a)];', usage: { input: 100, output: 40, total: 140 } };
        }
        if (sNow.phase === 'acceptance' && invalidAcceptance) {
          return { content: 'NOT_VALID_JSON', usage: { input: 100, output: 20, total: 120 } };
        }
        return { content: reviewBody(args.task) ?? 'blind proposal', usage: { input: 100, output: 30, total: 130 } };
      };
      const wave = createWave({
        store, ledger, scan: async () => tel, work,
        authorize: plan => ({ batchId: plan.batchId, consents: plan.decisions.map(d => ({ workflowId: plan.workflowId, branchId: d.branchId, grant: d.grant })) }),
        limits: E.policy({ maxCalls: 8, stopAfterTokens: 300000 })
      });
      const go = async () => {
        const p = await wave.preview(reqText, { format: 'js' });
        assert(p.batchId, JSON.stringify(p));
        return wave.run(p.batchId);
      };
      const p1 = await go();
      assert.equal(p1.state, 'awaiting_draft');
      store.material(store.snapshot().revision, 'draft', { plan: 'Simple dedup helper', repository: 'No external deps', packages: [] });
      const p2 = await go();
      assert.equal(p2.state, 'awaiting_approval');
      const sApr = store.snapshot();
      store.append(sApr.revision, { type: 'approve', version: sApr.version, planHash: sApr.planHash });
      const p3 = await go();
      assert.equal(p3.state, 'awaiting_evidence');
      assert(implModel, 'Expected implementation call to record model');
      store.material(store.snapshot().revision, 'evidence', {
        candidateHash: p3.artifacts[0].sha256,
        diff: '+module.exports = a => [...new Set(a)];',
        dependencies: 'No changes',
        tests: { status: 'passed', summary: 'unit test ok' },
        packages: []
      });
      const p4 = await go();
      return { p4, store, wave, ledger, implFamily: MF.parseAgyModelId(implModel).familyId, reqHash: reqHash(reqText) };
    } finally {
      if (prevPartner === undefined) delete process.env.ROUTELAB_AGY_PARTNER;
      else process.env.ROUTELAB_AGY_PARTNER = prevPartner;
    }
  };

  // Case A: valid acceptance ('verify') waits for human attestation before recording positive p3_acceptance quality feedback
  const okRun = await runScenario(false);
  assert.equal(okRun.p4.state, 'awaiting_verification');
  const okKey = okRun.implFamily + '|coding_exec';
  assert.equal(okRun.ledger.view().abilityResidualDetails[okKey], undefined, 'Unattested verify must wait for human attestation');
  const sVer = okRun.store.snapshot();
  okRun.store.append(sVer.revision, { type: 'attest', reportHash: sVer.reviews.at(-1).reportHash });
  okRun.wave.recordAcceptance();
  const okView = okRun.ledger.view();
  assert(Object.hasOwn(okView.abilityResiduals, okKey), 'Expected abilityResiduals for ' + okKey);
  assert.equal(okView.abilityResidualDetails[okKey].samples, 1);
  assert.equal(okView.abilityResidualDetails[okKey].passRate, 1);

  // Case B: reviewer invalid JSON ('invalid_report') MUST NOT penalize the coding model
  const badRevRun = await runScenario(true);
  assert.equal(badRevRun.p4.state, 'ready');
  const badKey = badRevRun.implFamily + '|coding_exec';
  const badView = badRevRun.ledger.view();
  assert.equal(badView.abilityResidualDetails[badKey], undefined, 'invalid_report must not record quality_feedback for coding model');
}

async function testLocalServerPreservesPartnerOfficialReset(base) {
  const { start } = require('../local-server.cjs');
  const prevPartner = process.env.ROUTELAB_AGY_PARTNER;
  process.env.ROUTELAB_AGY_PARTNER = '1';
  const srvBase = path.join(base, 'srv-partner-reset');
  const nowMs = Date.now();
  const gemReset = new Date(nowMs + 120 * 60000).toISOString();
  const partnerReset = new Date(nowMs + 180 * 60000).toISOString();
  const tel = fullTelemetry({
    agyWin: [
      { group: 'Gemini Models', minutes: 300, remaining: 60, reset: gemReset },
      { group: 'Gemini Models', minutes: 10080, remaining: 60, reset: new Date(nowMs + 5000 * 60000).toISOString() }
    ],
    partnerWin: [
      { group: 'Claude and GPT models', minutes: 300, remaining: 80, reset: partnerReset },
      { group: 'Claude and GPT models', minutes: 10080, remaining: 50, reset: new Date(nowMs + 4000 * 60000).toISOString() }
    ]
  }, nowMs);
  const ledger = openLedger({ dir: path.join(srvBase, 'ledger'), env: {} });
  let service;
  try {
    service = await start({ base: srvBase, ledger, scan: async () => tel, work: async () => ({ error: 'not_used' }) });
    const auth = service.operatorUrl.split('#')[1];
    const callOp = async (action) => {
      const r = await fetch(service.origin + '/operator', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + auth, Origin: service.origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action })
      });
      const json = await r.json();
      assert.equal(r.status, 200, JSON.stringify(json));
      return json;
    };
    const scanned = await callOp('scan');
    assert.equal(scanned.agyPartner, undefined, 'HTTP latest must stay redacted via safeStatus');
    const st = await callOp('state');
    assert.equal(st.budget.pools.agyPartner.resetSource, 'official');
    assert.equal(st.budget.pools.agyPartner.until, partnerReset);
    assert.equal(st.budget.pools.agy.resetSource, 'official');
    assert.equal(st.budget.pools.agy.until, gemReset);
  } finally {
    if (service) await service.close();
    if (prevPartner === undefined) delete process.env.ROUTELAB_AGY_PARTNER;
    else process.env.ROUTELAB_AGY_PARTNER = prevPartner;
  }
}

async function testMcodeRoutingAndContextGuard(base) {
  const { executor } = require('../execution.cjs');
  const { approve } = require('../approve.cjs');
  const { consume } = require('../ledger.cjs');
  const nowMs = Date.now();
  const tel = {
    at: new Date(nowMs).toISOString(),
    codex: { state: 'missing', models: [], windows: [] },
    agy: { state: 'missing', models: [], windows: [] },
    dsh: { state: 'missing', models: [], quotaMode: 'ledger', capabilities: {} },
    mcode: {
      state: 'ok',
      version: '0.9.2',
      cliReady: true,
      loginState: 'operator_confirmed',
      models: ['MiniMax-M3.1-Flash', 'MiniMax-M4', 'MiniMax-M3'],
      quotaMode: 'ledger',
      capabilities: { headless: true, lightweight: true, noPtc: true, maxSteps: true, schema: true, effort: true, model: true, structured: true },
      protocolCheck: { headless: true, disableToolsVerified: true, officialUsageReceipt: true }
    },
    ds: { state: 'noKey', models: [] }
  };
  const snap = MF.buildRoutingSnapshot({ telemetry: tel, nowMs });
  assert(snap.pools.mcode && snap.pools.mcode.enabled === true, 'mcode pool should be enabled in snapshot');
  const activeIds = snap.pools.mcode.activeFamilies.map(f => f.familyId);
  assert(activeIds.includes('MiniMax-M4') && activeIds.includes('MiniMax-M3.1-Flash'), 'Active mcode families mismatch: ' + activeIds);
  // Gate 4 is strictly same-pool same-slot: MiniMax-M3 (legacy, slot=balanced) has no active balanced peer, so it is promoted as standby fallback.
  const m3Entry = snap.pools.mcode.activeFamilies.find(f => f.familyId === 'MiniMax-M3');
  assert(m3Entry && m3Entry.activatedFromStandby === true, 'Legacy MiniMax-M3 should be promoted when balanced slot has no active peer');

  // Normal/easy coding picks MiniMax-M3.1-Flash; hard/high-risk picks MiniMax-M4
  const easyPick = R.solveWaveV2([{ text: '编写字符串去空格辅助函数', role: 'coding', level: 'easy', preferredPool: 'mcode' }], snap).assignments[0];
  assert.equal(easyPick.modelId, 'MiniMax-M3.1-Flash');
  const hardPick = R.solveWaveV2([{ text: '重构并发事务与鉴权边界', role: 'architecture', level: 'hard', highRisk: true, preferredPool: 'mcode' }], snap).assignments[0];
  assert.equal(hardPick.modelId, 'MiniMax-M4');

  // Hard context-window + global >400k authorization gate:
  const at450kDenied = R.solveWaveV2([{ text: '分析大型模块', role: 'coding', level: 'normal', contextTokens: 450000, preferredPool: 'mcode' }], snap);
  assert.equal(at450kDenied.assignments[0], null);
  assert.equal(at450kDenied.unassignable[0].reason, 'high_usage_1m_blocked');
  const at450k = R.solveWaveV2([{ text: '分析大型模块', role: 'coding', level: 'normal', contextTokens: 450000, allow1MContext: true, preferredPool: 'mcode' }], snap);
  assert.equal(at450k.assignments[0].modelId, 'MiniMax-M3.1-Flash');
  const at600k = R.solveWaveV2([{ text: '分析超大仓库', role: 'coding', level: 'normal', contextTokens: 600000, preferredPool: 'mcode' }], snap);
  assert.equal(at600k.assignments[0], null);
  assert.equal(at600k.unassignable.length, 1);
  const at600kAllowed = R.solveWaveV2([{ text: '分析超大仓库', role: 'coding', level: 'normal', contextTokens: 600000, allow1MContext: true, preferredPool: 'mcode' }], snap);
  assert.equal(at600kAllowed.assignments[0], null, '600K exceeds 512K mcode hard contextWindow even when allow1MContext=true');
  assert.equal(at600kAllowed.unassignable[0].reason, 'context_window_exceeded');
  // 500K on a 1M native window without long_ctx specialty: blocked without allow1MContext, allowed with allow1MContext, blocked by missing_long_ctx when explicitly requested.
  const agy1mTel = { ...fullTelemetry({}, nowMs), codex: { state: 'missing', models: [], windows: [] }, dsh: { state: 'missing', models: [], quotaMode: 'ledger', capabilities: {} }, mcode: { state: 'missing', models: [], quotaMode: 'ledger', capabilities: {} } };
  const agy1mSnap = MF.buildRoutingSnapshot({ telemetry: agy1mTel, nowMs, enabledPools: ['agy'] });
  const at500kDenied = R.solveWaveV2([{ text: '分析大仓库', role: 'architecture', level: 'normal', contextTokens: 500000, preferredPool: 'agy' }], agy1mSnap);
  assert.equal(at500kDenied.assignments[0], null);
  assert.equal(at500kDenied.unassignable[0].reason, 'high_usage_1m_blocked');
  const at500kAllowed = R.solveWaveV2([{ text: '分析大仓库', role: 'architecture', level: 'normal', contextTokens: 500000, allow1MContext: true, preferredPool: 'agy' }], agy1mSnap);
  assert(at500kAllowed.assignments[0]);
  const at500kSpec = R.solveWaveV2([{ text: '分析大仓库', role: 'architecture', level: 'normal', contextTokens: 500000, allow1MContext: true, requiredSpecialties: ['long_ctx'], preferredPool: 'agy' }], agy1mSnap);
  assert.equal(at500kSpec.assignments[0], null);
  assert.equal(at500kSpec.unassignable[0].reason, 'missing_long_ctx');

  // End-to-end synthetic executor run on mcode confirms route, receipt decoding & ledger settlement
  const mBase = path.join(base, 'mcode-e2e');
  fs.mkdirSync(mBase, { recursive: true });
  const ledger = openLedger({ dir: path.join(mBase, 'ledger'), env: { ROUTELAB_POOL_CALLS: '4', ROUTELAB_POOL_TOKENS: '200000' } });
  const runner = executor({
    dir: mBase,
    ledger,
    scan: async () => tel,
    work: async args => {
      assert(consume(args.grant, args));
      args.onSubmission(true);
      assert.equal(args.id, 'mcode');
      assert.equal(args.model, 'MiniMax-M3.1-Flash');
      assert(['low', 'medium', 'high', 'xhigh', 'max'].includes(args.effort));
      return { content: 'module.exports = x => x.trim();', usage: { input: 200, output: 30, cached: 100, total: 230, reasoning: 10 } };
    }
  });
  const planId = randomUUID();
  approve(mBase, planId);
  runner.begin(planId, { parts: [{ text: '实现 trim 工具函数', role: 2, level: 'easy', after: [], format: 'js' }] });
  await runner.wait();
  const job = runner.status(planId);
  assert.equal(job.state, 'completed');
  assert.equal(job.receipts[0].pool, 'mcode');
  assert.equal(job.receipts[0].usageStatus, 'confirmed');
  assert.equal(ledger.view().byPool.mcode.tokens, 230);
}

async function main() {
  const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'rl-p2-v2-'));
  try {
    testRegistryAndFactProposal();
    testFourGateFilter();
    testRiskGuardAndShadowPrice();
    testScenariosAndDynamicFlip();
    testWaveReversePriorityReservation();
    testIntegrationTelemetryWaveAndKernel(base);
    await testBugFix1A_PlanReviewRiskTemplate(base);
    testBugFix1B_DeepSeekHarnessAlias(base);
    testAntiSimpsonsResidualAndHashChain(base);
    testQuotaBurnMedianNoiseResistance(base);
    testDriftBreakerAndAutoRecovery(base);
    testMonotonicCascadeEscalation();
    testFactProposalProtocolAndRollback(base);
    await testWeeklyExhaustionDisablesPoolSnapshot();
    await testWorkflowAcceptanceRecordsQualityFeedback(base);
    await testLocalServerPreservesPartnerOfficialReset(base);
    await testMcodeRoutingAndContextGuard(base);
    console.log('v0.9.2 · Routing Kernel v2.0 Phase 1+2+3（含 MiniMax Code mcode 适配与 1M 上下文守卫）全部通过。');
  } finally {
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  }
}
main().catch(err => { console.error(err); process.exitCode = 1; });
