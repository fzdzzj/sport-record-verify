#!/usr/bin/env node
// Sports 收尾项 C：R5 双路径预注册期望机器校验器（零依赖 Node ESM）。
//
// 用法：
//   node scripts/regression/validate-r5-evidence.mjs --self-check
//   node scripts/regression/validate-r5-evidence.mjs --old-replay <独立复核根>/results/r5/replay-summary.json
//   node scripts/regression/validate-r5-evidence.mjs --evidence <new-candidate-dual-path-evidence.json>
//
// --old-replay 校验旧证据绑定（replay-summary + 同目录 precision-delta-summary + 独立复核根下
//   expected-table / regression-result / raw-assertions / 源脚本 SHA-256 与旧 730/731 不变量）。
// --evidence 校验主 Agent 合并后新候选产出的规范化双路径证据包（schema 见 README.md）。
//
// 本脚本只读，不启动任何服务、不写文件；退出码 0=全部通过，1=校验失败，2=用法/IO 错误。

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_EXPECTATIONS = path.join(SCRIPT_DIR, "r5-dual-path-expectations.json");

// 任务约定的不可变值：即使预期文件被误改，自检也会抓住。数值与
// r5-dual-path-expectations.json 保持镜像。
const REQUIRED = {
  scenarioId: "sar-paired-t04-s04",
  fixtureSha256: "398dd21482a3198ecdf1615b0ef23e04ebd0f08ffc82d24ed9ab1ff22bf1e2ec",
  fixtureBytes: 4399600,
  originalPoints: 1755,
  maxSampledPoints: 200,
  sampledCount: 200,
  uniqueIndexCount: 200,
  formula: "floor(i*(n-1)/(200-1))",
  sampledSeqSha256: "4b84714ae2bc5026478171bee5db5d544ce50fd5edbb2041d3fd7bdba8ed74a6",
  sourceOsmSha256: "6fb0f544fe1abae17079210f476905077465f1bb7c016e280c785572ebbb002f",
  edgeCount: 7676,
  trackEdgeCount: 55,
  roadDatasetId: "sports-roadnet:v1:70adbed0a66dc9d8d5d8874ea7052b19253ca7bddb249b4412ca8755962dc5af",
  paths: [
    {
      id: "direct-original-precision",
      sampled: 200,
      matched: 89,
      offRoad: 111,
      matchedRatio: 0.445,
      offRoadRatio: 0.555,
      detailContains: "off-road ratio 0.56 over 111/200 points, avg 38m, max 121m"
    },
    {
      id: "verify-db-decimal-10-6",
      sampled: 200,
      matched: 90,
      offRoad: 110,
      matchedRatio: 0.45,
      offRoadRatio: 0.55,
      detailContains: "off-road ratio 0.55 over 110/200 points, avg 38m, max 121m"
    }
  ],
  business: {
    status: 3,
    verdict: 2,
    verdictName: "REJECTED",
    score: 70,
    businessReasonCode: "RULE_HIT"
  }
};

export function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

function close(a, b, eps = 1e-9) {
  return typeof a === "number" && typeof b === "number"
    && Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= eps;
}

function push(checks, id, ok, detail) {
  const item = { id, ok: Boolean(ok) };
  if (detail !== undefined) item.detail = String(detail);
  checks.push(item);
  return Boolean(ok);
}

function failedCount(checks) {
  return checks.filter((c) => !c.ok).length;
}

function summarize(checks, extra = {}) {
  const failed = checks.filter((c) => !c.ok);
  return {
    ok: failed.length === 0,
    total: checks.length,
    passed: checks.length - failed.length,
    failedCount: failed.length,
    failed: failed.map((c) => c.id),
    ...extra,
    checks
  };
}

export function loadExpectations(file = DEFAULT_EXPECTATIONS) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function expectedPath(ex, id) {
  return (ex.paths || []).find((p) => p.id === id);
}

function readJsonFile(file, checks, id) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    push(checks, id, false, `${file}: ${error.message}`);
    return null;
  }
}

function sameList(a, b) {
  return Array.isArray(a) && Array.isArray(b) && JSON.stringify(a) === JSON.stringify(b);
}

function sortedRuleLevels(list) {
  return (Array.isArray(list) ? list : [])
    .map((h) => ({ rule: h.rule, level: h.level }))
    .sort((a, b) => String(a.rule).localeCompare(String(b.rule)));
}

/**
 * 自检预注册期望本身的完整性、任务约定值与内部数学一致性。
 * @returns {Array<{id:string, ok:boolean, detail?:string}>}
 */
