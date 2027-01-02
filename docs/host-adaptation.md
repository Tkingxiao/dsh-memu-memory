# 宿主版本适配手册 — dsh-memu-memory

本手册提供可重复的宿主适配流程：固定目标构建，读取公开接口，在隔离环境验证，再根据证据修改插件。

> 这份文档只讲**宿主版本之间的适配流程**。逐构建的核对台账、逐宿主面的形状矩阵、破坏性变更账本在
> `docs/host-versions.md`（§13）；改记忆语义、RPC、UI 的常规流程在 `docs/contributing.md`；
> 宿主 API 的当前事实速查在 `docs/host-api.md`。同一事实只写一次，冲突时以 §13 为准。

---

## 1. 适配原则

- 核对工具面、注入、RPC、设置页、侧栏、新会话入口与后台整理，不将单个测试结果外推到全部能力。
- 宿主差异按方法或字段存在性探测，不使用版本号比较决定运行分支。
- `ctx.schedule` 存在会话级与宿主级形状；日期唤醒只支持后者，不支持时保留降级信号。
- 各构建的 API 形状与验证等级以 `docs/host-versions.md` 为准。
- 支持下界为 0.2.2 系列（含 alpha/rc）；按明确维护范围移除更早宿主的声明与专属分支。仍服务于受支持构建的能力探测、用户数据迁移及旧记忆 URL 保留。

---

## 2. memu 的宿主面清单（每次升级逐项过）

> 下表的「0.2.2-rc.1 核对结果」只是**当初那一版**的快照，不随后续宿主更新。**逐版本的当前答案在
> `docs/host-versions.md` §13.2**；两处冲突以 §13.2 为准。本节回答「有哪些面要过」，§13 回答「每个面在各版本长什么样」。

### 2.1 Node 半侧

| 面 | memu 里的落点 | 0.2.2-rc.1 核对结果 |
|---|---|---|
| `ctx.tools.register` + `defineTool` | `lib/tools.js` `compileTool()` | 工具注册与 `request/header` 的模型可见工具表需分别核对 |
| `agent/pre-step` | `lib/inject.js` `registerInjection()` | 未变；payload 新增 `modelSelection`（本插件不读） |
| `agent/status` / `session/event` / `session/disposed` | `lib/inject.js`、`lib/inbound.js` | 未变 |
| `ctx.get('agents')`（`list()` / `get()` / `create()`） | `lib/preset-scope.js`、`lib/private.js`、`lib/curator.js` | 未变；`Agent.ctx` 仍在 |
| `ctx.get('sessionQuery')`（`listSessions` / `readSession` / `observeSession` / `readTitleSnapshots`） | `lib/rpc.js`、`lib/private.js`、`lib/curator.js` | 包源码未变 |
| `ctx.get('workspaceRegistry')` / `domain/changed` | `lib/rpc.js`、`lib/cycle.js` | 未变 |
| `ctx.get('subagents').startActivation` | `lib/curator.js` | **0.2.2-rc.2 起形状变了**：`SubagentActivationSpec` 扁平化（`parent`/`cwd`/`prompt`/`agentOptions` 平铺顶层，移除 `request` 外层），同批新增树内省方法 `rootOf`/`namesOf`/`resolveName`/`waitForTreeWork`。插件按 §3.4 用标记方法做结构探测选形态，另带零副作用 `TypeError` 单次回退兜底（两代宿主都在任何副作用之前抛 `TypeError`）；覆盖两代契约的用例在 `tests/curator-contract.test.mjs`。结果 `stopReason`/`output` 未变 |
| `ctx.get('attachments').readImage` | `lib/media.js` | 未变 |
| `ctx.get('schedule')` | `lib/salient-wake.js` | **变了**：见 §6.1 |
| `connection.requestRejection` / `authorizeLibrary` / `webServer.register` | `lib/rpc.js` | rc.1 当时是 `kind:'prefix'` + `handler`，守卫走 `requestRejection`；**`requestRejection` 自 `0.2.3-alpha.1` 起已从宿主移除，`authorizeLibrary` 任何版本都没有** → §13.3 |
| `ctx.timeout` / `ctx.interval` / `ctx.effect` / `ctx.on(..., {prepend})` | `lib/index.js:bindTimerService`、`lib/cycle.js:registerCycle`、注入/监听 | `0.4.0` 线起 timer 服务键为 `std:timer`，旧构建为 `timer`；helper 名不变，插件按可用服务名子注入 |
| `buildForkSeed`（动态 import `@deepseek-ai/dsh-session`） | `lib/private.js` | 仍从包根导出 |
| `createUserMessage({source:{kind:'plugin:dsh-memu-memory', form:'recall'}})` | `lib/inject.js` | 未变；`plugin:` 前缀仍被宿主接受 |

