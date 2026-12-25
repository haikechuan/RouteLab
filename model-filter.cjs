'use strict';
// Four-gate model eligibility filter, facts-only registry validator,
// read-only fact proposal diff validator, and JSON-serializable RoutingSnapshot builder.
// Zero external dependencies. Never writes to disk.
const fs = require('node:fs');
const path = require('node:path');

const SLOTS = Object.freeze(['frontier', 'balanced', 'workhorse', 'economy', 'specialist']);
const STATUSES = Object.freeze(['active', 'legacy', 'retired']);
const THINKING_MODES = Object.freeze(['forced_on', 'switchable', 'none']);
const ALLOWED_EFFORTS = Object.freeze(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const DISPOSITIONS = Object.freeze([
  'active',
  'standby_dominated',
  'excluded_protocol',
  'excluded_unverified_adapter',
  'excluded_retired',
  'excluded_non_atomic',
  'excluded_below_bar',
  'pending_evaluation'
]);
const HARD_CAPABILITY_SPECIALTIES = Object.freeze(['vision', 'long_ctx', 'json_strict', 'multimodal_av', 'local_only']);
const HARD_CAPABILITY_SET = new Set(HARD_CAPABILITY_SPECIALTIES);
const CANONICAL_BENCHMARKS = Object.freeze(['terminalBench', 'valsCodeMigration', 'cweBench', 'aaIntelligence']);
const CANONICAL_BENCHMARK_SET = new Set(CANONICAL_BENCHMARKS);
const PENDING_STALE_DAYS = 7;
const PROTOCOL_IMPACT_FIELDS = Object.freeze(['pool', 'adapterId', 'efforts', 'slugEncodedEffort']);
const HEX64_RE = /^[a-f0-9]{64}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SHELL_INJECT_RE = /(?:[;&|`$<>]|\b(?:rm|del|powershell|pwsh|cmd\.exe|bash|sh|curl|wget|node\s+-e|eval)\b)/i;
const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,90}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HTTPS_URL_RE = /^https:\/\/[a-zA-Z0-9.-]+(?:\/[^\s"'<>]*)?$/;

function isForbiddenKey(k) {
  return typeof k === 'string' && FORBIDDEN_KEYS.has(k.toLowerCase());
}

function assertNoForbiddenKeys(value) {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) assertNoForbiddenKeys(item);
    return;
  }
  for (const k of Object.keys(value)) {
    if (isForbiddenKey(k)) {
      const err = new Error('检测到非法键名: ' + k);
      err.code = 'FORBIDDEN_KEY';
      throw err;
    }
    assertNoForbiddenKeys(value[k]);
  }
}

function validHttpsUrl(u) {
  return typeof u === 'string' && u.length <= 500 && HTTPS_URL_RE.test(u);
}

function validCost(c) {
  if (!c || typeof c !== 'object' || Array.isArray(c)) return false;
  for (const k of ['input', 'output', 'cacheRead']) {
    const v = c[k];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 10000) return false;
  }
  return true;
}

function validateFamily(familyId, entry) {
  if (!SAFE_ID_RE.test(familyId) || isForbiddenKey(familyId)) {
    throw new Error('无效模型族编号: ' + familyId);
  }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error('模型族条目必须为对象: ' + familyId);
  }
  if (Object.hasOwn(entry, 'roleScores')) {
    throw new Error('事实注册表禁止主观 roleScores 字段: ' + familyId);
  }
  if (!SLOTS.includes(entry.slot)) {
    throw new Error('无效槽位 ' + entry.slot + ': ' + familyId);
  }
  if (!STATUSES.includes(entry.status)) {
    throw new Error('无效生命周期状态 ' + entry.status + ': ' + familyId);
  }
  if (!THINKING_MODES.includes(entry.thinkingMode)) {
    throw new Error('无效 thinkingMode ' + entry.thinkingMode + ': ' + familyId);
  }
  if (!Array.isArray(entry.efforts) || !entry.efforts.length || entry.efforts.some(e => !ALLOWED_EFFORTS.includes(e))) {
    throw new Error('无效 efforts 列表: ' + familyId);
  }
  if (entry.defaultEffort !== undefined && !ALLOWED_EFFORTS.includes(entry.defaultEffort)) {
    throw new Error('无效 defaultEffort: ' + familyId);
  }
  if (!validCost(entry.costPer1M)) {
    throw new Error('无效 costPer1M 定价: ' + familyId);
  }
  if (typeof entry.quotaWeight !== 'number' || !Number.isFinite(entry.quotaWeight) || entry.quotaWeight <= 0 || entry.quotaWeight > 100) {
    throw new Error('无效 quotaWeight: ' + familyId);
  }
  if (entry.outputVerbosity !== undefined && (typeof entry.outputVerbosity !== 'number' || !Number.isFinite(entry.outputVerbosity) || entry.outputVerbosity <= 0 || entry.outputVerbosity > 5)) {
    throw new Error('无效 outputVerbosity: ' + familyId);
  }
  if (!Array.isArray(entry.sources) || !entry.sources.length || entry.sources.some(u => !validHttpsUrl(u))) {
    throw new Error('模型族缺少权威 https:// sources 出处: ' + familyId);
  }
  if (entry.specialties !== undefined && (!Array.isArray(entry.specialties) || entry.specialties.some(s => typeof s !== 'string' || !s.trim()))) {
    throw new Error('无效 specialties: ' + familyId);
  }
  if (entry.peakSchedule !== undefined) {
    const ps = entry.peakSchedule;
    if (!ps || typeof ps !== 'object' || Array.isArray(ps) ||
        typeof ps.multiplier !== 'number' || !Number.isFinite(ps.multiplier) || ps.multiplier < 1 || ps.multiplier > 10 ||
        !Array.isArray(ps.utcHourRanges) || ps.utcHourRanges.some(r => !Array.isArray(r) || r.length !== 2 || !Number.isInteger(r[0]) || !Number.isInteger(r[1]) || r[0] < 0 || r[1] > 24 || r[0] >= r[1])) {
      throw new Error('无效 peakSchedule: ' + familyId);
    }
  }
  if (entry.rawBenchmarks !== undefined) {
    if (!entry.rawBenchmarks || typeof entry.rawBenchmarks !== 'object' || Array.isArray(entry.rawBenchmarks)) {
      throw new Error('无效 rawBenchmarks: ' + familyId);
    }
    for (const [bk, bv] of Object.entries(entry.rawBenchmarks)) {
      if (bv === null || bv === undefined) continue;
      if (!CANONICAL_BENCHMARK_SET.has(bk)) {
        throw new Error('未在白名单内的基准键 ' + bk + ': ' + familyId);
      }
      if (typeof bv === 'number') {
        if (!Number.isFinite(bv) || bv < 0 || bv > 100) throw new Error('无效基准分数 ' + bk + ': ' + familyId);
      } else if (bv && typeof bv === 'object' && !Array.isArray(bv)) {
        if (typeof bv.score !== 'number' || !Number.isFinite(bv.score) || bv.score < 0 || bv.score > 100 ||
            typeof bv.version !== 'string' || !bv.version.trim()) {
          throw new Error('无效带版本基准 ' + bk + ': ' + familyId);
        }
      } else {
        throw new Error('无效基准条目 ' + bk + ': ' + familyId);
      }
    }
  }
  if (entry.verification !== undefined) {
    const v = entry.verification;
    if (!v || typeof v !== 'object' || Array.isArray(v)) {
      throw new Error('无效 verification 元数据: ' + familyId);
    }
    if (!['unverified', 'verified'].includes(v.status)) {
      throw new Error('无效 verification.status: ' + familyId);
    }
    if (v.stage !== undefined && !['canary', 'graduated'].includes(v.stage)) {
      throw new Error('无效 verification.stage: ' + familyId);
    }
    if (v.adapterFingerprint !== null && v.adapterFingerprint !== undefined &&
        (typeof v.adapterFingerprint !== 'string' || !HEX64_RE.test(v.adapterFingerprint))) {
      throw new Error('无效 verification.adapterFingerprint: ' + familyId);
    }
    if (v.verifiedAt !== null && v.verifiedAt !== undefined &&
        (typeof v.verifiedAt !== 'string' || !Number.isFinite(Date.parse(v.verifiedAt)))) {
      throw new Error('无效 verification.verifiedAt: ' + familyId);
    }
  }
}

function validateRegistry(reg) {
  if (!reg || typeof reg !== 'object' || Array.isArray(reg)) {
    throw new Error('模型注册表必须为对象。');
  }
  assertNoForbiddenKeys(reg);
  if (reg.schemaVersion !== 2) {
    throw new Error('不支持的 model-registry schemaVersion: ' + reg.schemaVersion);
  }
  if (typeof reg.verifiedAt !== 'string' || !ISO_DATE_RE.test(reg.verifiedAt) || !Number.isFinite(Date.parse(reg.verifiedAt))) {
    throw new Error('无效 verifiedAt 日期。');
  }
  if (!Array.isArray(reg.retired) || reg.retired.some(id => typeof id !== 'string' || !SAFE_ID_RE.test(id))) {
    throw new Error('无效 retired 黑名单。');
  }
  if (reg.nonAtomicPatterns !== undefined && (!Array.isArray(reg.nonAtomicPatterns) || reg.nonAtomicPatterns.some(p => typeof p !== 'string' || !p.trim()))) {
    throw new Error('无效 nonAtomicPatterns。');
  }
  if (!reg.families || typeof reg.families !== 'object' || Array.isArray(reg.families)) {
    throw new Error('注册表缺少 families 对象。');
  }
  for (const key of Object.keys(reg.families)) {
    validateFamily(key, reg.families[key]);
  }
  return reg;
}

function loadModelRegistry(filePath = process.env.ROUTELAB_MODEL_REGISTRY || path.join(__dirname, 'model-registry.json')) {
  if (!filePath || typeof filePath !== 'string' || !fs.existsSync(filePath)) return null;
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  validateRegistry(parsed);
  return Object.freeze(parsed);
}

function parseAgyModelId(modelId) {
  const rawId = typeof modelId === 'string' ? modelId.trim() : '';
  const isOrchestrator = /orchestrator/i.test(rawId);
  const effortMatch = !isOrchestrator ? rawId.match(/-(low|medium|high|xhigh)$/i) : null;
  const embeddedEffort = effortMatch ? effortMatch[1].toLowerCase() : null;
  const familyId = effortMatch ? rawId.slice(0, effortMatch.index) : rawId;
  let providerFamily = 'other';
  if (/^gemini[-. ]/i.test(rawId)) providerFamily = 'google';
  else if (/^claude[-. ]/i.test(rawId)) providerFamily = 'anthropic';
  else if (/^gpt[-. ]/i.test(rawId)) providerFamily = 'openai';
  return {
    rawId,
    familyId,
    embeddedEffort,
    isOrchestrator,
    workerEligible: !isOrchestrator && Boolean(rawId),
    supportsEffort: !isOrchestrator && Boolean(rawId),
    providerFamily
  };
}

function medianOf(nums) {
  const arr = nums.filter(v => typeof v === 'number' && Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (!arr.length) return null;
  const mid = Math.floor(arr.length / 2);
  return arr.length % 2 === 1 ? arr[mid] : (arr[mid - 1] + arr[mid]) / 2;
}

function detectPriceAnomalies(m, proposal, existingMap) {
  const anomalies = [];
  const pool = m.pool || proposal.cli || null;
  const peers = [];
  for (const [fid, fam] of existingMap) {
    if (fid === m.familyId || !fam || fam.status === 'retired' || fam.slot !== m.slot) continue;
    peers.push(fam);
  }
  const samePoolPeers = pool ? peers.filter(f => f.pool === pool) : [];
  const refPeers = samePoolPeers.length ? samePoolPeers : peers;
  if (!refPeers.length) return anomalies;
  for (const field of ['output', 'input']) {
    const proposed = m.costPer1M?.[field];
    if (typeof proposed !== 'number' || !Number.isFinite(proposed) || proposed <= 0) continue;
    const med = medianOf(refPeers.map(f => f.costPer1M?.[field]));
    if (med === null || med <= 0) continue;
    const ratio = proposed / med;
    if (ratio > 3.0 || ratio < 0.1) {
      anomalies.push({
        familyId: m.familyId,
        pool,
        slot: m.slot,
        field,
        proposed,
        peerMedian: Math.round(med * 10000) / 10000,
        ratio: Math.round(ratio * 100) / 100,
        scope: samePoolPeers.length ? 'same_pool_slot' : 'cross_pool_slot',
        severity: 'high'
      });
    }
  }
  return anomalies;
}

function validateFactProposal(proposal, currentRegistry = null) {
  const errors = [];
  const diff = { added: [], updated: [], deprecated: [], unchanged: [], blockedByProtocol: [], anomalies: [] };
  try {
    assertNoForbiddenKeys(proposal);
  } catch (err) {
    return { ok: false, errors: [err.message], diff };
  }
  if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal)) {
    return { ok: false, errors: ['提案必须为 JSON 对象。'], diff };
  }
  if (typeof proposal.brand !== 'string' || !proposal.brand.trim() || SHELL_INJECT_RE.test(proposal.brand)) {
    errors.push('无效 brand 字段。');
  }
  if (typeof proposal.cli !== 'string' || !/^[a-z0-9_-]{1,32}$/i.test(proposal.cli)) {
    errors.push('无效 cli 字段。');
  }
  if (typeof proposal.verifiedAt !== 'string' || !ISO_DATE_RE.test(proposal.verifiedAt) || !Number.isFinite(Date.parse(proposal.verifiedAt))) {
    errors.push('无效 verifiedAt 日期。');
  }
  if (Object.hasOwn(proposal, 'roleScores')) {
    errors.push('禁止在事实提案中包含主观 roleScores。');
  }
  const pc = proposal.protocolCheck;
  const protocolOk = Boolean(pc && typeof pc === 'object' &&
    pc.headless === true && pc.disableToolsVerified === true && pc.officialUsageReceipt === true);
  if (!Array.isArray(proposal.models) || !proposal.models.length) {
    errors.push('提案缺少 models 数组。');
  }
  const existingMap = new Map(Object.entries(currentRegistry?.families || {}));
  if (Array.isArray(proposal.models)) {
    for (const m of proposal.models) {
      if (!m || typeof m !== 'object' || Array.isArray(m)) {
        errors.push('models 条目必须为对象。');
        continue;
      }
      const fid = m.familyId;
      if (typeof fid !== 'string' || !SAFE_ID_RE.test(fid) || isForbiddenKey(fid)) {
        errors.push('无效 familyId: ' + String(fid));
        continue;
      }
      if (Object.hasOwn(m, 'roleScores')) {
        errors.push('模型提案禁止主观 roleScores: ' + fid);
        continue;
      }
      if (m.verification?.status === 'verified') {
        errors.push('事实提案禁止直接写入 verified 状态: ' + fid);
        continue;
      }
      if (typeof m.description === 'string' && SHELL_INJECT_RE.test(m.description)) {
        errors.push('模型描述含可疑命令片段: ' + fid);
        continue;
      }
      if (m.rawBenchmarks && typeof m.rawBenchmarks === 'object' && !Array.isArray(m.rawBenchmarks)) {
        let benchErr = false;
        for (const [bk, bv] of Object.entries(m.rawBenchmarks)) {
          if (bv === null || bv === undefined) continue;
          if (!CANONICAL_BENCHMARK_SET.has(bk)) {
            errors.push('提案含非白名单基准键 ' + bk + ': ' + fid);
            benchErr = true;
            continue;
          }
          if (!bv || typeof bv !== 'object' || Array.isArray(bv) ||
              typeof bv.score !== 'number' || !Number.isFinite(bv.score) || bv.score < 0 || bv.score > 100 ||
              typeof bv.version !== 'string' || !bv.version.trim()) {
            errors.push('提案基准 ' + bk + ' 必须包含 { score, version }: ' + fid);
            benchErr = true;
          }
        }
        if (benchErr) continue;
      }
      try {
        validateFamily(fid, m);
      } catch (err) {
        errors.push(err.message);
        continue;
      }
      if (!protocolOk) {
        diff.blockedByProtocol.push({ familyId: fid, reason: 'excluded_protocol' });
        continue;
      }
      const anomalies = detectPriceAnomalies(m, proposal, existingMap);
      if (anomalies.length) diff.anomalies.push(...anomalies);
      const prev = existingMap.get(fid);
      if (!prev) {
        diff.added.push({ familyId: fid, slot: m.slot, status: m.status, verificationStatus: 'unverified' });
      } else if (m.status === 'retired' && prev.status !== 'retired') {
        diff.deprecated.push({ familyId: fid, from: prev.status, to: m.status });
      } else if (
        prev.slot !== m.slot ||
        prev.status !== m.status ||
        prev.quotaWeight !== m.quotaWeight ||
        prev.costPer1M?.input !== m.costPer1M?.input ||
        prev.costPer1M?.output !== m.costPer1M?.output
      ) {
        diff.updated.push({
          familyId: fid,
          changes: {
            ...(prev.slot !== m.slot ? { slot: [prev.slot, m.slot] } : {}),
            ...(prev.status !== m.status ? { status: [prev.status, m.status] } : {}),
            ...(prev.quotaWeight !== m.quotaWeight ? { quotaWeight: [prev.quotaWeight, m.quotaWeight] } : {}),
            ...(prev.costPer1M?.output !== m.costPer1M?.output ? { outputCost: [prev.costPer1M?.output, m.costPer1M?.output] } : {})
          }
        });
      } else {
        diff.unchanged.push(fid);
      }
    }
  }
  return { ok: errors.length === 0, errors, protocolOk, diff };
}

function matchesNonAtomic(modelId, registry) {
  const patterns = registry?.nonAtomicPatterns || ['orchestrator'];
  const lower = String(modelId || '').toLowerCase();
  return patterns.some(p => lower.includes(String(p).toLowerCase()));
}

function benchmarkScoreOf(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (val && typeof val === 'object' && !Array.isArray(val) && typeof val.score === 'number' && Number.isFinite(val.score)) {
    return val.score;
  }
  return null;
}

function bestBenchmarkScore(family) {
  const b = family?.rawBenchmarks;
  if (!b || typeof b !== 'object') return null;
  const vals = CANONICAL_BENCHMARKS.map(k => benchmarkScoreOf(b[k])).filter(v => v !== null);
  return vals.length ? Math.max(...vals) : null;
}

function hardCapabilitiesOf(family) {
  return new Set((family?.specialties || []).filter(s => HARD_CAPABILITY_SET.has(s)));
}

function strictlyDominates(better, candidate) {
  if (better.familyId === candidate.familyId) return false;
  if (better.slot !== candidate.slot) return false;
  if (better.status !== 'active') return false;
  if (candidate.status === 'legacy') {
    if (!candidate.supersededBy || candidate.supersededBy === better.familyId) return true;
    return true;
  }
  // Only hard capability enums protect a model from Pareto dominance in Gate 4.
  const candSpecs = hardCapabilitiesOf(candidate);
  const betterSpecs = hardCapabilitiesOf(better);
  for (const s of candSpecs) {
    if (!betterSpecs.has(s)) return false;
  }
  const costOk = better.costPer1M.output <= candidate.costPer1M.output &&
    better.costPer1M.input <= candidate.costPer1M.input;
  const quotaOk = better.quotaWeight <= candidate.quotaWeight;
  const bBetter = bestBenchmarkScore(better);
  const bCand = bestBenchmarkScore(candidate);
  const benchOk = (bBetter === null || bCand === null) ? false : bBetter >= bCand;
  const strictlyBetter = better.costPer1M.output < candidate.costPer1M.output ||
    better.quotaWeight < candidate.quotaWeight ||
    (bBetter !== null && bCand !== null && bBetter > bCand);
  return costOk && quotaOk && benchOk && strictlyBetter;
}

function filterPoolModels({
  poolId,
  adapterId = poolId,
  rawModels = [],
  modelCatalog = [],
  protocolCheck = null,
  registry = loadModelRegistry(),
  degradedFamilies = new Set(),
  adapterFingerprints = null,
  enforceVerification = Boolean(adapterFingerprints),
  canaryStats = null
} = {}) {
  const degraded = degradedFamilies instanceof Set ? degradedFamilies : new Set(degradedFamilies || []);
  const retiredSet = new Set(registry?.retired || []);
  const familyMap = new Map(Object.entries(registry?.families || {}));
  const catalogById = new Map();
  for (const entry of Array.isArray(modelCatalog) ? modelCatalog : []) {
    if (entry && typeof entry.id === 'string' && !isForbiddenKey(entry.id)) {
      catalogById.set(entry.id, entry);
    }
  }

  const decisions = [];
  const excluded = [];
  const pendingEvaluation = [];
  const standby = [];

  // Gate 1: protocol & safety redline
  if (protocolCheck !== null && protocolCheck !== undefined) {
    const ok = protocolCheck.headless === true &&
      protocolCheck.disableToolsVerified === true &&
      protocolCheck.officialUsageReceipt === true;
    if (!ok) {
      for (const rawId of rawModels) {
        if (typeof rawId !== 'string' || !rawId.trim()) continue;
        const item = { id: rawId, disposition: 'excluded_protocol', reason: 'protocol_check_failed' };
        excluded.push(item);
        decisions.push(item);
      }
      return { poolId, active: [], standby, excluded, pendingEvaluation, decisions };
    }
  }

  // Group live CLI models by family
  const grouped = new Map(); // familyId -> { rawIds: [], embeddedEfforts: Set, slugByEffort: Map, catalogEntry }
  const isAgyAdapter = adapterId === 'agy';

  for (const rawId of rawModels) {
    if (typeof rawId !== 'string' || !rawId.trim() || isForbiddenKey(rawId)) continue;
    const cat = catalogById.get(rawId) || null;
    const parsed = isAgyAdapter ? parseAgyModelId(rawId) : {
      rawId,
      familyId: rawId,
      embeddedEffort: null,
      isOrchestrator: matchesNonAtomic(rawId, registry),
      workerEligible: cat?.workerEligible !== false && !matchesNonAtomic(rawId, registry),
      supportsEffort: cat?.supportsEffort !== false && !matchesNonAtomic(rawId, registry)
    };

    // Gate 2a: retired / hidden
    if (retiredSet.has(rawId) || retiredSet.has(parsed.familyId) || cat?.hidden === true) {
      const item = { id: rawId, familyId: parsed.familyId, disposition: 'excluded_retired', reason: cat?.hidden ? 'hidden' : 'retired' };
      excluded.push(item);
      decisions.push(item);
      continue;
    }

    // Gate 2b: non-atomic mode (e.g. orchestrator)
    if (parsed.isOrchestrator || matchesNonAtomic(rawId, registry) || cat?.workerEligible === false) {
      const item = { id: rawId, familyId: parsed.familyId, disposition: 'excluded_non_atomic', reason: 'non_atomic' };
      excluded.push(item);
      decisions.push(item);
      continue;
    }

    const fam = familyMap.get(parsed.familyId);
    if (fam && fam.status === 'retired') {
      const item = { id: rawId, familyId: parsed.familyId, disposition: 'excluded_retired', reason: 'family_retired' };
      excluded.push(item);
      decisions.push(item);
      continue;
    }

    if (!fam) {
      const pending = {
        id: rawId,
        familyId: parsed.familyId,
        poolId,
        disposition: 'pending_evaluation',
        reason: 'unregistered_model',
        catalog: cat
      };
      pendingEvaluation.push(pending);
      decisions.push(pending);
      continue;
    }

    // Filter cross-bucket families on agy / agyPartner
    if (fam.pool && fam.pool !== poolId) continue;

    // Gate 1b: runtime adapter verification & per-CLI fingerprint lock
    if (enforceVerification) {
      const targetAdapter = fam.adapterId || adapterId;
      const expectedFp = adapterFingerprints && Object.hasOwn(adapterFingerprints, targetAdapter)
        ? adapterFingerprints[targetAdapter]
        : null;
      const ver = fam.verification;
      if (!ver || ver.status !== 'verified') {
        const item = { id: rawId, familyId: parsed.familyId, poolId, disposition: 'excluded_unverified_adapter', reason: 'adapter_unverified' };
        excluded.push(item);
        decisions.push(item);
        continue;
      }
      if (expectedFp && ver.adapterFingerprint !== expectedFp) {
        const item = { id: rawId, familyId: parsed.familyId, poolId, disposition: 'excluded_unverified_adapter', reason: 'adapter_fingerprint_mismatch' };
        excluded.push(item);
        decisions.push(item);
        continue;
      }
    }

    const cStat = canaryStats && Object.hasOwn(canaryStats, parsed.familyId) ? canaryStats[parsed.familyId] : null;
    if (fam.verification?.stage === 'canary' && cStat?.canaryTripped === true) {
      const item = { id: rawId, familyId: parsed.familyId, poolId, disposition: 'excluded_unverified_adapter', reason: 'canary_tripped' };
      excluded.push(item);
      decisions.push(item);
      continue;
    }

    // Gate 3: minimum bar
    if (!SLOTS.includes(fam.slot) || fam.belowBar === true) {
      const item = { id: rawId, familyId: parsed.familyId, disposition: 'excluded_below_bar', reason: 'below_bar' };
      excluded.push(item);
      decisions.push(item);
      continue;
    }

    let grp = grouped.get(parsed.familyId);
    if (!grp) {
      grp = { rawIds: [], embeddedEfforts: new Set(), slugByEffort: new Map(), catalogEntry: cat, fam };
      grouped.set(parsed.familyId, grp);
    }
    grp.rawIds.push(rawId);
    if (parsed.embeddedEffort) {
      grp.embeddedEfforts.add(parsed.embeddedEffort);
      grp.slugByEffort.set(parsed.embeddedEffort, rawId);
    }
    if (!grp.catalogEntry && cat) grp.catalogEntry = cat;
  }

  // Materialize normalized families with CLI metadata authority override
  const candidates = [];
  for (const [familyId, grp] of grouped) {
    const fam = grp.fam;
    let efforts = [...fam.efforts];
    if (fam.slugEncodedEffort && grp.embeddedEfforts.size > 0) {
      const liveEfforts = efforts.filter(e => grp.embeddedEfforts.has(e));
      if (liveEfforts.length) efforts = liveEfforts;
    } else if (Array.isArray(grp.catalogEntry?.supportedEfforts) && grp.catalogEntry.supportedEfforts.length > 0) {
      const cliSet = new Set(grp.catalogEntry.supportedEfforts);
      const intersected = efforts.filter(e => cliSet.has(e));
      if (intersected.length) efforts = intersected;
    }
    const defaultEffort = efforts.includes(fam.defaultEffort) ? fam.defaultEffort : (efforts[0] || 'medium');
    const slugByEffort = fam.slugEncodedEffort
      ? Object.fromEntries(grp.slugByEffort)
      : Object.fromEntries(efforts.map(e => [e, grp.rawIds[0]]));
    candidates.push({
      familyId,
      poolId,
      adapterId: fam.adapterId || adapterId,
      vendor: fam.vendor,
      slot: fam.slot,
      status: fam.status,
      supersededBy: fam.supersededBy || null,
      slugEncodedEffort: Boolean(fam.slugEncodedEffort),
      thinkingMode: fam.thinkingMode,
      contextWindow: fam.contextWindow || 400000,
      contextWindowWarningAt: fam.contextWindowWarningAt || null,
      maxOutput: fam.maxOutput || 65536,
      costPer1M: { ...fam.costPer1M },
      peakSchedule: fam.peakSchedule ? { ...fam.peakSchedule } : null,
      quotaWeight: fam.quotaWeight,
      outputVerbosity: fam.outputVerbosity ?? 1.0,
      specialties: [...(fam.specialties || [])],
      rawBenchmarks: { ...(fam.rawBenchmarks || {}) },
      evidenceConfidence: fam.evidenceConfidence || 'medium',
      efforts,
      defaultEffort,
      slugByEffort,
      defaultSlug: slugByEffort[defaultEffort] || grp.rawIds[0],
      rawIds: [...grp.rawIds],
      degraded: degraded.has(familyId),
      verificationStage: fam.verification?.stage || 'graduated',
      canaryCalls: canaryStats && Object.hasOwn(canaryStats, familyId) ? (canaryStats[familyId].confirmedCalls ?? 0) : 0,
      stage: (fam.verification?.stage === 'canary' && (canaryStats?.[familyId]?.confirmedCalls ?? 0) < 3) ? 'canary' : 'active_eligible'
    });
  }

  // Gate 4: strictly same-pool, same-slot dominance
  const active = [];
  const activeNonDegraded = candidates.filter(c => c.status === 'active' && !c.degraded);
  for (const cand of candidates) {
    const dominator = activeNonDegraded.find(other => strictlyDominates(other, cand));
    if (dominator) {
      const sb = {
        ...cand,
        disposition: 'standby_dominated',
        dominatedBy: dominator.familyId
      };
      standby.push(sb);
      decisions.push({ id: cand.familyId, familyId: cand.familyId, poolId, disposition: 'standby_dominated', dominatedBy: dominator.familyId });
    } else {
      const activatedFromStandby = cand.status === 'legacy';
      const act = {
        ...cand,
        disposition: 'active',
        ...(activatedFromStandby ? { activatedFromStandby: true } : {})
      };
      active.push(act);
      decisions.push({
        id: cand.familyId,
        familyId: cand.familyId,
        poolId,
        disposition: 'active',
        ...(activatedFromStandby ? { activatedFromStandby: true } : {})
      });
    }
  }

  return { poolId, active, standby, excluded, pendingEvaluation, decisions };
}

function partnerWindowsOf(telemetry) {
  const partnerRe = /claude|gpt|partner/i;
  const groups = (telemetry?.agy?.groups || []).filter(g =>
    (partnerRe.test(g) || (process.env.ROUTELAB_AGY_PARTNER_GROUP && g === process.env.ROUTELAB_AGY_PARTNER_GROUP)) &&
    g !== telemetry?.agy?.selectedGroup
  );
  if (groups.length !== 1) return [];
  return (telemetry?.agy?.groupWindows || []).filter(w => w.group === groups[0]);
}

function buildRoutingSnapshot({
  telemetry = null,
  ledgerView = null,
  registry = loadModelRegistry(),
  nowMs = Date.now(),
  anchorPolicy = 'prefer_subscription',
  degradedFamilies = new Set(),
  abilityResiduals = null,
  quotaBurnMedians = null,
  enabledPools = null,
  adapterFingerprints = undefined,
  enforceVerification = true,
  canaryStats = null
} = {}) {
  const reg = registry || { schemaVersion: 2, verifiedAt: new Date(nowMs).toISOString().slice(0, 10), staleAfterDays: 14, retired: [], nonAtomicPatterns: ['orchestrator'], families: {} };
  const verifiedMs = Date.parse(reg.verifiedAt);
  const staleDays = Number.isFinite(reg.staleAfterDays) ? reg.staleAfterDays : 14;
  const registryStale = !Number.isFinite(verifiedMs) || (nowMs - verifiedMs) > staleDays * 86400000;
  const degraded = degradedFamilies instanceof Set ? new Set(degradedFamilies) : new Set(degradedFamilies || []);
  if (Array.isArray(ledgerView?.degradedFamilies)) {
    for (const fid of ledgerView.degradedFamilies) {
      if (typeof fid === 'string' && !isForbiddenKey(fid)) degraded.add(fid);
    }
  }
  const resolvedResiduals = abilityResiduals ?? ledgerView?.abilityResiduals ?? {};
  const resolvedBurnMedians = quotaBurnMedians ?? ledgerView?.quotaBurnMedians ?? {};
  const resolvedCanaryStats = canaryStats ?? ledgerView?.canaryStats ?? {};
  let resolvedFingerprints = adapterFingerprints;
  if (resolvedFingerprints === undefined) {
    try { resolvedFingerprints = require('./adapters.cjs').allAdapterFingerprints(); } catch { resolvedFingerprints = null; }
  }
  const allowPartner = enabledPools
    ? (enabledPools instanceof Set ? enabledPools.has('agyPartner') : Array.isArray(enabledPools) ? enabledPools.includes('agyPartner') : Boolean(enabledPools.agyPartner))
    : process.env.ROUTELAB_AGY_PARTNER === '1';

  const poolSpecs = [
    { poolId: 'agy', adapterId: 'agy', budgetGroupId: 'agy', kind: 'subscription', quotaMode: 'live', tel: telemetry?.agy },
    ...(allowPartner ? [{ poolId: 'agyPartner', adapterId: 'agy', budgetGroupId: 'agy_partner', kind: 'subscription', quotaMode: 'live', tel: telemetry?.agy }] : []),
    { poolId: 'codex', adapterId: 'codex', budgetGroupId: 'codex', kind: 'subscription', quotaMode: 'live', tel: telemetry?.codex },
    { poolId: 'dsh', adapterId: 'dsh', budgetGroupId: 'dsh', kind: 'subscription', quotaMode: 'ledger', tel: telemetry?.dsh },
    { poolId: 'mcode', adapterId: 'mcode', budgetGroupId: 'mcode', kind: 'subscription', quotaMode: 'ledger', tel: telemetry?.mcode }
  ];

  const pools = {};
  const allPendingModels = [];
  for (const spec of poolSpecs) {
    const tel = spec.tel;
    const isPartner = spec.poolId === 'agyPartner';
    const rawModels = Array.isArray(tel?.models) ? tel.models : [];
    const modelCatalog = Array.isArray(tel?.modelCatalog) ? tel.modelCatalog : [];
    const windows = isPartner ? partnerWindowsOf(telemetry) : (Array.isArray(tel?.windows) ? tel.windows : []);

    let protocolCheck = null;
    if (spec.adapterId === 'agy') {
      const caps = tel?.capabilities || {};
      protocolCheck = {
        headless: Boolean(caps.structured),
        disableToolsVerified: Boolean(caps.structured),
        officialUsageReceipt: Boolean(caps.structured && caps.model)
      };
    } else if (spec.adapterId === 'codex') {
      const ok = tel?.state === 'ok';
      protocolCheck = {
        headless: ok,
        disableToolsVerified: ok,
        officialUsageReceipt: ok
      };
    } else if (spec.adapterId === 'dsh') {
      const caps = tel?.capabilities || {};
      protocolCheck = tel?.protocolCheck || {
        headless: Boolean(caps.headless ?? caps.structured),
        disableToolsVerified: Boolean(caps.patch ?? caps.structured),
        officialUsageReceipt: Boolean(caps.json ?? caps.structured)
      };
    } else if (spec.adapterId === 'mcode') {
      const caps = tel?.capabilities || {};
      protocolCheck = tel?.protocolCheck || {
        headless: Boolean(caps.headless ?? caps.structured),
        disableToolsVerified: Boolean((caps.lightweight && caps.noPtc) || caps.structured),
        officialUsageReceipt: Boolean((caps.headless && caps.schema) || caps.structured)
      };
    }

    const filtered = filterPoolModels({
      poolId: spec.poolId,
      adapterId: spec.adapterId,
      rawModels,
      modelCatalog,
      protocolCheck: tel ? protocolCheck : null,
      registry: reg,
      degradedFamilies: degraded,
      adapterFingerprints: resolvedFingerprints,
      enforceVerification,
      canaryStats: resolvedCanaryStats
    });

    const bgId = ledgerView?.poolGroups?.[spec.poolId] || spec.budgetGroupId;
    const bg = ledgerView?.budgetGroups?.[bgId] || null;
    const pw = ledgerView?.pools?.[spec.poolId] || null;
    const frozen = Boolean(
      bg?.frozen ||
      ledgerView?.blockedGroups?.includes(bgId) ||
      ledgerView?.blocked?.includes(spec.poolId)
    );
    const remaining = {
      calls: pw?.remaining?.calls ?? bg?.remaining?.calls ?? null,
      tokens: pw?.remaining?.tokens ?? bg?.remaining?.tokens ?? null
    };
    if (bg?.remaining?.calls != null && remaining.calls != null) remaining.calls = Math.min(remaining.calls, bg.remaining.calls);
    if (bg?.remaining?.tokens != null && remaining.tokens != null) remaining.tokens = Math.min(remaining.tokens, bg.remaining.tokens);

    const poolWindowOk = spec.quotaMode === 'ledger'
      ? tel?.state === 'ok'
      : (tel?.state === 'ok' && windows.length > 0 && !windows.some(w => (w.minutes === 300 || w.minutes === 10080) && w.remaining <= 0));
    const userEnabled = enabledPools
      ? (enabledPools instanceof Set ? enabledPools.has(spec.poolId) : Array.isArray(enabledPools) ? enabledPools.includes(spec.poolId) : enabledPools[spec.poolId] !== false)
      : true;
    const enabled = Boolean(userEnabled && !frozen && poolWindowOk && filtered.active.length > 0);

    for (const pm of filtered.pendingEvaluation) {
      allPendingModels.push(pm);
    }

    pools[spec.poolId] = {
      poolId: spec.poolId,
      adapterId: spec.adapterId,
      budgetGroupId: bgId,
      kind: spec.kind,
      quotaMode: spec.quotaMode,
      enabled,
      frozen,
      windows: windows.map(w => ({
        minutes: w.minutes,
        remaining: w.remaining,
        reset: w.reset ?? null,
        ...(w.group ? { group: w.group } : {})
      })),
      remaining,
      activeFamilies: filtered.active,
      standbyFamilies: filtered.standby,
      excluded: filtered.excluded,
      pendingEvaluation: filtered.pendingEvaluation
    };
  }

  return {
    schemaVersion: 2,
    nowMs,
    anchorPolicy,
    registryVerifiedAt: reg.verifiedAt,
    registryStale,
    pools,
    budgetGroups: ledgerView?.budgetGroups ? JSON.parse(JSON.stringify(ledgerView.budgetGroups)) : {},
    workflowBudget: ledgerView?.workflow?.remaining
      ? { calls: ledgerView.workflow.remaining.calls ?? null, tokens: ledgerView.workflow.remaining.tokens ?? null }
      : { calls: null, tokens: null },
    abilityResiduals: resolvedResiduals ? JSON.parse(JSON.stringify(resolvedResiduals)) : {},
    quotaBurnMedians: resolvedBurnMedians ? JSON.parse(JSON.stringify(resolvedBurnMedians)) : {},
    canaryStats: resolvedCanaryStats ? JSON.parse(JSON.stringify(resolvedCanaryStats)) : {},
    adapterFingerprints: resolvedFingerprints ? { ...resolvedFingerprints } : null,
    pendingEvaluation: {
      models: allPendingModels,
      clis: Array.isArray(telemetry?.pendingEvaluation?.clis) ? [...telemetry.pendingEvaluation.clis] : []
    }
  };
}

// Recompute Gate 1-4 for only a single (poolId, slot) partition and merge back into a cloned snapshot.
function recalculatePartition({
  prevSnapshot,
  poolId,
  slot,
  telemetry = null,
  ledgerView = null,
  registry = loadModelRegistry(),
  nowMs = Date.now(),
  adapterFingerprints = undefined,
  enforceVerification = true,
  canaryStats = null
} = {}) {
  if (!prevSnapshot || !prevSnapshot.pools || !Object.hasOwn(prevSnapshot.pools, poolId)) {
    return buildRoutingSnapshot({ telemetry, ledgerView, registry, nowMs, adapterFingerprints, enforceVerification, canaryStats });
  }
  const next = JSON.parse(JSON.stringify(prevSnapshot));
  const full = buildRoutingSnapshot({
    telemetry,
    ledgerView,
    registry,
    nowMs,
    anchorPolicy: prevSnapshot.anchorPolicy || 'prefer_subscription',
    adapterFingerprints,
    enforceVerification,
    canaryStats
  });
  const targetPool = next.pools[poolId];
  const freshPool = full.pools[poolId];
  if (!targetPool || !freshPool) return next;
  const keepOtherSlot = x => x.slot !== slot;
  const isTargetSlot = x => x.slot === slot;
  targetPool.activeFamilies = [...(targetPool.activeFamilies || []).filter(keepOtherSlot), ...(freshPool.activeFamilies || []).filter(isTargetSlot)];
  targetPool.standbyFamilies = [...(targetPool.standbyFamilies || []).filter(keepOtherSlot), ...(freshPool.standbyFamilies || []).filter(isTargetSlot)];
  const freshSlotFamilyIds = new Set(Object.entries(registry?.families || {}).filter(([, f]) => f.slot === slot).map(([k]) => k));
  targetPool.excluded = [
    ...(targetPool.excluded || []).filter(e => !freshSlotFamilyIds.has(e.familyId || e.id)),
    ...(freshPool.excluded || []).filter(e => freshSlotFamilyIds.has(e.familyId || e.id))
  ];
  targetPool.enabled = Boolean(!targetPool.frozen && targetPool.activeFamilies.length > 0 && freshPool.enabled !== false);
  next.recalculatedPartition = { poolId, slot, at: new Date(nowMs).toISOString() };
  return next;
}

const crypto = require('node:crypto');
const FACTUAL_FAMILY_FIELDS = Object.freeze([
  'vendor', 'pool', 'adapterId', 'slugEncodedEffort', 'slot', 'status',
  'supersededBy', 'releaseDate', 'contextWindow', 'contextWindowWarningAt',
  'maxOutput', 'thinkingMode', 'efforts', 'defaultEffort', 'costPer1M',
  'peakSchedule', 'quotaWeight', 'outputVerbosity', 'specialties',
  'rawBenchmarks', 'evidenceConfidence', 'sources', 'belowBar'
]);

function buildFactRequests({ telemetry = null, registry = loadModelRegistry(), nowMs = Date.now() } = {}) {
  const reg = registry || {
    schemaVersion: 2,
    verifiedAt: new Date(nowMs).toISOString().slice(0, 10),
    staleAfterDays: 14,
    retired: [],
    nonAtomicPatterns: ['orchestrator'],
    families: {}
  };
  const staleAfterDays = Number.isFinite(reg.staleAfterDays) ? reg.staleAfterDays : 14;
  const verifiedMs = Date.parse(reg.verifiedAt);
  const ageDays = Number.isFinite(verifiedMs) ? Math.floor((nowMs - verifiedMs) / 86400000) : null;
  const registryStale = !Number.isFinite(verifiedMs) || (nowMs - verifiedMs) > staleAfterDays * 86400000;

  const pendingModels = [];
  const staleModels = [];
  const seenModel = new Set();
  for (const pm of Array.isArray(telemetry?.pendingEvaluation?.models) ? telemetry.pendingEvaluation.models : []) {
    if (!pm || typeof pm !== 'object' || isForbiddenKey(pm.familyId) || isForbiddenKey(pm.poolId)) continue;
    const key = String(pm.poolId || '') + ':' + String(pm.familyId || pm.modelId || '');
    if (seenModel.has(key)) continue;
    seenModel.add(key);
    const firstSeenMs = typeof pm.firstSeenAt === 'string' ? Date.parse(pm.firstSeenAt) : NaN;
    const isStale = Boolean(pm.stale === true || (Number.isFinite(firstSeenMs) && (nowMs - firstSeenMs) > PENDING_STALE_DAYS * 86400000));
    const item = {
      poolId: pm.poolId,
      modelId: pm.modelId,
      familyId: pm.familyId,
      ...(pm.firstSeenAt ? { firstSeenAt: pm.firstSeenAt } : {}),
      ...(Number.isSafeInteger(pm.seenCount) ? { seenCount: pm.seenCount } : {}),
      ...(isStale ? { stale: true } : {})
    };
    if (isStale) staleModels.push(item);
    else pendingModels.push(item);
  }
  const pendingClis = [];
  const staleClis = [];
  const seenCli = new Set();
  for (const pc of Array.isArray(telemetry?.pendingEvaluation?.clis) ? telemetry.pendingEvaluation.clis : []) {
    if (!pc || typeof pc !== 'object' || typeof pc.name !== 'string' || isForbiddenKey(pc.name)) continue;
    if (seenCli.has(pc.name)) continue;
    seenCli.add(pc.name);
    const firstSeenMs = typeof pc.firstSeenAt === 'string' ? Date.parse(pc.firstSeenAt) : NaN;
    const isStale = Boolean(pc.stale === true || (Number.isFinite(firstSeenMs) && (nowMs - firstSeenMs) > PENDING_STALE_DAYS * 86400000));
    const item = {
      name: pc.name,
      source: pc.source || 'local',
      disposition: 'pending_evaluation',
      ...(pc.firstSeenAt ? { firstSeenAt: pc.firstSeenAt } : {}),
      ...(Number.isSafeInteger(pc.seenCount) ? { seenCount: pc.seenCount } : {}),
      ...(isStale ? { stale: true } : {})
    };
    if (isStale) staleClis.push(item);
    else pendingClis.push(item);
  }

  const requests = [];
  if (registryStale) {
    requests.push({
      kind: 'leaderboard_refresh_request',
      readOnly: true,
      reason: 'registry_stale',
      registryVerifiedAt: reg.verifiedAt,
      staleAfterDays,
      ageDays,
      forbiddenFields: ['roleScores'],
      humanApplyCommand: 'node cli.cjs --apply-fact-proposal <proposal.json> --confirm-diff <diffDigest>'
    });
  }
  if (pendingModels.length > 0 || pendingClis.length > 0) {
    requests.push({
      kind: 'unknown_discovery_request',
      readOnly: true,
      pendingModels,
      pendingClis,
      requiredProtocolChecks: ['headless', 'disableToolsVerified', 'officialUsageReceipt'],
      forbiddenFields: ['roleScores'],
      humanApplyCommand: 'node cli.cjs --apply-fact-proposal <proposal.json> --confirm-diff <diffDigest>'
    });
  }
  const hasActionablePending = Boolean(registryStale || pendingModels.length > 0 || pendingClis.length > 0);
  return {
    registryVerifiedAt: reg.verifiedAt,
    staleAfterDays,
    registryStale,
    hasActionablePending,
    stalePending: { models: staleModels, clis: staleClis },
    requests
  };
}

function planFactProposalApply(proposal, currentRegistry = loadModelRegistry(), { ackAnomaly = false } = {}) {
  const baseReg = currentRegistry || {
    schemaVersion: 2,
    verifiedAt: '1970-01-01',
    staleAfterDays: 14,
    retired: [],
    nonAtomicPatterns: ['orchestrator'],
    families: {}
  };
  const res = validateFactProposal(proposal, baseReg);
  if (!res.ok || !res.protocolOk) {
    return {
      ok: false,
      errors: res.errors.length ? res.errors : ['protocol_check_failed'],
      protocolOk: Boolean(res.protocolOk),
      diff: res.diff,
      diffDigest: null,
      nextRegistry: null
    };
  }
  if (res.diff.anomalies.length > 0 && !ackAnomaly) {
    return {
      ok: false,
      anomalyBlocked: true,
      errors: ['检测到价格异常（偏离同槽位中位数 >3x 或 <0.1x），请核实后加 --ack-anomaly 显式确认。'],
      protocolOk: true,
      diff: res.diff,
      diffDigest: null,
      nextRegistry: null
    };
  }
  const nextRegistry = JSON.parse(JSON.stringify(baseReg));
  const retiredSet = new Set(nextRegistry.retired || []);
  const familyMap = new Map(Object.entries(nextRegistry.families || {}));
  for (const m of proposal.models) {
    const fid = m.familyId;
    const prev = familyMap.get(fid);
    const merged = prev ? JSON.parse(JSON.stringify(prev)) : {};
    for (const field of FACTUAL_FAMILY_FIELDS) {
      if (Object.hasOwn(m, field) && m[field] !== undefined) {
        merged[field] = JSON.parse(JSON.stringify(m[field]));
      }
    }
    if (!merged.vendor && typeof proposal.brand === 'string') merged.vendor = proposal.brand;
    if (!merged.adapterId && typeof proposal.cli === 'string') merged.adapterId = proposal.cli;
    if (!merged.pool && typeof proposal.cli === 'string') merged.pool = proposal.cli;
    const protocolChanged = !prev || PROTOCOL_IMPACT_FIELDS.some(k => JSON.stringify(prev[k]) !== JSON.stringify(merged[k]));
    if (protocolChanged || !merged.verification) {
      merged.verification = {
        status: 'unverified',
        stage: 'canary',
        adapterFingerprint: null,
        verifiedAt: null,
        probeSummary: null
      };
    }
    familyMap.set(fid, merged);
    if (merged.status === 'retired') retiredSet.add(fid);
  }
  nextRegistry.families = Object.fromEntries(familyMap);
  nextRegistry.retired = [...retiredSet];
  if (Date.parse(proposal.verifiedAt) > Date.parse(nextRegistry.verifiedAt)) {
    nextRegistry.verifiedAt = proposal.verifiedAt;
  }
  validateRegistry(nextRegistry);
  const diffDigest = crypto.createHash('sha256').update(JSON.stringify({
    baseVerifiedAt: baseReg.verifiedAt,
    proposalVerifiedAt: proposal.verifiedAt,
    diff: res.diff,
    nextRegistry
  })).digest('hex');
  return {
    ok: true,
    errors: [],
    protocolOk: true,
    diff: res.diff,
    diffDigest,
    nextRegistry
  };
}

module.exports = {
  SLOTS,
  STATUSES,
  THINKING_MODES,
  ALLOWED_EFFORTS,
  DISPOSITIONS,
  HARD_CAPABILITY_SPECIALTIES,
  CANONICAL_BENCHMARKS,
  PENDING_STALE_DAYS,
  benchmarkScoreOf,
  isForbiddenKey,
  validateRegistry,
  loadModelRegistry,
  parseAgyModelId,
  validateFactProposal,
  buildFactRequests,
  planFactProposalApply,
  filterPoolModels,
  buildRoutingSnapshot,
  recalculatePartition
};
