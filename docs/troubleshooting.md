# 排错手册 — dsh-memu-memory

`AGENTS.md` 是索引，本文件是它的展开：**只在真的排错时读**。

**用法**：先在下面的症状速查表里认出是哪一段，再跳小节。每节固定三段——**症状**（大症状，不拆细）、**落点，可能的原因**（链到哪一段、哪个文件函数、可能坏在哪、往哪修）、**守卫**（哪条用例或信号拦住复发，怎么确认）。都是真发生过的，不写设想。

## 节号对照（本文件沿用原手册的节号）

| 节号 | 在哪个文件 |
|---|---|
| §1 硬规则（全文） | `AGENTS.md` 一句话版 + 本文件附录 E 全文 |
| §2.1 模块地图 · §2.2 调用链 · §2.3 数据铁律 | 本文件 附录 A / B / C |
| §3 出过的问题（3.0–3.20） | 本文件 |
| §4 改动流程 · §5 扩展点 · §10 提交前清单 | `docs/contributing.md` |
| §6 宿主事实与 API 速查（6.1–6.7，除 6.3） | `docs/host-api.md` |
| §6.3 三种 exec 形状 | 本文件 附录 D |
| §7 客户端约定 | `docs/client-conventions.md` |
| §8 记忆与提示词口径 | `docs/memory-semantics.md` |
| §9 环境与命令 | `docs/env-and-commands.md` |

## 症状速查

```text
只剩锚点 / 召回从不出现 → §3.1     会话打不开 → §3.2, §3.7
整库变空 → §3.3                    明明写了少一条 → §3.4
面板不刷新 → §3.5                  UI 错位 / 悬停提示没了 → §3.6
提示词改了不生效 → §3.7            内置引擎探测失败 / 检索降级 → §3.8
Windows 完整备份显示 unknown / 删除误报 redirected path → §3.8
诊断报告多次读取后丢失调用栈文件与行号 → §3.45
待复核的记忆被用上 → §3.9          改了没反应 / 没有 memu_* → §3.10
待发区冒出整理提示 → §3.11         新对话读不到文件夹记忆 → §3.12
注入整段没了 → §3.13               日期语义错 / 看不见日期 → §3.14
保存成功但没变 / 字段改不回来 → §3.15
新记忆带上旧心情 / 普通词误标负面 → §3.15
同文件夹里某条记忆凭空消失 / 新会话侧边栏空 → §3.17
新会话点稍后后不再询问 / 首条消息抢先绑定 → §3.35
其他插件强开会话默认编程 / 误报文件夹未启用 → §3.35
整理提醒标题消失 / 跳转按钮被裁掉 → §3.36
强词法命中被偏置埋没 / 样板误触发断层 → §3.37
精确读取分页 / 显式 topK 被扩大 → §3.38
worker 前置依赖 / 完整包超限 / usage 未知 → §3.39
worker 退役后永久撞旧编号 / 维护只报 review-failed → §3.57
整理输出截断 / 改预算后同快照仍冻结 → §3.40
隐藏记忆增加后可见结果消失 / 必写候选误结算 → §3.41
全局记忆归档/删除不生效或越权 / 合并稿被误删 → §3.42
聊很久一条记忆都没写 → §3.18
长会话空闲数小时仍 low-score / 维护误报 proposal-missing / token 日志重复 → §3.18
人格预设会话里完全没有记忆 → §3.19
鉴权 / 401/403 行为说不清 → §3.20
本地向量模型装不上 / 切不过去 / 召回 400 → §3.25
整理超时（fork 预算不够）→ §3.26
图谱改了没生效 / 缩到最小打架 / 导航被掰竖 / 管理底栏统计错范围 / 管理页导出旧画布 / 规则浮层被裁剪 / 切图后规则计数错误 / 管理列表 ID 或名称难辨认 / 空选择仍显示删除确认 / 管理排序与筛选混淆 → §3.27
全部库图谱缺绿色实体 / 按域筛选 → §3.43
自动出现「忆组件 / 主人一 / 人一 / 主人一说」等碎片实体 → §3.44
待确认实体很多但自动合并一直无事可做 → §3.23
没看到深夜过期处理 / 生命周期没有变更记录 → §3.48
WebUI 开着 GPU 占用高 / 时钟钉高档 → §3.28
长链跑批库不增长 / 考试大面积「不知道」→ §3.29
同一条用户消息每轮注入两次 / 第二次召回 0 条或另一批正文 → §3.30
旧版 macOS Python 引擎的 dlopen 签名错（已退役）→ §3.31
插件内部报错要取证与一键修复 / 启动弹窗 → §3.45
库从列表消失但仍在写入 / 召回正常 → §3.46
同名新会话整段没有规则消息 / 锚点迟到很久 → §3.47
欠账一直提醒却不结案 / 过期草稿越积越多 → §3.48
维护一直 no-inherited-route / 整理一直 no-new-events → §3.53
侧栏记忆开关关了没效果（刷新变回开 / 照样注入）→ §3.50
打开侧栏/WebUI 要等、进去先空白 → §3.51
归档/永久删除等待久、备份越大越慢 → §3.51
整理出来的记忆语气/人格不对（预设用错）→ §3.52
归档后删除报 journal parent mismatch / 找原图很慢 / 图谱仍有归档 → §3.56
入站队列满后召回中断 / 图片预览 403 / 关闭私库仍反复报错 → §3.58
图片说明带 QQ 号或发送指令 / 展开按钮方框 / 收起瞬间消失 → §3.56
独立 MCP 导入缺宿主包 / 重复写入结果不清 → §3.59
工具返回后重复召回或回复割裂 → §3.60
全局提炼遇删会话整批失败 / 远程向量单批超限 → §3.61
诊断长期 workers/rpc degraded、实体复核 observe-failed / 复查 JSON 解析失败 → §3.62
证据层/工作集/时间线/软淡化没生效 → §3.63
复核费用暴涨 / 未选对话默认全开 / 入站队列满 / 群聊或短回复被外发拦截 / 诊断红点常亮 → §3.64
旧向量库缺 UNIQUE(name) 导致写入失败 / 同名重复行 → §3.65
记忆全关或仅开全局时外部插件一直等整理游标 → §3.67
DSH 0.4 升级后插件停在 `waiting for service: timer` → §3.68
```

## 3. 出过的问题：症状 → 落点 → 守卫

**用法**：先按 §3.0 认出段，再进对应小节。每节三件事：**症状**（大症状，不拆细）、**落点，可能的原因**（链到哪一段、哪个文件函数、可能坏在哪、往哪修）、**守卫**（哪条用例或信号拦住复发，怎么确认）。都是真发生过的，不写设想。

### 3.0 注入链路分段

一条记忆从写入到被模型读到只走这条链，**故障一定落在某一段**：

```text
S0 加载生效  profile node_modules → package.json exports → index.js apply() → 注册工具/注入/RPC
S1 会话绑定  inject.js ensureSession/bindingFor → state.js：scopeKey → libraryId + 两个开关 + autoInject
S2 写入      tools.js → privateRemember/privateUpdate/importMemories → checkEnums → reconcileSalientDate → accuracyOf
S3 落盘      state.js 记账 + index/<libId>.json → readFailure/quarantine → 按 libraryId 串行化
S4 选料      buildRecall → privateRecall/globalRecall → recallScore → MMR → injectedIds 去重
S5 预算      budget.js 换算 → snippet.js 裁剪 → pin/core/global 分段
S6 渲染      formatPrivate/dateTag/buildAnniversary → createUserMessage（plugin:dsh-memu-memory）
S7 宿主流    pre-step 钩子、compaction 重注入、会话 v4 校验、整理作业 fork
S8 展示回写  client.js 面板 + useMemoryBeat 心跳 + rpc.js allowed + tools.js schema
```

文件清单见 §2.1。总览：记忆不出现 / 只剩锚点 / 注入整段没了 → §3.1、§3.13；会话或设置页打不开、报格式错 → §3.2、§3.7；记忆变少或整库变空 → §3.3、§3.4；面板不刷新、UI 错位 → §3.5、§3.6；引擎、检索质量、复核泄漏 → §3.8、§3.9；改了没反应、新对话读不到记忆 → §3.10、§3.12；输入框上方冒出整理提示 → §3.11；日期语义错、改了保存不上 → §3.14、§3.15；弹窗答了侧边栏却两边都勾上 → §3.16。

### 3.1 记忆不出现，只剩锚点（S4 → S6）

**症状**：每回合只有锚点在注入，召回从不出现，也没有报错。

**落点，可能的原因**：pre-step → `buildRecall` → `privateRecall`/`globalRecall` → `formatPrivate` → `createUserMessage`。① exec 形状错：把 pre-step 的 `agent` 当 `exec` 传，`sessionIdOf` 得 `null`，`no bound session` 被空 catch 吞掉（正确形状 `{ agent }`，§6.3）；② `injectedIds` 记了没进文本的条目，后续 8 轮被白白压制（§8.4）；③ 预算把结果截空。修法：注入路径一律传 `{ agent }`，catch 必须写 `lastRecallError` 并 `logger.warn`。

**守卫**：`tests/inject.test.mjs` 断言的是**召回 id**，不是「消息插进去了」；手工用 `{ agent }` 调一次 `privateRecall`，看 `lastRecallError` / `logger.warn`。

### 3.2 会话打不开：v4 拒收裸 `kind:plugin`（S7）

**症状**：打开会话就抛错，整条会话读不出来（不是某次调用失败）。

**落点，可能的原因**：`assertReleasedV4Relationships()` 逐条校验 `source`，三条任一即抛 `format v4 message requires a producer-owned source kind`：`source` 不是对象；`kind` 缺失/非字符串/空串；`kind === plugin`（v3 裸包装）。修法：写 `{ kind: "plugin:dsh-memu-memory", form: "recall" }`，删掉 `plugin` 字段——core 的迁移 `producerKind()` 对未知插件就派生 `plugin:<name>`，历史行与新行同形态才读得回。产出点只有两处：`lib/inject.js`（`form: recall`）、`lib/private.js`（`form: notice` + `summary`）。别改成 `kind:user` 绕过（破坏 `source.kind === user` 判定）；迁移只处理 v3 行，已落盘的 v4 污染行只能改数据或重开线程。

**守卫**：`tests/source-kind.test.mjs` 静态扫 `lib/**/*.js`（无裸 `kind:plugin`、无 `plugin:` 字段、`form` 在 `KNOWN_FORMS` 内、`notice` 必带 `summary`）；改完拿旧会话 `readSession()` 回读。

### 3.3 记忆变少、整库变空（S3 读失败）

**症状**：条目凭空消失，`index/<libId>.json` 变成 `{"entries":{}}`，日志里一行错都没有。

**落点，可能的原因**：`paths.readJson` 的空 catch 把 JSON 语法错、`EBUSY`、`EMFILE` 全吞成 null → `loadPrivateIndex` 给出 `{entries:{}}` → 下一次 load→mutate→save 把整库原子覆盖成空。修法：读失败把原文件改名 `*.corrupt-<ts>` 保住并**拒绝写入**（抛 `dsh-memu-memory/read-failed` 让调用方 fail-open），暴露可见告警；`ENOENT` 不算读失败。

**守卫**：`scripts/acceptance-local.mjs` A-3（EISDIR 造 `kind: io`，`kind: corrupt` 由 `quarantine()` 搬走）；看索引目录有没有 `*.corrupt-<ts>`、`paths.readFailure()` 的 `kind`。

### 3.4 明明写了却少一条（S3 并发）

**症状**：库里写过，条目数却少一条，消失时间和整理作业或另一个窗口重合。

**落点，可能的原因**：`load → await → mutate → save` 的 await 边界——整理作业、curator、第二窗口同时写同一个 `index/*.json`，中间读到旧快照，后写覆盖前写。修法：索引写入按 `libraryId` 串行化（§2.3 铁律二），save 后回读校验。「数据消失」不许靠逐字比对会话记录反推，先有串行化和写后校验才谈得上归因。

**守卫**：同库连续两次写后条目数对不上即可确认；并发用例见 `tests/storage.test.mjs`。

**召回缓存（1.2.7）不是本症状的成因**：写路径（remember/update/整理提交）都会推进 `memoryRevision()`，缓存键随之变化，同进程写后立即召回不会命中旧键。唯一残留窗口是**跨进程写**（第二窗口/独立进程改库）：revision 是进程内的，另一进程最多多看 120s（TTL）旧召回，之后自动刷新；`bumpGeneration()` 可手动清。

### 3.5 面板不自动刷新（刷新心跳）

**症状**：侧边栏 / 设置页要手点刷新才更新，心跳却一直在跑。

**落点，可能的原因**：`getSidebarState({ revisionOnly: true })` 的标记。`memoryRevision()` 是**进程内**计数器，`memoryStamp()` 是**磁盘**指纹（`state.json` + `index/*.json` 的 `label:size:mtime`）。只比 `revision` 时，来自另一个 module 实例/进程的写入（工具调用、整理作业、另一窗口）计数器不动，心跳永远认为没变。修法：用 `revision|stamp` 组合键，任一半变就重拉，加 `visibilitychange` 补刷；三端统一 `useMemoryBeat({ call, markerRef, onBeat })`，独立页 `reloadCurrent()` 先取 marker、渲染成功后才采纳。

**守卫**：`tests/sidebar-beat.test.mjs`；入口是 `memu_status` 的 `sync:` 行——`heartbeat never` = 没有面板在轮询，`last write` 太久远 = 没人写。边界：2.5 秒上限、面板隐藏不轮询、指纹不覆盖正文。

### 3.6 UI 错位 / 样式异常（S8 面板）

**症状**：设置页错位、按钮挤成竖排、悬停提示没了、勾选框串位。

**落点，可能的原因**：客户端样式与组件层——内联 `S.*` 样式复活；`Button` 漏传 `title`（整个界面悬浮提示静默失效）；「多种选一个」被写成第二套分段控件；长文本挤按钮是 flex 缺 `minWidth:0`；勾选框串位是复用了带 `minWidth:132` 的 `Field` 标签列。修法：按 §7 用 `dshm-` 作用域 CSS，结构问题优先换组件（`CheckRow`），别调 margin。

「会话与界面」内又出现「集成」和「内部策略」、大片空白或半宽小卡时，先核对 `settingsGroup` 的闭合位置：后两组误入前一组的 `.dshm-settings-grid` 会成为双列网格里的嵌套卡片。三组必须是同级 `Section`，各组只包含自己的字段；`tests/client-render.test.mjs` 核对字段归属，`scripts/check-scope-diagnostics-browser.mjs` 用隔离数据检查中英文桌面、深浅主题及控件保存。

**守卫**：`tests/client-render.test.mjs` 逐页渲染（抛错或 `[object Object]` 即失败）、`tests/webui.test.mjs` 静态拦 `ctx.standalone`；UI 改动须重新看图确认。

**会话设置排版拥挤或开关离文字太远**：记忆库页顶部使用独立会话行、绑定行及范围/领域分组；刷新和绑定按钮不平分整行，范围开关与标签相隔10px。`scripts/check-memory-review-browser.mjs` 在中英两种语言、320/390/1024/1440px 下验证无重叠、无横向溢出及标签距离。

### 3.7 提示词改了不生效 / 会话打不开（S6 提示词装配）

**症状**：改提示词下一轮没变；或整个会话、设置页直接打不开。

**落点，可能的原因**：section 的 `text(context)` 抛错会**炸掉整个 prompt 装配**，不只是记忆功能。两个 throw：key 不认识、`missing default prompt`——后者常见成因是 `package.json` 的 `files` 白名单漏了 `lib/prompts/*.md`（全局安装时必现）。修法：section 整体 try/catch，回落 `.rp`/`.coding` → `general` → 一句降级文案；`text` 必须是函数；白名单覆盖 `lib/prompts/*.md`。

**守卫**：`tests/prompts.test.mjs`；看 `loadPrompt` 是否抛错、`prompts/manifest.json` 有没有用户覆盖挡住默认稿、渲染结果里是否残留 `{{变量}}`。

### 3.8 内置引擎探测失败 / 检索降级（S4 引擎后端）

**症状**：引擎页显示不可用或探测失败；SQLite/FTS5 路径降级，语义检索只剩关键词命中；或旧版遗留的 `engine/current.json` / `state.json` 让诊断报引擎元数据损坏。

**落点，可能的原因**：当前引擎在 `lib/builtin-engine.js` 中直接探测 Node 自带的 `node:sqlite` 与 FTS5（建立内存虚表并插入、匹配一条探针）；不再下载 Python、venv、pip 或 uv，也不存在“切换 Python 引擎版本”。探测失败先核对 Node 版本（要求 `>=22.13.0`）与运行进程是否真的带 `node:sqlite`/FTS5。SQLite 引擎只承载 JSON 真相源的镜像、FTS 预筛与向量 BLOB，索引 JSON 本身仍是真相；向量通路另见 §3.25。旧引擎残留若只是目录，由引擎页「旧环境」卡片预览后二次确认清理；若要修复损坏的旧元数据，先备份数据目录，再在引擎页触发安全重检（`ensureEngine({force:true})` 会把非法 `current.json`/`state.json` 改名隔离，不删除旧目录）。

**守卫**：`tests/sqlite-store.test.mjs`（内置探测、FTS5、旧表增量迁移）、`tests/backup.test.mjs`、`tests/environment-check.test.mjs`、`tests/legacy-runtime-cleanup.test.mjs`；排查按 `docs/env-and-commands.md` §9.5。

**Windows 短路径别名误判为重定向**：临时目录可能经过 `RUNNER~1` 等 8.3 路径，native realpath 返回长名，不能与未解析的配置路径直接比字符串。`lib/backup.js:isBackupDirectoryPath` 只解析配置数据根目录，再要求备份位于其真实 `backups/<name>` 位置；`backups/` 和备份条目的符号链接或 junction 仍不计为完整，也不删除。重定向 `backups/` 时，创建、显式删除和恢复继续拒绝；定期 `pruneBackups()` 在取锁和写文件前返回空结果，不枚举或触碰链接目标。

**恢复备份时提示目录异常**。恢复先校验备份清单、受管目录和嵌套链接，拒绝符号链接或 junction，再创建 `before-restore` 安全快照。若普通文件占用了 `attachments`、`evidence` 或 `prompts`，快照会先保存可用的 `state.json` 和索引。替换前复查这些目录时，恢复会停止，返回 `DSH_MEMU_BACKUP_RESTORE_FAILED`，`error.safety` 指向已生成的快照。设置页与直接恢复共用此流程，见 `tests/backup.test.mjs`。

**旧 Python 引擎已退役**：历史安装源、镜像、venv 与 `DSH_MEMU_PYTHON` 旁路不再参与当前运行路径。升级只保留旧目录识别与手动清理，不会自动删除旧引擎或当前向量运行时目录（`downloads/runtime`、`downloads/embeddings`）；守卫见 `tests/legacy-runtime-cleanup.test.mjs`。

### 3.9 待复核的记忆被用上（S4 状态过滤）

**症状**：还挂在矛盾复核队列里的条目，既进了注入又被召回了。

**落点，可能的原因**：凡是「列出可用条目」的查询路径没带状态过滤。修法：`status: pending_review` 不许进注入、不许进召回，只许出现在复核队列（`listReviews` / `resolveReview`）。

**守卫**：`tests/audit-regression.test.mjs` 断言锚点与召回两处都不出现它。

### 3.10 改了没反应（S0 加载）

**症状**：改了 `lib/` 下的代码，应用行为还是旧的；或工具面里根本没有 `memu_*`。

**落点，可能的原因**：先看部署再看代码——`~/.dsh/profiles/<profile>/node_modules/dsh-memu-memory` 是**符号链接**还是**拷贝**（`lstat` 看）；`package.json` 的 `exports` 应是 `./client → ./lib/client.js`、`main → ./lib/index.js`、`dsh.client.platform: web`。是拷贝 → 改的不是在跑的那份。宿主**默认不落盘插件运行日志**，要验证激活那行就跑假 ctx 调 `apply()` 断言输出。**工具注册同理**：注册失败必须出现在会话可见处——`Object.keys(tools)` 有没有 `memu_*`、`memu_status` 的 `tools: N/N registered` 报了几个；只进日志的失败等于没有信号。

**守卫**：`tests/activation.test.mjs`；部署自检用 `lstat` + 一次工具面清点。

### 3.11 输入框上方冒出整理提示（S7 宿主流）

**症状**：待发区出现「整理这场对话的私有记忆」，可编辑可删，跑完还留着，之后每轮重发。

**落点，可能的原因**：宿主**没有静默入队**——`followup` / `steer` / `inject` 三个 API 都会画进待发区（`followup` 还是「下一轮」，所以一直重发）；界面上天然不可见的只有 origin 为 subagent 的 fork 子会话。修法：`lib/private.js` 的 `requestPrivateConsolidation()` 在 agent 后端一律走 `requestHistoricalConsolidation()`（transcript 做种子 → fork → `whenIdle` 后 dispose），`lib/cycle.js` 的睡眠整理同一条；不要为省一次 fork 退回 followup。

**守卫**：`tests/consolidation-fork.test.mjs` 断言 `liveFollowups` 为 0。

### 3.12 新对话读不到文件夹已有的记忆（S1 绑定）

**症状**：新会话注入是空的、侧边栏像没有记忆，而文件夹里明明已经有库。

**落点，可能的原因**：库解析只按「创建」条件走——`createLibrary && policy.useLibrary && wantsLibrary` 才调 `ensureLibraryForCwd`；宿主常传 `createLibrary:false`（提示词自动选择），于是即使已有库 `libraryId` 也是 `null`。修法：`createLibrary` 只管创建不管采纳——已有库必须复用，只有确实没有库且开关允许时才建；已归档的库不在此处复活。

**守卫**：`tests/injection-chain.test.mjs`；看 `state.json` 里该 `scopeKey` 是否已有库、新 binding 的 `libraryId` 是否 `null`。

### 3.13 注入整段没了（S6 无库早退）

**症状**：某次注入什么都没进来，binding 上记着 `injection failed: invalid library id`，平时召回正常。

**落点，可能的原因**：`buildAnniversary` 直接用 `binding.libraryId` 调 `loadPrivateIndex`，后者对空 id 抛错；它在 pre-step 里，一个 throw 被 fail-open 接住 → 整条注入（含普通召回）全放弃。修法：**无库不是错误**——没有库就没有纪念日，返回空块；召回层遇到无库跳过而不是尝试，否则「没有库」被记成「召回失败」。

**守卫**：看 binding 的 `libraryId` 是否 `null`（刚解绑/删库时常见）；用例见 `tests/injection-chain.test.mjs`。

### 3.14 日期语义错 / 日期看不见（S2 语义 → S6 展示）

**症状**：说「明天（2026-10-29）要去考驾照」那条记忆每年这天都冒出来；锚点行上看不到日期，模型只读到一句无法定年的「明天」。

**落点，可能的原因**：写入侧把「明天」解析成 `MM-DD` 交回来，而 `MM-DD` 的语义就是「每年这一天」，约定变成周年；展示侧漏渲染该字段。修法（写入）：`memory.js` 的 `reconcileSalientDate` 在写入侧结算——有相对日（今天/明天/后天/today/tomorrow）且 MM-DD 正好等于那天 → 存带年份日期；有明确日期 → 以它为锚；真纪念日（生日）保持 `MM-DD`；对不上不改写。三条路径都过它（`privateRemember`/`privateUpdate`/`importMemories`），四个 `private-consolidation*.md` 与 `tools.js` 的 `salient_date` 描述同步写明两种形态。修法（展示）：三个展示面都要给同一个标签——锚点行 `inject.js` 的 `dateTag`、召回与列表 `tools.js` 的 `salientTag`（`formatPrivateItem` 与 `memu_private_list` 共用）、面板 `client.js` 的 `dueDateTag`/`anniversaryTag`；形态 `date=YYYY-MM-DD` 为一次性，`anniversary=MM-DD` 为每年复现。少写一处，那个面上看起来就是「这条没有日期」。

**只有「几天前」、看不见具体时分**：注入标题卡、私有/全局召回（搜索、精确 ID 原文页）及列表统一由 `memory.js` 的 `formatMemoryTime` 输出 `updated=YYYY-MM-DD HH:mm`，北京时间、不带时区后缀。优先有效 `updatedAt`，否则回退 `createdAt`；只有日期的旧记录不制造 `00:00`。事件日 `date=` 与周年 `anniversary=` 不借用更新时间补时分。精确原文页通过白名单 `timestamps` 元数据传递时间，不重新读取正文。

**守卫**：`tests/injection-chain.test.mjs`、`tests/tools.test.mjs`（列表行必须与召回同标签）、`tests/memory-time.test.mjs`（注入与各召回路径的分钟、跨日/时区换算、旧条目降级）；看条目 `salientDate` 是 `MM-DD` 还是 `YYYY-MM-DD`、锚点行与列表行里有没有 `date=`/`anniversary=`。

**新版宿主正常登录却 RPC 403**：现代 WebServer 的 prefix 路由显式声明 `auth:'required'`，handler 收到已认证 peer 后直接复用；无 peer 时仍走旧守卫，不能重复准入导致合法请求被拒。只看未认证 401 不足以验收，需同时检查正常 cookie 请求与外域 Origin 403。守卫见 `tests/webui-auth.test.mjs`。Session 拆分的独立种子校验方法见宿主台账。

**选择远程主机后记忆工具报 `HOST_UNSUPPORTED` 或 `ENVIRONMENT_UNSUPPORTED`**。用 `ctx.tools.getAll(agent)` 查看编译后定义，核对 `host` 或旧名 `environment` 是否为 `independent`。即使请求头有工具名，宿主也可能丢弃不认识的声明。`lib/tools.js` 的 `compileTool` 同时传两代字段，守卫见 `tests/compact-tools.test.mjs` 和 `tests/tool-schema.test.mjs`。

### 3.15 保存成功但没变 / 字段改不回来（S8 → S2 更新层）

**症状**：面板或脚本报「保存成功」，条目一个字都没变；或字段写错改不回来，唯一补救是归档重写（会改掉 `createdAt` 和 `strength`）。

**落点，可能的原因**：写入侧丰富、更新侧贫瘠——字段只在 `privateRemember` 里赋值，`privateUpdate` 不认；未知键被静默丢弃；派生字段没重算；`layer !== target.layer` 把整个分支挡成 no-op。三条硬口径：① 未知字段必须报错（`unknown memory field: x; editable: …`）；② `accuracy` 由 `peak`/`arousal`/`confidence` 推出，改原料必须重算；③ `layer='short_term'` 重复设置 = **re-arm 截止时间**。字段要同时进 `privateUpdate` 允许表 + `rpc.js` 的 `allowed` + `tools.js` schema；UI 侧 `draftOf`/`saveDetail`/新建表单要能编辑，zh/en 两字典都加键。

**守卫**：`tests/update-fields.test.mjs`、`tests/browser.test.mjs`；确认顺序：`unknown memory field` → `allowed` 与 `privateUpdate` 签名 → `memu_private_update` schema → `accuracyOf` 是否重算。

**新记忆带上旧心情**：先看条目的 `emotionSource`。`session` 表示继承写入时仍有效的心情；`content` 表示正文命中词表；`model` 包括显式中性；`unknown` 表示缺乏证据。技术事实用 `owner=about_project`。排查外部投影或整理串入心情时，用新鲜的负面会话和独立正向事件复测，不能只测过期会话。词表会区分“语气”和“生气”、“不困”和“很困”，仍可能误解反讽。若切域后第一条记忆仍用上一域读数，先区分同一消息重放和新输入，再检查领域或角色变更时会话心情是否已清除。旧记录不会自动重标。参见[情绪模型规范](emotion-model-spec.md)及 `tests/mood.test.mjs`、`tests/emotion-chain.test.mjs`、`tests/inject-guide.test.mjs`、`tests/integration-service.test.mjs`。

