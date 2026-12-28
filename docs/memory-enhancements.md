# 记忆能力增强（1.6.0）配置与边界

本文件记录当前保留的记忆增强能力、配置键与限制。业务语义见
`docs/memory-semantics.md` §8.23；`index/<libraryId>.json` 仍是记忆真相源，
以下能力都是旁路层，旧库无需迁移，开关关闭时回到旧行为。

## 配置项

全部键由 `lib/settings-schema.js` 的 `SETTINGS_SCHEMA` 定义，可经 Settings RPC 读写：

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
| `outboundGuardCodeGuard` | `true` | 归一化近逐字覆盖率检查 |
| `outboundGuardThreshold` | `0.72` | 近逐字覆盖率阈值（0.2–1） |
| `outboundGuardTools` | `[]` | 额外识别为外发消息工具的名称 |
| `outboundGuardEvidence` | `false` | 把显式受限/隐藏/保密证据纳入发送前检查；同作用域普通对话永不当作受限源 |
| `retentionSoftFade` | `false` | 短期到期软淡化（默认保持旧硬到期） |
| `continuityEnabled` | `true` | 连续性头 |
| `referBackEnabled` | `false` | 本压缩周期已注入条目的指回（默认关；显式开启并命中当前 query 才提示） |

以下键已在 1.6.4 退役并移入 `REMOVED_LEGACY_SETTING_KEYS`，旧 `state.json` 读取时静默丢弃：
`rtIndexMode`、`outboundGuardModelReview`、`outboundGuardPublicFailClosed`、
`quickSignalsEnabled` / `quickSignalsDailyCap` / `quickSignalsMinIntervalSec` / `quickSignalsModel`、
`allowWorkerAssertion`、`autoInstallEngine`、`pipIndexes`、`engineSource`、`engineUvMirror`、
`enginePythonMirror`、`engineAllowUnpinned`。对应的 RT 持久索引、模型复核、即时信号标注与
MemU/Python 引擎安装链均已从实现中移除，旧 diagnostics 条目只作历史记录保留。

## 当前能力与边界

- **原话证据层**：`lib/evidence.js` 追加写 `evidence/<libraryId>/<YYYY-MM>.jsonl` 与
  `manifest.json`；按库文件锁串行、事件幂等、段落轮转、损坏段隔离、manifest 重建、保留期清理、
  权限上下文过滤与词法兜底检索。备份/恢复包含证据分段与 manifest。宿主事件由
  `lib/session-intelligence.js` 采集（只收已准入的原生 user/assistant/tool 事件；合成与插件注入不入库）。
  限制：管理页暂不提供证据逐条浏览；通道入站队列依赖宿主既有事件桥接。
- **当前会话工作集**：`lib/working-set.js` + `lib/inject.js` 原生/入站首步接线；仅在压缩/重建使绑定
  进入 `reinjectPending` 时投递。来源是本会话已持久化证据的尾部倒序读取，排除本步 decision 消息；
  独立 `<memory-working>` 子块受 `workingSetTokens` 与 `totalRoom()` 双重约束，隐私过滤矩阵与
  fail-open 诊断保持不变。
- **在场/告知账本**：`lib/social-ledger.js` 由 `lib/session-intelligence.js` 从已准入人类/助手事件写入，
  作用域四边界精确匹配，损坏时禁用不覆盖。自动采集的助手告知事件当前以 `memoryId:null` 写入，
  因此按具体记忆的事后受众证明仍需集成层补记。
- **发送前披露守护**：`lib/outbound-guard.js` 只做零模型的受限来源近逐字检查，不调用模型复核。
  同时支持 `tools/pre-execute` 与 `ctx.tools.guard`：pre-execute 可异步读取受限记忆与受限证据；
  guard 是同步回调，只覆盖受限记忆源码比对，无法读取证据，二者同载时同一 execution 只判定一次，
  都缺失才降级警告。渠道分 `public` / `group` / `non-public`，受众已知例外只适用于非公开渠道；
  `secret` / `never_say` 还须有告知记录或显式 `knownBy`。拒绝理由固定不含秘密，审计只记脱敏决策；
  异常 fail-open。
