# P5 词典概念召回与集成契约

依据：施工方案 §5.1、§5.9、§9。词条仍是场景约定，不是记忆事实。JSON 词典是真源，容量仍为每库 5000 条；复用 P2 持久 postings，但不加入记忆 BM25 corpus，也不占用记忆 topK、去重或 MMR 槽位。

## 集成接口

- `lib/lexicon-scope.js` 的同步 `recallLexicon(binding, query, { automatic = true })` 返回 `{ lexicon, hits, errors, sources }`。`lexicon` 独立最多 2 行；`hits` 保留经过作用域与隐私门的全部候选，供冷却后补位和 candidate 计数。
- 来源只取 `lexiconSources(binding)`，沿用当前库、同域跨库开关、文件夹策略、全局天花板及全局 `appliesToDomain`。同源范围内先执行 `contextVisible`、顶层/上下文 `knownBy`、生命周期及自动 secret 过滤，再统计 df/avgdl。
- 每行包含 `termId/term/libraryId/libraryName/lexiconScope/matchedBy/ref/rrfScore/ranks`；普通行另有短义与 usage。`ref` 为 `[lex:<termId>]`，`matchedBy` 为 `recall-bm25` 或兼容的 `exact-term/exact-alias/dice`。
- `privateRecall()` 的最终结果增加 `lexicon` 数组，词典故障独立返回 `lexiconErrors`；不把这类故障放进记忆 `errors`，避免 inbound 把正常记忆整批退回重试。无会话显式库调用只读该库，并禁止 secret 自动浮出。该连接位于 `privateRecallImpl` 的最终 return 前，不改记忆检索与 P2 分支。
- `memu_private_recall` 自然查询在原记忆输出之后增加独立 `lexicon` 段；即使无记忆命中仍返回词典结果。不新增工具或 RPC。精确 mem-id 正文读取分支保持原样。

## 独立 postings 与融合

`lexiconConceptHits()` 复用 `createRtIndex({ namespace: 'lexicon', documentVersion, documentText })`，索引文本仍为 term、aliases、meaning、usage、examples。`lib/lexicon-rt-source.js` 是唯一词典文档投影；文档版本为 `lexicon-term-alias-meaning-usage-examples-v1`。分词、postings 格式、校验、发布和 BM25 都复用 P2，未另造评分公式或索引格式。旧数据中与词典无关的 `title/content/tags` 不会被当作记忆正文参与评分。

词典分片位于绝对 `<dataDir>/rt/<identity>`，identity 由底座对 `[namespace, libraryId]` 计算；全局词典 ID 是字符串 `global`。与 memory namespace 的 root 不同，两个 corpus 不混合。所有状态的词条可以进入可重建的磁盘派生分片，但每次使用都从当前 canonical 快照决定 active、context、knownBy、secret、域和来源资格；只对合格 ID 统计 N、df、avgdl。磁盘 metadata 不是权限事实，也不作为词典管理字段的来源。

`on` 模式从持久 postings 取请求 token 的候选并集，再调用原 `bm25` 和原有效权重/termId 收尾排序。高频门、低频优先和最多 64 查询 token 的规则均保持。热查询不构建完整 corpus，不同步重建持久索引。`off` 和 `shadow` 的 source 腿以及故障回退沿底座逐文档流式分词，仅保留本次查询需要的候选 tf，不保留第二份完整 tf/df/postings 语料；这仍有 O(N) 扫描成本，并非声称默认 shadow 已具有 on 的热查询时延。

概念候选要求至少一个两字以上 token 命中，避免仅共享单个汉字就把不同约定关联。单字词面等值仍沿用旧 exact 渠道。词面/别名/Dice 原始匹配函数和排序尺仍保留，概念排名与词面排名按 `1 / (60 + rank)` 融合，各库所有结果合并后独立最多取 2 行。来源优先级作用于两个渠道的候选并集：私有词面命中与同名全局概念命中也只保留私有约定，敏感投影之后仍按规范化词面判重。词典引用不伪装为 mem-id，不写入记忆 refs。