### 3.16 弹窗选了「只私有」，侧边栏两个开关还是都勾上（S1 绑定 → S8 展示）

**症状**：新会话弹窗选了「只用私有记忆」（或「只用全局」），确认后侧边栏「使用私有记忆 / 使用全局记忆」两个 switch 仍然都勾着；勾了「记住我的选择」也一样，下次进新会话还是两个都勾。

**落点，可能的原因**：弹窗写了「库」，没写「两个开关」。`initSession` → `state.js` 的 `ensureSession` 在一个还没有 binding 的会话上按**文件夹策略**填两个开关（`policy.useLibrary !== false`），所以任何没被显式写入的开关都会回到文件夹默认值（默认两个都开）。旧 `confirm` 里「只私有」（`auto`）与「选已有库/新建库」三条分支只调了 `initSession`、没调 `setSessionScope`，两个开关就由策略落成 `true`——这就是「选了只私有，侧边栏却两个都勾上」。另一半：高级区块的库单选和卡片共用同一个 `choice`，点一下「选已有记忆库」把整卡答案改写成 `existing`，`confirm` 更没有可写的层。修法：卡片与库选择拆成两个状态（`choice` / `pick`），`LAYERS_OF` 一处定义「卡片 → 两个开关」，`confirm` 的每条分支（含已记住的选择）都以 `setSessionScope(..., ...layers)` 收尾，`createLibrary` 只跟私有层走；`rememberChoice` 的偏好表补 `global`，`rpc.js` 的 `allowed` 与 `state.js` 的 enums 同步接受它——否则「记住」被静默丢弃，`ensureSession` 又会按策略填回两个 `true`。

**守卫**：`tests/new-session-gate.test.mjs`——四张卡各点一遍，断言 `setSessionScope` 收到的 `useLibrary/useGlobal` 与卡片一致；四种「记住的选择」各跑一遍；高级区块换库后卡片答案不变、`initSession` 只带 `libraryId`。手工核对：看 `state.json` 里该 binding 的两个布尔值是否等于你点的那张卡。

### 3.17 同文件夹里某条记忆凭空消失 / 新会话侧边栏空白（S2 可见范围）

**症状**：同一个文件夹（同一个库）里，老会话看得见的某条记忆，在新会话的侧边栏里没有、注入里也没有，工具也读不到；而文件夹里其它记忆一切正常。`index/<libraryId>.json` 里条目还在。

**落点，可能的原因**：这版之前的条目可能被写成了 `visibility: 'session'`（会话级，模型自己填的），而 `sessionId` 指向的会话已被删除——那种条目谁也不是，读不到也改不了，正是「记忆凭空消失」的成因。**该级别已经从代码里删掉**：读到就按 `shared` 处理，`context`（channel/character/world/branch）原样保留，落盘时补 `migratedFromVisibility: 'session'` + `visibilityMigratedAt` 并删掉 `sessionId`。读路径在 `loadPrivateIndex`（`lib/state.js`）+ 迁移规则在 `lib/visibility.js`；没人再写的库由 `lib/migrate.js` 的周期巡检与侧边栏轮询（60 秒节流）重写。

**还有一种「消失」，不是 bug**：条目带着 `context`（例如 `characterId=hero`、`branchId=主线`），而当前会话的 `memoryContext` 是空白或另一套值。宽会话看不到窄条目，这是设计。核对方法：看条目 JSON 的 `context` 与侧边栏「记忆上下文」表单是否一致；只有记忆墙（`browseLibrary`，不带会话）能改别处上下文的条目。

**守卫**：`tests/visibility-migration.test.mjs`（迁移保留 context、读时归一、落盘可证、二次运行幂等、工具面拒绝 `session`、空白作用域跨会话可读 secret、secret 不进自动通道、`context` 仍隔离）+ `tests/context-scope.test.mjs`；手工核对：`node scripts/migrate-visibility.mjs`（默认只报告，退出码 3 = 有老数据待转换，`--apply` 才写且先备份），条目上出现 `migratedFromVisibility: 'session'` 就是升级过。

### 3.18 聊了一整晚，一条记忆都没写（S7 空闲整理 → S2 写入）

**症状**：会话里明明发生了很多事，`memu_status` 的 `inbound` 计数也涨了，但库里一条新条目都没有；`state.json` 里该 binding 的 `lastSleepAt` 停在前一天。

**落点，按概率排**：
- **回合内没有人调用 `memu_private_remember`。** 插件不会每轮自动写记忆——每回合的写入是模型的决定，空闲整理只是兜底。`memu_status` 的 `injectedIds`、`lastInjectedTurn` 正常、`inbound` 计数正常，就说明注入没坏，是「没写」而不是「没读到」。
- **空闲窗口没落在应用开着的时候。** 巡检定时器只在应用运行时存在；应用关掉时结束的对话等不到那次 `runSleepPass`，而用户一回来发消息，`lastTurnAt` 就被顶新了。现在启动后 8 秒会补跑一次（最多 2 个会话），默认空闲阈值也从 8 分钟降到 3 分钟。
- **新回合被评估为「不值得整理」。** `assessConsolidationValue` 只拒绝两种：`lastSleepSeq` 之后没有任何人类消息；或只有一条纯应答（「谢谢」「好的」「ok」，无工具调用）。其余都会进 fork，由整理提示词决定写不写——**写 0 条是合法结果**，不是故障。
- **小尾段被整段历史大小永久拦住（2026-12-11 已修）。** 日志样例为 13097 条历史、134 条待整理、`starved:true`，却在空闲 356 分钟后仍报 `large-transcript-thin` / `low-score`。整理实际只向 fork/worker 发送新增窗口，旧守卫仍按整段历史拒绝饥饿豁免。`private.js` 现在向 `assessWake` 显式传 `windowEvents`；小增量空闲到阈值后可整理，成功回执才推进游标。同段不会重复整理；纯应答/无真人事件仍按原规则跳过，短空闲仍受评分与最少回合数约束。纯回放调用未传 `windowEvents` 时保留整段成本判定。
- **维护子会话误报接纳失败。** `memu-maintenance-*` 的任务提示使用 `source.kind=plugin:dsh-memu-memory, form=notice`，不是待接纳的召回消息。观察器现在只检查 `recall` 和兼容的无 form 消息；真正缺凭据的召回仍记 `proposal-missing`。同一回合的 token 观测若经预设/部署两个监听器重复上报，60 秒内同指标只记一次，指标变化仍保留记录；`actual=unverified` 表示无法从整请求 usage 归因记忆块实耗，不表示模型调用失败。
- **整理失败一直退避。** 看 binding 的 `lastSleepError` / `sleepRetryAt` / `sleepAttempts`。会话被删会得到 `session "…" not found`，现在会标 `sessionGone: true` 并停止重试（以前会每小时重来）。
- **fork 失败被当成成功。** 旧版只等 `whenIdle()`；turn error 也会 resolve，于是 `lastSleepSeq` 被推进。现在 fork 必须继承父 `provider` / `model`（活跃会话取最近一轮 `requestHeader().config`，关闭会话取最后一条 `request/header` 的 `data.header.config`）；没有路由就拒绝创建，报 `cannot inherit the parent model/provider`。`whenIdle` 后还要检查 `turn/end.data.reason.kind === 'completed'`，`error` / `aborted` / 没有 `turn/end` 都返回 `ok:false`，不推进游标，由 `runSleepPass` 记 `lastSleepError`、`sleepRetryAt`、`sleepAttempts` 退避重试。
- **PTC 会话（`run_code` 预设）曾被一刀切拒绝（2026-10-31 已修）。** 旧 probe 看到 header 工具表里没有 `memu_private_remember/update` 就判 `worker-tools-ptc-only` 不建 fork——但 PTC 模式下 header 本来就只有 `run_code`，其余工具走 run_code 程序里的 SDK 绑定，header 名单不承载"能不能写"。现在的口径：PTC 不构成否证（probe 返回 `source: 'ptc-header'`），fork 创建后把 worker 的 5 个写工具（remember/update/link/link_suggest/lexicon_propose）与 3 个读工具（recall/list/lexicon_search）挂进 worker 自己的 agent ctx scope（注册表按 scope 链取可见面，只对这个一次性 worker 可见，整理结束即卸载）；任务书写明 `await tools.memu_private_remember({...})` 的调用形态。写能力探测仍只认 remember/update，不会被 link/lexicon 工具误判。宿主不暴露 agent ctx（记录上没有 `ctx.tools`）时挂载失败只 warn，worker 会按任务书如实回执 `tools-unavailable`，空闲扫描照常退避。证据看活动日志"整理已开始"行的 `detail.probe` 与 `detail.workerToolsAttached`。

**守卫**：`tests/cycle.test.mjs`（空闲阈值、启动补偿、`sessionGone` 只标记一次、寒暄不 fork、失败 fork 必须退避）+ `tests/consolidation-value.test.mjs`（评估边界：插件通知不算人类消息、纯应答跳过、「我不吃香菜」这种五个字的偏好必须留下、`lastSleepSeq` 之后的尾巴才算）+ `tests/consolidation-fork.test.mjs`（继承父模型、失败 turn 不推进 `lastSleepSeq`、PTC 会话照常 fork 且只挂 worker 读写工具、非 PTC 名单缺写工具仍然拒绝）。手工核对：`state.json` 里 `lastSleepAt` / `lastSleepSeq` / `sessionGone` / `sleepAttempts` / `lastSleepError` / `sleepRetryAt` 六个字段。

长会话小尾段及日志守卫：`tests/active-memory.test.mjs`、`tests/consolidation-fork.test.mjs`（13097 事件 / 134 条尾段最终结算且不重放）、`tests/pending-injection.test.mjs`（notice 静默、真实 recall 缺凭据仍告警）、`tests/turn-token-budget.test.mjs`（多监听器去重、变化指标保留）。

### 3.19 人格预设（agent preset）的会话里完全没有记忆（S1 绑定 → S4 注入）

**症状**：完整预设会话中没有记忆锚点或 `memu_*` 工具。先分别检查预设 context 的注入监听、绑定建立与最终工具注册；三者不能互相代替。

**落点**：预设会话的「模型可见插件集」是它自己那份 `cordis.yml` 清单，整棵子树是独立 scope——`agent/pre-step` 只会向自己的祖先冒泡，永远到不了部署级实例的监听器，于是 `ensureSession` 从不执行。`persona` 的 `complete: true` 只是把 system prompt 段剥掉，**不是原因**；所以「把 memu 加进预设」和「改预设的 cordis.patch.yml」都不是本插件该做的事（那是别人的人格插件）。

**人格把提示词吃掉了**：`persona` 的 `complete: true` 会把 system prompt 段整段丢弃（实测 `E:p` 的会话 `system/message` 只有人格正文，但工具链里 `memu_private_*` 是在的）。仅靠 system prompt 段的话，模型有工具却不知道可以主动写。当前版本所有会话统一改为**回合首步用消息投放 `<memory-guide rules="…">`**（`rulesKey` 版本控制，切域/改稿/压缩丢失会替换），并在文末提示「没有 `memu_*` 工具就忽略本段」。

**现在的做法**：`lib/preset-scope.js` 每 10 秒枚举 `ctx.get('agents').list()`，对**不在本插件 scope 树里**的会话（判据是沿 `agent.ctx.fiber` 往上找本插件的 fiber，找不到才算），在它**自己的 ctx**（`raw?.ctx || agent?.ctx || agents.get(sessionId)?.ctx`，`lib/preset-scope.js:71`）上补挂 `registerInjection(actx, { guide: false, guideMessage: true })`（`lib/preset-scope.js:79`）——**首参必须是这个 agent 自己的 ctx**，不是部署级实例的 ctx，否则绑定和注入都会挂错会话。`guide: false` 只表示不注册 system prompt 的 guide 段；规则改由 `guideMessage: true` 在首步用消息投放一次，正文自带「工具列表里没有 `memu_*` 就忽略本段」，所以不承诺预设没有的工具。已挂过的按 agent ctx 记在进程级登记表里，会话消失就卸载；正常会话（同一棵树）跳过，避免注入两遍。

**边界**要分三件事讲：① **注入监听**——补挂到 agent 自己的 ctx 后，锚点与召回上下文能送达；② **guide 投放**——首步一条 `<memory-guide>` 消息，规则变化或压缩丢失时替换，不是每回合重复；正文自己声明「没有工具就忽略」；③ **最终工具面**——由该预设自己的 `cordis.yml` 清单与宿主 scope 决定，本插件**不能**从「有没有列上它」推断出一定有或一定没有。历史观察里同一节既记过「没有工具」，也记过某些预设的工具链里有 `memu_private_*`；**逐预设的工具名单须在目标宿主核实**，核实前不要写成「只有注入、没有工具」，也不要反过来写成「列上插件就一定可用」。真要在没有工具的会话里写记忆，进一次标准会话仍是最直接的办法——但如果该预设确实列了本插件且工具注册成功，记忆可以直接在那个会话里写。预设文件属于它的维护者，不要为了让工具出现去改别人的插件。

**守卫**：`tests/preset-scope.test.mjs`（同树跳过、兄弟树挂上、只挂一次、agent 消失就卸载、子 agent 与无 ctx 的条目跳过、无 `agents` 服务不算错）。手工核对：日志里有 `attached memory injection to preset conversation <id>`，且 `state.json` 的 `sessions` 出现该会话。

### 3.20 鉴权矩阵验证边界

**切库时短暂 403（2026-12-02）**：词典、库浏览、私有复核及导入/导出可选择不同于当前会话绑定的库，不能携带当前会话的 `sessionId` 访问另一库；这些管理操作统一省略会话凭据，由入口守卫与管理 capability 授权。图谱和实体复核带显式会话上下文时，仅原绑定目标沿用该会话凭据，切至其它库使用管理授权。不能通过放宽服务端的会话/库匹配检查来修客户端。旧响应仍由请求代次拦截，防止切换后回写旧结果。

**症状**：本插件页面能打开，但说不清换旧前缀、换请求类型、带不带宿主凭据时会不会被挡；或者为了「修 401/403」在插件里另写一套认证、放行 localhost。

**落点**：唯一入口是 `lib/rpc.js` 的 `registerRpc()`。同一 handler 分别注册在 `/dsh-memu-memory` 与旧 `/dsh-memu` 两个 prefix 上；handler 第一句 `c.connection.requestRejection(req)`，返回非 `undefined` 就原样写回状态并 `return`，之后才解析 URL、读正文、`dispatch`。插件不自己验 token/cookie；**不要**为测试或运行加「localhost 放行」、关闭认证、或改用共享 `/api`。

**已验证（`tests/webui-auth.test.mjs`，2026-10-29，8 条全过）**：

- 两条注册项各取自己的 `handler` 驱动；正式前缀与旧前缀各覆盖 UI（`/ui`、`/settings`）、资源（`/ui-assets/client.js`、`/ui-assets/icon.png`）、POST RPC（`createLibrary`、`getMemory`、`getAttachment`、`exportLibrary`、`importMemories`）、附件缩略图（`/attachment/<libraryId>/<sha256>`）、导出（`GET /export/<libraryId>.zip`）、导入（`POST /import/<libraryId>.zip`）。
- `requestRejection` 返回 401/403 时响应体为 `unauthorized`/`forbidden`；请求体的异步迭代器一次都没有被拉取；`DSH_MEMU_HOME` 下的读/写探针为 0；`state.json`、索引、附件目录快照不变。
- 放行时同一路径仍可用：UI/资源 200，附件缩略图 200 `image/webp`，导出 ZIP 可解出 `memories.json`，ZIP 导入与 `importMemories` 确实写目标库；POST 正文的首次拉取发生在 `requestRejection` 调用之后（调用计数为 1）。
- 附件用损坏的 `*.media.json` 作绊线：放行请求走到 `attachmentThumbnail` 返回 503 `attachment unavailable`，同样的 401/403 请求仍是 401/403，证明拒绝发生在附件池读取之前。
- 非 POST（`DELETE /ui`、`GET /listLibraries`）也先鉴权：401/403 优先于 405。

**未验证 / 边界**：

- **没有真机浏览器凭据测试**：未用真实宿主的 launch token、cookie、缺失/过期凭据及宿主支持的其他拒绝情形跑过；此类认证矩阵应独立完成验证后再报告结果。真机证据不得保存 token/key/cookie。
- 测试直接调用 `webServer.register` 捕获的 handler，**没有经过真实宿主的 HTTP prefix 匹配、URL 解码与静态资源层**；这些属于 `dsh-host-webserver`/`dsh-client-connection`，插件只消费 `requestRejection`。
- 未验证跨站/CSRF、SameSite、代理头（`X-Forwarded-*`）与 WebSocket upgrade；插件不实现额外认证，也不应自行加。
- 未验证 401/403 之外的宿主拒绝形态；当前代码把 `requestRejection` 的数字状态原样写回，只有 `undefined` 才放行。
- 本边界只覆盖本插件路由；共享 `/api`、宿主 HTTP 服务与其他插件路由不在范围内。

**守卫**：`tests/webui-auth.test.mjs`（两前缀各自 handler、401/403/放行、正文零拉取、home 读写探针、快照与附件池绊线）。手工排查时先确认 `requestRejection` 的调用计数为 1，再看拒绝响应体是否只有 `unauthorized`/`forbidden`；不要靠「页面能打开」判断鉴权通过。

### 3.21 日期到点没唤醒会话（S6 注入 → 宿主 schedule）

**症状**：开了 `salientWake='schedule'`，条目明天到期，第二天会话里什么都没发生；或者宿主的定时任务界面里根本没有 `memu:due:` 任务。

**落点**：先确认 `state.json` 里有 `salientWake: 'schedule'`，再看 `kind='wake'` 活动日志的 `detail.stage`（`service / timezone / index / list / cleanup / create / pass`）。

- `service`：查看 `getState().hostSurface.schedule`。当前宿主的 `create/list/edit` 均可用时应为 `global`。服务不完整时仅警告一次，仍可被动注入。若独立运行正常但启动补扫失败，检查 `registerCycle` 是否保留了原插件上下文，计时器子作用域只负责管理回调。
- `timezone`：`salientWakeTimeZone` 留空跟随系统，非空必须是有效 IANA 区。在投递时区，已到或已过投递时刻的当天不补排。
- `create`：`salientWakeHour` 设置为 `HH:mm`，请求中的 `timing.at.time` 必须为 `HH:mm:ss`。`invalid_rule` 不只表示会话归档；时间格式错误、夏令时跳过的时刻或无法检查会话也可能返回它，须查看具体原因。关闭私库、会话归档或子代理会话不排提醒。

**到期条目没有排入任务**。建任务时按当前会话的领域、项目和上下文筛选。定时提醒没有用户追问，`only_if_asked`、`never_say` 和 `secret` 都会跳过。同名 `active` 任务沿用创建时的内容，用户暂停的任务保持暂停。

**已经建了任务但没开口**：投递时宿主须保持运行。按任务 ID 在目标会话日志中找到 `source.kind === 'schedule'` 的到点提醒，核对对应回合的 `turn/end` 和模型收到的标题。`[SCHEDULE CHANGE]` 只是变更通知，不算到点投递。仅有宿主通知时不新增召回、纪念日正文或规则消息（`docs/host-api.md` §6.6）。关闭插件内的提醒设置不会撤销已排任务；可在宿主任务页暂停。若仍启用且符合条件，手动删除后下次扫描可能重建。

**守卫**：`tests/activation.test.mjs` 触发两代计时器注册的真实回调；`tests/salient-wake.test.mjs` 覆盖默认关闭、服务降级、领域与披露、日期和时区、幂等、暂停、清理及错误分类。隔离宿主启动排程与到点投递的实测范围见 `docs/host-versions.md` §13.1。

### 3.22 时效提示没出现（S6 注入）

**症状**：明明召回了一条写于半年前、标题带「最新」的记忆，块尾却没有 `<memory-freshness>`。

**落点**：这条提示是**追加**在已生成的召回块之后的，前置条件少一个就不出：本回合真的有召回（`autoInject` 不是 `anchor-only`、用户文本过 `minUserChars`、命中非空）、`freshnessHint !== false`、至少一条**进入文本的**条目带信号、`turnTokens` 预算还剩得下这一行。三个信号里年龄那条最容易被误判：`owner=about_project` 的工程事实不按年龄算陈旧，年度 `MM-DD` 日期永不过期。计算异常只 `warn`，召回照常（fail-open）。

**守卫**：`tests/freshness.test.mjs`（三信号真值表、缺字段/NaN 不命中、一次性过期 vs 年度日期）+ `tests/injection-chain.test.mjs`（命中出、全基线不出、`anchor-only` 不出、开关关不出）。

**短编号失效或仍显示完整 ID。** `M1`、`[M1]` 只在原会话的原作用域有效。切换作用域后请在当前会话重新检索。跨库命中只能读，不能用短号改写。若新记忆持续显示完整 ID，检查 `lastRecallError` 是否记录 `memory references unavailable`，排查状态文件读写。旧完整 ID 仍可用。守卫见 `tests/short-refs-state.test.mjs` 与 `tests/short-refs-tools.test.mjs`。

### 3.23 实体合并的疑问与风险（S9 图谱）

**症状**：节点图里两个人名指同一个人；或者合并后担心「链接改了、记忆是不是丢了」。

**落点**：候选来自 `suggestEntityMerges`（纯读，同 `kind` + 包含/编辑距离，上限20）。未裁决项使用后台整理的模型、思考强度与执行器，沿用对应会话可见范围；有证据才合并/排除，不确定才 `hold`。人工操作仍须两次点击确认。合并改的是**指向**：来源实体的名字进别名（cap30，超出在回执里明说）、私有索引链接改指主节点、关系快照按端点对重键（冲突保留主节点侧）。**记忆正文与条数不变**，`docs/memory-semantics.md` §8.14 是口径；回执数字来自返回值。

**整理提示额外工具。** `tools.restrict()` 裁剪继承工具，子会话自己注册的工具或根层包含仍可能出现在模型请求里。现在 fork 不再整份挂父预设：插件从父预设里只抽人格行，临时注册一个 `memu-fork-*` 预设，父预设的 bash / 文件 / 搜索 / jobs / cua 行根本不进子组合，创建返回后临时预设立即注销（预设名单前后一致）。派生不可用（宿主没有结构化定义表、父预设没有人格行、注册失败、拿不到注销函数）时退回原「挂父预设的 fork」。`CONSOLIDATION_DERIVED_FORK_UNSAFE` 表示派生 fork 的工具面仍然漏出非记忆工具或无法枚举，本次不派发、自动改走隔离 worker：仍有额外工具时把会话钉在 worker（`derived-fork-extra-tools`），只是验不出工具面时只回退一次（`derived-fork-unverified`）。宿主可能在 agent 作用域另挂 `cua_run_code` 或 `run_code`。是否出现以该会话的请求工具表为准。插件发现这类入口时记录 `CONSOLIDATION_DERIVED_FORK_HOST_ENTRY` 信息诊断；任务书限定只使用列出的工具，不代表宿主已禁止执行其他入口。`CONSOLIDATION_GUARDED_TOOLS` 仍用于非派生 fork：列出被 `tools.guard()` 禁止执行的额外工具名称，若模型仍按继承上下文调用它们并让该 fork 回合 `blocked`，1.6.0 起插件会自动把同一窗口改用隔离 `worker` 重试，并为该会话记住自动回退。没有可用的执行拦截时，`worker-tools-unfiltered` 会在派发前暂停并列出工具名。修复后可手动重试。旧版因此产生的暂停与冻结快照在升级后会重新检查并自动恢复。

**整理已检查但没有新增。** 无库变更时首选 `no_value`，也接受 200 字以内、以明确无新增结论结束的简短检查结果，如「已完成检查，本窗没有值得记录的新内容」。续聊、问题、引用示例或没有落库证据的写入声明不推进游标。

**实体自动裁决失败，将退避重试。** `entity-review-tools-missing` 表示子会话缺少候选或裁决工具，插件会在模型派发前中止。仅提供 `get(name, agent)` 的注册表也会逐个探测。`entity-review-not-settled` 表示仍有候选未能核验已保存的裁决。模型口头表示已处理、改名或候选不再可见都不能证明已完成。暂停的候选仍可在记忆页人工处理，暂停本身不会生成 `hold`，也不影响普通整理的检查点。

**待 AI 处理太多 / 只能逐库找候选**：记忆页默认可看全部库，候选和图谱管理行都标所属库。自动任务服从空闲整理开关，等待对应会话空闲，每批4对、每轮2任务；失败在 binding 的 `lastEntityReviewError` 留信号并退避。同一记忆库的会话共享候选退避，连续三次没有检测到持久裁决就暂停该候选，等待人工处理或证据指纹变化。实体复核 fork 会在子作用域重新验证并挂载 `memu_private_entity_merge_suggest` / `memu_private_entity_merge_decide`；父会话只有 remember/update 工具时，不再误以为实体裁决工具可用。模型未实际保存裁决不能算成功；原 `hold` 的证据未变化时不重复提交，正文/关系证据变化后才重开。侧边栏只提醒人工 `hold`。守卫：`tests/entity-review.test.mjs`、`tests/consolidation-fork.test.mjs` 与 `tests/client-pagination.test.mjs`。

想回退只能靠备份：`lib/backup.js` 的既有导出/备份路径，合并本身没有 undo。

**名称待确认与合并不同（2026-12-11）**：实库有 66 个未确认实体，合并候选却为零，原自动合并任务自然不会消化它们。现在由 `autoReviewAnchors` 单独开启名称复核，默认每轮八项，按逐字记忆证据确认或保留结果；已复核项进入独立「待审管理」的处理记录，可人工确认，证据变化自动重开。关闭空闲整理、关闭自动关联或关闭名称自动复核均暂停派发。binding 的 `lastAnchorReviewError` / `anchorReviewRetryAt` 和活动日志「实体名称自动复核」说明失败与退避。守卫：`tests/anchor-review.test.mjs`，覆盖真实确认回填、无合并候选、持久结果、证据重开、原文校验、类型与置信度、父作用域变化、人工操作优先和开关。

截图中的 channel-qq-workspace「待确认 159」实际由 25 个 provisional 实体、37 个有表面证据的未建实体候选词、97 个纯统计候选词混算而成。在「管理」右边进入全宽「待审管理」，名称确认只显示已有待审实体，134 个提名单独放入候选提名分类；各类可以多选取消，处理记录可恢复。右侧可修改名称/别名/类型，保存提名不会创建实体；批量合并须选择主节点且只接受同库同类型的已有实体。自动复核仍检查未人工编辑的提名。验收由 `tests/client-pagination.test.mjs` 的 159 行夹具、批量部分失败及主节点选择回归，和 `scripts/check-memory-review-browser.mjs` 的中英文桌面截图及真实 RPC 操作共同核对。

**候选不是同一实体**：在节点管理中二次点击“不是同一实体”排除，在已排除列表可恢复；这两个动作可逆，不同于合并。排除保存在本库实体文件，不改记忆或连边，刷新/重启后仍保留。名称或类型变化后旧裁决失效，候选重新出现是预期行为。大库每批最多4096次比较/20对候选，可继续扫描；`totalExact=false` 时只报告已发现数量，不能当作精确总数或零候选。变更后的旧游标或确认签名会被拒绝并重新检查。满1000个有效裁决时先恢复不再需要的排除，不会暗中逐出旧裁决。守卫另见 `tests/entity-merge-review.test.mjs`（真实RPC、重启持久化、改名失效、恢复、上限、完整游标遍历和跨库隔离）。

**守卫**：`tests/entity-merge.test.mjs`（链接全改指、别名并集与 cap、快照重键与冲突取舍、kind 不同/自指/未知 id 拒绝且不写、prune、suggest 真值表与纯读、RPC payload 形状）；授权矩阵见 `tests/webui-auth.test.mjs`。