- **连续性呈现与指回**：`lib/continuity.js` + `lib/inject.js`；连续性头只在已有锚点/召回/词典/媒体等
  非工作集内容时插入，不单独造出插件消息；指回默认关，开启后要求 query 相关且只输出可自动披露的条目。
- **时间线回忆视图**：`lib/timeline.js` + `memu_private_recall` / `memu_global_recall` 的 `action:"timeline"`；
  骨架按时间升序排列，省略记忆正文，先过滤再计数和分页。游标携带 revision，数据变更时返回 `MEMORY_CHANGED`。
  私有时间线可用 `includeEvidence` 加入证据骨架，用 `action:"evidence"` 展开脱敏原话。
  全局时间线只列出符合全局精确 id 读取条件的标题。`topic` 在可读条目中筛选，不能作为用户的边界追问。
- **写入核验与污点**：`lib/write-guard.js` + `lib/turn-taint.js` + 记忆新建/更新路径；旧库/证据层无记录时
  保持中性；逐字引用缺失/助手回声拒写、说话人以证据为准；工具污点降级 `user_said`，同/下一回合
  明确确认可豁免；只读记忆查询与已核实全为用户逐字原话的引用不降级；规则型整理主张进入待复核。
  旧 `quoteSpan{seq,turn,textHash}` 保持旧指针语义，不参与新证据接地。
- **注意力与软可及性**：`lib/attention.js` + `lib/soft-fade.js` + 记忆/注入路径；`attentionWeight`
  只乘入衰减 base，不重复乘入召回排序；软淡化开启后到期短期条目标 `faded`、正文保留、自动注入排除、
  后续清扫保持 `faded`，晋升/再激活恢复 active；未结承诺/开放事项不软淡化。
- **派生摘要与证据联动**：`lib/derived-evidence.js` + 关系读取 + 资格门；证据失效时 `stale=true`，
  可回退最近有效旧版本，否则不可注入；正文与历史不删除。限制：私有条目生命周期目前未批量回写
  所有关系/全局摘要的持久化 `stale` 字段，读取侧即时求值。

## 卸载与回滚

所有键都可经 `setSettings` 修改、`resetSettings` 回到默认；关闭 `evidenceEnabled` 停止新证据写入
（已有证据保留，可由后续维护按保留期清理）。证据/账本文件是旁路数据，移除后记忆索引不受影响。
退役键不会重新生效，回滚前旧版本的设置值与已移除实现均不能由新版自动恢复。

## 验证

- 模块回归：`tests/evidence-layer.test.mjs`、`working-set.test.mjs`、`social-ledger.test.mjs`、
  `outbound-guard.test.mjs`、`attention.test.mjs`、`soft-fade.test.mjs`、`soft-fade-integration.test.mjs`、
  `derived-evidence.test.mjs`、`continuity.test.mjs`、`timeline.test.mjs`、`write-guard.test.mjs`、
  `turn-taint.test.mjs`、`session-intelligence.test.mjs`、`feedback-1-6-0-fixes.test.mjs`、
  `memory-enhancements-review-fixes.test.mjs`、`settings-plumbing.test.mjs`、`ui-defaults.test.mjs`。
- 验收：K-1–K-8 与 K-10 覆盖证据幂等/权限、工作集预算/隐私、账本作用域、发送前守护、时间线分页与
  revision、写入核验、派生失效、注意力/软淡化与设置 RPC/工具面；K-9 随即时信号管线删除。
- 可重复探针：`scripts/check-memory-enhancements-live-host.mjs` 与 `scripts/memory-enhancements-smoke.mjs`
  使用隔离数据/临时 home。它们验证插件 collector 与宿主公开面，不替代真实模型语义质量、真实平台
  发送工具链或宿主 Session 事件总线的完整覆盖。
