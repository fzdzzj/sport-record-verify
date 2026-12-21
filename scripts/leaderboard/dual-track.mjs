import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac, randomBytes, randomInt, randomUUID } from 'node:crypto';
import {
  copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync
} from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PROJECT = process.env.LB_DUAL_PROJECT || 'sports-lbdual';
const PORT_OFFSET = Number(process.env.LB_DUAL_PORT_OFFSET || 0);
assert.match(PROJECT, /^[a-z0-9][a-z0-9_-]*$/);
assert.ok(Number.isInteger(PORT_OFFSET) && PORT_OFFSET >= 0 && PORT_OFFSET <= 30000);
const RUNTIME = path.join(ROOT, '.trae', 'tmp',
  PROJECT === 'sports-lbdual' ? 'leaderboard-dual-track' : `leaderboard-dual-track-${PROJECT}`);
const EVIDENCE = process.env.LB_DUAL_EVIDENCE_DIR
  ? path.resolve(process.env.LB_DUAL_EVIDENCE_DIR)
  : path.join(ROOT, 'work', 'mailbox', 'verification', 'leaderboard-dual-track');
const TAG = process.env.LB_DUAL_TAG || 'dual';
const PORTS = {
  gateway: 31380 + PORT_OFFSET,
  compat: 31384 + PORT_OFFSET,
  proj: 31385 + PORT_OFFSET,
  nacos: 31848 + PORT_OFFSET,
  nacosGrpc: 32848 + PORT_OFFSET,
  mysql: 32306 + PORT_OFFSET,
  redisCompat: 32379 + PORT_OFFSET,
  redisProj: 32380 + PORT_OFFSET
};
const TRACKS = ['compat', 'proj'];
const STATE_FILE = path.join(RUNTIME, 'state.json');
const COMPOSE_FILE = path.join(RUNTIME, 'isolated.compose.json');
const ENV_FILE = path.join(RUNTIME, 'local.env');
const APP_SERVICES = ['gateway-service', 'user-service', 'record-service', 'verify-service', 'leaderboard-service'];
const UP_SERVICES = [
  'mysql', 'redis', 'redis-compat', 'redis-proj', 'nacos', 'rocketmq-namesrv', 'rocketmq-broker',
  'gateway-service', 'user-service', 'record-service', 'verify-service', 'leaderboard-compat'
];

function log(...parts) {
  console.log(...parts);
}

function docker(args, options = {}) {
  return execFileSync('docker', args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    cwd: ROOT,
    ...options
  });
}

function dockerInherit(args) {
  execFileSync('docker', args, { cwd: ROOT, stdio: 'inherit' });
}

function writeJson(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
}

function loadState() {
  assert.ok(existsSync(STATE_FILE), 'No dual-track state. Run `node scripts/leaderboard/dual-track.mjs up` first.');
  return JSON.parse(readFileSync(STATE_FILE, 'utf8'));
}

function saveState(state) {
  writeJson(STATE_FILE, state);
}

function todayShanghai() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
}

function dateDaysAgoShanghai(days) {
  return new Date(Date.now() - days * 86400_000).toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
}

function mysql(state, sql) {
  const container = `${state.project}-mysql`;
  return execFileSync('docker', [
    'exec', '-i', container, 'sh', '-c',
    'export MYSQL_PWD="$MYSQL_ROOT_PASSWORD"; exec mysql -uroot -BNr --default-character-set=utf8mb4'
  ], { input: sql, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
}

function scalar(state, sql) {
  return mysql(state, sql).trim();
}

function queryJson(state, sql) {
  const raw = mysql(state, sql).trim();
  return raw ? JSON.parse(raw) : [];
}

function redis(state, track, ...args) {
  const container = `${state.project}-redis-${track}`;
  return execFileSync('docker', ['exec', container, 'redis-cli', '--raw', ...args], {
    encoding: 'utf8', maxBuffer: 16 * 1024 * 1024
  }).replace(/\r/g, '').trim();
}

function zsetSnapshot(state, track, key) {
  const raw = redis(state, track, 'ZREVRANGE', key, '0', '-1', 'WITHSCORES');
  if (!raw) return {};
  const lines = raw.split('\n');
  const result = {};
  for (let i = 0; i + 1 < lines.length; i += 2) {
    result[lines[i]] = Number(lines[i + 1]);
  }
  return result;
}

function hashSnapshot(state, track, key) {
  const raw = redis(state, track, 'HGETALL', key);
  if (!raw) return {};
  const lines = raw.split('\n');
  const result = {};
  for (let i = 0; i + 1 < lines.length; i += 2) {
    result[lines[i]] = lines[i + 1];
  }
  return result;
}

function keys(state, track, pattern) {
  const raw = redis(state, track, 'KEYS', pattern);
  return raw ? raw.split('\n').filter(Boolean).sort() : [];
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
    } catch (error) {
      lastError = error;
    }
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
    for (const key of ['INTERNAL_API_TOKEN', 'GOVERNANCE_TOKEN', 'JWT_SECRET', 'APP_AUTH_JWT_SECRET']) {
      const line = `${key}=${randomBytes(36).toString('hex')}`;
      env = env.match(new RegExp(`^${key}=`, 'm'))
        ? env.replace(new RegExp(`^${key}=.*$`, 'm'), line)
        : env + '\n' + line + '\n';
    }
    writeFileSync(ENV_FILE, env);
  }
  return envMapFrom(ENV_FILE);
}

function prepareCompose(envMap) {
  const raw = docker([
    'compose', '--env-file', ENV_FILE, '-p', PROJECT,
    '-f', 'docker-compose.yml', '-f', 'docker-compose.services.yml',
    'config', '--format', 'json'
  ]);
  const config = JSON.parse(raw);
  const kept = ['gateway-service', 'user-service', 'record-service', 'verify-service',
    'leaderboard-service', 'mysql', 'redis', 'nacos', 'rocketmq-namesrv', 'rocketmq-broker'];
  for (const name of Object.keys(config.services)) {
    if (!kept.includes(name)) delete config.services[name];
  }
  const redisTemplate = JSON.parse(JSON.stringify(config.services.redis));
  const leaderboardTemplate = JSON.parse(JSON.stringify(config.services['leaderboard-service']));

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

  config.services['gateway-service'].ports = [
    { target: 8080, published: String(PORTS.gateway), host_ip: '127.0.0.1', protocol: 'tcp', mode: 'ingress' }
  ];
  config.services['gateway-service'].environment.SPRING_CLOUD_LOADBALANCER_CACHE_TTL = '2s';
  config.services.nacos.ports = [
    { target: 8848, published: String(PORTS.nacos), host_ip: '127.0.0.1', protocol: 'tcp', mode: 'ingress' },
    { target: 9848, published: String(PORTS.nacosGrpc), host_ip: '127.0.0.1', protocol: 'tcp', mode: 'ingress' }
  ];
  config.services.nacos.environment.JVM_XMS = '128m';
  config.services.nacos.environment.JVM_XMX = '256m';
  config.services.mysql.ports = [
    { target: 3306, published: String(PORTS.mysql), host_ip: '127.0.0.1', protocol: 'tcp', mode: 'ingress' }
  ];
  config.services.mysql.command = [
    ...(Array.isArray(config.services.mysql.command) ? config.services.mysql.command : []),
    '--innodb-buffer-pool-size=96M', '--performance-schema=OFF'
  ];
  config.services['rocketmq-namesrv'].environment.JAVA_OPT_EXT = '-Xms96m -Xmx192m';
  config.services['rocketmq-broker'].environment.JAVA_OPT_EXT =
    '-XX:-UseContainerSupport -Xms192m -Xmx384m -XX:MaxDirectMemorySize=192m';
  config.services.redis.ports = [];
  config.services['rocketmq-namesrv'].ports = [];
  config.services['rocketmq-broker'].ports = [];

  const lbUser = 'lb_dual_' + randomBytes(4).toString('hex');
  const lbPassword = randomBytes(24).toString('hex');
  const baseLbEnv = JSON.parse(JSON.stringify(leaderboardTemplate.environment));
  const commonLbEnv = {
    ...baseLbEnv,
    ...Object.fromEntries(Object.entries(envMap).filter(([k]) => k in baseLbEnv)),
    APP_AUTH_ENABLED: 'true',
    JAVA_TOOL_OPTIONS: '-XX:ActiveProcessorCount=2 -Xms48m -Xmx192m -XX:MaxDirectMemorySize=96m',
    LEADERBOARD_PROJECTION_SCAN_INTERVAL_MS: '2000',
    LEADERBOARD_MISSING_CONTRIBUTION_INTERVAL_MS: '15000'
  };
  delete config.services['leaderboard-service'];

  const makeRedis = (name, port) => {
    const entry = JSON.parse(JSON.stringify(redisTemplate));
    entry.container_name = `${PROJECT}-redis-${name}`;
    entry.ports = [{ target: 6379, published: String(port), host_ip: '127.0.0.1', protocol: 'tcp', mode: 'ingress' }];
    delete entry.volumes;
    config.services[`redis-${name}`] = entry;
  };
  makeRedis('compat', PORTS.redisCompat);
  makeRedis('proj', PORTS.redisProj);

  const makeLeaderboard = (track, port, extra) => {
    const entry = JSON.parse(JSON.stringify(leaderboardTemplate));
    entry.container_name = `${PROJECT}-leaderboard-${track}`;
    entry.image = `${PROJECT}/leaderboard-service:${TAG}`;
    entry.ports = [{ target: 8084, published: String(port), host_ip: '127.0.0.1', protocol: 'tcp', mode: 'ingress' }];
    entry.environment = {
      ...commonLbEnv,
      SPRING_CLOUD_NACOS_DISCOVERY_SERVICE: `leaderboard-${track}`,
      SPRING_DATA_REDIS_HOST: `redis-${track}`,
      ROCKETMQ_LEADERBOARD_CONSUMER_GROUP: `lb-dual-${track}-record-status-group`,
      ROCKETMQ_PRODUCER_GROUP: `lb-dual-${track}-service-group`,
      ...extra
    };
    config.services[`leaderboard-${track}`] = entry;
  };
  makeLeaderboard('compat', PORTS.compat, {
    SPRING_DATASOURCE_URL: `jdbc:mysql://mysql:3306/record_db?useUnicode=true&characterEncoding=utf8&serverTimezone=Asia/Shanghai&useSSL=false&allowPublicKeyRetrieval=true`,
    SPRING_DATASOURCE_USERNAME: 'root',
    SPRING_DATASOURCE_PASSWORD: envMap.MYSQL_ROOT_PASSWORD,
    LEADERBOARD_PROJECTION_ENABLED: 'false',
    ROCKETMQ_RECORD_STATUS_LEGACY_RESULTS: 'true'
  });
  makeLeaderboard('proj', PORTS.proj, {
    SPRING_DATASOURCE_URL: `jdbc:mysql://mysql:3306/leaderboard_db?useUnicode=true&characterEncoding=utf8&serverTimezone=Asia/Shanghai&useSSL=false&allowPublicKeyRetrieval=true`,
    SPRING_DATASOURCE_USERNAME: lbUser,
    SPRING_DATASOURCE_PASSWORD: lbPassword,
    LEADERBOARD_PROJECTION_ENABLED: 'true',
    ROCKETMQ_RECORD_STATUS_LEGACY_RESULTS: 'false'
  });

  for (const svc of APP_SERVICES) {
    const entry = config.services[svc];
    if (!entry) continue;
    entry.image = `${PROJECT}/${svc}:${TAG}`;
    entry.environment.APP_AUTH_ENABLED = 'true';
    entry.environment.JAVA_TOOL_OPTIONS = svc === 'record-service'
      ? '-XX:ActiveProcessorCount=2 -Xms48m -Xmx256m -XX:MaxDirectMemorySize=96m'
      : '-XX:ActiveProcessorCount=2 -Xms48m -Xmx192m -XX:MaxDirectMemorySize=96m';
  }
  // Keep only volumes that are still referenced.
  for (const vol of Object.keys(config.volumes ?? {})) {
    if (vol === 'postgis-data' || vol === 'prometheus-data') delete config.volumes[vol];
  }
  writeJson(COMPOSE_FILE, config);
  return { config, lbUser, lbPassword };
}