### 3.24 某一轮失败之后，整个会话再也不出现锚点/日期/未了之事（S4 注入 → 宿主回合失败）

**症状**：逐回合召回正常，但锚点、到期提醒、纪念日或 guide 在失败回合后长期缺席。检查失败消息是否被接纳，以及一次性内容的回滚记账。

**落点**：这些块是**一次性投放**的。`ensureUnifiedGuide` 写 `guideRulesKey`，锚点靠 `ANCHOR_SENTINEL` 进 `injectedIds`，日期/纪念日/未了之事拼在同一条首轮消息里，而记账发生在消息交回决策之后、模型调用之前。宿主随后报 `turn/end`（`reason.kind` 为 `error` 或 `aborted`）——**当时插件不看这个事件**，于是那一次失败吃掉了整个会话的首轮内容。压缩路径（`guideLost` / `reinjectPending`）只管 guide 与锚点的重投，救不了 due/anniversary/open loop。

**现在的做法**（1.2.4 起）：注入投放时把"这一轮消费掉了一次性内容"记在 binding 上（`injectionRollback`：hostTurn + 那批 ids + guide 的 rulesKey + 纪念日/复提名单），同时在内存里留下**本轮那几条注入消息的 id**。判据来自宿主 `agent-loop` 的 `step()`：它在第一次尝试里就把 `decision.messages` 逐条 `append('user/message')` 进转录，**之后**才去连模型——所以插件只要看见自己那条 id 的 `user/message` 事件，就说明这一轮真的发出去了。`turn/end` 到达时：没见过实证且 `kind` 是 `error`/`aborted` → `rollbackInjectionForTurn` 只撤回**那一轮**的记账，下一轮重新投；见过实证或回合正常收尾 → `consumeInjectionRollback` 删掉记录、记账保住，之后一条迟到的旧事件也撤不动它。监听段排在最前且自带 try，不会被别的监听步骤抛错带走；回滚会写一条 `kind:'system'` 的活动日志与一条 warn，不静默。

**边界（重要，别当成万能药）**：这条链只对"请求根本没发出去"那类失败有意义。实测与源码都对得上：provider 配置无效（`INVALID_CONFIG`）在 `prepareRequest` 里抛，那时转录连用户消息都不留——正是需要撤回的情形；而**请求已发出、上游 500 或流式中断**时注入的消息已经在转录里（后续请求会原样重发），撤回只会让下一轮凭空多出第二条规则消息和第二个锚点，所以不撤。实证只在内存里：进程恰好在回合中间重启就查不到证据，此时**宁可漏撤一次也不误投**。逐回合召回本来就不依赖一次性记账，不受影响。

**守卫**：`tests/injection-rollback.test.mjs`（6 条）——失败回合后 guide/锚点/召回 id 全部撤回且下一轮重新投出、`completed` 回合不重复投、`completed` 会消费记录所以迟到的旧失败事件撤不动、注入消息已进转录时 500 类失败保住记账、投放前取消同样撤回、当日纪念日与复提时钟一起撤回。真机侧的复现路径见 `docs/env-and-commands.md` §9.6：让 provider 报 `INVALID_CONFIG` 跑一轮，再看转录与 binding 是否一致。

### 3.25 本地向量模型装不上 / 切不过去 / 召回 400（S4 受管向量 → 模型目录与角色通道）

**安装好了还反复报 `LOCAL_VECTOR_RUNTIME_ABSENT x21`**：先核对事件时间和当前运行时，历史启动复用失败不等于现在仍缺文件。旧版告警聚合时加总21条记录，确认时却只记单条次数，导致提示无法消除；现按同一故障的累计次数确认。启动或「测试本地向量」必须真正收到维度正确、全部有限数值的 embedding 后，才自动解除探测开始之前的历史缺运行时告警；只看到文件、只装好包或失败的健康检查均不解除。新故障仍会重新提示，诊断原始记录保留。守卫：`tests/diagnostics.test.mjs`、`tests/local-vector-service.test.mjs`。

**症状**：设置页里某个模型点不动；或切到 `multilingual-e5-small` 后召回整段没有，日志里出现 `LOCAL_VECTOR_ROLE_REQUIRED` / `LOCAL_VECTOR_MODEL_MISMATCH`；或换了模型后检索明显变差。

**落点**：三条 ModelScope 模型（BGE / MiniLM / e5）与两张 Qwen3 卡片（int8 / q4f16）都只从**固定 commit** 取制品，逐文件 `bytes/sha256` 是硬门槛，所以「下载按钮灰着」先跑 `node scripts/local-vector-verify.mjs` 看报的是 `manifest` 还是 `source`。Qwen3 的导出仓库在 ModelScope 上没有对应条目，默认来源是 hf-mirror、可切 huggingface 源站（同一 commit、同一份 sha256，换源不换向量空间）；注意 hf-mirror 对小文件用 chunked 传输、不发 `content-length`，这条已被当作「未知」而不是 0 处理。e5 与 Qwen3 都是**非对称前缀**模型（`query: `/`passage: `、官方 `Instruct: …\nQuery:`），角色由插件写在发给 worker 的 model 字符串后缀上（`retrieve` → `:query`，`commit` / `list-files` → `:passage`）；这种 profile 对**裸 model id 直接 400** `LOCAL_VECTOR_ROLE_REQUIRED`，绝不"默认成文档"——默认错一边等于换一个向量空间而 HTTP 还是 200。绕过插件的 profile/role 包装，直接向本地 worker 或兼容 `/embeddings` 端点发送裸 model id，就会撞上这条 400，这是设计而不是 bug。

**Qwen3 专属**：它是因果 LM，`pooling=last`（取最后一个非 pad token，opset 21），图导出时**固定 batch=1**，所以一次只能喂一行——worker 的 adapter 本来就逐行编码。int8 与 q4f16 是**两个向量空间**（量化方式进指纹），两张卡各自下载、各自重建，切过去不会复用对方的库。q4f16 依赖 `com.microsoft` 贡献算子域且实测**更慢**（加载 11.4 s vs 2.06 s）。延迟口径：短句一次编码 int8 91 ms / q4f16 110 ms，1520 字 4.29 s / 5.86 s，比另外三个模型慢一到两个数量级——「切换后感觉变卡」先看是不是切到了 Qwen3 卡片，分窗也因此只取 4096（制品支持 32k）。

**换了模型不等于换得对**：MiniLM 是英文模型，中文锚点召回实测弱于 BGE/e5（同一份合成草稿 R@1 0.5455 对 0.6667），"检索变差"先看设置页当前生效的 `catalogId` 而不是先怀疑注入。口径与实测数字在 `docs/env-and-commands.md` §9.5.1。

**运行时下载慢 / 重启后从 0 重下 / 切换没重建**：本地向量运行时和模型是两件制品；两者都已安装并校验通过后，选择模型会立即自动重建。启动代际存在可准入的 `vectorPending`、缺库，或请求模型与当前模型不同，也会自动触发一次受控重建；失败后由按钮显式重试，避免无界重试。运行时下载有 `npmjs` / `npmmirror` 两个源，进度显示 MB/s，支持暂停/停止；已下载分片在 `<runtimeRoot>/.cache/*.part`，换源或重启后按偏移续传。若仍被 `LOCAL_VECTOR_RUNTIME_BUSY` 挡住，先看 `install.lock` 的 pid 是否还活着；进程还活着时不要手删锁。

**模型卡片不显示 ModelScope / 出现 absent / 操作状态不对应（2026-12-11 已修）**：旧界面只在可选来源多于一个时显示来源控件，前三款固定 ModelScope 的模型因此隐藏了来源。现在单一来源也显示为文字，多来源仍可选择。`absent` 显示「未下载」；下载/校验期间禁用重复下载、选择、切换与运行时安装，错误显示「下载失败」与重试按钮；已选待切换模型不再重复提交。更换来源会清除已点过的确认，最终请求明确携带所选 provider。按钮 className 透传后，大按钮尺寸样式也正确生效。守卫：`tests/client-render.test.mjs` 与 `scripts/check-client-browser.mjs --vector-only`；隔离 zh/en 桌面及窄屏截图和报告在 `logs/model-buttons-browser-report.json`，该流程模拟下载响应，不代表重新下载或推理已通过。

**守卫**：`tests/embedding-catalog.test.mjs`（三条目指纹钉死、只有非对称前缀需要角色通道）、`tests/local-embedding-protocol.test.mjs` 与 `tests/local-embedding-worker.test.mjs`（角色解析、前缀确实进推理、裸 id 被拒且没进推理）、`tests/local-embedding-env.test.mjs`（对称模型的 `MEMU_EMBED_MODEL` 逐字节不变）。

---

### 3.26 整理超时（S4 私有整理 → fork 预算）

**症状**：整理提醒里出现「整理超时 · fork f-xxxxxx · timeout：consolidation timed out after Ns」，而对话本身一切正常、库里也可能已经多了几条记忆。

**落点**：整理是一次**会话 fork**。2026-11-02 的真实读数（935 条事件的会话）：开始后 **125 s 才写出第一条**，180 s 到点时只写完 3 条 → 超时；退避重试 131 s 完成。也就是说固定预算对大会话必然偏紧，**不是卡死、不是死锁，也不会丢已写入的记忆**。

**现在（2026-11-05 起）不再把整段转录种进 fork**：每次只种一个窗口（`CONSOLIDATION_WINDOW_EVENTS = 500` 事件，尾部按完整回合对齐），种子只保留真人消息 / 助手正文 / 工具调用与结果，去掉 reasoning、`source.replayState`、`data.stream`、插件召回、运行时上下文、`request/header` 等后台事件；工具结果截断到 1600 字并去重，重复角色卡只留第一份。窗口开头再放一条 `[memory-catalog]` 已有记忆目录（id + 标题 + layer + status），worker 用它去重/合并，不需要为了解旧库再读整段历史。剩余事件留给下一次扫描，游标只在回执对账后前进。

**触发与频率**：默认 `sleepAfterIdleMinutes = 2`；每 5 分钟扫描时还可能因为「pending ≥ 200 事件 / ≥10 个真人回合」的**水位**触发，不依赖空闲。新活动但水位不足时会做一次**探针**（读转录、评估，不起 fork），探针之间至少隔 15 分钟。寒暄 / 无新事件是终态：写入 `lastSleepAt`，下一条真人消息到达前不再重扫。同一快照连续失败 2 次后跳过（`snapshot-failed`），新事件会改变快照哈希，重新获得机会。

**预算**：`consolidationWaitBudget(windowEvents)`，政策 `120 s + 0.35 s/事件`，但下限与封顶齐平为 **600 s**——预算恒为 600 s（10 分钟），不再随事件数缩放（2026-11-15：慢推理模型 + 500 事件窗需要完整 10 分钟余量）。显式传 `maxWaitMs` 的调用方（测试、工具）仍然完全由调用方决定。「整理已开始」日志会写「窗口 N 条 / 父会话 M 条 / 新 F 条 / 还余 R / 预算 Ns」，失败行写「over N events」。**超时仍然不会推进 `lastSleepSeq`**（没有回执就不算整理过），重试只重跑当前窗口（重试窗减半到 250），不会再重读整段历史。

**内置引擎与本地 worker**：当前向量检索不再有常驻 MemU/Python 进程。内置 `node:sqlite` 引擎在进程内打开并按库关闭数据库句柄；本地向量推理由 `lib/local-embedding-worker.js` 的子进程 worker 承担，失败时按宿主能力降级并记录诊断，不阻塞对话。旧 `engine/` 下的 Python 目录只按 §3.8 / §3.49 手动清理。

**守卫**：`tests/consolidation-fork.test.mjs` 的 `the consolidation wait budget scales with the transcript`、`the seed keeps conversation only, renumbers from zero, and strips replay/stream noise`、`a long tail is cut to one closed-turn window with a remainder`、`the same failed snapshot stops re-forking after the failure cap`，以及 `a fork still running at the deadline reports a timeout instead of silence`。

### 3.27 关系图谱：改了引擎没生效 / 外围圆环过大 / 缩到最小节点打架 / 导航被掰竖 / 管理页导出旧画布 / 规则浮层被裁剪 / 圆环变矩形或只剩局部

**连续拖动后连线越来越长（2026-12-01）**：在上一次释放尚未收敛时再次抓取，旧实现将当时已经拉长的边向量作为新的方向参考，再额外允许一次松弛量。原长30的边连续重抓可从42累积到150。现在方向参考长度不超过原始 `baseLen`，松弛上限始终由原长和距离滑杆计算；不移动拖点、不改写弹簧原长。`tests/graph-view-geometry.test.mjs` 覆盖三档滑杆各10次重抓，`scripts/check-graph-elastic-browser.mjs` 补充真实鼠标重抓和当前bundle验证。

**症状**：① 明明改了 `lib/webui/graph-view.js`，页面行为一点没变；② 进入关系图谱、缩到最小、点「重新布局」，节点开始互相顶、位置反复闪；③ 在宿主设置页点「关系图谱」，左侧导航整片变成 158px 竖排；⑤ 拖一个节点只有拖点移动、簇不跟随，或按住拖动时物理突然停下；⑥ 中心花瓣与外围圆环之间留出整圈空白。

**落点**：
- ①**产物不同步**。仓库有两个浏览器产物：图谱引擎 `lib/webui/graph-view.bundle.js`（由 `lib/webui/graph-view.js` 构建）与前端单闭包 `lib/client.js`（由 `lib/client-src/` 构建）。测试可能 import 源码或读产物，所以「测试全绿 + 页面照旧」是这条路的特征签名。改图谱必须先 `npm run build:graph`，改客户端必须先 `npm run build:client`；`npm run check` 比对产物漂移，漂移即红（生产安装没有 esbuild 时构建比对项自动 skip，不算失败）。
- ②**缩放被塞进了物理**。硬分离阈值当年写成 `24 / clamp(viewScale, .06, 5)`：k=.06 时等于命令每对节点保持 400 世界像素，弹簧与斥力在 alpha 落地板后已经没了，于是每帧只剩分离力在互推，整图永远收敛不了。现在阈值只看世界坐标与节点半径（`own = radius + 8`，`minSep = own + other.radius`），重合到 `<.01` 时用 id 哈希给确定方向岔开；`relayout()` 同时重记弹簧原长，否则新位置配旧原长，松手后又拉回一团。`viewScale`/`setScale` 已删——物理拿不到相机才是根本解。
- ③**全屏外壳没分家**。`.dshm-root.is-graph-wide` 是为独立 WebUI 的全屏画布写的，判定要 `standalone && page === PAGE.graph`；只看 page 就会连宿主设置页一起改竖排。
- ④**聚合网格替代了旧圆环，或外圈仍按未压缩的整簇盘半径定位**。大库默认只取 200 个簇，放大后用 bbox 子图替换当前图，服务端／Worker 的网格坐标又绕过 `layoutFlower`，导致节点呈矩形排布且无法缩回完整圆环。经典模式自动拼完授权分页并保留跨页边；最多12簇时外围弧段从中心花瓣实际节点外缘起算，按各簇节点数与节点半径分配弧长并由内向外装圈，不再为压成圆弧后的空簇盘预留大段半径。缩放和平移不换数据，实体和远景点也画圆形；适应全图与最小缩放按实际范围计算，大图可以低于旧的 k=.06。中心簇自身的大规模密集节点仍可能重叠，外围布局不等同于大图自动聚合。管理列表继续有界分页。修改引擎后必须重打 bundle，并在用户手动重启宿主后刷新 WebUI。
- ⑤**拖动范围、刚性位移与手势生命周期**。旧版 pointermove 给后方成员直接叠加位移，加上384节点/8192边截断，导致整块平移和远处分支留在原地。现在统一模拟完整连通分量，pointermove只移动拖点，分支通过按深度变化的形状弹簧与连线延伸约束跟上；松手固定拖点，其余分支释放动能并收敛。以前的普通落点可随下一次拖动牵引，右键锁定点保持不动。密集接触的恢复阶段撤去弱形状力与方向约束，只保留长度上限和硬碰撞，避免弹簧持续把已分开的节点挤回去。稳定时休眠，下一次pointermove唤醒同一会话；诊断中 `localPhysics.dragging/settled/dragBlocked/topologyNodes/maxExtension` 可检查手势、范围和残余长边。`lostpointercapture`不是松手，真正结束事件是`pointerup`/`pointercancel`，窗口监听兜底；取消恢复整个移动日志。固定60Hz积分避免高刷屏加速。守卫：`tests/graph-view-geometry.test.mjs`、`tests/graph-view.test.mjs`、`scripts/check-graph-elastic-browser.mjs`。若仍是旧行为，先重打bundle并刷新WebUI。

**管理列表导出 PNG 仍是旧画布**：管理列表只加载当前筛选的一页，而底层 canvas 保留的是上次图谱视图。管理页不再显示 PNG 导出按钮，导出函数也只响应图谱视图；这样不会把旧画布或一页节点伪装成管理结果。守卫：`tests/client-pagination.test.mjs` 的视图切换与导出边界，以及隔离浏览器管理脚本。

**规则筛选浮层空白或被导航遮住**：浮层原来向触发按钮左侧展开，而整个图谱工作台会裁掉超出容器边界的内容，靠左按钮因此只剩白色空块。现在菜单从按钮左边缘向右展开，限制宽度与高度，并在桌面浏览器检查工作台和视口边界。

**切换图谱后规则筛选计数错误**：关闭规则后切到规则集合更少或为空的图谱，筛选状态会保留，以便同名规则继续沿用；计数只统计当前图谱实际拥有且关闭的规则，避免显示负数或把旧图谱的规则算进去。守卫：`tests/client-pagination.test.mjs` 的 `graph rule counts only include rules available in the current graph`。

**管理列表的长 ID 看起来重复**：列表不再只显示 ID 前八位，而是保留首尾片段，完整值放在悬停提示里。守卫：`tests/client-pagination.test.mjs` 的 `management keeps long node IDs distinguishable and exposes the full ID on hover`，浏览器专项也会检查真实表格行。

**窄屏管理列表的节点名称被截断**：名称列保持单行省略以保护表格宽度，悬停提示显示完整名称。守卫：`tests/client-pagination.test.mjs` 的 `management exposes full node titles when the table shortens them`，浏览器专项确认窄屏夹具实际出现截断。

**没有选中节点时删除按钮仍显示确认文案**：空选择的删除键曾与空的 armed key 相等，按钮虽禁用却显示红色二次确认。现在只有非空目标键匹配时才算 armed；守卫：`tests/client-pagination.test.mjs` 的 `manager delete control stays neutral until a selected node is armed` 和隔离管理浏览器场景。

**管理页把排序值误看成筛选条件**：排序下拉现在在控件旁显示「排序方式」，并继续保留无障碍标签。守卫：`tests/client-pagination.test.mjs` 的 `manager sort selector has a visible label separate from filter controls` 与隔离管理浏览器场景。

**用户侧的取舍**：缩到最小（k=.06）时整图只占几十像素，绘制半径有 2.5px 下限，**屏幕上必然压在一起**，这不是还在打架——判据是「位移是否逐窗衰减到 0」。要真的拉开簇，用「斥力 / 连线距离」滑杆，它们改的是世界尺度。

**守卫**：`tests/graph-view.test.mjs` 的 `relayout cools down and separates instead of shoving nodes forever`（位移逐窗衰减 + 零重合 + 物理拿不到相机）、`a cooled layout stops requesting frames even while motion is enabled`（冷下来零帧，GPU 不再爬升）、`hover keeps its target through 1px jitter at minimum zoom`（命中迟滞）；`tests/client-render.test.mjs` 的 `the immersive graph shell stays with the standalone WebUI`（宿主页保持横排 + 一个入口按钮）。`npm run check` 的 `graph bundle` 拦产物漂移。

经典全图另由 `tests/graph-overview.test.mjs`、`tests/client-pagination.test.mjs` 与 `tests/graph-view.test.mjs` 检查跨页边、自动读完、缩放不换数和超旧下限缩放；`node --import ./tests/loader-register.mjs scripts/check-classic-graph-browser.mjs > logs/classic-graph-browser.log 2>&1` 在隔离数据下验证桌面／窄屏的真实 bundle 与截图。不要为验证自动启动用户的 DSH 或 SnowLuma。

### 3.28 WebUI 开着 GPU 占用高 / 时钟钉在高档 / 风扇转

**症状**：打开 WebUI 后，GPU 在空闲时仍维持高频或高功耗，关闭面板后恢复。检查持续绘制、合成动画与隐藏页面的暂停逻辑。

**落点**（1.3.3 实测，按贡献排）：
- **装饰层的无限动画**。`standalone.css` 的 `.ambient i` 曾是全屏 `filter: blur(74px)` + `will-change: transform` + `ambient-drift 52s infinite alternate`：一个永远在动的全屏模糊层，合成器永远不睡。同族还有 `.brand-icon` 的 `brand-float 7s infinite`、`.sync-pill i` 的 `dot-pulse 2.8s infinite`。实测空闲产帧 ~99fps，`document.getAnimations()` 列出 5 条 running；**图谱页冷却后也照跑**，因为光斑层在整页背后。
- **大面 backdrop-filter**。抽屉遮罩 `.dshm-drawer-backdrop` 的全屏 `blur(3px)`、独立壳的 rail / 卡片 / 抽屉 `blur(16–22px)`：背后只要有东西在动（上一条），这些面每帧都要重算模糊，成本相乘。
- **缩略图轮询**。`GraphStudioMinimap` 曾 `setInterval(paint, 600)`；即使加了「主画布没重绘就不拷贝」的闸门，定时器本身仍常开。现改由主画布 `onPaint` 直接驱动，零定时器。
- 心跳 `useMemoryBeat` **不是**元凶：marker 不变就 return，不会每 2.5s 重渲染（外部猜测的第 3 条在当前代码不成立）。

**现在**：装饰层静态（光斑保留观感、去掉动画与 will-change）；模糊只留在小 chrome（topbar）与 boot 卡（boot 900ms 后移除）；抽屉遮罩改纯色 scrim；缩略图由 `onPaint` 驱动。实测同三态空闲产帧 99fps → **0.2fps（6 秒 1 帧）**，running 动画清单为空。

**验证方法**：使用 CDP screencast 统计空闲帧，并结合 `document.getAnimations()` 检查持续动画。对比相同宿主和桌面负载下的开关面板状态，避免其它进程对 GPU 时钟的影响。

**守卫**：`tests/webui.test.mjs` 的 `the shell keeps no always-on compositor drivers`（无限动画只许出现在 boot；ambient 不许 will-change/animation；backdrop-filter 只许 topbar/boot-card；共享 UI 不许全屏模糊；缩略图不许轮询）+ `scripts/check-idle-compositing.mjs` 真机数帧。

## 守卫索引表

正文只留「症状 + 落点」；拦复发的测试与信号集中在这里。

| 小节 | 症状 | 守卫 |
|---|---|---|
| §3.0 | 注入链路分段 |  |
| §3.1 | 记忆不出现，只剩锚点 | `tests/inject.test.mjs` 断言的是**召回 id**，不是「消息插进去了」；手工用 `{ agent }` 调一次 `privateRecall`，看 `lastRecallError` / `logger.warn`。 |
| §3.2 | 会话打不开：v4 拒收裸 `kind:plugin` | `tests/source-kind.test.mjs` 静态扫 `lib/**/*.js`（无裸 `kind:plugin`、无 `plugin:` 字段、`form` 在 `KNOWN_FORMS` 内、`notice` 必带 `summary`）；改完拿旧会话 `readSession()` 回读。 |
| §3.3 | 记忆变少、整库变空 | `scripts/acceptance-local.mjs` A-3（EISDIR 造 `kind: io`，`kind: corrupt` 由 `quarantine()` 搬走）；看索引目录有没有 `*.corrupt-<ts>`、`paths.readFailure()` 的 `kind`。 |
| §3.4 | 明明写了却少一条 | 同库连续两次写后条目数对不上即可确认；并发用例见 `tests/storage.test.mjs`。 |
| §3.5 | 面板不自动刷新 | `tests/sidebar-beat.test.mjs`；入口是 `memu_status` 的 `sync:` 行——`heartbeat never` = 没有面板在轮询，`last write` 太久远 = 没人写。边界：2.5 秒上限、面板隐藏不轮询、指纹不覆盖正文。 |
| §3.6 | UI 错位 / 样式异常 | `tests/client-render.test.mjs` 逐页渲染（抛错或 `[object Object]` 即失败）、`tests/webui.test.mjs` 静态拦 `ctx.standalone`；UI 改动须重新看图确认。 |
| §3.7 | 提示词改了不生效 / 会话打不开 | `tests/prompts.test.mjs`；看 `loadPrompt` 是否抛错、`prompts/manifest.json` 有没有用户覆盖挡住默认稿、渲染结果里是否残留 `{{变量}}`。 |
| §3.8 | 内置引擎探测失败 / 检索降级 | `tests/sqlite-store.test.mjs`（`node:sqlite` + FTS5 探测、旧表迁移）、`tests/backup.test.mjs`、`tests/environment-check.test.mjs`；排查按 `docs/env-and-commands.md` §9.5。 |
| §3.9 | 待复核的记忆被用上 | `tests/audit-regression.test.mjs` 断言锚点与召回两处都不出现它。 |
| §3.10 | 改了没反应 | `tests/activation.test.mjs`；部署自检用 `lstat` + 一次工具面清点。 |
| §3.11 | 输入框上方冒出整理提示 | `tests/consolidation-fork.test.mjs` 断言 `liveFollowups` 为 0。 |
| §3.12 | 新对话读不到文件夹已有的记忆 | `tests/injection-chain.test.mjs`；看 `state.json` 里该 `scopeKey` 是否已有库、新 binding 的 `libraryId` 是否 `null`。 |
| §3.13 | 注入整段没了 | 看 binding 的 `libraryId` 是否 `null`（刚解绑/删库时常见）；用例见 `tests/injection-chain.test.mjs`。 |
| §3.14 | 日期语义错 / 日期看不见 | `tests/injection-chain.test.mjs`、`tests/tools.test.mjs`（列表行必须与召回同标签）；看条目 `salientDate` 是 `MM-DD` 还是 `YYYY-MM-DD`、锚点行与列表行里有没有 `date=`/`anniversary=`。 |
| §3.15 | 保存成功但没变 / 字段改不回来 | `tests/update-fields.test.mjs`、`tests/browser.test.mjs`；确认顺序：`unknown memory field` → `allowed` 与 `privateUpdate` 签名 → `memu_private_update` schema → `accuracyOf` 是否重算。 |
| §3.16 | 弹窗选了却两边都勾上 | `tests/new-session-gate.test.mjs`（四张卡 + 四种「记住的选择」都断言 `useLibrary`/`useGlobal`，且换库不改层）；看 `state.json` 里该 binding 的两个布尔值是否等于卡片。 |
| §3.17 | 同文件夹里某条记忆凭空消失 | `tests/visibility-migration.test.mjs`（迁移保留 context / 读时归一 / 落盘可证 / 幂等 / 拒绝 session / 空白作用域互读 / secret 不自动注入 / context 隔离）+ `tests/context-scope.test.mjs`；手工跑 `node scripts/migrate-visibility.mjs`，看条目上有没有 `migratedFromVisibility: 'session'`，以及 `context` 与当前会话是否一致。 |
| §3.18 | 聊很久一条记忆都没写 | `tests/cycle.test.mjs`（阈值 / 启动补偿 / `sessionGone` 只标一次 / 寒暄不 fork / fork 失败必须退避）+ `tests/consolidation-value.test.mjs`（评估边界）+ `tests/consolidation-fork.test.mjs`（继承父模型路由 / 失败 turn 不推进 `lastSleepSeq`）；手工看 `state.json` 的 `lastSleepAt`/`lastSleepSeq`/`sessionGone`/`sleepAttempts`/`lastSleepError`/`sleepRetryAt`。 |
| §3.19 | 人格预设会话里完全没有记忆 | `tests/preset-scope.test.mjs`（同树跳过 / 兄弟树挂上 / 只挂一次 / agent 消失就卸载 / 子 agent 跳过）；日志 `attached memory injection to preset conversation`；`state.json` 里该会话出现 binding。 |
| §3.20 | 鉴权矩阵 / 401/403 副作用 | `tests/webui-auth.test.mjs`：两前缀各自 handler、401/403/放行、正文零拉取、`DSH_MEMU_HOME` 读写探针为 0、库/附件快照不变；真机凭据与宿主路由层未验证。 |
| §3.21 | 日期到点没唤醒 | `tests/salient-wake.test.mjs`；活动日志 `kind:'wake'` 的 `detail.stage`（service/timezone/index/list/cleanup/create/pass）就是排查线，`state.json` 里先确认 `salientWake` 真的存下了；缺完整宿主级 schedule 服务时降级并只警告一次。 |
| §3.22 | 时效提示没出现 | `tests/freshness.test.mjs` + `tests/injection-chain.test.mjs`；前置条件（真有召回、开关、预算装得下）少一个就不出，不是 bug。 |
| §3.23 | 实体合并 / 担心丢记忆 | `tests/entity-merge.test.mjs`（链接改指、别名 cap、快照冲突取舍、拒绝形状）；合并只改指向，正文与条数不变。 |
| §3.24 | 失败一轮后锚点/日期再不出现 | `tests/injection-rollback.test.mjs`（6 条：撤回+重投、completed 不重复、迟到事件撤不动、已进转录的 500 类失败不误撤、投放前取消撤回、纪念日复提时钟一起撤）。 |
| §3.25 | 本地向量模型装不上 / 切不过去 / 召回 400 | `tests/embedding-catalog.test.mjs`（三条目指纹钉死、只有非对称前缀需要角色通道）、`tests/local-embedding-protocol.test.mjs`、`tests/local-embedding-worker.test.mjs`（前缀进推理、裸 id 拒且不入推理）、`tests/local-embedding-env.test.mjs`（对称模型 model 串逐字节不变）。 |
| §3.26 | 整理超时（fork 预算） | `tests/consolidation-fork.test.mjs`：预算恒为 600s（0/100/935/5000/非法值都返回 600000），显式 `maxWaitMs` 仍生效，超时不推进 `lastSleepSeq`。 |
| §3.27 | 图谱改了没生效 / 缩到最小打架 / 导航被掰竖 | `npm run check` 的 `graph bundle`（源码与 bundle 逐字节比对）；`tests/graph-view.test.mjs` 的 relayout 收敛、冷启动零帧、最小缩放命中迟滞；`tests/client-render.test.mjs` 的独立外壳归属。 |
| §3.28 | WebUI 开着 GPU 占用高 / 时钟钉高档 | `tests/webui.test.mjs` 的 `the shell keeps no always-on compositor drivers`（无限动画只许 boot、ambient 静态、模糊只许小 chrome、缩略图不轮询）；`scripts/check-idle-compositing.mjs` 真机数帧（空闲 fps > 2 即 FAIL）。 |
| §3.30 | 同一条用户消息每轮注入两次 | `tests/injection-rollback.test.mjs` 的 one-pass 幂等与回滚清标记两条（同一消息 id 只注入一次；回滚后重试重投）。 |
| §3.31 | 旧版 macOS Python 引擎签名错（已退役） | 当前无 Python 安装链；旧目录清理守卫见 `tests/legacy-runtime-cleanup.test.mjs`。 |
| §3.62 | 诊断长期 workers/rpc degraded、旧错误顶住健康 | `tests/diagnostic-report.test.mjs`、`tests/diagnostic-wiring.test.mjs`、`tests/cycle.test.mjs`、`tests/anchor-review.test.mjs`；看条目 `versions.plugin` 与 `lastAt`，别拿旧版本的条目当当前故障。 |
| §3.63 | 1.6.0 增强项（证据层/工作集/外发守护/时间线）症状 | 正文逐条列出；证据层集中在 `tests/evidence-layer.test.mjs`、`tests/derived-evidence.test.mjs`、`tests/observed-evidence.test.mjs`。 |
| §3.64 | 复核费用暴涨 / 未选对话默认全开 / 入站队列满 / 外发误拦 / 诊断红点常亮 | `tests/maintenance.test.mjs`、`tests/anchor-review.test.mjs`、`tests/new-session-gate.test.mjs`、`tests/issue2-chain.test.mjs`、`tests/inbound.test.mjs`、`tests/outbound-guard.test.mjs`、`tests/consolidation-fork.test.mjs`、`tests/diagnostics.test.mjs`、`tests/environment-check.test.mjs`。 |
| §3.65 | 旧向量库缺 `UNIQUE(name)` 导致写入失败或重复行 | `tests/sqlite-store.test.mjs`：补唯一索引保留 id；有重复名时读取最新行，下一次写入清理被取代的重复行与 segments。 |

