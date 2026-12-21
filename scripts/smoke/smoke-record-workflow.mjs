import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const baseUrl = process.env.BASE_URL ?? 'http://127.0.0.1:8080';
const mysqlContainer = process.env.SMOKE_MYSQL_CONTAINER;
const postgisContainer = process.env.SMOKE_POSTGIS_CONTAINER;
const faultMode = process.env.SMOKE_FAULTS === 'true';
const appealRecovery = process.env.SMOKE_APPEAL_RECOVERY === 'true';
const advanced = process.env.SMOKE_ADVANCED === 'true';
const segmentId = randomInt(1_000_000_000, 2_000_000_000);
const leaderboardSchema = advanced ? 'leaderboard_db' : 'record_db';
const leaderboardMetricsUrl = process.env.SMOKE_LEADERBOARD_METRICS_URL
  ?? 'http://127.0.0.1:8084/actuator/prometheus';
const faultRecord = process.env.SMOKE_RECORD_CONTAINER;
const faultBroker = process.env.SMOKE_BROKER_CONTAINER;
const faultVerify = process.env.SMOKE_VERIFY_CONTAINER;
assert.ok(mysqlContainer && postgisContainer,
  'Use a disposable Compose stack and set SMOKE_MYSQL_CONTAINER and SMOKE_POSTGIS_CONTAINER');
assert.ok(!faultMode || (faultRecord && faultBroker),
  'Fault mode requires SMOKE_RECORD_CONTAINER and SMOKE_BROKER_CONTAINER for the disposable stack');
assert.ok(!appealRecovery || (faultRecord && faultVerify),
  'Appeal recovery requires SMOKE_RECORD_CONTAINER and SMOKE_VERIFY_CONTAINER for the disposable stack');

function mysql(sql) {
  const options = { input: sql, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] };
  return execFileSync('docker', ['exec', '-i', mysqlContainer, 'sh', '-c',
    'export MYSQL_PWD="$MYSQL_ROOT_PASSWORD"; exec mysql -uroot -BN'], options).trim();
}

function seedRoad() {
  const schema = readFileSync(new URL('../mapmatch/road_schema.sql', import.meta.url), 'utf8');
  const fixture = `
    INSERT INTO road_edge (osm_way_id, name, highway_type, road_level, geom)
    SELECT -40, 'Workflow smoke', 'residential', 4,
           ST_GeomFromText('LINESTRING(121.5 31.19, 121.5 31.24)',4326)
    WHERE NOT EXISTS (SELECT 1 FROM road_edge WHERE osm_way_id = -40);
    COMMENT ON TABLE road_edge IS 'sports-dataset:workflow-fixture-v1';
    INSERT INTO segment (id, name, sport_type, distance_m, geom)
    SELECT ${segmentId}, 'Workflow smoke segment', 1, ST_Length(geom::geography), geom
    FROM (SELECT ST_GeomFromText('LINESTRING(121.5 31.2, 121.5 31.2043112)',4326) AS geom) fixture
    ON CONFLICT (id) DO NOTHING;
  `;
  postgis(schema + '\n' + fixture);
}

function postgis(sql) {
  return execFileSync('docker', ['exec', '-i', postgisContainer, 'psql', '-U', 'postgres', '-d', 'road_db',
    '-v', 'ON_ERROR_STOP=1', '-Atq'], { input: sql, encoding: 'utf8' }).trim();
}

