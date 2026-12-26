# 词典召回与集成契约

词条是场景约定，不是记忆事实。`lexicon/<libraryId>.json` 是唯一真相源（全局词典用保留名
`global`），每库上限 5000 条；内存索引可由真源重建，不进入记忆 BM25 corpus，也不占记忆
topK、去重或 MMR 槽位。

## 作用域与接口

- `lib/lexicon-scope.js` 的 `recallLexicon(binding, query, { automatic = true, exactOnly = false })`
  返回 `{ lexicon, hits, errors, sources }`；`lexicon` 最多 2 行，`hits` 保留经作用域与隐私门过滤后
  的全部候选，供冷却后补位和计数。
- 来源顺序固定为当前绑定库 → 同域其它库（域隔离开启或 `crossLibraryRecall` 开启时）→ 全局词典；
  文件夹关闭私有记忆时只保留允许的全局源。各源先做域可见性、`contextVisible`、`knownBy`、
  生命周期与自动 `secret` 过滤，再按规范化词面去重，低优先级源不能重复同一词面。
- 行字段包含 `termId/term/libraryId/libraryName/lexiconScope/matchedBy/ref/rrfScore/ranks`；
  `ref` 为 `[lex:<termId>]`。`memu_private_recall` 在记忆段后输出独立词典段，即使无记忆命中仍可返回；
  不新增工具或 RPC。
- `lexiconMatch` 是精确词面/别名匹配面，`lexiconSearch` 是管理/模型检索面，`lexiconVisibleTerms` 供锚点摘要。
  无会话显式调用只读指定库，并禁止 `secret` 自动浮出。

## 词法与概念检索

`lexiconIndexCache` 按绝对词典文件路径保存修订快照和派生索引：等值查询走 Map，包含与 DICE 候选走
前缀桶，反向包含走 bigram 倒排。精确词面、别名、包含与 DICE 的既有规则不变。

概念检索在 `lib/lexicon.js:lexiconConceptHits` 中复用 `buildCorpus`/`bm25`：

- 文档文本为 `term + aliases` 与 `meaning + usage + examples`；查询至少保留一个两字以上 token，
  避免只共享单个汉字就把不同约定关联起来。
- 资格先于统计：active、context/knownBy 可见、非自动 secret 以及调用方 `acceptEntry` 在构建 corpus
  前过滤，隐藏或跨作用域词条不能影响可见词条的 df/avgdl。
- 高频/低频 gate 沿用记忆检索常量；按 `corpus.inverted` 取候选并逐候选复核当前词条资格后计算
  BM25。精确/词面结果与概念结果按 `1 / (60 + rank)` 融合，来源优先级在并集上去重，最终最多取 2 行。
- 查询 token 无有效候选或 `buildCorpus` 为空时返回空，不抛错。

## 自动注入与隐私

智能模式只从词面或别名自动注入，原生首步与 inbound 新增人类消息合计每轮最多一条；显式搜索与
「每轮」模式保留概念匹配和两条上限。自动路径与显式路径共用 `recallLexicon`，仍由
`<memory-lexicon>` 承载，行尾带 `[lex:termId]` 与 `matchedBy`。

自动 `secret` 不出现；自动 sensitive 词条经白名单投影，只保留词面、引用、来源与数值排序，不含
`meaning/usage/examples/aliases/evidence/context`。待接纳凭据也不保存敏感释义；锚点只列敏感词面，
不带释义。普通词面与释义在截断前执行 `redactSecrets`。

候选和注入计数按词条所属库记账，只有宿主接纳后才记，同一 turn 的已接纳重试不重复扣款；未被预算
容纳、作用域校验失败或未接纳的提案不记注入、不启动冷却。冷却与每轮计数是进程内有界 Map：
进程重启或容量淘汰会提前失效，不写入持久账本。

## 管理 RPC 与 UI

`lexiconList` 的单库与 `libraryId:'all'` 聚合路径返回：

- `items[].domain`：NFKC + trim + lowercase；无戳私有词条为 `general`，全局为 `unknown`。
- `domain`、`domains`、`domainCounts`：请求筛选值、筛选前域并集、按域计数。
- `counts` 与 `statusCounts`：各 kind 计数与公开生命周期计数。

聚合读使用保留名 `all`；写操作按条目真实 `libraryId` 路由，不能用 `all` 写入。词典公开状态只有
`active` / `archived`；`rejected` 仅作 legacy 墓碑，`pending` 仅接受旧数据迁移。

## 缓存与诊断

`lib/lexicon.js` 使用两个有界缓存：

| 缓存 | 估算上限 | 最多项 | TTL |
|---|---:|---:|---:|
| `lexiconIndex` 真源快照与派生索引 | 64 MiB | 32 | 300 s |
| `lexiconConcept` 概念语料 | 8 MiB | 64 | 60 s |

缓存命中前核对绝对路径及 `mtimeNs/ctimeNs/size/ino` 指纹；进程内写后立即失效，缺失文件不缓存，
隔离保护优先于缓存。概念语料键包含上下文、自动/显式模式、域、来源角色与作用域键，不跨隐私边界复用。

`lexiconRecallDiagnostics()` 只暴露数值计数与两个有界缓存的 stats，不返回词条、查询、上下文或库 ID；
`getState` 的词典诊断来自同一接口。诊断读取不触发缓存重建，也不保留已退役的 RT worker/controller 计数。

## 验证入口

主回归位于 `tests/lexicon-recall.test.mjs`、`lexicon-core.test.mjs`、`lexicon-inject.test.mjs`、
`lexicon-scope.test.mjs`、`lexicon-ui.test.mjs` 与 `lexicon.test.mjs`，覆盖词面/别名/概念命中、
来源去重与 RRF、跨域/全局天花板、隐藏条目隔离、敏感投影、预算与接纳记账、域筛选和外部改写失效。
这些是合成/隔离测试，不冒充真实宿主视觉或真实语义质量验收。