export function checkExpectations(ex) {
  const c = [];
  push(c, "expectations.schemaVersion", ex.schemaVersion === 1, `actual=${ex.schemaVersion}`);
  push(c, "expectations.kind", ex.kind === "sports-r5-dual-path-expectations", `actual=${ex.kind}`);
  push(c, "expectations.phase", ex.phase === "PRE_STACK_PREREGISTERED", `actual=${ex.phase}`);
  push(c, "expectations.generatedAt", typeof ex.generatedAt === "string" && !Number.isNaN(Date.parse(ex.generatedAt)), `actual=${ex.generatedAt}`);
  push(c, "expectations.pathCount", Array.isArray(ex.paths) && ex.paths.length === 2, `actual=${ex.paths?.length}`);
  push(c, "expectations.preregisteredFrom.files", Array.isArray(ex.preregisteredFrom?.files) && ex.preregisteredFrom.files.length >= 9, `actual=${ex.preregisteredFrom?.files?.length}`);

  push(c, "mandated.fixture.scenarioId", ex.fixture?.scenarioId === REQUIRED.scenarioId, `actual=${ex.fixture?.scenarioId}`);
  push(c, "mandated.fixture.sha256", ex.fixture?.sha256 === REQUIRED.fixtureSha256, `actual=${ex.fixture?.sha256}`);
  push(c, "mandated.fixture.bytes", ex.fixture?.bytes === REQUIRED.fixtureBytes, `actual=${ex.fixture?.bytes}`);
  push(c, "mandated.fixture.originalPoints", ex.fixture?.originalPoints === REQUIRED.originalPoints, `actual=${ex.fixture?.originalPoints}`);

  const s = ex.sampling || {};
  push(c, "mandated.sampling.maxSampledPoints", s.maxSampledPoints === REQUIRED.maxSampledPoints, `actual=${s.maxSampledPoints}`);
  push(c, "mandated.sampling.originalPoints", s.originalPoints === REQUIRED.originalPoints, `actual=${s.originalPoints}`);
  push(c, "mandated.sampling.formula", s.formula === REQUIRED.formula, `actual=${s.formula}`);
  push(c, "mandated.sampling.sampledCount", s.sampledCount === REQUIRED.sampledCount, `actual=${s.sampledCount}`);
  push(c, "mandated.sampling.uniqueIndexCount", s.uniqueIndexCount === REQUIRED.uniqueIndexCount, `actual=${s.uniqueIndexCount}`);
  push(c, "mandated.sampling.sampledSeqSha256", s.sampledSeqSha256 === REQUIRED.sampledSeqSha256, `actual=${s.sampledSeqSha256}`);

  const road = ex.road || {};
  push(c, "mandated.road.sourceOsmSha256", road.sourceOsmSha256 === REQUIRED.sourceOsmSha256, `actual=${road.sourceOsmSha256}`);
  push(c, "mandated.road.edgeCount", road.edgeCount === REQUIRED.edgeCount, `actual=${road.edgeCount}`);
  push(c, "mandated.road.trackEdgeCount", road.trackEdgeCount === REQUIRED.trackEdgeCount, `actual=${road.trackEdgeCount}`);
  push(c, "mandated.road.roadDatasetId", road.roadDatasetId === REQUIRED.roadDatasetId, `actual=${road.roadDatasetId}`);
  push(c, "math.road.roadDatasetId", road.roadDatasetId === `sports-roadnet:v1:${road.edgeSetDigest}`, `digest=${road.edgeSetDigest}`);
  push(c, "math.road.sourceOsmLegacyDatasetVersion", road.sourceOsmLegacyDatasetVersion === `sha256:${road.sourceOsmSha256}`, `actual=${road.sourceOsmLegacyDatasetVersion}`);
  push(c, "math.r5.thresholds", ex.r5Rule?.softThreshold === 0.5 && ex.r5Rule?.hardThreshold === 0.8, `soft=${ex.r5Rule?.softThreshold} hard=${ex.r5Rule?.hardThreshold}`);

  for (const required of REQUIRED.paths) {
    const p = expectedPath(ex, required.id);
    if (!push(c, `mandated.${required.id}.exists`, Boolean(p))) continue;
    const m = p.mapmatch || {};
    push(c, `mandated.${required.id}.counts`,
      m.sampled === required.sampled && m.matched === required.matched && m.offRoad === required.offRoad,
      `sampled=${m.sampled} matched=${m.matched} offRoad=${m.offRoad}`);
    push(c, `mandated.${required.id}.ratios`,
      close(m.matchedRatio, required.matchedRatio, 1e-12) && close(m.offRoadRatio, required.offRoadRatio, 1e-12),
      `matchedRatio=${m.matchedRatio} offRoadRatio=${m.offRoadRatio}`);
    push(c, `mandated.${required.id}.r5Detail`, p.r5?.detailContains === required.detailContains, `actual=${p.r5?.detailContains}`);
    push(c, `mandated.${required.id}.r5Outcome`, p.r5?.outcome === "HIT" && p.r5?.level === "SOFT", `outcome=${p.r5?.outcome} level=${p.r5?.level}`);
    for (const field of Object.keys(REQUIRED.business)) {
      push(c, `mandated.${required.id}.business.${field}`, p.business?.[field] === REQUIRED.business[field], `actual=${p.business?.[field]}`);
    }

    // 内部一致性：计数相加、比例=计数/采样数、0.5 < offRoadRatio <= 0.8 推导 HIT SOFT。
    push(c, `math.${required.id}.countsSum`, m.matched + m.offRoad === m.sampled, `${m.matched}+${m.offRoad} vs ${m.sampled}`);
    push(c, `math.${required.id}.matchedRatio`, close(m.matchedRatio, m.matched / m.sampled, 1e-12), `${m.matched}/${m.sampled} vs ${m.matchedRatio}`);
    push(c, `math.${required.id}.offRoadRatio`, close(m.offRoadRatio, m.offRoad / m.sampled, 1e-12), `${m.offRoad}/${m.sampled} vs ${m.offRoadRatio}`);
    push(c, `math.${required.id}.softDerivation`,
      m.offRoadRatio > ex.r5Rule.softThreshold && m.offRoadRatio <= ex.r5Rule.hardThreshold && p.r5?.level === "SOFT",
      `offRoadRatio=${m.offRoadRatio} soft=${ex.r5Rule.softThreshold} hard=${ex.r5Rule.hardThreshold}`);
    push(c, `math.${required.id}.detailMatchesExpectedCounts`,
      p.r5?.detailContains?.includes(`${m.offRoad}/${m.sampled} points`) === true
        && p.r5?.detailContains?.includes(`ratio ${required.detailContains.split(" ")[2]} `) === true,
      `detail=${p.r5?.detailContains}`);
  }

  const declared = (ex.paths || []).map((p) => p.id).sort();
  push(c, "expectations.pathIds", JSON.stringify(declared) === JSON.stringify(REQUIRED.paths.map((p) => p.id).sort()), `actual=${declared.join(",")}`);
  return c;
}