function buildImages() {
  log('Building runtime images from current target jars ...');
  const buildRoot = path.join(RUNTIME, 'runtime-build');
  for (const svc of APP_SERVICES) {
    const target = path.join(ROOT, svc, 'target');
    const jarName = existsSync(target)
      ? readdirSync(target).filter(name => name.endsWith('.jar') && !name.includes('-sources')
        && !name.includes('-javadoc') && !name.endsWith('.original'))[0] || ''
      : '';
    assert.ok(jarName, `Missing ${svc}/target/*.jar. Run: mvn -B -ntp -o -s .mvn-settings.xml -DskipTests package`);
    const folder = path.join(buildRoot, svc);
    rmSync(folder, { recursive: true, force: true });
    mkdirSync(folder, { recursive: true });
    const recipe = readFileSync(path.join(ROOT, svc, 'Dockerfile'), 'utf8').split(/\r?\n/);
    const lastFrom = recipe.findLastIndex(line => line.startsWith('FROM '));
    const runtime = recipe.slice(lastFrom)
      .map(line => line.startsWith('COPY --from=build') ? 'COPY application.jar app.jar' : line)
      .join('\n');
    writeFileSync(path.join(folder, 'Dockerfile'), runtime + '\n');
    copyFileSync(path.join(target, jarName), path.join(folder, 'application.jar'));
    dockerInherit(['build', '-q', '-t', `${PROJECT}/${svc}:${TAG}`, folder]);
    log(`  built ${svc}`);
  }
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

function containerIp(state, service) {
  const container = `${state.project}-${service}`;
  return docker(['inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', container]).trim();
}

function nacosBase() {
  return `http://127.0.0.1:${PORTS.nacos}`;
}

async function nacosInstanceAction(method, serviceName, ip, port) {
  const params = new URLSearchParams({ serviceName, ip, port: String(port) });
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

async function nacosPointer(state, track) {
  const ip = containerIp(state, `leaderboard-${track}`);
  assert.match(ip, /^\d+\.\d+\.\d+\.\d+$/, 'leaderboard container IP missing');
  // Remove any stale pointer first, then register a persistent pointer to the chosen track.
  const listResponse = await fetch(`${nacosBase()}/nacos/v1/ns/instance/list?serviceName=leaderboard-service`, {
    signal: AbortSignal.timeout(15_000)
  });
  if (listResponse.ok) {
    const data = await listResponse.json();
    for (const host of data.hosts ?? []) {
      if (host.ip !== ip || Number(host.port) !== 8084) {
        await nacosInstanceAction('DELETE', 'leaderboard-service', host.ip, host.port);
      }
    }
  }
  await nacosInstanceAction('POST', 'leaderboard-service', ip, 8084);
  await until(`Nacos pointer leaderboard-service -> ${track} (${ip}:8084)`, async () => {
    const response = await fetch(`${nacosBase()}/nacos/v1/ns/instance/list?serviceName=leaderboard-service`, {
      signal: AbortSignal.timeout(15_000)
    });
    if (!response.ok) return false;
    const data = await response.json();
    return (data.hosts ?? []).some(host => host.ip === ip && Number(host.port) === 8084 && host.healthy !== false);
  }, 30_000, 500);
  state.pointer = track;
  saveState(state);
  log(`Nacos pointer now points to ${track} (${ip}:8084).`);
}

async function waitHealthy(state, service, timeoutMs = 360_000) {
  await until(`${service} healthy`, async () => {
    const status = docker(['inspect', '-f', '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}',
      `${state.project}-${service}`]).trim();
    if (status === 'healthy' || status === 'running') return true;
    if (status === 'unhealthy' || status === 'exited') throw new Error(`${service} is ${status}`);
    return false;
  }, timeoutMs, 2000);
}

async function startServices(state, services) {
  dockerInherit([
    'compose', '-p', state.project, '-f', COMPOSE_FILE,
    'up', '-d', '--no-build', ...services
  ]);
  for (const service of services) await waitHealthy(state, service, 600_000);
}

// ---------- HTTP helpers ----------

async function call(route, { token, method = 'GET', body, expected = 0, httpStatus, base = `http://127.0.0.1:${PORTS.gateway}` } = {}) {
  const response = await fetch(base + route, {
    method, signal: AbortSignal.timeout(20_000),
    headers: {
      ...(token ? { authorization: 'Bearer ' + token } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {})
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  let result;
  try {
    result = await response.json();
  } catch {
    throw new Error(`${method} ${route}: non-JSON HTTP ${response.status}`);
  }
  const codes = Array.isArray(expected) ? expected : [expected];
  assert.ok(codes.includes(result.code),
    `${method} ${route}: expected ${expected}, received ${result.code} (HTTP ${response.status} ${result.message})`);
  if (httpStatus !== undefined) assert.equal(response.status, httpStatus);
  return result.data;
}

function governanceHeader(state) {
  const ts = Math.floor(Date.now() / 1000);
  const sig = createHmac('sha256', state.tokens.governance)
    .update(`governance-v1|${ts}|ADMIN`).digest('hex');
  return `v1.${ts}.ADMIN.${sig}`;
}

async function directGet(state, track, route) {
  const port = track === 'compat' ? PORTS.compat : PORTS.proj;
  const directUserId = String(state.users?.admin?.id ?? state.users?.probe?.id ?? 1);
  const response = await fetch(`http://127.0.0.1:${port}${route}`, {
    headers: {
      'X-Gateway-Governance-Token': governanceHeader(state),
      'X-User-Id': directUserId,
      'X-Role': 'ADMIN'
    },
    signal: AbortSignal.timeout(20_000)
  });
  const result = await response.json();
  assert.equal(result.code, 0, `GET ${route} on ${track}: code ${result.code} ${result.message}`);
  return result.data;
}

async function newUser(state, admin = false) {
  const phone = '19' + String(randomInt(0, 1_000_000_000)).padStart(9, '0');
  const password = randomBytes(18).toString('hex');
  await call('/api/auth/register', { method: 'POST', body: { phone, password, nickname: admin ? 'Dual reviewer' : 'Dual runner' } });
  if (admin) mysql(state, `UPDATE user_db.user SET role = 'ADMIN' WHERE phone = '${phone}';`);
  const login = await call('/api/auth/login', { method: 'POST', body: { phone, password } });
  assert.ok(login.accessToken);
  const id = Number(scalar(state, `SELECT id FROM user_db.user WHERE phone = '${phone}';`));
  assert.ok(Number.isSafeInteger(id) && id > 0);
  return { id, phone, password, token: login.accessToken };
}

async function ensureTokens(state) {
  for (const key of ['probe', 'admin', 'r1', 'r2', 'r3', 'r4']) {
    const user = state.users?.[key];
    if (!user?.phone || !user?.password) continue;
    const login = await call('/api/auth/login', {
      method: 'POST', body: { phone: user.phone, password: user.password }
    });
    assert.ok(login.accessToken, `could not refresh token for ${key}`);
    user.token = login.accessToken;
  }
  saveState(state);
}

function submission(metersPerSample, start = Date.now() - 240_000) {
  return {
    requestId: randomUUID(), sportType: 1, distance: 9,
    points: Array.from({ length: 41 }, (_, seq) => ({
      seq,
      lat: Number((31.2 + seq * metersPerSample / 111_320).toFixed(7)),
      lng: 121.5,
      ts: start + seq * 5000
    }))
  };
}

async function submit(runner, metersPerSample, start) {
  return call('/record/api/records', { token: runner.token, method: 'POST', body: submission(metersPerSample, start) });
}

const detail = (runner, id) => call('/record/api/records/' + id, { token: runner.token });

async function waitStatus(runner, id, status) {
  return until(`record ${id} -> status ${status}`, async () => {
    const record = await detail(runner, id);
    return record.status === status && record;
  }, 120_000, 1000);
}

async function deleteRecord(runner, id) {
  await call('/record/api/records/' + id, { token: runner.token, method: 'DELETE' });
  await call('/record/api/records/' + id, { token: runner.token, expected: 3001, httpStatus: 404 });
}

async function createClub(runner, name) {
  const club = await call('/user/api/clubs', { token: runner.token, method: 'POST', body: { name } });
  return { id: Number(club.id), name };
}

async function joinClub(runner, clubId) {
  await call(`/user/api/clubs/${clubId}/join`, { token: runner.token, method: 'POST' });
}

async function leaveClub(runner, clubId) {
  await call(`/user/api/clubs/${clubId}/leave`, { token: runner.token, method: 'POST' });
}

async function backdateMembership(state, userId, clubId, days) {
  const changed = scalar(state, `UPDATE user_db.club_membership_period
    SET joined_at = NOW(3) - INTERVAL ${days} DAY
    WHERE user_id = ${userId} AND club_id = ${clubId} AND ended_at IS NULL;
    SELECT ROW_COUNT();`);
  assert.equal(Number(changed), 1, `membership period was not backdated for user ${userId} club ${clubId}`);
}

async function appealAndReview(state, runner, admin, recordId, pass = true) {
  const appeal = await call(`/record/api/records/${recordId}/appeal`, {
    token: runner.token, method: 'POST',
    body: { recordId, userId: runner.id, reason: 'Dual-track reproducible appeal' }
  });
  await waitStatus(runner, recordId, 4);
  await call(`/admin/api/appeals/${appeal.id}/review`, {
    token: admin.token, method: 'POST',
    body: { operator: 'dual-track', pass, recheckResult: 'Approved in disposable dual-track fixture' }
  });
  return waitStatus(runner, recordId, pass ? 5 : 6);
}

// ---------- snapshots & comparison ----------

function dbSnapshot(state, schema) {
  const contributions = queryJson(state, `SELECT COALESCE(JSON_ARRAYAGG(JSON_OBJECT(
      'recordId', record_id, 'userId', user_id, 'distance', distance, 'status', status,
      'settledAt', DATE_FORMAT(settled_at, '%Y-%m-%d %H:%i:%s'))), JSON_ARRAY())
    FROM (SELECT record_id, user_id, distance, status, settled_at
          FROM ${schema}.leaderboard_contribution ORDER BY record_id) x;`);
  const daily = queryJson(state, `SELECT COALESCE(JSON_ARRAYAGG(JSON_OBJECT(
      'statDate', DATE_FORMAT(stat_date, '%Y-%m-%d'), 'userId', user_id,
      'totalDistance', total_distance, 'recordCount', record_count,
      'updatedAt', DATE_FORMAT(updated_at, '%Y-%m-%d %H:%i:%s'))), JSON_ARRAY())
    FROM (SELECT stat_date, user_id, total_distance, record_count, updated_at
          FROM ${schema}.leaderboard_daily_summary ORDER BY stat_date, user_id) x;`);
  const clubAnchors = queryJson(state, `SELECT COALESCE(JSON_ARRAYAGG(JSON_OBJECT(
      'recordId', record_id, 'clubId', club_id, 'userId', user_id, 'distanceMeters', distance_meters,
      'weekStart', DATE_FORMAT(week_start, '%Y-%m-%d'), 'status', status,
      'createdAt', DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s'),
      'reversedAt', DATE_FORMAT(reversed_at, '%Y-%m-%d %H:%i:%s'))), JSON_ARRAY())
    FROM (SELECT * FROM ${schema}.club_distance_contribution ORDER BY record_id) x;`);
  const liveRecordIds = queryJson(state, `SELECT COALESCE(JSON_ARRAYAGG(id), JSON_ARRAY())
    FROM (SELECT id FROM ${schema}.sport_record WHERE status IS NOT NULL ORDER BY id) x;`);
  return { contributions, daily, clubAnchors, liveRecordIds };
}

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
      'verifiedDistanceKm', verified_distance_km, 'validCoverageRatio', valid_coverage_ratio,
      'startTime', DATE_FORMAT(start_time, '%Y-%m-%d %H:%i:%s'))), JSON_ARRAY())
    FROM (SELECT * FROM record_db.sport_record ORDER BY id) x;`);
}

async function trackSnapshot(state, track) {
  const schema = track === 'compat' ? 'record_db' : 'leaderboard_db';
  const db = dbSnapshot(state, schema);
  const redisData = {
    overall: zsetSnapshot(state, track, 'leaderboard:overall'),
    clubOverall: zsetSnapshot(state, track, 'leaderboard:club:overall'),
    clubWeekly: Object.fromEntries(keys(state, track, 'leaderboard:club:weekly:*')
      .map(key => [key, zsetSnapshot(state, track, key)])),
    clubMembers: Object.fromEntries(keys(state, track, 'leaderboard:club:member:*')
      .map(key => [key, zsetSnapshot(state, track, key)])),
    clubNames: hashSnapshot(state, track, 'leaderboard:club:names')
  };
  const today = todayShanghai();
  const clubIds = [...new Set([...Object.keys(redisData.clubOverall).map(Number), state.clubs?.a?.id, state.clubs?.b?.id]
    .filter(Number.isFinite))].sort((a, b) => a - b);
  const clubContributions = {};
  for (const clubId of clubIds) {
    clubContributions[String(clubId)] = await directGet(state, track, `/api/leaderboard/clubs/${clubId}/contributions?size=100`);
  }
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

function round(value) {
  return typeof value === 'number' ? Math.round(value * 1e6) / 1e6 : value;
}

function compareLeaf(diffs, pathName, a, b) {
  if (typeof a === 'number' && typeof b === 'number') {
    if (Math.abs(a - b) > 1e-6) diffs.push({ path: pathName, compat: a, proj: b });
    return;
  }
  if (a !== b) diffs.push({ path: pathName, compat: a ?? null, proj: b ?? null });
}

function compareMaps(diffs, prefix, a, b) {
  const keys = [...new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])].sort();
  for (const key of keys) compareLeaf(diffs, `${prefix}.${key}`, round(a?.[key]), round(b?.[key]));
}

function compareArraysOfObjects(diffs, prefix, a, b, keyOf) {
  const keyFor = typeof keyOf === 'function' ? keyOf : row => row[keyOf];
  const mapA = Object.fromEntries((a ?? []).map(row => [String(keyFor(row)), row]));
  const mapB = Object.fromEntries((b ?? []).map(row => [String(keyFor(row)), row]));
  for (const key of [...new Set([...Object.keys(mapA), ...Object.keys(mapB)])].sort()) {
    const rowA = mapA[key];
    const rowB = mapB[key];
    if (!rowA || !rowB) {
      diffs.push({ path: `${prefix}.${key}`, compat: rowA ?? null, proj: rowB ?? null });
      continue;
    }
    for (const field of new Set([...Object.keys(rowA), ...Object.keys(rowB)])) {
      compareLeaf(diffs, `${prefix}.${key}.${field}`, rowA[field], rowB[field]);
    }
  }
}

function compareTrackSnapshots(compat, proj, { strictSettled = true } = {}) {
  const diffs = [];
  const cContrib = structuredClone(compat.db.contributions);
  const pContrib = structuredClone(proj.db.contributions);
  const settledByTrack = {
    compat: Object.fromEntries((compat.db.contributions ?? []).map(row => [String(row.recordId), row.settledAt])),
    proj: Object.fromEntries((proj.db.contributions ?? []).map(row => [String(row.recordId), row.settledAt]))
  };
  if (!strictSettled) {
    for (const row of [...cContrib, ...pContrib]) {
      row.settledAt = row.settledAt ? row.settledAt.slice(0, 10) : null;
    }
  }
  compareArraysOfObjects(diffs, 'contributions', cContrib, pContrib, 'recordId');
  const cDaily = (compat.db.daily ?? []).map(({ updatedAt, ...rest }) => rest);
  const pDaily = (proj.db.daily ?? []).map(({ updatedAt, ...rest }) => rest);
  compareArraysOfObjects(diffs, 'daily', cDaily, pDaily, row => `${row.statDate}|${row.userId}`);
  // record_db keeps a historical club anchor even when its sport_record was deleted; aggregates JOIN live
  // records, so only anchors with a live record affect either board. Keep the orphan rows as information.
  const live = ids => new Set((ids ?? []).map(String));
  const cLive = live(compat.db.liveRecordIds);
  const pLive = live(proj.db.liveRecordIds);
  const cAnchors = (compat.db.clubAnchors ?? []).filter(row => cLive.has(String(row.recordId)));
  const pAnchors = (proj.db.clubAnchors ?? []).filter(row => pLive.has(String(row.recordId)));
  const cOrphans = (compat.db.clubAnchors ?? []).filter(row => !cLive.has(String(row.recordId)));
  const pOrphans = (proj.db.clubAnchors ?? []).filter(row => !pLive.has(String(row.recordId)));
  compareArraysOfObjects(diffs, 'clubAnchors', cAnchors, pAnchors, 'recordId');
  for (const field of ['overall', 'clubOverall']) {
    compareMaps(diffs, `redis.${field}`, compat.redis[field], proj.redis[field]);
  }
  for (const field of ['clubWeekly', 'clubMembers']) {
    const allKeys = [...new Set([...Object.keys(compat.redis[field]), ...Object.keys(proj.redis[field])])].sort();
    for (const key of allKeys) compareMaps(diffs, `redis.${field}.${key}`, compat.redis[field][key], proj.redis[field][key]);
  }
  compareMaps(diffs, 'redis.clubNames', compat.redis.clubNames, proj.redis.clubNames);
  const apiFields = ['overall', 'clubsOverall', 'clubsWeekly', 'daily', 'rangeToday'];
  for (const field of apiFields) {
    const a = compat.api[field];
    const b = proj.api[field];
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      diffs.push({ path: `api.${field}`, compat: a, proj: b });
    }
  }
  for (const clubId of new Set([...Object.keys(compat.api.clubContributions), ...Object.keys(proj.api.clubContributions)])) {
    if (JSON.stringify(compat.api.clubContributions[clubId]) !== JSON.stringify(proj.api.clubContributions[clubId])) {
      diffs.push({
        path: `api.clubContributions.${clubId}`,
        compat: compat.api.clubContributions[clubId],
        proj: proj.api.clubContributions[clubId]
      });
    }
  }
  const timingDiffs = [];
  const settledAt = [];
  for (const recordId of [...new Set([...Object.keys(settledByTrack.compat), ...Object.keys(settledByTrack.proj)])].sort((a, b) => Number(a) - Number(b))) {
    const row = { recordId: Number(recordId), compat: settledByTrack.compat[recordId] ?? null, proj: settledByTrack.proj[recordId] ?? null };
    settledAt.push(row);
    if (row.compat && row.proj && row.compat !== row.proj) timingDiffs.push(row);
  }
  return { diffs, timingDiffs, settledAt, orphanClubAnchors: { compat: cOrphans, proj: pOrphans } };
}

function compareProjection(state) {
  const source = sourceRecordSnapshot(state);
  const projection = projectionSnapshot(state);
  const sourceMap = Object.fromEntries(source.map(row => [String(row.id), row]));
  const projectionMap = Object.fromEntries(projection.map(row => [String(row.id), row]));
  const diffs = [];
  for (const id of [...new Set([...Object.keys(sourceMap), ...Object.keys(projectionMap)])].sort((a, b) => Number(a) - Number(b))) {
    const src = sourceMap[id];
    const prj = projectionMap[id];
    if (!src) {
      if (!prj) continue;
      // Deleted records are represented by a tombstone: no status and a version at least one above the last known.
      if (prj.status !== null) diffs.push({ path: `projection.${id}`, compat: null, proj: prj });
      continue;
    }
    if (!prj) {
      diffs.push({ path: `projection.${id}`, compat: src, proj: null });
      continue;
    }
    for (const field of ['userId', 'status', 'version', 'visibility', 'sportType', 'distance', 'verifiedDistanceKm', 'validCoverageRatio']) {
      compareLeaf(diffs, `projection.${id}.${field}`, src[field], prj[field]);
    }
  }
  return diffs;
}

function trackVersions(state) {
  return TRACKS.map(track => {
    const container = `${state.project}-leaderboard-${track}`;
    try {
      return {
        track,
        container,
        image: docker(['inspect', '-f', '{{.Config.Image}}', container]).trim(),
        imageId: docker(['inspect', '-f', '{{.Image}}', container]).trim()
      };
    } catch {
      return { track, container, image: null, imageId: null, exists: false };
    }
  });
}

function writeEvidence(name, value) {
  const file = path.join(EVIDENCE, name);
  writeJson(file, value);
  log(`Saved evidence: ${path.relative(ROOT, file)}`);
}

// ---------- commands ----------

async function finishUp(state) {
  createProjUser(state);
  await nacosPointer(state, 'compat');
  // The gateway requires a JWT for /leaderboard/**, so prove routing with a real authenticated request.
  if (!state.users.probe) {
    state.users.probe = await newUser(state);
    saveState(state);
  }
  await until('gateway -> compat leaderboard is reachable', async () => {
    const data = await call('/leaderboard/api/leaderboard?type=overall&size=5', { token: state.users.probe.token });
    return Array.isArray(data);
  }, 120_000, 2000);
  writeEvidence('stack.json', {
    project: PROJECT, tag: TAG, ports: PORTS, createdAt: state.createdAt,
    versions: trackVersions(state),
    env: {
      project: PROJECT,
      compat: { schema: 'record_db', projection: false, legacyResults: true, consumerGroup: 'lb-dual-compat-record-status-group', redis: 'redis-compat' },
      proj: { schema: 'leaderboard_db', projection: true, legacyResults: false, consumerGroup: 'lb-dual-proj-record-status-group', redis: 'redis-proj' }
    }
  });
  log('Stack is up. Next: `node scripts/leaderboard/dual-track.mjs baseline`');
}

async function commandResume() {
  const state = loadState();
  for (const svc of UP_SERVICES) await waitHealthy(state, svc);
  await finishUp(state);
}

async function commandUp({ skipBuild = false } = {}) {
  assert.ok(!existsSync(STATE_FILE), `State already exists at ${STATE_FILE}. Run \`down\` first for a fresh disposable stack.`);
  for (const [name, port] of Object.entries(PORTS)) {
    assert.ok(await portFree(port), `Host port ${port} (${name}) is already in use; refusing to touch another stack.`);
  }
  const envMap = prepareEnv();
  const { lbUser, lbPassword } = prepareCompose(envMap);
  if (!skipBuild) buildImages();
  else {
    for (const svc of APP_SERVICES) {
      const id = docker(['image', 'inspect', '-f', '{{.Id}}', `${PROJECT}/${svc}:${TAG}`]).trim();
      assert.ok(id.startsWith('sha256:'), `Missing image ${PROJECT}/${svc}:${TAG}; run up without --skip-build.`);
    }
  }
  const state = {
    project: PROJECT, tag: TAG, createdAt: new Date().toISOString(),
    tokens: {
      governance: envMap.GOVERNANCE_TOKEN,
      internal: envMap.INTERNAL_API_TOKEN,
      jwt: envMap.JWT_SECRET,
      appAuthJwt: envMap.APP_AUTH_JWT_SECRET,
      mysqlRoot: envMap.MYSQL_ROOT_PASSWORD
    },
    lbUser, lbPassword, pointer: null, records: {}, clubs: {}, users: {}
  };
  saveState(state);
  try {
    log(`Starting isolated project ${PROJECT} (gateway :${PORTS.gateway}, compat :${PORTS.compat}, proj :${PORTS.proj}) ...`);
    await startServices(state, UP_SERVICES);
    await finishUp(state);
  } catch (error) {
    if (process.env.LB_DUAL_KEEP_ON_FAILURE === '1') {
      log(`up failed (${error.message}); keeping project ${PROJECT} for inspection (LB_DUAL_KEEP_ON_FAILURE=1).`);
    } else {
      log(`up failed (${error.message}); cleaning up only project ${PROJECT} ...`);
      try {
        await commandDown();
      } catch (cleanupError) {
        log(`cleanup warning: ${cleanupError.message}`);
      }
    }
    throw error;
  }
}

