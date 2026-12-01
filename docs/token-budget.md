# Token 预算与测量口径（T1–T3）

本节对应 1.4.4 起施工方案 §12 的 T1/T2/T3。预算控制的是**每个宿主回合新投放的记忆文本估算量**，不是历史上下文重发总量、账单 token，也不是模型的精确 tokenizer 结果。T4 的 `consolidationTurnLogTools` 默认值保持不变。

## T1：首步与回合中途共用一个总额

- `injectionTotalTokens` 是同一 `sessionId + host turn` 中所有新 plugin 消息的合计上限：guide、首步动态块、inbound 批次、中途召回及提示卡都要扣除。
- `turnTokens` 仍是普通召回块上限；`midTurnTokens` 仍是中途召回块上限。两者还要服从本回合剩余额度。
- 首步仍先预留待投 guide 的容量。中途召回从剩余额度扣除 phase 说明后构建标题卡。提示卡也收费；余量不足就整卡省略，不切断标签或语义提示。
- 最终投递处同步预留一次，覆盖召回 await 期间的并发余额变化。同一消息 ID 重用只扣一次。账本只保存消息 ID、估算数、语言桶及接纳状态，不保存正文。

生命周期：

| 状态 | 余额处理 |
| --- | --- |
| 新 proposal 返回给宿主前 | 预留；没有余额时不返回该消息 |
| 宿主 `user/message` 接纳 | 将预留标为 admitted；保持扣额 |
| 相同 pending proposal 重用 | 同 turn 内不再扣一次 |
| 回合结束且未接纳 | 释放预留，允许真实失败重试 |
| 同 turn 已接纳后错误重试 | 保持扣额，不补满余额 |
| scope 改变或 compaction | 不重置同 turn 的预算 |
| 新 host turn | 使用新的总额 |
| session disposed 或同 ID 新会话代际 | 清理旧会话的进程内预算 |

预算账本与 admission 表分离，避免 scope/压缩清理 proposal 时意外释放已经投放的额度。内存上限为 128 会话、每会话最近 8 回合、每回合最多 256 条消息元数据；单回合达到消息数上限时保守拒绝继续新增。

**边界**：账本是进程内防护，进程重启或容量淘汰后的旧回合不能还原精确的已投估算。既有跨重启 pending admission 凭据继续工作，但不等于预算持久化。估算不包含协议 framing；provider 实际 token 与估算仍可能不同。不能把本次离线验证写成精确 tokenizer 或真机长回合验证。

实现：[注入生命周期](../lib/inject.js)、[纯测量与预算模块](../lib/token-measurement.js)。

## T2：整请求 usage 与记忆块估算分开

### 公开能力与证据等级

本次只核对了可读的 DSH 源码镜像；安装目录中的 ASAR 无法由当前文件工具读取，因此**没有验证运行中宿主构建的实际行为**。源码镜像位置为 `D:/Code/deepseek-harness`，版本为 `0.2.3-alpha.2`，相关公共面：

- `packages/core/agent-loop/src/agent.ts`：公开 `session/event` 中的 `assistant/message.data.usage`（包含 turn/step）。
- `packages/llm/llm/src/types.ts`：`TokenUsage` 定义，`inputTokens` 只指非缓存输入，缓存读写分列；`totalTokens` 是可选的整次请求总数。
- `packages/llm/token-meter/src/index.ts`：公开 `estimateMessage` 明确是固定启发式估算，不是真实 tokenizer。

运行时通过字段存在性观测，不比较宿主版本、不调用未公开 tokenizer、不修改宿主。宿主没有 usage、字段非法或只有未知 provider 风格字段时，保留 unknown，不猜映射。

### 输出字段

每回合通过 `injectionTokenDiagnostics(sessionId, turn)` 可得到只含数字/分类的快照；回合结束写入现有活动日志及诊断事件 `MEMU_TOKEN_BUDGET`（`scope=token-budget`、info、无弹窗）：

| 字段 | 口径 |
| --- | --- |
| `limit / estimated / remaining` | 本回合新投放文本的总上限、预留+接纳估算、剩余 |
| `admittedEstimated / reservedEstimated` | 宿主已接纳与尚待接纳分别计数 |
| `estimator` | 沿用 `budget.estTokens`，CJK=1、其它字符÷3.4 |
| `memoryActual` | `null`，没有公开的记忆块 token 归因 |
| `calibration / calibrationFactor` | `unverified / null`，不把全 prompt 实测强行当记忆系数 |
| `ratioBuckets` | 按完整 plugin 消息的 CJK 字符比例分桶；每桶估算、消息数、actual=null、status=unverified |
| `requestUsage` | 实际公开事件的整请求用量；去重请求数及最近一次观测，attribution=whole-request |

