# 改动与扩展 — dsh-memu-memory

改现有行为、加新东西、提交前自检时读这一份。排错 → `docs/troubleshooting.md`。
架构模块职责、当前边界与兼容入口 → `docs/architecture.md`。

## 4. 改动流程（修改现有行为）

### 4.1 四步

1. **定位链路**：先用 §2.2 那条链找到「这个行为在哪一步决定」，再读那个函数，不要从 UI 往下猜。
2. **最小改动**：一次只改一个语义，schema/文案/UI 不混在一个提交里——出了事无法二分。
3. **三层验证**（§4.2）：语法 → 针对性单测 → 全量、验收与自检。修改 `lib/webui/graph-view.js` 后先执行 `npm run build:graph`；修改 `lib/client-src/` 后先执行 `npm run build:client`，确保浏览器加载的 bundle 与源码一致。
4. **同步文档**（§4.4）。文档与代码不一致本身就是缺陷：读者照文档做就会出现「做了却不对」。

### 4.2 验证三件套

```bash
node --check lib/<改过的文件>.js     # 语法（源码是 ESM，别用 require 试）
npm test                             # 全量；内置 SQLite 用例默认运行，按平台核对跳过项
node scripts/acceptance-local.mjs    # 检查验收项；UI 改动仍需重新审查视觉结果
npm run check                        # node --check + i18n 键对齐 + package.json 可解析 + 文档预算 + 图谱 bundle 漂移
```

**结果口径**：同时记录当次 `node --test` 的 tests / pass / fail / skipped 与进程退出码，区分明确跳过、断言失败和进程异常。不要复制历史用例数量作为当前保证。测试使用独立临时数据，计时断言应兼容整包并行，日期敏感断言使用相对时间并能在一天中的任意时刻执行。

磁盘指纹验收要写入真实变化的数据，不能依赖相同内容重写恰好跨过文件系统的毫秒刻度。跨进程写入测试沿用 `retryStoreWrite` 处理有界锁忙，再核对每条意图、连续序号与哈希链；不得靠跳过用例或降低完整性断言换取通过。

### 4.3 每类改动的连带清单

| 改什么 | 必须一起看 | 覆盖它的测试 |
|---|---|---|
| 注入内容/顺序 | `budget.js` 换算、`injectedIds` 只在真正进文本后记、fail-open 信号 | `inject`、`snippet`、`appendix-b*` |
| 记忆字段/语义 | `checkEnums`、`privateRemember` 默认值、`decayStrength`/`recallScore`、旧条迁移 | `memory`、`humanlike`、`appendix-b*` |
| 更新侧/纠正入口 | `privateUpdate` 允许字段、`updateMemory` 的 `allowed`（未知键报错）、`tools.js` schema、`accuracy` 重算、`layer` 重复设置 | `update-fields`、`browser` |
| 工具入参/输出 | schema 描述（模型只看它）、`formatPrivateItem` 截断、错误码 | `tools` |
| RPC 方法 | 对应 `lib/application/routes/*-routes.js` handler、`lib/application/authorization.js` 的 `RPC_ROUTE_POLICY`、客户端 `call()`（验收 G-2 逐个核对） | `capability-contract`、`route-dependencies-boundary`、`browser`、`sidebar*` |
| UI 任何东西 | §7 全部约定、zh/en 两字典、`renderXxxItem` 拆分 | `client-render`、`webui`、`new-session-gate` |
| 提示词正文 | 各类型页变体、`{{变量}}` 是否都在 vars、`files` 白名单 | `prompts` |
| 引擎与运行时 | 内置 `node:sqlite` + FTS5 探针、旧 runtime 清理的预览/二次确认与路径保护、备份恢复 | `sqlite-store`、`backup`、`legacy-runtime-cleanup` |
| 图谱引擎 `lib/webui/graph-view.js` | 改完必须 `npm run build:graph`：浏览器只加载 `graph-view.bundle.js`，源码修复不重打包等于没修（`npm run check` 比对两者，漂移即红；生产安装没有 esbuild，该项自动 skip） | `graph-view` |
| 前端源模块 `lib/client-src/` | 改完必须 `npm run build:client`：`lib/client.js` 是按依赖拓扑拼装出的宿主 `__ModuleLoader__` 单闭包产物，不要手改；源模块用标准 ESM `import { ... } from './x.js'` 与尾部 `export { ... }`，跨模块引用必须显式 import（禁止循环依赖，`npm run check` 校验漂移） | `client` |
| 设置项 | `lib/settings-schema.js`、设置页控件、WebUI `settingRow`、反面语义 `invert`、`memoryStamp` 覆盖 | `settings-coverage`、`settings-plumbing`、`ui-defaults`、`sidebar-beat` |
| 统计计数 | `bumpStats` 调用点（只有语义动作能加）、90 天裁剪、零值与降级、`getStats` 不建库 | `stats`、`client-render` |

