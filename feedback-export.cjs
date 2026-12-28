'use strict';
// Local-only usage reports. The default export has a separate minimal schema.
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { readJournalReadOnly, home, trimmedMedian7, QUALITY_SIGNAL_SOURCES } = require('./ledger.cjs');
const { version: ROUTELAB_VERSION } = require('./package.json');

const SCHEMA_VERSION = 'feedback-report-v1';
const SUMMARY_VERSION = 'feedback-summary-v1';
const ENUMERATION_POLICY = 'builtin_allowlist_v1';
const K_MIN = 3;
const LOW_SAMPLE_THRESHOLD = 5;
const DAY_MS = 86400000;
const PUBLIC_ISSUES_URL = 'https://github.com/haikechuan/RouteLab/issues';
const JSON_FILENAME = 'routelab-feedback-report-v1.json';
const MD_FILENAME = 'routelab-feedback-report-v1.md';

const BUILTIN_POOLS = Object.freeze(['codex', 'agy', 'agyPartner', 'dsh', 'mcode', 'qoder', 'opencode', 'ds']);
const BUILTIN_POOL_SET = new Set(BUILTIN_POOLS);
const BUILTIN_ADAPTERS = Object.freeze(['codex', 'agy', 'dsh', 'mcode', 'qoder', 'opencode', 'ds']);
const BUILTIN_ADAPTER_SET = new Set(BUILTIN_ADAPTERS);
const BUILTIN_FAMILIES = Object.freeze([
  // active (13)
  'gemini-4-carbon', 'gemini-4-neon', 'gemini-helium',
  'claude-opus-5-5', 'claude-sonnet-5-5',
  'gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna',
  'deepseek-v4-pro', 'deepseek-flash',
  'MiniMax-M4', 'MiniMax-M3.1-Flash',
  // legacy (9)
  'gemini-4-hydrogen',
  'gpt-6.2-astra', 'gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-sol', 'gpt-5.6-luna',
  'MiniMax-M3', 'MiniMax-M2.7', 'MiniMax-M2.7-highspeed'
]);
const BUILTIN_FAMILY_SET = new Set(BUILTIN_FAMILIES);
const ALLOWED_ROLES = Object.freeze(['proposal', 'review', 'implementation', 'acceptance', 'general']);
const ALLOWED_ROLE_SET = new Set(ALLOWED_ROLES);
const ALLOWED_DIFFICULTIES = Object.freeze(['low', 'medium', 'high']);
const ALLOWED_DIFFICULTY_SET = new Set(ALLOWED_DIFFICULTIES);
const ALLOWED_EFFORT_5D = Object.freeze(['off', 'low', 'medium', 'high', 'xhigh']);
const ALLOWED_EFFORT_5D_SET = new Set(ALLOWED_EFFORT_5D);
const ALLOWED_WINDOWS = Object.freeze(['all', '30d', '7d']);
const ALLOWED_FORMATS = Object.freeze(['both', 'json', 'md']);
const DEFAULT_BASELINES = Object.freeze(['gemini-4-carbon', 'gpt-6.3-astra']);
const QUALITY_SIGNAL_SET = new Set(QUALITY_SIGNAL_SOURCES);
const OFFICIAL_SOURCES = new Set(['official_receipt', 'verified_bill']);
const LEDGER_EVENT_FILE_RE = /^\d{9}\.(json|ok)$/;

const OPTIN_SCHEMA_VERSION = 'feedback-optin-counters-v1';
const OPTIN_FILENAME = 'feedback-optin-counters.json';
const OPTIN_MAX_BYTES = 262144;
const ALLOWED_PLAN_ROLES = Object.freeze(['frontend', 'backend', 'coding', 'architecture', 'review', 'testing', 'docs']);
const ALLOWED_PLAN_ROLE_SET = new Set(ALLOWED_PLAN_ROLES);
const ALLOWED_PLAN_LEVELS = Object.freeze(['easy', 'normal', 'hard']);
const ALLOWED_PLAN_LEVEL_SET = new Set(ALLOWED_PLAN_LEVELS);
const ALLOWED_PLAN_POOLS = Object.freeze([...BUILTIN_POOLS, 'stop']);
const ALLOWED_PLAN_POOL_SET = new Set(ALLOWED_PLAN_POOLS);
const LEVEL_KEY_MAP = Object.freeze({
  0: 'easy', 1: 'normal', 2: 'hard',
  easy: 'easy', normal: 'normal', hard: 'hard',
  '简单': 'easy', '常规': 'normal', '复杂': 'hard'
});
const OPTIN_OPS = Object.freeze(['status', 'on', 'off', 'reset']);
const UTC_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const OPTIN_DAY_KEYS = new Set(['planRequests', 'plannedTasks', 'pausedTasks', 'reviewTasks', 'byPool', 'byRoleLevel']);
const OPTIN_ROOT_KEYS = new Set(['schemaVersion', 'enabled', 'updatedDateUtc', 'totalPlanRequests', 'totalPlannedTasks', 'byDay']);

function hasForbiddenKeyDeep(val) {
  if (!val || typeof val !== 'object') return false;
  if (Array.isArray(val)) return val.some(hasForbiddenKeyDeep);
  for (const k of Object.keys(val)) {
    if (FORBIDDEN_KEYS.has(k.toLowerCase())) return true;
    if (hasForbiddenKeyDeep(val[k])) return true;
  }
  return false;
}

function defaultOptInFile(homeDir = home()) {
  return path.join(path.resolve(homeDir), OPTIN_FILENAME);
}

function resolveOptInFileForLedger(ledgerDir, explicitOptInFile) {
  if (explicitOptInFile !== undefined) return explicitOptInFile;
  if (typeof ledgerDir !== 'string' || !ledgerDir.trim()) return null;
  const resolved = path.resolve(ledgerDir);
  return path.basename(resolved) === 'ledger' ? path.join(path.dirname(resolved), OPTIN_FILENAME) : null;
}

function emptyOptInData(enabled = false, updatedDateUtc = null) {
  return {
    schemaVersion: OPTIN_SCHEMA_VERSION,
    enabled: Boolean(enabled),
    updatedDateUtc,
    totalPlanRequests: 0,
    totalPlannedTasks: 0,
    byDay: {}
  };
}

function isNonNegSafeInt(n) {
  return Number.isSafeInteger(n) && n >= 0 && n <= 1e9;
}

function validateOptInData(obj) {
  const corrupt = msg => { throw codedError('纯规划模式计数器文件异常: ' + msg, 'OPTIN_COUNTERS_CORRUPT'); };
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) || hasForbiddenKeyDeep(obj)) corrupt('invalid root');
  if (Object.keys(obj).length !== OPTIN_ROOT_KEYS.size || !Object.keys(obj).every(k => OPTIN_ROOT_KEYS.has(k))) corrupt('root keys');
  if (obj.schemaVersion !== OPTIN_SCHEMA_VERSION) corrupt('schemaVersion');
  if (typeof obj.enabled !== 'boolean') corrupt('enabled');
  if (obj.updatedDateUtc !== null && (typeof obj.updatedDateUtc !== 'string' || !UTC_DATE_RE.test(obj.updatedDateUtc))) corrupt('updatedDateUtc');
  if (!isNonNegSafeInt(obj.totalPlanRequests) || !isNonNegSafeInt(obj.totalPlannedTasks)) corrupt('totals');
  if (!obj.byDay || typeof obj.byDay !== 'object' || Array.isArray(obj.byDay)) corrupt('byDay');
  for (const [day, entry] of Object.entries(obj.byDay)) {
    if (!UTC_DATE_RE.test(day)) corrupt('day key');
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) corrupt('day entry');
    if (Object.keys(entry).length !== OPTIN_DAY_KEYS.size || !Object.keys(entry).every(k => OPTIN_DAY_KEYS.has(k))) corrupt('day keys');
    if (!isNonNegSafeInt(entry.planRequests) || !isNonNegSafeInt(entry.plannedTasks) ||
        !isNonNegSafeInt(entry.pausedTasks) || !isNonNegSafeInt(entry.reviewTasks)) corrupt('day ints');
    if (!entry.byPool || typeof entry.byPool !== 'object' || Array.isArray(entry.byPool)) corrupt('byPool');
    for (const [pk, pv] of Object.entries(entry.byPool)) {
      if ((pk !== 'other' && !ALLOWED_PLAN_POOL_SET.has(pk)) || !isNonNegSafeInt(pv)) corrupt('byPool item');
    }
    if (!entry.byRoleLevel || typeof entry.byRoleLevel !== 'object' || Array.isArray(entry.byRoleLevel)) corrupt('byRoleLevel');
    for (const [rk, rv] of Object.entries(entry.byRoleLevel)) {
      const parts = rk.split('|');
      if (parts.length !== 2 || (parts[0] !== 'other' && !ALLOWED_PLAN_ROLE_SET.has(parts[0])) ||
          (parts[1] !== 'other' && !ALLOWED_PLAN_LEVEL_SET.has(parts[1])) || !isNonNegSafeInt(rv)) corrupt('byRoleLevel item');
    }
  }
  return obj;
}

function readOptInCounters(filePath = defaultOptInFile()) {
  if (!filePath) return { exists: false, data: null };
  const resolved = path.resolve(filePath);
  assertNoSymlinkAlongChain(resolved);
  const st = fs.lstatSync(resolved, { throwIfNoEntry: false });
  if (!st) return { exists: false, data: null };
  if (!st.isFile() || st.isSymbolicLink() || st.size > OPTIN_MAX_BYTES) {
    throw codedError('纯规划模式计数器文件无效或过大。', 'OPTIN_COUNTERS_CORRUPT');
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  } catch {
    throw codedError('纯规划模式计数器 JSON 解析失败。', 'OPTIN_COUNTERS_CORRUPT');
  }
  return { exists: true, data: validateOptInData(parsed) };
}

