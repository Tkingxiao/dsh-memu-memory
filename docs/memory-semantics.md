# 记忆与提示词口径 — dsh-memu-memory

语义规范：分层、写入、注入、提示词管理。

## 8. 记忆与提示词口径

### 8.1 三层

`LAYERS = [long_term, short_term, must_remember]`（`lib/memory.js:33`），三层**都已实现**：

| 层 | 半衰 | 特点 |
|---|---|---|
| `short_term` | 1 天（`SHORT_TERM_HALF_LIFE_DAYS`） | 带到期日（`shortTermTtlHours` 默认 72），过期由 `cycle.js` 处理；可被 `privateUpdate` 晋升为 `long_term`（记 `promotedFrom`） |
| `long_term` | 常规半衰 | 主体 |
| `must_remember` | 365 天 + **0.35 强度地板** | 只来自用户明确要求、随机侧事件、极少数自我判断；软上限 `mustRememberCap` |

### 8.2 私有记忆的写入规则

- 主 agent 自己写；**不做「你是她的记忆」的二次人格**。`must_remember` **满了也不许为腾名额而 unpin**。
- 移出永久记忆 = **边缘化**：`marginalized=true`、`strength × 0.2`、召回排序里 `marginalized` 乘以 0.35（`recallPenalty` 字段仅作历史记录，当前不参与排序），**不删除**；条目仍在库里，`marginalReason` 在侧边栏可见（替代人类闸门的**事后**监督）。
- **unpin 由模型自己判断，侧边栏没有标记按钮、用户不参与。** 三重护栏：① `reason` 必填、第一人称、去空白后 ≥ 20 字符；② 每会话配额 `unpinBudgetPerSession`（默认 2）；③ 冷却 `unpinCooldownMinutes`（默认 3）。放行后记 `unpinnedBy: model`、`unpinnedAt`、`originalPinSource`（保留原 pinSource 以便复 pin）。
- 正当的 unpin 只有两种：想起它本身正在伤人；它已经不再是我的一部分。不正当的：inconvenient、不想面对、用户这轮没提、永久记忆快满了。**这个区别要写进提示词。**
- 矛盾检测：同库同题改写或说法相反 → 新条挂 `pending_review` + `reviewReason` + `conflictingWith`，**不进注入不进召回**，等 `listReviews` / `resolveReview` 裁决（§3.9）。写入方显式用 `conflicts_with`（或同一显式 `fact_key` 再次写入）声明“同一事实的两个版本”时是例外：两条都保持 active、互指并成对召回，注入为冲突卡（§8.17）；明确取代用 `supersedes`。

**反馈。** `memu_private_feedback({id, verdict, reason})` 只写当前会话绑定私库中可访问的条目，沿用 context/knownBy 边界；`reason` 必须说明已观察到的明确反馈，不能从沉默或召回命中推测认可。`confirm` / `deny` 累计计数并影响强度，`irrelevant` 只记录本次判定，不增加认可或否认计数。累计两次 `deny` 仅设置 `marginalized`，不删除、不改正文、不取消永久层级；后续 `confirm` 不会自动解除边缘化。反馈表达认可/否认，已有 `link kind=supersede` 表达新事实取代旧事实，两者分工不同。

**拒写稿。** update 或 review accept 因重复/冲突被拒时，`holdRejectedDraft` 先持久保存独立的 `pending_review` 提案，再返回带 `pendingId` 的拒写信号；原条正文保持原状，提案不进召回或注入。同一来源、操作与标题/正文的重试复用已有草稿；写入在锁内比较原条修订，review accept 还比较冲突目标，CAS 失败须重读重试，不能覆盖并发改稿。草稿不继承原向量、关系或反馈，隐藏重复不泄露目标 ID；日期从草稿正文重新提取。

### 8.3 全局记忆

只有 curator 写，主 agent 只读。domain：`universal / coding / rp / project:<name> / tooling / personal`，**RP 与 coding 冲突分域存，不合并**。RP 剧情事实、关系进度、临时情绪**不写全局**；每条必须有 `evidence` + `confidence`。

**生命周期管理面（1.3.12）**：内容仍由 curator 书写，但用户管理面与私有同权——记忆墙全局块支持多选批量归档/恢复/删除，抽屉与全局记忆页提供归档、恢复、两段确认永久删除。RPC 走既有 `archiveMemory` / `updateMemory` / `deleteMemory` 加显式 `scope:'global'`（不新增方法）：全局 `updateMemory` 只接受 `{status:'active'}` 恢复补丁，其余字段一律拒绝；鉴权与全局复核队列同口径（embedded 要活绑定，standalone 走 `libraryId=null` 的 `review.manage`），`scope:'global'` 与 `libraryId` 同现是作用域冲突。归档只改 status——召回/锚点/注入统一过 `isMemoryEligible`，archived 立即自动排除，不动向量行；`pending_review` 必须先走复核队列，`superseded` 不能直接恢复。永久删除只开放 archived/suppressed/expired，需显式确认 + 删除前整库备份，单事务级联清他条 `links[].to` 与 `duplicateOf/relatedTo/conflictingWith/supersededBy/absorbedBy` 指针；合并稿（带 `absorbedFrom`）与活跃合并的来源拒删——`absorbSnapshot` 是撤销合并的唯一依据。全局删除没有 preview/restore 撤销缓冲。守卫：`tests/global-lifecycle.test.mjs`、`tests/webui-auth.test.mjs`（全局生命周期凭据矩阵）、`tests/client-render.test.mjs`（全局块多选与抽屉两段删除）。

**审核模式（`curatorReviewMode`）**：`auto`（默认）= 有落地证据的提炼结果自动通过；`review-all` = 提炼产物一律进待复核。`conflict`（说法矛盾）与无证据的条目在任何模式下都进人审；rewrite 类操作（merge/supersede/absorb）在 auto 下风险 ≥0.70 也暂扣。每条都带 `reviewRisk/reviewRiskReasons` 供审计与复核排序。

**证据落地（grounding）**：evidence 的 quote 必须是本次策划所含会话转录的规范化子串（≥6 字，省略号分段校验，先脱敏）——模型编造的"原话"进不了库；未落地恒 pending 或不落库。

**全局关联（link）**：curator 可给两条全局记忆连边（`related/refines/supports`），note 必须含转录逐字引用；每端 ≤20 条、有向边防环、移除只删边不删记忆。前端只读展示，不支持手动全局关联。

**全局节点图**：WebUI 记忆墙 → 节点图 → 范围选择「全局记忆」。`getGraph({scope:'global'})` 读 `global.json` 的 `entries[id].links[]`：节点是全局条目（`kind:'global'`，单独配色），边是 `related/refines/supports`；`suppressed/expired` 条目隐藏，但指向已删除目标的那条边保留占位节点。全局视图只读，移除边仍在全局记忆列表里完成。它与私有节点图共用同一个 `getGraph` RPC，不新增方法。

**集合记忆（absorb）**：多条碎片合成一条集合记忆——合并稿 active、target superseded（absorbedInto）、sources archived（absorbedBy，**不删除**，可还原）；`absorbSnapshot` 支持一键撤销合并（人工改动过的条目拒绝撤销）；簇外重复 ≥0.90 的合并稿转人审。

### 8.4 注入

智能模式下，普通应答和不足 6 字的消息跳过动态检索，明确回忆问题与图片除外。词典只自动投放命中词面或别名的条目，每轮最多 1 条。显式搜索和「每轮」模式保留释义检索。私有和全局自动召回分别默认取 3 和 2 条，相对阈值 0.65，近期去重 32 轮。显式搜索在默认配置下使用 0.4，可单独指定阈值。连续不同消息重复的长尾只从查询与计分中扣除，保留原始消息用于整理。不要求来源插件或渠道标记。

**记忆时间显示。** 注入标题卡、私有/全局召回的搜索片段、精确原文页及列表共用 `formatMemoryTime`：输出 `updated=YYYY-MM-DD HH:mm` 与原相对年龄，按 `Asia/Shanghai` 换算且不附时区。优先有效的 `updatedAt`，缺失或无效时回退 `createdAt`；只有日期的旧值不补造时分，均无效时省略时间。`date=` / `anniversary=` 仍描述事件日或周年，不能把记忆更新时间拼成事件发生时刻。

原生首步与 inbound 共享同一条人类输入的接纳状态：pre-step 决策本身不是人类消息进入历史的证据。原生 pending 只有被宿主确认，或与当前决策中的原生人类消息 id 和规范化内容完全匹配时才能启动召回。记忆消息先被接纳时，在该条 pending 保存 `memoryAdmission`（时钟和结果，不存记忆正文）；它跨回合、跨重启抑制重复文本召回，并在迟到的人类消息到达后按本条凭据清账，不依赖可能被新批次覆盖的 `lastInboundOutcome`。预算省略的媒体仍可单独补投；未接纳提案不写这份凭据，原始输入重新出现时可重试。词典匹配使用同一准入口径，旧原生队列不能成为新回合的文本源。图片引用先规范化字段，再比较内容，字段顺序不影响接纳。

Fish memory provider 可通过公开处境对象提供只读 `projectionVersion: 1`。MemU 仅在当前首步读取同一 session 中已经生成的 Fish 交接段，匹配书房交接行相邻的 `ev_*` 出处，以及对应说话方的完整原文；只有来源事件、正文、身份和房间范围同时一致时，才从 MemU 的锚点、提醒与自动召回中排除该条。由该事件衍生的新事件保留自己的事件编号，不随来源引用一并过滤。首步准备时尚未出现的交接内容不参与去重；原生桌面的交接页若在后续组装时才出现，下一轮可正常读取。投影不会写入 `memoryContext`、`integrationEvidence` 或记忆库；旧版已写入的投影会在状态读取时移除并安排清理。未知投影版本和没有出处的文本按原行为处理。