### 4.4 文档同步规则

| 改动类别 | 要更新的文档 |
|---|---|
| 任何行为变化 | `README.md` 的能力/限制段（写「谁受益」不写「改了哪个函数」）+ `docs/troubleshooting.md` §3 对应小节的「会坏在哪」 |
| UI 界面变化 | 两份 README 保留桌面截图，不展示窄屏图片；当前改动用隔离数据做桌面浏览器验证，证据写入 `logs/`，不要求窄屏验收。历史 `assets/screenshots/` 不作为当前版本已验收的证明 |
| UI 动效 / 模糊 / 副画布 | 合成负载（§7.7）：装饰层不许无限动画、模糊只给小 chrome、副画布由 `onPaint` 驱动；改完跑 `node scripts/check-idle-compositing.mjs` 数空闲帧 | `webui`（静态守卫） |
| 设计决策 / 取舍 | `README.md` 限制段 + `docs/memory-semantics.md` §8（**只写为什么，不写施工流水**） |
| 影响验收方式 | 能自动化的进 `scripts/acceptance-local.mjs`，行为级的进 `tests/`；都进不了说明还没想清楚 |
| 新增能力 / 数据结构 | `README.md` 能力表 + `tests/` 或验收脚本 |
| 新的失效信号 | `docs/troubleshooting.md` §3 对应小节（补症状、落点或守卫）+ 文件开头的症状速查表加一行 |
| 新旧插件升级 / 持久化字段 / 迁移 / 数据目录 / 向量代际 | `docs/plugin-upgrade-compat.md`（兼容矩阵 + 检查清单）；同步 `tests/legacy-upgrade-compat.test.mjs` |
| 改动硬规则本身 | `AGENTS.md` §1（精简）与 `docs/troubleshooting.md` 附录 E（全文）必须同改；G-1 会对比两边，AGENTS.md 另有 60000 字节预算闸门 |

---


## 5. 扩展点（新增功能）

每条按「文件顺序」写，照抄即可。**加完跑 §4.2。**

### 5.1 新增一个模型工具

1. `lib/tools.js`：实际走 `toolBase(name, description, parameters, execute, options)`，它包一层 `defineTool({ name, description, parameters, output: { schema, render }, timeoutMs, isConcurrencySafe, execute(args, exec) })`。字段名是 **`parameters`**（不是 `inputSchema`）、输出契约在 **`output.schema`**、`timeoutMs` 是**正数**（默认 60000）；`execute` 拿 `(args, exec)`，会话 id 用 `exec.agent.session.header.id`（§6.3）。
2. **描述是给模型看的契约**：写清默认值、拒绝条件、返回形状——模型读不到代码。
3. 主 agent **不注册**全局写入类工具（§1.2）。
4. `lib/index.js` 注册；`README.md` 工具表加一行。
5. `tests/tools.test.mjs` 加「正确入参成功 / 错误入参给可读错误」。

### 5.2 新增一个记忆字段（最贵的一类，先想清楚）

