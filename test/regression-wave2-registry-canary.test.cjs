'use strict';
// All registries, snapshots and journals are temporary. No provider commands.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const OPS = require('../registry-ops.cjs');
const MF = require('../model-filter.cjs');
const A = require('../adapters.cjs');
const T = require('../telemetry.cjs');
const { openLedger } = require('../ledger.cjs');
const root = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'model-registry.json'), 'utf8');
const nowMs = Date.parse('2026-12-26T12:00:00.123Z');
const previewId = 'MiniMax-M4.5-Preview';
const protocolCheck = { headless: true, disableToolsVerified: true, officialUsageReceipt: true };

function temp(t) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'rl-w2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}
function registry(t, dir = temp(t), name = 'a') {
  const registryPath = path.join(dir, name + '.json');
  fs.writeFileSync(registryPath, source);
  return { registryPath, snapshotDir: path.join(dir, 'snapshots'), nowMs };
}
const read = f => fs.readFileSync(f.registryPath, 'utf8');
function proposal(familyId = previewId) {
  return {
    brand: 'minimax', cli: 'mcode', verifiedAt: '2026-12-26', protocolCheck,
    models: [{
      familyId, vendor: 'minimax', pool: 'mcode', adapterId: 'mcode', slot: 'workhorse',
      status: 'active', thinkingMode: 'switchable', efforts: ['low', 'medium', 'high'],
      defaultEffort: 'low', costPer1M: { input: 0.3, output: 1, cacheRead: 0.05 },
      quotaWeight: 0.35, rawBenchmarks: { terminalBench: { score: 72.5, version: '2026.12' } },
      sources: ['https://example.com/mock']
    }]
  };
}
function apply(f, id) {
  const opts = { ...f, proposal: proposal(id) };
  const plan = OPS.applyFactProposal(opts);
  assert.equal(plan.ok, true);
  assert.equal(plan.applied, false);
  return OPS.applyFactProposal({ ...opts, confirmDiff: plan.diffDigest });
}
function cli(f, args) {
  const child = spawnSync(process.execPath, ['cli.cjs', ...args, '--registry', f.registryPath], {
    cwd: root, windowsHide: true, encoding: 'utf8',
    env: { ...process.env, ROUTELAB_IN_PROBE: '1', ROUTELAB_HOME: path.dirname(f.registryPath) }
  });
  assert.ifError(child.error);
  assert.notEqual(child.status, null);
  return child;
}

test('#06 two registries in the same millisecond cannot list or roll back one another', t => {
  const dir = temp(t), a = registry(t, dir), b = registry(t, dir, 'b');
  const sa = apply(a), sb = apply(b, 'MiniMax-M5-Test');
  const b1 = read(b);
  assert.deepEqual(OPS.listRegistrySnapshots(a), [sa.snapshotFile]);
  assert.deepEqual(OPS.listRegistrySnapshots(b), [sb.snapshotFile]);
  assert.throws(() => OPS.rollbackModelRegistry({ ...b, snapshotFile: sa.snapshotFile }));
  assert.equal(read(b), b1);
  OPS.rollbackModelRegistry(a);
  assert.equal(read(a), source);
  assert.equal(read(b), b1);
  OPS.rollbackModelRegistry(b);
  assert.equal(read(b), source);
});

test('#06 rollback verifies ownership even when a foreign payload is copied under a local name', t => {
  const dir = temp(t), a = registry(t, dir), b = registry(t, dir, 'b');
  const sa = apply(a), sb = apply(b, 'MiniMax-M5-Test');
  fs.copyFileSync(sa.snapshotPath, sb.snapshotPath);
  const before = read(b);
  assert.throws(() => OPS.rollbackModelRegistry(b), { code: 'SNAPSHOT_OWNER_MISMATCH' });
  assert.equal(read(b), before);
});

test('#06 frozen clock orders snapshots, rollback backs up exact bytes before every restore', t => {
  const f = registry(t), first = apply(f), one = read(f);
  const second = apply(f, 'MiniMax-M5-Test'), two = read(f);
  assert.match(first.snapshotFile, /T120000\.123Z-\d+-/);
  assert.deepEqual(OPS.listRegistrySnapshots(f), [second.snapshotFile, first.snapshotFile]);
  const r1 = OPS.rollbackModelRegistry(f);
  assert.equal(read(f), one);
  const r2 = OPS.rollbackModelRegistry({ ...f, snapshotFile: first.snapshotFile });
  assert.equal(read(f), source);
  assert.equal(OPS.listRegistrySnapshots(f).length, 4);
  OPS.rollbackModelRegistry({ ...f, snapshotFile: r1.backupSnapshotFile });
  assert.equal(read(f), two);
  OPS.rollbackModelRegistry({ ...f, snapshotFile: r2.backupSnapshotFile });
  assert.equal(read(f), one);
});

test('#19 concurrent writer blocks apply and rollback without changing snapshots', t => {
  const f = registry(t);
  apply(f);
  const before = read(f), list = OPS.listRegistrySnapshots(f);
  fs.writeFileSync(f.registryPath + '.lock', 'another writer');
  assert.throws(() => apply(f, 'MiniMax-M5-Test'), { code: 'REGISTRY_BUSY' });
  assert.throws(() => OPS.rollbackModelRegistry(f), { code: 'REGISTRY_BUSY' });
  assert.equal(read(f), before);
  assert.deepEqual(OPS.listRegistrySnapshots(f), list);
  assert.equal(fs.readFileSync(f.registryPath + '.lock', 'utf8'), 'another writer');
});

test('#19 writer racing a simulated probe cannot receive a stale signature', async t => {
  const f = registry(t);
  apply(f);
  let concurrent;
  const runner = async () => {
    apply(f, 'MiniMax-M5-Test');
    concurrent = read(f);
    return { content: 'ROUTELAB_PROBE_OK', usage: { input: 9, output: 4, total: 13 } };
  };
  await assert.rejects(OPS.verifyModelLive({ ...f, poolId: 'mcode', modelId: previewId, runner }),
    { code: 'REGISTRY_CONFLICT' });
  assert.equal(read(f), concurrent);
  assert.equal(OPS.listRegistrySnapshots(f).length, 2);
});