- 静态 guide 与动态记忆都走 plugin 消息；当前版本不再注册本插件的 system prompt 段。所有会话（含 `persona` `complete: true`）统一由 `lib/inject.js` 的 `ensureUnifiedGuide` 在**回合首步**投放一条 `<memory-guide rules="…">` 插件消息；`rulesKey` 由协议版本、domain 和实际渲染正文计算，domain/覆盖/默认稿变化或压缩丢失（`guideLost`）时在下一个合法首步替换，同一规则不逐回合重复。旧 binding 只有 `guideMessageAt`、没有 `guideRulesKey` 时视为旧版，补投一次；失败 fail-open，不写新版本。**规则消息本身带工具分工**：查（`memu_private_recall` / `memu_global_recall`）、写（`memu_private_remember`，多条走 `memu_private_remember_batch`）、补（`memu_private_update`：合并/纠正/补窗口/给承诺结案）、看（`memu_private_list` / `memu_status`）各在什么时机用，以及归档/取消置顶（`memu_private_archive` / `memu_private_unpin`）只在用户明确要求时、`memu_private_link*` 与 `memu_lexicon_*` 不在对话里主动调。四个领域变体（`general` 用基础稿，`rp` / `coding` / `mixed` 用变体，其余无变体的 `project:*` 领域回退基础稿）都覆盖这张表，`tests/prompts.test.mjs` 逐域钉住。**同名新会话**：通道（如 dsh-channel 的 `qq-dm-<uid>`）重启后会用同一个 id 重建空转录，binding 却还是上一代的，稳态判据会把 guide 与锚点永久跳过（真机 24 回合无规则消息）。`syncSessionIncarnation` 因此记录宿主会话身份（`session.createdAt`；宿主不暴露时用「回合号回到 1 + 首条消息 id」兜底），身份变化时清掉 `guideRulesKey`/`anchorPushed`/`lastInjectedUserMessageId` 并置 `reinjectPending`；guide 的投放也不再位于召回异常之内，召回故障不连带吞掉规则消息。**切域同理**：绑定上记 `injectedDomain`，与 `domainOf(binding)` 不一致时清 `guideRulesKey`/`guideMessageAt`/`anchorPushed`/`anniversariesShown`/`openLoopRemindedAt`/`textureKey` 并置 `reinjectPending`——这些一次性提醒都按领域过滤，切到新领域后必须重新投，guide 即使两个领域回退到同一份基础稿也照样重投。
- 首轮锚点 + 每用户回合最多一次；记忆块**紧跟在人类消息之后**（`index + 1`），不再前插到用户消息之前——通道驱动（`channel-*`）的回合也走同一落点。此前它们退到 inbound 路径被追加到批次末尾，于是锚点落在工具调用之后，读起来就像"回复完才拿到上下文"。长工具回合仅有新的真实人类消息批次时追加一次，普通工具步骤不触发。**短句也召回**：召回门槛下限是 2 字（`minUserChars` 仍可调高），否则 QQ 里常见的「摸摸」「现在有点饿」会让首步一条记忆都没有——这正是"锚点总在下一条模型消息之后"的成因。人类消息按来源判定：`channel-*` 算；插件消息、`runtime-context` / `skill-catalog` / `time-context` / `progress-rules` / `agent-instructions` / `user-approval`、`schedule`（任务变更通知和到点提醒）与 `tool*` 不算。与 `schedule` 同批的真实人类输入仍按原规则处理。
- **回合中途补充召回（受控）**：位置不变式在工具步不成立（那一步的批次里没有人类消息），所以它单独成一类：带 `[回合中途补充 · 这不是用户新说的话]` 标记、追加在批次末尾、独立子上限 `midTurnTokens`（默认 400），服从同 turn 的 `injectionTotalTokens` 总额、每回合最多 `midTurnMaxPerTurn`（默认 2）次、冷却 `midTurnCooldownMs`（默认 60s）。触发用**增量**证据并复用 `active-memory` 计分口径（去重后的工具单元 + 单条封顶字符 + 步数）：默认 `midTurnMinSteps=4` 且（`midTurnMinUnits=3` 或 `midTurnMinChars=6000`）；每回合初始步距从第 1 步计算，因此默认最早第 5 步才可能通过步数门槛。证据和正文召回 query 只取工具结果消息（`role: tool`、`source.kind` 以 `tool` 开头，或包含 `tool-result` 块），不读取 `runtime-context`、技能目录或其他插件消息。刚过线只投一行提示卡（让模型自己调 `memu_private_recall`），明显过线（`midTurnFullUnits=6` 且 `midTurnFullChars=15000`）才投正文召回；连续两次空召回停止本回合。`midTurnRecall: false` 关闭。首步动态块、guide、inbound 与中途补充共用本回合新投放额度，提示卡也计入；余量不足整卡省略，不截断语义标签。预留在宿主接纳后保留扣额，未接纳回合结束则释放；同 turn 的切域、压缩和已接纳重试不补满预算。估算、整请求 usage 与实际记忆块用量的边界见 `docs/token-budget.md`。
- **待接纳提案有落盘凭据**：`injectionAdmissions` 是进程内 Map，宿主重启或「同一 home 由另一个进程观察」时提案会凭空消失，接纳永远不发生（qq-dm 实测：333 个回合里 `acceptedMemoryMessages` 一次都没出现，同库 qq-group 正常）。现在提案同时写一份最小凭据到 binding 的 `pendingInjections`（按消息内容 digest 匹配，最多 8 条），观察端换进程也能补完接纳；迟到的接纳会把时钟抬到 `max(当时时钟, lastInjectedTurn, inbound.clock)`，否则 `markInjectedRefs` 会按「时钟必须前进」拒掉全部 effects。回合一收立即作废这份凭据（`finishInjectionTurn`），避免迟到的同内容消息复活已丢弃的提案。接纳失败一律落一条 warn 记录（`注入消息未被接纳 · <reason>`，同会话同原因 60 秒合并），原因取 `proposal-missing` / `proposal-<status>` / `digest-mismatch` / `snapshot-stale`——硬规则 10 的观测信号。
- 接纳观察只处理 `form=recall` 与兼容的无 form 插件消息；维护/整理任务的 `form=notice` 不属于召回提案，不能误记 `proposal-missing`。同回合 token 观测由所有注入监听器共用 60 秒去重窗口，只抑制完全相同的指标，新的 usage 或预算变化仍可记录。
- **「投过」的记账不再只押宿主接纳回调**：`anchorPushed` / `lastInjectedUserMessageId` / `pendingMedia` 原先只在 `markInjectedRefs`（宿主把插件消息追加进转录后的回调）里清账。宿主长期不回调时这些幂等全部失效——实测单回合重复注入 22 次媒体块、单会话 5 次锚点。现在加一层进程内兜底（`anchorSeen` / `servedHumans` / `servedMedia` / `servedInbound`，键含 turn 或人类消息 id），压缩与回合失败（`error` / `aborted`）时清空；不落盘，重启后最多重发一次。
- **锚点和本回合召回只放标题卡**（1.2.2）：`formatPrivateTitle` / `formatGlobalTitle` 输出 `[id]`、标题、`source`、owner、layer、日期/年龄、marginalized/open_loop、accuracy/uncertainty/disclosure 与附件计数，**不输出正文与附件 caption**。记忆抽屉与浏览器显示全文；`memu_private_recall` / `memu_global_recall` 按标题关键词搜索短片段，精确 id 默认读取正文页。正文先脱敏，再按 Unicode code point 分页（默认 2000，上限 8000）；`offset>0` 必须带首屏 `revision`，更新时返回 `MEMORY_CHANGED`，不拼接不同版本。标题为空时回退正文前 40 字；`imagined` 等语义标签不能因为标题化而丢失。`never_say` 不进入自动注入面，`only_if_asked` 只在 boundary 查询里自动放行（§8.17）；私有显式读取仍可读两者。全局精确 id 读取和时间线沿用自动披露与领域资格，时间线的 `topic` 仅筛选已可读的条目。全局自然语言搜索按 1.6.4 的显式召回规则返回片段（见 `CHANGELOG.md` 和 `tests/recall-service-contract.test.mjs`），仍受会话与领域限制。跨库召回开启时（§8.15），private 标题卡可能来自其它同领域库；工具搜索结果的 ref 保留 `libraryId`，精确读取可指定允许的来源库以消除同 id 歧义，写入仍只落在当前库。
- **条件式时效提示（工单 D）**：本回合召回块已经生成后，若其中至少一条真正进入文本的条目带时间敏感信号——`salientDate` 是已过去的 `YYYY-MM-DD`（年度 `MM-DD` 不算）、标题/正文命中固定词表 `最新|最近|现在|目前|今年|版本|价格|天气|新闻|比分|汇率`、或 `updatedAt||createdAt` 距现在 ≥ `freshnessDays`（`owner=about_project` 的工程事实不算年龄）——且 `freshnessHint !== false`、用户文本长度 ≥ `minUserChars`，就在最后一个 `</memory-context>` 之后追加**一个** `<memory-freshness>` 块，N 为去重后的 stale 条数。提示与召回共用 `turnTokens` 预算：放不下就丢弃提示，召回本身仍成功（fail-open，计算异常只 `warn`）。它只说「若你的会话里有可用的搜索工具就先核实」，**不声称** `web_search` 一定存在（工具面不确定性见 `docs/host-api.md` §6.8），也不改 `<memory-guide>`/`rulesKey`。`freshnessDays` 默认 30，范围 `[1,3650]`；`freshnessHint` 默认开。
- **rule 是前言，不是页脚**：`buildAnchor` 先输出锚点头与 `[rule]`，再输出 private/global/short_term 各段；inbound 路径的锚点之后直接衔接 `<memory-context>`，中间不再隔一条规则。
- **`injectedIds` 只能记真正进入文本的条目**，否则从未展示的记忆被白白压制 8 轮。
- 锚点分段预算 pin 40% / core 30% / global 30%；pin 装不下时末尾明示「另有 N 条未展开」，**不静默丢弃**。1.2.2 移除了 core≤5 / global≤8 的预先切片：标题卡比正文短，条数应由预算打包器决定，而不是固定上限；`anchorTokens` / `turnTokens` 分别默认 800 / 300，`injectionTotalTokens` 默认 2200，为通用 guide 与最小锚点留出余量，inbound 的 `floor(turnBudget/2)` 保留。
- 预算单位是**模型 token 的文本估算**而非字符数或 provider 精确实耗：中文 ≈1 字符/token、英文 ≈3.4，一律走 `lib/budget.js`，**不要再用 `tokens * 3`**（英文口径，中文超支约 3 倍）。
- 压缩后下一条用户消息重注入锚点；子代理不注入。文件夹两开关都关 → 不注入（看 clamp 后生效值，不是 binding 原始值）。召回为空必须留信号（§1.10）。
- **召回排序的准确口径**：`privateWeighted` 只服务**私有召回流水线**（`privateRecall` 调用它）；全局召回（`globalRecall`）走 `localRecall`，不经过它。cue 会经 `cueRecall` **间接**调用 `privateRecall`，所以**不能**概括成「cue 不走私有排序」。`privateWeighted` 的默认上下文关闭心境项；`privateRecall` 用衰减后的会话读数调用 `emotionActive`，门控见下条。`privateRecall` 的 topK 兜底是「传入 topK → `settings.privateTopK`（默认 5）→ 5」，显式搜索限制为 1–20 行；日期/实体等意图只扩大候选池。自动调用以设置值作为事实组数上限，冲突版本占一组，意图只扩候选；相关度门槛保留，近期已接纳且内容未变的组在 MMR 前排除，未见强候选可补位。冲突卡必须保留全部版本标识和未定状态，预算不足整组省略，不退普通单版。候选数量、显式返回行数和自动事实组数不能混为一谈。
- **情绪模型（v3）**：一条记忆的情绪由四项构成 `joy / anger / sorrow / fear`（归一后和为 1）、强度 `arousal` 与掌控感 `dominance` 组成，`moodValence` 只是四轴在旧路径上的兼容投影。门控是三条**独立**条件的 OR：主导项 share ≥ 0.35、`|arousal − 0.35| ≥ 0.1`、`|dominance| ≥ 0.25`——「没有情绪构成」只关掉第一条，高唤起或明确的掌控感仍会打开排序项。双方都有合法 emotion 时用 overlap（各轴取较小值再求和）算一致性，任一侧缺失就回落到旧的 valence 路径；旧条目不从 valence 反推四轴。情绪元数据不写进注入文本或记忆正文。
- **区分会话心情和事件感受**：即时心情能影响当前排序，不代表每件事都发生在这种心情下。写入前先衰减，已过期的读数不再继承；后台整理和外部投影不借用父会话的心情。`coding` 省略归属时仍保存为 `me`，只用显式标注或正文判断情绪；明确标注的人物体验可以继承，`about_project` 不自动推断。详见[情绪模型规范 §6.3](emotion-model-spec.md#63-事件来源与会话隔离)。

### 8.5 提示词管理

- 默认稿在 `lib/prompts/*.md`（随包）；用户覆盖在 `~/.dsh/dsh-memu-memory/prompts/*.md`；`manifest.json` 记 `defaultHash / userHash / defaultUpdated`。运行时统一 `lib/prompts.js` 的 `loadPrompt(key, vars)` / `loadPromptForDomain(key, vars, domain)`，**业务代码里不许硬编码正文**。
- 规则消息每次首步重新渲染；`rulesKey` 只含版本、domain 和渲染后的正文，不含时间/回合，避免每轮不同。`private-policy` 模板保留供查阅和覆盖记录，但当前版本不再自动投放主会话；字段契约由工具 schema 与运行校验提供。
- 模板只做单趟 `{{variable}}` 替换，变量值里的 `{{` 不会被二次展开——所以把记忆正文当变量塞进模板是安全的。**改成多趟插值前先想清楚这点。**
- 恢复默认 = 只删用户覆盖；全部恢复 = 清空覆盖目录。升级后：无覆盖用新默认，有覆盖保留并标 `defaultUpdated`。
- 分层：**作用域 → 类型页 → 项**。类型页是数据（`settings.promptDomains`，默认 `[rp, coding, mixed]` 全启用），`general` 内置不可删。未确认的领域按预设/目录与消息来源识别：RP 标记优先，明确的通道来源使用 General，其余有目录用 Coding、无目录用 General；工作目录只是通道的文件访问位置，不能据此认定在编程。领域的显式选择始终优先，通道来源不自动填充或合并 `characterId` 等角色边界。变体 `<name>.<domain>.md` 由 `resolveDef` 解析：domain 在列表内且变体文件存在（默认**或**覆盖目录）→ 用变体，否则回落基础稿。
- **职责分工**：`system-guide.*` 是唯一常驻规则，只写领域行为、检索时机、回答口径；`private-policy.*` 保留为字段规约参考，不再投放，避免两套常驻文本互相漂移。
- **只有三个 key 分域**：`system-guide`、`private-policy`、`private-consolidation`；`global-curator` 不分域。
- **远程与本地共用一份 `private-consolidation`**：正文讲「记什么、字段怎么填」，差异只有输出协议（`CONSOLIDATION_CONTRACTS.local` 调工具 / `.remote` 返回 JSON，代码追加）。不要拆第二份。
- **1.2.2 起整理稿负责标题质量**：title 按「只看标题就知道具体事实」写（8–40 字、具体关键词、集合稿覆盖全部来源），`global-curator` 同一口径。词典/关联的工具调用属于**本地工作流**：领域整理稿与远程 JSON 路径共用，因此不写 `memu_*` 工具名；领域稿只保留「可抽什么词」的差异，稳定复用的黑话/梗/术语先 `memu_lexicon_search` 再 `memu_lexicon_propose`、写完调用 `memu_private_link_suggest` 刷新确定性边（已确认实体提及 / 字段证据）并取得不确定候选、需要时用 `memu_private_link` 显式裁决的工具流程只出现在 local worker brief。远程契约明确「没有工具」，title 长度同样是 8–40 字。
- RP 与 coding 是**内容**差异：coding 记事实（决定、约束、踩过的坑、工程偏好），召回当「可能过期的事实」，与代码冲突时以代码为准；rp 记经验（具体瞬间、半句原话、身体感觉、没说出口的话），允许模糊记错，不确定就标低 `confidence`。rp/mixed 同时收对方主动给出的**现实生活事实**（作息、行程、口味、健康、家人朋友、在忙的事）：`about_user` 平实短条（30–80 字），不需要「瞬间+影响」模板，剧情与现实条分开写、不互相合并；单次提及低 confidence 或 `short_term`，重复出现才升 `long_term`（`寒暄不留`的口径只拦寒暄本身，不拦寒暄里夹带的事实）。
- **KV cache**：section 文本随 domain 变，但同一会话内恒定，缓存不受影响；中途改 domain 会让该会话失效一次缓存。别在文档里写「文本恒定」。

### 8.6 可见范围只剩两档，它决定「自动浮现」而不是「谁能读」

- `shared`（默认）：库级，整个文件夹共用。`secret`：只是「不自动推给你」的开关，**不是保险箱**。
- 按通道分开看：

| 通道 | `shared` | `secret` |
|---|---|---|
| 每回合锚点 / pin / 纪念日 | ✅ | ❌ |
| 自动召回注入 | ✅ | ❌ |
| 随机回响 cue / 短期到期提示 | ✅ | ❌ |
| 模型主动 `memu_private_recall` | ✅ | ✅ |
| `memu_private_list` / 侧边栏 / 记忆墙 | ✅ | ✅ |
| 附件像素 | ✅ | ❌（`hidden: true`；`never_say` 的 caption 也不回显） |

- 所以 `secret` 的实际边界是「**不被自动注入、不当回响源、附件不出像素**」；同一文件夹里另一个会话**主动检索时照样能拿到**。它挡的是「自己冒出来」，不是「别人查到」。要「跨会话绝不外泄」，靠 §8.7 的上下文边界，不是 `secret`。
- 「只有我知道」= `disclosure: never_say`（不进入任何自动注入面，显式召回仍可读）+ `secret`（不自动浮现、附件不出像素）两个字段的组合，不是加密。侧边栏和记忆墙始终能看到正文——这是**事后监督**的设计，不是疏漏。
- 全局 curator 读的是会话日志与全局库，不读私有库条目（`compactGlobalIndex`），所以 `secret` 不会被复制进「每会话都注入」的全局记忆；跨文件夹（不同库）之间的私有召回**默认隔离**，只有显式打开 `crossLibraryRecall` 才会合并同领域库，且只读——见 §8.15。

### 8.7 上下文作用域：`channelId / characterId / worldId / branchId` + `knownBy`

- 边界是这四个字段（`lib/context.js` 的 `BOUNDARIES`）；`speakerId` 只是身份标签，**不参与可见性**；`knownBy` 是「谁知道」的白名单，按当前 `characterId` 判。
- 会话侧是 `binding.memoryContext`（+ `sceneTime`），入口 RPC `setMemoryContext`（侧边栏「记忆上下文」表单，`lib/client.js` 的 `contextScope`）。**它不由宿主自动提供**：没填就是 `{}`，等于整个文件夹共享——两个会话都没填，它们在记忆层就是同一个上下文。
- 新建记忆只能收紧：`{...binding.memoryContext, ...传入 context}`；改固定边界或放宽一律 `memory context cannot widen or change the bound conversation`（传空字符串也算放宽）。更新已有记忆时，四项固定边界的语义不变，只有下条说明的动态知情集和“无分支补挂当前分支”例外。
- 读端严格相等：条目有某边界字段 → 必须等于当前会话同名字段；条目没有 → 不限制；`knownBy` 有值且不含当前角色 → 不可见。**宽会话看不到窄条目**（条目 `characterId=hero`、会话没设角色 → 不等 → 看不到）。
- `knownBy` 是剧情中的动态知情集，不属于四项固定会话边界：会话工具可按新证据扩充或清空它，顶层 `known_by` 与 `context.knownBy` 同步。会话还可给**原本没有 branchId** 的条目补挂当前 `binding.memoryContext.branchId`；已有分支的更改/清除以及 `channelId` / `characterId` / `worldId` 的更改仍只允许管理面。
- **与域隔离的关系**：`context`（`characterId` 等）是「同库里按角色/世界线」的一维，`domain` 是「按领域」的一维；入口（`settings.domainIsolation`，默认开）见 §8.15。两者可以叠加——同库同域不同角色仍然互相看不到，跨库同域的角色（没设 `context`）则会共享。
- **存储不按上下文分库**：一个文件夹 = 一个库 = `index/<libraryId>.json` 一个文件，所有上下文条目同库共存，靠每条 entry 的 `context` 字段区分、读取时过滤。于是「同群组不同角色」是同一个文件里 `characterId` 不同的两条，「不同群组同角色」是 `channelId` 不同的两条，互相都看不到。
- 去重与矛盾检测也按上下文分组（`sameFactContext` = 五个 IDENTITY 全等）：只有 context 完全一致才算「同一件事」；不同 `speakerId` 的同标题不算矛盾，不同世界/分支的两种说法可以并存。
- 记忆墙 `browseLibrary` 不带 session，显示整库——这是唯一能编辑「别处上下文」条目的通路，也是修可见范围的兜底入口。

### 8.8 `session` 级别已删除，老数据升级为 `shared`
- 曾经有第三档 `visibility: 'session'`：条目绑定写下它的那段对话，只有那段对话能召回。**它在三种状态下都错**：①会话还在——同文件夹的其它对话读不到，而「同文件夹共享」正是这个插件存在的理由；②会话被删——条目变成谁也读不到的孤儿（侧边栏空白、记忆凭空消失就是这么来的）；③想让人读到——模型只能改成 `shared`，于是「作用域」变成了一次性开关，而不是约束。真正需要「只给某个角色/某条世界线看」的场景由 §8.7 的 `context` 表达，那一维是可读、可审计、可放宽的。
- 升级：读到 `visibility: 'session'` 一律当 `shared`（`lib/visibility.js` 的 `migrateEntryVisibility`），**`context` 原封不动**——原本限定在某个角色/分支的条目，升级后仍然只有那个上下文看得到，丢掉的只是「哪段对话写的」这一维（以及 `sessionId` 字段）。标记 `migratedFromVisibility: 'session'` + `visibilityMigratedAt`，便于事后审计。
- 落在哪一层：`lib/state.js` 的 `loadPrivateIndex` 在读取时升级视图（所有读写都经过这里，消费者不必知道该级别存在），基线仍是磁盘原文，所以下一次普通写入就会把升级落盘；`lib/migrate.js` 的周期巡检与侧边栏轮询（60 秒节流）把没人再写的库也重写掉。
- 手工/一次性：`node scripts/migrate-visibility.mjs`（默认只报告，`--apply` 先 `backupDatabases()` 再写，`--json` 机器可读）。退出码 3 = 有老数据待转换，1 = 转换失败。
- 导入导出：老版本导出的 `session` 条目按 `shared` 导入（同 `migratedFromVisibility` 标记），报告里记在 `downgraded` 并写明「session -> shared，要收窄请补 context」——丢一条记忆比放宽一条更糟，但「读者从一段对话变成整个文件夹」必须让用户看得见。
- 工具面：`visibility` 只接受 `shared` / `secret`，传 `session` 会得到解释性报错（而不是静默降级）；面板下拉与中英文标签同步删掉了这一档。

### 8.9 空闲整理：什么时候跑，以及为什么可以什么都不写

整理先确定可用的会话历史。外部追加可能让持久日志领先，宿主也可能为了展示中断的回合在内存中补齐工具结果和回合结束事件。比较进度时先核对存储和会话身份，再按宿主提供的 `persistedEventCount` 取真实前缀。若移除了临时补齐的事件，证据和哈希只取到最后一个实际闭合的回合。没有完整回合就延后，避免下次漏掉真正的回复。旧接口未提供计数时沿用宿主已校验的日志。

首次升级按旧配置值迁移，包含 2 或 3 分钟空闲、15 分钟低分收尾、0 分钟整理冷却和旧召回预算。手动选择恰好等于旧值时也会迁移一次。后续修改保留。已关闭的开关、指定的模型路线、执行器和更严格的阈值保留。普通整理和实体自动复核共用模型选择与思考强度，默认请求 `low`，宿主明确不支持时交由模型默认配置处理。低分会话等新活动或收尾时刻再检查。实体复核也遵守空闲时间和冷却，并跳过当前范围无法完整访问的候选。
- 触发：`settings.sleepConsolidation` 开着时，每 5 分钟扫一遍（`lib/cycle.js` 的 `runSleepPass`）。候选有三条腿：① 空闲 ≥ `sleepAfterIdleMinutes`（**默认 45 分钟**，`lib/state.js` 的 `DEFAULT_SETTINGS`）；② **水位**——账本里 pending 积压 ≥ 200 事件，不依赖空闲；③ 新活动但水位不足时的**探针**（最多每 15 分钟一次，读转录并评估，不 fork）。排序是 backlog → idle → probe，扫描每次最多处理 **2 个**会话。
- 应用启动后 8 秒补跑一次（`STARTUP_SWEEP_MS`），因为定时器只在应用开着时存在：一段对话如果是在应用关着的时候结束的，它永远等不到那个「空闲窗口」——用户一回来发消息，`lastTurnAt` 就被顶新了。
- **有新回合 ≠ 该写记忆。** 进 fork 之前先做两道本地评估（只看 `lastSleepSeq` 之后的转录）：① `assessConsolidationValue` 的硬门槛——没有任何人类消息（只有插件通知、工具结果、心跳）→ 跳过；只有一条**纯应答**（「谢谢」「好的」「ok」「收到」，且没有任何工具调用）→ 跳过。**这里刻意不按字数判断**：字数少的偏好句（「我不吃香菜」）比一千字的闲聊更该留，长度是坏代理。② 水位优先级高于 `assessWake` 加权分：pending ≥ 200 事件或 ≥10 个真人回合直接整理；水位以下才走 `score = 0.35*min(H/3,2) + 0.45*min(C/4000,2) + 0.20*min(U/20,2)`（`H` 真人回合、`C` 真人文字 + 助手正文 + 去重工具结果、`U` 去重有效工具单元），默认 `activeMemoryMinScore = 0.8`、`activeMemoryStarvationMinutes = 180`。
- **空闲收尾按实际窗口成本判断。** 水位以下且空闲达到饥饿阈值时，`assessWake` 使用调用方提供的 `windowEvents` 判断大小；整段历史的事件数仅用于诊断。这样长会话剩下少量实质内容时也能最终整理，不会因历史已超过 2000 事件而永久低分。未传窗口的整段回放仍使用 `transcriptEvents` 作为成本回落值。
- **每次只种一窗。** `requestPrivateConsolidation` 只把 `lastSleepSeq` 之后的增量切成一个 ≤500 事件、尾部对齐完整回合的窗口（`selectConsolidationWindow`）；种子经 `compactSeedEvents` 清噪：只留真人消息 / 助手正文 / 工具调用与结果，删 reasoning、`source.replayState`、`data.stream`、插件召回、`runtime-context`、`request/header` 等后台事件；工具结果截 1200 字、重复输出只留一份。窗口开头插一条 `[memory-catalog]` 已有记忆目录（最多 18 条：id + 标题 + layer + status），worker 用它合并/去重，不再为旧库重读历史。目录后面另有**欠账单列**（`overdueOpenCommitments`，最多 8 条：id + 标题 + due + 已逾期天数 + 对谁/做什么），因为按更新时间截断的目录很可能漏掉旧承诺，而整理必须看见它们；整理页与 worker 任务书都要求"先清欠账再查过时"——open 且已过 due_at 的承诺按本窗证据结案（`done`/`cancelled`/`expired`），没有证据就保留并写明仍欠着；`valid_to` 已过或已被明确取代的旧条目改 `status=archived` 或补正窗口，旧正文保留。整理目录可以立即列出逾期项。周期检查 `runOverdueReviewPass` 则从逾期满 3 天起记录 `check` 活动，后续间隔与会话复提规则相同，独立计时（`state.cycle.overdueReviewAt`），不改变承诺状态。剩余事件留到下一次扫描，`lastSleepSeq` 只随对账回执前进。
- **归档权限与批处理**：assistant/worker 通过工具归档仍要求用户明确授权；assistant 自己写的计划或定时任务不是授权。用户明确委托后，先逐条核验候选，再用 `memu_private_update(action=archive, ids=[...])` 一次提交（最多 64 条），避免每条都单独占一个工具回合。批次在单次索引事务中逐条检查可见性、复核状态与并发修订；失败行返回明细，其余行继续；重复提交幂等。固定 TTL 后的过期草稿由插件自己的周期保留规则归档，不依赖 assistant 工具授权，也不删除正文。
- **种子按域保留（1.4.1）**：fork 种子以前对 coding 也用 2 分 salience 过滤，"改这个函数"这类只带工具调用的改动会被整回合丢掉；工具结果截 1100 字、调用参数截 500 字，diff 与错误签名常常只剩开头。现在 coding：`candidateSeedEvents` 弱词阈值 1、带 `tool/call` 的回合一律保留、回合上限 120（默认 60）；`compactSeedEvents` 工具结果 2200 字 / 调用参数 1000 字。worker 路径的 turn-log 同口径按域给额度：编码域工具行 600 字 / 参数 400 字（默认 160/120，`turnLogLimits`，记录器与缺口重建同源），整条记录仍 4000 字封顶，整窗仍有 ≤500 事件与单条 12k 文本的总闸。turn-log 关闭或缺口重建失败时的兜底压缩（`condenseEvents`）与远端整理转录也按域：coding 工具结果 1400 字 / 参数 700 字（默认 400/300，`condenseLimitsFor`）。
- **近期触发过记忆就不 fork。** `runSleepPass` 先看 `suppressionReason`：距上次整理不足 `activeMemoryCooldownMinutes`（默认 60 分钟，按实际完成时间计算）或距上次**注入过记忆**不足 `activeMemoryRecallCooldownMinutes`（默认 15 分钟）→ 跳过并发 `check` 日志。探针/水位可绕过「刚注入过」这一条（它们先评估、不直接 fork）；被抑制或低分跳过的回合返回 `settled: false`，不推进 `lastSleepSeq`/`lastSleepAt`。
- **寒暄与无新事件是终态。** `small-talk` / `no-human-turn` / `no-new-events` 返回 `settled: true` 并写入 `lastSleepAt`，下一次真人消息到达前不再重扫同一段；政策跳过不计入 `ran`（没有 worker 回执）。
- 同一快照反复失败时，自动检查暂缓，待处理范围保留。缺工具时单独按模型路线暂停，手动整理可以重新验证。
- 评估通过但整理写了 0 条 = 正常成功（`lastSleepAt` 前移），不会每小时重来。整理日志额外记录 `scanned/fresh/index +N`（`scanned` 现在是**这一窗**的事件数，`fresh` 是游标后的总增量）和 `remaining`（还余多少事件），`check` 日志记录 `score/reason/parts/空闲分钟/会话事件数/待整理事件数`。
- 会话被删：host 对 `readSession` 报 `session "…" not found`，这是**不变量**而不是瞬时故障。`runSleepPass` 一旦看到就把 binding 标 `sessionGone: true` 并清掉重试计数，此后直接跳过（以前会按 2 的幂退避、封顶 1 小时，永远重试）；同名会话后来真的收到新消息时（`lib/inbound.js`）会清掉这个标记。**"读不出来"不是"被删了"**：转录读失败（例如 `ENOENT`）由快照层显式标成可重试（`lib/consolidation-snapshot.js` 的 `failed()` → `retryable: true`），`runSleepPass` 只按退避重试、不打 `sessionGone`——`isGoneSessionError` 只认宿主那句 `session "…" not found` / `no such session`。
- 手动「整理这场对话」（RPC `generatePrivate`）带 `force: true`，跳过上面两道评估与抑制：用户已经决定了。若游标已经到末尾，手动整理只重查最后 ≤300 个事件，不再重放整段历史。
- **必写候选跨窗顺延。** 每窗本地抽 salience ≥3 的轮次（最多 8 条）作为必写清单；本窗没写进库的候选记入账本 `carry`，下一窗优先带 4 条、其余名额留给新候选。核验是纯本地保守证据比对，不额外调模型：日期从文本重合证据中剔除；至少 2 个有效 token，重合数须达 min(3, 候选 token 数) 且覆盖率 ≥55%，候选里的汉字 / Latin 词必须在同一条新增或更新记忆中出现，数值集合须包含候选值，共享 token 的子句否定极性须一致。日期相同、少量重词、不同动作或数值、相反极性不再单独算覆盖；不足以证明时保留在 carry。它仍是词法近似，不能证明任意改写的语义等价，因此可能保守保留已写入的改写候选；最后一窗也会在同一份任务书里看到顺延候选，不需要为补写再开一次整窗 fork。
- **任务书按域分叉（1.4.1）**：`buildWorkerBrief({ domain })` 以前是 RP 口径——价值排序把工程结论排进「其他明确事实」并受「普通事实最多 3 条」限制，`content` 要求 50–150 字「人物、地点、原话」，与编码整理稿自己的 150–350 字结构要求直接冲突。现在 `coding` 用工程排序（根因与修复理由 = 接口/不变量变化 = 环境与版本约束 = 被否决方案 > 验证结论与测试范围 > 需求/验收变化 > 偏好 > 其余），`content` 150–350 字按「结论 / 作用范围与定位（路径 + 符号）/ 条件与原因 / 验证状态」排、标题写结论；编码整理稿的「最多 3 条、宁可少写」也改为「每窗最多 8 条、前两类必须写」。rp/general/mixed 保持原口径。

---

### 8.10 人格预设（agent preset）会话：注入要另挂，工具面按预设清单

预设会话的「模型可见插件集」不是 host composition，而是它自己那份 `cordis.yml`——整棵子树是独立 scope，`agent/pre-step` 只向自己的祖先冒泡，到不了部署级实例的监听器。所以预设会话最初的表现是「连 binding 都没有」，不是「写了没读到」。

插件侧的处理（`lib/preset-scope.js`）：每 10 秒枚举 `ctx.get('agents').list()`，沿 `agent.ctx.fiber` 往上找本插件的 fiber——找不到（= 不在自己这棵树里）才在该 agent 自己的 ctx（`lib/preset-scope.js:71` 取 `raw?.ctx || agent?.ctx || agents.get(sessionId)?.ctx`）上补挂 `registerInjection(actx, { guide: false, guideMessage: true })`（`lib/preset-scope.js:79`）。**首参必须是这个 agent 自己的 ctx**，不是部署级实例的 ctx，否则绑定与注入会挂错会话。`guide: false` 只表示**不注册 system prompt 的 guide 段**（预设未列本插件时没有 `memu_*` 工具；即便列了，`persona` 的 `complete: true` 也会丢弃该段），规则改由 `guideMessage: true` 用一次性消息投放，正文自带「工具列表里没有 `memu_*` 就忽略本段」。同树的正常会话跳过，避免注入两遍；agent 消失就卸载。

**提示词怎么办**：所有会话现在都走同一条消息路径，预设的 `complete: true` 不再造成投放差异；`ensureUnifiedGuide` 在回合首步追加 `<memory-guide rules="…">`，文末提示「工具列表里没有 `memu_*` 就忽略本段」。切域、改稿、默认稿升级和压缩丢失由 `rulesKey`/`guideLost` 处理；旧会话只有 `guideMessageAt` 时补投一次。

**预设集成边界**：注入监听、guide 投放与最终工具面分别验证。监听挂到当前 agent context 后可投放记忆；guide 仅在首步、规则变化或压缩丢失时按条件投放。最终 `memu_*` 工具由预设声明与宿主 scope 共同决定，不能从注入成功推断工具可用。工具不可用时，可在具备工具面的会话中写入；插件只在自己的公开扩展点适配。

### 8.11 全局整理的间接输入边界

`startGlobalCuration` 不直接读私有 index：curator 输入里的 `existing_global_index` 来自 `compactGlobalIndex()`，只含全局条目（`archived` 被滤掉、`pending_review` 保留，正文截 600 字符）。但同一份输入还包含每个会话经 `condenseEvents`（`lib/curator.js:27`）压缩后的转录，这条是**内容级**通路，不按 `visibility` 过滤：

- 保留：`source.kind === 'user'` 的用户原话、助手正文、工具调用参数（截 300 字符）、工具结果正文（截 400 字符）。`memu_private_recall` 的 secret 条目正是从工具结果进入转录的，助手也可能在正文里转述它。
- 丢弃：所有插件消息（`source.kind` 不是 `user`），包括自动锚点与自动召回注入。原因是来源类型，**不是因为条目带 `secret`**；即便构造一条带 secret 的自动注入消息，它也止步于转录之前（`secret` 本身并不会自动注入，这不是一条生产通路）。
- 唯一的字符串过滤是 `redactSecrets`（`lib/paths.js`）：只遮 `sk-…`、`Bearer …`、`api_key=…`、URL 内嵌凭据这类**凭据形状**，不识别普通私密叙述，也不看 `visibility`；提交层同样只过这一道，不校验内容来源。

**整理输入边界**：`secret` 控制自动浮现资格，不等同于模型输入隔离。进入 curator prompt 的内容可被模型处理，因此整理输入的来源范围与输出审核须分别检查；不得仅凭披露标签推断全局输出已隔离。

探针：`tests/curator-probe.test.mjs` 用六通道各自唯一的合成标记，逐层断言压缩转录 → 真实 curator prompt → 模拟输出 → 提交后的全局 index；只写 `os.tmpdir()` + `DSH_MEMU_HOME`，不读取真实私有库。

### 8.12 向量来源与受管召回（MemU 路径）

默认 `memoryBackend="agent"` 的有效路由是 `lexical`，不调用 embedding。启用向量库（`memoryBackend="api"`）后，`vectorSource="local"` 对应 `managed-local`，`vectorSource="api"` 对应 `remote-api`；API 来源也可配置 localhost 端点。两者复用 MemU 存储与检索，不维护平行向量数据库。`memoryMode`（`local` / `cloud`）仅保留 MemU 存储兼容语义，不是 embedding 开关，也不覆盖来源选择。旧 `hybridRecall` / `hybridRecallMode` 生产开关已移除。

总结生成与向量路由解耦：常规私有整理通过 Agent fork；显式远程总结动作调用配置的聊天端点，其产物同样经 `privateRemember` 提交。启用向量不自动启用远程总结；聊天/总结模型不参与召回重排，也不作为向量失败回退。

私有单库词法召回和受管召回的词法分支，均在构建 BM25 语料前应用会话可见性、说话人及披露资格；不可见条目不参与 DF/avgdl 或高频剪枝，避免通过统计量挤掉可见命中。自动 secret/never_say/未明确询问的 only_if_asked 被排除，显式查询保留原读取资格，精确 id 直达不改变。

受管召回只在候选阶段把词法结果与 MemU semantic retrieve 结果按 RRF（k=60）融合：先按 `isMemoryEligible`、`visibleToSession`、自动召回的 `secret` 排除及 context/scope 过滤，再按 canonical id 去重与候选上限处理。显式与自动召回共用候选融合；`touchAccessMany` 仍只对显式召回执行。精确记忆 id 走直达路径，切库期间中止以避免混合两个库。

服务不可用时仅回退词法并保留可见错误信号；不暗切远端、不调用 LLM。真实 embedding 质量、延迟和跨模型收益仍需单独评测。

**语义召回缓存（1.2.7）**：`managedRecall` 的成功语义召回段被 `lib/recall-cache.js` 的进程内 LRU 缓存（max=256、TTL 120s）包住，命中直接复用融合结果，词面 localRecall 仍每轮计算。只缓存成功路径：`byId` 直达、local-fallback、带 `errors` 的降级结果一律不缓存（fail-open 信号不能被缓存吞掉）。缓存键含 `memoryRevision()`（state.js 的每次索引/状态落盘自增，自动覆盖 remember/update/整理提交/graph/迁移全部写路径）+ 向量代数 token + query/topK/libraryId/domain/sessionId/context/automatic，写记忆后下一轮键即变化、无 stale；跨进程写入靠 TTL 兜底（revision 是进程内的）。缓存自身故障按未命中处理并 `warn` 留痕（`stats()` 暴露 hits/misses/errors）。显式召回（`memu_private_recall`）命中率为 ~0 是正确行为：其 `touchAccess` 写会推进 revision 使键失效，accessCount 参与 decay 加成不能被缓存短路。

模型下载、运行时加载及切换应在目标宿主环境完成端到端验证。candidate / `pending` artifact 不能作为可用制品，须通过制品校验与迁移门槛后才能激活。

回归与管线测试：`tests/hybrid-recall.test.mjs` 仅保留 RRF、去重、稳定排序、资格过滤与候选上限等通用融合 helper 覆盖；managed vector 行为由 `tests/managed-memory.test.mjs` 覆盖。

### 8.13 标题卡、词典生命周期与私有自动关联（1.2.2）

**会话短编号。** 注入和会话工具按首次引用顺序分配 `[M1]`、`[M2]` 等编号。同一会话首轮得到 `M1` 到 `M10`，下一轮再见 `M2` 仍用原号，新增的第一条用 `M11`。不按轮或日期重排。工具的 `query` 或 `id` 可传 `M2`、`[M2]` 或原完整 ID。旧数据无需改写，索引、去重、回滚、整理目录和无会话接口继续使用真实 ID。

`lib/short-refs.js` 只给结构化引用分配编号，正文里的相似字符串原样保留。`state.js` 在文件锁内批量保存 `shortMemoryRefs`，按私有/全局、记忆库与真实 ID 区分条目。压缩、重启保留映射，作用域变更或解绑使旧号失效。`shortMemoryHighWater` 按会话 ID 哈希保留最大已用编号，新作用域继续递增。无法保存新编号时显示完整 ID。工具解析后复查范围和可见性，目标消失时拒绝请求，避免误改前缀相似的条目。跨库和全局引用只读。

**标题卡与标题写作。** 锚点/召回的可见单位从正文改为标题卡，标题因此成为索引而不是装饰：提示词要求 8–40 字、含具体人名/物名/事件/结论关键词，禁止「一些事」「那段对话」「关于 XX 的事」；合并/吸收稿的标题要覆盖全部来源关键词。Lexicon 的注入行仍保留「term + ≤80 字短义」（不是裸词），因为词典的唯一价值是解释；UI 卡片也是 term 标题 + meaning 正文。

**词典生命周期。** 公开状态只有 `active` / `archived`：用户新建、模型 `memu_lexicon_propose`、curator 带证据抽取都直接 active；`archiveLexiconTerm` / `restoreLexiconTerm` 负责可逆退场，删除只属于管理面。`rejected` 只作为 legacy 墓碑/指纹留在数据里，UI、注入、检索与计数都看不到；`pending` 只作为旧版本迁移输入：新提案 → active（敏感 → archived），revision 草稿 → archived。敏感 trigger 的新建/修改只能由用户完成，模型/curator 得到 typed 拒绝；非用户修改普通 active 词条的敏感字段也直接拒绝，不再生成 pending revision。RPC 的 `lexiconReview` 已删除（方法数见 `docs/contributing.md` 的 rpc-method-count 标记）。**哪些词条进得来**是另一层：全局词典 + 同域跨库，见 §8.16。**编辑交互**（2026-11-15）：点卡片「编辑词条」在右侧栏展开抽屉（与记忆详情卡同款 `.dshm-drawer`，不透明背景），释义/例句给足纵向空间，取代旧的卡片内向下展开；聚合视图（§8.16「全部词典」）里编辑仍按词条所属库路由。

**私有自动关联（v3 确定性版）。** 写边只有一条路径：`lib/auto-link/` 的纯函数判定。`settings.autoLinkMode` 三档：`suggest`（默认）只生成候选、**自动整理不写边**，但你显式确认实体仍会补挂（§14 S4 的迁移流程）；`deterministic` 自动整理也写由证据推出的确定性边；`off` 全关——连确认/新建/改名/合并触发的提及维护也不写。判定表只有两类：① `entity-mention`——记忆标题/正文按 NFKC+大小写/标点归一化后命中一个 **confirmed** 实体的名字/别名（CJK 子串 ≥2 字，Latin 词边界，`atlas` 不命中 `atlasextra`），产出 `memory→entity` 边；② 字段证据——`conflicts_with` / `supersedes` / 同 `fact_key`+同上下文签名的相邻版本，产出 memory↔memory 的 `conflict` / `supersede` / `fact-key` 边。两类边固定 `confidence: 1.0`、`schemaVersion: 2`，带 `evidence.rule`（枚举 `entity-mention` / `conflict` / `supersede` / `fact-key` / `worker-quote`）。词面相似度、共享 token、向量与所有统计量**永不建边**；它们只参与 `anchor-candidates.json` 的候选排序。

**实体生命周期。** `provisional`（默认）不产生任何边，`confirmed` 才允许建立提及边，`archived` 视同不可用。手工创建（UI/RPC）直接 confirmed；worker 经 `memu_private_link` 点名只创建 provisional 实体与一条非 auto 边；新实体名必须在来源记忆的标题或正文中以完整引号、名字引导加右边界、或两侧分隔的表面出现，不能由词语子串、代词或 link note 推出。已有实体/别名按 NFKC 与大小写复用；名称、来源可见性、边类型、理由、置信度与数量限制先校验，再创建新实体（`allowWorkerAssertion` 是 v3 预留开关，本版不读取）。确认/改名/合并/删除都会级联：确认立即跑一次增量提及（不等下次整理）；rename 重算该实体的提及边；merge 把来源实体的 `evidence.entityId` 改指主节点并继承 confirmed；delete（force）回收 auto 边并把 `(from,to,kind,rule)` 写进 `index/<lib>.link-suppression.json`。带 `conflicts_with` / `supersedes` / 同 `fact_key` 配对的写入，以及复核接受（replace 会把旧条目改成 superseded）也会立即重算受影响条目的字段证据边，不等下一次整理。用户在关系图删除 auto 边同样写抑制键，后续重算不会复活。

**候选队列与迁移。** `anchor-candidates.json` 是派生物：CJK 2–4gram / Latin token 的 df/titleDf/边界/凝聚/PMI/LLR 只用于排序；Tier 1 是有完整表面证据（引号/名字引导/标识符/用户维护词典）的候选，完整引号或名字引导不再给内部的短 n-gram 背书；Tier 2 仅统计特征；已知完整引号/名字表面的子片段，若无独立完整证据则不提名。候选提取器版本与完整策略参与内存、磁盘派生缓存校验，更新后重算旧快照。候选仍不创建实体，历史实体也不因当前过滤被自动删除或合并。没有 status 的旧实体按实体状态迁移规则分级：只有 `origin ∈ {user,agent,worker}` 或被非 auto 边引用才保留 confirmed，其余落 provisional。`scripts/rebuild-auto-links.mjs`（默认 dry-run，`--apply` 先整库备份）删除全部 `source:'auto'` 旧边、落实体状态，并为已确认实体重建确定性边；确认与 dry-run 幂等后再把 `autoLinkMode` 切到 `deterministic`。

**召回治理与失败隔离。** `recallRelations` 的 top-2 扩展显式排除 `evidence.rule === 'entity-mention'`——提及是事实索引不是关系，`confidence=1.0` 不能挤掉手动边与字段证据；字段证据边照常参与。判定层纯函数、无 IO/时钟/随机；写库失败只 warn，绝不让已经成功的整理失败；`links[]` 仍只是元数据，不改正文、不写向量、不删记忆。普通整理使用 remember、update、link、link_suggest，独立批量入口按可见性提供（§8.18）。不确定的链接候选由整理回合逐条裁决。记忆目录与本地召回由插件在任务包开头注入，写入能力仍只按 remember/update 判定。

### 8.14 日期联动、到点唤醒与实体合并（1.2.3）

**名称确认与合并分开处理（2026-12-11）。** 合并候选为零不代表没有 provisional 实体；`runAnchorReviewPass` 独立扫描名称确认队列。`autoReviewAnchors` 默认开启，受 `sleepConsolidation` 与 `autoLinkMode=off` 控制，每轮一个库、最多一组（`reviewBatchSize`，默认八项，不设上限），用独立只读模型复核。

**未作答的新会话默认关闭记忆（2026-12-19）。** `newSessionDefault` 默认 `off`（可选 `off|auto|global|both`），`ensureSession` 首次绑定就按它写两层开关，所以三种路径都被覆盖：弹窗未作答、弹窗根本没出现（宿主没触发或检查失败）、没有当前对话的面板。询问弹窗的默认卡同样是「关闭」，一发出就先把两层压到 false；作答后 `confirm` 才写回所选层。壳端不再替用户预设「全开」：手机端 web 面板被原生界面替换、弹窗看不见时，未作答的新对话不会因为文件夹策略的默认值而全开。库本身仍按文件夹策略挂载（`libraryId` 有值），只是不注入、不召回；侧栏开关或弹窗确认是唯一打开方式。已有会话保留用户自己的选择；想恢复旧行为把 `newSessionDefault` 改成 `auto/global/both` 即可。

**复核节奏与模型（2026-12-19）。** 名称复核与承诺/未结案复查共用一组设置，不再跟着五分钟清扫节拍发起调用：待复核条目攒够 `reviewBatchSize` 条、或距上次复核已过 `reviewIntervalHours`（默认 12）小时，才发起一次只读复核，整批共用一条子会话与一份 `sourceTranscript`，逐条仍按 `assignedId` 独立验收证据。两项都只要求 ≥1，不设上限。`reviewModel` 留空 = 跟随主宿主（父会话当前的 provider/model），非空为 `<provider>/<model>`，直接指名宿主已激活的 route，优先于整理 fork 的模型模式；解析失败按主宿主口径回退。同一 route 连续在起会话/派发这一步因连不上、鉴权或限流失败时，该 route 会自暂停一段时间（活动日志只记一次），暂停期间按复核间隔延后而不是逐条重试，避免把同一笔失败账单重复支付。确认须有两条不同可见记忆的逐字引文、完整名称、正确 kind、≥0.9 置信度；随后插件代为显式 `confirmEntities(by=worker)` 并补挂提及，`suggest` 模式也允许这类已核验确认。候选统计仍不直接建边。`allowWorkerAssertion` 继续保留不用；名称复核使用独立设置。

模型只给出 confirm/dismiss/hold；普通词、碎片与证据不足项的结果保存在独立 `anchor-reviews.json`，不删除实体、记忆或关系。复核键区分作用域，证据签名包含可见正文、标题与实体名称/类型/别名/状态，访问/注入计数不构成新证据；证据改变后在下一个复核间隔到点时重开，不会因为内容微调立刻再花一次模型调用。模型调用前后检查父会话作用域，确认在实体锁内再查证据，过时结果不得落库；模型等待期间新出现的人工取消、暂缓或草稿优先。每项最多给四段记忆、每段 1400 字；未包含的记忆仍进入签名，结果不因截断被称作完整身份事实。失败持久退避，旧会话不可读时同库其它会话可接手。独立「待审管理」的处理记录保留人工确认与恢复入口。

**人工待审管理。** 页面入口位于关系图谱「管理」右侧，名称确认、未建实体提名、合并候选与已处理记录分开。提名的 `edit` 只持久保存名称/类型/别名草稿，不创建实体、不确认，自动复核跳过人工草稿；确认时才按修改后的内容创建实体。已有 provisional 实体可修正类型，人物改为其它类型会将已有 person 链接修正为 relation，保留记忆正文；已确认/归档实体禁止直接改变类型。批量操作按所选库逐项执行并报告部分失败；批量合并一次将所选已有实体并入明确选择的主节点，同库同类型的既有守卫继续生效。取消只保存 dismiss，不删除节点或记忆，可在处理记录恢复；真正实体合并仍按既有规则改指引用，不能从取消记录撤销合并。

**过期回顾。** 草稿到 `expiresAt` 即退出普通召回、精确读取与锚点。`expiredShortTermRecallDays` 默认 3 天，可设 0–30，0 关闭。窗口从 `expiresAt` 起算，延迟清扫不会延长窗口。普通召回与 inbound 只用本批真实用户消息判断话题，工具输出不触发。通过当前库、域、角色、披露和有效期校验后，预算允许时最多显示一条 `expired="true"` 标题卡，提示先核实。未完事项、承诺、冲突和已边缘化的条目不参加回顾。过期正文保持不可召回。

**未结案保护。** `commitment.status=open` 的短期草稿过期后跳过自动归档。提醒只保留约定动作、截止时间等必要字段，沿用原来的权限与可见范围，旧版已过期条目缺 `expiresAt` 时可按 `expiredAt` 识别。结案后按原过期时间检查保留期。普通 `open_loop` 不会获得这项保护。

**清扫与保留期。** 短期 TTL 默认 72 小时；过期后归档保留期 `expiredDraftRetentionDays` 默认 30 天，设置可改为 1–36500 天。每五分钟清扫、启动补扫，宿主关闭时不执行；每天一次「生命周期检查」活动包含过期/归档/跳过计数，零变更也留痕，持久状态位于 `cycle.lastLifecycleCheck`。不是零点任务。长期衰减按基础 14 天半衰计算排序，永久层按 365 天半衰；两者不会仅凭年龄自动归档。

`[open loop]` 各域统一使用「未收尾的事项」的中性开场，不再使用「有件事你一直没放下；合适的时候可以自己提一句」这类 RP 提醒词；待办、提醒节奏与完成证据要求不变。

**候选裁决。** 整理 worker 优先结合当前任务中可见的记忆与关系证据处理候选：只有证据足以确认是同一实体时才合并；只有证据足以确认是不同实体时才排除。名称相似本身不足以合并，兄妹等亲属关系本身也不足以证明同一身份。RP 记忆允许一般细节有误，但若合并可能造成严重的人物/物件身份错配，或现有可见证据不足以裁决，必须 `hold`，留给用户复核。空闲周期还自动补处理未裁决候选，复用既有 `fork` / `worker` 整理执行器，并强制继承所属会话的模型与思考配置，不受普通整理另设的模型覆盖；不按单条候选创建会话，也不向用户对话追加待发任务。候选扫描与记忆/关系证据必须服从当前库和会话可见范围，不能以不可见内容作判断依据。

实体复核沿用会话可见范围。`reviewModel` 非空时用它指名的 route；留空时按整理 fork 的 `host`/`custom` 选择后台模型，只有 `inherit` 或自定义路线注册失败回退时才读取父会话路线。暂停判断按实际路线计算，切换模型后重新核对。

自动补处理服从 `sleepConsolidation`，跳过运行中、近期活跃、已归档、关闭私有记忆或租约繁忙的会话；每轮最多扫描20个会话、启动2个任务，每任务最多4对。实体任务共享会话互斥租约，但使用独立任务类型，不推进正常整理的日志游标、不覆盖其待办与失败账本。派发前在子会话检查候选与裁决工具，兼容只提供 `get(name, agent)` 的注册表。结束后逐对核对磁盘裁决，合并须有对应 `reviewToken` 的回执，候选改名或不可见不算成功。同一库按候选证据指纹共享重试记录，失败间隔从 2 分钟递增到最多 60 分钟。同一候选连续三次因缺少工具或没有保存裁决而停滞时，暂停该候选的自动补处理，仍允许人工处理。证据变化后可重新尝试，暂停本身不会生成 `hold`。`hold` 在 `mergeHolds` 中保存实体身份及可见语义证据签名；召回计数、访问时间变化不会重复唤起模型，正文、关系证据或实体身份变化才重开。会话看不到原证据时不泄露对应人工保留理由。

**人工复核入口。** `hold` 候选进入 MemU WebUI 的记忆页待处理区，并由 DSH 侧边栏显眼提醒；候选裁决队列不放在诊断页。人工确认不是同一实体时，`setEntityMergeRejection({libraryId,sourceId,targetId,reviewToken,rejected:true,confirmed:true})` 在实体文件锁内记录本库裁决；`rejected:false` 恢复候选。人工合并或排除均需二次确认，并透传读取该候选时取得的 `reviewToken`。写锁内核对库、实体 ID、类型和规范名；候选已变化则以 `ENTITY_MERGE_CANDIDATE_CHANGED` 拒绝旧确认并刷新，不替用户裁决尚未看过的新名称。名称/类型变化或实体被删后旧排除失效，不会永久掩盖新情况。有效裁决最多1000对，达到上限明确拒绝新增，不自动淘汰用户裁决。数据在现有 `index/<lib>.entities.json` 的 `mergeRejections` 字段中；整库备份保留，便携记忆包不带本库裁决偏好。

**候选扫描预算。** `suggestEntityMerges({libraryId,cursor?})` 每次最多比较4096对；大库发现20对尚未排除候选即返回后续游标，避免“只回20条但先阻塞数十秒全扫”。`items` 为本批候选，`discoveredTotal` 为本批发现数；`scanStart/scannedPairs/batchComparisons/pairSpace` 说明比较进度，`scanComplete/nextCursor` 表示是否到末尾。只有从头一次完成时 `totalExact=true` 且 `total` 为全库精确数；其余批次 `total=null`，即使0条也不能当作全库无候选。批次内按原规则排序，不宣称分页是全局排序的第21–40名。小库完整扫描保留原排序及top20口径；大库游标不跳过未输出候选。库、规范名/类型/ID或有效排除变化会使旧游标以 `ENTITY_MERGE_SCAN_STALE` 失效，写后从头检查。`rejectedTotal` 始终是有效本库排除对数，`rejectedItems` 最多20对。读取、JSON解析和规范化仍为O(N)，完整遍历最坏仍O(N²)，没有把分批谎称成完整分析常数化。

**自动修复的证明预算。** `entity-repair` 不能把一部分正文或候选当成全库证据。单库超过256个实体、候选扫描未完整、正文超过3000条，或名称重建超过8个组员/4096步时，返回 `partial/deferred` 和明确原因。任一库未完整规划，整轮启动或手动修复都不备份、不合并、不写 `entityRepairVersion` 完成标记，诊断保留 `ENTITY_REPAIR_DEFERRED`，交由图管理分批核对。`scanned` 是已进入规划的实体行数，不是证明完成进度。CLI 同样遵守此门禁，不完整退出码为2，不能把空 groups 显示成库已干净。

**约定提醒。** 带明确 `due_at` 的未结案承诺单独进入 `[commitment]` 卡，每回合最多 3 条，避免被普通未完事项重复提醒。明天或今天到期按日提醒，首次逾期可立即提醒，截止前的记录不延后首次逾期提醒。后续按 `overdueCommitmentRemindDays`（默认 3 天，范围 1–365 天）复提，逾期第 15 天起至少间隔 7 天，第 31 天起至少间隔 14 天。只在宿主接纳后更新 `openLoopRemindedAt`，已有时间戳继续有效。逾期本身不能证明是否兑现。

**未完事项与纪念日联动。** `[open loop]` 的常规腿不变：无日期的 `openLoop` 条目要静置满 `OPEN_LOOP_DAYS`（3 天）才提，且**提过一次就永久静默**（走 `injectedIds`）。新增的是过期日期腿：`salientDate` 是已过去的 `YYYY-MM-DD`、条目仍 `openLoop` 且 active 时，**不看 3 天门槛**直接进入候选，文案带上 `date=… 已经过了`，让模型能说清晚了多久而不是编时间。这条腿不受「提过即静默」约束，只受自己的提醒节奏约束：binding 记 `openLoopRemindedAt`（`entryId → ISO 时间戳`，判定时才换算成本地日历日比较），同一条每隔 `openLoopRemindDays`（默认 7，`[1,365]`）复提一次，同日不二提；90 天没再命中的记录会被清掉。每回合仍最多 1 条，优先级是「过期日期 → 常规」。同回合里纪念日块（`<memory-anniversary>` / `<memory-due>`）已经点过名的条目，作为 `excludeIds` 从两条腿都剔掉——且**只有 anniversary 文本真的进入消息才剔**，预算装不下时不该把未了之事一起沉默。到期当天的措辞升级（「今天就是日子」）在 `<memory-due>` 里完成，不新开块。结案须有明确用户源证据；独立维护流程按证据和版本校验应用结果，不能仅凭日期或助手转述关闭。

**纪念日到点唤醒（实验功能，默认关闭）。** 新任务沿用纪念日的领域、项目、会话和披露条件。排程没有用户追问，`only_if_asked`、`never_say` 和 `secret` 均不参与。

`settings.salientWake === 'schedule'` 时，`runSalientWakePass` 按投递时区扫描今天和明天的日期记忆。每个绑定会话每天最多一条一次性任务，标题为 `memu:due:<sessionId>:<YYYY-MM-DD>`，目标为 `{ kind: 'session', sessionId }`。`salientWakeTimeZone` 留空跟随系统，否则使用指定的 IANA 时区；日历日和投递时刻是否已过都按同一时区计算。`salientWakeHour` 的设置与活动日志保留 `HH:mm`（默认 `09:00`），只在提交给宿主时补秒为 `HH:mm:ss`。

优先用 `schedule.catalog()` 对账，缺少该方法时完整分页读取 `schedule.list`。同名 `active` 任务保留创建时的标题和提示，`paused` 不动；扫描到匹配的 `ended` 任务时清理。已到或已过投递时刻的当天不补排。关闭功能只停止排新任务，已排任务可在宿主中暂停或删除。若仍启用且满足条件，手动删除的任务可能在下一次扫描重建。

宿主须保持运行。投递由 `agent.followup` 开启一轮对话，当本批只有 `source.kind === 'schedule'` 等宿主通知、没有真实人类输入或待投的合法入站批次时，不新增锚点、召回、纪念日或规则消息，也不消耗下一条用户消息的首投机会。提示自带日期、标题、`memu_private_recall` 指引和避免重复的说明，不复制记忆正文。宿主按至少一次语义投递，可能重复。缺少服务或目标不接收投递时只跳过相应提醒；排程故障记入 `kind: 'wake'` 活动日志，不中断其他周期任务。

**实体主节点合并（工单 F）。** 同一记忆库里写法不同的实体（例如 `林眠` / `林眠儿`）可以合并到主节点。`suggestEntityMerges({libraryId})` 是纯读：同 `kind` 且「归一化后短方（≥2 字）被包含」或「短方 ≥3 字且编辑距离 ≤2」时给出 `{sourceId(短), targetId(长), reason}`，稳定排序、上限20；这些只是供整理 worker 和用户复核的候选，不代表实体同一。裁决遵循上面的证据规则。`mergeEntities({libraryId,targetId,sourceIds})` 在实体文件锁内一次完成：别名取并集（含来源实体的名字）并 cap 30（超出部分在返回值 `droppedAliases` 里报告，不静默丢）；私有索引里所有 `links[].to === sourceId` 改指 target，同 `(to, kind)` 冲突按既有替换规则去重；关系快照按端点对重键，与主节点侧冲突时**保留主节点侧**并计入 `relationships.conflicts`；来源实体删除后再 `pruneOrphanEntities` 兜底（主节点受保护）。合并**不删除任何记忆**，只改指向；活动日志记 `kind:'write' op:'entity-merge'`，失败留 warn。kind 不同的合并请求直接拒绝。WebUI 记忆页呈现 `hold` 队列，DSH 侧边栏提醒用户处理，图谱管理保留候选核对及人工操作；诊断页只报告故障，不承担候选裁决。人工合并、排除使用二次确认并给出操作回执。跨库、全局↔私有归并不做。

### 8.15 域隔离（默认）与跨库召回（关闭域隔离时的备选）

**新会话选择不追溯历史**：客户端首次非空会话列表建立历史基线；初始已有内容的会话，不因缺少 `domainSource`、自动绑定或记忆开关状态而重新询问，也不静默应用新会话默认值。本次观察到的空白会话保留待答资格，首条消息不会取消它；基线后新增的会话即使已被其他插件写入消息也能询问。无法证明为新会话时保持原配置，仍可由用户在侧边栏手动设置。

**1.4.6 起隔离单位是「域」，不是库（文件夹）。** `settings.domainIsolation` 默认开启，判据只有一处：`lib/memory.js` 的 `domainEntryVisible` / `projectEntryVisible`（`entryInDomainScope` 是两者的合体）。召回、精确原文读取、`privateList`、记忆墙、锚点及冲突扩展、压缩回放、日期/承诺提醒、cue 和整理 worker 的目录/预召回/短期简报均受同一道域闸约束；`context` 继续独立收窄，先过滤再占候选额度。带过滤结果的召回、列表和词典缓存随隔离开关变化失效；SQLite FTS 预筛与源端 BM25 使用同一资格过滤，不能因缓存或预筛放宽边界。下面这些口径同时成立：

- **同域共享**：同域的记忆跨会话、跨文件夹共享。候选源恒为「当前库 + 同域库」（`memorySourcesFor`），不再要求先打开 `crossLibraryRecall`；没有可见条目的外部库不并进来（`sourceContributes`），所以常见的单库会话仍走单库路径、`recallRoute` 不变。
- **不同域不召回**：当前绑定库不再享受「主源不按域过滤」的豁免——同一个文件夹里 coding 与 rp 互相读不到。
- **mixed 单向宽**：`mixed` 会话看得见 `rp` / `coding` / `mixed`；反过来不行。这条只在域隔离开启时成立。
- **无域存量不动**：`entry.domain` 缺失、或等于 `universal` / `personal` / `general` 的条目对所有域可见；升级不重标、不删除。代价是升级前写的无域条目会出现在所有域里——这是「不动存量」的已知副作用。
- **`general` 不是硬边界**：`domainOf()` 在没设域时回退 `general`，没声明域的老会话把它当「未声明」处理，既不再按域过滤自己的库，也不会因为同域去并别人的库（否则升级当天每个未配置会话都会整片串库）。
- **coding 按项目收窄**：编码域（以及 mixed 读 coding 条目时）除了域还要过项目——带 `project:<名字>` 标签的按 cwd 匹配，没标签的条目算「它所在库的项目」，只有同一个文件夹的编码会话读得到。POSIX 路径保留大小写区别（`/srv/Project` 与 `/srv/project` 是不同项目），Windows 盘符与 UNC 路径忽略大小写。rp / general 不做这一步，所以它们的记忆才真跨文件夹。
- **提示**：侧栏域选择器下方给出当前口径、同域可读库与「本库 N 条无域旧记忆对所有域可见」（`describeDomainScope`）。

关闭 `domainIsolation` 后回到 1.4.5 的「一个文件夹 = 一个库」口径，跨文件夹读取由下面的开关决定。**以下为关闭域隔离时的跨库召回口径。**

`settings.crossLibraryRecall` 打开后，`privateRecall` 会把**同领域**的其它私有库候选合并进本次召回；自动召回（`buildRecall`）、`memu_private_recall`、`memu_private_list` 与侧栏私有列表走同一套作用域，因此一次开关同时覆盖它们。**词典走同一条作用域**（锚点摘要、本回合匹配、`memu_lexicon_search`）——见 §8.16。显式传 `libraryId` 的库浏览器（`browseLibrary` / 记忆浏览）仍只显示该库，否则“我正在看哪个库”就没有答案。

- **候选库资格**：该库至少有一个非整理 fork 的会话绑定，且绑定的 `domainOf()` 等于当前会话领域；文件夹策略 `useLibrary === false` 的库排除；归档库排除。当前绑定库**始终参与**，且它的条目不按 domain 过滤（保持旧行为）。
- **条目过滤**：其它库的条目若带 `domain` 必须等于当前领域；旧条目没有 `domain` 字段时，按「该库的绑定会话领域已匹配」放行。新写入的私有条目会带 `domain`（`privateRememberImpl` 从当前 binding 取）。
- **跨库合并与资格门**：候选身份是复合 `[libraryId, id]`——两库同 id 是两条事实，不再按裸 id 折叠，也不做「主库同 ID 替换外库」；精确 id 召回保留每个库自己的文档，本库优先只决定顺序。**资格先于语料**：不可见/never_say/自动 secret/说话人对不上的条目在进入 BM25 语料前就被挡掉，不能通过 IDF/avgdl 影响可见条目的分数。词法腿把全部合格候选放进**统一授权语料**一次评分（复合文档 id，IDF/avgdl 跨库可比），评分规则与单库 BM25 分支一致（日期加成、主题证据分离、date-only 末位）；空查询走 recency 页。向量腿在原始相似度齐全且同一向量代际时按分数全局排序（`fusion.crossLibrarySemantic: 'score'`），任一命中缺分或代际不一致则整腿退回显式标记的 `'rank-only'`（各库自己的名次），不伪造跨库 raw score 可比性。RRF（k=60）只用于「词法与向量两种方法对同一候选集合」的融合，不再把各库榜单当同等投票（旧算法各库第一名同分，弱外库首名会挤掉强本库命中）。`retrievalScore` 以未折减融合份额为先验，对主题词法证据 ≥24 且领先第二名 ≥4倍的断层应用一次有底线的折减；纯回复样板不作为主题证据。`fusion.rawRetrievalScore` 保留原分值，后续资格过滤后重算而不重复处罚；`fusion.crossLibraryLexical`/`crossLibrarySemantic` 报告两腿实际模式。`touchAccessMany` 与 `stats` 按命中所在库分组，不再全部记到当前库。内容级去重（包含/Dice）仍照常工作：同 id 不再折叠，但正文互为复述的两条仍可能按既有去重规则折叠并留痕。
- **边界不变**：`visibleToSession` 仍按当前会话的 `memoryContext` 过滤；`secret` 在自动召回里仍被排除，显式召回仍可读；`knownBy` 规则不变。
- **旧顶层边界与派生关系同口径**：只有 `branch_id` / `known_by` 的旧条目通过 `effectiveEntryContext` 补齐有效上下文，自动候选、事实键分组、实体提及和确定性边都不得跨分支或知识边界。编辑正文、改边界或清除边界时，冲突与去重使用**更新后的**上下文，不能让旧顶层字段覆盖新值；`knownBy` 仍不是 `sameFactContext` 的事实身份键。恢复删除暂存同样在写回前按暂存正文做会话准入，而不是查询已不存在的活索引。无会话管理面保持原权限，关闭私有记忆的会话不能经导入、批次撤销或待复核列表绕过开关。
- **只读**：`memu_private_update` / `memu_private_archive` / `memu_private_delete` 仍只解析当前绑定库。跨库命中在短编号旁标「跨库只读」，完整 ID 结果保留 `library=…` 来源。
- **单库不换路**：只有一个候选库时走原路径，结果形状与旧版一致；只有真正存在第二个合格库时才返回 `recallRoute: 'cross-library'` 与 `libraries`。

---

### 8.16 词典作用域：全局词典与同域跨库

词典与记忆是两条链（锚点摘要 / B 通道匹配 / `memu_lexicon_search` 对 `privateRecall`），但「这个会话看得见哪些词条」必须与 §8.15 同一个答案，否则同一个开关下记忆跨文件夹、词典不跨，用户读到的是半套同步。作用域由 `lib/lexicon-scope.js` 一处回答，三份数据、三套过滤：

- **当前绑定库**：主源，也是模型与整理链路**唯一**的写入目标。域隔离开启时同样按域与项目过滤；关闭时不按 domain 过滤（保持旧行为）。
- **全局词典**：`data/lexicon/global.json`，保留存储名 `global`（`lexicon.GLOBAL_LEXICON_ID`；私有库 id 恒为 `lib_<hex>`，撞不上）。与全局记忆同构——每个会话都读得到，**只有用户能写**：全局 curator 见到词典 op 一律拒绝（§8.3），`memu_lexicon_propose` 没有全局路径。开关是 `useGlobal`（文件夹 + 会话两层天花板），与 `crossLibraryRecall` 无关；私有记忆整个关掉时，这一页仍只剩全局词典可读。条目过滤复用 `appliesToDomain`：`universal` / `personal` 恒可见，写了别的领域的词条只在那个领域可见，**没有 domain 的词条按通用处理**（全局词典由用户手写，不戳领域）。
- **同域其它库**：域隔离开启时自动进候选；关闭时才要求 `crossLibraryRecall === true`。复用 `memorySourcesFor` 的库资格（同领域、非整理 fork、文件夹没关私有记忆、未归档），但不以普通记忆索引是否有条目裁剪：只有词典的库也能贡献词条。条目再走 §8.15 的域/项目判据，context 另行收窄。新词条落 `domain`：`memu_lexicon_propose` 恒打当前会话领域；RPC `lexiconAdd` 只在带 `sessionId` 且写私有库时打，写全局词典不打。

**合并与优先级**：源序 = 当前库 → 同域库 → 全局（「私有优先、全局补充」）。同一个规范词面只保留第一份，所以全局词典与私有库撞词时私有解释胜出，注入里一行不重复。B 通道的跨源命中用词典核心的 `rankLexiconHits` 重排——排序尺子仍只有那一把，合并方不自定顺序。只有一个来源时不去重（一本词典内部允许同词面跨 scope 共存），保持旧行为。

**计数落库**：candidate / injection 按词条所属词典分组落账，同 §8.15 的 `touchAccessMany` 分组一个道理——跨库命中不把热度全记到当前库，否则那本库的频率先验永远读不到真实使用。冷却按会话记，与来源无关。

**只读边界**：`lexiconUpdate` / `Delete` / `Archive` / `Restore` 与 `memu_lexicon_propose` 只作用于显式选中的那一本；`memu_lexicon_search` 给外来命中标 `home=…（跨库只读；写入仍落在当前库）`，全局命中标 `home=全局词典`。词典页是**浏览面**：选一本看一本（与记忆浏览器、与 `browseLibrary` 一致），合并只发生在注入与模型检索；页顶的口径说明就是为这句差异写的。RPC 层 `lexiconSearch` 不带 `libraryId` 时是会话视角（跨源），带 `libraryId`（含传 `global`）时只看那一本。

**「全部词典」聚合浏览（2026-11-15）**：词典页作用域选择器顶部新增 `all`（`ALL_LEXICON_ID`，与 `global` 一样是保留作用域名、不是存储），选中后 `lexiconList` 合并全局词典 + 所有私有库的词条，复用单库同一套筛选/计数/排序/分页（`lexiconFilterPage`），每条带 `libraryId`/`libraryName`，卡片标注来源书。它是**只读聚合**：编辑/归档/删除按词条所属库路由（`bookOf`），新建按钮在聚合视图隐藏（没有唯一写入目标）。授权与记忆墙 `browseWall` 的「全部记忆库」同模型——没有单库目标，带 `sessionId` 一律拒，standalone 走 `libraryId=null` 的 capability 聚合读；宿主拒绝多库枚举（403）时客户端退回第一本私有库（没有就全局词典）并禁用该选项。损坏/被隔离的书跳过并进 `errors`（fail-open 必配可观测信号），不塌掉整个聚合。注入与模型检索不受此浏览视图影响，仍按召回作用域合并。

**坏一本不塌整段**：辅源（同域库、全局词典）读失败只降级成 `errors`，锚点与匹配照常出；主源读失败继续抛，由调用方按 §1-规则 10 记 `logger.warn` + `lastRecallError`。`errors` 非空时才多带这一个字段——没有降级时返回体与单库时代逐字节一致。

守卫：`tests/lexicon-scope.test.mjs`（源序、`useGlobal`/`useLibrary` 天花板、条目级 domain、`appliesToDomain`、词面去重、计数落库、辅源降级、主源抛错、备份同权、只读标注）；`tests/lexicon-ui.test.mjs`（全局 id 前后端同拼法）。

---


---

### 8.17 1.2.8：时间、版本、来源、承诺与召回意图

这一节只描述新增字段与策略，不改原有三层、可见范围与注入纪律。所有字段对旧数据都是**可选**：缺字段按空处理，不强制迁移，写入时补齐。

**时间**：写入时按这一轮的逻辑时间解析相对日期，落在 `event_time` / `observed_at`（ISO）、`absolute_date`（YYYY-MM-DD）、`date_precision`（`day|month|year|unknown`）、`date_source`（`explicit|relative`）。逻辑时间优先 `context.occurredAt`，其次会话 `sceneTime`，最后才是墙上时钟；解析失败不猜，只有确实出现相对时间词时才标 `date_precision=unknown`。原文保留在 `content`，不改写用户原话。`valid_from` / `valid_to` 是可选的有效窗口（`valid_from <= 今天 <= valid_to`），缺字段的旧条目照常召回；旧复核路径写的 `validFrom/validTo` 也会被识别。召回查询里的“明天/下周三/月底”同样先解析成绝对日期再检索，时间题注入按 `absolute_date` 最近优先排序。

**日期精度与无效输入。** 只知道年份或月份时，解析器返回 `year` / `month` 与 `datePrefix`，条目保存对应 `date_precision`，不制造月初或年初的 `absolute_date`；有时间提示但无法解析时保留 `unknown`，并留下 temporal 诊断。无效日期不能滚动成另一有效日期，也不触发提醒。短 `MM-DD` 允许 `02-29`，拒绝 `02-30` / `04-31`；闰日周年只在真实的 2 月 29 日触发，平年不平移，周年 `daysAhead` 仍为 `null`。一次性日期保留实际年份与既有提前一天/当天窗口，`2027-02-29` 等非法输入在距离计算和触发判断中都无效；被动注入与定时唤醒共用这一口径。

**版本与冲突**：每条新记忆都有 `fact_key`（显式传入或由 `owner + 标题` 归一化）与 `version`。显式 `conflicts_with` 或“同一显式 fact_key 的再次写入”会让新旧两条都保持 `active`、互指 `conflicts_with`，召回命中一侧时另一侧成对带回，注入成一张 200 字内的冲突卡（“未确认哪版为准”）。显式 `supersedes` 才是取代：旧条 `status=superseded`、`valid_to` 落日期、正文与标题不删不改。兼容补充仍走 `memu_private_update`，保留原 id，不增加版本。旧的无关系字段的冲突仍按原路径进入 `pending_review`，行为不变。

**来源**：新增 `speaker_id`、`source_kind`（`user_said|assistant_said|told|imagined|inferred|tool`）、`quote_span`（`{seq, turn, textHash}`）、`storyline_id`、`branch_id`、`known_by`。`speaker_id` 显式 > `context.speakerId` > 按 `source_kind` 的 `user/assistant/tool/unknown`；不猜。助手自己的承诺、计划、事实用 `assistant_said`，不能记成用户说的。查询“我说过/你说过/他说的”时按说话人过滤：只排除明确属于别人的条目，缺 speaker 的旧条目保留。注入标题卡会显示非默认的 `speaker=`。

**承诺**：`commitment = {counterparty, action, due_at, status, closed_by, evidence_seq}`，状态为 `open|done|cancelled|expired`，与记忆顶层状态独立。普通 `open_loop` 不派生承诺，也不借用事件日期生成截止日；显式承诺缺少 `due_at` 时保持无截止日期。更新缺失字段保持原值；工具通过 `clear_commitment_due`、`clear_commitment` 明确清空。提醒先过滤冷却项目，再按截止日与公平规则分配额度；只有实际展示并接纳的项目才记账。

**召回意图**：`lib/text-retrieval.js` 的 `detectQueryIntent` / `decomposeQuery` 把查询分成 `date|entity|conflict|commitment|boundary|general`；日期与引号/`@`/已知实体名会被拆成可检索词。各意图的候选上限见 `lib/budget.js` 的 `RECALL_INTENT_TOPK`（general 5、date/entity 8、conflict 6、commitment/boundary 5），调用方显式给的更大 topK 不被压低，封顶 20。命中条目沿 `links` 扩展一跳（最多 2 条，实体题 3 条），只沿显式关系走。`disclosure` 现在是“何时能自动出现”的门：`never_say` 不进任何自动注入面（锚点、自动召回、提醒），`only_if_asked` 只在用户原话触发 `boundary` 追问意图时自动放行；显式 `memu_private_recall` 仍可读两者。设置页的召回测试（`testRetrieval`）是用户手动发起的显式检索，私有和全局查询都不模拟自动注入。

**可观测性**：`getState` 增加 `recallCache` 段（`hits/misses/evictions/errors/staleSkipped/generations/...`）；`staleSkipped` 统计 TTL 过期、代数清理与按 query 失效时被丢弃的缓存条目。

守卫：`tests/temporal.test.mjs`、`tests/memory-fields.test.mjs`、`tests/fact-version.test.mjs`、`tests/inject-conflict.test.mjs`、`tests/speaker-provenance.test.mjs`、`tests/commitment.test.mjs`、`tests/query-decompose.test.mjs`、`tests/recall-intent.test.mjs`、`tests/injection-intent-budget.test.mjs`、`tests/memory-chain.test.mjs`。

### 8.18 整理执行器（实验功能）：fork 与持久 worker

**作用**：决定私有记忆整理在后台以什么形态执行。入口是设置 → 记忆维护 →「整理执行器」（带红色「实验功能」标记），键为 `consolidationRunner`：`fork`（默认）或 `worker`。切换从下一窗生效，不需要重启；「恢复默认」回到 `fork`。两条路径写同一套账本与库，回滚不涉及数据迁移（turn-log 只是缓存，账本与库才是权威）。

**自动冲突回退。** 无法派生人格预设、退回挂载父预设时，`fork` 子会话可能继承 `tools.restrict()` 遮不住的工作工具。插件在宿主提供执行拦截能力时用 `tools.guard` 阻止额外工具执行；如果模型仍按继承上下文调用这些工具并导致该 fork 回合 `blocked`，统一入口 `requestPrivateConsolidation` 会自动把同一待整理窗口改用隔离的 `worker` 重试，并在该会话上记住 `consolidationRunnerAuto: worker`，后续窗口不再重复走坏 fork。该回退不改写用户的 `consolidationRunner` 设置；用户显式切到 `worker` 时清除自动标记，再切回 `fork` 会重新验证 fork 路径。旧版本已经因同类错误冻结为 `snapshot-failed-too-many` 的快照也会在下次调用时自动回退。

**fork（默认）**：每个整理窗口新建一次后台整理会话，窗口结束即弃。上下文最干净、单窗开销稳定，是现有生产路径与回滚路径。

- **只带父人格的组合**：`tools.restrict()` 只裁剪继承工具，作用域自身注册与 inclusion 一律保留；`tools.guard()` 只在执行层拒绝，改不了模型请求里的工具表。所以 fork 不再整份挂父预设，而是从父预设里只抽出 `@deepseek-ai/dsh-persona` 行，临时注册成 `memu-fork-<hash>-<序号>` 预设，创建返回后立刻注销（宿主在子 Agent 持有 binding 期间保留该 revision）。父预设的 bash / 文件 / 搜索 / jobs / cua 行因此根本不进子组合，记忆工具由插件挂进子作用域。
  - 派生读取宿主运行时私有表 `agentPresets.definitions`（宿主不提供结构化 plugins 的公开读法），全部特性探测；拿不到定义表、父预设没有人格行、注册失败、拿不到注销函数都只退化回原「挂父预设的 fork」这条兜底路径。
  - 人格行的 `complete` 在派生时固定为 `false`：保留 prefix/suffix 文本，不让它把整段 system prompt 压成一句话（宿主其它来源也声明 complete 段时，多段会让装配失败）。
  - 派发前验收：子工具面必须可枚举且除记忆工具外没有别的 extras。仍有 extras 时不派发，清理子 Agent 后由入口层自动改走隔离 worker（`derived-fork-extra-tools`）；验不出工具面同样不派发，但只回退一次、不把会话永久钉在 worker（`derived-fork-unverified`）。
  - 宿主可按 agent 作用域另挂 `cua_run_code` 或 `run_code`，不属于预设行。是否出现以最终模型请求为准。派生 fork 观察到这些入口时单独记信息诊断，任务书仍限定只使用列出的记忆工具。

**worker（实验）**：跨窗复用同一个后台 worker 会话，空闲 90 分钟后换新。普通整理和实体复核使用各自的任务书，宿主支持时按窗口进一步限制工具。

- **换新**：acquire 时按模型上下文分档检查预算——≤128k 上下文 → 120k 字符 / 8 窗，其余 → 200k 字符 / 16 窗；字符预算或窗口上限到顶、scope 变化、空闲超时、回合失败、连续两次超时都会退役换新。
- **身份**：新 worker 使用 `memu-worker-<会话 hash>-<epoch 序号>-<UUID>`。序号只作本次可见 epoch 的计量标签，不承担全历史唯一性；绑定丢失或正常退役后仍以 UUID 隔离旧会话。旧格式的已绑定 worker 仍按既有条件复用或退役；不因 ID 碰撞销毁历史会话。
- **交接**：除 scope 变化外，新 epoch 用交接包接续——已结算尾部（≤20k 字符）+ 已写入摘要（最近 20 条 id + 标题）+ 记忆目录头；未结算的增量仍按窗口原文下发。尾部只是跨窗指代的参考，不是正确性防线；去重仍由目录、已写入摘要与库级去重兜底。
- **批量写**：若确认有独立的 `memu_private_remember_batch`，任务书要求把本窗多条新增合并为一次批量调用，只有一条时用 `memu_private_remember`。批量参数畸形后按 `consolidationSingleOnly` 退回逐条写。若当前工具表没有独立批量入口，任务书也只要求逐条写，不会要求调用不存在的别名。紧凑版 `memu_private_remember` 的接口本身仍支持 `items`（1–8 条），两者不可混为一谈。
- **计量**：schemaVersion/measurementVersion=2 记录真正派发与收尾包、助手正文、JSON 工具参数和工具结果，事件重放去重。估算 token 与实测 usage 分开；非缓存输入、缓存读写单列，推理不重复计入输出，任一请求缺值时汇总为 null。估算不改变既有字符/窗口/TTL 预算；旧计量 epoch 下次 acquire 保守换新，首包仍超限则 `packet-too-large` 保持 pending。
- **代价**：worker 的会话内上下文会随窗口累积，token 总量取决于换新节奏与缓存；fork 没有这段累积。真实服务商成本节省尚未验证。

**边界**：fork 挂的是派生人格预设，worker 仍运行在父预设的 system prompt 下（宿主没有公开 API 可替换），身份靠任务书缓解而不是消除；普通整理与实体复核分别按各自的工具表执行；失败窗口保持 pending，按原有退避重试。种子前置仅属于 fork，worker 不依赖它；cwd 必须是目录，恢复的死 cwd 保守退役，不放宽宿主权限。

守卫：`tests/worker-lifecycle.test.mjs`（分档、预算、退役、交接、工具面）、`tests/settings-coverage.test.mjs`（`consolidationRunner` 可设置且默认值合法）、`tests/ui-defaults.test.mjs`。

### 8.19 独立维护与媒体事件

普通整理游标仅处理新增转录；maintenance.json独立记录旧记忆复查的原因、内容版本、下次时间、结果、租约与可恢复应用意图。无新消息也可入队，模型调用受sleepConsolidation控制；没有可用作用域/只读能力时记blocked而不越界。先过滤冷却/租约再限额，已复查的同一证据不反复付费。

维护源在同库、可见范围与会话资格内优先最近活跃会话，不按历史登记顺序固定旧会话。模型路由与可读源相随，已准备应用的意图仍固定原授权。兼容整理游标超出现有转录时不能解释为已经处理：只在持久账本已完成段的原文哈希、数量及边界全部复核通过且无活租约时恢复到该段末尾；否则显式失败并保留数据，避免把未知区间当成完成。

维护资格与普通召回资格分开：可看已过valid_to的可见条目，但不跨secret/never_say/only_if_asked/待复核/已取代等门。用户源明确确认才可自动关闭业务约定；助手自述、注入目录、仅时间过去、问题/计划/否定句均不作为完成事实。缺证据保留open与复查结果，不自动删除正文。逐项漏报不得当已复查，写前expectedRevision防旧结果覆盖；跨文件应用使用持久intent与回读恢复。

open_loop不派生commitment，事件日期不回填due；更新commitment采用patch，null明确清除，模型工具以clear_commitment_due/clear_commitment桥接宿主不支持联合类型的限制。ISO截止按瞬时，date-only按日历。

**保留期边界。** 周期 retention 只回收超期已结案台账、废弃派生制品，以及用户显式开启的孤儿日志/绑定，不删除记忆条目。默认 `retentionDryRun=true`；孤儿 turnlog 含原始对话，另需 `retentionOrphanTurnLogsEnabled=true`，默认关闭、保留期 90 天，会话绑定回收也单独默认关闭。`applyIntent`、活租约、无可靠 `settledAt` 的台账保留；归档库仍算存在，注册表读失败不当成空名单。向量代际清理受 `retentionVectorPruneEnabled` / `retentionVectorDays` 与 keep-generations 控制；词典真源不由此 pass 删除，本 pass 也不回收附件 blob。开关、锁内复验、journal 与备份恢复契约见 `docs/retention.md`。

媒体byte pool按sha去重，消息occurrence按来源身份幂等，展示按同sha同描述合并。这三者不可互相替代。「人类消息」只由一个判定给出（`isHumanMessageEvent`）：宿主原生 `source.kind === 'user'`，或频道/inbound 桥显式声明的 `producer === 'host.user'`——插件自己新建的通知两者都没有，不会被当成人类输入。图片的引用窗口是「本批消息 + 上一条人类消息」（`selectMediaOccurrences` 的 `previousMessageIds`）：RP 对话里图常在一回合里只被聊天回应，旧口径会让 sha256 当场作废（实测 78 个 occurrence 只有 2 个到过模型），现在多留一条消息的窗口；带逐条 `context` 覆盖的条目不参与放宽，因为拿不到上一条消息的逐条 context。两注入入口共用完整行打包器，只消费host admission真正表示的occurrence IDs；跨进程最小凭据必须带media effect。失败/预算省略/并发新到不误消费，已接纳receipt可作为同scope附件写入授权。旧无来源pending不自动认领，原用户图片不改写。

整理链路**直读像素**：纯图片用户消息同时计入价值判定、主动检查真人回合数与 worker 回合日志；不再依赖独立识图 API。固定快照前先按八张图片的上限缩小事件窗口，不能切开单条消息；后续消息仍待下一窗。按图片预算拆开回合时，worker 只用本窗事件现场压缩，避免完整回合缓存越过已投递范围。每张按独立字节份额压为最长边至多 1024px 的 JPEG，合计 ≤3MB，由宿主的 `attachments.admitPromptContent` 准入后随任务书发送，fork / worker 共用 dispatch。历史消息缺少本会话接收回执时不永久阻塞：整理包写入显式“图片接收回执缺失”占位并记录 warning，跳过像素且不生成附件引用，原消息文本仍可正常整理；已有回执但原图不可读、单条消息超限、附件服务不可用、拒收或不完整准入仍记可观测错误并保留范围，不能以纯文本完成结算冒充读图。像素只用于理解，引用凭据仍只有 sha256：当前会话/库/context/incarnation 的 pending 或未撤回接纳凭据，与本窗真实用户消息的来源 id / attachment id 交叉核对，生成有界 `memory-media` 引用表，送入 fork 种子及 worker 初生/续窗包。不扫描整个附件池，不因存在图片就逐图建条；相关事实通过 `attachments:[{sha256}]` 显式关联，更新也受同一接收授权约束。

显式取图走 `memu_private_recall action=attachment query=<memory-id>`：复用精确读取的作用域/生命周期准入，仅解析此条附件，校验库内真实路径、大小和 SHA256，返回 `filePath` 供发送工具使用；不遍历宿主目录、不返回 base64、不把路径当作看过像素。secret / never_say 不开放原图，缺件返回 missing 且不带路径。

附件说明只承载实际用户正文与图片含义，QQ 发送者包装、图见附件占位和发送路由提示不属于图片证据；采集时先清理再截取说明，原始消息仍保留自己的路由语义。旧说明通过读取投影清理，避免为了修正展示而修改原图或迁移运行中的索引；已截断丢失的内容不会被重建。

使用计数以成功交付为准：私有/全局显式搜索命中、精确读取首段、实际取到原图均各计一次，续页、列表、拒绝/损坏/缺失不计。正文读取 API 本身仍纯读，由工具层记账。词条的显式召回与查询在资格过滤、跨源去重和限额后，仅为返回项增加 query；自动候选与真正注入继续分别记 candidate / injection。旧零值不凭空回填。

归档保留正文和图片，但不出现在图谱（含缓存总览、经典、视口、焦点）；无边活跃记忆仍是合法节点。永久删除要求先归档、显式确认与安全备份，移除当前正文且不再新建七天正文撤销副本。图片先落 hash-only 清理意图，再在锁内按所有剩余条目的引用复验；归档/待复核共享引用同样保护原图，最后一处引用删除才回收 blob 与元数据。占用失败留下 pending 与警告，后续索引写重试；安全备份与旧版撤销副本不追溯销毁。

维护 journal 升级保留完整校验链：旧前缀没有 baseIdentity 时接受校验通过的旧记录，混合流采用首个合法 identity 并核对后续一致；追加前 checkpoint 到新代际，避免格式交界误报 parent mismatch。真正 checksum/parent/generation/identity 不匹配仍拒写，不通过丢弃已提交日志“修复”。

会话工具面收敛为 11 项：recall 合入 list / attachment，remember 合入 items 批量，update 合入 archive / unpin / feedback；旧稿别名在 guide 渲染时映射到当前动作，不覆盖用户保存的正文。原 17 项定义留给显式兼容集成，worker 七工具 allowlist 与 curator-only 全局写入边界不变。

数据流与故障恢复实现见 lib/maintenance-ledger.js、lib/maintenance-runner.js；回归覆盖见 tests/maintenance.test.mjs 与 tests/media-injection.test.mjs。

### 8.20 无会话 port 读取与兼容记账窗口

无宿主身份的 port 调用采用受限读取：列表与召回都只返回具备读取资格、非 secret、且不受 context/knownBy 限制的记忆；不附带隐藏关系占位、冲突组内部引用或原始引擎结果。宿主内部管理列表维持原有管理范围。port 更新/归档只能选择当前可读目标，新写入的带边界条目不因写入授权而变成可读；完整契约见 `docs/mcp-porting.md` §4。

普通与 typed refs 注入入口的兼容字段 injectedAt 均跟随 injectedIds 的最近 400 项窗口，锚点仅由 anchorPushed 表示。裁剪只影响重复注入记账，不删除记忆正文。召回缓存在途请求共享 producer 计算，所有消费者分别克隆结果，避免某个回合修改嵌套结果污染其它等待者。

### 8.21 只读索引与派生缓存

纯读链路显式使用共享冻结视图，公开结果只复制返回部分；写入仍取可变快照并保留锁内逐条乐观并发校验。旧 visibility 规范化只改视图，单纯读取不落盘。`DSH_MEMU_INDEX_COW=0` 可回退；完整调用审计、容量/TTL、诊断与规模日志见 `docs/scale-performance.md`。

词法正文修订在冷载/成功写入计算，热读不全量 hash；BM25 只接收已通过资格过滤的条目，缓存区分 binding/context/sceneTime/来源与资格参数。衰减分数按条目修订与小时桶缓存，无事实改写；expiresAt 毫秒资格与 valid_from/valid_to 日历资格仍独立即时执行。有界缓存估算字节不等于 RSS；单项超预算不缓存，随后可能反复冷载。全量 JSON 同步持久化仍为 O(N)，不承诺常数写入延迟。

### 8.22 兄弟插件的上下文折叠协同

正式接口、调用顺序与旧版本降级边界见 `docs/compaction-coordination.md`。

绑定保留用户对会话的选择，即使记忆关闭也可能存在。`memoryActive` 表示私有或全局记忆的有效开关，`consolidationEligible` 则要求非内部绑定、私有库 ID 和有效的私有开关。全局召回不会推进私有整理游标。已绑定普通会话只有在后者明确为 `false` 时才免除非紧急折叠的游标限制；两个空游标也可能出现在首次整理之前。开关变化不改写历史进度，也不会取消正在使用的租约。

同一进程中的旁路压缩插件通过 Cordis 服务 `memuCoordination` 协同，不需要调用 `registerConsumer` 或声明会话所有权。`getSessionSyncState(sessionId)` 只读返回绑定库、内部整理绑定标记 `internal`、已核验游标 `checkedThroughSeq`、待整理边界 `pendingThroughSeq`、`checkedAt`、整理状态 `consolidating` 和外部折叠状态 `externalFold`。未绑定会话仍返回 `bound: false`，且不会创建 binding 或库；查询不会回收过期租约。已核验账本优先于兼容字段 `lastSleepSeq`，后者只用于没有账本检查结果的旧会话。`consolidating.active` 同时包含进程内已占用、但尚未写出账本租约的任务，以及账本中尚未过期的任务租约，`kind` 区分 `consolidate` 与 `entity-review`。

局部折叠使用 `beginExternalCompaction` / `renewExternalCompaction` / `commitExternalCompaction` / `abortExternalCompaction` 持有短期账本许可。许可存在时新整理被拒绝，已开始的整理存在时许可申请被拒绝；进程内查询覆盖整理任务取得持久租约前的窗口，账本许可覆盖同一数据目录下的并发进程。每次许可同时推进持久版本号，整理快照在捕获前后核对版本，因此不会在另一进程折叠结束后提交折叠前取得的旧快照。许可只保护一次替换到提交之间的窗口，调用方应在宿主成功提交 `surfaceOp: replace` 后提交通知；折叠失败或不再继续时显式取消，进程崩溃后的许可按到期时间失效。

`notifyExternalCompaction` 或提交动作按实际移除的 `foldedMessageIds` 撤销接纳记录，只释放没有其他保留消息承载的记忆引用，不递增 `injectionEpoch`，因此仍留在上下文里的召回、规则与锚点继续使用原去重窗口。`preservedGuide` 和 `preservedAnchor` 必须按替换后的真实上下文显式传入；只有明确为 `false` 才置 `guideLost` 或要求重投锚点。重复通知幂等，未知或旧作用域的 ID 不产生改动。

### 8.23 记忆能力增强（1.6.0）

这一节只写为什么与边界，配置键、状态与回滚见 `docs/memory-enhancements.md`。

- **证据层是旁路，不是第二真相源**：`index/<libraryId>.json` 仍是唯一记忆真相源；`evidence/<libraryId>/` 只追加保存宿主已准入的原生 user/assistant 文本与工具结果文本。插件注入消息、合成上下文、助手推理与工具入参不入证据。证据读取仍先过 `contextVisible` 等既有边界；关闭 `evidenceEnabled` 只停止新增。
- **当前工作集只在窗口重建时补眼前对话**：仅当压缩/重建使绑定进入 `reinjectPending` 时，从本会话已持久化证据尾部倒序取最近人类/助手文本，排除本步 decision 已出现的消息（避免重复紧邻用户消息）；普通回合不重复复读已有窗口。成对裁剪、隐私过滤先于预算；不新增独立插件消息，全部在现有首步插件消息里作为 `<memory-working>` 子块并计入 `injectionTotalTokens`；连续性头不把工作集本身当作已有记忆内容的依据。没有历史时为空，旧库/测试不受影响。
- **会话语用是软判断**：在场/告知账本四边界严格相等，不跨作用域推断；`knownTo` 只作发送前放行的辅助，永不替代 `visibility`/`disclosure`/`context`/`knownBy` 硬边界。
- **发送前守护只拦受限来源近逐字外发**：归一化后 n-gram 覆盖率阈值可调，命中时返回固定不含秘密的理由。只有非公开渠道中受众被账本证明已知才放行，公开与群聊不放行；`secret` / `never_say` 还须有告知记录或显式 `knownBy`。软淡化但可显式读取的受限条目仍受保护；同作用域普通对话证据不是秘密源，`outboundGuardEvidence` 默认关，开启也只检查显式受限/隐藏/保密标记的证据。`tools/pre-execute` 可异步读取证据并执行完整检查，`ctx.tools.guard` 是同步兜底且只覆盖受限记忆；同载时同一 execution 去重，都缺失才降级警告，不改宿主源码。当前实现不调用模型复核。
- **注意力只乘入衰减 base，不改公式结构**：新条写入 `attentionWeight` 0.8–1.25，旧条缺省 1.0 完全兼容；软淡化默认关，开启后到期短期条目标 `faded`、正文保留、自动注入排除、后续清扫保持 `faded`（不再转 expired），显式高相关只在末尾出现并标「已淡化」。
- **派生摘要失效不删除正文**：引用缺失/归档/隐藏/取代/过期/上下文或披露收紧时 stale，可回退最近有效旧版本，否则不注入；重算用 revision 栅栏。读取侧即时求值，不要求立即重写所有历史派生对象。
- **写入核验对旧库中性**：引用存在性/说话人改判/助手回声只在证据层对该库/会话有记录时激活；回合污点按进程内回合过期，用户同/下一回合明确确认可豁免；越权规则进入 `pending_review`，待审不注入。

### 8.24 RP 召回增强（非模型重排、置信度门控与延迟自适应）

- **非模型重排**：`rerankMode` 取 `off` / `bounded`（默认）/ `precision`。因子包含精确锚点（版本号、错误码、驼峰标识、实体/日期）、否定极性、相对时间线索与标题覆盖；`bounded` 总乘积限制在 `[0.80, 1.30]`，`precision` 为 `[0.65, 1.60]` 且只用于显式/技术检索校准，不默认用于 RP 自动注入。无锚点命中时候选不会被抬到 1.0 以上；锚点与因子只写入 `trace.rerank`（前 3 条、不记录锚点原文），不改变公开 file 形状。异常一律 fail-open。
- **置信度与显式拒答**：每次私有/全局召回都返回 `confidence`（level/score/signals/top1/margin/reason）。显式召回在 `explicitConfidenceGate` 开启且低于 `confidenceThreshold`（默认 0.40，按 RP 金标校准）或明确锚点全不命中且非 high 时返回 `abstained: true`，清空 `files/groups/conflictPairs`，保留 `confidence`、`trace` 与场景词典；工具文本显示「没有足够证据」。自动注入永不拒答，只在活动日志记录 confidence level/score。`port-memory` 透传 `confidence/abstained/abstainReason`。检索层拒答只证明证据信号，模型最终是否诚实作答需 E2E 另测。
- **实体解析**：已确认（`confirmed`）实体的名字与别名进入查询解析与锚点；`provisional` 不参与；按库 mtime + 45s TTL 缓存，失败 fail-open，`DSH_MEMU_KNOWN_ENTITIES=0` 可关闭。实体原文不写入日志。
- **延迟自适应**：`adaptiveVectorPolicy` 默认开启；`by_id` / `exact_symbol` / `negation_constraint` 跳过向量，语义/多跳按显式与自动预算分别使用 `vectorQueryTimeoutMs`（默认 1200）与 `automaticVectorTimeoutMs`（默认 400），不额外硬性截短（e5 + MemU 的真实往返需要该预算），候选上限由 `vectorCandidateK`、`rerankCandidateK` 控制。超时或不可用立即回退 `local-fallback`，不重试。查询 embedding 缓存在本地 embedding worker 内存中按哈希键 LRU 保存（默认 128 条、TTL 5 分钟、仅 query 角色、不存原文、不落盘），`queryEmbedCacheSize=0` 关闭；切换 profile 会重启 worker 自然清空。显式召回缓存命中时不再重复执行词法扫描与向量检索；`touchAccessMany` 的访问计数/时间属于观测字段，写入不递增召回修订号，避免每次显式召回都把缓存与语料键作废。`trace.latency` 记录各阶段耗时，不含 query 原文。
- **RP 推荐配置**：`lib/rp-profile.js` 定义只含安全调参键的预设（`privateTopK=4`、`turnTokens=360`、`domainIsolation=true`、`relevanceThreshold=0.65`、`autoLinkMode='suggest'` 等），通过 `applyRpProfile` RPC 与设置页二次确认按钮应用，不自动执行、不触碰模型/路径/密钥。
- **Top1 / MRR 校准**：小库（≤2000 条）所有核心查询词都被 BM25 df gate 丢弃时，按标题/标签命中补候选（避免「林眠是谁」丢失名字词）；否定查询把「不让/不许/不准/不能/不要/禁止」归一化追加 `不要` token 参与词法匹配；标题覆盖 token 过滤停用词与单字；向量融合路径下若强词法候选显著领先（`maxLexical>=4` 且 `>= second*1.3`），非模型重排按词法占比给 `[0.82, 1.30]` 因子，只在语义融合时生效，不改变既有 RRF 默认权重。`scripts/eval-golden-modes.mjs` 在每个模式开始前清零 access/inject 计数，避免跨模式反馈加成污染评测；RP 金标 16 条正例上词法与 e5 向量模式 Top1=100%、MRR@10=1.0。
- **检索融合与主题粒度增强**：场景前缀（「…这边，」）在检索前剥离为焦点查询，避免世界背景词压过真正主题；词法-only 的检索份额由 `0.15/(rank+1) + 0.85*lexical/(lexical+4)` 混合，既保留词法强弱又让有界重排可翻转近邻名次；`fusionWeightsFor` 按 policy/intent 给结构化查询（stale/conflict/commitment/boundary/date）更高词法权重、多跳/实体查询略高语义权重，普通 semantic/general 保持 1:1 RRF；`metadataBoost` 仅在汇总/定义类查询启用标题/tag/fact_key 覆盖因子，避免通用查询抬高常见标题词；主题汇总查询会保留汇总条目不被融合去重折叠，并在 `recallScore` 给汇总条目 1.35 主题粒度偏置。`scripts/build-rp-hard-fixture.mjs` 可从 `memory-recall-bank` 的 `rp-1000` 生成 `tests/fixtures/rp-memory-hard.json`（275 条 hard/negative 查询、1159 条记忆）与双世界小样本；`scripts/eval-golden-modes.mjs` 支持 `context/now`、NDCG@10、must_not_retrieve 命中率、`--vector-k/--rerank-k/--reuse`。本机实测（e5-small）：全量 hard lexical Recall@5 57.4%→91.6%、Top1 37.0%→76.3%、MRR@10 0.451→0.826、NDCG@10 0.478→0.845；双世界 small vector Recall@5 77.0%→89.0%、Top1 62.0%→74.0%、MRR@10 0.680→0.799、NDCG@10 0.699→0.812；未增加自动召回超时预算，候选池默认值保持 24/40（32/48 实验无 Top-1 收益）。
- **回归与验收**：`tests/fixtures/rp-memory-golden.json` + `scripts/eval-rp-golden.mjs` 覆盖称呼/别名、地点物品、承诺、否定禁忌、时间、秘密边界、冲突/取代、情绪连续性；`scripts/verify-rp-runtime.mjs` 只读输出证据层、整理/复核最近活动、`pending_review` 与隔离开关状态。