1. **写入侧**：`privateRemember` 给默认值——**默认值就是语义**（`source` 默认 `user_said` 等于把模型推断系统性抬成「用户说的引语」，默认 `inferred` 才诚实）。
2. **校验**：封闭枚举进 `checkEnums`（拼错会静默失去语义，比抛错更危险）。
3. **更新侧**：`privateUpdate` 允许表 + `rpc.js` 的 `allowed` + `tools.js` schema 一起加，否则模型和 UI 都改不了；`allowed` 外必须报错、派生字段重算、`layer='short_term'` 重复设置 = re-arm（§3.15）。
4. **读取侧**：`formatPrivate`/`formatGlobal` 要不要显示；`decayStrength`/`recallScore` 要不要乘进去。
5. **旧数据**：字段缺失当「默认值」不当「假」，**不做历史回填**——回填等于替过去的话改口供。
6. **UI**：要不要显示（一个 `Tag` 就够）、要不要可编辑（表单 + i18n 两字典）。
7. 测试：默认值、非法值、旧数据缺字段、序列化往返。

### 5.3 新增一个 RPC 方法

<!-- rpc-method-count: 117 -->

1. 在 `lib/application/routes/` 的对应域模块加入 handler（共 117 个方法），并在
   `lib/application/authorization.js` 的 `RPC_ROUTE_POLICY` 登记 operation、授权模式、副作用与
   `externalExposed`；`lib/contracts/capabilities.js` 从策略派生能力目录。路由注册表与策略的集合
   不一致会在加载时失败。
2. 返回**形状稳定**：客户端 `call()` 直接解构，列表类给 `{items, total}` 而不是裸数组。
3. `revisionOnly` 分支只回 `{revision, stamp}`、**不要求 sessionId**（三端轮询，设置页与独立页没会话）、**不塞业务数据**（每 2.5 秒一次）；顺带 `noteMemoryBeat()`，`memu_status` 靠它分「没写」与「没人轮询」。
4. 写成功后 `bumpMemoryRevision()`/`notifyMemoryWrite()`（§7）；能让 `state.json` 或索引落盘的写，`state.js` 自动记写事件供 `memu_status` 展示。
5. 跑 `tests/capability-contract.test.mjs`、`tests/route-dependencies-boundary.test.mjs`、`tests/browser.test.mjs`；验收 G-2 会把每个 `call()` 与路由方法对一遍。

### 5.4 新增一个设置项 / 设置页

1. 在 `lib/settings-schema.js` 的 `SETTINGS_SCHEMA` 加键（**唯一权威**）：默认值、类型/范围/enum
   校验、`tier`、`ui`、`rpcWritable`、`resettable` 与可选 `validator`；`lib/state.js` 从中构建
   `DEFAULT_SETTINGS` 并调用 `validateSettingsPatch`，设置 RPC 使用派生的
   `SETTINGS_ALLOWED_KEYS` / `SETTINGS_RESETTABLE_KEYS`，无需再维护第二份白名单。设置页里的
   `settings.x ?? N` 回落值必须等于 schema 默认值（`tests/ui-defaults.test.mjs` 守），白名单/重置/
   校验一致性由 `tests/settings-coverage.test.mjs` 与 `tests/settings-plumbing.test.mjs` 守卫。
2. 设置页源码在 `lib/client-src/settings/`（页面模型、区块与动作分开）：在对应区块渲染控件并复用
   `setSetting` / `flushSettings`；改完执行 `npm run build:client`，不得手改 `lib/client.js`。
3. 文案 zh/en 两字典都加，跑 `node scripts/check-i18n.mjs`；反面语义 → WebUI `settingRow(..., { invert: true })`。
4. 独立页（`lib/webui/`）要同步显示就走 `BroadcastChannel` 的 `memory-write`，并让 WebUI `settingRow` 读同一份 `getSettingsState`。
5. **新增整页**：`PAGE` 加键 → `pageDefs` → `pageBlocks` → 导航图标 → 两处文案 → 渲染探针（`tests/client-render.test.mjs` 逐页渲染）。

### 5.4.1 新增一条诊断 / 一个修复动作

诊断是**插件自己的体检**，与活动日志（`logs/activity.jsonl`，记"发生了什么"）刻意分开：活动日志给用户看流程，诊断记"哪里坏了、能怎么修"。