### 2.2 Client 半侧

| 面 | memu 里的落点 | 0.2.2-rc.1 核对结果 |
|---|---|---|
| `window.__ModuleLoader__.load({id, factory})` | `lib/client.js` 包壳 | 未变；宿主启动图里有 `dsh-memu-memory` |
| `ctx.slots.inject('settings.section')` + `register` | `lib/client.js` `apply()` | 未变；设置页出现「MemU 记忆」 |
| `ctx.slots.inject('sidebar.right.pane.tab')` + `register` | 同上 | 未变；右侧栏出现「MemU 记忆」 |
| `ctx.inject(['sidebarRightTabs'])` + `sidebarRightTabs.register({id,kind,title,guide})` | 同上 | 未变 |
| `ctx.inject(['betterSidebar'])`（可选第三方） | 同上 | 仍按可选服务处理 |
| `ctx.locale.register(NS, {zh,en})` / `bind` | 同上 | 运行时仍只要求两条基线语言 |
| `ctx.connection.rpc.call(prefix, method, payload)` | 同上 | 未变 |
| `ctx.sessions.list`（`byId` / `ids` 快照） | 同上 | 契约未变 |
| `ctx.get('sidebarRight').mounted` / `uiSession.adapter.current` | 同上 | 未变（仍作为当前会话来源） |
| `dsh.client` 清单（`platform:'web'`、`inject`、`immediately`） | `package.json` | 字段仍被识别；`inject` 里没有启动图行的包会被忽略（不是错误） |

### 2.3 装载与打包

| 面 | 检查点 |
|---|---|
| `engines.dsh` / `peerDependencies` | 宿主门禁在 `engines.dsh` 存在时只看它；下界为 0.2.2 系列，不抬到最新构建。npm 默认 semver 排除未点名的预发布线，须显式接纳已登记的各条预发布线 |
| `dsh.bundle.patch` | `cordis.patch.yml` 的 `insert` 行仍被 include 1.1 接受；显式 `id` 必须保留（匿名行在父配置重写后会重启） |
| `files` / `exports` | 新增运行时文件必须两处都进；`lib/` 是提交内容（除图谱 bundle 外直接发布源码；图谱源码变更需重建产物） |
| `dsh.client` | `platform:'web'` + `exports['./client']`；客户端包只在 `platform` 匹配时进入启动图 |

---

## 3. 新宿主发布时的标准流程

### 3.1 固定目标构建

先确认「新版本」到底是哪个构建：npm `dist-tags`（`latest` / `next` / `alpha`）与用户实际安装的 launcher `versions/<v>` 可能不是同一个。优先用**用户机器上真实存在的那个版本目录**做真机验证。

```bash
npm view @deepseek-ai/dsh dist-tags
ls "<launcher>/versions/"            # 真机事实
```

源码事实用 tag 固定，不要用浮动 master：

```bash
cd "<host-source>"
git fetch origin tag dsh-v0.2.2-rc.1 --no-tags
git rev-parse dsh-v0.2.2-rc.1^{commit}
```

### 3.2 只 diff memu 用到的包

先看规模，再读文件。测试目录的变更不算事实：