test('#20 operation dryRun rejects confirm, rollback and snapshot destination without writes', async t => {
  const oldHome = process.env.ROUTELAB_HOME;
  process.env.ROUTELAB_HOME = temp(t);
  t.after(() => {
    if (oldHome === undefined) delete process.env.ROUTELAB_HOME;
    else process.env.ROUTELAB_HOME = oldHome;
  });
  const f = registry(t), opts = { registryPath: f.registryPath, proposal: proposal(), dryRun: true };
  const plan = OPS.applyFactProposal(opts);
  assert.equal(plan.applied, false);
  assert.throws(() => OPS.applyFactProposal({ ...opts, confirmDiff: plan.diffDigest }), { code: 'DRY_RUN_CONFLICT' });
  assert.throws(() => OPS.rollbackModelRegistry({ ...f, dryRun: true }), { code: 'DRY_RUN_CONFLICT' });
  await assert.rejects(OPS.verifyModelLive({ ...f, poolId: 'mcode', modelId: 'MiniMax-M4', dryRun: true,
    runner: () => assert.fail('must not probe') }), { code: 'DRY_RUN_CONFLICT' });
  assert.equal(read(f), source);
  assert.equal(fs.existsSync(f.snapshotDir), false);
});

test('#20 CLI dry-run with a confirmed diff must fail before writing', t => {
  const f = registry(t), file = path.join(path.dirname(f.registryPath), 'proposal.json');
  fs.writeFileSync(file, JSON.stringify(proposal()));
  const digest = OPS.applyFactProposal({ ...f, proposal: proposal() }).diffDigest;
  const result = cli(f, ['--apply-fact-proposal', file, '--dry-run', '--confirm-diff', digest]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /dry-run/);
  assert.equal(read(f), source);
});

for (const invalid of ['schema', 'protocol', 'anomaly']) {
  test('#21 CLI rejects ' + invalid + ' proposal with nonzero exit and no changes', t => {
    const f = registry(t), p = proposal();
    let file = path.join(__dirname, 'fixtures', 'invalid-proposal.json');
    if (invalid !== 'schema') {
      if (invalid === 'protocol') p.protocolCheck = { ...protocolCheck, officialUsageReceipt: false };
      else p.models[0].costPer1M.output = 30;
      file = path.join(path.dirname(f.registryPath), 'invalid.json');
      fs.writeFileSync(file, JSON.stringify(p));
    }
    const result = cli(f, ['--apply-fact-proposal', file]);
    assert.equal(JSON.parse(result.stdout).ok, false);
    assert.equal(result.status, 1);
    assert.equal(read(f), source);
  });
}

const receipt = (extra = {}) => ({
  content: 'ROUTELAB_PROBE_OK', usage: { input: 10, output: 6, total: 16 },
  actualModel: 'minimax/' + previewId, cliVersion: '1.2.3-test', ...extra
});
function simulatedProbe(f, extra = {}) {
  return OPS.verifyModelLive({ ...f, poolId: 'mcode', modelId: previewId, effort: 'low',
    runner: async () => receipt(), ...extra });
}
for (const [name, bad, error] of [
  ['modelReplacement', { modelReplacement: { to: 'another' } }, 'model_replacement'],
  ['decoder stream replacement', { stream: { modelReplaced: true } }, 'model_replacement'],
  ['conflicting stream identity', { stream: { actualModel: 'MiniMax-M4' } }, 'model_mismatch'],
  ['unavailable receipt', { stream: { usageSource: 'unavailable' } }, 'invalid_usage_source'],
  ['manual estimate', { usageSource: 'manual_estimate' }, 'invalid_usage_source'],
  ['incomplete receipt', { usageIncomplete: true }, 'invalid_usage_source'],
  ['different actual model', { actualModel: 'MiniMax-M4' }, 'model_mismatch'],
  ['total without outputTokens', { usage: { total: 16 } }, 'missing_output_tokens'],
  ['zero outputTokens', { usage: { input: 16, output: 0, total: 16 } }, 'missing_output_tokens'],
  ['contradictory outputTokens', { usage: { input: 10, output: 6, outputTokens: 129, total: 139 } }, 'invalid_output_tokens'],
  ['129 tokens despite override', { usage: { input: 10, output: 129, total: 139 } }, 'probe_output_budget_exceeded'],
  ['NOT_ROUTELAB_PROBE_OK', { content: 'NOT_ROUTELAB_PROBE_OK' }, 'probe_echo_mismatch'],
  ['trailing newline', { content: 'ROUTELAB_PROBE_OK\n' }, 'probe_echo_mismatch']
]) {
  test('#04 rejects ' + name + ' in exactly one attempt, no signature or snapshot', async t => {
    const f = registry(t);
    apply(f);
    const before = read(f);
    let calls = 0;
    const result = await simulatedProbe(f, { maxOutputTokens: 1024,
      runner: async () => { calls++; return receipt(bad); } });
    assert.equal(calls, 1);
    assert.equal(result.verified, false);
    assert.equal(result.error, error);
    assert.equal(read(f), before);
    assert.equal(OPS.listRegistrySnapshots(f).length, 1);
  });
}

for (const [name, poolId, modelId, patch] of [
  ['cross-pool', 'codex', 'MiniMax-M4', {}],
  ['cross AGY pool', 'agy', 'claude-sonnet-5-5-medium', {}],
  ['wrong vendor', 'mcode', 'MiniMax-M4', { vendor: 'google' }],
  ['wrong adapter', 'mcode', 'MiniMax-M4', { adapterId: 'dsh' }]
]) {
  test('#04 ' + name + ' rejected statically before any runner call', async t => {
    const f = registry(t), data = JSON.parse(read(f));
    Object.assign(data.families['MiniMax-M4'], patch);
    const before = JSON.stringify(data);
    fs.writeFileSync(f.registryPath, before);
    let calls = 0;
    const result = await simulatedProbe(f, { poolId, modelId, effort: null,
      runner: async () => { calls++; return receipt(); } });
    assert.equal(calls, 0);
    assert.equal(result.verified, false);
    assert.equal(result.error, 'registry_identity_mismatch');
    assert.equal(read(f), before);
    assert.equal(fs.existsSync(f.snapshotDir), false);
  });
}