## 附录 A · 模块地图（原 §2.1）

### 2.1 模块地图

<!-- rpc-method-count: 117 -->

| 文件 | 职责 / 什么时候碰它 |
|---|---|
| `lib/index.js` | 宿主入口 `apply()`：注册工具/RPC/slot、激活日志、探测内置引擎 |
| `lib/inject.js` | 锚点与回合注入、检索门、类人偏置应用、`formatPrivate`/`dateTag` |
| `lib/inbound.js` | 外部人类消息批次协议、排队去重与逻辑时钟；公开 `./integration` |
| `lib/memory.js` | 分层、`decayStrength`、`recallScore`、边缘化、领域过滤、`privateRemember/Recall/Update`（改语义最需小心） |
| `lib/state.js` | `state.json` 与 `index/*.json` 原子读写、合并写、`memoryRevision`/`memoryStamp`、`syncActivity`、`DEFAULT_SETTINGS` |
| `lib/paths.js` | 读失败隔离：`readJsonStrict`、`*.corrupt-*`、写屏障 |
| `lib/tools.js` | 13 个 `memu_*` 工具、输出格式化 |
| `lib/private.js` | 私有整理：当前对话、历史 fork、notice 消息 |
| `lib/curator.js` / `lib/cycle.js` | 全局 curator 与 `pending_review`；空闲整理 pass（过期/降级/晋升/自动整理） |
| `lib/mood.js` / `lib/budget.js` / `lib/snippet.js` | 情绪价与峰值；token 换算（中文≈1 字符/token、英文≈3.4，任何 token 都走它）；注入片段裁剪 |
| `lib/rpc.js` / `lib/client.js` / `lib/webui.js` + `lib/webui/standalone.js` | `/dsh-memu-memory` 的 117 个方法（旧路由别名同一鉴权）；九页设置 + 侧边栏 `MemoryTab` + `useMemoryBeat`；独立壳挂载同一 SettingsPage，不复制实现 |
| `lib/graph.js` / `lib/context.js` / `lib/media.js` | 关系边与实体；说话人/频道/角色/世界线/知情边界；附件采集、缩略图、受保护路由、ZIP |
| `lib/prompts.js` + `lib/prompts/` | 提示词加载/覆盖/恢复/domain 变体解析 |
| `lib/builtin-engine.js` / `lib/sqlite-store.js` / `lib/memu.js` / `lib/memu-config.js` | 内置 `node:sqlite` + FTS5 探测；JSON→SQLite 镜像、FTS 预筛与向量存取；旧引擎只保留元数据识别；embedding/摘要配置与环境文件 |
| `lib/legacy-runtime.js` | 旧 Python/uv 目录预览与二次确认手动清理；不触碰当前向量运行时 |
| `lib/stats.js` | 私有库旁路计数（`written/injected/recalled/archived`，90 天滚动）；读失败只降级页面，不碰记忆 |
| `lib/lexicon.js` / `lib/private-links.js` | 词典条目与 `active/archived` 生命周期、注入行渲染；私有自动关联的旧候选纯函数（统计不再写边） |
| `lib/auto-link/` / `scripts/rebuild-auto-links.mjs` | 确定性判定（confirmed 实体提及 / 字段证据）、suppression、候选队列与旧实体分级；迁移脚本（dry-run/apply，apply 先备份） |
| `lib/freshness.js` / `lib/salient-wake.js` | 时间敏感信号的只读判定（喂 `<memory-freshness>` 提示）；用宿主 `ctx.schedule` 排「到点唤醒」一次性任务（默认关闭） |

## 附录 B · 一次注入的调用链（原 §2.2）

### 2.2 一次注入的调用链

```text
agent/pre-step（source.kind=user, decision=enter, 每回合第一步）
  └ inject.js injectForStep({ agent })
      ├ ensureSession / clamp（文件夹上限 && 对话开关）
      ├ 首轮或压缩后 → 锚点块（pin 40% / core 30% / global 30%，budget.js 换算）
      ├ 之后每回合 → buildRecall（privateRecall + globalRecall，MMR λ=0.72，injectedIds 去重）
      └ 可能 cue（随机侧事件，反环规则见 private.js）
  └ createUserMessage({ content, source: { kind: plugin:dsh-memu-memory, form: recall } })
      宿主自己渲染成可折叠的「上下文注入」行，插件不做折叠
```

长工具回合另一入口：`tool/result.meta.memoryInbound` / 白名单完整协议 / `./integration` → `lib/inbound.js` 有界队列 → 下一次 enter 的 pre-step（允许 step>1）→ 按逻辑消息批次召回。不解析任意日志；协议见中英文 README 外部消息节，回归 `tests/inbound.test.mjs`。

三点容易记反：**注入是新增一条消息、不改用户消息**；**折叠是宿主做的**；**召回为空必须留信号**。

## 附录 C · 数据布局与三条写入铁律（原 §2.3）

### 2.3 数据布局与三条写入铁律

```text
~/.dsh/dsh-memu-memory/
├─ state.json               设置 + 文件夹策略 + 会话绑定（记账字段可合并写）
├─ index/<libId>.json       私有记忆全文（唯一真相源，同步落盘）
├─ index/global.json        全局记忆
├─ memu-unified.sqlite3     JSON 索引的增量镜像 + FTS5 预筛（不替代 JSON 真相源）
├─ libraries/<libId>.sqlite3  按库向量 BLOB（加速层，不是真相）
├─ engine/<version>/        旧 Python 引擎遗留目录（只识别/手动清理）
├─ prompts/                 用户覆盖 + manifest.json（变体 <name>.<domain>.md）
└─ downloads/ logs/ backups/
```

**铁律一：读失败不得当成空数据。** `readJson` 的空 catch 会把 JSON 语法错、`EBUSY`（Windows 杀软/索引持句柄）、`EMFILE` 全吞成 null → `loadPrivateIndex` 给出 `{entries:{}}` → 紧接着一次 load→mutate→save 把整库**原子覆盖成空**，日志一行错都没有。规则：读失败把原文件改名 `*.corrupt-<ts>` 保住、**拒绝后续写入**（抛错让调用方 fail-open）、暴露可见告警。`ENOENT` 不算读失败（首启、新库是正常的「还没有」）。

**铁律二：索引写入按 `libraryId` 串行化。** curator、种子 fork、主 agent 会并发对同一个 `index/*.json` 做 load→await→mutate→save，`await` 边界上后写覆盖前写，丢的是记忆本身。

**铁律三：`state.json` 可合并写，`index/*.json` 永远同步。** 崩一次丢 50ms 的「上次注入到哪了」没关系，丢一条记忆不行。

**两层作用域：文件夹是上限，不是初值。**

```text
文件夹 workspacePolicies[scopeKey] = { useLibrary, useGlobal }   ← 上限
对话   sessions[sessionId]         = { useLibrary, useGlobal }   ← 各自的选择
生效值 = 文件夹 && 对话
```

- **clamp 必须落在四处**，漏一处等于没有：`ensureSession`（绑定）、`setSessionScope`（改写）、注入准入（`inject.js`）、记忆读写（`privateRemember`/`privateRecall`/`globalRecall`）。
- `setWorkspacePolicy` **不改写**已有 binding 的开关（只在打开时补齐缺失的 `libraryId`）：关掉靠 clamp 立刻生效，重开恢复每个对话自己的选择。
- 文件夹两个开关都关 → 新对话**不弹窗、不建库、不注入**，侧边栏显示「没有启用文件夹记忆」。
- 纯读路径用 `peekBinding`/`getSessionBinding`，**不要**用 `bindingFor`/`ensureSession`——后者会顺手建库。

---

## 附录 D · 取 sessionId 的三种形状（原 §6.3）

### 6.3 取 sessionId 的三种形状（务必对照）

| 场景 | 拿到的对象 | 正确路径 |
|---|---|---|
| 工具 `execute(args, exec)` | `ToolExecution`（`agent?` 在**顶层**） | `exec.agent.session.header.id` |
| `agent/pre-step` 的 payload | `{ agent, messages, turn, step, signal }` | `payload.agent.session.header.id` |
| system prompt section 的 `text(context)` | `AssembleContext`，实际是 `{ agent, scope: agent, signal }` | `context.agent.session.header.id` |

`Agent` 自身**没有** `.agent` 字段。把 pre-step 的 `agent` 直接当 `exec` 传给 `memory.js` → `sessionIdOf` 得 `null` → `no bound session` → 被注入路径的空 catch 吞掉 → **每回合召回静默失效**（§3.1）。注入路径必须传 `{ agent }`。

section 的 `text(context)` 能拿到 `context.agent`，所以 system prompt **可以按会话 domain 分层**；但它抛错会炸掉整个 prompt 装配，取值必须整体 try/catch 并回落 `general`。

## 附录 E · 硬规则全文（原 §1）

`AGENTS.md` §1 是这些条的精简版（索引必须短）；**规则 10 的成因只在这一份里**，两边改一处就得改另一处，`acceptance-local.mjs` 的 G-1 会对比。

## 1. 硬规则（不放宽）

1. **不改 DSH 源码**，只用插件、公开 service、RPC、slot；只用公开扩展点。宿主差异一律用能力探测（新方法/字段存在性、返回值形状、逐级回退），不写版本号比较；旧宿主上的可选能力宁可降级并留一行日志，也不 fail closed。流程见 `docs/host-adaptation.md`。
2. **不让主 agent 写全局记忆**：全局只由 curator 写，主 agent 只读。
3. **记忆规则与动态记忆都走 plugin 消息**：当前版本不再注册 system prompt 段；静态 guide 在回合首步以 `<memory-guide rules="…">` 投放（`rulesKey` 处理切域/改稿/压缩丢失），动态记忆走独立 plugin 消息，保护 KV cache 并让注入可折叠。
4. **不每步注入**：普通回合首步注入，记忆块紧跟人类消息之后；长工具回合只在出现尚未处理的真实人类消息批次时追加一次，另有受控的「回合中途补充召回」（默认每回合 ≤2 次、独立子上限并服从同 turn 总额，见 `docs/memory-semantics.md` §8.4）。工具日志、心跳不算人类消息。
5. **不自动删除记忆**：永久记忆移出 = 边缘化；删库必须显式确认；删会话默认只解绑。
6. **内置引擎为 `node:sqlite`，不再安装或调用 Python 引擎**：向量计算走本地 ONNX worker（`onnxruntime-node`）或远程 HTTP `/embeddings`；禁止重新引入 Python venv / uv 自动安装链。
7. **不自动删除旧环境文件**：遗留 Python venv / uv 只经引擎页旧环境卡片的预览 + 二次确认手动清理；升级与启动路径绝不自动删除，也绝不触碰当前向量运行时目录（`downloads/embeddings` 或 `vector-profile` 扫描到的运行时）。
8. **不碰共享 `/api`**：RPC 只走 `/dsh-memu-memory` 前缀（`webServer.register` + `connection.requestRejection`）。
9. **日志与提示词里不放 API key。**
10. **注入失败 fail-open，但必须留可观测信号。** 抛错不许改变宿主的 turn 错误语义（吞掉是允许的），代价是真实故障一起被吞：`inject.js` 若把 pre-step 的 `agent` 当 `exec` 传给 `buildRecall`（正确形状 `{ agent }`，§6.3），`no bound session` 就只被空 catch 吃掉——**每回合召回静默失效、只剩锚点、日志一个字都没有**。所以 fail-open 必配 `logger.warn` + binding 上的 `lastRecallError`（侧边栏可见），单测断言**召回到的 id**，不能只断言「消息插进去了」。**不能靠「没报错就是好了」。**
11. **跑批与复测的输出一律重定向文件**（`> logs/x.log 2>&1`），禁用 `| tail` 管道——管道只留尾巴，故障段不可回查。清理宿主数据必须先确认宿主进程完全退出（活宿主的内存态会回写覆盖清理结果）。
12. **整理快照必须做持久日志交叉核对**：`captureSessionSnapshot` 的活视图（observeSession/readSession）落后于持久日志时，用 `sessionPersistence` + `readColdSessionLog` 冷读并取更长的日志（source `persisted-ahead`）；只信活视图 = 外部追加不可见 → 快照冻结/整理洪水。`host`/`custom` 模型模式也不得探测父会话 route（resume 会把父会话钉成活视图）。成因链与排错路线 → §3.29。
13. **整理 worker 工具面与租约口径（2026-11-15）**：link 两件（`memu_private_link` / `memu_private_link_suggest`）挂回 worker 写面——auto-link 的不确定候选本来就是留给整理回合逐条裁决的，裁掉它们让「模型不做 link 维护」成了结构性缺口；裁决步骤与触发时机写进任务书 `buildWorkerBrief`，工具描述同步加触发时机行，但 `prompts/private-consolidation*.md` 的共享正文**故意不写工具名**（与远程 JSON 路径共用，`tests/prompts.test.mjs` 有 doesNotMatch 守卫）。整理窗 `CONSOLIDATION_WINDOW_EVENTS` 500（重试窗减半到 250），`CONSOLIDATION_WAIT_POLICY` 下限与封顶齐平为 600s——预算恒为 600s，慢推理模型靠加时长而非砍窗；剩余区间留在 pending 由游标推进。整理租约 `beginJob` 的 `leaseMs` 跟随本次预算 +90s 余量，不再固定 15 分钟——走不到超时路径就死的任务（插件重启 / fork 被外力杀）不调 `failJob`，固定长租约让该会话重试一直撞 lease-held；每次整理请求开头 `recoverStaleJobs` 回收过期租约，最迟真死后 ~90s 自愈。召回 no-database（库的向量库不在当前代际 databases 里）是持久状态，`managedRecall` 静默降级 local-only + vector 域诊断记录，不再进 errors 教模型无谓重试。`childEnvironment` 凭据剥离按意图泛化：`*_API_KEY` / `API_KEY` 一律不进 worker 环境，厂商前缀清单追不完（`glm_` 曾漏）。向量代际缺库自动探测：索引非空但不在当前代际 databases 里的私有库 → `getLocalVectorState` 的 `missingLibraries` 显式提示，召回降级分支动态 import 触发 `maybeAutoRebuildVectorGeneration` 每代际自动 force 重建 ≤2 次（幂等护栏：未激活/迁移在途/已在跑/试过 2 次都跳过），把缺库索引补进向量库——静默降级治标，自动追平治本。成因与守卫 → §3.32。
14. **发布版本号必须紧跟 git tag**：当前最新 tag 为 `vX.Y.Z` 时，下一个发布只能是 `X.Y.(Z+1)`，禁止跳号；一个发布对应一个 tag 与一条 CHANGELOG 条目，**绝不把多个提交拆成多个版本连续发布**，也不擅自补写未发布版本的历史条目。推送前核对 `package.json` / `package-lock.json` / `README` / `README.zh` / `CHANGELOG` 版本一致（→ `docs/contributing.md` §10）。
15. **新旧插件升级兼容**：旧数据目录（无新 `state.json` 时沿用 `~/.dsh/dsh-memu`）与旧 `/dsh-memu` 路由继续兼容；旧 `state.json` 缺设置键按 `DEFAULT_SETTINGS` 合并，旧索引缺字段按中性默认值、绝不历史回填；`visibility: 'session'` 读取归一化为 `shared` 并幂等迁移，保留 `context` 边界；旧 lexicon pending、旧全局证据、旧关系快照、旧 `quoteSpan.textHash` 均中性兼容；向量 profile 仅身份不变时接受 metadata drift，身份变化必须重建；不得自动升级/删除旧 MemU venv；每次升级/改持久化字段必读并更新 `docs/plugin-upgrade-compat.md`，并跑 `tests/legacy-upgrade-compat.test.mjs` 与全量验证。

---

## WebUI 403 错误族（2026-11-01）

三个长得不一样、根因同源的错误，都发生在 standalone WebUI 或侧边栏向插件 HTTP 端点发请求时：

| 报错 | 阶段 | 含义 |
|---|---|---|
| `Unexpected token 'o', "forbidden" is not valid JSON` | standalone fetch 拿到 403 裸文本后 `response.json()` 崩溃 | 1.2.2 之前的 403 响应体是裸文本；已改 JSON 信封 |
| `Invalid RPC response: 403` | 信封解析成功但无 `result`，客户端只报状态码不报原因 | 已透传服务端 `error.message`，不再只报状态码 |
| 请求返回 JSON 信封 `dsh-memu-memory/forbidden` | 库级路由授权拒绝（当前态） | 见下方授权模型 |

**库级授权模型（`authorizeLibraryRoute`）**：
- 带 `sessionId` 的请求：持久绑定必须与目标 `libraryId` 完全一致——session A 不能操作库 B；带 sessionId 但解析不出库（空/悬空/非字符串）一律 403（坏凭据 ≠ 无凭据）。
- 不带 sessionId（standalone 管理面）：宿主实现了 `connection.authorizeLibrary(req, { libraryId, operation })` 时严格 `=== true` 才放行（fail-closed）；**未实现时回退放行**（HTTP 边界的 requestRejection 仍是门）——fail-closed 会在真实宿主上把 standalone WebUI 全部 403（本条目的来源）。
- 无 libraryId 的 `browseWall`（"全部记忆库"视图）走同一回退模型；实现了 capability 的宿主可拒绝多库枚举。词典页的「全部词典」（`lexiconList` 传 `libraryId:'all'`）同模型：没有单库目标，带 sessionId 一律拒，standalone 走 `libraryId=null` 的 capability 聚合读；宿主拒绝时客户端退回第一本私有库并禁用该选项（与记忆墙 multiBlocked 同一退路）。
- 全局复核队列：嵌入式会话可读、写需活绑定；standalone 需要 `review.manage` grant（capability 缺席时同样回退放行）。
- 全局词典（`libraryId === 'global'`，§8.16）**不是库级路由**：不能让宿主去 authorize 一本不存在的库，也不能因为会话点名「全局」而不是自己的库就判越权。规则在 `authorizeGlobalLexiconRoute`——带 sessionId 要求会话存在且 `effectiveScope().useGlobal !== false`（全局层被关了这本词典对该会话就不存在）；不带 sessionId 与 `listGlobal` / `removeGlobalLink` 一样由 HTTP 边界把关，不问 `authorizeLibrary`。
- 授权拒绝的 403 是 JSON 信封：`{"ok":false,"error":{"code":"dsh-memu-memory/forbidden",...}}`。

## 跨库召回与全局节点图

- **开了 `crossLibraryRecall` 仍读不到别的库**：候选库必须至少有一个同领域的会话绑定（`domainOf` 相等），文件夹 `useLibrary` 不能为 `false`，库不能归档；当前绑定库自己的条目不参与 domain 过滤。旧条目没有 `domain` 字段时，依赖该库绑定会话的领域匹配。
- **跨库命中在工具里标 `library=…（跨库只读）`**：这是有意的。`memu_private_update` / `archive` / `delete` 仍只解析当前绑定库；要改那条记忆，去它所属的库或记忆浏览。
- **全局节点图是空的**：节点来自 `global.json` 的条目，边只来自 curator 写入的 `links`；没有 link 时仍会显示孤立节点。`suppressed` / `expired` 条目不显示，指向已删除目标的边保留占位节点。全局视图只读，移除边在全局记忆列表完成。
- **开了 `crossLibraryRecall`，词典页却还是只看一本**：这是有意的。词典页与记忆浏览器一样是**浏览面**（选一本看一本），跨库合并只发生在注入与模型检索（`memu_lexicon_search`）里。作用域与过滤口径见 §8.16；页顶的口径说明讲的就是这句差异。
- **另一个文件夹的黑话没被解释 / 全局词典不生效**：候选库要和 §8.15 一样的资格（同领域会话绑定、文件夹没关私有记忆、未归档），条目还要过 `entry.domain`（新词条由 `memu_lexicon_propose` 与 RPC `lexiconAdd` 打领域戳，旧词条无戳随库放行）。全局词典不看跨库开关，只看 `useGlobal`：文件夹或会话把全局关了，`[lexicon · 词典]` 里就没有全局那一行。排查顺序：`memu_lexicon_search` 的头部 `library=… + 全局（，跨库=…）` → 有没有那本库 → 那条词有没有被同词面的私有词条顶掉（私有优先）。
- **跨库命中的词典改不掉**：`memu_lexicon_search` 会标 `home=…（跨库只读）`。写路径只落在当前绑定库，要改那条词就去它所属的库（词典页选那本库，或记忆浏览器）。
- **某本词典坏了会不会整段没了**：辅源（同域库、全局词典）坏掉只降级——`lastRecallError` 里出现 `lexicon: degraded lexicon sources: <libraryId>: …`，其余来源照常注入；主源（当前绑定库）坏掉才整段 fail-open，并按 §3.1 留同一份信号。
- **inbound 路径里词典一坏、整条注入反而没投出去**（旧 bug，已修）：`injectInboundForStep` 把 `let lexiconError = null` 写在锚点段**之后**，而锚点的 `catch` 在它**之前**就赋值 → 撞 TDZ，`catch` 自己抛 `ReferenceError`，fail-open 反把整批注入打死。声明必须在第一次使用之前；决策路径那份本来就写在前面，所以只有 inbound 会撞。改这段时顺手确认声明顺序（口径见 §1-规则 10）。
- **提炼列表里仍有已删除对话**：`listSessions()` 会返回归档或已移出工作区的会话，`sessionCatalog` 现在按 `workspaceRegistry.archivedSessionIds` 与工作区成员过滤；宿主没有 `workspaceRegistry` 时只能过滤 subagent 会话。

## 提炼与词典排错（1.2.2）

- **absorb 一直停在待复核**：三种原因——`curatorReviewMode=review-all`、覆盖率不足（sourceCoverage<0.45 或 unionCoverage<0.60）、簇外重复 ≥0.90。复核队列接受前会校验 target/sources 状态与 updatedAt；并发变化会生成 held pending clone（原提案保留、已提交向量行补偿删除，活动日志可见）。
- **全局 link 没出现**：link 需要落地证据（note 含转录逐字引用），无证据不落边（活动日志 `link rejected`）；每端 20 条上限、跨域只允许 related、rp↔coding 禁止；有向边防环 ≤3。
- **撤销合并失败**：撤销要求合并稿仍 active 且有 `absorbSnapshot`；条目被人工改动过（updatedAt > absorbedAt）会拒绝并给出可读错误——先人工恢复到吸收时状态，或放弃撤销。
- **词典词条没注入**：1.2.2 起见下节「标题卡、词典自动与私有自动关联排错」；旧版本的 pending 词条会在迁移后转 active/archived，不再需要人审。
- **词典提案被拒**：rejected fingerprint 只作为 legacy 墓碑拦截同规范词的重复提案（防每轮重放）；新版本不再由人审产生 rejected。

## 标题卡、词典自动与私有自动关联排错（1.2.2）

