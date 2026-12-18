# 记忆能力优化（1.6.0 施工台账）

本文件记录「记忆能力优化施工文档」各工作包在 dsh-memu-memory 中的落地边界、配置项与尚未验证的限制。
语义与存储仍以 `index/<libraryId>.json` 为记忆真相源；以下能力都是旁路层，旧库无需迁移，开关关闭时回到旧行为。

## 配置项（全部可在 Settings RPC 读写，`DEFAULT_SETTINGS` 为唯一权威）

| 键 | 默认 | 说明 |
|---|---|---|
| `evidenceEnabled` | `true` | 原话证据层总开关 |
| `evidenceRetentionDays` | `180` | 证据段滚动保留天数，`0` 不自动清理 |
| `evidenceMaxTextChars` | `12000` | 单条证据正文上限（超出截断并标 `truncated`） |
| `evidenceMaxSegmentMB` | `32` | 单段上限，超出按月段轮转 `-2/-3…`，不重写旧段 |
| `workingSetEnabled` | `true` | 当前会话工作集开关；仅在压缩/重建触发 `reinjectPending` 时补齐近期对话 |
| `workingSetTokens` | `350` | 工作集独立子上限，计入 `injectionTotalTokens` |
| `socialLedgerEnabled` | `true` | 在场/告知账本开关 |
| `socialLedgerRetentionDays` | `90` | 账本滚动保留天数 |
| `outboundGuardEnabled` | `true` | 发送前守护总开关 |
| `outboundGuardCodeGuard` | `true` | 阶段 A 代码近逐字检查 |
| `outboundGuardModelReview` | `off` | `off` / `public-only` 可选模型复核 |
| `outboundGuardThreshold` | `0.72` | 近逐字覆盖率阈值（0.2–1） |
| `outboundGuardPublicFailClosed` | `true` | 公开渠道复核失败默认拒绝；非公开始终 fail-open |
| `outboundGuardTools` | `[]` | 额外识别为外发消息工具的名称 |
| `outboundGuardEvidence` | `false` | 可选证据参与发送前检查；开启也只纳入显式受限/隐藏/保密标记的证据，同作用域普通对话永不当作受限源 |
| `retentionSoftFade` | `false` | 短期到期软淡化（默认保持旧硬到期） |
| `quickSignalsEnabled` | `false` | 批次即时信号标注（默认关，会增加模型调用量） |
| `quickSignalsDailyCap` | `200` | 即时信号每日调用上限 |
| `quickSignalsMinIntervalSec` | `20` | 即时信号最小批次间隔（秒） |
| `quickSignalsModel` | `null` | 可选模型路由；空则继承现有整理路由 |
| `continuityEnabled` | `true` | 连续性头 |
| `referBackEnabled` | `false` | 本压缩周期已注入条目的指回（默认关以保持旧注入口径；显式开启并命中当前 query 才提示） |

## 工作包状态

- **原话证据层（已实现）**：`lib/evidence.js` 追加写 `evidence/<libraryId>/<YYYY-MM>.jsonl` 与
  `manifest.json`；按库文件锁串行、事件幂等、段落轮转、损坏段隔离、manifest 重建、保留期清理、
  权限上下文过滤与词法兜底检索。备份/恢复包含证据分段与 manifest。宿主事件由
  `lib/session-intelligence.js` 采集（只收已准入的原生 user/assistant/tool 事件；合成与插件注入不入库）。
  限制：证据层当前是旁路只追加存储，尚未在管理页提供逐条浏览 UI；通道入站队列的原文由宿主既有
  事件桥接，未单独补抓（原生 `user/message` 与工具结果已覆盖）。
- **当前会话工作集（已实现）**：`lib/working-set.js` + `lib/inject.js` 原生/入站首步接线；
  仅在压缩/重建使绑定进入 `reinjectPending` 时投递，普通回合不重复复读当前窗口；
  来源为本会话已持久化的证据层 user/assistant 文本，经尾部倒序读取（`listRecentEvidence`）取最近若干条，排除本步 decision 消息避免重复当前发言；
  独立 `<memory-working>` 子块、受 `workingSetTokens` 与 `totalRoom()` 双重约束、隐私过滤矩阵、失败 fail-open 诊断。
- **在场/告知账本（已实现）**：`lib/social-ledger.js`，由 `lib/session-intelligence.js` 从已准入人类/助手事件写入，
  作用域四边界精确匹配，损坏时禁用不覆盖，通知 `lib/outbound-guard.js` 的受众已知判断。
- **发送前披露守护（已实现）**：`lib/outbound-guard.js` + `lib/index.js` 公开钩子接线；
  同时支持 `tools/pre-execute`（可选异步模型复核）与 `ctx.tools.guard`（同步兜底）；宿主只有 `tools.guard` 或 `pre-execute` 未实现时仍能拦截，二者同载时同一 execution 只检查一次；都缺失才降级警告。默认只把受限记忆当秘密源，`outboundGuardEvidence` 默认关，开启也只纳入明确标记受限的证据，绝不再把同作用域普通对话当受限来源；阶段 A 归一化近逐字覆盖率、受众已知放行、
  固定不含秘密的拒绝理由、只记脱敏审计；受众已知例外只适用于非公开渠道（公开渠道永不放行）；缓存按模型身份、库、上下文与渠道隔离。
  阶段 B 可选 `public-only` 模型复核（缓存/超时/公开 fail-closed/非公开 fail-open）。
  限制：当前未自动绑定宿主模型路由作为 reviewer；开启 `public-only` 而未注入 reviewer 时公开渠道按 fail-closed 拒绝，
  非公开渠道不受影响（文档化行为，可由调用方传 reviewer 或后续接入模型路由）。