/**
 * 校验独立复核旧证据文件未被改写（相对 preregisteredFrom.root 的 SHA-256/字节数）。
 */
export function verifyPreregisteredSources(ex) {
  const c = [];
  const root = ex.preregisteredFrom?.root;
  if (!push(c, "sources.root", typeof root === "string" && existsSync(root), `root=${root}`)) return c;
  for (const file of ex.preregisteredFrom.files) {
    const absolute = path.resolve(root, file.path);
    try {
      const buf = readFileSync(absolute);
      const hash = sha256(buf);
      push(c, `sources.${file.path}`,
        hash === file.sha256 && buf.length === file.bytes,
        `sha256=${hash} bytes=${buf.length}`);
    } catch (error) {
      push(c, `sources.${file.path}`, false, error.message);
    }
  }
  return c;
}

function checkCountsAgainstPath(checks, id, counts, expectedMapmatch, legacyRoadVersion, label) {
  const m = expectedMapmatch;
  push(checks, id,
    counts.sampled === m.sampled
      && counts.matched === m.matched
      && counts.offRoad === m.offRoad
      && close(counts.matchedRatio, m.matchedRatio, 1e-12)
      && close(counts.offRoadRatio, m.offRoadRatio, 1e-12)
      && counts.samplesWithNearbyRoad === m.samplesWithNearbyRoad
      && close(counts.avgOffRoadDistance, m.avgOffRoadDistanceMeters, 1e-6)
      && close(counts.maxOffRoadDistance, m.maxOffRoadDistanceMeters, 1e-6),
    `${label} sampled=${counts.sampled} matched=${counts.matched} offRoad=${counts.offRoad} matchedRatio=${counts.matchedRatio} offRoadRatio=${counts.offRoadRatio} nearby=${counts.samplesWithNearbyRoad} avg=${counts.avgOffRoadDistance} max=${counts.maxOffRoadDistance}`);
  if (legacyRoadVersion !== undefined) {
    push(checks, `${id}.legacyRoad`, counts.roadDatasetVersion === legacyRoadVersion, `roadDatasetVersion=${counts.roadDatasetVersion}`);
  }
}

/**
 * 校验旧结果：replay-summary.json（8 次配对回放）以及与独立复核根下旧 expected-table /
 * regression-result / raw-assertions / precision-delta-summary 的绑定关系。
 */
