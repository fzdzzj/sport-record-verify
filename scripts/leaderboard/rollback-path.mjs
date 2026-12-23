#!/usr/bin/env node
/**
 * leaderboard-service formal rollback path: two projection-mode instances.
 *
 * Topology:
 *   - leaderboard-current and leaderboard-rollback both read/write the SAME leaderboard_db,
 *     the SAME Redis and the SAME RocketMQ consumer group (one logical replica set).
 *   - Both use LEADERBOARD_PROJECTION_ENABLED=true and the versioned event tags.
 *   - Gateway routes lb://leaderboard-service through a persistent Nacos pointer; the real
 *     instances register as leaderboard-current / leaderboard-rollback only.
 *   - Rollback is a pointer switch (or a same-config instance restart) while leaderboard_db,
 *     versioned events, segment projection and existing data stay in place.
 *
 * Commands (run in order, all isolated to LB_ROLL_PROJECT):
 *   plan        validate ports/images and print the intended topology (starts nothing)
 *   up          build the leaderboard image from this worktree, create the stack, start current
 *   baseline    create segment fixture + current board + versioned historical board
 *   rollback    start rollback replica, wait readiness, switch pointer, verify new writes
 *   interrupt   simulate a pointer deletion before re-registering; verify events keep being consumed
 *   duplicate   replay a RECORD_STATUS_CHANGED event and a stale rejection; verify no score change
 *   dual-write  send a batch while both replicas consume; verify single credit and both writers
 *   backlog     stop both leaderboards, queue records, start rollback MQ-first then scheduler
 *   down        remove only this project's containers/volumes
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomInt, randomUUID } from 'node:crypto';
import {
  copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync
} from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PROJECT = process.env.LB_ROLL_PROJECT || 'sports-lbroll-20261221a';
const PORT_OFFSET = Number(process.env.LB_ROLL_PORT_OFFSET || 0);
assert.match(PROJECT, /^[a-z0-9][a-z0-9_-]*$/);
assert.ok(Number.isInteger(PORT_OFFSET) && PORT_OFFSET >= 0 && PORT_OFFSET <= 20000);
const RUNTIME = path.join(ROOT, '.trae', 'tmp', `leaderboard-rollback-${PROJECT}`);
const EVIDENCE = process.env.LB_ROLL_EVIDENCE_DIR
  ? path.resolve(process.env.LB_ROLL_EVIDENCE_DIR)
  : path.join(ROOT, 'work', 'mailbox', 'verification', 'leaderboard-rollback-path-2026-12-21');
const PORTS = {
  gateway: 41380 + PORT_OFFSET,
  current: 41384 + PORT_OFFSET,
  rollback: 41385 + PORT_OFFSET,
  mapmatch: 41386 + PORT_OFFSET,
  nacos: 41848 + PORT_OFFSET,
  nacosGrpc: 42848 + PORT_OFFSET,
  mysql: 42306 + PORT_OFFSET,
  redis: 42379 + PORT_OFFSET,
  postgis: 42543 + PORT_OFFSET
};
const STATE_FILE = path.join(RUNTIME, 'state.json');
const COMPOSE_FILE = path.join(RUNTIME, 'isolated.compose.json');
const ENV_FILE = path.join(RUNTIME, 'local.env');
const TRACKS = ['current', 'rollback'];
const NON_LEADERBOARD_CONTAINERS = [
  'gateway-service', 'user-service', 'record-service', 'verify-service', 'mapmatch-service',
  'mysql', 'redis', 'postgis', 'nacos', 'rocketmq-namesrv', 'rocketmq-broker'
];
const PINNED_IMAGES = {
  'gateway-service': 'sports-final-workflow/gateway-service:current',
  'user-service': 'sports-final-workflow/user-service:current',
  'record-service': 'sports-final-workflow/record-service:current',
  'verify-service': 'sports-final-workflow/verify-service:current',
  'mapmatch-service': 'sports-final-workflow/mapmatch-service:current'
};
const SEGMENT_ID = 920001;
const WAY_ID = '1346332989';
const CLI_ARGS = process.argv.slice(3);
const ACCEPT_SAME_IMAGE = CLI_ARGS.includes('--same-image')
  || process.env.LB_ROLL_ACCEPT_SAME_IMAGE === '1';
const GIT_BASH = existsSync('D:\\git\\Git\\bin\\bash.exe') ? 'D:\\git\\Git\\bin\\bash.exe' : 'bash';
const JAVA_BIN = existsSync('D:\\develop1\\jdk21\\bin\\java.exe')
  ? 'D:\\develop1\\jdk21\\bin\\java.exe' : 'java';

function log(...parts) { console.log(...parts); }
function docker(args, options = {}) {
  return execFileSync('docker', args, {
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, cwd: ROOT, ...options
  });
}
function dockerInherit(args) {
  execFileSync('docker', args, { cwd: ROOT, stdio: 'inherit' });
}
function writeJson(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
}
function evidence(name, value) {
  writeJson(path.join(EVIDENCE, name), value);
}
function loadState() {
  assert.ok(existsSync(STATE_FILE), `No state at ${STATE_FILE}. Run \`node scripts/leaderboard/rollback-path.mjs up\` first.`);
  return JSON.parse(readFileSync(STATE_FILE, 'utf8'));
}
function saveState(state) { writeJson(STATE_FILE, state); }

function mysql(state, sql) {
  return execFileSync('docker', [
    'exec', '-i', `${state.project}-mysql`, 'sh', '-c',
    'export MYSQL_PWD="$MYSQL_ROOT_PASSWORD"; exec mysql -uroot -BNr --default-character-set=utf8mb4'
  ], { input: sql, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
}
function scalar(state, sql) { return mysql(state, sql).trim(); }
function queryJson(state, sql) {
  const raw = mysql(state, sql).trim();
  return raw ? JSON.parse(raw) : [];
}
function queryRowJson(state, sql) {
  const raw = mysql(state, sql).trim();
  return raw ? JSON.parse(raw) : null;
}
function queryRowsJson(state, sql) {
  return mysql(state, sql).split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
}
function psql(state, sql) {
  return execFileSync('docker', [
    'exec', `${state.project}-postgis`, 'psql', '-U', 'postgres', '-d', 'road_db',
    '-At', '-v', 'ON_ERROR_STOP=1', '-c', sql
  ], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).replace(/\r/g, '').trim();
}
function redisCli(state, ...args) {
  return execFileSync('docker', ['exec', `${state.project}-redis`, 'redis-cli', '--raw', ...args], {
    encoding: 'utf8', maxBuffer: 16 * 1024 * 1024
  }).replace(/\r/g, '').trim();
}
function zsetSnapshot(state, key) {
  const raw = redisCli(state, 'ZREVRANGE', key, '0', '-1', 'WITHSCORES');
  if (!raw) return {};
  const lines = raw.split('\n');
  const result = {};
  for (let i = 0; i + 1 < lines.length; i += 2) result[lines[i]] = Number(lines[i + 1]);
  return result;
}
function containerIp(state, service) {
  return docker(['inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}',
    `${state.project}-${service}`]).trim();
}
function nacosBase() { return `http://127.0.0.1:${PORTS.nacos}`; }
async function nacosInstanceAction(method, serviceName, ip, port) {
  const params = new URLSearchParams({ serviceName, ip, port: String(port) });
  params.set('groupName', 'DEFAULT_GROUP');
  params.set('clusterName', 'DEFAULT');
  params.set('ephemeral', 'false');
  if (method === 'POST') {
    params.set('enabled', 'true');
    params.set('healthy', 'true');
    params.set('weight', '1');
  }
  const response = await fetch(`${nacosBase()}/nacos/v1/ns/instance?${params}`, {
    method, signal: AbortSignal.timeout(15_000)
  });
  const text = await response.text();
  if (!response.ok || (text.trim() && !/^ok$/i.test(text.trim()))) {
    throw new Error(`Nacos ${method} instance failed: HTTP ${response.status} ${text}`);
  }
}
async function nacosHosts(serviceName) {
  const response = await fetch(`${nacosBase()}/nacos/v1/ns/instance/list?serviceName=${encodeURIComponent(serviceName)}`, {
    signal: AbortSignal.timeout(15_000)
  });
  if (!response.ok) return [];
  return (await response.json()).hosts ?? [];
}
async function nacosPointer(state, track) {
  const ip = containerIp(state, `leaderboard-${track}`);
  assert.match(ip, /^\d+\.\d+\.\d+\.\d+$/, 'leaderboard container IP missing');
  // Register the new pointer first; remove old pointers only after the new one is healthy.
  const before = await nacosHosts('leaderboard-service');
  if (!before.some(host => host.ip === ip && Number(host.port) === 8084)) {
    await nacosInstanceAction('POST', 'leaderboard-service', ip, 8084);
  }
  await until(`Nacos pointer leaderboard-service -> ${track} (${ip}:8084)`, async () => {
    const current = await nacosHosts('leaderboard-service');
    return current.some(host => host.ip === ip && Number(host.port) === 8084 && host.healthy !== false);
  }, 30_000, 500);
  for (const host of before) {
    if (host.ip === ip && Number(host.port) === 8084) continue;
    await nacosInstanceAction('DELETE', 'leaderboard-service', host.ip, Number(host.port));
  }
  await until(`Nacos pointer has only ${ip}:8084`, async () => {
    const current = await nacosHosts('leaderboard-service');
    return current.length > 0 && current.every(host => host.ip === ip && Number(host.port) === 8084);
  }, 30_000, 500);
  state.pointer = track;
  saveState(state);
  log(`Nacos pointer now points to ${track} (${ip}:8084).`);
}

async function until(label, probe, timeoutMs = 120_000, intervalMs = 1000) {
  const started = Date.now();
  let lastError;
  while (Date.now() - started < timeoutMs) {
    try {
      const result = await probe();
      if (result) {
        log(`  ok: ${label} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
        return result;
      }
    } catch (error) { lastError = error; }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for: ${label}${lastError ? `; last error: ${lastError.message}` : ''}`);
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
    const mysqlPassword = 'SvRoll-MySQL-' + randomBytes(18).toString('hex');
    const jwt = randomBytes(40).toString('hex');
    const values = {
      MYSQL_ROOT_PASSWORD: mysqlPassword,
      MYSQL_PASSWORD: mysqlPassword,
      POSTGRES_PASSWORD: 'SvRoll-PG-' + randomBytes(18).toString('hex'),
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
  return envMapFrom(ENV_FILE);
}

function prepareCompose(envMap, options = {}) {
  const raw = docker([
    'compose', '--env-file', ENV_FILE, '-p', PROJECT,
    '-f', 'docker-compose.yml', '-f', 'docker-compose.services.yml',
    'config', '--format', 'json'
  ]);
  const config = JSON.parse(raw);
  const kept = ['gateway-service', 'user-service', 'record-service', 'verify-service',
    'mapmatch-service', 'leaderboard-service', 'mysql', 'redis', 'nacos',
    'rocketmq-namesrv', 'rocketmq-broker', 'postgis'];
  for (const name of Object.keys(config.services)) {
    if (!kept.includes(name)) delete config.services[name];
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

  const port = (service, target, published) => {
    config.services[service].ports = [
      { target, published: String(published), host_ip: '127.0.0.1', protocol: 'tcp', mode: 'ingress' }
    ];
  };
  port('gateway-service', 8080, PORTS.gateway);
  port('mysql', 3306, PORTS.mysql);
  port('redis', 6379, PORTS.redis);
  port('postgis', 5432, PORTS.postgis);
  config.services.nacos.ports = [
    { target: 8848, published: String(PORTS.nacos), host_ip: '127.0.0.1', protocol: 'tcp', mode: 'ingress' },
    { target: 9848, published: String(PORTS.nacosGrpc), host_ip: '127.0.0.1', protocol: 'tcp', mode: 'ingress' }
  ];
  config.services['gateway-service'].environment.SPRING_CLOUD_LOADBALANCER_CACHE_TTL = '2s';
  config.services.nacos.environment.JVM_XMS = '128m';
  config.services.nacos.environment.JVM_XMX = '256m';
  config.services.mysql.command = [
    ...(Array.isArray(config.services.mysql.command) ? config.services.mysql.command : []),
    '--innodb-buffer-pool-size=112M', '--performance-schema=OFF'
  ];
  config.services.postgis.environment.POSTGRES_PASSWORD = envMap.POSTGRES_PASSWORD;
  config.services['rocketmq-namesrv'].environment.JAVA_OPT_EXT = '-Xms96m -Xmx192m';
  config.services['rocketmq-broker'].environment.JAVA_OPT_EXT =
    '-XX:-UseContainerSupport -Xms192m -Xmx384m -XX:MaxDirectMemorySize=192m';
  config.services['rocketmq-namesrv'].ports = [];
  config.services['rocketmq-broker'].ports = [];

  const lbUser = 'lb_roll_' + randomBytes(4).toString('hex');
  const lbPassword = randomBytes(24).toString('hex');
  const templateEnv = leaderboardTemplate.environment ?? {};
  const commonLbEnv = {
    ...templateEnv,
    ...Object.fromEntries(Object.entries(envMap).filter(([k]) => k in templateEnv)),
    APP_AUTH_ENABLED: 'true',
    JAVA_TOOL_OPTIONS: '-XX:ActiveProcessorCount=2 -Xms64m -Xmx256m -XX:MaxDirectMemorySize=96m',
    TZ: 'Asia/Shanghai',
    SPRING_DATASOURCE_URL: 'jdbc:mysql://mysql:3306/leaderboard_db?useUnicode=true&characterEncoding=utf8&serverTimezone=Asia/Shanghai&useSSL=false&allowPublicKeyRetrieval=true',
    SPRING_DATASOURCE_USERNAME: lbUser,
    SPRING_DATASOURCE_PASSWORD: lbPassword,
    LEADERBOARD_MYSQL_SCHEMA: 'leaderboard_db',
    LEADERBOARD_PROJECTION_ENABLED: 'true',
    ROCKETMQ_RECORD_STATUS_LEGACY_RESULTS: 'false',
    ROCKETMQ_LEADERBOARD_CONSUMER_GROUP: `${PROJECT}-leaderboard-record-status-group`,
    ROCKETMQ_PRODUCER_GROUP: `${PROJECT}-leaderboard-producer-group`,
    SPRING_DATA_REDIS_HOST: 'redis',
    LEADERBOARD_PROJECTION_SCAN_INTERVAL_MS: '2000',
    LEADERBOARD_MISSING_CONTRIBUTION_INTERVAL_MS: '5000',
    LEADERBOARD_SETTLE_INITIAL_DELAY_MS: '3000',
    LEADERBOARD_SETTLE_INTERVAL_MS: '60000',
    LEADERBOARD_SEGMENT_INTERVAL_MS: '2000',
    LEADERBOARD_MQ_CONSUMER_ENABLED: 'true',
    LEADERBOARD_SCHEDULER_ENABLED: 'true',
    LEADERBOARD_CACHE_L1_ENABLED: 'false'
  };
  if (options.settleIntervalMs) commonLbEnv.LEADERBOARD_SETTLE_INTERVAL_MS = String(options.settleIntervalMs);
  delete config.services['leaderboard-service'];
  for (const track of TRACKS) {
    const entry = JSON.parse(JSON.stringify(leaderboardTemplate));
    entry.container_name = `${PROJECT}-leaderboard-${track}`;
    entry.image = process.env.LB_ROLL_IMAGE || `${PROJECT}/leaderboard-service:rollback-path`;
    entry.ports = [
      { target: 8084, published: String(track === 'current' ? PORTS.current : PORTS.rollback),
        host_ip: '127.0.0.1', protocol: 'tcp', mode: 'ingress' }
    ];
    entry.environment = {
      ...commonLbEnv,
      SPRING_CLOUD_NACOS_DISCOVERY_SERVICE: `leaderboard-${track}`
    };
    config.services[`leaderboard-${track}`] = entry;
  }

  const pinnedImages = options.pinnedImages ?? Object.fromEntries(
    Object.entries(PINNED_IMAGES).map(([svc, ref]) => [svc, { ref }])
  );
  for (const [svc, image] of Object.entries(pinnedImages)) {
    const entry = config.services[svc];
    if (!entry) continue;
    // Manifest candidates are pinned by the exact image ID recorded at build time.
    // Legacy runs without a manifest keep their existing mutable local tag.
    entry.image = image.imageId ?? image.ref;
    entry.environment.APP_AUTH_ENABLED = 'true';
    entry.environment.JAVA_TOOL_OPTIONS = svc === 'record-service'
      ? '-XX:ActiveProcessorCount=2 -Xms64m -Xmx320m -XX:MaxDirectMemorySize=96m'
      : '-XX:ActiveProcessorCount=2 -Xms48m -Xmx192m -XX:MaxDirectMemorySize=96m';
  }
  delete config.services['gateway-service'].environment.JAVA_TOOL_OPTIONS;
  config.services['gateway-service'].environment.JAVA_TOOL_OPTIONS =
    '-XX:ActiveProcessorCount=2 -Xms48m -Xmx192m -XX:MaxDirectMemorySize=96m';

  config.volumes ??= {};
  if (config.volumes['prometheus-data']) delete config.volumes['prometheus-data'];
  if (options.roleImages) {
    for (const track of TRACKS) {
      const image = options.roleImages[track];
      if (!image?.imageId) throw new Error(`missing immutable image ID for leaderboard-${track}`);
      config.services[`leaderboard-${track}`].image = image.imageId;
    }
  }
  writeJson(COMPOSE_FILE, config);
  return { config, lbUser, lbPassword };
}

function buildLeaderboardImage() {
  if (process.env.LB_ROLL_IMAGE) {
    const id = docker(['image', 'inspect', '-f', '{{.Id}}', process.env.LB_ROLL_IMAGE]).trim();
    assert.ok(id.startsWith('sha256:'), `image not found: ${process.env.LB_ROLL_IMAGE}`);
    return { ref: process.env.LB_ROLL_IMAGE, imageId: id, builtFromWorktree: false };
  }
  log('Packaging leaderboard-service from the current worktree ...');
  const mvn = spawnSync('mvn', ['-B', '-ntp', '-o', '-s', '.mvn-settings.xml',
    '-pl', 'leaderboard-service', '-am', '-DskipTests', 'package'], {
    cwd: ROOT, stdio: 'inherit', shell: process.platform === 'win32'
  });
  assert.equal(mvn.status, 0, 'mvn package failed');
  const target = path.join(ROOT, 'leaderboard-service', 'target');
  const jarName = readdirSync(target).find(name => name.endsWith('.jar')
    && !name.includes('-sources') && !name.includes('-javadoc') && !name.endsWith('.original'));
  assert.ok(jarName, 'leaderboard jar missing after package');
  const buildDir = path.join(RUNTIME, 'image-build');
  rmSync(buildDir, { recursive: true, force: true });
  mkdirSync(buildDir, { recursive: true });
  copyFileSync(path.join(target, jarName), path.join(buildDir, 'application.jar'));
  const recipe = readFileSync(path.join(ROOT, 'leaderboard-service', 'Dockerfile'), 'utf8').split(/\r?\n/);
  const lastFrom = recipe.findLastIndex(line => line.startsWith('FROM '));
  const runtime = recipe.slice(lastFrom)
    .map(line => line.startsWith('COPY --from=build') ? 'COPY application.jar app.jar' : line)
    .join('\n');
  writeFileSync(path.join(buildDir, 'Dockerfile'), runtime + '\n');
  const ref = `${PROJECT}/leaderboard-service:rollback-path`;
  dockerInherit(['build', '-q', '-t', ref, buildDir]);
  const imageId = docker(['image', 'inspect', '-f', '{{.Id}}', ref]).trim();
  log(`Built ${ref} ${imageId}`);
  return { ref, imageId, builtFromWorktree: true };
}

function inspectLocalImage(ref, role = '') {
  const imageId = docker(['image', 'inspect', '-f', '{{.Id}}', ref]).trim();
  assert.match(imageId, /^sha256:[0-9a-f]{64}$/, `image not found for ${role || 'leaderboard'}: ${ref}`);
  return { ref, imageId, builtFromWorktree: false };
}

function resolveUpImages() {
  const roleRefs = {
    current: process.env.LB_ROLL_CURRENT_IMAGE,
    rollback: process.env.LB_ROLL_ROLLBACK_IMAGE
  };
  if (roleRefs.current || roleRefs.rollback) {
    assert.ok(roleRefs.current && roleRefs.rollback,
      'set both LB_ROLL_CURRENT_IMAGE and LB_ROLL_ROLLBACK_IMAGE for role-specific immutable images');
    return Object.fromEntries(TRACKS.map(track => [track, inspectLocalImage(roleRefs[track], track)]));
  }
  if (process.env.LB_ROLL_IMAGE) {
    const image = inspectLocalImage(process.env.LB_ROLL_IMAGE);
    return Object.fromEntries(TRACKS.map(track => [track, image]));
  }
  const image = buildLeaderboardImage();
  return Object.fromEntries(TRACKS.map(track => [track, image]));
}

function createProjUser(state) {
  const sql = [
    `CREATE USER IF NOT EXISTS '${state.lbUser}'@'%' IDENTIFIED BY '${state.lbPassword}';`,
    `ALTER USER '${state.lbUser}'@'%' IDENTIFIED BY '${state.lbPassword}';`,
    `GRANT SELECT, INSERT, UPDATE, DELETE ON leaderboard_db.* TO '${state.lbUser}'@'%';`,
    'FLUSH PRIVILEGES;'
  ].join('\n');
  mysql(state, sql);
}
function runMigrations(state) {
  for (const run of [1, 2]) {
    const result = spawnSync(GIT_BASH, ['scripts/db/migrate.sh'], {
      cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, MYSQL_CONTAINER: `${state.project}-mysql`,
        MYSQL_USER: 'root', MYSQL_PASSWORD: state.tokens.mysqlRoot }
    });
    const output = `exit=${result.status}\n${result.stdout ?? ''}\n${result.stderr ?? ''}`;
    writeFileSync(path.join(EVIDENCE, `migrations-run${run}.log`), output);
    assert.equal(result.status, 0, `migration run ${run} failed; see migrations-run${run}.log`);
  }
}
function importRoadNetwork(state) {
  const result = spawnSync(GIT_BASH, ['scripts/mapmatch/import-road-network.sh'], {
    cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, PG_CONTAINER: `${state.project}-postgis`,
      PG_USER: 'postgres', PG_DB: 'road_db', JAVA_BIN }
  });
  writeFileSync(path.join(EVIDENCE, 'road-import.log'),
    `exit=${result.status}\n${result.stdout ?? ''}\n${result.stderr ?? ''}`);
  assert.equal(result.status, 0, `road import failed: ${result.stderr ?? ''}`);
}
async function waitHealthy(state, service, timeoutMs = 360_000) {
  await until(`${service} healthy`, async () => {
    const status = docker(['inspect', '-f',
      '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}',
      `${state.project}-${service}`]).trim();
    if (status === 'healthy' || status === 'running') return true;
    if (status === 'unhealthy' || status === 'exited') throw new Error(`${service} is ${status}`);
    return false;
  }, timeoutMs, 2000);
}
async function composeUp(state, services, { forceRecreate = false } = {}) {
  const args = ['compose', '-p', state.project, '-f', COMPOSE_FILE, 'up', '-d', '--no-build'];
  if (forceRecreate) args.push('--force-recreate', '--no-deps');
  args.push(...services);
  dockerInherit(args);
  for (const service of services) await waitHealthy(state, service, 600_000);
}

function callBaseOptions(token, body) {
  return {
    signal: AbortSignal.timeout(30_000),
    headers: {
      ...(token ? { authorization: 'Bearer ' + token } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {})
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  };
}
async function requestJson(url, opts) {
  const retryable = String(opts?.method ?? 'GET').toUpperCase() === 'GET';
  let lastError;
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      const response = await fetch(url, opts);
      let body;
      try { body = await response.json(); } catch { body = { code: -1, message: 'non-JSON' }; }
      if (!retryable || response.status < 500 || attempt === 5) return { http: response.status, body };
    } catch (error) {
      lastError = error;
      if (!retryable || attempt === 5) throw error;
    }
    await sleep(300 * attempt);
  }
  throw lastError ?? new Error('request failed');
}
async function callOk(route, { token, method = 'GET', body, base = `http://127.0.0.1:${PORTS.gateway}` } = {}) {
  const response = await requestJson(base + route, {
    method, ...callBaseOptions(token, body)
  });
  assert.equal(response.body.code, 0,
    `${method} ${route}: code=${response.body.code} HTTP ${response.http} ${response.body.message}`);
  return response.body.data;
}
function governanceHeader(state) {
  const ts = Math.floor(Date.now() / 1000);
  const sig = createHmac('sha256', state.tokens.governance)
    .update(`governance-v1|${ts}|ADMIN`).digest('hex');
  return `v1.${ts}.ADMIN.${sig}`;
}
function directPort(track) { return track === 'current' ? PORTS.current : PORTS.rollback; }
async function directGet(state, track, route) {
  let lastError;
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${directPort(track)}${route}`, {
        headers: {
          'X-Gateway-Governance-Token': governanceHeader(state),
          'X-User-Id': String(state.users?.viewer?.id ?? 1),
          'X-Role': 'ADMIN'
        },
        signal: AbortSignal.timeout(30_000)
      });
      const result = await response.json();
      if (response.status >= 500 && attempt < 5) { await sleep(300 * attempt); continue; }
      assert.equal(result.code, 0, `GET ${route} on ${track}: code ${result.code} ${result.message}`);
      return result.data;
    } catch (error) {
      lastError = error;
      if (attempt === 5) throw error;
      await sleep(300 * attempt);
    }
  }
  throw lastError ?? new Error(`GET ${route} on ${track} failed`);
}
async function ensureUser(state, key, nickname) {
  if (!state.users[key]) {
    const phone = '19' + String(randomInt(0, 1_000_000_000)).padStart(9, '0');
    const password = randomBytes(18).toString('hex');
    await callOk('/api/auth/register', { method: 'POST',
      body: { phone, password, nickname } });
    const id = Number(scalar(state,
      `SELECT id FROM user_db.user WHERE phone = '${phone}';`));
    assert.ok(Number.isSafeInteger(id) && id > 0, `could not resolve user id for ${key}`);
    state.users[key] = { id, phone, password, nickname };
    saveState(state);
  }
  const login = await callOk('/api/auth/login', {
    method: 'POST', body: { phone: state.users[key].phone, password: state.users[key].password }
  });
  state.users[key].token = login.accessToken;
  saveState(state);
  return state.users[key];
}
async function ensureTokens(state) {
  for (const [key, user] of Object.entries(state.users ?? {})) {
    if (!user?.phone) continue;
    const login = await callOk('/api/auth/login', {
      method: 'POST', body: { phone: user.phone, password: user.password }
    });
    user.token = login.accessToken;
  }
  saveState(state);
}
async function waitStatus(user, id, expected, timeoutMs = 180_000) {
  const result = await until(`record ${id} -> status ${expected}`, async () => {
    const record = await callOk(`/record/api/records/${id}`, { token: user.token });
    return record.status === expected ? record : null;
  }, timeoutMs, 800);
  return result;
}

// ---------- segment fixture (real OSM way, same geometry as the earlier versioned read regression) ----------
const xml = readFileSync(path.join(ROOT, 'scripts', 'mapmatch', 'data', 'shanghai-slice.osm'), 'utf8');
const osmNodes = new Map([...xml.matchAll(/<node id="(-?\d+)" lat="([\d.-]+)" lon="([\d.-]+)"/g)]
  .map(match => [match[1], [+match[2], +match[3]]]));
const wayBody = new RegExp(`<way id="${WAY_ID}">([\\s\\S]*?)<\\/way>`).exec(xml)[1];
const WAY_COORDS = [...wayBody.matchAll(/<nd ref="(-?\d+)"/g)].map(match => osmNodes.get(match[1]));
function haversine(a, b) {
  const dLat = (b[0] - a[0]) * Math.PI / 180;
  const dLng = (b[1] - a[1]) * Math.PI / 180;
  const s = Math.sin(dLat / 2) ** 2
    + Math.cos(a[0] * Math.PI / 180) * Math.cos(b[0] * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(s)));
}
function polylineLength(coords) {
  let sum = 0;
  for (let i = 1; i < coords.length; i += 1) sum += haversine(coords[i - 1], coords[i]);
  return sum;
}
function sampleForElapsed(coords, elapsedSeconds, startTs) {
  const cumulative = [0];
  for (let i = 1; i < coords.length; i += 1) {
    cumulative.push(cumulative[i - 1] + haversine(coords[i - 1], coords[i]));
  }
  const total = cumulative.at(-1);
  const speed = total / elapsedSeconds;
  const posAt = s => {
    let hi = 1;
    while (hi < cumulative.length - 1 && cumulative[hi] < s) hi += 1;
    const lo = hi - 1;
    const span = cumulative[hi] - cumulative[lo];
    const f = span === 0 ? 0 : (s - cumulative[lo]) / span;
    return [coords[lo][0] + (coords[hi][0] - coords[lo][0]) * f,
      coords[lo][1] + (coords[hi][1] - coords[lo][1]) * f];
  };
  const points = [];
  for (let i = 0; i <= elapsedSeconds; i += 5) {
    if (i === elapsedSeconds && elapsedSeconds % 5 !== 0) break;
    const p = posAt(Math.min(total, speed * i));
    points.push({ seq: points.length, lat: Number(p[0].toFixed(7)),
      lng: Number(p[1].toFixed(7)), ts: startTs + i * 1000 });
  }
  if (points.at(-1).ts !== startTs + elapsedSeconds * 1000) {
    const p = posAt(total);
    points.push({ seq: points.length, lat: Number(p[0].toFixed(7)),
      lng: Number(p[1].toFixed(7)), ts: startTs + elapsedSeconds * 1000 });
  }
  return points;
}
function ensureSegmentFixture(state) {
  const wkt = 'LINESTRING(' + WAY_COORDS.map(([lat, lng]) => `${lng} ${lat}`).join(',') + ')';
  psql(state, `DELETE FROM segment WHERE id=${SEGMENT_ID}; INSERT INTO segment (id, name, sport_type, distance_m, geom) `
    + `VALUES (${SEGMENT_ID}, 'Rollback path segment', 1, `
    + `ST_Length(ST_GeomFromText('${wkt}',4326)::geography), ST_GeomFromText('${wkt}',4326));`);
  mysql(state, `DELETE FROM leaderboard_db.leaderboard_segment_effort WHERE segment_id=${SEGMENT_ID};`);
  const version = Number(psql(state, `SELECT version FROM segment WHERE id=${SEGMENT_ID};`));
  assert.equal(version, 1);
  state.segment = { id: SEGMENT_ID, wayId: WAY_ID, wayLengthMeters: polylineLength(WAY_COORDS), version };
  saveState(state);
}
async function submitSegmentRecord(state, user, elapsedSeconds, startAgeSeconds = elapsedSeconds + 120) {
  const startTs = Date.now() - startAgeSeconds * 1000;
  const points = sampleForElapsed(WAY_COORDS, elapsedSeconds, startTs);
  const accepted = await callOk('/record/api/records', {
    token: user.token, method: 'POST',
    body: { requestId: randomUUID(), sportType: 1, points }
  });
  const id = Number(accepted.recordId);
  const detail = await waitStatus(user, id, 2);
  return { recordId: id, userId: user.id, targetElapsed: elapsedSeconds, version: detail.version };
}
async function submitPlainRecord(state, user, elapsedSeconds = 300) {
  // With mapmatch online, synthetic straight-line tracks off real roads are legitimately
  // rejected by R5. Reuse the real OSM way so these "ordinary pass" records stay on-road.
  const startTs = Date.now() - (elapsedSeconds + 120) * 1000;
  const points = sampleForElapsed(WAY_COORDS, elapsedSeconds, startTs);
  const accepted = await callOk('/record/api/records', {
    token: user.token, method: 'POST',
    body: { requestId: randomUUID(), sportType: 1, points }
  });
  const id = Number(accepted.recordId);
  await waitStatus(user, id, 2);
  return { recordId: id, userId: user.id };
}
async function waitContributionActive(state, recordId, timeoutMs = 120_000) {
  await until(`contribution ACTIVE for record ${recordId}`, async () =>
    Number(scalar(state, `SELECT COUNT(*) FROM leaderboard_db.leaderboard_contribution
      WHERE record_id=${recordId} AND status=0;`)) === 1, timeoutMs, 500);
}
async function waitUserScoreSynced(state, userId, timeoutMs = 90_000) {
  await until(`redis overall score for user ${userId} equals ACTIVE sum`, async () => {
    const sum = Number(scalar(state, `SELECT COALESCE(SUM(distance),0)
      FROM leaderboard_db.leaderboard_contribution WHERE user_id=${userId} AND status=0;`));
    const zScore = Number(redisCli(state, 'ZSCORE', 'leaderboard:overall', String(userId)) || 0);
    return Math.abs(sum - zScore) < 1e-6;
  }, timeoutMs, 500);
}
async function waitRecordSegmentEffort(state, recordId, expectedVersion = null, timeoutMs = 120_000) {
  const condition = expectedVersion == null
    ? `SELECT COUNT(*) FROM leaderboard_db.leaderboard_segment_effort WHERE record_id=${recordId} AND segment_id=${SEGMENT_ID};`
    : `SELECT COUNT(*) FROM leaderboard_db.leaderboard_segment_effort WHERE record_id=${recordId}
       AND segment_id=${SEGMENT_ID} AND segment_version=${expectedVersion};`;
  await until(`segment effort for record ${recordId}${expectedVersion == null ? '' : ` v${expectedVersion}`}`, async () =>
    Number(scalar(state, condition)) >= 1, timeoutMs, 1000);
}
async function gatewaySegmentBoard(state, query, predicate, label, timeoutMs = 120_000) {
  return until(label, async () => {
    const body = await requestJson(
      `http://127.0.0.1:${PORTS.gateway}/leaderboard/api/leaderboard/segments/${SEGMENT_ID}?size=50${query}`,
      { headers: { authorization: 'Bearer ' + state.users.viewer.token } });
    if (body.http !== 200 || body.body.code !== 0) return null;
    return predicate(body.body.data) ? body.body.data : null;
  }, timeoutMs, 700);
}
async function gatewayOverall(state) {
  return callOk('/leaderboard/api/leaderboard?type=overall&size=100', { token: state.users.viewer.token });
}
const idsOf = rows => (rows ?? []).map(row => Number(row.recordId));

// ---------- projection / consistency queries ----------
function projectionSnapshot(state) {
  return queryJson(state, `SELECT COALESCE(JSON_ARRAYAGG(JSON_OBJECT(
      'id', id, 'userId', user_id, 'status', status, 'version', version,
      'visibility', visibility, 'sportType', sport_type, 'distance', distance,
      'verifiedDistanceKm', verified_distance_km, 'validCoverageRatio', valid_coverage_ratio)), JSON_ARRAY())
    FROM (SELECT * FROM leaderboard_db.sport_record ORDER BY id) x;`);
}
function sourceRecordSnapshot(state) {
  return queryJson(state, `SELECT COALESCE(JSON_ARRAYAGG(JSON_OBJECT(
      'id', id, 'userId', user_id, 'status', status, 'version', version,
      'visibility', visibility, 'sportType', sport_type, 'distance', distance,
      'verifiedDistanceKm', verified_distance_km, 'validCoverageRatio', valid_coverage_ratio)), JSON_ARRAY())
    FROM (SELECT * FROM record_db.sport_record ORDER BY id) x;`);
}
function compareLeaf(diffs, pathName, a, b) {
  if (typeof a === 'number' && typeof b === 'number') {
    if (Math.abs(a - b) > 1e-6) diffs.push({ path: pathName, source: a, projection: b });
    return;
  }
  if (a !== b) diffs.push({ path: pathName, source: a ?? null, projection: b ?? null });
}
function compareProjection(state) {
  const source = sourceRecordSnapshot(state);
  const projection = projectionSnapshot(state);
  const sourceMap = Object.fromEntries(source.map(row => [String(row.id), row]));
  const projectionMap = Object.fromEntries(projection.map(row => [String(row.id), row]));
  const diffs = [];
  for (const id of [...new Set([...Object.keys(sourceMap), ...Object.keys(projectionMap)])]
    .sort((a, b) => Number(a) - Number(b))) {
    const src = sourceMap[id];
    const prj = projectionMap[id];
    if (!src) {
      if (prj && prj.status !== null) diffs.push({ path: `projection.${id}`, source: null, projection: prj });
      continue;
    }
    if (!prj) { diffs.push({ path: `projection.${id}`, source: src, projection: null }); continue; }
    for (const field of ['userId', 'status', 'version', 'visibility', 'sportType', 'distance',
      'verifiedDistanceKm', 'validCoverageRatio']) {
      compareLeaf(diffs, `projection.${id}.${field}`, src[field], prj[field]);
    }
  }
  return diffs;
}
function missingActiveForPassed(state) {
  return Number(scalar(state, `SELECT COUNT(*) FROM record_db.sport_record s
    LEFT JOIN leaderboard_db.leaderboard_contribution c ON c.record_id = s.id
    WHERE s.status IN (2,5) AND COALESCE(s.verified_distance_km, s.distance, 0) > 0
      AND (c.record_id IS NULL OR c.status <> 0 OR c.user_id <> s.user_id
        OR c.distance <> COALESCE(s.verified_distance_km, s.distance));`));
}
function pendingSegmentJobs(state) {
  return Number(scalar(state, `SELECT COUNT(*) FROM leaderboard_db.leaderboard_segment_job
    WHERE completed_version < record_version;`));
}
function consumerProgress(state) {
  let raw;
  try {
    raw = docker(['exec', `${state.project}-rocketmq-broker`, 'sh', 'mqadmin',
      'consumerProgress', '-n', 'rocketmq-namesrv:9876',
      '-g', `${state.project}-leaderboard-record-status-group`],
      { stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (error) {
    return { raw: String(error?.message ?? error), diff: null };
  }
  let diff = 0;
  let parsed = false;
  const total = /Consume Diff Total:\s*(\d+)/.exec(raw);
  if (total) {
    diff = Number(total[1]);
    parsed = true;
  }
  for (const line of raw.split(/\r?\n/)) {
    const cells = line.trim().split(/\s+/);
    if (cells.length >= 6 && /^\d+$/.test(cells[0]) && cells.every(cell => /^[\d.-]+$/.test(cell))) {
      // consumerProgress table row: queueId, brokerOffset, consumerOffset, diff...
      // The exact column order differs by RocketMQ version; record raw output for the report.
      parsed = true;
    }
  }
  return { raw: raw.slice(0, 20000), diff: parsed ? diff : null };
}
async function waitReadyBasics(state, track, { requireScheduler = true, requireConsumer = true } = {}) {
  await waitHealthy(state, `leaderboard-${track}`);
  await until(`${track} registered in Nacos under leaderboard-${track}`, async () => {
    const hosts = await nacosHosts(`leaderboard-${track}`);
    const ip = containerIp(state, `leaderboard-${track}`);
    return hosts.some(host => host.ip === ip && Number(host.port) === 8084 && host.healthy !== false);
  }, 120_000, 1000);
  await until(`${track} actuator readiness UP`, async () => {
    const response = await fetch(`http://127.0.0.1:${directPort(track)}/actuator/health/readiness`, {
      signal: AbortSignal.timeout(10_000)
    });
    if (response.status !== 200) return false;
    const body = await response.json();
    return body.status === 'UP';
  }, 180_000, 1500);
  const env = JSON.parse(docker(['inspect', '-f', '{{json .Config.Env}}', `${state.project}-leaderboard-${track}`]).trim());
  const envMap = Object.fromEntries(env.map(entry => {
    const i = entry.indexOf('='); return [entry.slice(0, i), entry.slice(i + 1)];
  }));
  assert.equal(envMap.LEADERBOARD_PROJECTION_ENABLED, 'true', `${track} must run in projection mode`);
  assert.equal(envMap.LEADERBOARD_MYSQL_SCHEMA, 'leaderboard_db');
  assert.match(envMap.SPRING_DATASOURCE_URL ?? '', /\/leaderboard_db\?/);
  assert.equal(envMap.ROCKETMQ_RECORD_STATUS_LEGACY_RESULTS, 'false');
  assert.equal(envMap.LEADERBOARD_CACHE_L1_ENABLED, 'false');
  if (requireConsumer) assert.equal(envMap.LEADERBOARD_MQ_CONSUMER_ENABLED, 'true');
  const scheduler = envMap.LEADERBOARD_SCHEDULER_ENABLED === 'true';
  if (requireScheduler) assert.equal(scheduler, true, `${track} scheduler must be enabled for readiness`);
  await until(`${track} projection equals record source`, async () => compareProjection(state).length === 0, 180_000, 1000);
  await until(`${track} passed records have exactly one ACTIVE contribution`, async () =>
    missingActiveForPassed(state) === 0, 180_000, 1000);
  if (requireScheduler) {
    await until(`${track} segment job queue drained`, async () => pendingSegmentJobs(state) === 0, 180_000, 1000);
  }
  return { env, schedulerEnabled: scheduler, projectionDiffs: compareProjection(state),
    missingActiveForPassed: missingActiveForPassed(state), pendingSegmentJobs: pendingSegmentJobs(state),
    consumerProgress: consumerProgress(state) };
}
function logCount(state, container, needle) {
  const output = docker(['logs', `${state.project}-${container}`], { stdio: ['ignore', 'pipe', 'pipe'] });
  return output.split(needle).length - 1;
}
function tailLogs(state, container, needle, max = 20) {
  const text = docker(['logs', '--tail', '2000', `${state.project}-${container}`], { stdio: ['ignore', 'pipe', 'pipe'] });
  return text.split(/\r?\n/).filter(line => line.includes(needle)).slice(-max);
}
function snapshotContainers(state) {
  return NON_LEADERBOARD_CONTAINERS.map(service => {
    const raw = docker(['inspect', '-f', '{{.Name}}|{{.Config.Image}}|{{.Image}}|{{.State.StartedAt}}|{{.State.Status}}',
      `${state.project}-${service}`]).trim();
    const [name, image, imageId, startedAt, status] = raw.split('|');
    return { name: name.replace(/^\//, ''), service, image, imageId, startedAt, status };
  });
}
function trackContainers(state) {
  return TRACKS.map(track => {
    const name = `${state.project}-leaderboard-${track}`;
    let raw;
    try {
      raw = docker(['inspect', '-f', '{{.Name}}|{{.Config.Image}}|{{.Image}}|{{.State.StartedAt}}|{{.State.Status}}', name],
        { stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
      return { track, container: name, exists: false, image: null, imageId: null, startedAt: null, status: 'missing' };
    }
    const [container, image, imageId, startedAt, status] = raw.split('|');
    return { track, container: container.replace(/^\//, ''), exists: true, image, imageId, startedAt, status };
  });
}
async function httpRequestCount(state, track) {
  let text;
  try {
    text = await (await fetch(`http://127.0.0.1:${directPort(track)}/actuator/prometheus`, {
      signal: AbortSignal.timeout(10_000)
    })).text();
  } catch {
    // During a cold takeover the old replica is intentionally stopped.
    return null;
  }
  let total = 0;
  for (const line of text.split('\n')) {
    if (!line.startsWith('http_server_requests_seconds_count{') || !line.includes('uri="/api/leaderboard')) continue;
    const value = Number(line.slice(line.lastIndexOf(' ') + 1));
    if (Number.isFinite(value)) total += value;
  }
  return total;
}
async function assertGatewayRoutesTo(state, track) {
  const other = track === 'current' ? 'rollback' : 'current';
  const before = { [track]: await httpRequestCount(state, track), [other]: await httpRequestCount(state, other) };
  const response = await requestJson(`http://127.0.0.1:${PORTS.gateway}/leaderboard/api/leaderboard?type=overall&size=100`, {
    headers: { authorization: 'Bearer ' + state.users.viewer.token }
  });
  assert.equal(response.http, 200);
  assert.equal(response.body.code, 0);
  await until(`gateway request reached ${track} only`, async () => {
    const after = { [track]: await httpRequestCount(state, track), [other]: await httpRequestCount(state, other) };
    return after[track] > before[track]
      && (before[other] === null || after[other] === before[other]);
  }, 60_000, 1000);
  return { before, after: { [track]: await httpRequestCount(state, track), [other]: await httpRequestCount(state, other) } };
}

// ---------- role-specific immutable images, static gates and strict plan ----------
const REQUIRED_GATES = [
  'verifiedDistanceCoalesce', 'versionEventStatusTag', 'versionEventVisibilityTag',
  'versionEventClubTag', 'projectionSourceSync', 'projectionOrphanScan', 'segmentEffort',
  'reconcileIneligibleContributions', 'eligibilityCheckedReversal', 'segmentVersionedRead',
  'clubNameRefresh', 'visibilityEligibleReversal', 'clubVisibilityEligibleProjection'
];
const APP_SERVICES = ['gateway-service', 'user-service', 'record-service', 'verify-service', 'mapmatch-service'];

function parseJsonFile(file) {
  return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}
function fileSha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}
function assertCandidateEnv(name) {
  const value = process.env[name];
  assert.ok(value, `${name} is required for accept-plan/accept-run`);
  return path.resolve(value);
}
function auditLeaderboardImage(role, imageId, dir) {
  const auditDir = path.join(dir, 'audits');
  mkdirSync(auditDir, { recursive: true });
  const outFile = path.join(auditDir, `${role}.json`);
  const script = path.join(ROOT, 'scripts', 'leaderboard', 'audit-release-image.ps1');
  const shell = process.platform === 'win32' ? 'powershell.exe' : 'pwsh';
  const result = spawnSync(shell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script,
    '-Image', imageId, '-OutFile', outFile], {
    cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024
  });
  writeFileSync(path.join(auditDir, `${role}.stdout.log`),
    `exit=${result.status}\n--- stdout ---\n${result.stdout ?? ''}\n--- stderr ---\n${result.stderr ?? ''}\n`);
  assert.equal(result.status, 0, `static audit failed for ${role} (${imageId}): ${(result.stderr ?? '').slice(0, 500)}`);
  assert.ok(existsSync(outFile), `static audit produced no result for ${role}`);
  return { audit: parseJsonFile(outFile), auditFile: outFile };
}
function roleCandidate(role, manifestFile, dir) {
  const manifest = parseJsonFile(manifestFile);
  const manifestSha256 = fileSha256(manifestFile);
  const gitSha = manifest.snapshotSha;
  assert.match(gitSha ?? '', /^[0-9a-f]{40}$/, `${role}: manifest snapshotSha missing`);
  assert.equal(execFileSync('git', ['cat-file', '-t', gitSha], { cwd: ROOT, encoding: 'utf8' }).trim(), 'commit',
    `${role}: snapshot Git object ${gitSha} is not a commit`);
  const lb = manifest.services?.['leaderboard-service'];
  assert.ok(lb?.imageId && /^sha256:[0-9a-f]{64}$/.test(lb.imageId), `${role}: manifest leaderboard imageId invalid`);
  assert.equal(manifest.leaderboardImageId, lb.imageId, `${role}: manifest leaderboardImageId mismatch`);
  const refInspect = docker(['image', 'inspect', '-f', '{{.Id}}', lb.ref]).trim();
  const { audit, auditFile } = auditLeaderboardImage(role, lb.imageId, dir);
  const gateFailures = [];
  for (const gate of REQUIRED_GATES) if (audit.features?.[gate] !== true) gateFailures.push(`${gate}: expected true`);
  if (audit.features?.consumerCallsUnconditionalRollback !== false) {
    gateFailures.push('consumerCallsUnconditionalRollback: expected false');
  }
  for (const apiGate of ['hasRecordStatusChanged', 'hasLeaderboardRecordSource', 'hasSegmentMatchApi']) {
    if (audit.api?.[apiGate] !== true) gateFailures.push(`api.${apiGate}: expected true`);
  }
  if (audit.imageId !== lb.imageId) gateFailures.push(`in-image ID ${audit.imageId} != manifest ${lb.imageId}`);
  if (refInspect !== lb.imageId) gateFailures.push(`manifest ref ${lb.ref} resolves to ${refInspect}, not ${lb.imageId}`);
  if (audit.jarSha256 !== lb.jarSha256) gateFailures.push(`in-image JAR ${audit.jarSha256} != manifest ${lb.jarSha256}`);
  const revision = audit.labels?.['org.opencontainers.image.revision'];
  if (revision !== gitSha) gateFailures.push(`image revision label ${revision} != Git SHA ${gitSha}`);
  if (!audit.classTreeDigest || !audit.classCount) gateFailures.push('missing in-image class tree digest/count');
  const qualified = gateFailures.length === 0;
  const result = {
    role, manifestPath: manifestFile.replaceAll('\\', '/'), manifestSha256,
    label: manifest.label ?? null, gitSha, imageRef: lb.ref, imageId: lb.imageId,
    manifestJarSha256: lb.jarSha256 ?? null, inImageJarSha256: audit.jarSha256,
    jarSha256: audit.jarSha256, classTreeDigest: audit.classTreeDigest, classCount: audit.classCount,
    api: audit.api, features: audit.features, gateFailures, qualified, auditFile: auditFile.replaceAll('\\', '/'),
    published: false, publicationNote: 'local immutable build only; no registry push / release publication claimed'
  };
  return result;
}
function validatePinnedAppImages(manifestFile) {
  const manifest = parseJsonFile(manifestFile);
  const gitSha = manifest.snapshotSha;
  const result = { manifestPath: manifestFile.replaceAll('\\', '/'), manifestSha256: fileSha256(manifestFile),
    gitSha, label: manifest.label ?? null, services: {}, failures: [] };
  for (const svc of APP_SERVICES) {
    const entry = manifest.services?.[svc];
    if (!entry?.imageId || !/^sha256:[0-9a-f]{64}$/.test(entry.imageId)) {
      result.failures.push(`${svc}: manifest entry/imageId missing`); continue;
    }
    let refId = null;
    let revision = null;
    try {
      refId = docker(['image', 'inspect', '-f', '{{.Id}}', entry.imageId]).trim();
      revision = docker(['image', 'inspect', '-f', '{{index .Config.Labels "org.opencontainers.image.revision"}}', entry.imageId]).trim();
    } catch (error) { result.failures.push(`${svc}: local image unavailable: ${error.message}`); }
    if (refId !== entry.imageId) result.failures.push(`${svc}: local image ID ${refId} != manifest ${entry.imageId}`);
    if (revision !== gitSha) result.failures.push(`${svc}: revision label ${revision} != candidate Git SHA ${gitSha}`);
    result.services[svc] = { ref: entry.ref, imageId: entry.imageId, jarSha256: entry.jarSha256 ?? null,
      labelRevision: revision };
  }
  result.valid = result.failures.length === 0;
  return result;
}
async function buildAcceptPreflight(dir) {
  mkdirSync(path.join(dir, 'audits'), { recursive: true });
  const currentManifest = assertCandidateEnv('LB_ROLL_ACCEPT_CURRENT_MANIFEST');
  const rollbackManifest = assertCandidateEnv('LB_ROLL_ACCEPT_ROLLBACK_MANIFEST');
  const appManifest = process.env.LB_ROLL_ACCEPT_APP_MANIFEST
    ? path.resolve(process.env.LB_ROLL_ACCEPT_APP_MANIFEST) : currentManifest;
  const current = roleCandidate('current', currentManifest, dir);
  const rollback = roleCandidate('rollback', rollbackManifest, dir);
  const pinned = validatePinnedAppImages(appManifest);
  const ports = {};
  for (const [name, port] of Object.entries(PORTS)) ports[name] = { port, free: await portFree(port) };
  let existingContainers = [];
  let existingVolumes = [];
  try {
    const names = docker(['ps', '-a', '--format', '{{.Names}}']).split(/\r?\n/).filter(Boolean);
    existingContainers = names.filter(name => name.startsWith(`${PROJECT}-`));
    const volumes = docker(['volume', 'ls', '--format', '{{.Name}}']).split(/\r?\n/).filter(Boolean);
    existingVolumes = volumes.filter(name => name.startsWith(`${PROJECT}_`) || name.startsWith(`${PROJECT}-`));
  } catch (error) {
    existingContainers = [`inspect-error: ${error.message}`];
  }
  const portsOk = Object.values(ports).every(row => row.free);
  const containerNamespaceFree = existingContainers.length === 0 && existingVolumes.length === 0 && !existsSync(STATE_FILE);
  const distinct = {
    gitSha: current.gitSha !== rollback.gitSha,
    imageId: current.imageId !== rollback.imageId,
    jarSha256: current.jarSha256 !== rollback.jarSha256,
    classTreeDigest: current.classTreeDigest !== rollback.classTreeDigest
  };
  const sameImage = current.imageId === rollback.imageId && current.jarSha256 === rollback.jarSha256
    && current.classTreeDigest === rollback.classTreeDigest;
  const strictBlockedReasons = [];
  if (!current.qualified) strictBlockedReasons.push('current candidate failed static gates');
  if (!rollback.qualified) strictBlockedReasons.push('rollback candidate failed static gates');
  for (const [name, ok] of Object.entries(distinct)) if (!ok) strictBlockedReasons.push(`candidates are not distinct by ${name}`);
  if (!pinned.valid) strictBlockedReasons.push(`pinned app manifest invalid: ${pinned.failures.join('; ')}`);
  if (!portsOk) strictBlockedReasons.push('one or more isolated host ports are occupied');
  if (!containerNamespaceFree) strictBlockedReasons.push('project container/volume namespace or state already exists');
  const strictQualified = strictBlockedReasons.length === 0;
  const sameImageRegressionQualified = ACCEPT_SAME_IMAGE && sameImage && current.qualified && rollback.qualified
    && pinned.valid && portsOk && containerNamespaceFree;
  const mode = strictQualified ? 'local-dual-candidate' : (sameImageRegressionQualified ? 'same-image-regression' : 'blocked');
  const preflight = {
    generatedAt: new Date().toISOString(), project: PROJECT, portOffset: PORT_OFFSET, ports,
    portsOk, existingContainers, existingVolumes, containerNamespaceFree,
    current, rollback, pinned, distinct, sameImage, strictQualified,
    sameImageRegressionRequested: ACCEPT_SAME_IMAGE, sameImageRegressionQualified,
    runnable: strictQualified || sameImageRegressionQualified,
    mode, productionPublished: false,
    labeling: strictQualified
      ? '本地双候选演练：两份镜像均通过静态门禁且为真实不同构建，但均未发布'
      : (sameImageRegressionQualified ? '同镜像回归：明确不代表混版本等价验证' : '未满足运行条件'),
    strictBlockedReasons,
    semantics: 'leaderboard-current and leaderboard-rollback both run independent-schema projection with shared leaderboard_db, Redis, RocketMQ consumer group and L1 disabled'
  };
  writeJson(path.join(dir, 'preflight.json'), preflight);
  writeJson(path.join(dir, 'dual-image-manifest.json'), {
    generatedAt: preflight.generatedAt, project: PROJECT, mode, productionPublished: false,
    current: { gitSha: current.gitSha, imageId: current.imageId, imageRef: current.imageRef,
      jarSha256: current.jarSha256, classTreeDigest: current.classTreeDigest, manifest: current.manifestPath,
      audit: current.auditFile, qualified: current.qualified },
    rollback: { gitSha: rollback.gitSha, imageId: rollback.imageId, imageRef: rollback.imageRef,
      jarSha256: rollback.jarSha256, classTreeDigest: rollback.classTreeDigest, manifest: rollback.manifestPath,
      audit: rollback.auditFile, qualified: rollback.qualified },
    pinnedAppManifest: pinned.manifestPath,
    pinnedAppImages: Object.fromEntries(Object.entries(pinned.services).map(([svc, row]) => [svc, row.imageId])),
    distinct, strictQualified, strictBlockedReasons
  });
  writeFileSync(path.join(dir, 'plan-output.txt'), JSON.stringify(preflight, null, 2) + '\n');
  return preflight;
}
async function commandAcceptPlan() {
  const dir = process.env.LB_ROLL_ACCEPT_PLAN_DIR
    ? path.resolve(process.env.LB_ROLL_ACCEPT_PLAN_DIR) : EVIDENCE;
  const preflight = await buildAcceptPreflight(dir);
  log(JSON.stringify({ project: PROJECT, mode: preflight.mode, runnable: preflight.runnable,
    strictQualified: preflight.strictQualified, strictBlockedReasons: preflight.strictBlockedReasons,
    current: { gitSha: preflight.current.gitSha, imageId: preflight.current.imageId,
      jarSha256: preflight.current.jarSha256, classTreeDigest: preflight.current.classTreeDigest },
    rollback: { gitSha: preflight.rollback.gitSha, imageId: preflight.rollback.imageId,
      jarSha256: preflight.rollback.jarSha256, classTreeDigest: preflight.rollback.classTreeDigest },
    distinct: preflight.distinct, evidenceDir: dir }, null, 2));
  if (!preflight.runnable) process.exitCode = 1;
}

// ---------- commands ----------
async function commandPlan() {
  for (const [name, port] of Object.entries(PORTS)) {
    assert.ok(await portFree(port), `Host port ${port} (${name}) is in use`);
  }
  if (process.env.LB_ROLL_IMAGE) {
    const id = docker(['image', 'inspect', '-f', '{{.Id}}', process.env.LB_ROLL_IMAGE]).trim();
    assert.ok(id.startsWith('sha256:'));
  }
  for (const image of Object.values(PINNED_IMAGES)) {
    assert.ok(docker(['image', 'inspect', '-f', '{{.Id}}', image]).trim().startsWith('sha256:'), `missing ${image}`);
  }
  log(JSON.stringify({
    project: PROJECT, ports: PORTS,
    topology: 'leaderboard-current + leaderboard-rollback: both projection=true, shared leaderboard_db + Redis + consumer group',
    pinnedImages: PINNED_IMAGES,
    leaderboardImage: process.env.LB_ROLL_IMAGE || '(built from current worktree at up)',
    note: 'No container was started by plan.'
  }, null, 2));
}

async function commandUp() {
  assert.ok(!existsSync(STATE_FILE), `State already exists at ${STATE_FILE}. Run \`down\` first.`);
  for (const [name, port] of Object.entries(PORTS)) {
    assert.ok(await portFree(port), `Host port ${port} (${name}) is in use; refusing to touch another stack.`);
  }
  const envMap = prepareEnv();
  const images = resolveUpImages();
  const image = images.current;
  const { lbUser, lbPassword } = prepareCompose(envMap, { roleImages: images });
  const state = {
    project: PROJECT, createdAt: new Date().toISOString(), ports: PORTS,
    image, images, lbUser, lbPassword, pointer: null, users: {}, phases: {}, segment: null,
    tokens: {
      governance: envMap.GOVERNANCE_TOKEN, internal: envMap.INTERNAL_API_TOKEN,
      jwt: envMap.JWT_SECRET, appAuthJwt: envMap.APP_AUTH_JWT_SECRET,
      mysqlRoot: envMap.MYSQL_ROOT_PASSWORD
    }
  };
  saveState(state);
  evidence('stack.json', {
    project: PROJECT, ports: PORTS, image, images,
    pinnedImages: PINNED_IMAGES, consumerGroup: `${PROJECT}-leaderboard-record-status-group`,
    redisContainer: `${PROJECT}-redis`, db: 'leaderboard_db',
    tracks: {
      current: { port: PORTS.current, nacosName: 'leaderboard-current', projection: true },
      rollback: { port: PORTS.rollback, nacosName: 'leaderboard-rollback', projection: true }
    }
  });
  log(`Starting isolated project ${PROJECT} ...`);
  await composeUp(state, ['mysql', 'redis', 'nacos', 'rocketmq-namesrv', 'rocketmq-broker', 'postgis']);
  await until('MySQL init scripts finished (leaderboard_db schema present)', async () =>
    Number(scalar(state, `SELECT COUNT(*) FROM information_schema.tables
      WHERE table_schema='leaderboard_db' AND table_name IN
      ('sport_record','leaderboard_contribution','leaderboard_daily_summary',
       'club_distance_contribution','leaderboard_segment_job','leaderboard_segment_effort');`)) === 6,
  180_000, 1000);
  createProjUser(state);
  runMigrations(state);
  importRoadNetwork(state);
  await composeUp(state, ['gateway-service', 'user-service', 'record-service',
    'verify-service', 'mapmatch-service', 'leaderboard-current']);
  const ready = await waitReadyBasics(state, 'current');
  await nacosPointer(state, 'current');
  evidence('current-ready.json', {
    at: new Date().toISOString(), trackVersions: trackContainers(state), ready,
    expectedImages: state.images
  });
  state.upDone = true;
  saveState(state);
  log('Stack is up and leaderboard-current is ready. Next: `node scripts/leaderboard/rollback-path.mjs baseline`');
}

async function commandBaseline() {
  const state = loadState();
  assert.ok(state.upDone, 'Run up first.');
  assert.ok(!state.baselineDone, 'Baseline already recorded; run down/up for a fresh drill.');
  state.users.viewer = await ensureUser(state, 'viewer', 'Rollback viewer');
  const a = await ensureUser(state, 'a', 'Segment A');
  const b = await ensureUser(state, 'b', 'Segment B');
  const c = await ensureUser(state, 'c', 'Segment C');
  const d = await ensureUser(state, 'd', 'Segment D');
  ensureSegmentFixture(state);
  await until('current segment board starts empty', async () =>
    (await directGet(state, 'current', `/api/leaderboard/segments/${SEGMENT_ID}?size=50`)).length === 0,
  60_000, 1000);

  const ra = await submitSegmentRecord(state, a, 180);
  const rb = await submitSegmentRecord(state, b, 220);
  const rc = await submitSegmentRecord(state, c, 260);
  for (const record of [ra, rb, rc]) {
    await waitContributionActive(state, record.recordId);
    await waitRecordSegmentEffort(state, record.recordId, 1);
  }
  const v1Initial = await gatewaySegmentBoard(state, '', board =>
    JSON.stringify(idsOf(board)) === JSON.stringify([ra.recordId, rb.recordId, rc.recordId]),
  'gateway current segment board v1 = [A,B,C]');
  for (const row of v1Initial) assert.equal(row.segmentVersion, 1);
  for (const user of [a, b, c]) await waitUserScoreSynced(state, user.id);
  const overallBefore = await gatewayOverall(state);
  evidence('10-baseline-current-board.json', {
    at: new Date().toISOString(), pointer: state.pointer,
    overall: overallBefore, segmentV1Initial: v1Initial
  });

  psql(state, `UPDATE segment SET distance_m = distance_m + 0.01 WHERE id=${SEGMENT_ID};`);
  const bumped = Number(psql(state, `SELECT version FROM segment WHERE id=${SEGMENT_ID};`));
  assert.equal(bumped, 2);
  // The trigger makes the new definition effective at the update instant. Our synthetic
  // records are backdated a few minutes so they have a realistic past start time; move the
  // fixture's definition boundary 15 minutes back (test data only, trigger disabled during
  // the fixture update) so post-bump records select v2 while existing v1 efforts stay v1.
  psql(state, `ALTER TABLE segment DISABLE TRIGGER segment_revision;
    UPDATE segment SET active_from = clock_timestamp() - INTERVAL '15 minutes' WHERE id=${SEGMENT_ID};
    ALTER TABLE segment ENABLE TRIGGER segment_revision;
    UPDATE segment_history SET active_from = '-infinity',
      active_until = clock_timestamp() - INTERVAL '15 minutes'
      WHERE segment_id=${SEGMENT_ID} AND version=1;`);
  const currentAfterBump = await gatewaySegmentBoard(state, '', board => board.length === 0,
    'current segment board is empty immediately after v2 bump');
  const historyAfterBump = await gatewaySegmentBoard(state, '&version=1', board =>
    JSON.stringify(idsOf(board)) === JSON.stringify([ra.recordId, rb.recordId, rc.recordId]),
  'historical ?version=1 still returns [A,B,C] after v2 bump');
  for (const row of historyAfterBump) assert.equal(row.segmentVersion, 1);

  const rd = await submitSegmentRecord(state, d, 160);
  await waitContributionActive(state, rd.recordId);
  await waitRecordSegmentEffort(state, rd.recordId, 2);
  const v2Board = await gatewaySegmentBoard(state, '', board =>
    JSON.stringify(idsOf(board)) === JSON.stringify([rd.recordId]),
  'current segment board v2 = [D]');
  assert.equal(v2Board[0].segmentVersion, 2);
  const historyStillV1 = await gatewaySegmentBoard(state, '&version=1', board =>
    JSON.stringify(idsOf(board)) === JSON.stringify([ra.recordId, rb.recordId, rc.recordId]),
  'historical ?version=1 unchanged after new v2 record');
  const v2Explicit = await gatewaySegmentBoard(state, '&version=2', board =>
    JSON.stringify(idsOf(board)) === JSON.stringify([rd.recordId]),
  'explicit ?version=2 returns [D]');
  const overallAfterV2 = await gatewayOverall(state);
  evidence('11-segment-versioned-read.json', {
    at: new Date().toISOString(), segmentVersion: bumped,
    currentAfterBump, historyAfterBump, v2Board, historyStillV1, v2Explicit, overallAfterV2
  });
  state.baseline = { records: { a: ra, b: rb, c: rc, d: rd }, overallBefore, overallAfterV2 };
  state.baselineDone = true;
  saveState(state);
  log('Baseline + versioned segment read verified. Next: `node scripts/leaderboard/rollback-path.mjs rollback`');
}

async function commandRollback() {
  const state = loadState();
  assert.ok(state.baselineDone, 'Run baseline first.');
  await ensureTokens(state);
  const beforeSwitchBoards = {
    overall: await gatewayOverall(state),
    segmentCurrent: await gatewaySegmentBoard(state, '', board => board.length === 1, 'current segment board before rollback'),
    segmentV1: await gatewaySegmentBoard(state, '&version=1', board => board.length === 3, 'v1 historical board before rollback')
  };
  await composeUp(state, ['leaderboard-rollback']);
  const ready = await waitReadyBasics(state, 'rollback');
  const beforeContainers = snapshotContainers(state);
  writeFileSync(path.join(EVIDENCE, 'containers-before-rollback.txt'),
    beforeContainers.map(row => `${row.name} ${row.image} ${row.imageId} ${row.startedAt}`).join('\n') + '\n');
  evidence('20-rollback-readiness.json', {
    at: new Date().toISOString(), trackVersions: trackContainers(state), ready
  });
  const versionsBefore = trackContainers(state);
  for (const entry of versionsBefore) {
    assert.equal(entry.imageId, state.images[entry.track].imageId,
      `${entry.track} container must run its role-pinned image`);
  }
  const sameRoleImages = state.images.current.imageId === state.images.rollback.imageId;
  const counts = await (async () => {
    await nacosPointer(state, 'rollback');
    return assertGatewayRoutesTo(state, 'rollback');
  })();
  const afterSwitchBoards = {
    overall: await gatewayOverall(state),
    segmentCurrent: await gatewaySegmentBoard(state, '', board => board.length === 1, 'current segment board after rollback'),
    segmentV1: await gatewaySegmentBoard(state, '&version=1', board => board.length === 3, 'v1 historical board after rollback')
  };
  assert.deepEqual(afterSwitchBoards, beforeSwitchBoards, 'rollback pointer switch changed the board');

  const rollbackDirect = {
    overall: await directGet(state, 'rollback', '/api/leaderboard?type=overall&size=100'),
    segmentCurrent: await directGet(state, 'rollback', `/api/leaderboard/segments/${SEGMENT_ID}?size=50`),
    segmentV1: await directGet(state, 'rollback', `/api/leaderboard/segments/${SEGMENT_ID}?size=50&version=1`)
  };
  const currentDirect = {
    overall: await directGet(state, 'current', '/api/leaderboard?type=overall&size=100'),
    segmentCurrent: await directGet(state, 'current', `/api/leaderboard/segments/${SEGMENT_ID}?size=50`),
    segmentV1: await directGet(state, 'current', `/api/leaderboard/segments/${SEGMENT_ID}?size=50&version=1`)
  };
  assert.deepEqual(rollbackDirect, currentDirect, 'both projection replicas must expose identical shared state');

  const e = await ensureUser(state, 'e', 'Post rollback E');
  const re = await submitSegmentRecord(state, e, 150);
  await waitContributionActive(state, re.recordId);
  await waitRecordSegmentEffort(state, re.recordId, 2);
  await waitUserScoreSynced(state, e.id);
  const v2AfterE = await gatewaySegmentBoard(state, '', board =>
    JSON.stringify(idsOf(board)) === JSON.stringify([re.recordId, state.baseline.records.d.recordId]),
  'post-rollback new record E enters current v2 segment board first');
  const v1AfterE = await gatewaySegmentBoard(state, '&version=1', board => board.length === 3,
    'post-rollback v1 historical board stays intact');
  assert.deepEqual(idsOf(v1AfterE), idsOf([
    state.baseline.records.a, state.baseline.records.b, state.baseline.records.c
  ]));
  const overallAfterE = await gatewayOverall(state);
  assert.ok(overallAfterE.some(row => Number(row.userId) === e.id), 'new record E missing from overall board');
  const afterContainers = snapshotContainers(state);
  writeFileSync(path.join(EVIDENCE, 'containers-after-rollback.txt'),
    afterContainers.map(row => `${row.name} ${row.image} ${row.imageId} ${row.startedAt}`).join('\n') + '\n');
  assert.deepEqual(afterContainers, beforeContainers, 'a non-leaderboard container was restarted/replaced');
  const versionsAfter = trackContainers(state);
  assert.deepEqual(versionsAfter, versionsBefore, 'rollback must only change the Nacos traffic pointer');
  for (const entry of versionsAfter) {
    assert.equal(entry.imageId, state.images[entry.track].imageId,
      `rollback must not replace the ${entry.track} role image`);
  }

  evidence('21-rollback-result.json', {
    at: new Date().toISOString(), pointer: 'rollback', routeCounts: counts,
    versionsBefore, versionsAfter,
    sameImageRollbackPathValidation: sameRoleImages,
    differentRoleImages: !sameRoleImages,
    mixedVersionValidated: false,
    beforeSwitchBoards, afterSwitchBoards, rollbackDirect, currentDirect,
    postRollbackRecord: { record: re, segmentV2: v2AfterE, segmentV1: v1AfterE, overallHasE: true },
    otherContainersUnchanged: true
  });
  state.e = re;
  state.rollbackDone = true;
  saveState(state);
  log('Rollback pointer + new writes verified. Next: `node scripts/leaderboard/rollback-path.mjs interrupt`');
}

async function commandInterrupt() {
  const state = loadState();
  assert.ok(state.rollbackDone, 'Run rollback first.');
  await ensureTokens(state);
  for (const host of await nacosHosts('leaderboard-service')) {
    await nacosInstanceAction('DELETE', 'leaderboard-service', host.ip, Number(host.port));
  }
  await until('leaderboard-service pointer list is empty', async () =>
    (await nacosHosts('leaderboard-service')).length === 0, 30_000, 500);
  let unavailable;
  await until('gateway stops serving leaderboard after pointer removal', async () => {
    try {
      const response = await requestJson(
        `http://127.0.0.1:${PORTS.gateway}/leaderboard/api/leaderboard?type=overall&size=100`,
        { headers: { authorization: 'Bearer ' + state.users.viewer.token },
          signal: AbortSignal.timeout(15_000) });
      if (response.http === 200 && response.body.code === 0) return false;
      unavailable = response;
      return true;
    } catch (error) {
      // Gateway may wait for load-balancer retries and time out instead of returning a JSON 503.
      unavailable = { http: 0, body: { code: -1, message: String(error?.message ?? error) } };
      return true;
    }
  }, 60_000, 1000);
  assert.ok(unavailable.http !== 200 || unavailable.body.code !== 0,
    'gateway still served leaderboard after the pointer was removed');

  const fKey = 'f_' + Date.now().toString(36);
  const f = await ensureUser(state, fKey, 'Interrupted switch F');
  const rf = await submitSegmentRecord(state, f, 170);
  await waitContributionActive(state, rf.recordId);
  await waitRecordSegmentEffort(state, rf.recordId, 2);
  state.f = rf;
  saveState(state);
  const duringOutage = {
    overall: await directGet(state, 'rollback', '/api/leaderboard?type=overall&size=100'),
    segmentCurrent: await directGet(state, 'rollback', `/api/leaderboard/segments/${SEGMENT_ID}?size=50`),
    segmentV1: await directGet(state, 'rollback', `/api/leaderboard/segments/${SEGMENT_ID}?size=50&version=1`)
  };
  assert.ok(duringOutage.overall.some(row => Number(row.userId) === f.id),
    'event written during missing pointer was not projected');

  await nacosPointer(state, 'rollback');
  const counts = await assertGatewayRoutesTo(state, 'rollback');
  const recovered = {
    overall: await gatewayOverall(state),
    segmentCurrent: await gatewaySegmentBoard(state, '', board =>
      idsOf(board).includes(state.e.recordId) && idsOf(board).includes(rf.recordId)
        && idsOf(board).includes(state.baseline.records.d.recordId)
        && board.some(row => Number(row.userId) === f.id),
    'gateway segment board after pointer recovery contains E,D,F'),
    segmentV1: await gatewaySegmentBoard(state, '&version=1', board => board.length === 3,
      'gateway v1 historical board after pointer recovery')
  };
  evidence('22-switch-interruption.json', {
    at: new Date().toISOString(),
    gatewayWhilePointerMissing: unavailable,
    eventDuringOutage: rf, duringOutage, recovered, routeCounts: counts
  });
  state.interruptDone = true;
  saveState(state);
  log('Switch interruption recovery verified. Next: `node scripts/leaderboard/rollback-path.mjs duplicate`');
}

async function sendRecordStatusEvent(state, event) {
  const body = JSON.stringify(event);
  const raw = docker(['exec', `${state.project}-rocketmq-broker`, 'sh', 'mqadmin',
    'sendMessage', '-n', 'rocketmq-namesrv:9876', '-t', 'record-verify-events',
    '-c', 'RECORD_STATUS_CHANGED', '-p', body]);
  return raw.trim();
}
async function contributionState(state, recordId) {
  return {
    row: queryRowJson(state, `SELECT JSON_OBJECT('status', status, 'distance', distance,
        'settledAt', DATE_FORMAT(settled_at, '%Y-%m-%d %H:%i:%s')) AS x
      FROM leaderboard_db.leaderboard_contribution WHERE record_id=${recordId};`),
    redisScore: Number(zsetSnapshot(state, 'leaderboard:overall')[String(
      Number(scalar(state, `SELECT user_id FROM leaderboard_db.leaderboard_contribution WHERE record_id=${recordId};`)))] ?? 0)
  };
}
async function commandDuplicate() {
  const state = loadState();
  assert.ok(state.interruptDone, 'Run interrupt first.');
  await ensureTokens(state);
  const recordId = state.f.recordId;
  const source = queryRowJson(state, `SELECT JSON_OBJECT('version', version, 'status', status,
      'userId', user_id) AS x FROM record_db.sport_record WHERE id=${recordId};`);
  assert.ok(source && source.version, `missing source record ${recordId}`);
  const contributionBefore = await contributionState(state, recordId);
  const overallBefore = await gatewayOverall(state);
  const event = {
    eventId: 'rollback-path-duplicate-' + randomUUID(),
    recordId, userId: source.userId, recordVersion: source.version,
    status: source.status, occurredAt: new Date().toISOString().slice(0, 19)
  };
  const sendResult = await sendRecordStatusEvent(state, event);
  await sleep(8000);
  const contributionAfterDuplicate = await contributionState(state, recordId);
  const overallAfterDuplicate = await gatewayOverall(state);
  assert.equal(contributionAfterDuplicate.row?.status, contributionBefore.row?.status,
    'duplicate version event changed the contribution status');
  assert.equal(Number(contributionAfterDuplicate.row?.distance), Number(contributionBefore.row?.distance),
    'duplicate version event changed the contribution distance');
  assert.equal(contributionAfterDuplicate.redisScore, contributionBefore.redisScore,
    'duplicate version event changed the Redis score');
  assert.deepEqual(overallAfterDuplicate, overallBefore, 'duplicate version event changed the overall board');

  // A stale rejection event must only re-read the authoritative current state, never roll back a passed record.
  const staleEvent = {
    eventId: 'rollback-path-stale-reject-' + randomUUID(),
    recordId, userId: source.userId, recordVersion: Math.max(0, source.version - 1),
    status: 3, occurredAt: new Date().toISOString().slice(0, 19)
  };
  const staleSend = await sendRecordStatusEvent(state, staleEvent);
  await sleep(8000);
  const contributionAfterStale = await contributionState(state, recordId);
  const overallAfterStale = await gatewayOverall(state);
  assert.equal(contributionAfterStale.row?.status, 0, 'stale rejection rolled back a passed contribution');
  assert.equal(contributionAfterStale.redisScore, contributionBefore.redisScore);
  assert.deepEqual(overallAfterStale, overallBefore, 'stale rejection changed the overall board');
  evidence('23-duplicate-and-stale-rejection.json', {
    at: new Date().toISOString(), recordId, source, sendResult,
    duplicateEvent: event, contributionBefore, contributionAfterDuplicate,
    overallUnchangedAfterDuplicate: true,
    staleRejectionEvent: staleEvent, staleSendResult: staleSend,
    contributionAfterStale, overallUnchangedAfterStale: true
  });
  state.duplicateDone = true;
  saveState(state);
  log('Duplicate delivery + stale rejection replay verified. Next: `node scripts/leaderboard/rollback-path.mjs dual-write`');
}

async function commandDualWrite() {
  const state = loadState();
  assert.ok(state.duplicateDone, 'Run duplicate first.');
  await ensureTokens(state);
  const logBefore = {
    current: logCount(state, 'leaderboard-current', '入榜成功'),
    rollback: logCount(state, 'leaderboard-rollback', '入榜成功')
  };
  const batch = [];
  for (let i = 0; i < 6; i += 1) {
    const user = await ensureUser(state, `batch${i}`, `Dual writer ${i}`);
    const record = await submitPlainRecord(state, user, 260 + i * 10);
    await waitContributionActive(state, record.recordId);
    await waitUserScoreSynced(state, user.id);
    batch.push({ ...record, userKey: `batch${i}`, userId: user.id });
  }
  await sleep(5000);
  const logAfter = {
    current: logCount(state, 'leaderboard-current', '入榜成功'),
    rollback: logCount(state, 'leaderboard-rollback', '入榜成功')
  };
  assert.ok(logAfter.current > logBefore.current, 'leaderboard-current did not write any of the batch');
  assert.ok(logAfter.rollback > logBefore.rollback, 'leaderboard-rollback did not write any of the batch');
  const rows = queryRowsJson(state, `SELECT JSON_OBJECT('recordId', record_id, 'status', status,
      'distance', distance, 'userId', user_id) AS x FROM leaderboard_db.leaderboard_contribution
    WHERE record_id IN (${batch.map(row => row.recordId).join(',')}) ORDER BY record_id;`);
  assert.equal(rows.length, batch.length, 'each record must have exactly one contribution row');
  const overall = zsetSnapshot(state, 'leaderboard:overall');
  for (const item of batch) {
    const sqlTotal = Number(scalar(state, `SELECT COALESCE(SUM(distance),0)
      FROM leaderboard_db.leaderboard_contribution WHERE user_id=${item.userId} AND status=0;`));
    assert.ok(Math.abs(Number(overall[String(item.userId)] ?? 0) - sqlTotal) < 1e-6,
      `double credit or missing credit for user ${item.userId}`);
  }
  evidence('24-dual-writer.json', {
    at: new Date().toISOString(), logBefore, logAfter, batch, contributionRows: rows,
    bothInstancesWrote: logAfter.current > logBefore.current && logAfter.rollback > logBefore.rollback,
    singleCreditPerRecord: true,
    sampleLogLines: {
      current: tailLogs(state, 'leaderboard-current', '入榜成功', 10),
      rollback: tailLogs(state, 'leaderboard-rollback', '入榜成功', 10)
    }
  });
  state.dualWriteDone = true;
  saveState(state);
  log('Dual-writer safety verified. Next: `node scripts/leaderboard/rollback-path.mjs backlog`');
}

function setLeaderboardEnv(state, track, updates) {
  const config = JSON.parse(readFileSync(COMPOSE_FILE, 'utf8'));
  Object.assign(config.services[`leaderboard-${track}`].environment, updates);
  writeJson(COMPOSE_FILE, config);
}
async function commandBacklog() {
  const state = loadState();
  assert.ok(state.dualWriteDone, 'Run dual-write first.');
  await ensureTokens(state);
  dockerInherit(['stop', `${state.project}-leaderboard-current`, `${state.project}-leaderboard-rollback`]);
  for (const track of TRACKS) {
    const status = docker(['inspect', '-f', '{{.State.Status}}', `${state.project}-leaderboard-${track}`]).trim();
    assert.equal(status, 'exited', `leaderboard-${track} should be stopped for backlog simulation`);
  }
  const suffix = Date.now().toString(36);
  const g = await ensureUser(state, `g_${suffix}`, 'Backlog G');
  const h = await ensureUser(state, `h_${suffix}`, 'Backlog H');
  const i = await ensureUser(state, `i_${suffix}`, 'Backlog I');
  const rg = await submitPlainRecord(state, g);
  const rh = await submitPlainRecord(state, h);
  const ri = await submitSegmentRecord(state, i, 155);
  const backlogIds = [rg.recordId, rh.recordId, ri.recordId];
  const whileStopped = {
    contributions: Number(scalar(state, `SELECT COUNT(*) FROM leaderboard_db.leaderboard_contribution
      WHERE record_id IN (${backlogIds.join(',')});`)),
    efforts: Number(scalar(state, `SELECT COUNT(*) FROM leaderboard_db.leaderboard_segment_effort
      WHERE record_id IN (${backlogIds.join(',')});`)),
    sourcePassed: Number(scalar(state, `SELECT COUNT(*) FROM record_db.sport_record
      WHERE id IN (${backlogIds.join(',')}) AND status=2;`))
  };
  assert.equal(whileStopped.contributions, 0, 'no leaderboard consumer should run while both replicas are stopped');
  assert.equal(whileStopped.sourcePassed, 3, 'records should still reach PASSED without leaderboard replicas');

  // Takeover step 1: MQ consumer first, scheduler still off.
  setLeaderboardEnv(state, 'rollback', {
    LEADERBOARD_MQ_CONSUMER_ENABLED: 'true', LEADERBOARD_SCHEDULER_ENABLED: 'false'
  });
  await composeUp(state, ['leaderboard-rollback'], { forceRecreate: true });
  const mqReady = await waitReadyBasics(state, 'rollback', { requireScheduler: false, requireConsumer: true });
  await until('backlog MQ consumption wrote contribution rows', async () =>
    Number(scalar(state, `SELECT COUNT(*) FROM leaderboard_db.leaderboard_contribution
      WHERE record_id IN (${backlogIds.join(',')}) AND status=0;`)) === 3, 180_000, 1000);
  const mqPhase = {
    at: new Date().toISOString(), whileStopped, mqReady,
    contributions: Number(scalar(state, `SELECT COUNT(*) FROM leaderboard_db.leaderboard_contribution
      WHERE record_id IN (${backlogIds.join(',')}) AND status=0;`)),
    pendingSegmentJobs: pendingSegmentJobs(state),
    efforts: Number(scalar(state, `SELECT COUNT(*) FROM leaderboard_db.leaderboard_segment_effort
      WHERE record_id IN (${backlogIds.join(',')});`)),
    consumerProgress: consumerProgress(state),
    logs: tailLogs(state, 'leaderboard-rollback', '入榜成功', 20)
  };
  assert.equal(mqPhase.contributions, 3);
  assert.ok(mqPhase.pendingSegmentJobs >= 1, 'segment job should wait for the scheduler takeover step');
  assert.equal(mqPhase.efforts, 0, 'segment effort must not appear while scheduler is disabled');
  evidence('25-backlog-mq-phase.json', mqPhase);

  // Takeover step 2: scheduler on (segment worker, reconcile, settlement).
  setLeaderboardEnv(state, 'rollback', { LEADERBOARD_SCHEDULER_ENABLED: 'true' });
  await composeUp(state, ['leaderboard-rollback'], { forceRecreate: true });
  const schedulerReady = await waitReadyBasics(state, 'rollback');
  await waitRecordSegmentEffort(state, ri.recordId, 2);
  await until('settlement log observed after scheduler takeover', async () =>
    tailLogs(state, 'leaderboard-rollback', '榜单结算完成', 5).length > 0, 120_000, 1000);
  await until('backlog segment board includes the new record', async () => {
    try {
      const board = await directGet(state, 'rollback', `/api/leaderboard/segments/${SEGMENT_ID}?size=50`);
      return idsOf(board).includes(ri.recordId);
    } catch { return false; }
  }, 60_000, 1000);
  await nacosPointer(state, 'rollback');
  const counts = await assertGatewayRoutesTo(state, 'rollback');
  const finalBoards = {
    overall: await gatewayOverall(state),
    segmentCurrent: await gatewaySegmentBoard(state, '', board => idsOf(board).includes(ri.recordId),
      'gateway current segment board includes backlog record I'),
    segmentV1: await gatewaySegmentBoard(state, '&version=1', board => board.length === 3,
      'gateway v1 historical board unchanged after backlog catch-up')
  };
  for (const user of [g, h, i]) await waitUserScoreSynced(state, user.id);
  for (const id of backlogIds) await waitContributionActive(state, id);
  const finalPending = pendingSegmentJobs(state);
  assert.equal(finalPending, 0, 'segment jobs still pending after scheduler takeover');
  evidence('26-backlog-final.json', {
    at: new Date().toISOString(), backlogIds, schedulerReady, finalPending,
    finalBoards, consumerProgress: consumerProgress(state), routeCounts: counts,
    contributions: queryRowsJson(state, `SELECT JSON_OBJECT('recordId', record_id, 'status', status,
      'distance', distance, 'userId', user_id) AS x FROM leaderboard_db.leaderboard_contribution
      WHERE record_id IN (${backlogIds.join(',')}) ORDER BY record_id;`),
    note: 'MQ consumer takeover happened first; scheduler/segment handoff happened only after the MQ backlog was drained.'
  });
  state.backlogDone = true;
  saveState(state);
  log('Backlog catch-up + ordered takeover verified. All steps complete.');
}

// ---------- shared-projection, role-pinned local dual-candidate acceptance ----------
const ACCEPT_FAILURES = [];
const ACCEPT_PHASES = [];
const BOARD_ROUTES = {
  personal: '/api/leaderboard?type=overall&size=100',
  clubs: '/api/leaderboard/clubs?period=overall&size=100',
  segmentDefault: `/api/leaderboard/segments/${SEGMENT_ID}?size=100`,
  segmentV1: `/api/leaderboard/segments/${SEGMENT_ID}?version=1&size=100`,
  segmentV2: `/api/leaderboard/segments/${SEGMENT_ID}?version=2&size=100`
};
const gatewayBoardRoute = route => `/leaderboard${route}`;
function acceptPass(id, message = '') { log(`PASS ${id}${message ? ': ' + message : ''}`); }
function acceptFail(id, message, details = undefined) {
  const item = { id, message, at: new Date().toISOString(), details };
  ACCEPT_FAILURES.push(item);
  log(`FAIL ${id}: ${message}`);
}
function acceptCheck(condition, id, message, details = undefined) {
  if (!condition) { acceptFail(id, message, details); return false; }
  acceptPass(id); return true;
}
async function acceptAttempt(id, message, probe, timeoutMs = 90_000, intervalMs = 1000) {
  try { return await until(id, probe, timeoutMs, intervalMs); }
  catch (error) { acceptCheck(false, id, `${message}: ${error.message}`); return null; }
}
async function acceptPhase(name, fn) {
  const started = Date.now();
  log(`\n=== accept phase ${name} ===`);
  try {
    const result = await fn();
    ACCEPT_PHASES.push({ name, status: 'completed', ms: Date.now() - started,
      failuresSoFar: ACCEPT_FAILURES.length });
    return { ok: true, result };
  } catch (error) {
    ACCEPT_PHASES.push({ name, status: 'error', ms: Date.now() - started,
      error: error.message, failuresSoFar: ACCEPT_FAILURES.length });
    if (!ACCEPT_FAILURES.some(item => item.message.includes(error.message))) {
      acceptFail(`phase:${name}`, error.message, error.stack?.split('\n').slice(0, 8));
    }
    return { ok: false, error };
  }
}
function writeAcceptResult(state, startedAt, error = null) {
  const status = ACCEPT_FAILURES.length === 0 && !error ? 'passed' : 'failed';
  const result = {
    generatedAt: new Date().toISOString(), startedAt, project: PROJECT, status,
    failureCount: ACCEPT_FAILURES.length, failures: ACCEPT_FAILURES, phases: ACCEPT_PHASES,
    evidenceDir: EVIDENCE.replaceAll('\\', '/'), mode: ACCEPT_SAME_IMAGE ? 'same-image-regression' : 'local-dual-candidate',
    productionPublished: false, pointer: state?.pointer ?? null,
    note: 'Leaderboard only: local, unpublished candidates. Not a production release claim.'
  };
  if (error) result.error = error.message;
  writeJson(path.join(EVIDENCE, 'pipeline-result.json'), result);
  writeJson(path.join(EVIDENCE, 'failed-assertions.json'), { count: ACCEPT_FAILURES.length, failures: ACCEPT_FAILURES });
  log(`\nRESULT ${status}: ${ACCEPT_FAILURES.length} failed assertion(s). Evidence: ${EVIDENCE}`);
}
function rawContributions(state) {
  return queryJson(state, `SELECT COALESCE(JSON_ARRAYAGG(JSON_OBJECT(
    'recordId', record_id, 'userId', user_id, 'distance', distance, 'status', status,
    'settledAt', DATE_FORMAT(settled_at, '%Y-%m-%d %H:%i:%s'))), JSON_ARRAY())
    FROM (SELECT record_id, user_id, distance, status, settled_at
          FROM leaderboard_db.leaderboard_contribution ORDER BY record_id) x;`);
}
function sharedDbData(state) {
  const contributions = rawContributions(state);
  const projection = queryJson(state, `SELECT COALESCE(JSON_ARRAYAGG(JSON_OBJECT(
    'id', id, 'userId', user_id, 'status', status, 'version', version, 'visibility', visibility,
    'sportType', sport_type, 'distance', distance, 'verifiedDistanceKm', verified_distance_km,
    'validCoverageRatio', valid_coverage_ratio)), JSON_ARRAY())
    FROM (SELECT * FROM leaderboard_db.sport_record ORDER BY id) x;`);
  const source = queryJson(state, `SELECT COALESCE(JSON_ARRAYAGG(JSON_OBJECT(
    'id', id, 'userId', user_id, 'status', status, 'version', version, 'visibility', visibility,
    'sportType', sport_type, 'distance', distance, 'verifiedDistanceKm', verified_distance_km,
    'validCoverageRatio', valid_coverage_ratio)), JSON_ARRAY())
    FROM (SELECT * FROM record_db.sport_record ORDER BY id) x;`);
  const clubAnchors = queryJson(state, `SELECT COALESCE(JSON_ARRAYAGG(JSON_OBJECT(
    'recordId', record_id, 'clubId', club_id, 'userId', user_id, 'distanceMeters', distance_meters,
    'weekStart', DATE_FORMAT(week_start, '%Y-%m-%d'), 'status', status,
    'reversedAt', DATE_FORMAT(reversed_at, '%Y-%m-%d %H:%i:%s'))), JSON_ARRAY())
    FROM (SELECT record_id, club_id, user_id, distance_meters, week_start, status, reversed_at
          FROM leaderboard_db.club_distance_contribution ORDER BY record_id) x;`);
  const efforts = queryJson(state, `SELECT COALESCE(JSON_ARRAYAGG(JSON_OBJECT(
    'recordId', record_id, 'recordVersion', record_version, 'userId', user_id, 'segmentId', segment_id,
    'segmentVersion', segment_version, 'lengthMeters', length_meters, 'elapsedSeconds', elapsed_seconds)), JSON_ARRAY())
    FROM (SELECT * FROM leaderboard_db.leaderboard_segment_effort ORDER BY record_id, segment_id, segment_version) x;`);
  const jobs = queryJson(state, `SELECT COALESCE(JSON_ARRAYAGG(JSON_OBJECT(
    'recordId', record_id, 'recordVersion', record_version, 'completedVersion', completed_version)), JSON_ARRAY())
    FROM (SELECT * FROM leaderboard_db.leaderboard_segment_job ORDER BY record_id) x;`);
  const daily = queryJson(state, `SELECT COALESCE(JSON_ARRAYAGG(JSON_OBJECT(
    'statDate', DATE_FORMAT(stat_date, '%Y-%m-%d'), 'userId', user_id, 'totalDistance', total_distance,
    'recordCount', record_count)), JSON_ARRAY())
    FROM (SELECT * FROM leaderboard_db.leaderboard_daily_summary ORDER BY stat_date, user_id) x;`);
  return { contributions, projection, source, clubAnchors, efforts, jobs, daily };
}
function sharedRedisData(state) {
  const weeklyKeys = redisCli(state, 'KEYS', 'leaderboard:club:weekly:*').split(/\r?\n/).filter(Boolean).sort();
  const memberKeys = redisCli(state, 'KEYS', 'leaderboard:club:member:*').split(/\r?\n/).filter(Boolean).sort();
  return {
    overall: zsetSnapshot(state, 'leaderboard:overall'),
    clubOverall: zsetSnapshot(state, 'leaderboard:club:overall'),
    clubWeekly: Object.fromEntries(weeklyKeys.map(key => [key, zsetSnapshot(state, key)])),
    clubMembers: Object.fromEntries(memberKeys.map(key => [key, zsetSnapshot(state, key)]))
  };
}
function sharedProblems(snapshot) {
  const problems = [];
  const { contributions, projection, source, clubAnchors, efforts, jobs } = snapshot.db;
  const srcMap = Object.fromEntries(source.map(row => [String(row.id), row]));
  const prjMap = Object.fromEntries(projection.map(row => [String(row.id), row]));
  for (const id of new Set([...Object.keys(srcMap), ...Object.keys(prjMap)])) {
    const src = srcMap[id]; const prj = prjMap[id];
    if (!src) { if (prj && prj.status !== null) problems.push({ check: 'deleted-projection-not-tombstone', id }); continue; }
    if (!prj) { problems.push({ check: 'missing-projection', id }); continue; }
    for (const field of ['userId', 'status', 'version', 'visibility', 'sportType', 'distance',
      'verifiedDistanceKm', 'validCoverageRatio']) {
      if (typeof src[field] === 'number' && typeof prj[field] === 'number') {
        if (Math.abs(src[field] - prj[field]) > 1e-6) problems.push({ check: 'projection-mismatch', id, field,
          source: src[field], projection: prj[field] });
      } else if ((src[field] ?? null) !== (prj[field] ?? null)) {
        problems.push({ check: 'projection-mismatch', id, field, source: src[field] ?? null, projection: prj[field] ?? null });
      }
    }
  }
  const active = contributions.filter(row => Number(row.status) === 0);
  const byRecord = Object.fromEntries(contributions.map(row => [String(row.recordId), row]));
  for (const row of projection) {
    if (row.status === null) continue;
    const eligible = Number(row.visibility) === 0 && [2, 5].includes(Number(row.status))
      && Number(row.verifiedDistanceKm ?? row.distance ?? 0) > 0;
    const c = byRecord[String(row.id)];
    if (eligible) {
      const expected = Number(row.verifiedDistanceKm ?? row.distance);
      if (!c || Number(c.status) !== 0) problems.push({ check: 'visible-pass-missing-active', id: row.id, contribution: c ?? null });
      else if (Math.abs(Number(c.distance) - expected) > 1e-6 || Number(c.userId) !== Number(row.userId)) {
        problems.push({ check: 'visible-pass-contribution-mismatch', id: row.id, expected, contribution: c });
      }
    } else if (c && Number(c.status) === 0) {
      problems.push({ check: 'ineligible-record-active', id: row.id, projection: row, contribution: c });
    }
  }
  for (const row of active) {
    const prj = prjMap[String(row.recordId)];
    const eligible = prj && prj.status !== null && Number(prj.visibility) === 0
      && [2, 5].includes(Number(prj.status)) && Number(prj.verifiedDistanceKm ?? prj.distance ?? 0) > 0;
    if (!eligible) problems.push({ check: 'active-contribution-without-eligible-projection', recordId: row.recordId,
      contribution: row, projection: prj ?? null });
  }
  for (const row of active) if (!row.settledAt) problems.push({ check: 'active-missing-settled-at', id: row.recordId });
  for (const row of jobs) if (Number(row.completedVersion) < Number(row.recordVersion)) {
    problems.push({ check: 'pending-segment-job', id: row.recordId, row });
  }
  for (const row of efforts) {
    const prj = prjMap[String(row.recordId)];
    if (!prj || prj.status === null || Number(prj.visibility) !== 0 || ![2, 5].includes(Number(prj.status))
      || Number(prj.version) !== Number(row.recordVersion)) {
      problems.push({ check: 'effort-for-ineligible-or-stale-record', effort: row, projection: prj ?? null });
    }
  }
  const expectedOverall = {};
  for (const row of active) {
    const key = String(row.userId);
    expectedOverall[key] = (expectedOverall[key] ?? 0) + Number(row.distance);
  }
  for (const key of new Set([...Object.keys(expectedOverall), ...Object.keys(snapshot.redis.overall)])) {
    if (Math.abs((expectedOverall[key] ?? 0) - Number(snapshot.redis.overall[key] ?? 0)) > 1e-6) {
      problems.push({ check: 'overall-redis-mismatch', userId: key, db: expectedOverall[key] ?? 0,
        redis: snapshot.redis.overall[key] ?? 0 });
    }
  }
  const liveIds = new Set(projection.filter(row => row.status !== null).map(row => String(row.id)));
  const eligibleIds = new Set(projection.filter(row => row.status !== null
    && Number(row.visibility) === 0 && [2, 5].includes(Number(row.status))
    && Number(row.verifiedDistanceKm ?? row.distance ?? 0) > 0).map(row => String(row.id)));
  const clubRows = clubAnchors.filter(row => Number(row.status) === 1);
  const expectedClub = {};
  const expectedWeekly = {};
  const expectedMembers = {};
  for (const row of clubRows) {
    const key = String(row.clubId);
    expectedClub[key] = (expectedClub[key] ?? 0) + Number(row.distanceMeters);
    const wk = `leaderboard:club:weekly:${row.weekStart}`;
    expectedWeekly[wk] ??= {};
    expectedWeekly[wk][key] = (expectedWeekly[wk][key] ?? 0) + Number(row.distanceMeters);
    const mk = `leaderboard:club:member:${key}`;
    expectedMembers[mk] ??= {};
    expectedMembers[mk][String(row.userId)] = (expectedMembers[mk][String(row.userId)] ?? 0) + Number(row.distanceMeters);
    if (!liveIds.has(String(row.recordId))) problems.push({ check: 'orphan-active-club-anchor', row });
    if (!eligibleIds.has(String(row.recordId))) problems.push({ check: 'active-club-anchor-for-ineligible-record', row });
  }
  for (const key of new Set([...Object.keys(expectedClub), ...Object.keys(snapshot.redis.clubOverall)])) {
    if (Math.abs((expectedClub[key] ?? 0) - Number(snapshot.redis.clubOverall[key] ?? 0)) > 1e-6) {
      problems.push({ check: 'club-overall-redis-mismatch', clubId: key, db: expectedClub[key] ?? 0,
        redis: snapshot.redis.clubOverall[key] ?? 0 });
    }
  }
  for (const [label, expected, actual] of [['club-weekly', expectedWeekly, snapshot.redis.clubWeekly],
    ['club-members', expectedMembers, snapshot.redis.clubMembers]]) {
    for (const key of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
      for (const id of new Set([...Object.keys(expected[key] ?? {}), ...Object.keys(actual[key] ?? {})])) {
        if (Math.abs((expected[key]?.[id] ?? 0) - Number(actual[key]?.[id] ?? 0)) > 1e-6) {
          problems.push({ check: `${label}-redis-mismatch`, key, id, db: expected[key]?.[id] ?? 0,
            redis: actual[key]?.[id] ?? 0 });
        }
      }
    }
  }
  return problems;
}
function sharedSnapshot(state) {
  return { db: sharedDbData(state), redis: sharedRedisData(state) };
}
async function waitSharedConverged(state, label, timeoutMs = 180_000) {
  return until(`${label}: shared projection, Redis and segment queue converged`, async () => {
    const snapshot = sharedSnapshot(state);
    const problems = sharedProblems(snapshot);
    return problems.length === 0 ? snapshot : false;
  }, timeoutMs, 1500);
}
async function captureAcceptBoards(state) {
  const direct = {};
  for (const track of TRACKS) {
    direct[track] = {};
    for (const [name, route] of Object.entries(BOARD_ROUTES)) {
      direct[track][name] = await directGet(state, track, route);
    }
  }
  const gateway = {};
  for (const [name, route] of Object.entries(BOARD_ROUTES)) {
    gateway[name] = await callOk(gatewayBoardRoute(route), { token: state.users.viewer.token });
  }
  return { direct, gateway };
}
async function captureAcceptState(state, label) {
  const boards = await captureAcceptBoards(state);
  const shared = sharedSnapshot(state);
  const snapshot = {
    label, at: new Date().toISOString(), pointer: state.pointer,
    requestedRoleImages: state.images, trackContainers: trackContainers(state),
    boards, db: shared.db, redis: shared.redis
  };
  writeJson(path.join(EVIDENCE, 'snapshots', `${label}.json`), snapshot);
  writeJson(path.join(EVIDENCE, 'ledgers', `${label}.json`), {
    label, at: snapshot.at, source: shared.db.source, contributions: shared.db.contributions,
    clubAnchors: shared.db.clubAnchors, efforts: shared.db.efforts, jobs: shared.db.jobs
  });
  return snapshot;
}
const boardRecordIds = rows => (rows ?? []).map(row => Number(row.recordId));
function checkAcceptBoards(state, snapshot, label, expected) {
  for (const name of Object.keys(BOARD_ROUTES)) {
    const cur = snapshot.boards.direct.current[name];
    const rb = snapshot.boards.direct.rollback[name];
    const gw = snapshot.boards.gateway[name];
    acceptCheck(Array.isArray(cur) && cur.length > 0, `board:${label}:${name}:current-nonempty`,
      `${label} ${name} board on current is empty`, cur);
    acceptCheck(JSON.stringify(cur) === JSON.stringify(rb), `board:${label}:${name}:both-replicas-equal`,
      `${label} ${name} differs between current and rollback read surfaces`, { current: cur, rollback: rb });
    acceptCheck(JSON.stringify(gw) === JSON.stringify(cur), `board:${label}:${name}:gateway-equals-shared-state`,
      `${label} ${name} gateway response differs from shared projection`, { gateway: gw, current: cur });
  }
  const gw = snapshot.boards.gateway;
  acceptCheck(JSON.stringify(boardRecordIds(gw.segmentDefault)) === JSON.stringify(boardRecordIds(gw.segmentV2)),
    `board:${label}:default-equals-v2`, `${label} default segment board differs from explicit v2`, gw);
  acceptCheck(JSON.stringify(boardRecordIds(gw.segmentV1)) === JSON.stringify(expected.v1),
    `board:${label}:v1-history`, `${label} v1 history mismatch`, { expected: expected.v1,
      actual: boardRecordIds(gw.segmentV1) });
  acceptCheck(JSON.stringify(boardRecordIds(gw.segmentDefault)) === JSON.stringify(expected.v2),
    `board:${label}:v2-current`, `${label} v2/default board mismatch`, { expected: expected.v2,
      actual: boardRecordIds(gw.segmentDefault) });
  const clubIds = new Set((gw.clubs ?? []).map(row => Number(row.clubId)));
  acceptCheck([state.clubs.alpha.id, state.clubs.beta.id].every(id => clubIds.has(Number(id))),
    `board:${label}:running-clubs`, `${label} running-club board does not include both fixture clubs`, gw.clubs);
  const personalIds = new Set((gw.personal ?? []).map(row => Number(row.userId)));
  acceptCheck(expected.personal.every(id => personalIds.has(Number(id))), `board:${label}:personal-members`,
    `${label} personal board misses expected active users`, { expected: expected.personal,
      actual: [...personalIds] });
  acceptCheck(gw.personal.some(row => Number(row.userId) === Number(state.users.e.id)), `board:${label}:e-present`,
    `${label} stable record-E owner is absent from personal board`);
  if (expected.newH) acceptCheck(personalIds.has(Number(state.users.h.id)), `board:${label}:new-record-owner`,
    `${label} owner of post-rollback new record is absent from personal board`);
  const problems = sharedProblems(snapshot);
  acceptCheck(problems.length === 0, `consistency:${label}`, `${label}: ${problems.length} DB/Redis/projection problems`, problems.slice(0, 30));
  writeJson(path.join(EVIDENCE, 'consistency', `${label}.json`), { label, problems,
    activeContributions: snapshot.db.contributions.filter(row => Number(row.status) === 0).length,
    pointer: snapshot.pointer });
}
async function acceptRouteProof(state, label, target) {
  const other = target === 'current' ? 'rollback' : 'current';
  const attempts = [];
  let before; let after; let requests = []; let delta;
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    // LoadBalancer discovery cache TTL is 2s. Allow an attempt to warm/drain that cache;
    // only the final clean attempt is used as routing evidence.
    await sleep(attempt === 1 ? 2500 : 3000);
    const beforeAttempt = { current: await httpRequestCount(state, 'current'), rollback: await httpRequestCount(state, 'rollback') };
    const requestsAttempt = [];
    for (const [name, route] of Object.entries(BOARD_ROUTES)) {
      const data = await callOk(gatewayBoardRoute(route), { token: state.users.viewer.token });
      requestsAttempt.push({ name, route: gatewayBoardRoute(route), ok: true, entries: data.length });
    }
    await sleep(1500);
    const afterAttempt = { current: await httpRequestCount(state, 'current'), rollback: await httpRequestCount(state, 'rollback') };
    const deltaAttempt = { current: afterAttempt.current - beforeAttempt.current,
      rollback: afterAttempt.rollback - beforeAttempt.rollback };
    attempts.push({ attempt, before: beforeAttempt, after: afterAttempt, delta: deltaAttempt });
    before = beforeAttempt; after = afterAttempt; requests = requestsAttempt; delta = deltaAttempt;
    if (afterAttempt[target] != null && beforeAttempt[target] != null
      && deltaAttempt[target] >= requestsAttempt.length && deltaAttempt[other] === 0) break;
  }
  const hosts = await nacosHosts('leaderboard-service');
  const proof = { label, generatedAt: new Date().toISOString(), pointer: target, before, after, delta,
    requests, attempts, nacosPointer: hosts.map(host => ({ ip: host.ip, port: host.port, ephemeral: host.ephemeral,
      healthy: host.healthy, enabled: host.enabled })), trackContainers: trackContainers(state) };
  writeJson(path.join(EVIDENCE, 'routing', `${label}.json`), proof);
  acceptCheck(delta[target] >= requests.length, `routing:${label}:target-count`,
    `${label}: ${target} request counter delta ${delta[target]} < ${requests.length}`, proof);
  acceptCheck(delta[other] === 0, `routing:${label}:other-unchanged`,
    `${label}: other replica counter changed by ${delta[other]}`, proof);
  acceptCheck(hosts.length === 1 && hosts[0].ip === containerIp(state, `leaderboard-${target}`)
    && Number(hosts[0].port) === 8084, `routing:${label}:single-persistent-pointer`,
    `${label}: leaderboard-service pointer is not the single target container IP`, hosts);
  return proof;
}
function captureAcceptContainers(state, label) {
  const nonLeaderboard = snapshotContainers(state);
  const leaderboards = trackContainers(state);
  writeJson(path.join(EVIDENCE, 'containers', `${label}.json`), { at: new Date().toISOString(), nonLeaderboard, leaderboards });
  writeFileSync(path.join(EVIDENCE, 'containers', `${label}.txt`),
    nonLeaderboard.map(row => `${row.name}|${row.image}|${row.imageId}|${row.startedAt}|${row.status}`).join('\n') + '\n'
    + leaderboards.map(row => `${row.container}|${row.image}|${row.imageId}|${row.startedAt}|${row.status}`).join('\n') + '\n');
  return { nonLeaderboard, leaderboards };
}
function checkContainerScope(state, baseline, current, label) {
  const beforeMap = Object.fromEntries(baseline.nonLeaderboard.map(row => [row.name, row]));
  const changed = [];
  for (const row of current.nonLeaderboard) {
    const old = beforeMap[row.name];
    if (!old || old.imageId !== row.imageId || old.image !== row.image || old.startedAt !== row.startedAt || old.status !== row.status) {
      changed.push({ before: old ?? null, after: row });
    }
  }
  acceptCheck(changed.length === 0, `scope:${label}:non-leaderboard-image-startedAt-unchanged`,
    `${label} changed Image/StartedAt/status outside leaderboard: ${changed.map(row => row.after.name).join(', ')}`, changed);
  const leaderboardChanges = [];
  for (const row of current.leaderboards) {
    const old = baseline.leaderboards.find(item => item.track === row.track);
    if (!old || old.startedAt !== row.startedAt || old.imageId !== row.imageId || old.image !== row.image) {
      leaderboardChanges.push({ before: old ?? null, after: row });
    }
  }
  acceptCheck(leaderboardChanges.length === 0, `scope:${label}:leaderboard-containers-not-restarted`,
    `${label} restarted/replaced a leaderboard container instead of only switching the pointer`, leaderboardChanges);
  for (const track of TRACKS) {
    const row = current.leaderboards.find(item => item.track === track);
    acceptCheck(row?.imageId === preplanRoleImageIds[track], `scope:${label}:${track}-role-image`,
      `${label} ${track} runs ${row?.imageId}, expected ${preplanRoleImageIds[track]}`, row);
  }
  for (const svc of APP_SERVICES) {
    const row = current.nonLeaderboard.find(item => item.service === svc);
    acceptCheck(row?.imageId === globalThis.__acceptPinned[svc].imageId, `scope:${label}:${svc}-pinned-manifest`,
      `${label} ${svc} image ${row?.imageId} != pinned ${globalThis.__acceptPinned[svc].imageId}`, row);
  }
  return { changed, leaderboardChanges };
}
let preplanRoleImageIds = {};

async function createAcceptClub(state, key, founder, members, displayName) {
  state.clubs ??= {};
  if (!state.clubs[key]) {
    const club = await callOk('/user/api/clubs', { token: founder.token, method: 'POST',
      body: { name: `${displayName} ${randomBytes(3).toString('hex')}` } });
    assert.ok(Number(club.id) > 0, `club creation failed for ${key}`);
    state.clubs[key] = { id: Number(club.id), name: club.name };
    saveState(state);
  }
  const clubId = Number(state.clubs[key].id);
  for (const member of members) {
    const mine = await callOk('/user/api/clubs/my', { token: member.token });
    if (!mine || Number(mine.id) !== clubId) {
      await callOk(`/user/api/clubs/${clubId}/join`, { token: member.token, method: 'POST' });
    }
    // Synthetic activities are backdated. Backdate membership so club attribution uses the
    // historical membership period, the same fixture technique as smoke-record-workflow.
    mysql(state, `UPDATE user_db.club_membership_period SET joined_at = NOW(3) - INTERVAL 30 DAY
      WHERE user_id=${Number(member.id)} AND club_id=${clubId} AND ended_at IS NULL;`);
  }
  // The founder is also a member; without backdating the founder's period the clubAt
  // lookup for a synthetic backdated activity returns no club for that founder.
  mysql(state, `UPDATE user_db.club_membership_period SET joined_at = NOW(3) - INTERVAL 30 DAY
    WHERE user_id=${Number(founder.id)} AND club_id=${clubId} AND ended_at IS NULL;`);
  for (const member of [founder, ...members]) {
    await until(`${key}: ${member.nickname} membership visible`, async () => {
      const mine = await callOk('/user/api/clubs/my', { token: member.token });
      return mine && Number(mine.id) === clubId;
    }, 30_000, 500);
  }
}
async function waitEffortCount(state, recordId, version, expectedCount) {
  await until(`record ${recordId} has ${expectedCount} effort(s) for segment version ${version}`, async () =>
    Number(scalar(state, `SELECT COUNT(*) FROM leaderboard_db.leaderboard_segment_effort
      WHERE record_id=${Number(recordId)} AND segment_id=${SEGMENT_ID} AND segment_version=${Number(version)};`)) === expectedCount,
  120_000, 1000);
}
async function waitContributionState(state, recordId, active, timeoutMs = 120_000) {
  await until(`record ${recordId} contribution ${active ? 'ACTIVE and settled' : 'withdrawn'}`, async () => {
    const raw = scalar(state, `SELECT CONCAT(COALESCE(status, 'NULL'), '|', COALESCE(distance, 0), '|',
      COALESCE(DATE_FORMAT(settled_at, '%Y-%m-%d %H:%i:%s'), 'NULL'))
      FROM leaderboard_db.leaderboard_contribution WHERE record_id=${Number(recordId)};`);
    if (!raw) return !active;
    const [status, , settled] = raw.split('|');
    return active ? status === '0' && settled !== 'NULL' : status !== '0';
  }, timeoutMs, 1000);
}
function contributionStateFull(state, recordId) {
  const row = queryRowJson(state, `SELECT JSON_OBJECT('status', status, 'distance', distance,
    'settledAt', DATE_FORMAT(settled_at, '%Y-%m-%d %H:%i:%s'), 'userId', user_id) AS x
    FROM leaderboard_db.leaderboard_contribution WHERE record_id=${Number(recordId)};`);
  const userId = Number(row?.userId ?? scalar(state, `SELECT user_id FROM leaderboard_db.leaderboard_contribution WHERE record_id=${Number(recordId)};`));
  const redis = zsetSnapshot(state, 'leaderboard:overall');
  return { row, redisScore: Number(redis[String(userId)] ?? 0), overall: redis };
}
async function sendProjectionEvent(state, tag, event, queueId = null) {
  const args = ['exec', `${state.project}-rocketmq-broker`, 'sh', 'mqadmin', 'sendMessage',
    '-n', 'rocketmq-namesrv:9876', '-t', 'record-verify-events', '-c', tag,
    '-p', JSON.stringify(event), '-k', event.eventId];
  if (queueId != null) args.push('-b', 'broker-a', '-i', String(queueId));
  const raw = docker(args).trim();
  if (!raw.includes('SEND_OK')) throw new Error(`RocketMQ sendMessage did not return SEND_OK: ${raw.slice(0, 300)}`);
  return raw;
}
function eventLogCount(state, role, eventId) {
  return logCount(state, `leaderboard-${role}`, eventId);
}
async function duplicateVersionedEvent(state) {
  const recordId = state.records.e.recordId;
  const source = queryRowJson(state, `SELECT JSON_OBJECT('version', version, 'status', status, 'userId', user_id) AS x
    FROM record_db.sport_record WHERE id=${Number(recordId)};`);
  const before = contributionStateFull(state, recordId);
  const boardBefore = await callOk(gatewayBoardRoute(BOARD_ROUTES.personal), { token: state.users.viewer.token });
  const eventId = `accept-duplicate-${randomUUID()}`;
  const event = { eventId, recordId, userId: source.userId, recordVersion: source.version,
    status: source.status, occurredAt: new Date().toISOString().slice(0, 19) };
  const sends = [];
  for (let round = 0; round < 3; round += 1) {
    for (let qid = 0; qid < 8; qid += 1) {
      for (let copy = 0; copy < 2; copy += 1) {
        try { sends.push({ qid, copy, raw: await sendProjectionEvent(state, 'RECORD_STATUS_CHANGED', event, qid) }); }
        catch (error) { sends.push({ qid, copy, error: error.message }); }
      }
    }
    let processed = false;
    try {
      processed = await until(`duplicate event attempt ${round + 1} observed in new current`, async () =>
        eventLogCount(state, 'current', eventId) >= 2, 20_000, 500);
    } catch { /* optional warm-up attempt; the final assertion below records the result */ }
    if (processed) break;
  }
  await sleep(1500);
  const after = contributionStateFull(state, recordId);
  const boardAfter = await callOk(gatewayBoardRoute(BOARD_ROUTES.personal), { token: state.users.viewer.token });
  const processedByCurrent = eventLogCount(state, 'current', eventId);
  const unchanged = after.row?.status === before.row?.status
    && Number(after.row?.distance) === Number(before.row?.distance)
    && after.row?.settledAt === before.row?.settledAt && after.redisScore === before.redisScore
    && JSON.stringify(boardAfter) === JSON.stringify(boardBefore);
  const verdict = { at: new Date().toISOString(), eventId, recordId, event, sends,
    processedByCurrent, before, after, unchanged,
    currentLogLines: tailLogs(state, 'leaderboard-current', eventId, 20) };
  writeJson(path.join(EVIDENCE, 'events', 'duplicate-versioned.json'), verdict);
  acceptCheck(processedByCurrent >= 2, 'event:duplicate:processed-by-eventId',
    `new current candidate did not log duplicate event ${eventId} at least twice (${processedByCurrent})`, verdict);
  acceptCheck(unchanged, 'event:duplicate:state-score-settledAt-unchanged',
    'duplicate version event changed contribution status/distance, score, settled_at or personal board', verdict);
  return verdict;
}
async function lateVersionedRejection(state) {
  const recordId = state.records.e.recordId;
  const source = queryRowJson(state, `SELECT JSON_OBJECT('version', version, 'status', status, 'userId', user_id) AS x
    FROM record_db.sport_record WHERE id=${Number(recordId)};`);
  const before = contributionStateFull(state, recordId);
  const boardBefore = await callOk(gatewayBoardRoute(BOARD_ROUTES.personal), { token: state.users.viewer.token });
  const byQueue = [];
  for (let qid = 0; qid < 8; qid += 1) {
    const eventId = `accept-late-versioned-${qid}-${randomUUID()}`;
    const event = { eventId, recordId, userId: source.userId,
      recordVersion: Math.max(0, Number(source.version) - 1), status: 3,
      occurredAt: new Date().toISOString().slice(0, 19) };
    let raw = null; let error = null;
    try { raw = await sendProjectionEvent(state, 'RECORD_STATUS_CHANGED', event, qid); }
    catch (caught) { error = caught.message; }
    byQueue.push({ qid, eventId, event, raw, error });
  }
  const processed = await acceptAttempt('event:late-versioned:new-current-processed-by-eventId',
    'no versioned late rejection event was observed in the new current candidate log', async () =>
      byQueue.find(row => eventLogCount(state, 'current', row.eventId) > 0) ?? false, 45_000, 500);
  await sleep(2000);
  const after = contributionStateFull(state, recordId);
  const boardAfter = await callOk(gatewayBoardRoute(BOARD_ROUTES.personal), { token: state.users.viewer.token });
  const logged = byQueue.map(row => ({ eventId: row.eventId, qid: row.qid,
    currentLogCount: eventLogCount(state, 'current', row.eventId),
    rollbackLogCount: eventLogCount(state, 'rollback', row.eventId) }))
    .filter(row => row.currentLogCount > 0 || row.rollbackLogCount > 0);
  const verdict = { at: new Date().toISOString(), recordId, source, staleRecordVersion: Math.max(0, Number(source.version) - 1),
    byQueue, selectedEventId: processed?.eventId ?? null, processedLogs: logged,
    currentLogLines: processed ? tailLogs(state, 'leaderboard-current', processed.eventId, 20) : [],
    before, after, boardUnchanged: JSON.stringify(boardAfter) === JSON.stringify(boardBefore),
    unchanged: after.row?.status === before.row?.status
      && Number(after.row?.distance) === Number(before.row?.distance)
      && after.row?.settledAt === before.row?.settledAt && after.redisScore === before.redisScore
      && JSON.stringify(boardAfter) === JSON.stringify(boardBefore) };
  writeJson(path.join(EVIDENCE, 'events', 'late-versioned-rejection.json'), verdict);
  acceptCheck(!!processed, 'event:late-versioned:processed-by-eventId',
    'versioned late rejection was not processed by the current candidate (no eventId in logs)', verdict);
  acceptCheck(verdict.unchanged, 'event:late-versioned:state-score-settledAt-unchanged',
    'versioned late rejection changed contribution status/distance, score, settled_at or personal board', verdict);
  acceptCheck(before.row?.settledAt != null && after.row?.settledAt === before.row?.settledAt,
    'event:late-versioned:original-settled-at-preserved',
    'original settled_at was not preserved across the stale rejection', verdict);
  return verdict;
}
async function oldFormatRejection(state) {
  const recordId = state.records.e.recordId;
  const source = queryRowJson(state, `SELECT JSON_OBJECT('version', version, 'status', status, 'userId', user_id) AS x
    FROM record_db.sport_record WHERE id=${Number(recordId)};`);
  const before = contributionStateFull(state, recordId);
  const boardBefore = await callOk(gatewayBoardRoute(BOARD_ROUTES.personal), { token: state.users.viewer.token });
  const eventId = `accept-legacy-unsubscribed-${randomUUID()}`;
  const event = { eventId, recordId, userId: source.userId, eventType: 'REJECTED',
    occurredAt: new Date().toISOString().slice(0, 19) };
  const sends = [];
  for (let qid = 0; qid < 8; qid += 1) {
    try { sends.push({ qid, raw: await sendProjectionEvent(state, 'REJECTED', event, qid) }); }
    catch (error) { sends.push({ qid, error: error.message }); }
  }
  await sleep(10_000);
  const after = contributionStateFull(state, recordId);
  const boardAfter = await callOk(gatewayBoardRoute(BOARD_ROUTES.personal), { token: state.users.viewer.token });
  const logs = {};
  for (const role of TRACKS) {
    const text = docker(['logs', `${state.project}-leaderboard-${role}`]);
    logs[role] = {
      eventIdOccurrences: eventLogCount(state, role, eventId),
      subscriptionLines: text.split(/\r?\n/).filter(line => line.includes('tags=') && line.includes('group=')).slice(-3)
    };
  }
  const versionedSubscription = logs.current.subscriptionLines.some(line =>
    line.includes('RECORD_STATUS_CHANGED || RECORD_VISIBILITY_CHANGED || CLUB_CONTRIBUTION_CHANGED'))
    && logs.rollback.subscriptionLines.some(line =>
      line.includes('RECORD_STATUS_CHANGED || RECORD_VISIBILITY_CHANGED || CLUB_CONTRIBUTION_CHANGED'));
  const legacySubscriptionAbsent = ![logs.current, logs.rollback].some(logsRole =>
    logsRole.subscriptionLines.some(line => line.includes('VERIFIED || REJECTED')));
  const verdict = { at: new Date().toISOString(), eventId, event, sends, logs, before, after,
    boardUnchanged: JSON.stringify(boardAfter) === JSON.stringify(boardBefore),
    unchanged: after.row?.status === before.row?.status
      && Number(after.row?.distance) === Number(before.row?.distance)
      && after.row?.settledAt === before.row?.settledAt && after.redisScore === before.redisScore
      && JSON.stringify(boardAfter) === JSON.stringify(boardBefore) };
  writeJson(path.join(EVIDENCE, 'events', 'legacy-format-rejection.json'), verdict);
  acceptCheck(versionedSubscription && legacySubscriptionAbsent, 'event:old-format:not-subscribed-by-both',
    'both projection replicas must subscribe only to versioned tags, not legacy VERIFIED/REJECTED', logs);
  acceptCheck(logs.current.eventIdOccurrences === 0 && logs.rollback.eventIdOccurrences === 0,
    'event:old-format:never-processed-by-eventId',
    'an unsubscribed legacy rejection eventId appeared in a leaderboard consumer log', logs);
  acceptCheck(verdict.unchanged, 'event:old-format:no-effect-on-state-score-settledAt',
    'legacy-format rejection changed contribution status/distance, score, settled_at or personal board', verdict);
  return verdict;
}

