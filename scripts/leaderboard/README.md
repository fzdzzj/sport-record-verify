# leaderboard 独立库投影双实例：正式回退路径与兼容模式演练

> **正式回退路径已改为 `scripts/leaderboard/rollback-path.mjs`**：`leaderboard-current` 与
> `leaderboard-rollback` 都运行在独立库投影模式，共享 `leaderboard_db`、Redis 和 consumer group，
> 回退只切 Nacos 的 `leaderboard-service` 持久化指针（或替换为同等合格的旧镜像）。
> 操作交接见 [handoff-to-B](../../work/mailbox/verification/leaderboard-rollback-path-2026-12-21/handoff-to-B.md)，
> 实测报告见 [report](../../work/mailbox/verification/leaderboard-rollback-path-2026-12-21/report.md)。
> 旧的 `compat` 轨（`projection=false`、旧 `VERIFIED/REJECTED`）会关闭赛段投影，版本化赛段读为空，
> **不能作为正式赛段回退目标**；下面旧双轨脚本只保留作个人/跑团过渡与基线回填参考。

## 正式回退路径（2026-12-21 实栈验证）

```powershell
# 仅操作新建的隔离项目/端口；先计划不启动任何容器
$env:LB_ROLL_PROJECT = 'sports-lbroll-20261221a'   # 新演练请换唯一后缀
$env:LB_ROLL_PORT_OFFSET = '0'
node scripts/leaderboard/rollback-path.mjs plan
node scripts/leaderboard/rollback-path.mjs up
node scripts/leaderboard/rollback-path.mjs baseline      # 当前榜 + 赛段 v1 历史榜/v2 当前榜
node scripts/leaderboard/rollback-path.mjs rollback      # 启动回退实例、就绪、只切 Nacos 指针、回退后新成绩
node scripts/leaderboard/rollback-path.mjs interrupt     # 指针删除中断恢复
node scripts/leaderboard/rollback-path.mjs duplicate     # 重复版本事件 + 迟到拒绝重放
node scripts/leaderboard/rollback-path.mjs dual-write    # 两实例同时消费写入（单次计分）
node scripts/leaderboard/rollback-path.mjs backlog       # 停两实例造积压：先 MQ 后 scheduler 接管追平
node scripts/leaderboard/rollback-path.mjs down
```

真实环境启动参数、指针切换命令与就绪判定见
[rollback-env.example](rollback-env.example)、[rollback-readiness.sql](rollback-readiness.sql) 和
[nacos-pointer.mjs](nacos-pointer.mjs)。必须设置 `LEADERBOARD_CACHE_L1_ENABLED=false`、两个实例共享同一
`leaderboard_db` + Redis + consumer group，并让真实实例分别注册为 `leaderboard-current` /
`leaderboard-rollback`（`leaderboard-service` 只保留一个 `ephemeral=false` 的 pointer）。
`nacos-pointer.mjs set` 只有查到唯一且健康、启用的目标实例才退出成功。切完仍需通过网关请求计数确认流量已转到目标实例。演练脚本会记录 MQ 消费进度，操作切换前还要按交接文档核对积压、在途消息和不合格的 ACTIVE 贡献。

本次两个角色使用同一镜像，已完成回退路径验证。不同版本的共享投影验收仍需两份合格且可追溯的镜像。

## 角色固定镜像：共享投影双候选验收（正式入口）

`rollback-path.mjs accept-plan|accept-run` 在正式共享投影拓扑上固定两件不同的不可变镜像：
`leaderboard-current`（新候选）和 `leaderboard-rollback`（旧基线）。两者仍共享同一个
`leaderboard_db`、Redis、RocketMQ consumer group，均开启投影并关闭进程内 L1。指针先指向
rollback 建立切流前基线，再切到 current，最后只切回 rollback；其它五个业务服务由新候选的
镜像清单以完整 `sha256:` 镜像 ID 固定，切流/回退不重启它们。

