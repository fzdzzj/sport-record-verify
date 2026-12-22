#!/usr/bin/env node
/**
 * Disposable real-stack evidence for the leaderboard projection deadlock and
 * post-retry-exhaustion recovery fix.
 *
 * Commands (all containers/volumes are scoped to LB_REC_PROJECT):
 *   deadlock-repro  run an unpatched image, seed adjacent missing snapshots and
 *                   publish real outbox events; capture InnoDB's deadlock graph
 *   accept          run the fixed images through retry exhaustion/DLQ, automatic
 *                   source-scan recovery, restart, source API outage, privacy,
 *                   delete, duplicate and late events; assert Redis == ledger
 *   lock-repro      reproduce a missed private-record rollback when the record lock
 *                   is held through MQ retry exhaustion (pre-fix image)
 *   lock-accept     prove the fixed image persists the lock-timeout retry, survives
 *                   leaderboard restart, and retracts the contribution after release
 *   down            remove only this project's containers and volumes
 *
 * Inputs:
 *   LB_REC_MANIFEST       build-release-images image-manifest.json (required)
 *   LB_REC_PROJECT        isolated Compose project name
 *   LB_REC_PORT_OFFSET    offset added to the isolated host ports
 *   LB_REC_EVIDENCE_DIR   evidence output directory
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import {
  copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync
} from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const COMMAND = process.argv[2] || 'help';
const PROJECT = process.env.LB_REC_PROJECT || 'sports-lbrec-20261222a';
const PORT_OFFSET = Number(process.env.LB_REC_PORT_OFFSET || 9000);
assert.match(PROJECT, /^[a-z0-9][a-z0-9_-]*$/);
assert.ok(Number.isInteger(PORT_OFFSET) && PORT_OFFSET >= 0 && PORT_OFFSET <= 15000);
const EVIDENCE = process.env.LB_REC_EVIDENCE_DIR
  ? path.resolve(process.env.LB_REC_EVIDENCE_DIR)
  : path.join(ROOT, 'work', 'mailbox', 'verification', 'leaderboard-projection-recovery-20261222');
const RUNTIME = path.join(ROOT, '.trae', 'tmp', `leaderboard-recovery-${PROJECT}`);
const COMPOSE_FILE = path.join(RUNTIME, 'isolated.compose.json');
const ENV_FILE = path.join(RUNTIME, 'local.env');
const STATE_FILE = path.join(RUNTIME, 'state.json');
const PORTS = {
  gateway: 41380 + PORT_OFFSET,
  leaderboard: 41384 + PORT_OFFSET,
  mapmatch: 41386 + PORT_OFFSET,
  nacos: 41848 + PORT_OFFSET,
  nacosGrpc: 42848 + PORT_OFFSET,
  mysql: 42306 + PORT_OFFSET,
  redis: 42379 + PORT_OFFSET,
  postgis: 42543 + PORT_OFFSET
};
const KEPT_SERVICES = [
  'gateway-service', 'user-service', 'record-service', 'verify-service',
  'leaderboard-service', 'mapmatch-service', 'mysql', 'redis', 'nacos',
  'rocketmq-namesrv', 'rocketmq-broker', 'postgis'
];
const INFRA = ['mysql', 'redis', 'nacos', 'rocketmq-namesrv', 'rocketmq-broker', 'postgis'];
const APPS = ['gateway-service', 'user-service', 'record-service', 'verify-service',
  'leaderboard-service', 'mapmatch-service'];
const CONSUMER_GROUP = `${PROJECT}-leaderboard-record-status-group`;
const DLQ_TOPIC = `%DLQ%${CONSUMER_GROUP}`;
const GIT_BASH = existsSync('D:\\git\\Git\\bin\\bash.exe') ? 'D:\\git\\Git\\bin\\bash.exe' : 'bash';

function log(...parts) { console.log(...parts); }
function docker(args, options = {}) {
  return execFileSync('docker', args, {
    encoding: 'utf8', maxBuffer: 128 * 1024 * 1024, cwd: ROOT, ...options
  });
}
function dockerInherit(args) {
  execFileSync('docker', args, { cwd: ROOT, stdio: 'inherit' });
}
function writeJson(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
}
function saveEvidence(name, value) {
  writeJson(path.join(EVIDENCE, name), value);
}
function state() {
  assert.ok(existsSync(STATE_FILE), `missing runtime state at ${STATE_FILE}; run the stack command first`);
  return JSON.parse(readFileSync(STATE_FILE, 'utf8'));
}
function saveState(value) { writeJson(STATE_FILE, value); }

async function until(label, probe, timeoutMs = 60_000, intervalMs = 500) {
  const started = Date.now();
  let lastError;
  while (Date.now() - started < timeoutMs) {
    try {
      const result = await probe();
      if (result) return result;
    } catch (error) { lastError = error; }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms: ${label}${lastError ? `; ${lastError.message}` : ''}`);
}
async function portFree(port) {
  return new Promise(resolve => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}
function envMapFrom(file) {
  const map = {};
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (/^[A-Z0-9_]+=/.test(line)) {
      const index = line.indexOf('=');
      map[line.slice(0, index)] = line.slice(index + 1);
    }
  }
  return map;
}
function prepareEnv() {
  mkdirSync(RUNTIME, { recursive: true });
  if (!existsSync(ENV_FILE)) {
    let env = readFileSync(path.join(ROOT, 'scripts', 'verify', 'env.example'), 'utf8');
    const mysqlPassword = 'SvRec-MySQL-' + randomBytes(18).toString('hex');
    const jwt = randomBytes(40).toString('hex');
    const values = {
      MYSQL_ROOT_PASSWORD: mysqlPassword,
      MYSQL_PASSWORD: mysqlPassword,
      POSTGRES_PASSWORD: 'SvRec-PG-' + randomBytes(18).toString('hex'),
      GOVERNANCE_TOKEN: randomBytes(40).toString('hex'),
      INTERNAL_API_TOKEN: randomBytes(40).toString('hex'),
      JWT_SECRET: jwt,
      APP_AUTH_JWT_SECRET: jwt
    };
    for (const [key, value] of Object.entries(values)) {
      const line = `${key}=${value}`;
      env = env.match(new RegExp(`^${key}=`, 'm'))
        ? env.replace(new RegExp(`^${key}=.*$`, 'm'), line) : env + '\n' + line + '\n';
    }
    writeFileSync(ENV_FILE, env);
  }
  const rootEnv = path.join(ROOT, '.env');
  if (!existsSync(rootEnv)) copyFileSync(ENV_FILE, rootEnv);
  return envMapFrom(ENV_FILE);
}
function patchBrokerCommand(command) {
  const asArray = Array.isArray(command);
  const script = asArray ? command[command.length - 1] : String(command);
  const needle = 'cat /home/rocketmq/conf/broker.conf > /tmp/sport-verify-broker.conf';
  const delays = 'messageDelayLevel = ' + Array(16).fill('1s').join(' ');
  assert.ok(script.includes(needle), 'unexpected RocketMQ broker command');
  const patched = script.replace(needle,
    `${needle}\nprintf '\\n${delays}\\n' >> /tmp/sport-verify-broker.conf`);
  return asArray ? [...command.slice(0, -1), patched] : patched;
}
function prepareCompose(manifest, options = {}) {
  const envMap = prepareEnv();
  const raw = docker([
    'compose', '--env-file', ENV_FILE, '-p', PROJECT,
    '-f', 'docker-compose.yml', '-f', 'docker-compose.services.yml', 'config', '--format', 'json'
  ]);
  const config = JSON.parse(raw);
  for (const name of Object.keys(config.services)) {
    if (!KEPT_SERVICES.includes(name)) delete config.services[name];
  }
  for (const [name, entry] of Object.entries(config.services)) {
    entry.container_name = `${PROJECT}-${name}`;
    delete entry.ports;
    delete entry.build;
    entry.environment ??= {};
    for (const [key, value] of Object.entries(envMap)) {
      if (key in entry.environment) entry.environment[key] = value;
    }
    if (entry.depends_on) {
      for (const dep of Object.keys(entry.depends_on)) {
        if (!config.services[dep]) delete entry.depends_on[dep];
      }
    }
  }
  const redisTemplate = JSON.parse(JSON.stringify(config.services.redis));
  const leaderboardTemplate = JSON.parse(JSON.stringify(config.services['leaderboard-service']));
  const publish = (name, target, published) => {
    config.services[name].ports = [{
      target, published: String(published), host_ip: '127.0.0.1', protocol: 'tcp', mode: 'ingress'
    }];
  };
  publish('gateway-service', 8080, PORTS.gateway);
  publish('leaderboard-service', 8084, PORTS.leaderboard);
  publish('mapmatch-service', 8085, PORTS.mapmatch);
  publish('mysql', 3306, PORTS.mysql);
  publish('redis', 6379, PORTS.redis);
  publish('postgis', 5432, PORTS.postgis);
  config.services.nacos.ports = [
    { target: 8848, published: String(PORTS.nacos), host_ip: '127.0.0.1', protocol: 'tcp', mode: 'ingress' },
    { target: 9848, published: String(PORTS.nacosGrpc), host_ip: '127.0.0.1', protocol: 'tcp', mode: 'ingress' }
  ];
  config.services['gateway-service'].environment.SPRING_CLOUD_LOADBALANCER_CACHE_TTL = '2s';
  config.services.nacos.environment.JVM_XMS = '128m';
  config.services.nacos.environment.JVM_XMX = '256m';
  config.services.mysql.command = [
    ...(Array.isArray(config.services.mysql.command) ? config.services.mysql.command : []),
    '--innodb-buffer-pool-size=96M', '--performance-schema=OFF',
    '--innodb-print-all-deadlocks=ON'
  ];
  config.services.postgis.environment.POSTGRES_PASSWORD = envMap.POSTGRES_PASSWORD;
  config.services['rocketmq-namesrv'].environment.JAVA_OPT_EXT = '-Xms96m -Xmx192m';
  config.services['rocketmq-broker'].environment.JAVA_OPT_EXT =
    '-XX:-UseContainerSupport -Xms192m -Xmx384m -XX:MaxDirectMemorySize=192m';
  config.services['rocketmq-namesrv'].ports = [];
  config.services['rocketmq-broker'].ports = [];
  config.services['rocketmq-broker'].command = patchBrokerCommand(config.services['rocketmq-broker'].command);

  const lbUser = 'lb_rec_' + randomBytes(4).toString('hex');
  const lbPassword = randomBytes(24).toString('hex');
  const templateEnv = leaderboardTemplate.environment ?? {};
  const scanInterval = String(options.scanIntervalMs
    ?? process.env.LB_REC_SCAN_INTERVAL_MS ?? 2000);
  const commonLbEnv = {
    ...templateEnv,
    ...Object.fromEntries(Object.entries(envMap).filter(([key]) => key in templateEnv)),
    APP_AUTH_ENABLED: 'true',
    JAVA_TOOL_OPTIONS: '-XX:ActiveProcessorCount=2 -Xms64m -Xmx256m -XX:MaxDirectMemorySize=96m',
    TZ: 'Asia/Shanghai',
    SPRING_DATASOURCE_URL: 'jdbc:mysql://mysql:3306/leaderboard_db?useUnicode=true&characterEncoding=utf8&serverTimezone=Asia/Shanghai&useSSL=false&allowPublicKeyRetrieval=true',
    SPRING_DATASOURCE_USERNAME: lbUser,
    SPRING_DATASOURCE_PASSWORD: lbPassword,
    LEADERBOARD_MYSQL_SCHEMA: 'leaderboard_db',
    LEADERBOARD_PROJECTION_ENABLED: 'true',
    ROCKETMQ_RECORD_STATUS_LEGACY_RESULTS: 'false',
    ROCKETMQ_LEADERBOARD_CONSUMER_GROUP: CONSUMER_GROUP,
    ROCKETMQ_PRODUCER_GROUP: `${PROJECT}-leaderboard-producer-group`,
    SPRING_DATA_REDIS_HOST: 'redis',
    LEADERBOARD_PROJECTION_SCAN_INTERVAL_MS: scanInterval,
    LEADERBOARD_PROJECTION_SCAN_INITIAL_DELAY_MS: '1000',
    LEADERBOARD_MISSING_CONTRIBUTION_INTERVAL_MS: scanInterval,
    LEADERBOARD_MISSING_CONTRIBUTION_INITIAL_DELAY_MS: '1000',
    LEADERBOARD_SETTLE_INITIAL_DELAY_MS: '1000',
    LEADERBOARD_SETTLE_INTERVAL_MS: '2000',
    LEADERBOARD_SEGMENT_INTERVAL_MS: '2000',
    LEADERBOARD_MQ_CONSUMER_ENABLED: 'true',
    LEADERBOARD_SCHEDULER_ENABLED: String(options.schedulerEnabled ?? true),
    LEADERBOARD_CACHE_L1_ENABLED: 'false'
  };
  const lbService = config.services['leaderboard-service'];
  lbService.image = manifest.services['leaderboard-service'].imageId;
  lbService.environment = commonLbEnv;
  for (const svc of ['gateway-service', 'user-service', 'record-service', 'verify-service', 'mapmatch-service']) {
    const image = manifest.services[svc];
    assert.ok(image?.imageId, `image manifest is missing ${svc}`);
    const entry = config.services[svc];
    entry.image = image.imageId;
    entry.environment.APP_AUTH_ENABLED = 'true';
    entry.environment.JAVA_TOOL_OPTIONS = svc === 'record-service'
      ? '-XX:ActiveProcessorCount=2 -Xms64m -Xmx320m -XX:MaxDirectMemorySize=96m'
      : '-XX:ActiveProcessorCount=2 -Xms48m -Xmx192m -XX:MaxDirectMemorySize=96m';
  }
  writeJson(COMPOSE_FILE, config);
  return { config, envMap, lbUser, lbPassword, scanInterval };
}
function compose(args, options = {}) {
  return docker(['compose', '-p', PROJECT, '-f', COMPOSE_FILE, ...args], options);
}
function composeInherit(args) {
  dockerInherit(['compose', '-p', PROJECT, '-f', COMPOSE_FILE, ...args]);
}
async function waitHealthy(name, timeoutMs = 360_000) {
  await until(`${name} healthy`, async () => {
    const status = docker(['inspect', '-f',
      '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}',
      `${PROJECT}-${name}`]).trim();
    if (status === 'healthy' || status === 'running') return true;
    if (status === 'unhealthy' || status === 'exited') throw new Error(`${name} is ${status}`);
    return false;
  }, timeoutMs, 1500);
}
function mysql(sql) {
  return execFileSync('docker', [
    'exec', '-i', `${PROJECT}-mysql`, 'sh', '-c',
    'export MYSQL_PWD="$MYSQL_ROOT_PASSWORD"; exec mysql -uroot -BNr --default-character-set=utf8mb4'
  ], { input: sql, encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 }).trim();
}
function scalar(sql) { return mysql(sql).split(/\r?\n/)[0]?.trim() ?? ''; }
function queryRows(sql) {
  return mysql(sql).split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
}
function queryRow(sql) {
  const rows = queryRows(sql);
  return rows[0] ?? null;
}
function psql(sql) {
  return execFileSync('docker', [
    'exec', `${PROJECT}-postgis`, 'psql', '-U', 'postgres', '-d', 'road_db',
    '-At', '-v', 'ON_ERROR_STOP=1', '-c', sql
  ], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).replace(/\r/g, '').trim();
}
function redisCli(...args) {
  return execFileSync('docker', ['exec', `${PROJECT}-redis`, 'redis-cli', '--raw', ...args], {
    encoding: 'utf8', maxBuffer: 16 * 1024 * 1024
  }).replace(/\r/g, '').trim();
}
function createLbUser(cfg) {
  mysql([
    `CREATE USER IF NOT EXISTS '${cfg.lbUser}'@'%' IDENTIFIED BY '${cfg.lbPassword}';`,
    `ALTER USER '${cfg.lbUser}'@'%' IDENTIFIED BY '${cfg.lbPassword}';`,
    `GRANT SELECT, INSERT, UPDATE, DELETE ON leaderboard_db.* TO '${cfg.lbUser}'@'%';`,
    'FLUSH PRIVILEGES;'
  ].join('\n'));
}
function runMigrations() {
  for (const run of [1, 2]) {
    const result = spawnSync(GIT_BASH, ['scripts/db/migrate.sh'], {
      cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
      env: {
        ...process.env, MYSQL_CONTAINER: `${PROJECT}-mysql`,
        MYSQL_USER: 'root', MYSQL_PASSWORD: state().tokens.mysqlRoot
      }
    });
    mkdirSync(path.join(EVIDENCE, 'logs'), { recursive: true });
    writeFileSync(path.join(EVIDENCE, 'logs', `migrate-run${run}.log`),
      `exit=${result.status}\n${result.stdout ?? ''}\n${result.stderr ?? ''}`);
    assert.equal(result.status, 0, `migration run ${run} failed`);
  }
}
function seedRoad() {
  const schema = readFileSync(path.join(ROOT, 'scripts', 'mapmatch', 'road_schema.sql'), 'utf8');
  psql(schema + `
    INSERT INTO road_edge (osm_way_id, name, highway_type, road_level, geom)
    SELECT -8801, 'Recovery acceptance road', 'residential', 4,
      ST_GeomFromText('LINESTRING(121.5 31.19,121.5 31.24)',4326)
    WHERE NOT EXISTS (SELECT 1 FROM road_edge WHERE osm_way_id=-8801);
    COMMENT ON TABLE road_edge IS 'sports-dataset:recovery-acceptance-v1';
  `);
}
async function waitNacos(serviceName, timeoutMs = 120_000) {
  await until(`${serviceName} registered in Nacos`, async () => {
    const response = await fetch(
      `http://127.0.0.1:${PORTS.nacos}/nacos/v1/ns/instance/list?serviceName=${serviceName}`,
      { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) return false;
    const body = await response.json();
    return (body.hosts ?? []).some(host => host.healthy !== false);
  }, timeoutMs, 1000);
}
async function waitReadiness(port, timeoutMs = 180_000) {
  await until(`readiness on ${port}`, async () => {
    const response = await fetch(`http://127.0.0.1:${port}/actuator/health/readiness`,
      { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) return false;
    return (await response.json()).status === 'UP';
  }, timeoutMs, 1000);
}
async function call(route, { token, method = 'GET', body, expected = 0, base = PORTS.gateway, timeout = 30_000 } = {}) {
  const response = await fetch(`http://127.0.0.1:${base}${route}`, {
    method, signal: AbortSignal.timeout(timeout),
    headers: {
      ...(token ? { authorization: 'Bearer ' + token } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {})
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const result = await response.json();
  const codes = Array.isArray(expected) ? expected : [expected];
  assert.ok(codes.includes(result.code),
    `${method} ${route}: expected ${expected}, got ${result.code} HTTP ${response.status} ${result.message}`);
  return result.data;
}
function writable(pointCount = 41, meters = 8) {
  const start = Date.now() - 240_000;
  return {
    requestId: randomUUID(), sportType: 1, distance: 3,
    points: Array.from({ length: pointCount }, (_, seq) => ({
      seq, lat: Number((31.2 + seq * meters / 111_320).toFixed(7)),
      lng: 121.5, ts: start + seq * 5000
    }))
  };
}
async function untilRecordStatus(token, id, expected, timeoutMs = 90_000) {
  return until(`record ${id} status ${expected}`, async () => {
    const record = await call(`/record/api/records/${id}`, { token });
    return record?.status === expected ? record : null;
  }, timeoutMs, 600);
}
function contribution(recordId) {
  return queryRow(`SELECT JSON_OBJECT('recordId', record_id, 'userId', user_id,
    'distance', distance, 'status', status, 'settledAt',
    DATE_FORMAT(settled_at, '%Y-%m-%d %H:%i:%s')) AS x
    FROM leaderboard_db.leaderboard_contribution WHERE record_id=${Number(recordId)};`);
}
function snapshot(recordId) {
  return queryRow(`SELECT JSON_OBJECT('id', id, 'userId', user_id, 'status', status,
    'version', version, 'visibility', visibility, 'sportType', sport_type,
    'distance', distance, 'verifiedDistanceKm', verified_distance_km,
    'coverage', valid_coverage_ratio) AS x
    FROM leaderboard_db.sport_record WHERE id=${Number(recordId)};`);
}
function overallScore(userId) {
  const raw = redisCli('ZSCORE', 'leaderboard:overall', String(userId));
  return raw === '' || raw == null ? 0 : Number(raw);
}
function activeSum(userId) {
  return Number(scalar(`SELECT COALESCE(SUM(distance),0)
    FROM leaderboard_db.leaderboard_contribution WHERE user_id=${Number(userId)} AND status=0;`));
}
function ledgerState(userId, recordId) {
  return {
    at: new Date().toISOString(),
    contribution: contribution(recordId),
    contributionRows: Number(scalar(`SELECT COUNT(*) FROM leaderboard_db.leaderboard_contribution WHERE record_id=${Number(recordId)};`)),
    snapshot: snapshot(recordId),
    activeSum: activeSum(userId),
    redisScore: overallScore(userId),
    activeRowsForUser: Number(scalar(`SELECT COUNT(*) FROM leaderboard_db.leaderboard_contribution WHERE user_id=${Number(userId)} AND status=0;`))
  };
}
function dlqText() {
  try {
    return docker(['exec', `${PROJECT}-rocketmq-broker`, 'sh', 'mqadmin', 'printMsg',
      '-n', 'rocketmq-namesrv:9876', '-t', DLQ_TOPIC]);
  } catch (error) {
    return String(error.stderr ?? error.message ?? error);
  }
}
function serviceLogs(service, tail = 500) {
  const result = spawnSync('docker', ['logs', `--tail=${tail}`, `${PROJECT}-${service}`], {
    encoding: 'utf8', maxBuffer: 128 * 1024 * 1024
  });
  return (result.stdout ?? '') + (result.stderr ?? '');
}
function stopService(service) { docker(['stop', `${PROJECT}-${service}`]); }
function startService(service) { docker(['start', `${PROJECT}-${service}`]); }
function restartService(service) { docker(['restart', `${PROJECT}-${service}`]); }
function nowIso() { return new Date().toISOString(); }
function imageFacts(manifest) {
  const lb = manifest.services?.['leaderboard-service'];
  return {
    manifestSnapshotSha: manifest.snapshotSha ?? manifest.gitSha ?? null,
    manifestLabel: manifest.label ?? null,
    leaderboardImageId: lb?.imageId ?? null,
    leaderboardImageRef: lb?.ref ?? null,
    leaderboardJarSha256: lb?.jarSha256 ?? null,
    services: manifest.services
  };
}

async function startReadyAppStack(label) {
  mkdirSync(path.join(EVIDENCE, 'raw'), { recursive: true });
  const st = await bootstrapStack({
    scanIntervalMs: Number(process.env.LB_REC_SCAN_INTERVAL_MS || 1000)
  });
  seedRoad();
  log(`Starting all six application services for ${label} ...`);
  composeInherit(['up', '-d', '--no-build', ...APPS]);
  for (const name of APPS) await waitHealthy(name);
  for (const name of APPS) await waitNacos(name, 120_000);
  await waitReadiness(PORTS.leaderboard);
  saveEvidence('stack.json', {
    at: nowIso(), label, project: PROJECT, ports: PORTS, scanIntervalMs: st.scanIntervalMs,
    imageFacts: st.manifest, consumerGroup: CONSUMER_GROUP
  });
  return st;
}

async function registerTestUser(label) {
  const phone = '19' + String(randomInt(0, 1_000_000_000)).padStart(9, '0');
  const password = randomBytes(18).toString('hex');
  await until(`${label} user registered`, async () => {
    try {
      await call('/api/auth/register', {
        method: 'POST', body: { phone, password, nickname: label }
      });
    } catch (error) {
      if (!String(error.message).includes('手机号已注册')) throw error;
    }
    return true;
  }, 120_000, 1500);
  const userId = Number(scalar(`SELECT id FROM user_db.user WHERE phone='${phone}';`));
  assert.ok(Number.isSafeInteger(userId) && userId > 0);
  const login = await call('/api/auth/login', { method: 'POST', body: { phone, password } });
  assert.ok(login.accessToken);
  saveState({ ...state(), user: { id: userId, phone } });
  return { userId, phone, token: login.accessToken };
}

async function submitPublicPass(token, label) {
  const accepted = await call('/record/api/records', { method: 'POST', token, body: writable() });
  const id = Number(accepted.recordId);
  const detail = await untilRecordStatus(token, id, 2, 120_000);
  const verify = await call(`/record/api/records/${id}/verify-result`, { token });
  assert.ok(detail.status === 2 && verify.verdict === 1,
    `${label} was not accepted as PASS: ${JSON.stringify({ id, status: detail.status, verdict: verify.verdict })}`);
  return id;
}

function sourceState(recordId) {
  return queryRow(`SELECT JSON_OBJECT('id', id, 'userId', user_id, 'status', status,
    'visibility', visibility, 'version', version, 'distance', distance,
    'verifiedDistanceKm', verified_distance_km) AS x
    FROM record_db.sport_record WHERE id=${Number(recordId)};`);
}

function retryRows(recordId) {
  return queryRows(`SELECT JSON_OBJECT('recordId', record_id, 'recordVersion', record_version,
    'attempts', attempts, 'lastError', last_error,
    'nextAttemptAt', DATE_FORMAT(next_attempt_at, '%Y-%m-%d %H:%i:%s.%f')) AS x
    FROM leaderboard_db.leaderboard_projection_retry
    WHERE record_id=${Number(recordId)};`);
}

function holdControlledLock(recordId, ttlMs = 600_000) {
  const key = `lock:rollback:${Number(recordId)}`;
  redisCli('HSET', key, 'controlled-lock-contention-test', '1');
  redisCli('PEXPIRE', key, String(ttlMs));
  assert.equal(Number(redisCli('EXISTS', key)), 1, `failed to hold ${key}`);
  const pttl = Number(redisCli('PTTL', key));
  assert.ok(pttl > 60_000, `controlled lock TTL too short: ${pttl}`);
  return { key, ttlMs, pttlAtHold: pttl };
}

function releaseControlledLock(key) {
  redisCli('DEL', key);
  assert.equal(Number(redisCli('EXISTS', key)), 0, `failed to release ${key}`);
}

async function sendEventAndAwait(tag, event, expectedHits = 1) {
  const before = serviceLogs('leaderboard-service', 3000)
    .split(event.eventId).length - 1;
  for (let i = 0; i < expectedHits; i += 1) {
    const raw = docker(['exec', `${PROJECT}-rocketmq-broker`, 'sh', 'mqadmin', 'sendMessage',
      '-n', 'rocketmq-namesrv:9876', '-t', 'record-verify-events', '-c', tag,
      '-p', JSON.stringify(event), '-k', event.eventId]);
    assert.ok(raw.includes('SEND_OK'), `sendMessage failed: ${raw.slice(0, 300)}`);
  }
  await until(`consumer processed ${expectedHits} event(s) ${event.eventId}`, async () =>
    (serviceLogs('leaderboard-service', 3000).split(event.eventId).length - 1) >= before + expectedHits,
  20_000, 300);
}
function bootstrapStack(options = {}) {
  mkdirSync(EVIDENCE, { recursive: true });
  mkdirSync(path.join(EVIDENCE, 'logs'), { recursive: true });
  assert.ok(!existsSync(STATE_FILE), `state exists at ${STATE_FILE}; run \`down\` or use a new LB_REC_PROJECT`);
  return (async () => {
    for (const port of Object.values(PORTS)) {
      assert.ok(await portFree(port), `host port ${port} is occupied`);
    }
    const manifestPath = process.env.LB_REC_MANIFEST;
    assert.ok(manifestPath && existsSync(manifestPath),
      'set LB_REC_MANIFEST to a build-release-images image-manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const cfg = prepareCompose(manifest, options);
    const envMap = cfg.envMap;
    const st = {
      project: PROJECT, ports: PORTS, manifestPath, manifest: imageFacts(manifest),
      createdAt: nowIso(), cfg, scanIntervalMs: Number(cfg.scanInterval),
      tokens: {
        governance: envMap.GOVERNANCE_TOKEN, internal: envMap.INTERNAL_API_TOKEN,
        jwt: envMap.JWT_SECRET, appAuthJwt: envMap.APP_AUTH_JWT_SECRET,
        mysqlRoot: envMap.MYSQL_ROOT_PASSWORD
      }
    };
    saveState(st);
    log(`Starting isolated infra for ${PROJECT} ...`);
    composeInherit(['up', '-d', '--no-build', ...INFRA]);
    for (const name of INFRA) await waitHealthy(name);
    createLbUser(cfg);
    runMigrations();
    return st;
  })();
}

async function commandDeadlockRepro() {
  const st = await bootstrapStack({ scanIntervalMs: 60_000, schedulerEnabled: false });
  const records = 600;
  const userId = 2;
  const values = [];
  const outbox = [];
  const baseId = 900000;
  for (let i = 0; i < records; i += 1) {
    const id = baseId + i;
    const requestId = randomUUID();
    values.push(`(${id}, '${requestId}', ${userId}, 1, 2, 0, 1, 3.00, 3.00, 1.0000, 120,
      NOW() - INTERVAL 300 SECOND, NOW() - INTERVAL 180 SECOND, NOW())`);
    outbox.push(`('${randomUUID()}', ${id}, ${userId}, 'RECORD_STATUS_CHANGED', 1, 2,
      'repro', 'PENDING', 0, NOW(3), NOW(3), NULL)`);
  }
  mysql(`INSERT INTO record_db.sport_record
    (id, request_id, user_id, sport_type, status, visibility, version, distance,
     verified_distance_km, valid_coverage_ratio, duration, start_time, end_time, created_at)
    VALUES ${values.join(',')};
    INSERT INTO record_db.record_event_outbox
    (event_id, record_id, user_id, event_type, record_version, record_status,
     trace_id, delivery_status, attempts, created_at, next_attempt_at, sent_at)
    VALUES ${outbox.join(',')};`);
  mysql("SET GLOBAL log_output='TABLE'; SET GLOBAL general_log=ON;");
  log('Starting record-service relay and unpatched leaderboard-service ...');
  composeInherit(['up', '-d', '--no-build', 'record-service', 'leaderboard-service']);
  await waitHealthy('record-service');
  await waitHealthy('leaderboard-service');
  const started = Date.now();
  let graph = '';
  let leaderLogs = '';
  await until('InnoDB deadlock graph captured', async () => {
    const innodb = docker([
      'exec', `${PROJECT}-mysql`, 'sh', '-c',
      'export MYSQL_PWD="$MYSQL_ROOT_PASSWORD"; exec mysql -uroot -e "SHOW ENGINE INNODB STATUS\\G"'
    ]);
    const match = /LATEST DETECTED DEADLOCK[\s\S]*?(?=\n------------\nTRANSACTIONS|\nTRANSACTIONS\n|$)/.exec(innodb);
    if (match && !match[0].includes('No deadlocks')) {
      graph = match[0];
      leaderLogs = serviceLogs('leaderboard-service', 2500);
      return leaderLogs.includes('DeadlockLoserDataAccessException')
        || leaderLogs.includes('Deadlock found when trying to get lock');
    }
    return false;
  }, 90_000, 500);
  const elapsedMs = Date.now() - started;
  const threadIds = [...graph.matchAll(/MySQL thread id (\d+)/g)].map(m => Number(m[1]));
  mkdirSync(path.join(EVIDENCE, 'raw'), { recursive: true });
  writeFileSync(path.join(EVIDENCE, 'raw', 'mysql-innodb-deadlock-graph.txt'), graph + '\n');
  let generalLog = [];
  if (threadIds.length > 0) {
    generalLog = queryRows(`SELECT JSON_OBJECT('eventTime', event_time, 'threadId', thread_id,
      'commandType', command_type, 'argument', CONVERT(argument USING utf8mb4)) AS x
      FROM mysql.general_log
      WHERE thread_id IN (${[...new Set(threadIds)].join(',')})
        AND argument NOT LIKE '%general_log%' AND argument NOT LIKE '%SHOW ENGINE%'
      ORDER BY event_time, thread_id;`);
    writeFileSync(path.join(EVIDENCE, 'raw', 'mysql-general-log-conflicting-threads.json'),
      JSON.stringify(generalLog, null, 2) + '\n');
  }
  const generalLogText = generalLog.map(row => `${row.threadId}: ${row.argument}`).join('\n');
  writeFileSync(path.join(EVIDENCE, 'raw', 'leaderboard-deadlock-repro.log'), leaderLogs + '\n');
  writeFileSync(path.join(EVIDENCE, 'raw', 'mysql-deadlock-log.log'),
    docker(['logs', `${PROJECT}-mysql`]));
  const db = {
    sourceRows: Number(scalar(`SELECT COUNT(*) FROM record_db.sport_record WHERE id BETWEEN ${baseId} AND ${baseId + records - 1};`)),
    localSnapshotRows: Number(scalar(`SELECT COUNT(*) FROM leaderboard_db.sport_record WHERE id BETWEEN ${baseId} AND ${baseId + records - 1};`)),
    activeContributions: Number(scalar(`SELECT COUNT(*) FROM leaderboard_db.leaderboard_contribution WHERE record_id BETWEEN ${baseId} AND ${baseId + records - 1} AND status=0;`)),
    outboxSent: Number(scalar(`SELECT COUNT(*) FROM record_db.record_event_outbox WHERE record_id BETWEEN ${baseId} AND ${baseId + records - 1} AND delivery_status='SENT';`))
  };
  const consumerFailures = (leaderLogs.match(/DeadlockLoserDataAccessException/g) ?? []).length;
  const facts = {
    at: nowIso(), project: PROJECT, command: 'deadlock-repro',
    traceableBuild: st.manifest,
    seededRecordRange: [baseId, baseId + records - 1],
    firstDeadlockCapturedAfterMs: elapsedMs,
    consumerDeadlockExceptionsInLast2500Lines: consumerFailures,
    conflictingThreadIds: [...new Set(threadIds)],
    generalLogShowsSelectForUpdateBeforeInsert: generalLogText.includes('SELECT version FROM sport_record')
      && generalLogText.includes('FOR UPDATE') && generalLogText.includes('INSERT INTO sport_record'),
    deadlockGraphContainsInsertSportRecord: graph.includes('INSERT INTO sport_record'),
    database: db,
    rawEvidence: {
      graph: 'raw/mysql-innodb-deadlock-graph.txt',
      generalLog: 'raw/mysql-general-log-conflicting-threads.json',
      leaderboardLog: 'raw/leaderboard-deadlock-repro.log',
      mysqlLog: 'raw/mysql-deadlock-log.log'
    }
  };
  saveEvidence('deadlock-repro.json', facts);
  log(JSON.stringify(facts, null, 2));
  assert.ok(consumerFailures > 0, 'unpatched consumer did not report a deadlock');
  assert.ok(graph.includes('sport_record'), 'captured InnoDB graph does not mention sport_record');
  assert.ok(db.activeContributions < db.sourceRows, 'expected the deadlock wave to leave some projections missing');
  log('Deadlock reproduction evidence captured. Stop the stack with: node scripts/leaderboard/recovery-acceptance.mjs down');
}

async function commandAccept() {
  const st = await bootstrapStack({
    scanIntervalMs: Number(process.env.LB_REC_SCAN_INTERVAL_MS || 1000)
  });
  seedRoad();
  log('Starting all six application services ...');
  composeInherit(['up', '-d', '--no-build', ...APPS]);
  for (const name of APPS) await waitHealthy(name);
  for (const name of ['gateway-service', 'user-service', 'record-service', 'verify-service',
    'leaderboard-service', 'mapmatch-service']) {
    await waitNacos(name, 120_000);
  }
  await waitReadiness(PORTS.leaderboard);
  saveEvidence('stack.json', {
    at: nowIso(), project: PROJECT, ports: PORTS, scanIntervalMs: st.scanIntervalMs,
    imageFacts: st.manifest, consumerGroup: CONSUMER_GROUP
  });

  const phone = '19' + String(randomInt(0, 1_000_000_000)).padStart(9, '0');
  const password = randomBytes(18).toString('hex');
  await until('user registered', async () => {
    try {
      await call('/api/auth/register', {
        method: 'POST', body: { phone, password, nickname: 'Recovery runner' }
      });
    } catch (error) {
      if (!String(error.message).includes('手机号已注册')) throw error;
    }
    return true;
  }, 120_000, 1500);
  const userId = Number(scalar(`SELECT id FROM user_db.user WHERE phone='${phone}';`));
  assert.ok(Number.isSafeInteger(userId) && userId > 0);
  const login = await call('/api/auth/login', { method: 'POST', body: { phone, password } });
  const token = login.accessToken;
  assert.ok(token);
  saveState({ ...st, user: { id: userId, phone } });
  const checks = [];
  function check(name, ok, detail) {
    checks.push({ name, pass: Boolean(ok), detail });
    assert.ok(ok, `${name}: ${JSON.stringify(detail)}`);
  }
  const submit = async label => {
    const accepted = await call('/record/api/records', { method: 'POST', token, body: writable() });
    const id = Number(accepted.recordId);
    const detail = await untilRecordStatus(token, id, 2, 120_000);
    const verify = await call(`/record/api/records/${id}/verify-result`, { token });
    check(`${label} accepted as PASS`, detail.status === 2 && verify.verdict === 1,
      { recordId: id, status: detail.status, verdict: verify.verdict });
    return id;
  };
  log('Submitting baseline PASS record ...');
  const baselineId = await submit('baseline');
  await until('baseline active contribution and settled_at', async () => {
    const row = contribution(baselineId);
    return row?.status === 0 && row.settledAt && Math.abs(activeSum(userId) - overallScore(userId)) < 0.005;
  }, 60_000, 500);
  const baselineSettledAt = contribution(baselineId).settledAt;
  check('baseline contribution active and settled', Boolean(baselineSettledAt),
    { baselineId, baselineSettledAt, state: ledgerState(userId, baselineId) });
  check('baseline Redis score equals ledger', Math.abs(activeSum(userId) - overallScore(userId)) < 0.005,
    ledgerState(userId, baselineId));

  log('Creating target PASS while leaderboard is stopped ...');
  stopService('leaderboard-service');
  const targetId = await submit('recovery-target');
  await until('target outbox event SENT', async () =>
    Number(scalar(`SELECT COUNT(*) FROM record_db.record_event_outbox
      WHERE record_id=${targetId} AND event_type='RECORD_STATUS_CHANGED' AND delivery_status='SENT';`)) === 1,
  30_000, 300);
  check('target local snapshot/contribution missing while leaderboard stopped',
    snapshot(targetId) == null && contribution(targetId) == null,
    { targetId, snapshot: snapshot(targetId), contribution: contribution(targetId) });

  stopService('record-service');
  const outageAt = nowIso();
  startService('leaderboard-service');
  await waitHealthy('leaderboard-service');
  await until('target event exhausted into DLQ after source API outage', async () => {
    const text = dlqText();
    return text.includes(`"recordId":${targetId}`);
  }, 90_000, 1000);
  const dlqRaw = dlqText();
  writeFileSync(path.join(EVIDENCE, 'raw', 'rocketmq-dlq.txt'), dlqRaw + '\n');
  check('retry-exhausted state: SENT outbox, DLQ message, missing local snapshot/contribution',
    Number(scalar(`SELECT COUNT(*) FROM record_db.record_event_outbox
      WHERE record_id=${targetId} AND event_type='RECORD_STATUS_CHANGED' AND delivery_status='SENT';`)) === 1
      && dlqRaw.includes(`"recordId":${targetId}`)
      && snapshot(targetId) == null && contribution(targetId) == null,
    { targetId, sourceOutbox: scalar(`SELECT delivery_status FROM record_db.record_event_outbox
      WHERE record_id=${targetId} AND event_type='RECORD_STATUS_CHANGED';`),
      dlqHasTarget: dlqRaw.includes(`"recordId":${targetId}`),
      snapshot: snapshot(targetId), contribution: contribution(targetId) });
  saveEvidence('retry-exhausted.json', {
    at: nowIso(), targetId, baselineId, baselineSettledAt, sourceApiDownAt: outageAt,
    outbox: scalar(`SELECT delivery_status FROM record_db.record_event_outbox
      WHERE record_id=${targetId} AND event_type='RECORD_STATUS_CHANGED';`),
    dlqContainsTarget: true, snapshot: snapshot(targetId), contribution: contribution(targetId)
  });

  log('Restarting record-service; waiting for automatic authoritative-source recovery ...');
  startService('record-service');
  await waitHealthy('record-service');
  await waitNacos('record-service', 120_000);
  await until('record service reachable again', async () => {
    const record = await call(`/record/api/records/${targetId}`, { token });
    return record?.status === 2;
  }, 90_000, 700);
  const recoveryStartedAt = Date.now();
  const recoveryDeadlineMs = Number(process.env.LB_REC_RECOVERY_DEADLINE_MS || 30_000);
  await until('target auto-recovered with exactly one ACTIVE contribution and settled_at', async () => {
    const row = contribution(targetId);
    const snap = snapshot(targetId);
    return snap?.status === 2 && snap.visibility === 0
      && row?.status === 0 && row.distance != null && row.settledAt
      && Math.abs(activeSum(userId) - overallScore(userId)) < 0.005;
  }, recoveryDeadlineMs, 250);
  const recoveryMs = Date.now() - recoveryStartedAt;
  const postRecovery = ledgerState(userId, targetId);
  saveEvidence('recovery.json', {
    at: nowIso(), targetId, baselineId, baselineSettledAt,
    configuredScanIntervalMs: st.scanIntervalMs,
    measuredRecoveryMsAfterSourceReady: recoveryMs,
    assertedRecoveryDeadlineMs: recoveryDeadlineMs,
    state: postRecovery,
    leaderboardRecoveryLog: (serviceLogs('leaderboard-service', 2500)
      .match(/.*(?:权威源|缺失贡献|入榜成功).*/g) ?? []).slice(-30)
  });
  check('automatic recovery within declared deadline', recoveryMs <= recoveryDeadlineMs,
    { recoveryMs, recoveryDeadlineMs });
  check('recovered record has exactly one matching ACTIVE contribution',
    postRecovery.contributionRows === 1 && postRecovery.contribution.status === 0
      && Math.abs(Number(postRecovery.contribution.distance) - Number(scalar(
        `SELECT COALESCE(verified_distance_km, distance) FROM record_db.sport_record WHERE id=${targetId};`))) < 0.005,
    postRecovery);
  check('Redis overall score equals active ledger after recovery',
    Math.abs(postRecovery.activeSum - postRecovery.redisScore) < 0.005, postRecovery);
  check('baseline settled_at unchanged by recovery sweep',
    contribution(baselineId).settledAt === baselineSettledAt,
    { before: baselineSettledAt, after: contribution(baselineId).settledAt });

  log('Exercising private/restore/delete and duplicate/late events ...');
  await call(`/record/api/records/${targetId}/visibility?visibility=2`, { method: 'PATCH', token });
  await until('target private rolls back contribution and Redis', async () => {
    const row = contribution(targetId);
    const snap = snapshot(targetId);
    return snap?.visibility === 2 && row?.status === 1
      && Math.abs(activeSum(userId) - overallScore(userId)) < 0.005;
  }, 60_000, 400);
  const privateState = ledgerState(userId, targetId);
  check('private record withdrawn from ACTIVE ledger and Redis',
    privateState.snapshot.visibility === 2 && privateState.contribution.status === 1
      && Math.abs(privateState.activeSum - privateState.redisScore) < 0.005, privateState);

  await call(`/record/api/records/${targetId}/visibility?visibility=0`, { method: 'PATCH', token });
  await until('target restored to public becomes ACTIVE again', async () => {
    const row = contribution(targetId);
    const snap = snapshot(targetId);
    return snap?.visibility === 0 && row?.status === 0 && row.settledAt
      && Math.abs(activeSum(userId) - overallScore(userId)) < 0.005;
  }, 60_000, 400);
  const restoredState = ledgerState(userId, targetId);
  check('restored record active once with fresh settlement and matching Redis',
    restoredState.contributionRows === 1 && restoredState.contribution.status === 0
      && Math.abs(restoredState.activeSum - restoredState.redisScore) < 0.005, restoredState);

  await call(`/record/api/records/${targetId}`, { method: 'DELETE', token });
  await until('deleted record becomes tombstone and contribution is inactive', async () => {
    const snap = snapshot(targetId);
    const row = contribution(targetId);
    return snap?.status === null && row?.status === 1
      && Math.abs(activeSum(userId) - overallScore(userId)) < 0.005;
  }, 60_000, 400);
  const deletedState = ledgerState(userId, targetId);
  check('deleted record leaves one tombstone and no ACTIVE contribution',
    deletedState.contributionRows === 1 && deletedState.contribution.status !== 0
      && deletedState.snapshot.status === null
      && Math.abs(deletedState.activeSum - deletedState.redisScore) < 0.005, deletedState);

  const baselineBeforeEvents = contribution(baselineId);
  const sourceBaseline = queryRow(`SELECT JSON_OBJECT('version', version, 'status', status, 'userId', user_id) AS x
    FROM record_db.sport_record WHERE id=${baselineId};`);
  async function sendAndCount(tag, event, expectedHits = 1) {
    const before = (serviceLogs('leaderboard-service', 3000)
      .split(event.eventId).length - 1);
    for (let i = 0; i < expectedHits; i += 1) {
      const raw = docker(['exec', `${PROJECT}-rocketmq-broker`, 'sh', 'mqadmin', 'sendMessage',
        '-n', 'rocketmq-namesrv:9876', '-t', 'record-verify-events', '-c', tag,
        '-p', JSON.stringify(event), '-k', event.eventId]);
      assert.ok(raw.includes('SEND_OK'), `sendMessage failed: ${raw.slice(0, 300)}`);
    }
    await until(`consumer processed ${expectedHits} event(s) ${event.eventId}`, async () =>
      (serviceLogs('leaderboard-service', 3000).split(event.eventId).length - 1) >= before + expectedHits,
    20_000, 300);
  }
  const duplicateEvent = {
    eventId: `recovery-duplicate-${randomUUID()}`, recordId: baselineId,
    userId, recordVersion: sourceBaseline.version, status: sourceBaseline.status,
    occurredAt: new Date().toISOString().slice(0, 19)
  };
  await sendAndCount('RECORD_STATUS_CHANGED', duplicateEvent, 3);
  const lateReject = {
    eventId: `recovery-late-reject-${randomUUID()}`, recordId: baselineId,
    userId, recordVersion: 0, status: 3,
    occurredAt: new Date().toISOString().slice(0, 19)
  };
  await sendAndCount('RECORD_STATUS_CHANGED', lateReject, 1);
  const latePassDeleted = {
    eventId: `recovery-late-pass-deleted-${randomUUID()}`, recordId: targetId,
    userId, recordVersion: 0, status: 2,
    occurredAt: new Date().toISOString().slice(0, 19)
  };
  await sendAndCount('RECORD_STATUS_CHANGED', latePassDeleted, 1);
  const afterEvents = ledgerState(userId, targetId);
  check('duplicate and late events preserve baseline settled_at and ledger/Redis',
    contribution(baselineId).settledAt === baselineSettledAt
      && contribution(baselineId).status === 0
      && Number(contribution(baselineId).distance) === Number(baselineBeforeEvents.distance)
      && Math.abs(afterEvents.activeSum - afterEvents.redisScore) < 0.005,
    {
      baselineSettledAtBefore: baselineSettledAt,
      baselineAfter: contribution(baselineId),
      latePassDeletedEvent: latePassDeleted,
      state: afterEvents
    });
  check('late PASS after delete does not resurrect target contribution',
    afterEvents.snapshot.status === null && afterEvents.contribution.status === 1,
    afterEvents);

  log('Restarting leaderboard-service after mutations ...');
  restartService('leaderboard-service');
  await waitHealthy('leaderboard-service');
  await waitReadiness(PORTS.leaderboard);
  await sleep(2 * st.scanIntervalMs + 2000);
  await until('durable projection retry queue drained', async () =>
    Number(scalar('SELECT COUNT(*) FROM leaderboard_db.leaderboard_projection_retry;')) === 0,
  30_000, 500);
  const finalState = ledgerState(userId, targetId);
  finalState.retryRows = Number(scalar('SELECT COUNT(*) FROM leaderboard_db.leaderboard_projection_retry;'));
  const finalBaseline = contribution(baselineId);
  const finalBoard = await call('/leaderboard/api/leaderboard?type=overall&size=50', { token });
  const boardEntry = finalBoard.find(entry => Number(entry.userId) === userId);
  check('restart preserves baseline settled_at and does not duplicate credit',
    finalBaseline.settledAt === baselineSettledAt && finalBaseline.status === 0
      && finalState.contributionRows === 1 && finalState.snapshot.status === null
      && finalState.contribution.status === 1,
    { finalBaseline, finalState });
  check('Redis, contribution ledger and public leaderboard response agree after restart',
    Math.abs(finalState.activeSum - finalState.redisScore) < 0.005
      && boardEntry && Math.abs(Number(boardEntry.distance) - finalState.activeSum) < 0.005,
    { finalState, boardEntry });
  const transientSourceFailures = (serviceLogs('leaderboard-service', 5000)
    .match(/权威源扫描暂未完成/g) ?? []).length;
  check('source API outage was observed and retried by authoritative scan',
    transientSourceFailures > 0, { transientSourceFailures });

  writeFileSync(path.join(EVIDENCE, 'logs', 'leaderboard-service.log'),
    serviceLogs('leaderboard-service', 5000));
  writeFileSync(path.join(EVIDENCE, 'logs', 'record-service.log'),
    serviceLogs('record-service', 2000));
  const result = {
    at: nowIso(), project: PROJECT, allChecksPass: checks.every(item => item.pass),
    baselineId, targetId, userId, baselineSettledAt,
    configuredScanIntervalMs: st.scanIntervalMs,
    measuredRecoveryMsAfterSourceReady: recoveryMs,
    assertedRecoveryDeadlineMs: recoveryDeadlineMs,
    traceableBuild: st.manifest,
    checks, finalState
  };
  saveEvidence('acceptance-result.json', result);
  log(JSON.stringify({
    allChecksPass: result.allChecksPass, checkCount: checks.length,
    baselineId, targetId, recoveryMs, baselineSettledAt,
    finalState: result.finalState, leaderboardImageId: result.traceableBuild.leaderboardImageId
  }, null, 2));
  assert.equal(result.allChecksPass, true, 'one or more acceptance checks failed');
}