// ---------- mixed-version writer attribution and durable-retry acceptance ----------
function instanceLogText(state, track) {
  return docker(['logs', `${state.project}-leaderboard-${track}`], {
    maxBuffer: 256 * 1024 * 1024
  });
}
function countText(text, needle) { return text.split(needle).length - 1; }
function tailMatching(text, needle, max = 30) {
  return text.split(/\r?\n/).filter(line => line.includes(needle)).slice(-max);
}
function retryRowsFor(state, recordId) {
  return queryRowsJson(state, `SELECT JSON_OBJECT('recordId', record_id, 'recordVersion', record_version,
    'attempts', attempts, 'lastError', last_error,
    'nextAttemptAt', DATE_FORMAT(next_attempt_at, '%Y-%m-%d %H:%i:%s.%f')) AS x
    FROM leaderboard_db.leaderboard_projection_retry WHERE record_id=${Number(recordId)};`);
}
function retryRowTotal(state) {
  return Number(scalar(state, `SELECT COUNT(*) FROM leaderboard_db.leaderboard_projection_retry;`));
}
function sourceStateRow(state, recordId) {
  return queryRowJson(state, `SELECT JSON_OBJECT('id', id, 'userId', user_id, 'status', status,
    'visibility', visibility, 'version', version, 'distance', distance,
    'verifiedDistanceKm', verified_distance_km) AS x
    FROM record_db.sport_record WHERE id=${Number(recordId)};`);
}
function projectionStateRow(state, recordId) {
  return queryRowJson(state, `SELECT JSON_OBJECT('id', id, 'userId', user_id, 'status', status,
    'visibility', visibility, 'version', version, 'distance', distance,
    'verifiedDistanceKm', verified_distance_km) AS x
    FROM leaderboard_db.sport_record WHERE id=${Number(recordId)};`);
}
function contributionRow(state, recordId) {
  return queryRowJson(state, `SELECT JSON_OBJECT('recordId', record_id, 'userId', user_id,
    'status', status, 'distance', distance, 'settledAt', DATE_FORMAT(settled_at, '%Y-%m-%d %H:%i:%s')) AS x
    FROM leaderboard_db.leaderboard_contribution WHERE record_id=${Number(recordId)};`);
}
function retryTargetSnapshot(state, recordId, userKey) {
  const user = state.users[userKey];
  const activeSum = Number(scalar(state, `SELECT COALESCE(SUM(distance),0)
    FROM leaderboard_db.leaderboard_contribution WHERE user_id=${Number(user.id)} AND status=0;`));
  const redisScore = Number(redisCli(state, 'ZSCORE', 'leaderboard:overall', String(user.id)) || 0);
  return {
    at: new Date().toISOString(), recordId: Number(recordId), userId: Number(user.id),
    source: sourceStateRow(state, recordId), projection: projectionStateRow(state, recordId),
    contribution: contributionRow(state, recordId), activeSum, redisScore,
    retryRows: retryRowsFor(state, recordId), retryTableTotal: retryRowTotal(state)
  };
}
function holdAssessmentLock(state, recordId, ttlMs = 600_000) {
  const key = `lock:rollback:${Number(recordId)}`;
  redisCli(state, 'HSET', key, 'acceptance-controlled-lock', '1');
  redisCli(state, 'PEXPIRE', key, String(ttlMs));
  assert.equal(Number(redisCli(state, 'EXISTS', key)), 1, `failed to hold ${key}`);
  const pttl = Number(redisCli(state, 'PTTL', key));
  assert.ok(pttl > 60_000, `controlled lock TTL too short: ${pttl}`);
  return { key, ttlMs, pttlAtHold: pttl };
}
function releaseAssessmentLock(state, key) {
  redisCli(state, 'DEL', key);
  assert.equal(Number(redisCli(state, 'EXISTS', key)), 0, `failed to release ${key}`);
}
function dlqText(state) {
  try {
    return docker(['exec', `${state.project}-rocketmq-broker`, 'sh', 'mqadmin', 'printMsg',
      '-n', 'rocketmq-namesrv:9876',
      '-t', `%DLQ%${state.project}-leaderboard-record-status-group`],
      { stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 128 * 1024 * 1024 });
  } catch (error) {
    return String(error?.stdout ?? error?.stderr ?? error?.message ?? error);
  }
}
function leaderboardRuntimeFlags(state, track) {
  const raw = docker(['inspect', '-f', '{{json .Config.Env}}',
    `${state.project}-leaderboard-${track}`]).trim();
  const env = JSON.parse(raw);
  const map = Object.fromEntries(env.map(entry => {
    const i = entry.indexOf('='); return [entry.slice(0, i), entry.slice(i + 1)];
  }));
  const container = trackContainers(state).find(row => row.track === track);
  return {
    mqConsumerEnabled: map.LEADERBOARD_MQ_CONSUMER_ENABLED === 'true',
    schedulerEnabled: map.LEADERBOARD_SCHEDULER_ENABLED === 'true',
    projectionEnabled: map.LEADERBOARD_PROJECTION_ENABLED,
    schema: map.LEADERBOARD_MYSQL_SCHEMA,
    datasourceUrl: map.SPRING_DATASOURCE_URL,
    consumerGroup: map.ROCKETMQ_LEADERBOARD_CONSUMER_GROUP,
    l1Enabled: map.LEADERBOARD_CACHE_L1_ENABLED,
    imageId: container?.imageId, startedAt: container?.startedAt
  };
}
async function waitLeaderboardRuntime(state, track, expected = {}) {
  await waitHealthy(state, `leaderboard-${track}`, 600_000);
  await until(`${track} registered in Nacos under leaderboard-${track}`, async () => {
    const hosts = await nacosHosts(`leaderboard-${track}`);
    const ip = containerIp(state, `leaderboard-${track}`);
    return hosts.some(host => host.ip === ip && Number(host.port) === 8084 && host.healthy !== false);
  }, 120_000, 1000);
  await until(`${track} actuator readiness UP`, async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${directPort(track)}/actuator/health/readiness`, {
        signal: AbortSignal.timeout(10_000)
      });
      if (response.status !== 200) return false;
      return (await response.json()).status === 'UP';
    } catch { return false; }
  }, 180_000, 1500);
  const flags = leaderboardRuntimeFlags(state, track);
  if (expected.mqConsumerEnabled !== undefined) {
    assert.equal(flags.mqConsumerEnabled, expected.mqConsumerEnabled,
      `${track} mqConsumerEnabled=${flags.mqConsumerEnabled}, expected ${expected.mqConsumerEnabled}`);
  }
  if (expected.schedulerEnabled !== undefined) {
    assert.equal(flags.schedulerEnabled, expected.schedulerEnabled,
      `${track} schedulerEnabled=${flags.schedulerEnabled}, expected ${expected.schedulerEnabled}`);
  }
  return flags;
}
async function waitRuntimeFlags(state, track, expected) {
  const flags = await waitLeaderboardRuntime(state, track, expected);
  writeJson(path.join(EVIDENCE, 'writers', `${track}-runtime-${Date.now()}.json`),
    { at: new Date().toISOString(), track, flags });
  return flags;
}
async function probeSoleConsumer(state, expectedTrack, label) {
  const other = expectedTrack === 'current' ? 'rollback' : 'current';
  const recordId = state.records.e.recordId;
  const source = queryRowJson(state, `SELECT JSON_OBJECT('version', version, 'status', status,
    'userId', user_id) AS x FROM record_db.sport_record WHERE id=${Number(recordId)};`);
  const events = [];
  for (let qid = 0; qid < 4; qid += 1) {
    const eventId = `accept-sole-${expectedTrack}-${qid}-${randomUUID()}`;
    const event = { eventId, recordId, userId: source.userId, recordVersion: source.version,
      status: source.status, occurredAt: new Date().toISOString().slice(0, 19) };
    const raw = await sendProjectionEvent(state, 'RECORD_STATUS_CHANGED', event, qid);
    events.push({ qid, eventId, event, raw });
  }
  await until(`${expectedTrack} consumed probe events from all four queues`, async () => {
    const text = instanceLogText(state, expectedTrack);
    return events.every(row => text.includes(row.eventId));
  }, 120_000, 700);
  await sleep(1200);
  const expectedLog = instanceLogText(state, expectedTrack);
  const otherLog = instanceLogText(state, other);
  const verdict = {
    at: new Date().toISOString(), label, expectedTrack, other,
    events,
    expectedTrackEventIds: events.filter(row => expectedLog.includes(row.eventId)).map(row => row.eventId),
    otherTrackEventIds: events.filter(row => otherLog.includes(row.eventId)).map(row => row.eventId),
    expectedTrackContainer: trackContainers(state).find(row => row.track === expectedTrack),
    otherTrackContainer: trackContainers(state).find(row => row.track === other)
  };
  writeJson(path.join(EVIDENCE, 'writers', `${label}-sole-consumer.json`), verdict);
  acceptCheck(events.every(row => expectedLog.includes(row.eventId)),
    `takeover:${label}:sole-consumer-${expectedTrack}`,
    `${expectedTrack} did not consume every probe queue while ${other} consumer was disabled`, verdict);
  acceptCheck(events.every(row => !otherLog.includes(row.eventId)),
    `takeover:${label}:disabled-consumer-silent`,
    `${other} logged probes although its MQ consumer should be disabled`, verdict);
  return verdict;
}
async function acceptWriterEvidence(state) {
  await ensureTokens(state);
  state.users.w = await ensureUser(state, 'w', 'Rollback writer W');
  const probes = [];
  for (let i = 0; i < 8; i += 1) {
    const elapsed = 200 + i * 10;
    const record = await submitSegmentRecord(state, state.users.w, elapsed, elapsed + 10);
    await waitContributionActive(state, record.recordId);
    await waitEffortCount(state, record.recordId, 2, 1);
    probes.push({ ...record, elapsed });
    state.records.writer = probes;
    saveState(state);
  }
  await waitUserScoreSynced(state, state.users.w.id);
  await waitSharedConverged(state, 'rollback-writer-probes');
  let attribution = null;
  await until('both replicas credited writer probes while the gateway read pointer stayed on N', async () => {
    const texts = { current: instanceLogText(state, 'current'),
      rollback: instanceLogText(state, 'rollback') };
    const credited = {};
    for (const track of TRACKS) {
      credited[track] = probes.filter(row =>
        texts[track].includes(`入榜成功：recordId=${row.recordId},`)).map(row => row.recordId);
    }
    if (credited.current.length === 0 || credited.rollback.length === 0) return false;
    attribution = {};
    for (const track of TRACKS) {
      const text = texts[track];
      attribution[track] = {
        creditedRecordIds: credited[track],
        creditedLines: tailMatching(text, '入榜成功：', 40)
          .filter(line => probes.some(row => line.includes(`入榜成功：recordId=${row.recordId},`))),
        eventHandledRecordIds: probes.filter(row =>
          text.includes(`recordId=${row.recordId}, recordVersion=`)).map(row => row.recordId),
        settlementLogCount: countText(text, '榜单结算完成'),
        sourceReconcileLogCount: countText(text, '权威源投影对账完成'),
        retryWorkerLogCount: countText(text, '投影重试任务处理完成')
      };
    }
    return true;
  }, 120_000, 2000);
  const route = await acceptRouteProof(state, 'read-rollback-writers', 'rollback');
  const flags = {};
  for (const track of TRACKS) flags[track] = leaderboardRuntimeFlags(state, track);
  const evidence = {
    at: new Date().toISOString(), label: 'read-rollback-writers', pointer: state.pointer,
    gatewayRoute: route, records: probes, attribution, flags,
    retryRowTotal: retryRowTotal(state),
    note: 'Only the Nacos leaderboard-service read pointer is on N; both N+1 (current) and N (rollback) still consume MQ and run schedulers, and both credited records into the shared ledger/Redis.'
  };
  writeJson(path.join(EVIDENCE, 'writers', 'read-rollback.json'), evidence);
  acceptCheck(attribution.current.creditedRecordIds.length > 0,
    'writers:read-rollback:current-still-credits',
    'leaderboard-current (N+1) did not credit any writer probe while gateway was routed to N', evidence);
  acceptCheck(attribution.rollback.creditedRecordIds.length > 0,
    'writers:read-rollback:rollback-credits',
    'leaderboard-rollback (N) did not credit any writer probe', evidence);
  acceptCheck(flags.current.mqConsumerEnabled && flags.current.schedulerEnabled
      && flags.rollback.mqConsumerEnabled && flags.rollback.schedulerEnabled,
    'writers:read-rollback:both-consumers-and-schedulers-enabled',
    'both replicas must keep MQ consumer and scheduler enabled during a read-entry-only rollback', flags);
  acceptCheck(flags.current.projectionEnabled === 'true' && flags.rollback.projectionEnabled === 'true'
      && flags.current.schema === 'leaderboard_db' && flags.rollback.schema === 'leaderboard_db'
      && flags.current.consumerGroup === flags.rollback.consumerGroup
      && flags.current.l1Enabled === 'false' && flags.rollback.l1Enabled === 'false',
    'writers:read-rollback:shared-db-redis-consumer-group',
    'both replicas must share leaderboard_db, Redis, the consumer group and keep L1 disabled', flags);
  state.writerEvidence = { records: probes, attribution };
  return evidence;
}
function expectedTakeoverV2(state) {
  // The segment board keeps one best effort per user and ranks by the elapsed
  // seconds stored on the accepted effort (not the requested sample duration).
  const efforts = queryRowsJson(state, `SELECT JSON_OBJECT('recordId', record_id, 'userId', user_id,
      'elapsedSeconds', elapsed_seconds) AS x
    FROM leaderboard_db.leaderboard_segment_effort
    WHERE segment_id=${SEGMENT_ID} AND segment_version=2;`);
  const bestByUser = new Map();
  for (const effort of efforts) {
    const current = bestByUser.get(String(effort.userId));
    if (!current || Number(effort.elapsedSeconds) < Number(current.elapsedSeconds)
      || (Number(effort.elapsedSeconds) === Number(current.elapsedSeconds)
        && Number(effort.recordId) < Number(current.recordId))) {
      bestByUser.set(String(effort.userId), effort);
    }
  }
  return [...bestByUser.values()]
    .sort((a, b) => Number(a.elapsedSeconds) - Number(b.elapsedSeconds)
      || Number(a.recordId) - Number(b.recordId))
    .map(effort => Number(effort.recordId));
}
async function acceptCompensationInvoke(state, target, userKey, label) {
  await ensureTokens(state);
  const recordId = Number(target.recordId);
  const before = retryTargetSnapshot(state, recordId, userKey);
  acceptCheck(before.source?.status === 2 && before.source?.visibility === 0
      && before.projection?.status === 2 && before.projection?.visibility === 0
      && before.contribution?.status === 0 && before.retryRows.length === 0,
    `compensation:${label}:public-active-before`,
    `${label}: target is not a public ACTIVE record before contention`, before);
  const lock = holdAssessmentLock(state, recordId);
  const workerBefore = {
    current: countText(instanceLogText(state, 'current'), '投影重试任务处理完成：recovered=1'),
    rollback: countText(instanceLogText(state, 'rollback'), '投影重试任务处理完成：recovered=1')
  };
  let released = false;
  try {
    await callOk(`/record/api/records/${recordId}/visibility?visibility=2`,
      { token: state.users[userKey].token, method: 'PATCH' });
    await until(`${label}: source record becomes private with an advanced version`, async () => {
      const source = sourceStateRow(state, recordId);
      return source?.status === 2 && source.visibility === 2
        && source.version > before.source.version;
    }, 30_000, 300);
    await until(`${label}: visibility event exhausts MQ retries into DLQ while the lock is held`,
      async () => dlqText(state).includes(`"recordId":${recordId}`), 240_000, 700);
    await until(`${label}: N+1 persisted a durable projection-retry row on lock timeout`, async () => {
      const rows = retryRowsFor(state, recordId);
      return rows.length === 1 && Number(rows[0].attempts) >= 1
        && String(rows[0].lastError ?? '').includes('获取记录投影锁超时');
    }, 30_000, 500);
    const exhausted = retryTargetSnapshot(state, recordId, userKey);
    await sleep(3000);
    const stillPending = retryTargetSnapshot(state, recordId, userKey);
    const whileHeldText = instanceLogText(state, 'current');
    const dlqRaw = dlqText(state);
    const heldEvidence = {
      at: new Date().toISOString(), label, recordId, userId: Number(state.users[userKey].id),
      lock, before, exhausted, stillPending,
      retryWorkerLogWhileHeld: tailMatching(whileHeldText, '投影重试任务处理完成', 20),
      lockTimeoutLogWhileHeld: tailMatching(whileHeldText, '记录投影锁超时', 20),
      dlqContainsTarget: dlqRaw.includes(`"recordId":${recordId}`),
      dlqExcerpt: dlqRaw.split(/\r?\n/).filter(line => line.includes(`"recordId":${recordId}`)).slice(-4)
    };
    writeJson(path.join(EVIDENCE, 'compensation', `${label}-lock-held.json`), heldEvidence);
    mkdirSync(path.join(EVIDENCE, 'raw'), { recursive: true });
    writeFileSync(path.join(EVIDENCE, 'raw', `dlq-${label}.txt`), dlqRaw + '\n');
    acceptCheck(exhausted.source?.visibility === 2 && exhausted.projection?.visibility === 0
        && exhausted.contribution?.status === 0 && exhausted.retryRows.length === 1
        && Math.abs(exhausted.activeSum - exhausted.redisScore) < 1e-6,
      `compensation:${label}:stale-while-lock-held`,
      `${label}: expected stale public projection + ACTIVE contribution + one durable retry row while lock is held`,
      exhausted);
    acceptCheck(Number(stillPending.retryRows[0]?.attempts) >= Number(exhausted.retryRows[0]?.attempts)
        && stillPending.projection?.visibility === 0 && stillPending.retryRows.length === 1,
      `compensation:${label}:retry-row-durable-while-held`,
      `${label}: durable retry row did not survive further lock-timeout cycles`, stillPending);
    const releaseAt = Date.now();
    releaseAssessmentLock(state, lock.key);
    released = true;
    const deadlineMs = Number(process.env.LB_ROLL_RETRY_DEADLINE_MS || 30_000);
    await until(`${label}: N+1 retry worker recovered the stale projection after lock release`,
      async () => {
        const snapshot = retryTargetSnapshot(state, recordId, userKey);
        return snapshot.projection?.visibility === 2
          && Number(snapshot.projection.version) === Number(snapshot.source.version)
          && snapshot.contribution?.status === 1
          && snapshot.retryRows.length === 0
          && Math.abs(snapshot.activeSum - snapshot.redisScore) < 1e-6;
      }, deadlineMs, 250);
    const recoveryMs = Date.now() - releaseAt;
    const recovered = retryTargetSnapshot(state, recordId, userKey);
    const currentText = instanceLogText(state, 'current');
    const rollbackText = instanceLogText(state, 'rollback');
    const workerAfter = {
      current: countText(currentText, '投影重试任务处理完成：recovered=1'),
      rollback: countText(rollbackText, '投影重试任务处理完成：recovered=1')
    };
    const recoveredEvidence = {
      at: new Date().toISOString(), label, recordId, recoveryMs,
      assertedRecoveryDeadlineMs: deadlineMs, recovered,
      workerBefore, workerAfter,
      retryWorkerLogAfterRelease: tailMatching(currentText, '投影重试任务处理完成', 20),
      retryWorkerLogOnRollback: tailMatching(rollbackText, '投影重试任务处理完成', 10)
    };
    writeJson(path.join(EVIDENCE, 'compensation', `${label}-recovered.json`), recoveredEvidence);
    acceptCheck(recoveryMs <= deadlineMs, `compensation:${label}:recovered-within-deadline`,
      `${label}: retry recovery took ${recoveryMs}ms > ${deadlineMs}ms`, recoveredEvidence);
    acceptCheck(recovered.projection?.visibility === 2
        && Number(recovered.projection.version) === Number(recovered.source.version)
        && recovered.contribution?.status === 1 && recovered.retryRows.length === 0
        && Math.abs(recovered.activeSum - recovered.redisScore) < 1e-6,
      `compensation:${label}:retry-worker-recovered-state`,
      `${label}: retry worker did not converge snapshot/contribution/Redis`, recovered);
    acceptCheck(workerAfter.current > workerBefore.current,
      `compensation:${label}:retry-worker-called-on-current`,
      `${label}: leaderboard-current did not log a recovered=1 retry worker pass after lock release`,
      recoveredEvidence);
    acceptCheck(workerAfter.rollback === 0,
      `compensation:${label}:baseline-has-no-retry-worker`,
      `${label}: N unexpectedly logged the N+1 durable-retry worker`, recoveredEvidence);
    // Restore the target to public and confirm that the ordinary shared path converges again.
    await callOk(`/record/api/records/${recordId}/visibility?visibility=0`,
      { token: state.users[userKey].token, method: 'PATCH' });
    await until(`${label}: restored target is public ACTIVE again`, async () => {
      const snapshot = retryTargetSnapshot(state, recordId, userKey);
      return snapshot.source?.visibility === 0 && snapshot.projection?.visibility === 0
        && Number(snapshot.projection.version) === Number(snapshot.source.version)
        && snapshot.contribution?.status === 0 && snapshot.retryRows.length === 0
        && Math.abs(snapshot.activeSum - snapshot.redisScore) < 1e-6;
    }, 120_000, 500);
    await waitEffortCount(state, recordId, 2, 1);
    await waitSharedConverged(state, `${label}-restored`);
    const restored = retryTargetSnapshot(state, recordId, userKey);
    writeJson(path.join(EVIDENCE, 'compensation', `${label}-restored.json`), restored);
    return { held: heldEvidence, recovered: recoveredEvidence, restored };
  } finally {
    if (!released) {
      try { releaseAssessmentLock(state, lock.key); } catch { /* cleanup only */ }
    }
  }
}

async function commandAcceptDown() {
  if (existsSync(COMPOSE_FILE)) {
    dockerInherit(['compose', '-p', PROJECT, '-f', COMPOSE_FILE, 'down', '-v', '--remove-orphans']);
  }
  rmSync(STATE_FILE, { force: true });
  log(`Stopped and removed only project ${PROJECT}. Acceptance evidence was kept.`);
}

async function commandAcceptRun() {
  const startedAt = new Date().toISOString();
  let state;
  let fatal = null;
  try {
    const preflight = await buildAcceptPreflight(EVIDENCE);
    globalThis.__acceptPinned = preflight.pinned.services;
    preplanRoleImageIds = { current: preflight.current.imageId, rollback: preflight.rollback.imageId };
    acceptCheck(preflight.runnable, 'preflight:runnable',
      `candidate plan is not runnable: ${preflight.strictBlockedReasons.join('; ')}`);
    acceptCheck(preflight.mode === 'local-dual-candidate' || preflight.mode === 'same-image-regression',
      'preflight:explicit-mode', `unexpected acceptance mode ${preflight.mode}`);
    if (!preflight.runnable) throw new Error('preflight blocked; no containers started');
    const envMap = prepareEnv();
    const roleImages = { current: preflight.current, rollback: preflight.rollback };
    const { lbUser, lbPassword } = prepareCompose(envMap, {
      roleImages, pinnedImages: preflight.pinned.services, settleIntervalMs: 12000
    });
    state = {
      project: PROJECT, createdAt: new Date().toISOString(), ports: PORTS,
      image: roleImages.current, images: roleImages, pinnedAppImages: preflight.pinned.services,
      lbUser, lbPassword, pointer: null, users: {}, phases: {}, segment: null, records: {}, clubs: {},
      tokens: { governance: envMap.GOVERNANCE_TOKEN, internal: envMap.INTERNAL_API_TOKEN,
        jwt: envMap.JWT_SECRET, appAuthJwt: envMap.APP_AUTH_JWT_SECRET,
        mysqlRoot: envMap.MYSQL_ROOT_PASSWORD }
    };
    saveState(state);
    writeJson(path.join(EVIDENCE, 'run-manifest.json'), {
      ...preflight, startedAt, resolvedRoleImageIds: preplanRoleImageIds,
      composeProject: PROJECT, ports: PORTS
    });
    writeJson(path.join(EVIDENCE, 'stack.json'), {
      project: PROJECT, ports: PORTS, roleImages, pinnedAppImages: preflight.pinned.services,
      consumerGroup: `${PROJECT}-leaderboard-record-status-group`, db: 'leaderboard_db',
      redis: `${PROJECT}-redis`, sharedState: true, projection: true, l1Enabled: false
    });

    const up = await acceptPhase('up-isolated-stack', async () => {
      log(`Starting isolated project ${PROJECT} with role-pinned immutable images ...`);
      await composeUp(state, ['mysql', 'redis', 'nacos', 'rocketmq-namesrv', 'rocketmq-broker', 'postgis']);
      await until('MySQL schemas and leaderboard tables initialized', async () =>
        Number(scalar(state, `SELECT COUNT(*) FROM information_schema.tables
          WHERE table_schema='leaderboard_db' AND table_name IN
          ('sport_record','leaderboard_contribution','leaderboard_daily_summary',
           'club_distance_contribution','leaderboard_segment_job','leaderboard_segment_effort');`)) === 6,
      180_000, 1000);
      createProjUser(state);
      runMigrations(state);
      importRoadNetwork(state);
      await composeUp(state, ['gateway-service', 'user-service', 'record-service', 'verify-service',
        'mapmatch-service', 'leaderboard-current', 'leaderboard-rollback']);
      const [currentReady, rollbackReady] = await Promise.all([
        waitReadyBasics(state, 'current'), waitReadyBasics(state, 'rollback')
      ]);
      for (const entry of trackContainers(state)) {
        acceptCheck(entry.imageId === preplanRoleImageIds[entry.track], `up:${entry.track}:runtime-image-id`,
          `${entry.track} runtime image ${entry.imageId} != planned ${preplanRoleImageIds[entry.track]}`, entry);
        acceptCheck(entry.image === preplanRoleImageIds[entry.track], `up:${entry.track}:config-image-pinned-id`,
          `${entry.track} Config.Image ${entry.image} is not the exact immutable ID`, entry);
      }
      for (const svc of APP_SERVICES) {
        const raw = docker(['inspect', '-f', '{{.Image}}', `${PROJECT}-${svc}`]).trim();
        acceptCheck(raw === preflight.pinned.services[svc].imageId, `up:${svc}:pinned-manifest-image`,
          `${svc} runtime image ${raw} != candidate manifest ${preflight.pinned.services[svc].imageId}`);
      }
      await nacosPointer(state, 'rollback');
      state.upDone = true; saveState(state);
      writeJson(path.join(EVIDENCE, 'readiness.json'), { currentReady, rollbackReady });
      return { currentReady, rollbackReady };
    });
    if (!up.ok) throw up.error;

    const baseline = await acceptPhase('fixtures-baseline-privacy-delete', async () => {
      state.users.viewer = await ensureUser(state, 'viewer', 'Acceptance viewer');
      state.users.a = await ensureUser(state, 'a', 'Acceptance A');
      state.users.b = await ensureUser(state, 'b', 'Acceptance B');
      state.users.c = await ensureUser(state, 'c', 'Acceptance C');
      state.users.d = await ensureUser(state, 'd', 'Acceptance D');
      state.users.e = await ensureUser(state, 'e', 'Acceptance E');
      state.users.h = await ensureUser(state, 'h', 'Post Rollback H');
      await createAcceptClub(state, 'alpha', state.users.a, [state.users.b, state.users.e], 'Acceptance Alpha');
      await createAcceptClub(state, 'beta', state.users.c, [state.users.d], 'Acceptance Beta');
      ensureSegmentFixture(state);
      const a = await submitSegmentRecord(state, state.users.a, 180);
      const b = await submitSegmentRecord(state, state.users.b, 220);
      const c = await submitSegmentRecord(state, state.users.c, 260);
      for (const rec of [a, b, c]) {
        await waitContributionActive(state, rec.recordId);
        await waitEffortCount(state, rec.recordId, 1, 1);
        await waitUserScoreSynced(state, rec.userId);
      }
      await waitSharedConverged(state, 'v1-baseline');
      const v1 = [a.recordId, b.recordId, c.recordId];
      const v1Board = await gatewaySegmentBoard(state, '', board =>
        JSON.stringify(idsOf(board)) === JSON.stringify(v1), 'v1 baseline board is [A,B,C]');
      for (const row of v1Board) acceptCheck(Number(row.segmentVersion) === 1, `baseline:v1:row-${row.recordId}`,
        'v1 baseline board contains a non-v1 row', row);

      psql(state, `UPDATE segment SET distance_m = distance_m + 0.01 WHERE id=${SEGMENT_ID};`);
      const bumped = Number(psql(state, `SELECT version FROM segment WHERE id=${SEGMENT_ID};`));
      assert.equal(bumped, 2, 'segment fixture did not bump to version 2');
      psql(state, `ALTER TABLE segment DISABLE TRIGGER segment_revision;
        UPDATE segment SET active_from = clock_timestamp() - INTERVAL '4 minutes' WHERE id=${SEGMENT_ID};
        ALTER TABLE segment ENABLE TRIGGER segment_revision;
        UPDATE segment_history SET active_from = '-infinity',
          active_until = clock_timestamp() - INTERVAL '4 minutes'
          WHERE segment_id=${SEGMENT_ID} AND version=1;`);
      // Keep v2 uploads newer than the v2 active_from boundary. The ordinary helper
      // backdates by elapsed+120s, which would cross that boundary and be classified v1.
      const d = await submitSegmentRecord(state, state.users.d, 160, 170);
      const e = await submitSegmentRecord(state, state.users.e, 170, 180);
      for (const rec of [d, e]) {
        await waitContributionActive(state, rec.recordId);
        await waitEffortCount(state, rec.recordId, 2, 1);
        await waitUserScoreSynced(state, rec.userId);
      }
      state.records = { a, b, c, d, e };
      saveState(state);
      await waitSharedConverged(state, 'v2-baseline');
      const v2Board = await gatewaySegmentBoard(state, '', board =>
        JSON.stringify(idsOf(board)) === JSON.stringify([d.recordId, e.recordId]), 'v2 baseline board is [D,E]');
      for (const row of v2Board) acceptCheck(Number(row.segmentVersion) === 2, `baseline:v2:row-${row.recordId}`,
        'v2 baseline board contains a non-v2 row', row);
      const v1AfterBump = await gatewaySegmentBoard(state, '&version=1', board =>
        JSON.stringify(idsOf(board)) === JSON.stringify(v1), 'v1 historical board remains [A,B,C] after v2 bump');
      acceptCheck(v1AfterBump.length === 3, 'baseline:v1-history-preserved', 'v1 history changed on v2 bump');
      const lifecycle = [];
      const snapshot = async step => {
        await waitSharedConverged(state, `lifecycle-${step}`);
        const data = await captureAcceptState(state, `lifecycle-${step}`);
        return data.boards.gateway;
      };
      lifecycle.push({ step: 'baseline', boards: await snapshot('00-baseline') });
      const vis = (record, value, user) => callOk(`/record/api/records/${record.recordId}/visibility?visibility=${value}`,
        { token: user.token, method: 'PATCH' });

      // v1 privacy withdrawal / restoration.
      await vis(a, 2, state.users.a);
      await waitContributionState(state, a.recordId, false);
      await waitEffortCount(state, a.recordId, 1, 0);
      const v1Private = await snapshot('01-v1-a-private');
      acceptCheck(JSON.stringify(boardRecordIds(v1Private.segmentV1)) === JSON.stringify([b.recordId, c.recordId]),
        'privacy:v1:withdraw-a', 'A private should withdraw its v1 effort and promote B', v1Private.segmentV1);
      await vis(a, 0, state.users.a);
      await waitContributionState(state, a.recordId, true);
      await waitEffortCount(state, a.recordId, 1, 1);
      const v1Restored = await snapshot('02-v1-a-restored');
      acceptCheck(JSON.stringify(boardRecordIds(v1Restored.segmentV1)) === JSON.stringify(v1),
        'privacy:v1:restore-a', 'A restored public should return as v1 leader', v1Restored.segmentV1);
      // Delete best v1 A -> B promoted, C second.
      await callOk(`/record/api/records/${a.recordId}`, { token: state.users.a.token, method: 'DELETE' });
      await waitContributionState(state, a.recordId, false);
      await waitEffortCount(state, a.recordId, 1, 0);
      const v1Deleted = await snapshot('03-v1-delete-best');
      acceptCheck(JSON.stringify(boardRecordIds(v1Deleted.segmentV1)) === JSON.stringify([b.recordId, c.recordId]),
        'delete:v1:runner-up-promotion', 'deleting best A should promote B and keep C second', v1Deleted.segmentV1);
      const aProjection = queryRowJson(state, `SELECT JSON_OBJECT('id', id, 'status', status) AS x
        FROM leaderboard_db.sport_record WHERE id=${a.recordId};`);
      acceptCheck(!aProjection || aProjection.status === null, 'delete:v1:tombstone',
        'deleted A projection must be a tombstone (status NULL)', aProjection);
      // v2 privacy withdrawal / restoration and delete-best promotion.
      await vis(d, 2, state.users.d);
      await waitContributionState(state, d.recordId, false);
      await waitEffortCount(state, d.recordId, 2, 0);
      const v2Private = await snapshot('04-v2-d-private');
      acceptCheck(JSON.stringify(boardRecordIds(v2Private.segmentDefault)) === JSON.stringify([e.recordId]),
        'privacy:v2:withdraw-d', 'D private should leave only E on default/v2 board', v2Private.segmentDefault);
      await vis(d, 0, state.users.d);
      await waitContributionState(state, d.recordId, true);
      await waitEffortCount(state, d.recordId, 2, 1);
      const v2Restored = await snapshot('05-v2-d-restored');
      acceptCheck(JSON.stringify(boardRecordIds(v2Restored.segmentDefault)) === JSON.stringify([d.recordId, e.recordId]),
        'privacy:v2:restore-d', 'D restored public should return first on v2', v2Restored.segmentDefault);
      await callOk(`/record/api/records/${d.recordId}`, { token: state.users.d.token, method: 'DELETE' });
      await waitContributionState(state, d.recordId, false);
      await waitEffortCount(state, d.recordId, 2, 0);
      const v2Deleted = await snapshot('06-v2-delete-best');
      acceptCheck(JSON.stringify(boardRecordIds(v2Deleted.segmentDefault)) === JSON.stringify([e.recordId]),
        'delete:v2:runner-up-promotion', 'deleting best D should promote E on default/v2 board', v2Deleted.segmentDefault);

      state.lifecycle = lifecycle.map(row => ({ step: row.step, boards: row.boards }));
      state.baselineDone = true; saveState(state);
      writeJson(path.join(EVIDENCE, 'fixtures', 'lifecycle.json'), {
        records: state.records, clubs: state.clubs, segment: state.segment,
        steps: lifecycle.map(row => ({ step: row.step,
          personal: boardRecordIds(row.boards.personal), clubs: row.boards.clubs,
          segmentDefault: boardRecordIds(row.boards.segmentDefault),
          segmentV1: boardRecordIds(row.boards.segmentV1), segmentV2: boardRecordIds(row.boards.segmentV2) })),
        note: 'Lifecycle records are a shared projection fixture. A/D are deleted; B,C remain v1 and E remains v2.'
      });
      return { records: state.records, clubs: state.clubs };
    });
    if (!baseline.ok) throw baseline.error;

    const expectedBeforeNew = { v1: [state.records.b.recordId, state.records.c.recordId],
      v2: [state.records.e.recordId], personal: [state.users.b.id, state.users.c.id, state.users.e.id] };
    const preCutover = await acceptPhase('pre-cutover-boards', async () => {
      await waitSharedConverged(state, 'pre-cutover');
      const snapshot = await captureAcceptState(state, 'pre-cutover');
      checkAcceptBoards(state, snapshot, 'pre-cutover', expectedBeforeNew);
      const route = await acceptRouteProof(state, 'pre-cutover', 'rollback');
      const containers = captureAcceptContainers(state, 'pre-cutover');
      state.preCutoverContainers = containers; saveState(state);
      return { route, containers };
    });
    if (!preCutover.ok) throw preCutover.error;
    const containerBaseline = state.preCutoverContainers;

    const cutover = await acceptPhase('cutover-to-current', async () => {
      await nacosPointer(state, 'current');
      const route = await acceptRouteProof(state, 'post-cutover', 'current');
      await waitSharedConverged(state, 'post-cutover');
      const snapshot = await captureAcceptState(state, 'post-cutover');
      checkAcceptBoards(state, snapshot, 'post-cutover', expectedBeforeNew);
      const containers = captureAcceptContainers(state, 'post-cutover');
      checkContainerScope(state, containerBaseline, containers, 'post-cutover');
      writeJson(path.join(EVIDENCE, 'rollback-scope.json'), {
        note: 'Only Nacos leaderboard-service pointer changed. All application and infrastructure containers retain Image and StartedAt.',
        baselineAt: 'pre-cutover', cutover: { route, containers },
        spinNote: 'cutover is rollback(old)->current(new); rollback is current(new)->rollback(old)'
      });
      state.cutover = { route, containers }; saveState(state);
      return { route };
    });
    if (!cutover.ok) throw cutover.error;

    const events = await acceptPhase('events-duplicate-late-legacy', async () => {
      await waitSharedConverged(state, 'before-events');
      const dup = await duplicateVersionedEvent(state);
      const late = await lateVersionedRejection(state);
      const legacy = await oldFormatRejection(state);
      state.events = { dup, late, legacy }; saveState(state);
      return { dup: dup.eventId, late: late.selectedEventId, legacy: legacy.eventId };
    });
    if (!events.ok) throw events.error;

    const rollback = await acceptPhase('rollback-only-leaderboard', async () => {
      await nacosPointer(state, 'rollback');
      const route = await acceptRouteProof(state, 'post-rollback', 'rollback');
      await waitSharedConverged(state, 'post-rollback');
      const snapshot = await captureAcceptState(state, 'post-rollback');
      checkAcceptBoards(state, snapshot, 'post-rollback', expectedBeforeNew);
      const containers = captureAcceptContainers(state, 'post-rollback');
      checkContainerScope(state, containerBaseline, containers, 'post-rollback');
      const scope = parseJsonFile(path.join(EVIDENCE, 'rollback-scope.json'));
      scope.rollback = { route, containers };
      writeJson(path.join(EVIDENCE, 'rollback-scope.json'), scope);
      state.rollback = { route, containers }; state.rollbackDone = true; saveState(state);
      return { route };
    });
    if (!rollback.ok) throw rollback.error;

    const afterNew = await acceptPhase('post-rollback-new-record-and-privacy', async () => {
      const h = state.users.h;
      const beforeBoard = await callOk(gatewayBoardRoute(BOARD_ROUTES.personal), { token: state.users.viewer.token });
      const beforeScore = Number(beforeBoard.find(row => Number(row.userId) === Number(h.id))?.distance ?? 0);
      const rh = await submitSegmentRecord(state, h, 150, 160);
      state.records.h = rh; saveState(state);
      await waitContributionState(state, rh.recordId, true);
      await waitEffortCount(state, rh.recordId, 2, 1);
      await waitUserScoreSynced(state, h.id);
      await waitSharedConverged(state, 'post-rollback-new-record');
      const snapshot = await captureAcceptState(state, 'post-rollback-new-record');
      const expectedAfterNew = { v1: expectedBeforeNew.v1,
        v2: [rh.recordId, state.records.e.recordId],
        personal: [state.users.b.id, state.users.c.id, state.users.e.id, state.users.h.id],
        newH: true };
      checkAcceptBoards(state, snapshot, 'post-rollback-new-record', expectedAfterNew);
      const gw = snapshot.boards.gateway;
      const afterScore = Number(gw.personal.find(row => Number(row.userId) === Number(h.id))?.distance ?? 0);
      const detail = queryRowJson(state, `SELECT JSON_OBJECT('verifiedDistanceKm', verified_distance_km,
        'distance', distance, 'version', version, 'status', status) AS x
        FROM record_db.sport_record WHERE id=${rh.recordId};`);
      acceptCheck(Math.abs(afterScore - (beforeScore + Number(detail.verifiedDistanceKm ?? detail.distance))) < 1e-6,
        'post-rollback:new-personal-score-credit', 'new post-rollback record did not add exactly its verified distance', {
          beforeScore, afterScore, detail, recordId: rh.recordId });
      acceptCheck(JSON.stringify(boardRecordIds(gw.segmentDefault))[0] !== undefined
        && JSON.stringify(boardRecordIds(gw.segmentDefault)) === JSON.stringify(expectedAfterNew.v2),
        'post-rollback:new-record-v2-entry', 'new record H did not enter current v2 board as fastest', gw.segmentDefault);
      acceptCheck(JSON.stringify(boardRecordIds(gw.segmentV1)) === JSON.stringify(expectedBeforeNew.v1),
        'post-rollback:v1-history-not-overwritten', 'new v2 record changed v1 historical board',
        { v1: gw.segmentV1, expected: expectedBeforeNew.v1 });
      const route = await acceptRouteProof(state, 'post-rollback-new-record', 'rollback');
      const containers = captureAcceptContainers(state, 'post-rollback-new-record');
      checkContainerScope(state, containerBaseline, containers, 'post-rollback-new-record');
      // Exercise privacy once more on the post-rollback write path, on the new record H.
      await callOk(`/record/api/records/${rh.recordId}/visibility?visibility=2`,
        { token: h.token, method: 'PATCH' });
      await waitContributionState(state, rh.recordId, false);
      await waitEffortCount(state, rh.recordId, 2, 0);
      await waitSharedConverged(state, 'post-rollback-h-private');
      const privateBoard = await callOk(gatewayBoardRoute(BOARD_ROUTES.segmentDefault), { token: state.users.viewer.token });
      acceptCheck(JSON.stringify(boardRecordIds(privateBoard)) === JSON.stringify([state.records.e.recordId]),
        'post-rollback:privacy-withdraw-new-record', 'private H did not leave current v2 board', privateBoard);
      await callOk(`/record/api/records/${rh.recordId}/visibility?visibility=0`,
        { token: h.token, method: 'PATCH' });
      await waitContributionState(state, rh.recordId, true);
      await waitEffortCount(state, rh.recordId, 2, 1);
      await waitSharedConverged(state, 'post-rollback-h-restored');
      const restoredBoard = await callOk(gatewayBoardRoute(BOARD_ROUTES.segmentDefault), { token: state.users.viewer.token });
      acceptCheck(JSON.stringify(boardRecordIds(restoredBoard)) === JSON.stringify(expectedAfterNew.v2),
        'post-rollback:privacy-restore-new-record', 'restored H did not return to current v2 board as fastest', restoredBoard);
      const finalSnapshot = await captureAcceptState(state, 'final');
      checkAcceptBoards(state, finalSnapshot, 'final', expectedAfterNew);
      const ev = { at: new Date().toISOString(), record: rh, detail, beforeScore, afterScore,
        route, boardsAfterNew: gw, privateBoardIds: boardRecordIds(privateBoard),
        restoredBoardIds: boardRecordIds(restoredBoard),
        source: queryRowJson(state, `SELECT JSON_OBJECT('id', id, 'version', version, 'status', status,
          'visibility', visibility, 'verifiedDistanceKm', verified_distance_km) AS x
          FROM record_db.sport_record WHERE id=${rh.recordId};`),
        contribution: contributionStateFull(state, rh.recordId) };
      writeJson(path.join(EVIDENCE, 'post-rollback-new-record.json'), ev);
      return ev;
    });
    if (!afterNew.ok) throw afterNew.error;

    const writerRole = await acceptPhase('rollback-writer-role', async () => {
      return await acceptWriterEvidence(state);
    });
    if (!writerRole.ok) throw writerRole.error;

    const compensation = await acceptPhase('compensation-lock-timeout', async () => {
      await ensureTokens(state);
      // Find the real lock-timeout compensation path on N+1. N stays as the gateway read
      // target but its MQ consumer and scheduler are disabled, so only N+1 can recover.
      setLeaderboardEnv(state, 'rollback', {
        LEADERBOARD_MQ_CONSUMER_ENABLED: 'false', LEADERBOARD_SCHEDULER_ENABLED: 'false'
      });
      await composeUp(state, ['leaderboard-rollback'], { forceRecreate: true });
      const rollbackFlags = await waitRuntimeFlags(state, 'rollback',
        { mqConsumerEnabled: false, schedulerEnabled: false });
      await until('N read-only replica converged after its writers were switched off', async () =>
        compareProjection(state).length === 0 && missingActiveForPassed(state) === 0,
      180_000, 1000);
      await nacosPointer(state, 'rollback');
      const sole = await probeSoleConsumer(state, 'current', 'compensation-current-sole');
      state.users.t1 = await ensureUser(state, 't1', 'Retry target T1');
      const t1 = await submitSegmentRecord(state, state.users.t1, 400, 410);
      state.records.t1 = t1; saveState(state);
      await waitContributionActive(state, t1.recordId);
      await waitEffortCount(state, t1.recordId, 2, 1);
      await waitUserScoreSynced(state, state.users.t1.id);
      await waitSharedConverged(state, 'before-compensation');
      const currentFlags = leaderboardRuntimeFlags(state, 'current');
      acceptCheck(currentFlags.mqConsumerEnabled && currentFlags.schedulerEnabled,
        'compensation:current-full-writer-before-invoke',
        'leaderboard-current (N+1) must have both MQ consumer and scheduler enabled to exercise compensation',
        currentFlags);
      const result = await acceptCompensationInvoke(state, t1, 't1', 'target-t1');
      writeJson(path.join(EVIDENCE, 'compensation', 'phase-summary.json'), {
        at: new Date().toISOString(), rollbackFlags, currentFlags, sole, t1,
        recoveryMs: result.recovered.recoveryMs
      });
      return result;
    });
    if (!compensation.ok) throw compensation.error;

    const takeover = await acceptPhase('takeover-stop-new-writers', async () => {
      await ensureTokens(state);
      state.users.t2 = await ensureUser(state, 't2', 'Retry target T2');
      const t2 = await submitSegmentRecord(state, state.users.t2, 410, 420);
      state.records.t2 = t2; saveState(state);
      await waitContributionActive(state, t2.recordId);
      await waitEffortCount(state, t2.recordId, 2, 1);
      await waitUserScoreSynced(state, state.users.t2.id);
      await waitSharedConverged(state, 'before-takeover');
      const before = retryTargetSnapshot(state, t2.recordId, 't2');
      acceptCheck(before.source?.status === 2 && before.source?.visibility === 0
          && before.projection?.visibility === 0 && before.contribution?.status === 0,
        'takeover:pending-target-public-active-before',
        'takeover pending target is not public ACTIVE before contention', before);
      const lock = holdAssessmentLock(state, t2.recordId);
      let released = false;
      try {
        await callOk(`/record/api/records/${t2.recordId}/visibility?visibility=2`,
          { token: state.users.t2.token, method: 'PATCH' });
        await until('takeover target source becomes private with advanced version', async () => {
          const source = sourceStateRow(state, t2.recordId);
          return source?.visibility === 2 && source.version > before.source.version;
        }, 30_000, 300);
        await until('takeover target visibility event exhausted into DLQ while lock held',
          async () => dlqText(state).includes(`"recordId":${t2.recordId}`), 240_000, 700);
        await until('takeover target durable retry row exists before stopping N+1', async () => {
          const rows = retryRowsFor(state, t2.recordId);
          return rows.length === 1 && String(rows[0].lastError ?? '').includes('获取记录投影锁超时');
        }, 30_000, 500);
        const pending = retryTargetSnapshot(state, t2.recordId, 't2');
        acceptCheck(pending.retryRows.length === 1 && pending.projection?.visibility === 0
            && pending.contribution?.status === 0,
          'takeover:pending-retry-created-before-stop',
          'takeover target must be stale public with an ACTIVE contribution and one durable retry row',
          pending);
        writeJson(path.join(EVIDENCE, 'takeover', '10-pending-before-stop.json'), {
          at: new Date().toISOString(), pending,
          flags: { current: leaderboardRuntimeFlags(state, 'current'),
            rollback: leaderboardRuntimeFlags(state, 'rollback') }
        });
        // Now remove the N+1 MQ consumer and scheduler completely. It stays healthy as a
        // direct-read fallback; N gets its consumer and scheduler back and owns the gateway.
        setLeaderboardEnv(state, 'current', {
          LEADERBOARD_MQ_CONSUMER_ENABLED: 'false', LEADERBOARD_SCHEDULER_ENABLED: 'false'
        });
        await composeUp(state, ['leaderboard-current'], { forceRecreate: true });
        const currentStoppedFlags = await waitRuntimeFlags(state, 'current',
          { mqConsumerEnabled: false, schedulerEnabled: false });
        setLeaderboardEnv(state, 'rollback', {
          LEADERBOARD_MQ_CONSUMER_ENABLED: 'true', LEADERBOARD_SCHEDULER_ENABLED: 'true'
        });
        await composeUp(state, ['leaderboard-rollback'], { forceRecreate: true });
        const rollbackTakeoverFlags = await waitRuntimeFlags(state, 'rollback',
          { mqConsumerEnabled: true, schedulerEnabled: true });
        await nacosPointer(state, 'rollback');
        const sole = await probeSoleConsumer(state, 'rollback', 'takeover-N-sole');
        const beforeRelease = retryTargetSnapshot(state, t2.recordId, 't2');
        acceptCheck(beforeRelease.retryRows.length === 1
            && beforeRelease.projection?.visibility === 0
            && beforeRelease.contribution?.status === 0,
          'takeover:stale-state-before-lock-release',
          'target state must still be stale while the assessment lock is held', beforeRelease);
        writeJson(path.join(EVIDENCE, 'takeover', '20-N-sole-before-release.json'), {
          at: new Date().toISOString(), pointer: state.pointer, lock, beforeRelease,
          currentStoppedFlags, rollbackTakeoverFlags, sole
        });
        const attemptsBeforeRelease = Number(beforeRelease.retryRows[0].attempts);
        const nSettlementBefore = countText(instanceLogText(state, 'rollback'), '榜单结算完成');
        const releaseAt = Date.now();
        releaseAssessmentLock(state, lock.key); released = true;
        await until('N independently converged target state with its own scheduled writer', async () => {
          const snapshot = retryTargetSnapshot(state, t2.recordId, 't2');
          return snapshot.projection?.visibility === 2
            && Number(snapshot.projection.version) === Number(snapshot.source.version)
            && snapshot.contribution?.status === 1
            && Math.abs(snapshot.activeSum - snapshot.redisScore) < 1e-6;
        }, 60_000, 500);
        const nRecoveryMs = Date.now() - releaseAt;
        const nRecovered = retryTargetSnapshot(state, t2.recordId, 't2');
        await waitEffortCount(state, t2.recordId, 2, 0);
        await sleep(2500);
        const nText = instanceLogText(state, 'rollback');
        const aText = instanceLogText(state, 'current');
        const orphanRows = retryRowsFor(state, t2.recordId);
        const nSettlementAfter = countText(nText, '榜单结算完成');
        const takeoverEvidence = {
          at: new Date().toISOString(), target: t2, lock,
          currentStoppedFlags, rollbackTakeoverFlags, pointer: state.pointer,
          attemptsBeforeRelease, nRecoveryMs, nRecovered, orphanRows,
          nSettlementBefore, nSettlementAfter,
          nSettlementLines: tailMatching(nText, '榜单结算完成', 10),
          nRollbackLines: tailMatching(nText, '回滚成功', 10),
          nRetryWorkerLines: tailMatching(nText, '投影重试任务处理完成', 10),
          aRetryWorkerLines: tailMatching(aText, '投影重试任务处理完成', 10)
        };
        writeJson(path.join(EVIDENCE, 'takeover', '30-N-independent-takeover.json'), takeoverEvidence);
        acceptCheck(nRecovered.projection?.visibility === 2
            && Number(nRecovered.projection.version) === Number(nRecovered.source.version)
            && nRecovered.contribution?.status === 1
            && Math.abs(nRecovered.activeSum - nRecovered.redisScore) < 1e-6,
          'takeover:N-recovered-stale-state',
          'baseline N did not independently converge the stale projection after N+1 writers were stopped',
          takeoverEvidence);
        acceptCheck(orphanRows.length === 1
            && Number(orphanRows[0].attempts) === attemptsBeforeRelease,
          'takeover:N-did-not-drain-retry-row',
          'baseline N unexpectedly changed/removed the N+1 durable retry row', takeoverEvidence);
        acceptCheck(!nText.includes('投影重试任务处理完成'),
          'takeover:N-has-no-retry-worker',
          'baseline N logged the N+1 durable-retry worker', takeoverEvidence);
        acceptCheck(nSettlementAfter > nSettlementBefore,
          'takeover:N-scheduling-was-active',
          'baseline N did not run settlement work while N+1 writers were stopped', takeoverEvidence);
        state.users.t3 = await ensureUser(state, 't3', 'Takeover T3');
        const t3 = await submitSegmentRecord(state, state.users.t3, 420, 430);
        state.records.t3 = t3; saveState(state);
        await waitContributionActive(state, t3.recordId);
        await waitEffortCount(state, t3.recordId, 2, 1);
        await waitUserScoreSynced(state, state.users.t3.id);
        await sleep(1500);
        const nTextAfter = instanceLogText(state, 'rollback');
        const aTextAfter = instanceLogText(state, 'current');
        const normal = {
          at: new Date().toISOString(), record: t3,
          rollbackCredited: nTextAfter.includes(`入榜成功：recordId=${t3.recordId},`),
          currentSawEventId: aTextAfter.includes(`recordId=${t3.recordId},`),
          rollbackLines: tailMatching(nTextAfter, `入榜成功：recordId=${t3.recordId},`, 5)
        };
        writeJson(path.join(EVIDENCE, 'takeover', '35-N-normal-entry.json'), normal);
        acceptCheck(normal.rollbackCredited, 'takeover:N-normal-entry-credited',
          'baseline N did not credit a new record while N+1 consumer/scheduler were stopped', normal);
        acceptCheck(!normal.currentSawEventId, 'takeover:N+1-consumer-disabled',
          'leaderboard-current logged the new record although its MQ consumer should be disabled', normal);
        state.takeover = { target: t2, takeoverRecord: t3, lockKey: lock.key,
          nRecoveryMs, attemptsBeforeRelease, orphanRows };
        saveState(state);
        return takeoverEvidence;
      } finally {
        if (!released) {
          try { releaseAssessmentLock(state, lock.key); } catch { /* cleanup only */ }
        }
      }
    });
    if (!takeover.ok) throw takeover.error;

    const handoff = await acceptPhase('takeover-compensation-handoff', async () => {
      await ensureTokens(state);
      const t2 = state.records.t2;
      const orphanBefore = retryRowsFor(state, t2.recordId);
      acceptCheck(orphanBefore.length === 1,
        'handoff:orphan-retry-row-still-present-before-N+1-scheduler',
        'expected the N+1-only retry row to wait for the N+1 scheduler', orphanBefore);
      setLeaderboardEnv(state, 'current', {
        LEADERBOARD_MQ_CONSUMER_ENABLED: 'false', LEADERBOARD_SCHEDULER_ENABLED: 'true'
      });
      await composeUp(state, ['leaderboard-current'], { forceRecreate: true });
      const currentHandoffFlags = await waitRuntimeFlags(state, 'current',
        { mqConsumerEnabled: false, schedulerEnabled: true });
      const startedAt = Date.now();
      await until('N+1 scheduler retry worker drained the orphaned durable retry row', async () =>
        retryRowsFor(state, t2.recordId).length === 0, 60_000, 500);
      const drainMs = Date.now() - startedAt;
      const afterDrain = retryTargetSnapshot(state, t2.recordId, 't2');
      const aText = instanceLogText(state, 'current');
      const workerLines = tailMatching(aText, '投影重试任务处理完成', 20);
      acceptCheck(afterDrain.retryRows.length === 0 && afterDrain.retryTableTotal === 0
          && afterDrain.projection?.visibility === 2 && afterDrain.contribution?.status === 1,
        'handoff:N+1-scheduler-drained-retry-row',
        'N+1 scheduler did not drain the durable retry row or changed shared state unexpectedly',
        { afterDrain, workerLines });
      acceptCheck(aText.includes('投影重试任务处理完成：recovered=1'),
        'handoff:N+1-retry-worker-logged-recovered',
        'N+1 scheduler did not log recovered=1 while draining the orphaned retry row', workerLines);
      const t2Visibility = 0;
      await callOk(`/record/api/records/${t2.recordId}/visibility?visibility=${t2Visibility}`,
        { token: state.users.t2.token, method: 'PATCH' });
      await until('takeover target restored public ACTIVE after compensation handoff', async () => {
        const snapshot = retryTargetSnapshot(state, t2.recordId, 't2');
        return snapshot.source?.visibility === 0 && snapshot.projection?.visibility === 0
          && Number(snapshot.projection.version) === Number(snapshot.source.version)
          && snapshot.contribution?.status === 0 && snapshot.retryRows.length === 0
          && Math.abs(snapshot.activeSum - snapshot.redisScore) < 1e-6;
      }, 120_000, 500);
      await waitEffortCount(state, t2.recordId, 2, 1);
      await waitSharedConverged(state, 'after-takeover-restored');
      const restored = retryTargetSnapshot(state, t2.recordId, 't2');
      const evidence = {
        at: new Date().toISOString(), currentHandoffFlags, drainMs, afterDrain, restored,
        workerLines,
        orphanBeforeCount: orphanBefore.length,
        note: 'N has no durable-retry worker; its old full authoritative scan converged the stale state, but the N+1 retry row remained until the N+1 scheduler was re-enabled.'
      };
      writeJson(path.join(EVIDENCE, 'takeover', '40-compensation-handoff.json'), evidence);
      return evidence;
    });
    if (!handoff.ok) throw handoff.error;

    const finalTakeover = await acceptPhase('final-takeover-verify', async () => {
      await ensureTokens(state);
      const expectedV2 = expectedTakeoverV2(state);
      await waitSharedConverged(state, 'final-takeover');
      const snapshot = await captureAcceptState(state, 'final-takeover');
      const expectedPersonal = [state.users.b.id, state.users.c.id, state.users.e.id,
        state.users.h.id, state.users.w.id, state.users.t1.id, state.users.t2.id, state.users.t3.id];
      checkAcceptBoards(state, snapshot, 'final-takeover', {
        v1: expectedBeforeNew.v1, v2: expectedV2, personal: expectedPersonal, newH: true
      });
      const route = await acceptRouteProof(state, 'final-takeover', 'rollback');
      const flags = { current: leaderboardRuntimeFlags(state, 'current'),
        rollback: leaderboardRuntimeFlags(state, 'rollback') };
      acceptCheck(flags.rollback.mqConsumerEnabled && flags.rollback.schedulerEnabled,
        'final-takeover:N-is-reading-and-writing',
        'baseline N must own gateway reads as well as MQ and scheduler writes at final state', flags);
      acceptCheck(!flags.current.mqConsumerEnabled && flags.current.schedulerEnabled,
        'final-takeover:N+1-scheduler-only-retry-fallback',
        'N+1 should remain healthy as direct-read fallback and retry worker only', flags);
      const evidence = {
        at: new Date().toISOString(), pointer: state.pointer, flags, route,
        expectedV2, expectedPersonal,
        expectedV1: expectedBeforeNew.v1,
        retryRowTotal: retryRowTotal(state),
        records: state.records, takeover: state.takeover
      };
      writeJson(path.join(EVIDENCE, 'takeover', '50-final-takeover.json'), evidence);
      state.finalTakeover = evidence;
      state.takeoverDone = true; saveState(state);
      return evidence;
    });
    if (!finalTakeover.ok) throw finalTakeover.error;
  } catch (error) {
    fatal = error;
    if (!ACCEPT_FAILURES.some(item => item.message.includes(error.message))) {
      acceptFail('pipeline:stopped', error.message, error.stack?.split('\n').slice(0, 8));
    }
    log(`Acceptance stopped: ${error.message}`);
  } finally {
    if (process.env.LB_ROLL_ACCEPT_KEEP === '1') {
      log(`LB_ROLL_ACCEPT_KEEP=1: leaving ${PROJECT} running; run accept-down when finished.`);
    } else {
      try {
        if (state && existsSync(COMPOSE_FILE)) {
          dockerInherit(['compose', '-p', PROJECT, '-f', COMPOSE_FILE, 'down', '-v', '--remove-orphans']);
        }
        rmSync(STATE_FILE, { force: true });
      } catch (cleanupError) { log(`cleanup failed: ${cleanupError.message}`); }
    }
    writeAcceptResult(state, startedAt, fatal);
  }
  if (ACCEPT_FAILURES.length || fatal) process.exitCode = 1;
}

async function commandDown() {
  const state = loadState();
  if (existsSync(COMPOSE_FILE)) {
    dockerInherit(['compose', '-p', state.project, '-f', COMPOSE_FILE, 'down', '-v', '--remove-orphans']);
  }
  rmSync(STATE_FILE, { force: true });
  log(`Stopped and removed only project ${state.project}. Evidence files in ${EVIDENCE} were kept.`);
}

const command = process.argv[2] || 'help';
const commands = {
  plan: commandPlan, up: commandUp, baseline: commandBaseline, rollback: commandRollback,
  interrupt: commandInterrupt, duplicate: commandDuplicate, 'dual-write': commandDualWrite,
  backlog: commandBacklog, down: commandDown,
  'accept-plan': commandAcceptPlan, 'accept-run': commandAcceptRun, 'accept-down': commandAcceptDown
};
if (command === 'help' || !commands[command]) {
  console.log('Usage: node scripts/leaderboard/rollback-path.mjs <plan|up|baseline|rollback|interrupt|duplicate|dual-write|backlog|down|accept-plan|accept-run|accept-down>');
  process.exit(command === 'help' ? 0 : 1);
}
mkdirSync(EVIDENCE, { recursive: true });
try {
  await commands[command]();
} catch (error) {
  console.error('FAILED:', error?.stack ?? error);
  process.exit(1);
}