开关统一读取 `DSH_MEMU_RT_INDEX=off|shadow|on`，缺省和非法值均为 `shadow`。off 不发起新重建，source 返回原结果；shadow 返回 source 结果，并用同一排序函数比较实际 termId、顺序和精确分数；on 返回 RT 结果。shadow 不一致时保留 source，逻辑隔离当前代际并排队强制重建；force 标志在队列去重和合并时保留，不能因普通 checksum/revision validate 通过而跳过。守卫直接改真实分片 tf 并重算 manifest/pointer 校验和，验证不是只靠磁盘损坏检测覆盖这条路径。

缺失、损坏、版本/真源不一致时不读失败假空：保留 source 命中，返回 `RT_*` 降级码，经现有 scope errors 进入 `lexiconErrors`/binding `lastRecallError`，同时 warn 与数字诊断。暖视图每次查询仍由底座检查 current/manifest/artifact 指纹；等长修改并恢复 mtime 不能靠旧视图绕过检查。

独立 `lib/lexicon-rt-worker.js` 串行处理受控后台队列。任务只传绝对 home、目录、库 ID 和期望文档 revision，不传查询、角色、完整词典或凭据。worker 用严格 canonical 读取重验 revision；排队后真源改变会重排新 revision，真源损坏则失败，不发布空库。文档 revision 在新 canonical 快照已进行的冷读/写侧建索引阶段计算，只覆盖词条 ID 与索引文本；candidate/injection/query 计数、可见性、角色或域字段变更不会无谓重建文档 postings，但新的读取快照及可见视图立即失效重取。正文变化、外部等长覆盖和恢复会改变 revision。

worker 只有一个；V8 老生代堆限制 256 MiB、构建分段估算限 32 MiB、每段最多 1024 文档、看门狗 60 秒，失败退避 30 秒。排队后真源已删除/空库时跳过，不为旧任务重新建立空派生目录。复用既有 childEnvironment 剥离 API key、代理和 NODE_OPTIONS；无新增 native 依赖。派生发布继续用底座的锁和原子 pointer。`lib/index.js` 的主插件实例注册独立 `dsh-memu-memory: lexicon RT` effect，通过 `startLexiconRt()` 恢复惰性工作；其 disposer 调用并等待 `closeLexiconRt({ suspend: true })`，同步清除定时器、队列和视图，再等待活动 worker 终止。卸载后迟到的召回只走 source，不驻留词典 RT 缓存、不再排队；下次主插件激活后才解除栅栏。preset 实例不拥有此全局销毁权。隔离调用者仍可用默认 `closeLexiconRt()` 仅重置资源。`waitForLexiconRt()` 是显式等待队列排空的验证入口，不在热查询中等待重建。

retention 的 namespace 集成已由主代理收口：复用上述 namespace、全局字符串 ID 和 `LEXICON_DOCUMENT_VERSION`，词典真源始终为 `lexicon/<id>.json`。正常/归档库仅清理过期且无引用的派生代际；只要词典真源仍在就不能判为孤儿，全局字符串 `global` 不判孤儿。坏 pointer、未知身份和符号链接按保守规则保留，不能据 memory registry 或 `index/<id>.json` 缺失推断词典真源不存在。主代理证据为 `logs/recovery-namespace-retention-r1.log`（106 tests / 105 pass / 0 fail / 1 skipped）。本分支没有修改 retention、RT 底座或全局 service；早期协调记录 `logs/recovery-p5-rt-jason-handoff.md` 中“旧代际未收口”的状态已被此次主集成替代。10w 端到端时延与真实语义金标质量仍未由词典专项验收。

## 自动注入与隐私

智能模式的自动注入仅取词面或别名，首步与中途新增消息合计每轮最多一条。显式搜索和用户主动选择的每轮模式保留概念匹配与两条上限。常规记忆自动检索不再附带一次重复的词典检索。

自动路径在原生首步和新增真实 inbound 用户消息批次的既有词典调用区调用同一个 resolver，仍由 `<memory-lexicon>` 承载，行尾含 `[lex:termId]` 和 `matchedBy`。用户查询词面未出现、但释义词汇相关时也可命中；这不是向量同义词推断。