- **连续性呈现与指回（已实现）**：`lib/continuity.js` + `lib/inject.js`；连续性头只在已有锚点/召回/词典/媒体等非工作集内容时插入，
  不单独造出插件消息；指回默认关，开启后要求 query 相关且只输出可自动披露的条目，作用域/压缩/披露仍先过滤。
- **时间线回忆视图（已实现）**：`lib/timeline.js` + `memu_private_recall` / `memu_global_recall` 的 `action:"timeline"`；
  升序骨架不含正文、过滤先于计数分页、游标带 revision（变更返回 `MEMORY_CHANGED`）、`includeEvidence` 给证据骨架、
  `memu_private_recall action:"evidence" query="e-..."` 展开脱敏原话。
- **写入核验与污点（已实现）**：`lib/write-guard.js` + `lib/turn-taint.js` + `memory.js` 新建/更新路径；
  旧库/证据层无记录时保持中性；引用匹配读取该会话最新 2,000 条（不再卡在最早一页），逐字引用缺失/助手回声拒写、说话人以证据为准、
  工具污点降级 user_said（已核实全部来自用户的逐字引用，以及 `memu_private_recall` 等只读记忆查询不降级）并支持同/下一回合明确确认豁免、
  绑定的人类说话人（如渠道 `qq:123456`）与已核实用户原话可提出规则，角色/助手/工具主张仍进入 pending_review；`guardCuratorMemories` 提供整理产出的通用修正（全局 curator 仍依赖既有语料落地校验）。
  旧版 `quoteSpan{seq,turn,textHash}` 保持旧指针语义、不参与新证据接地；升级后即使该库证据层已激活，也不会因升级前没有证据而误拒旧写法。
- **注意力加权与软可及性（已实现）**：`lib/attention.js` + `lib/soft-fade.js` + `memory.js`/`inject.js`；
  新条目写入 `attention` / `attentionWeight`（0.8–1.25，旧条缺省 1.0），只乘入衰减 base（不重复乘入召回排序）；
  `retentionSoftFade` 默认 false，开启后到期 short_term 改为 `faded`（保留正文、不进自动注入/锚点、显式高相关检索只能补在末尾并标「已淡化」），
  晋升/再激活恢复 active；未结承诺/开放事项仍不软淡化。
- **派生摘要与证据联动（已实现）**：`lib/derived-evidence.js` + `graph.js` 关系读取 + `memory.js` 资格门；
  引用缺失/归档/隐藏/取代/过期/上下文或披露收紧时 `stale=true`、可回退最近仍有效旧版本、否则不可注入；正文与历史永不删除；
  关系图读取按当前证据重算并投影回退版本；召回资格排除 `stale` / `injectable:false`；`recomputeGuard` 供并发重算栅栏。
  限制：私有条目生命周期写入目前未自动回写关系/全局摘要的持久化 `stale` 字段，读取侧按当前索引即时求值；后续可在批量维护中落盘缓存。
- **批次即时信号标注（已实现）**：`lib/quick-signals.js` + `lib/session-intelligence.js` 接线；
  默认关闭；严格白名单输出且每条必须逐字引用原话（归一化匹配、无法对应丢弃）；按批最多 8 条、最小间隔、每会话每分钟一次、每日上限；
  模型超时/异常/非法输出 fail-open 无操作；标注写 `quick-signals/<libraryId>.json` 侧车，不直接创建事实、不绕过披露/作用域。
  限制：宿主侧模型调用通过 `setQuickSignalsModelCall` 注入（现有后台整理路由可由集成层提供）；未注入时开启会以 `model-unavailable` 跳过，不产生调用。
  并发批次按（库, 会话）进程内串行并保留等待队列；跨进程的每日额度预留未实现原子事务，预算统计在调用完成后记账。
  自动采集的助手告知事件当前以 `memoryId:null` 写入，因此「事后告知」的受众已知需要集成层显式按已注入记忆引用补记；发送前守护对公开渠道绝不使用该例外。

## 卸载与回滚

所有键都可经 `setSettings` 修改、`resetSettings` 回到默认；关闭 `evidenceEnabled` 停止新证据写入
（已有证据保留，可由后续维护按保留期清理）。证据/账本文件是旁路数据，移除后记忆索引不受影响。

## 验证口径

- 每模块单测位于 `tests/evidence-layer.test.mjs`、`working-set.test.mjs`、`social-ledger.test.mjs`、
  `outbound-guard.test.mjs`、`attention.test.mjs`、`soft-fade.test.mjs`、`soft-fade-integration.test.mjs`、
  `derived-evidence.test.mjs`、`continuity.test.mjs`、`timeline.test.mjs`、`write-guard.test.mjs`、
  `turn-taint.test.mjs`、`quick-signals.test.mjs`、`quick-signals-wiring.test.mjs`、`session-intelligence.test.mjs`。
- 验收脚本新增 K-1–K-10，覆盖证据幂等/权限、工作集预算/隐私、账本作用域、发送前守护、时间线分页与 revision、
  写入核验、派生失效、软淡化/注意力、即时信号白名单、设置 RPC 与工具面。
- 真实宿主与假模型多天烟测记录见 `docs/memory-enhancements-verification.md`。