CJK 比例阈值：`latin < 0.2`，`mixed 0.2..0.7`，`cjk >= 0.7`。这是诊断分类，尚无真实记忆块测量样本；不改变现有估算系数。

整 prompt 数值只有两种可证计算：`totalTokens - outputTokens`，或者三个明确存在的 `inputTokens + cacheReadTokens + cacheWriteTokens`。可选缓存字段缺失保持 null；reasoning 不另加到 output，避免重复。事件按公共 requestId（若有）/seq/id 去重，没有身份时仅按同一事件对象去重。数据不含原始提示词、记忆标题、正文或工具参数。

诊断复用现有事件和报告出口：技术上下文投影会话引用、回合与预算计数，完整细节同时保留来源、操作及版本。该事件是信息观测，不显示故障重试建议。60 秒内重复记录保存最新计数快照，诊断整体仅保留最近 100 条；不能把整请求用量展示为“记忆实耗”。

## T3：worker 域内滑动产出系数

字符预算仍使用字符单位，不拿整个 prompt token usage 除以输入字符。

1. 冷启动系数为 3。
2. 每个 domain 独立保存最近 16 个完整且成功结算窗口，最多 32 个 domain；进程重启冷启动回 3。
3. 一个样本为 `clamp(1 + visibleOutputChars / dispatchedInputChars, 2, 4)`；域内系数是样本均值，仍夹在 2–4。
4. 输出字符包含已有真实观测的 assistant 文本、工具参数与工具结果。输入是该窗已实际 dispatch 的 packet/followup 字符。
5. 序列化未知、旧调用只有外部传入字符计数、零输入、超时、未结算、迟到补记和累计 usage 回填不进入学习。
6. 实际调用链先记录 progress、后以 `settled:true, progress:false` 结算：中间只保存数字 pending 样本，成功结算时提交一次，超时清除。
7. `budgetFit` 用目标 epoch 的 domain 查询当前系数；epoch 中记录 `outputFactorDomain`、`outputFactor` 及临时 `outputFactorPending` 供诊断。跨 epoch 保留进程内域样本，域间互不混合。

**未验证项**：隐藏 reasoning 没有可归因的字符数，诊断明确 `reasoning=unverified`。这个系数预测的是已有字符预算的保留内容增长，不承诺精确覆盖模型全部上下文。clamp 和已有上下文/窗口上限继续作为保守防护；未新增模型/域/个人数据遥测。

实现：[worker 生命周期](../lib/worker-pool.js)、[纯测量模块](../lib/token-measurement.js)。

## 验证与复现

专属测试覆盖共享预算、相同 proposal 幂等、未接纳回滚、同 turn 已接纳重试、压缩/切域不补额、语言桶、usage 缺失/去重/隐私、域隔离、冷启动、上下夹限、16 窗替换和真实分两段结算调用链。

```bash
node --import ./tests/loader-register.mjs --test tests/token-measurement.test.mjs tests/turn-token-budget.test.mjs tests/inject.test.mjs tests/inject-conflict.test.mjs tests/inject-guide.test.mjs tests/injection-budget-settings.test.mjs tests/injection-budget.test.mjs tests/injection-chain.test.mjs tests/injection-intent-budget.test.mjs tests/injection-rollback.test.mjs tests/pending-injection.test.mjs tests/lexicon-inject.test.mjs tests/media-injection.test.mjs tests/worker-lifecycle.test.mjs tests/simulate-injection.test.mjs > logs/token-budget-final-targeted-r2.log 2>&1
node scripts/simulate-injection.mjs --turns 50 --tool-steps 9 --out logs/token-budget-simulation-long-final --json > logs/token-budget-simulation-long-final.log 2>&1
```

最终专属验证为 195/195、fail=0、skipped=0、exit=0（含长工具模拟器回归）。50 回合长工具模式驱动 98 条中途补充，单回合新增记忆估算最高 1983 / 2000、超预算 0、告警 0、发送失败 0。标题卡正文续行最大 0；guide 和 anchor 各一次。

[模拟器](../scripts/simulate-injection.mjs) 新增 `--tool-steps 0..40`（默认 0，保持旧模拟），长回合模式的 cooldown 设为 0 以便离线复现。输出新增 `token-budget.json`：每个回合的新投放估算、接纳/预留、语言桶及 unverified actual，报告汇总最高值与违规数。标记计数包含中途新增消息；这些都是 fixture 证据，真实 provider usage、运行中宿主 token 归因和实际节省率仍未验证。

全包测试/50 条验收/`npm run check` 由集成阶段统一运行，本节的专属验证不能替代它们。没有自动安装、切换、发布或提交。