test('#04 exact echo and 128 tokens persist receipt identity, version and rule', async t => {
  const f = registry(t);
  apply(f);
  let calls = 0;
  const result = await simulatedProbe(f, { runner: async () => {
    calls++;
    return receipt({ usage: { inputTokens: 10, outputTokens: 128, totalTokens: 138 } });
  } });
  assert.equal(result.verified, true);
  assert.equal(calls, 1);
  const v = JSON.parse(read(f)).families[previewId].verification;
  assert.equal(v.stage, 'canary');
  assert.equal(v.adapterFingerprint, A.computeAdapterFingerprint('mcode'));
  assert.equal(v.probeSummary.outputTokens, 128);
  assert.equal(v.probeSummary.actualModel, 'minimax/' + previewId);
  assert.equal(v.probeSummary.cliVersion, '1.2.3-test');
  assert.ok(v.probeSummary.verifyRuleVersion);
});

test('#04 AGY schemaTurn unwraps a single JSON content envelope for exact echo', async t => {
  const f = registry(t);
  let calls = 0;
  const schemaTurn = { userSteps: 2, results: 1, providerTurns: 2 };
  const gemini = await OPS.verifyModelLive({
    ...f, poolId: 'agy', modelId: 'gemini-helium-high', effort: 'high',
    runner: async () => {
      calls++;
      return { content: '{"content":"ROUTELAB_PROBE_OK"}', usage: { input: 800, output: 20, total: 820 }, stream: schemaTurn };
    }
  });
  assert.equal(calls, 1);
  assert.equal(gemini.verified, true);
  assert.equal(gemini.probeSummary.verifyRuleVersion, 'strict-1shot-v2');
  assert.equal(gemini.probeSummary.outputTokens, 20);

  const partner = await OPS.verifyModelLive({
    ...f, poolId: 'agyPartner', modelId: 'claude-sonnet-5-5-medium', effort: 'medium',
    runner: async () => {
      calls++;
      return { content: '```json\n{"content":"ROUTELAB_PROBE_OK"}\n```', usage: { input: 900, output: 30, total: 930 }, stream: schemaTurn };
    }
  });
  assert.equal(calls, 2);
  assert.equal(partner.verified, true);
  assert.equal(partner.probeSummary.outputTokens, 30);
});

test('#04 AGY schemaTurn unwrap rejects bad inner echo, extra keys, triple wrap and non-schemaTurn', async t => {
  const schemaTurn = { userSteps: 2, results: 1, providerTurns: 2 };
  const singleTurn = { userSteps: 1, results: 1, providerTurns: 1 };
  const cases = [
    ['agy', 'gemini-helium-high', 'high', '{"content":"NOT_ROUTELAB_PROBE_OK"}', schemaTurn],
    ['agy', 'gemini-helium-high', 'high', '{"content":"ROUTELAB_PROBE_OK\\n"}', schemaTurn],
    ['agy', 'gemini-helium-high', 'high', '{"content":"ROUTELAB_PROBE_OK","extra":1}', schemaTurn],
    ['agy', 'gemini-helium-high', 'high', '{"content":"{\\"content\\":\\"ROUTELAB_PROBE_OK\\"}"}', schemaTurn],
    ['agy', 'gemini-helium-high', 'high', 'ROUTELAB_PROBE_OK\n', schemaTurn],
    ['agy', 'gemini-helium-high', 'high', '{"content":"ROUTELAB_PROBE_OK"}', singleTurn],
    ['mcode', 'MiniMax-M4', 'medium', '{"content":"ROUTELAB_PROBE_OK"}', schemaTurn]
  ];
  for (const [poolId, modelId, effort, content, stream] of cases) {
    const f = registry(t);
    const before = read(f);
    let calls = 0;
    const result = await OPS.verifyModelLive({
      ...f, poolId, modelId, effort,
      runner: async () => {
        calls++;
        return { content, usage: { input: 100, output: 20, total: 120 }, stream };
      }
    });
    assert.equal(calls, 1);
    assert.equal(result.verified, false);
    assert.equal(result.error, 'probe_echo_mismatch');
    assert.equal(read(f), before);
    assert.equal(fs.existsSync(f.snapshotDir), false);
  }
});

const R = require('../router.js');
const missing = () => ({ state: 'missing', windows: [], models: [] });
const frame = more => ({ at: new Date().toISOString(), codex: missing(), agy: missing(),
  ds: { state: 'noKey', models: [] }, ...more });
const strictState = more => T.apply(R.init(), frame(more), { strict: true }).s;
const mHelp = '--input --output-format --mode --no-ptc --output-schema --model --effort';
const dHelp = 'headless --json --patch';
function readPool(id, f, catalog, login = true) {
  const env = { ROUTELAB_MODEL_REGISTRY: f.registryPath, ['ROUTELAB_' + id.toUpperCase() + '_LOGIN_CONFIRMED']: login ? '1' : '0' };
  const run = async (_, args) => {
    if (args[0] === '--version') return { ok: true, out: '2.1.3' };
    if (args[0] === 'models') return { ok: true, out: JSON.stringify({ models: catalog }) };
    assert.ok(args.includes('--help'));
    return { ok: true, out: (id === 'mcode' ? mHelp : dHelp) + (catalog ? '\n  models  List models --json' : '') };
  };
  return (id === 'mcode' ? T.readMcode : T.readDsh)('mock-only', run, env);
}