```powershell
$root = 'work/mailbox/verification/<run>'
$env:LB_ROLL_PROJECT = 'sports-lbroll-localdual-<new>'
$env:LB_ROLL_PORT_OFFSET = '6000'
$env:LB_ROLL_ACCEPT_CURRENT_MANIFEST = "$root/build-new/image-manifest.json"
$env:LB_ROLL_ACCEPT_ROLLBACK_MANIFEST = "$root/candidates/baseline-<sha>/image-manifest.json"
$env:LB_ROLL_ACCEPT_APP_MANIFEST = "$root/build-new/image-manifest.json"

# 严格 plan：不启动容器。核对 Git SHA、镜像 ID、镜像内 JAR SHA256、类树摘要、
# 全部静态门禁（含可见性资格反转、跑团投影可见性门禁）与两件构建的真实差异；写 preflight.json / dual-image-manifest.json / audits/。
$env:LB_ROLL_ACCEPT_PLAN_DIR = "$root/plan"
node scripts/leaderboard/rollback-path.mjs accept-plan

# 只有 plan 可运行且不是阻塞态才执行；证据写入独立目录。
$env:LB_ROLL_EVIDENCE_DIR = "$root/run"
node scripts/leaderboard/rollback-path.mjs accept-run
node scripts/leaderboard/rollback-path.mjs accept-down   # 仅清理本项目容器/卷；证据保留
```

- 两个候选必须同时满足：各自静态门禁全过、`gitSha`/`imageId`/`jarSha256`/`classTreeDigest`
  全部不同、五件应用服务镜像与候选清单中的 ID 和 revision label 一致、端口与项目命名空间空闲。
  两件均为本地未发布构建时报告写 `local-dual-candidate`，不宣称已发布版本或生产验收。
- 若只有一个合格构建，把两个角色清单都指向该合格清单并显式加 `--same-image`
  （或 `LB_ROLL_ACCEPT_SAME_IMAGE=1`）运行 `accept-run`；报告写 `same-image-regression`、
  `strictQualified=false` 与阻塞原因。它不能替代混版本等价回退结论。
- `accept-run` 覆盖切流前/切流后/只回退指针后的个人榜、跑团榜、默认赛段榜及
  `?version=1`/`?version=2` 读面；隐私撤榜与恢复、删除最佳后的次优递补；重复版本事件与
  版本化迟到拒绝（按 `eventId` 在 current 容器日志确认处理，核对 ACTIVE 状态、距离、总榜
  分数与原 `settled_at`）；旧格式 `REJECTED` 在两个投影实例都未订阅且无效果；每个阶段的
  `http_server_requests_seconds_count` 路由增量；`Image`/`StartedAt` 范围断言。原始响应、
  DB/Redis/账本快照、逐条断言与失败项保存在证据目录，最终以 `pipeline-result.json` 和
  `failed-assertions.json` 为准。
- 旧 `mixed-version-acceptance.mjs` 的 compat/proj 双轨仅保留为历史验证入口；它不能作为
  正式赛段回退或共享投影混版本验收的替代。正式 `rollback-path.mjs plan/up/...` 同镜像回归
  命令仍保留。
- 2026-12-21 实测：N+1 本地候选通过全部静态门禁与同镜像回归；基线快照 `9e57769` 的两件
  可见性门禁失败（旧二进制只按 status/里程判断资格，private 仍入榜），所以严格双候选 plan
  退出 1、严格 run 被拒绝，仅运行了显式 `--same-image` 回归。不得把它表述为混版本通过。
  完整证据与交接见 [本机双候选报告](../../work/mailbox/verification/leaderboard-rollback-local-dual-2026-12-21/report.md)。

## 旧兼容模式 → 独立库双轨/切流/冷启动演练（过渡参考）

本脚本只用于个人榜和跑团榜的旧 `compat` → `proj` 迁移/回填/冷启动演练：同一批上游业务事件同时进入两条
leaderboard 投影，按记录核对贡献账、版本、结算时间、活动日期/周归属、日报、个人榜、跑团榜与成员分。
脚本不启动 mapmatch；旧 `compat` 轨的赛段能力缺口见
[segment-compat-finding.json](../../work/mailbox/verification/leaderboard-version-rehearsal-2026-12-21/segment-compat-finding.json)。

## 当前分支实际支持的模式

| 模式 | 数据源 | 开关 | 订阅 | 说明 |
| --- | --- | --- | --- | --- |
| 兼容（个人、跑团榜过渡） | `record_db` | `leaderboard.projection.enabled=false`、`rocketmq.record-status.legacy-results=true` | `VERIFIED \|\| REJECTED`（旧判定事件） | 直接读 `record_db.sport_record` 与 `record_db.leaderboard_contribution`。旧事件触发读当前状态，回撤时 SQL 再核对资格。正式赛段投影停用 |
| 独立库（目标） | `leaderboard_db` | `leaderboard.projection.enabled=true`、`LEADERBOARD_MYSQL_SCHEMA=leaderboard_db` | `RECORD_STATUS_CHANGED \|\| RECORD_VISIBILITY_CHANGED \|\| CLUB_CONTRIBUTION_CHANGED` | 状态事件只作唤醒，持有记录锁后按 `RecordStatusChanged.recordVersion` 重读版本化源 API 并写本地读模型；删除写 tombstone |