统一复制/下载使用 `getDiagnosticReport` 的 `text`；版本来源、返回 shape、只读边界和错误信号接线见「诊断报告契约」。外部异常不能只凭技术关键词放行原句，cause/detail/旧记录也必须重新脱敏。

1. **记一条**：`recordDiagnostic({level, scope, code, message, detail, hint, repair})`（`lib/diagnostics.js`）。`code` 用大写下划线常量，同一个 `(scope, code, message)` 在 60 秒窗口内只累加 `count`，不会刷屏；`detail` 里的 secret 会被 `redactSecrets`（`lib/paths.js:redactSecrets`）脱敏——**宁可少记，不可记明文 key**。
2. **让报错自动进来**：抛错路径统一走 `recordErrorDiagnostic(error, {source, detail})`；`error.code` 命中 `KNOWN_CODES` 表就自动带上 scope / 修复动作 / hint。
3. **登记故障码**：`KNOWN_CODES`（`lib/diagnostics.js`）里给 `{scope, repair, manual, hint}`。`repair` 必须是 `lib/environment-check.js` 里 `REPAIRS` 的键，否则诊断页只显示"无可用修复"。
4. **新增修复动作**：在 `lib/environment-check.js` 的 `REPAIRS` 加一项 `{label, run}`，同时决定它进 `SAFE_REPAIRS`（启动时自动跑、幂等、不删用户数据）还是 `MANUAL_REPAIRS`（必须用户点、可能重建索引或重装引擎）。**破坏性动作永远不进 SAFE**。
5. **每一项修复都要 `recordRepair({action, ok, detail})`**——失败也要进诊断，否则"修了但没修好"无从判断。
6. **检查项**：`runEnvironmentCheck` 的 items 形如 `{id, level, ok, title, detail, hint, repair}`，诊断页与启动弹窗都只认这个形状；加检查项记得在 `tests/environment-check.test.mjs` 里加一条"缺什么报什么"的用例。
7. 前端：诊断页 `diagnosticsBlock`（`lib/client.js`）已把"环境自检 + 诊断记录"两块渲染完，新动作不用改前端，只要出现在 `getRepairOptions` 里就会长出按钮。

### 5.5 新增一个提示词变体 / 类型页

1. 变体命名 `<name>.<domain>.md`，与基础稿同在 `lib/prompts/`。**只有三个 key 支持分域**：`system-guide`、`private-policy`、`private-consolidation`；`global-curator` 不分域（职责就是跨域整理）。
2. `package.json` 的 `files` 白名单必须覆盖 `lib/prompts/*.md`，否则 → `missing default prompt` → 会话崩（§3.7）。
3. 新增 `{{变量}}` 要同时改 `loadPromptForDomain` 的 vars（漏了会原样漏进提示词）。
4. 类型页是**数据**：`settings.promptDomains`，id 限 `[a-z0-9][a-z0-9_-]{0,23}`，`general` 内置不可删；新增页不要预建文件。
5. `manifest.json` 的键是解析后的键（如 `system-guide.rp`）；改 `syncPromptDefaults` 必须**先合并旧键**，否则清空用户覆盖记录。
6. 文案标准：一个鲜明特征 + 5~6 条可执行的行为指令 + 一条安全底线；禁止「更像角色一点」这类无法落地的描述，**安全底线不为风格让路**。

### 5.6 新增一个仿人偏置

先决定它挂哪儿：

| 挂点 | 作用 | 频率 | 代价 |
|---|---|---|---|
| `decayStrength`（`lib/memory.js`） | 改「这条还有多强」 | 每次读强度 | 影响一切下游，最容易过冲 |
| `recallScore`（`lib/memory.js`） | 改「这次谁排前面」 | 每次召回 | 只能重排，不能创造命中 |
| 注入渲染（`inject.js`/`snippet.js`） | 改「长什么样」 | 每次注入 | 只影响观感，最安全 |

纪律：**乘性因子限定在近似 1 的窄区间**（现有偏置多在 0.84–1.16），否则会压过语义命中，让检索变成「随机浮现」；写一条「语义明显更强时仍应胜出」的用例。还要问**它和已有偏置共线吗**——唤醒同调与情绪价偏置共线，实际只做到 ±16%，这种事要在注释里写清。