- **锚点里为什么只有标题、没有正文**：这是 1.2.2 的设计，不是截断。锚点与本回合召回只放 `[id] + 标题 + 语义标签`，正文在记忆抽屉与 `memu_private_recall` / `memu_global_recall` 工具里。模型需要原文时按标题关键词或方括号里的 id 调工具。标题为空会回退正文前 40 字；如果连回退都没有，才显示 `(untitled)`。
- **同样预算下锚点条数变了**：core≤5 / global≤8 的固定切片已删除，条数由 pin 40% / core 30% / global 30% 的打包预算决定；标题卡比正文短，所以可见条数增加，但 `anchorTokens` 没有被调大。预算仍以 `lib/budget.js` 的模型 token 口径计算，inbound 路径仍减半。
- **词典词条没注入**：按顺序查——是否 `archived`（不注入、不检索，可恢复）；是否 `secret`（不进锚点摘要，但用户点名时 B 通道可解释）；context/knownBy 是否匹配；是否在 30 分钟冷却内；是否被锚点摘要 top8/敏感词单列的名额挤掉。词典没有 pending 人审状态；新词条直接 active。
- **模型说写了词典但没生效**：`memu_lexicon_propose` 命中 archived 词条会返回 notOwned（不复活）；修改敏感字段会被 typed 拒绝；sensitive trigger 只能由用户在词典页管理。检查活动日志/工具回执，不要假设 pending。
- **旧库里的 pending 词条去哪了**：周期巡检（`runVisibilityMigrationPass` → `migrateLexiconLibraries`）把 pending 新提案转 active、敏感转 archived、pending revision 转 archived；rejected 保留为内部墓碑。迁移只写有变化的文件；损坏的词典文件不会被当空库覆盖，报 `LEXICON_CORRUPT` 并保持只读。
- **私有自动关联没写边**：先看设置 `autoLinkMode`——默认 `suggest` 只出候选、不写任何边（v3 迁移默认）。切到 `deterministic` 后也只写两类边：已确认实体的提及、字段证据；统计相似度永远不写。确认入口在节点图页「待确认实体」，确认后会立即补挂提及边。实体仍是 provisional、名字只有 1 个字、记忆已归档/待复核/secret、或命中 suppression 时都不会有边。
- **旧库还挂着一堆自动边**：先跑 `node scripts/rebuild-auto-links.mjs` 看 dry-run（列出 legacy auto 边与旧实体分级计划）；确认后 `--apply`（自动先做整库备份）删除全部 `source:'auto'` 旧边，并为已确认实体重建确定性边；再跑一次 dry-run 应显示 legacy 0。
- **删掉的自动边又回来了**：删除动作会把 `(from,to,kind)` 写进 `index/<lib>.link-suppression.json`（精确 rule + `|*` 通配）；检查该文件是否被手动清掉或从旧备份恢复。命中抑制键的边不会在下次整理/重算时重建。**想主动恢复**：节点图页「解除删除标记」（RPC `clearLinkSuppression`）；deterministic 模式下会顺带全量重算一次，被删的边按现有证据重建。
- **实体确认后没有提及边**：确认只匹配已确认实体的名字/别名；检查名字是否 <2 字、记忆是否 archived/pending_review/secret、实体是否 archived（archived 不可确认）、抑制表是否有同名 (from,to,kind) 键（删过的边会写 `|*` 通配，换 rule 也不复活）、以及 `autoLinkMode` 是否为 `off`（off 连确认也不写）。worker 通过 `memu_private_link` 新建的实体默认 provisional，需要用户在审核区确认。
- **worker 没裁决不确定候选**：`memu_private_link_suggest` 现在只刷新确定性边并返回统计候选卡，不自动连；worker 未调用或证据不足就保持不连（宁漏勿错）。`lib/private.js` 的结算兜底同样只跑确定性判定，不会把统计候选偷偷连上。自动关联失败只写 warn，不影响整理成功。
- **要不要数据库/向量重算**：自动关联只是 `links[]` 元数据，不改正文、不写向量；移除边不会触发重建。实体删除仍按既有规则（有引用时需显式 force，避免悬空）。

### 3.29 长链跑批整库不增长 / 考试大面积「不知道」（S7 整理 → S1 快照冻结 → S3 账本洪水）

**症状**：整理未覆盖已确认事实，库中缺少对应内容，且没有明确的写入失败记录。检查快照是否落后于持久日志。

**根因（2026-11-14 复现实测）**：跑批脚本的 `seed-session.mjs` **直接重写** `session.v4.jsonl.zstd` 追加历史（不走网关 RPC）。宿主的 `observeSession`/`readSession` 都是 live-preferred：会话一旦是活对象，两者都读活视图、不再看持久日志，外部改写完全不可见。把种子会话钉成活对象的是 inherit 模式的 `inheritedAgentOptions` resume 回退；`host`/`custom` 模式本不需要父 route，旧代码却照样探测。于是追加 372 轮后活视图仍冻结在 6 事件 → 每窗恒等 → already-consolidated 洪水 → 游标不推进。**连带**：turn-log 录制器只收 `session/event`，直接改文件同样看不到。跑批侧 `consolidateAll` 又把 already-consolidated 当完成，不校验 `throughSeq`，把可检测故障变成静默腰斩。

`captureSessionSnapshot` 用 `sessionPersistence` 和宿主公开导出的 `readColdSessionLog` 核对外部追加。出现漏读或进度异常时按以下顺序检查。

1. 请求 id、活视图和冷日志的 `header.id` 必须一致。优先使用 `assertSessionHeadersCompatible`，宿主只提供冷读时再逐项核对创建时间、工作目录、父会话、种子标记和委派深度。冲突或缺少 id 时保留活视图，拒绝的结果不进入缓存。
2. 每个存储实例只缓存最近 64 个已验明身份且持久日志未领先的探测结果。以 `sessionPersistence.identity` 区分实例，缺失时回退到服务对象。同一存储、会话头和活视图末序号不变时，外部追加最多要等 60 秒才会被下次探测看见。该窗口只影响冷读，与空闲整理的分钟级冷却无关。
3. `persistedEventCount` 指明实际存储的事件数。冷读和 `prepared` 租约都可能带有临时补齐的 `tool/result` 或 `turn/end`。去掉补齐尾部后只取已闭合回合，核对 `snapshot.throughSeq`。外部追加确实领先时，`observeSession` 和 `readSession` 两条入口均标记 `persisted-ahead`。回归见 `tests/consolidation-snapshot.test.mjs`。

`consolidationModelMode` 为 `host`/`custom` 时不探测父会话 route，避免无意义 resume。跑批的 `consolidateAll` 对 skipped 结果校验 `through >= targetSeq`，连续 3 次落后判定 `stale` 并终止本轮。

### 3.30 同一条用户消息每轮注入两次（第二次召回 0 条）

**补充守卫（2026-12-01）**：仅保留 `turn|key` 的进程内标记仍会在下个回合或重启后重放陈旧原生队列。现在 `selectRecallableInbound` 限定原生条目必须已有真实接纳，或与当前原生人类输入的 id 和规范化内容完全匹配；词典文本也使用同一过滤。已接纳的记忆在 pending 自带 `memoryAdmission`，普通文本不再重复召回，迟到的人类消息可凭本条结果清账，不受新回合覆盖 `lastInboundOutcome` 影响；未展示的图片引用单独保留补投，附件字段顺序不影响接纳。不提前设置 `nativeAdmitted`，不删除未经证明的旧条目，不阻断失败后原始人类输入的真实重试。回归见 `tests/injection-dedupe.test.mjs`、`tests/inbound.test.mjs` 和 `tests/media-injection.test.mjs`。

**症状**：同一用户消息后出现两条相同的记忆注入，召回日志和回合记账重复。检查注入消息身份及 enter/pre-step 路径的幂等判定。

**根因**：宿主对同一条真实用户消息给出两次 `agent/pre-step` enter 决策；插件把每次 pre-step 都当成新的一轮，重新召回。第一次已把候选记入 `injectedIds`，第二次候选全被去重，注入 0 条，同时把 memoryClock 多推一格。

**现在**：`registerInjection` 按真实用户消息 id 幂等（`binding.lastInjectedUserMessageId`）——一条消息只跑一次注入；`turn/end` 失败且注入没进转录时，`rollbackInjectionForTurn` 清掉标记，真重试仍会重投；压缩后的 reinject（`reinjectPending`）不受影响。

**守卫**：`tests/injection-rollback.test.mjs` 的 `the same real user message gets one injection pass when the host emits two enter decisions`、`a rolled-back turn clears the one-pass marker so a real retry injects again`。

**变体（2026-12-01）：第二次注入不是 0 条，而是另一批有正文的召回。** 症状是同一条人类消息后出现两个**内容不同**的记忆块，第二次出现在工具调用之后。日志判据：同一 `sessionId + turn` 有两条 `refs > 0` 的「记忆消息已进入宿主历史」，且两条 `召回 …` 记录的 `request.intent` 不同（例如 `commitment` 与 `general`）——intent 由查询文本分类得出（`lib/text-retrieval.js` 的 `classifyIntent`），两种 intent 说明用了两段查询文本。

**根因**：同一条消息被两条注入路径各投一次——原生首步路径（`injectForStep` step=1，查询用 `contextualQuery`）与 inbound 批次路径（`injectInboundForStep`，查询用批次原文）。两条路径的「已投」记账互相不可见：原生路径把人类消息塞进 inbound 队列时**不带 `nativeAdmitted`**，而 `finishInbound` 只认 `nativeAdmitted === true` 的 `host.user` 条目，于是接纳后条目清不出 `pending`；接纳分支又无条件删掉进程内兜底键 `servedInbound`，下一步就把它当新批次重投。触发条件是时序：注入被接纳早于宿主的 `user/message` 事件（`nativeAdmitted` 原本只由该事件设置）。两次召回都跑在接纳之前，去重表还是空的，所以第二次照样召回满。若第二次跑在接纳之后，去重生效 → 0 条，就是上面的老变体。

**现在**：**不改变「等宿主证明人类消息进历史才清账」这条不变量**（回滚后仍要能重投）。修的是兜底记账：`finishInbound` 现在返回真正出队的 key，`markInjectedRefs` 对**没出队**的 key 保留（没有就补上）进程内 `servedInbound` 标记——这条批次已经投过一次，下一步不能再投；等宿主的 `user/message` 事件到达、条目真正出队时才删标记。原实现无条件删标记，于是「没清账 + 没标记」同时成立，下一步把它当新批次重投。

**守卫**：`tests/injection-dedupe.test.mjs`（记忆消息先被接纳、人类消息事件后到，下一步不得再投第二个记忆块；未接纳的提案也不重投）。该用例把 `dedupeTurns` 设为 0——默认 16 会把第二次召回吃空，把「投了两次」伪装成「第二次 0 条」，缺陷就测不出来。把 `markInjectedRefs` 改回无条件删标记，断言 `the next step must not add a second memory block` 立即变红。

### 3.31 旧版 macOS Python 引擎的 dlopen 签名错（已退役）

**历史症状**：旧版一键安装 MemU 引擎时，受管 Python 与自带 runtime 的 hardened runtime 签名导致 PyPI wheel 中的 `pydantic_core` 动态库在 macOS 被拒载；旧修法是对 venv 内解释器做 ad-hoc 重签。

**当前处理**：该安装链已随 Python 引擎一起退役，当前版本不含 `lib/engine.js`、`lib/managed-runtime.js` 或对应的 macOS 重签逻辑，也不会再下载 Python/venv。升级后若 `engine/` 还留有旧版本目录，按 §3.49 的旧环境卡片流程预览并二次确认清理；不要手工修改当前 `node:sqlite` 运行时。

### 3.32 2026-11-15 联合扫雷：link 断链、整理超时、租约卡死、召回常驻错误（四族）

**S1 「模型不做 link 节点维护（含整理）」是结构性的**：整理 worker 的工具面（`WORKER_WRITE_TOOLS`）
只有 remember/batch/update 三件——link 两件在 1.2.x 裁"从没用过的工具"时被误伤裁掉
（auto-link 的不确定候选本来就是留给整理回合裁决的），提示词写得再好模型也用不了。
修：`memu_private_link` / `memu_private_link_suggest` 重新挂进 worker 面；
`buildWorkerBrief` 加裁决步骤与触发时机（同一事实新版本→连旧条取代；同一人的多条记忆→挂命名实体；
承诺→commitment；互斥→conflict；候选逐条裁决，不许静默留置）。工具描述同步加触发时机行。
**注意**：`prompts/private-consolidation*.md` 的共享正文**故意不写工具名**（该正文与远程 JSON 路径共用，
那边没有工具；工具工作流归任务书）——`tests/prompts.test.mjs` 有 doesNotMatch 守卫，别把工具名写回去。

**S2 整理超时（420s over ~500 events）**：慢推理模型下 500 事件窗稳定吃满旧 420s 预算。
曾一度降窗到 250 止血；2026-11-15 定稿改为**加时长而非砍窗**：`CONSOLIDATION_WINDOW_EVENTS`
回到 500（重试窗减半到 250），`CONSOLIDATION_WAIT_POLICY` 下限抬到 600s 与封顶齐平——
预算恒为 600s（10 分钟），给慢推理模型完整的单窗余量。剩余区间留在 pending 由游标推进，不丢。

**S3 lease-held 卡死**：租约原固定 15 分钟，但预算封顶 600s——走不到超时路径就死的任务
（插件重启 / fork 被外力杀）不调 `failJob`，该会话重试最多撞锁 15 分钟。
修：`beginJob` 的 `leaseMs` 跟随本次预算 +90s 余量（最迟真死后 ~90s 由
`recoverStaleJobs` 回收）；lease-held 错误文案注明自愈时机。

**S4 召回常驻错误 "managed vector generation has no database for library X"**：库的向量库
不在当前向量代际的 databases 里（profile 切换后未重建）——持久状态，每轮召回在同一位置失败，
把 "1 个错误" 常驻挂进召回结果教模型无谓重试。修：`managedRecall` 对 no-database 静默降级
local-only + vector 域诊断记录，不再进 errors；该库向量生成入册后语义腿自动恢复。
空库无需向量诊断或追平探测；判空取上游已加载的完整索引（筛域前），不重复加载索引快照。后续首次写入或补入索引会恢复正常检测，损坏索引的存储警告和写保护、物理全局向量库缺失的错误仍保留。
守卫：`tests/managed-memory.test.mjs` 断言 warn/活动记录/追平调用次数、实际召回 id、跨域与全局边界，以及缓存命中时的 stat/clone 次数。

**S4 追平（2026-11-15 深夜）**：静默降级只是止血——该库新写的条目依然只有索引没有向量。
追平机制：`local-vector-service` 的 `getMissingVectorLibraries()`（索引非空但不在代际 = 缺库；空库不算，写入 enroll 自愈）
+ `maybeAutoRebuildVectorGeneration()`（向量已启用且无迁移在途时自动 `switchLocalVectorProfile({force:true})`；
每代际 ≤2 次、进程内并发闸、失败记 vector 域诊断）。触发点：managedRecall 的 no-database 降级分支（动态 import 防模块环）。
显式出口：`memu_status` 增 `vector_missing:` 行、`getLocalVectorState().vector.missingLibraries` 给 WebUI/RPC。
守卫：`tests/managed-memory.test.mjs`（缺库判定、静默降级与自动追平调用面）。
**S5 childEnvironment 凭据剥离按名单追**：厂商前缀清单漏 `glm_` 等新厂商——按意图泛化为
`*_API_KEY` / `API_KEY` 一律不进 worker 环境（`lib/local-embedding-manager.js`）。

**契约测试同步**：worker 工具清单断言（`tests/consolidation-fork.test.mjs` ×9）与 brief 教学契约
（`tests/consolidation-snapshot.test.mjs`：`link_suggest` 从 `doesNotMatch` 改为 `match`）需要一起更新。
改工具面后先搜测试里的硬编码清单，以当次 `npm test` 与 `npm run check` 的退出码为准。

### 3.33 同一会话整理连续失败后每 5 分钟「snapshot-failed-too-many」循环（2026-11-15）

**症状**：重启后空闲扫描每 5 分钟刷「整理跳过 · snapshot-failed · snapshot-failed-too-many」，同一条日志无限重复；账本 `lastError` 才能看到真因。

**现场根因**：整理 fork 带着设置里的思考强度（如 medium）起回合，模型不支持——
`provider "wb" model "glm-5.3-flash" does not support reasoning effort "medium"`，回合起点即失败（fork-turn-failed）。
同一快照失败 2 次后冻结闸门生效，自动路径永远不再 fork；且冻结日志不带原因。

**守卫**：`effortRefusalOf(failure)` 从失败信息学习「provider|model|effort」，持久化到当前数据目录的 `effort-refusals.json`。最终路由（含 custom 回退）确定后，先应用显式档位，再删除已被拒绝的实际档位；`inherit` 带入的值也检查，不修改父会话 options。fork 与新 worker 共用此路径，失败 worker 退役后重新创建。
拒绝表按文件惰性缓存，写入在锁内重读合并并原子替换；读错或坏格式不当作空表覆盖，写错保留内存待补写状态并告警，同键再次学习或下次查询时重试。干净缓存不重复读取或写入。新 provider/model/effort 组合仍可能首次失败后才学习。
维护复查自 2026-12-16 起也读取同一拒绝表，并按配置/继承值 → `low/medium/high/max/minimal/off` → 省略的阶梯跳过已拒绝或不支持的档位；模型明确拒绝时把组合写回表并返回 `review-effort-refused`，下一次复查自动降档，不再整段卡在 `review-turn-failed`。`off` 同时作为非 off 配置的最后降档候选；用户显式选 `off` 时它是关闭推理的明确意图，模型未声明或拒绝就省略该档，不会擅自改成 `low`。
学习同时清该快照的失败连击；冻结跳过日志带上 `lastError`，避免把配置不匹配误判为转录损坏。
**守卫测试**：`tests/consolidation-fork.test.mjs` 覆盖 fork/worker 在 inherit/custom 回退下真正第二次完成、父 options 不变、跨进程重启读取、I/O 故障恢复、坏格式保护、home 隔离与双进程合并；`tests/maintenance.test.mjs` 覆盖复查拒绝学习、下一轮降档与预先拒绝时跳过。
**用户侧**：重启后下一次空闲扫描即自动解冻；或手动整理一次，或在 WebUI 把整理思考强度改成该模型支持的档位。

### 3.34 整理 fork 的工作目录失效与权限边界

**症状**：`working-directory: directory does not exist` 表示父会话保存的 cwd 已失效。`turn ended blocked` 则必须结合宿主拒绝原因诊断，不能仅凭该状态认定为无人审批。

**处理**：默认 fork 执行器保留仍存在的 cwd，不存在时回退 `dataDir()`；持久 worker 执行器不在这一兜底的覆盖范围内。工具仍在派发前尝试完整白名单及核心写工具白名单，宿主缺能力时保留原有降级语义。

**权限边界**：不自动设置 `danger-full-access`，始终保持宿主原权限。工具限制缺失或失败不能成为全权限运行的理由；记忆整理用途本身也不代表已授权 shell、文件等继承工具。

**守卫**：`tests/consolidation-fork.test.mjs` 覆盖有效 cwd 保留、失效 cwd 回退，以及工具限制成功、缺失、两次抛错时均不调用权限预设覆盖；`RUNTIME_STATE` 的行号契约由诊断测试核对。

### 3.35 新会话点稍后后不再询问 / 首条消息抢先创建隐式绑定

**症状**：「稍后 → 切走 → 新建」复用同一空白会话却不再询问；或 cwd 尚未到位时首条消息先发出，注入创建隐式绑定后失去领域选择机会。

**处理**：`NewSessionGate` 以首次非空会话列表建立历史基线，只给本次观察到的空白会话和此后新增的会话保留待答资格。首条消息导致 `blank=false` 不会丢弃资格；初始已有内容的历史会话无论已启用、关闭或没有绑定都不追问、不静默改写，子代理也不询问。`domainSource:'chosen'` 表示显式领域答案，「稍后」只抑制本次停留。RPC 失败按 1、2、4 秒递增、最长 30 秒自动重试，重新进入立即重试，离开或卸载取消定时器与过期响应；错误经 `logClientEvent` 写入活动日志，日志通道自身失败不阻断重试。

**通道或其他插件强开会话**：`dsh-channel` 通过公开 `agents.create` 传 `cwd/agentPreset`，真实 QQ 消息使用 `{kind:'user', channel:'qq'}`；新增会话在 UI 首次看到时往往已经 `blank:false`。基线建立后新增的会话仍走询问/记住的范围；已在历史基线中的会话保持安静，不能只凭无绑定或 `domainSource:'auto'` 就重新询问。注入只记录消息来源的通道名，不复制 chatId、不改角色边界、不自动建库；明确通道来源默认 General，RP 预设/目录仍优先，只修复自动推断的旧 Coding。修复同时推进 scopeGeneration 并在当轮重置分域的一次性投放，避免旧领域提案或锚点沿用。`setSessionScope` 记录 `scopeSource:'chosen'`，记住的新会话默认值不能覆盖本会话的明确开关；文件夹两层关闭直接跳过询问，不把文件夹上限写成会话退订。侧栏仅在文件夹两层都关时显示「文件夹未启用」，单个会话退订显示可在下方开启。

**守卫**：`tests/new-session-gate.test.mjs` 按依赖变化执行 effect 清理，覆盖首条消息/cwd 竞态、非空白未答会话、记住的范围与明确开关、重试退避、迟到响应和选择保留；`tests/state.test.mjs` 覆盖通道识别与自动领域修复；`tests/issue2-chain.test.mjs` 交叉验证真实入史的领域指南、召回 ID 及域/角色排除；`tests/client-render.test.mjs` 验证文件夹/会话关闭提示，不代替客户端交互验收。

### 3.36 整理提醒展开后标题消失 / 跳转按钮被裁掉

**根因**：语言表重复键曾把短状态标签覆盖成长通知模板；固定双列加不可收缩时间和按钮，在 320px 英文侧栏中仍超出行宽，行级裁剪只是把按钮藏掉。

**处理**：短状态与长通知使用独立键，同表重复键由 `check-i18n` 拒绝。提醒列按最小 240px 自适应堆叠，会话身份与时间/操作分行；标题省略号并提供全文 tooltip，错误正文两行截断，操作行不裁剪。

**守卫**：`tests/client-render.test.mjs` 校验展开/跳转/清除及响应式结构；浏览器需验证中英文 240–900px、折叠/展开、长标题/无空格错误文本，并实际点击跳转和清除，不能仅断言外框无横向滚动。

### 3.37 强词法命中被偏置埋没 / 样板误触发断层折减

**根因**：RRF 名次归一弱化词法原始分差；仅以完整消息词法分判断层又可能把回复样板当主题。折叠代表若丢失词法证据、或跨库去重后仍使用已删除条目的 topLex，会错误处罚最终候选。

**处理**：`lexical` 保留原始查询分值，`lexicalEvidence` 对可识别的转录头和纯回复风格指令单独计主题证据，不改变语义请求；清理保留标识符、URL、小数与换行，日期加权不计入主题证据。断层门槛仍为 ≥24 且 ≥第二名4倍；系数取 `max(零证据底线, sqrt(证据/topLex))`，少量词法证据不会更差。只有最终保留的候选参与判定；同事实代表继承词法证据和每路最佳 rank。跨库按复合 `[libraryId,id]` 身份合并（§8.15），两库同 id 是两条事实、各自持有统一语料里的证据，不互相借用；外库强命中是真实候选而不是被替换掉的幽灵。

**单次折减**：库内、跨库和有效候选阶段都保留 `fusion.rawRetrievalScore`。外层从未折减排名重新融合，有效候选过滤后重算一次，不把前一阶段系数连乘。`fusion.lexicalDominant`、`lexicalDominantId`、`lexicalDiscount`、`dominanceStage` 以及结果的 `fusion.lexicalDominance` 显示触发来源和实际系数；被过滤条目不能继续施加折减。

**守卫**：`tests/hybrid-recall.test.mjs` 覆盖精确公式、连续底线和折叠证据；`tests/managed-memory.test.mjs` 覆盖真实 BM25 样板/语料变化、QQ 包装、披露过滤、同 ID 和双层排序；真实数据只在临时副本上回放。启发式仍不能保证所有语言与任意样板的语义理解；稀疏语料中接近触发下限的词法领先者，仍可能被强度/首因/峰终偏置反超。测试里的同龄条目使用一致时间戳，避免机器负载改变末尾加成；这不是取消现行偏置，也不是该排序限制已被修复。相关度与偏置边界需后续独立评测。

### 3.38 recall 精确 id 正文分页与显式数量

关键词搜索返回短片段并标出截断状态；精确 id 或唯一前缀默认读取脱敏正文页，`view=snippet` 可保留片段。`limitChars` 为 1–8000 码点、默认 2000；续页 `offset>0` 必须带正文 SHA256 `revision`，修改后报 `MEMORY_CHANGED`，越界与合法空页分开。私有 `libraryId` 只能来自允许库集合，不能用于任意定向搜索；归档/被替代状态不开放，全局维持原有自动/领域资格。

成功的精确首段读取计一次 accessCount，续页不重复；正文 SHA256 不受使用记账影响。带图条目返回附件引用，用 `action=attachment` 直接取原图路径，失败或缺件不计使用。词典 query 记账在资格过滤与跨源去重之后，不能为未返回的异域/低优先级重复项计数。

显式搜索 `topK` 限 1–20 行，日期/实体/冲突意图只扩候选；冲突另一版以来源关系指针表示，不能静默多返回正文。自动调用按设置限制事实组数，近期 scope/library/id 与内容版本在相关度筛选后、MMR前排除；冲突整体打包，预算不足不输出单边确定事实，原 token 预算不变。`tests/tools.test.mjs`、`tests/snippet.test.mjs`、`tests/recall-intent.test.mjs`、`tests/inject-conflict.test.mjs` 校验读取、码点、版本、来源和行数。

### 3.39 worker 准备、完整包计量与未知 usage

种子 API 与 compactSeed 仅属于 fork 分支；worker 用无种子创建，不因缺 buildForkSeed 被提前拒绝。两路 cwd 必须为目录，失效时选择插件数据目录，恢复句柄的死 cwd 则退役换新，仍不改宿主权限。

`measurementVersion=2` 计入真正 followup 文本及分隔符、收尾包、助手正文、JSON 工具参数与 PTC 顶层结果；按 session/event/call 身份避免重放计量。完整包不符合既有字符预算时最多重建一次，首包仍超限明确 `packet-too-large` 保持 pending；旧计量 epoch 下次 acquire 保守退役。

`assistant/message.data.usage.inputTokens` 是非缓存输入，缓存读写单列；总输入仅在三项都已知时相加，推理不重复加入输出。任一请求缺字段时汇总保留 null；参数无法序列化时计量告警且估算值保留未知。估算 token 使用 budget.estTokens，只报告估算，不改默认字符/窗口/TTL 上限或宣称费用节省。`getConsolidationFeed` 只返回精简数值，不返回参数或包正文。

守卫：`tests/consolidation-fork.test.mjs`、`tests/worker-lifecycle.test.mjs`、`tests/consolidation-feed.test.mjs` 覆盖依赖分支、目录、恢复/退役、完整包、超限、JSON/PTC、usage 与迟到事件；真实服务商和成本对照仍需单独验证。

### 3.40 整理达到输出 token 上限

生产整理不会使用性能脚本的 1200/4096 测试上限。继承模式使用父会话当前显式的 `maxTokens`（路由一致时不被旧请求 header 的预算压住），否则保留最近已生效请求的预算；未提供时由宿主 `resolveModelInfo.defaultMaxTokens` 或 SDK 默认决定。这不是模型最大输出能力，宿主配置尚未生效到父会话时也不能把新默认当成已生效额度。不能因为某次测试不足就静默提高用户额度。插件的 `medium` 设置也不等于直接 API 未指定档位时的模型默认思考；模型不支持该档时仍走拒绝学习与降档。