```bash
git -C "${HOST_SRC:?set HOST_SRC to the host checkout}" diff --stat dsh-v0.2.2-rc.5 dsh-v0.2.3-alpha.1 -- \
  'packages/core/tools/src/**' 'packages/core/session/src/**' \
  'packages/core/agent/src/**' 'packages/core/agent-loop/src/**' \
  'packages/llm/llm/src/**' 'packages/session-query/*/src/**' \
  'packages/schedule/schedule/src/**' 'packages/subagent/subagent/src/**' \
  'packages/attachment/attachment/src/**' 'packages/host/webserver/src/**' \
  'packages/client/modules/src/**' 'packages/client/locale/src/**' \
  'packages/client/connection/src/**' 'packages/client/ui-settings/src/**' \
  'packages/client/ui-chat/src/**' 'packages/client/remote-connection/src/**' \
  'packages/client/ui-sidebar-right/src/**' 'packages/workspace/*/src/**' \
  'packages/session/*/src/**' 'packages/api/session-controller/src/**'
```

路径必须兼容**两层包目录**：本仓库既有 `packages/core/tools/src/**`，也有
`packages/session-query/session-query/src/**` 和 `packages/workspace/workspace/src/**`。
检索清单应同时覆盖单层与嵌套的包目录，避免遗漏公开接口。

**先确认构建产物与源码同代**：`lib/` 在宿主仓库里是忽略的构建产物。源码 checkout 可能已到新版本而 `lib/` 仍是上一版；此时 `apps/cli/lib/bin.js --version` 可能按 `package.json` 报新版本，但 Web 页面（如 `release.version`）仍自报旧构建。适配前用仓库要求的 Node（0.3.0-rc.3 为 24.22.3）和 pnpm 在宿主源码树执行 `pnpm run build:lib`，再核对 `apps/cli/lib/bin.js` 与 `packages/client/*/lib` 的 mtime；不要把“版本号对”当成“运行的是新构建”。

再跑一次全量比对，确认上面这张清单没有漏掉真正改动的包：

```bash
HOST_SRC="${HOST_SRC:?set HOST_SRC to the host checkout}"
LOG_DIR="${LOG_DIR:?set LOG_DIR to a repo-relative output directory}"
mkdir -p "$LOG_DIR"
git -C "$HOST_SRC" diff --stat <旧tag> <新tag> -- 'packages/*/src/**' 'packages/*/*/src/**' \
  ':(exclude)packages/*/vendor/**' ':(exclude)packages/*/*/vendor/**' > "$LOG_DIR/source-diff.log" 2>&1
```

两个数字差得远 = 清单漏了包，把漏掉的包补进上面那条命令再来一遍。读的时候按
「导出/契约/服务方法/事件 payload」四类看，不要逐行读实现；测试目录的变更不算事实。
**跨 tag 往往只有 `package.json` 版本号变化**：`0.2.2-alpha.3 → 0.2.2-rc.1` 在 memu 用到的全部
`src` 上就是零改动（vendor 代码在 alpha.3 已定型）。

### 3.3 四个装载门

1. `engines.dsh` 与 peers 是否仍满足支持范围；用默认 semver 与宿主 `includePrerelease:true` 两种口径核对台账全部构建。
2. `dsh.bundle.patch` 的 `insert` 行是否仍被解析（`--dump-config` 看得到 `dsh-memu-memory`）。
3. `dsh.client` 是否仍进入启动图（页面里的 `window.__DSH_BOOT__` / `plugins/??…`）。
4. 核对 `lib/tools.js` 的 schema。`request/header` 可确认工具对模型可见，还要从 `ctx.tools.getAll(agent)` 检查编译后每个记忆工具的 `host` 或旧名 `environment` 为 `independent`。仅看工具名会漏掉编译器静默忽略的选项。

### 3.4 服务 / 事件 / 字段

按 §2 的表逐项问「这个名字还在吗、参数形状变了吗、返回值形状变了吗」。形状变化用**能力探测**处理：

