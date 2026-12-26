# R5 双路径预注册回归期望

Sports 收尾项 C。把独立复核报告 §5 确认的 **同一夹具、两种坐标精度口径** 落成两条独立、版本化的
R5 回归期望，并提供一个零依赖 Node 校验器。**本目录不改**原 `expected-table.json`、原 730/731 日志、
旧证据目录，也不改原 R5 `0.56 / 111` 单测。

## 1. 两条路径（`r5-dual-path-expectations.json`）

固定夹具：`sar-paired-t04-s04`，SHA-256 `398dd214...bf1e2ec`（4,399,600 bytes），原始 1,755 点，
固定 max=200 采样，公式 `floor(i*(n-1)/(200-1))`，200 个唯一索引，sampled seq SHA-256
`4b84714a...ed74a6`。两条路径共用同一采样序列，均要求 R5 `HIT/SOFT`、业务初判终态
`REJECTED / verdict=2 / score=70 / status=3 / businessReasonCode=RULE_HIT`。

| path id | 输入口径 | sampled | matched | offRoad | matchedRatio | offRoadRatio | R5 detail 必须含 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| `direct-original-precision` | 原始 JSON double 直调 mapmatch（未落库） | 200 | 89 | 111 | 0.445 | 0.555 | `off-road ratio 0.56 over 111/200 points, avg 38m, max 121m` |
| `verify-db-decimal-10-6` | `DECIMAL(10,6)` 回读点经真实 verify-service | 200 | 90 | 110 | 0.45 | 0.55 | `off-road ratio 0.55 over 110/200 points, avg 38m, max 121m` |

路径 B 的**证据依据**（写在 `paths[1].evidenceBasis`，是解释证据，**不是动态容差**）：

- `lat/lng` 列类型 `DECIMAL(10,6)`；与原精度相比仅 `lat/lng` 变化（六位小数），逐点距离变化但只有
  `sampleIndex=70 / seq=616` 跨过 25 m snap 阈值：原精度 `25.002757162 m`（off-road）→ 回读
  `24.985165409 m`（matched），差 `-0.017591752 m`（17.591752 mm）。
- 因此 verify 实际是 90 matched / 110 off-road / 0.55，**不得改写成 111 / 0.56**；原始精度直调才是
  89 / 111 / 0.56（0.555 HALF_UP 显示 0.56）。

固定路网（`road` 块，按 B 并行实现的最终字段名预注册）：

- `sourceOsmSha256`：`6fb0f544fe1abae17079210f476905077465f1bb7c016e280c785572ebbb002f`
- `roadDatasetId`：`sports-roadnet:v1:70adbed0a66dc9d8d5d8874ea7052b19253ca7bddb249b4412ca8755962dc5af`
- 7,676 边 / 7,676 distinct way / 55 track / 468,972 m；旧 `roadDatasetVersion`
  `sha256:6fb0…` 等同 `sourceOsmSha256`，只出现在旧证据里（`road.contract.legacyFieldInOldReplay`）。
- 基线 `bcb7043` 尚未合并 B，所以本预注册的 `roadDatasetId` / `sourceOsmSha256` 是新候选
  verify / mapmatch / 证据包的期望字段；旧 replay 里没有 `roadDatasetId`，校验旧证据时只核对
  legacy `roadDatasetVersion == "sha256:" + sourceOsmSha256`。B 合并后若字段架构有变，只做适配并记录，
  不改预注册值。

`preregisteredFrom` 记录只读旧证据的 9 个路径、字节数和 SHA-256（独立复核根
`D:/code/sports-independent-recheck-20261226`），包括本报告 §5 的 `results/r5/replay-summary.json`、
`precision-delta-summary.json`，原 `expected-table.json`、`regression-result.json`、
`raw-assertions.json`、旧 `run-regression.mjs`/`lib.mjs`、`road-network-import.json`。

## 2. 校验器用法（零依赖 Node ≥ 18）

```powershell
# 自检：期望 JSON 结构、任务约定值、计数/比例/R5 SOFT 阈值推导
node scripts/regression/validate-r5-evidence.mjs --self-check

# 校验旧配对回放证据（推荐：证明预注册绑定旧证据，且旧 730/731 保持原样）
node scripts/regression/validate-r5-evidence.mjs --old-replay D:/code/sports-independent-recheck-20261226/results/r5/replay-summary.json

# 校验主 Agent 合并后新候选的规范化双路径证据包（schema 见 §3）
node scripts/regression/validate-r5-evidence.mjs --evidence <dual-path-evidence-bundle.json>
```

