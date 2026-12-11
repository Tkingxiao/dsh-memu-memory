# 主动记忆 A/B 评测与快照凭证

本文说明确定性回放、真实模型 A/B 和快照凭证的评测方法。确定性 harness 不调用模型；数据集的 `annotationSource: "synthetic-proxy"`、`review: "pending"`、`gold: false` 表示合成代理标注，不能作为人工金标或生产效果证明。

- 确定性回放：`scripts/active-memory-ab.mjs`。
- 真实模型运行器：`scripts/active-memory-ab-live.mjs`，仅在显式 `--live` 时联网。
- 结构守卫：`tests/active-memory-ab.test.mjs`。
- 数据集：`tests/fixtures/active-memory-ab/`。

---

## 1. 评测范围

| 问题 | 检查方法 | 结论边界 |
|---|---|---|
| 快照是否固定 | 校验 `throughSeq` 与快照 SHA-256 pin | 合成对话不代表真实用户分布 |
| 调度条件有何差别 | 对同一快照比较旧行为、guide、加权调度 | guide 对模型行为的影响需另用真实模型评测 |
| 凭证与游标是否一致 | 检查身份、状态、id 桶与连续区间 | 结构正确不代表语义判断正确 |
| 覆盖与成本如何比较 | 同时报 oracle 上界、no-value 下界、检查次数和 seed 估算 | 不能把估算写成真实费用或效果提升 |
| 全局干扰是否影响私有写 | 独立比较相关、无关和冲突输入 | held 与可召回覆盖分别统计 |

---

## 2. 运行方式

```bash
# 全量确定性回放，JSON 打到 stdout
node scripts/active-memory-ab.mjs

# 写机器可读报告（CRLF）
node scripts/active-memory-ab.mjs --out artifacts/active-memory-ab.json

# 只跑前 3 个 case / 只跑某一行
node scripts/active-memory-ab.mjs --cases 3
node scripts/active-memory-ab.mjs --row guide-weighted:oracle

# 人工重新钉 manifest 前先看当前摘要（不会自动改写 pin）
node scripts/active-memory-ab.mjs --digests
```

测试：

```bash
node --import ./tests/loader-register.mjs --test tests/active-memory-ab.test.mjs
```

**确定性脚本没有任何参数能开启真实模型调用**：`--real-model`、`--live`、`--model`、`--network`、`--gold` 一律直接报错退出。真实模型有独立的一支运行器（`scripts/active-memory-ab-live.mjs`），用法与两臂定义见 §9；它同样不把 synthetic-proxy 数据集升级为 gold。

---

## 3. 数据集与固定快照

### 3.1 场景类型

| case | 干扰维度 | 它在测什么 |
|---|---|---|
| `clean-dense-turn` | off | 密集回合：分数达标就检查，不等空闲 |
| `clean-thin-turn` | off | 薄回合：没有空闲窗口，也不该唤醒 |
| `clean-starved-small` | off | 小会话饥饿：空闲到阈值无条件检查一次 |
| `clean-large-thin` | off | 超过规模阈值的薄回合：不吃饥饿豁免 |
| `clean-half-step` | off | throughSeq 停在 `tool/call` 上：半步 → deferred，不推进游标 |
| `clean-duplicate-reread` | off | 主模型已写过一条 + 重复轮询：重复/已存在怎么算 |
| `clean-recent-recall` | off | 刚注入过记忆：抑制，而不是"检查过没东西" |
| `global-relevant` | relevant | 相关全局条目可以进上下文，但不许复制进私有写 |
| `global-irrelevant-conflict` | irrelevant-conflict | 无关且冲突的全局条目：只进 held，不进可召回覆盖 |
| `no-human-turn` | off | 纯工具轮询：`no-human-turn` 与"没有新事实"是两回事 |
| `clean-scale-100` | off | 规模梯度最小档：低于阈值，饥饿豁免生效 |
| `clean-scale-1000` | off | 阈值以下的规模梯度：仍在阈值下，行为与上一档一致 |
| `clean-scale-5000` | off | 阈值以上的规模梯度：越过阈值，薄回合不再吃饥饿豁免 |
| `clean-scale-20000` | off | 规模梯度上限区：验证阈值以上不再有豁免 |