test('#12 simulated MiniMax-M4.5-Preview is immediately selectable after verification', async t => {
  const f = registry(t);
  apply(f);
  assert.ok(!(await readPool('mcode', f)).models.includes(previewId));
  assert.equal((await simulatedProbe(f)).verified, true);
  const mcode = await readPool('mcode', f);
  assert.ok(mcode.models.includes(previewId));
  const previous = process.env.ROUTELAB_MODEL_REGISTRY;
  process.env.ROUTELAB_MODEL_REGISTRY = f.registryPath;
  t.after(() => {
    if (previous === undefined) delete process.env.ROUTELAB_MODEL_REGISTRY;
    else process.env.ROUTELAB_MODEL_REGISTRY = previous;
  });
  assert.ok(strictState({ mcode }).pools.mcode.models.includes(previewId));
  const snapshot = require('../routing-kernel.cjs').dispatchSnapshot({
    telemetry: { mcode }, enabledPools: new Set(['mcode']), nowMs
  });
  const candidates = R.rankCandidatesV2({ role: 'coding', level: 'easy', text: 'small helper' }, snapshot,
    { constrain: c => c.modelId === previewId ? {} : null });
  assert.equal(candidates.decision, 'ALLOW');
  assert.equal(candidates.ranked[0].modelId, previewId);
  assert.equal(candidates.ranked[0].stage, 'canary');
});

for (const [id, model] of [['mcode', 'MiniMax-M4'], ['dsh', 'deepseek-flash']]) {
  test('#12 ' + id + ' advertised catalog is authoritative, including empty list', async t => {
    const f = registry(t), unknown = model + '-test';
    const listed = await readPool(id, f, [{ id: model }, { id: unknown }]);
    assert.deepEqual(listed.models, [model, unknown]);
    assert.deepEqual((await readPool(id, f, [])).models, []);
    assert.equal(strictState({ [id]: await readPool(id, f, []) }).verified[id], false);
  });

  test('#14 ' + id + ' login and receipt contract are independent gates', async t => {
    const f = registry(t), available = await readPool(id, f);
    const failed = { ...available, protocolCheck: { ...protocolCheck, officialUsageReceipt: false } };
    assert.equal(strictState({ [id]: failed }).verified[id], false);
    assert.equal(strictState({ [id]: await readPool(id, f, undefined, false) }).verified[id], false);
    const reg = JSON.parse(read(f));
    for (const fam of Object.values(reg.families)) {
      if (fam.pool === id) fam.verification.probeSummary = null;
    }
    fs.writeFileSync(f.registryPath, JSON.stringify(reg));
    const noReceipt = await readPool(id, f);
    assert.equal(noReceipt.protocolCheck.officialUsageReceipt, false);
    assert.equal(strictState({ [id]: noReceipt }).verified[id], false);
    assert.equal(MF.buildRoutingSnapshot({ telemetry: { [id]: noReceipt }, registry: reg }).pools[id].enabled, false);
  });
}

for (const id of ['qoder', 'opencode']) {
  test('#14 ' + id + ' is probe_only even with complete help and a version', async () => {
    const probe = await T.readLedgerCli(A.get(id), 'mock-only', async () => ({ ok: true, out: '9.9.9 run -p --output-format' }));
    assert.equal(probe.state, 'probe_only');
    const fake = { ...probe, state: 'ok', models: [id + '-default'], version: '9.9.9', protocolCheck,
      cliReady: true, loginState: 'operator_confirmed', capabilities: { structured: true } };
    assert.equal(strictState({ [id]: fake }).verified[id], false);
    assert.equal(A.validateAdapterContract(id, fake.models[0]).ok, false);
    assert.equal(A.isEnabled(A.get(id)), false);
  });
}

test('#12 dsh merges only matching signed families when the CLI lacks a directory', async t => {
  const f = registry(t), p = proposal('deepseek-v5-test');
  p.brand = 'deepseek';
  p.cli = 'dsh';
  Object.assign(p.models[0], { vendor: 'deepseek', adapterId: 'dsh', pool: 'dsh', efforts: ['low'] });
  const plan = OPS.applyFactProposal({ ...f, proposal: p, ackAnomaly: true });
  assert.equal(plan.ok, true);
  OPS.applyFactProposal({ ...f, proposal: p, ackAnomaly: true, confirmDiff: plan.diffDigest });
  const modelId = p.models[0].familyId;
  assert.ok(!(await readPool('dsh', f)).models.includes(modelId));
  const result = await OPS.verifyModelLive({ ...f, poolId: 'dsh', modelId, effort: 'low',
    runner: async () => receipt({ actualModel: modelId }) });
  assert.equal(result.verified, true);
  assert.ok((await readPool('dsh', f)).models.includes(modelId));
  const data = JSON.parse(read(f));
  data.families[modelId].verification.adapterFingerprint = '0'.repeat(64);
  fs.writeFileSync(f.registryPath, JSON.stringify(data));
  assert.ok(!(await readPool('dsh', f)).models.includes(modelId));
});

test('#16 pending CLI and model keep firstSeenAt and seenCount across process restarts and expire after 7 days', t => {
  const home = temp(t), agentRoot = path.join(home, 'agents');
  fs.mkdirSync(path.join(agentRoot, 'mock-unknown'), { recursive: true });
  function discover(at) {
    const opts = { agentRoot, scanAgentRoot: true, nowMs: at, codex: { models: ['gpt-test-unknown'] } };
    const code = 'console.log(JSON.stringify(require("./telemetry.cjs").detectPendingEvaluation(' + JSON.stringify(opts) + ')))';
    const r = spawnSync(process.execPath, ['-e', code], { cwd: root, encoding: 'utf8', windowsHide: true,
      env: { ...process.env, ROUTELAB_HOME: home, ROUTELAB_IN_PROBE: '1' } });
    assert.ifError(r.error);
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  }
  const first = discover(nowMs), last = discover(nowMs + 7 * 86400000 + 1);
  for (const key of ['models', 'clis']) {
    assert.equal(first[key][0].stale, false);
    assert.equal(first[key][0].seenCount, 1);
    assert.equal(last[key][0].firstSeenAt, first[key][0].firstSeenAt);
    assert.equal(last[key][0].seenCount, 2);
    assert.equal(last[key][0].stale, true);
  }
  const requests = MF.buildFactRequests({ telemetry: { pendingEvaluation: last }, nowMs: nowMs + 7 * 86400000 + 1 });
  assert.equal(requests.stalePending.models.length, 1);
  assert.equal(requests.stalePending.clis.length, 1);
  assert.ok(!requests.requests.some(r => r.kind === 'unknown_discovery_request'));
});