事件版本：`RecordStatusChanged.recordVersion` 与 `sport_record.version` 比较；旧状态事件不会覆盖更高版本的源快照。
核定里程口径：两种模式都使用 `COALESCE(verified_distance_km, distance)`。

镜像核对结论（2026-12-21，`docker image inspect` + 镜像内 `app.jar` 类字符串核对）：

- `sport-verify-leaderboard-service:latest`（两个月前基线）的 `SportRecordMapper` 只查 `distance`，没有
  `verified_distance_km`。它是**按申报里程结算**的旧二进制，不能当作核定里程口径下的等价回滚目标。
- `sports-v2-review/leaderboard-service:snapshot` / `:phase2` 是上一轮中途构建物，含 `COALESCE(verified_distance_km, distance)`，
  但缺少/早于当前投影修复，未纳入本轮等价回滚与混版本结论。
- 本轮两轨使用同一镜像及不同部署参数。独立的镜像盘点审计了 9 个候选构建，仅整合版通过静态门禁，混版本未启动。见 [版本审计](../../work/mailbox/verification/leaderboard-version-rehearsal-2026-12-21/report.md)。

## 前置条件

- Docker Desktop 可用，Node.js 22。
- 先从当前源码打包各模块（不跑测试）：

```bash
mvn -B -ntp -o -s .mvn-settings.xml -DskipTests package
```

脚本默认使用独立项目 `sports-lbdual`、独立端口（网关 `31380`、兼容榜单 `31384`、独立库榜单 `31385`、
Nacos `31848/32848`、MySQL `32306`、两个 Redis `32379/32380`），运行态文件只写入
`.trae/tmp/leaderboard-dual-track/`，证据写入
`work/mailbox/verification/leaderboard-dual-track/`。

脚本启动前会断言上述端口空闲、当前没有同名 state，只操作名称以 `sports-lbdual-` 开头的容器；
不会读取或改写其他 Compose 栈。若默认项目已存在，先执行 `down`。

## 可复跑步骤

```bash
# 1) 建隔离栈：MySQL、Nacos、RocketMQ、gateway/user/record/verify、leaderboard-compat
#    proj Redis/实例此时不启动；随后由 baseline 阶段启动
node scripts/leaderboard/dual-track.mjs up

# 2) 兼容实例作为当前生产，经真实网关生成历史基线；
#    将 record_db 的贡献/日报/跑团锚点回填到 leaderboard_db，
#    启动 leaderboard-proj，通过版本化源 API 回填 sport_record，等结算重建积分与团名
node scripts/leaderboard/dual-track.mjs baseline

# 3) 两轨同时接收同一批增量：普通通过/拒绝、申诉改判、删除、活动后换团、重复投递；
#    比较结算前、结算后、重复投递后（确认消费完成）的贡献、分数和结算时间
node scripts/leaderboard/dual-track.mjs verify

# 4) 把 Nacos 的 leaderboard-service 指针从 compat 切到 proj（不重启任何业务服务），
#    经网关发送切流后增量并核对两轨
node scripts/leaderboard/dual-track.mjs cutover

# 5) 只把 leaderboard-service 指针切回仍在运行的同版本 compat 实例；
#    校验镜像/容器未变，发送回滚后增量并核对两轨
node scripts/leaderboard/dual-track.mjs rollback

# 6) 独立库冷启动验收：停 record-service，清空 proj 自己的 Redis，
#    只重启 leaderboard-proj；核对个人分、跑团总分/周榜/成员分、团名全部恢复
node scripts/leaderboard/dual-track.mjs cold-start

# 7) 仅清理本项目容器和命名卷（保留证据文件）
node scripts/leaderboard/dual-track.mjs down
```

每个子命令把状态保存在 `.trae/tmp/leaderboard-dual-track/state.json`，因此可按顺序单步执行、
失败后保留现场排查；重新演练必须先 `down` 再 `up`。

辅助命令：

- 设置 `LB_DUAL_EVIDENCE_DIR` 可把本次复验输出写到独立目录，保留已有证据。
- 并行隔离演练时为每次演练设置不同的 `LB_DUAL_PROJECT`、`LB_DUAL_PORT_OFFSET` 和证据目录。不同项目各自保存运行态。
- `node scripts/leaderboard/dual-track.mjs plan`：只生成并打印隔离 Compose 计划与端口占用，不启动容器。
- `LB_DUAL_KEEP_ON_FAILURE=1 node scripts/leaderboard/dual-track.mjs up`：启动失败时保留现场；
  待容器恢复健康后执行 `node scripts/leaderboard/dual-track.mjs resume` 继续完成 up 的注册/探活步骤。