async function commandLockContentionRepro() {
  const st = await startReadyAppStack('lock-repro');
  const { userId, token } = await registerTestUser('Lock repro runner');
  const checks = [];
  function check(name, ok, detail) {
    checks.push({ name, pass: Boolean(ok), detail });
    assert.ok(ok, `${name}: ${JSON.stringify(detail)}`);
  }
  log('Submitting a public PASS record and waiting for it to enter the leaderboard ...');
  const targetId = await submitPublicPass(token, 'lock-repro-target');
  await until('target active in ledger and Redis', async () => {
    const row = contribution(targetId);
    return row?.status === 0 && row.settledAt
      && Math.abs(activeSum(userId) - overallScore(userId)) < 0.005;
  }, 60_000, 400);
  const before = {
    source: sourceState(targetId),
    snapshot: snapshot(targetId),
    ledger: ledgerState(userId, targetId)
  };
  check('public PASS record is ACTIVE in ledger and Redis before contention',
    before.source?.status === 2 && before.source?.visibility === 0
      && before.snapshot?.status === 2 && before.snapshot?.visibility === 0
      && before.ledger.contribution?.status === 0
      && Math.abs(before.ledger.activeSum - before.ledger.redisScore) < 0.005,
    before);

  const held = holdControlledLock(targetId);
  saveEvidence('lock-held.json', { at: nowIso(), targetId, userId, held, before });
  log(`Holding ${held.key} for ${held.ttlMs}ms and making record ${targetId} private ...`);
  await call(`/record/api/records/${targetId}/visibility?visibility=2`, { method: 'PATCH', token });
  await until('source record becomes private with an advanced version', async () => {
    const source = sourceState(targetId);
    return source?.status === 2 && source.visibility === 2
      && source.version > before.source.version;
  }, 30_000, 300);
  await until('visibility event exhausts MQ retries into DLQ while the lock is held', async () =>
    dlqText().includes(`"recordId":${targetId}`), 90_000, 500);
  const dlqRaw = dlqText();
  writeFileSync(path.join(EVIDENCE, 'raw', 'rocketmq-dlq.txt'), dlqRaw + '\n');
  const exhausted = {
    at: nowIso(),
    source: sourceState(targetId),
    snapshot: snapshot(targetId),
    ledger: ledgerState(userId, targetId),
    retryRows: retryRows(targetId),
    retryRowCount: Number(scalar(`SELECT COUNT(*) FROM leaderboard_db.leaderboard_projection_retry WHERE record_id=${targetId};`)),
    lockExists: Number(redisCli('EXISTS', held.key)) === 1,
    dlqContainsTarget: dlqRaw.includes(`"recordId":${targetId}`)
  };
  saveEvidence('lock-exhausted.json', exhausted);
  check('MQ retries exhausted into DLQ with the controlled lock still held',
    exhausted.dlqContainsTarget && exhausted.lockExists, exhausted);
  check('source record is private while local snapshot is stale public',
    exhausted.source?.status === 2 && exhausted.source?.visibility === 2
      && exhausted.snapshot?.status === 2 && exhausted.snapshot?.visibility === 0,
    { source: exhausted.source, snapshot: exhausted.snapshot });
  check('stale ACTIVE contribution and Redis still include the private record',
    exhausted.ledger.contribution?.status === 0
      && Math.abs(exhausted.ledger.activeSum - exhausted.ledger.redisScore) < 0.005
      && exhausted.ledger.redisScore > 0,
    exhausted.ledger);
  check('no durable projection retry row was registered on lock timeout',
    exhausted.retryRows.length === 0 && exhausted.retryRowCount === 0,
    { retryRows: exhausted.retryRows, retryRowCount: exhausted.retryRowCount });

  log('Releasing nothing yet: waiting for authoritative scan and settlement cycles ...');
  await sleep(Math.max(3 * st.scanIntervalMs, 3000));
  const afterScan = {
    at: nowIso(),
    source: sourceState(targetId),
    snapshot: snapshot(targetId),
    ledger: ledgerState(userId, targetId),
    retryRows: retryRows(targetId)
  };
  saveEvidence('lock-after-scan.json', afterScan);
  check('authoritative scan skips both-present IDs, so the missed rollback persists',
    afterScan.source?.visibility === 2 && afterScan.snapshot?.visibility === 0
      && afterScan.ledger.contribution?.status === 0
      && Math.abs(afterScan.ledger.activeSum - afterScan.ledger.redisScore) < 0.005,
    afterScan);
  const lbLog = serviceLogs('leaderboard-service', 5000);
  writeFileSync(path.join(EVIDENCE, 'logs', 'leaderboard-service.log'), lbLog);
  const lockTimeouts = (lbLog.match(/获取记录投影锁超时/g) ?? []).length;
  check('lock timeout was thrown before the persistent-retry catch',
    lockTimeouts > 0, { lockTimeouts });
  const result = {
    at: nowIso(), project: PROJECT, targetId, userId,
    missedRollbackReproduced: checks.every(item => item.pass),
    traceableBuild: st.manifest, held, before, exhausted, afterScan, lockTimeouts, checks
  };
  saveEvidence('lock-repro-result.json', result);
  log(JSON.stringify({
    missedRollbackReproduced: result.missedRollbackReproduced,
    checkCount: checks.length, targetId, lockTimeouts,
    leaderboardImageId: result.traceableBuild.leaderboardImageId,
    final: afterScan.ledger
  }, null, 2));
  assert.equal(result.missedRollbackReproduced, true, 'missed rollback was not reproduced');
}

