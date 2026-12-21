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
import { createHmac, randomBytes, randomInt, randomUUID } from 'node:crypto';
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
  if (options.keepRelease) config.services['rocketmq-broker'].environment.JAVA_OPT_EXT = '-XX:-UseContainerSupport -Xms256m -Xmx512m -XX:MaxDirectMemorySize=256m';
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
  const response = await fetch(url, opts);
  let body;
  try { body = await response.json(); } catch { body = { code: -1, message: 'non-JSON' }; }
  return { http: response.status, body };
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
  const response = await fetch(`http://127.0.0.1:${directPort(track)}${route}`, {
    headers: {
      'X-Gateway-Governance-Token': governanceHeader(state),
      'X-User-Id': String(state.users?.viewer?.id ?? 1),
      'X-Role': 'ADMIN'
    },
    signal: AbortSignal.timeout(30_000)
  });
  const result = await response.json();
  assert.equal(result.code, 0, `GET ${route} on ${track}: code ${result.code} ${result.message}`);
  return result.data;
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
async function submitSegmentRecord(state, user, elapsedSeconds) {
  const startTs = Date.now() - (elapsedSeconds + 120) * 1000;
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
  backlog: commandBacklog, down: commandDown
};
if (command === 'help' || !commands[command]) {
  console.log('Usage: node scripts/leaderboard/rollback-path.mjs <plan|up|baseline|rollback|interrupt|duplicate|dual-write|backlog|down>');
  process.exit(command === 'help' ? 0 : 1);
}
mkdirSync(EVIDENCE, { recursive: true });
try {
  await commands[command]();
} catch (error) {
  console.error('FAILED:', error?.stack ?? error);
  process.exit(1);
}
