'use strict';
// Operator-only atomic apply and rollback for model-registry.json.
// Never imported by mcp.cjs. Requires explicit human-confirmed diffDigest before writing.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const MF = require('./model-filter.cjs');
const { home } = require('./ledger.cjs');

const SNAPSHOT_FILE_RE = /^(\d{8}T\d{6}\.\d{3}Z)-(\d{12})-([a-f0-9]{64})\.json$/;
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

function registryIdOf(file) {
  const real = fs.realpathSync.native(file);
  return sha256Hex(process.platform === 'win32' ? real.toLowerCase() : real);
}

function listRegistrySnapshots({ registryPath = defaultRegistryPath(), snapshotDir = defaultSnapshotDir() } = {}) {
  const resolved = path.resolve(snapshotDir);
  const st = assertNotSymlinkIfExists(resolved);
  if (!st || !st.isDirectory()) return [];
  const owner = registryIdOf(registryPath);
  return fs.readdirSync(resolved)
    .filter(name => SNAPSHOT_FILE_RE.exec(name)?.[3] === owner)
    .sort().reverse();
}

function checkDryRun({ dryRun, confirmDiff, snapshotDir, snapshotFile, verify, write, rollback, ackAnomaly }) {
  if (dryRun && (confirmDiff != null || snapshotDir != null || snapshotFile != null ||
      verify || write || rollback || ackAnomaly)) {
    throw codedError('--dry-run 与写入、确认、验活及快照参数互斥。', 'DRY_RUN_CONFLICT');
  }
}

function loadValidatedRegistry(registryPath) {
  const resolvedReg = path.resolve(registryPath);
  const regStat = assertNotSymlinkIfExists(resolvedReg);
  if (!regStat || !regStat.isFile()) throw codedError('找不到模型注册表文件。', 'REGISTRY_MISSING');
  const currentRaw = fs.readFileSync(resolvedReg, 'utf8');
  const currentRegistry = JSON.parse(currentRaw);
  MF.validateRegistry(currentRegistry);
  return { resolvedReg, currentRaw, currentRegistry };
}

// Lock only the compare/backup/replace interval. A probe never holds a writer lock.
function commitRegistryUpdate(opts) {
  const { resolvedReg, currentRaw } = opts;
  const lock = fs.realpathSync.native(resolvedReg) + '.lock';
  let fd;
  try {
    fd = fs.openSync(lock, 'wx', 0o600);
  } catch (err) {
    if (err.code === 'EEXIST') throw codedError('注册表正在写入。', 'REGISTRY_BUSY');
    throw err;
  }
  try {
    assertNotSymlinkIfExists(resolvedReg);
    if (fs.readFileSync(resolvedReg, 'utf8') !== currentRaw) {
      throw codedError('注册表在操作期间改变，请重新核对。', 'REGISTRY_CONFLICT');
    }
    return backupAndReplace(opts);
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(lock);
  }
}

function backupAndReplace({ resolvedReg, currentRaw, currentRegistry, nextRegistry,
  snapshotDir = defaultSnapshotDir(), diffDigest, diff, nowMs, restoredRaw }) {
  const dir = ensureSnapshotDir(snapshotDir);
  const registryId = registryIdOf(resolvedReg);
  const beforeSha256 = sha256Hex(currentRaw);
  const nextRaw = restoredRaw ?? (JSON.stringify(nextRegistry, null, 2) + '\n');
  const afterSha256 = sha256Hex(nextRaw);
  const createdAt = new Date(nowMs).toISOString();
  const previous = listRegistrySnapshots({ registryPath: resolvedReg, snapshotDir: dir })[0];
  const [, lastTime, index] = SNAPSHOT_FILE_RE.exec(previous) || [];
  const stamp = createdAt.replace(/[-:]/g, '');
  const sequence = String(Number(index || 0) + 1).padStart(12, '0');
  const snapshotName = [lastTime > stamp ? lastTime : stamp, sequence, registryId].join('-') + '.json';
  const snapshotPath = path.join(dir, snapshotName);
  const snapshotPayload = JSON.stringify({
    snapshotSchemaVersion: 2, registryId, createdAt, beforeSha256, afterSha256,
    diffDigest: diffDigest || sha256Hex(JSON.stringify({ diff, afterSha256 })),
    diff, registry: currentRegistry, rawRegistry: currentRaw
  }, null, 2) + '\n';
  fs.writeFileSync(snapshotPath, snapshotPayload, { flag: 'wx', mode: 0o600, flush: true });
  atomicWriteFile(resolvedReg, nextRaw);
  return { snapshotFile: snapshotName, snapshotPath, beforeSha256, afterSha256 };
}

