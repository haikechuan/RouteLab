'use strict';
// Operator-only atomic apply and rollback for model-registry.json.
// Never imported by mcp.cjs. Requires explicit human-confirmed diffDigest before writing.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const MF = require('./model-filter.cjs');
const { home } = require('./ledger.cjs');

const SNAPSHOT_FILE_RE = /^\d{8}T\d{6}Z-[a-f0-9]{8}-[a-f0-9]{8}\.json$/;
const HEX64_RE = /^[a-f0-9]{64}$/;

function sha256Hex(raw) {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

function sameHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !HEX64_RE.test(a) || !HEX64_RE.test(b)) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function codedError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function defaultRegistryPath() {
  return process.env.ROUTELAB_MODEL_REGISTRY || path.join(__dirname, 'model-registry.json');
}

function defaultSnapshotDir(homeDir = home()) {
  return path.join(homeDir, 'registry-snapshots');
}

function assertNotSymlinkIfExists(filePath) {
  const st = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (st && st.isSymbolicLink()) {
    throw codedError('拒绝操作符号链接路径: ' + filePath, 'SYMLINK_FORBIDDEN');
  }
  return st;
}

function ensureSnapshotDir(snapshotDir) {
  if (!path.isAbsolute(snapshotDir) || /^[\\/]{2}/.test(snapshotDir)) {
    throw codedError('快照目录必须为本地绝对路径。', 'INVALID_PATH');
  }
  const resolved = path.resolve(snapshotDir);
  const st = assertNotSymlinkIfExists(resolved);
  if (!st) {
    fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
  } else if (!st.isDirectory()) {
    throw codedError('快照路径不是目录。', 'INVALID_PATH');
  }
  return resolved;
}