该块消费调用方同一个 `totalRoom()`，预算计算包含开闭标签、说明、行前缀、换行及引用；最终按完整块的 `estTokens` 复检。每个宿主 turn 的已接纳批次共享最多 2 行，词条另受 30 分钟会话冷却。host admission 前只产生提案；被预算挤掉、作用域校验失败或未接纳的提案不记 injection、不启动冷却。candidate/injection 计数按命中词条所属库分组，成功接纳后才记账。未接纳回合失败释放共享 token 预留；已接纳重试、重复事件不重复计数/扣款，后续回合失败也不回滚已进入历史的投放。

自动 secret 在词面和概念召回中都不浮出；原始词面匹配 API 和显式检索的既有读取能力仍保留。自动 sensitive 使用白名单投影，仅保留词面、引用、来源和数值排名，不含 meaning、usage、examples、aliases、evidence 或 context。投影同时覆盖底层 `lexiconConceptHits(..., { automatic: true })` 与 `lexiconMatch(..., { automatic: true })`，不能只依赖最外层渲染；落盘待接纳凭据中的词典候选也不带敏感释义。锚点也只列敏感词面，不带释义或词类；旧 trigger 缺 sensitivity 时按 sensitive 处理，直接调用行渲染器也遵守此规则。普通词面与释义在截断前执行 `redactSecrets`，避免 API key 片段进入自动文本。

词典主源损坏/IO 失败继续抛 typed error，调用层 fail-open 时同时 warn 和写 binding `lastRecallError`，不当空库。辅源故障返回 `errors` 并保留健康来源；显式工具显示降级提示。注入记账失败也留 warn 与 binding 信号。

## 管理 RPC 与 UI 接口

现有 `lexiconList` 的单库及 `libraryId: 'all'` 聚合路径共同返回：

- `items[].domain`：按 `graphDomain` 做 NFKC、trim、lowercase；无戳私有词条为 `general`，全局为 `unknown`。
- `domain`：请求的归一化筛选值；空字符串表示全部域。
- `domains`：筛选前的域字符串并集，按字典序排列；不会因为当前选域而丢失其它域。
- `domainCounts`：各域在当前 status、kind、sensitivity、q 下的计数，忽略 domain 本身；没有命中的已知域保留 0。
- `counts`：各 kind 在当前 domain/status/sensitivity/q 下的计数，忽略 kind 本身；`statusCounts` 保持既有整本/聚合生命周期口径。

聚合继续使用 `ALL_LEXICON_ID`；写操作按条目 `libraryId` 路由，不能拿 `all` 写入。`client.js` 本分支没有改动，域页签由 UI 专属代理消费上述接口。页面完成和浏览器视觉验收仍需主代理集成。

## 缓存、可观测性与边界

词典真源快照 LRU：64 MiB 估算字节、最多 32 本、300 秒非滑动 TTL，作为 canonical JSON/词面读取快照单独列示。词典新增派生驻留缓存总额度为 **8.375 MiB**，比原 32 MiB 更紧凑，纳入主代理统一 derived 预算：

- `lexiconRecall`：8 MiB、最多 64 个、60 秒非滑动 TTL，只保存合格 ID/顺序的视图，按每 ID 768 字节加固定开销和 key 计估。视图强拥有关系挂在 canonical owner 的 WeakMap 上；有界缓存只持 WeakRef，淘汰时同步解除 owner 关系，不在另一个无界 Map 中保活。
- `lexiconRtControllers`：256 KiB、最多 32 个、300 秒 TTL；每控制器计估 4096 字节加 key。不包含 corpus、source 或词条正文。
- `lexiconRtQueue`：128 KiB、最多 32 项、120 秒 TTL，仅后台任务元数据。另一个活动任务的元数据估算由 `activeBytes` 单列。

二进制 RT 快照和 term blocks 复用底座跨 namespace 的共享缓存，未在词典侧复制一份；其 96 MiB / 8 MiB 额度由 RT owner 统一统计，不包含在上面新增的 8.375 MiB 中。worker 构建工作集、V8 堆限制、临时 fallback 分词以及进程 RSS 也不混称为缓存额度。`derivedEstimatedBytes` 是本模块三类缓存加活动元数据的估算，不是全插件总值或 RSS 上限。

单项超限拒收视图，容量/字节/TTL 触发淘汰后按当前真源重新选择；仍能返回命中，不会回空或抬高上限。`concept.oversized/evictions`、`controller/queue` 各自统计和 `largestViewBytes` 可观测。兼容的 `conceptBuilds/largestConceptBytes` 现在分别表示可见视图构建次数/最大视图估算量，不再代表已移除的完整 corpus。