export function validateOldEvidence(ex, options = {}) {
  const c = [];
  const root = ex.preregisteredFrom?.root || "";
  const replayPath = options.replayPath || path.join(root, "results/r5/replay-summary.json");
  const deltaPath = options.precisionDeltaPath || path.join(path.dirname(replayPath), "precision-delta-summary.json");
  const legacyRoad = `sha256:${ex.road.sourceOsmSha256}`;
  const pathA = expectedPath(ex, "direct-original-precision");
  const pathB = expectedPath(ex, "verify-db-decimal-10-6");
  if (!pathA || !pathB) {
    push(c, "old.expectations.paths", false, "missing preregistered path");
    return c;
  }

  let replayRaw;
  try {
    replayRaw = readFileSync(replayPath);
  } catch (error) {
    push(c, "old.replay.read", false, `${replayPath}: ${error.message}`);
    return c;
  }
  const replayEntry = (ex.preregisteredFrom?.files || []).find((f) => f.path === "results/r5/replay-summary.json");
  push(c, "old.replay.sha256", !replayEntry || sha256(replayRaw) === replayEntry.sha256, `sha256=${sha256(replayRaw)} bytes=${replayRaw.length}`);
  let r;
  try {
    r = JSON.parse(replayRaw.toString("utf8"));
  } catch (error) {
    push(c, "old.replay.parse", false, error.message);
    return c;
  }

  push(c, "old.replay.scenarioId", r.scenarioId === ex.fixture.scenarioId, `actual=${r.scenarioId}`);
  push(c, "old.replay.fixtureSha256", r.fixtureSha256 === ex.fixture.sha256, `actual=${r.fixtureSha256}`);

  const s = r.sampling || {};
  push(c, "old.replay.sampling.maxSampledPoints", s.maxSampledPoints === ex.sampling.maxSampledPoints, `actual=${s.maxSampledPoints}`);
  push(c, "old.replay.sampling.total", s.total === ex.sampling.originalPoints, `actual=${s.total}`);
  push(c, "old.replay.sampling.sampledCount", s.sampledCount === ex.sampling.sampledCount, `actual=${s.sampledCount}`);
  push(c, "old.replay.sampling.uniqueSampleCount", s.uniqueSampleCount === ex.sampling.uniqueIndexCount, `actual=${s.uniqueSampleCount}`);
  push(c, "old.replay.sampling.firstLast", s.firstIndex === ex.sampling.firstIndex && s.lastIndex === ex.sampling.lastIndex, `first=${s.firstIndex} last=${s.lastIndex}`);
  push(c, "old.replay.sampling.sampledSeqSha256", s.sampledSeqSha256 === ex.sampling.sampledSeqSha256, `actual=${s.sampledSeqSha256}`);
  push(c, "old.replay.sampling.sampledCoordinatesOriginalSha256", s.sampledCoordinatesOriginalSha256 === ex.sampling.sampledCoordinatesOriginalSha256, `actual=${s.sampledCoordinatesOriginalSha256}`);
  push(c, "old.replay.sampling.sampledCoordinatesDbSha256", s.sampledCoordinatesDbSha256 === ex.sampling.sampledCoordinatesDbSha256, `actual=${s.sampledCoordinatesDbSha256}`);
  const normalizeFormula = (value) => String(value || "").toLowerCase().replace(/\s+/g, "").replace(/^index=/, "");
  push(c, "old.replay.sampling.formula",
    normalizeFormula(s.formula).includes(normalizeFormula(ex.sampling.formula)),
    `replay=${s.formula} expected=${ex.sampling.formula}`);

  const pi = r.precisionInputCheck || {};
  const epi = pathB.evidenceBasis.precisionInput;
  const expectedSqlType = pathB.evidenceBasis.dbLatLngSqlType;
  push(c, "old.precisionInput.dbLatLngSqlType", pi.dbLatLngSqlType === expectedSqlType && expectedSqlType === "DECIMAL(10,6)", `actual=${pi.dbLatLngSqlType} expected=${expectedSqlType}`);
  push(c, "old.precisionInput.points", pi.pointsOriginal === epi.pointsOriginal && pi.pointsDb === epi.pointsDb, `orig=${pi.pointsOriginal} db=${pi.pointsDb}`);
  push(c, "old.precisionInput.orderTs", pi.seqOrderIdentical === true && pi.tsIdentical === true, `seq=${pi.seqOrderIdentical} ts=${pi.tsIdentical}`);
  push(c, "old.precisionInput.maxAbsLatDiffDeg", close(pi.maxAbsLatDiffDeg, epi.maxAbsLatDiffDeg, 1e-18), `actual=${pi.maxAbsLatDiffDeg}`);
  push(c, "old.precisionInput.maxAbsLngDiffDeg", close(pi.maxAbsLngDiffDeg, epi.maxAbsLngDiffDeg, 1e-18), `actual=${pi.maxAbsLngDiffDeg}`);
  push(c, "old.precisionInput.maxMismatchAgainstOriginalToFixed6", pi.maxMismatchAgainstOriginalToFixed6 === epi.maxMismatchAgainstOriginalToFixed6, `actual=${pi.maxMismatchAgainstOriginalToFixed6}`);
  push(c, "old.precisionInput.onlyChangedFields", sameList(pi.onlyChangedFields, epi.onlyChangedFields), `actual=${JSON.stringify(pi.onlyChangedFields)}`);
  push(c, "old.precisionInput.changedScale", pi.changedScale === epi.changedScale, `actual=${pi.changedScale}`);

  const requestHashes = r.requestHashes || {};
  for (const [key, expected] of Object.entries(ex.oldReplayRequestHashes || {})) {
    push(c, `old.replay.requestHashes.${key}`,
      requestHashes[key]?.bytes === expected.bytes && requestHashes[key]?.sha256 === expected.sha256,
      `bytes=${requestHashes[key]?.bytes} sha256=${requestHashes[key]?.sha256}`);
  }

  const mappings = {
    "direct-original-precision": { countsField: "originalFullCounts", derivedKey: "original" },
    "verify-db-decimal-10-6": { countsField: "dbFullCounts", derivedKey: "db" }
  };
  for (const p of ex.paths) {
    const mapping = mappings[p.id];
    if (!mapping) continue;
    const counts = r[mapping.countsField] || {};
    checkCountsAgainstPath(c, `old.replay.${p.id}.fullCounts`, counts, p.mapmatch, legacyRoad, "fullCounts");

    const expectedCallCounts = p.evidenceBasis.oldReplayCalls || {};
    const keys = Object.keys(expectedCallCounts);
    const calls = (r.calls || []).filter((call) => keys.includes(call.key));
    const actualCallCounts = {};
    for (const key of keys) actualCallCounts[key] = calls.filter((call) => call.key === key).length;
    push(c, `old.replay.${p.id}.callCounts`,
      keys.every((key) => actualCallCounts[key] === expectedCallCounts[key]),
      `actual=${JSON.stringify(actualCallCounts)} expected=${JSON.stringify(expectedCallCounts)}`);
    push(c, `old.replay.${p.id}.callsPresent`, calls.length > 0, `count=${calls.length}`);

    let callsOk = calls.length > 0;
    let requestBindingOk = calls.length > 0;
    let roadBindingOk = calls.length > 0;
    const callFailures = [];
    for (const call of calls) {
      const cc = call.counts || {};
      const ok = call.http === 200 && call.response?.code === 0
        && cc.sampled === p.mapmatch.sampled
        && cc.matched === p.mapmatch.matched
        && cc.offRoad === p.mapmatch.offRoad
        && close(cc.matchedRatio, p.mapmatch.matchedRatio, 1e-12)
        && close(cc.offRoadRatio, p.mapmatch.offRoadRatio, 1e-12)
        && cc.samplesWithNearbyRoad === p.mapmatch.samplesWithNearbyRoad
        && close(cc.avgOffRoadDistance, p.mapmatch.avgOffRoadDistanceMeters, 1e-6)
        && close(cc.maxOffRoadDistance, p.mapmatch.maxOffRoadDistanceMeters, 1e-6);
      if (!ok) callsOk = false;
      const rh = requestHashes[call.key];
      if (!(rh && rh.sha256 === call.request?.sha256 && rh.bytes === call.request?.bytes)) requestBindingOk = false;
      if (cc.roadDatasetVersion !== legacyRoad) roadBindingOk = false;
      if (!ok) callFailures.push(`${call.key}:http=${call.http},code=${call.response?.code},matched=${cc.matched},offRoad=${cc.offRoad},roads=${cc.roadDatasetVersion}`);
    }
    push(c, `old.replay.${p.id}.callCountsMatch`, callsOk, callFailures.join(" | ") || `${calls.length} calls consistent`);
    push(c, `old.replay.${p.id}.callRequestHashes`, requestBindingOk, `checked=${calls.length}`);
    push(c, `old.replay.${p.id}.callLegacyRoad`, roadBindingOk, `expected=${legacyRoad}`);

    const d = (r.derived || {})[mapping.derivedKey] || {};
    push(c, `old.replay.${p.id}.derived`,
      d.sampled === p.mapmatch.sampled
        && d.matched === p.mapmatch.matched
        && d.offRoad === p.mapmatch.offRoad
        && d.offRoadRatioDisplay === p.evidenceBasis.derivedDisplay
        && d.expectedDetailFragment === p.evidenceBasis.derivedDetailFragment,
      `display=${d.offRoadRatioDisplay} fragment=${d.expectedDetailFragment}`);
    push(c, `old.replay.${p.id}.detailContainsDerived`,
      typeof d.expectedDetailFragment === "string" && p.r5.detailContains.includes(d.expectedDetailFragment),
      `detailContains=${p.r5.detailContains}`);
  }
  push(c, "old.replay.callsTotal", r.calls?.length === 8, `actual=${r.calls?.length}`);

  const frozen = r.expectedFromFrozenTable || {};
  const fm = frozen.mapmatch || {};
  push(c, "old.replay.frozenTable.mapmatch",
    fm.sampledPoints === pathA.mapmatch.sampled
      && fm.totalPoints === ex.fixture.originalPoints
      && fm.matchedPoints === pathA.mapmatch.matched
      && fm.offRoadPoints === pathA.mapmatch.offRoad
      && close(fm.matchedRatio, pathA.mapmatch.matchedRatio, 1e-12)
      && close(fm.offRoadRatio, pathA.mapmatch.offRoadRatio, 1e-12)
      && fm.samplesWithNearbyRoad === pathA.mapmatch.samplesWithNearbyRoad,
    `sampled=${fm.sampledPoints} total=${fm.totalPoints} matched=${fm.matchedPoints} offRoad=${fm.offRoadPoints}`);
  const frozenHits = frozen.hits || [];
  push(c, "old.replay.frozenTable.hits",
    frozenHits.some((h) => h.rule === "R5_OFFROAD" && h.level === "SOFT")
      && frozenHits.some((h) => h.rule === "R4_DISTANCE" && h.level === "SOFT"),
    JSON.stringify(frozenHits));

  // 旧 expected-table：原样 89/111、0.445/0.555、SOFT/HIT、REJECTED/2/70。
  const expectedTableEntry = (ex.preregisteredFrom?.files || []).find((f) => f.path.endsWith("expected-table.json"));
  if (expectedTableEntry) {
    const table = readJsonFile(path.join(root, expectedTableEntry.path), c, "old.expectedTable.read");
    if (table) {
      const scenario = (table.scenarios || []).find((x) => x.id === ex.fixture.scenarioId);
      const te = scenario?.expected || {};
      push(c, "old.expectedTable.scenario", Boolean(scenario), `scenario=${scenario?.id}`);
      push(c, "old.expectedTable.mapmatch",
        te.mapmatch?.sampledPoints === pathA.mapmatch.sampled
          && te.mapmatch?.totalPoints === ex.fixture.originalPoints
          && te.mapmatch?.matchedPoints === pathA.mapmatch.matched
          && te.mapmatch?.offRoadPoints === pathA.mapmatch.offRoad
          && close(te.mapmatch?.matchedRatio, pathA.mapmatch.matchedRatio, 1e-12)
          && close(te.mapmatch?.offRoadRatio, pathA.mapmatch.offRoadRatio, 1e-12),
        `matched=${te.mapmatch?.matchedPoints} offRoad=${te.mapmatch?.offRoadPoints} ratio=${te.mapmatch?.offRoadRatio}`);
      push(c, "old.expectedTable.r5",
        te.r5Outcome === "HIT" && te.r5Level === "SOFT"
          && te.ruleOutcomes?.R5_OFFROAD === "HIT"
          && (te.hits || []).some((h) => h.rule === "R5_OFFROAD" && h.level === "SOFT"),
        `outcome=${te.r5Outcome} level=${te.r5Level}`);
      push(c, "old.expectedTable.business",
        te.status === pathA.business.status && te.verdict === pathA.business.verdict
          && te.score === pathA.business.score && te.businessReasonCode === pathA.business.businessReasonCode,
        `status=${te.status} verdict=${te.verdict} score=${te.score} reason=${te.businessReasonCode}`);
      push(c, "old.expectedTable.legacyRoad", te.roadDatasetVersion === legacyRoad, `actual=${te.roadDatasetVersion}`);
    }
  } else {
    push(c, "old.expectedTable.entry", false, "preregisteredFrom missing expected-table.json");
  }

  // 旧 regression-result：730/731 原样，verify 实际 110/0.55 原样，不是绿。
  const regressionEntry = (ex.preregisteredFrom?.files || []).find((f) => f.path.endsWith("regression-result.json"));
  if (regressionEntry) {
    const regression = readJsonFile(path.join(root, regressionEntry.path), c, "old.regression.read");
    if (regression) {
      const inv = ex.oldEvidenceInvariants.regression;
      const summary = regression.summary || {};
      const a = summary.assertions || {};
      push(c, "old.regression.summary",
        summary.scenariosTotal === inv.scenariosTotal
          && summary.scenariosPassed === inv.scenariosPassed
          && summary.scenariosFailed === inv.scenariosFailed
          && a.total === inv.assertionsTotal
          && a.passed === inv.assertionsPassed
          && a.failed === inv.assertionsFailed,
        `scenarios=${summary.scenariosPassed}/${summary.scenariosTotal} assertions=${a.passed}/${a.total} failed=${a.failed}`);
      const result = (regression.results || []).find((x) => x.id === ex.fixture.scenarioId);
      const api = result?.api || {};
      const r5Hit = (api.hits || []).find((h) => h.rule === "R5_OFFROAD");
      push(c, "old.regression.apiR5Detail",
        r5Hit?.detail === ex.oldEvidenceInvariants.verifiedR5DetailFromOldRun
          && r5Hit?.level === "SOFT"
          && r5Hit?.detail.includes(pathB.r5.detailContains),
        `detail=${r5Hit?.detail} level=${r5Hit?.level}`);
      push(c, "old.regression.apiTerminal",
        api.status === pathB.business.status
          && api.verdict === pathB.business.verdict
          && api.score === pathB.business.score
          && api.businessReasonCode === pathB.business.businessReasonCode,
        `status=${api.status} verdict=${api.verdict} score=${api.score} reason=${api.businessReasonCode}`);
      const dm = result?.directMapMatch?.data || {};
      const expectedDm = ex.oldEvidenceInvariants.directMapmatchOldRun;
      push(c, "old.regression.directOriginal",
        dm.sampledPoints === expectedDm.sampledPoints
          && dm.totalPoints === expectedDm.totalPoints
          && close(dm.matchedRatio, expectedDm.matchedRatio, 1e-12)
          && close(dm.offRoadRatio, expectedDm.offRoadRatio, 1e-12)
          && dm.samplesWithNearbyRoad === expectedDm.samplesWithNearbyRoad,
        `sampled=${dm.sampledPoints} total=${dm.totalPoints} matchedRatio=${dm.matchedRatio} offRoadRatio=${dm.offRoadRatio}`);
      push(c, "old.regression.directLegacyRoad", dm.roadDatasetVersion === legacyRoad, `actual=${dm.roadDatasetVersion}`);
    }
  } else {
    push(c, "old.regression.entry", false, "preregisteredFrom missing regression-result.json");
  }

  // 旧 raw-assertions：唯一失败就是原 0.56/111 期望 vs 实际 0.55/110。
  const rawEntry = (ex.preregisteredFrom?.files || []).find((f) => f.path.endsWith("raw-assertions.json"));
  if (rawEntry) {
    const raw = readJsonFile(path.join(root, rawEntry.path), c, "old.rawAssertions.read");
    if (raw) {
      const inv = ex.oldEvidenceInvariants;
      const summary = raw.summary || {};
      push(c, "old.rawAssertions.summary",
        summary.total === inv.regression.assertionsTotal
          && summary.passed === inv.regression.assertionsPassed
          && summary.failed === inv.regression.assertionsFailed,
        `total=${summary.total} passed=${summary.passed} failed=${summary.failed}`);
      const failed = (raw.assertions || []).filter((a) => !a.passed);
      push(c, "old.rawAssertions.singleFailure",
        failed.length === 1 && failed[0]?.id === inv.onlyFailedAssertion.id,
        `failed=${failed.map((a) => a.id).join(",")}`);
      const first = failed[0] || {};
      push(c, "old.rawAssertions.originalExpectedActual",
        first.expected?.contains === inv.onlyFailedAssertion.expectedContains
          && first.expected?.level === inv.onlyFailedAssertion.expectedLevel
          && first.actual?.detail === inv.onlyFailedAssertion.actualDetail
          && first.actual?.level === inv.onlyFailedAssertion.actualLevel
          && first.passed === false,
        `expected=${first.expected?.contains} actual=${first.actual?.detail}`);
    }
  } else {
    push(c, "old.rawAssertions.entry", false, "preregisteredFrom missing raw-assertions.json");
  }

  // 逐点精度证据：唯一跨阈值点与 17.591752mm 变化。
  const delta = readJsonFile(deltaPath, c, "old.delta.read");
  if (delta) {
    const eb = pathB.evidenceBasis;
    const deltas = eb.sampledCoordinateDeltas;
    const crossing = eb.thresholdCrossing;
    push(c, "old.delta.sampled",
      delta.sampled === deltas.sampled
        && delta.anyDistanceChanged === deltas.anyDistanceChanged
        && close(delta.maxAbsDeltaMeters, deltas.maxAbsDeltaMeters, 1e-9)
        && close(delta.meanAbsDeltaMeters, deltas.meanAbsDeltaMeters, 1e-9),
      `sampled=${delta.sampled} changed=${delta.anyDistanceChanged} max=${delta.maxAbsDeltaMeters} mean=${delta.meanAbsDeltaMeters}`);
      const crossings = delta.crossings || [];
    push(c, "old.delta.singleCrossing", crossings.length === crossing.count && crossings.length === 1, `count=${crossings.length}`);
    const x = crossings[0] || {};
    push(c, "old.delta.crossingIdentity",
      x.i === crossing.sampleIndex && x.seq === crossing.seq && x.mo === crossing.originalMatched && x.mb === crossing.dbMatched && x.cross === true,
      `sampleIndex=${x.i} seq=${x.seq} mo=${x.mo} mb=${x.mb} cross=${x.cross}`);
    push(c, "old.delta.crossingDistances",
      close(x.o, crossing.originalDistanceMeters, 1e-9)
        && close(x.b, crossing.dbDistanceMeters, 1e-9)
        && close(x.d, Math.abs(crossing.deltaMeters), 1e-9)
        && close(Math.abs(crossing.deltaMeters) * 1000, crossing.deltaMagnitudeMm, 1e-6),
      `o=${x.o} b=${x.b} d=${x.d}`);
    push(c, "old.delta.crossingCoords",
      x.lat === crossing.originalLat && x.lng === crossing.originalLng
        && x.dlat === crossing.dbLat && x.dlng === crossing.dbLng,
      `orig=(${x.lat},${x.lng}) db=(${x.dlat},${x.dlng})`);
  }

  return c;
}