- `node scripts/leaderboard/dual-track.mjs recompare`：用已保存的快照重新计算各阶段 diff（含
  `settled_at` 秒级差异与孤儿锚点明细）。
- `baseline`/`verify`/`cutover` 支持在已有 state 上重跑：已生成的记录不会重复创建，只重做等待与核对。

## 双轨隔离与路由

- 两个 leaderboard 实例：
  - `leaderboard-compat`：数据源 `record_db`，消费组 `lb-dual-compat-record-status-group`，
    Redis `redis-compat`，Nacos 服务名 `leaderboard-compat`，端口 `31384`。
  - `leaderboard-proj`：数据源 `leaderboard_db`（使用仅授权本 schema DML 的 `lb_dual_*` 账号），
    消费组 `lb-dual-proj-record-status-group`，Redis `redis-proj`，Nacos 服务名 `leaderboard-proj`，端口 `31385`。
- 网关路由 `lb://leaderboard-service` 指向 Nacos 中名为 `leaderboard-service` 的**持久化指针实例**；
  脚本通过 Nacos OpenAPI 把该指针切到某个 track 的容器 IP:8084，并检查网关请求计数只落在目标实例上。
  这样两轨的可辨识发现路由不混流量，切流/回滚也不需要重启其他服务或 leaderboard 进程。

## 证据文件与口径

`work/mailbox/verification/leaderboard-dual-track/` 下会生成：

- `stack.json`：项目、端口、镜像 ID、两轨部署参数。
- `baseline-compat.json` / `baseline-proj.json` / `baseline.diff.json`：
  历史基线回填后两轨的贡献账、日报、跑团锚点、Redis ZSet/Hash、直接 HTTP 读面与逐字段差异。
- `verify-before-settle.json` / `verify-settled.json` / `verify-final.json` 及对应 `.diff.json`：
  同一增量批次的结算前/后/最终核对。
- `version-safe-replay.json`：两种格式的迟到拒绝事件重放，旧格式按事件 ID 确认消费完成后核对活跃贡献、分数和原结算时间。
  `duplicate-delivery.json` 保留修复前兼容实例回滚并重新盖章的历史证据。
- `cutover*.json` / `rollback*.json`：切流/回滚后的指针、镜像 ID、记录与两轨差异。
- `cold-start.json` / `cold-start.diff.json`：冷启动前后 DB 期望值、Redis 重建值、团名、容器状态检查。

差异字段口径：

- `settled_at` 是各实例自己结算任务首次盖章的时间，两轨独立调度可能相差数秒；差异报告同时记录
  精确时间（`timingDiffs`）和按日/周归属的比较。基线是整表拷贝，精确值应一致。
- 兼容实例根据本库现态处理旧事件。独立库实例根据版本化源 API 刷新本地快照，同时同步可见性、跑团和赛段投影。
- 兼容实例的删除回撤依赖记录服务直调 `rollbackContribution` 与定时对账；影子兼容实例对切流后删除的
  收敛需要一轮结算，所以 `cutover`/`rollback` 阶段会同时触发两轨结算再比较。

## 已验证范围与剩余缺口

- 已验证（实栈）：同镜像两种部署模式下，个人榜与跑团榜的双轨基线、增量、入口切换与回退；
  独立库最小权限账号只获 `leaderboard_db` DML；冷启动在 `record-service` 停止时只靠
  `leaderboard_db` + user-service 团名权威接口恢复分数与团名。
- 仅单测覆盖：各服务既有单测与子 agent 1 补充的团名恢复单测（见验证记录）。
- 正式赛段回退不再走兼容轨：改用上面的独立库投影双实例路径，共享 `leaderboard_db` + Redis + consumer group，已用真实 mapmatch 验证当前榜、`?version=1` 历史榜、`?version=2` 当前榜、回退后新成绩入榜与 v1 历史榜不被覆盖；详见 [report](../../work/mailbox/verification/leaderboard-rollback-path-2026-12-21/report.md)。旧兼容轨的赛段缺口见 [赛段审计](../../work/mailbox/verification/leaderboard-version-rehearsal-2026-12-21/segment-compat-finding.json)。
- 不同二进制仍必须先通过镜像门禁再验收混版本；本次只验证同一镜像的回退路径，且不同版本不可退回到 `compat`。远端 CI 待验证。

## 旧兼容拓扑的混版本演练（含 mapmatch/PostGIS 与持续流量）