function writeOptInCounters(filePath, data) {
  const validated = validateOptInData(data);
  const resolved = path.resolve(filePath);
  assertNoSymlinkAlongChain(resolved);
  const dir = path.dirname(resolved);
  assertOutsideGit(dir);
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const tmp = path.join(dir, '.tmp-optin-' + randomUUID());
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, serializeCanonicalJson(validated), 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    assertNoSymlinkAlongChain(resolved);
    assertOutsideGit(dir);
    fs.renameSync(tmp, resolved);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

function optInSummaryOf(exists, data) {
  return {
    ok: true,
    exists,
    enabled: Boolean(data?.enabled),
    totalPlanRequests: data?.totalPlanRequests ?? 0,
    totalPlannedTasks: data?.totalPlannedTasks ?? 0,
    updatedDateUtc: data?.updatedDateUtc ?? null
  };
}

function managePlanOnlyOptIn({ op = 'status', filePath = defaultOptInFile(), nowMs = Date.now() } = {}) {
  if (!OPTIN_OPS.includes(op)) {
    throw codedError('无效纯规划模式统计操作。可选值: ' + OPTIN_OPS.join(', '), 'INVALID_OPTIN_OP');
  }
  const current = readOptInCounters(filePath);
  if (op === 'status') {
    return optInSummaryOf(current.exists, current.data);
  }
  const today = utcDateOf(nowMs);
  if (op === 'on') {
    const next = current.exists ? { ...current.data, enabled: true, updatedDateUtc: today } : emptyOptInData(true, today);
    writeOptInCounters(filePath, next);
    return optInSummaryOf(true, next);
  }
  if (op === 'off') {
    if (!current.exists) return optInSummaryOf(false, null);
    const next = { ...current.data, enabled: false, updatedDateUtc: today };
    writeOptInCounters(filePath, next);
    return optInSummaryOf(true, next);
  }
  // reset
  if (!current.exists) return optInSummaryOf(false, null);
  const next = emptyOptInData(current.data.enabled, today);
  writeOptInCounters(filePath, next);
  return optInSummaryOf(true, next);
}

function normalizePlanPool(pool) {
  return typeof pool === 'string' && ALLOWED_PLAN_POOL_SET.has(pool) ? pool : 'other';
}

function normalizePlanRole(role) {
  return typeof role === 'string' && ALLOWED_PLAN_ROLE_SET.has(role) ? role : 'other';
}

function normalizePlanLevel(level) {
  return Object.hasOwn(LEVEL_KEY_MAP, level) ? LEVEL_KEY_MAP[level] : 'other';
}

function recordPlanOnlyStats(planSummary, { filePath = defaultOptInFile(), nowMs = Date.now() } = {}) {
  if (process.env.ROUTELAB_IN_WORKER || !filePath || !fs.existsSync(filePath)) {
    return { recorded: false, reason: 'disabled' };
  }
  const current = readOptInCounters(filePath);
  if (!current.exists || current.data.enabled !== true) {
    return { recorded: false, reason: 'disabled' };
  }
  const items = Array.isArray(planSummary?.items) ? planSummary.items : [];
  const today = utcDateOf(nowMs);
  const next = JSON.parse(JSON.stringify(current.data));
  const day = next.byDay[today] || {
    planRequests: 0,
    plannedTasks: 0,
    pausedTasks: 0,
    reviewTasks: 0,
    byPool: {},
    byRoleLevel: {}
  };
  day.planRequests += 1;
  day.plannedTasks += items.length;
  day.pausedTasks += isNonNegSafeInt(planSummary?.paused) ? planSummary.paused : 0;
  day.reviewTasks += isNonNegSafeInt(planSummary?.review) ? planSummary.review : 0;
  for (const item of items) {
    const pool = normalizePlanPool(item?.poolId ?? item?.routing?.pool ?? (item?.paused ? 'stop' : 'other'));
    const role = normalizePlanRole(item?.roleId);
    const level = normalizePlanLevel(item?.levelKey);
    day.byPool[pool] = (day.byPool[pool] || 0) + 1;
    const rlKey = role + '|' + level;
    day.byRoleLevel[rlKey] = (day.byRoleLevel[rlKey] || 0) + 1;
  }
  next.byDay[today] = day;
  next.totalPlanRequests += 1;
  next.totalPlannedTasks += items.length;
  next.updatedDateUtc = today;
  writeOptInCounters(filePath, next);
  return { recorded: true };
}

function buildPlanOnlyOptInSection(optInState, cutoffMs, lastDay) {
  if (!optInState || !optInState.exists || !optInState.data) {
    return {
      suppressed: 0,
      section: {
        status: 'disabled',
        enabled: false,
        planRequests: null,
        plannedTasks: null,
        pausedTasks: null,
        reviewTasks: null,
        byPool: { suppressedForSmallSample: false, suppressedBucketCount: 0, rows: [] },
        byRoleLevel: { suppressedForSmallSample: false, suppressedBucketCount: 0, rows: [] },
        note: 'Default OFF; opt in explicitly via --feedback-plan-stats on or workbench toggle.'
      }
    };
  }
  const { enabled, byDay } = optInState.data;
  const cutoffDate = cutoffMs !== null ? utcDateOf(cutoffMs) : null;
  let inWindowDays = 0, planRequests = 0, plannedTasks = 0, pausedTasks = 0, reviewTasks = 0;
  const poolTotals = new Map();
  const rlTotals = new Map();
  for (const [day, entry] of Object.entries(byDay)) {
    if (day > lastDay || (cutoffDate !== null && day < cutoffDate)) continue;
    inWindowDays++;
    planRequests += entry.planRequests;
    plannedTasks += entry.plannedTasks;
    pausedTasks += entry.pausedTasks;
    reviewTasks += entry.reviewTasks;
    for (const [pool, cnt] of Object.entries(entry.byPool)) {
      poolTotals.set(pool, (poolTotals.get(pool) || 0) + cnt);
    }
    for (const [rlKey, cnt] of Object.entries(entry.byRoleLevel)) {
      rlTotals.set(rlKey, (rlTotals.get(rlKey) || 0) + cnt);
    }
  }
  if (!enabled && inWindowDays === 0) {
    return {
      suppressed: 0,
      section: {
        status: 'disabled',
        enabled: false,
        planRequests: null,
        plannedTasks: null,
        pausedTasks: null,
        reviewTasks: null,
        byPool: { suppressedForSmallSample: false, suppressedBucketCount: 0, rows: [] },
        byRoleLevel: { suppressedForSmallSample: false, suppressedBucketCount: 0, rows: [] },
        note: 'Plan-only aggregate counters are disabled with no records in selected window.'
      }
    };
  }
  const byPool = applyKAnonymity(
    [...poolTotals.entries()].map(([pool, tasks]) => ({ pool, tasks })),
    ['pool'],
    ['tasks'],
    K_MIN,
    'tasks'
  );
  const byRoleLevel = applyKAnonymity(
    [...rlTotals.entries()].map(([rlKey, tasks]) => {
      const [role, level] = rlKey.split('|');
      return { role, level, tasks };
    }),
    ['role', 'level'],
    ['tasks'],
    K_MIN,
    'tasks'
  );
  return {
    suppressed: byPool.suppressedBucketCount + byRoleLevel.suppressedBucketCount,
    section: {
      status: enabled ? 'enabled' : 'disabled_with_history',
      enabled,
      planRequests,
      plannedTasks,
      pausedTasks,
      reviewTasks,
      byPool,
      byRoleLevel,
      note: 'Opt-in aggregate counters stored outside ledger hash chain; contains zero task prose or identifiers.'
    }
  };
}

function codedError(message, code, exitCode = 1) {
  const err = new Error(message);
  err.code = code;
  err.exitCode = exitCode;
  return err;
}

function cmpCodePoint(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function round4(n) {
  const v = Math.round(n * 10000) / 10000;
  return Object.is(v, -0) ? 0 : v;
}

function round6(n) {
  const v = Math.round(n * 1000000) / 1000000;
  return Object.is(v, -0) ? 0 : v;
}

function canonicalizeJson(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw codedError('反馈报告含非有限数值。', 'FEEDBACK_SCHEMA_VIOLATION');
    return Object.is(value, -0) ? 0 : value;
  }
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value).sort(cmpCodePoint)) {
      out[k] = canonicalizeJson(value[k]);
    }
    return out;
  }
  throw codedError('反馈报告含非法数据类型。', 'FEEDBACK_SCHEMA_VIOLATION');
}

function serializeCanonicalJson(report) {
  return JSON.stringify(canonicalizeJson(report), null, 2) + '\n';
}

function loadBundledPricingCatalog() {
  const regPath = path.join(__dirname, 'model-registry.json');
  const raw = JSON.parse(fs.readFileSync(regPath, 'utf8'));
  const families = raw?.families || {};
  const catalog = {};
  const frontierBaselines = [];
  for (const fid of [...BUILTIN_FAMILIES].sort(cmpCodePoint)) {
    const entry = Object.hasOwn(families, fid) ? families[fid] : null;
    if (!entry || !entry.costPer1M ||
        typeof entry.costPer1M.input !== 'number' || !Number.isFinite(entry.costPer1M.input) ||
        typeof entry.costPer1M.output !== 'number' || !Number.isFinite(entry.costPer1M.output)) {
      throw codedError('内置定价目录缺失模型族: ' + fid, 'PRICING_CATALOG_INVALID');
    }
    catalog[fid] = { input: entry.costPer1M.input, output: entry.costPer1M.output };
    if (entry.status === 'active' && entry.slot === 'frontier') frontierBaselines.push(fid);
  }
  if (BUILTIN_FAMILIES.length !== 22) {
    throw codedError('内置模型族白名单数量异常。', 'PRICING_CATALOG_INVALID');
  }
  const pricingCatalogSha256 = createHash('sha256')
    .update(JSON.stringify(canonicalizeJson(catalog)))
    .digest('hex');
  return {
    catalog,
    pricingCatalogSha256,
    allowedFrontierBaselines: Object.freeze(frontierBaselines)
  };
}