function atomicWriteFile(targetPath, content) {
  const resolved = path.resolve(targetPath);
  assertNotSymlinkIfExists(resolved);
  const dir = path.dirname(resolved);
  const tmp = path.join(dir, '.tmp-' + crypto.randomUUID() + '.json');
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    assertNotSymlinkIfExists(resolved);
    fs.renameSync(tmp, resolved);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

function listRegistrySnapshots({ snapshotDir = defaultSnapshotDir() } = {}) {
  const resolved = path.resolve(snapshotDir);
  const st = assertNotSymlinkIfExists(resolved);
  if (!st || !st.isDirectory()) return [];
  return fs.readdirSync(resolved)
    .filter(name => SNAPSHOT_FILE_RE.test(name))
    .sort()
    .reverse();
}

function applyFactProposal({
  proposal,
  registryPath = defaultRegistryPath(),
  snapshotDir = defaultSnapshotDir(),
  confirmDiff = null,
  nowMs = Date.now()
} = {}) {
  const resolvedReg = path.resolve(registryPath);
  const regStat = assertNotSymlinkIfExists(resolvedReg);
  if (!regStat || !regStat.isFile()) {
    throw codedError('找不到模型注册表文件。', 'REGISTRY_MISSING');
  }
  const currentRaw = fs.readFileSync(resolvedReg, 'utf8');
  const currentRegistry = JSON.parse(currentRaw);
  MF.validateRegistry(currentRegistry);

  const plan = MF.planFactProposalApply(proposal, currentRegistry);
  if (!plan.ok) {
    return {
      ok: false,
      applied: false,
      confirmationRequired: false,
      errors: plan.errors,
      protocolOk: plan.protocolOk,
      diff: plan.diff,
      diffDigest: null,
      snapshotFile: null
    };
  }
  if (!confirmDiff) {
    return {
      ok: true,
      applied: false,
      confirmationRequired: true,
      errors: [],
      protocolOk: true,
      diff: plan.diff,
      diffDigest: plan.diffDigest,
      snapshotFile: null
    };
  }
  if (!sameHex(confirmDiff, plan.diffDigest)) {
    throw codedError('confirmDiff 与当前待应用差异摘要不匹配，已拒绝落盘。', 'CONFIRM_DIFF_MISMATCH');
  }

  const resolvedSnapDir = ensureSnapshotDir(snapshotDir);
  const beforeSha256 = sha256Hex(currentRaw);
  const nextRaw = JSON.stringify(plan.nextRegistry, null, 2) + '\n';
  const afterSha256 = sha256Hex(nextRaw);
  const stamp = new Date(nowMs).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const snapshotName = `${stamp}-${beforeSha256.slice(0, 8)}-${crypto.randomUUID().slice(0, 8)}.json`;
  const snapshotPath = path.join(resolvedSnapDir, snapshotName);

  const snapshotPayload = JSON.stringify({
    snapshotSchemaVersion: 1,
    createdAt: new Date(nowMs).toISOString(),
    beforeSha256,
    afterSha256,
    diffDigest: plan.diffDigest,
    diff: plan.diff,
    registry: currentRegistry,
    rawRegistry: currentRaw
  }, null, 2) + '\n';

  const fd = fs.openSync(snapshotPath, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, snapshotPayload, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }

  atomicWriteFile(resolvedReg, nextRaw);

  return {
    ok: true,
    applied: true,
    confirmationRequired: false,
    errors: [],
    protocolOk: true,
    diff: plan.diff,
    diffDigest: plan.diffDigest,
    beforeSha256,
    afterSha256,
    snapshotFile: snapshotName,
    snapshotPath
  };
}

function rollbackModelRegistry({
  registryPath = defaultRegistryPath(),
  snapshotDir = defaultSnapshotDir(),
  snapshotFile = null
} = {}) {
  const resolvedReg = path.resolve(registryPath);
  assertNotSymlinkIfExists(resolvedReg);
  const resolvedSnapDir = path.resolve(snapshotDir);
  const dirStat = assertNotSymlinkIfExists(resolvedSnapDir);
  if (!dirStat || !dirStat.isDirectory()) {
    throw codedError('找不到快照目录。', 'SNAPSHOT_DIR_MISSING');
  }
  const selected = snapshotFile || listRegistrySnapshots({ snapshotDir: resolvedSnapDir })[0];
  if (!selected || typeof selected !== 'string' || !SNAPSHOT_FILE_RE.test(selected)) {
    throw codedError('没有可用的有效回滚快照。', 'INVALID_SNAPSHOT');
  }
  const snapshotPath = path.join(resolvedSnapDir, selected);
  const snapStat = assertNotSymlinkIfExists(snapshotPath);
  if (!snapStat || !snapStat.isFile()) {
    throw codedError('回滚快照文件不存在或无效。', 'INVALID_SNAPSHOT');
  }
  const snap = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
  if (!snap || snap.snapshotSchemaVersion !== 1 || !snap.registry) {
    throw codedError('回滚快照结构无效。', 'INVALID_SNAPSHOT');
  }
  MF.validateRegistry(snap.registry);
  const restoredRaw = typeof snap.rawRegistry === 'string'
    ? snap.rawRegistry
    : (JSON.stringify(snap.registry, null, 2) + '\n');
  const restoredSha256 = sha256Hex(restoredRaw);
  if (typeof snap.beforeSha256 === 'string' && HEX64_RE.test(snap.beforeSha256) &&
      !sameHex(restoredSha256, snap.beforeSha256)) {
    throw codedError('回滚快照哈希核验失败。', 'SNAPSHOT_HASH_MISMATCH');
  }
  atomicWriteFile(resolvedReg, restoredRaw);
  return {
    ok: true,
    rolledBack: true,
    snapshotFile: selected,
    restoredSha256,
    verifiedAt: snap.registry.verifiedAt
  };
}

module.exports = {
  SNAPSHOT_FILE_RE,
  defaultRegistryPath,
  defaultSnapshotDir,
  listRegistrySnapshots,
  applyFactProposal,
  rollbackModelRegistry
};