function pickNumber(obj, ...keys) {
  for (const key of keys) {
    if (typeof obj?.[key] === "number") return obj[key];
  }
  return undefined;
}

function pathEntry(bundle, id) {
  const paths = bundle?.paths;
  if (Array.isArray(paths)) return paths.find((p) => p.id === id);
  return paths?.[id];
}

/**
 * 校验新候选证据包（规范 schema 见 scripts/regression/README.md）。
 */
export function validateEvidenceBundle(ex, bundle) {
  const c = [];
  push(c, "evidence.schemaVersion", bundle.schemaVersion === 1, `actual=${bundle.schemaVersion}`);
  push(c, "evidence.kind", bundle.kind === "sports-r5-dual-path-evidence", `actual=${bundle.kind}`);
  push(c, "evidence.scenarioId", bundle.scenarioId === ex.fixture.scenarioId, `actual=${bundle.scenarioId}`);
  push(c, "evidence.fixtureSha256", bundle.fixtureSha256 === ex.fixture.sha256, `actual=${bundle.fixtureSha256}`);

  const s = bundle.sampling || {};
  push(c, "evidence.sampling.maxSampledPoints", s.maxSampledPoints === ex.sampling.maxSampledPoints, `actual=${s.maxSampledPoints}`);
  push(c, "evidence.sampling.originalPoints", s.originalPoints === ex.sampling.originalPoints, `actual=${s.originalPoints}`);
  push(c, "evidence.sampling.sampledCount", s.sampledCount === ex.sampling.sampledCount, `actual=${s.sampledCount}`);
  push(c, "evidence.sampling.uniqueIndexCount", s.uniqueIndexCount === ex.sampling.uniqueIndexCount, `actual=${s.uniqueIndexCount}`);
  push(c, "evidence.sampling.sampledSeqSha256", s.sampledSeqSha256 === ex.sampling.sampledSeqSha256, `actual=${s.sampledSeqSha256}`);
  if (s.firstIndex !== undefined || s.lastIndex !== undefined) {
    push(c, "evidence.sampling.firstLast", s.firstIndex === ex.sampling.firstIndex && s.lastIndex === ex.sampling.lastIndex, `first=${s.firstIndex} last=${s.lastIndex}`);
  }

  for (const p of ex.paths) {
    const e = pathEntry(bundle, p.id);
    if (!push(c, `evidence.${p.id}.present`, Boolean(e))) continue;

    if (e.scenarioId !== undefined) push(c, `evidence.${p.id}.scenarioId`, e.scenarioId === ex.fixture.scenarioId, `actual=${e.scenarioId}`);
    if (e.fixtureSha256 !== undefined) push(c, `evidence.${p.id}.fixtureSha256`, e.fixtureSha256 === ex.fixture.sha256, `actual=${e.fixtureSha256}`);

    const mm = e.mapmatch || {};
    const sampled = pickNumber(mm, "sampled", "sampledPoints");
    const matched = pickNumber(mm, "matched", "matchedPoints");
    const offRoad = pickNumber(mm, "offRoad", "offRoadPoints");
    const matchedRatio = pickNumber(mm, "matchedRatio");
    const offRoadRatio = pickNumber(mm, "offRoadRatio");
    const em = p.mapmatch;
    push(c, `evidence.${p.id}.mapmatch.counts`,
      sampled === em.sampled && matched === em.matched && offRoad === em.offRoad,
      `sampled=${sampled} matched=${matched} offRoad=${offRoad}`);
    push(c, `evidence.${p.id}.mapmatch.ratios`,
      close(matchedRatio, em.matchedRatio, 1e-12) && close(offRoadRatio, em.offRoadRatio, 1e-12),
      `matchedRatio=${matchedRatio} offRoadRatio=${offRoadRatio}`);
    push(c, `evidence.${p.id}.mapmatch.ratioMath`,
      typeof sampled === "number" && sampled > 0
        && close(matchedRatio, matched / sampled, 1e-12)
        && close(offRoadRatio, offRoad / sampled, 1e-12),
      `${matched}/${sampled}=${matched / sampled} ${offRoad}/${sampled}=${offRoad / sampled}`);
    if (mm.samplesWithNearbyRoad !== undefined) {
      push(c, `evidence.${p.id}.mapmatch.samplesWithNearbyRoad`, mm.samplesWithNearbyRoad === em.samplesWithNearbyRoad, `actual=${mm.samplesWithNearbyRoad}`);
    }
    if (mm.avgOffRoadDistanceMeters !== undefined || mm.avgOffRoadDistance !== undefined) {
      push(c, `evidence.${p.id}.mapmatch.avgOffRoadDistance`, close(pickNumber(mm, "avgOffRoadDistanceMeters", "avgOffRoadDistance"), em.avgOffRoadDistanceMeters, 1e-6), `actual=${pickNumber(mm, "avgOffRoadDistanceMeters", "avgOffRoadDistance")}`);
    }
    if (mm.maxOffRoadDistanceMeters !== undefined || mm.maxOffRoadDistance !== undefined) {
      push(c, `evidence.${p.id}.mapmatch.maxOffRoadDistance`, close(pickNumber(mm, "maxOffRoadDistanceMeters", "maxOffRoadDistance"), em.maxOffRoadDistanceMeters, 1e-6), `actual=${pickNumber(mm, "maxOffRoadDistanceMeters", "maxOffRoadDistance")}`);
    }
    if (mm.httpStatus !== undefined || mm.code !== undefined) {
      push(c, `evidence.${p.id}.mapmatch.http`, mm.httpStatus === p.mapmatch.httpStatus && mm.code === p.mapmatch.code, `http=${mm.httpStatus} code=${mm.code}`);
    }

    const r5 = e.r5 || {};
    const detail = r5.detail ?? r5.detailContains ?? "";
    push(c, `evidence.${p.id}.r5.outcomeLevel`, r5.outcome === "HIT" && r5.level === "SOFT", `outcome=${r5.outcome} level=${r5.level}`);
    push(c, `evidence.${p.id}.r5.detail`, typeof detail === "string" && detail.includes(p.r5.detailContains), `detail=${detail}`);
    push(c, `evidence.${p.id}.r5.detailMustNotContain`,
      (p.r5.detailMustNotContain || []).every((bad) => !detail.includes(bad)),
      `forbidden=${JSON.stringify(p.r5.detailMustNotContain || [])}`);

    const b = e.business || {};
    const eb = p.business;
    push(c, `evidence.${p.id}.business`,
      b.status === eb.status && b.verdict === eb.verdict && b.verdictName === eb.verdictName
        && b.score === eb.score && b.businessReasonCode === eb.businessReasonCode,
      `status=${b.status} verdict=${b.verdict} verdictName=${b.verdictName} score=${b.score} reason=${b.businessReasonCode}`);
    if (b.businessReasonLabel !== undefined) {
      push(c, `evidence.${p.id}.business.businessReasonLabel`, b.businessReasonLabel === eb.businessReasonLabel, `actual=${b.businessReasonLabel}`);
    }
    if (b.ruleOutcomes !== undefined) {
      push(c, `evidence.${p.id}.business.ruleOutcomes`, JSON.stringify(b.ruleOutcomes) === JSON.stringify(eb.ruleOutcomes), JSON.stringify(b.ruleOutcomes));
    }
    if (b.hits !== undefined) {
      push(c, `evidence.${p.id}.business.hits`,
        JSON.stringify(sortedRuleLevels(b.hits)) === JSON.stringify(sortedRuleLevels(eb.hits)),
        JSON.stringify(sortedRuleLevels(b.hits)));
    }

    const road = e.road || {};
    push(c, `evidence.${p.id}.road.roadDatasetId`, road.roadDatasetId === ex.road.roadDatasetId, `actual=${road.roadDatasetId}`);
    push(c, `evidence.${p.id}.road.sourceOsmSha256`, road.sourceOsmSha256 === ex.road.sourceOsmSha256, `actual=${road.sourceOsmSha256}`);
  }
  return c;
}

