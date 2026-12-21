#!/usr/bin/env node
/**
 * Switch the gateway-visible Nacos instance name to one concrete leaderboard instance.
 *
 * The running leaderboard pods register under their own names (e.g. leaderboard-current,
 * leaderboard-rollback).  Gateway routes lb://leaderboard-service to the persistent,
 * non-ephemeral pointer instance kept under the name "leaderboard-service".
 *
 * Usage:
 *   node scripts/leaderboard/nacos-pointer.mjs list  [--nacos URL] [--service NAME]
 *   node scripts/leaderboard/nacos-pointer.mjs set   --target HOST:PORT [--nacos URL] [--service NAME]
 *   node scripts/leaderboard/nacos-pointer.mjs delete [--nacos URL] [--service NAME]
 *
 * `set` registers the new pointer first and only then removes the old pointer, so a
 * failed registration leaves the old route intact (in-progress switches are not outages).
 * Both instances must read/write the same projection state (same leaderboard_db + Redis
 * + consumer group) before a rollback can be a pure traffic-pointer change.
 */
function arg(name, fallback) {
  const index = process.argv.indexOf('--' + name);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}

const command = process.argv[2] || 'list';
const nacos = String(arg('nacos', process.env.NACOS_URL || 'http://127.0.0.1:8848')).replace(/\/$/, '');
const service = arg('service', process.env.LEADERBOARD_POINTER_SERVICE || 'leaderboard-service');
const port = Number(arg('port', process.env.LEADERBOARD_INSTANCE_PORT || '8084'));

async function hosts() {
  const response = await fetch(`${nacos}/nacos/v1/ns/instance/list?serviceName=${encodeURIComponent(service)}`, {
    signal: AbortSignal.timeout(15_000)
  });
  if (!response.ok) throw new Error(`Nacos instance list failed: HTTP ${response.status} ${await response.text()}`);
  return (await response.json()).hosts ?? [];
}

async function waitForHosts(ready) {
  const deadline = Date.now() + 30_000;
  let list = await hosts();
  while (!ready(list) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 500));
    list = await hosts();
  }
  return list;
}

async function action(method, ip, p) {
  const params = new URLSearchParams({ serviceName: service, ip, port: String(p) });
  params.set('groupName', 'DEFAULT_GROUP');
  params.set('clusterName', 'DEFAULT');
  params.set('ephemeral', 'false');
  if (method === 'POST') {
    params.set('enabled', 'true');
    params.set('healthy', 'true');
    params.set('weight', '1');
  }
  const response = await fetch(`${nacos}/nacos/v1/ns/instance?${params}`, {
    method, signal: AbortSignal.timeout(15_000)
  });
  const text = (await response.text()).trim();
  if (!response.ok || (text && !/^ok$/i.test(text))) {
    throw new Error(`Nacos ${method} instance failed: HTTP ${response.status} ${text}`);
  }
}

function print(list) {
  console.log(JSON.stringify({
    nacos, service,
    hosts: list.map(host => ({
      ip: host.ip, port: Number(host.port), healthy: host.healthy === true,
      enabled: host.enabled === true, ephemeral: host.ephemeral, weight: host.weight
    }))
  }, null, 2));
}

if (command === 'list') {
  print(await hosts());
} else if (command === 'delete') {
  const current = await hosts();
  for (const host of current) await action('DELETE', host.ip, Number(host.port));
  console.log(`Deleted ${current.length} pointer instance(s) for ${service}.`);
} else if (command === 'set') {
  const target = String(arg('target', ''));
  const match = /^([^:]+):(\d+)$/.exec(target);
  if (!match) throw new Error('set requires --target HOST:PORT');
  const ip = match[1];
  const targetPort = Number(match[2] || port);
  const matchesTarget = host => host.ip === ip && Number(host.port) === targetPort;
  const isReadyTarget = host => matchesTarget(host) && host.healthy === true && host.enabled === true;
  const before = await hosts();
  if (!before.some(matchesTarget)) await action('POST', ip, targetPort);

  const targetIsReady = list => list.some(isReadyTarget);
  const ready = await waitForHosts(targetIsReady);
  if (!targetIsReady(ready)) {
    print(ready);
    throw new Error(`pointer ${ip}:${targetPort} did not become healthy and enabled; old pointer(s) were kept`);
  }

  for (const host of before) {
    if (matchesTarget(host)) continue;
    await action('DELETE', host.ip, Number(host.port));
  }
  const targetIsOnlyHost = list => list.length === 1 && list.some(isReadyTarget);
  const current = await waitForHosts(targetIsOnlyHost);
  print(current);
  if (!targetIsOnlyHost(current)) {
    throw new Error(`pointer ${ip}:${targetPort} did not become the only healthy and enabled target`);
  }
  console.log(`Pointer ${service} now targets ${ip}:${targetPort}.`);
} else {
  throw new Error(`Unknown command ${command}. Use list|set|delete.`);
}