test('#17 incremental refresh preserves disabled pool and all unrelated partitions', t => {
  const registryData = JSON.parse(source);
  const telemetry = { mcode: { state: 'ok', cliReady: true, loginState: 'operator_confirmed',
    models: ['MiniMax-M3.1-Flash'], protocolCheck } };
  const opts = { telemetry, nowMs, registry: registryData, poolId: 'mcode', slot: 'workhorse' };
  const prevSnapshot = MF.buildRoutingSnapshot({ ...opts, enabledPools: new Set(['codex', 'agyPartner']) });
  assert.ok(prevSnapshot.pools.mcode.activeFamilies.length);
  assert.equal(prevSnapshot.pools.mcode.enabled, false);
  const next = MF.recalculatePartition({ ...opts, prevSnapshot });
  assert.equal(next.pools.mcode.enabled, false);
  for (const id of ['codex', 'agyPartner', 'agy', 'dsh']) assert.deepEqual(next.pools[id], prevSnapshot.pools[id]);
});

test('#17 incremental refresh carries a new freeze forward, never thaws it on stale input', () => {
  const opts = { telemetry: { mcode: { state: 'ok', models: ['MiniMax-M3.1-Flash'], protocolCheck,
    cliReady: true, loginState: 'operator_confirmed' } }, nowMs, poolId: 'mcode', slot: 'workhorse' };
  const prevSnapshot = MF.buildRoutingSnapshot(opts);
  assert.equal(prevSnapshot.pools.mcode.enabled, true);
  const next = MF.recalculatePartition({ ...opts, prevSnapshot, ledgerView: { blockedGroups: ['mcode'] } });
  assert.equal(next.pools.mcode.frozen, true);
  assert.equal(next.pools.mcode.enabled, false);
  const stale = MF.recalculatePartition({ ...opts, prevSnapshot: next });
  assert.equal(stale.pools.mcode.frozen, true);
  assert.equal(stale.pools.mcode.enabled, false);
  assert.equal(prevSnapshot.pools.mcode.frozen, false);
});

const { consume } = require('../ledger.cjs');
const { createRoutingKernel } = require('../routing-kernel.cjs');
const { executor } = require('../execution.cjs');
const { approve } = require('../approve.cjs');
const model = 'gpt-6.2-sol';
const gemini = 'gemini-4-carbon-high';
const agyFamily = 'gemini-4-carbon';
const callId = () => randomUUID() + ':1:1';
const usage = { input: 500, output: 100, total: 600 };
const subscription = (models, remaining = 90) => ({ state: 'ok', models, capabilities: { structured: true, model: true, effort: true },
  windows: [300, 10080].map(minutes => ({ minutes, remaining, reset: null })) });

function journal(t) {
  const dir = path.join(temp(t), 'ledger');
  const reopen = () => openLedger({ dir, env: { ROUTELAB_POOL_CALLS: '24', ROUTELAB_POOL_TOKENS: '500000' } });
  return { ledger: reopen(), dir, reopen };
}
function charge(ledger, id, pool = 'mcode', familyId = previewId) {
  assert.equal(ledger.reserve({ id, pool, tokens: 2000, estimate: 1500, model: familyId, familyId }), 'reserved');
  ledger.submit(id, { id: pool, model: familyId });
  assert.equal(ledger.settle(id, 'confirmed', usage.total), true);
}
const feedback = (id, extra = {}) => ({ id, pool: 'mcode', model: previewId, familyId: previewId,
  roleGroup: 'coding_exec', priorPassProb: 0.8, signalSource: 'explicit_quality', passed: true, ...extra });

test('#07 two confirmed calls plus two passes remain two calls after reopen', t => {
  const { ledger, reopen } = journal(t);
  for (let i = 1; i <= 2; i++) {
    const id = callId();
    charge(ledger, id);
    ledger.recordQualityFeedback(feedback(id));
  }
  const stats = reopen().view().canaryStats[previewId];
  assert.equal(stats.confirmedCalls, 2);
  assert.equal(stats.qualityPasses, 2);
  assert.equal(stats.adapterFaults, 0);
  assert.equal(stats.graduated, false);
});

test('#07 duplicate call feedback cannot amplify calibration or promote an unconfirmed call', t => {
  const { ledger, reopen } = journal(t), event = feedback(callId());
  ledger.recordQualityFeedback(event);
  const revision = ledger.view().revision;
  reopen().recordQualityFeedback(event);
  const v = ledger.view();
  assert.equal(v.revision, revision);
  assert.equal(v.canaryStats[previewId].confirmedCalls, 0);
  assert.equal(v.canaryStats[previewId].qualityPasses, 1);
  assert.equal(v.abilityResidualDetails[previewId + '|coding_exec'].samples, 1);
});

test('#07 quality rejection is not an adapter fault and an intervening success resets the fault streak', t => {
  const { ledger } = journal(t);
  for (let i = 0; i < 2; i++) ledger.recordQualityFeedback(feedback(callId(), { passed: false, faultKind: 'model_quality' }));
  assert.equal(ledger.view().canaryStats[previewId].canaryTripped, false);
  const fault = () => ledger.recordQualityFeedback(feedback(callId(), { passed: false, faultKind: 'adapter_fault' }));
  fault();
  charge(ledger, callId());
  fault();
  const stat = ledger.view().canaryStats[previewId];
  assert.equal(stat.adapterFaults, 2);
  assert.equal(stat.consecutiveFaults, 1);
  assert.equal(stat.canaryTripped, false);
});

test('#07 a non-AGY family ending in high is never stripped into a different model', t => {
  const { ledger } = journal(t), id = callId(), familyId = 'MiniMax-test-high';
  charge(ledger, id, 'mcode', familyId);
  ledger.recordQualityFeedback(feedback(id, { familyId, model: familyId }));
  const v = ledger.view();
  assert.ok(v.canaryStats[familyId]);
  assert.equal(v.canaryStats[familyId].confirmedCalls, 1);
  assert.equal(v.canaryStats[familyId].qualityPasses, 1);
  assert.ok(v.abilityResidualDetails[familyId + '|coding_exec']);
});