- 首选「新方法存在与否」（如 `schedule.edit`）；
- 其次「返回值是数组还是 `{items}`」；
- 最后才是「字段可选性」（`?.` + 默认值）。

不要写 `if (version >= '0.2.2')`。版本号解析在 Node 半边也拿不到客户端宿主版本，客户端更拿不到。

### 3.5 真机四件套

1. `--dump-config`：确认插件行在组合里。
2. 浏览器：页面能开、`style[data-dsh-memu-memory="ui"]` 在、设置页有「MemU 记忆」、右侧栏有「MemU 记忆」、新会话弹窗能关。
3. 页面内 RPC：`fetch('/dsh-memu-memory/getSettingsState', …)` 返回 `{ok:true}`。
4. Headless + mock LLM：执行真实宿主回合，检查预期工具名进入请求头、guide 按首轮规则投放，以及 `turn/end completed`。

搭法见 §4。**四条都跑过才算「适配完成」**；只跑 `npm test` 不算（它用 fake 宿主）。

### 3.6 记录

- `README.md` / `README.zh.md` 的兼容性表加「verified on …」。
- `docs/host-api.md` 更新对应小节；新发现的事实写进 §6.9。
- `CHANGELOG.md` 写清「验证了哪个构建、哪些面、哪些没测」。
- 在 `docs/host-versions.md` §13.1 记录构建、commit、核对等级和未覆盖面。

---

## 4. 真机环境搭法（Windows）

### 4.1 用 launcher 的安装，不要临时 npm 装

`<launcher>/versions/<v>/node_modules/@deepseek-ai/dsh/lib/bin.js` 是完整宿主。临时 `npm install @deepseek-ai/dsh` 会拖入可选 AWS SDK（几百个包、几分钟到几十分钟），还容易被文件锁打断（`ENOTEMPTY` 半装）。适配验证优先用 launcher 已装版本。

### 4.2 隔离 home + 最小 profile

不要碰 `~/.dsh` 的真实记忆库。用 launcher 的独立 home：

```text
<launcher>/homes/0.2.2-rc.1/
  profiles/memory-example/            # 只放 dsh-memu-memory
  profiles/memory-example-headless/   # base + headless + memu，跑真实回合
```

profile 的 `package.json` 只列 memu；`@deepseek-ai/dsh-base` / `dsh-web-app` 由宿主安装解析。把插件**复制**到 `profiles/<p>/node_modules/dsh-memu-memory`（不要 junction，Windows 权限与清理更麻烦；复制也避免测试时改到源码）。

### 4.3 配一个本地假模型

`profiles/<p>/cordis.patch.yml`：

```yaml
- id: llm-pi-ai
  name: '@deepseek-ai/dsh-llm-pi-ai'
  config:
    providers:
      memu-mock:
        displayName: MemU Mock
        api: openai-completions
        baseURL: http://127.0.0.1:8090/v1
        headers:
          Authorization: Bearer local-mock
        models:
          - id: dsh-mock-llm
            name: MemU Mock (eval only)
            contextWindow: 128000
            maxTokens: 4096
            reasoningEfforts: false
- id: agent-default-model
  config:
    provider: memu-mock
    model: dsh-mock-llm
```

`- id/config` 是**整份替换**，不是合并；`provider`/`model` 必须写在 `config:` 下。非推理模型必须 `reasoningEfforts: false`，否则 `INVALID_CONFIG`（回合在发请求前中止，看起来像“没反应”）。

启动假端点：

```bash
node scripts/mock-llm.mjs --port 8090 --log ./mock.jsonl
```

### 4.4 Web 宿主与浏览器

```bash
DSH_HOME="<launcher>/homes/0.2.2-rc.1" \
  node "<launcher>/versions/0.2.2-rc.1/node_modules/@deepseek-ai/dsh/lib/bin.js" \
  memory-example --no-open --port 39430
```

