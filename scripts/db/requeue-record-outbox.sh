#!/usr/bin/env bash
# 在依赖恢复后，按原 ID 重投一条已经耗尽的记录任务。
set -euo pipefail

event_id="${1:-}"
if [[ $# -ne 1 || ! "$event_id" =~ ^[[:xdigit:]]{8}-[[:xdigit:]]{4}-[[:xdigit:]]{4}-[[:xdigit:]]{4}-[[:xdigit:]]{12}$ ]]; then
  printf '用法：bash scripts/db/requeue-record-outbox.sh <event-uuid>\n' >&2
  exit 2
fi

container="${MYSQL_CONTAINER:-sport-verify-mysql}"
user="${MYSQL_USER:-root}"
password="${MYSQL_PASSWORD:-root}"

rows="$(docker exec -i -e "MYSQL_PWD=$password" "$container" \
  mysql -u "$user" --batch --skip-column-names record_db <<SQL
UPDATE record_event_outbox
SET delivery_status = 'PENDING', attempts = 0, next_attempt_at = CURRENT_TIMESTAMP(3)
WHERE event_id = '$event_id' AND delivery_status = 'EXHAUSTED';
SELECT ROW_COUNT();
SQL
)"
if [[ "$rows" != 1 ]]; then
  printf '指定事件不存在，或尚未进入 EXHAUSTED：%s\n' "$event_id" >&2
  exit 1
fi
printf '记录任务已重新入队：%s\n' "$event_id"