async function commandBaseline() {
  const state = loadState();
  assert.ok(!state.baselineDone, 'Baseline already recorded in this state; run down/up for a fresh drill.');
  await ensureTokens(state);
  const save = () => saveState(state);
  if (!state.baseline?.records?.length) {
    log('Generating historical baseline through the real gateway while compat is the active track ...');
    state.users.admin = await newUser(state, true);
    state.users.r1 = await newUser(state);
    state.users.r2 = await newUser(state);
    state.users.r3 = await newUser(state);
    state.users.r4 = await newUser(state);
    const suffix = randomBytes(3).toString('hex');
    state.clubs.a = await createClub(state.users.r1, `DualA-${suffix}`);
    state.clubs.b = await createClub(state.users.r2, `DualB-${suffix}`);
    await backdateMembership(state, state.users.r1.id, state.clubs.a.id, 15);
    await backdateMembership(state, state.users.r2.id, state.clubs.b.id, 15);
    await joinClub(state.users.r3, state.clubs.a.id);
    await backdateMembership(state, state.users.r3.id, state.clubs.a.id, 15);
    state.baseline = { records: [] };
    const addRecord = (name, runner, recordId, note) => {
      const item = { name, recordId: Number(recordId), userId: runner.id, note };
      state.baseline.records.push(item);
      save();
      return item;
    };

    // B1/B2: ordinary verified passes in the two clubs.
    const b1 = await submit(state.users.r1, 12);
    await waitStatus(state.users.r1, b1.recordId, 2);
    addRecord('B1', state.users.r1, b1.recordId, 'pass in club A today');
    const b2 = await submit(state.users.r2, 12);
    await waitStatus(state.users.r2, b2.recordId, 2);
    addRecord('B2', state.users.r2, b2.recordId, 'pass in club B today');

    // B3: activity eight days ago, still attributed to the historical club and week.
    const b3 = await submit(state.users.r3, 12, Date.now() - 8 * 86400_000);
    await waitStatus(state.users.r3, b3.recordId, 2);
    addRecord('B3', state.users.r3, b3.recordId, 'pass in club A in previous week');

    // B4: plain rejection.
    const b4 = await submit(state.users.r2, 35);
    await waitStatus(state.users.r2, b4.recordId, 3);
    addRecord('B4', state.users.r2, b4.recordId, 'rejected, no contribution');

    // B5: appeal reversal before the dual-track baseline is frozen.
    const b5 = await submit(state.users.r1, 35);
    await waitStatus(state.users.r1, b5.recordId, 3);
    await appealAndReview(state, state.users.r1, state.users.admin, b5.recordId, true);
    addRecord('B5', state.users.r1, b5.recordId, 'rejected then appeal RE_PASSED');
  } else {
    log('Resuming baseline from saved records; skipping historical generation.');
  }

  const baselineIds = state.baseline.records.map(r => r.recordId).join(',');
  await until('compat baseline contributions and club anchors exist', async () => {
    const c = Number(scalar(state, `SELECT COUNT(*) FROM record_db.leaderboard_contribution
      WHERE record_id IN (${baselineIds}) AND status = 0;`));
    const anchors = Number(scalar(state, `SELECT COUNT(*) FROM record_db.club_distance_contribution
      WHERE record_id IN (${baselineIds}) AND status = 1;`));
    return c === 4 && anchors === 4;
  }, 60_000, 1000);
  await until('compat Redis has baseline personal/club scores and club names', async () => {
    const overall = zsetSnapshot(state, 'compat', 'leaderboard:overall');
    const clubs = zsetSnapshot(state, 'compat', 'leaderboard:club:overall');
    const names = hashSnapshot(state, 'compat', 'leaderboard:club:names');
    return Object.keys(overall).length >= 3 && Object.keys(clubs).length === 2
      && names[String(state.clubs.a.id)] === state.clubs.a.name
      && names[String(state.clubs.b.id)] === state.clubs.b.name;
  }, 60_000, 1000);

  // Force one settlement on compat so the baseline includes settled_at and a daily snapshot.
  const alreadySettled = scalar(state, `SELECT COUNT(*) FROM record_db.leaderboard_contribution
    WHERE record_id IN (${baselineIds}) AND status = 0 AND settled_at IS NULL;`) === '0'
    && Number(scalar(state, `SELECT COUNT(*) FROM record_db.leaderboard_daily_summary WHERE stat_date = CURDATE();`)) >= 3;
  if (!alreadySettled) {
    dockerInherit(['restart', `${state.project}-leaderboard-compat`]);
    await waitHealthy(state, 'leaderboard-compat');
  }
  await until('compat baseline settled_at and daily summary are written', async () => {
    const unsettled = Number(scalar(state, `SELECT COUNT(*) FROM record_db.leaderboard_contribution
      WHERE record_id IN (${baselineIds}) AND status = 0 AND settled_at IS NULL;`));
    const daily = Number(scalar(state, `SELECT COUNT(*) FROM record_db.leaderboard_daily_summary
      WHERE stat_date = CURDATE();`));
    return unsettled === 0 && daily >= 3;
  }, 120_000, 1500);

  const compatBaseline = await trackSnapshot(state, 'compat');
  state.baseline.compat = compatBaseline;
  save();
  writeEvidence('baseline-compat.json', compatBaseline);

  // Freeze the comparable baseline into the leaderboard-owned schema. The local sport_record projection is
  // intentionally left empty: the projection service must backfill it through the versioned source API.
  if (!state.baseline.seededAt) {
    mysql(state, `
      TRUNCATE TABLE leaderboard_db.leaderboard_contribution;
      TRUNCATE TABLE leaderboard_db.leaderboard_daily_summary;
      TRUNCATE TABLE leaderboard_db.club_distance_contribution;
      TRUNCATE TABLE leaderboard_db.sport_record;
      INSERT INTO leaderboard_db.leaderboard_contribution SELECT * FROM record_db.leaderboard_contribution;
      INSERT INTO leaderboard_db.leaderboard_daily_summary SELECT * FROM record_db.leaderboard_daily_summary;
      INSERT INTO leaderboard_db.club_distance_contribution SELECT * FROM record_db.club_distance_contribution;
    `);
    state.baseline.seededAt = new Date().toISOString();
    save();
    log('Seeded leaderboard_db from the record_db baseline; starting the independent projection track ...');
  } else {
    log('Resuming baseline: leaderboard_db was already seeded; not truncating it again.');
  }
  await startServices(state, ['leaderboard-proj']);

  const sourceCount = Number(scalar(state, 'SELECT COUNT(*) FROM record_db.sport_record;'));
  await until('projection backfills sport_record snapshots from record service API', async () => {
    const count = Number(scalar(state, 'SELECT COUNT(*) FROM leaderboard_db.sport_record;'));
    return count === sourceCount;
  }, 120_000, 1000);
  await until('projection snapshots match record versions/status and club anchors', async () => {
    return compareProjection(state).length === 0
      && Number(scalar(state, `SELECT COUNT(*) FROM leaderboard_db.club_distance_contribution WHERE record_id IN (${baselineIds});`))
        === Number(scalar(state, `SELECT COUNT(*) FROM record_db.club_distance_contribution WHERE record_id IN (${baselineIds});`));
  }, 120_000, 1000);

  await until('independent track settles baseline scores and backfills club names', async () => {
    const overall = zsetSnapshot(state, 'proj', 'leaderboard:overall');
    const clubs = zsetSnapshot(state, 'proj', 'leaderboard:club:overall');
    const names = hashSnapshot(state, 'proj', 'leaderboard:club:names');
    return Object.keys(overall).length >= 3 && Object.keys(clubs).length === 2
      && names[String(state.clubs.a.id)] === state.clubs.a.name
      && names[String(state.clubs.b.id)] === state.clubs.b.name;
  }, 150_000, 2000);
  const projBaseline = await trackSnapshot(state, 'proj');
  state.baseline.proj = projBaseline;
  state.baselineDone = true;
  save();
  writeEvidence('baseline-proj.json', projBaseline);
  const diff = compareTrackSnapshots(compatBaseline, projBaseline, { strictSettled: true });
  diff.projectionDiffs = compareProjection(state);
  writeEvidence('baseline.diff.json', diff);
  assert.equal(diff.diffs.length, 0, `Baseline tracks differ: ${JSON.stringify(diff.diffs.slice(0, 5))}`);
  assert.equal(diff.projectionDiffs.length, 0, 'Projection snapshots differ from record source');
  log('Baseline is comparable on both tracks. Next: `node scripts/leaderboard/dual-track.mjs verify`');
}