- stdout 只打印一行 `dsh web: http://…/?token=…`；用唯一日志文件接住，别让后续启动把它截断。
- `GET /?token=…` 返回 303 换会话 cookie；curl 要 `-L -c/-b`。
- 页面里的 `plugins/??<pkg>/client.js&rev=…` 是**组合 URL**；直接请求 `/plugins/<pkg>/client.js` 可能 404，属正常。
- Playwright 管理的浏览器不可用时，可显式指定已安装浏览器的可执行文件，例如系统 Chrome：
  `chromium.launch({ executablePath: process.env.CHROME_PATH })`；由运行环境设置 `CHROME_PATH`。
- 首次启动会叠三个弹窗：宿主「预览版说明」、宿主「开始使用 / 登录或 API Key」、本插件的新会话弹窗。断言前先按文本关掉；它们不是插件缺陷。
- 本插件的新会话弹窗是 `[data-dsh-memu-memory-gate]` 下的 `[role=dialog]`，出现是设计行为。

### 4.5 读会话日志

会话日志在 `<home>/sessions/<project>/<sessionId>/session.v4.jsonl.zstd`，是**多个 zstd frame 拼接**；Node 的 `zstdDecompressSync` 一次性调用只解第一帧。用 `scripts/drive-session.mjs` 里的 `scanZstdFrames` 逐帧解。

断言的锚点：

- `request/header` → `data.header.tools` 的名字（数 `memu_*`）；
- `user/message` → `source.kind === 'plugin:dsh-memu-memory'`、`source.form`、正文前缀 `<memory-guide` / `===== memory anchor =====`；
- `turn/end` → `data.reason.kind === 'completed'`。

### 4.6 Headless 跑一轮

```bash
DSH_HOME="<launcher>/homes/0.2.2-rc.1" \
  node "<launcher>/versions/0.2.2-rc.1/node_modules/@deepseek-ai/dsh/lib/bin.js" \
  memory-example-headless --json "Please remember that the sample project uses UTC timestamps."
```

headless 会禁用 `deepseek-account`；没有配假模型时会以 `MISSING_CREDENTIAL` 结束（不是插件问题）。

---

## 5. 0.2.2-rc.1 的验证范围与复核方法

该构建的核对等级与结构指纹见 `docs/host-versions.md` §13.1。以下列出可复用的观察点。

### 5.1 页面 / RPC

- 通过一次性 token 换取 cookie 后检查页面可访问。
- 确认客户端启动图包含插件及所需 inject 依赖。
- 检查 `style[data-dsh-memu-memory="ui"]` 与浏览器控制台。
- 页面内调用 `/dsh-memu-memory/getSettingsState`，检查 HTTP 状态和 `{ok, value}` envelope。

### 5.2 UI 入口

确认设置页、右侧栏和新会话弹窗均可操作；将宿主首启弹窗与插件弹窗分别处理。

### 5.3 宿主回合（headless + mock）

检查 `request/header` 的 provider、model 与目标工具名；通过唯一消息 id 核对 guide 的投放；以 `turn/end.data.reason.kind === 'completed'` 判断成功。mock 端点只记录标记与计数，不输出会话正文或凭据。

### 5.4 结构兼容与未覆盖面

- `0.2.2-rc.1` 的 `assertAssistantSettlementShape` 要求 `assistant/message.data.stream` 为数组；种子清理应保留空数组。旧 Session 导出形状可用 `--session-pkg <host-session-lib>`，Session/Store 拆分后的宿主使用 `--host-cli <host-cli-entry>`；两者都应在种子结构检查后再验证完整整理作业。
- 桌面壳的原生标题栏、全局整理的完整作业、日期唤醒的实际投递，以及旧库迁移需要单独验证；源码或 mock 结果不能代替这些覆盖。

---

### 5.5 宿主调用链与适配决策

沿这些源码锚点从宿主公开入口追到插件依赖的实际效果。包路径相对于已固定的宿主 checkout；逐构建核对范围见 `docs/host-versions.md` §13.1。

