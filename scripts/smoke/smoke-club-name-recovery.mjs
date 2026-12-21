// Club name recovery smoke for a disposable, auth-enabled Compose stack.
// Required: SMOKE_MYSQL_CONTAINER, SMOKE_REDIS_CONTAINER,
//           SMOKE_LEADERBOARD_CONTAINER, SMOKE_USER_CONTAINER.
// Optional: BASE_URL (host gateway), SMOKE_USER_METRICS_URL (user-service actuator),
//           EXPECT_MODE=fixed|bug, RESULT_JSON (write structured observations).
// WARNING: FLUSHALLs the given Redis container and stops/starts the given user-service
//          container. Never point this script at a shared or production stack.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const baseUrl = process.env.BASE_URL ?? 'http://127.0.0.1:8080';
const mysqlContainer = process.env.SMOKE_MYSQL_CONTAINER;
const redisContainer = process.env.SMOKE_REDIS_CONTAINER;
const leaderboardContainer = process.env.SMOKE_LEADERBOARD_CONTAINER;
const userContainer = process.env.SMOKE_USER_CONTAINER;
const userMetricsUrl = process.env.SMOKE_USER_METRICS_URL ?? 'http://127.0.0.1:8081/actuator/prometheus';
const expectedMode = process.env.EXPECT_MODE ?? 'fixed';
const resultFile = process.env.RESULT_JSON;
assert.ok(mysqlContainer && redisContainer && leaderboardContainer && userContainer,
  'Set SMOKE_MYSQL_CONTAINER, SMOKE_REDIS_CONTAINER, SMOKE_LEADERBOARD_CONTAINER, SMOKE_USER_CONTAINER');
assert.ok(expectedMode === 'fixed' || expectedMode === 'bug', 'EXPECT_MODE must be fixed or bug');

const observations = { mode: expectedMode, startedAt: new Date().toISOString(), steps: [] };

function note(step, data) {
  observations.steps.push({ at: new Date().toISOString(), step, ...data });
  console.log(step + (data ? ' ' + JSON.stringify(data) : ''));
}