const BUNDLED_PRICING = loadBundledPricingCatalog();

function normalizePool(pool) {
  return typeof pool === 'string' && BUILTIN_POOL_SET.has(pool) ? pool : 'other';
}

function normalizeAdapter(adapterId) {
  return typeof adapterId === 'string' && BUILTIN_ADAPTER_SET.has(adapterId) ? adapterId : 'other';
}

function normalizeFamilyAllowlist(familyId, model, pool) {
  const raw = familyId !== undefined && familyId !== null && familyId !== ''
    ? familyId
    : (model !== undefined && model !== null && model !== '' ? model : null);
  if (raw === null) return 'missing';
  if (typeof raw !== 'string') return 'other';
  const trimmed = raw.trim();
  if (!trimmed) return 'missing';
  const stripped = (pool === 'agy' || pool === 'agyPartner' || (!pool && /^(gemini|claude)[-.]/i.test(trimmed)))
    ? trimmed.replace(/-(low|medium|high|xhigh)$/i, '')
    : trimmed;
  return BUILTIN_FAMILY_SET.has(stripped) ? stripped : 'other';
}

function normalizeRole(role) {
  return typeof role === 'string' && ALLOWED_ROLE_SET.has(role) ? role : 'missing';
}

function normalizeDifficulty(diff) {
  return typeof diff === 'string' && ALLOWED_DIFFICULTY_SET.has(diff) ? diff : 'missing';
}

function normalizeEffort5D(effort) {
  return typeof effort === 'string' && ALLOWED_EFFORT_5D_SET.has(effort) ? effort : 'missing';
}

function parseCallIdentity(id) {
  if (typeof id !== 'string') return null;
  const parts = id.split(':');
  if (parts.length !== 3) return null;
  const attempt = Number(parts[2]);
  if (!Number.isInteger(attempt) || attempt < 1) return null;
  return { taskKey: parts[0] + ':' + parts[1], attempt };
}