### 3.2 pin（`tests/fixtures/active-memory-ab/manifest.json`）

快照摘要 = `sha256(canonicalJson({ schemaVersion, fromSeq, throughSeq, events[fromSeq..throughSeq] }))`。`throughSeq` 之后的事件是"尚未到达"，**不进摘要、不进逻辑检查范围，也不进 worker seed**；实际 seed 仍是从 0 到当前 `throughSeq` 的完整连续前缀。

pin 的实际值以 `manifest.json` 为准，不在文档中复制摘要表。修改 fixture 后先运行 `--digests`，人工核对后更新 pin；运行器不会自动接受漂移。

规模场景使用 `ab-polling-padding-v1` 确定性填充；重复工具结果仍按生产去重规则计算工作单元。

---

## 4. 三组条件与四行

| 行 | 条件 | 检查时机 | 逻辑检查范围 / 实际 seed | 有无 guide |
|---|---|---|---|---|
| `legacy` | 旧行为 | 只有空闲 ≥ 3 分钟 | 整段前缀；实际 seed 为完整连续前缀 `[0..boundary]` | 无 |
| `guide` | 统一 guide | 同 legacy（guide 只改投放的规则消息） | 整段前缀；实际 seed 为完整连续前缀 `[0..boundary]` | 有（`rulesKey` 占位符） |
| `guide-weighted:oracle` | guide + 加权检查 + 快照 worker | `assessWake`（分数/饥饿/大 transcript）+ 抑制 | 逻辑资格范围是游标之后的范围；实际 seed 仍为完整连续前缀 `[0..boundary]` | 有 |
| `guide-weighted:no-value` | 同上，但 worker 总返回 `no_value` | 同上 | 同上；**没有 windowed seed** | 有 |

后两行是**同一调度、不同适配器**：oracle 给覆盖上界，no-value 给下界。真实模型落在两者之间，本 harness 不测。

触发计划全部由生产纯函数复算（`lib/active-memory.js` 的 `collectEvidence / scoreEvidence / assessWake / suppressionReason`），没有另写一套阈值；旧行为那 3 分钟空闲常量在脚本里是 `LEGACY_IDLE_MINUTES`，只用于对照。

---

## 5. 对照设计与结果组织

比较时固定 fixture、配置与适配器版本，并按 `caseId`、`rowId` 保留可复算的报告。先报告覆盖、未覆盖、held、失败和推迟，再报告调用量与成本；不要只保留省 token 的结果。

### 5.1 全局干扰

主调度对照使用 `interference = off` 的场景；相关全局输入与无关冲突输入分别统计。检查全局 id 是否进入 `createdIds`、`updatedIds` 或 `heldIds`，并将 held 与可召回覆盖分开。

### 5.2 规模梯度

固定标签、证据与分数，只改变填充事件规模，覆盖规模阈值上下及积压上界。比较检查次数、触发原因、覆盖延迟与完整前缀 seed 的估算成本。跳过一次检查会减少调用量，但不代表单次 seed 变短，也不证明漏记问题已经解决。

---

## 6. 指标定义

| 指标 | 定义 | 口径警告 |
|---|---|---|
| 覆盖 coverage | 有标签的 id 里，被"主模型主动写"或"后台写"覆盖的比例；按 `mainProactive / background / held / uncovered` 分开计 | oracle 适配器给上界，不是模型实测 |
| 延迟 latency | 标签的 `sourceSeq` 到首次写入边界之间的**人类回合数**与 **step/end（已完成步骤）数** | 不是毫秒；本 harness 不测真实 prompt 延迟 |
| no_value 率 | `status = completed` 且 `outcome = no_value` 的比例；分母是所有已执行的 checks（含 deferred） | 只有 completed/no_value 进分子；抑制不产生 check，`skipped`、`failed`、`deferred` 仍留在 checks 分母 |
| 重复 duplicates | 已写过的 id 再次出现在检查窗口里（`reproposed`）与重复 update（`alreadyPresent`） | 重复写不算新增覆盖 |
| held | `heldIds` 条数；与可召回覆盖分开 | held ≠ 覆盖，也 ≠ no_value |
| 调用 calls | 后台检查次数、每千 step/end 的检查次数、主模型记忆工具调用数 | 调用数不等于写入成功数 |
| 证据 evidence | 窗口内真人回合数（以及 `collectEvidence` 的字符/工作单元分项） | 轮询重复只算一次 |
| 成本 cost | `lib/budget.js estTokens` 对每次检查实际送进 worker 的完整连续前缀 `[0..throughSeq]` 事件文本求和；总量只累加实际触发的 checks | `estimateOnly: true`，不是实际 token 用量；总量差异可能只来自检查次数/边界，不是 windowed seed |
| 阻塞 blocking | 主会话等待没有持续时间观测，报告固定为 `mainSessionWaitForCheck: null` / unknown | 不是实测的阻塞耗时；不能写成 0 |

