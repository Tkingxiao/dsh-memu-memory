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

`ctx.interval`（cordis 随作用域回收；没有才退回 unref 的 `setInterval`）是插件级周期清扫用的那一把。`ctx.schedule` 是**宿主任务表**，有两代 API，先探测再调用（`lib/salient-wake.js` 的 `scheduleFlavor()`）。

**0.2.2+ 宿主级任务表（日期唤醒使用这一代；2026-11-05 在 rc.1 核对）**

```js
schedule.create({
  title,                                   // ≤120 字，非空
  prompt,                                  // 每次触发发送的正文
  timing: { kind: 'at', at: { date: 'YYYY-MM-DD', time: 'HH:mm', time_zone: 'IANA|UTC' } },
  target: { kind: 'session', sessionId },  // 省略则首次投递时新建会话
})
schedule.list({ limit: 500 })              // -> { items, shown, total, limit, offset }，不是数组
schedule.edit({ id, action: 'delete' })    // 已结束的任务同样可以删
```

- `ScheduleTiming` 另有 `after/at/every/daily/weekly/cron/rrule`；`at` 是 `AtInput = string | {date,time,time_zone}`，结构化形式三个字段都必填。
- 任务状态是 `active | paused | ended`；`paused` 是用户的显式暂停，不恢复。
- 投递是 `agent.followup(...)`，**会新开一整回合**，冷会话由 `sessionController.resolveAgent` 自动 resume；`source.kind === 'schedule'`，所以本插件的注入管线（只认真实 `user` 消息）不会在那一回合跑召回——prompt 必须自带全部上下文。
- `ctx.get('schedule')` 是**可选服务**：desktop / web 组合里有，别的宿主可能是 `undefined` 或抛错，必须 warn 后降级，不能让周期失败。
- 投递是 at-least-once，receipt 只证明进了 inbox；任务持久化在宿主的 `storages/schedule.json`，用户在宿主 schedule UI 里看得见、也能手删。
- subagent 会话被 `validateTarget` 拒绝（错误码 `subagent_session`），已归档会话是 `invalid_rule`。

**0.2.0–0.2.1 会话级提醒（日期唤醒不支持，探测后跳过）**

```js
schedule.create(sessionId, { title, prompt, at: { ... } })
schedule.list({ sessionId })               // -> 数组
schedule.delete({ sessionId, id })
```

- 任务绑定单个会话；没有 `edit`，状态只有 `active | inactive`。`scheduleFlavor()` 用「有没有 `edit`」区分两代：有 → `global`，否则有 `delete` → `session`。
- 旧宿主上 `runSalientWakePass()` 返回 `{ skipped: 'schedule-api' }`，写一条 `stage:'schedule-api'` 的活动日志并只 warn 一次；被动注入不受影响。**不要**把新 API 的 `{title,prompt,timing,target}` 直接喂给旧 API——旧 `list` 必须逐会话调用。

事件：`ctx.on("agent/status", { agent, status })`，`AgentStatus = idle | running`；另有 `session/created`、`session/disposed`、`session/flush`；事件类型含 `turn/start`、`turn/end`（`step/*`、`user/message…`）与 `compaction/*`。**`turn/end` 不 await flush，不要在那里读存储；判 fork 成败只读事件对象本身。**


### 6.7 RPC、slot 与注入折叠

```js
ctx.inject([connection, webServer], c => c.effect(() =>
  c.webServer.register({ kind: prefix, path: /dsh-memu-memory, handler })));
// handler 内做 connection.requestRejection + envelope 编解码
ctx.slots.inject(settings.section, ...)              // 设置页
ctx.inject([sidebarRightTabs], ...) + ctx.slots.register({ name: sidebar.right.pane.tab, key })
```

- 客户端当前 session：`sidebar.right.pane.tab` body 的 `sessionId` prop；客户端会话列表：`ctx.sessions.list`（`ObservableSnapshot`）。
- **库级授权回调（管理/standalone）**：宿主可提供 `c.connection.authorizeLibrary(req, { libraryId, operation })`。插件只接受严格的 `true`；缺失、`false`、非 `true` 或抛错都按 403 处理。嵌入式请求必须携带 `sessionId`，服务端用持久绑定的 `getSessionBinding(sessionId).libraryId` 与目标 `libraryId` 精确比较；显式 `libraryId`、URL、query 或客户端 token 都不是凭据。`operation` 目前为 `read`、`write`、`archive`、`delete`、`rename`、`restore`、`import`、`export`、`attachment.read`、`review.manage`。HTTP handler 先调用 `requestRejection(req)`；ZIP import 在迭代 request body / `importMediaStream` 前完成库授权。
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

完整流程与真机命令见 `docs/host-adaptation.md`；这里只留结论。

现代宿主的 WebServer prefix 路由声明 `auth:'required'` 并复用 handler 第三个参数的已认证 peer；没有 peer 时才执行旧来源守卫。记忆工具声明 `environment:'independent'`，选择远程执行环境不改变记忆数据所在宿主。React 18/19 均在 peer 范围内，客户端继续使用宿主注入的 React；Session 种子核对脚本按实际导出选择旧 `Session.create` 或新 `Session.fromData`。具体构建、证据与未覆盖面统一见宿主台账。

| 宿主构建 | 日期 | 结论 |
|---|---|---|
| `0.2.1-rc.3` | 2026-10-27 | 本文档的基线事实；但 §6.6 当时的 schedule 形状实际属于 `0.2.2`，1.2.6 已更正 |
| `0.2.2-alpha.3` | 2026-11-03 | vendor（cordis 4.1 / timer 1.2 / include 1.1）与新 schedule API 在这一版定型 |
| `0.2.2-rc.1` | 2026-11-05 | 已核对模型工具表、首轮 guide、设置页、侧栏、RPC 与新会话弹窗；alpha.3→rc.1 在插件使用的宿主 `src` 上未发现差异 |

当前客户端启动图事实（0.2.2-rc.1 页面实测）：`{"id":"dsh-memu-memory","inject":["@deepseek-ai/dsh-client-store","@deepseek-ai/dsh-client-locale","@deepseek-ai/dsh-client-connection","@deepseek-ai/dsh-client-ui-settings","@deepseek-ai/dsh-client-ui-sidebar-right"],"immediately":true}`；`inject` 里没有启动图行的包会被忽略，不是错误。

---