---


## 10. 提交前检查清单

有一条答不上就先别提交。每条后面括号里是**查哪一节**，理由不重复写。

**注入与召回**
- [ ] 传给 `buildRecall` / `privateRecall` / `globalRecall` 的 exec 是 `{ agent }`？（§6.3）
- [ ] 召回为空留了信号（`logger.warn` + `lastRecallError`）？（§1.10）
- [ ] `injectedIds` 记的是**真正进入文本**的条目？（§8.4）
- [ ] token 预算走 `lib/budget.js`，没有 `tokens * 3`？（§8.4）
- [ ] `pending_review` 被挡在注入与召回之外？（§3.9）
- [ ] 没有每步注入、记忆规则与动态记忆都没进 system prompt？

**数据安全**
- [ ] 读失败没被当成空数据（改名 `*.corrupt-<ts>` + 拒绝写入）？（§2.3 铁律一）
- [ ] `state.json` 合并写只用于记账字段，`index/*.json` 永远同步落盘？（§2.3 铁律三）
- [ ] 索引写入按 `libraryId` 串行化？（§2.3 铁律二）
- [ ] 旁路文件（`stats.js`）写坏只降级页面、不阻塞记忆读写、绝不抛错？
- [ ] 没有自动删除记忆；删会话只解绑不删库？（§1.5）
- [ ] 破坏性操作有二次确认，且确认前自动再备份？（§9.3）

**作用域**
- [ ] 文件夹 clamp 落在四处（`ensureSession` / `setSessionScope` / 注入准入 / 记忆读写）？（§2.3）
- [ ] 文件夹两开关都关 → 不弹窗、不建库、不注入？（§2.3）
- [ ] 纯读路径用 `peekBinding`，不是 `bindingFor`？（§2.3）

**消息与 source**
- [ ] 新消息点写 `plugin:dsh-memu-memory`，不是 `kind:plugin` + `plugin` 字段？（§3.2）
- [ ] 没有试图修复已落盘的 v4 污染行？（§3.2）
- [ ] `form: notice` 带了 `summary`？（§6.7）

**工具与 RPC**
- [ ] 工具描述写清了默认值、拒绝条件、返回形状？（§5.1）
- [ ] 主 agent 没有全局写入工具？（§1.2）
- [ ] 写成功后调了 `bumpMemoryRevision()` / `notifyMemoryWrite()`？（§5.3）
- [ ] `revisionOnly` 分支里没塞业务数据？（§5.3）
- [ ] 记忆浏览器的写只走白名单字段（`layer` / `pinReason` / `pinSource` 不许从浏览器写）？（§1.2）
- [ ] 新字段在 `privateUpdate` 与 `updateMemory` 的 `allowed` 里都有，未知键会报错？（§3.15）
- [ ] 改 `peak` / `arousal` / `confidence` 后 `accuracy` 重算了？`short_term` 重复设置是 re-arm？（§3.15）
- [ ] embedding 配置只回 `hasKey`，不回明文 key？（§6.1）

**UI**
- [ ] 没有新增内联 `S.*`，样式走 `dshm-`？（§7.3）
- [ ] `Button` 透传了 `title`？（§7.3）
- [ ] 「多选一」用 `.dshm-nav-list` / `.dshm-nav-item`，没写第二套？（§7.3）
- [ ] `<button>` 里没嵌 `role="button"`；破坏性操作用二次点击不是 `confirm`？（§7.3）
- [ ] 反面语义设置走了 `{ invert: true }`？（§7.4）
- [ ] `pageDefs` = `pageBlocks` = `PAGE` 三处一致，新增页过了渲染探针？（§7.5）
- [ ] 侧边栏首屏仍只有 1 个 RPC、不读记忆全文、不显示完整路径？（§7.4）
- [ ] 面板同步用 `useMemoryBeat`，心跳载荷仍只有 `{ revisionOnly: true }`？（§7.4）
- [ ] 写操作通知了别处，接收端不回播、不从消息取数据？（§7.4）