async function waitForProjectionSettled(state, recordIds, label) {
  await until(`${label}: both tracks settled new contributions and daily snapshots`, async () => {
    const ids = recordIds.join(',');
    for (const schema of ['record_db', 'leaderboard_db']) {
      const unsettled = Number(scalar(state, `SELECT COUNT(*) FROM ${schema}.leaderboard_contribution
        WHERE record_id IN (${ids}) AND status = 0 AND settled_at IS NULL;`));
      if (unsettled !== 0) return false;
    }
    return true;
  }, 150_000, 1500);
}

async function restartAndSettleBoth(state) {
  dockerInherit(['restart', `${state.project}-leaderboard-compat`, `${state.project}-leaderboard-proj`]);
  await waitHealthy(state, 'leaderboard-compat');
  await waitHealthy(state, 'leaderboard-proj');
}

async function commandVerify() {
  const state = loadState();
  assert.ok(state.baselineDone, 'Run baseline first.');
  await ensureTokens(state);
  log('Sending the same incremental batch through the gateway (compat is active; proj shadows) ...');
  const save = () => saveState(state);
  if (!state.increments?.records?.length) {
    state.increments = { records: [] };
    const add = (name, runner, recordId, note) => {
      const item = { name, recordId: Number(recordId), userId: runner.id, note };
      state.increments.records.push(item);
      save();
      return item;
    };

    const i1 = await submit(state.users.r1, 12);
    await waitStatus(state.users.r1, i1.recordId, 2);
    add('I1', state.users.r1, i1.recordId, 'normal verified pass');

    const i2 = await submit(state.users.r3, 35);
    await waitStatus(state.users.r3, i2.recordId, 3);
    add('I2', state.users.r3, i2.recordId, 'plain rejection');

    const i3 = await submit(state.users.r3, 35);
    await waitStatus(state.users.r3, i3.recordId, 3);
    await appealAndReview(state, state.users.r3, state.users.admin, i3.recordId, true);
    add('I3', state.users.r3, i3.recordId, 'appeal reversed REJECTED -> RE_PASSED');

    const i4 = await submit(state.users.r1, 12);
    await waitStatus(state.users.r1, i4.recordId, 2);
    await deleteRecord(state.users.r1, i4.recordId);
    add('I4', state.users.r1, i4.recordId, 'pass then deleted');

    // I5: activity belongs to the old club and previous week even though the user has already switched clubs.
    await joinClub(state.users.r4, state.clubs.a.id);
    await backdateMembership(state, state.users.r4.id, state.clubs.a.id, 15);
    await leaveClub(state.users.r4, state.clubs.a.id);
    await joinClub(state.users.r4, state.clubs.b.id);
    const i5 = await submit(state.users.r4, 12, Date.now() - 8 * 86400_000);
    await waitStatus(state.users.r4, i5.recordId, 2);
    add('I5', state.users.r4, i5.recordId, 'activity 8 days ago while in club A; user now in club B');
  } else {
    log('Resuming verify from saved increment records; skipping generation.');
  }

  const ids = state.increments.records.map(r => r.recordId).join(',');
  await until('both tracks consumed the increment batch (including club attribution)', async () => {
    const c = Number(scalar(state, `SELECT COUNT(*) FROM record_db.leaderboard_contribution
      WHERE record_id IN (${ids}) AND status = 0;`));
    const p = Number(scalar(state, `SELECT COUNT(*) FROM leaderboard_db.leaderboard_contribution
      WHERE record_id IN (${ids}) AND status = 0;`));
    const cAnchors = Number(scalar(state, `SELECT COUNT(*) FROM record_db.club_distance_contribution c
      JOIN record_db.sport_record r ON r.id = c.record_id
      WHERE c.record_id IN (${ids}) AND c.status = 1;`));
    const pAnchors = Number(scalar(state, `SELECT COUNT(*) FROM leaderboard_db.club_distance_contribution c
      JOIN leaderboard_db.sport_record r ON r.id = c.record_id
      WHERE c.record_id IN (${ids}) AND c.status = 1;`));
    return c === 3 && p === 3 && cAnchors === 3 && pAnchors === 3;
  }, 90_000, 1000);

  const beforeSettle = {
    compat: await trackSnapshot(state, 'compat'),
    proj: await trackSnapshot(state, 'proj')
  };
  writeEvidence('verify-before-settle.json', beforeSettle);
  writeEvidence('verify-before-settle.diff.json', compareTrackSnapshots(beforeSettle.compat, beforeSettle.proj, { strictSettled: false }));

  await restartAndSettleBoth(state);
  await waitForProjectionSettled(state, state.increments.records.map(r => r.recordId), 'increments');
  const settled = { compat: await trackSnapshot(state, 'compat'), proj: await trackSnapshot(state, 'proj') };
  writeEvidence('verify-settled.json', settled);
  const settledDiff = compareTrackSnapshots(settled.compat, settled.proj, { strictSettled: false });
  writeEvidence('verify-settled.diff.json', settledDiff);
  assert.equal(settledDiff.diffs.length, 0, `Settled incremental tracks differ: ${JSON.stringify(settledDiff.diffs.slice(0, 5))}`);

  // Duplicate delivery, part 1: replay the new-format old REJECTED status event for I3 with the same eventId.
  // The independent track must re-read the authoritative record (now RE_PASSED) and keep the contribution.
  const i3Record = state.increments.records.find(r => r.name === 'I3');
  const statusEventId = scalar(state, `SELECT event_id FROM record_db.record_event_outbox
    WHERE record_id = ${i3Record.recordId} AND event_type = 'RECORD_STATUS_CHANGED' AND record_status = 3
    ORDER BY created_at, event_id LIMIT 1;`);
  assert.match(statusEventId, /^[0-9a-f-]{36}$/);
  const beforeStatusReplay = {
    compatStatus: Number(scalar(state, `SELECT status FROM record_db.leaderboard_contribution WHERE record_id=${i3Record.recordId};`)),
    projStatus: Number(scalar(state, `SELECT status FROM leaderboard_db.leaderboard_contribution WHERE record_id=${i3Record.recordId};`)),
    compatScore: zsetSnapshot(state, 'compat', 'leaderboard:overall')[String(i3Record.userId)] ?? 0,
    projScore: zsetSnapshot(state, 'proj', 'leaderboard:overall')[String(i3Record.userId)] ?? 0
  };
  const requeued = scalar(state, `UPDATE record_db.record_event_outbox
    SET delivery_status = 'PENDING', attempts = 0, next_attempt_at = CURRENT_TIMESTAMP(3)
    WHERE event_id = '${statusEventId}' AND delivery_status = 'SENT';
    SELECT ROW_COUNT();`);
  assert.equal(Number(requeued), 1, 'record status outbox event was not requeued');
  await until('new-format old rejection replay was sent', async () =>
    scalar(state, `SELECT delivery_status FROM record_db.record_event_outbox WHERE event_id='${statusEventId}';`) === 'SENT',
  30_000, 500);
  await sleep(3000);
  const afterStatusReplay = {
    compatStatus: Number(scalar(state, `SELECT status FROM record_db.leaderboard_contribution WHERE record_id=${i3Record.recordId};`)),
    projStatus: Number(scalar(state, `SELECT status FROM leaderboard_db.leaderboard_contribution WHERE record_id=${i3Record.recordId};`)),
    recordStatus: Number(scalar(state, `SELECT status FROM record_db.sport_record WHERE id=${i3Record.recordId};`)),
    compatScore: zsetSnapshot(state, 'compat', 'leaderboard:overall')[String(i3Record.userId)] ?? 0,
    projScore: zsetSnapshot(state, 'proj', 'leaderboard:overall')[String(i3Record.userId)] ?? 0
  };
  assert.equal(afterStatusReplay.recordStatus, 5);
  assert.equal(afterStatusReplay.projStatus, 0, 'independent track must keep contribution after old rejection replay');
  assert.equal(afterStatusReplay.projScore, beforeStatusReplay.projScore);

  // Replay the legacy rejection after dedup cache loss. Compare settled anchors after confirmed consumption.
  const legacyEventId = scalar(state, `SELECT event_id FROM verify_db.verify_event_outbox
    WHERE tag = 'REJECTED'
      AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.recordId')) = '${i3Record.recordId}'
    ORDER BY id LIMIT 1;`);
  assert.match(legacyEventId, /^[0-9a-f-]{36}$/);
  const replaySnapshot = () => ({
    recordStatus: Number(scalar(state, `SELECT status FROM record_db.sport_record WHERE id=${i3Record.recordId};`)),
    anchors: Object.fromEntries(TRACKS.map(track => {
      const schema = track === 'compat' ? 'record_db' : 'leaderboard_db';
      const anchor = scalar(state, `SELECT CONCAT(status, '|', COALESCE(settled_at, 'NULL'))
        FROM ${schema}.leaderboard_contribution WHERE record_id=${i3Record.recordId};`);
      return [track, { anchor, score: zsetSnapshot(state, track, 'leaderboard:overall')[String(i3Record.userId)] }];
    }))
  });
  const beforeLegacyReplay = replaySnapshot();
  assert.equal(beforeLegacyReplay.recordStatus, 5);
  for (const { anchor } of Object.values(beforeLegacyReplay.anchors)) assert.match(anchor, /^0\|\d{4}-/);
  const compatContainer = `${state.project}-leaderboard-compat`;
  const marker = `旧榜单事件投影完成：eventId=${legacyEventId},`;
  const completedDeliveries = () => docker(['logs', compatContainer]).split(marker).length - 1;
  const baselineDeliveries = completedDeliveries();
  redis(state, 'compat', 'DEL', `leaderboard:event:${legacyEventId}`);
  const legacyRequeued = scalar(state, `UPDATE verify_db.verify_event_outbox
    SET status = 'PENDING', retry_count = 0, sent_at = NULL
    WHERE event_id = '${legacyEventId}' AND status = 'SENT';
    SELECT ROW_COUNT();`);
  assert.equal(Number(legacyRequeued), 1, 'legacy verify outbox event was not requeued');
  await until('compat consumer processed the legacy rejection replay',
    async () => completedDeliveries() > baselineDeliveries, 30_000, 300);
  const afterLegacyReplay = replaySnapshot();
  assert.deepEqual(afterLegacyReplay, beforeLegacyReplay);
  writeEvidence('version-safe-replay.json', {
    newFormatReplay: { eventId: statusEventId, before: beforeStatusReplay, after: afterStatusReplay },
    legacyReplay: { eventId: legacyEventId, before: beforeLegacyReplay, after: afterLegacyReplay }
  });

  const final = { compat: await trackSnapshot(state, 'compat'), proj: await trackSnapshot(state, 'proj') };
  writeEvidence('verify-final.json', final);
  const finalDiff = compareTrackSnapshots(final.compat, final.proj, { strictSettled: false });
  finalDiff.projectionDiffs = compareProjection(state);
  writeEvidence('verify-final.diff.json', finalDiff);
  state.verifyDone = true;
  save();
  assert.equal(finalDiff.diffs.length, 0, `Final verify tracks differ: ${JSON.stringify(finalDiff.diffs.slice(0, 5))}`);
  assert.equal(finalDiff.projectionDiffs.length, 0, 'Projection read model differs from record source');
  log('Dual-track verification passed. Next: `node scripts/leaderboard/dual-track.mjs cutover`');
}