function canaryRegistry(t, familyId) {
  const f = registry(t), data = JSON.parse(read(f));
  data.families[familyId].verification.stage = 'canary';
  fs.writeFileSync(f.registryPath, JSON.stringify(data));
  const old = process.env.ROUTELAB_MODEL_REGISTRY;
  process.env.ROUTELAB_MODEL_REGISTRY = f.registryPath;
  t.after(() => {
    if (old === undefined) delete process.env.ROUTELAB_MODEL_REGISTRY;
    else process.env.ROUTELAB_MODEL_REGISTRY = old;
  });
}

async function serial(t, ledger, result, pool = 'codex') {
  const dir = temp(t), id = randomUUID();
  const runner = executor({ dir, ledger, scan: async () => frame({ [pool]: subscription([pool === 'agy' ? gemini : model]) }),
    work: async args => {
      assert.equal(consume(args.grant, args), true);
      args.onSubmission(true);
      return result;
    } });
  approve(dir, id);
  runner.begin(id, { parts: [{ text: 'small helper', role: 1, format: 'js', level: 'easy', after: [] }] });
  await runner.wait();
  return runner.status(id);
}

test('#07 serial AGY confirms 1, 2, 3 exactly and graduates the family only on call three', async t => {
  canaryRegistry(t, agyFamily);
  const { ledger, reopen } = journal(t);
  for (let i = 1; i <= 3; i++) {
    const job = await serial(t, ledger, { content: 'const ok = 1;', usage }, 'agy');
    assert.equal(job.state, 'completed');
    const view = reopen().view();
    assert.equal(view.canaryStats[agyFamily]?.confirmedCalls, i);
    assert.equal(view.canaryStats[agyFamily].graduated, i === 3);
    assert.equal(view.canaryStats[gemini], undefined);
    const snap = MF.buildRoutingSnapshot({ telemetry: frame({ agy: subscription([gemini]) }), ledgerView: view });
    assert.equal(snap.pools.agy.activeFamilies[0].stage, i === 3 ? 'active_eligible' : 'canary');
  }
});

test('#07 serial protocol failures trip on the second distinct call without quality pollution', async t => {
  canaryRegistry(t, model);
  const { ledger, reopen } = journal(t);
  for (let i = 1; i <= 2; i++) {
    const job = await serial(t, ledger, { error: 'protocol', usage });
    assert.equal(job.receipts.length, 1);
    const v = reopen().view();
    assert.equal(v.canaryStats[model]?.adapterFaults, i);
    assert.equal(v.canaryStats[model].canaryTripped, i === 2);
    assert.equal(v.driftBreaker[model], undefined);
    assert.deepEqual(v.abilityResiduals, {});
  }
  const denied = await serial(t, ledger, { content: 'const ok = 1;', usage });
  assert.equal(denied.decision.decision, 'HOLD_AND_ESCALATE');
  assert.equal(denied.receipts.length, 0);
});

test('#07 L1 forwards familyId and adapter faults, deduplicates retries and blocks stale snapshots', t => {
  canaryRegistry(t, agyFamily);
  const { ledger, dir } = journal(t), kernel = createRoutingKernel({ ledger });
  const ctx = { mode: 'live', routingSnapshot: MF.buildRoutingSnapshot({ telemetry: frame({ agy: subscription([gemini]) }) }) };
  const task = { runId: 'canary', role: 'general', difficulty: 'low' };
  for (let i = 1; i <= 2; i++) {
    const id = callId(), plan = kernel.advise(task, ctx);
    assert.equal(plan.decision, 'ALLOW');
    assert.equal(kernel.reserve(id, plan).ok, true);
    kernel.submit(id);
    const failed = { state: 'confirmed', error: 'worker_tool', usage };
    assert.equal(kernel.settle(id, failed).ok, true);
    assert.equal(kernel.settle(id, failed).duplicate, true);
    const first = JSON.parse(fs.readFileSync(path.join(dir, '000000001.json'), 'utf8'));
    assert.equal(first.event.data.familyId, agyFamily);
    assert.equal(ledger.view().canaryStats[agyFamily].adapterFaults, i);
  }
  assert.equal(kernel.advise(task, ctx).decision, 'HOLD_AND_ESCALATE');
});

