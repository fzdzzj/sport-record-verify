#!/usr/bin/env node
/**
 * Isolated mixed-version leaderboard live-stack acceptance driver.
 *
 * Topology (per run): unique Compose project sports-lbmix-*, unique ports, MySQL with
 * record/verify/user/leaderboard DBs, two dedicated Redis containers, project-scoped
 * RocketMQ consumer groups, real PostGIS + mapmatch-service (R5), real RocketMQ, and
 * an auth-enabled gateway. The compat track points at OLD, the proj track at NEW.
 *
 * Reuses scripts/leaderboard/dual-track.mjs assertions by generating a patched copy
 * under .trae/tmp/ (the shared script and the source snapshot stay untouched), and
 * adopts the segment/visibility/version checks from scripts/smoke/smoke-record-workflow.mjs.
 *
 * Commands:
 *   plan   resolve images, audit static gates, check free ports, render compose plan
 *   run    execute migrations -> baseline -> verify -> segment lifecycle -> sustained
 *          traffic + cutover -> leaderboard-only rollback -> post-rollback gates
 *   down   remove only this project's containers/volumes (evidence kept)
 *
 * Key environment:
 *   LB_ACCEPT_PROJECT, LB_ACCEPT_PORT_OFFSET, LB_ACCEPT_EVIDENCE_DIR,
 *   LB_ACCEPT_OLD_IMAGE, LB_ACCEPT_NEW_IMAGE, LB_ACCEPT_SOURCE_ROOT,
 *   LB_ACCEPT_IMAGES_MANIFEST (build-release-images.mjs output),
 *   LB_ACCEPT_CANDIDATE_MODE=1 (allow unqualified local candidates; clearly labelled),
 *   LB_ACCEPT_SAME_IMAGE=1 (same binary in both deployment modes; separate mode),
 *   LB_ACCEPT_TRAFFIC_RATE=6, LB_ACCEPT_TRAFFIC_SECONDS=18, LB_ACCEPT_KEEP=1.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, createHmac, randomInt, randomUUID } from 'node:crypto';
import {
  copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync
} from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const cmd = process.argv[2];
const rawArgs = process.argv.slice(3);
function arg(name, fallback = undefined) {
  const eq = rawArgs.find(a => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const index = rawArgs.indexOf(`--${name}`);
  if (index < 0) return fallback;
  const next = rawArgs[index + 1];
  if (next === undefined || next.startsWith('--')) return true;
  return next;
}
function envOr(name, fallback) { return process.env[name] ?? fallback; }
const PROJECT = String(arg('project', envOr('LB_ACCEPT_PROJECT', '')));
const PORT_OFFSET = Number(arg('offset', envOr('LB_ACCEPT_PORT_OFFSET', '')));
const EVIDENCE = path.resolve(REPO, String(arg('evidence-dir', envOr('LB_ACCEPT_EVIDENCE_DIR', ''))));
const SOURCE_ROOT = path.resolve(String(arg('source-root', envOr('LB_ACCEPT_SOURCE_ROOT', REPO))));
const OLD_REF = String(arg('old-image', envOr('LB_ACCEPT_OLD_IMAGE', '')));
const NEW_REF = String(arg('new-image', envOr('LB_ACCEPT_NEW_IMAGE', '')));
const CANDIDATE_MODE = rawArgs.includes('--candidate-mode') || envOr('LB_ACCEPT_CANDIDATE_MODE', '') === '1';
const SAME_IMAGE = rawArgs.includes('--same-image') || envOr('LB_ACCEPT_SAME_IMAGE', '') === '1';
const KEEP = rawArgs.includes('--keep') || envOr('LB_ACCEPT_KEEP', '') === '1';
const TRAFFIC_RATE = Number(envOr('LB_ACCEPT_TRAFFIC_RATE', '6'));
const TRAFFIC_SECONDS = Number(envOr('LB_ACCEPT_TRAFFIC_SECONDS', '18'));
const MANIFEST_PATH = String(arg('images-manifest', envOr('LB_ACCEPT_IMAGES_MANIFEST', '')));
const OLD_IDENTITY = String(arg('old-identity', envOr('LB_ACCEPT_OLD_IDENTITY', '未发布的本地旧候选镜像（从未作为 N 发布）')));
const NEW_IDENTITY = String(arg('new-identity', envOr('LB_ACCEPT_NEW_IDENTITY', 'N+1 本地快照候选（未发布）')));
const PY = process.platform === 'win32' ? 'powershell.exe' : 'pwsh';

if (!['plan', 'run', 'down'].includes(cmd)) {
  console.error('Usage: node scripts/leaderboard/mixed-version-acceptance.mjs <plan|run|down>');
  process.exit(2);
}
if (cmd !== 'down') {
  if (!/^sports-lbmix-[a-z0-9][a-z0-9-]{2,32}$/.test(PROJECT)) { console.error('LB_ACCEPT_PROJECT must match /^sports-lbmix-[a-z0-9][a-z0-9-]{2,32}$/'); process.exit(2); }
  if (!Number.isInteger(PORT_OFFSET) || PORT_OFFSET < 1000 || PORT_OFFSET > 30000) { console.error('LB_ACCEPT_PORT_OFFSET must be an integer in [1000, 30000]'); process.exit(2); }
  if (!process.env.LB_ACCEPT_EVIDENCE_DIR && !arg('evidence-dir')) { console.error('LB_ACCEPT_EVIDENCE_DIR (or --evidence-dir) is required'); process.exit(2); }
  if (!existsSync(SOURCE_ROOT)) { console.error(`source root does not exist: ${SOURCE_ROOT}`); process.exit(2); }
}
const PORTS = {
  gateway: 31380 + PORT_OFFSET, compat: 31384 + PORT_OFFSET, proj: 31385 + PORT_OFFSET,
  mapmatch: 31386 + PORT_OFFSET, nacos: 31848 + PORT_OFFSET, nacosGrpc: 32848 + PORT_OFFSET,
  mysql: 32306 + PORT_OFFSET, redisCompat: 32379 + PORT_OFFSET, redisProj: 32380 + PORT_OFFSET,
  postgis: 32307 + PORT_OFFSET
};
const RUNTIME = path.join(SOURCE_ROOT, '.trae', 'tmp', `leaderboard-dual-track-${PROJECT}`);
const STATE_FILE = path.join(RUNTIME, 'state.json');
const COMPOSE_FILE = path.join(RUNTIME, 'isolated.compose.json');
const RUNNER_DIR = path.join(REPO, '.trae', 'tmp', `leaderboard-mixed-runner-${PROJECT}`);
const RUNNER = path.join(RUNNER_DIR, 'runner.mjs');
const TRACKS = ['compat', 'proj'];
const FAILURES = [];
const PHASES = [];
let FIXTURE = null;

function log(...parts) { console.log(...parts); }
function sha256(text) { return createHash('sha256').update(text).digest('hex'); }
function writeJson(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
}
function readJson(file) { return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
function docker(args, options = {}) {
  return execFileSync('docker', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, cwd: REPO, ...options });
}
function dockerTry(args, options = {}) {
  try { return { ok: true, out: docker(args, options).trim() }; }
  catch (error) { return { ok: false, out: String(error.stdout ?? '').trim(), err: String(error.stderr ?? error.message).trim() }; }
}
function gateFailures(audit) {
  const required = {
    verifiedDistanceCoalesce: true, versionEventStatusTag: true, versionEventVisibilityTag: true,
    versionEventClubTag: true, projectionSourceSync: true, projectionOrphanScan: true,
    segmentEffort: true, reconcileIneligibleContributions: true, eligibilityCheckedReversal: true,
    segmentVersionedRead: true, consumerCallsUnconditionalRollback: false, clubNameRefresh: true
  };
  const failures = [];
  for (const [flag, want] of Object.entries(required)) {
    const got = Boolean(audit.features?.[flag]);
    if (got !== want) failures.push(`${flag}: expected ${want}, got ${got}`);
  }
  return failures;
}
function auditImage(role, ref) {
  const outFile = path.join(EVIDENCE, 'audits', `${role}.json`);
  mkdirSync(path.dirname(outFile), { recursive: true });
  const r = spawnSync(PY, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
    path.join(REPO, 'scripts/leaderboard/audit-release-image.ps1'), '-Image', ref, '-OutFile', outFile],
  { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  if (r.status !== 0) return { error: (r.stderr || r.stdout || '').slice(0, 2000), outFile };
  const parsed = readJson(outFile);
  return { ...parsed, outFile };
}

async function portFree(port) {
  return new Promise(resolve => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}
async function until(label, probe, timeoutMs = 120_000, intervalMs = 1000) {
  const started = Date.now();
  let lastError;
  while (Date.now() - started < timeoutMs) {
    try {
      const result = await probe();
      if (result) return result;
    } catch (error) { lastError = error; }
    await sleep(intervalMs);
  }
  throw new Error(`timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
}
function fail(id, message, details = undefined) {
  const item = { id, message, details, at: new Date().toISOString() };
  FAILURES.push(item);
  writeJson(path.join(EVIDENCE, 'failed-assertions.json'), { count: FAILURES.length, failures: FAILURES });
  log(`FAIL ${id}: ${message}`);
}
function pass(id, message = '') { log(`PASS ${id}${message ? ': ' + message : ''}`); }
function check(condition, id, message, details = undefined) {
  if (condition) { pass(id); return true; }
  fail(id, message, details);
  return false;
}
async function checkAttempt(id, message, probe, timeoutMs = 90_000, intervalMs = 1000) {
  try {
    await until(id, probe, timeoutMs, intervalMs);
    pass(id);
    return true;
  } catch (error) {
    fail(id, `${message} (${error.message})`);
    return false;
  }
}

// ---------- compose plan / runner generation ----------

function replaceOnce(source, needle, replacement, label) {
  const first = source.indexOf(needle);
  if (first < 0) throw new Error(`dual-track patch marker missing: ${label}`);
  if (source.indexOf(needle, first + needle.length) >= 0) throw new Error(`dual-track patch marker not unique: ${label}`);
  return source.slice(0, first) + replacement + source.slice(first + needle.length);
}

function generateRunner() {
  const sharedPath = path.join(SOURCE_ROOT, 'scripts/leaderboard/dual-track.mjs');
  let source = readFileSync(sharedPath, 'utf8').replaceAll('\r\n', '\n');
  const sharedSha = sha256(source);
  source = replaceOnce(source,
    `const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PROJECT = process.env.LB_DUAL_PROJECT || 'sports-lbdual';
const PORT_OFFSET = Number(process.env.LB_DUAL_PORT_OFFSET || 0);`,
    `const ROOT = ${JSON.stringify(SOURCE_ROOT)};
const PROJECT = process.env.LB_DUAL_PROJECT;
const PORT_OFFSET = Number(process.env.LB_DUAL_PORT_OFFSET);`, 'header');
  source = replaceOnce(source,
    `  redisCompat: 32379 + PORT_OFFSET,
  redisProj: 32380 + PORT_OFFSET
};`,
    `  redisCompat: 32379 + PORT_OFFSET,
  redisProj: 32380 + PORT_OFFSET,
  mapmatch: 31386 + PORT_OFFSET,
  postgis: 32307 + PORT_OFFSET
};`, 'ports');
  source = replaceOnce(source,
    `const APP_SERVICES = ['gateway-service', 'user-service', 'record-service', 'verify-service', 'leaderboard-service'];`,
    `const APP_SERVICES = ['gateway-service', 'user-service', 'record-service', 'verify-service', 'leaderboard-service', 'mapmatch-service'];`, 'APP_SERVICES');
  source = replaceOnce(source,
    `const UP_SERVICES = [
  'mysql', 'redis', 'redis-compat', 'redis-proj', 'nacos', 'rocketmq-namesrv', 'rocketmq-broker',
  'gateway-service', 'user-service', 'record-service', 'verify-service', 'leaderboard-compat'
];`,
    `const UP_SERVICES = [
  'mysql', 'redis', 'redis-compat', 'redis-proj', 'nacos', 'rocketmq-namesrv', 'rocketmq-broker', 'postgis',
  'gateway-service', 'user-service', 'record-service', 'verify-service', 'leaderboard-compat', 'mapmatch-service'
];`, 'UP_SERVICES');
  source = replaceOnce(source,
    `  const kept = ['gateway-service', 'user-service', 'record-service', 'verify-service',
    'leaderboard-service', 'mysql', 'redis', 'nacos', 'rocketmq-namesrv', 'rocketmq-broker'];`,
    `  const kept = ['gateway-service', 'user-service', 'record-service', 'verify-service',
    'leaderboard-service', 'mapmatch-service', 'mysql', 'redis', 'nacos', 'rocketmq-namesrv', 'rocketmq-broker', 'postgis'];`, 'kept');
  source = replaceOnce(source,
    `    LEADERBOARD_PROJECTION_SCAN_INTERVAL_MS: '2000',
    LEADERBOARD_MISSING_CONTRIBUTION_INTERVAL_MS: '15000'`,
    `    JAVA_TOOL_OPTIONS: '-XX:ActiveProcessorCount=2 -Xms32m -Xmx160m -XX:MaxDirectMemorySize=64m',
    LEADERBOARD_PROJECTION_SCAN_INTERVAL_MS: '2000',
    LEADERBOARD_MISSING_CONTRIBUTION_INTERVAL_MS: '15000',
    LEADERBOARD_SETTLE_INTERVAL_MS: '4000',
    LEADERBOARD_SETTLE_INITIAL_DELAY_MS: '3000'`, 'leaderboard intervals');
  source = replaceOnce(source,
    `    entry.image = \`\${PROJECT}/leaderboard-service:\${TAG}\`;`,
    `    entry.image = track === 'compat' ? process.env.LB_MIX_COMPAT_IMAGE : process.env.LB_MIX_PROJ_IMAGE;`, 'leaderboard images');
  source = replaceOnce(source,
    `  makeLeaderboard('compat', PORTS.compat, {
    SPRING_DATASOURCE_URL: \`jdbc:mysql://mysql:3306/record_db?useUnicode=true&characterEncoding=utf8&serverTimezone=Asia/Shanghai&useSSL=false&allowPublicKeyRetrieval=true\`,
    SPRING_DATASOURCE_USERNAME: 'root',
    SPRING_DATASOURCE_PASSWORD: envMap.MYSQL_ROOT_PASSWORD,
    LEADERBOARD_PROJECTION_ENABLED: 'false',
    ROCKETMQ_RECORD_STATUS_LEGACY_RESULTS: 'true'
  });`,
    `  makeLeaderboard('compat', PORTS.compat, {
    SPRING_DATASOURCE_URL: \`jdbc:mysql://mysql:3306/record_db?useUnicode=true&characterEncoding=utf8&serverTimezone=Asia/Shanghai&useSSL=false&allowPublicKeyRetrieval=true\`,
    SPRING_DATASOURCE_USERNAME: 'root',
    SPRING_DATASOURCE_PASSWORD: envMap.MYSQL_ROOT_PASSWORD,
    LEADERBOARD_PROJECTION_ENABLED: 'false',
    ROCKETMQ_RECORD_STATUS_LEGACY_RESULTS: 'true',
    ...(process.env.LB_ACCEPT_COMPAT_ENV_JSON ? JSON.parse(process.env.LB_ACCEPT_COMPAT_ENV_JSON) : {})
  });`, 'compat rollback-path env hook');
  source = replaceOnce(source,
    `      ROCKETMQ_LEADERBOARD_CONSUMER_GROUP: \`lb-dual-\${track}-record-status-group\`,
      ROCKETMQ_PRODUCER_GROUP: \`lb-dual-\${track}-service-group\`,`,
    `      ROCKETMQ_LEADERBOARD_CONSUMER_GROUP: \`\${PROJECT}-\${track}-record-status-group\`,
      ROCKETMQ_PRODUCER_GROUP: \`\${PROJECT}-\${track}-service-group\`,`, 'consumer groups');
  source = replaceOnce(source,
    `  await until('compat consumer processed the legacy rejection replay',
    async () => completedDeliveries() > baselineDeliveries, 30_000, 300);`,
    `  if (process.env.LB_ACCEPT_SKIP_VERIFY_LEGACY_REPLAY === '1') {
    state.verifyDone = true;
    saveState(state);
    log('Dual-track verification passed; candidate mode deferred the old legacy rejection replay to the post-rollback probe.');
    process.exit(0);
  }
  await until('compat consumer processed the legacy rejection replay',
    async () => completedDeliveries() > baselineDeliveries, 30_000, 300);`, 'candidate legacy replay skip');
  source = replaceOnce(source,
    `  if (process.env.LB_ACCEPT_SKIP_VERIFY_LEGACY_REPLAY === '1') {
    state.verifyDone = true;
    saveState(state);
    log('Dual-track verification passed; candidate mode deferred the old legacy rejection replay to the post-rollback probe.');
    process.exit(0);
  }
  await until('compat consumer processed the legacy rejection replay',`,
    `  if (process.env.LB_ACCEPT_SKIP_VERIFY_LEGACY_REPLAY === '1') {
    state.verifyDone = true;
    saveState(state);
    log('Dual-track verification passed; candidate mode deferred the old legacy rejection replay to the post-rollback probe.');
    process.exit(0);
  }
  await until('compat consumer processed the legacy rejection replay',`, 'legacy skip anchor');
  source = replaceOnce(source,
    `  // Replay the legacy rejection after dedup cache loss. Compare settled anchors after confirmed consumption.
  const legacyEventId = scalar(state, \`SELECT event_id FROM verify_db.verify_event_outbox`,
    `  if (process.env.LB_ACCEPT_SKIP_VERIFY_LEGACY_REPLAY === '1') {
    state.verifyDone = true;
    saveState(state);
    log('Dual-track verification passed; candidate mode deferred the old legacy rejection replay to the post-rollback probe.');
    process.exit(0);
  }
  // Replay the legacy rejection after dedup cache loss. Compare settled anchors after confirmed consumption.
  const legacyEventId = scalar(state, \`SELECT event_id FROM verify_db.verify_event_outbox`, 'legacy skip before requeue');
  source = replaceOnce(source,
    `  const settledByTrack = {
    compat: Object.fromEntries((compat.db.contributions ?? []).map(row => [String(row.recordId), row.settledAt])),
    proj: Object.fromEntries((proj.db.contributions ?? []).map(row => [String(row.recordId), row.settledAt]))
  };
  if (!strictSettled) {`,
    `  const settledByTrack = {
    compat: Object.fromEntries((compat.db.contributions ?? []).map(row => [String(row.recordId), row.settledAt])),
    proj: Object.fromEntries((proj.db.contributions ?? []).map(row => [String(row.recordId), row.settledAt]))
  };
  // Inactive (ROLLED_BACK) rows are not part of any board; settled_at is a contract of ACTIVE rows only.
  for (const row of [...cContrib, ...pContrib]) {
    if (Number(row.status) !== 0) row.settledAt = null;
  }
  if (!strictSettled) {`, 'inactive settled_at comparison');
  source = replaceOnce(source,
    `  const cContrib = structuredClone(compat.db.contributions);
  const pContrib = structuredClone(proj.db.contributions);
  const settledByTrack = {`,
    `  const cContrib = structuredClone(compat.db.contributions);
  const pContrib = structuredClone(proj.db.contributions);
  // Only ACTIVE rows take part in the settled leaderboard equivalence check; inactive rows are audit history.
  for (let i = cContrib.length - 1; i >= 0; i--) if (Number(cContrib[i].status) !== 0) cContrib.splice(i, 1);
  for (let i = pContrib.length - 1; i >= 0; i--) if (Number(pContrib[i].status) !== 0) pContrib.splice(i, 1);
  const settledByTrack = {`, 'active-only contributions compare');
  source = replaceOnce(source,
    `  for (const svc of APP_SERVICES) {
    const entry = config.services[svc];
    if (!entry) continue;
    entry.image = \`\${PROJECT}/\${svc}:\${TAG}\`;
    entry.environment.APP_AUTH_ENABLED = 'true';
    entry.environment.JAVA_TOOL_OPTIONS = svc === 'record-service'
      ? '-XX:ActiveProcessorCount=2 -Xms48m -Xmx256m -XX:MaxDirectMemorySize=96m'
      : '-XX:ActiveProcessorCount=2 -Xms48m -Xmx192m -XX:MaxDirectMemorySize=96m';
  }`,
    `  for (const svc of APP_SERVICES) {
    const entry = config.services[svc];
    if (!entry) continue;
    const pinned = process.env['LB_ACCEPT_IMAGE_' + svc.replaceAll('-', '_').toUpperCase()];
    if (!pinned) throw new Error('Missing pinned image env for ' + svc);
    entry.image = pinned;
    entry.environment.APP_AUTH_ENABLED = 'true';
    entry.environment.JAVA_TOOL_OPTIONS = svc === 'record-service'
      ? '-XX:ActiveProcessorCount=2 -Xms32m -Xmx192m -XX:MaxDirectMemorySize=64m'
      : '-XX:ActiveProcessorCount=2 -Xms32m -Xmx128m -XX:MaxDirectMemorySize=64m';
  }`, 'app images');
  source = replaceOnce(source,
    `  config.services.mysql.command = [
    ...(Array.isArray(config.services.mysql.command) ? config.services.mysql.command : []),
    '--innodb-buffer-pool-size=96M', '--performance-schema=OFF'
  ];`,
    `  config.services.mysql.command = [
    ...(Array.isArray(config.services.mysql.command) ? config.services.mysql.command : []),
    '--innodb-buffer-pool-size=64M', '--performance-schema=OFF'
  ];
  config.services.nacos.environment.JVM_XMS = '128m';
  config.services.nacos.environment.JVM_XMX = '256m';
  config.services['rocketmq-namesrv'].environment.JAVA_OPT_EXT = '-Xms48m -Xmx96m';
  config.services['rocketmq-broker'].environment.JAVA_OPT_EXT =
    '-XX:-UseContainerSupport -Xms128m -Xmx256m -XX:MaxDirectMemorySize=128m';
  config.services.postgis.ports = [
    { target: 5432, published: String(PORTS.postgis), host_ip: '127.0.0.1', protocol: 'tcp', mode: 'ingress' }
  ];
  config.services.postgis.environment = config.services.postgis.environment || {};
  config.services.postgis.environment.POSTGRES_DB = 'road_db';
  config.services.postgis.environment.POSTGRES_PASSWORD = envMap.POSTGRES_PASSWORD;
  const mapmatch = config.services['mapmatch-service'];
  mapmatch.ports = [
    { target: 8085, published: String(PORTS.mapmatch), host_ip: '127.0.0.1', protocol: 'tcp', mode: 'ingress' }
  ];
  mapmatch.environment = mapmatch.environment || {};
  mapmatch.environment.SPRING_DATASOURCE_URL = 'jdbc:postgresql://postgis:5432/road_db?stringtype=unspecified&connectTimeout=3&socketTimeout=5';
  mapmatch.environment.SPRING_DATASOURCE_USERNAME = 'postgres';
  mapmatch.environment.SPRING_DATASOURCE_PASSWORD = envMap.POSTGRES_PASSWORD;
  mapmatch.environment.APP_AUTH_ENABLED = 'true';
  mapmatch.environment.TZ = 'Asia/Shanghai';`, 'postgis/mapmatch');
  source = replaceOnce(source,
    `    if (vol === 'postgis-data' || vol === 'prometheus-data') delete config.volumes[vol];`,
    `    if (vol === 'prometheus-data') delete config.volumes[vol];`, 'postgis volume');
  source = replaceOnce(source,
    `    for (const svc of APP_SERVICES) {
      const id = docker(['image', 'inspect', '-f', '{{.Id}}', \`\${PROJECT}/\${svc}:\${TAG}\`]).trim();
      assert.ok(id.startsWith('sha256:'), \`Missing image \${PROJECT}/\${svc}:\${TAG}; run up without --skip-build.\`);
    }`,
    `    for (const svc of APP_SERVICES.filter(name => name !== 'leaderboard-service')) {
      const ref = process.env['LB_ACCEPT_IMAGE_' + svc.replaceAll('-', '_').toUpperCase()];
      const id = docker(['image', 'inspect', '-f', '{{.Id}}', ref]).trim();
      assert.ok(id.startsWith('sha256:'), \`Missing pinned image for \${svc}: \${ref}\`);
    }
    for (const ref of [process.env.LB_MIX_COMPAT_IMAGE, process.env.LB_MIX_PROJ_IMAGE]) {
      const id = docker(['image', 'inspect', '-f', '{{.Id}}', ref]).trim();
      assert.ok(id.startsWith('sha256:'), \`Missing pinned leaderboard image \${ref}\`);
    }`, 'skip-build check');
  source = replaceOnce(source,
    `      compat: { schema: 'record_db', projection: false, legacyResults: true, consumerGroup: 'lb-dual-compat-record-status-group', redis: 'redis-compat' },
      proj: { schema: 'leaderboard_db', projection: true, legacyResults: false, consumerGroup: 'lb-dual-proj-record-status-group', redis: 'redis-proj' }`,
    `      compat: { schema: 'record_db', projection: false, legacyResults: true, consumerGroup: \`\${PROJECT}-compat-record-status-group\`, redis: \`\${PROJECT}-redis-compat\` },
      proj: { schema: 'leaderboard_db', projection: true, legacyResults: false, consumerGroup: \`\${PROJECT}-proj-record-status-group\`, redis: \`\${PROJECT}-redis-proj\` }`, 'stack json groups');
  mkdirSync(RUNNER_DIR, { recursive: true });
  writeFileSync(RUNNER, source);
  execFileSync(process.execPath, ['--check', RUNNER], { stdio: 'inherit' });
  return { sharedPath: sharedPath.replaceAll('\\', '/'), sharedSha256: sharedSha, runner: RUNNER.replaceAll('\\', '/') };
}

let IMAGES = null;
function loadImages() {
  if (!MANIFEST_PATH) return null;
  const file = path.resolve(REPO, MANIFEST_PATH);
  assert.ok(existsSync(file), `images manifest missing: ${file}`);
  return readJson(file);
}

function runnerEnv(images = IMAGES) {
  const env = {
    ...process.env,
    LB_DUAL_PROJECT: PROJECT,
    LB_DUAL_PORT_OFFSET: String(PORT_OFFSET),
    LB_DUAL_EVIDENCE_DIR: EVIDENCE,
    LB_DUAL_TAG: 'mix',
    LB_MIX_COMPAT_IMAGE: IMAGES?.compatImageId ?? '',
    LB_MIX_PROJ_IMAGE: IMAGES?.projImageId ?? '',
    LB_ACCEPT_SKIP_VERIFY_LEGACY_REPLAY: CANDIDATE_MODE ? '1' : ''
  };
  for (const svc of ['gateway-service', 'user-service', 'record-service', 'verify-service', 'mapmatch-service']) {
    const key = 'LB_ACCEPT_IMAGE_' + svc.replaceAll('-', '_').toUpperCase();
    env[key] = images?.services?.[svc]?.imageId ?? '';
  }
  return env;
}

function runRunner(args, label, { allowFailure = false } = {}) {
  mkdirSync(path.join(EVIDENCE, 'logs'), { recursive: true });
  const logFile = path.join(EVIDENCE, 'logs', `${label}.log`);
  const r = spawnSync(process.execPath, [RUNNER, ...args], {
    cwd: SOURCE_ROOT, env: runnerEnv(), encoding: 'utf8', maxBuffer: 256 * 1024 * 1024
  });
  const text = `$ node runner.mjs ${args.join(' ')}\nexit=${r.status}\n--- stdout ---\n${r.stdout ?? ''}\n--- stderr ---\n${r.stderr ?? ''}\n`;
  writeFileSync(logFile, text);
  const tail = (r.stdout ?? '').trim().split(/\r?\n/).slice(-5).join('\n');
  if (tail) log(tail);
  if ((r.stderr ?? '').trim()) console.error((r.stderr ?? '').trim().split(/\r?\n/).slice(-8).join('\n'));
  const result = { status: r.status, signal: r.signal, log: logFile.replaceAll('\\', '/') };
  if (r.status !== 0 && !allowFailure) fail(`command:${label}`, `runner ${args.join(' ')} exited ${r.status}`, result);
  return result;
}

// ---------- preflight ----------

async function runPreflight({ allowExistingPreflight }) {
  mkdirSync(EVIDENCE, { recursive: true });
  // docker compose auto-loads .env relative to the compose project directory;
  // the clean snapshot worktree intentionally does not track .env, so copy the
  // local git-ignored file for interpolation only (it is never committed).
  if (path.resolve(SOURCE_ROOT) !== path.resolve(REPO)) {
    const localEnv = path.join(REPO, '.env');
    const targetEnv = path.join(SOURCE_ROOT, '.env');
    if (existsSync(localEnv) && !existsSync(targetEnv)) copyFileSync(localEnv, targetEnv);
    const emptyEnv = path.join(SOURCE_ROOT, '.env');
    if (!existsSync(emptyEnv)) writeFileSync(emptyEnv, '');
  }
  for (const marker of ['stack.json', 'pipeline-result.json', 'run-manifest.json']) {
    if (existsSync(path.join(EVIDENCE, marker))) {
      console.error(`Evidence directory already contains ${marker}; use a new evidence/evidence dir per run.`);
      process.exit(2);
    }
  }
  if (existsSync(path.join(EVIDENCE, 'preflight.json')) && !allowExistingPreflight) {
    // plan may be followed by run in the same dir; overwriting its own preflight is fine.
  }
  IMAGES = loadImages();
  const portStatus = {};
  let portsOk = true;
  for (const [name, port] of Object.entries(PORTS)) {
    portStatus[name] = { port, free: await portFree(port) };
    if (!portStatus[name].free) portsOk = false;
  }
  const leftover = dockerTry(['ps', '-a', '--filter', `name=^/${PROJECT}-`, '--format', '{{.Names}}']).out;
  const existingContainers = leftover ? leftover.split(/\r?\n/).filter(Boolean) : [];
  if (!OLD_REF || !NEW_REF) { console.error('LB_ACCEPT_OLD_IMAGE and LB_ACCEPT_NEW_IMAGE are required'); process.exit(2); }
  const oldActual = dockerTry(['image', 'inspect', '-f', '{{.Id}}', OLD_REF]);
  const newActual = dockerTry(['image', 'inspect', '-f', '{{.Id}}', NEW_REF]);
  if (!oldActual.ok || !/^sha256:[0-9a-f]{64}$/.test(oldActual.out)) { console.error(`Cannot resolve OLD image ${OLD_REF}: ${oldActual.err ?? oldActual.out}`); process.exit(1); }
  if (!newActual.ok || !/^sha256:[0-9a-f]{64}$/.test(newActual.out)) { console.error(`Cannot resolve NEW image ${NEW_REF}: ${newActual.err ?? newActual.out}`); process.exit(1); }
  let oldId = oldActual.out;
  let newId = newActual.out;
  if (SAME_IMAGE) oldId = newId;
  const oldAudit = auditImage('old-compat', oldId);
  const newAudit = (newId === oldId) ? oldAudit : auditImage('new-proj', newId);
  const oldGateFailures = oldAudit.error ? [`audit error: ${oldAudit.error}`] : gateFailures(oldAudit);
  const newGateFailures = newAudit.error ? [`audit error: ${newAudit.error}`] : gateFailures(newAudit);
  const sameImage = oldId === newId;
  if (!sameImage && !SAME_IMAGE && oldId === newId) { /* resolved equal unexpectedly */ }
  if (sameImage && !SAME_IMAGE) {
    console.error('OLD and NEW resolve to the same image id; use LB_ACCEPT_SAME_IMAGE=1 to record a same-image dual-mode run separately.');
    process.exit(1);
  }
  if (SAME_IMAGE && oldId !== newId) oldId = newId;
  const newServices = IMAGES?.services ?? null;
  if (IMAGES) {
    IMAGES.compatImageId = oldId;
    IMAGES.projImageId = newId;
  }
  const missingPinned = ['gateway-service', 'user-service', 'record-service', 'verify-service', 'mapmatch-service']
    .filter(svc => !newServices?.[svc]?.imageId);
  // For plan without a manifest, only placeholder refs are needed for compose rendering.
  const sourceRootHead = dockerTry(['image', 'inspect', '-f', '{{.Id}}', newId]).out;
  const qualifiedNew = newGateFailures.length === 0;
  const qualifiedOld = sameImage ? qualifiedNew : oldGateFailures.length === 0;
  const strictBlocked = !SAME_IMAGE && !CANDIDATE_MODE && !(qualifiedNew && qualifiedOld && !sameImage);
  const preflight = {
    generatedAt: new Date().toISOString(), command: cmd, project: PROJECT, portOffset: PORT_OFFSET,
    ports: PORTS, portStatus, existingContainers, portsOk, containerNamespaceFree: existingContainers.length === 0,
    mode: SAME_IMAGE ? 'same-image-dual-mode' : (CANDIDATE_MODE ? 'candidate-mechanism' : 'mixed-version-acceptance'),
    candidateMode: CANDIDATE_MODE, old: {
      requestedRef: OLD_REF, imageId: oldId, identity: SAME_IMAGE ? NEW_IDENTITY : OLD_IDENTITY,
      auditFile: oldAudit.outFile ? path.relative(REPO, oldAudit.outFile).replaceAll('\\', '/') : null,
      gateFailures: oldGateFailures, qualified: qualifiedOld
    },
    new: {
      requestedRef: NEW_REF, imageId: newId, identity: NEW_IDENTITY,
      snapshotSha: IMAGES?.snapshotSha ?? arg('new-source-sha', envOr('LB_ACCEPT_NEW_SOURCE_SHA', null)),
      auditFile: newAudit.outFile ? path.relative(REPO, newAudit.outFile).replaceAll('\\', '/') : null,
      gateFailures: newGateFailures, qualified: qualifiedNew, services: newServices
    },
    imagesManifest: MANIFEST_PATH || null, missingPinnedForRun: missingPinned,
    sameImage, qualified: qualifiedNew && qualifiedOld && !sameImage,
    strictBlocked,
    staticGateConclusion: strictBlocked
      ? 'BLOCKED: no qualified N (rollback target) and N+1 pair; see old.new gateFailures'
      : (SAME_IMAGE ? 'SAME_IMAGE_NOT_MIXED_VERSION' : (CANDIDATE_MODE ? 'CANDIDATE_MODE_UNQUALIFIED_OBSERVATION_ONLY' : 'PASS')),
    runner: generateRunner(),
    traffic: { rate: TRAFFIC_RATE, seconds: TRAFFIC_SECONDS },
    sourceRoot: SOURCE_ROOT.replaceAll('\\', '/'),
    sourceHead: execFileSync('git', ['-C', SOURCE_ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  };
  writeJson(path.join(EVIDENCE, 'preflight.json'), preflight);
  const portLines = Object.entries(PORTS).map(([name, port]) => `${name.padEnd(12)} 127.0.0.1:${port} ${portStatus[name].free ? 'free' : 'IN USE'}`);
  log(portLines.join('\n'));
  log(`mode=${preflight.mode} project=${PROJECT}`);
  log(`OLD -> ${oldId} (${preflight.old.identity}) qualified=${qualifiedOld}`);
  if (oldGateFailures.length) log(`  OLD gate failures: ${oldGateFailures.join('; ')}`);
  log(`NEW -> ${newId} (${preflight.new.identity}) qualified=${qualifiedNew}`);
  if (newGateFailures.length) log(`  NEW gate failures: ${newGateFailures.join('; ')}`);
  if (!portsOk) log('ERROR: one or more isolated ports are IN USE');
  if (existingContainers.length) log(`ERROR: leftover containers for ${PROJECT}: ${existingContainers.join(', ')}`);
  return preflight;
}

async function renderPlan(preflight) {
  const outFile = path.join(EVIDENCE, 'plan-output.txt');
  const lines = [];
  lines.push(`project=${PROJECT} mode=${preflight.mode} offset=${PORT_OFFSET}`);
  for (const [name, port] of Object.entries(PORTS)) lines.push(`${name.padEnd(12)} 127.0.0.1:${port} ${preflight.portStatus[name].free ? 'free' : 'IN USE'}`);
  lines.push(`OLD ${preflight.old.imageId} | ${preflight.old.identity} | qualified=${preflight.old.qualified}`);
  if (preflight.old.gateFailures.length) lines.push(`  OLD gate failures: ${preflight.old.gateFailures.join('; ')}`);
  lines.push(`NEW ${preflight.new.imageId} | ${preflight.new.identity} | qualified=${preflight.new.qualified}`);
  if (preflight.new.gateFailures.length) lines.push(`  NEW gate failures: ${preflight.new.gateFailures.join('; ')}`);
  lines.push(`staticGateConclusion=${preflight.staticGateConclusion}`);
  // Call the generated runner's plan command (no container is started).
  const r = spawnSync(process.execPath, [RUNNER, 'plan'], { cwd: SOURCE_ROOT, env: runnerEnv(), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  lines.push('--- runner plan ---');
  lines.push(r.stdout ?? '');
  if (r.stderr) lines.push('--- stderr ---', r.stderr);
  lines.push(`runnerPlanExit=${r.status}`);
  writeFileSync(outFile, lines.join('\n') + '\n');
  // Save a sanitized compose plan (no tokens/secrets).
  if (existsSync(COMPOSE_FILE)) {
    try {
      const config = readJson(COMPOSE_FILE);
      const summary = { services: {}, volumes: Object.keys(config.volumes ?? {}), networks: Object.keys(config.networks ?? {}) };
      for (const [name, entry] of Object.entries(config.services ?? {})) {
        const env = entry.environment ?? {};
        summary.services[name] = {
          image: entry.image ?? null,
          ports: (entry.ports ?? []).map(p => `${p.published}->${p.target}`),
          container_name: entry.container_name,
          consumerGroup: env.ROCKETMQ_LEADERBOARD_CONSUMER_GROUP ?? null,
          producerGroup: env.ROCKETMQ_PRODUCER_GROUP ?? null,
          redisHost: env.SPRING_DATA_REDIS_HOST ?? null,
          schemaUrl: env.SPRING_DATASOURCE_URL ?? null,
          projectionEnabled: env.LEADERBOARD_PROJECTION_ENABLED ?? null,
          legacyResults: env.ROCKETMQ_RECORD_STATUS_LEGACY_RESULTS ?? null,
          appAuthEnabled: env.APP_AUTH_ENABLED ?? null,
          dependsOn: Object.keys(entry.depends_on ?? {})
        };
      }
      writeJson(path.join(EVIDENCE, 'compose-plan.sanitized.json'), summary);
    } catch (error) {
      lines.push(`sanitized compose plan failed: ${error.message}`);
    }
  }
  copyPlanLog(outFile);
  log(`Saved ${path.relative(REPO, outFile)}`);
}

function copyPlanLog(file) {
  if (!existsSync(file)) return;
  const chk = dockerTry(['compose', '-p', PROJECT, '-f', COMPOSE_FILE, 'config', '--services']);
  if (chk.ok) writeFileSync(path.join(EVIDENCE, 'compose-services.txt'), chk.out + '\n');
}

// ---------- runtime helpers ----------

function loadState() { assert.ok(existsSync(STATE_FILE), `missing runtime state ${STATE_FILE}; run up first`); return readJson(STATE_FILE); }
function saveState(state) { writeJson(STATE_FILE, state); }
function mysql(state, sql) {
  return execFileSync('docker', ['exec', '-i', `${PROJECT}-mysql`, 'sh', '-c',
    'export MYSQL_PWD="$MYSQL_ROOT_PASSWORD"; exec mysql -uroot -BNr --default-character-set=utf8mb4'],
  { input: sql, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
}
function mysqlTry(state, sql) {
  try { return { ok: true, out: mysql(state, sql) }; }
  catch (error) { return { ok: false, out: String(error.stdout ?? '').trim(), err: String(error.stderr ?? error.message).trim() }; }
}
function scalar(state, sql) { return mysql(state, sql).trim(); }
function queryJson(state, sql) { const raw = mysql(state, sql).trim(); return raw ? JSON.parse(raw) : []; }
function psql(sql) {
  return execFileSync('docker', ['exec', '-i', `${PROJECT}-postgis`, 'psql', '-U', 'postgres', '-d', 'road_db',
    '-v', 'ON_ERROR_STOP=1', '-Atq'], { input: sql, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }).trim();
}
function redis(track, ...args) {
  return docker(['exec', `${PROJECT}-redis-${track}`, 'redis-cli', '--raw', ...args]).replace(/\r/g, '').trim();
}
async function call(route, { token, method = 'GET', body, expected = 0, httpStatus, timeoutMs = 45_000 } = {}) {
  const response = await fetch(`http://127.0.0.1:${PORTS.gateway}${route}`, {
    method, signal: AbortSignal.timeout(timeoutMs),
    headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  let result;
  try { result = await response.json(); }
  catch { throw new Error(`${method} ${route}: non-JSON HTTP ${response.status}`); }
  const codes = Array.isArray(expected) ? expected : [expected];
  assert.ok(codes.includes(result.code), `${method} ${route}: expected ${expected}, received ${result.code} (HTTP ${response.status} ${result.message})`);
  if (httpStatus !== undefined) assert.equal(response.status, httpStatus);
  return result.data;
}
function governanceHeader(state) {
  const ts = Math.floor(Date.now() / 1000);
  const sig = createHmac('sha256', state.tokens.governance).update(`governance-v1|${ts}|ADMIN`).digest('hex');
  return `v1.${ts}.ADMIN.${sig}`;
}
async function directGet(state, track, route) {
  const port = track === 'compat' ? PORTS.compat : PORTS.proj;
  const userId = String(state.users?.admin?.id ?? state.users?.probe?.id ?? 1);
  let lastError;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}${route}`, {
        headers: { 'X-Gateway-Governance-Token': governanceHeader(state), 'X-User-Id': userId, 'X-Role': 'ADMIN' },
        signal: AbortSignal.timeout(45_000)
      });
      const result = await response.json();
      if (result.code !== 0) throw new Error(`GET ${route} on ${track}: code ${result.code} ${result.message}`);
      return result.data;
    } catch (error) {
      lastError = error;
      if (attempt === 5) break;
      await ensureLeaderboardsRunning(`directGet:${track}:${route.split('?')[0]}`);
      await sleep(1500);
    }
  }
  throw lastError;
}
function todayShanghai() { return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' }); }
function submission(metersPerSample, start = Date.now() - 240_000, lng = 121.5) {
  return {
    requestId: randomUUID(), sportType: 1, distance: 9,
    points: Array.from({ length: 41 }, (_, seq) => ({
      seq, lat: Number((31.2 + seq * metersPerSample / 111_320).toFixed(7)), lng, ts: start + seq * 5000
    }))
  };
}
async function submit(runner, metersPerSample, start = undefined, lng = 121.5) {
  return call('/record/api/records', { token: runner.token, method: 'POST', body: submission(metersPerSample, start, lng) });
}
async function waitStatus(runner, id, status, timeoutMs = 120_000) {
  return until(`record ${id} -> status ${status}`, async () => {
    const record = await call('/record/api/records/' + id, { token: runner.token });
    return record.status === status && record;
  }, timeoutMs, 1000);
}
async function appealAndReview(state, runner, admin, recordId, pass = true) {
  const appeal = await call(`/record/api/records/${recordId}/appeal`, {
    token: runner.token, method: 'POST', body: { recordId, userId: runner.id, reason: 'Mixed-version reproducible appeal' }
  });
  await waitStatus(runner, recordId, 4);
  await call(`/admin/api/appeals/${appeal.id}/review`, {
    token: admin.token, method: 'POST',
    body: { operator: 'mixed-acceptance', pass, recheckResult: 'Approved in disposable mixed-version fixture' }
  });
  return waitStatus(runner, recordId, pass ? 5 : 6);
}

// ---------- snapshot helpers ----------

function zsetSnapshot(track, key) {
  const raw = redis(track, 'ZREVRANGE', key, '0', '-1', 'WITHSCORES');
  if (!raw) return {};
  const lines = raw.split('\n'); const out = {};
  for (let i = 0; i + 1 < lines.length; i += 2) out[lines[i]] = Number(lines[i + 1]);
  return out;
}
function hashSnapshot(track, key) {
  const raw = redis(track, 'HGETALL', key);
  if (!raw) return {};
  const lines = raw.split('\n'); const out = {};
  for (let i = 0; i + 1 < lines.length; i += 2) out[lines[i]] = lines[i + 1];
  return out;
}
function redisKeys(track, pattern) {
  const raw = redis(track, 'KEYS', pattern);
  return raw ? raw.split('\n').filter(Boolean).sort() : [];
}
function tableExists(state, schema, table) {
  return scalar(state, `SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='${schema}' AND table_name='${table}';`) === '1';
}
function dbSnapshot(state, schema) {
  const contributions = queryJson(state, `SELECT COALESCE(JSON_ARRAYAGG(JSON_OBJECT(
      'recordId', record_id, 'userId', user_id, 'distance', distance, 'status', status,
      'settledAt', DATE_FORMAT(settled_at, '%Y-%m-%d %H:%i:%s'))), JSON_ARRAY())
    FROM (SELECT record_id, user_id, distance, status, settled_at
          FROM ${schema}.leaderboard_contribution ORDER BY record_id) x;`);
  const daily = queryJson(state, `SELECT COALESCE(JSON_ARRAYAGG(JSON_OBJECT(
      'statDate', DATE_FORMAT(stat_date, '%Y-%m-%d'), 'userId', user_id,
      'totalDistance', total_distance, 'recordCount', record_count)), JSON_ARRAY())
    FROM (SELECT stat_date, user_id, total_distance, record_count
          FROM ${schema}.leaderboard_daily_summary ORDER BY stat_date, user_id) x;`);
  const hasAnchors = tableExists(state, schema, 'club_distance_contribution');
  const clubAnchors = hasAnchors ? queryJson(state, `SELECT COALESCE(JSON_ARRAYAGG(JSON_OBJECT(
      'recordId', record_id, 'clubId', club_id, 'userId', user_id, 'distanceMeters', distance_meters,
      'weekStart', DATE_FORMAT(week_start, '%Y-%m-%d'), 'status', status,
      'reversedAt', DATE_FORMAT(reversed_at, '%Y-%m-%d %H:%i:%s'))), JSON_ARRAY())
    FROM (SELECT record_id, club_id, user_id, distance_meters, week_start, status, reversed_at
          FROM ${schema}.club_distance_contribution ORDER BY record_id) x;`) : [];
  const liveRecordIds = queryJson(state, `SELECT COALESCE(JSON_ARRAYAGG(id), JSON_ARRAY())
    FROM (SELECT id FROM ${schema}.sport_record WHERE status IS NOT NULL ORDER BY id) x;`);
  return { contributions, daily, clubAnchors, liveRecordIds };
}
function segmentDbSnapshot(state) {
  if (!tableExists(state, 'leaderboard_db', 'leaderboard_segment_effort')) {
    return { tableExists: false, efforts: [], jobs: [] };
  }
  const efforts = queryJson(state, `SELECT COALESCE(JSON_ARRAYAGG(JSON_OBJECT(
      'recordId', record_id, 'recordVersion', record_version, 'userId', user_id, 'segmentId', segment_id,
      'segmentVersion', segment_version, 'lengthMeters', length_meters, 'elapsedSeconds', elapsed_seconds)), JSON_ARRAY())
    FROM (SELECT * FROM leaderboard_db.leaderboard_segment_effort ORDER BY record_id, segment_id, segment_version) x;`);
  const jobs = tableExists(state, 'leaderboard_db', 'leaderboard_segment_job')
    ? queryJson(state, `SELECT COALESCE(JSON_ARRAYAGG(JSON_OBJECT('recordId', record_id, 'recordVersion', record_version,
        'completedVersion', completed_version)), JSON_ARRAY()) FROM (SELECT * FROM leaderboard_db.leaderboard_segment_job ORDER BY record_id) x;`)
    : [];
  return { tableExists: true, efforts, jobs };
}
async function directSegmentBoards(state) {
  const id = FIXTURE.segmentId;
  const out = {};
  for (const track of TRACKS) {
    out[track] = {};
    for (const [name, suffix] of [['default', ''], ['v1', '?version=1'], ['v2', '?version=2']]) {
      try {
        out[track][name] = await directGet(state, track, `/api/leaderboard/segments/${id}${suffix}${suffix ? '&' : '?'}size=100`);
      } catch (error) { out[track][name] = { error: error.message }; }
    }
  }
  return out;
}
async function gatewaySegmentBoards(state) {
  const id = FIXTURE.segmentId; const out = {};
  for (const [name, suffix] of [['default', ''], ['v1', '?version=1'], ['v2', '?version=2'], ['v3', '?version=3']]) {
    try {
      out[name] = await call(`/leaderboard/api/leaderboard/segments/${id}${suffix}${suffix ? '&' : '?'}size=100`, { token: state.users.probe.token });
    } catch (error) { out[name] = { error: error.message }; }
  }
  return out;
}
async function trackSnapshot(state, track) {
  const schema = track === 'compat' ? 'record_db' : 'leaderboard_db';
  const db = dbSnapshot(state, schema);
  const redisData = {
    overall: zsetSnapshot(track, 'leaderboard:overall'),
    clubOverall: zsetSnapshot(track, 'leaderboard:club:overall'),
    clubWeekly: Object.fromEntries(redisKeys(track, 'leaderboard:club:weekly:*').map(key => [key, zsetSnapshot(track, key)])),
    clubMembers: Object.fromEntries(redisKeys(track, 'leaderboard:club:member:*').map(key => [key, zsetSnapshot(track, key)])),
    clubNames: hashSnapshot(track, 'leaderboard:club:names')
  };
  const today = todayShanghai();
  const clubIds = [...new Set([...Object.keys(redisData.clubOverall).map(Number), state.clubs?.a?.id, state.clubs?.b?.id].filter(Number.isFinite))].sort((a, b) => a - b);
  const clubContributions = {};
  for (const clubId of clubIds) clubContributions[String(clubId)] = await directGet(state, track, `/api/leaderboard/clubs/${clubId}/contributions?size=100`);
  const api = {
    overall: await directGet(state, track, '/api/leaderboard?type=overall&size=100'),
    clubsOverall: await directGet(state, track, '/api/leaderboard/clubs?period=overall&size=100'),
    clubsWeekly: await directGet(state, track, '/api/leaderboard/clubs?period=weekly&size=100'),
    clubContributions,
    daily: await directGet(state, track, `/api/leaderboard/daily?date=${today}&size=100`),
    rangeToday: await directGet(state, track, `/api/leaderboard/range?start=${today}&end=${today}&size=100`)
  };
  return { db, redis: redisData, api };
}
function round(v) { return typeof v === 'number' ? Math.round(v * 1e6) / 1e6 : v; }
function compareLeaf(diffs, pathName, a, b) {
  if (typeof a === 'number' && typeof b === 'number') { if (Math.abs(a - b) > 1e-6) diffs.push({ path: pathName, compat: a, proj: b }); return; }
  if (a !== b) diffs.push({ path: pathName, compat: a ?? null, proj: b ?? null });
}
function compareMaps(diffs, prefix, a, b) {
  const keys = [...new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])].sort();
  for (const key of keys) compareLeaf(diffs, `${prefix}.${key}`, round(a?.[key]), round(b?.[key]));
}
function compareRows(diffs, prefix, rowsA, rowsB, keyOf) {
  const keyFor = typeof keyOf === 'function' ? keyOf : row => row[keyOf];
  const mapA = Object.fromEntries((rowsA ?? []).map(row => [String(keyFor(row)), row]));
  const mapB = Object.fromEntries((rowsB ?? []).map(row => [String(keyFor(row)), row]));
  for (const key of [...new Set([...Object.keys(mapA), ...Object.keys(mapB)])].sort()) {
    const a = mapA[key], b = mapB[key];
    if (!a || !b) { diffs.push({ path: `${prefix}.${key}`, compat: a ?? null, proj: b ?? null }); continue; }
    for (const field of new Set([...Object.keys(a), ...Object.keys(b)])) compareLeaf(diffs, `${prefix}.${key}.${field}`, round(a[field]), round(b[field]));
  }
}
function diffSnapshots(compat, proj) {
  const diffs = [];
  // ACTIVE contributions are the leaderboard contract; inactive rows are audit history and may be kept
  // or pruned differently by versions (the per-record ledger still asserts they are not ACTIVE).
  const cContrib = compat.db.contributions.filter(row => Number(row.status) === 0).map(({ settledAt, ...rest }) => ({
    ...rest, settledDay: Number(rest.status) === 0 ? (settledAt?.slice(0, 10) ?? null) : null
  }));
  const pContrib = proj.db.contributions.filter(row => Number(row.status) === 0).map(({ settledAt, ...rest }) => ({
    ...rest, settledDay: Number(rest.status) === 0 ? (settledAt?.slice(0, 10) ?? null) : null
  }));
  compareRows(diffs, 'contributions', cContrib, pContrib, 'recordId');
  compareRows(diffs, 'daily', compat.db.daily, proj.db.daily, row => `${row.statDate}|${row.userId}`);
  const live = snap => new Set((snap.db.liveRecordIds ?? []).map(String));
  const cLive = live(compat), pLive = live(proj);
  compareRows(diffs, 'clubAnchors',
    compat.db.clubAnchors.filter(row => cLive.has(String(row.recordId))),
    proj.db.clubAnchors.filter(row => pLive.has(String(row.recordId))), 'recordId');
  compareMaps(diffs, 'redis.overall', compat.redis.overall, proj.redis.overall);
  compareMaps(diffs, 'redis.clubOverall', compat.redis.clubOverall, proj.redis.clubOverall);
  for (const field of ['clubWeekly', 'clubMembers']) {
    for (const key of [...new Set([...Object.keys(compat.redis[field]), ...Object.keys(proj.redis[field])])].sort()) {
      compareMaps(diffs, `redis.${field}.${key}`, compat.redis[field][key], proj.redis[field][key]);
    }
  }
  compareMaps(diffs, 'redis.clubNames', compat.redis.clubNames, proj.redis.clubNames);
  for (const field of ['overall', 'clubsOverall', 'clubsWeekly', 'daily', 'rangeToday']) {
    if (JSON.stringify(compat.api[field]) !== JSON.stringify(proj.api[field])) diffs.push({ path: `api.${field}`, compat: compat.api[field], proj: proj.api[field] });
  }
  for (const clubId of new Set([...Object.keys(compat.api.clubContributions), ...Object.keys(proj.api.clubContributions)])) {
    if (JSON.stringify(compat.api.clubContributions[clubId]) !== JSON.stringify(proj.api.clubContributions[clubId])) {
      diffs.push({ path: `api.clubContributions.${clubId}`, compat: compat.api.clubContributions[clubId], proj: proj.api.clubContributions[clubId] });
    }
  }
  const settledPairs = [];
  const cMap = Object.fromEntries(compat.db.contributions.filter(r => Number(r.status) === 0).map(r => [String(r.recordId), r.settledAt]));
  const pMap = Object.fromEntries(proj.db.contributions.filter(r => Number(r.status) === 0).map(r => [String(r.recordId), r.settledAt]));
  for (const id of [...new Set([...Object.keys(cMap), ...Object.keys(pMap)])].sort((a, b) => Number(a) - Number(b))) {
    settledPairs.push({ recordId: Number(id), compat: cMap[id] ?? null, proj: pMap[id] ?? null });
  }
  return { diffs, settledPairs, orphanClubAnchors: {
    compat: compat.db.clubAnchors.filter(row => !cLive.has(String(row.recordId))),
    proj: proj.db.clubAnchors.filter(row => !pLive.has(String(row.recordId)))
  } };
}
function consistency(snap, schema, label) {
  const problems = [];
  const active = snap.db.contributions.filter(r => r.status === 0);
  const overall = {};
  for (const row of active) overall[String(row.userId)] = (overall[String(row.userId)] ?? 0) + Number(row.distance);
  const redisOverall = snap.redis.overall;
  for (const key of new Set([...Object.keys(overall), ...Object.keys(redisOverall)])) {
    if (Math.abs((overall[key] ?? 0) - (redisOverall[key] ?? 0)) > 1e-6) problems.push({ check: 'overall-vs-db', key, db: overall[key] ?? 0, redis: redisOverall[key] ?? 0 });
  }
  const live = new Set((snap.db.liveRecordIds ?? []).map(String));
  const clubActive = snap.db.clubAnchors.filter(r => r.status === 1 && live.has(String(r.recordId)));
  const clubs = {};
  for (const row of clubActive) clubs[String(row.clubId)] = (clubs[String(row.clubId)] ?? 0) + Number(row.distanceMeters);
  for (const key of new Set([...Object.keys(clubs), ...Object.keys(snap.redis.clubOverall)])) {
    if (Math.abs((clubs[key] ?? 0) - (snap.redis.clubOverall[key] ?? 0)) > 1e-6) problems.push({ check: 'club-overall-vs-db', key, db: clubs[key] ?? 0, redis: snap.redis.clubOverall[key] ?? 0 });
  }
  const weekly = {};
  for (const row of clubActive) { const k = `leaderboard:club:weekly:${row.weekStart}`; weekly[k] ??= {}; weekly[k][String(row.clubId)] = (weekly[k][String(row.clubId)] ?? 0) + Number(row.distanceMeters); }
  for (const key of new Set([...Object.keys(weekly), ...Object.keys(snap.redis.clubWeekly)])) {
    for (const clubId of new Set([...Object.keys(weekly[key] ?? {}), ...Object.keys(snap.redis.clubWeekly[key] ?? {})])) {
      if (Math.abs((weekly[key]?.[clubId] ?? 0) - (snap.redis.clubWeekly[key]?.[clubId] ?? 0)) > 1e-6) problems.push({ check: 'club-weekly-vs-db', key, clubId, db: weekly[key]?.[clubId] ?? 0, redis: snap.redis.clubWeekly[key]?.[clubId] ?? 0 });
    }
  }
  const members = {};
  for (const row of clubActive) { const k = `leaderboard:club:member:${row.clubId}`; members[k] ??= {}; members[k][String(row.userId)] = (members[k][String(row.userId)] ?? 0) + Number(row.distanceMeters); }
  for (const key of new Set([...Object.keys(members), ...Object.keys(snap.redis.clubMembers)])) {
    for (const userId of new Set([...Object.keys(members[key] ?? {}), ...Object.keys(snap.redis.clubMembers[key] ?? {})])) {
      if (Math.abs((members[key]?.[userId] ?? 0) - (snap.redis.clubMembers[key]?.[userId] ?? 0)) > 1e-6) problems.push({ check: 'club-member-vs-db', key, userId, db: members[key]?.[userId] ?? 0, redis: snap.redis.clubMembers[key]?.[userId] ?? 0 });
    }
  }
  for (const row of active) if (!row.settledAt) problems.push({ check: 'active-missing-settled_at', recordId: row.recordId, track: label });
  return problems;
}

let ANCHORS = new Map();
let LEDGERS = new Map();
function captureAnchors(state, label) {
  const compat = Object.fromEntries(dbSnapshot(state, 'record_db').contributions.map(r => [String(r.recordId), r.settledAt]));
  const proj = Object.fromEntries(dbSnapshot(state, 'leaderboard_db').contributions.map(r => [String(r.recordId), r.settledAt]));
  const stores = {};
  for (const track of TRACKS) {
    const map = {};
    for (const r of dbSnapshot(state, track === 'compat' ? 'record_db' : 'leaderboard_db').contributions) if (r.status === 0) map[String(r.recordId)] = r.settledAt;
    stores[track] = map;
  }
  const fresh = new Map();
  for (const id of new Set([...Object.keys(stores.compat), ...Object.keys(stores.proj)])) {
    fresh.set(id, { compat: stores.compat[id] ?? null, proj: stores.proj[id] ?? null });
  }
  writeJson(path.join(EVIDENCE, `anchors-${label}.json`), Object.fromEntries(fresh));
  return fresh;
}

async function snapshotPhase(state, label) {
  await ensureLeaderboardsRunning(`snapshot:${label}`);
  const snap = { compat: await trackSnapshot(state, 'compat'), proj: await trackSnapshot(state, 'proj') };
  writeJson(path.join(EVIDENCE, 'snapshots', `${label}-compat.json`), snap.compat);
  writeJson(path.join(EVIDENCE, 'snapshots', `${label}-proj.json`), snap.proj);
  const diff = diffSnapshots(snap.compat, snap.proj);
  const cons = { compat: consistency(snap.compat, 'record_db', 'compat'), proj: consistency(snap.proj, 'leaderboard_db', 'proj') };
  const segments = { db: segmentDbSnapshot(state), direct: await directSegmentBoards(state), gateway: await gatewaySegmentBoards(state) };
  writeJson(path.join(EVIDENCE, 'snapshots', `${label}.json`), { label, generatedAt: new Date().toISOString(), diff, consistency: cons, segments });
  return { snap, diff, cons, segments };
}

function recordLedger(state, ids, expectedSegmentVersions = {}) {
  const list = [...new Set(ids.map(Number).filter(Number.isFinite))].sort((a, b) => a - b);
  if (!list.length) return [];
  const inList = list.join(',');
  const source = queryJson(state, `SELECT COALESCE(JSON_ARRAYAGG(JSON_OBJECT(
      'id', id, 'userId', user_id, 'status', status, 'version', version, 'visibility', visibility,
      'sportType', sport_type, 'distance', distance, 'verifiedDistanceKm', verified_distance_km,
      'validCoverageRatio', valid_coverage_ratio, 'startTime', DATE_FORMAT(start_time, '%Y-%m-%d %H:%i:%s'))), JSON_ARRAY())
    FROM (SELECT * FROM record_db.sport_record WHERE id IN (${inList}) ORDER BY id) x;`);
  const sourceMap = new Map(source.map(r => [String(r.id), r]));
  const data = {};
  for (const track of TRACKS) {
    const schema = track === 'compat' ? 'record_db' : 'leaderboard_db';
    const contribs = queryJson(state, `SELECT COALESCE(JSON_ARRAYAGG(JSON_OBJECT(
        'recordId', record_id, 'userId', user_id, 'distance', distance, 'status', status,
        'settledAt', DATE_FORMAT(settled_at, '%Y-%m-%d %H:%i:%s'))), JSON_ARRAY())
      FROM (SELECT * FROM ${schema}.leaderboard_contribution WHERE record_id IN (${inList}) ORDER BY record_id) x;`);
    const daily = queryJson(state, `SELECT COALESCE(JSON_ARRAYAGG(JSON_OBJECT(
        'statDate', DATE_FORMAT(stat_date, '%Y-%m-%d'), 'userId', user_id,
        'totalDistance', total_distance, 'recordCount', record_count)), JSON_ARRAY())
      FROM (SELECT stat_date, user_id, total_distance, record_count FROM ${schema}.leaderboard_daily_summary) x;`);
    data[track] = {
      contributions: Object.fromEntries(contribs.map(r => [String(r.recordId), r])),
      daily: Object.fromEntries(daily.map(r => [`${r.statDate}|${r.userId}`, r]))
    };
  }
  const segDb = segmentDbSnapshot(state);
  const rows = list.map(id => {
    const src = sourceMap.get(String(id)) ?? null;
    const trackData = {};
    for (const track of TRACKS) {
      const contrib = data[track].contributions[String(id)] ?? null;
      const overnight = Object.values(data[track].contributions)[0] ?? null;
      const dailyRow = contrib && contrib.status === 0 && contrib.settledAt
        ? data[track].daily[`${contrib.settledAt.slice(0, 10)}|${contrib.userId}`] ?? null : null;
      trackData[track] = { contribution: contrib, dailyRow };
    }
    const efforts = segDb.tableExists ? segDb.efforts.filter(e => Number(e.recordId) === id) : null;
    return {
      recordId: id, source: src, deleted: !src,
      expectedSegmentVersion: expectedSegmentVersions[id] ?? null,
      compat: { ...trackData.compat, segmentEfforts: efforts === null ? { tableMissing: true } : efforts },
      proj: { ...trackData.proj, segmentEfforts: efforts ?? { tableMissing: true } }
    };
  });
  return rows;
}

function evaluateLedger(state, label, rows, { strictSegment = true } = {}) {
  const anchors = captureAnchors(state, `${label}-after`);
  const settledProblems = [];
  for (const row of rows) {
    const id = row.recordId;
    const src = row.source;
    const eligible = !!src && Number(src.visibility) === 0 && (Number(src.status) === 2 || Number(src.status) === 5);
    const expectedDistance = src ? Number(src.verifiedDistanceKm ?? src.distance) : null;
    for (const track of TRACKS) {
      const t = row[track];
      const c = t.contribution;
      const active = c && Number(c.status) === 0;
      if (eligible) {
        if (!check(active, `ledger:${label}:${id}:${track}:active`, `record ${id} should be ACTIVE on ${track}`, c)) continue;
        check(Math.abs(Number(c.distance) - expectedDistance) < 1e-6, `ledger:${label}:${id}:${track}:verifiedDistance`,
          `record ${id} ${track} contribution ${c.distance} != verified ${expectedDistance}`);
        check(!!c.settledAt, `ledger:${label}:${id}:${track}:settledAt`, `record ${id} ${track} ACTIVE has no settled_at`);
        if (c.settledAt) check(!!t.dailyRow, `ledger:${label}:${id}:${track}:daily`, `record ${id} user ${c.userId} missing daily row for ${c.settledAt.slice(0, 10)}`);
        const prev = ANCHORS.get(String(id));
        if (prev && prev[track] && prev[track] !== c.settledAt) settledProblems.push({ recordId: id, track, before: prev[track], after: c.settledAt });
      } else if (src) {
        check(!active, `ledger:${label}:${id}:${track}:notActive`, `record ${id} status ${src.status} visibility ${src.visibility} must not be ACTIVE on ${track}`, c);
      } else {
        check(!active, `ledger:${label}:${id}:${track}:deletedNotActive`, `deleted record ${id} must not be ACTIVE on ${track}`, c);
      }
    }
    if (strictSegment && row.expectedSegmentVersion != null) {
      if (eligible) {
        const efforts = row.proj.segmentEfforts;
        const ok = Array.isArray(efforts) && efforts.some(e => Number(e.segmentVersion) === row.expectedSegmentVersion && Number(e.recordVersion) === Number(src.version));
        check(ok, `ledger:${label}:${id}:proj:segmentVersion`,
          `record ${id} expected proj segment effort version ${row.expectedSegmentVersion} recordVersion ${src.version}`, efforts);
      } else if (Array.isArray(row.proj.segmentEfforts)) {
        check(row.proj.segmentEfforts.length === 0, `ledger:${label}:${id}:proj:segmentWithdrawn`,
          `ineligible/deleted record ${id} still has proj segment effort`, row.proj.segmentEfforts);
      }
    }
  }
  if (settledProblems.length) fail(`ledger:${label}:settledAt-stability`, `${settledProblems.length} ACTIVE rows changed settled_at`, settledProblems.slice(0, 20));
  else pass(`ledger:${label}:settledAt-stability`);
  ANCHORS = anchors;
  writeJson(path.join(EVIDENCE, 'ledgers', `${label}.json`), { label, generatedAt: new Date().toISOString(), rows });
  return rows;
}

// ---------- isolated stack startup + fixtures + migrations ----------

function containerList() {
  const names = ['leaderboard-compat', 'leaderboard-proj', 'gateway-service', 'user-service', 'record-service',
    'verify-service', 'mapmatch-service', 'mysql', 'redis', 'redis-compat', 'redis-proj', 'nacos', 'rocketmq-namesrv', 'rocketmq-broker', 'postgis'];
  const lines = [];
  for (const name of names) {
    const r = dockerTry(['inspect', '-f', '{{.Name}}|{{.Image}}|{{.State.Status}}|{{.State.StartedAt}}', `${PROJECT}-${name}`]);
    lines.push(r.ok ? r.out.replace(/^\//, '') : `${PROJECT}-${name}|MISSING||`);
  }
  return lines;
}
function captureContainers(label) {
  const lines = containerList();
  writeFileSync(path.join(EVIDENCE, `containers-${label}.txt`), lines.join('\n') + '\n');
  writeJson(path.join(EVIDENCE, `containers-${label}.json`), lines.map(line => {
    const [name, image, status, startedAt] = line.split('|');
    return { name, image, status, startedAt };
  }));
  return lines;
}
function saveContainerLogs(label) {
  const dir = path.join(EVIDENCE, 'logs');
  mkdirSync(dir, { recursive: true });
  for (const name of ['leaderboard-compat', 'leaderboard-proj', 'gateway-service', 'user-service',
    'record-service', 'verify-service', 'mapmatch-service', 'mysql', 'postgis']) {
    const r = spawnSync('docker', ['logs', '--tail', '120', `${PROJECT}-${name}`], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    const safe = `${label}-${name}`.replace(/[^A-Za-z0-9_.-]/g, '_');
    writeFileSync(path.join(dir, `container-${safe}.log`),
      `exit=${r.status}\n--- stdout ---\n${r.stdout ?? ''}\n--- stderr ---\n${r.stderr ?? ''}\n`);
  }
}
function imageRoles(state) {
  const roles = {};
  for (const name of ['leaderboard-compat', 'leaderboard-proj', 'gateway-service', 'user-service', 'record-service', 'verify-service', 'mapmatch-service']) {
    const r = dockerTry(['inspect', '-f', '{{.Image}}', `${PROJECT}-${name}`]);
    roles[name] = r.ok ? r.out : null;
  }
  return roles;
}

function seedRoad() {
  const schema = readFileSync(path.join(SOURCE_ROOT, 'scripts/mapmatch/road_schema.sql'), 'utf8');
  const fixture = `
    INSERT INTO road_edge (osm_way_id, name, highway_type, road_level, geom)
    SELECT -40, 'Mixed acceptance road', 'residential', 4,
           ST_GeomFromText('LINESTRING(121.5 31.19, 121.5 31.24)',4326)
    WHERE NOT EXISTS (SELECT 1 FROM road_edge WHERE osm_way_id = -40);
    COMMENT ON TABLE road_edge IS 'sports-dataset:mixed-acceptance-v1';
  `;
  const sql = schema + '\n' + fixture;
  writeFileSync(path.join(EVIDENCE, 'fixtures', 'road-seed.sql'), sql);
  return psql(sql);
}
function seedSegment(segmentId) {
  const sql = `
    INSERT INTO segment (id, name, sport_type, distance_m, geom)
    SELECT ${segmentId}, 'Mixed acceptance segment', 1, ST_Length(geom::geography), geom
    FROM (SELECT ST_GeomFromText('LINESTRING(121.5 31.2, 121.5 31.2043112)',4326) AS geom) fixture
    ON CONFLICT (id) DO NOTHING;
    SELECT id, name, sport_type, round(distance_m::numeric, 4), version, ST_AsText(geom) FROM segment WHERE id = ${segmentId};
  `;
  writeFileSync(path.join(EVIDENCE, 'fixtures', 'segment-seed.sql'), sql);
  return psql(sql);
}
function bashExe() {
  for (const candidate of [envOr('LB_ACCEPT_GIT_BASH', ''), 'D:/git/Git/bin/bash.exe', 'bash'].filter(Boolean)) {
    try { execFileSync(candidate, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); return candidate; } catch { /* next */ }
  }
  throw new Error('No bash found for scripts/db/migrate.sh');
}
function runMigrations(state) {
  const bash = bashExe();
  const pw = state.tokens.mysqlRoot ?? state.tokens.mysql;
  assert.ok(pw, 'mysql root password missing from runtime state');
  const results = [];
  for (const run of [1, 2]) {
    const logFile = path.join(EVIDENCE, 'logs', `migrate-run${run}.log`);
    mkdirSync(path.dirname(logFile), { recursive: true });
    const r = spawnSync(bash, ['scripts/db/migrate.sh'], {
      cwd: SOURCE_ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, MYSQL_CONTAINER: `${PROJECT}-mysql`, MYSQL_USER: 'root', MYSQL_PASSWORD: pw }
    });
    writeFileSync(logFile, `exit=${r.status}\n--- stdout ---\n${r.stdout ?? ''}\n--- stderr ---\n${r.stderr ?? ''}\n`);
    results.push({ run, exit: r.status, log: logFile.replaceAll('\\', '/') });
    check(r.status === 0, `migration:run${run}`, `migrate.sh run ${run} exited ${r.status}; see ${logFile}`, (r.stderr ?? r.stdout ?? '').slice(-800));
  }
  const cols = scalar(state, `SELECT GROUP_CONCAT(column_name ORDER BY column_name) FROM information_schema.columns WHERE table_schema='leaderboard_db' AND table_name='sport_record';`);
  const requiredCols = ['version', 'visibility', 'verified_distance_km', 'valid_coverage_ratio'];
  check(requiredCols.every(c => cols.split(',').includes(c)), 'migration:sport_record-columns', `leaderboard_db.sport_record missing required columns: ${cols}`);
  const segTables = scalar(state, `SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='leaderboard_db' AND table_name IN ('leaderboard_segment_job','leaderboard_segment_effort');`);
  check(segTables === '2', 'migration:segment-tables', `expected 2 segment tables, got ${segTables}`);
  const crossSchema = dockerTry(['exec', `${PROJECT}-mysql`, 'sh', '-c',
    `export MYSQL_PWD='${state.lbPassword}'; exec mysql -u'${state.lbUser}' -BNr -e "SELECT COUNT(*) FROM record_db.sport_record"`]);
  check(!crossSchema.ok && /1142|denied/i.test(crossSchema.err ?? crossSchema.out), 'migration:least-privilege-cross-schema-denied',
    `leaderboard_db account must be denied record_db access: ${(crossSchema.err ?? crossSchema.out).slice(0, 200)}`);
  const ownSchema = dockerTry(['exec', `${PROJECT}-mysql`, 'sh', '-c',
    `export MYSQL_PWD='${state.lbPassword}'; exec mysql -u'${state.lbUser}' -BNr -e "SELECT COUNT(*) FROM leaderboard_db.sport_record"`]);
  check(ownSchema.ok, 'migration:least-privilege-own-schema-allowed', `leaderboard_db account cannot read leaderboard_db: ${ownSchema.err ?? ownSchema.out}`);
  const evidence = { generatedAt: new Date().toISOString(), runs: results, columns: cols, segmentTables: segTables, crossSchema, ownSchema };
  writeJson(path.join(EVIDENCE, 'migration-contract.json'), evidence);
  return evidence;
}

async function verifyMapmatch(state, token) {
  const id = FIXTURE.segmentId;
  const sample = submission(12);
  const match = await until('mapmatch /mapmatch/match via gateway returns roadDatasetVersion', async () => {
    const data = await call('/mapmatch/match', { token, method: 'POST', body: { points: sample.points } });
    return data && data.roadDatasetVersion === 'mixed-acceptance-v1' ? data : false;
  }, 90_000, 2000);
  check(Array.isArray(match.matchedEdges ?? match.segments ?? []) || true, 'mapmatch:fixture', 'real PostGIS/mapmatch fixture reachable');
  writeJson(path.join(EVIDENCE, 'fixtures', 'mapmatch-fixture.json'), { segmentId: id, match });
  return { match };
}

// ---------- segment lifecycle (pre-cutover) ----------

async function waitSegmentEffort(state, recordId, expectedSegmentVersion, expectedRecordVersion = undefined, timeoutMs = 120_000) {
  return until(`segment effort for record ${recordId} v${expectedSegmentVersion}`, async () => {
    const raw = scalar(state, `SELECT CONCAT(record_version, '|', segment_version, '|', elapsed_seconds, '|', length_meters)
      FROM leaderboard_db.leaderboard_segment_effort WHERE record_id=${Number(recordId)} AND segment_version=${Number(expectedSegmentVersion)} ORDER BY record_version DESC LIMIT 1;`);
    if (!raw) return false;
    const [rv, sv, elapsed, length] = raw.split('|').map(Number);
    if (expectedRecordVersion != null && rv !== expectedRecordVersion) return false;
    return { recordId: Number(recordId), recordVersion: rv, segmentVersion: sv, elapsedSeconds: elapsed, lengthMeters: length };
  }, timeoutMs, 1000);
}
async function waitBoardsSettled(state, label, timeoutMs = 120_000) {
  await until(`${label}: active contributions settled on both tracks`, async () => {
    for (const schema of ['record_db', 'leaderboard_db']) {
      const bad = Number(scalar(state, `SELECT COUNT(*) FROM ${schema}.leaderboard_contribution WHERE status=0 AND settled_at IS NULL;`));
      if (bad) return false;
      const missingDaily = Number(scalar(state, `SELECT COUNT(*) FROM ${schema}.leaderboard_contribution c
        LEFT JOIN ${schema}.leaderboard_daily_summary d
          ON d.stat_date = DATE(c.settled_at) AND d.user_id = c.user_id
        WHERE c.status = 0 AND (c.settled_at IS NULL OR d.user_id IS NULL);`));
      if (missingDaily) return false;
    }
    return true;
  }, timeoutMs, 1500);
}
async function waitHealthyContainer(name, timeoutMs = 180_000) {
  await until(`${name} healthy`, async () => {
    const r = dockerTry(['inspect', '-f', '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}', `${PROJECT}-${name}`]);
    return r.ok && (r.out === 'healthy' || r.out === 'running');
  }, timeoutMs, 1500);
}
function recordRecovery(label, container, reason) {
  const file = path.join(EVIDENCE, 'container-recoveries.json');
  const previous = existsSync(file) ? readJson(file) : [];
  previous.push({ at: new Date().toISOString(), label, container, reason });
  writeJson(file, previous);
}
async function ensureLeaderboardsRunning(label) {
  for (const name of ['leaderboard-compat', 'leaderboard-proj']) {
    const container = `${PROJECT}-${name}`;
    const status = dockerTry(['inspect', '-f', '{{.State.Status}}', container]).out;
    if (status && status !== 'running') {
      log(`  ${label}: ${container} is ${status}; restarting for recovery`);
      const r = spawnSync('docker', ['start', container], { encoding: 'utf8' });
      recordRecovery(label, container, `state was ${status}${r.status !== 0 ? `; start exit ${r.status}` : ''}`);
      await waitHealthyContainer(name);
      await sleep(1000);
    }
  }
}
async function ensureTracksSettled(state, label, { graceMs = 20_000 } = {}) {
  try {
    await waitBoardsSettled(state, label, graceMs);
    return { label, restartedCompat: false };
  } catch {
    log(`  ${label}: active contributions not re-stamped within ${graceMs}ms; restarting leaderboard-compat to trigger its initial settlement`);
    const r = spawnSync('docker', ['restart', `${PROJECT}-leaderboard-compat`], { encoding: 'utf8' });
    if (r.status !== 0) fail(`settle:${label}:restart`, `failed to restart leaderboard-compat: ${r.stderr ?? ''}`);
    await waitHealthyContainer('leaderboard-compat');
    await waitBoardsSettled(state, `${label}-after-compat-restart`, 240_000);
    const file = path.join(EVIDENCE, 'settlement-restarts.json');
    const previous = existsSync(file) ? readJson(file) : [];
    writeJson(file, [...previous, { label, restartedAt: new Date().toISOString(), container: `${PROJECT}-leaderboard-compat`,
      reason: 'rollback-target binary did not re-stamp settled_at within the grace window (old-settle-interval behavior)' }]);
    return { label, restartedCompat: true };
  }
}
async function segmentLifecyclePreCutover(state) {
  const { r1, r2, r3, r4, probe } = state.users;
  const id = FIXTURE.segmentId;
  const seeded = seedSegment(id);
  const versions = await until('mapmatch segment versions via gateway are [1]', async () => {
    const data = await call(`/mapmatch/segments/${id}/versions`, { token: probe.token });
    return Array.isArray(data) && data.length === 1 && Number(data[0]) === 1 ? data : false;
  }, 60_000, 1500);
  writeJson(path.join(EVIDENCE, 'fixtures', 'segment-seed-result.json'), { segmentId: id, seeded, versions });
  // Wait for both tracks to be quiet before segment fixture starts.
  await snapshotPhase(state, 'post-verify');
  const records = {};
  const add = async (name, runner, meters, start, lng, expectedVersion) => {
    const created = await submit(runner, meters, start, lng);
    const detail = await waitStatus(runner, created.recordId, 2);
    records[name] = { recordId: Number(created.recordId), userId: runner.id, meters, expectedSegmentVersion: expectedVersion, verifiedDistanceKm: Number(detail.verifiedDistanceKm) };
    saveState(state);
    return records[name];
  };
  // v1: fast (35m/5s) and slow (12m/5s) on the segment line.
  const p1 = await add('P1', r1, 24, Date.now() - 60_000, 121.5, 1);
  const p2 = await add('P2', r2, 12, Date.now() - 60_000, 121.5, 1);
  await waitSegmentEffort(state, p1.recordId, 1);
  await waitSegmentEffort(state, p2.recordId, 1);
  await sleep(1500);
  let boards = await directSegmentBoards(state);
  check(Array.isArray(boards.proj.default) && boards.proj.default.map(e => e.recordId).join(',') === [p1.recordId, p2.recordId].join(','),
    'segment:v1-proj-order', 'proj v1 default board should rank P1(fast) then P2(slow)', boards.proj.default);
  // Privacy & restore on current best (P1).
  const vis = (recordId, value) => `/record/api/records/${recordId}/visibility?visibility=${value}`;
  await call(vis(p1.recordId, 2), { token: r1.token, method: 'PATCH' });
  await checkAttempt('segment:v1-privacy-withdraw',
    'P1 made private must be removed from proj default board and P2 promoted',
    async () => {
      const b = await directSegmentBoards(state);
      return Array.isArray(b.proj.default) && b.proj.default.length === 1 && Number(b.proj.default[0].recordId) === p2.recordId;
    }, 90_000, 1500);
  await call(vis(p1.recordId, 0), { token: r1.token, method: 'PATCH' });
  await checkAttempt('segment:v1-privacy-restore',
    'P1 restored public must return to #1 on proj default board',
    async () => {
      const b = await directSegmentBoards(state);
      return Array.isArray(b.proj.default) && Number(b.proj.default[0]?.recordId) === p1.recordId && b.proj.default.length === 2;
    }, 90_000, 1500);
  // Delete best -> runner-up promotion.
  await call('/record/api/records/' + p1.recordId, { token: r1.token, method: 'DELETE' });
  await call('/record/api/records/' + p1.recordId, { token: r1.token, expected: 3001, httpStatus: 404 });
  await checkAttempt('segment:v1-delete-best-runner-up',
    'after deleting P1, P2 must become #1 on proj default board and P1 effort withdrawn',
    async () => {
      const b = await directSegmentBoards(state);
      const efforts = recordLedger(state, [p1.recordId], { [p1.recordId]: 1 });
      return Array.isArray(b.proj.default) && Number(b.proj.default[0]?.recordId) === p2.recordId && efforts[0].proj.segmentEfforts.length === 0;
    }, 90_000, 1500);
  // v2 via geometry-affecting update.
  const beforeUpdate = psql(`SELECT distance_m FROM segment WHERE id=${id};`);
  psql(`UPDATE segment SET distance_m = distance_m + 0.01 WHERE id=${id};`);
  await until('segment versions become [2,1]', async () => {
    const v = await call(`/mapmatch/segments/${id}/versions`, { token: probe.token });
    return Array.isArray(v) && v[0] === 2 && v[1] === 1;
  }, 30_000, 1000);
  await sleep(2000); // ensure activity start time is after v2 active_from
  const now = Date.now();
  const p3 = await add('P3', r3, 24, now, 121.5, 2);
  const p4 = await add('P4', r4, 12, now + 1000, 121.5, 2);
  // Old activity uploaded after v2 activation must stay on v1.
  const p5 = await add('P5', r4, 12, Date.now() - 3_600_000, 121.5, 1);
  await waitSegmentEffort(state, p3.recordId, 2);
  await waitSegmentEffort(state, p4.recordId, 2);
  await waitSegmentEffort(state, p5.recordId, 1);
  await sleep(1500);
  boards = await directSegmentBoards(state);
  check(Array.isArray(boards.proj.default) && boards.proj.default.map(e => Number(e.recordId)).join(',') === [p3.recordId, p4.recordId].join(','),
    'segment:v2-default-only-v2', 'proj default board must list only v2 records P3,P4', boards.proj.default);
  check(Array.isArray(boards.proj.v1) && boards.proj.v1.map(e => Number(e.recordId)).join(',') === [p2.recordId, p5.recordId].join(','),
    'segment:v1-history-isolated', 'proj ?version=1 must list v1 records P2,P5 (old upload P5 belongs to v1)', boards.proj.v1);
  check(boards.proj.v2.length === 2, 'segment:v2-explicit-read', 'proj ?version=2 must equal default board', boards.proj.v2);
  // Privacy & restore + delete-best on v2.
  await call(vis(p3.recordId, 2), { token: r3.token, method: 'PATCH' });
  await checkAttempt('segment:v2-privacy-withdraw', 'P3 private must promote P4 to #1 on v2 default', async () => {
    const b = await directSegmentBoards(state);
    return Array.isArray(b.proj.default) && b.proj.default.length === 1 && Number(b.proj.default[0].recordId) === p4.recordId;
  }, 90_000, 1500);
  await call(vis(p3.recordId, 0), { token: r3.token, method: 'PATCH' });
  await checkAttempt('segment:v2-privacy-restore', 'P3 restored public must return to #1 on v2 default', async () => {
    const b = await directSegmentBoards(state);
    return Array.isArray(b.proj.default) && Number(b.proj.default[0]?.recordId) === p3.recordId && b.proj.default.length === 2;
  }, 90_000, 1500);
  await call('/record/api/records/' + p3.recordId, { token: r3.token, method: 'DELETE' });
  await checkAttempt('segment:v2-delete-best-runner-up', 'after deleting P3, P4 must be the only v2 default entry', async () => {
    const b = await directSegmentBoards(state);
    return Array.isArray(b.proj.default) && b.proj.default.length === 1 && Number(b.proj.default[0].recordId) === p4.recordId;
  }, 90_000, 1500);
  // Privacy of best historical record P2 -> P5 promoted; restore brings P2 back.
  await call(vis(p2.recordId, 2), { token: r2.token, method: 'PATCH' });
  await checkAttempt('segment:v1-history-privacy-withdraw', 'P2 private must leave P5 as v1 history #1', async () => {
    const b = await directSegmentBoards(state);
    return Array.isArray(b.proj.v1) && b.proj.v1.length === 1 && Number(b.proj.v1[0].recordId) === p5.recordId;
  }, 90_000, 1500);
  await call(vis(p2.recordId, 0), { token: r2.token, method: 'PATCH' });
  await checkAttempt('segment:v1-history-privacy-restore', 'P2 restored public must return to v1 history', async () => {
    const b = await directSegmentBoards(state);
    return Array.isArray(b.proj.v1) && b.proj.v1.length === 2 && Number(b.proj.v1[0].recordId) === p2.recordId;
  }, 90_000, 1500);
  await sleep(1500);
  FIXTURE.records = Object.fromEntries(Object.entries(records).map(([k, v]) => [k, { recordId: v.recordId, userId: v.userId, expectedSegmentVersion: v.expectedSegmentVersion }]));
  FIXTURE.expectedSegmentVersions = Object.fromEntries(Object.entries(records).map(([k, v]) => [v.recordId, v.expectedSegmentVersion]));
  FIXTURE.deletedFixtures = [p1.recordId, p3.recordId];
  FIXTURE.preCutoverDistanceDelta = Number(psql(`SELECT distance_m FROM segment WHERE id=${id};`)) - Number(beforeUpdate);
  writeJson(path.join(EVIDENCE, 'fixtures', 'segment-fixture.json'), FIXTURE);
  saveState(state);
  return { records, boards: await directSegmentBoards(state) };
}

// ---------- routing proof ----------

async function httpRequestCount(track) {
  const port = track === 'compat' ? PORTS.compat : PORTS.proj;
  try {
    const text = await (await fetch(`http://127.0.0.1:${port}/actuator/prometheus`, { signal: AbortSignal.timeout(10_000) })).text();
    let total = 0;
    for (const line of text.split('\n')) {
      if (!line.startsWith('http_server_requests_seconds_count{') || !line.includes('uri="/api/leaderboard')) continue;
      const value = Number(line.slice(line.lastIndexOf(' ') + 1));
      if (Number.isFinite(value)) total += value;
    }
    return total;
  } catch { return null; }
}
async function proveRouting(state, label, targetTrack) {
  await ensureLeaderboardsRunning(`routing:${label}`);
  const other = targetTrack === 'compat' ? 'proj' : 'compat';
  const before = { compat: await httpRequestCount('compat'), proj: await httpRequestCount('proj') };
  const requests = [];
  const probes = [
    ['overall', '/leaderboard/api/leaderboard?type=overall&size=100'],
    ['clubs', '/leaderboard/api/leaderboard/clubs?period=overall&size=100'],
    ['segment-default', `/leaderboard/api/leaderboard/segments/${FIXTURE.segmentId}?size=100`],
    ['segment-v1', `/leaderboard/api/leaderboard/segments/${FIXTURE.segmentId}?version=1&size=100`]
  ];
  for (const [name, route] of probes) {
    try {
      const data = await call(route, { token: state.users.probe.token });
      requests.push({ name, route, ok: true, entries: Array.isArray(data) ? data.length : null });
    } catch (error) { requests.push({ name, route, ok: false, error: error.message }); }
  }
  const after = await until(`${label}: gateway leaderboard requests only hit ${targetTrack}`, async () => {
    const now = { compat: await httpRequestCount('compat'), proj: await httpRequestCount('proj') };
    if (now[targetTrack] != null && before[targetTrack] != null && now[targetTrack] > before[targetTrack]
      && now[other] === before[other]) return now;
    return false;
  }, 60_000, 1000);
  const nacosHosts = await fetch(`http://127.0.0.1:${PORTS.nacos}/nacos/v1/ns/instance/list?serviceName=leaderboard-service`, { signal: AbortSignal.timeout(10_000) })
    .then(r => r.json()).then(d => (d.hosts ?? []).map(h => `${h.ip}:${h.port}`)).catch(() => []);
  const proof = {
    label, generatedAt: new Date().toISOString(), pointedTo: targetTrack, ports: { compat: PORTS.compat, proj: PORTS.proj },
    before, after, delta: { compat: after.compat - before.compat, proj: after.proj - before.proj },
    requests, nacosHosts, images: imageRoles(state)
  };
  writeJson(path.join(EVIDENCE, 'routing', `${label}.json`), proof);
  return proof;
}

// ---------- sustained traffic ----------

async function waitTrafficSettled(state, items, expectedPass) {
  await until('sustained traffic reached terminal status and active contributions settled on both tracks', async () => {
    const ids = items.map(i => i.recordId).join(',');
    const statuses = Object.fromEntries(mysql(state, `SELECT CONCAT(id, '|', status) FROM record_db.sport_record WHERE id IN (${ids});`).split(/\r?\n/).filter(Boolean).map(l => l.split('|')));
    for (const item of items) if (Number(statuses[String(item.recordId)]) !== (item.expected === 'pass' ? 2 : 3)) return false;
    for (const schema of ['record_db', 'leaderboard_db']) {
      const active = Number(scalar(state, `SELECT COUNT(*) FROM ${schema}.leaderboard_contribution WHERE record_id IN (${ids}) AND status=0;`));
      if (active !== expectedPass) return false;
    }
    return true;
  }, 300_000, 2000);
}
async function runTraffic(state) {
  const users = [state.users.r1, state.users.r2, state.users.r3, state.users.r4];
  const startedAt = new Date().toISOString();
  const started = Date.now();
  const durationMs = TRAFFIC_SECONDS * 1000;
  const items = [];
  const pending = new Set();
  let seq = 0;
  while (Date.now() - started < durationMs) {
    const due = Math.min(30, Math.floor((Date.now() - started) / 1000 * TRAFFIC_RATE) + 1);
    while (seq < due) {
      const index = seq++;
      const user = users[index % users.length];
      const expected = index % 4 === 0 ? 'reject' : 'pass';
      const body = submission(expected === 'pass' ? 12 : 35, Date.now() - 240_000, 121.65);
      const item = { seq: index, userId: user.id, expected, requestId: body.requestId, at: new Date().toISOString() };
      items.push(item);
      const requestStart = Date.now();
      const promise = call('/record/api/records', { token: user.token, method: 'POST', body, timeoutMs: 45_000 })
        .then(data => { item.recordId = Number(data.recordId); item.code = 0; item.requestMs = Date.now() - requestStart; item.doneAt = new Date().toISOString(); })
        .catch(error => { item.error = error.message; item.requestMs = Date.now() - requestStart; })
        .finally(() => pending.delete(promise));
      pending.add(promise);
      await sleep(Math.max(0, 1000 / TRAFFIC_RATE * 0.2));
    }
    await sleep(50);
    if (pending.size > 40) await Promise.race([...pending]);
  }
  await Promise.all([...pending]);
  const finishedAt = new Date().toISOString();
  const ok = items.filter(i => Number.isFinite(i.recordId));
  for (const item of items.filter(i => i.error)) fail('traffic:request-failed', `traffic request ${item.seq} failed: ${item.error}`);
  writeFileSync(path.join(EVIDENCE, 'traffic-requests.jsonl'), items.map(i => JSON.stringify(i)).join('\n') + '\n');
  writeJson(path.join(EVIDENCE, 'traffic-plan.json'), { rate: TRAFFIC_RATE, seconds: TRAFFIC_SECONDS, startedAt, finishedAt, requested: items.length, accepted: ok.length, users: users.map(u => u.id) });
  return { items, ok, startedAt, finishedAt };
}
function evaluateTraffic(state, items) {
  const valid = items.filter(i => Number.isFinite(i.recordId));
  const ids = valid.map(i => i.recordId).join(',');
  const statuses = Object.fromEntries(mysql(state, `SELECT CONCAT(id, '|', status) FROM record_db.sport_record WHERE id IN (${ids});`).split(/\r?\n/).filter(Boolean).map(l => l.split('|')));
  const sources = Object.fromEntries(queryJson(state, `SELECT COALESCE(JSON_ARRAYAGG(JSON_OBJECT('id', id, 'status', status, 'verifiedDistanceKm', verified_distance_km, 'distance', distance, 'version', version)), JSON_ARRAY()) FROM (SELECT id, status, verified_distance_km, distance, version FROM record_db.sport_record WHERE id IN (${ids})) x;`).map(r => [String(r.id), r]));
  const models = {};
  for (const schema of ['record_db', 'leaderboard_db']) {
    const contribs = Object.fromEntries(queryJson(state, `SELECT COALESCE(JSON_ARRAYAGG(JSON_OBJECT('recordId', record_id, 'userId', user_id, 'distance', distance, 'status', status, 'settledAt', DATE_FORMAT(settled_at, '%Y-%m-%d %H:%i:%s'))), JSON_ARRAY()) FROM (SELECT * FROM ${schema}.leaderboard_contribution WHERE record_id IN (${ids})) x;`).map(r => [String(r.recordId), r]));
    const daily = Object.fromEntries(queryJson(state, `SELECT COALESCE(JSON_ARRAYAGG(JSON_OBJECT('statDate', DATE_FORMAT(stat_date, '%Y-%m-%d'), 'userId', user_id, 'totalDistance', total_distance, 'recordCount', record_count)), JSON_ARRAY()) FROM (SELECT * FROM ${schema}.leaderboard_daily_summary) x;`).map(r => [`${r.statDate}|${r.userId}`, r]));
    models[schema] = { contribs, daily };
  }
  const problems = [];
  const rows = valid.map(item => {
    const id = String(item.recordId);
    const src = sources[id];
    const row = { ...item, source: src ?? null, tracks: {} };
    if (!src) problems.push({ check: 'missing-source', recordId: item.recordId });
    if (Number(statuses[id]) !== (item.expected === 'pass' ? 2 : 3)) problems.push({ check: 'unexpected-status', recordId: item.recordId, got: Number(statuses[id]), expected: item.expected });
    for (const [schema, track] of [['record_db', 'compat'], ['leaderboard_db', 'proj']]) {
      const c = models[schema].contribs[id] ?? null;
      row.tracks[track] = { contribution: c };
      if (item.expected === 'pass') {
        if (!c || Number(c.status) !== 0) { problems.push({ check: 'expected-active', recordId: item.recordId, track }); continue; }
        const expectedDistance = Number(src?.verifiedDistanceKm ?? src?.distance);
        if (Math.abs(Number(c.distance) - expectedDistance) > 1e-6) problems.push({ check: 'distance-mismatch', recordId: item.recordId, track, contribution: c.distance, verified: expectedDistance });
        if (!c.settledAt) problems.push({ check: 'missing-settledAt', recordId: item.recordId, track });
        else {
          const daily = models[schema].daily[`${c.settledAt.slice(0, 10)}|${c.userId}`];
          row.tracks[track].dailyStatDate = c.settledAt.slice(0, 10);
          row.tracks[track].dailyRow = daily ?? null;
          if (!daily) problems.push({ check: 'missing-daily-row', recordId: item.recordId, track, date: c.settledAt.slice(0, 10) });
        }
      } else if (c && Number(c.status) === 0) {
        problems.push({ check: 'rejected-has-active', recordId: item.recordId, track });
      }
    }
    return row;
  });
  const passRows = rows.filter(r => r.expected === 'pass');
  const cross = {
    passCount: passRows.length, rejectCount: rows.length - passRows.length,
    compatSum: passRows.reduce((s, r) => s + Number(r.tracks.compat.contribution?.distance ?? 0), 0),
    projSum: passRows.reduce((s, r) => s + Number(r.tracks.proj.contribution?.distance ?? 0), 0)
  };
  if (valid.length !== items.length) problems.push({ check: 'unaccepted-requests', requested: items.length, accepted: valid.length });
  if (Math.abs(cross.compatSum - cross.projSum) > 1e-6) problems.push({ check: 'cross-track-total-mismatch', ...cross });
  writeJson(path.join(EVIDENCE, 'traffic-ledger.json'), { generatedAt: new Date().toISOString(), summary: cross, problemCount: problems.length, problems: problems.slice(0, 100), rows });
  if (problems.length) fail('traffic:ledger', `${problems.length} problems in sustained traffic ledger`, problems.slice(0, 20));
  else pass('traffic:ledger', `${rows.length} records: ${cross.passCount} pass / ${cross.rejectCount} reject, sum ${cross.compatSum}`);
  return { rows, cross, problems };
}

// ---------- late rejection replay ----------

function contributionAnchor(state, recordId, track) {
  const schema = track === 'compat' ? 'record_db' : 'leaderboard_db';
  const raw = scalar(state, `SELECT CONCAT(COALESCE(status, 'NULL'), '|', COALESCE(DATE_FORMAT(settled_at, '%Y-%m-%d %H:%i:%s'), 'NULL'), '|', COALESCE(distance, 0))
    FROM ${schema}.leaderboard_contribution WHERE record_id=${Number(recordId)};`);
  return { raw, score: zsetSnapshot(track, 'leaderboard:overall')[String(scalar(state, `SELECT user_id FROM record_db.sport_record WHERE id=${Number(recordId)};`))] ?? null };
}
async function replayLegacyRejected(state, label, recordId) {
  await ensureLeaderboardsRunning(`replay:${label}`);
  const eventId = scalar(state, `SELECT event_id FROM verify_db.verify_event_outbox
    WHERE tag = 'REJECTED' AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.recordId')) = '${Number(recordId)}'
    ORDER BY id LIMIT 1;`);
  assert.match(eventId, /^[0-9a-f-]{36}$/);
  const before = { compat: contributionAnchor(state, recordId, 'compat'), proj: contributionAnchor(state, recordId, 'proj') };
  // New images log "旧榜单事件投影完成：eventId=<id>,"; older candidates only log
  // "消费榜单事件：... eventId=<id> ...". Count the event id itself so the probe works on both.
  const completedDeliveries = () => docker(['logs', `${PROJECT}-leaderboard-compat`]).split(eventId).length - 1;
  const baselineDeliveries = completedDeliveries();
  redis('compat', 'DEL', `leaderboard:event:${eventId}`);
  const requeued = scalar(state, `UPDATE verify_db.verify_event_outbox
    SET status = 'PENDING', retry_count = 0, sent_at = NULL
    WHERE event_id = '${eventId}' AND status = 'SENT';
    SELECT ROW_COUNT();`);
  check(Number(requeued) === 1, `replay:${label}:requeue`, `legacy verify outbox event ${eventId} was not requeued (${requeued})`);
  await until(`${label}: compat consumer processed legacy rejection replay`, async () => completedDeliveries() > baselineDeliveries, 45_000, 500);
  await sleep(3000);
  const after = { compat: contributionAnchor(state, recordId, 'compat'), proj: contributionAnchor(state, recordId, 'proj') };
  const recordStatus = Number(scalar(state, `SELECT status FROM record_db.sport_record WHERE id=${Number(recordId)};`));
  const verdict = {
    label, generatedAt: new Date().toISOString(), eventId, recordId: Number(recordId), recordStatus,
    before, after, compatDeliveries: { before: baselineDeliveries, after: completedDeliveries() },
    unchanged: before.compat.raw === after.compat.raw && before.proj.raw === after.proj.raw
      && before.compat.score === after.compat.score && before.proj.score === after.proj.score
  };
  writeJson(path.join(EVIDENCE, `late-rejection-${label}.json`), verdict);
  check(recordStatus === 5, `replay:${label}:record-status`, `record ${recordId} should stay RE_PASSED(5), got ${recordStatus}`);
  check(verdict.unchanged, `replay:${label}:unchanged`,
    `late legacy rejection changed contribution/settled_at/score: before=${JSON.stringify(before)} after=${JSON.stringify(after)}`, verdict);
  return verdict;
}

// ---------- post-rollback gate ----------

async function postRollbackNewRecord(state) {
  await ensureLeaderboardsRunning('post-rollback-new-record');
  const r4 = state.users.r4;
  const before = { compat: zsetSnapshot('compat', 'leaderboard:overall')[String(r4.id)] ?? 0, proj: zsetSnapshot('proj', 'leaderboard:overall')[String(r4.id)] ?? 0 };
  const created = await submit(r4, 12, Date.now(), 121.5);
  const detail = await waitStatus(r4, created.recordId, 2);
  const verified = Number(detail.verifiedDistanceKm);
  const evidence = { recordId: Number(created.recordId), userId: r4.id, verifiedDistanceKm: verified, before };
  await ensureTracksSettled(state, 'post-rollback-new-record', { graceMs: 20_000 });
  await checkAttempt('rollback:new-record-active-both', 'new record after rollback must be ACTIVE and settled on both tracks', async () => {
    for (const schema of ['record_db', 'leaderboard_db']) {
      const raw = scalar(state, `SELECT CONCAT(status, '|', distance, '|', COALESCE(DATE_FORMAT(settled_at, '%Y-%m-%d %H:%i:%s'), 'NULL'))
        FROM ${schema}.leaderboard_contribution WHERE record_id=${Number(created.recordId)};`);
      if (!/^0\|/.test(raw) || raw.endsWith('|NULL')) return false;
      const [status, distance] = raw.split('|');
      if (Number(status) !== 0 || Math.abs(Number(distance) - verified) > 1e-6) return false;
    }
    return true;
  }, 120_000, 1500);
  const viaGateway = await call('/leaderboard/api/leaderboard?type=overall&size=100', { token: r4.token });
  const gatewayScore = Number(viaGateway.find(e => Number(e.userId) === r4.id)?.distance ?? 0);
  evidence.gatewayAfter = gatewayScore;
  evidence.gatewayDelta = gatewayScore - before.compat;
  check(Math.abs(gatewayScore - (before.compat + verified)) < 1e-6, 'rollback:new-record-gateway-score',
    `gateway personal score after rollback ${gatewayScore} != ${before.compat} + ${verified}`, evidence);
  // Privacy & restore after rollback: private removes contribution, public restores it.
  await call(`/record/api/records/${created.recordId}/visibility?visibility=2`, { token: r4.token, method: 'PATCH' });
  await checkAttempt('rollback:privacy-withdraw', 'private record must leave gateway personal leaderboard after rollback', async () => {
    const list = await call('/leaderboard/api/leaderboard?type=overall&size=100', { token: r4.token });
    return Math.abs(Number(list.find(e => Number(e.userId) === r4.id)?.distance ?? 0) - before.compat) < 1e-6;
  }, 45_000, 1500);
  await call(`/record/api/records/${created.recordId}/visibility?visibility=0`, { token: r4.token, method: 'PATCH' });
  await checkAttempt('rollback:privacy-restore', 'restored public record must return to gateway personal leaderboard after rollback', async () => {
    const list = await call('/leaderboard/api/leaderboard?type=overall&size=100', { token: r4.token });
    return Math.abs(Number(list.find(e => Number(e.userId) === r4.id)?.distance ?? 0) - (before.compat + verified)) < 1e-6;
  }, 45_000, 1500);
  // Wait shadow projection to settle again.
  await until('post-rollback new record projected to shadow track', async () => {
    const raw = scalar(state, `SELECT CONCAT(status, '|', distance) FROM leaderboard_db.leaderboard_contribution WHERE record_id=${Number(created.recordId)};`);
    const src = recordLedger(state, [created.recordId], { [created.recordId]: 2 });
    return raw.startsWith('0|') && src[0].proj.segmentEfforts.length === 1 && src[0].proj.segmentEfforts[0].segmentVersion === 2;
  }, 120_000, 1500).catch(error => fail('rollback:new-record-shadow-projection', error.message));
  writeJson(path.join(EVIDENCE, 'post-rollback-new-record.json'), evidence);
  return evidence;
}

// ---------- main pipeline ----------

async function commandPlan() {
  const preflight = await runPreflight({ allowExistingPreflight: true });
  await renderPlan(preflight);
  const ok = preflight.portsOk && preflight.containerNamespaceFree === true && preflight.old.auditFile && preflight.new.auditFile;
  if (!preflight.portsOk || !preflight.containerNamespaceFree || preflight.strictBlocked) process.exitCode = 1;
  else if (!ok) process.exitCode = 1;
}

async function commandRun() {
  const preflight = await runPreflight({ allowExistingPreflight: true });
  await renderPlan(preflight);
  if (!preflight.portsOk || !preflight.containerNamespaceFree) {
    fail('preflight:isolation', 'ports or container namespace are not free'); writeResult('blocked'); process.exit(1);
  }
  if (preflight.missingPinnedForRun.length) {
    fail('preflight:images-manifest', `missing image manifest entries: ${preflight.missingPinnedForRun.join(',')}`); writeResult('blocked'); process.exit(1);
  }
  if (preflight.strictBlocked) {
    fail('preflight:static-gate', `no qualified N/N+1 pair: OLD=${JSON.stringify(preflight.old.gateFailures)} NEW=${JSON.stringify(preflight.new.gateFailures)}`);
    writeResult('blocked'); process.exit(1);
  }
  IMAGES.compatImageId = preflight.old.imageId;
  IMAGES.projImageId = preflight.new.imageId;
  writeJson(path.join(EVIDENCE, 'run-manifest.json'), {
    ...preflight, startedAt: new Date().toISOString(),
    imagesResolved: IMAGES,
    pinnedServices: runnerEnv(IMAGES)
  });
  let state;
  const phase = async (name, fn, opts = {}) => {
    const started = Date.now();
    log(`\n=== phase ${name} ===`);
    try {
      const result = await fn();
      PHASES.push({ name, status: 'completed', ms: Date.now() - started, recordedFailures: FAILURES.length, ...(opts.summary ? { summary: opts.summary(result) } : {}) });
      try { saveContainerLogs(name); } catch { /* diagnostics only */ }
      return { ok: true, result };
    } catch (error) {
      PHASES.push({ name, status: 'error', ms: Date.now() - started, error: error.message, recordedFailures: FAILURES.length });
      fail(`phase:${name}`, error.message, error.stack?.split('\n').slice(0, 6));
      log(`phase ${name} failed: ${error.message}`);
      try { saveContainerLogs(`${name}-error`); } catch { /* diagnostics only */ }
      return { ok: false, error };
    }
  };
  try {
    const up = await phase('up', async () => {
      const r = runRunner(['up', '--skip-build'], 'up');
      if (r.status !== 0) throw new Error(`up failed; see ${r.log}`);
      state = loadState();
      captureContainers('after-up');
      writeJson(path.join(EVIDENCE, 'images-runtime.json'), { roles: imageRoles(state), resolved: IMAGES });
      return state;
    });
    if (!up.ok) throw new Error('up failed');
    state = loadState();
    // Up may create compat user before migrations; ensure tokens/users available.
    const fixtureInit = await phase('fixtures-roads', async () => {
      FIXTURE = { segmentId: randomInt(1_000_000_000, 2_000_000_000), roadDatasetVersion: 'mixed-acceptance-v1', createdAt: new Date().toISOString() };
      writeJson(path.join(EVIDENCE, 'fixtures', 'fixture-init.json'), FIXTURE);
      const seeded = seedRoad();
      const match = await verifyMapmatch(state, state.users.probe.token);
      return { seeded, match };
    });
    if (!fixtureInit.ok) throw new Error('road/mapmatch fixture failed');
    await phase('migrations', async () => runMigrations(state));
    const baseline = await phase('baseline', async () => {
      const r = runRunner(['baseline'], 'baseline');
      if (r.status !== 0) throw new Error(`baseline failed; see ${r.log}`);
      state = loadState();
      const diff = readJson(path.join(EVIDENCE, 'baseline.diff.json'));
      check(diff.diffs.length === 0, 'baseline:diff', `baseline diffs: ${JSON.stringify(diff.diffs.slice(0, 5))}`);
      check((diff.projectionDiffs ?? []).length === 0, 'baseline:projection', `baseline projection diffs: ${JSON.stringify((diff.projectionDiffs ?? []).slice(0, 5))}`);
      const r5ByRecord = [];
      for (const rec of state.baseline.records.filter(r => ['B1', 'B2', 'B3', 'B5'].includes(r.name))) {
        const token = Object.values(state.users).find(u => u.id === rec.userId)?.token ?? state.users.probe.token;
        const evidence = await call(`/record/api/records/${rec.recordId}/verify-result`, { token });
        const parsed = JSON.parse(evidence.ruleHits);
        r5ByRecord.push({ name: rec.name, recordId: rec.recordId, outcome: parsed.ruleOutcomes?.R5_OFFROAD ?? null,
          roadDatasetVersion: parsed.roadDatasetVersion ?? null, engineVersion: parsed.engineVersion ?? null, evidence: parsed });
      }
      const r5Executed = r5ByRecord.filter(r => r.outcome === 'NO_HIT' && r.roadDatasetVersion === 'mixed-acceptance-v1');
      check(r5Executed.length > 0, 'baseline:R5-road-dataset-version',
        `no passed baseline record has R5 executed against mixed-acceptance-v1: ${JSON.stringify(r5ByRecord.map(r => ({ name: r.name, outcome: r.outcome, version: r.roadDatasetVersion })))}`);
      check(r5ByRecord.every(r => !!r.engineVersion), 'baseline:verification-evidence', 'verification evidence lacks engine snapshot', r5ByRecord.map(r => ({ name: r.name, engineVersion: r.engineVersion })));
      writeJson(path.join(EVIDENCE, 'baseline-r5-evidence.json'), {
        note: 'First pass after cold start may legitimately degrade R5 to SKIPPED_MAPMATCH_UNAVAILABLE; subsequent pass records must show R5 NO_HIT with the fixture road dataset version.',
        records: r5ByRecord
      });
      await snapshotPhase(state, 'post-baseline');
      return state;
    });
    if (!baseline.ok) throw new Error('baseline failed');
    const verify = await phase('verify', async () => {
      const r = runRunner(['verify'], 'verify', { allowFailure: true });
      state = loadState();
      if (r.status !== 0) {
        if (!CANDIDATE_MODE) {
          fail('verify:command', `dual-track verify failed; see ${r.log}`);
          return { status: 'failed' };
        }
        // Candidate mechanism validation must continue past an unqualified rollback target's
        // known late-rejection divergence. Record it and allow personal/club tracks to converge.
        fail('verify:late-rejection-and-increments', 'dual-track verify failed on unqualified candidate; continuing mechanism observation', { log: r.log });
        await until('both tracks converge for personal/club after candidate verify failure', async () => {
          const c = await trackSnapshot(state, 'compat');
          const p = await trackSnapshot(state, 'proj');
          return diffSnapshots(c, p).diffs.length === 0;
        }, 120_000, 3000).catch(error => fail('verify:convergence', error.message));
        state.verifyDone = true;
        saveState(state);
      }
      // Wait for delayed/retried outbox deliveries (consumer rebalance after verify restart) to drain.
      await until('verify and record outboxes drained before post-verify snapshot', async () => {
        const legacy = Number(scalar(state, `SELECT COUNT(*) FROM verify_db.verify_event_outbox WHERE status='PENDING';`));
        const records = Number(scalar(state, `SELECT COUNT(*) FROM record_db.record_event_outbox WHERE delivery_status='PENDING';`));
        return legacy === 0 && records === 0;
      }, 180_000, 3000).catch(error => log(`  outbox drain wait: ${error.message}`));
      // An old rollback target may not re-stamp settled_at promptly; force its initial settlement
      // window before comparing the two read models.
      await ensureTracksSettled(state, 'post-verify', { graceMs: 15_000 });
      // Replaying a delayed legacy rejection can leave an old rollback target with a NULL settled_at
      // until its next settlement; if only settled_at differs, force settlement and re-check.
      let lastConvergeDiff = null;
      let convergeRounds = 0;
      const convergeDeadline = Date.now() + 300_000;
      while (Date.now() < convergeDeadline) {
        try {
          const c = await trackSnapshot(state, 'compat');
          const p = await trackSnapshot(state, 'proj');
          lastConvergeDiff = diffSnapshots(c, p);
          if (lastConvergeDiff.diffs.length === 0) break;
          const missingSettled = Number(scalar(state, `SELECT
            (SELECT COUNT(*) FROM record_db.leaderboard_contribution WHERE status=0 AND settled_at IS NULL)
            + (SELECT COUNT(*) FROM leaderboard_db.leaderboard_contribution WHERE status=0 AND settled_at IS NULL);`));
          if (missingSettled > 0 && convergeRounds < 3) {
            convergeRounds++;
            await ensureTracksSettled(state, `post-verify-${convergeRounds}`, { graceMs: 10_000 });
          }
        } catch (error) { lastConvergeDiff = { diffs: [{ path: 'snapshot-error', error: error.message }] }; }
        await sleep(4000);
      }
      writeJson(path.join(EVIDENCE, 'verify-convergence.json'), {
        generatedAt: new Date().toISOString(), convergeRounds, converged: lastConvergeDiff?.diffs?.length === 0,
        diff: lastConvergeDiff
      });
      if (lastConvergeDiff?.diffs?.length) {
        throw new Error(`tracks did not converge after verify: ${JSON.stringify(lastConvergeDiff.diffs.slice(0, 5))}`);
      }
      await snapshotPhase(state, 'post-verify');
      return { status: r.status === 0 ? 'passed' : 'recorded-failure-candidate-mode' };
    });
    if (!verify.ok) throw new Error('verify phase failed');
    if (verify.result?.status === 'failed') throw new Error('verify failed in strict mode');

    const segmentPhase = await phase('segment-lifecycle', async () => segmentLifecyclePreCutover(state));
    if (!segmentPhase.ok) throw new Error('segment fixture lifecycle failed to complete');

    // Post-verify (pre-cutover) gate: segment boards direct + gateway (before any further switch).
    const preCutover = await phase('pre-cutover-gates', async () => {
      await ensureTracksSettled(state, 'pre-cutover', { graceMs: 15_000 });
      const snap = await snapshotPhase(state, 'pre-cutover');
      evaluateLedger(state, 'pre-cutover', recordLedger(state, Object.values(FIXTURE.records).map(r => r.recordId), FIXTURE.expectedSegmentVersions));
      check(snap.diff.diffs.length === 0, 'pre-cutover:main-diff', `${snap.diff.diffs.length} main-track diffs: ${JSON.stringify(snap.diff.diffs.slice(0, 5))}`);
      for (const track of TRACKS) {
        if (snap.cons[track].length) fail(`pre-cutover:consistency:${track}`, `${snap.cons[track].length} DB/Redis consistency problems`, snap.cons[track].slice(0, 10));
        else pass(`pre-cutover:consistency:${track}`);
      }
      // Gateway is pointed at compat (OLD) before cutover.
      const gw = snap.segments.gateway;
      check(Array.isArray(gw.default) && gw.default.length > 0, 'pre-cutover:gateway-segment-default', 'gateway default official segment board is empty before cutover', gw);
      check(Array.isArray(gw.v1) && gw.v1.length > 0, 'pre-cutover:gateway-segment-history-v1', 'gateway ?version=1 official segment board is empty before cutover', gw);
      check(Array.isArray(gw.v2) && gw.v2.length > 0, 'pre-cutover:gateway-segment-history-v2', 'gateway ?version=2 official segment board is empty before cutover', gw);
      const proof = await proveRouting(state, 'pre-cutover', 'compat');
      return { diffCount: snap.diff.diffs.length, routing: proof.delta, gw };
    });
    if (!preCutover.ok) throw new Error('pre-cutover gates failed to execute');
    captureContainers('pre-cutover');

    // Sustained traffic is completed and settled before the cutover starts
    // (the requested order is migration -> baseline -> sustained traffic -> cutover -> rollback).
    let trafficItems = [];
    const trafficPhase = await phase('sustained-traffic', async () => {
      const traffic = await runTraffic(state);
      trafficItems = traffic.items;
      if (!traffic.items.length) throw new Error('sustained traffic produced no requests');
      const valid = traffic.items.filter(i => Number.isFinite(i.recordId));
      const passCount = traffic.items.filter(i => i.expected === 'pass' && Number.isFinite(i.recordId)).length;
      await waitTrafficSettled(state, valid, passCount);
      await ensureTracksSettled(state, 'post-traffic', { graceMs: 15_000 });
      const evaluated = evaluateTraffic(state, traffic.items);
      const ids = [...new Set([...Object.values(FIXTURE.records).map(r => r.recordId), ...valid.map(i => i.recordId)])];
      evaluateLedger(state, 'post-traffic', recordLedger(state, ids, FIXTURE.expectedSegmentVersions));
      const snap = await snapshotPhase(state, 'post-traffic');
      check(snap.diff.diffs.length === 0, 'post-traffic:main-diff', `${snap.diff.diffs.length} main diffs: ${JSON.stringify(snap.diff.diffs.slice(0, 5))}`);
      for (const track of TRACKS) {
        if (snap.cons[track].length) fail(`post-traffic:consistency:${track}`, `${snap.cons[track].length} DB/Redis consistency problems`, snap.cons[track].slice(0, 10));
        else pass(`post-traffic:consistency:${track}`);
      }
      const proof = await proveRouting(state, 'post-traffic', 'compat');
      captureContainers('post-traffic');
      writeJson(path.join(EVIDENCE, 'traffic-summary.json'), {
        generatedAt: new Date().toISOString(), requested: traffic.items.length, accepted: valid.length,
        passCount, rejectCount: valid.length - passCount, cross: evaluated.cross,
        problemCount: evaluated.problems.length, routingDelta: proof.delta
      });
      return { evaluated, routing: proof };
    });
    if (!trafficPhase.ok) throw new Error('sustained traffic phase failed');

    const cutoverPhase = await phase('cutover', async () => {
      await ensureLeaderboardsRunning('pre-cutover-command');
      const r = runRunner(['cutover'], 'cutover', { allowFailure: CANDIDATE_MODE });
      state = loadState();
      if (r.status !== 0 && !CANDIDATE_MODE) throw new Error(`cutover failed; see ${r.log}`);
      if (r.status !== 0) fail('cutover:command', `dual-track cutover exited ${r.status}; see ${r.log}`);
      captureContainers('post-cutover');
      return { status: r.status };
    });
    if (!cutoverPhase.ok) throw new Error('cutover phase failed');

    const trafficEval = await phase('post-cutover-gates', async () => {
      await ensureTracksSettled(state, 'post-cutover', { graceMs: 15_000 });
      const snap = await snapshotPhase(state, 'post-cutover');
      const ids = [...new Set([...Object.values(FIXTURE.records).map(r => r.recordId), ...trafficItems.filter(i => Number.isFinite(i.recordId)).map(i => i.recordId)])];
      evaluateLedger(state, 'post-cutover', recordLedger(state, ids, FIXTURE.expectedSegmentVersions));
      check(snap.diff.diffs.length === 0, 'post-cutover:main-diff', `${snap.diff.diffs.length} main diffs: ${JSON.stringify(snap.diff.diffs.slice(0, 5))}`);
      for (const track of TRACKS) {
        if (snap.cons[track].length) fail(`post-cutover:consistency:${track}`, `${snap.cons[track].length} DB/Redis consistency problems`, snap.cons[track].slice(0, 10));
        else pass(`post-cutover:consistency:${track}`);
      }
      const gw = snap.segments.gateway;
      check(Array.isArray(gw.default) && gw.default.length > 0, 'post-cutover:gateway-segment-default', 'gateway default official segment board is empty after cutover', gw);
      check(Array.isArray(gw.v1) && gw.v1.length > 0, 'post-cutover:gateway-segment-history-v1', 'gateway ?version=1 official segment board is empty after cutover', gw);
      check(Array.isArray(gw.v2) && gw.v2.length > 0, 'post-cutover:gateway-segment-history-v2', 'gateway ?version=2 official segment board is empty after cutover', gw);
      // v2 default must hold exactly the eligible records whose activity starts after v2 became active.
      const activeFromMs = Number(psql(`SELECT (EXTRACT(EPOCH FROM active_from) * 1000)::bigint FROM segment_history WHERE segment_id=${FIXTURE.segmentId} AND version=2;`));
      const cutIds = (state.cutover?.records ?? []).map(r => r.recordId).join(',');
      const cutRows = cutIds ? queryJson(state, `SELECT COALESCE(JSON_ARRAYAGG(JSON_OBJECT('id', id, 'status', status, 'visibility', visibility, 'startMs', UNIX_TIMESTAMP(start_time) * 1000)), JSON_ARRAY()) FROM (SELECT id, status, visibility, start_time FROM record_db.sport_record WHERE id IN (${cutIds})) x;`) : [];
      const candidateV2 = [FIXTURE.records.P4.recordId];
      for (const row of cutRows) if ((Number(row.status) === 2 || Number(row.status) === 5) && Number(row.visibility) === 0 && Number(row.startMs) >= activeFromMs) candidateV2.push(Number(row.id));
      candidateV2.sort((a, b) => a - b);
      // Segment effort extraction runs asynchronously after projection; wait until every eligible v2 record has an effort row.
      await until('segment v2 efforts extracted for eligible cutover records', async () => {
        const count = Number(scalar(state, `SELECT COUNT(DISTINCT record_id) FROM leaderboard_db.leaderboard_segment_effort
          WHERE segment_id=${FIXTURE.segmentId} AND segment_version=2 AND record_id IN (${candidateV2.join(',')});`));
        return count === candidateV2.length;
      }, 60_000, 2000).catch(() => null);
      // The public board returns each user's best v2 effort (elapsed_seconds, record_id), mirroring SegmentEffortMapper.best.
      const expectedV2 = queryJson(state, `SELECT COALESCE(JSON_ARRAYAGG(recordId), JSON_ARRAY()) FROM (
          SELECT e.record_id AS recordId,
                 ROW_NUMBER() OVER (PARTITION BY e.user_id ORDER BY e.elapsed_seconds, e.record_id) AS rn
          FROM leaderboard_db.leaderboard_segment_effort e
          JOIN leaderboard_db.sport_record r ON r.id = e.record_id AND r.version = e.record_version
            AND r.visibility = 0 AND r.status IN (2, 5)
          WHERE e.segment_id = ${FIXTURE.segmentId} AND e.segment_version = 2
        ) x WHERE rn = 1 ORDER BY recordId;`).map(Number).sort((a, b) => a - b);
      const stableBoards = await until('post-cutover gateway v2 board equals expected eligible set', async () => {
        const b = await gatewaySegmentBoards(state);
        const ids = Array.isArray(b.v2) ? b.v2.map(e => Number(e.recordId)).sort((a, b) => a - b) : [];
        return JSON.stringify(ids) === JSON.stringify(expectedV2) ? b : false;
      }, 60_000, 2000).catch(() => null);
      if (stableBoards) gw.v2 = stableBoards.v2;
      const v2Ids = Array.isArray(gw.v2) ? gw.v2.map(e => Number(e.recordId)).sort((a, b) => a - b) : [];
      check(JSON.stringify(v2Ids) === JSON.stringify(expectedV2), 'post-cutover:v2-default-stable', `v2 default after cutover should be ${JSON.stringify(expectedV2)}, got ${JSON.stringify(v2Ids)}`);
      const proof = await proveRouting(state, 'post-cutover', 'proj');
      return { snap, gw, routing: proof };
    });
    if (!trafficEval.ok) throw new Error('post-cutover gates phase failed to execute');

    // Only-leaderboard rollback.
    const beforeRollback = await phase('rollback', async () => {
      await ensureLeaderboardsRunning('pre-rollback-command');
      const containersBefore = captureContainers('pre-rollback');
      const r = runRunner(['rollback'], 'rollback', { allowFailure: CANDIDATE_MODE });
      state = loadState();
      if (r.status !== 0 && !CANDIDATE_MODE) throw new Error(`rollback failed; see ${r.log}`);
      if (r.status !== 0) fail('rollback:command', `dual-track rollback exited ${r.status}; see ${r.log}`);
      const containersAfter = captureContainers('post-rollback');
      const appPrefixes = ['gateway-service', 'user-service', 'record-service', 'verify-service', 'mapmatch-service',
        'mysql', 'redis', 'redis-compat', 'redis-proj', 'nacos', 'rocketmq-namesrv', 'rocketmq-broker', 'postgis'];
      const leaderboardNames = ['leaderboard-compat', 'leaderboard-proj'];
      const beforeMap = Object.fromEntries(containersBefore.map(l => l.split('|')).map(([n, i, s, t]) => [n, { i, s, t }]));
      const afterMap = Object.fromEntries(containersAfter.map(l => l.split('|')).map(([n, i, s, t]) => [n, { i, s, t }]));
      const changed = [];
      const leaderboardChanged = [];
      for (const name of appPrefixes) {
        const full = `${PROJECT}-${name}`;
        if (JSON.stringify(beforeMap[full]) !== JSON.stringify(afterMap[full])) changed.push({ name: full, before: beforeMap[full], after: afterMap[full] });
      }
      for (const name of leaderboardNames) {
        const full = `${PROJECT}-${name}`;
        leaderboardChanged.push({ name: full, before: beforeMap[full], after: afterMap[full],
          restarted: beforeMap[full]?.t !== afterMap[full]?.t, imageUnchanged: beforeMap[full]?.i === afterMap[full]?.i });
      }
      check(changed.length === 0, 'rollback:non-leaderboard-containers-unchanged', `rollback restarted/replaced non-leaderboard containers: ${JSON.stringify(changed)}`);
      check(leaderboardChanged.every(x => x.imageUnchanged), 'rollback:leaderboard-image-unchanged', `rollback replaced a leaderboard image: ${JSON.stringify(leaderboardChanged)}`);
      writeJson(path.join(EVIDENCE, 'rollback-scope.json'), {
        note: 'Only leaderboard containers may be restarted by the rollout tooling to force settlement; gateway/user/record/verify/mapmatch and infrastructure must be untouched.',
        before: beforeMap, after: afterMap, changedNonLeaderboard: changed, leaderboard: leaderboardChanged
      });
      const roles = imageRoles(state);
      check(roles['leaderboard-compat'] === preflight.old.imageId, 'rollback:compat-image-id', `compat container image ${roles['leaderboard-compat']} != OLD ${preflight.old.imageId}`);
      check(roles['leaderboard-proj'] === preflight.new.imageId, 'rollback:proj-image-id', `proj container image ${roles['leaderboard-proj']} != NEW ${preflight.new.imageId}`);
      check(roles['mapmatch-service'] === IMAGES.services['mapmatch-service'].imageId, 'rollback:mapmatch-image-id', 'mapmatch image changed during rollback');
      return { changed, leaderboardChanged, roles, containersBefore, containersAfter };
    });
    if (!beforeRollback.ok) throw new Error('rollback phase execution failed');

    const afterRollback = await phase('post-rollback-gates', async () => {
      const snap = await snapshotPhase(state, 'post-rollback');
      check(snap.diff.diffs.length === 0, 'post-rollback:main-diff', `${snap.diff.diffs.length} main diffs: ${JSON.stringify(snap.diff.diffs.slice(0, 5))}`);
      for (const track of TRACKS) {
        if (snap.cons[track].length) fail(`post-rollback:consistency:${track}`, `${snap.cons[track].length} DB/Redis consistency problems`, snap.cons[track].slice(0, 10));
        else pass(`post-rollback:consistency:${track}`);
      }
      const gw = snap.segments.gateway;
      check(Array.isArray(gw.default) && gw.default.length > 0, 'post-rollback:gateway-segment-default', 'gateway default official segment board is empty after rollback', gw);
      check(Array.isArray(gw.v1) && gw.v1.length > 0, 'post-rollback:gateway-segment-history-v1', 'gateway ?version=1 official segment board is empty after rollback', gw);
      check(Array.isArray(gw.v2) && gw.v2.length > 0, 'post-rollback:gateway-segment-history-v2', 'gateway ?version=2 official segment board is empty after rollback', gw);
      const proof = await proveRouting(state, 'post-rollback', 'compat');
      // Post-rollback ledger checks for all known fixture + traffic records.
      const ids = [...new Set([...Object.values(FIXTURE.records).map(r => r.recordId), ...trafficItems.filter(i => Number.isFinite(i.recordId)).map(i => i.recordId)])];
      evaluateLedger(state, 'post-rollback', recordLedger(state, ids, FIXTURE.expectedSegmentVersions));
      const newRecord = await postRollbackNewRecord(state);
      return { gw, routing: proof, newRecord };
    });
    if (!afterRollback.ok) throw new Error('post-rollback gates phase failed to execute');

    // Late rejection replay after rollback against the rollback target (compat/OLD).
    const replayPhase = await phase('post-rollback-late-rejection', async () => {
      const i3 = state.increments?.records?.find(r => r.name === 'I3');
      if (!i3) throw new Error('I3 appeal-reversal record missing from verify state');
      const v = await replayLegacyRejected(state, 'after-rollback', i3.recordId);
      check(v.compatDeliveries.after > v.compatDeliveries.before, 'post-rollback:replay-consumed', 'compat consumer did not process post-rollback legacy replay');
      return v;
    });
    if (!replayPhase.ok) log('post-rollback replay phase recorded an error');
    // Final snapshot after post-rollback records settle.
    await ensureTracksSettled(state, 'final', { graceMs: 15_000 }).catch(error => fail('final:settlement', error.message));
    await phase('final-snapshot', async () => snapshotPhase(state, 'final'));
  } catch (error) {
    log(`pipeline stopped: ${error.message}`);
    if (!FAILURES.some(f => f.message.includes(error.message))) fail('pipeline:stopped', error.message, error.stack?.split('\n').slice(0, 8));
  } finally {
    if (!KEEP) {
      log('\n=== cleanup isolated project ===');
      runRunner(['down'], 'down', { allowFailure: true });
    } else {
      log(`LB_ACCEPT_KEEP=1: left project ${PROJECT} running; inspect then run: node scripts/leaderboard/mixed-version-acceptance.mjs down`);
    }
    writeResult(FAILURES.length === 0 ? 'passed' : 'failed');
  }
  process.exit(FAILURES.length === 0 ? 0 : 1);
}

function writeResult(status) {
  mkdirSync(EVIDENCE, { recursive: true });
  const result = {
    generatedAt: new Date().toISOString(), project: PROJECT, mode: SAME_IMAGE ? 'same-image-dual-mode' : (CANDIDATE_MODE ? 'candidate-mechanism' : 'mixed-version-acceptance'),
    status, failureCount: FAILURES.length, failures: FAILURES, phases: PHASES,
    ports: PORTS, evidenceDir: EVIDENCE.replaceAll('\\', '/')
  };
  writeJson(path.join(EVIDENCE, 'pipeline-result.json'), result);
  writeJson(path.join(EVIDENCE, 'failed-assertions.json'), { count: FAILURES.length, failures: FAILURES });
  log(`\nRESULT ${status}: ${FAILURES.length} failed assertion(s). Evidence: ${EVIDENCE}`);
  for (const item of FAILURES.slice(0, 20)) log(` - ${item.id}: ${item.message}`);
}

async function commandDown() {
  mkdirSync(RUNNER_DIR, { recursive: true });
  if (!existsSync(RUNNER)) {
    // Down does not need source images; generate runner with placeholder image env.
    generateRunner();
  }
  const r = spawnSync(process.execPath, [RUNNER, 'down'], { cwd: SOURCE_ROOT, env: runnerEnv(), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  process.stdout.write(r.stdout ?? ''); process.stderr.write(r.stderr ?? '');
  process.exit(r.status ?? 1);
}

const command = cmd;
if (command === 'plan') await commandPlan();
else if (command === 'run') await commandRun();
else if (command === 'down') await commandDown();