function usage() {
  return [
    "Usage:",
    "  node scripts/regression/validate-r5-evidence.mjs --self-check",
    "  node scripts/regression/validate-r5-evidence.mjs --old-replay <.../results/r5/replay-summary.json>",
    "  node scripts/regression/validate-r5-evidence.mjs --evidence <dual-path-evidence-bundle.json>",
    "Options: --expectations <file>  --precision-delta <file>  --json  --help",
    "",
    "Exit codes: 0 = all checks passed, 1 = check failed, 2 = usage/IO error."
  ].join("\n");
}

function parseArgs(argv) {
  const out = { json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") out.json = true;
    else if (arg === "--self-check") out.selfCheck = true;
    else if (arg === "--help" || arg === "-h") out.help = true;
    else if (["--old-replay", "--precision-delta", "--evidence", "--expectations"].includes(arg)) {
      const value = argv[++i];
      if (!value) throw new Error(`${arg} requires a path`);
      out[arg.slice(2).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] = value;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return out;
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`[usage] ${error.message}\n${usage()}`);
    process.exitCode = 2;
    return;
  }
  if (opts.help) {
    console.log(usage());
    return;
  }
  if (!opts.selfCheck && !opts.oldReplay && !opts.evidence) {
    console.error(usage());
    process.exitCode = 2;
    return;
  }

  let ex;
  try {
    ex = loadExpectations(opts.expectations ? path.resolve(opts.expectations) : DEFAULT_EXPECTATIONS);
  } catch (error) {
    console.error(`[io] cannot read expectations: ${error.message}`);
    process.exitCode = 2;
    return;
  }

  const checks = [];
  checks.push(...checkExpectations(ex));
  if (opts.oldReplay) {
    checks.push(...verifyPreregisteredSources(ex));
    checks.push(...validateOldEvidence(ex, {
      replayPath: path.resolve(opts.oldReplay),
      precisionDeltaPath: opts.precisionDelta ? path.resolve(opts.precisionDelta) : undefined
    }));
  }
  if (opts.evidence) {
    let bundle;
    try {
      bundle = JSON.parse(readFileSync(path.resolve(opts.evidence), "utf8"));
    } catch (error) {
      push(checks, "evidence.read", false, `${opts.evidence}: ${error.message}`);
    }
    if (bundle) checks.push(...validateEvidenceBundle(ex, bundle));
  }

  const mode = opts.oldReplay ? "old-replay" : opts.evidence ? "new-candidate-evidence" : "self-check";
  const payload = summarize(checks, {
    mode,
    generatedAt: new Date().toISOString(),
    expectationsFile: opts.expectations ? path.resolve(opts.expectations) : DEFAULT_EXPECTATIONS
  });
  if (opts.json) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    for (const check of checks) {
      console.log(`${check.ok ? "PASS" : "FAIL"} ${check.id}${check.detail !== undefined ? ` :: ${check.detail}` : ""}`);
    }
    console.log(`\n${payload.ok ? "OK" : "FAILED"} mode=${mode}: ${payload.passed}/${payload.total} checks passed, ${payload.failedCount} failed`);
    if (!payload.ok) console.log(`Failed checks: ${payload.failed.join(", ")}`);
  }
  process.exitCode = payload.ok ? 0 : 1;
}

const isMain = process.argv[1]
  && path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();
if (isMain) main();
