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
