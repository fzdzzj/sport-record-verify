#!/usr/bin/env bash
# 在应用所在的 Compose 网络内验证 NameServer 路由和消息收发。
set -euo pipefail

root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$root_dir"
compose=(docker compose -f docker-compose.yml -f docker-compose.services.yml "$@")

"${compose[@]}" up -d --wait --wait-timeout 180 rocketmq-namesrv rocketmq-broker
"${compose[@]}" run --rm -T --no-deps --entrypoint bash rocketmq-namesrv -s <<'SMOKE'
set -euo pipefail

namesrv=rocketmq-namesrv:9876
expected_broker=rocketmq-broker:10911
run_id="$(cat /proc/sys/kernel/random/uuid)"
topic="sports-compose-smoke-$run_id"
payload="sports-compose-round-trip-$run_id"

mqadmin() {
  timeout 25s sh ./mqadmin "$@" -n "$namesrv"
}

expect_route() {
  local route_topic="$1" route=''
  for attempt in {1..10}; do
    route="$(mqadmin topicRoute -l -t "$route_topic" 2>&1)" || true
    # RocketMQ 5.2.0 的列表格式通过 {0=地址} 显示单主节点。
    if grep -Fq "{0=$expected_broker}" <<< "$route"; then
      printf 'NameServer 路由 [%s] = %s\n' "$route_topic" "$expected_broker"
      return 0
    fi
    if grep -Fq '{0=' <<< "$route"; then
      break
    fi
    sleep 2
  done
  printf 'NameServer 未公布预期的 Broker 路由 %s [%s]\n%s\n' "$expected_broker" "$route_topic" "$route" >&2
  return 1
}

cleanup_topic() {
  local result
  result="$(mqadmin deleteTopic -c DefaultCluster -t "$topic" 2>&1)" || true
  if grep -Fq "delete topic [$topic] from NameServer success." <<< "$result"; then
    printf '已清理探测主题 [%s]\n' "$topic"
  else
    printf '探测主题清理未确认 [%s]\n%s\n' "$topic" "$result" >&2
  fi
}

# 开启自动创建 Topic 的 Broker 会先注册内置主题 TBW102。
expect_route TBW102
trap cleanup_topic EXIT
mqadmin updateTopic -b "$expected_broker" -t "$topic" -r 1 -w 1
expect_route "$topic"

sent="$(mqadmin sendMessage -t "$topic" -p "$payload" -c VERIFIED 2>&1)" || {
  printf '探测消息发送失败 [%s]\n%s\n' "$topic" "$sent" >&2
  exit 1
}
printf '%s\n' "$sent"
# 某些 mqadmin 子命令异常时只打印错误，验证实际发送回执和消费内容。
grep -Eq '^broker-a[[:space:]]+0[[:space:]]+SEND_OK[[:space:]]+[[:alnum:]]+' <<< "$sent"

for attempt in {1..6}; do
  consumed="$(mqadmin consumeMessage -t "$topic" -b broker-a -i 0 -o 0 -c 1 2>&1)" || true
  if grep -qE "^MSGID: .* BODY: $payload$" <<< "$consumed"; then
    printf 'RocketMQ 收发通过，消费消息与发送内容一致 [%s]\n' "$topic"
    exit 0
  fi
  sleep 2
done
printf '未收到探测消息 [%s]\n%s\n' "$topic" "$consumed" >&2
exit 1
SMOKE
