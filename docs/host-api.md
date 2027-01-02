# 宿主事实与 API 速查 — dsh-memu-memory

本文汇总插件使用的宿主接口与能力探测方式。逐构建的核对等级见 `docs/host-versions.md`，适配流程见 `docs/host-adaptation.md`。

> §6.3「取 sessionId 的三种形状」是排错高频项，放在 `docs/troubleshooting.md` 附录 D。

## 6. 宿主事实与 API 速查


### 6.1 DSH 没有 embedding 能力

`ctx.llm`（`LlmRuntime`）提供 stream、provider 和模型发现，不提供 embed 接口。宿主的 API gateway 是 RPC 通道，不是 OpenAI 兼容 embedding REST 服务；插件不能将共享 `/api` 用作向量服务。

本地向量能力由插件配置的受管运行时或独立 OpenAI 兼容 embedding 服务提供，不依赖宿主模型路由。外部服务可以使用单独的 baseURL 与凭据；远程 MemU 配置使用 `~/.memu/config.env`，不读取宿主 keychain。安装与配置见 `docs/env-and-commands.md`。

### 6.2 工作区注册表在宿主侧可读

`ctx.workspaceRegistry`：`list()`（同步）/ `get(id)` / `resolveByPath(path)` / `delete(id)` / `realpathNormalize`；`Workspace.path` 是 create 时 `fs.realpath` 规范化的值，与 `normalizeCwd` 同口径；`status()` 返回 `ok | missing-dir`，只查不改。

**关键**：从 DSH 删工作区**不删任何磁盘数据**（目录和 session log 都在），只取消注册。所以**记忆库归档必须看 registry 里还在不在，绝不能用 `fs.existsSync`**——文件夹被删 ≠ 从 DSH 移除，反之亦然。订阅 `ctx.on("domain/changed", ...)`（`dsh-storage-domain`），`change.domain === "workspace"` 时 `deleted` / order-put 就是移除信号。客户端侧服务名 `workspaceController`、命名空间 `workspace`，**没有 remote `list()`**，只有 `follow(signal)`。


### 6.4 读历史会话与标题

- `ctx.sessionQuery.listSessions()` / `readSession()` / `observeSession()`。
- 观察租约在提供 `data.readEvents` 时按固定 `cursor + 1` 异步读取，完成后释放；缺方法的受支持宿主保留 `events` 读取，方法抛错不当空日志。`captureSessionSnapshot` 与全局整理的观察回退共用这一入口，持久日志领先的交叉核对继续执行。
- `SessionRecord` 只有 `{ header, live, persisted, formatStatus }`，**没有 title**。
- 标题走 `readTitleSnapshots(ids)` → 每项 `{ sessionId, status, value: { session, title? } }`，文本在 `value.title.title`；`status === "rejected"` 的项只有 `reason`。未命名会话没有 title 事件，UI 必须准备短 id 回退。


### 6.5 fork、followup 与「等它跑完」