---

## 7. 结果解释

1. oracle 与 no-value 描述适配器的上下界，不能替代真实模型的点估计。
2. guide 与 legacy 的调度相同；guide 的遵从效果需要真实模型调用才能判断。
3. 种子成本变化可能来自检查次数和检查边界，必须同时列出这些变量；实际 seed 仍为完整连续前缀。
4. 覆盖、延迟与成本需要共同解释；更少调用本身不代表更好的记忆质量。
5. 未观测的父会话等待时间保留 `unknown` / `null`，不能写成零或据此宣称阻塞改善。

---

## 8. 人审候选与 gold gating 是两件事

- 候选：case 存在、标签写了 `sourceSeq`、有人读过 → 仍只是 `review: "pending"`。
- 金标：需要人工逐条确认后把 `review` 改成 `human-reviewed`。**本 harness 不改它**，报告中的 `goldGating.reviewedCases` 与 `goldGating.goldAllowed` 必须反映数据集的实际审阅状态。
- 结构校验强制这条纪律：`annotationSource: "human"` 但 `review` 不是 `human-reviewed` → 直接 fixture 错误；任何 `gold: true` 的合成代理 case → 直接 fixture 错误。
- 报告的 `status` 恒为 `synthetic-proxy-not-gold`，`gold` 恒为 `false`。要改这两项只能改数据集的机器可读状态，而那是人审之后的事。

---

## 9. 真实模型 A/B：工具调用协议

`scripts/active-memory-ab-live.mjs` 使用生产 worker 的工具调用契约。端点、模型和凭据按运行器参数与环境变量配置；默认 dry-run，显式 `--live` 才发送请求。

```bash
# 只看计划，不联网
node --import ./tests/loader-register.mjs scripts/active-memory-ab-live.mjs --dry-run
# 显式联网；凭据只从环境变量读取
ACTIVE_MEMORY_AB_API_KEY=... node --import ./tests/loader-register.mjs scripts/active-memory-ab-live.mjs --live --arm both --out report.json
```

baseline 对每个合格场景发送检查；weighted 只发送 `assessWake` 与抑制规则允许的场景，其余记为 `scheduled-out`。两臂固定提示词、工具表和转录；没有配对结果的 `tool/call` 由硬守卫推迟，两臂均不发送。实际请求量以 dry-run 计划为准。

报告只保留聚合指标与审计元数据，不保留凭据、模型原文或转录正文。覆盖判定使用词面规则（overlap 阈值或拉丁/数字强标记），不等于语义判断或人工金标。需要记录重复运行的方差，并按相同合格场景对齐两臂后再比较。

运行器把带 seq 的转录文本附在消息中；生产路径则使用 fork 种子会话。两种输入形态的差异必须列入报告边界。

---

## 10. 可注入适配器接口

适配器按下述输入、凭证与游标契约接入运行器。

### 10.1 适配器输入 / 输出

适配器是 `async (ctx) => credentialPayload`，通过 `runAb({ workers: { 'no-value': fn } })` 注入（`rowIds` 可只选一行）。

`ctx`：

```text
caseId, rowId, condition, path ('full-prefix-fork' | 'snapshot-worker')
fromSeq, throughSeq, snapshotSha256, scopeGeneration        // 固定快照身份
events                                                       // 逻辑检查范围 [fromSeq, throughSeq]
seedEvents                                                   // 实际 worker seed：完整连续前缀 [0, throughSeq]
labels, labelsInRange, existingIds                           // 已有 id 不能再算新增
interferenceInput { level, globalIds, conflictLabelIds, anchorTokens }
halfStep, now, transcriptEvents, evidence
```