选项：`--json`（机器可读全量输出）、`--expectations <file>`、`--precision-delta <file>`、`--help`。
退出码：0 全部通过；1 有校验失败；2 用法/读取错误。

`--old-replay` 会核对：

1. `preregisteredFrom.files` 的 9 个旧文件字节数/SHA-256 未变（旧证据只读未被改写）；
2. `replay-summary.json` 的 fixture/scenario、200 采样公式与 seq 哈希、8 次调用（originalFull×3、
   originalSampled×1、dbFull×3、dbSampled×1）、4 组请求体哈希绑定；
3. 两条路径的 counts/ratios/avg/max/nearby、derived 显示值与 detail fragment；
4. `precision-delta-summary.json`：200 点变化、唯一 crossing `sampleIndex=70/seq=616`、
   25.002757162→24.985165409、17.591752 mm、原/回读坐标串；
5. 旧 `expected-table.json` 仍为 89/111、0.445/0.555、SOFT/HIT、REJECTED/2/70；
6. 旧 `regression-result.json` / `raw-assertions.json` 仍为 54 场景 53 过、731 断言 730 过，唯一失败
   `sar-paired-t04-s04:API_R5_HIT_DETAIL`（期望 0.56/111，实际 0.55/110）。

也可在 Node 中 `import { checkExpectations, verifyPreregisteredSources, validateOldEvidence,
validateEvidenceBundle } from "./scripts/regression/validate-r5-evidence.mjs"`，把校验结果并入新 runner。

## 3. 新候选证据包 schema（主 Agent 合并后使用）

主 Agent 在新候选 54 条实采结束后，对 `sar-paired-t04-s04` 按两条路径各采集一份证据，汇总成下面的
JSON（推荐路径用对象键；校验器也接受 `paths` 数组带 `id`）：

```json
{
  "schemaVersion": 1,
  "kind": "sports-r5-dual-path-evidence",
  "scenarioId": "sar-paired-t04-s04",
  "fixtureSha256": "398dd21482a3198ecdf1615b0ef23e04ebd0f08ffc82d24ed9ab1ff22bf1e2ec",
  "sampling": {
    "maxSampledPoints": 200,
    "originalPoints": 1755,
    "sampledCount": 200,
    "uniqueIndexCount": 200,
    "firstIndex": 0,
    "lastIndex": 1754,
    "sampledSeqSha256": "4b84714ae2bc5026478171bee5db5d544ce50fd5edbb2041d3fd7bdba8ed74a6"
  },
  "paths": {
    "direct-original-precision": {
      "mapmatch": {
        "sampled": 200, "matched": 89, "offRoad": 111,
        "matchedRatio": 0.445, "offRoadRatio": 0.555,
        "avgOffRoadDistanceMeters": 37.59210750587087,
        "maxOffRoadDistanceMeters": 120.5492555578243,
        "samplesWithNearbyRoad": 200,
        "httpStatus": 200, "code": 0
      },
      "r5": { "outcome": "HIT", "level": "SOFT",
              "detail": "off-road ratio 0.56 over 111/200 points, avg 38m, max 121m" },
      "business": { "status": 3, "verdict": 2, "verdictName": "REJECTED", "score": 70,
                    "businessReasonCode": "RULE_HIT",
                    "ruleOutcomes": {"R1_SPEED":"NO_HIT","R2_ACCEL":"NO_HIT","R3_STAY":"NO_HIT","R4_DISTANCE":"HIT","R5_OFFROAD":"HIT"},
                    "hits": [{"rule":"R4_DISTANCE","level":"SOFT"},{"rule":"R5_OFFROAD","level":"SOFT"}] },
      "road": { "roadDatasetId": "sports-roadnet:v1:70adbed0a66dc9d8d5d8874ea7052b19253ca7bddb249b4412ca8755962dc5af",
                "sourceOsmSha256": "6fb0f544fe1abae17079210f476905077465f1bb7c016e280c785572ebbb002f" }
    },
    "verify-db-decimal-10-6": {
      "mapmatch": {
        "sampled": 200, "matched": 90, "offRoad": 110,
        "matchedRatio": 0.45, "offRoadRatio": 0.55,
        "avgOffRoadDistanceMeters": 37.592313212002516,
        "maxOffRoadDistanceMeters": 120.59345074866172,
        "samplesWithNearbyRoad": 200
      },
      "r5": { "outcome": "HIT", "level": "SOFT",
              "detail": "off-road ratio 0.55 over 110/200 points, avg 38m, max 121m" },
      "business": { "status": 3, "verdict": 2, "verdictName": "REJECTED", "score": 70,
                    "businessReasonCode": "RULE_HIT" },
      "road": { "roadDatasetId": "sports-roadnet:v1:70adbed0a66dc9d8d5d8874ea7052b19253ca7bddb249b4412ca8755962dc5af",
                "sourceOsmSha256": "6fb0f544fe1abae17079210f476905077465f1bb7c016e280c785572ebbb002f" }
    }
  }
}
```