此入口用于复现 `record_db` 兼容轨回到旧榜单时的业务差异。正式共享投影尚待接入两份按角色固定的镜像。最终旧拓扑演练跑完 14 个阶段，记录了 8 条失败断言。见[混版本报告](../../work/mailbox/verification/leaderboard-mixed-version-2026-12-21/report.md)。

`mixed-version-acceptance.mjs` 在全新隔离项目中跑完
`迁移 → 基线 → 增量/迟到拒绝 → 正式赛段全生命周期 → 持续流量 → 切流 → 只回滚榜单`
并在切流前、切流后、回退后核对个人榜、跑团榜、正式赛段默认榜、`?version=1/2` 历史榜、
逐记录核定里程/贡献状态/`settled_at`/日报归期/赛段版本，输出路由计数与容器启动时间。
它不改共享脚本：复用 `dual-track.mjs` 的断言，在 `.trae/tmp/` 生成带隔离补丁的运行副本，
并吸收 `smoke-record-workflow.mjs` 的 PostGIS 路网/赛段版本/隐私/删除递补断言。

```powershell
# 1) 从干净快照提交构建六个不可变镜像（记录 git SHA、JAR 哈希、image ID）
node scripts/leaderboard/build-release-images.mjs `
  --evidence-dir work/mailbox/verification/<run>/source-build --label N+1-候选

# 2) 严格 plan：两个镜像都必须通过静态门禁且 image ID 不同；否则退出码 1 并写 preflight.json
$env:LB_ACCEPT_PROJECT = 'sports-lbmix-<new>'
$env:LB_ACCEPT_PORT_OFFSET = '5200'          # 十个端口整体错开，plan 逐个检查空闲
$env:LB_ACCEPT_EVIDENCE_DIR = 'D:\code\sports\work\mailbox\verification\<run>\plan'
$env:LB_ACCEPT_OLD_IMAGE = '<N 的不可变 image ID 或本地引用>'
$env:LB_ACCEPT_NEW_IMAGE = 'sha256:<N+1 的 image ID>'
$env:LB_ACCEPT_SOURCE_ROOT = 'D:\code\sports\.trae\tmp\release-source-<N+1 sha12>' # build 输出
$env:LB_ACCEPT_IMAGES_MANIFEST = 'work/mailbox/verification/<run>/source-build/image-manifest.json'
node scripts/leaderboard/mixed-version-acceptance.mjs plan

# 3) 旧拓扑演练（仅当上一步通过；新项目名/端口/证据目录）
node scripts/leaderboard/mixed-version-acceptance.mjs run

# 4) 无合格 N 时用本地真实候选验证切换机制：必须显式加 --candidate-mode，
#    报告与 preflight.json 会标记为未发布本地候选、非等价回滚证据
node scripts/leaderboard/mixed-version-acceptance.mjs run --candidate-mode