async function call(route, { token, method = 'GET', body, expected = 0, httpStatus } = {}) {
  const response = await fetch(baseUrl + route, {
    method, signal: AbortSignal.timeout(15_000),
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

async function until(label, probe) {
  const end = Date.now() + 120_000;
  while (Date.now() < end) {
    const result = await probe();
    if (result) {
      console.log(label);
      return result;
    }
    await sleep(1000);
  }
  throw new Error(label + ' timed out');
}

async function newUser(admin = false) {
  const phone = '19' + String(randomInt(0, 1_000_000_000)).padStart(9, '0');
  const password = randomBytes(18).toString('hex');
  const body = { phone, password };
  await call('/api/auth/register', { method: 'POST', body: { ...body, nickname: admin ? 'Workflow reviewer' : 'Workflow runner' } });
  if (admin) mysql(`UPDATE user_db.user SET role = 'ADMIN' WHERE phone = '${phone}';`);
  const login = await call('/api/auth/login', { method: 'POST', body });
  assert.ok(login.accessToken);
  const id = Number(mysql(`SELECT id FROM user_db.user WHERE phone = '${phone}';`));
  assert.ok(Number.isSafeInteger(id) && id > 0);
  return { id, token: login.accessToken };
}

function submission(metersPerSample, start = Date.now() - 240_000) {
  return { requestId: randomUUID(), sportType: 1, distance: 9, points: Array.from({ length: 41 }, (_, seq) => ({
    seq, lat: Number((31.2 + seq * metersPerSample / 111_320).toFixed(7)), lng: 121.5, ts: start + seq * 5000
  })) };
}

const detail = (runner, id) => call('/record/api/records/' + id, { token: runner.token });
const waitStatus = (runner, id, status) => until(`record ${id} reached status ${status}`, async () => {
  const record = await detail(runner, id);
  return record.status === status && record;
});

async function waitNotification(runner, recordId, type, title) {
  await until(`record ${recordId} notification ${type}`, async () => {
    const page = await call('/user/api/notifications', { token: runner.token });
    return page.records.some(item => Number(item.sourceId) === recordId && item.type === type
      && (!title || item.title.includes(title)));
  });
}

async function score(runner) {
  const list = await call('/leaderboard/api/leaderboard?type=overall', { token: runner.token });
  return Number(list.find(item => Number(item.userId) === runner.id)?.distance ?? 0);
}

async function projectionCount() {
  const response = await fetch(leaderboardMetricsUrl, { signal: AbortSignal.timeout(15_000) });
  assert.ok(response.ok, `Could not read leaderboard metrics: HTTP ${response.status}`);
  const metrics = await response.text();
  const sample = /^leaderboard_record_projection_delay_seconds_count(?:\{[^}]*\})?\s+(\S+)/m.exec(metrics);
  assert.ok(sample, 'Leaderboard projection timer is missing from the disposable stack');
  const observed = Number(sample[1]);
  assert.ok(Number.isSafeInteger(observed) && observed >= 0);
  return observed;
}

async function projectionBaseline() {
  let previous;
  let quietSince;
  return until('projection counter settled before late replay', async () => {
    const pending = Number(mysql(`SELECT COUNT(*) FROM record_db.record_event_outbox
      WHERE delivery_status = 'PENDING' AND event_type IN
        ('RECORD_STATUS_CHANGED', 'RECORD_VISIBILITY_CHANGED', 'CLUB_CONTRIBUTION_CHANGED');`));
    const current = await projectionCount();
    if (pending || current !== previous) {
      previous = current;
      quietSince = Date.now();
    }
    return !pending && Date.now() - quietSince >= 2000 ? { count: current } : false;
  });
}

async function verifySubmissionAndLikes(runner, witness, input, recordId) {
  await call('/record/api/records', {
    token: runner.token, method: 'POST', body: { ...input, distance: 10 }, expected: 3008, httpStatus: 409
  });
  const second = await call('/record/api/records', { token: witness.token, method: 'POST', body: input });
  assert.notEqual(second.recordId, recordId);
  await waitStatus(witness, second.recordId, 2);
  await call('/record/api/records/' + second.recordId, { token: witness.token, method: 'DELETE' });
  const path = `/record/api/records/${recordId}/like`;
  for (let i = 0; i < 2; i++) {
    const like = await call(path, { token: witness.token, method: 'POST', body: {} });
    assert.equal(like.likeCount, 1);
    assert.equal(like.liked, true);
  }
  const removed = await call(path, { token: witness.token, method: 'DELETE' });
  assert.equal(removed.likeCount, 0);
  const queried = await call('/record/api/records/likes/batch', {
    token: witness.token, method: 'POST', body: [recordId]
  });
  assert.equal(queried[0].likeCount, 0);
  assert.equal(queried[0].liked, false);
  console.log('Scoped submission keys and durable like/cancel passed.');
}

async function verifyClubRoles(founder, newCaptain) {
  const club = await call('/user/api/clubs', {
    token: founder.token, method: 'POST', body: { name: 'Smoke ' + randomBytes(5).toString('hex') }
  });
  const myClub = actor => call('/user/api/clubs/my', { token: actor.token });
  assert.equal((await myClub(founder)).memberRole, 'CAPTAIN');
  await call(`/user/api/clubs/${club.id}/join`, { token: newCaptain.token, method: 'POST' });
  assert.equal((await myClub(newCaptain)).memberRole, 'MEMBER');
  await call(`/user/api/clubs/${club.id}/transfer-captain?targetUserId=${newCaptain.id}`, {
    token: founder.token, method: 'POST'
  });
  const oldMembership = await myClub(founder);
  const newMembership = await myClub(newCaptain);
  assert.equal(oldMembership.memberRole, 'MEMBER');
  assert.equal(newMembership.memberRole, 'CAPTAIN');
  assert.equal(Number(newMembership.creatorId), founder.id);
  console.log('Club captain transfer preserves creator identity and exposes actual member roles.');
  return Number(club.id);
}

async function verifyHistoricalClubSettlement(previousClubId) {
  const runner = await newUser();
  const currentOwner = await newUser();
  const currentClub = await call('/user/api/clubs', {
    token: currentOwner.token, method: 'POST', body: { name: 'Smoke ' + randomBytes(5).toString('hex') }
  });
  assert.ok(Number.isSafeInteger(previousClubId) && Number.isSafeInteger(runner.id));
  const membership = (clubId, action) => call(`/user/api/clubs/${clubId}/${action}`, {
    token: runner.token, method: 'POST'
  });
  await membership(previousClubId, 'join');
  const seeded = mysql(`UPDATE user_db.club_membership_period SET joined_at = NOW(3) - INTERVAL 15 DAY
    WHERE user_id = ${runner.id} AND club_id = ${previousClubId} AND ended_at IS NULL; SELECT ROW_COUNT();`);
  assert.equal(Number(seeded), 1);
  await membership(previousClubId, 'leave');
  await membership(currentClub.id, 'join');
  const activity = submission(12, Date.now() - 8 * 24 * 60 * 60 * 1000);
  const record = await call('/record/api/records', { token: runner.token, method: 'POST', body: activity });
  assert.ok(Number.isSafeInteger(record.recordId));
  await waitStatus(runner, record.recordId, 2);
  await until('offline activity credited to its historical club and week', () => mysql(`
    SELECT COUNT(*) FROM ${leaderboardSchema}.club_distance_contribution c
    JOIN record_db.sport_record r ON r.id = c.record_id
    WHERE c.record_id = ${record.recordId} AND c.club_id = ${previousClubId} AND c.status = 1
      AND c.distance_meters = r.verified_distance_km * 1000
      AND c.week_start = DATE_SUB(DATE(r.start_time), INTERVAL WEEKDAY(r.start_time) DAY)
      AND c.week_start < DATE_SUB(CURDATE(), INTERVAL WEEKDAY(CURDATE()) DAY);`) === '1');
}

async function verifySegmentAndPrivacy(runner, witness, slowerId, fasterId) {
  const leaderboard = '/leaderboard/api/leaderboard/segments/' + segmentId;
  const ownEffort = async (path, user = runner) => (await call(path, { token: user.token }))
    .find(effort => Number(effort.userId) === user.id);
  const waitForEffort = (id, path = leaderboard, user = runner) => until(`segment ranks verified record ${id}`, async () => {
    const effort = await ownEffort(path, user);
    return effort && Number(effort.recordId) === id && effort.verified && effort.segmentVersion === 1;
  });
  await waitForEffort(fasterId);
  const visibility = `/record/api/records/${fasterId}/visibility?visibility=`;
  await call(visibility + 2, { token: runner.token, method: 'PATCH' });
  await call(`/record/api/records/${fasterId}/points`, { token: witness.token, expected: 1002, httpStatus: 403 });
  await waitForEffort(slowerId);
  await call(visibility + 0, { token: runner.token, method: 'PATCH' });
  await waitForEffort(fasterId);
  await call('/record/api/records/' + fasterId, { token: runner.token, method: 'DELETE' });
  await waitForEffort(slowerId);

  const versions = () => call(`/mapmatch/segments/${segmentId}/versions`, { token: runner.token });
  postgis(`UPDATE segment SET name = 'Renamed smoke segment' WHERE id = ${segmentId};`);
  assert.deepEqual(await versions(), [1]);
  postgis(`UPDATE segment SET distance_m = distance_m + 0.01 WHERE id = ${segmentId};`);
  assert.deepEqual(await versions(), [2, 1]);
  assert.equal(await ownEffort(leaderboard), undefined);
  const history = leaderboard + '?version=1';
  await waitForEffort(slowerId, history);

  const slowerVisibility = `/record/api/records/${slowerId}/visibility?visibility=`;
  await call(slowerVisibility + 2, { token: runner.token, method: 'PATCH' });
  await until('private record withdrawn from history', async () => !await ownEffort(history));
  await call(slowerVisibility + 0, { token: runner.token, method: 'PATCH' });
  await waitForEffort(slowerId, history);
  assert.equal(await ownEffort(leaderboard), undefined);

  const offline = await call('/record/api/records', { token: witness.token, method: 'POST',
    body: submission(12, Date.now() - 60 * 60 * 1000) });
  await waitStatus(witness, offline.recordId, 2);
  await waitForEffort(offline.recordId, history, witness);
  assert.equal(await ownEffort(leaderboard, witness), undefined);
  await call('/record/api/records/' + offline.recordId, { token: witness.token, method: 'DELETE' });
  await until('deleted offline record withdrawn from history', async () => !await ownEffort(history, witness));
}

function docker(...args) {
  return execFileSync('docker', args, { encoding: 'utf8' }).trim();
}

async function verifyRecovery(runner) {
  const count = Number(process.env.SMOKE_BACKLOG ?? 101);
  assert.ok(Number.isInteger(count) && count >= 1 && count <= 300);
  const ids = [];
  let killed = false;
  docker('pause', faultBroker);
  try {
    while (ids.length < count) {
      const batch = Array.from({ length: Math.min(6, count - ids.length) }, () =>
        call('/record/api/records', { token: runner.token, method: 'POST', body: submission(12) }));
      ids.push(...(await Promise.all(batch)).map(record => record.recordId));
    }
    const records = ids.join(',');
    assert.match(records, /^\d+(,\d+)*$/);
    const pending = mysql(`SELECT COUNT(*) FROM record_db.record_event_outbox
      WHERE record_id IN (${records}) AND event_type = 'SUBMITTED' AND delivery_status = 'PENDING';`);
    assert.equal(Number(pending), count);
    docker('kill', faultRecord);
    killed = true;
  } finally {
    docker('unpause', faultBroker);
    if (killed) docker('start', faultRecord);
  }
  const records = ids.join(',');
  await until(`record process restarted and ${count} persisted submissions completed`, () => {
    const advanced = mysql(`SELECT COUNT(*) FROM record_db.sport_record
      WHERE id IN (${records}) AND status = 2;`);
    return Number(advanced) === count;
  });
  await until(`all ${count} recovered records projected once`, () => {
    const active = mysql(`SELECT COUNT(*) FROM ${leaderboardSchema}.leaderboard_contribution
      WHERE record_id IN (${records}) AND status = 0;`);
    return Number(active) === count;
  });
  const verifiedDistance = Number(mysql(`SELECT COALESCE(SUM(verified_distance_km), 0)
    FROM record_db.sport_record WHERE id IN (${records});`));
  assert.ok(Number.isFinite(verifiedDistance) && verifiedDistance > 0);
  await until(`recovered leaderboard score equals ${verifiedDistance} km of verified distance`,
    async () => Math.abs(await score(runner) - verifiedDistance) < 1e-6);
}

async function verifyAppealRecovery(admin) {
  const runner = await newUser();
  const activity = submission(35, Date.now() - 120 * 86_400_000);
  const { recordId: id } = await call('/record/api/records', { token: runner.token, method: 'POST', body: activity });
  assert.ok(Number.isSafeInteger(id));
  await waitStatus(runner, id, 3);
  const reason = 'First reason persisted before dispatch';
  const appealPath = `/record/api/records/${id}/appeal`;
  const request = { token: runner.token, method: 'POST', body: { recordId: id, reason } };
  let recordStopped = false;
  docker('stop', '--time', '3', faultVerify);
  try {
    mysql(`UPDATE record_db.sport_record SET initial_verdict_visible_at =
      CURRENT_TIMESTAMP(3) - INTERVAL 14 DAY + INTERVAL 15 SECOND WHERE id = ${id};`);
    const accepted = await call(appealPath, request);
    assert.equal(accepted.id ?? null, null);
    assert.equal(accepted.status, 0);
    assert.equal(accepted.reason, reason);
    await call(`/record/api/records/${id}`, { token: runner.token, method: 'DELETE', expected: 3003 });
    await until('appeal deadline passed with a committed unarchived acceptance', () => mysql(`
      SELECT COUNT(*) FROM record_db.sport_record r JOIN record_db.record_event_outbox o ON o.record_id = r.id
      WHERE r.id = ${id} AND r.status = 4 AND r.archived = 0
        AND r.initial_verdict_visible_at <= CURRENT_TIMESTAMP(3) - INTERVAL 14 DAY
        AND o.event_type = 'APPEAL_CREATE' AND o.delivery_status = 'PENDING' AND o.attempts > 0;`) === '1');
    assert.equal(mysql(`SELECT COUNT(*) FROM verify_db.appeal WHERE record_id = ${id};`), '0');
    docker('kill', faultRecord);
    recordStopped = true;
    docker('start', faultVerify);
    docker('start', faultRecord);
    recordStopped = false;
  } finally {
    docker('start', faultVerify);
    if (recordStopped) docker('start', faultRecord);
  }
  const appealId = await until('restarted record service delivered one persisted appeal creation', () =>
    mysql(`SELECT a.id FROM verify_db.appeal a JOIN record_db.record_event_outbox o ON o.record_id = a.record_id
      WHERE a.record_id = ${id} AND o.event_type = 'APPEAL_CREATE' AND o.delivery_status = 'SENT';`) || false);
  assert.match(appealId, /^\d+$/);
  const retry = await call(appealPath, { ...request, body: { recordId: id, reason: 'Different retry text' } });
  assert.equal(Number(retry.id), Number(appealId));
  assert.equal(retry.reason, reason);
  assert.equal(mysql(`SELECT COUNT(*) FROM verify_db.appeal WHERE record_id = ${id};`), '1');
  await call(`/admin/api/appeals/${appealId}/review`, {
    token: admin.token, method: 'POST',
    body: { operator: 'workflow-smoke', pass: true, recheckResult: 'Recovered appeal approved' }
  });
  await until('review completed and the old trajectory was archived', () => mysql(`
    SELECT COUNT(*) FROM record_db.sport_record WHERE id = ${id} AND status = 5 AND archived = 1;`) === '1');
  const evidence = await call(`/record/api/records/${id}/verify-result`, { token: runner.token });
  assert.ok(evidence.ruleHits);
  await call(`/record/api/records/${id}`, { token: runner.token, method: 'DELETE' });
}

async function measureLifecycle(count) {
  assert.ok(Number.isInteger(count) && count >= 2 && count <= 500);
  const runner = await newUser();
  const samples = new Map();
  let next = 0;
  const started = Date.now();
  const input = async () => {
    while (next < count) {
      const offset = next++;
      const before = Date.now();
      const result = await call('/record/api/records', {
        token: runner.token, method: 'POST', body: submission(offset % 2 === 0 ? 12 : 35)
      });
      assert.ok(Number.isSafeInteger(result.recordId));
      const acceptedAt = Date.now();
      samples.set(result.recordId, { acceptedAt, requestMs: acceptedAt - before,
        expected: offset % 2 === 0 ? 2 : 3 });
    }
  };
  const ingress = Promise.all(Array.from({ length: 6 }, input));
  await ingress;
  const lastAccept = Date.now();
  const ids = Array.from(samples.keys()).join(',');
  await until('mixed sample reached the intended terminal states and projections', () => {
    const rows = mysql(`SELECT r.id, r.status, CASE WHEN c.record_id IS NULL THEN 0 ELSE 1 END
      FROM record_db.sport_record r LEFT JOIN ${leaderboardSchema}.leaderboard_contribution c ON c.record_id=r.id AND c.status=0
      WHERE r.id IN (${ids});`);
    const observed = Date.now();
    for (const row of rows.split('\n')) {
      const [id, status, projected] = row.split(/\s+/).map(Number);
      const sample = samples.get(id);
      if (!sample || status !== sample.expected) continue;
      sample.decidedAt ??= observed;
      if (projected) sample.projectedAt ??= observed;
    }
    return Array.from(samples.values()).every(sample => sample.decidedAt &&
      (sample.expected !== 2 || sample.projectedAt));
  });
  const all = Array.from(samples.values());
  const passed = all.filter(s => s.expected === 2);
  const p95 = values => values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1];
  console.log(JSON.stringify({
    sample: count, passed: passed.length, rejected: count - passed.length, concurrency: 6,
    admissionPerSecond: +(count * 1000 / (lastAccept - started)).toFixed(2),
    p95HttpAcceptMs: p95(all.map(s => s.requestMs)),
    p95AcceptToObservedVerdictUpperBoundMs: p95(all.map(s => s.decidedAt - s.acceptedAt)),
    p95AcceptToObservedProjectionUpperBoundMs: p95(passed.map(s => s.projectedAt - s.acceptedAt)),
    pollingCaveat: 'DB polling begins after submissions complete. Phase observations are upper bounds, not saturation throughput.'
  }));
}

seedRoad();
await call('/record/api/records/my', { expected: 1001, httpStatus: 401 });
const runner = await newUser();
const admin = await newUser(true);
const passedInput = submission(12);
if (advanced) {
  const match = await call('/mapmatch/match', { token: runner.token, method: 'POST', body: { points: passedInput.points } });
  assert.equal(match.roadDatasetVersion, 'workflow-fixture-v1');
}
const post = { token: runner.token, method: 'POST', body: passedInput };
const passed = await call('/record/api/records', post);
const passRecord = await waitStatus(runner, passed.recordId, 2);
assert.equal(Number(passRecord.distance), 9);
assert.ok(Number(passRecord.verifiedDistanceKm) > 0 && Number(passRecord.verifiedDistanceKm) < 9);
await waitNotification(runner, passed.recordId, 'RECORD_VERIFIED');
await until('rank uses verified mileage', async () => Math.abs(await score(runner) - Number(passRecord.verifiedDistanceKm)) < 1e-6);
const replay = await call('/record/api/records', {
  token: runner.token, method: 'POST', body: passedInput, expected: 3004
});
assert.equal(replay.recordId, passed.recordId);
if (advanced) {
  const concurrentInput = submission(12);
  const submit = () => call('/record/api/records', { ...post, body: concurrentInput, expected: [0, 3004] });
  const [first, second] = await Promise.all([submit(), submit()]);
  assert.equal(first.recordId, second.recordId);
  assert.notEqual(first.recordId, passed.recordId);
  await waitStatus(runner, first.recordId, 2);
  await call(`/record/api/records/${first.recordId}`, { token: runner.token, method: 'DELETE' });
  assert.equal(Number(passRecord.verifiedDurationSeconds), 200);
  assert.equal(Number(passRecord.validCoverageRatio), 1.0);
  const verification = await call(`/record/api/records/${passed.recordId}/verify-result`, { token: runner.token });
  const evidence = JSON.parse(verification.ruleHits);
  assert.ok(evidence.engineVersion && evidence.ruleSnapshot && evidence.ruleVersion);
  assert.equal(evidence.roadDatasetVersion, 'workflow-fixture-v1');
  assert.equal(evidence.ruleOutcomes.R5_OFFROAD, 'NO_HIT');
  await verifySubmissionAndLikes(runner, admin, passedInput, passed.recordId);
}

const offlineStart = advanced ? Date.now() - 35 * 24 * 60 * 60 * 1000 : undefined;
const rejected = await call('/record/api/records', { token: runner.token, method: 'POST', body: submission(35, offlineStart) });
await waitStatus(runner, rejected.recordId, 3);
let transferredClubId;
if (advanced) {
  const stats = await call('/record/api/records/my/stats', { token: runner.token });
  assert.equal(Number(stats.totalCount), 2);
  assert.equal(Number(stats.passCount), 1);
  assert.equal(Number(stats.totalDistance), Number(passRecord.verifiedDistanceKm));
  assert.equal(Object.keys(stats.dailyDistances).length, 30);
  const dailyDistance = Object.values(stats.dailyDistances).reduce((sum, daily) => sum + Number(daily), 0);
  assert.ok(Math.abs(dailyDistance - Number(passRecord.verifiedDistanceKm)) < 1e-6);
  transferredClubId = await verifyClubRoles(runner, admin);
}
await waitNotification(runner, rejected.recordId, 'RECORD_REJECTED');
const appeal = await call(`/record/api/records/${rejected.recordId}/appeal`, {
  token: runner.token, method: 'POST', body: {
    recordId: rejected.recordId, userId: runner.id, reason: 'Automated workflow replay'
  }
});
await waitStatus(runner, rejected.recordId, 4);
const reviewPath = `/admin/api/appeals/${appeal.id}/review`;
const review = { operator: 'workflow-smoke', pass: true, recheckResult: 'Approved in disposable fixture' };
await call(reviewPath, { token: runner.token, method: 'POST', body: review, expected: 1002, httpStatus: 403 });
await call(reviewPath, { token: admin.token, method: 'POST', body: review });
const reconsidered = await waitStatus(runner, rejected.recordId, 5);
await waitNotification(runner, rejected.recordId, 'RECORD_VERIFIED', '申诉');
const passAndAppeal = Number(passRecord.verifiedDistanceKm) + Number(reconsidered.verifiedDistanceKm);
await until('appeal creates exactly one contribution', async () => Math.abs(await score(runner) - passAndAppeal) < 1e-6);
if (faultMode) {
  assert.ok(Number.isSafeInteger(rejected.recordId));
  const selection = `record_id = ${rejected.recordId} AND record_status = 3 AND event_type = 'RECORD_STATUS_CHANGED'`;
  const eventId = mysql(`SELECT event_id FROM record_db.record_event_outbox WHERE ${selection};`);
  assert.match(eventId, /^[0-9a-f-]{36}$/);
  const beforeReplay = await projectionBaseline();
  const requeued = mysql(`UPDATE record_db.record_event_outbox
    SET delivery_status = 'PENDING', attempts = 0, next_attempt_at = CURRENT_TIMESTAMP(3)
    WHERE event_id = '${eventId}' AND delivery_status = 'SENT';
    SELECT ROW_COUNT();`);
  assert.equal(Number(requeued), 1);
  await until('late rejection replay sent with original event ID', () =>
    mysql(`SELECT delivery_status FROM record_db.record_event_outbox WHERE event_id = '${eventId}';`) === 'SENT');
  // Only run on a quiet disposable stack. The aggregate timer advances after projection success,
  // but it does not acknowledge an individual event ID or the separate notification consumer.
  await until('leaderboard consumer completed a projection after replay',
    async () => await projectionCount() > beforeReplay.count);
  assert.equal((await detail(runner, rejected.recordId)).status, 5);
  assert.ok(Math.abs(await score(runner) - passAndAppeal) < 1e-6);
  const page = await call('/user/api/notifications', { token: runner.token });
  const notices = page.records.filter(item => Number(item.sourceId) === rejected.recordId
    && ['RECORD_VERIFIED', 'RECORD_REJECTED'].includes(item.type));
  assert.deepEqual(notices.map(item => item.type), ['RECORD_VERIFIED', 'RECORD_REJECTED']);
  console.log('Replay preserved the current verdict, score and stored notification order (aggregate projection fence).');
}
if (advanced) await verifySegmentAndPrivacy(runner, admin, passed.recordId, rejected.recordId);
for (const record of (advanced ? [passed] : [passed, rejected])) {
  const route = '/record/api/records/' + record.recordId;
  await call(route, { token: runner.token, method: 'DELETE' });
  await call(route, { token: runner.token, expected: 3001, httpStatus: 404 });
}
await until('deletion retracts both contributions', async () => await score(runner) === 0);
if (faultMode) await verifyRecovery(runner);
if (process.env.SMOKE_LOAD_COUNT) await measureLifecycle(Number(process.env.SMOKE_LOAD_COUNT));
if (advanced) await verifyHistoricalClubSettlement(transferredClubId);
if (appealRecovery) await verifyAppealRecovery(admin);
console.log('Authenticated record workflow passed.');