async function commandLockContentionAccept() {
  const st = await startReadyAppStack('lock-accept');
  const { userId, token } = await registerTestUser('Lock accept runner');
  const checks = [];
  function check(name, ok, detail) {
    checks.push({ name, pass: Boolean(ok), detail });
    assert.ok(ok, `${name}: ${JSON.stringify(detail)}`);
  }
  log('Submitting a public PASS record and waiting for it to enter the leaderboard ...');
  const targetId = await submitPublicPass(token, 'lock-accept-target');
  await until('target active in ledger and Redis', async () => {
    const row = contribution(targetId);
    return row?.status === 0 && row.settledAt
      && Math.abs(activeSum(userId) - overallScore(userId)) < 0.005;
  }, 60_000, 400);
  const before = {
    source: sourceState(targetId),
    snapshot: snapshot(targetId),
    ledger: ledgerState(userId, targetId)
  };
  check('public PASS record is ACTIVE in ledger and Redis before contention',
    before.source?.status === 2 && before.source?.visibility === 0
      && before.snapshot?.status === 2 && before.snapshot?.visibility === 0
      && before.ledger.contribution?.status === 0
      && Math.abs(before.ledger.activeSum - before.ledger.redisScore) < 0.005,
    before);

  const held = holdControlledLock(targetId);
  saveEvidence('lock-held.json', { at: nowIso(), targetId, userId, held, before });
  log(`Holding ${held.key} for ${held.ttlMs}ms and making record ${targetId} private ...`);
  await call(`/record/api/records/${targetId}/visibility?visibility=2`, { method: 'PATCH', token });
  await until('source record becomes private with an advanced version', async () => {
    const source = sourceState(targetId);
    return source?.status === 2 && source.visibility === 2
      && source.version > before.source.version;
  }, 30_000, 300);
  await until('visibility event exhausts MQ retries into DLQ while the lock is held', async () =>
    dlqText().includes(`"recordId":${targetId}`), 90_000, 500);
  const dlqRaw = dlqText();
  writeFileSync(path.join(EVIDENCE, 'raw', 'rocketmq-dlq.txt'), dlqRaw + '\n');
  const exhausted = {
    at: nowIso(),
    source: sourceState(targetId),
    snapshot: snapshot(targetId),
    ledger: ledgerState(userId, targetId),
    retryRows: retryRows(targetId),
    lockExists: Number(redisCli('EXISTS', held.key)) === 1,
    dlqContainsTarget: dlqRaw.includes(`"recordId":${targetId}`)
  };
  saveEvidence('lock-exhausted.json', exhausted);
  check('MQ retries exhausted into DLQ with the controlled lock still held',
    exhausted.dlqContainsTarget && exhausted.lockExists, exhausted);
  check('lock timeout registered a durable pending retry while the snapshot is still stale public',
    exhausted.retryRows.length === 1
      && Number(exhausted.retryRows[0].attempts) >= 1
      && String(exhausted.retryRows[0].lastError ?? '').includes('获取记录投影锁超时')
      && exhausted.source?.visibility === 2 && exhausted.snapshot?.visibility === 0
      && exhausted.ledger.contribution?.status === 0,
    exhausted);
  check('stale ACTIVE contribution and Redis still agree while the lock is held',
    Math.abs(exhausted.ledger.activeSum - exhausted.ledger.redisScore) < 0.005,
    exhausted.ledger);

  const attemptsBeforeRestart = Number(exhausted.retryRows[0].attempts);
  log('Pending retry is durable; restarting leaderboard-service while the test lock stays held ...');
  restartService('leaderboard-service');
  await waitHealthy('leaderboard-service');
  await waitReadiness(PORTS.leaderboard);
  await sleep(1500);
  const afterRestart = {
    at: nowIso(),
    retryRows: retryRows(targetId),
    snapshot: snapshot(targetId),
    ledger: ledgerState(userId, targetId),
    lockExists: Number(redisCli('EXISTS', held.key)) === 1
  };
  saveEvidence('lock-after-restart.json', afterRestart);
  check('pending retry survives leaderboard restart before the lock is released',
    afterRestart.lockExists && afterRestart.retryRows.length === 1
      && Number(afterRestart.retryRows[0].attempts) >= attemptsBeforeRestart
      && afterRestart.snapshot?.visibility === 0
      && afterRestart.ledger.contribution?.status === 0,
    { attemptsBeforeRestart, afterRestart });

  log('Releasing the controlled lock; waiting for the durable retry worker ...');
  const releaseAt = Date.now();
  releaseControlledLock(held.key);
  const deadlineMs = Number(process.env.LB_REC_LOCK_RECOVERY_DEADLINE_MS || 30_000);
  await until('retry worker withdraws the stale ACTIVE contribution', async () => {
    const row = contribution(targetId);
    const snap = snapshot(targetId);
    return snap?.visibility === 2 && row?.status === 1
      && retryRows(targetId).length === 0
      && Math.abs(activeSum(userId) - overallScore(userId)) < 0.005;
  }, deadlineMs, 250);
  const recoveryMs = Date.now() - releaseAt;
  const recovered = {
    at: nowIso(),
    source: sourceState(targetId),
    snapshot: snapshot(targetId),
    ledger: ledgerState(userId, targetId),
    retryRows: retryRows(targetId),
    recoveryMs,
    assertedRecoveryDeadlineMs: deadlineMs
  };
  saveEvidence('lock-recovered.json', recovered);
  check('retry worker recovers within the declared deadline after lock release',
    recoveryMs <= deadlineMs, { recoveryMs, deadlineMs });
  check('existing contribution was retracted and Redis equals the ledger',
    recovered.snapshot?.visibility === 2 && recovered.ledger.contribution?.status === 1
      && recovered.ledger.contributionRows === 1
      && recovered.ledger.retryRows.length === 0
      && Math.abs(recovered.ledger.activeSum - recovered.ledger.redisScore) < 0.005
      && Math.abs((before.ledger.redisScore - recovered.ledger.redisScore)
        - Number(before.ledger.contribution.distance)) < 0.005,
    { before: before.ledger, recovered: recovered.ledger });
  const workerLog = serviceLogs('leaderboard-service', 5000);
  check('retry worker (not the both-present-ID scan) reports recovered=1',
    /投影重试任务处理完成：recovered=1/.test(workerLog),
    { recoveredLogLines: (workerLog.match(/.*投影重试任务处理完成.*/g) ?? []).slice(-12) });

  const privateSource = sourceState(targetId);
  const latePass = {
    eventId: `lock-late-pass-${randomUUID()}`, recordId: targetId, userId,
    recordVersion: 0, status: 2,
    occurredAt: new Date().toISOString().slice(0, 19)
  };
  const duplicatePass = {
    eventId: `lock-duplicate-pass-${randomUUID()}`, recordId: targetId, userId,
    recordVersion: privateSource.version, status: 2,
    occurredAt: new Date().toISOString().slice(0, 19)
  };
  log('Replaying late and duplicate PASS events after the private rollback ...');
  await sendEventAndAwait('RECORD_STATUS_CHANGED', latePass, 1);
  await sendEventAndAwait('RECORD_STATUS_CHANGED', duplicatePass, 3);
  await sleep(Math.max(2 * st.scanIntervalMs, 2000));
  const afterPassReplay = {
    at: nowIso(),
    source: sourceState(targetId),
    snapshot: snapshot(targetId),
    ledger: ledgerState(userId, targetId),
    retryRows: retryRows(targetId),
    latePass,
    duplicatePass
  };
  saveEvidence('lock-after-pass-replay.json', afterPassReplay);
  check('late and duplicate PASS events do not re-add the private record',
    afterPassReplay.snapshot?.status === 2 && afterPassReplay.snapshot?.visibility === 2
      && afterPassReplay.ledger.contribution?.status === 1
      && afterPassReplay.ledger.contributionRows === 1
      && afterPassReplay.ledger.retryRows.length === 0
      && Math.abs(afterPassReplay.ledger.activeSum - afterPassReplay.ledger.redisScore) < 0.005
      && Math.abs(afterPassReplay.ledger.redisScore - recovered.ledger.redisScore) < 0.005,
    afterPassReplay);

  writeFileSync(path.join(EVIDENCE, 'logs', 'leaderboard-service.log'),
    serviceLogs('leaderboard-service', 6000));
  const result = {
    at: nowIso(), project: PROJECT, targetId, userId,
    allChecksPass: checks.every(item => item.pass),
    traceableBuild: st.manifest, held, before, exhausted, afterRestart,
    recovered, afterPassReplay, checks
  };
  saveEvidence('lock-acceptance-result.json', result);
  log(JSON.stringify({
    allChecksPass: result.allChecksPass, checkCount: checks.length,
    targetId, recoveryMs, attemptsBeforeRestart,
    leaderboardImageId: result.traceableBuild.leaderboardImageId,
    final: afterPassReplay.ledger
  }, null, 2));
  assert.equal(result.allChecksPass, true, 'one or more lock acceptance checks failed');
}

async function commandDown() {
  if (existsSync(COMPOSE_FILE)) {
    composeInherit(['down', '-v', '--remove-orphans']);
  }
  rmSync(STATE_FILE, { force: true });
  log(`Removed only project ${PROJECT} containers/volumes; evidence kept at ${EVIDENCE}`);
}

const commands = {
  'deadlock-repro': commandDeadlockRepro,
  accept: commandAccept,
  'lock-repro': commandLockContentionRepro,
  'lock-accept': commandLockContentionAccept,
  down: commandDown
};
if (COMMAND === 'help' || !commands[COMMAND]) {
  console.log('Usage: node scripts/leaderboard/recovery-acceptance.mjs '
    + '<deadlock-repro|accept|lock-repro|lock-accept|down>');
  process.exit(COMMAND === 'help' ? 0 : 1);
}
mkdirSync(EVIDENCE, { recursive: true });
try {
  await commands[COMMAND]();
} catch (error) {
  console.error('FAILED:', error?.stack ?? error);
  process.exit(1);
}