async function httpRequestCount(state, track) {
  const port = track === 'compat' ? PORTS.compat : PORTS.proj;
  const text = await (await fetch(`http://127.0.0.1:${port}/actuator/prometheus`, { signal: AbortSignal.timeout(10_000) })).text();
  let total = 0;
  for (const line of text.split('\n')) {
    if (!line.startsWith('http_server_requests_seconds_count{') || !line.includes('uri="/api/leaderboard')) continue;
    const value = Number(line.slice(line.lastIndexOf(' ') + 1));
    if (Number.isFinite(value)) total += value;
  }
  return total;
}

async function assertGatewayRoutesTo(state, track) {
  const other = track === 'compat' ? 'proj' : 'compat';
  const before = { [track]: await httpRequestCount(state, track), [other]: await httpRequestCount(state, other) };
  const response = await fetch(`http://127.0.0.1:${PORTS.gateway}/leaderboard/api/leaderboard?type=overall&size=100`, {
    headers: { authorization: 'Bearer ' + state.users.probe.token },
    signal: AbortSignal.timeout(10_000)
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.code, 0);
  await until(`gateway request reaches ${track} track`, async () => {
    const after = { [track]: await httpRequestCount(state, track), [other]: await httpRequestCount(state, other) };
    return after[track] > before[track] && after[other] === before[other];
  }, 60_000, 1000);
  log(`Verified gateway traffic is served by ${track}.`);
}

async function commandCutover() {
  const state = loadState();
  assert.ok(state.verifyDone, 'Run verify first.');
  await ensureTokens(state);
  const current = { compat: await trackSnapshot(state, 'compat'), proj: await trackSnapshot(state, 'proj') };
  const pre = compareTrackSnapshots(current.compat, current.proj, { strictSettled: false });
  assert.equal(pre.diffs.length, 0, `Tracks are not caught up before cutover: ${JSON.stringify(pre.diffs.slice(0, 5))}`);
  log('Switching the service-discovery pointer from compat to proj ...');
  await nacosPointer(state, 'proj');
  await assertGatewayRoutesTo(state, 'proj');

  const save = () => saveState(state);
  if (!state.cutover?.records?.length) {
    state.cutover = { records: [] };
    const add = (name, runner, recordId, note) => {
      const item = { name, recordId: Number(recordId), userId: runner.id, note };
      state.cutover.records.push(item);
      save();
      return item;
    };
    const c1 = await submit(state.users.r2, 12);
    await waitStatus(state.users.r2, c1.recordId, 2);
    add('C1', state.users.r2, c1.recordId, 'pass after cutover');
    const c2 = await submit(state.users.r1, 12);
    await waitStatus(state.users.r1, c2.recordId, 2);
    await deleteRecord(state.users.r1, c2.recordId);
    add('C2', state.users.r1, c2.recordId, 'pass then delete after cutover');
    const c3 = await submit(state.users.r3, 35);
    await waitStatus(state.users.r3, c3.recordId, 3);
    await appealAndReview(state, state.users.r3, state.users.admin, c3.recordId, true);
    add('C3', state.users.r3, c3.recordId, 'appeal reversal after cutover');
    // r4 joined club B only during verify; use the current activity time so the club-at-activity lookup sees club B.
    const c4 = await submit(state.users.r4, 12, Date.now());
    await waitStatus(state.users.r4, c4.recordId, 2);
    add('C4', state.users.r4, c4.recordId, 'current club B pass after cutover');
  } else {
    log('Resuming cutover from saved records; skipping generation.');
  }

  // Wait for the active track's projection, then restart both to settle/reconcile both tracks.
  await until('active proj received the cutover batch', async () => {
    const ids = state.cutover.records.map(r => r.recordId).join(',');
    return Number(scalar(state, `SELECT COUNT(*) FROM leaderboard_db.leaderboard_contribution
      WHERE record_id IN (${ids}) AND status = 0;`)) === 3;
  }, 90_000, 1000);
  await restartAndSettleBoth(state);
  const ids = state.cutover.records.map(r => r.recordId).join(',');
  await waitForProjectionSettled(state, state.cutover.records.map(r => r.recordId), 'cutover');
  const after = { compat: await trackSnapshot(state, 'compat'), proj: await trackSnapshot(state, 'proj') };
  writeEvidence('cutover.json', { pointer: 'proj', versions: trackVersions(state), records: state.cutover.records });
  writeEvidence('cutover-final.json', after);
  const diff = compareTrackSnapshots(after.compat, after.proj, { strictSettled: false });
  diff.projectionDiffs = compareProjection(state);
  writeEvidence('cutover.diff.json', diff);
  assert.equal(diff.diffs.length, 0, `Cutover tracks differ: ${JSON.stringify(diff.diffs.slice(0, 5))}`);
  assert.equal(diff.projectionDiffs.length, 0, 'Projection read model differs after cutover');
  state.cutoverDone = true;
  save();
  log('Cutover verified. Next: `node scripts/leaderboard/dual-track.mjs rollback`');
}

async function commandRollback() {
  const state = loadState();
  assert.ok(state.cutoverDone, 'Run cutover first.');
  await ensureTokens(state);
  const current = { compat: await trackSnapshot(state, 'compat'), proj: await trackSnapshot(state, 'proj') };
  const pre = compareTrackSnapshots(current.compat, current.proj, { strictSettled: false });
  assert.equal(pre.diffs.length, 0, `Tracks are not caught up before rollback: ${JSON.stringify(pre.diffs.slice(0, 5))}`);
  log('Rolling back only the leaderboard traffic pointer from proj to compat (same binary, compat deployment mode) ...');
  const before = trackVersions(state);
  await nacosPointer(state, 'compat');
  await assertGatewayRoutesTo(state, 'compat');
  const after = trackVersions(state);
  assert.deepEqual(after, before, 'Rollback must not replace the running leaderboard binaries');

  state.rollback = { records: [] };
  const save = () => saveState(state);
  const add = (name, runner, recordId, note) => {
    const item = { name, recordId: Number(recordId), userId: runner.id, note };
    state.rollback.records.push(item);
    save();
    return item;
  };
  const r1 = await submit(state.users.r1, 12);
  await waitStatus(state.users.r1, r1.recordId, 2);
  add('R1', state.users.r1, r1.recordId, 'pass after rollback');
  const r2 = await submit(state.users.r2, 35);
  await waitStatus(state.users.r2, r2.recordId, 3);
  add('R2', state.users.r2, r2.recordId, 'rejection after rollback');
  const r3 = await submit(state.users.r2, 12);
  await waitStatus(state.users.r2, r3.recordId, 2);
  await deleteRecord(state.users.r2, r3.recordId);
  add('R3', state.users.r2, r3.recordId, 'pass then delete after rollback');

  await until('compat received the rollback batch', async () => {
    const ids = state.rollback.records.map(r => r.recordId).join(',');
    return Number(scalar(state, `SELECT COUNT(*) FROM record_db.leaderboard_contribution
      WHERE record_id IN (${ids}) AND status = 0;`)) === 1;
  }, 90_000, 1000);
  await restartAndSettleBoth(state);
  await waitForProjectionSettled(state, state.rollback.records.map(r => r.recordId), 'rollback');
  const final = { compat: await trackSnapshot(state, 'compat'), proj: await trackSnapshot(state, 'proj') };
  writeEvidence('rollback.json', { pointer: 'compat', versions: after, records: state.rollback.records });
  writeEvidence('rollback-final.json', final);
  const diff = compareTrackSnapshots(final.compat, final.proj, { strictSettled: false });
  diff.projectionDiffs = compareProjection(state);
  writeEvidence('rollback.diff.json', diff);
  assert.equal(diff.diffs.length, 0, `Rollback tracks differ: ${JSON.stringify(diff.diffs.slice(0, 5))}`);
  assert.equal(diff.projectionDiffs.length, 0, 'Projection read model differs after rollback');
  state.rollbackDone = true;
  save();
  log('Rollback verified. Next: `node scripts/leaderboard/dual-track.mjs cold-start`');
}

async function commandColdStart() {
  const state = loadState();
  assert.ok(state.rollbackDone, 'Run rollback first.');
  await ensureTokens(state);
  const projContainer = `${state.project}-leaderboard-proj`;
  const compatContainer = `${state.project}-leaderboard-compat`;
  const recordContainer = `${state.project}-record-service`;
  const redisProj = `${state.project}-redis-proj`;
  assert.ok(projContainer.startsWith(PROJECT + '-'), 'safety: unexpected container target');
  const projImageBefore = docker(['inspect', '-f', '{{.Image}}', projContainer]).trim();
  const compatStartedBefore = docker(['inspect', '-f', '{{.State.StartedAt}}', compatContainer]).trim();

  const expectedOverall = Object.fromEntries(queryJson(state, `SELECT COALESCE(JSON_ARRAYAGG(JSON_OBJECT('userId', user_id, 'total', total)), JSON_ARRAY())
    FROM (SELECT user_id, SUM(distance) AS total FROM record_db.leaderboard_contribution WHERE status = 0 GROUP BY user_id) x;`).map(row => [String(row.userId), Number(row.total)]));
  const projOverall = Object.fromEntries(queryJson(state, `SELECT COALESCE(JSON_ARRAYAGG(JSON_OBJECT('userId', user_id, 'total', total)), JSON_ARRAY())
    FROM (SELECT user_id, SUM(distance) AS total FROM leaderboard_db.leaderboard_contribution WHERE status = 0 GROUP BY user_id) x;`).map(row => [String(row.userId), Number(row.total)]));
  const expectedClubs = Object.fromEntries(queryJson(state, `SELECT COALESCE(JSON_ARRAYAGG(JSON_OBJECT('clubId', club_id, 'total', total)), JSON_ARRAY())
    FROM (SELECT club_id, SUM(distance_meters) AS total FROM leaderboard_db.club_distance_contribution WHERE status = 1 GROUP BY club_id) x;`).map(row => [String(row.clubId), Number(row.total)]));
  const expectedNames = Object.fromEntries(queryJson(state, `SELECT COALESCE(JSON_ARRAYAGG(JSON_OBJECT('id', id, 'name', name)), JSON_ARRAY())
    FROM (SELECT id, name FROM user_db.running_club WHERE id IN (${Object.keys(expectedClubs).join(',')})) x;`).map(row => [String(row.id), row.name]));
  const projWeeklyExpected = Object.fromEntries(queryJson(state, `SELECT COALESCE(JSON_ARRAYAGG(JSON_OBJECT('weekStart', weekStart, 'clubId', club_id, 'total', total)), JSON_ARRAY())
    FROM (SELECT DATE_FORMAT(week_start, '%Y-%m-%d') AS weekStart, club_id, SUM(distance_meters) AS total
          FROM leaderboard_db.club_distance_contribution WHERE status = 1 GROUP BY week_start, club_id) x;`).map(row => [`${row.weekStart}|${row.clubId}`, Number(row.total)]));
  const projMembersExpected = Object.fromEntries(queryJson(state, `SELECT COALESCE(JSON_ARRAYAGG(JSON_OBJECT('clubId', club_id, 'userId', user_id, 'total', total)), JSON_ARRAY())
    FROM (SELECT club_id, user_id, SUM(distance_meters) AS total FROM leaderboard_db.club_distance_contribution WHERE status = 1 GROUP BY club_id, user_id) x;`).map(row => [`${row.clubId}|${row.userId}`, Number(row.total)]));

  log('Stopping record-service so the independent leaderboard cannot read its source API during cold start ...');
  dockerInherit(['stop', recordContainer]);
  try {
    redis(state, 'proj', 'FLUSHALL');
    assert.equal(redis(state, 'proj', 'EXISTS', 'leaderboard:overall'), '0');
    assert.equal(redis(state, 'proj', 'EXISTS', 'leaderboard:club:overall'), '0');
    assert.equal(redis(state, 'proj', 'EXISTS', 'leaderboard:club:names'), '0');
    log('Cleared the isolated proj Redis and restarting only leaderboard-proj ...');
    dockerInherit(['restart', projContainer]);
    await waitHealthy(state, 'leaderboard-proj');
    await until('independent DB cold start rebuilds personal and club scores and club names', async () => {
      const overall = zsetSnapshot(state, 'proj', 'leaderboard:overall');
      const clubs = zsetSnapshot(state, 'proj', 'leaderboard:club:overall');
      const names = hashSnapshot(state, 'proj', 'leaderboard:club:names');
      if (Object.keys(overall).length !== Object.keys(expectedOverall).length) return false;
      if (Object.keys(clubs).length !== Object.keys(expectedClubs).length) return false;
      if (Object.keys(names).length !== Object.keys(expectedNames).length) return false;
      return true;
    }, 150_000, 2000);
    const cold = {
      compat: await trackSnapshot(state, 'compat'),
      proj: await trackSnapshot(state, 'proj')
    };
    const overall = cold.proj.redis.overall;
    const clubs = cold.proj.redis.clubOverall;
    const names = cold.proj.redis.clubNames;
    const checks = {
      overallMatchesDb: Object.keys(expectedOverall).every(id => Math.abs((overall[id] ?? -1) - expectedOverall[id]) < 1e-6),
      clubScoresMatchDb: Object.keys(expectedClubs).every(id => Math.abs((clubs[id] ?? -1) - expectedClubs[id]) < 1e-6),
      clubNamesMatchUserDb: Object.keys(expectedNames).every(id => names[id] === expectedNames[id]),
      apiClubNamesRestored: cold.proj.api.clubsOverall.every(entry => entry.clubName === expectedNames[String(entry.clubId)]),
      weeklyScoresMatchDb: Object.entries(projWeeklyExpected).every(([key, total]) => {
        const [week, clubId] = key.split('|');
        return Math.abs((cold.proj.redis.clubWeekly[`leaderboard:club:weekly:${week}`]?.[clubId] ?? -1) - total) < 1e-6;
      }),
      memberScoresMatchDb: Object.entries(projMembersExpected).every(([key, total]) => {
        const [clubId, userId] = key.split('|');
        return Math.abs((cold.proj.redis.clubMembers[`leaderboard:club:member:${clubId}`]?.[userId] ?? -1) - total) < 1e-6;
      }),
      recordServiceWasStopped: docker(['inspect', '-f', '{{.State.Status}}', recordContainer]).trim() === 'exited',
      projImageUnchanged: docker(['inspect', '-f', '{{.Image}}', projContainer]).trim() === projImageBefore,
      compatNotRestarted: docker(['inspect', '-f', '{{.State.StartedAt}}', compatContainer]).trim() === compatStartedBefore
    };
    writeEvidence('cold-start.json', {
      note: 'record-service was stopped before flushing proj Redis; only leaderboard-proj was restarted. Scores, weekly/member scores and club names were rebuilt from leaderboard_db plus the authoritative user-service club-name API.',
      checks,
      expectedOverall, expectedClubs, expectedNames, expectedWeekly: projWeeklyExpected, expectedMembers: projMembersExpected,
      projRedisAfter: cold.proj.redis,
      projApiAfter: cold.proj.api
    });
    assert.ok(Object.values(checks).every(Boolean), `Cold-start checks failed: ${JSON.stringify(checks)}`);
    const cross = compareTrackSnapshots(cold.compat, cold.proj, { strictSettled: false });
    writeEvidence('cold-start.diff.json', cross);
    assert.equal(cross.diffs.length, 0, `Cold-start tracks differ: ${JSON.stringify(cross.diffs.slice(0, 5))}`);
    log('Independent DB cold start passed: personal/club scores and club names restored.');
  } finally {
    dockerInherit(['start', recordContainer]);
    await waitHealthy(state, 'record-service');
  }
  state.coldStartDone = true;
  saveState(state);
}

async function commandDown() {
  const state = existsSync(STATE_FILE) ? loadState() : { project: PROJECT };
  assert.equal(state.project, PROJECT);
  const listed = docker(['ps', '-a', '--filter', `name=^/${PROJECT}-`, '--format', '{{.Names}}']).trim();
  log(`Removing only containers whose names start with ${PROJECT}-: ${listed ? listed.split(/\n/).join(', ') : '(none)'}`);
  if (existsSync(COMPOSE_FILE)) {
    dockerInherit(['compose', '-p', PROJECT, '-f', COMPOSE_FILE, 'down', '-v', '--remove-orphans']);
  }
  const leftover = docker(['ps', '-a', '--filter', `name=^/${PROJECT}-`, '--format', '{{.Names}}']).trim();
  assert.equal(leftover, '', `Containers remain: ${leftover}`);
  if (existsSync(STATE_FILE)) rmSync(STATE_FILE);
  log('Isolated project down; runtime state removed. Evidence files were kept.');
}

async function commandPlan() {
  for (const [name, port] of Object.entries(PORTS)) {
    const free = await portFree(port);
    log(`${name.padEnd(10)} 127.0.0.1:${port} ${free ? 'free' : 'IN USE'}`);
  }
  const envMap = prepareEnv();
  const { lbUser } = prepareCompose(envMap);
  const config = JSON.parse(readFileSync(COMPOSE_FILE, 'utf8'));
  log(`project=${PROJECT} tag=${TAG} projDbUser=${lbUser}`);
  for (const [name, entry] of Object.entries(config.services)) {
    const ports = (entry.ports ?? []).map(port => `${port.published}->${port.target}`).join(',');
    log(`  ${name.padEnd(22)} ${String(entry.image).padEnd(48)} ${ports}`);
  }
  log('Plan only: no container or image was changed.');
}

async function commandRecompare() {
  for (const name of ['verify-before-settle', 'verify-settled', 'verify-final', 'cutover-final', 'rollback-final']) {
    const snapshotFile = path.join(EVIDENCE, `${name}.json`);
    if (!existsSync(snapshotFile)) continue;
    const pair = JSON.parse(readFileSync(snapshotFile, 'utf8'));
    if (!pair.compat || !pair.proj) continue;
    const diffFile = path.join(EVIDENCE, `${name}.diff.json`);
    let previous = {};
    if (existsSync(diffFile)) previous = JSON.parse(readFileSync(diffFile, 'utf8'));
    const diff = compareTrackSnapshots(pair.compat, pair.proj, { strictSettled: false });
    if (previous.projectionDiffs) diff.projectionDiffs = previous.projectionDiffs;
    writeEvidence(`${name}.diff.json`, diff);
  }
}

const command = process.argv[2];
if (command === 'up') await commandUp({ skipBuild: process.argv.includes('--skip-build') });
else if (command === 'resume') await commandResume();
else if (command === 'baseline') await commandBaseline();
else if (command === 'verify') await commandVerify();
else if (command === 'cutover') await commandCutover();
else if (command === 'rollback') await commandRollback();
else if (command === 'cold-start') await commandColdStart();
else if (command === 'down') await commandDown();
else if (command === 'plan') await commandPlan();
else if (command === 'recompare') await commandRecompare();
else {
  console.log('Usage: node scripts/leaderboard/dual-track.mjs <plan | up [--skip-build] | baseline | verify | cutover | rollback | cold-start | down>');
  process.exitCode = 2;
}