- 旧版 `ctx.sessions.fork` 已不属于当前跨版本公共基线。新版 Session/SessionStore 接口与实现拆分，插件整理继续使用下面的 `agents.create` 种子入口，不直接构造 Session；逐构建差异见 `docs/host-versions.md` §13.3。
- 历史会话整理走**种子重建**：`sessionQuery.readSession(id)` → `{ session, events, inheritedEventCount }` → `buildForkSeed(events, lastSeq)`（`@deepseek-ai/dsh-session`，可选 peer，动态 import）→ `ctx.agents.create({ sessionId, meta: { cwd, parentSession, isSeeded, agentPreset }, inheritedEventCount: lastSeq + 1, seed, agentOptions, signal })` → `{ agent, dispose }`。
- `meta.agentPreset` 若提供就必须是字符串；无预设写 `''`，不能写 `null`。fork、worker、只读维护复查共用 `agentPresetForHeader`；内部预设选择的显式 null 语义不变，空预设不调用 mount。能力差异不按版本号分支。
- **fork 不继承父 Agent 的 options**：`agentOptions` 必须显式传顶层字段（不是 `meta`）。活跃会话取 `ctx.get("agents").get(id).session.requestHeader().config`；关闭会话取事件里最后一条 `request/header` 的 `data.header.config`。至少要有 `provider` / `model`（可带 `reasoningEffort`、`maxTokens`）；两处都没有就不要创建 fork，否则标准预设会在首步因 `{{model}}` 无值而死。
- `agent.followup(msg)` 只入队并唤醒 driver，**返回 void**；`await agent.whenIdle()` 只表示 driver 停了，**不代表这一轮成功**。followup 前订阅 `ctx.on("session/event", (session, event) => ...)`，只认 `session === agent.session` 且 `event.type === "turn/end"`；`whenIdle` 后检查 `event.data.reason.kind === "completed"`，`error` / `aborted` / 没有 `turn/end` 都按失败处理，不能推进整理游标。fork 整理必须 `whenIdle` 后再 `dispose`。
- **followup 会把消息画在输入框上方**（可编辑/可删）——这就是「整理提示出现在待发栏」的原因。**v0.4 起所有整理走 fork（§3.11），后台作业一律不碰 followup**。


### 6.6 定时器

`ctx.interval`（cordis 随作用域回收；没有才退回 unref 的 `setInterval`）是插件级周期清扫用的那一把。`ctx.schedule` 是可选的**宿主级任务表**，先探测 `create/list/edit` 再调用（`lib/salient-wake.js` 的 `scheduleFlavor()`）。

**0.2.2+ 宿主级任务表（日期唤醒使用这一代）**

```js
schedule.create({
  title,                                   // ≤120 字，非空
  prompt,                                  // 每次触发发送的正文
  timing: { kind: 'at', at: { date: 'YYYY-MM-DD', time: 'HH:mm:ss', time_zone: 'IANA|UTC' } },
  target: { kind: 'session', sessionId },  // 省略则首次投递时新建会话
})
schedule.list({ limit: 500 })              // -> { items, shown, total, limit, offset }，不是数组
schedule.edit({ id, action: 'delete' })    // 已结束的任务同样可以删
```

- `ScheduleTiming` 支持 `after/at/every/daily/weekly/cron/rrule`。结构化 `at` 的三个字段都必填。插件设置 `salientWakeHour` 仍是 `HH:mm`，创建任务时补秒，例如 `09:17:00`。只传 `09:17` 会被宿主拒绝（`invalid_rule`）。
- 任务状态是 `active | paused | ended`；`paused` 是用户的显式暂停，不恢复。
- 到点提醒走 `agent.followup(...)`，可以开启新回合；冷会话由 `sessionController.resolveAgent` 自动 resume。任务变更通知走 `agent.inject(...)`，随下一步送入，不独立开启回合。两者都是 `role: 'user'`、`source.kind: 'schedule'`，不能当成真实人类发言。单独的定时提醒不触发普通记忆注入或新规则消息，提示本身须提供必要的上下文；同批真实人类发言仍正常处理。
- `ctx.get('schedule')` 是**可选服务**：desktop / web 组合里有，别的宿主可能是 `undefined` 或抛错，必须 warn 后降级，不能让周期失败。
- 投递是 at-least-once，receipt 只证明进了 inbox；任务持久化在宿主的 `storages/schedule.json`，用户在宿主 schedule UI 里看得见、也能手删。
- subagent 会话被 `validateTarget` 拒绝（错误码 `subagent_session`）。`invalid_rule` 既可能是会话已归档或不存在，也可能是时间格式错误或当地夏令时跳过了该时刻，不能仅凭错误码判断会话状态。

事件：`ctx.on("agent/status", { agent, status })`，`AgentStatus = idle | running`；另有 `session/created`、`session/disposed`、`session/flush`；事件类型含 `turn/start`、`turn/end`（`step/*`、`user/message…`）与 `compaction/*`。**`turn/end` 不 await flush，不要在那里读存储；判 fork 成败只读事件对象本身。**


### 6.7 RPC、slot 与注入折叠