| 宿主面 | 宿主源码锚点 | 调用链 / 契约 | 插件适配决策 |
|---|---|---|---|
| 会话观察 | `packages/session-query/session-query/src/observation.ts`、`packages/core/session-data/src/data.ts`、`data-array.ts` | `observeSession` 返回租约与 cursor；在释放前由 `data.readEvents(0, cursor + 1)` 读取固定范围。 | 存在异步 data 方法时优先使用；仅在方法不存在时读 `events`。异步失败必须保留错误并释放租约，不得换成空日志或旧快照。 |
| 持久日志领先核对 | `packages/session-query/session-query/src/cold-read.ts`、`observation.ts` | 快照可通过 `sessionPersistence` 与 `readColdSessionLog` 对照活视图和持久日志；冷读以 read 模式打开、读取后关闭。 | 保留 persisted-ahead 路径及不可用/失败信号；不要在插件内另造冷读器。 |
| Seed 核对 | `packages/core/session/src/index.ts`、`packages/core/session-store/src/index.ts`、`packages/core/session-data/src/data.ts`、`packages/core/session-data/src/data-array.ts` | session 包导出 `buildForkSeed`；`Session.fromData` 来自 session-store；`ArraySessionData(log, service)` 绑定 data service。 | 生产路径继续使用公开 `agents.create`，不直接构造 Session。独立 seed 检查由 Host/CLI anchor 解析 session/store，再从 store 包作用域解析 `session-data` 与 Cordis；断言 `getStates()`、继承事件/marker 和 context 清理，不能只检查构造成功。 |
| Agent 与 worker 生命周期 | `packages/core/agent/src/index.ts`、`packages/core/agent-loop/src/index.ts`、`packages/core/session-data/src/data.ts`、`packages/subagent/subagent/src/index.ts`、`types.ts` | 空会话走 `agents.create`；带 seed/继承历史的可写数据先由 `sessionData.create` 创建，再交给 `agents.createFromData`。创建 signal 只覆盖取得/初始化，发布后用 `agent.cancel(cause)` 停止活动。fork/worker 在各自 scope 挂工具与预设，完成判定后再等待 idle 和释放。 | 保持通过公开 agent service 创建；现代宿主用 `cancelAgent()` 探测并调用 `agent.cancel`，无该能力时保留 AbortController 回退。flat/nested activation 按能力探测，不按版本号分支。 |
| 整理模型路由 | `packages/llm/llm/src/index.ts`、`packages/llm/llm-pi-ai/src/registry.ts`、`adapter.ts` | 公开 `piAiProviders.register` 先解析 provider profile，adapter 再生成模型选项。 | 优先 registry；确认配置模型出现在发现结果中，注册失败时 dispose。仅当 registry 不存在时使用旧 adapter。 |
| 工具注册表 | `packages/core/tools/src/index.ts`、`contracts.ts`、`schema.ts`、`pipeline.ts`、`entries.ts`、`registry.ts` | 注册表按 scope 组合；`getAll(agent)` 返回有效定义，`restrict` 拒绝未知名称。 | worker allowlist 与当前 scope 求交；`defineTool` 同时传 `host` 与旧名 `environment` 为 `independent`，避免跟随远程执行目标。 |
| Web 鉴权 | `packages/host/webserver/src/index.ts`、`packages/client/connection/src/rpc-host.ts`、`rpc.ts`、`packages/typert/protocol/src/types.ts` | required-auth prefix route 将已准入 peer 传给 handler，但准入不等于 owner；现代身份在 `peer.principal.kind`。未提供 peer 时才以 `connection.admit(request)` 兼容。 | 复用 handler peer，不重复准入；精确插件路由显式要求 owner，并检查 `admit()` 返回的 peer。路由使用插件专属 prefix。无凭据 401 与非 owner 403 分别验证。 |
| Client store 与 slots | `packages/client/store/src/client/contract.ts`、`packages/client/ui-slots/src/client/index.ts`、`packages/client/ui-settings/src/client/contract/slots.ts`、`packages/client/ui-sidebar-right/src/client/service.ts`、`tab-registry.ts`、`packages/api/session-controller/src/client/contract/sessions.ts` | Client snapshot 提供 `getSnapshot`/`subscribe`；session list、settings/sidebar slot 使用公开 contract 注册。 | 继续使用公开 store 与 slots；client graph/bundle 存在性与设置、侧栏、新会话交互分开验证。 |
| 兼容门禁 | `packages/boot/app-boot/src/plugin-compatibility.ts` | 存在 `engines.dsh` 时宿主按该字段检查并包含 prerelease。 | 保持 0.2.2 系列下界；package metadata 显式列出支持的 prerelease，并分别核对宿主 semver 与 npm 默认解析。 |