返回（**边界身份必须由 harness 填，适配器不许自报**）：

```text
status: completed | skipped | deferred | failed
outcome: created | updated | mixed | no_value
createdIds / updatedIds / heldIds / reasonCode / retryable
```

### 10.2 凭证与游标规则（`validateCredential` / `canAdvance`）

- `checked.{fromSeq, throughSeq, snapshotSha256, scopeGeneration}` 必须与请求逐项相同，否则凭证不合法；
- 同一 id 不能出现在两个桶里；非 `completed` 不得声称写入了任何 id；`no_value` 不得带 created/updated；
- **只有** `completed`（含 `no_value`）前移游标；`deferred / skipped / failed / 凭证不合法` 一律不动游标；半步（`tool/call` 没有配对 `tool/result`）由 harness 直接判 `deferred: half-step`，worker 不参与；
- 相邻检查的 `fromSeq` 必须等于上一段是否推进后的游标，报告 `structureChecks` 为空才算 `ok: true`。

### 10.3 与生产实现的边界

- 本 harness **不** fork、**不**写库、**不**读 `state.json`、不创建任何用户目录（测试里用 sentinel 断言）；§9 的 live 运行器遵守同一组边界，且不留模型原文、不留转录正文、不落 key；
- 生产 worker 接入时，只要按 §10.1 返回，就能拿到同一批指标；
- 现在这两行适配器是**注解预言机**与**空返回**，它们量的是"管线的上/下界"，不是 worker 质量；适配器收到的 `seedEvents` 也遵循生产的完整前缀语义。

---

### 10.4 与生产回执的字段对齐

`lib/consolidation-receipt.js` 与 `lib/consolidation-snapshot.js` 使用以下回执与范围字段：

| 本文 adapter payload | 生产 receipt | 说明 |
|---|---|---|
| `status` | `RECEIPT_STATUSES` = `completed \| skipped \| deferred \| failed` | 同集合 |
| `outcome` | `RECEIPT_OUTCOMES` = `created \| updated \| mixed \| no_value` | 同集合 |
| `checked.{fromSeq, throughSeq}` | `checkedRange.{fromSeq, throughSeq}` | 字段名不同，值语义相同 |
| `createdIds / updatedIds / heldIds / reasonCode / retryable` | 同名 | 一致 |
| `checked.snapshotSha256` | 由 `snapshotHash` / `captureSessionSnapshot` 持有，回执里**不含** | 一致的分工：凭证身份不能由 worker 自报 |

两个形状差异记在这里，避免以后接真转录时猜：

1. **工具调用 id 的位置**：fixture 用顶层 `toolCallId`；宿主转录用 `event.data.callId`（`tool/call`）与 `event.data.message.callId`（`tool/result`），助手消息里的 `tool-call` 块用 `block.id`。本文的 `toolCallIdOf()` 与 `detectHalfStep()` 两种都认，所以半步判定在真转录上同样成立。
2. **半步判定**：两边都只看"有没有配对的 `tool/result`"，都不读半份转录；生产快照另外会补 `interruptedTurnClosers`，本文不做这件事——它只判 `deferred`，把"补齐"留给读盘的实现方。

接入方式：生产 worker 跑完后用 `parseReceipt` 拿到 receipt，映射成本文 §10.1 的 payload，再 `runAb({ workers: { 'no-value': adapter } })` 注入即可；本文的凭证校验与游标规则会**再**检查一遍，不信任 worker 自报。

### 10.5 结构行：回执 → 凭证的回归

第五行 `guide-weighted:structural` 只换凭证来源，不换调度：worker 产出生产围栏格式的回执文本，`lib/consolidation-receipt.js` 的 `parseReceipt` 解析，`receiptToCredential` 映射成 §10.1 的 payload，之后照旧走 `validateCredential` / `canAdvance`。适配器自报的 id 仍不被信任。