const { createWorkflowControl } = require('../workflow-control.cjs');
async function workflow(t, { mode, overlap = false, reset = false, fault = false } = {}) {
  let control;
  t.after(() => control?.close());
  const { ledger, reopen } = journal(t);
  const remaining = { codex: 95, agy: 85 };
  let scans = 0, calls = 0;
  control = createWorkflowControl({ base: temp(t), ledger, env: {}, mode,
    scan: async () => {
      scans++;
      const data = frame({ codex: subscription([model], remaining.codex), agy: subscription([gemini], remaining.agy) });
      if (reset && calls === 5) for (const pool of ['codex', 'agy']) {
        data[pool].windows[0].reset = new Date(Date.now() + 3600000).toISOString();
      }
      return data;
    },
    work: async args => {
      assert.equal(consume(args.grant, args), true);
      args.onSubmission(true);
      calls++;
      remaining[args.id]--;
      if (overlap && calls === 5) charge(ledger, callId());
      if (fault && calls === 1) return { error: 'protocol', usage };
      const match = args.task.request.match(/结构为 (\{.*?\})。/);
      const spec = match && JSON.parse(match[1]);
      if (spec) for (const key in spec.checks) spec.checks[key] = 'fixture evidence for ' + key;
      return { usage, content: spec ? JSON.stringify(spec) :
        args.task.target.endsWith('.js') ? 'const widget = 1;' : 'proposal ' + args.id };
    }
  });
  const peer = control.peer();
  let status = await peer.call({ action: 'open', request: 'Build a small list' }, () => false);
  const id = status.workflowId;
  async function send(action, packet) {
    status = await peer.call({ workflowId: id, action, revision: status.revision, ...(packet ? { packet } : {}) }, () => false);
  }
  async function operator(stage) {
    const ref = { id, nonce: control.list()[0].nonce };
    const check = control.operator({ ...ref, action: 'workflow_inspect' });
    assert.equal(check.stage, stage);
    const payload = stage === 'wave' ? { approval: { batchId: check.preview.batchId,
      consents: check.preview.decisions.map(d => ({ workflowId: id, branchId: d.branchId, grant: d.grant })) } } :
      { ticket: check.ticket };
    control.operator({ ...ref, action: 'workflow_confirm', consent: true, ...payload });
    for (let i = 0; i < 100; i++) {
      status = await peer.call({ action: 'status', workflowId: id });
      if (!['checking', 'running'].includes(status.state)) return status;
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.fail('mock wave did not settle');
  }
  async function wave() {
    await send('preview');
    assert.equal(status.next, 'wait_for_operator', JSON.stringify(status.preview));
    return operator('wave');
  }
  async function implement() {
    await wave();
    await send('draft', { plan: 'Add a widget', repository: 'Existing helper', packages: [] });
    await wave();
    await operator('approve');
    const impl = await wave();
    assert.equal(impl.state, 'awaiting_evidence');
    return impl;
  }
  async function accept() {
    const impl = await implement();
    await send('evidence', { candidateHash: impl.artifacts.at(-1).sha256, diff: '+const widget = 1;',
      dependencies: 'No changes', tests: { status: 'passed', summary: 'mock result' }, packages: [] });
    const review = await wave();
    assert.equal(review.state, 'awaiting_verification');
    return impl.last.receipts[0];
  }
  return { wave, implement, accept, operator, reopen, scans: () => scans };
}

for (const mode of ['live_human_gated', 'replay_benchmark']) {
  test('#07 ' + mode + ' acceptance waits for attestation and never treats replay as human approval', async t => {
    const w = await workflow(t, { mode });
    const impl = await w.accept();
    const key = impl.familyId + '|coding_exec';
    assert.equal(Object.keys(w.reopen().view().abilityResidualDetails).length, 0);
    const attested = await w.operator('attest');
    assert.equal(attested.state, 'awaiting_handoff');
    await w.operator('handoff');
    const v = w.reopen().view();
    assert.equal(v.abilityResidualDetails[key]?.samples ?? 0, mode === 'live_human_gated' ? 1 : 0);
    assert.equal(v.canaryStats[impl.familyId].qualityPasses, mode === 'live_human_gated' ? 1 : 0);
    assert.equal(Object.values(v.canaryStats).reduce((n, r) => n + r.confirmedCalls, 0), 6);
  });
}

test('#07 workflow automatically attributes a protocol fault to the exact family', async t => {
  const w = await workflow(t, { fault: true });
  const job = await w.wave();
  const bad = job.last.receipts.find(r => r.state === 'protocol');
  assert.ok(bad?.familyId);
  const v = w.reopen().view();
  assert.equal(v.canaryStats[bad.familyId].adapterFaults, 1);
  assert.equal(v.canaryStats[bad.familyId].qualityPasses, 0);
  assert.deepEqual(v.abilityResidualDetails, {});
});

test('quota parallel wave samples both sides but cannot contribute to burn learning', async t => {
  const w = await workflow(t);
  const job = await w.wave();
  assert.equal(w.scans(), 3); // preview, confirmed re-quote, settlement
  assert.equal(job.last.receipts.length, 2);
  for (const r of job.last.receipts) {
    assert.equal(r.before[r.pool][0].remaining - r.after[r.pool][0].remaining, 1);
    assert.equal(r.quotaSample.contaminated, true);
    assert.equal(r.quotaSample.recorded, false);
  }
  assert.deepEqual(w.reopen().view().quotaBurnMedians, {});
});

for (const scenario of ['isolated', 'overlap', 'reset']) {
  test('quota workflow ' + scenario + ' is checked against journal overlap and reset identity', async t => {
    const w = await workflow(t, { [scenario]: true });
    const job = await w.implement();
    const r = job.last.receipts[0];
    const samples = w.reopen().view().quotaBurnMedians;
    assert.ok(r.quotaSample);
    if (scenario === 'isolated') {
      assert.equal(r.quotaSample.recorded, true);
      assert.equal(r.quotaSample.contaminated, false);
      assert.deepEqual(samples[r.pool + '|' + r.familyId], { pct5hPer10k: 16.6667, pct7dPer10k: 16.6667, samples: 1 });
    } else {
      assert.equal(r.quotaSample.recorded, false);
      assert.equal(r.quotaSample.reason, scenario === 'reset' ? 'crossed_reset' : 'not_isolated');
      if (scenario === 'overlap') assert.equal(r.quotaSample.contaminated, true);
      assert.deepEqual(samples, {});
    }
  });
}

test('quota ledger refuses a contaminated flag and duplicate sample even with isolatedCalls=1', t => {
  const { ledger, reopen } = journal(t), id = callId();
  charge(ledger, id);
  const sample = { id, pool: 'mcode', familyId: previewId, tokens: usage.total, delta5h: 1, isolatedCalls: 1 };
  assert.equal(ledger.recordQuotaSample({ ...sample, contaminated: true }).recorded, false);
  assert.equal(ledger.view().revision, 3);
  assert.equal(ledger.recordQuotaSample(sample).recorded, true);
  assert.equal(reopen().recordQuotaSample(sample).recorded, false);
  assert.equal(ledger.view().revision, 4);
});

// Present 39,999 deterministic earlier events in memory. The real append,
// validation, chain replay and high-water witness still use openLedger.
test('#23 warn only on the successful 40000th append, never on read or 40001', t => {
  const { ledger, dir } = journal(t);
  fs.mkdirSync(dir);
  const files = Array.from({ length: 39999 }, (_, i) => String(i + 1).padStart(9, '0') + '.json');
  const { readdirSync, lstatSync, readFileSync } = fs;
  const synthetic = file => typeof file === 'string' && path.dirname(file) === dir &&
    /^\d{9}\.json$/.test(path.basename(file)) && parseInt(path.basename(file), 10) < 40000;
  const warning = t.mock.method(console, 'warn', () => {});
  let prev;
  try {
    fs.readdirSync = (p, ...rest) => p === dir ? [...files, ...readdirSync(p, ...rest)] : readdirSync(p, ...rest);
    fs.lstatSync = (p, ...rest) => synthetic(p) ? { isFile: () => true, size: 500 } : lstatSync(p, ...rest);
    fs.readFileSync = (p, ...rest) => {
      if (!synthetic(p)) return readFileSync(p, ...rest);
      const seq = parseInt(path.basename(p), 10);
      const event = { seq, prev: seq === 1 ? 'start' : prev, at: 1, type: 'quality_feedback',
        id: '00000000-0000-4000-8000-' + String(seq).padStart(12, '0') + ':1:1',
        data: { familyId: 'fixture', roleGroup: 'coding_exec', passed: true, priorPassProb: 0.8, signalSource: 'explicit_quality' } };
      prev = require('node:crypto').createHash('sha256').update(JSON.stringify(event)).digest('hex');
      return JSON.stringify({ event, digest: prev });
    };
    ledger.recordQualityFeedback(feedback(callId()));
    assert.equal(warning.mock.callCount(), 1);
    assert.match(String(warning.mock.calls[0].arguments[0]), /40,?000/);
    assert.equal(ledger.view().revision, 40000);
    ledger.recordQualityFeedback(feedback(callId()));
    assert.equal(warning.mock.callCount(), 1);
  } finally {
    Object.assign(fs, { readdirSync, lstatSync, readFileSync });
  }
});

test('#12 mcode reads a directory advertised only by the root help', async t => {
  const f = registry(t);
  const mcode = await T.readMcode('mock-only', async (_, args) => {
    if (args[0] === '--version') return { ok: true, out: '1.0.0' };
    if (args[0] === '--help') return { ok: true, out: 'Commands:\n  models    List models' };
    if (args[0] === 'models') return { ok: true, out: '["minimax/MiniMax-M4"]' };
    return { ok: true, out: mHelp };
  }, { ROUTELAB_MODEL_REGISTRY: f.registryPath, ROUTELAB_MCODE_LOGIN_CONFIRMED: '1' });
  assert.deepEqual(mcode.models, ['MiniMax-M4']);
});

for (const [id, provider] of [['mcode', 'other'], ['dsh', 'custom']]) {
  test('#14 ' + id + ' changing the provider cannot reuse an official receipt', async t => {
    const f = registry(t);
    const info = await (id === 'mcode' ? T.readMcode : T.readDsh)('mock-only',
      async (_, args) => ({ ok: true, out: args[0] === '--version' ? '1.2.3' : id === 'mcode' ? mHelp : dHelp }),
      { ROUTELAB_MODEL_REGISTRY: f.registryPath, ['ROUTELAB_' + id.toUpperCase() + '_LOGIN_CONFIRMED']: '1',
        ['ROUTELAB_' + id.toUpperCase() + '_PROVIDER']: provider });
    assert.equal(info.protocolCheck.officialUsageReceipt, false);
    assert.equal(strictState({ [id]: info }).verified[id], false);
  });
}

test('release keeps receipt checks without private usage or reset times', () => {
  const report = JSON.parse(fs.readFileSync(path.join(root, 'reports/wave2-13models-reverify.json'), 'utf8'));
  const reg = JSON.parse(source);
  assert.deepEqual(Object.keys(report).sort(), ['models','platform','summary','verifyRuleVersion']);
  const active = Object.entries(reg.families).filter(([,m]) => m.status === 'active');
  assert.equal(report.summary.verifiedStrictV2, active.length);
  assert.equal(report.models.length, active.length);
  for (const [id,m] of active) {
    const saved = report.models.find(row => row.familyId === id);
    const p = m.verification.probeSummary;
    assert.equal(saved.adapterFingerprint, A.computeAdapterFingerprint(m.adapterId));
    assert.equal(p.verifyRuleVersion, 'strict-1shot-v2');
    assert.deepEqual(saved.probeSummary, p);
    assert.deepEqual(p.usageBounds, {outputMin:1, outputMax:128, totalMin:128});
  }
  const privateField = /"(?:\w*tokens\w*|durationMs|\w*reset\w*|\w*quota\w*|\w*delta\w*)"\s*:/i;
  assert.doesNotMatch(JSON.stringify(report), privateField);
  for (const m of Object.values(reg.families)) {
    assert.doesNotMatch(JSON.stringify(m.verification || {}), privateField);
  }
});

test('redacted receipt cannot be used with conflicting counts, invalid bounds or a different model', async t => {
  for (const [pool,id] of [['dsh','deepseek-flash'],['mcode','MiniMax-M4']]) {
    const f = registry(t);
    assert.ok((await readPool(pool, f)).models.includes(id));
    for (const update of [
      (v,p) => { p.outputTokens = 0; },
      (v,p) => { p.totalTokens = 128; },
      (v,p) => { p.usageBounds.outputMax = 129; },
      (v,p) => { p.usageBounds.totalMin = 1; },
      (v,p) => { delete p.usageBounds; },
      (v,p) => { delete p.verifyRuleVersion; },
      (v,p) => { p.usageSource = 'manual_estimate'; },
      v => { v.verifiedAt = '2001-01-01'; }
    ]) {
      const data = JSON.parse(source);
      const v = data.families[id].verification;
      update(v,v.probeSummary);
      fs.writeFileSync(f.registryPath, JSON.stringify(data));
      assert.ok(!(await readPool(pool, f)).models.includes(id));
    }
  }
  const f = registry(t);
  apply(f);
  const reg = JSON.parse(read(f));
  reg.families[previewId].verification = reg.families['MiniMax-M4'].verification;
  fs.writeFileSync(f.registryPath, JSON.stringify(reg));
  assert.ok(!(await readPool('mcode', f)).models.includes(previewId));
});