宿主将输出截断映射为 `turn/end.reason.kind=max-tokens`，该响应里的工具不会执行。插件返回 `model-output-limit`，保留 pending，不推进已检查游标；失败 worker 保守退役。错误提示需调整宿主输出预算或选择模型支持的思考档，也可能涉及剩余上下文。已落库的部分写入不撤回，但不能据此结算整窗。持久 worker 的公开 AgentOptions 与新窗口要求不一致时，在等到 idle、补齐迟到计量后换新并交接，不能继续沿用旧实例的输出额度。

同配置连续失败仍按上限暂停，防止无休止付费。输出失败保存不含凭据的执行指纹；输出上限、路由或思考配置改变后，下次允许检查时恢复同快照的受控重试；暂时读不到模型元数据不能伪装成配置改变，不把暂停标成已结算。缺指纹的旧输出失败只获得一次建立新指纹的机会；无法公开观测的上游变化仍可显式手动重试。守卫位于 `tests/consolidation-fork.test.mjs` 与 `tests/consolidation-ledger.test.mjs`，覆盖 fork/worker pending、无变更暂停、父输出限制及宿主默认限制变化后的恢复。

### 3.41 隐藏记忆干扰召回与必写候选误结算

**症状：** 新增当前会话不可见的记忆后，原来能召回的可见条目消失；或同日不同事件、否定相反的记忆被当成已经覆盖，必写候选没有顺延。

**落点：** `lib/memory.js` 的私库纯词法与混合召回词法支路在建 BM25 语料前应用会话、自动资格、披露与说话人过滤。只在最终排序时过滤会让隐藏条目污染词频，甚至触发高频词裁剪。显式精确 id 读取维持原资格规则；全局路由不扩大可见范围。`lib/private.js` 的 `candidateCovered` 不能仅凭日期相同或两个相邻字片段就结算候选。

**守卫：** `tests/recall-corpus-eligibility.test.mjs` 用隔离临时库覆盖纯词法、成功的混合路径与向量故障回退，加入 secret、错角色、never_say、only_if_asked 条目后，可见命中保持不变，并保留精确 id 读取。`tests/consolidation-fork.test.mjs` 覆盖同日不同事件、极性相反、动作改变、数值改变及日期单独命中等反例，并保留真实改写正例。`scripts/recall-bench.mjs` 的 `recallAt3` 是任一预期条目命中率；新增 `allExpectedAt3` 要求前三名包含所有预期 id，避免冲突题仅命中一方就被误读为完整覆盖。

### 3.42 全局记忆生命周期管理面

**症状：** 全局块没有多选/归档/删除按钮（1.3.12 前的旧版）；或归档后全局记忆仍被召回；或带 `sessionId` 的全局写被拒/越权；或合并稿、活跃合并的来源被永久删除后撤销合并悬空。

**落点：** 全局生命周期走既有 `archiveMemory` / `updateMemory` / `deleteMemory` 加显式 `scope:'global'`（`lib/rpc.js`），鉴权与全局复核队列同口径（`authorizeGlobalReviewRoute`：embedded 要活绑定，standalone 走 `libraryId=null` 的 `review.manage`）；`scope:'global'` 与 `libraryId` 同现在鉴权层就拒。`lib/memory.js` 的 `globalSetStatus` 只改 status（召回/锚点/注入统一过 `isMemoryEligible`，archived 立即排除，不动向量行）；全局 `updateMemory` 只接受 `{status:'active'}`。`globalDelete` 只开放 archived/suppressed/expired + 显式确认 + 删除前 `backupDatabases`，单事务级联清他条 `links[].to` 与 `duplicateOf/relatedTo/conflictingWith/supersededBy/absorbedBy`；带 `absorbedFrom` 的合并稿与活跃合并的来源拒删。前端：记忆墙全局块多选与私有同权（`lib/client.js` MemoryWallPanel），抽屉全局条目内容只读但生命周期按钮齐全，全局记忆页每条带归档/恢复/两段删除。

**守卫：** `tests/global-lifecycle.test.mjs`（归档即排除召回/恢复即回来、状态机边界、内容补丁拒绝、删除级联与合并守卫、管理视图仍见 archived、私有路径回归）；`tests/webui-auth.test.mjs` 的「global lifecycle」凭据矩阵（活绑定/悬空会话/作用域冲突/review.manage 四态）；`tests/client-render.test.mjs` 的全局块多选批量归档与抽屉两段删除（注意 harness 的 hook 游标全局递增：同一棵树只能 walk 一遍）。

### 3.43 全部库图谱缺绿色实体与域筛选

**症状**：选择全部库后，后面库的绿色实体不见，或大库只剩记忆节点。

**原因与修复**：旧接口每库先取 200 个节点，实体排在记忆后；前端合并时用裸 id 去重，画布又把合并输入截到 200。现在私有图谱无焦点浏览显式传 `offset` 分页，按返回的 `nextOffset` 读完；跨页边保留端点，跨库显示 id 由库和原始 id 组成，管理操作仍用原始 id 写回所属库。画布不再重复截断输入。旧接口默认页上限与焦点邻域仍保留，分页不扩大会话可访问库。读取失败会显示库名，不再静默吞掉。

**切到全部库很慢**：经典画布过去从200条开始、第二批才放大，且4项缓存让十库每轮相互淘汰；分页还重复打开持久邻接并读磁盘边表。现在经典首批最多3000条、直接复用 canonical 模型 CSR，跳过无收益的磁盘邻接；两种图缓存改为最多32项，48MiB/16MiB字节预算不变。管理列表仍按60条分页。`scripts/bench-all-libraries.mjs` 和 `scripts/check-classic-graph-browser.mjs` 分别覆盖服务端十库性能与浏览器十库完整加载，结果边界见 `docs/graph-scale.md`。

**筛选**：顶部域输入框可输入完整自定义域，或选择已有域；NFKC、首尾空白和大小写规范化后精确匹配，清空显示全部域。缺失域按 `general`，实体随匹配记忆出现，图与管理列表共用结果。仅更改大小写或空白不会清空画布。

**守卫**：`tests/graph.test.mjs` 覆盖分页、跨页边、域与权限；`tests/client-render.test.mjs` 覆盖 204 节点跨库分页、同 id 隔离、域切换、原始 id 编辑与部分失败；`tests/graph-view.test.mjs` 覆盖超过 200 节点的尾部实体与实际 bundle。改引擎后执行 `npm run build:graph`。

### 3.44 自动实体把词语片段当成人名

**症状**：自动整理或候选队列出现「忆组件」「主人一」「人一」「主人一说」等被截断的人物节点；无效的关联请求报错后还可能留下孤立实体。

**原因与修复**：旧候选提取把完整引号或名字引导后的文本再次拆成 n-gram，内部片段也继承表面证据。新候选只给完整称呼背书，并过滤没有独立边界的子片段。模型通过 `memu_private_link` 创建未知实体时，来源记忆本身必须包含完整引号、名字引导加右边界、或两侧分隔的名称，link note 不算来源证据；先校验来源、边类型、理由、置信度和数量限制，再创建 provisional 实体，普通参数错误不再遗留孤立节点。既有实体和别名仍可复用，手动创建与已确认实体的提及匹配保持原规则。

**守卫与旧数据**：`tests/tools.test.mjs` 覆盖四种碎片、虚构理由、Latin 子串、完整姓名/昵称/别名与失败不留节点；`tests/auto-link-candidates.test.mjs` 覆盖完整表面、内部片段和派生缓存，以及「窗口片段不提名、但整段就是两字的名字（`星港`）必须留下」。

**1.4.0 起，存量碎片按可证明性分两档处理**（此前本节写的是"不改写现有实体"，那条口径作废）：

- `attested`（可证明）——两种情形之一：同组片段能**首尾重叠**拼成一个更长的名字，且那个名字**在该库正文里真的出现过**；或短名在全库正文里的**每一次**出现都在某个更长名字里面。这类在升级后的第一次启动自动合并（写入前先做图备份），合并只走 `lib/graph.js mergeEntities` 那条既有级联：别名并集、`links[].to` 改指、`evidence.entityId` 改指、继承 confirmed、记忆正文一字不动。落点 `lib/entity-repair.js` + `lib/index.js:runEntityRepairPass`。
- `similar`（只是相似）——编辑距离 ≤2 或名字核重合。**一律不自动合并**：`顾清欢` 与 `顾清悦` 就是被编辑距离撞到一起的两个不同称呼。这类同时在节点管理的待处理入口和诊断报数；可逐对合并、确认不同后排除或恢复候选。诊断修复按钮仍只处理可证明的碎片（`MANUAL_REPAIRS` 里的 `merge-entity-fragments`，绝不进 `SAFE_REPAIRS`）。

四条必须记住的边界：

1. 「主人一」「人一」这类**不能仅按字符串判定**——先要正文证据。所以判定用的是覆盖性（每一次出现都在长名里面），不是包含关系本身。
2. `mergeEntities` 末尾的 `pruneOrphanEntities` 是**全库清扫**，会删掉任何没被引用的实体，包括本次修复没碰的。`entity-repair.js` 因此先读快照、合并后把计划外的行原样写回；守卫用例 `tests/graph-cascade.test.mjs`「the merge cascade never deletes an entity the repair did not plan to touch」。
3. 备份失败就**一个字节都不写**，`state.cycle.entityRepairVersion` 保持未写，下次启动再试（诊断记 `ENTITY_REPAIR_DEFERRED`）。只有完整成功后才只跑一次，第二次返回 `skipped:'done'`；关掉 `autoRepairEntityFragments` 则连可证明的也不动。跨库与全局↔私有的归并仍然不做（`docs/memory-semantics.md` §8.16）。
4. 大库超过同步证明预算，或存在未读/损坏库时，`partial/deferred` 是明确的未完成，不是无候选：整轮不备份、不合并、不标完成。转到图管理按批核对；不要反复点诊断批量修复期待它绕过预算。具体256实体、3000正文及重建上限见 `docs/memory-semantics.md` §8.14。

命令行等价物：`node scripts/entity-dedupe.mjs`（默认 dry-run，完整规划后的 `--apply` 先备份；`--include-similar` 才把相似候选一起交给人批量决定）。规划未完整时明确退出2，即使有 `--apply --include-similar` 也不备份或写入。

### 3.45 诊断页：插件内部到底哪儿坏了（1.3.13 起）

**症状**：召回突然降级成"只有关键词命中"、写入报 `VECTOR_PROFILE_MANIFEST_CHANGED` / `the local embedding worker exited before it became ready`、整理任务一直说 `the consolidation lease could not be persisted`，但设置页一切正常、活动日志里只有一行警告。

**落点**：这类故障以前**没有出口**——`logs/activity.jsonl` 记的是流程（谁在什么时候召回了几条），而"哪个文件坏了、能不能修"无处可看；活动日志里那一行 `logger.warn` 还是被 `fail-open` 吞掉之后的残渣。2026-11 这三类真实故障就是这样坏了 9 天才被发现（同一句 manifest 报错在活动日志里出现 661 次，最早的 2026-11-12）：

| 症状 | 真实根因 | 诊断里的 code | 修复动作 |
|---|---|---|---|
| 召回降级 661 次 | catalog 的 `runtime.sources` 加了国内镜像元数据，摘要却把整个 `runtime` 算进身份 → 向量空间被误判为"制品清单已变" | `VECTOR_PROFILE_MANIFEST_CHANGED` | `resign-vector-profile`（重签摘要，不动 25 条向量） |
| 写入/召回报 worker exited | `vector-active.json` 的 `runtimeDir` 指向一个已不存在的 UUID 目录（`onnxruntime-node` MODULE_NOT_FOUND，而这行 stderr 被旧代码 `() => {}` 丢掉了） | `LOCAL_VECTOR_RUNTIME_UNAVAILABLE` | `repoint-runtime-dir` |
| 整理 84 次 `lease could not be persisted` | `consolidation.json.lock` 是 0 字节（写锁时崩在 `writeFileSync` 之前），旧 `withFileLock` 把锁内容当 pid，`Number('')===0` 永远进不了清理分支 → 每次都等到超时 | `DSH_MEMU_STORE_BUSY` | `release-stale-locks` |

**现在**：
- **诊断页**：设置 → 诊断（`#/settings/diagnostics`），或独立 WebUI 的「诊断」。上半张是**环境自检**（数据目录可写 / 遗留锁 / 内置 `node:sqlite` + FTS5 / 旧引擎元数据 / 向量 profile 摘要 / 向量运行时 / 模型目录 / embedding worker），每项给状态、证据、怎么办，能自动修的给按钮、破坏性的标"需手动"；下半张是**诊断记录**，按 level 与关键词过滤，`detail` 里是结构化证据（脱敏后的 stderr 尾巴、路径、changedFields），可整页复制。
- **主页启动弹窗**：启动引导自检发现 error/warn 级问题时，主页顶部弹一张卡（最多 4 条，按 code 汇总"×N"）。点"稍后"或"打开诊断"都会 `acknowledgeDiagnostics`，**同一问题不再天天弹**，只有再次发生（count 增长）才重新提醒。
- **启动自动修复**：`autoInstallEngine` 打开时，启动 6 秒后跑一次自检，只自动执行**安全且幂等**的三件事（清遗弃锁 / 重签摘要 / 重指运行时目录）；重建索引、重装运行时/模型/引擎一律留手动入口——它们会动用户数据或几十 MB 下载，不该静默发生。
- **落盘位置**：`~/.dsh/dsh-memu-memory/diagnostics/events.jsonl`，内存和原子替换的磁盘快照均最多 100 条，不再保留 `events.1.jsonl`。插件启动或下一次写入时裁剪旧记录并清理旧轮转文件；单纯读取报告不改文件。同一 `(scope, code, message)` 60 秒内合并 `count`，同时保存最新 detail、上下文及时间并移到最新位置；维修动作无论成功失败都记 `MEMU_DIAGNOSTIC_REPAIRED` / `MEMU_DIAGNOSTIC_REPAIR_FAILED`。

**技术上下文 `{}` 与 token 信息误报**：旧的 `MEMU_TOKEN_BUDGET` 只填写 detail，没有 context，UI 又把空对象当成有效技术区展示；通用策略还给 info 记录附了「定位插件故障」的建议。现在固定 token schema 的会话引用、回合和预算计数会投影到 context（旧记录也可重建），真正空上下文不再显示。例 `limit=2000 / estimated=925 / remaining=1075` 是预算信息，`memoryActual=null / calibration=unverified` 表示没有记忆块专属实测，不能当作 0 或安装故障。完整技术细节包含事件 ID、时间、来源、操作、版本、detail、已捕获的 error/cause/调用行；可按操作或关联号搜索，分享时用「复制全部」的脱敏支持报告。

**事故诊断补充（2026-12-06）**：固定技术签名（例如 `session header agentPreset must be a string`、`RT_*`）只保留匹配的固定片段，不放行其后的外部正文；未知短异常同样可能含用户内容，仍隐藏正文，但保留 name/code/status、messageLength 与实际捕获的调用位置。旧 binding 字符串没有原始栈，报告的 stack 必须为 null，不能在导出时 new Error 伪造。token 观测的重复窗口单独延长为 24 小时，累计 count 并更新最新回合数据，故障记录仍用 60 秒窗口，总量仍为最近 100 条。宿主身份仅认运行入口的 `@deepseek-ai/dsh` / `@deepseek-ai/dsh-desktop-host` 包祖先，包含限大小、只读的 ASAR 元数据；无法证明时保持 unknown，不扫描 profile 的安装副本猜版本。

旧的 RT 持久索引与增量段告警已退役；诊断列表里遗留的历史 `RT_*` 条目只作历史记录，不会再触发生成或重建。当前索引诊断以 JSON 真相源、SQLite 镜像与 FTS5 预筛、向量代际缺失为准：`memu_status` 的 `vector_missing:` 行和 `getLocalVectorState().vector.missingLibraries` 会列出需要重建的库，自动追平最多每代际两次；守卫：`tests/sqlite-store.test.mjs`、`tests/managed-memory.test.mjs`，以及 `tests/diagnostic-report.test.mjs` 的 ASAR、身份、原始栈及隐私守卫。

**自己查的顺序**：先看诊断页环境自检的红项（它们决定"能不能修"），再看诊断记录里最新一条的 `detail`——`stderrTail` / `changedFields` / `busy.owner`+`busy.ageMs` 通常直接点名坏在哪。锁类问题不要手动删 `*.lock`：诊断页的「释放遗留锁」会先核对 pid 是否还活着、锁是否超过 60 秒，只清能证明是遗弃的（手动删可能拆掉另一个插件副本正在用的事务）。

**调用栈在反复读取后丢失**：Linux 的 `file:///home/<用户名>/…` 脱敏为 `file://<user>/…`，二次投影仍须识别该文件位置，不能只接受原始 `file:///` 前缀。`lib/diagnostic-context.js:stackFrames` 同时识别原始与已脱敏前缀，继续移除异常正文和函数显示名。守卫：`tests/diagnostic-report.test.mjs` 的 redacted file URL 重复投影用例，以及 `diagnostic-wiring`、`inject-guide` 的实际调用点断言。

**守卫**：`tests/diagnostics.test.mjs`（去重计数、独立落盘、脱敏、告警确认后不再弹、修复双向记账、锁四种遗弃判据、三种摘要算法兼容、镜像漂移 vs 身份变更）、`tests/environment-check.test.mjs`（缺什么报什么、安全/手动分组、`confirmed` 门禁）、`tests/client-render.test.mjs` 的逐页探针（14 页）。

### 3.46 库从列表消失但仍在被读写（归档判定只看工作区注册表）

**症状**：某个记忆库在 UI / `memu_status` / 库列表里查不到，但绑定它的会话照常写入、召回也 `ok=true`；`state.json` 里该库 `archived: true`，而 `lastUsedAt` 还在持续刷新。宿主日志能搜到一行 `archived library <id>: workspace <scopeKey> is no longer registered in DSH`。

**落点（1.3.13 及更早）**：归档判定只认 `workspaceRegistry`（`cycle.js` 的 `registeredScopes`）——它回答「这个目录是不是 DSH 工作区」，**不回答「这个库还有没有人用」**。于是 IM 插件数据目录、profile 下的目录这类 scope 永远不在册，建库后几分钟就被 sweep 归档；而 `ensureSession` 快路径与召回准入都不看 `archived`，会话继续读写，形成「归档但活跃」。恢复条件（scope 回到注册表）对这类路径永不满足，所以不会自愈。更糟的是 `deleteLibrary` 只接受「已归档」的库、`purgeArchivedAfterDays` 只按年龄清理，在用的库恰好落进可删状态。真实现场（2026-11-21 外部报告）：建库 176 秒后被归档，之后 9 小时 172 条活动、6 次召回全成功。

**现在（1.3.14 起）**：
- 归档前先看「有没有存活绑定」：`state.inUseLibraryIds()` 按 `sessionGone !== true` 的会话绑定判定；在用的库不归档，结果里给 `skippedInUse`，同一个库只提示一次。
- 归档来源写入 `archivedBy`（`sweep` / `user`）。扫描遇到「已归档 + 仍有存活绑定 + 非用户归档」会**就地复活**；`ensureSession` 快路径同样复活误归档库。用户主动归档的不动。
- 旧数据缺少 `archivedBy` 时无法区分用户归档与后台归档；仅对最近使用且仍有存活绑定的库按恢复规则处理，冷数据保持归档。
- `deleteLibrary(id)` 只拒绝「危险归档 + 仍在用」这一类（判据 `archivedWhileInUse` 与自愈共用）；用户主动归档、冷数据的旧归档照旧可删。RPC 只在 `confirmed` 时透传 `force`；`purgeArchivedAfterDays` 的候选排除在用库。

**怎么确认**：`state.json` 里看 `archived` / `archivedBy` / `lastUsedAt` 三者是否自相矛盾；宿主日志搜 `archived library` 与 `kept library`。修好后旧数据在下一轮 sweep（启动后 8 秒或每 5 分钟）或下一条消息时自动复活。

**守卫**：`tests/cycle.test.mjs` —— 在用库跨三轮 sweep 不归档且仍在列表、无人用的库照常归档并记 `archivedBy='sweep'`、误归档在用库被复活、用户归档不被复活、purge 不把在用库列入候选、删除在用库被拒（解绑后放行）、快路径复活。

### 3.47 同名新会话整段没有规则消息 / 锚点迟到很久（通道复用会话 id）

**症状**：通道会话有逐轮召回，却缺少 guide 或锚点；binding 的投放时间早于当前会话创建时间，或回合计数明显超出当前转录。检查确定性 sessionId 被新代际复用后的重置。

**落点**：通道用确定性会话 id（`bridge.ts` 的 `qq-dm-<uid>`）跨重启复用，宿主重建同名新会话后转录是空的，而 memu 的 binding 按 id 持久，`guideRulesKey` / `anchorPushed` 还是上一代的。`guideAdmission` / `ensureUnifiedGuide` 的稳态判据只看 binding（`steady && guides.length === 0 → skip`），而 `agent/pre-step` 只给本步批次、看不见历史，于是新转录的首回合被当成「规则早就在」而永久跳过；只有压缩置 `guideLost`、规则/领域变了或回合失败回滚删 key 才会补投。同链缺陷：`ensureUnifiedGuide` 原先在 `injectForStep` 的 try 内，召回抛错（如 `inbound queue is full`）会把规则消息一起吞掉，那一回合记忆块与规则双双缺席。

**现在（1.4.1 起）**：`lib/inject.js:syncSessionIncarnation` 每次 pre-step 用宿主会话身份（`session.createdAt`，宿主不暴露时退回「回合号回到 1 + 首条消息 id」）比对 binding 上的 `sessionStamp`；换代就清掉 `guideRulesKey` / `guideMessageAt` / `anchorPushed` / `lastInjectedUserMessageId` 并置 `reinjectPending`，活动日志记一行「同名新会话：一次性投放已重置」。兜底戳只在同一代内稳定，宿主对同一首步重入不会重复重置。guide 的投放移出召回 try，召回故障只写 `lastRecallError` 与 warn，不再带走规则消息。同一入口的 `syncDomainDelivery` 处理**切域**：`injectedDomain` 与当前 `domainOf(binding)` 不一致时清 `guideRulesKey` / `guideMessageAt` / `anchorPushed` / `anniversariesShown` / `openLoopRemindedAt` / `textureKey` 并置 `reinjectPending`——纪念日与未了之事都按领域过滤，切到新领域后必须重投；guide 即使两个领域落到同一份基础稿也照样重投。

**怎么确认**：`state.json` 里看 `sessionStamp` 与当前转录是否同代（有 `createdAt` 时以它为准）、`injectedDomain` 与 `domainOf(binding)` 是否一致；活动日志搜「同名新会话」与「记忆领域切换」。规则/锚点恢复后，`guideMessageAt` 会被下一次接纳刷新。

**守卫**：`tests/inject-guide.test.mjs` —— 同名新会话重投规则与锚点、无 `createdAt` 时回合号复位只重置一次且重入不重复、召回抛错仍投 guide、切域重投规则/锚点并清掉纪念日与未了之事的记账。

### 3.48 欠账一直提醒却不结案 / 过期草稿越积越多

**约定为何仍未结案？** 截止时间只决定提醒时间。整理时，`[memory-catalog]` 后的欠账列表最多列 8 条已逾期的约定。整理依据可核验的用户证据更新 `commitment.status` 为 `done`、`cancelled` 或 `expired`。证据不足时保持 `open`。仅凭过期、提醒或助手自述无法自动结案。

**怎样核对提醒时间？** 会话在首次逾期时即可提醒。检查当前绑定的 `openLoopRemindedAt` 和「逾期约定复提间隔」`overdueCommitmentRemindDays`（默认 3 天）。逾期第 15 天起至少间隔 7 天，第 31 天起至少间隔 14 天。旧设置 `openLoopRemindDays` 仍用于普通带日期的未完事项。周期检查 `runOverdueReviewPass` 在逾期满 3 天后才写「欠账待结案」活动，时间记录在 `cycle.overdueReviewAt`，与会话提醒分开，周期任务不改状态。

**过期后为什么还有标题，或一直没归档？** 到 `expiresAt` 后，普通检索、精确读取和锚点都看不到草稿正文。默认 3 天内，真实用户消息再次提到相关话题时，可回顾当前库一条标为已过期的标题。在「短期记忆过期回顾期」把 `expiredShortTermRecallDays` 设为 0 即可关闭。未结案的显式承诺会单独提醒约定内容，并阻止这条草稿自动归档。结案后按原过期时间检查保留期，归档仍保留正文，可升回 `long_term`。搜索「过期草稿归档」可核对处理结果。

助手归档仍需用户明确授权，获授权后多条归档可用 `memu_private_update(action=archive, ids=[...])`。插件按 TTL 自动归档遵循独立保留规则，详见 `docs/memory-semantics.md` §8.9 和 §8.14。

**周期与保留期（2026-12-11）**：没有独立深夜任务，宿主运行时每五分钟执行。长期记忆基础半衰 14 天仅影响强度，不触发归档；短期默认 72 小时到期，过期后再保留 30 天。设置中的「过期草稿保留天数」可缩短后一个窗口。每天一次「生命周期检查」包含零变更与跳过计数，`cycle.lastLifecycleCheck` 留最近时间；处理成功才记变化。2026-12-11 实库最早一批过期于 11 月 16 日，按 30 天规则到 12 月 16 日才满足归档条件。维护账本里的 snapshot-unavailable、needs_confirmation、unchanged-evidence 是其它资格或证据问题，缩短衰减不能消除它们。

**守卫** `tests/short-term.test.mjs`、`tests/stale-maintenance.test.mjs`、`tests/reminder-fairness.test.mjs` 覆盖回顾资格、未结案保护、归档和两种提醒节奏。

### 3.49 内置引擎探测失败 / 旧引擎安装残留（current 为空或 installing）

**症状**：升级后仍看到旧的 `installing` / `current=none` 提示或残留 `engine/<version>/venv`；或内置引擎探测报 `node:sqlite`/FTS5 不可用。内置引擎本身不需要安装步骤。

**落点与处理**：当前 `engineStatus()` 只报告 `node:sqlite` + FTS5 探测结果，不再读取旧 `state.json` 的 `installing` 作为当前引擎状态。内置探测失败时核对 Node 版本、运行进程和 `probeBuiltinSqlite()` 错误；损坏的遗留 `engine/current.json` / `state.json` 会在 `ensureEngine({force:true})` 时改名隔离为 `*.repaired-*`，保留原目录便于核对。该修复只处理位于受信 `engine/` 真实目录内的普通文件；`engine/` 本身是符号链接或 junction 时跳过。旧 Python/uv 目录（`engine/<version>/venv`、`engine/runtime/uv`、`engine/runtime/python`）只能经 DSH 主界面或引擎页旧环境卡片的预览 + 二次确认清理；清理令牌一次性、五分钟过期，候选与删除前都会校验真实路径，**不自动执行**，绝不触碰 `downloads/runtime` 或 `downloads/embeddings`。

**守卫**：`tests/sqlite-store.test.mjs`（内置 SQLite/FTS5 探测）、`tests/environment-check.test.mjs`（损坏元数据诊断与手动修复边界）、`tests/legacy-runtime-cleanup.test.mjs`（候选范围、二次确认、单次令牌、不碰活动运行时）。

### 3.50 侧栏「使用私有记忆 / 使用全局记忆」关掉没效果（刷新又变回开，对话照样注入）

**症状**：在右侧栏 MemU 记忆页把「使用私有记忆」关掉，开关弹回或刷新/重开侧栏又显示开着；同一对话下一轮仍然出现 `plugin:dsh-memu-memory` 的消息。去 WebUI 的「设置 → 文件夹」关掉才真的生效。关的时候没有任何报错。