# 仅清理本项目的容器/卷（证据保留）
node scripts/leaderboard/mixed-version-acceptance.mjs down
```

隔离项：项目 `sports-lbmix-*`；独立端口（网关 31380+offset、compat 31384+offset、
proj 31385+offset、mapmatch 31386+offset、Nacos 31848/32848+offset、MySQL 32306+offset、
PostGIS 32307+offset、两套 Redis 32379/32380+offset）；独立 MySQL 三库与 `leaderboard_db`；
独立 `redis-compat`/`redis-proj`；消费组 `<project>-<track>-record-status-group` 与
`<project>-<track>-service-group`；真实 PostGIS 16-3.4 + mapmatch-service（R5 路网版本
`mixed-acceptance-v1`）；真实 RocketMQ；网关 `APP_AUTH_ENABLED=true`，全部业务请求经 JWT 校验。
`compat` 轨使用 OLD 镜像（`record_db`、旧结果事件）；`proj` 轨使用 NEW 镜像
（`leaderboard_db`、版本化源 API 与赛段投影）。`leaderboard_db` 账号只获本 schema DML。

证据位于 `LB_ACCEPT_EVIDENCE_DIR`：

- `preflight.json` / `plan-output.txt` / `compose-plan.sanitized.json`：镜像审计、门禁失败项、端口、隔离拓扑。
- `image-runtime.json` / `containers-*.txt` / `rollback-scope.json`：各阶段容器镜像 ID 与 `StartedAt`。
- `logs/migrate-run1.log`、`logs/migrate-run2.log`、`migration-contract.json`：迁移双跑、列/表、最小权限实测。
- `fixtures/`：路网 SQL、赛段 SQL、mapmatch 响应、P1–P5 赛段夹具。
- `snapshots/*.json` / `ledgers/*.json` / `anchors-*.json`：每阶段双轨 DB/Redis/API/赛段原始快照与逐记录账本。
- `traffic-requests.jsonl` / `traffic-ledger.json` / `traffic-summary.json`：持续流量逐条请求与双轨核对。
- `routing/*.json`：网关请求前后两轨 Prometheus 计数、Nacos 指针、目标容器镜像。
- `late-rejection-after-rollback.json`、`post-rollback-new-record.json`、`rollback-scope.json`。
- `failed-assertions.json`、`pipeline-result.json`：全部失败断言与最终状态。

回退路径接入：脚本把 `compat` 轨的固定部署参数集中生成在 runner 的 `makeLeaderboard('compat', …)`；
可通过 `LB_ACCEPT_COMPAT_ENV_JSON` 注入 A 提供的回退路径开关/配置（JSON 对象）。如果 A 的回退路径
改变了模式（例如在独立库投影模式内只回退版本、或 compat 保留赛段投影），需同步更新该补丁处的
schema/Redis/消费组/开关，并重跑严格 `plan` 与全量 `run`。当前默认拓扑（compat 关闭投影）下，
正式赛段默认榜与 `?version=` 历史榜在切流前与回退后必然失败——这是预期阻塞证据，不是合格回退。

`--same-image`（或 `LB_ACCEPT_SAME_IMAGE=1`）单独记录同镜像双模式；它不满足混版本条件，
不得与两个不同 image ID 的混版本结论混写。

## 正式回退路径（A 交接，替代 compat 回退）

A 的交接见 [`work/mailbox/verification/leaderboard-rollback-path-2026-12-21/handoff-to-B.md`](../../work/mailbox/verification/leaderboard-rollback-path-2026-12-21/handoff-to-B.md)：
`scripts/leaderboard/rollback-path.mjs` 用 `leaderboard-current` / `leaderboard-rollback` 两个实例，
两者都 `LEADERBOARD_PROJECTION_ENABLED=true`、`LEADERBOARD_MYSQL_SCHEMA=leaderboard_db`、
`ROCKETMQ_RECORD_STATUS_LEGACY_RESULTS=false`、`LEADERBOARD_CACHE_L1_ENABLED=false`，共享
`leaderboard_db`、同一 Redis 与同一 RocketMQ consumer group，回退只切换 Nacos `leaderboard-service`
的 `ephemeral=false` 持久化指针。**compat（`projection=false`、`record_db`）只能作个人榜/跑团过渡，
不能作为正式赛段回退。**

因此本目录 `mixed-version-acceptance.mjs` 默认 `compat` 回退拓扑的失败结果只用于复现旧路径阻塞；
正式混版本验收应在 A 的共享投影拓扑上跑。该脚本的 `LB_ACCEPT_COMPAT_ENV_JSON` 钩子仅能注入 compat
环境变量，不能把兼容轨变成共享库投影实例；需要给 runner/断言增加 `current`/`rollback` 角色模式
（或给 A 的 `rollback-path.mjs` 增加按角色各自 image ID 的入口）。严格门禁仍要求两个不同且都合格的
可追溯镜像，没有合格 N 时不得宣告混版本通过。

## 投影写入死锁与消费重试耗尽恢复验收（2026-12-22）

`recovery-acceptance.mjs` 在全新隔离 Compose 项目内操作，默认项目 `sports-lbrec-20261222a`、
端口偏移 `9000`（仅清理本项目容器与卷）。脚本只接受 `LB_REC_MANIFEST` 指向的本地不可变镜像清单
（`build-release-images.mjs` 输出），因此证据可回指 Git SHA、镜像 ID 与镜像内 JAR 摘要。

```powershell
$env:LB_REC_MANIFEST = 'work\mailbox\verification\<run>\build\image-manifest.json'

# 1) 用未修复镜像（例如 a91523ff…）复现并发缺失行插入死锁并抓取 InnoDB 图
node scripts/leaderboard/recovery-acceptance.mjs deadlock-repro
node scripts/leaderboard/recovery-acceptance.mjs down

# 2) 用修复镜像跑重试耗尽→DLQ→自动权威源扫描恢复与生命周期验收
$env:LB_REC_SCAN_INTERVAL_MS = '1000'
node scripts/leaderboard/recovery-acceptance.mjs accept
node scripts/leaderboard/recovery-acceptance.mjs down
```

`deadlock-repro` 开启 `innodb_print_all_deadlocks`，写出
`raw/mysql-innodb-deadlock-graph.txt`、`raw/mysql-general-log-conflicting-threads.json`
与 `deadlock-repro.json`。修复后 `LeaderboardSourceMapper.currentVersion` 不再使用
`SELECT ... FOR UPDATE`（缺失主键的间隙锁），`saveRecord` 以版本守卫保持单调覆盖；
修复前 `LeaderboardSourceSync.refresh` 的事务在两个相邻未落库主键上互相等待插入意向锁。

`accept` 的故障路径：停止 leaderboard 后提交一条真实公开 PASS 记录（出站 Outbox 变 SENT）；
停止 record-service 并启动 leaderboard，消费者因源 API 不可用耗尽 4 次尝试进入
`%DLQ%<project>-leaderboard-record-status-group`，此时本地 `sport_record` 与
`leaderboard_contribution` 均无该记录。恢复 record-service 后，`reconcileRecordSources` 每轮从
起点合并完整权威源 ID 流与本地读模型流，对缺失行重投影并补恰好一条 ACTIVE 贡献。
配置的恢复上限为 `LB_REC_RECOVERY_DEADLINE_MS`（默认 30000 ms，从源 API 重新可达起计）；
实现上的最坏延迟约为一次扫描间隔 + 一次全量扫描耗时（源 API 抖动时多一轮），结果 JSON 记录
实测 `measuredRecoveryMsAfterSourceReady`。脚本随后验证私密撤榜、恢复公开、删除 tombstone、
重复/迟到版本事件不改变已有有效贡献的 `settled_at`，以及 leaderboard 重启后
Redis 总榜分数与 ACTIVE 贡献汇总逐分一致。

`projectRecordStatus` 在源读取、投影写入或资格更新抛错时，还会在 `leaderboard_db.leaderboard_projection_retry`
持久化一条重试任务；`retryFailedProjections` 每轮按 `leaderboard.projection.retry-interval-ms`
（默认 1000 ms）重放到期任务，成功后按 `(record_id, attempts)` 乐观删除，避免源 API/熔断恢复期间
消费重试耗尽导致私密、删除或其他状态变更永久丢失。

### 受控记录锁竞争：锁超时也必须登记持久重试

`projectRecordStatus` 的 `tryLock` 超时原先发生在 `catch (RuntimeException)` 之前，不会写入
`leaderboard_projection_retry`；同时 `reconcileRecordSources` 为控制扫描成本会跳过远端与本地都存在的 ID，
因此当私密事件在锁竞争下耗尽 MQ 重试后，本地快照与 ACTIVE 贡献会一直停留在公开状态。修复后锁超时也进入
同一 `catch`，先登记持久重试任务再把异常抛给 MQ；worker 在锁释放后按任务重放并撤回已有贡献。

```powershell
# 1) 用修复前镜像（例如 b657c1e）复现：公开 PASS 入榜 → 改私密 → 受控锁竞争 → MQ 重试耗尽进 DLQ
$env:LB_REC_PROJECT = 'sports-lbrec-lockrepro-<new>'
$env:LB_REC_PORT_OFFSET = '9200'
$env:LB_REC_EVIDENCE_DIR = 'work\mailbox\verification\<run>\repro-b657c1e'
$env:LB_REC_MANIFEST = 'work\mailbox\verification\leaderboard-projection-recovery-20261222\source-build\image-manifest.json'
$env:LB_REC_SCAN_INTERVAL_MS = '1000'
node scripts/leaderboard/recovery-acceptance.mjs lock-repro
node scripts/leaderboard/recovery-acceptance.mjs down

# 2) 用修复后镜像验收：DLQ 后确认 retry 行已持久化 → 重启 leaderboard（锁仍持有）→ 释放测试锁
#    → worker 撤回已有贡献 → Redis == ACTIVE 账本 → 迟到/重复 PASS 不再入榜
$env:LB_REC_PROJECT = 'sports-lbrec-lockaccept-<new>'
$env:LB_REC_PORT_OFFSET = '9300'
$env:LB_REC_EVIDENCE_DIR = 'work\mailbox\verification\<run>\accept-<new-sha12>'
$env:LB_REC_MANIFEST = 'work\mailbox\verification\<run>\source-build\image-manifest.json'
node scripts/leaderboard/recovery-acceptance.mjs lock-accept
node scripts/leaderboard/recovery-acceptance.mjs down
```

`lock-repro` 写出 `lock-held.json`、`lock-exhausted.json`、`lock-after-scan.json` 与
`lock-repro-result.json`，断言公开入榜、DLQ 含目标事件、源记录已私密而本地快照仍公开、贡献仍 ACTIVE
且 Redis 与账本一致、重试表无任务、扫描周期后漏撤榜仍存在，以及日志出现锁超时。
`lock-accept` 写出 `lock-exhausted.json`、`lock-after-restart.json`、`lock-recovered.json`、
`lock-after-pass-replay.json` 与 `lock-acceptance-result.json`，断言锁超时已登记
`last_error` 含“获取记录投影锁超时”的待重试任务、重启后任务仍在、释放锁后 worker 日志出现
`recovered=1` 且贡献转 ROLLED_BACK、Redis 等于 ACTIVE 贡献汇总、迟到与重复 PASS 事件保持私密且不重新入榜。
两个命令都只操作 `LB_REC_PROJECT` 的容器/卷，测试锁键为 `lock:rollback:<recordId>`。

## Strict N/N+1 rollback acceptance with durable retry (2026-12-23)

`rollback-path.mjs accept-run` keeps the strict two-candidate flow and adds three
real-stack phases after the post-rollback new-record/privacy phase:

1. `rollback-writer-role`: with the Nacos `leaderboard-service` read pointer on N,
   submit eight new segment records and attribute `入榜成功` log lines by `recordId`
   to both instances. Both N and N+1 keep MQ consumer and scheduler enabled and write
   to the shared `leaderboard_db` / Redis / consumer group.
2. `compensation-lock-timeout`: temporarily turn off N's MQ consumer and scheduler
   (N still serves gateway reads), hold `lock:rollback:<recordId>` in Redis, make a
   public record private, and wait for the visibility event to exhaust MQ retries to
   the DLQ. Assert that N+1 persists `leaderboard_projection_retry` with
   `last_error` containing `获取记录投影锁超时`, that the local snapshot and ACTIVE
   contribution stay stale while the lock is held, and that after lock release N+1's
   retry worker logs `投影重试任务处理完成：recovered=1`, retracts the contribution,
   removes the retry row, and restores Redis == ACTIVE ledger sum. N never logs the
   N+1 retry worker.
3. `takeover-stop-new-writers` / `takeover-compensation-handoff`: create a second
   pending durable-retry row, then stop N+1's MQ consumer and scheduler completely
   (it stays healthy as direct-read fallback). Re-enable N's consumer/scheduler,
   release the lock, and record that N's old full authoritative scan converges the
   stale snapshot/contribution/Redis by itself, while N cannot drain the N+1-only
   `leaderboard_projection_retry` row. N also credits a new post-takeover record while
   N+1's consumer is off. Re-enable only N+1's scheduler: its retry worker logs
   `recovered=1` and removes the orphaned row. Restore the target public and finish
   with the full personal/club/current-v1-v2 board assertions and a final Nacos route
   proof.

Inputs and commands (run from `D:\code\sports-leaderboard-recovery` after fixing the
two image manifests into a new evidence directory):

```powershell
$env:LB_ROLL_PROJECT = 'sports-lbroll-rec-<new>'
$env:LB_ROLL_PORT_OFFSET = '8000'
$env:LB_ROLL_ACCEPT_CURRENT_MANIFEST = '<N+1>\image-manifest.json'
$env:LB_ROLL_ACCEPT_ROLLBACK_MANIFEST = '<N>\image-manifest.json'
$env:LB_ROLL_ACCEPT_APP_MANIFEST = '<N+1>\image-manifest.json'
$env:LB_ROLL_ACCEPT_PLAN_DIR = '<evidence>\plan'
node scripts/leaderboard/rollback-path.mjs accept-plan
$env:LB_ROLL_EVIDENCE_DIR = '<evidence>\run'
node scripts/leaderboard/rollback-path.mjs accept-run
node scripts/leaderboard/rollback-path.mjs accept-down
```

Evidence written by these phases: `writers/read-rollback.json`,
`writers/*-sole-consumer.json`, `compensation/*-lock-held.json`,
`compensation/*-recovered.json`, `compensation/*-restored.json`,
`takeover/10-pending-before-stop.json`, `takeover/20-N-sole-before-release.json`,
`takeover/30-N-independent-takeover.json`, `takeover/35-N-normal-entry.json`,
`takeover/40-compensation-handoff.json`, `takeover/50-final-takeover.json`, plus the
existing `snapshots/`, `ledgers/`, `consistency/`, `routing/` and `containers/` files.

The lock-wait/recovery deadline is configurable with `LB_ROLL_RETRY_DEADLINE_MS`
(default 30000 ms). The script still only removes containers/volumes under the
chosen `LB_ROLL_PROJECT`; `accept-down` keeps evidence.