```js
ctx.inject([connection, webServer], c => c.effect(() =>
  c.webServer.register({ kind: prefix, path: /dsh-memu-memory, handler })));
// handler 复用 WebServer 的 peer；缺 peer 时能力探测来源守卫，再做 envelope 编解码
ctx.slots.inject(settings.section, ...)              // 设置页
ctx.inject([sidebarRightTabs], ...) + ctx.slots.register({ name: sidebar.right.pane.tab, key })
```

- 右侧栏 tab 的 `guide` 条目支持可选 `icon: ComponentType<IconProps>`：宿主 `GuideBody` 会绘制该组件（插件传 `GlyphStack` 内联 SVG，使用 `currentColor`）；缺省时宿主只画占位立方体，rc.3 的「更多」工具网格里看起来像空白。`icon` 必须随 tab 注册一起提供，不要只依赖宿主占位。
- 客户端当前 session：`sidebar.right.pane.tab` body 的 `sessionId` prop；客户端会话列表：`ctx.sessions.list`（`ObservableSnapshot`）。
- **库级授权回调（管理/standalone）**：宿主可提供 `c.connection.authorizeLibrary(req, { libraryId, operation })`。插件只接受严格的 `true`；缺失、`false`、非 `true` 或抛错都按 403 处理。嵌入式请求必须携带 `sessionId`，服务端用持久绑定的 `getSessionBinding(sessionId).libraryId` 与目标 `libraryId` 精确比较；显式 `libraryId`、URL、query 或客户端 token 都不是凭据。`operation` 目前为 `read`、`write`、`archive`、`delete`、`rename`、`restore`、`import`、`export`、`attachment.read`、`review.manage`。现代 prefix handler 直接复用宿主传入的已认证 peer；缺 peer 时才经 `requestRejectionOf` 兼容 `requestRejection`、`admit` 或 `isTrustedApiRequest`。ZIP import 在迭代 request body / `importMediaStream` 前完成库授权。
- `listReviews`/`resolveReview` 是双作用域端点。带私有 `libraryId` 时遵循同一 session/callback 约束；无 `libraryId`（全局审核队列）时：嵌入式请求（携带 `sessionId`）可读队列，但 `resolveReview` 写操作要求该 `sessionId` 存在且绑定仍然有效（空/悬空 sessionId 一律 403）；无 `sessionId` 的 standalone/管理请求必须通过 `authorizeLibrary(req, { libraryId: null, operation: 'review.manage' })`，宿主未实现该 operation 时 fail-closed（403）。`browseWall` 必须明确单库，不能无目标枚举私有库。
- **注入折叠是宿主自带的，不要自己做。** `dsh-client-ui-chat` 用 `ContextInjectionRow`（一个 `DisclosureRow`）渲染所有带 `source.kind` 的消息：折叠标题 `message.contextInjection`（跨会话召回为 `message.contextRecall`）。宿主认识的 `KNOWN_FORMS = instructions | catalog | snapshot | notice | relay | recall`；表外的 form 走 opaque，仍会折叠。
- producer label 就是 **kind 原文**（如 `plugin:dsh-memu-memory`），不可自定义。`form: recall` 只有在 `kind: session-reference` + `references[].label` 时才走专门的召回正文；本插件用 `recall` 只是拿一个折叠行，要一行可读的折叠摘要就用 `form: notice` + `source.summary`。

---

### 6.8 预设工具面与 guide 的验证边界

工具注册、模型可见工具表和 guide 投放是三个独立事实，验证时需要分别观察。

#### 标准会话

检查 `request/header.data.header.tools` 中实际发送给模型的工具名，不使用插件注册表代替该字段。guide 与动态记忆均为独立 plugin 消息，不属于 system prompt 段。应以唯一消息 id 统计投放，同一消息在快照中的重复出现不算重复注入。

#### 独立预设

最终工具名单由预设 bundle、宿主 scope 与工具限制共同决定；不能根据预设名称推断是否含有 `memu_*`。普通会话的注入监听与后台 fork/worker 的预设挂载、工具限制需要分别验证。验证使用隔离示例预设，不依赖特定用户的预设名称或历史会话。