**落点**：装了 `dsh-better-sidebar` 时，面板由 `service.registerTab({ component })` 渲染，宿主会给组件传自己的 props（`ctx` / `store` / `scope` / `tab` / `visible`，`scope.sessionId` 就是这块面板所属的对话）。1.4.2 及更早注册写的是 `component: () => h(BetterSidebarMemoryTab, { ctx, t })`——**props 被整个丢掉**，组件只能退回 `useCurrentSession(ctx)` 取的「屏幕上的对话」（`sidebarRight.mounted`）。面板属于对话 A、屏幕上是对话 B 时，读写就分家了：点击写进了 B（`state.json` 里能看到 B 的 `scopeGeneration` 一格格涨、开关是 false），而面板与当前对话仍是 A（默认开）——于是「关了没反应 + 照样注入」。WebUI 用会话列表点名写，id 是对的，所以那边一关就灵。

**现在（1.4.3 起）**：注册时转发宿主 props（`component: (props) => h(BetterSidebarMemoryTab, { ...props, ctx, t })`）；`BetterSidebarMemoryTab` 优先用 `props.scope.sessionId`，`sidebarRight` 只在宿主不传 scope 时兜底。另外 `setSessionScope` 之后客户端会**回读** `effective`：请求值与读回值不一致时弹红字（`scopeNotApplied`）并写一条 `logClientEvent`，不再让「写失败」伪装成「开关没作用」。

**怎么确认**：看 `state.<会话 id>.scopeGeneration` 有没有 +1。关一次却没变，说明写入没落到这条会话（旧版本就是这个形状）；`logs/activity.jsonl` 里同一 `sessionId` 的 recall 时间与之对照，能看出「关了之后还在召回」。

**注意口径**：侧栏这两个开关是**按对话**的；想让整个文件夹（包括以后新建的对话）都不注入，去 设置 → 文件夹 关（那是天花板，会话开关只能在它之内生效）。

**守卫**：`tests/client-render.test.mjs` 的「the better-sidebar memory tab writes to the conversation its tab belongs to」——把 props 丢掉、退回 on-screen 会话就红。

### 3.51 打开侧栏 / WebUI 要等（首屏慢，进去先空白或先显示没有记忆）

**待审页面慢与切库闪跳（2026-12-12）**：名称队列与合并扫描不再互相等待；同库后台刷新保留列表、页长、详情草稿和滚动位置。候选统计按记忆修订、词典指纹和会话作用域复用，实体/复核写入只重算装饰；证据筛选一次归一化正文，保持原有中文匹配、Latin 边界、隐私过滤和证据签名。实体待处理区固定状态行及最小内容高度，切库仅复用该库缓存。候选提名首屏100项，触底再追加；「保存草稿」不会确认实体。隔离副本的732条记忆/41实体测量只代表本机该负载，不承诺所有库瞬时加载。守卫：`tests/anchor-review.test.mjs`、`tests/client-pagination.test.mjs` 和隔离浏览器脚本 `scripts/check-memory-review-browser.mjs`。

**管理页底栏数字与列表不符**：底栏原来始终读取画布节点、边和自动边统计，切到管理后会把画布数字误当成管理列表统计。管理视图现在显示管理目标库、当前加载行数及筛选后的总数；60条分页不会被冒充为全量边数。守卫：`tests/client-pagination.test.mjs` 的画布仍有数据而管理页只有一页用例。

**管理页筛选 person 只剩几个节点**：旧界面先读60条再本地按类型/状态过滤，后页匹配项不可见。现在 `nodeKind` / `nodeStatus` 先筛完整授权图谱再分页，跨库汇总使用相同筛选条件；条件变化重置游标。管理页只显示管理目标库，不再叠加画布库选择器；底栏删除重复总览入口。守卫：`tests/graph-overview.test.mjs` 的完整图类型/状态与搜索组合，`tests/client-pagination.test.mjs` 的跨库分页/重置和浏览器75人物跨页用例。

**节点筛选/搜索仍慢**：管理页现在传 `management:true` 直接读取60条 detail 页，不再先读 bbox 再读同一图谱；复用按源修订与完整授权作用域缓存的模型及内存邻接，避免每库每次打开派生磁盘邻接索引。跨库只读计数和本页必要库；管理页搜索不再同时触发隐藏画布的全量分页。源 JSON/实体文件指纹与到期变化仍逐次校验，损坏源文件仍报错。计时记录 `logs/node-query-performance.json`；冷模型构建与首次读取大库仍有成本。

**症状**：侧栏先显示空内容，再延迟出现记忆；WebUI 总览加载较慢，库较大时更明显。区分加载占位、空结果与请求失败。

**落点**：三处「每条记忆重来一次全量读盘」的放大，都在循环里：

1. `visibleToSession(entry, sessionId)` 每次都 `getSessionBinding()`（`loadState`）。侧栏跨库列举 562 条 → 226ms。
2. `attachmentPreview(libraryId, entry)` 对**每条**记忆都跑 `listSessionBindings()` + 每条 binding 的 `effectiveScope()`，而绝大多数记忆根本没有附件。浏览库 562 条 → 500ms。
3. `getStatus(id, { deep: true })` 把模型目录里每个文件整读一遍算 sha256（multilingual-e5-small 135MB → 196ms），设置页每打开一次都问一次。

另有跨库列举在逐条循环里 `getLibrary(source.libraryId)`（`loadState` + 对象展开），同样是一次/条。

**现在（1.4.3 起）**：①`visibleToSession` 接受可选第三参 `binding`，调用方把已有的 binding 传进来（仅在 `sessionIdOf(exec) === memorySessionId(exec)` 时复用，consolidation fork 经 `memoryOwnerSessionId` 读的那条不顶替）；②附件预览空附件早退；③库名提到来源层查一次；④深校验按「文件 size + mtime + 记录 sha256」指纹缓存，磁盘改过就重算；⑤`getLocalVectorState` 1.5s TTL，安装/切换/回滚/运行时安装立即失效，有任务在跑不缓存；⑥记忆墙当前首批 100 张、其余按 300 追加，侧栏默认预览 60 条，完整计数不截断。

**大库诊断**：纯读改用共享冻结索引，词法正文修订在冷载/写入计算，衰减只缓存派生值。`getState.recallCache.caches` 提供 index / lexicalCorpus / recall 的估算 bytes、maxBytes、TTL、驱逐与 oversized；不含正文，bytes 不等于 RSS。单索引超预算会拒收并在后续反复冷载，不能用热只读 API 的小延迟推断 browseWall/getGraph 达标。`DSH_MEMU_INDEX_COW=0` 可回退快照行为；复现命令、1k–100k 实测及未测范围见 `docs/scale-performance.md`，守卫见 `tests/index-read-view.test.mjs`、`tests/scale-bench.test.mjs`。

**归档/删除与首屏的重复开销（2026-12-02）**：侧栏曾先复制并投影全部可见正文，再截取 120 条；关闭域隔离时还会等第二次列表 RPC。现在复用只读分页目录及完整授权计数，只展开当前页，并明确已解析会话作用域。归档锁内只复制目标条目，重复归档不重写索引；记忆墙 `updateMemory` 只改 `status=archived` 时同样不再提交向量，但保留编辑路径的复核、修订、作用域门和写队列。附件对账与删除后的孤儿实体检查改读冻结视图，不重复克隆正文；图片共享/归档引用与 pending 清理意图不变。

永久删除仍要显式确认并逐次完成新安全备份。旧备份保留清理在每次扫描时核对清单、文件类型和路径；仅对文件 dev/ino/size/mtimeNs/ctimeNs 全部未变的已核验摘要做有界复用（2 MiB、4096 项、非滑动 120s）。同长度改写后恢复 mtime 仍会因 ctime 变化重算；缺少可靠文件身份/ctime 的文件系统直接重算。显式 `scanBackups({verify:true})`、恢复校验和 SQLite 快照不走此缓存。冷启动、缓存过期、首次排序、整库 JSON 写入、新备份复制与真正的向量 forget 仍有成本，不能据热侧栏测量承诺所有操作瞬时完成。

新增守卫：`tests/sidebar.test.mjs`（页大小内复制、完整计数、跨库与切角色、单 RPC 能力标记）、`tests/state.test.mjs`（锁内单条写、旧快照不变、独立 CAS 合并、外部改写与旧格式）、`tests/managed-memory.test.mjs`（记忆墙归档不提交向量且不绕复核/CAS/作用域）、`tests/backup.test.mjs`（摘要复用、显式全校验、等长且恢复 mtime 的篡改）、`tests/scale-bench.test.mjs`（隔离 RPC 归档与带新备份删除）。同规格测量命令与结果见 `docs/scale-performance.md`。

**怎么自查**：`memu_status` 之外的三个量——`getSidebarState`（侧栏首屏）、`getSettingsState`（设置/WebUI 首屏）、`browseLibrary`（浏览库）。任何一个上到几百毫秒，先看是不是又出现在「每条记忆读一次 state」的循环里（把 `RPC` 用真实库跑一遍计时最直接）。深校验慢则看 `downloads/embeddings/<id>` 的文件数与总字节。

**守卫**：`tests/sidebar.test.mjs`「a 2000-entry library lists in one pass instead of once per entry」（修复前 1714ms/浏览 1264ms，修复后 87ms）；`tests/embedding-download.test.mjs`「深校验结论按文件指纹缓存，但磁盘被改过就必须重新判定」。

### 3.52 整理出来的记忆「语气/人格不对」，明明这个会话用的是另一个预设

**症状**：会话开局选的是自定义预设（例如 `custom-preset`），整理出来的记忆却不带那个人格的口吻/口径——人格化内容被磨平。检查会话 header 会发现它写着 `standard`。

**真实机制（宿主源码，别照直觉猜）**：`meta.agentPreset` **只写进会话 header**，而 `dsh-agent-loop` 全文件没有一处读 `agentPreset`（只执行 `setup?.(agent.ctx, agent)`）。预设只在 `setup` 里靠 `agentPresets.mount(childCtx, id)` 装上去。宿主自己的 subagent 是四件事一起做：`meta` 写 header、`composition` 带 id、`setup` 里 `applyChildComposition` → `presets.mount`、再往子会话日志追加 `agent-preset/selected`（`dsh-subagent/lib/index.js`）。只做第一步 = header 撒谎、实际跑根组合。

**落点**：1.4.3 及更早，整理 fork/worker 用 `agents.create({ meta: { agentPreset: header.agentPreset } })`——既没有 `setup`，也没有任何 `agentPresets` 调用。所以预设**从来没挂上**，整理跑的是根组合；header 里那个名字还是**创建时**的值（宿主把 header deep-freeze，开局后选 `custom-preset` 只记进 `agent-preset/selected` 事件）。

**现在（1.4.3 起）**：`lib/preset-mount.js:presetSetupFor()` 作为 `agents.create` 的 `setup` 传给 fork 与持久 worker：优先 `agentPresets.composedPreset(父 agent ctx)`，否则用 `lib/consolidation-snapshot.js:effectiveAgentPreset(header, events)`（按宿主 `agentPreset` 投影口径：init=header，最后一条 `agent-preset/selected` 覆盖）；挂载成功后往子日志追加 `agent-preset/selected`。**fail-open**：预设被改坏/删掉时只 warn + 活动日志，整理不失败，退回根组合（= 旧行为）。

**怎么确认**：会话日志里找 `agent-preset/selected`（宿主只在**开过回合之前**允许改预设，所以它必然在日志开头）；fork 会话（`memu-consolidate-*` / `memu-worker-*`）的日志里现在也应该有一条同名事件，且 `data.agentPreset` 与父会话一致。活动日志里出现 `consolidation preset "…" could not be mounted` 就是预设不可用（被删/改坏），不是整理坏了。

**注意**：`header.agentPreset` 不被离线改写。当前选择独立于证据safePrefix计算；持久worker恢复时重新挂载，预设变化或旧epoch无可信挂载记录时保守换新。

**守卫**：preset-mount、consolidation-snapshot、worker-lifecycle 与 consolidation-fork 覆盖挂载、空值、配置事件及恢复。

### 3.53 逾期约定长期挂着、同块图片引用重复或预算省略后失踪

定位链路：`cycle.runMaintenancePass` → `maintenance-ledger` → `sourceEvidence` → tool-free review → 逐项证据/内容与父作用域版本验收 → `privateUpdate` → 回读/intent 恢复。`memu_status` 的 `maintenance` 行显示当前绑定库 `pending` / `deferred` / `blocked` / `retry` 及原因；缺证据不是已兑现。历史核对先看 `logs/activity.jsonl` 的维护记录与诊断页导出的支持报告，按明确的数据目录只读核对；当前仓库没有独立的生命周期审计脚本。

**活动日志判读（2026-12-02）**：`reason: commitment-overdue` 是入队原因，不是复查受阻的原因。新的「维护复查」活动同时带 `blockedReason`、`reviewResult`、`nextReviewAt` 与 `retryAt`，例如 `read-only-restriction-unproven` 表示不能证明子代理的空工具限制已安装，`no-inherited-route` 表示没有可继承的模型路由。原日志只显示 `blocked` 时，不能据此反推具体宿主故障；查当前库的 maintenance 状态或等待下一次带原因的记录。`deferred` 的细分结果区分没有证据与证据未变；按持久化时间退避，不会标成已完成，也不因每次扫描重建子代理。日志不记录源对话或模型异常正文。

**旧绑定与超前游标（2026-12-03，0.2.2-rc.5 现场）**：同库按登记顺序取第一条 binding，会反复选中已经不在宿主目录中的旧会话；其它会话虽然提供了证据，旧会话没有 events 和路由，复查仍报 `no-inherited-route`。`maintenance-runner` 现按最近活跃排序，优先会话不可读时将复查与事件路由一起转交同库有资格的可读会话；`maintenance-review` 优先读取公开 `session.requestHeader().config`，再读 options 和历史请求，不 resume 父会话、不猜默认模型。换源可重开旧的路由/快照阻塞，但在途租约和持久应用意图固定原会话。

现场另见 `lastSleepSeq=11902`，现有日志只到 `7585`，自动整理因此错误返回 `no-new-events`。`private.js` 在判断新事件前核对账本已完成段：边界、事件数和 `snapshotHash` 必须与现有原文完全一致，且没有有效租约，才能将超前兼容游标恢复到已核验边界，再正常逐窗整理；不删除记忆、不丢弃账本。无凭证、原文改变、范围不完整或仍有租约时报告 `cursor-ahead-of-snapshot` 并退避，不能标成完成。正常游标仍只前进。守卫：`tests/maintenance.test.mjs` 的旧绑定/可读源/请求路由/换源重试/意图固定，以及 `tests/consolidation-fork.test.mjs` 的凭证恢复和拒绝猜测用例。

`inbound 无批次 · human=false · waiting=N` 只说明有排队输入，却没有本步可召回的新批次，不足以证明召回失败。新的明细用 `recallable`、`awaitingNativeAdmission` 与 `memoryAdmitted` 区分可召回项、尚未获宿主证明的原生输入及已有记忆接纳凭据的输入；等待人类消息接纳是 info / ok，保留原队列，不冒充新用户输入。真实召回失败仍 warn 并写 binding 的 `lastRecallError`。`actual=unverified` 则表示记忆块的真实 token 用量尚未单独核验；整请求的缓存读取/提示 token 不能拿来判定记忆块超预算。相关守卫见 `tests/maintenance.test.mjs`、`tests/inbound.test.mjs` 与 `tests/turn-token-budget.test.mjs`。

媒体链路：captureMessageMedia保留来源occurrence → selectMediaOccurrences仅选本批 → buildMediaInjection完整SHA打包 → proposal/actions.media → markInjectedRefs按接纳消费 → rollback精确恢复。消费后附件权限来自同会话/库/context/incarnation且未撤回的接纳凭据，不是整个blob池。lastMediaOmittedCount表示预算省略，原用户图仍保留。

预设补正：用全部已读取配置事件求当前选择，证据仍safePrefix；明确null不回退；worker epoch预设不符/未知换新，resume重新挂载。墙分页按原始消费offset推进，不因重复整页判尾，但仍不等同并发一致快照。

相关回归覆盖媒体投放、独立维护、提醒公平性、日期更新与状态展示（tests/media-injection.test.mjs、tests/maintenance.test.mjs）；语义口径见 `docs/memory-semantics.md` §8.19。

### 3.54 无会话 port 泄漏条目、文件夹回填改掉退出选择、模型修复后仍不通过

port 入口固定受限读取，secret、context/knownBy 边界和不具备读取资格的条目不得出现在列表、召回、间接关系或冲突占位中。管理页的归档/待复核/secret 消失则检查是否把 port 限制误用到内部 RPC 管理列表；两种入口由 tests/port-surface.test.mjs 与 tests/browser.test.mjs 联合守卫。

开启文件夹私库时，只为该规范化 scope 下且没有显式 useLibrary:false 的未绑定会话回填库；Windows 测试必须以 normalizeCwd 构造绑定键，不能让大小写差异跳过待测循环。模型深校验使用 BigInt 纳秒 stat 指纹，只有成功结论进入缓存；失败后修复文件应可立即重检，低精度磁盘元数据碰撞也不能固化失败。相应用例在 tests/state.test.mjs、tests/browser.test.mjs、tests/embedding-download.test.mjs。

长会话 injectedAt 随 injectedIds 收敛到 400 项；在途召回只共享计算、不共享可变结果（tests/state.test.mjs、tests/recall-cache.test.mjs）。CI 的 Linux/Windows 验证分别保存完整 logs 工件；本地失败也应读取对应日志，不能仅凭未抛异常判断通过。若本地 worker 的 fetch 失败原因为 `bad port`，这是 OS 随机端口碰到 Fetch 禁用列表，尚未请求到健康服务；对应测试在启动前过滤禁用端口、最多分配 8 次，socket 其它错误照常失败，真实 GET /health 鉴权与响应断言不变。

### 3.55 两个角色 / 两个域的记忆互相串（同文件夹里 A 的记忆出现在 B）

先分清是哪一层在漏：`domainOf(binding)` 决定域，`memoryContext.characterId` 决定角色。1.4.6 起默认 `settings.domainIsolation = true`：隔离单位是域，条目一律按 `entry.domain` 过滤，当前绑定库也不例外（`entryInDomainScope` 一处判据），所以同文件夹里 coding 与 rp 互相读不到；同域则跨会话、跨文件夹共享（`memorySourcesFor` → `crossLibrarySources` → `sourceContributes`）。

仍然串味时按这个顺序查：①侧栏域选择器下面那行提示——`describeDomainScope` 会报当前口径、同域可读库清单与「本库 N 条无域旧记忆对所有域可见」；逐条核对是否来自这些旧条目，需要隔离时由用户补 `domain` 或 `context`，不能用 `secret` 代替作用域。②两个角色共用一个库且都没设 `memoryContext.characterId`：角色这一维是 opt-in，域隔离不管它，填侧栏「消息与角色作用域」里的不同角色 ID；旧条目不会因后来填写角色而自动归属该角色。③`general` 域不是硬边界（`detectDomain` 对带文件夹的会话回 `coding`，没设域的会话回 `general`），想看严格分离就别把会话留在 `general`。

新会话的记忆选择弹窗也可填写同一组频道/角色/世界线/分支 ID，并随所选库确认保存；不必先关弹窗再找侧栏。确认会核对作用域返回值，失败保留输入供重试；「稍后」不写入这组草稿，「记住选择」也不复制角色身份到别的会话。侧栏开关整行误触的原因是原生 label 包住 button，已改为普通容器，只有按钮或键盘激活会修改范围。守卫：`tests/new-session-gate.test.mjs`、`tests/client-render.test.mjs` 与真实浏览器脚本 `scripts/check-scope-diagnostics-browser.mjs`。

**曾遗漏的读取入口**：只修 `privateRecall` / 列表仍不够，按 id 读原文、锚点冲突关联、压缩回放、日期/承诺提醒、cue、整理 worker 目录与预召回都直接读过索引。它们现在复用 `privateDomainFilter`，与角色 context 取交集，并在排序/限额之前过滤；RT 热路径也按 mixed 单向宽判定，隔离开关进入派生缓存键。词典只复用库资格，不复用「普通记忆非空」的裁剪；Linux 项目路径不可统一转小写。

相关回归：tests/domain-isolation.test.mjs（同库异域、跨库同域、角色叠加、原文/注入/worker、提醒限额、RT 热冷一致、开关缓存、纯词典源、POSIX/Windows 项目路径）；旧口径的机制用例（crossLibraryRecall、词典作用域、记忆墙、benchmark）在文件顶部固定 `domainIsolation: false`。

### 3.56 归档后删不掉、原图查找慢与图谱生命周期不一致

**症状**：删除报 `maintenance persistence: journal parent mismatch at line 40`；重发图片时在 APPDATA / LOCALAPPDATA 递归搜 SHA 前缀；图片记忆或词条使用次数不增长；单节点叠加“没有边”提示，归档条目仍在图谱。

**落点与修复**：旧 journal 没有 baseIdentity，新版直接追加 identity 记录，读取器误判格式交界为 parent mismatch。现在完整核对 checksum、parent、sequence、generation；混合流采用首个 identity，追加前 checkpoint，保留全部已验证意图。真实链损坏仍拒写，不可删除日志或手改哈希绕过。

后台整理此前把图片压成 `[图片/附件]`，丢失引用；精确读取也未返回 attachments。现在按来源消息与接纳凭据提取本窗引用，fork / worker 都传递，单条/批量/更新 schema 都明确附件字段。召回事实后用 `memu_private_recall action=attachment query=<id>` 获取核验过的 filePath，发送工具直接用。旧条目从未关联的附件，需要原始证据重新关联，不能靠提示词或计数自动修回。

**多模态整理补充（2026-12-02）**：纯图片不能记成 `no-human-turn`；真人计数、价值判定和回合缓存均保留图片证据。每窗最多八张、合计 ≤3MB，超出的后续消息留待下一窗；图片拆窗不能从完整回合缓存读入窗外内容。`consolidation-image-admission` 表示宿主附件准入不可用/拒收/缺图；`consolidation-image-unavailable` 表示当前范围缺少有效收图凭据或原图；`consolidation-image-limit` 表示单条消息或图片字节超过预算。三者均不推进游标，走正常退避重试。Cordis 对未注入的 `ctx.attachments` 属性会抛错，派发现在安全探测属性并回退到公开 `ctx.get('attachments')`；只读维护复查对 `tools` 服务采用同样的安全解析，避免惰性属性异常被记成泛化失败。主模型与整理模型须支持图片，无独立识图 API。下一条纯文字用户输入也可补投上一条用户消息被预算省略的引用，两条注入路径都遵守相同归属与作用域校验。守卫见 `tests/consolidation-images.test.mjs`、`tests/maintenance.test.mjs` 和 `tests/media-injection.test.mjs`。

文本/图片的成功显式读取口径一致，首段、自然搜索、取原图计数，续页、列表、拒绝、缺件/损坏不计。词典 query 只计最终返回项。永久删除不再新增正文撤销副本，最后一处引用删除时立即清图片及元数据；归档和共享原图保留，占用失败留 pending 与警告供后续写入重试。安全备份和旧版副本不追溯清除。

**图片说明与动效（2026-12-12）**：采集曾直接截取整条 QQ 包装消息前160字，导致昵称、QQ 号与 `qq_send` 路由进入 caption。`mediaCaption` 在采集截断前剥离已知消息头、图见附件和路由尾段，保留正文及图片含义；尾段已截断的旧说明也在附件预览、元数据与取原图投影时清理，读取不落盘，无法恢复曾被截掉的描述。普通正文提到 QQ 或工具名仍保留。原 `▧` 是图片字符图标，统一替换为 SVG 图片图标与数量。图库保持节点完成收起过渡，关闭区域不可交互；记忆详情退场后卸载，晚到的详情/保存响应不得覆盖新抽屉。回归见 `tests/media.test.mjs`、`tests/client-pagination.test.mjs` 与 `scripts/check-media-browser.mjs`，含真实图片、中英文/主题/宽度、反复开关、减少动态效果及空闲合成帧检查。

私有/全局图谱统一排除 archived/suppressed/expired/pending_review/superseded 及其边，过滤策略写入拓扑修订使旧缓存失效。孤立节点是合法图，不覆盖“没有边”提示。会话工具收敛为 11 项，后台七工具和显式旧集成保留兼容。

**守卫**：`tests/maintenance-compat.test.mjs`（39 条旧前缀、line 40 混合流、真损坏不改证据）、`tests/media-recall.test.mjs`（授权、整理、无目录遍历取图、计数、缺失/损坏、共享/归档删除）、`tests/usage-counts.test.mjs`、`tests/compact-tools.test.mjs`、`tests/graph-overview.test.mjs`、`tests/client-render.test.mjs`；`scripts/check-memory-repair-browser.mjs` 以真实 RPC / bundle 验证中英文桌面与窄屏。

### 3.58 入站队列满后召回中断、图片预览 403、关闭私库仍反复报错（2026-12-09）

`INJECTION_PRE_STEP_FAILED` 的原始调用位置若在 `inbound.js` 的队列上限检查，且异常文本长度为 96、摘要为 `4ccdab8cab13048b`，对应 `inbound queue is full`。旧的未接纳输入可占满 32 条 / 8 张图 / 96 KB 镜像队列；原生新输入仍在宿主本步决策中，不应因镜像失败丢掉本次召回。现在以 `INBOUND_QUEUE_FULL` 留下 warn、`lastInboundError` 与技术栈，首步和工具回合中的新原生输入直接召回；旧 pending 保持原样，不伪造 nativeAdmitted，不放宽外部批次准入。迟到接纳与真实失败重试仍沿用原有凭据。不要通过清空队列掩盖宿主接纳回调缺失。

附件 `RPC_ATTACHMENT_FAILED` 若 status=403、异常摘要 `0d583ceebb3c26b7`，对应 `attachment visibility denied`。此前列表只检查 secret / never_say，却为归档、过期、待复核或其它不可读取条目生成链接，缩略图端随后拒绝。预览现在先用同一读取资格判据隐藏附件，不生成无效链接；服务端的会话、库、context 与可见性检查继续执行。

图谱复核若异常摘要 `6c986059073aaf09`，对应 `private memory is turned off for this conversation`。侧栏曾只凭 libraryId 就轮询实体复核，忽略关闭的会话开关或文件夹上限。现在按 getSidebarState 的 effective.useLibrary 决定是否查询；旧响应缺少 effective 时，同时核对会话和文件夹开关。

守卫：`tests/injection-dedupe.test.mjs` 覆盖三类队列上限、首步/工具回合、实际召回 ID、旧输入完整性与接纳后去重；`tests/inbound.test.mjs` 保留外部队列硬上限；`tests/media.test.mjs` 对照不可预览状态与有效 WebP；`tests/client-render.test.mjs` 验证禁用私库时零实体复核 RPC。

### 3.59 独立 MCP 导入端口缺宿主包、重复写入结果不清（2026-12-09）

**症状**：无 DSH 安装的 Node.js 进程导入 `dsh-memu-memory/port` 时，报 `@deepseek-ai/dsh-tools` 不存在；或重复写入已经暂存待复核，适配器却只看到 id / entry，无法区分活动写入。

**落点与修复**：只使用读写能力时改为 `dsh-memu-memory/port-memory`，不加载 `tools.js` 的可选宿主 peer。原 `/port` 继续重导出相同的受限函数。写入投影保留 `deduped` / `pending`；只有已可见且达到近重复阈值的目标才返回 `existingId`，隐藏重复与低相似候选不会被当作可见重复目标。

**守卫**：`tests/port-surface.test.mjs` 用不加载宿主测试桩的子进程验证新入口，并覆盖可见重复、隐藏重复和所有原端口身份边界。MCP 不应直接调用 `spec.execute(args, {})`；详见 `docs/mcp-porting.md`。

### 3.60 工具返回后重复召回或回复割裂（2026-12-13）