对本地构建的宿主运行独立 seed 检查时，通过环境变量传入路径，不要把某台机器的 runtime 或 checkout 位置写入文档：

```powershell
$env:DSH_NODE_BIN = '<Node 24.22.3 bin directory>'
$env:DSH_HOST_ROOT = '<built host checkout>'
$env:LOG_DIR = '<repo-relative output directory>'
$env:PATH = "$env:DSH_NODE_BIN;$env:PATH"
New-Item -ItemType Directory -Force $env:LOG_DIR | Out-Null
$hostCli = Join-Path $env:DSH_HOST_ROOT 'apps/cli/lib/bin.js'
$log = Join-Path $env:LOG_DIR 'seed.log'
node scripts/check-seed-compat.mjs --host-cli $hostCli > $log 2>&1
```

只有真实 Session 接受 seed、`data.getStates()` 返回合法快照、`session.readEvents()` 返回继承事件与 seed marker、Cordis context fiber 已释放时，才报告 PASS。这只验证 seed/service 契约，不等于完整整理回合或 §3.5 四件套。

### 5.6 0.4 宿主复核要点

`0.4.1-alpha.2` 的隔离真机结果见 `docs/host-versions.md` §13.1。该构建起 headless 默认改用 `ptc`（模型只直接看到 `run_code`），记忆工具进入 PTC SDK 目录而不是 `request/header.tools`；preset 会话（Web/桌面）仍是 native 工具表。可复用的复核顺序是：

1. 先用宿主要求的 Node 与 pnpm 重建 `pnpm run build:lib`，再重建 `pnpm run build:web`。前者只更新包内 host/client 产物；源码树若留着旧 `apps/web/dist`，新客户端模块与旧壳混用会在共享主页报 Remote 服务未定义，独立插件 WebUI 和 headless 却可能仍然通过。随后确认 `dsh-memu-memory` 已激活而不是停在 `waiting for service: timer`。
2. 用隔离 `DSH_HOME` / `DSH_AGENTS_HOME` 跑 headless 两轮，核对实际 `request/header` 工具表（ptc 下为 `run_code`，工具目录在 PTC 系统消息中）、guide 唯一消息 id、绑定记忆锚点、证据写入与 `turn/end completed`；再用 Web 会话核对 native 工具表里的 `memu_*`。
3. 打开共享主页，分别验证客户端模块无 page error、设置 `MemU 记忆`、右侧栏 guide/正文、新会话选择窗和主壳旧运行时清理提示。旧运行时文件应在页面加载前布置，模拟更新并重启后的真实状态。首启的「预览版说明」弹窗会挡住导航点击，需先关闭再进入插件页或设置页。
4. 核对 RPC 的 401 / owner 200 / 非 owner 403 / 外域 Origin 403；WebServer 已准入 peer 时不再重复调用 `connection.admit()`。
5. 整理 worker 的退役、硬停和授权变化要在新宿主上观察 `agent.cancel()`，不能只断言 AbortController 已 abort。创建 signal 发布后不再控制 Agent。

## 6. 已知陷阱与取舍

### 6.1 `ctx.schedule` 可选能力