#### 适配层与未覆盖范围

`lib/preset-scope.js` 兼容 `{ agent, owner, ctx }` record、裸 agent 以及 `agents.get(sessionId)?.ctx` 回退。若宿主只返回裸 agent 且无法取得 context，应保留可观察的降级信号；fake agent 的结构用例不能替代宿主运行验证。

#### 不可推断

- 工具已注册不代表已向当前模型暴露；缺少 `request/header` 工具表时保留未知状态。
- guide 消息存在不代表 `memu_*` 工具存在；规则消息的适用条件与工具面分别检查。
- 后台整理应检查 `restrictWorkerTools` 后的最终工具表，不能只看预设自带工具或 attach 结果。

复核方法：对 `<home>/sessions/<bucket>/<sessionId>/session.v4.jsonl.zstd` 逐 frame 解压，只提取请求工具名、消息 id 和 guide/anchor 标记；不打印会话正文，不将快照中的重复记录计作多次投放。

### 6.9 宿主版本适配记录

适配流程、调用链与决策见 `docs/host-adaptation.md`；本节只留稳定接口结论。逐构建的核对等级与未覆盖面统一见 `docs/host-versions.md` §13.1。

现代宿主的 WebServer prefix 路由声明 `auth:'required'` 并复用 handler 第三个参数的已认证 peer；没有 peer 时才执行旧来源守卫。记忆工具向 `defineTool` 同时传 `host: 'independent'` 与旧名 `environment: 'independent'`。宿主编译器只保留识别的字段，记忆数据始终属于绑定会话。React 18/19 均在 peer 范围内，客户端继续使用宿主注入的 React；Session 种子核对脚本按实际导出选择旧 `Session.create` 或新 `Session.fromData`。具体构建、证据与未覆盖面统一见宿主台账。

DSH `0.3.0-rc.3` 的窄 diff（相对 rc.2）主要集中在 computer-use、审批/提问 UI、原生工具注册表可选 `allow` 白名单、`working-directory-context` 可选 `required` 配置，以及 vendored Cordis 4.2.1 / Schemastery 3.20.1；插件直接使用的 `defineTool`/`tools.pre-execute`/`tools.guard`、`sessionQuery`、`subagents`、RPC 与 `settings.section`/`sidebarRightTabs` slot 未发生破坏性改名。rc.3 源码树若带有旧的 `lib/` 构建产物，`apps/cli/lib/bin.js --version` 可能按新 `package.json` 报 rc.3，而 Web 页面仍自报旧 rc.2 构建；必须先在宿主源码树用 Node 24.22.3 和仓库 pnpm 执行 `pnpm run build:lib` 再验证。

DSH `0.4.1-alpha.2`（源码核对与隔离真机见 `docs/host-versions.md` §13.1/§13.3）中与本插件直接相关的公开契约如下：