工具返回后没有新的人类输入，模型却又输出一段像在回答新问题的话。对照同一轮 Step 1 和 Step 2 的完整请求，先找到新增的 `source.kind=plugin:dsh-memu-memory` 消息，再按正文标记区分召回路径。

| 请求中的线索 | 如何排查 |
|---|---|
| 正文含 `<memory-context …>`，没有中途补充标记 | 先查是否收到了新的人类消息。若没有，检查首步 `user/message` 接纳后，绑定的 `inbound.pending` 中是否还有相同消息编号的副本。 |
| 正文以 `[回合中途补充 · 这不是用户新说的话 · …]` 开头 | 检查 `maybeMidTurnRecall()` 的生效阈值和工具结果。默认 `midTurnMinSteps=4`，从第 1 步起算，最早第 5 步才可能触发。 |

**重复入站**。宿主和集成服务可能在同一步传入同一条原文。如果首步只结清其中一条，遗留副本可能在工具返回后经 `injectInboundForStep()` 触发普通召回。排查时要核对原始消息编号和队列，即使未看到重复的记忆编号，也可能是已投放编号去重生效。

**Fish 交接重复**。若当前 Fish 提供只读 `projectionVersion: 1`，MemU 只去掉与首步投影中相邻 `出处：事件 ev_*` 和交接说话方原文同时精确匹配、且属于同一主人及书房的条目。首步尚未出现的交接页、无出处、正文有变化或投影版本未知时保持原召回行为。被 Fish 引用的 `ev_*` 不会传播到另一条 MemU 记忆作为排除条件；新事件仍可出现。

MemU 1.5.1 会在当前回调中核对授权范围、会话、消息与批次编号、内容块、频道和说话人。完全一致的原文副本共用宿主入站记录，首步接纳后仍保留整理证据。独立的人类消息批次照常处理。若内容经过拼接或截断，先核对两边的内容块是否仍完全一致。

**中途补充的默认条件**。`collectMidTurnEvidence()` 只统计工具结果，同一批次内去重，每条最多计 2000 字符。累计达到 3 个结果或 6000 字符才可能出现提示卡，正文召回还须同时达到 6 个结果和 15000 字符。普通 `runtime-context` 和技能目录不参与计分或查询。若 Step 2 确有中途补充标记，核对运行副本及当时的 `midTurnMinSteps`、`midTurnMinUnits`、`midTurnMinChars`、`midTurnFullUnits`、`midTurnFullChars`。

**回归验证**。`tests/integration-service.test.mjs` 断言首步召回真实记忆编号、保留整理证据、清空原文副本，并在另一条新记忆已可检索时验证工具步骤没有追加记忆。`tests/injection-chain.test.mjs` 覆盖默认步距和长 `runtime-context` 与工具结果同批时的证据筛选。Fish 投影回归见 `tests/fish-projection.test.mjs` 和 `scripts/check-fish-integration.mjs --require-projection-v1`。

`node scripts/check-fish-live-host.mjs --require-native-recall` 使用隔离配置验证默认行为。对已合入 Fish #240 的版本，加 `--require-fish-cue` 会在隔离配置中启用 `withExternalMemory`，验证未在身份段完整展示的判断与 MemU 召回同时出现在首步。两种模式都检查工具返回后双方没有重复投放。

### 3.57 worker 退役后永久撞旧编号、维护只报 review-failed（2026-12-06）

**症状**：worker 每窗从 `-1` 到 `-6` 重复报 orphan 退役，最后 `worker-create-failed`；或维护复查长期只有 `review-failed`，条目一直 retry、不能结案。

**根因与修复**：正常退役清掉 `workerEpoch`，宿主 dispose 不会删除持久会话。旧创建逻辑从绑定的 epoch 计算编号，连续六次撞号后没有推进起点，下次永远重复。新 ID 加 UUID，完全移除撞号即退役历史会话的分支，不扫盘、不删旧会话、不自动修改执行器设置。即使罕见撞号也单独报告 `worker-create-collision`，下一次重试使用新 ID；已有绑定的旧格式 worker 仍可恢复。

宿主 header 的 `agentPreset` 不接受 null。三个创建入口统一转换成字符串，无预设写 `''`；内部显式 null 仍代表不挂载预设。维护 catch 不再吞掉全部证据：活动日志保留 `stage`（create/restrict/observe/followup/wait/parse），`MAINTENANCE_REVIEW_FAILED` 诊断留原始技术栈与经过投影的 name/code/status/messageLength。fork 与 worker 的创建异常同样记原始诊断；仍按原账本退避，不将失败记成完成。不可因消息短就放行外部正文，固定 host 校验签名可以辨识。

**守卫**：`tests/worker-lifecycle.test.mjs` 覆盖 11 个旧编号占用、13 次退役与重启、丢绑定不杀旧会话、创建失败后新 ID 及 fork/worker 无预设；`tests/maintenance.test.mjs` 覆盖字符串 header、六阶段异常、实际 ledger retry、原承诺保持 open 与隐私；`tests/preset-mount.test.mjs` 覆盖 header 转换与不挂载空预设。

### 3.56 新会话 / 未选择对话不弹记忆选择窗

**领域选择命中范围**：弹窗与侧边栏的领域行使用非 label 容器，select 有独立可访问名称；收窄控件宽度本身挡不住外层 label 转发空白点击。`scripts/check-scope-diagnostics-browser.mjs` 使用真实浏览器验证空白/提示区域不聚焦、不展开领域控件，并验证词典跨库切换及写入无 403、错误会话凭据仍被服务端拒绝。

先核对客户端的新旧会话闸：首次非空列表里的已有内容会话属于历史基线，绑定缺字段或开关不同都不能让它进入弹窗 RPC；观察到空白或基线后新增的会话才可询问。否则把「没选过域」当成「新会话」，就会升级后重问所有老会话。合格的新会话再看 `getSessionPromptState`：`shouldPrompt:false` 表示文件夹两层关闭；`newSessionPromptDismissed` 只在会话或文件夹已定好范围时静默套默认值，不能覆盖明确开关。`domainSource:'chosen'` 作为已答凭据，不靠字段缺失判断新旧。`tests/new-session-gate.test.mjs` 覆盖已开/已关/无绑定的老会话、首次异步列表、首条消息竞态、插件新增会话及已有选择保留；桌面浏览器脚本同时断言历史会话无 RPC、无弹窗、无绑定变化。


### 整理提示工具不可用或模型在续写对话

先对照子会话的 `request/header.tools`、模型返回的工具调用和库中实际落盘的 ID。宿主声明工具并不能证明中间适配器已转发。`dsh-agy-link@0.6.110` 的反向 MCP 桥接默认关闭。使用该路线时检查 `mcpBridge` 及 `mcpToolAllowlist` 是否允许记忆写入工具。也可以在记忆维护中指定支持工具的模型。插件不会自行更换服务商或提升权限。

`tools-unavailable` 即使缺少任务 ID 也会保留为失败，有冲突的身份仍会拒绝。子会话未调用工具且续写父对话时不结算，也不认领并发写入。自动整理对缺工具的会话和路线组合暂停 24 小时。Antigravity 明确报告缺工具时，同一路线另暂停 6 小时。手动尝试可以复核修复结果，切换可用路线可继续处理。失败不推进游标。模型输出被截断时检查宿主的输出限制。`low` 是思考强度，无法保证输出长度。

### 3.61 全局提炼遇已删会话整批失败、删会话仍被自动提炼、远程向量批量超限（2026-12-16）

**症状**：全局提炼因一个已删除会话整批报错，或自动提炼持续选中已删除会话；远程 embedding 端点（如 DashScope/Qwen MaaS）在提交多条记忆时报 `batch size is invalid, it should not be larger than 10`。

**落点与修复**：`cycle.js runCurationPass` 的候选过滤排除 `sessionGone`，并在任务真正成功后才推进 `lastCurateAt`（失败写 `curationRetryAt`，默认 30 分钟后重试）；`curator.js startGlobalCuration` 逐会话 `readSession`，确认会话不存在时标记 `sessionGone` 并跳过，其余会话照常提炼，临时读失败也不再把整批打断；`memu.js commit` 把 `recall_files` 按 3 个一组顺序提交并合并结果，同时远程 API 路由向引擎传 `MEMU_EMBED_BATCH_SIZE=10`（显式进程环境变量优先），由 MemU 自己按输入条数分片，覆盖单条长记忆被切成多段的情况。

**守卫测试**：`tests/curator-contract.test.mjs` 覆盖删除会话标记并跳过、可读会话继续；`tests/cycle.test.mjs` 覆盖过滤 `sessionGone`、成功后推进/失败不推进时间表；`tests/memu-commit.test.mjs` 覆盖 7 条记录分 3 批合并、单批兼容和默认批量。`scripts/check-coordination-live-host.mjs` 在 DSH 0.2.2-rc.5 与 0.3.0-rc.2 的真实宿主进程中验证插件加载与公开服务；真实 web profile 的启动实测走隔离 home，不触碰生产记忆数据。

**用户侧**：已删除会话会在下一次提炼中被跳过并停止参与自动提炼；失败后 30 分钟重试，不再等一个完整提炼周期。仍遇到单批超限时可在环境里显式设置 `MEMU_EMBED_BATCH_SIZE`（正整数）。`tar` 已升至 8.0.5，因此插件要求 Node ≥22。

### 3.62 诊断长期 workers/rpc degraded、实体复核 observe-failed、复查 JSON 解析失败（2026-12-17）

**症状**：底层记忆库、引擎和向量都正常，但诊断报告长期 `workers=degraded`；`state.json` 里大量 `lastSleepError` 属于已标记 `sessionGone` 的旧会话或 `memoryOwnerSessionId` 的内部子会话；`rpc=degraded` 却只在诊断环底部看到数天前旧插件版本的 RPC 错误；实体复核给大量旧会话留下 `lastAnchorReviewError=observe-failed` 并约每小时重试；修复思考强度拒绝后仍偶发 `MAINTENANCE_REVIEW_FAILED` 的 parse 阶段 `SyntaxError`（栈在 `maintenance-review.js` 的 `JSON.parse`）。

**落点与修复**：`cycle.js` 的 `sessionGone` 分支改为清空 `lastSleepError`，`environment-check.js reportState` 不再把 `sessionGone` 或内部 worker 绑定的旧错误/旧 epoch 计入健康；`inbound.js` 在复活已删绑定时清掉这些旧字段。`state.js isInternalSessionBinding` 同时识别显式 `consolidationFork`、`memoryOwnerSessionId` 和内部 id 前缀，睡眠、自动提炼、实体复核、维护候选均据此过滤丢失 flag 的旧 fork。`auto-link/review.js` 对快照的 session-not-found 标记 `sessionGone` 并清除重试/错误字段；临时租约失败仍按小时退避。`maintenance-review.js parseMaintenanceReview` 容忍围栏和前后说明，并在同一个超时预算内对非法 schema/JSON 重试一次格式纠正；第二次仍失败才保留原诊断。`collectDiagnosticReport` 的 RPC 健康只按**当前运行插件版本、当前 RPC 实现指纹与最近 24 小时**内可归因的 `RPC_HANDLER_FAILED` 降级；旧版本、同版本号的旧构建、无构建凭据、无版本与过期记录保留在诊断列表，并计入 `historicalFailures` / `otherVersionFailures` / `unattributedFailures` / `expiredFailures`，因此重新发布同一版本号也不会继承旧本地构建的误报。`cycle.js` 的禁用库判定改用 `effectiveScope`，跳过并清理旧的策略错误，不再把“私有记忆已禁用”记为整理失败。

**守卫**：`tests/cycle.test.mjs` 覆盖已删会话不保留错误、文件夹禁用策略清理旧错；`tests/anchor-review.test.mjs` 与 `tests/entity-review.test.mjs` 覆盖遗留内部 worker 过滤、快照 not-found 退役与临时失败退避；`tests/diagnostic-report.test.mjs` 覆盖已删/内部绑定不顶住 workers 健康；`tests/environment-check.test.mjs` 覆盖当前版本、当前实现指纹与 24 小时窗口归因；`tests/diagnostic-wiring.test.mjs` 覆盖当前构建近期 RPC 错误降级、过期错误不降级但仍保留；`tests/maintenance.test.mjs` 覆盖围栏/前后说明解析和畸形首次回复的单次纠错成功。

**用户侧**：新版本加载后，旧已删会话与遗留内部 worker 的计数不再使 `workers` 变黄；真实仍在活动会话上的 `lastSleepError` 和当前实现最近 24 小时的 RPC 故障仍会如实报告。旧 `lastRecallError`、旧版本、同版本号的旧构建或过时 RPC 记录仍可在诊断列表中查看，不等于当前召回/通信失败。

### 3.63 记忆能力增强（1.6.0）常见症状与守卫

- **证据目录不增长 / 时间线没有原话**：先确认会话已绑定私库且 `evidenceEnabled !== false`；只有宿主已准入的原生 `user/message`（`source.kind === 'user'` 且通过 `integrationHumanAllowed`）、assistant 文本与 `tool/result` 文本会入库，插件注入消息与合成上下文按设计不入证据。写入失败 fail-open，诊断码 `EVIDENCE_APPEND_FAILED`，不阻断聊天。
- **工作集块没出现**：普通回合不注入是修复后的正常行为，只在压缩/重建触发 `reinjectPending` 时补齐；首轮或证据层无历史时也为空；必须已有本会话已持久化的先前 user/assistant 证据且排除本步 decision 消息后仍有内容；预算不足或开关 `workingSetEnabled=false` 也省略；异常留 `WORKING_SET_FAILED` 诊断，不影响锚点/召回。
- **发送前守护没拦截 / 误拦**：确认宿主公开了 `tools/pre-execute` 或 `ctx.tools.guard`（缺失会警告并禁用；两者都有时都会注册，同一调用只判定一次）；工具名需被识别（默认含 `qq_send`/`send_message` 等，可用 `outboundGuardTools` 追加）。默认只对受限记忆（`secret` / `never_say` / `only_if_asked` / 带第三方 context）的近逐字覆盖拦截；同作用域普通对话证据绝不自动当秘密源，`outboundGuardEvidence` 默认关且开启也只检查带受限/隐藏/保密标记的证据。受众被账本证明已知则放行；拒绝理由固定不含秘密，审计只记分数/决策。当前实现为零模型检查，不做模型复核；两条接入路径命中同一 execution 时去重，异常 fail-open。
- **时间线返回 MEMORY_CHANGED**：翻页期间库索引或证据清单变化，游标 revision 失效，从第一页重读；`action:"timeline"` 的骨架不含正文，展开用精确 id 读取或 `action:"evidence"`。全局时间线沿用精确 id 读取条件，先筛选再计数、分页。`topic` 只筛选匹配项，不能让 `only_if_asked` 标题进入全局时间线。
- **写入被拒 QUOTE_NOT_FOUND / ASSISTANT_ECHO_REJECTED**：证据层已有本会话记录时，引用片段必须能在证据原文归一化匹配，匹配范围是新近 2,000 条而非最旧一页；助手消息不能记成用户事实，改用 `source=assistant_said`/`inferred`。外部工具回合污点导致 `source_kind` 降为 `inferred` 时，需用户同/下一回合明确确认才可记 `user_said`；`memu_private_recall` 等只读记忆查询，以及已核实全部来自用户逐字原话的引用，不会被该污点降级。旧库/无证据记录时这些证据项保持中性。
- **派生摘要不注入**：证据被归档/隐藏/删除/取代/过期或上下文/披露收紧后，关系快照读取会重算并回退有效旧版或隐藏；`stale=true` / `injectable=false` 的条目退出召回与注入。正文与历史不会被删除。
- **软淡化没有生效**：`retentionSoftFade` 默认 false；开启后仅到期 short_term 且非未结承诺/开放事项会变 `faded`，不参与自动注入/锚点，显式高相关只在末尾并标「已淡化」；晋升/再激活恢复 active。

### 3.64 复核费用、未选对话默认全开、入站队列满、外发误拦与诊断红点（1.6.1）

**症状**：① 后台复核跟着 5 分钟清扫走，单个会话一天几十次只读子会话，费用顶不住；设置里选了复核模型却仍走父会话/官方 route；单轮最多只看 2 条，积压永远追不上。② 新对话弹窗没被作答（手机端原生界面把 web 弹窗整个盖住）时会话默认把两层记忆全打开。③ 同一会话每一步都记一条 `INBOUND_QUEUE_FULL`，入站队列长期停在 32 条上限，原生输入只能降级直读。④ 手机 WebUI 顶栏标签条多出一条比页面更白的底；侧栏品牌位是一块纯色方块。⑤ 群聊里正常发言被外发守护判成「涉及受限来源」；8~12 字短回复也会被拦。⑥ 只走 `ctx.tools.guard` 的宿主里守护统计不涨（`stats.checked/allowed` 与 pre-execute 路径对不上）。⑦ fork 被额外工具挡住、自动回退 worker 之后，会话被永久钉在 worker（哪怕这次 worker 也失败了）。⑧ 诊断页红点一直亮，`MEMU_WARNING` 一天排出一串同一句，且消息被脱敏成 hash 后无从定位。

**落点与修复**：
- 复核节流：新增 `reviewIntervalHours`（默认 12）与 `reviewBatchSize`（默认 8，均 ≥1 无上限）；`maintenance-runner` 攒批（攒够一批或到间隔才发起）并把整批塞进**一条**只读子会话，逐条仍按 `assignedId` 验收证据；删掉 `reviewed >= 2` 与「每轮最多两批」的硬帽；`auto-link/review.js` 的 5/15 分钟重排改按间隔。`reviewModel` 空=跟随主宿主，非空为 `<provider>/<model>`，**非法值明确返回 `invalid-review-model`**，绝不静默换模型。`maintenance-review` 增加 route 级熔断：同一 route 连续 3 次传输层失败（拒连/鉴权/限流/整轮超时）暂停 30 分钟起、指数退避封顶 6 小时，暂停期间按间隔延后且只记一条活动。
- 未选对话默认关闭：`newSessionDefault` 默认 `off`，`ensureSession` 首次绑定就写两层 false（库仍按文件夹策略挂载）；询问弹窗默认卡为「关闭」，且弹窗一发出先写 `source:'default-off'`——这条写入**不留下 `chosen` 凭据**，避免顶掉「不再询问时的默认范围」；无当前对话时记忆面板显示空态而不是骨架屏或全量记忆。测试基线由 `tests/loader-register.mjs` 的 `DSH_MEMU_TEST_DEFAULT_SCOPE=both` 拨回，生产默认仍是 off。
- 入站队列死锁：`injectForStep` 在 `admissionFor` 为 null 时直接返回，但这一步之前已把原生消息写进 journal；`finishInbound` 只在注入路径调用且只放行 `nativeAdmitted` 的条目，于是队列只进不出。新增 `settleNativeInbound`，在两条「关闭」早退分支把 `host.user` 条目按已读入 `seen` 结算，外部 producer 保持原重试语义。
- 手机壳样式：窄屏 `.dshm-nav` 吸顶底从 `color-mix(--dsw-alias-bg-base 96%)` 改为 `transparent`（标签胶囊自带底色）；`.dshm-brand-tile` 不再铺 `brand-primary`，图标加载失败时隐藏破图占位（宿主侧栏没有 `ui-assets` 路由）。
- 外发守护：`classifyOutboundTool` 的渠道为 `public | group | non-public` 三档，`isGroup` 不并进 public；`containmentScore` 的「草稿覆盖率」方向要求草稿 ≥24 字且命中 ≥8 个 trigram，短回复只按「秘密被覆盖比例」判定。同步 `ctx.tools.guard` 路径补 `stats.checked/allowed`；启用 `outboundGuardEvidence` 时打一条一次性 warn 说明覆盖面。当前实现为零模型检查，不做模型复核。
- 回退落盘：`private.js` 的 fork→worker 自动回退改为 `second.ok === true` 之后才写 `consolidationRunnerAuto`，失败时日志明写「本次未成功，不写入会话级回退标记」，`runnerFallback.persisted` 如实为 false。
- 诊断红点：`health.attention` 只统计**当前插件版本 + 最近 7 天 + error 级**条目（不再用 `recentErrors.length > 0` 与永不清零的 `recallFailures`）；`MEMU_WARNING` 去重窗口改 24 小时（同 hash 只累加 count）；`warn()` 附带调用点写进条目 `hint`（如「warn 来源：activity-log.js:86」），脱敏后仍可定位。

**守卫**：`tests/maintenance.test.mjs`（12 小时间隔、攒批合并成一次调用、`reviewModel` 生效/非法值拒绝/跟随宿主、route 熔断只记一次、空批不建子会话、无上限校验）；`tests/anchor-review.test.mjs`（无待确认项不调模型、证据改变等间隔才重开）；`tests/new-session-gate.test.mjs`（默认卡为关闭、未作答只写 `default-off`）；`tests/issue2-chain.test.mjs`（未弹窗的新会话默认关闭但库仍挂载、默认关闭不写 `chosen`）；`tests/inbound.test.mjs`（关闭记忆 40 步不撑满队列）；`tests/outbound-guard.test.mjs`（群聊独立档、短回复不误拦、sync 路径计数）；`tests/consolidation-fork.test.mjs`（worker 失败不落盘）；`tests/diagnostics.test.mjs` 与 `tests/environment-check.test.mjs`（按天合并、warn 调用点、红点口径）。

**用户侧**：升级后旧的 `CONSOLIDATION_GUARDED_TOOLS`、`MAINTENANCE_REVIEW_FAILED` 与旧增量索引告警等历史条目仍留在诊断列表里，但不再点亮红点；想让新会话默认开启记忆，把「不再询问时的新会话默认范围」改成私有/共享/两者即可，无需改代码。复核节奏与复核模型在「记忆维护」组；遇到「无端提示受限来源」，先看诊断里的 `OUTBOUND_RESTRICTED_SOURCE` 分数，必要时临时关闭 `outboundGuardEnabled`，并把草稿与分数一起反馈。

### 3.65 旧向量库缺 `UNIQUE(name)` 导致写入失败或同名重复行

**症状**：升级后首次向量写入报 `ON CONFLICT clause does not match any PRIMARY KEY or UNIQUE constraint`，或旧 `libraries/<id>.sqlite3` 的 `memu_recall_files` 里同一个 `name` 出现多行；`memu_status` / JSON 索引仍可读，但重复写入表现不稳定。

**落点与处理**：旧 Python MemU 创建的 SQLite 表可能缺 `UNIQUE(name)`。`lib/sqlite-store.js:ensureRecallSchema()` 在每个库打开时做无损升级：

- 没有重复 `name` 时，创建 `memu_recall_files_name_unique_idx` 唯一索引，后续走 `ON CONFLICT(name) DO UPDATE`，保留原行 id；
- 已有重复 `name` 时先不强行建唯一索引；读取侧按 `updated_at DESC, id DESC` 只取同名最新行。下一次提交该名称时，在事务内更新最新行并删除其它被取代的重复行及其 segments；其它名称不受影响，之后可补建唯一索引；
- 该降级只影响本地向量提交，JSON 索引始终保存记忆。若提交仍失败，条目会带 `vectorPending`；设置页读取到可准入的待补条目后会自动 force 重建，失败时保留手动重试入口，不能用手工删库代替。

**守卫**：`tests/sqlite-store.test.mjs` 的 legacy no-unique upsert、defensive latest-row read 与 duplicate-row cleanup 用例；兼容矩阵见 `docs/plugin-upgrade-compat.md`。

### 3.66 跨分支恢复、旧上下文关联与受管目录重定向

**症状**：另一分支或角色能恢复并读到删除暂存正文；改分支、改说话人或清边界后，冲突候选仍按旧上下文判断；旧条目只有顶层 `branch_id` / `known_by` 时出现跨分支事实键、实体提及或候选；关闭私有记忆后仍能经导入或待复核列表访问私库。另有 `index/`、`evidence/`、`sessions/`、`attachments/`、`lexicon/` 被替换为符号链接或 Windows junction 时，插件读写、导出、隔离或删除到数据根之外的文件。

**落点与处理**：删除恢复在 `lib/application/memory-delete-service.js` 内按暂存条目重新授权，并在任何索引、向量或暂存写入之前完成；路由不再用活索引中已删除的 id 阻挡合法恢复。`lib/memory.js` 的冲突候选固定使用更新后的有效上下文，同时保留条目中未被编辑的身份字段。`lib/private-links.js` 与 `lib/core/auto-link/decide.js` 统一使用 `effectiveEntryContext`，无需迁移或回填旧数据。导入、批次撤销和私有待复核列表复用会话作用域校验，无 `sessionId` 的管理面行为不变。

受管路径在读写、导出、隔离或删除前核验真实路径，拒绝符号链接、junction 与越界目标，不自动改链、迁移或清理目标。证据主要入口报 `EVIDENCE_UNSAFE_ROOT` / `EVIDENCE_UNSAFE_DIR`；无副作用的 manifest 快照读取保留 `null` 返回并记录警告。SQLite 镜像不扫描重定向的 `index/` 或 `lexicon/`，缺源跳过期间不会把既有镜像行当已消失删除。移动整个数据根、使用正常真实目录、直接编辑根内 JSON 与首次写入仍受支持。

**守卫**：`tests/memory-delete-service.test.mjs`、`tests/ops-hardening.test.mjs`、`tests/context-scope.test.mjs`、`tests/auto-link-decide.test.mjs` 与 `tests/core-bugfix-regressions.test.mjs` 覆盖权限、更新冲突、候选和管理面兼容；`tests/managed-root-escape-storage.test.mjs` 与 `tests/managed-root-escape-transfer-index.test.mjs` 在隔离临时目录创建 junction，断言外部文件不被读取、改写、隔离或删除，并覆盖正常迁移与首次写入。

### 3.67 记忆全关或仅开全局时外部压缩一直等游标

**症状**：`bound: true`，但 `checkedThroughSeq` 一直为空或停在旧位置，直到紧急水位才折叠。

**落点与处理**：绑定不代表能整理。检查压缩插件是否读取了 `getSessionSyncState` 的 `consolidationEligible`。已绑定普通会话返回 `false` 时免除游标限制，但仍需让路、申请许可并提交结果。`true` 或字段缺失时，不能把两个空游标解释为记忆关闭。只升级 MemU 不会改变旧调用方的判断，见 [接入契约](compaction-coordination.md)。

**守卫**：`tests/coordination-service.test.mjs` 覆盖开关切换、文件夹限制和在途任务；`scripts/check-coordination-live-host.mjs` 在隔离宿主验证默认关闭会话的许可与提交。

### 3.68 DSH 0.4 升级后插件停在 `waiting for service: timer`

**症状**：内置插件页或插件市场安装、升级后提示 `dsh-memu-memory: pending (waiting for service: timer)`，完全重启也一样；其他插件继续运行，记忆工具和后台维护没有启动。

**落点与处理**：DSH `0.4.0` 线起 Cordis 的 timer 服务键从 `timer` 改为 `std:timer`，`ctx.timeout()` / `ctx.interval()` helper 名称不变，但插件必须注入宿主提供的服务名。`lib/index.js` 的静态 `inject` 只保留必选的 `tools`，由 `bindTimerService()` 用两个 Cordis 子注入等待 `std:timer` 与旧 `timer`，只让实际存在的一代绑定启动引导和周期清扫。旧宿主仍走 `timer`；两条服务同时存在时不会重复注册周期清扫。

**守卫**：`tests/activation.test.mjs` 用真实 Cordis 分别提供 `std:timer`、旧 `timer` 和两者，断言只注册一次周期清扫并在卸载时释放；`scripts/check-coordination-live-host.mjs` 在 DSH `0.4.0-rc.1` 隔离宿主上验证插件成功激活并暴露协同服务。宿主台账见 `docs/host-versions.md` §13.1/§13.3。