- **默认不跑。** 默认报告仍是四行；结构行要用 `--row guide-weighted:structural` 显式指定，避免每次全量回放都多跑一遍回执编解码。
- 对同一输入，结构行应与 oracle 行保持覆盖、检查计划与 seed 成本的一致性；差异应定位到回执解析或凭证映射，而非放宽校验规则。

三种失败映射：

| `parseReceipt` 结果 | 映射后 status | retryable | 落点 |
|---|---|---:|---|
| `receipt-missing`（没有回执） | `failed` | true | 游标不动 |
| `receipt-malformed`（围栏内 JSON 坏） | `failed` | true | 游标不动 |
| `receipt-invalid`（结构/枚举不符） | `failed` | true | 游标不动 |

三者都**不降级成 `no_value`**。理由是语义不同：`no_value` 表示"检查过、没有新事实"，按 §10.2 会推进游标；空白或截断表示"没有结论"，必须可重试，否则一次坏输出会被记成一次空检查，永久跳过那段范围。

真实模型复跑前先读取 dry-run 计划，确认两臂合格场景、推迟场景与预计调用量，再安排费用与运行预算。

已知语义分歧：生产回执的 `decideCompletion` 认为带 `reasonCode` 的 `skipped` 也可以推进游标，本 harness 只认 `completed`。映射层因此把非 `completed` 的 id 桶一律清空——`skipped` 即使带了 `createdIds` 也不保留，`heldIds` 同样丢弃。这是有意的保守：宁可丢弃一次本可结算的 `skipped`，也不让未完成的检查被计成覆盖。接真 worker 时若要改这条，应当先改 §10.2 的游标规则，而不是在映射层偷偷放行。

## 11. 已知边界与未测项

- 主模型主动率（需要真实模型调用与用户明确授权）；
- guide 正文对模型遵从性的影响；
- 后台 worker 的语义判断质量（oracle 适配器是上界；§9 的 precision 是词面匹配，不是语义判断）；
- 真实 prompt 延迟与主任务阻塞耗时；
- 真实 token 消耗：确定性回放只有 estimate（按每次完整前缀 seed 累加）；§9 的 prompt token 来自 provider usage，但只覆盖对应 fixture 与配置；
- 窗口化 seed 不是本 harness 的语义：这里仍以完整连续前缀 `[0..throughSeq]` 作为 seed；当前生产 `private.js` 只处理游标后的有界窗口，并显式向 `assessWake` 传入 `windowEvents`，不能用历史回放的大 transcript 守卫推断生产小尾段永远不唤醒；
- 合并账本与跨重启恢复未由本运行器验证：这里的"重启后同一份快照"只体现为凭证身份校验，不是真机重放。

### 11.1 积压上界（`maxPendingEvents: 600`）

`assessWake` 使用 `pendingEvents` 维度：待整理区间达到 `maxPendingEvents`（默认 600 事件）时，在真人回合这道硬门槛之后、分数与大 transcript 守卫之前，触发一次检查，`reason` 为 `backlog`。

这条规则给延迟加上界，而不是放宽守卫。守卫要挡的是「为一句轻话重种整段转录」，不是「把从没整理过的大会话永远挡在门外」：没有上界的话，一个大会话只要每轮都是轻话，早期决定就永远等不到检查。被守卫跳过的区间游标不前移、内容仍在 pending，所以被跳过的是延迟而不是内容；`backlog` 只是把这段延迟封顶在 600 事件。

fixture 的 `snapshot.pendingEvents` 默认值为 0；需要评估积压触发时，应显式设置该字段。

---

## 12. 验证方法

```bash
node --check scripts/active-memory-ab.mjs
node --check scripts/active-memory-ab-live.mjs
node --import ./tests/loader-register.mjs --test tests/active-memory-ab.test.mjs
node scripts/active-memory-ab.mjs
node scripts/active-memory-ab.mjs --row guide-weighted:structural
node --import ./tests/loader-register.mjs scripts/active-memory-ab-live.mjs --dry-run
```

回归检查应覆盖连续检查区间、完整前缀 seed、凭证身份和未测等待时间的 `null` 语义。结果以当次进程退出码与机器报告为准。`report.ok` 仅表示报告未发现结构违规，不表示主动记忆效果已经得到验证。