必填核心：`schemaVersion/kind/scenarioId/fixtureSha256`；`sampling` 的 `maxSampledPoints/
originalPoints/sampledCount/uniqueIndexCount/sampledSeqSha256`；两条 path 的 `mapmatch` 计数与两比例、
`r5.outcome/level/detail`、`business.status/verdict/verdictName/score/businessReasonCode`、
`road.roadDatasetId/sourceOsmSha256`。可选字段（`samplesWithNearbyRoad`、`avgOffRoadDistanceMeters`、
`maxOffRoadDistanceMeters`、`httpStatus/code`、`business.ruleOutcomes/hits/businessReasonLabel`、
`sampling.firstIndex/lastIndex`）一旦提供也会被核对；`hits` 按 `rule+level` 排序比较（detail 不参与）。
mapmatch 字段也接受 `sampledPoints/matchedPoints/offRoadPoints/avgOffRoadDistance/maxOffRoadDistance`
别名。校验器还会核对 `matched+offRoad==sampled` 与 `ratio==count/sampled`，并检查 R5 detail
不含另一条路径的片段（防止把 110/0.55 写成 111/0.56 或反之）。

采集要点：

- `direct-original-precision`：原始夹具 1755 点保持 JSON double，不落库，按固定采样顺序直接调
  mapmatch；`mapmatch` 取该次响应的计数/比例，`r5`/`business` 取同一候选按该路径判定的
  R5 结果与初判终态（可由 verify 对原始精度输入的同源校验或 runner 的路径判定给出）。
- `verify-db-decimal-10-6`：真实提交该夹具后，从 verify-result/API 与 MySQL `verification_result`
  取 `mapmatch`（verify-service 经 Feign 拿到的 mapmatch 计数）、R5 detail/level 和终态；应为
  110/0.55、SOFT、REJECTED/2/70/3/RULE_HIT。
- 其余 53 条按既有期望逻辑执行；旧的 730/731 记录与原 expected-table 不覆盖、不改写。

## 4. 合并后的消费顺序（主 Agent）

1. 合并 A/B/C/D（B 的 `roadDatasetId/sourceOsmSha256` 字段生效）后，在新候选环境跑完整 54 条实采。
2. 对 `sar-paired-t04-s04` 产出 §3 证据包 → `node scripts/regression/validate-r5-evidence.mjs --evidence <bundle>` 必须 0。
3. 其余 53 条按既有断言；最终分别报告两条 R5 路径结果，不得把旧的 730/731 改成 731/731 或 732/732
   来掩盖旧证据。
4. 如需复核旧证据只读性：随时运行 §2 的 `--old-replay` 命令。

## 5. 本分支改动范围

- 新增本 README、`r5-dual-path-expectations.json`、`validate-r5-evidence.mjs`。
- `verify-service/.../R5OffRoadRuleTest.java`：保留原 `0.56/111` 边界测试，新增 `0.45/0.55`（90 matched/
  110 off-road）经 `R5OffRoadRule` 产出 `off-road ratio 0.55 over 110/200 points, avg 38m, max 121m`
  且 `RuleLevel.SOFT` 的用例。
- 预注册证据（仓库外）：`D:/code/sports-final-acceptance-20261226/phase-c/preregistration.json`。
- 未运行 Docker/实栈、新候选 54 条实采、全仓构建或 E2E。