原 900 行 × 220 不同 token 的真实大语料守卫保留，改为验证流式 fallback 命中、无查询内同步 build、后台持久发布、on 再召回同一 `lex-large-0` 且分数精确一致、postings 只访问少量候选。旧完整语料约 53.62 MiB 的测量属于替换前方案；新实现不再制造该超限语料来拒收。另用真实 5000-ID 可见视图和多个角色触发 8 MiB 字节淘汰，并核对命中与 5001 写入拒绝。每轮日志都独立报告 canonical 估算和 process.memoryUsage().rss 前后快照；RSS 不是峰值、增量归因或真实宿主测量。

快照按绝对词典文件路径隔离；高精度 `mtimeNs/ctimeNs/size/ino` 指纹检测外部改写，进程内写后同步失效。不存在的文件不缓存空视图；隔离保护优先于缓存。作用域键含上下文、自动/显式模式、域及来源角色，缓存不跨隐私边界复用。

`lexiconRecallDiagnostics().rt` 和 `lexiconRtDiagnostics()` 及已有缓存注册表暴露数量、估算字节、命中/淘汰/失效/读失败/构建/候选/RT 访问/回退/shadow 精确比较计数及最后错误码，不返回词典 ID、查询、上下文或正文。RPC `getState.lexiconRt` 和 `getDiagnosticReport.components.workers.evidence.lexiconRt`（含可复制 `text`）接入同一数值快照，包含三类缓存额度、`derivedEstimatedBytes`、活动任务及 `suspended` 栅栏；保留原 memory `rtIndex`，不会把历史 `lastError` 累计值直接当作当前 worker 故障。诊断读取不发起重建。相对数据目录先解析为绝对路径，worker 的 home 也固定为该次真源绝对根，切换工作目录时不把旧队列写进新目录。冷却最多 512 会话、每会话 512 个词条；turn 计数最多 512 会话。进程重启或容量淘汰后可能提前失去冷却，这是有界进程内状态的边界，不是持久化账本。

## 验证入口

`tests/lexicon-recall.test.mjs` 使用独立临时目录与真实词典/记忆存储，覆盖概念命中 ID、旧渠道、RRF、postings 候选数、热缓存、跨域跨库/全局天花板、hidden 对词频统计的隔离、敏感投影/锚点/旧 trigger、缓存隐私模式切换、原生与 inbound 接纳/同 turn 槽位、未接纳释放/重复事件幂等、完整块与总预算、工具词典独立命中、域管理和外部写入/损坏降级。锚点遍历 0–300 token 上限、动态块遍历 0–220 token 预算逐档检查。

跑批日志使用 `logs/recovery-p5-*.log`；各轮实际 tests/pass/fail/skipped 与退出码以日志和主代理集成记录为准。这里不把静态/合成用例冒充真实宿主、UI 或真实 provider 验收。

`tests/lexicon-rt.test.mjs` 专测真实持久分片、独立 namespace、重启/新进程复用、off/default-shadow/on 的 ID/顺序/分数逐位一致、等长腐坏和删除后的 worker 恢复、计数写回不重建、真源损坏拒绝发布、排队 stale revision、跨库/域/角色和敏感守卫、有界 controller 与真实 5000-ID 视图淘汰。专项命令：`node --import ./tests/loader-register.mjs --test tests/lexicon-recall.test.mjs tests/lexicon-rt.test.mjs`。本次不与主代理并发跑整仓 full；整树冻结后的 full 由主代理统一运行。

`tests/lexicon-rt-lifecycle.test.mjs` 调用真实 `plugin.apply()`：验证独立 effect 已注册、未启动队列取消、活动真实 worker 终止与余队列清除、卸载后迟到召回不重新驻留/排队、重新激活可发布并读取真实 RT、preset 卸载不关闭共享实例。另从两个实际 RPC 读取数值诊断并检查可复制报告无词面、释义、查询或库 ID，canonical 字节不变；宿主事件和 effect 容器为忠实 fixture，不冒充已安装宿主真机验证。

### 2026-11-30 本分支复核