支持范围统一使用宿主级任务表：`create(request)`、`list(request) -> {items}`、`edit({id, action:'delete'})`。`scheduleFlavor()`（`lib/salient-wake.js`）仅在三方法齐备时返回 `global`，缺失时返回 null；日期唤醒以 `{skipped:'service'}` 降级并只 warn 一次，被动注入仍可工作。

排程实测要经过插件的启动或周期回调：由子作用域管理计时与释放，业务逻辑仍使用原插件上下文读取 `schedule`、`sessionQuery`、`agents` 和 `workspaceRegistry`。仅给 `runSalientWakePass` 单独传入一个有服务的对象，无法检出定时器接线丢失宿主能力的问题。

结构化 `timing.at` 的时间要包含秒。在隔离宿主完整加载插件，核对 `catalog()` 中的标题和提示。会话里按 `source.kind === 'schedule'`、提醒类型及任务 ID 认领投递；不要把 `[SCHEDULE CHANGE]` 当成到点提醒。对照该消息所在 `turn/start` 与同编号的 `turn/end`，检查结束原因和任务清理。检查模拟模型收到的本轮新增内容：仅定时提醒时应有允许的标题，无受限标题、记忆正文或新增 guide。再发一条正常用户消息，确认应有的首投没有被抢占。

### 6.2 首启弹窗不是插件故障

宿主会按本地状态弹「预览版说明」「开始使用」。它们都有全屏 mask，会拦截 Playwright 点击。先按文本点「继续」/关闭，再做断言。将环境弹窗与插件交互问题分别记录。

### 6.3 zstd 只解第一帧

`zlib.zstdDecompressSync` 一次性调用只返回第一帧；会话日志是多帧拼接。用 `scanZstdFrames`（`scripts/drive-session.mjs`）逐帧解，否则只能观察到日志的部分事件。

### 6.4 客户端启动图是组合 URL

页面里的 `plugins/??pkg/client.js,@…&rev=…` 是组合请求；单个包的直链 404 不代表没加载。看 `window.__DSH_BOOT__` 或启动图 JSON。

### 6.5 profile patch 的层级

`- id/config` 整份替换；`agent-default-model` 的 `provider`/`model` 在 `config` 下，不在条目顶层。写错层级不会报错，只会继续用默认 provider（然后 `MISSING_CREDENTIAL`）。

### 6.6 临时 npm 安装的代价

`@deepseek-ai/dsh` 的可选依赖会拖入 AWS SDK；`--omit=optional` 也未必完全跳过。用 launcher 已装版本，省时且与用户一致。

### 6.7 能力探测优先于版本判断

本插件已有的例子：`scheduleFlavor()`、`sessionQuery.observeSession` 存在性、`betterSidebar` 存在性、`sidebarRight.mounted` / `uiSession.adapter.current` 的逐级回退。新差异优先补一条这样的探测，而不是引入 `semver`。

---

## 7. 版本记录

逐构建核对等级、兼容性矩阵与破坏性变更统一维护在 `docs/host-versions.md` §13.1–§13.3。本文维护可复用的检查流程、调用链与适配决策，不复制日期式执行记录或本机日志位置。

---

## 8. 维护本文件

本文件讲流程，事实进 `docs/host-versions.md`。每适配一个新宿主：

1. 在 `docs/host-versions.md` §13.1 加一行（commit 取自 tag，核对方式据实填），只有新增能力探测或破坏性变化时才更新对应矩阵。`npm run check` 的 Gate 4 会拦住漏行、漏证据等级和失效的探测点引用。
2. 若新增了宿主能力探测，补一条单测（例如 `tests/salient-wake.test.mjs` 的 `scheduleFlavor`），
   并在 §13.2 注册这个面。
3. 若发现新的装载门或客户端契约，补进本文 §2 / §3 的清单，事实本身写进 §13.2。
4. 若某个旧结论被证明是错的，直接改 `docs/host-versions.md` 的正文并在 CHANGELOG 里说明，
   不要留两套说法——**也不要在这份流程文档里另抄一份结论**。