function applyFactProposal(options = {}) {
  checkDryRun(options);
  const { proposal, registryPath = defaultRegistryPath(), snapshotDir, confirmDiff = null,
    ackAnomaly = false, nowMs = Date.now() } = options;
  const { resolvedReg, currentRaw, currentRegistry } = loadValidatedRegistry(registryPath);
  const plan = MF.planFactProposalApply(proposal, currentRegistry, { ackAnomaly });
  if (!plan.ok) {
    return {
      ok: false,
      applied: false,
      confirmationRequired: Boolean(plan.anomalyBlocked),
      anomalyBlocked: Boolean(plan.anomalyBlocked),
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
  const saved = commitRegistryUpdate({
    resolvedReg,
    currentRaw,
    currentRegistry,
    nextRegistry: plan.nextRegistry,
    snapshotDir,
    diffDigest: plan.diffDigest,
    diff: plan.diff,
    nowMs
  });
  return {
    ok: true,
    applied: true,
    confirmationRequired: false,
    errors: [],
    protocolOk: true,
    diff: plan.diff,
    diffDigest: plan.diffDigest,
    ...saved
  };
}

function rollbackModelRegistry(options = {}) {
  checkDryRun({ ...options, rollback: true });
  const { registryPath = defaultRegistryPath(), snapshotDir = defaultSnapshotDir(),
    snapshotFile, nowMs = Date.now() } = options;
  const base = loadValidatedRegistry(registryPath);
  const owner = registryIdOf(base.resolvedReg);
  const dir = path.resolve(snapshotDir);
  if (!assertNotSymlinkIfExists(dir)?.isDirectory()) {
    throw codedError('找不到快照目录。', 'SNAPSHOT_DIR_MISSING');
  }
  const selected = snapshotFile ?? listRegistrySnapshots({ registryPath, snapshotDir })[0];
  if (typeof selected !== 'string' || !SNAPSHOT_FILE_RE.test(selected)) {
    throw codedError('没有可用的有效回滚快照。', 'INVALID_SNAPSHOT');
  }
  const snapshotPath = path.join(dir, selected);
  if (!assertNotSymlinkIfExists(snapshotPath)?.isFile()) {
    throw codedError('快照文件不存在或无效。', 'INVALID_SNAPSHOT');
  }
  const snap = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
  if (SNAPSHOT_FILE_RE.exec(selected)[3] !== owner || snap?.registryId !== owner) {
    throw codedError('回滚快照不属于当前注册表。', 'SNAPSHOT_OWNER_MISMATCH');
  }
  if (snap.snapshotSchemaVersion !== 2 || typeof snap.rawRegistry !== 'string' ||
      !sameHex(sha256Hex(snap.rawRegistry), snap.beforeSha256)) {
    throw codedError('回滚快照哈希核验失败。', 'SNAPSHOT_HASH_MISMATCH');
  }
  const restored = JSON.parse(snap.rawRegistry);
  MF.validateRegistry(restored);
  if (JSON.stringify(restored) !== JSON.stringify(snap.registry)) {
    throw codedError('回滚快照内容不一致。', 'INVALID_SNAPSHOT');
  }
  const backup = commitRegistryUpdate({ ...base, snapshotDir, nowMs, restoredRaw: snap.rawRegistry,
    diff: { rollback: selected } });
  return { ok: true, rolledBack: true, snapshotFile: selected, backupSnapshotFile: backup.snapshotFile,
    restoredSha256: backup.afterSha256, verifiedAt: restored.verifiedAt };
}

function recordModelVerification(options) {
  checkDryRun({ ...options, write: true });
  const { poolId, familyId, adapterFingerprint, probeSummary, snapshotDir, nowMs,
    base: { resolvedReg, currentRaw, currentRegistry } } = options;
  if (!currentRegistry.families || !Object.hasOwn(currentRegistry.families, familyId)) {
    throw codedError('注册表中未找到模型族: ' + familyId, 'FAMILY_MISSING');
  }
  const nextRegistry = JSON.parse(currentRaw);
  const fam = nextRegistry.families[familyId];
  fam.verification = {
    status: 'verified',
    stage: fam.verification?.stage === 'graduated' ? 'graduated' : 'canary',
    adapterFingerprint,
    verifiedAt: new Date(nowMs).toISOString().slice(0, 10),
    probeSummary: probeSummary || null
  };
  MF.validateRegistry(nextRegistry);
  const saved = commitRegistryUpdate({
    resolvedReg,
    currentRaw,
    currentRegistry,
    nextRegistry,
    snapshotDir,
    diff: { verified: [{ poolId, familyId, adapterFingerprint }] },
    nowMs
  });
  return { ...saved, verification: fam.verification };
}

async function verifyModelLive(options = {}) {
  checkDryRun(options);
  const { poolId, modelId, effort = null, registryPath = defaultRegistryPath(), snapshotDir,
    runner = null, timeoutSeconds = 35, maxOutputTokens = 128, dryRun = false, nowMs = Date.now() } = options;
  const A = require('./adapters.cjs');
  const fail = (stage, extra) => ({ ok: false, verified: false, stage, poolId, modelId, ...extra });
  const contract = A.validateAdapterContract(poolId, modelId, effort);
  if (!contract.ok) return fail('contract_spec', { errors: contract.errors, contract });
  const familyId = (poolId === 'agy' || poolId === 'agyPartner') ? MF.parseAgyModelId(modelId).familyId : modelId;
  const base = loadValidatedRegistry(registryPath);
  const reg = base.currentRegistry;
  if (!reg || !Object.hasOwn(reg.families || {}, familyId)) {
    return fail('registry', { familyId, errors: ['注册表中未找到模型族: ' + familyId] });
  }
  const family = reg.families[familyId];
  const embedded = contract.adapterId === 'agy' ? MF.parseAgyModelId(modelId).embeddedEffort : null;
  if (!A.matchesRegistryIdentity(poolId, modelId, family) || family.status === 'retired' ||
      reg.retired?.includes(familyId) || reg.retired?.includes(modelId) ||
      (poolId === 'mcode' && !/^minimax\//i.test(contract.qualifiedModel)) ||
      (poolId === 'dsh' && (process.env.ROUTELAB_DSH_PROVIDER || 'deepseek-official') !== 'deepseek-official')) {
    return fail('registry', { familyId, error: 'registry_identity_mismatch' });
  }
  if ((effort && !family.efforts.includes(effort)) ||
      (embedded && (!family.efforts.includes(embedded) || (effort && embedded !== effort)))) {
    return fail('contract_spec', { familyId, error: 'effort_mismatch' });
  }
  if (dryRun) return { ok: true, verified: false, dryRun: true, stage: 'contract_spec', poolId, modelId, familyId, contract };
  if (!runner && process.env.ROUTELAB_IN_PROBE) return fail('live_probe', { familyId, error: 'probe_disabled' });
  const probe = runner || require('./workers.cjs').probeOnce;
  const res = await probe({ id: poolId, model: modelId, effort, timeoutSeconds });
  const reject = (error, extra) => fail('live_probe', { familyId, error, ...extra });
  if (res?.error) return reject(res.error, { usage: res.usage ?? null, diagnostic: res.diagnostic ?? null });
  if ([res, res?.stream, res?.diagnostic].some(r => r && (Object.hasOwn(r, 'modelReplacement') || r.modelReplaced))) {
    return reject('model_replacement');
  }
  const reported = [res?.actualModel, res?.stream?.actualModel, res?.model, res?.stream?.model].filter(x => x != null);
  if (reported.some(id => id !== modelId && id !== contract.qualifiedModel)) return reject('model_mismatch');
  const actualModel = reported[0] ?? null;
  const sources = [res?.usageSource, res?.stream?.usageSource].filter(x => x != null);
  if (res?.usageIncomplete || res?.stream?.usageIncomplete ||
      sources.some(source => !['official_receipt', 'completed_responses'].includes(source))) {
    return reject('invalid_usage_source');
  }
  const raw = res?.usage ?? {};
  const outputs = [raw.output, raw.outputTokens, raw.output_tokens, raw.completion_tokens].filter(n => n != null);
  if (!outputs.length || outputs[0] === 0) return reject('missing_output_tokens');
  if (outputs.some(n => !Number.isSafeInteger(n) || n <= 0 || n !== outputs[0])) return reject('invalid_output_tokens');
  const usage = A.tokens(raw);
  if (!usage || !usage.output) return reject('missing_usage');
  const limit = Number.isSafeInteger(maxOutputTokens) && maxOutputTokens > 0 ? Math.min(maxOutputTokens, 128) : 128;
  if (usage.output > limit) return reject('probe_output_budget_exceeded', { usage, maxOutputTokens: limit });
  let echoContent = res.content;
  if (echoContent !== 'ROUTELAB_PROBE_OK' && contract.adapterId === 'agy' &&
      res?.stream?.providerTurns === 2 && res?.stream?.userSteps === 2 && res?.stream?.results === 1) {
    echoContent = A.parseContent(echoContent);
  }
  if (echoContent !== 'ROUTELAB_PROBE_OK') {
    return reject('probe_echo_mismatch', {
      usage,
      ...(res?.stream ? { stream: res.stream } : {}),
      echoLength: typeof res?.content === 'string' ? res.content.length : null
    });
  }
  const cliVersion = res.cliVersion ?? res.stream?.cliVersion;
  const probeSummary = {
    mode: 'verify_model_1shot',
    verifyRuleVersion: 'strict-1shot-v2',
    actualModel,
    cliVersion: typeof cliVersion === 'string' && /^[\w.+-]{1,64}$/.test(cliVersion) ? cliVersion : null,
    outputTokens: usage.output,
    totalTokens: usage.total,
    durationMs: Number.isSafeInteger(res?.durationMs) ? res.durationMs : null,
    usageSource: sources[0] ?? 'official_receipt'
  };
  const saved = recordModelVerification({
    poolId,
    familyId,
    adapterFingerprint: contract.adapterFingerprint,
    probeSummary,
    base,
    snapshotDir,
    nowMs
  });
  return {
    ok: true,
    verified: true,
    poolId,
    modelId,
    familyId,
    qualifiedModel: contract.qualifiedModel,
    adapterFingerprint: contract.adapterFingerprint,
    probeSummary,
    snapshotFile: saved.snapshotFile
  };
}

module.exports = {
  SNAPSHOT_FILE_RE,
  defaultRegistryPath,
  defaultSnapshotDir,
  listRegistrySnapshots,
  applyFactProposal,
  checkDryRun,
  verifyModelLive,
  rollbackModelRegistry
};