- 最终相关回归：`logs/recovery-p5-final-targeted-r10.log`，**268 tests / 268 pass / 0 fail / 0 skipped，exit 0**。包含 31 项 P5 新行为测试、8 项 native 工具 schema 守卫，以及既有词典、feedback、工具、注入与共享预算回归。
- 主代理追加授权的 `tests/tool-schema.test.mjs` 已按完整 15 工具名称集合严格断言，不是放宽数量下限；全部 output 仍要求 string schema/render，feedback 单独验证 id/verdict/reason 必填、枚举、可选 revision、没有跨库/全局写参数。这里的 native schema 是忠实 host DSL stub 验证，不冒充真实宿主启动验收。
- 语法与文本：`logs/recovery-p5-syntax-r10.log`、`logs/recovery-p5-text-format-r10.log` 均 exit 0；本分支文件无 BOM、无裸 LF。`git diff --check` 通过。
- 自动验收：`logs/recovery-p5-acceptance-r8.log`，**50/50，exit 0**。视觉、真实 provider 与安装宿主仍由主集成验证。
- 整树中途快照：`logs/recovery-p5-npm-test-r8.log`，**2383 tests / 2344 pass / 37 fail / 2 skipped，exit 1**。测试期间共享树仍在施工；drive-session loopback fetch 失败后未退出，仅终止了本轮该测试子进程，记录见 `logs/recovery-p5-full-interruption-r8.log`。该轮含修复前的 14 工具旧断言，另有 UI、RT identity/fallback 与维护账本失败，不能作为冻结源码的最终验收；P5 priority 已在此轮通过，工具两项由最终 268/268 回归复核。
- 整树自检：`logs/recovery-p5-check-r8.log` exit 1，语法/i18n/graph bundle/RPC/包配置等通过；7 个其它测试文件仍是 LF，详见 `logs/recovery-p5-format-gate-r11.log`，以及 `tests/rt-index-cross-library.test.mjs`、`tests/rt-index-scale.test.mjs` 尚未纳入跟踪。未改动这些其它代理文件或替主代理暂存。

以上 r10/r11 为持久 RT 接入前的历史证据；本次持久化专项结果另记 `logs/recovery-p5-rt-*.log`。retention namespace 已由主代理收口；真实宿主投放、UI 视觉与整树冻结后的全量/规模验收仍按主集成证据记录。新增词典派生缓存上限现为 8.375 MiB；主代理 2026-11-30 更新的总 derived 账本为 328.375 MiB，后续图持久模块预算仍需另计，不能单凭词典专项声称全插件 RSS 或 100k 质量/时延已达标。

### 2026-11-30 持久词典 RT 冻结

源码于 **04:21:35 +08:00** 冻结。`logs/recovery-p5-rt-freeze-targeted-r9.log` 为 **287 tests / 287 pass / 0 fail / 0 cancelled / 0 skipped，exit 0**，包括真实持久词典、卸载/再激活、两个诊断 RPC、自动敏感/secret、共享预算成功记账及 namespace retention。语法/CRLF 记录为 `logs/recovery-p5-rt-syntax-format-r8.log`，指纹为 `logs/recovery-p5-rt-source-freeze-r9.log`。

较宽的 r8 集成快照仍有 **304 tests / 300 pass / 4 fail，exit 1**：RT 底座三个新增 score 返回统计断言收到 undefined，另一个 turn-token 诊断断言未找到 whole-request。原日志 `logs/recovery-p5-rt-focused-r8.log` 保留；未修改或绕松其它 owner 断言，也不把 r9 的通过子集说成这四处已修复。详细接口、预算、真实 RSS 快照及中央验收边界见 `logs/recovery-p5-rt-final-handoff.md`。

主代理后续定点修改后，`logs/recovery-p5-rt-dispose-final-r10.log` 再核实际 activation、卸载与诊断出口为 **32/32 pass，exit 0**，八份冻结词典源码/测试哈希不变。`logs/recovery-p5-rt-owner-failures-recheck-r10.log` 重跑完整 rt-index 与 turn-token-budget 两文件为 **62 tests / 61 pass / 1 fail，exit 1**：三个 RT score 守卫已通过，仅 whole-request 诊断断言仍交主代理收口。