**提示词**
- [ ] 正文在 `lib/prompts/`，业务代码没硬编码？（§8.5）
- [ ] 新变体在 `package.json` 的 `files` 白名单里？（§5.5）
- [ ] 新 `{{变量}}` 在 `loadPromptForDomain` 的 vars 里传了？（§5.5）
- [ ] `syncPromptDefaults` 保留了 manifest 旧键？（§5.5）
- [ ] 「恢复默认」只删用户覆盖？（§8.5）

**引擎与安全**
- [ ] 引擎仍是内置 `node:sqlite` + FTS5，没有重新引入 Python/venv/uv 自动安装或 CLI 子进程？（§1.6）
- [ ] 旧运行时只经预览 token + 二次确认清理，且不触碰 `downloads/` 当前向量运行时或记忆索引？（§1.7、§9.3）
- [ ] 日志与提示词里没有 key？（§1.9）
- [ ] 没碰共享 `/api`？（§1.8）

**验证与文档**
- [ ] `node --check` 过了改的每个文件？
- [ ] `npm test` 成功退出，所有跳过项有明确条件，新增行为有对应用例？
- [ ] `node scripts/acceptance-local.mjs` 的全部验收项通过并成功退出？
- [ ] `npm run check` 输出 `all checks passed`？
- [ ] 新文案同时进了 `zh` / `en`？
- [ ] `README.md` 能力/限制段同步了？「会坏在哪」补进了 §3 对应段？

**发布与版本**
- [ ] 涉及持久化字段/设置/迁移/数据目录/向量代际时，已按 `docs/plugin-upgrade-compat.md` 检查旧数据兼容并更新兼容矩阵；`tests/legacy-upgrade-compat.test.mjs` 通过。
- [ ] 版本号严格紧跟已有 git tag：最新 tag 是 `vX.Y.Z` 时，下一个发布只能是 `X.Y.(Z+1)`，禁止跳号。
- [ ] 一个发布只对应一个 tag 与一条 CHANGELOG 条目；绝不把多个提交拆成多个版本连续发布，也不擅自补写未发布版本的历史条目。
- [ ] `package.json` / `package-lock.json` / `README.md` / `README.zh.md` / `CHANGELOG.md` 版本号一致后再打 tag 并推送（本机代理 `http://127.0.0.1:7890`）。

### 新增设置

唯一注册点是 `lib/settings-schema.js` 的 `SETTINGS_SCHEMA`；`DEFAULT_SETTINGS`、`validateSettingsPatch`、
`SETTINGS_ALLOWED_KEYS` 与 `SETTINGS_RESETTABLE_KEYS` 均由它派生。相关参数示例：`openLoopRemindDays`
（7，`[1,365]`）、`freshnessHint`（默认开）、`freshnessDays`（30，`[1,3650]`）、`salientWake`
（`off`/`schedule`，默认 off）、`salientWakeHour`（`HH:mm`）、`salientWakeTimeZone`（空=跟随系统，
非空必须有效 IANA）。另有 `curatorReviewMode`（`auto`/`review-all`，默认 auto）——全局提炼审核模式；
conflict 恒人审。退役键放进 `REMOVED_LEGACY_SETTING_KEYS`，在旧状态合并时静默丢弃。

### 锁顺序不变式

插件有多个文件锁（库索引、entities、词典、整理账本、向量代际闸）。当前唯一允许的嵌套方向是
`entity(file) → index(file)`（`deleteEntity` 先拿 entities 锁，再在锁内清入边并写索引；
`mergeEntities` 同向——实体锁内嵌套索引锁，且**先写索引改指、后删来源实体行**，中途崩溃最多留下可回收的实体，绝不会留下指向已消失实体的边），以及
`curator(vector) → index/lexicon(file)`（`curator.js` 的 managed 写闸先于索引/词典锁）。**不要**
在持有索引锁时回头拿 entities 锁，也不要在词典锁内拿向量闸——AB-BA 死锁不会在单会话测试里
稳定复现，但会在大库并发删除/改名时出现。`pruneOrphanEntities` 在 entities 锁内只读索引，不取
索引写锁；新增路径若需要写索引，先释放 entities 锁或明确记录新的方向。