function docker(...args) {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function mysql(sql) {
  return execFileSync('docker', ['exec', '-i', mysqlContainer, 'sh', '-c',
    'export MYSQL_PWD="$MYSQL_ROOT_PASSWORD"; exec mysql -uroot -BN'],
  { input: sql, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}

function redis(...args) {
  return docker('exec', redisContainer, 'redis-cli', ...args).trim();
}

async function call(route, { token, method = 'GET', body, expected = 0, httpStatus } = {}) {
  const response = await fetch(baseUrl + route, {
    method, signal: AbortSignal.timeout(45_000),
    headers: {
      ...(token ? { authorization: 'Bearer ' + token } : {}),
      ...(body ? { 'content-type': 'application/json' } : {})
    },
    body: body && JSON.stringify(body)
  });
  const result = await response.json();
  const codes = Array.isArray(expected) ? expected : [expected];
  assert.ok(codes.includes(result.code),
    `${method} ${route}: expected ${expected}, received ${result.code} (HTTP ${response.status} ${result.message})`);
  if (httpStatus !== undefined) assert.equal(response.status, httpStatus);
  return result.data;
}

async function until(label, probe, timeoutMs = 120_000) {
  const end = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < end) {
    try {
      const result = await probe();
      if (result) {
        console.log(label);
        return result;
      }
    } catch (error) {
      lastError = error;
    }
    await sleep(1000);
  }
  throw new Error(label + ' timed out' + (lastError ? ': ' + lastError.message : ''));
}

async function newUser() {
  const phone = '19' + String(randomInt(0, 1_000_000_000)).padStart(9, '0');
  const password = randomBytes(18).toString('hex');
  await call('/api/auth/register', { method: 'POST', body: { phone, password, nickname: 'Club name reviewer' } });
  const login = await call('/api/auth/login', { method: 'POST', body: { phone, password } });
  assert.ok(login.accessToken);
  const profile = await call('/user/api/user/profile', { token: login.accessToken });
  return { id: Number(profile.id), token: login.accessToken };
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

async function submitPassing(runner) {
  const submitted = await call('/record/api/records', { token: runner.token, method: 'POST', body: submission(12) });
  const record = await until(`record ${submitted.recordId} reached PASSED`, async () => {
    const detail = await call(`/record/api/records/${submitted.recordId}`, { token: runner.token });
    return detail.status === 2 && detail;
  });
  assert.ok(Number(record.verifiedDistanceKm) > 0 && Number(record.verifiedDistanceKm) < 9);
  return record;
}

async function clubBoard(runner) {
  const list = await call('/leaderboard/api/leaderboard/clubs?period=overall&size=20', { token: runner.token });
  return Array.isArray(list) ? list : [];
}

async function weeklyBoard(runner) {
  const list = await call('/leaderboard/api/leaderboard/clubs?period=weekly&size=20', { token: runner.token });
  return Array.isArray(list) ? list : [];
}

function expectedKm(record) {
  return Math.round(Number(record.verifiedDistanceKm) * 100) / 100;
}

async function waitClubEntry(runner, clubId, km, name, timeoutMs = 120_000) {
  return until(`club ${clubId} visible on overall board` + (name ? ` as ${name}` : ''), async () => {
    const board = await clubBoard(runner);
    const entry = board.find(e => Number(e.clubId) === clubId);
    if (!entry) return false;
    if (Math.abs(Number(entry.totalDistanceKm) - km) > 0.011) return false;
    if (name && entry.clubName !== name) return false;
    return entry;
  }, timeoutMs);
}

async function userInternalClubCounts() {
  const response = await fetch(userMetricsUrl, { signal: AbortSignal.timeout(10_000) });
  assert.ok(response.ok, `user metrics HTTP ${response.status}`);
  const text = await response.text();
  const counts = {};
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('http_server_requests_seconds_count{')) continue;
    const match = /uri="([^"]*\/internal\/clubs\/[^"]*)"/.exec(line);
    if (!match) continue;
    const value = Number(line.slice(line.lastIndexOf('}') + 1).trim());
    if (!Number.isFinite(value)) continue;
    counts[match[1]] = (counts[match[1]] ?? 0) + value;
  }
  return counts;
}

function delta(before, after, uri) {
  return +(after[uri] ?? 0) - (before[uri] ?? 0);
}

async function waitHealthy(container, timeoutMs = 120_000) {
  await until(`${container} healthy`, async () => {
    try {
      return docker('inspect', '-f', '{{.State.Health.Status}}', container) === 'healthy';
    } catch {
      return false;
    }
  }, timeoutMs);
}

try {
  const runnerA = await newUser();
  const runnerB = await newUser();
  const clubA = await call('/user/api/clubs', {
    token: runnerA.token, method: 'POST', body: { name: 'Alpha-' + randomBytes(4).toString('hex') }
  });
  const clubB = await call('/user/api/clubs', {
    token: runnerB.token, method: 'POST', body: { name: 'Beta-' + randomBytes(4).toString('hex') }
  });
  const clubAId = Number(clubA.id);
  const clubBId = Number(clubB.id);
  const clubAName = clubA.name;
  const clubBName = clubB.name;
  // Records use an activity time four minutes ago; backdate membership so it falls inside the club period.
  mysql(`UPDATE user_db.club_membership_period SET joined_at = joined_at - INTERVAL 1 DAY
    WHERE user_id IN (${runnerA.id}, ${runnerB.id}) AND ended_at IS NULL;`);
  note('created clubs', { clubAId, clubAName, clubBId, clubBName });

  // Warm the record-service datasource before the timed submit so a cold start does not trigger gateway 504.
  await until('record service warm', async () => {
    try {
      await call('/record/api/records/my', { token: runnerA.token });
      return true;
    } catch {
      return false;
    }
  }, 120_000);

  const recordA = await submitPassing(runnerA);
  const recordB = await submitPassing(runnerB);
  const kmA = expectedKm(recordA);
  const kmB = expectedKm(recordB);
  note('records passed', { recordA: recordA.id, recordB: recordB.id, kmA, kmB });

  await waitClubEntry(runnerA, clubAId, kmA, clubAName);
  await waitClubEntry(runnerB, clubBId, kmB, clubBName);
  await until('both clubs credited in independent leaderboard_db', () => {
    const rows = mysql(`SELECT COUNT(*) FROM leaderboard_db.club_distance_contribution
      WHERE status = 1 AND record_id IN (${recordA.id},${recordB.id});`);
    return Number(rows) === 2;
  });
  const dbRows = mysql(`SELECT record_id, club_id, distance_meters, status FROM leaderboard_db.club_distance_contribution
    WHERE record_id IN (${recordA.id},${recordB.id}) ORDER BY record_id;`);
  note('independent ledger anchors', { rows: dbRows });

  // Baseline: clear the isolated Redis completely, then restart only leaderboard-service.
  const redisBefore = { exists: redis('EXISTS', 'leaderboard:club:overall'), names: redis('HGETALL', 'leaderboard:club:names') };
  assert.equal(redisBefore.exists, '1');
  assert.ok(!redisBefore.names.includes('(empty'));
  const cleared = redis('FLUSHALL');
  assert.equal(cleared, 'OK');
  assert.equal(redis('EXISTS', 'leaderboard:overall'), '0');
  assert.equal(redis('EXISTS', 'leaderboard:club:overall'), '0');
  assert.equal(redis('EXISTS', 'leaderboard:club:names'), '0');
  note('cleared isolated redis', { container: redisContainer, existsOverall: redis('EXISTS', 'leaderboard:club:overall') });

  docker('restart', leaderboardContainer);
  const restartAt = Date.now();
  await waitHealthy(leaderboardContainer);
  note('restarted only leaderboard', { container: leaderboardContainer, healthWaitMs: Date.now() - restartAt });

  const rebuilt = await until('club score rebuilt from leaderboard_db after Redis clear', async () => {
    const board = await clubBoard(runnerA);
    const a = board.find(e => Number(e.clubId) === clubAId);
    const b = board.find(e => Number(e.clubId) === clubBId);
    return a && b && Math.abs(Number(a.totalDistanceKm) - kmA) <= 0.011
      && Math.abs(Number(b.totalDistanceKm) - kmB) <= 0.011 ? { a, b } : false;
  }, 180_000);
  const rebuildMs = Date.now() - restartAt;
  const nameAfterRebuild = rebuilt.a.clubName;
  note('rebuilt visible board', { rebuildMs, clubA: rebuilt.a, clubB: rebuilt.b });

  if (expectedMode === 'bug') {
    assert.equal(nameAfterRebuild, '跑团' + clubAId, 'expected baseline placeholder after Redis clear');
    assert.equal(rebuilt.b.clubName, '跑团' + clubBId, 'expected baseline placeholder after Redis clear');
    assert.equal(Number(rebuilt.a.totalDistanceKm), kmA);
    assert.equal(Number(rebuilt.b.totalDistanceKm), kmB);
    note('baseline reproduced', { fallbackNameA: nameAfterRebuild, fallbackNameB: rebuilt.b.clubName, scoresCorrect: true });
  } else {
    assert.equal(nameAfterRebuild, clubAName, 'cold-start recovery must restore user-service club name');
    assert.equal(rebuilt.b.clubName, clubBName, 'cold-start recovery must restore user-service club name');
    assert.equal(Number(rebuilt.a.totalDistanceKm), kmA);
    assert.equal(Number(rebuilt.b.totalDistanceKm), kmB);
    const cacheAfter = redis('HGET', 'leaderboard:club:names', String(clubAId));
    assert.equal(cacheAfter, clubAName);
    note('cold-start names restored', { clubA: rebuilt.a.clubName, clubB: rebuilt.b.clubName, cacheA: cacheAfter });

    // One batch names call + one batch member-counts call per visible board read, regardless of club count.
    const metricsBefore = await userInternalClubCounts();
    const boardOne = await clubBoard(runnerA);
    const metricsAfter = await userInternalClubCounts();
    const namesDelta = delta(metricsBefore, metricsAfter, '/internal/clubs/names');
    const countsDelta = delta(metricsBefore, metricsAfter, '/internal/clubs/member-counts');
    assert.equal(namesDelta, 1, 'one batch club-names call per board read');
    assert.equal(countsDelta, 1, 'one batch member-counts call per board read');
    const seenA = boardOne.find(e => Number(e.clubId) === clubAId);
    const seenB = boardOne.find(e => Number(e.clubId) === clubBId);
    assert.equal(seenA.clubName, clubAName);
    assert.equal(seenB.clubName, clubBName);
    note('batch call count warm read', {
      boardEntries: boardOne.length, distinctClubsOnBoard: new Set(boardOne.map(e => Number(e.clubId))).size,
      namesDelta, countsDelta,
      namesTotal: metricsAfter['/internal/clubs/names'] ?? 0,
      countsTotal: metricsAfter['/internal/clubs/member-counts'] ?? 0
    });

    // Rename is simulated on the authoritative user_db row (no public rename endpoint exists).
    const renamed = clubAName + '-renamed';
    mysql(`UPDATE user_db.running_club SET name = '${renamed}', updated_at = NOW() WHERE id = ${clubAId};`);
    const beforeRenameRead = await userInternalClubCounts();
    const boardAfterRename = await clubBoard(runnerA);
    const afterRenameRead = await userInternalClubCounts();
    const renameEntry = boardAfterRename.find(e => Number(e.clubId) === clubAId);
    assert.equal(renameEntry.clubName, renamed, 'rename must be reflected from user-service authority');
    assert.equal(Number(renameEntry.totalDistanceKm), kmA);
    assert.equal(redis('HGET', 'leaderboard:club:names', String(clubAId)), renamed);
    const renameNamesDelta = delta(beforeRenameRead, afterRenameRead, '/internal/clubs/names');
    const renameCountsDelta = delta(beforeRenameRead, afterRenameRead, '/internal/clubs/member-counts');
    assert.equal(renameNamesDelta, 1);
    assert.equal(renameCountsDelta, 1);
    note('rename reflected', {
      renamed, namesDelta: renameNamesDelta, countsDelta: renameCountsDelta,
      cached: redis('HGET', 'leaderboard:club:names', String(clubAId))
    });

    // User service temporarily unavailable: cached names survive and member counts degrade.
    docker('stop', userContainer);
    note('stopped user-service', { container: userContainer });
    try {
      await sleep(1000);
      const outageBoard = await until('board served while user-service is down', async () => {
        try {
          const list = await clubBoard(runnerA);
          return list.length > 0 && list;
        } catch (e) {
          return false;
        }
      }, 30_000);
      const outageA = outageBoard.find(e => Number(e.clubId) === clubAId);
      const outageB = outageBoard.find(e => Number(e.clubId) === clubBId);
      assert.equal(outageA.clubName, renamed, 'cached name survives outage');
      assert.equal(outageB.clubName, clubBName, 'cached name survives outage');
      assert.equal(Number(outageA.totalDistanceKm), kmA);
      assert.equal(Number(outageB.totalDistanceKm), kmB);
      assert.equal(Number(outageA.memberCount), 0, 'member count degrades to 0 during outage');
      note('outage with warm name cache', { outageA, outageB });

      const deletedNames = redis('DEL', 'leaderboard:club:names');
      assert.equal(deletedNames, '1');
      const outageColdBoard = await clubBoard(runnerA);
      const coldA = outageColdBoard.find(e => Number(e.clubId) === clubAId);
      const coldB = outageColdBoard.find(e => Number(e.clubId) === clubBId);
      assert.equal(coldA.clubName, '跑团' + clubAId, 'no cache and no user-service -> explicit placeholder');
      assert.equal(coldB.clubName, '跑团' + clubBId);
      assert.equal(Number(coldA.totalDistanceKm), kmA);
      assert.equal(Number(coldB.totalDistanceKm), kmB);
      note('outage with cold name cache', { coldA, coldB });
    } finally {
      docker('start', userContainer);
    }
    const recoverAt = Date.now();
    await waitHealthy(userContainer);
    const recoveredBoard = await until('names restored after user-service recovery', async () => {
      const list = await clubBoard(runnerA);
      const a = list.find(e => Number(e.clubId) === clubAId);
      const b = list.find(e => Number(e.clubId) === clubBId);
      return a && b && a.clubName === renamed && b.clubName === clubBName
        && Number(a.memberCount) > 0 && Number(b.memberCount) > 0 ? { a, b } : false;
    }, 120_000);
    note('recovered after outage', { recoveryWaitMs: Date.now() - recoverAt, recoveredA: recoveredBoard.a, recoveredB: recoveredBoard.b });

    // Dissolve the club (sole captain leaves). Historical board keeps the ledger name from running_club.
    await call(`/user/api/clubs/${clubAId}/leave`, { token: runnerA.token, method: 'POST' });
    const status = mysql(`SELECT status, member_count, name FROM user_db.running_club WHERE id = ${clubAId};`);
    assert.equal(status, `0\t0\t${renamed}`);
    const overallAfterDissolve = await clubBoard(runnerA);
    const weeklyAfterDissolve = await weeklyBoard(runnerA);
    const overallA = overallAfterDissolve.find(e => Number(e.clubId) === clubAId);
    const weeklyA = weeklyAfterDissolve.find(e => Number(e.clubId) === clubAId);
    assert.equal(overallA.clubName, renamed, 'dissolved club name still resolved from retained running_club row');
    assert.equal(Number(overallA.totalDistanceKm), kmA);
    assert.equal(weeklyA.clubName, renamed, 'historical weekly board also resolves retained row name');
    assert.equal(Number(weeklyA.totalDistanceKm), kmA);
    assert.equal(Number(overallA.memberCount), 0);
    note('dissolved club historical display', {
      runningClubRow: status, overallA, weeklyA,
      displayBasis: 'running_club row retained with status=0 and original name; summaries include dissolved rows'
    });

    const finalMetrics = await userInternalClubCounts();
    observations.summaryCalls = finalMetrics;
    note('user internal club calls total (process lifetime)', finalMetrics);
  }

  observations.finishedAt = new Date().toISOString();
  if (resultFile) writeFileSync(resultFile, JSON.stringify(observations, null, 2));
  console.log(expectedMode === 'bug' ? 'Baseline club-name fallback reproduced.' : 'Club name recovery, rename, outage recovery and dissolved-club display passed.');
} catch (error) {
  observations.error = String(error && error.stack || error);
  observations.finishedAt = new Date().toISOString();
  if (resultFile) writeFileSync(resultFile, JSON.stringify(observations, null, 2));
  throw error;
}
