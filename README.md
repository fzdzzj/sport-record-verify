# 运动记录真实性校验系统（sport-verify）

![CI](https://github.com/fzdzzj/sport-record-verify/actions/workflows/ci.yml/badge.svg)

基于审批版需求（[《运动记录校验系统需求文档（审批版）》](docs/运动记录校验系统需求文档（审批版）.md)）的微服务工程基线。
本仓库由 openspec 规范驱动，首个变更 `spec/changes/archive/add-microservice-skeleton/` 只交付**可编译、可一键启动的空壳骨架**，
校验引擎、好友、点赞、排行榜等业务需求在后续变更中逐周叠加。

## 架构总览

```
                        ┌──────────────────────────────────────────────┐
                        │             gateway-service:8080             │  Spring Cloud Gateway + Sentinel 网关限流(5k QPS 基线)
                        └──┬────────┬─────────┬────────────┬─────────┬─┘
             /user/**      │ /record/**  │ /verify/**   │ /leaderboard/**   │ /mapmatch/**
        ┌──────────────┐ ┌───────────────┐ ┌──────────────┐ ┌────────────────────┐ ┌──────────────────┐
        │ user-service │ │ record-service│ │verify-service│ │leaderboard-service │ │ mapmatch-service │
        │    :8081     │ │     :8082     │ │    :8083     │ │       :8084        │ │      :8085       │
        └──────┬───────┘ └───────┬───────┘ └──────┬───────┘ └─────────┬──────────┘ └────────┬─────────┘
       user_db (MySQL)    record_db(MySQL)  verify_db(MySQL)   record_db 复用         road_db (PostGIS)
       Redisson(Redis)    ShardingSphere    RocketMQ / Caffeine 只读快照+贡献表自写       GIST 空间索引
                           RocketMQ 事件发布                    Redis ZSet/RocketMQ 消费     OSM 路网+最近边投影
                                                              (事件驱动入榜/回滚+定时结算)   (匹配接口 /match)
        Feign 契约：verify→record 拉轨迹 ｜ verify→mapmatch R5 路网匹配(熔断降级) ｜ record→verify 拉结果 ｜ leaderboard→user 补昵称
        Nacos 2.3.2（注册中心 + 配置中心）｜ Redis 7 ｜ RocketMQ 5 ｜ PostGIS 16（OSM 路网空间库）
```

**模块结构**（父工程 `sport-verify-parent` 集中锁定版本矩阵，子模块一律不写版本号）：

| 模块 | 职责 |
| --- | --- |
| `common` | 统一 `Result<T>`、错误码枚举、`BizException`、全局异常处理器 |
| `api` | 服务间 Feign 契约（record-api / verify-api / user-api / leaderboard-api / mapmatch-api / auth-api），接口与实现分离 |
| `gateway-service` | 统一入口，路由 `/api/auth/**` `/user/**` `/record/**` `/verify/**` `/leaderboard/**` `/mapmatch/**` 到对应服务；鉴权 GlobalFilter（校验 Bearer → 注入 X-User-Id/`X-Role` 透传下游，`/admin/**` 与规则版本接口要求 ADMIN 角色，见 ADR-0007） |
| `user-service` | 好友申请/同意/拒绝/列表（user_db 三表 + Redisson 锁防并发互加）+ **认证域**（注册/登录/刷新/登出/自助改密，BCrypt + HS256 双 token，refresh 轮换存 Redis 并经 HttpOnly cookie 下发；最小角色模型 USER/ADMIN + 内部授予接口，见 ADR-0007）+ **通知中心**（列表/未读/已读/偏好 + WebSocket 实时推送，消费点赞等事件落库）+ 封禁（user.status=0 拒登录/续签） |
| `record-service` | 记录提交/查询/申诉/删除 + 点赞/取消/计数 + **我的记录**（分页/筛选/统计，TASK-211/224）+ 连续打卡（TASK-220）+ 好友动态 feed（TASK-222）+ 记录可见性三态（TASK-221）+ 周月运动目标（TASK-225）（record_db 分片存储 + Redis 计数；榜单职责已拆出，见 ADR-0005） |
| `verify-service` | 校验引擎/申诉（判定/终判 + 规则灰度发布 + verify_db + RocketMQ 事件发布）；R5 离路规则远程调 mapmatch 做空间真实性判定（见 ADR-0006） |
| `leaderboard-service` | 榜单读热 + 事件沉淀：总榜/好友榜（Redis ZSet 秒级）+ VERIFIED/REJECTED 消费入榜/回滚 + 定时快照结算防重（复用 record_db 贡献表，见 ADR-0005） |
| `mapmatch-service` | 道路拓扑匹配（服务数 5→6，见 ADR-0006）：真实 OSM 路网预载 PostGIS + 最近边投影匹配算法，`POST /match` 返回偏离路网指标 |

## 快速开始

前置条件：JDK 21、Maven 3.9+、Docker（Compose v2）。

```bash
# 0. 准备环境变量：复制样例为仓库根 .env 并改掉占位口令（口令仅在数据卷首次初始化生效，
#    存量卷换口令见样例头部说明）
cp scripts/verify/env.example .env

# 1. 一键拉起中间件（Nacos / MySQL×3库 / Redis / RocketMQ / PostGIS 路网库，含健康检查与依赖顺序）
docker compose up -d

# （可选，仅演示压测）放宽 MySQL 刷盘：叠加 docker-compose.perf.yml
# 取舍：崩溃最多约 1 秒已提交事务可能丢失；默认 up 不启用；生产禁止
# docker compose -f docker-compose.yml -f docker-compose.perf.yml up -d

# 1.1 存量库结构升级（新建卷由 initdb.d 仅在首次初始化执行 sql/0*.sql；已有数据卷不会自动补列/索引）
bash scripts/db/migrate.sh

# 2. 导入 OSM 路网（首次执行：Overpass 下载上海切片 → PostGIS 建表 + GIST 索引，幂等可重跑；
#    PATH 上是 JDK8 时需指定 JAVA_BIN，如 JAVA_BIN="D:\develop1\jdk21\bin\java"）
bash scripts/mapmatch/import-road-network.sh

# 3. 全量编译打包（父工程 + 全部子模块；命令拼写只在统一验收入口里定义）
bash scripts/verify/mvn-verify.sh package

# 4. 启动六个服务（各开一个终端；可选 G1 停顿目标，禁止 -Xms1g/-Xmx1g）
#    启动前先导出口令变量（Git Bash：set -a; . ./.env; set +a），使数据源口令与 compose 一致
#    export JAVA_OPTS="-XX:MaxGCPauseMillis=50"   # Windows PowerShell: $env:JAVA_OPTS="..."
java $JAVA_OPTS -jar gateway-service/target/sport-verify-gateway-service-0.1.0-SNAPSHOT.jar
java $JAVA_OPTS -jar user-service/target/sport-verify-user-service-0.1.0-SNAPSHOT.jar
java $JAVA_OPTS -jar record-service/target/sport-verify-record-service-0.1.0-SNAPSHOT.jar
java $JAVA_OPTS -jar verify-service/target/sport-verify-verify-service-0.1.0-SNAPSHOT.jar
java $JAVA_OPTS -jar leaderboard-service/target/sport-verify-leaderboard-service-0.1.0-SNAPSHOT.jar
java $JAVA_OPTS -jar mapmatch-service/target/sport-verify-mapmatch-service-0.1.0-SNAPSHOT.jar

# 5. （可选）前端控制台
cd web
pnpm install && pnpm dev   # 默认 5173，Vite 代理原样转发网关 8080
# pnpm dev 走 Vite 代理（默认 5173 反向代理 8080），浏览器请求同源，不触发 CORS 预检。
# 静态页直连 8080（或 build 后独立访问、其他 Origin 浏览器直连网关）才需要 CORS；网关允许源由环境变量 CORS_ALLOWED_ORIGINS 注入（逗号分隔，默认回退 http://127.0.0.1:5173 与 http://localhost:5173，本地零扰动），允许 Authorization 头与 OPTIONS，allowCredentials=true 故凭证场景禁止 *。
```

> `java` 必须是 JDK 21（PATH 上是 JDK 8 时会报 UnsupportedClassVersionError，改用绝对路径如
> `D:\develop1\jdk21\bin\java`）；宿主机 3306 被本机 MySQL 占用时，服务启动同样注入 `MYSQL_PORT=3307`；
> 宿主机 5432 被本机 PostgreSQL 占用时注入 `POSTGRES_PORT=5433`。这些变量走仓库根 `.env`
> （该文件不入库，每台机器自建），入库样例见 [`scripts/verify/env.example`](scripts/verify/env.example)。

## 冒烟验证

| 验证项 | 命令 | 期望 |
| --- | --- | --- |
| 中间件健康 | `docker compose ps` | 6 个容器 `healthy`（含 postgis） |
| 登录 schema 探测 | `bash scripts/smoke/smoke-schema.sh` | **通过**：HTTP 401 且 `code=1001`（错误凭据，说明登录 SELECT 已跑通）；**硬失败**：HTTP 500 或 `code=9999`（schema/系统错误）。HTTP 403/`1002` 为账号锁定、502/503 或连接失败为服务未就绪——二者都不是缺列，须换号或先起网关与 user-service |
| 注册可见 | 浏览器打开 `http://127.0.0.1:8848/nacos` 服务列表 | 6 个服务各 1 实例 |
| 内部接口直连 | `curl -H "X-Internal-Token: $INTERNAL_API_TOKEN" http://127.0.0.1:8081/internal/health` | `{"code":0,"message":"success","data":"user-service is alive"}`（token 取仓库根 `.env` 的 `INTERNAL_API_TOKEN`；**必须直连服务端口**——网关已拒绝一切 internal 路径，走 8080 恒 404，见下方鉴权章节） |
| Feign 探活 | `curl -H "X-Internal-Token: $INTERNAL_API_TOKEN" http://127.0.0.1:8083/internal/probe/record` | `"record-service is alive"`（verify→record 跨服务调用；同样直连 8083） |
| 榜单查询 | `curl http://127.0.0.1:8080/leaderboard/api/leaderboard?type=overall` | `{"code":0,...,"data":[...]}`（总榜；`type=friend&userId=` 查好友榜） |
| 日期范围榜 | `curl "http://127.0.0.1:8080/leaderboard/api/leaderboard/range?start=2026-09-01&end=2026-09-07"` | 按 `settled_at` 半开窗口聚合 ACTIVE 贡献里程榜（start 必填、end 缺省今天、跨度 ≤366 天、size 默认 50 上限 500） |
| 路网匹配 | `curl -X POST http://127.0.0.1:8080/mapmatch/match -H 'Content-Type: application/json' -d '{"points":[{"seq":0,"lat":31.23,"lng":121.4626,"ts":1700000000000},{"seq":1,"lat":31.2293,"lng":121.4627,"ts":1700000165000},{"seq":2,"lat":31.2287,"lng":121.4628,"ts":1700000428000}]}'` | `data.offRoadRatio≈0`（点位在南北高架路上，悬浮点位如黄浦江江心则 ≈1） |

> 宿主机 3306 被本机 MySQL 占用时：复制 `scripts/verify/env.example` 为仓库根 `.env`，把 `MYSQL_PORT`
> 改成 `3307`（compose 与四个服务的数据源端口均已参数化，默认仍 3306），服务侧同名变量见
> `scripts/perf/run-perf.sh`。`.env` 与 `.env.*` 都在忽略清单内，仓库不含本机实值。

## 验证

组合 Compose 部署和记录事件切换前，按 [可靠性演进与部署说明](work/mailbox/运动校验可靠性演进.md) 执行数据库迁移及消费者切换。`scripts/smoke/smoke-rocketmq-compose.sh` 在中间件启动后从独立容器验证 Broker 发现和消息往返。

规则灰度发布全链路（创建版本 → 采样判定 → 秒级回滚 → 全量发布）的可复现冒烟脚本见
[scripts/smoke/README.md](scripts/smoke/README.md)：含前置条件、执行顺序、预期输出与失败判定标准；
一次实跑的断言/结果/关键输出见 [docs/验收证据.md](docs/验收证据.md)。

## 测试

验收命令的拼写只在统一入口 `scripts/verify/mvn-verify.sh` 里定义一处，README 与 CI 都引用它；
用例数量与模块分布以该入口一次实跑的汇总输出为准，本文不写死计数（写死的数字每次改动都会失真）。
JaCoCo 覆盖率报告随构建集成，只报告不做强制门槛（根 pom 明示的取舍）。

**本地跑法**（需 JDK 21 与 Maven）：

```bash
# 全量验收：先清理 → 编译 → 全部单测 → 产出各模块覆盖率报告（target/site/jacoco/index.html）
bash scripts/verify/mvn-verify.sh verify
# 只验某个模块及其上游（自动补 -am）
bash scripts/verify/mvn-verify.sh --pl leaderboard-service test
# --mode / 退出码语义 / 依赖来源判定见 scripts/verify/README.md
```

入口在执行任何阶段前固定先 `clean`，结论不复用上一轮 `target/` 产物；调用构建工具前先打印
生效模式、settings 路径、`localRepository` 与命令全文，再原样透传其退出码。

**CI 跑法**（`.github/workflows/ci.yml`，见 [Actions](https://github.com/fzdzzj/sport-record-verify/actions)）：

- 触发：push 到 `main` + pull_request，JDK 21（Temurin）。
- 步骤：`bash scripts/verify/mvn-verify.sh --mode=online verify`，同时用 `actions/cache` 缓存
  `~/.m2/repository` 加速。CI 上没有仓内 settings 与离线仓，online 即对外权威口径。
- 需要真实 MySQL 的端到端测试不在 CI 上跑，走入口的 `--it` 分支，见下节。
- 各模块覆盖率报告以 `jacoco-reports` artifact 上传，可在一次运行的 Artifacts 面板下载。
- 附一条「公开口径自检」step，公开载体命中禁用措辞即 CI 失败。
- 前端另有 `web` job：`pnpm install --frozen-lockfile` + `pnpm type-check` + `pnpm build`，见 `web/README.md`。

### 真库端到端测试（`--it`）

`LeaderboardDailySummaryMapperMysqlIT` 补的是 Mockito 照不到的那段（注解 SQL 真被 MyBatis 解析绑定、
`ON DUPLICATE KEY UPDATE` 与 `DELETE ... LEFT JOIN` 在真引擎上的效果、`LocalDate` 与 `DECIMAL(10,2)`
的映射）。类名以 `IT` 结尾，surefire 默认不收集，只有显式 `-Dtest=` 才会执行——这就是统一入口的
`--it` 分支（内部展开为 `-pl leaderboard-service -am test -Dtest=... -Dsurefire.failIfNoSpecifiedTests=false`，
`-am` 连带的 `common`/`api` 没有该测试，少了这个开关会在无匹配的模块上直接失败）：

```bash
bash scripts/verify/mvn-verify.sh --it
```

准备库（scratch 库，跑完即弃；机械改名灌入 `sql/02-record-db.sql`，验的就是提交里那份 DDL 本身，
不是副本。**禁止连开发库**）：

```bash
# 一次性 scratch 容器（示例口令仅用于本地 scratch，勿复用）
docker run -d --name sport-verify-it-scratch -e MYSQL_ROOT_PASSWORD=probe \
  -e MYSQL_DATABASE=task108_it -p 3309:3306 mysql:8.0
sed 's/record_db/task108_it/g' sql/02-record-db.sql \
  | docker exec -i sport-verify-it-scratch mysql -uroot -pprobe task108_it

export TASK108_IT_URL='jdbc:mysql://127.0.0.1:3309/task108_it?useSSL=false&allowPublicKeyRetrieval=true&serverTimezone=Asia/Shanghai'
export TASK108_IT_USER=root
export TASK108_IT_PASSWORD=probe
bash scripts/verify/mvn-verify.sh --it
docker rm -f sport-verify-it-scratch   # 用完删掉
```

三个变量缺任一个，该测试即被 `assume` 跳过而构建仍以 0 退出——**被跳过不得计入通过**：入口会在
stderr 打出"按口径记为未覆盖"的提示，台账须照此记录，不得据此声称真库路径已验证。


## JWT 鉴权闭环（注册/登录 + 网关统一鉴权 + 数据隔离，选型理由见 [ADR-0007](docs/adr/0007-鉴权设计.md)）

**从「调用方自报家门」升级为「网关统一认定身份」**：全项目 6+ 处「骨架无认证、userId 显式携带」
的技术债一次性收口。设计要点：

- **签发端**（user-service）：`POST /api/auth/register`（BCrypt 哈希 + 手机号唯一 → 2001）、
  `POST /api/auth/login`（错密码 → 401 + 计失败）、`POST /api/auth/refresh`（refresh 换新 + 轮换作废旧 refresh）。
  登录签发 access 时从库读 `role` 写入 role claim 并随响应返回（前端据此判断是否可进管理端）。
- **校验端**（gateway）：GlobalFilter 校验 `Authorization: Bearer`（失败 401/1001），解析 userId 注入
  `X-User-Id`、role 注入 `X-Role` 透传下游（覆盖外部伪造同名头）；白名单为**发 token 入口逐端点精确清单**
  `/api/auth/register`、`/api/auth/login`、`/api/auth/refresh`、`/api/auth/logout`（凭 refresh token 自洽吊销，
  不依赖身份头）与 `/actuator/health*` 探针、`/user/ws-notifications`（STOMP 握手，鉴权下沉到 CONNECT 帧）。
  **内部面双层防线**（TASK-251）：① 网关入口对所有分支剥离入站 `X-Internal-Token`，并在白名单判断之前
  把任一路径段为 `internal` 的请求一律 **404**（外部不可达语义、不泄露存在性，覆盖全部七条路由，含
  StripPrefix 后落上游 `/internal/**` 的 `/user/internal/**` 形态）；② 服务本地 `/internal/**` 仍按
  `InternalApiAuthFilter` 校验 `X-Internal-Token`（值为仓库根 `.env` 的 `INTERNAL_API_TOKEN`，
  compose 部署路径为必填插值、缺值即解析失败）。**内部面只走服务间 Feign 直连或本机 8081-8085**——
  网关侧不存在可用的 internal 路由，此前 README「网关无 /internal 路由」的表述由此升级为「网关主动拒绝」。
- **治理面 RBAC**（add-admin-rbac）：最小角色模型 USER/ADMIN 二态，注册默认 USER、仅经
  `POST /internal/auth/grant-admin` 显式授予 ADMIN；`/admin/**` 与规则版本接口（`/verify/rules/**`）
  从白名单移除并纳入角色校验——未登录 401（1001）、普通用户 403（1002）、ADMIN 放行；
  开关 `app.auth.admin.enabled`（默认 true）保留灰度。
- **数据隔离**（record/user/leaderboard）：业务 controller 的 userId 已改从 `X-User-Id` 读取，
  显式携带值不一致 → 403（1002 越权）。
- **refresh 轮换**：refresh 存 Redis（`auth:refresh:{userId}:{jti}`，TTL=7d），刷新时 GETDEL 原子作废旧 jti → 防重放。
- **refresh 下发通道（HttpOnly cookie，TASK-205）**：login/refresh 成功后 refresh 不再随 body 下发，改经
  `Set-Cookie`（`refresh_token`；HttpOnly；SameSite=Lax；Path=/api/auth；maxAge 对齐 refresh 存活 TTL）
  下发；前端凭 cookie 回传（withCredentials、body 无凭证字段）完成轮换；logout 以 cookie 优先、body 兜底
  吊销并 Set-Cookie maxAge=0 清除浏览器残留。XSS 因 HttpOnly 无法读取 refresh，凭证窃取窗口由 refresh 存活期
  收敛为 access 15min 短窗口。反转边界：`access` 仍需 JS 可读（Authorization: Bearer 头 + STOMP CONNECT
  帧级鉴权均依赖它），故 access 不 cookie 化，这是本课题声明接受的设计权衡。
- **降级开关**：`app.auth.enabled`（默认 false）= 旧行为（显式携带 userId，压测脚本不破坏）；
  切 true 强制鉴权 + 数据隔离（需同步更新压测脚本带 token）。
- **上线前加固清单**（TASK-191 生产姿态硬约束）：
  - 开启鉴权：`APP_AUTH_ENABLED=true`（环境变量）或 yml 覆盖（网关唯一身份边界，关闭时业务面裸透传）
  - `JWT_SECRET` 强随机注入（≥32 字节，与 user-service 一致）
  - `GOVERNANCE_TOKEN` 注入（治理面签名凭证 HMAC 密钥，≥32 字节；TASK-201 升级：网关按
    `HmacSHA256("governance-v1|<ts>|<role>")` 每请求签发签名凭证，verify/leaderboard 服务侧验签并断言
    role=ADMIN——容器栈治理面从静态共享密钥升级为 HMAC 签名凭证，前置**同批重启**网关与
    verify/leaderboard（旧静态格式在新验签下天然 403），**跨机部署需 NTP 对时**，
    **时间窗 300s 内可重放、不绑路径**为声明接受的权衡）
  - `APP_SECURITY_STRICT=true`：密钥缺失或鉴权关闭即拒启（本课题联动后为双重硬约束）
  - actuator 收敛：见既有「生产 profile 应收敛 actuator」说明（:216 附近）
- **登出与吊销语义**：POST /api/auth/logout 携 refreshToken 即刻作废（此后轮换 401；无效 token 幂等成功）；access 15min 无状态短窗口为声明接受的权衡（RFC 6749 精神：access 短命无状态、refresh 有状态可吊销）；紧急封禁（user.status=0）拒新登录/刷新（TASK-202 起 refresh 续签亦校验存续与封禁，封禁即拒续签、强制下线），已签发 access 需等自然过期；角色变更（`/internal/auth/grant-admin` 授予、`/internal/auth/revoke-admin` 撤销）在重新登录或 refresh 续签后生效，最长延迟=当前 access 剩余时效，主动续签即时——完全收敛的黑名单机制属后续可选课题
- **自助改密（TASK-208）**：`POST /api/auth/change-password`（请求体 `{oldPassword,newPassword}`，auth.enabled=true 时以网关注入 X-User-Id 定位被改密用户，self-ownership 隐式成立，body 不携 userId）；旧密码错误/账号不存在或封禁 → 401（1001，与登录/封禁续签同口径不枚举）、新旧相同 → 400@Valid、新密码 BCrypt 哈希落库后**全量吊销该用户所有存活 refresh**（auth:refresh:{userId}:*）；此后已签发 refresh 即刻 401（窃取会话窗口收敛为 0），存量 access 无状态、最长仍在 15min 短窗口内自然过期（TASK-202 时效口径），故改密后前端应清除本地 token 引导重新登录
- **设置页通知偏好（TASK-210）**：Web 设置页（`/settings`）在改密表单下方新增「通知偏好」区块，按类型开关经 GET/PUT `/api/notifications/preferences` 读取与保存，类型列表动态渲染自响应（不硬编码）
- **我的记录端点与个人统计面板（TASK-211）**：`GET /record/api/records/my?page&size` 分页返回本人记录概要（`RecordSummaryDTO`：id/sportType/distance/status/createdAt），归属即身份——auth.enabled=true 时从网关 `X-User-Id` 解析（缺→1001/401），false 时必填 `userId` 查询参数（缺→400 PARAM），过滤即身份无越权；page 下限 1、size 默认 20 上限 500。Web 首页（`/index`）登录态显示个人仪表盘：总里程/记录数/通过率（PASSED+RE_PASSED 口径）统计卡 + 近 30 天每日里程迷你条形图（纯 CSS 高度比例、零新依赖）+ 最近记录前 10 条，均来自单次 size=500 拉取（超 500 条为已知部分统计限制）；未登录态首页保留原欢迎链接
- **记录轨迹查看（TASK-213）**：Web 新增 `/record-detail` 页，经既有 `GET /record/api/records/{id}/points`（分页 size=500 单次拉取）读取轨迹，用 min-max 归一化把 lat/lng 投影到固定 viewBox 的 SVG（polyline + 起点绿/终点红标记 + 逐点悬停 seq/speed/ts）；入口在首页「最近记录」行「查看轨迹」（recordId 经路由 query 传递）；归属由服务端 TASK-204 归属校验裁决（非本人 → 403/1002 权限错误态，前端不做本地身份判断、不绕过）；零新依赖（纯 SVG），真实地图底图（Leaflet + OSM 瓦片）因需外部瓦片源决策而延后；>500 点为已知部分轨迹限制
- **登录锁定双维度**：单 (phone,ip) 组合失败达阈值锁该组合（机主本人 IP 无感）；跨 IP 累计达兜底阈值锁全账号（防分布式爆破）；IP 取 X-Forwarded-For 尾段（网关注入，前置段不可信）
- **登录失败锁定**（add-login-lockout）：窗口（15min）内同一 (phone,ip) 组合连续失败达组合阈值（5）锁该组合、跨 IP 累计达全账号兜底阈值（20）锁全账号 → 写 `auth:lock:{phone}`
  （Redis，TTL=锁定时长），登录入口前置检查直接拒绝（403/1002「账号已临时锁定」，不校验密码、防撞库 + 省 BCrypt）；
  到期自动解锁、登录成功清零计数与锁定；`app.auth.lock.*` 可配，`enabled=false` 回退仅计数告警，Redis 故障降级仅告警不阻断登录（见 ADR-0007）。

冒烟验证（默认开关关闭时）：先登录拿 token，再带 token 调业务接口。

```bash
# 注册 → 登录拿双 token
curl -X POST http://127.0.0.1:8080/api/auth/register -H 'Content-Type: application/json' \
  -d '{"phone":"13800000001","password":"pass123","nickname":"demo"}'
curl -X POST http://127.0.0.1:8080/api/auth/login -H 'Content-Type: application/json' \
  -d '{"phone":"13800000001","password":"pass123"}'
# → {"code":0,"data":{"accessToken":"...","refreshToken":"...","tokenType":"Bearer","expiresIn":900}}
# 带 token 调业务接口（auth.enabled=true 时强制；false 时旧行为仍可显式携带 userId）
curl http://127.0.0.1:8080/user/api/friends?page=1\&size=20 \
  -H "Authorization: Bearer <accessToken>"
# 无 token → 401（1001）；A 的 token 带 B 的 userId 参数 → 403（1002）
```

## 生产部署：反向代理协同（TLS 终止 + 多域名 CORS）

网关默认单点对宿主机 8080 直连即可使用（见「快速开始」）。**生产部署网关位于反向代理
（Nginx / K8s Ingress / 云厂商 SLB / 应用型负载均衡）之后，网关与代理需按以下姿态协同**
（TASK-247 候选 H2 落地，自动化演练见 `gateway-service` 的 `GatewayProductionPostureTest`）：

### 1. TLS 终止与真实协议识别（`X-Forwarded-Proto`）

反代在后面终止 TLS（客户端 ↔ 代理走 https，代理 ↔ 网关走 http 内网），并在转发时透传
`X-Forwarded-Proto`、`X-Forwarded-Host`、`X-Forwarded-Port`。网关配置：

```yaml
server:
  port: 8080
  forward-headers-strategy: framework   # 框架策略：按 X-Forwarded-* 还原客户端真实协议/域名
```

以 Nginx 为例（`proxy_set_header` 三段缺一不可，否则网关识别不到 https）：

```nginx
location / {
    proxy_pass http://gateway-service:8080;
    proxy_set_header Host              $host;
    proxy_set_header X-Forwarded-Proto $scheme;   # https（客户端实际协议）
    proxy_set_header X-Forwarded-Host  $host;
    proxy_set_header X-Forwarded-Port  $server_port;
}
```

K8s Ingress 默认自动注入 `X-Forwarded-Proto/Host/For`；云厂商 SLB 一般在「监听转发配置」勾选
「透传客户端请求头」。未透传时 `forward-headers-strategy: framework` 存在被客户端伪造
`X-Forwarded-Proto` 的风险——**生产必须仅信任反代透传的真实头**（内网隔离 + 反代覆盖同名头）。

### 2. 跨域多域名白名单（`CORS_ALLOWED_ORIGINS`）

网关 `globalcors` 的允许来源由环境变量 `CORS_ALLOWED_ORIGINS` 注入（逗号分隔，多域名），
`allowCredentials=true` 故禁止 `*`。本地默认回退 `http://127.0.0.1:5173,http://localhost:5173`
（Vite 前端源，零扰动）；**生产部署把浏览器实际访问的前端域名（可多个）注入**，例如：

```bash
export CORS_ALLOWED_ORIGINS=https://sports.example.com,https://admin.example.com
```

注入进 Compose 时（见 `docker-compose.services.yml` 的 `gateway-service.environment`，未注入则回退本地默认）：

```yaml
CORS_ALLOWED_ORIGINS: "${CORS_ALLOWED_ORIGINS:-http://127.0.0.1:5173,http://localhost:5173}"
```

行为：白名单内 Origin 的预检 OPTIONS 回显对应 `Access-Control-Allow-Origin` 且
`Access-Control-Allow-Credentials: true`；未白名单的恶意 Origin（如 `https://attacker.com`）
拿不到任何 CORS 响应头，跨域带凭证（`Cookie: refresh_token=...`）请求因此无法从恶意站点发起。

### 3. 跨域 Cookie 凭证透传

前端跨域请求需带 `credentials: 'include'`（fetch/XHR 的 `withCredentials`），浏览器才会带
`Cookie: refresh_token=...` 发送并接受网关的凭证响应。网关全局过滤链对
`/api/auth/**`、`/user/**` 等路由**原样透传 Cookie 请求头不做剥离**（`refresh_token` 为 HttpOnly
Cookie，TASK-205；凭证窃取窗口由 refresh 存活期收敛为 access 15min 短窗口），下游 user-service
据此完成刷新/轮换。链路要求：前端来源必须在 `CORS_ALLOWED_ORIGINS` 白名单内且
`Access-Control-Allow-Credentials: true`（已由 §2 保证），否则浏览器拒绝携带 cookie，刷新将 401。

## 监控与告警（Prometheus + Grafana，选型理由见 [ADR-0003](docs/adr/0003-监控选型.md)）

`docker compose up -d` 已包含监控栈（prometheus:9090 / grafana:3000），无需额外命令。各服务经
`/actuator/prometheus` 暴露 Micrometer 指标（JVM / HTTP / 连接池），Prometheus 在 compose 网络内按
服务名抓取 `gateway-service:8080` / `user-service:8081` / `record-service:8082` / `verify-service:8083` /
`leaderboard-service:8084` / `mapmatch-service:8085`（容器化形态为权威口径；宿主机进程开发态监控降级容忍，见 prometheus.yml 注释）。
**生产 profile 应收敛 actuator**：收窄 include（或管理端口隔离 + 内网抓取），网关不转发 actuator；本地演示的 prometheus/metrics 公网可读配置不可直接用于生产（见 ADR-0007 §10）。

| 访问入口 | 地址 | 说明 |
| --- | --- | --- |
| Prometheus 控制台 | http://127.0.0.1:9090 | Status → Targets 看抓取状态；Alerts 看告警 firing/pending |
| Grafana 面板 | http://127.0.0.1:3000 | 账号 `admin/admin`，打开预置面板「运动记录校验系统 · 全局监控总览」 |
| 指标端点（示例） | `curl http://127.0.0.1:8081/actuator/prometheus` | 任意服务均可，含 `jvm_` / `http_server_requests_` 前缀指标 |

预置面板 8 块：服务可用性（up）、HTTP QPS、P95 延迟（200ms 红线，对齐审批版 §8.2）、5xx 错误率（5% 红线）、
JVM 堆已用/上限、GC 暂停速率、HikariCP 连接池、JVM 线程数；数据源与面板均 provisioning 预置，零手工配置。

告警规则（`prometheus/alert-rules.yml`，firing 目前在 Prometheus 控制台可见，通知渠道 Alertmanager 属后续项）：

| 告警 | 条件 | 级别 |
| --- | --- | --- |
| ServiceInstanceDown | `up == 0` 连续 1 分钟（停任一服务即可演示 firing） | critical |
| HttpErrorRateHigh | 5xx 占比 >5% 连续 2 分钟 | warning |
| HttpP95LatencyHigh | P95 >200ms 连续 2 分钟（§8.2 延迟预算） | warning |
| JvmHeapUsageHigh | 堆使用率 >80% 连续 5 分钟 | warning |

## 规则灰度发布（版本快照 + 采样路由 + 秒级回滚，选型理由见 [ADR-0004](docs/adr/0004-规则灰度发布.md)）

新规则不再「一改全体生效」：管理员把候选阈值创建为版本（`rules_json` 快照落库），按
`userId%100 < gray_ratio` 采样小流量验证；异常置 0 秒级回滚（本实例即时失效 + Redis 广播扇出，
上界 60s TTL 收敛）；稳定后全量发布，旧版本自动 RETIRED。灰度期间执行库内快照而非 Nacos 实时配置，
消除观察期配置漂移；同一用户采样键恒定，分支不抖动。

| 操作 | 接口（经网关，需 ADMIN 角色 token） | 说明 |
| --- | --- | --- |
| 创建版本 | `POST /verify/rules/versions` | body 可带 `rules`（新阈值快照）与初始 `grayRatio`；缺省快照当前基线 |
| 调灰度比例 | `PATCH /verify/rules/versions/{id}/gray` | 0-100；**0 = 秒级回滚** |
| 全量发布 | `POST /verify/rules/versions/{id}/activate` | gray=100 + ACTIVE，旧版本全部 RETIRED |

冒烟实录（同一 5.8 m/s 轨迹，基线阈值 5.5 / 灰度快照 6.6，走 提交→MQ→校验 真实链路）：灰度 10% 时
userId=105（%100=5）PASSED、userId=150 REJECTED；回滚置 0 后 105 立即 REJECTED；全量后 150 也 PASSED。
完整实录见 [交付说明](spec/changes/archive/add-rule-grayscale/交付说明.md)。

## 运动类型阈值分级（骑行误拦治理，规范「阈值按类型分维度」，见 [ADR-0004](docs/adr/0004-规则灰度发布.md) §5）

R1-R4 阈值不再全运动类型共用一套：`verify.rules.by-sport-type.<TYPE>.*` 按类型独立标定，
RUNNING 沿用 5.5 m/s，CYCLING 速度上限放宽至 15 m/s（正常骑行 6~8 m/s 不再被 R1 误判），
WALKING 取 3.5 m/s。判定时引擎按记录的 sportType 取对应阈值集；提交接口缺省回退 RUNNING、
枚举外取值拒绝（3007）。快照（rules_json）同步升级为按类型嵌套，旧扁平结构自动回退单套阈值
（灰度既有数据不越界）。灰度（userId%100 选版本）与类型维度正交：先取版本，版本内再按类型取阈值。
压测样本已支持多类型：骑行画像（sportType=CYCLING，6~8 m/s）进入正样本集不再被误杀。

## 榜单独立服务（服务数 4→5，选型理由见 [ADR-0005](docs/adr/0005-服务划分.md)）

榜单读热与事件沉淀拆为独立 `leaderboard-service`（8084）：record-service 保留记录分片 + 点赞，
榜单查询经网关 `/leaderboard/api/leaderboard?type=overall|friend`；VERIFIED/REJECTED 事件由
独立消费组 `leaderboard-consumer-group` 在 leaderboard-service 消费入榜/回滚（record 侧消费者已下线，
无双写）；贡献表 `leaderboard_contribution` 复用 record_db（物理隔离拆库为可选项）；
对 `sport_record` 仅只读快照查询（Mapper 结构上无写方法）。

### 日期范围榜单（周榜 / 月榜，`add-leaderboard-range`）

`GET /leaderboard/api/leaderboard/range?start=YYYY-MM-DD&end=YYYY-MM-DD&size=N` 对贡献表
`leaderboard_contribution` 做单查询聚合：`status=ACTIVE` 且 `settled_at` 落入半开窗口
`[start 0:00, end+1 日 0:00)` 的里程 `SUM(distance) GROUP BY user_id` 降序取前 N
（默认 50、上限 500），rank 从 1 起、昵称批量补齐。**settled_at 归属口径**：贡献按结算时间
（非记录创建时间）归属周期——settled_at 由定时结算任务批量盖章（见下）；end 当日 0 点即排除
本窗（半开）。**自然周期组装**：周 = ISO 周一、月 = 本月 1 号为 start、end=今天（进行中周期可见）。
已回滚（非 ACTIVE）行不入窗。范围榜为公共聚合面（无身份隔离）；`settled_at` 无专用索引为
已登记已知限制（全局禁加索引，见任务书 S0），生产需独立 perf 课题引入。

## 道路拓扑匹配（服务数 5→6，选型理由见 [ADR-0006](docs/adr/0006-空间匹配.md)）

校验引擎从「规则链」升级为「规则链 + 空间真实性」双保险：R1-R4 检测轨迹自身反常（匀速/加速度/
停留/距离），识别不了「轨迹不在任何真实道路上」的悬浮伪造。R5 离路规则（verify-service 首个
远程规则）经 Feign 调独立 `mapmatch-service`（8085）把轨迹吸附到真实 OSM 路网，以离路比例
`offRoadRatio` 与阈值比较：>0.5 记 SOFT、>0.8 升级 HARD（整段悬浮海面/楼顶，直接拒绝）。

- 路网：真实 OSM 单城市切片（Overpass 下载上海人民广场周边，与压测样本同基准），PostGIS
  `road_edge` 道路边表 + GIST 空间索引；导入脚本幂等可重跑（`scripts/mapmatch/import-road-network.sh`）。
- 匹配：最近边投影两段式——`ST_DWithin`+GIST 索引预筛候选边，Java 局部投影逐线段算垂距；
  采样上限 200 点防超时；HMM 全局匹配为进阶项。
- 降级：mapmatch 不可用时 Resilience4j 熔断 → R5 降级「不命中」记 warn，校验主链路不挂（对照 T11）。
- 冒烟实录：沿南北高架轨迹 PASSED（hits 空）；黄浦江江面悬浮轨迹 REJECTED
  （`R5_OFFROAD/HARD off-road ratio 1.00, avg 143m, max 161m`，score 70）；停 mapmatch 后提交
  校验正常完成（R5 降级不命中）。

## 压测结果摘要（完整数据与因果见 [docs/perf/压测报告.md](docs/perf/压测报告.md) / [ADR-0002](docs/adr/0002-压测与优化实录.md)）

本地单机实测（Ultra 7 255HX / 15.4GB / Docker Desktop；环境快照与口径见报告 §2）：

| 验收项 | 目标 | 实测 |
| --- | --- | --- |
| 伪造拦截率 | ≥90% | **100%**（200 条正负样本集，五类伪造模式全拦截） |
| 真实通过率 | ≥95% | **100%** |
| 校验链路端到端 P50 | <200ms（P95 口径） | **20.3ms**（突发 200 条时消费调度尾部 ~0.5s，成因与改进见报告 §4.2） |
| 提交吞吐 @100 并发 | — | **35.5 → 136.8 QPS（3.9×）**，P95 3.76s→1.60s |
| 错误率 @500 并发 | — | 6.85% → **0%** |
| Sentinel 网关限流 | 5k QPS 配置基线 | 100 QPS 档实测 **99.35% 超限 429 拦截**（网关侧拒绝 P50 2.2ms） |
| 熔断降级转人工 | verify 挂→转人工，主链路不挂 | 故障期 30/30 提交成功；熔断器 OPEN 实证；恢复后 30/30 自愈收敛 |

优化动作（前后对比与因果）：轨迹逐条 INSERT→单分片批量 INSERT（**现默认批量**，复现基线显式 `record.track.batch-insert-enabled=false`）+ 连接池 10→30；
演示吞吐天花板可选叠加 `docker-compose.perf.yml`（`innodb_flush_log_at_trx_commit=2`：崩溃最多约 1 秒已提交丢失；默认 compose 不启用；**生产禁止**）；
组合索引 `idx_record_seq` 消除轨迹查询 filesort（EXPLAIN 实测 3.71→1.85ms，Sort 节点消失）。

```bash
# 一键复现（生成样本→基线→优化→复测→限流/熔断验证，详见压测报告 §9）
bash scripts/perf/run-perf.sh gen
bash scripts/perf/run-perf.sh start-services
bash scripts/perf/run-perf.sh quality base && bash scripts/perf/run-perf.sh load 100 2000 base
```

## 关键决策（详见 [ADR-0001](docs/adr/0001-版本矩阵与技术选型.md) / [ADR-0002 压测与优化实录](docs/adr/0002-压测与优化实录.md) / [ADR-0003 监控选型](docs/adr/0003-监控选型.md) / [ADR-0004 规则灰度发布](docs/adr/0004-规则灰度发布.md) / [ADR-0005 服务划分](docs/adr/0005-服务划分.md) / [ADR-0006 空间匹配](docs/adr/0006-空间匹配.md)）

- 版本矩阵锁定：**Java 21 + Boot 3.2.4 + Cloud 2023.0.1 + SCA 2023.0.1.0**（不升 Boot 3.3，SCA 2023 分支不兼容）。
- Nacos 2.3.2 同时承担注册中心与配置中心（`spring.config.import: optional:nacos:*`，Nacos 不可用不阻塞启动）。
- MySQL 单实例三库（user_db/record_db/verify_db）逻辑隔离；ShardingSphere 按 user_id%16 分片 track_point。
- RocketMQ 5.2 + `rocketmq-spring-boot-starter 2.3.1` 独立集成；broker 配 `brokerIP1=127.0.0.1` 使宿主机服务可直连。
- 服务间熔断 Resilience4j（Feign 降级转人工）、入口限流 Sentinel（网关 5k QPS 基线）——限流管流量、熔断管依赖。
- 规则灰度：版本快照落库（灰度期隔离 Nacos 竞态）+ `userId%100` 采样（同用户恒定同分支）+ Redis 广播失效缓存（秒级回滚，TTL 兜底）；全量乐观迁移保证至多一个 ACTIVE（[ADR-0004](docs/adr/0004-规则灰度发布.md)）。
- 服务划分 4→5：榜单读热/事件沉淀独立为 leaderboard-service（数据热点隔离、读写分离、独立降级面），贡献表复用 record_db，对记录域只读防双写（[ADR-0005](docs/adr/0005-服务划分.md)）。
- 服务划分 5→6 + 空间真实性：道路拓扑匹配独立为 mapmatch-service（PostGIS 真实 OSM 路网 + 最近边投影，HMM 进阶），R5 远程规则接入既有规则链，熔断降级不命中不阻断校验（[ADR-0006](docs/adr/0006-空间匹配.md)）。
- 鉴权闭环：网关统一鉴权（唯一入口 = 唯一信任边界，注入 X-User-Id 且覆盖伪造同名头）+ 双 token（access 15min / refresh 7d）+ refresh 轮换存 Redis（GETDEL 原子作废防重放）+ BCrypt 密码哈希（独立 spring-security-crypto，不拉全家桶）+ auth.enabled 降级开关（默认 false 兼容压测，见 [ADR-0007](docs/adr/0007-鉴权设计.md)）。
- 登录爆破防护：窗口内失败达阈值写 `auth:lock:{phone}` 临时锁定，登录入口前置检查直接拒绝（不校验密码、不消耗 BCrypt）、锁定期满自动解锁、成功登录清零（见 [ADR-0007](docs/adr/0007-鉴权设计.md) add-login-lockout）。
- 治理面 RBAC：最小角色模型 USER/ADMIN（刻意最简，不用 Spring Security ACL）+ access token 携带 role claim（签发端背书，网关解析）+ `/admin/**` 与规则版本接口仅 ADMIN 可访问（普通用户 403/1002）+ 内网授予接口显式授予 + `app.auth.admin.enabled` 灰度开关（默认 true 关门，见 [ADR-0007](docs/adr/0007-鉴权设计.md) add-admin-rbac）。
- 所有 JSON 接口统一 `{"code":0,"message":"success","data":...}` 结构（错误码表见审批版 §4.8）。

## 目录约定

```
spec/           openspec 规范（specs/ 能力域基线 + changes/ 变更提案与差异）
docs/           需求文档与 ADR；docs/perf/ 压测报告与原始数据（data/raw 为逐请求 CSV/JSON）
scripts/perf/   压测工具（零依赖 JDK21 单文件程序）与一键驱动脚本
scripts/verify/ 统一验收入口（mvn-verify.sh）、退出码与依赖来源判据、本机环境变量样例 env.example
scripts/mapmatch/  OSM 路网导入脚本（Overpass 下载 + 零依赖导入器 + 建表 SQL，幂等可重跑；data/ 为生成物不入库）
sql/            各库幂等建表脚本（docker-entrypoint-initdb.d 首次自动执行）+ migrations/ 手动迁移
rocketmq/       Broker 本地配置
prometheus/     抓取配置（prometheus.yml，六服务 job）与告警规则（alert-rules.yml）
grafana/        数据源/面板 provider 预置（provisioning/）与预置面板 JSON（dashboards/）
web/            # 前端控制台（Vue3 + Vite + TS + Antd + Tailwind + Axios + Vue Query）
```

## 变更交付

校验引擎（`add-verify-engine`）、好友（`add-friend-module`）、点赞（`add-like-module`）、
排行榜（`add-leaderboard-module`）、压测与优化实录（`add-load-test-report`）、可观测性（`add-observability`）、
规则灰度发布（`add-rule-grayscale`）、榜单独立服务（`add-leaderboard-service`）、
道路拓扑匹配（`add-mapmatch-service`）、JWT 鉴权闭环（`add-jwt-auth`，注册/登录 + 网关统一鉴权 + 数据隔离，见 ADR-0007）、治理面 RBAC（`add-admin-rbac`，User role 字段 + access role claim + 网关 `/admin/**` 与规则版本接口角色校验 + 内部授予接口）、运动类型阈值分级（`add-sport-type-threshold`，SportType 枚举 + 阈值按类型分维度 + 引擎按类型判定 + 快照嵌套兼容）均以独立 openspec 变更交付，交付说明见各目录下 `交付说明.md`。

## 后续变更（待办）

Sentinel 规则 Nacos 动态化、突发场景消费调优——
均以独立 openspec 变更落地，见 `spec/changes/`。