- 种子、导入和分叉数据先由 `sessionData.create(id, meta, { seed, inheritedEventCount, signal })` 取得，再交给 `agents.createFromData`。旧协议要求 `mode: 'create'`，新协议省略 `mode`，按公开方法签名区分（见 `docs/host-versions.md` §13.2）。调用时数据所有权移交给宿主，启动失败也由宿主关闭，调用方只在成功后管理返回的 `AgentHandle`。空会话用 `agents.create()`，恢复已有会话用 `agents.resume()`。
- 创建 `signal` 在 Agent 发布后脱离 handle。停止正在工作的 Agent 用 `agent.cancel({ kind:'hook', reason })`，随后等待 `whenIdle()` / `dispose()`；没有 `cancel` 的旧宿主才继续使用创建 signal。
- `workspaceRegistry` 实体不再有 `ws.path`；通过 `defaultEnvironmentId` 查询 `environments.mainDirectory()` 与 `resources`。
- `SubagentActivationSpec` 需要 `provider`、`label`、`signal`、`delivery`，任务字段（`parent` / `cwd` / `prompt` / `agentOptions`）在扁平规格顶层。全局整理使用 `spawn`、`caller` 与独立 abort signal。
- 宿主级 `schedule` 优先读 `catalog(): ScheduleCatalogEntry[]`；没有 `catalog` 时才校验 `list({ limit, offset })` 的 `{ items, shown, total, limit, offset }` 完整分页，再创建或删除任务。
- WebServer prefix 路由的 `auth:'required'` 只要求已准入 Peer，不限制为 owner。现代 Peer 身份位于 `peer.principal`；插件精确路由只允许 `principal.kind === 'owner'`，并同样检查 `connection.admit()` 返回的 peer，401/403/503 原样保留。
- 客户端 `window.__ModuleLoader__.load({ id, factory })` 的顶层 `id` 必须是包名；右侧栏 `sidebar.right.pane.tab` 的 `key` 必须是 `sidebarRightTabs.register()` 的 definition `id`，不是 `kind`。React 由宿主平台模块提供。
- `0.4.0` 线起 Cordis timer 服务键从 `timer` 改为 `std:timer`；`ctx.timeout()`、`ctx.interval()` 等 helper 的名称保持不变，但调用方必须注入当前宿主提供的服务键。插件父级只声明 `tools`，再通过子注入绑定实际存在的 `std:timer` 或旧 `timer`，不能把任一旧名写进静态 `inject`。
- `ctx.get(name)` 只接受一个参数（不再有 `strict` 第二参），可见性与属性访问一致：提供方 fiber 未就绪时，只有提供方自身、其后代或已注入该服务的调用方能读到。插件全部使用单参读取，并在用到时做方法存在性探测。
- `headless` 默认使用 `ptc`（`tool-registry-ptc`）：`request/header.tools` 只列 `run_code`，其余工具（含 `memu_*`）通过 PTC SDK 目录暴露；`session/create` 指定预设的 Web/桌面会话仍用 native 工具表，`request/header.tools` 直接列出 11 个 `memu_*`。`agentPresets/list` 的 `presets` 只含可选预设，未声明 `availability` 的自定义预设保持可选。

上述差异、`tools.getRegistration` / `tools.registered` 回退及旧代际回退路径均收敛在 `lib/host/compat.js`、`lib/rpc.js` 和 worker 生命周期调用点。

客户端启动图由 `dsh.client` 的 `platform`、`inject` 与 `immediately` 声明控制；`inject` 中没有启动图行的包会被忽略，不是错误。当前构建与逐版本核对以宿主台账为准。

### 6.10 工具执行前钩子与能力探测（1.6.0）

在已核对的 DSH `0.3.0-rc.2` 与 `0.3.0-rc.3` 源码与运行进程中，工具执行管道公开 `tools/pre-execute` waterfall（参数 `exec` 含 `name`、`arguments`、`agent`、`signal`，`next()` 返回 `{kind:'allow'}` 或 `{kind:'deny',reason}`），并公开 `ctx.tools.guard(fn)` 同步单调守卫。`lib/outbound-guard.js` 不再仅凭通用的 `ctx.on` 判断 `pre-execute` 可用：`ctx.tools.guard` 存在时以它作为可靠同步主面，同时并行挂 `tools/pre-execute` 供异步读取受限证据并执行完整检查；同一 execution 已经过 `pre-execute` 时后续 guard 跳过，避免重复判定。只有 `ctx.on` 而无 `guard` 的旧宿主仍挂 `pre-execute`；`guard` 存在但事件未实现时同步守护仍生效；两者都没有时才禁用并 `logger.warn`，不抛错、不阻断聊天、不改宿主源码。更早的宿主构建未经本轮逐一真机核对，按同一能力探测降级；不在代码里比较版本号。

宿主事件形状核对：`user/message` 事件数据是带 `role`、`source`、`content`、`id` 的消息对象；`assistant/message` 数据为 `{turn,step,message,stream}`；`tool/call` 数据为 `{turn,step,callId,name,arguments}`；`tool/result` 数据为 `{turn,step,message}`。证据采集只取这些事件中的模型可见文本，不取推理流与工具入参。

---