function utcDateOf(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function normalizePlatform(p = process.platform) {
  return ['win32', 'darwin', 'linux'].includes(p) ? p : 'other';
}

function parseNodeMajor(v = process.versions.node) {
  const major = Number(String(v || '').split('.')[0]);
  return Number.isInteger(major) && major >= 0 ? major : 0;
}

function resolveBaselines(baselineModel) {
  if (baselineModel === undefined || baselineModel === null || baselineModel === '') {
    return [...DEFAULT_BASELINES];
  }
  if (!BUNDLED_PRICING.allowedFrontierBaselines.includes(baselineModel)) {
    throw codedError(
      '无效旗舰对照基准模型。可选值: ' + BUNDLED_PRICING.allowedFrontierBaselines.join(', '),
      'INVALID_BASELINE_MODEL'
    );
  }
  return [baselineModel];
}

function applyKAnonymity(rows, keyFields, sumFields, kMin = K_MIN, countField = 'calls') {
  if (!rows.length) {
    return { suppressedForSmallSample: false, suppressedBucketCount: 0, rows: [] };
  }
  const totalCount = rows.reduce((acc, r) => acc + r[countField], 0);
  if (totalCount < kMin) {
    return { suppressedForSmallSample: true, suppressedBucketCount: rows.length, rows: [] };
  }
  const rowKey = r => keyFields.map(k => r[k]).join('|');
  const small = rows.filter(r => r[countField] < kMin).sort((a, b) => a[countField] - b[countField] || cmpCodePoint(rowKey(a), rowKey(b)));
  const kept = rows.filter(r => r[countField] >= kMin).sort((a, b) => a[countField] - b[countField] || cmpCodePoint(rowKey(a), rowKey(b)));
  if (!small.length) {
    const ordered = kept.sort((a, b) => b[countField] - a[countField] || cmpCodePoint(rowKey(a), rowKey(b)));
    return { suppressedForSmallSample: false, suppressedBucketCount: 0, rows: ordered };
  }
  const merged = [...small];
  let mergedCount = merged.reduce((acc, r) => acc + r[countField], 0);
  while ((mergedCount < kMin || merged.length < 2) && kept.length > 0) {
    const next = kept.shift();
    merged.push(next);
    mergedCount += next[countField];
  }
  if (mergedCount < kMin || kept.length === 0) {
    return { suppressedForSmallSample: true, suppressedBucketCount: rows.length, rows: [] };
  }
  const otherRow = {};
  for (const k of keyFields) otherRow[k] = 'other_low_freq';
  for (const f of sumFields) otherRow[f] = merged.reduce((acc, r) => acc + r[f], 0);
  const orderedKept = kept.sort((a, b) => b[countField] - a[countField] || cmpCodePoint(rowKey(a), rowKey(b)));
  return {
    suppressedForSmallSample: false,
    suppressedBucketCount: merged.length,
    rows: [...orderedKept, otherRow]
  };
}

function priceAtCatalog(tokens, hasSplit, inTok, outTok, rateIn, rateOut) {
  const minRate = Math.min(rateIn, rateOut);
  const maxRate = Math.max(rateIn, rateOut);
  const assumed8020 = 0.8 * rateIn + 0.2 * rateOut;
  if (hasSplit && inTok + outTok === tokens) {
    const exact = (inTok * rateIn + outTok * rateOut) / 1e6;
    return { point: exact, low: exact, high: exact, isPartial: false, isUnsplit: false };
  }
  if (hasSplit && inTok + outTok < tokens) {
    const rem = tokens - inTok - outTok;
    const known = (inTok * rateIn + outTok * rateOut) / 1e6;
    return {
      point: known + (rem * assumed8020) / 1e6,
      low: known + (rem * minRate) / 1e6,
      high: known + (rem * maxRate) / 1e6,
      isPartial: true,
      isUnsplit: false
    };
  }
  return {
    point: (tokens * assumed8020) / 1e6,
    low: (tokens * minRate) / 1e6,
    high: (tokens * maxRate) / 1e6,
    isPartial: false,
    isUnsplit: true,
    allInput: (tokens * rateIn) / 1e6,
    allOutput: (tokens * rateOut) / 1e6
  };
}

function buildQualitySummary(records, qualityById) {
  const totalConfirmedCalls = records.length;
  let qualityObservedCalls = 0;
  let passedCalls = 0;
  for (const r of records) {
    const ev = qualityById.get(r.id);
    if (!ev) continue;
    qualityObservedCalls++;
    if (ev.passed) passedCalls++;
  }
  const qualityMissingCalls = totalConfirmedCalls - qualityObservedCalls;
  return {
    totalConfirmedCalls,
    qualityObservedCalls,
    qualityMissingCalls,
    feedbackCoverageRate: totalConfirmedCalls > 0 ? round4(qualityObservedCalls / totalConfirmedCalls) : null,
    observedQualityPassRate: qualityObservedCalls > 0 ? round4(passedCalls / qualityObservedCalls) : null
  };
}

function buildFeedbackReport({
  ledgerDir = path.join(home(), 'ledger'),
  optInFile,
  window: windowMode = 'all',
  baselineModel = null,
  nowMs = Date.now(),
  platform = process.platform,
  nodeVersion = process.versions.node
} = {}) {
  if (!ALLOWED_WINDOWS.includes(windowMode)) {
    throw codedError('无效时间窗口参数。可选值: ' + ALLOWED_WINDOWS.join(', '), 'INVALID_WINDOW');
  }
  const baselines = resolveBaselines(baselineModel);
  let journal;
  try {
    journal = readJournalReadOnly(ledgerDir);
  } catch (err) {
    if (err?.code === 'LEDGER_CORRUPT') {
      throw codedError('账本损坏或哈希链核验失败，已中止导出。请先运行 node recovery.cjs 核对。', 'LEDGER_CORRUPT', 1);
    }
    throw err;
  }
  if (!journal.exists) {
    throw codedError('未找到本地账本目录，已中止导出（不会自动创建空目录）。', 'LEDGER_MISSING', 2);
  }

  const now = new Date(nowMs);
  const generatedDateUtc = now.toISOString().slice(0, 10);
  const todayUtcStartMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  // Inclusive UTC calendar dates, ending today. Bound every event independently.
  const days = windowMode === '7d' ? 7 : windowMode === '30d' ? 30 : null;
  const cutoffMs = days ? todayUtcStartMs - (days - 1) * DAY_MS : null;
  const inWindow = ts => Number.isFinite(ts) && ts < todayUtcStartMs + DAY_MS &&
    (cutoffMs === null || ts >= cutoffMs);

  const { records, qualityEvents, quotaSamples, reworkCompressions = [] } = journal.state;
  const includedIds = new Set();
  const includedRecords = [];
  const activeDates = new Set();

  for (const r of records.values()) {
    const eventTs = r.state === 'confirmed' ? (r.settledAt ?? r.at) : r.at;
    if (!inWindow(eventTs)) continue;
    includedIds.add(r.id);
    includedRecords.push(r);
    activeDates.add(utcDateOf(eventTs));
  }

  const includedQuality = [];
  for (const ev of qualityEvents) {
    const keep = inWindow(ev.at) && (!records.has(ev.id) || includedIds.has(ev.id));
    if (!keep) continue;
    includedQuality.push(ev);
    activeDates.add(utcDateOf(ev.at));
  }

  const includedQuota = [];
  for (const sp of quotaSamples) {
    const keep = inWindow(sp.at) && (!records.has(sp.id) || includedIds.has(sp.id));
    if (!keep) continue;
    includedQuota.push(sp);
    activeDates.add(utcDateOf(sp.at));
  }

  const includedRework = [];
  for (const rc of reworkCompressions) {
    const keep = inWindow(rc.at) && (!records.has(rc.id) || includedIds.has(rc.id));
    if (!keep) continue;
    includedRework.push(rc);
    activeDates.add(utcDateOf(rc.at));
  }

  const sortedDates = [...activeDates].sort(cmpCodePoint);
  const dateFromUtc = sortedDates.length ? sortedDates[0] : null;
  const dateToUtc = sortedDates.length ? sortedDates[sortedDates.length - 1] : null;
  const activeDays = sortedDates.length;

  // Column A: Actual usage + split coverage
  let officialReceiptCalls = 0, officialReceiptTokens = 0;
  let verifiedBillCalls = 0, verifiedBillTokens = 0;
  let confirmedManualEstimatedCalls = 0, confirmedManualEstimatedTokens = 0;
  let unknownCalls = 0, unknownHeldTokens = 0;
  let notSubmittedCalls = 0;
  let unsettledCalls = 0, unsettledHeldTokens = 0;
  let confirmedWithSplit = 0, unsplitTokens = 0, unattributedTokens = 0;
  let dsConfirmedCount = 0, dsApiCentsSum = 0;

  // Column C: Counterfactual simulation accumulators
  let pricedCalls = 0, unpricedConfirmedCalls = 0, unpricedConfirmedTokens = 0;
  let assumedSplitAppliedCalls = 0;
  let assumedSplit8020 = 0, assumedAllInput = 0, assumedAllOutput = 0;
  let actualPoint = 0, actualLow = 0, actualHigh = 0;
  const baselineAcc = new Map(baselines.map(fid => [fid, { point: 0, low: 0, high: 0 }]));

  // Distributions & retry tracking
  const poolFamilyMap = new Map();
  const roleDiffEffortMap = new Map();
  const taskMaxAttempt = new Map();
  const confirmedRecords = [];
  const firstAttemptConfirmed = [];

  for (const r of includedRecords) {
    const pool = normalizePool(r.pool);
    const _adapter = normalizeAdapter(r.adapterId ?? r.pool);
    void _adapter; // validated via allowlist; never emit raw adapterId
    const familyId = normalizeFamilyAllowlist(r.familyId, r.model, r.pool);
    const role = normalizeRole(r.role);
    const difficulty = normalizeDifficulty(r.difficulty);
    const effortBucket5D = normalizeEffort5D(r.reasoningEffort);
    const callInfo = parseCallIdentity(r.id);

    if (r.state !== 'not_submitted' && callInfo) {
      const prev = taskMaxAttempt.get(callInfo.taskKey) || 0;
      if (callInfo.attempt > prev) taskMaxAttempt.set(callInfo.taskKey, callInfo.attempt);
    }

    if (r.state === 'not_submitted') {
      notSubmittedCalls++;
      continue;
    }
    if (r.state === 'unknown') {
      unknownCalls++;
      unknownHeldTokens += r.tokens;
      continue;
    }
    if (r.state !== 'confirmed') {
      unsettledCalls++;
      unsettledHeldTokens += r.tokens;
      continue;
    }

    confirmedRecords.push(r);
    if (callInfo && callInfo.attempt === 1) firstAttemptConfirmed.push(r);

    const hasSplit = Number.isSafeInteger(r.inputTokens) && Number.isSafeInteger(r.outputTokens);
    if (hasSplit) {
      confirmedWithSplit++;
      const rem = r.tokens - r.inputTokens - r.outputTokens;
      if (rem > 0) unattributedTokens += rem;
    } else {
      unsplitTokens += r.tokens;
    }

    if (pool === 'ds') {
      dsConfirmedCount++;
      dsApiCentsSum += r.apiCents || 0;
    }

    const isOfficial = OFFICIAL_SOURCES.has(r.usageSource);
    if (r.usageSource === 'official_receipt') {
      officialReceiptCalls++;
      officialReceiptTokens += r.tokens;
    } else if (r.usageSource === 'verified_bill') {
      verifiedBillCalls++;
      verifiedBillTokens += r.tokens;
    } else {
      confirmedManualEstimatedCalls++;
      confirmedManualEstimatedTokens += r.tokens;
    }

    const pfKey = pool + '|' + familyId;
    let pfRow = poolFamilyMap.get(pfKey);
    if (!pfRow) {
      pfRow = { pool, familyId, calls: 0, confirmedTokens: 0, officialTokens: 0, manualEstimatedTokens: 0 };
      poolFamilyMap.set(pfKey, pfRow);
    }
    pfRow.calls++;
    pfRow.confirmedTokens += r.tokens;
    if (isOfficial) pfRow.officialTokens += r.tokens;
    else pfRow.manualEstimatedTokens += r.tokens;

    const rdeKey = role + '|' + difficulty + '|' + effortBucket5D;
    let rdeRow = roleDiffEffortMap.get(rdeKey);
    if (!rdeRow) {
      rdeRow = { role, difficulty, effortBucket5D, calls: 0, confirmedTokens: 0 };
      roleDiffEffortMap.set(rdeKey, rdeRow);
    }
    rdeRow.calls++;
    rdeRow.confirmedTokens += r.tokens;

    // Counterfactual pricing strictly on official/verified confirmed calls
    if (isOfficial) {
      const rate = Object.hasOwn(BUNDLED_PRICING.catalog, familyId) ? BUNDLED_PRICING.catalog[familyId] : null;
      if (!rate) {
        unpricedConfirmedCalls++;
        unpricedConfirmedTokens += r.tokens;
      } else {
        pricedCalls++;
        const priced = priceAtCatalog(r.tokens, hasSplit, r.inputTokens, r.outputTokens, rate.input, rate.output);
        actualPoint += priced.point;
        actualLow += priced.low;
        actualHigh += priced.high;
        if (priced.isUnsplit) {
          assumedSplitAppliedCalls++;
          assumedSplit8020 += priced.point;
          assumedAllInput += priced.allInput;
          assumedAllOutput += priced.allOutput;
        }
        for (const bId of baselines) {
          const bRate = BUNDLED_PRICING.catalog[bId];
          const bPriced = priceAtCatalog(r.tokens, hasSplit, r.inputTokens, r.outputTokens, bRate.input, bRate.output);
          const acc = baselineAcc.get(bId);
          acc.point += bPriced.point;
          acc.low += bPriced.low;
          acc.high += bPriced.high;
        }
      }
    }
  }

  const confirmedOfficialCalls = officialReceiptCalls + verifiedBillCalls;
  const confirmedOfficialTokens = officialReceiptTokens + verifiedBillTokens;
  const totalConfirmedCalls = confirmedRecords.length;

  // Quality feedback & adapter fault separation
  let adapterFaultCalls = 0;
  const modelQualityById = new Map();
  for (const ev of includedQuality) {
    if (!QUALITY_SIGNAL_SET.has(ev.signalSource)) continue;
    if (ev.faultKind === 'adapter_fault') {
      adapterFaultCalls++;
      continue;
    }
    modelQualityById.set(ev.id, ev);
  }
  const allConfirmedQuality = buildQualitySummary(confirmedRecords, modelQualityById);
  const firstAttemptQuality = buildQualitySummary(firstAttemptConfirmed, modelQualityById);

  let retriedTasks = 0;
  for (const maxAttempt of taskMaxAttempt.values()) {
    if (maxAttempt >= 2) retriedTasks++;
  }
  const mechanicalRetryRate = taskMaxAttempt.size > 0
    ? round4(retriedTasks / taskMaxAttempt.size)
    : null;

  // Distributions with k-anonymity
  const byPoolFamily = applyKAnonymity(
    [...poolFamilyMap.values()],
    ['pool', 'familyId'],
    ['calls', 'confirmedTokens', 'officialTokens', 'manualEstimatedTokens'],
    K_MIN
  );
  const byRoleDifficultyEffort5D = applyKAnonymity(
    [...roleDiffEffortMap.values()],
    ['role', 'difficulty', 'effortBucket5D'],
    ['calls', 'confirmedTokens'],
    K_MIN
  );

  // Quota burn medians (isolated only, >= K_MIN)
  const quotaBuckets = new Map();
  for (const sp of includedQuota) {
    if (sp.isolatedCalls !== 1 || sp.crossedReset !== false) continue;
    const pool = normalizePool(sp.pool);
    const familyId = normalizeFamilyAllowlist(sp.familyId, null, sp.pool);
    const key = pool + '|' + familyId;
    let b = quotaBuckets.get(key);
    if (!b) {
      b = { pool, familyId, s5: [], s7: [] };
      quotaBuckets.set(key, b);
    }
    if (typeof sp.pct5hPer10k === 'number' && Number.isFinite(sp.pct5hPer10k) && sp.pct5hPer10k >= 0) b.s5.push(sp.pct5hPer10k);
    if (typeof sp.pct7dPer10k === 'number' && Number.isFinite(sp.pct7dPer10k) && sp.pct7dPer10k >= 0) b.s7.push(sp.pct7dPer10k);
  }
  const quotaRows = [];
  let quotaSuppressed = 0;
  for (const b of quotaBuckets.values()) {
    // Each metric must have enough samples on its own, including after the 7-sample cap.
    const count5h = Math.min(7, b.s5.length);
    const count7d = Math.min(7, b.s7.length);
    const pct5hPer10k = count5h >= K_MIN ? trimmedMedian7(b.s5) : null;
    const pct7dPer10k = count7d >= K_MIN ? trimmedMedian7(b.s7) : null;
    if (pct5hPer10k === null && pct7dPer10k === null) {
      quotaSuppressed++;
      continue;
    }
    quotaRows.push({
      pool: b.pool, familyId: b.familyId,
      samples: Math.max(count5h, count7d),
      samples5h: pct5hPer10k === null ? null : count5h,
      samples7d: pct7dPer10k === null ? null : count7d,
      pct5hPer10k, pct7dPer10k
    });
  }
  quotaRows.sort((a, b) => b.samples - a.samples || cmpCodePoint(a.pool + '|' + a.familyId, b.pool + '|' + b.familyId));

  const baselineOutputs = baselines.map(fid => {
    const rate = BUNDLED_PRICING.catalog[fid];
    if (pricedCalls === 0) {
      return {
        familyId: fid,
        inputPer1M: rate.input,
        outputPer1M: rate.output,
        baselineUsd: null,
        savingsUsd: null,
        savingsPct: null,
        baselineBoundsUsd: { low: null, high: null }
      };
    }
    const acc = baselineAcc.get(fid);
    const baselineUsd = round6(acc.point);
    const actualUsd = round6(actualPoint);
    const savingsUsd = round6(acc.point - actualPoint);
    const savingsPct = acc.point > 0 ? round4(((acc.point - actualPoint) / acc.point) * 100) : null;
    void actualUsd;
    return {
      familyId: fid,
      inputPer1M: rate.input,
      outputPer1M: rate.output,
      baselineUsd,
      savingsUsd,
      savingsPct,
      baselineBoundsUsd: { low: round6(acc.low), high: round6(acc.high) }
    };
  });

  const resolvedOptInPath = resolveOptInFileForLedger(ledgerDir, optInFile);
  const optInState = resolvedOptInPath ? readOptInCounters(resolvedOptInPath) : { exists: false, data: null };
  const planOnlyBuilt = buildPlanOnlyOptInSection(optInState, cutoffMs, generatedDateUtc);
  const suppressedBucketCount = byPoolFamily.suppressedBucketCount + byRoleDifficultyEffort5D.suppressedBucketCount + quotaSuppressed + planOnlyBuilt.suppressed;

  let estimatedReworkSavings;
  if (!includedRework.length) {
    estimatedReworkSavings = {
      status: 'not_persisted',
      estimator: null,
      rounds: null,
      baselineTokens: null,
      incrementalTokens: null,
      savedBytes: null,
      estimatedSavedTokens: null,
      reductionRatio: null,
      note: 'No persisted rework compression events in selected window (legacy ledger or single-pass tasks).'
    };
  } else {
    let baselineTokens = 0, incrementalTokens = 0, savedBytes = 0, estimatedSavedTokens = 0;
    for (const rc of includedRework) {
      baselineTokens += rc.baselineTokens;
      incrementalTokens += rc.incrementalTokens;
      savedBytes += rc.savedBytes;
      estimatedSavedTokens += rc.estimatedSavedTokens;
    }
    estimatedReworkSavings = {
      status: 'persisted',
      estimator: 'utf8_bytes_div_3_payload_delta',
      rounds: includedRework.length,
      baselineTokens,
      incrementalTokens,
      savedBytes,
      estimatedSavedTokens,
      reductionRatio: baselineTokens > 0 ? round4(estimatedSavedTokens / baselineTokens) : 0,
      note: 'Heuristic UTF-8 bytes / 3 payload-delta estimate (not tokenizer-measured); strictly separated from actualUsage.'
    };
  }

  const report = canonicalizeJson({
    schemaVersion: SCHEMA_VERSION,
    routeLabVersion: ROUTELAB_VERSION,
    generatedDateUtc,
    window: {
      mode: windowMode,
      dateFromUtc,
      dateToUtc,
      activeDays
    },
    environment: {
      osPlatform: normalizePlatform(platform),
      nodeMajor: parseNodeMajor(nodeVersion)
    },
    privacy: {
      localOnly: true,
      enumerationPolicy: ENUMERATION_POLICY,
      kMin: K_MIN,
      lowSampleWarning: totalConfirmedCalls < LOW_SAMPLE_THRESHOLD,
      suppressedBucketCount,
      rawIdentifiersIncluded: false
    },
    schemaNotes: {
      effortFolding: 'effortBucket5D.xhigh may fold xhigh/max/ultra; effortBucket5D.low may fold minimal.',
      cacheAssumption: 'ledger confirmed events do not persist cachedTokens; counterfactual pricing uses cacheRead=0.',
      peakMultiplierApplied: false,
      mechanicalRetryCaveat: 'mechanicalRetryRate reflects attempt>=2 triggers only, not verified task quality.'
    },
    actualUsage: {
      totalReservedEvents: includedRecords.length,
      confirmedOfficialCalls,
      confirmedOfficialTokens,
      officialReceiptCalls,
      officialReceiptTokens,
      verifiedBillCalls,
      verifiedBillTokens,
      confirmedManualEstimatedCalls,
      confirmedManualEstimatedTokens,
      unknownCalls,
      unknownHeldTokens,
      notSubmittedCalls,
      unsettledCalls,
      unsettledHeldTokens,
      splitCoverageRate: totalConfirmedCalls > 0 ? round4(confirmedWithSplit / totalConfirmedCalls) : null,
      unsplitTokens,
      unattributedTokens,
      actualMeteredApiCents: dsConfirmedCount > 0 ? dsApiCentsSum : null
    },
    estimatedReworkSavings,
    counterfactualSimulation: {
      isCounterfactual: true,
      pricingCatalogSha256: BUNDLED_PRICING.pricingCatalogSha256,
      pricedCalls,
      unpricedConfirmedCalls,
      unpricedConfirmedTokens,
      assumedSplitAppliedCalls,
      assumedSplit80_20Usd: assumedSplitAppliedCalls > 0 ? round6(assumedSplit8020) : null,
      assumedSplitBoundsUsd: {
        allInputUsd: assumedSplitAppliedCalls > 0 ? round6(assumedAllInput) : null,
        allOutputUsd: assumedSplitAppliedCalls > 0 ? round6(assumedAllOutput) : null
      },
      actualAtListPriceUsd: pricedCalls > 0 ? round6(actualPoint) : null,
      sensitivityBoundsUsd: {
        low: pricedCalls > 0 ? round6(actualLow) : null,
        high: pricedCalls > 0 ? round6(actualHigh) : null
      },
      baselines: baselineOutputs
    },
    quality: {
      allConfirmed: allConfirmedQuality,
      firstAttempt: firstAttemptQuality,
      adapterFaultCalls,
      mechanicalRetryRate
    },
    distributions: {
      byPoolFamily,
      byRoleDifficultyEffort5D
    },
    quotaBurn: {
      status: quotaRows.length ? 'ok' : 'insufficient_or_suppressed',
      suppressedBucketCount: quotaSuppressed,
      rows: quotaRows
    },
    planOnlyOptIn: planOnlyBuilt.section,
    feedbackChannel: { publicIssuesUrl: PUBLIC_ISSUES_URL }
  });

  return report;
}

const fmtNum = v => v === null || v === undefined ? 'N/A' : String(v);
const fmtPct = v => v === null || v === undefined ? 'N/A' : (Math.round(v * 10000) / 100).toFixed(2) + '%';
const fmtUsd = v => v === null || v === undefined ? 'N/A' : '$' + v.toFixed(6);

function renderFeedbackMarkdown(report) {
  const lines = [];
  lines.push('# RouteLab 本机使用详报');
  lines.push('');
  lines.push('> 仅供本人核对。包含精确用量、日期、费用与环境信息，请勿上传到公开问题区。');
  lines.push('');
  lines.push('## 1. 数据说明');
  lines.push('原始任务和标识符不进入报告。小样本保护仅适用于分组数据，总览仍显示精确统计。');
  lines.push('');
  lines.push('## 2. 数据范围与覆盖率摘要');
  lines.push('| 项目 | 值 |');
  lines.push('| --- | --- |');
  lines.push('| RouteLab 版本 | `' + report.routeLabVersion + '` |');
  lines.push('| 导出日期（UTC） | `' + report.generatedDateUtc + '` |');
  lines.push('| 时间窗口 | `' + report.window.mode + '` |');
  lines.push('| 数据起止日（UTC） | ' + (report.window.dateFromUtc ? '`' + report.window.dateFromUtc + '` 至 `' + report.window.dateToUtc + '`' : '无数据') + ' |');
  lines.push('| 活跃天数 | ' + report.window.activeDays + ' |');
  lines.push('| 运行环境 | `' + report.environment.osPlatform + '` / Node `' + report.environment.nodeMajor + '` |');
  lines.push('| 枚举与分组阈值 | `' + report.privacy.enumerationPolicy + '` / `k_min = ' + report.privacy.kMin + '` / 已合并低频桶 ' + report.privacy.suppressedBucketCount + ' |');
  lines.push('| 小样本提醒 | ' + (report.privacy.lowSampleWarning ? '**是**（已确认调用少于 5 次，统计波动较大）' : '否') + ' |');
  lines.push('');
  lines.push('## 3. 三栏统计总览（严格分栏，禁止跨栏相加减）');
  lines.push('### 栏 A · 真实实耗（Actual Usage）');
  lines.push('| 指标 | 值 |');
  lines.push('| --- | --- |');
  lines.push('| 预留事件总数 | ' + report.actualUsage.totalReservedEvents + ' |');
  lines.push('| 官方/核验已确认调用（Token） | ' + report.actualUsage.confirmedOfficialCalls + '（' + report.actualUsage.confirmedOfficialTokens + '） |');
  lines.push('| 其中 `official_receipt` 调用（Token） | ' + report.actualUsage.officialReceiptCalls + '（' + report.actualUsage.officialReceiptTokens + '） |');
  lines.push('| 其中 `verified_bill` 调用（Token） | ' + report.actualUsage.verifiedBillCalls + '（' + report.actualUsage.verifiedBillTokens + '） |');
  lines.push('| 人工估算已确认调用（Token） | ' + report.actualUsage.confirmedManualEstimatedCalls + '（' + report.actualUsage.confirmedManualEstimatedTokens + '） |');
  lines.push('| `unknown` 待核对调用（挂起 Token） | ' + report.actualUsage.unknownCalls + '（' + report.actualUsage.unknownHeldTokens + '） |');
  lines.push('| `not_submitted` 未提交调用 | ' + report.actualUsage.notSubmittedCalls + ' |');
  lines.push('| 拆分覆盖率（input/output） | ' + fmtPct(report.actualUsage.splitCoverageRate) + ' |');
  lines.push('| 未拆分 Token / 未归因差额 Token | ' + report.actualUsage.unsplitTokens + ' / ' + report.actualUsage.unattributedTokens + ' |');
  lines.push('| 按量 API（`ds`）实付人民币分 | ' + fmtNum(report.actualUsage.actualMeteredApiCents) + ' |');
  lines.push('');
  lines.push('### 栏 B · 估算返工压缩节省（Estimated Rework Savings）');
  if (report.estimatedReworkSavings.status === 'persisted') {
    lines.push('> 注意：以下为启发式载荷字节差 ÷ 3 预估值（`' + report.estimatedReworkSavings.estimator + '`），**非真实 tokenizer 计量**，严禁与栏 A 真实实耗相加减。');
    lines.push('');
    lines.push('| 指标 | 值 |');
    lines.push('| --- | --- |');
    lines.push('| 状态 | `' + report.estimatedReworkSavings.status + '` |');
    lines.push('| 已持久化返工轮数 | ' + report.estimatedReworkSavings.rounds + ' |');
    lines.push('| 估算基线 Token | ' + report.estimatedReworkSavings.baselineTokens + ' |');
    lines.push('| 估算增量 Token | ' + report.estimatedReworkSavings.incrementalTokens + ' |');
    lines.push('| 裁剪字节数 | ' + report.estimatedReworkSavings.savedBytes + ' |');
    lines.push('| 预估节省 Token | ' + report.estimatedReworkSavings.estimatedSavedTokens + ' |');
    lines.push('| 预估压缩率 | ' + fmtPct(report.estimatedReworkSavings.reductionRatio) + ' |');
  } else {
    lines.push('- 当前状态：`' + report.estimatedReworkSavings.status + '`（当前时间窗无已持久化的返工压缩数值记录，未将缺失数据伪造为 0）。');
  }
  lines.push('');
  lines.push('### 栏 C · 反事实公开标价模拟（Counterfactual List-Price Simulation）');
  lines.push('> 注意：以下为公开 API 标价反事实估算（`isCounterfactual: true`，`cacheRead = 0`，非峰时倍率），**不是**真实订阅账单节省。');
  lines.push('');
  lines.push('- 定价目录 SHA-256：`' + report.counterfactualSimulation.pricingCatalogSha256 + '`');
  lines.push('- 已计价官方调用：' + report.counterfactualSimulation.pricedCalls + '；未计价（`other`/`missing`）调用：' + report.counterfactualSimulation.unpricedConfirmedCalls + '（' + report.counterfactualSimulation.unpricedConfirmedTokens + ' Token）');
  lines.push('- 无拆分假设（80/20）调用数：' + report.counterfactualSimulation.assumedSplitAppliedCalls + '（80/20 模拟额：' + fmtUsd(report.counterfactualSimulation.assumedSplit80_20Usd) + '）');
  lines.push('- 实际路由按公开标价模拟额：' + fmtUsd(report.counterfactualSimulation.actualAtListPriceUsd) + '（敏感性区间：[' + fmtUsd(report.counterfactualSimulation.sensitivityBoundsUsd.low) + ', ' + fmtUsd(report.counterfactualSimulation.sensitivityBoundsUsd.high) + ']）');
  lines.push('');
  lines.push('| 旗舰对照基准 | Input / Output（$/1M） | 基准模拟额 | 模拟差额 | 模拟节省率 |');
  lines.push('| --- | --- | --- | --- | --- |');
  for (const b of report.counterfactualSimulation.baselines) {
    lines.push('| `' + b.familyId + '` | $' + b.inputPer1M + ' / $' + b.outputPer1M + ' | ' + fmtUsd(b.baselineUsd) + ' | ' + fmtUsd(b.savingsUsd) + ' | ' + (b.savingsPct === null ? 'N/A' : b.savingsPct.toFixed(2) + '%') + ' |');
  }
  lines.push('');
  lines.push('## 4. 调用与任务难度分布表（k_min = 3）');
  lines.push('> 说明：' + report.schemaNotes.effortFolding);
  lines.push('');
  lines.push('### 按池与模型族');
  if (report.distributions.byPoolFamily.suppressedForSmallSample) {
    lines.push('- 样本量过小或无法在不暴露单桶的情况下发布（`suppressedForSmallSample: true`），已隐藏明细。');
  } else if (!report.distributions.byPoolFamily.rows.length) {
    lines.push('- 无已确认调用。');
  } else {
    lines.push('| 池 | 模型族 | 调用数 | 已确认 Token | 官方/核验 Token | 人工估算 Token |');
    lines.push('| --- | --- | --- | --- | --- | --- |');
    for (const r of report.distributions.byPoolFamily.rows) {
      lines.push('| `' + r.pool + '` | `' + r.familyId + '` | ' + r.calls + ' | ' + r.confirmedTokens + ' | ' + r.officialTokens + ' | ' + r.manualEstimatedTokens + ' |');
    }
  }
  lines.push('');
  lines.push('### 按角色 / 难度 / 5D 推理强度');
  if (report.distributions.byRoleDifficultyEffort5D.suppressedForSmallSample) {
    lines.push('- 样本量过小或无法在不暴露单桶的情况下发布（`suppressedForSmallSample: true`），已隐藏明细。');
  } else if (!report.distributions.byRoleDifficultyEffort5D.rows.length) {
    lines.push('- 无已确认调用。');
  } else {
    lines.push('| 角色 | 难度 | `effortBucket5D` | 调用数 | 已确认 Token |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (const r of report.distributions.byRoleDifficultyEffort5D.rows) {
      lines.push('| `' + r.role + '` | `' + r.difficulty + '` | `' + r.effortBucket5D + '` | ' + r.calls + ' | ' + r.confirmedTokens + ' |');
    }
  }
  lines.push('');
  lines.push('### 纯规划模式统计（默认关闭 · 独立于账本）');
  const po = report.planOnlyOptIn;
  if (po.status === 'disabled') {
    lines.push('- 当前状态：`disabled`（默认关闭，未记录任何纯规划请求；需用户显式开启 `--feedback-plan-stats on` 或在实验台手动开启）。');
  } else {
    lines.push('> 注意：以下计数独立于账本哈希链，仅记录日期与白名单枚举聚合计数，不含任务正文、UUID 或路径。');
    lines.push('- 状态：`' + po.status + '` · 规划请求数：' + po.planRequests + ' · 规划任务数：' + po.plannedTasks + ' · 暂停项：' + po.pausedTasks + ' · 需复核项：' + po.reviewTasks);
    if (po.byPool.suppressedForSmallSample) {
      lines.push('- 按池分布：样本量过小（`suppressedForSmallSample: true`），已隐藏明细。');
    } else if (po.byPool.rows.length) {
      lines.push('| 规划分配池 | 任务数 |');
      lines.push('| --- | --- |');
      for (const r of po.byPool.rows) lines.push('| `' + r.pool + '` | ' + r.tasks + ' |');
    }
    if (po.byRoleLevel.suppressedForSmallSample) {
      lines.push('- 按角色/难度分布：样本量过小（`suppressedForSmallSample: true`），已隐藏明细。');
    } else if (po.byRoleLevel.rows.length) {
      lines.push('| 角色 | 难度 | 任务数 |');
      lines.push('| --- | --- | --- |');
      for (const r of po.byRoleLevel.rows) lines.push('| `' + r.role + '` | `' + r.level + '` | ' + r.tasks + ' |');
    }
  }
  lines.push('');
  lines.push('## 5. 质量反馈与覆盖率表');
  lines.push('| 视角 | 已确认调用 | 有质量反馈 | 缺失反馈 | 反馈覆盖率 | 观察通过率 |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  const qRow = (label, q) => '| ' + label + ' | ' + q.totalConfirmedCalls + ' | ' + q.qualityObservedCalls + ' | ' + q.qualityMissingCalls + ' | ' + fmtPct(q.feedbackCoverageRate) + ' | ' + fmtPct(q.observedQualityPassRate) + ' |';
  lines.push(qRow('全量已确认', report.quality.allConfirmed));
  lines.push(qRow('首次尝试（attempt=1）', report.quality.firstAttempt));
  lines.push('');
  lines.push('- 适配器故障独立计数（`adapterFaultCalls`，不计入质量分母）：' + report.quality.adapterFaultCalls);
  lines.push('- 机械重试触发率（`mechanicalRetryRate`）：' + fmtPct(report.quality.mechanicalRetryRate) + '（' + report.schemaNotes.mechanicalRetryCaveat + '）');
  lines.push('- 配额孤立烧耗中位数状态：`' + report.quotaBurn.status + '`（有效分组数：' + report.quotaBurn.rows.length + '，低频隐藏分组数：' + report.quotaBurn.suppressedBucketCount + '）');
  lines.push('');
  lines.push('## 6. 学术局限与口径说明');
  lines.push('- **样本选择偏差**：本报告来自用户自愿提交，可能偏向活跃、满意或遇到故障的样本，不能替代受控对照实验。');
  lines.push('- **缺失反馈不得默认通过**：未关联显式质量反馈事件的已确认调用单列于 `qualityMissingCalls`，不计入观察通过率。');
  lines.push('- **缓存假设**：' + report.schemaNotes.cacheAssumption);
  lines.push('- **非真实账单**：反事实模拟额基于冻结公开 API 价目表估算，未计入订阅套餐折扣、峰时倍率或缓存命中优惠。');
  lines.push('');
  lines.push('## 7. 问题反馈');
  lines.push('仅提交问题描述和合成示例，不要附上本机详报、日志或截图。' + PUBLIC_ISSUES_URL);
  return lines.join('\n') + '\n';
}

// Construct a small allowlist from scratch. No dates, pool names, usage totals,
// hashes, machine metadata or exact quality rates may reach this format.
function summaryOf(detail) {
  const q = detail.quality.allConfirmed;
  const n = q.totalConfirmedCalls;
  const activityBand = n < K_MIN ? null : n < 10 ? '3–9' : n < 50 ? '10–49' : '50+';
  const coverageBand = q.qualityObservedCalls < K_MIN || q.qualityMissingCalls < K_MIN
    ? null : q.feedbackCoverageRate < 0.5 ? 'below_half' : 'at_least_half';
  return canonicalizeJson({
    schemaVersion: SUMMARY_VERSION,
    routeLabVersion: ROUTELAB_VERSION,
    windowMode: detail.window.mode,
    activityBand, coverageBand
  });
}

function renderSummary(r) {
  return [
    '# RouteLab 使用摘要',
    '',
    '版本 ' + r.routeLabVersion + ' · 时间窗口 ' + ({all:'全部', '7d':'近 7 个 UTC 日', '30d':'近 30 个 UTC 日'})[r.windowMode],
    '已确认调用次数区间 ' + (r.activityBand ?? '样本不足，已隐藏'),
    '质量反馈覆盖率 ' + (r.coverageBand === null ? '样本不足，已隐藏' : r.coverageBand === 'below_half' ? '低于一半' : '至少一半'),
    '',
    '仅在本机生成。公开反馈请只提供问题描述和合成示例，不要附上本机详报。',
    PUBLIC_ISSUES_URL, ''
  ].join('\n');
}

const exactKeys = (obj, allowed) =>
  obj && typeof obj === 'object' && !Array.isArray(obj) &&
  Object.keys(obj).every(k => allowed.has(k));

const SCHEMA_KEYS = {
  root: new Set([
    'schemaVersion', 'routeLabVersion', 'generatedDateUtc', 'window', 'environment',
    'privacy', 'schemaNotes', 'actualUsage', 'estimatedReworkSavings',
    'counterfactualSimulation', 'quality', 'distributions', 'quotaBurn', 'planOnlyOptIn', 'feedbackChannel'
  ]),
  window: new Set(['mode', 'dateFromUtc', 'dateToUtc', 'activeDays']),
  environment: new Set(['osPlatform', 'nodeMajor']),
  privacy: new Set(['localOnly', 'enumerationPolicy', 'kMin', 'lowSampleWarning', 'suppressedBucketCount', 'rawIdentifiersIncluded']),
  schemaNotes: new Set(['effortFolding', 'cacheAssumption', 'peakMultiplierApplied', 'mechanicalRetryCaveat']),
  actualUsage: new Set([
    'totalReservedEvents', 'confirmedOfficialCalls', 'confirmedOfficialTokens',
    'officialReceiptCalls', 'officialReceiptTokens', 'verifiedBillCalls', 'verifiedBillTokens',
    'confirmedManualEstimatedCalls', 'confirmedManualEstimatedTokens',
    'unknownCalls', 'unknownHeldTokens', 'notSubmittedCalls', 'unsettledCalls', 'unsettledHeldTokens',
    'splitCoverageRate', 'unsplitTokens', 'unattributedTokens', 'actualMeteredApiCents'
  ]),
  estimatedReworkSavings: new Set(['status', 'estimator', 'rounds', 'baselineTokens', 'incrementalTokens', 'savedBytes', 'estimatedSavedTokens', 'reductionRatio', 'note']),
  counterfactualSimulation: new Set([
    'isCounterfactual', 'pricingCatalogSha256', 'pricedCalls', 'unpricedConfirmedCalls',
    'unpricedConfirmedTokens', 'assumedSplitAppliedCalls', 'assumedSplit80_20Usd',
    'assumedSplitBoundsUsd', 'actualAtListPriceUsd', 'sensitivityBoundsUsd', 'baselines'
  ]),
  assumedSplitBoundsUsd: new Set(['allInputUsd', 'allOutputUsd']),
  bounds: new Set(['low', 'high']),
  baseline: new Set(['familyId', 'inputPer1M', 'outputPer1M', 'baselineUsd', 'savingsUsd', 'savingsPct', 'baselineBoundsUsd']),
  quality: new Set(['allConfirmed', 'firstAttempt', 'adapterFaultCalls', 'mechanicalRetryRate']),
  qualityBucket: new Set(['totalConfirmedCalls', 'qualityObservedCalls', 'qualityMissingCalls', 'feedbackCoverageRate', 'observedQualityPassRate']),
  distributions: new Set(['byPoolFamily', 'byRoleDifficultyEffort5D']),
  distBox: new Set(['suppressedForSmallSample', 'suppressedBucketCount', 'rows']),
  poolFamilyRow: new Set(['pool', 'familyId', 'calls', 'confirmedTokens', 'officialTokens', 'manualEstimatedTokens']),
  roleDiffEffortRow: new Set(['role', 'difficulty', 'effortBucket5D', 'calls', 'confirmedTokens']),
  quotaBurn: new Set(['status', 'suppressedBucketCount', 'rows']),
  quotaRow: new Set(['pool', 'familyId', 'samples', 'samples5h', 'samples7d', 'pct5hPer10k', 'pct7dPer10k']),
  planOnlyOptIn: new Set(['status', 'enabled', 'planRequests', 'plannedTasks', 'pausedTasks', 'reviewTasks', 'byPool', 'byRoleLevel', 'note']),
  planPoolRow: new Set(['pool', 'tasks']),
  planRoleLevelRow: new Set(['role', 'level', 'tasks']),
  feedbackChannel: new Set(['publicIssuesUrl'])
};

function assertReportSchema(report) {
  const fail = msg => { throw codedError('反馈报告 schema 校验失败: ' + msg, 'FEEDBACK_SCHEMA_VIOLATION'); };
  if (report?.schemaVersion === SUMMARY_VERSION) {
    const allowed = new Set(['schemaVersion','routeLabVersion','windowMode','activityBand','coverageBand']);
    if (!exactKeys(report, allowed) || Object.keys(report).length !== allowed.size ||
        report.routeLabVersion !== ROUTELAB_VERSION || !ALLOWED_WINDOWS.includes(report.windowMode) ||
        ![null,'3–9','10–49','50+'].includes(report.activityBand) ||
        ![null,'below_half','at_least_half'].includes(report.coverageBand)) fail('summary');
    return;
  }
  if (!exactKeys(report, SCHEMA_KEYS.root)) fail('root keys');
  if (!exactKeys(report.window, SCHEMA_KEYS.window)) fail('window');
  if (!exactKeys(report.environment, SCHEMA_KEYS.environment)) fail('environment');
  if (!exactKeys(report.privacy, SCHEMA_KEYS.privacy)) fail('privacy');
  if (!exactKeys(report.schemaNotes, SCHEMA_KEYS.schemaNotes)) fail('schemaNotes');
  if (!exactKeys(report.actualUsage, SCHEMA_KEYS.actualUsage)) fail('actualUsage');
  if (!exactKeys(report.estimatedReworkSavings, SCHEMA_KEYS.estimatedReworkSavings)) fail('estimatedReworkSavings');
  if (!exactKeys(report.counterfactualSimulation, SCHEMA_KEYS.counterfactualSimulation)) fail('counterfactualSimulation');
  if (!exactKeys(report.counterfactualSimulation.assumedSplitBoundsUsd, SCHEMA_KEYS.assumedSplitBoundsUsd)) fail('assumedSplitBoundsUsd');
  if (!exactKeys(report.counterfactualSimulation.sensitivityBoundsUsd, SCHEMA_KEYS.bounds)) fail('sensitivityBoundsUsd');
  if (!Array.isArray(report.counterfactualSimulation.baselines)) fail('baselines');
  for (const b of report.counterfactualSimulation.baselines) {
    if (!exactKeys(b, SCHEMA_KEYS.baseline) || !exactKeys(b.baselineBoundsUsd, SCHEMA_KEYS.bounds)) fail('baseline item');
  }
  if (!exactKeys(report.quality, SCHEMA_KEYS.quality)) fail('quality');
  if (!exactKeys(report.quality.allConfirmed, SCHEMA_KEYS.qualityBucket)) fail('quality.allConfirmed');
  if (!exactKeys(report.quality.firstAttempt, SCHEMA_KEYS.qualityBucket)) fail('quality.firstAttempt');
  if (!exactKeys(report.distributions, SCHEMA_KEYS.distributions)) fail('distributions');
  for (const [boxName, rowKeys] of [['byPoolFamily', SCHEMA_KEYS.poolFamilyRow], ['byRoleDifficultyEffort5D', SCHEMA_KEYS.roleDiffEffortRow]]) {
    const box = report.distributions[boxName];
    if (!exactKeys(box, SCHEMA_KEYS.distBox) || !Array.isArray(box.rows)) fail('distributions.' + boxName);
    for (const r of box.rows) if (!exactKeys(r, rowKeys)) fail('distributions.' + boxName + ' row');
  }
  if (!exactKeys(report.quotaBurn, SCHEMA_KEYS.quotaBurn) || !Array.isArray(report.quotaBurn.rows)) fail('quotaBurn');
  for (const r of report.quotaBurn.rows) if (!exactKeys(r, SCHEMA_KEYS.quotaRow)) fail('quotaBurn row');
  if (!exactKeys(report.planOnlyOptIn, SCHEMA_KEYS.planOnlyOptIn)) fail('planOnlyOptIn');
  for (const [boxName, rowKeys] of [['byPool', SCHEMA_KEYS.planPoolRow], ['byRoleLevel', SCHEMA_KEYS.planRoleLevelRow]]) {
    const box = report.planOnlyOptIn[boxName];
    if (!exactKeys(box, SCHEMA_KEYS.distBox) || !Array.isArray(box.rows)) fail('planOnlyOptIn.' + boxName);
    for (const r of box.rows) if (!exactKeys(r, rowKeys)) fail('planOnlyOptIn.' + boxName + ' row');
  }
  if (!exactKeys(report.feedbackChannel, SCHEMA_KEYS.feedbackChannel)) fail('feedbackChannel');
}

const SENSITIVE_PATTERNS = Object.freeze([
  ['uuid_v4', /\b[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/i],
  ['windows_path', /\b[A-Za-z]:\\|\b[A-Za-z]:\/(?:Users|Windows|Projects|App-Data|Agents|TooL|Dev)\b/i],
  ['posix_path', /(?:^|[\s"'(\[])\/(?:Users|home|tmp|var|opt|root)\//],
  ['api_key_sk', /\bsk-[A-Za-z0-9_-]{8,}\b/],
  ['bearer_token', /\bBearer\s+[A-Za-z0-9._~+/-]{8,}/i],
  ['email', /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/],
  ['ipv4', /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/]
]);

function scanSensitiveText(text) {
  const hits = [];
  for (const [label, re] of SENSITIVE_PATTERNS) {
    if (re.test(text)) hits.push(label);
  }
  return hits;
}

function assertSafeFeedbackOutput(report, jsonText, mdText) {
  assertReportSchema(report);
  const hits = new Set([...scanSensitiveText(jsonText), ...scanSensitiveText(mdText)]);
  if (hits.size > 0) {
    throw codedError('敏感信息兜底扫描未通过，已拒绝落盘: ' + [...hits].sort(cmpCodePoint).join(', '), 'FEEDBACK_SENSITIVE_LEAK');
  }
}

function normCase(p) {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function isSubOrSamePath(a, b) {
  const ra = normCase(path.resolve(a));
  const rb = normCase(path.resolve(b));
  if (ra === rb) return true;
  const rel = path.relative(rb, ra);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function assertNoSymlinkAlongChain(targetPath) {
  const resolved = path.resolve(targetPath);
  const chain = [];
  for (let d = resolved; d !== path.dirname(d); d = path.dirname(d)) chain.push(d);
  for (const d of chain.reverse()) {
    const st = fs.lstatSync(d, { throwIfNoEntry: false });
    if (!st) break;
    if (d !== resolved && st.isSymbolicLink() && process.platform === 'darwin' && ['/var', '/tmp'].includes(d) && fs.realpathSync(d) === '/private' + d) continue;
    if (st.isSymbolicLink()) throw codedError('输出路径包含符号链接或目录联接，已拒绝写入。', 'SYMLINK_FORBIDDEN');
    if (d !== resolved && !st.isDirectory()) throw codedError('输出路径父级不是目录。', 'INVALID_OUT_DIR');
  }
}

function assertOutsideGit(dir) {
  for (;;) {
    if (path.basename(dir).toLowerCase() === '.git' || fs.lstatSync(path.join(dir, '.git'), { throwIfNoEntry: false })) {
      throw codedError('请将报告和统计数据放在 Git 工作区以外。', 'INVALID_OUT_DIR');
    }
    if (dir === path.dirname(dir)) break;
    dir = path.dirname(dir);
  }
}

function assertSafeOutDir(outDir, ledgerDir) {
  if (typeof outDir !== 'string' || !outDir.trim() || /[\x00-\x1f\x7f]/.test(outDir)) {
    throw codedError('请提供有效的独立输出目录。', 'INVALID_OUT_DIR');
  }
  if (!path.isAbsolute(outDir)) throw codedError('请选择本机绝对路径。', 'INVALID_OUT_DIR');
  const resolvedOut = path.resolve(outDir);
  if (!path.isAbsolute(resolvedOut) || /^[\\/]{2}/.test(outDir) || path.parse(resolvedOut).root === resolvedOut) {
    throw codedError('输出目录必须为本地独立绝对路径。', 'INVALID_OUT_DIR');
  }
  assertNoSymlinkAlongChain(resolvedOut);
  assertOutsideGit(resolvedOut);
  const resolvedLedger = path.resolve(ledgerDir);
  if (isSubOrSamePath(resolvedOut, resolvedLedger) || isSubOrSamePath(resolvedLedger, resolvedOut)) {
    throw codedError('输出目录不得与账本目录重叠。', 'INVALID_OUT_DIR');
  }
  const st = fs.lstatSync(resolvedOut, { throwIfNoEntry: false });
  if (st) {
    if (!st.isDirectory() || st.isSymbolicLink()) {
      throw codedError('输出路径已存在且不是普通目录。', 'INVALID_OUT_DIR');
    }
    const entries = fs.readdirSync(resolvedOut);
    if (entries.some(name => LEDGER_EVENT_FILE_RE.test(name) || name === 'model-registry.json')) {
      throw codedError('输出目录疑似包含账本或注册表文件，已拒绝写入。', 'INVALID_OUT_DIR');
    }
  }
  return resolvedOut;
}

function atomicWriteNoOverwriteNonEmpty(targetPath, content) {
  const st = fs.lstatSync(targetPath, { throwIfNoEntry: false });
  if (st) {
    if (!st.isFile() || st.isSymbolicLink()) {
      throw codedError('目标文件已存在且不是普通文件: ' + path.basename(targetPath), 'OUTPUT_TARGET_EXISTS');
    }
    if (st.size > 0) {
      throw codedError('目标文件非空，已拒绝覆盖: ' + path.basename(targetPath), 'OUTPUT_TARGET_EXISTS');
    }
    throw codedError('目标文件已存在，已拒绝覆盖: ' + path.basename(targetPath), 'OUTPUT_TARGET_EXISTS');
  }
  const dir = path.dirname(targetPath);
  const tmp = path.join(dir, '.tmp-' + randomUUID());
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, content, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.linkSync(tmp, targetPath);
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

function exportFeedbackToDir({
  localDetails = false,
  expectedDigest,

  ledgerDir = path.join(home(), 'ledger'),
  optInFile,
  outDir,
  format = 'both',
  window: windowMode = 'all',
  baselineModel = null,
  nowMs = Date.now(),
  platform = process.platform,
  nodeVersion = process.versions.node
} = {}) {
  if (!ALLOWED_FORMATS.includes(format)) {
    throw codedError('无效导出格式。可选值: ' + ALLOWED_FORMATS.join(', '), 'INVALID_FORMAT');
  }
  if (typeof localDetails !== 'boolean') throw codedError('无效的报告范围。', 'INVALID_SCOPE');
  if (!localDetails && baselineModel !== null) throw codedError('旗舰对照仅适用于本机详报。', 'INVALID_BASELINE_MODEL');
  const detail = buildFeedbackReport({ ledgerDir, optInFile, window: windowMode, baselineModel, nowMs, platform, nodeVersion });
  const report = localDetails ? detail : summaryOf(detail);
  const jsonText = serializeCanonicalJson(report);
  const mdText = localDetails ? renderFeedbackMarkdown(report) : renderSummary(report);
  assertSafeFeedbackOutput(report, jsonText, mdText);
  const previewDigest = createHash('sha256').update(jsonText + '\n---\n' + mdText, 'utf8').digest('hex');
  // The strings checked here are the same strings written below. Never re-read after approval.
  if (expectedDigest !== undefined && previewDigest !== expectedDigest) {
    throw codedError('报告内容已变化，请重新预览并审阅。', 'STALE_PREVIEW');
  }

  if (!outDir) {
    return {
      ok: true,
      previewDigest,
      written: [],
      report,
      jsonText,
      mdText
    };
  }
  const safeOut = assertSafeOutDir(outDir, ledgerDir);
  const targets = [];
  if (format === 'both' || format === 'json') targets.push([path.join(safeOut, JSON_FILENAME), jsonText]);
  if (format === 'both' || format === 'md') targets.push([path.join(safeOut, MD_FILENAME), mdText]);

  // Pre-check targets before creating directory or writing anything
  for (const [target] of targets) {
    const st = fs.lstatSync(target, { throwIfNoEntry: false });
    if (st) {
      throw codedError('目标文件已存在，已拒绝覆盖: ' + path.basename(target), 'OUTPUT_TARGET_EXISTS');
    }
  }
  if (!fs.lstatSync(safeOut, { throwIfNoEntry: false })) {
    fs.mkdirSync(safeOut, { recursive: true, mode: 0o700 });
  }
  const written = [];
  for (const [target, content] of targets) {
    atomicWriteNoOverwriteNonEmpty(target, content);
    written.push(path.basename(target));
  }
  return {
    ok: true,
    written,
    jsonSha256: format === 'both' || format === 'json' ? createHash('sha256').update(jsonText, 'utf8').digest('hex') : null,
    mdSha256: format === 'both' || format === 'md' ? createHash('sha256').update(mdText, 'utf8').digest('hex') : null,
    report
  };
}

// Use the same journal verifier as export. No openLedger/change, opt-in or mkdir.
function inspectFeedbackState({ledgerDir=path.join(home(),'ledger'),optInFile=defaultOptInFile()}={}){
  try {
    if(readJournalReadOnly(ledgerDir).exists)return 'has_receipts';
  } catch(err) {
    if(err.code==='LEDGER_CORRUPT')return 'ledger_corrupted';
    throw err;
  }
  const counts=managePlanOnlyOptIn({op:'status',filePath:optInFile});
  return counts.totalPlanRequests>0?'plan_only_stats':'never_executed';
}

module.exports = {
  inspectFeedbackState,
  SCHEMA_VERSION,
  SUMMARY_VERSION,
  OPTIN_SCHEMA_VERSION,
  OPTIN_FILENAME,
  ENUMERATION_POLICY,
  K_MIN,
  LOW_SAMPLE_THRESHOLD,
  JSON_FILENAME,
  MD_FILENAME,
  BUILTIN_POOLS,
  BUILTIN_ADAPTERS,
  BUILTIN_FAMILIES,
  ALLOWED_ROLES,
  ALLOWED_DIFFICULTIES,
  ALLOWED_EFFORT_5D,
  ALLOWED_PLAN_ROLES,
  ALLOWED_PLAN_LEVELS,
  ALLOWED_PLAN_POOLS,
  ALLOWED_WINDOWS,
  ALLOWED_FORMATS,
  DEFAULT_BASELINES,
  BUNDLED_PRICING,
  canonicalizeJson,
  serializeCanonicalJson,
  applyKAnonymity,
  defaultOptInFile,
  readOptInCounters,
  managePlanOnlyOptIn,
  recordPlanOnlyStats,
  buildFeedbackReport,
  renderFeedbackMarkdown,
  assertReportSchema,
  scanSensitiveText,
  assertSafeFeedbackOutput,
  exportFeedbackToDir
};
