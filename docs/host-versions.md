# 宿主跨版本事实台账 — dsh-memu-memory

> **本文件是「哪个 DSH 构建被核对到哪一步、每个宿主面长什么样」的唯一归属。**
> 流程（怎么核对新宿主、真机怎么搭）在 `docs/host-adaptation.md`；宿主 API 的当前形状速查在
> `docs/host-api.md`；故障症状在 `docs/troubleshooting.md`。同一事实只写一次：那三份文件里凡是
> 逐版本的答案都指向本文，不再各存一份副本。
>
> 构建、证据等级与结构指纹集中维护，其他文档引用本文，避免兼容结论重复后产生漂移。

## 13.1 核对台账

一构建一行。「核对方式」只有三种取值：`真机`（跑过 `docs/host-adaptation.md` §3.5 四件套）、
`源码`（对该 tag 逐面重读 `git show <tag>:<path>`）、`未测`。**跨补丁线即使结论相同也另起一行**：
一行结论是**在那个 commit 上读出来的**，"这条线也一样"这句话必须由该行自己写一遍并带上依据。
「判定」：`exact` = 本行单独核对过；`line` = 同补丁线另一 tag 的结论沿用（必须在备注点名是哪个）；
`nearest` = 未核对，按最近一行执行。**这三档只是人工记账口径，代码不读它**（见 §13.6）。

| 宿主构建 | commit | 核对方式 | 判定 | 日期 | 结构指纹 | 未覆盖面 / 依据 |
|---|---|---|---|---|---|---|
| `0.2.2-alpha.3` | `05b1cae8db` | 源码 | exact | 2026-11-03 | `rpcGuard=requestRejection;schedule=global;activation=nested;coldLog=session-query` | 真机；schedule 新形状在此定型 |
| `0.2.2-rc.1` | `66491b05e3` | 真机 | exact | 2026-11-05 | `rpcGuard=requestRejection;schedule=global;activation=nested;coldLog=session-query` | 桌面壳标题栏、`startActivation` 全作业（§5.4） |
| `0.2.2-rc.2` | `ddac96760b` | 源码 | exact | 2026-11-26 | `rpcGuard=requestRejection;schedule=global;activation=flat;coldLog=session-query` | 真机；**扁平 `SubagentActivationSpec` 首发** |
| `0.2.2-rc.3` | `38a6a5c965` | 源码 | exact | 2026-11-26 | `rpcGuard=requestRejection;schedule=global;activation=flat;coldLog=session-query` | 真机；逐面重读与 rc.2 逐项相同（同线，但本行自带依据） |
| `0.2.2-rc.4` | `3f321d32bf` | 源码 | exact | 2026-11-26 | `rpcGuard=requestRejection;schedule=global;activation=flat;coldLog=session-query` | 未覆盖：真机运行 |
| `0.2.2-rc.5` | `9c2670d3bc` | 源码 | exact | 2026-11-26 | `rpcGuard=requestRejection;schedule=global;activation=flat;coldLog=session-query` | **真机四件套未跑** |
| `0.2.3-alpha.1` | `d98f5d6851` | 源码 | exact | 2026-11-26 | `rpcGuard=admit;schedule=global;activation=flat;coldLog=session-query` | 真机；**`requestRejection` 在此移除** |
| `0.2.3-alpha.2` | `4b399c39a6` | 源码 | exact | 2026-11-26 | `rpcGuard=admit;schedule=global;activation=flat;coldLog=session-query` | 真机未覆盖 |
| `0.2.3-alpha.3` | `841f76d3c5` | 源码 | exact | 2026-12-08 | `rpcGuard=admit;schedule=global;activation=flat;coldLog=session-query` | 逐面重读工具、Session、注入、RPC、模块与 slots；未启动完整宿主 |
| `0.2.3-alpha.4` | `da0d984253` | 真机 | exact | 2026-12-08 | `rpcGuard=admit;schedule=global;activation=flat;coldLog=session-query` | 隔离宿主完成 §3.5 四件套：加载、设置/侧栏/新会话入口、认证 RPC、headless 与 fork/worker mock 回合；未测完整整理、日期到点投递、SSH 与桌面壳 |
| `0.3.0-alpha.1` | `741a7ae1a5` | 源码 | exact | 2026-12-12 | `rpcGuard=admit;schedule=global;activation=flat;coldLog=session-query` | 完整 SHA `741a7ae1a55f760398cf93ae3fd9dbd97cb07e90`；逐面源码链路见 `docs/host-adaptation.md` §5.5。补充隔离 smoke：Yuike、Novel、MemU、Channel、Any Background 五插件 dump-config；Yuike/Novel/MemU mock headless。组合 Web 主页认证/index 检查通过，主页、client graph、application batch 为 HTTP 200；两路由无凭据为 401（非 403）。Node 24.22.3：针对性 81/81、seed resolver 68/68、npm test 2992/2987/0/5（pass/fail/skipped）、acceptance 50/50、check 通过；真实 seed PASS（states、3 events/seq 2 marker、fiber dispose）。pack dry-run：513 files / 10,336,542 bytes。非完整四件套；未测 MemU 设置/侧栏/新会话交互、有效凭据 RPC、untrusted-peer 403、桌面壳、真实模型质量、真实整理写入/全局整理/日期投递与 SSH |
| `0.3.0-rc.1` | `bb6cdc3826` | 真机 | exact | 2026-12-14 | `rpcGuard=admit;schedule=global;activation=flat;coldLog=session-query` | 按 tag 核对源码，在 npm 同版 CLI 与 app-boot、Node 24.22.3 的隔离环境完成 §3.5 四件套。确认 11 个工具均为 `host: independent`、两轮一次 guide、召回命中预置 ID、快照读取、seed 校验及 fork/worker 模拟回合结算。设置、侧栏、新会话弹窗、独立 WebUI 和认证 RPC 通过，无凭据返回 401、外域 Origin 返回 403。未测实际 SSH、桌面壳、真实模型整理写入、全局整理和日期投递。 |
| `0.3.0-rc.2` | `5cbf6b8d61` | 真机 | exact | 2026-12-15 | `rpcGuard=admit;schedule=global;activation=flat;coldLog=session-query` | 上一基准。使用 Node 24.22.3 分别启动源码重建版和 npm 发布版。隔离验证加载、旧设置迁移、认证 RPC（200/401/403）、设置、侧栏、新会话、独立 WebUI 和 headless。源码版以真实 DeepSeek 对合成对话验证两轮一次 guide、指定记忆 ID、团队工具裁剪、fork 和 worker 写入及游标推进。模拟缺工具与续写，保留待处理范围。未连接真实 Antigravity、SSH、桌面壳或手机系统。 |
| `0.3.0-rc.3` | `d87fa15ef2` | 真机 | exact | 2026-12-17 | `rpcGuard=admit;schedule=global;activation=flat;coldLog=session-query` | 当前基准。核对 tag `dsh-v0.3.0-rc.3`（`181d6850ad`）与源码 checkout HEAD `d87fa15ef2`（HEAD 之后仅 app-cast 改动）；先在源码树用 Node 24.22.3 / pnpm 执行 `pnpm run build:lib` 重建 host/client（旧 rc.2 预构建产物已被排除：它会让 CLI 报 rc.3 但 Web 页仍自报 rc.2-5cbf6b8）。隔离宿主流烟测 10/10：dump-config 含插件行、headless+mock 两轮（工具表含 11 个 memu_*、guide 只投一次、anchor 含绑定记忆、证据 2 条、turn/end completed）、Web 认证 303/cookie、设置 RPC、独立 WebUI 挂载与页内 RPC、共享壳客户端加载、共享设置页 `MemU 记忆` 实际渲染。增强探针 9/9、协作服务探针 5/5、seed 检查 PASS。右侧栏 guide 条目补齐内联 `GlyphStack` 图标并加客户端回归。未重跑真实 DeepSeek 整理语义质量、实际 SSH、桌面壳、手机系统和真实 Antigravity。 |
| `0.3.0-rc.4` | `9e7a095561` | 真机 | exact | 2026-12-24 | `rpcGuard=admit;schedule=none;activation=flat;coldLog=unknown` | 宿主源码 commit `9e7a0955611d0ce6ad198b8b750cbb90ee1d120b`，Node 24.22.3 / pnpm 11.28.5 重建 `build:lib` 后，在隔离 home + mock LLM profile 完成 13 项 smoke：dump-config、headless 双轮、11 个工具、guide、证据、Web 认证/RPC、共享壳与设置页通过。profile 未装可选 schedule，`schedule=none` 为预期降级；未测桌面壳、SSH、真实模型整理质量。 |
| `0.4.0-alpha.1` | `e018ed8b99` | 真机 | exact | 2026-12-25 | `rpcGuard=admit;schedule=none;activation=flat;coldLog=unknown` | 完整 SHA `e018ed8b99eca2bef24dcd5299146e4e9ab002c4`（tag `dsh-v0.4.0-alpha.1`），Node 24.22.3。源码树先 `pnpm run build:lib`，再 `pnpm run build:web`；只跑前者会留下旧 Web 壳，与 0.4 客户端模块混用时报 `remote.*` 未定义。隔离 profile smoke 14/14：dump-config；headless 两轮 `turn/end=completed`、每轮 11 个 `memu_*`、guide 只投一次、锚点命中绑定记忆、证据落盘；Web 认证/RPC；独立 WebUI；共享壳无 page error；共享设置页渲染 `MemU 记忆`；主壳旧运行时提示在未进入 WebUI 时出现，保留记忆且二次确认删除；`getState.hostSurface` 为 `admit/flat/unknown`。该 profile 未加载可选 schedule，故 `schedule=none`。契约修复覆盖 `sessionData.create + agents.createFromData`（无旧 `mode`）、现代 Peer 仅 `principal.kind=owner` 可访问精确插件路由、发布后 Agent 用 `agent.cancel()` 而非创建 signal 取消、`schedule.catalog()` 优先、客户端 bundle `id`/侧栏正文 key。未测桌面壳、SSH、真实模型整理语义质量与实际日期投递。 |
| `0.4.0-rc.1` | `a27af8b2726e` | 真机 | exact | 2026-12-27 | `rpcGuard=admit;schedule=none;activation=flat;coldLog=unknown` | 完整 SHA `a27af8b2726eccfcbdbffc1c79b5100248bb81bc`（tag `dsh-v0.4.0-rc.1`），Node 24.22.3 / pnpm 11.28.5。源码树运行 `pnpm run build:lib` 后确认 `vendor/timer/lib/index.js` 使用 `std:timer`。隔离 `check-coordination-live-host.mjs`：旧静态 `timer` 声明先复现 `dsh-memu-memory pending (waiting for service: timer)`，修复后 7/7 通过，探针实际读到 `std:timer` 并暴露 `memuCoordination`。隔离完整宿主 smoke 14/14：host CLI、dump-config、headless 两轮、guide/anchor、证据、Web RPC、hostSurface、独立 WebUI、共享壳、主壳旧运行时清理与共享设置页均通过。该 profile 未加载可选 schedule，故 `schedule=none`。未测桌面壳、SSH、真实模型整理语义质量与实际日期投递。 |

**这张表怎么读**：指纹只覆盖列出的探测项。指纹相同也要核对 §13.3 中的工具编译字段等契约。
指纹是**默认安装**下的结果：同一构建若缺少 `dsh-plugin-schedule` 一类插件，探测会如实变成 `schedule=none`，这属于环境差异，不是构建差异。

**rc.4 补充**：隔离 profile 未加载可选 schedule 时，`schedule=none` 是预期能力降级；显著日期唤醒与周期任务会跳过，且 `tests/salient-wake.test.mjs` 覆盖「降级只警告一次」。
`0.2.2-rc.5` 与 `0.2.3-alpha.1` 只差一个 `rpcGuard`，但那正是「RPC 有没有越权守卫」的差别。

## 13.2 宿主面事实矩阵

一面一行。「落点」列是插件里的探测点，`scripts/check-doc-drift.mjs` Gate 4c 会核对它仍然存在；
「形状」列的取值域见 §13.3。新增一个探测面 = 加一行 + 在 §13.1 的指纹里带上它的键。

| 面ID | 宿主表面 | 探测判据 | 落点 | 缺失时的降级与信号 | 形状 |
|---|---|---|---|---|---|
| `rpcGuard` | RPC 入口的来源判定 | `requestRejection` → `admit` → `isTrustedApiRequest`（三级，均按存在性） | `lib/rpc.js:requestRejectionOf` | 三者都没有 = 放行 + 一次性 warn（不 fail closed） | `requestRejection` ≤0.2.2-rc.5 / `admit` ≥0.2.3-alpha.1 |
| `schedule` | `ctx.schedule` 定时器 | `create/list/edit` 均为方法 → 全局级 | `lib/salient-wake.js:scheduleFlavor` | 不完整 = 跳过日期唤醒 + 一行日志，不每轮撞同一错误 | `global`（支持范围统一形状） |
| `activation` | `subagents.startActivation` 规格 | `rootOf` 或 `namesOf` 存在 → 扁平；否则嵌套 | `lib/curator.js:activationUsesFlatSpec` | 形状猜错被 `TypeError` 拒绝时换另一形状重试一次 | `nested` ≤0.2.2-rc.1 / `flat` ≥0.2.2-rc.2 |
| `coldLog` | 冷读会话日志 | 候选模块逐个 import + 导出存在性 | `lib/consolidation-snapshot.js:COLD_LOG_MODULES` | 全部失败 = 只读活视图 + `COLD_LOG_READER_UNAVAILABLE` | `session-query`（已核对支持构建均命中第一候选） |
| `tools` | `defineTool` + `ctx.tools.register` | 方法存在性 | `lib/tools.js:compileTool` | 注册不上就少几个工具，不崩 | 向 `defineTool` 同时声明 `host` 和 `environment` 为 `independent`，各代编译器保留认识的字段 |
| `preStep` | `agent/pre-step` payload | `payload.agent` 形状，不读版本号 | `lib/inject.js:registerInjection` | 取不到 session 就跳过注入并留 `lastRecallError` | 全构建一致（0.2.2 起多带 `modelSelection`，本插件不读） |
| `userMessage` | `createUserMessage` | 函数存在性 | `lib/inject.js:registerInjection` | 没有就无法注入，走 fail-open + warn | 全构建一致 |
| `sessions` | `sessionQuery` 的 list/read/observe | 方法存在性；观察对象提供 data.readEvents 时按固定 cursor 异步读取 | `lib/consolidation-snapshot.js:readObservationEvents` + `lib/application/authorization.js:authorizeWithCapability` | 缺方法才保留 events 读取；异步读失败保留错误并释放租约，不伪造空日志 | 现代 observation.data / 受支持构建的 events |
| `workspace` | `workspaceRegistry` + `domain/changed` | 服务与方法存在性 | `lib/host/compat.js:workspaceDirectories` + `lib/rpc.js` + `lib/cycle.js:runLibraryHousekeeping` | 拿不到注册表 = 不归档（1.3.14 的在用判据兜住） | ws.path ≤0.3.x / environments ≥0.4.0-alpha.1 |
| `agentData` | `agents.createFromData(data, options)` 参数契约 | 统一 `AgentFactory.start` 的 registry 暴露 `agents.start`；0.3 registry 只有 `resume`，没有 `start` | `lib/host/compat.js:createConsolidationAgent` 的 `unifiedStart` | 无 `start` = 旧协议必传 `mode:'create'`；有 `start` = 新协议省略 `mode`。不能用两代都有的 `resume` 分界，也不做失败重试 | `mode:'create'` ≤0.3.x / `mode` 省略 ≥0.4.0-alpha.1 |
| `attachment` | `attachments.readImage` | 方法存在性 | `lib/media.js:readImage` | 缺 = 图片不入库，正文照常 | 全构建一致 |
| `timer` | Cordis timer 服务（启动延时与周期清扫） | `ctx.inject(['std:timer'], …)` 与 `ctx.inject(['timer'], …)` 子注入，只绑定实际提供的一代 | `lib/index.js:bindTimerService` | 两个服务名都缺失时插件仍以 `tools` 激活，但延时启动与周期清扫等待；注入 API 不可用时保留 raw timer 降级 | `std:timer` ≥0.4.0-alpha.2 / `timer` ≤0.4.0-alpha.1 |

## 13.3 破坏性变更账本

只登记**确实改变插件行为**的项。「探测失效后果」写的是不修会怎样——这一列是这套探测存在的理由。

| 变更 | 首个构建 | 上一构建 | 新形状 | 旧形状 | 插件的探测分支 | 探测失效的后果 | 守卫用例 |
|---|---|---|---|---|---|---|---|
| `SubagentActivationSpec` 扁平化，同批新增树内省方法 | `0.2.2-rc.2` (`ddac96760b`) | `0.2.2-rc.1` (`66491b05e3`) | `parent`/`cwd`/`prompt`/`agentOptions` 平铺顶层；新增 `rootOf`/`namesOf`/`resolveName`/`waitForTreeWork` | `{ parent, request: { … } }` | `activationUsesFlatSpec()` 按标记方法选形，另带零副作用 `TypeError` 单次回退 | 每个整理 fork 种子被宿主拒收，整理静默停摆 | `tests/curator-contract.test.mjs` |
| `connection.requestRejection` 移除 | `0.2.3-alpha.1` (`d98f5d6851`) | `0.2.2-rc.5` (`9c2670d3bc`) | 只剩 `admit(request): {peer} \| {rejection:401\|403\|503}`；`isTrustedApiRequest` 只在模块层 | `requestRejection(req)` 返回 401/403/undefined | `requestRejectionOf()` 三级探测（`admit` 一级新增） | **全部 RPC 路由对任何来源放行**，而日志一句错都没有 | `tests/webui-auth.test.mjs` |
| Session 实现导出拆分 | `0.2.3-alpha.4` (`da0d984253`) | `0.2.3-alpha.3` (`841f76d3c5`) | `dsh-session` 保留类型、纯函数与 buildForkSeed；`dsh-session-store` 提供 Session.fromData，数据由 session-data 提供 | `dsh-session` 导出 Session.create | `scripts/check-seed-compat.mjs` 按 Session.create 是否存在选择校验入口；运行时继续公开 agents.create 与 sessionQuery | 老校验脚本直接因 Session 未定义报错，无法核对实际种子 | 真实宿主种子检查；`tests/consolidation-fork.test.mjs` |
| 工具执行环境默认为本地 | `0.2.3-alpha.4` (`da0d984253`) | `0.2.3-alpha.3` (`841f76d3c5`) | 未声明 environment 的工具在远程执行目标下被拒；independent 不绑定目标机器 | 没有此字段 | `lib/tools.js` 编译所有记忆工具时声明 independent，数据仍属于当前宿主的绑定会话 | 选择 SSH 等远程环境后记忆工具可能得到 ENVIRONMENT_UNSUPPORTED | `tests/tool-schema.test.mjs`；真实宿主请求工具表 |
| 工具执行环境改名为执行主机 | `0.3.0-alpha.1` (`741a7ae1a5`) | `0.2.3-alpha.4` (`da0d984253`) | `ToolDefinition.host` | `ToolDefinition.environment` | `compileTool` 同时传两代声明。`schema.ts` 只复制本代字段，`pipeline.ts` 据此跳过主机解析 | 只传旧字段时，工具能在本地注册，但远程目标可能触发 `HOST_UNSUPPORTED` | `tests/compact-tools.test.mjs`、`tests/tool-schema.test.mjs`、真机 `ctx.tools.getAll(agent)` |
| `decision.messages` 只在首次尝试追加 | 全构建（`agent-loop/src/agent.ts` 的 `firstAttempt`） | — | 压缩后重试不再重放 decision 消息 | — | 插件按「紧跟人类消息之后」落点，不依赖重放 | 以为规则消息每步都在，实际只在首轮 | `tests/injection-chain.test.mjs` |
| 观察租约的异步 SessionData 入口 | 本轮目标核对，非首次引入声明 | — | `observation.data.readEvents(0,cursor+1)`；ArraySessionData 构造绑定 service | 观察 events 与未绑定 service 的检查脚本 | `readObservationEvents` 按能力读取；脚本传真实 SessionDataService 并读取状态 | 未来 events 移除后快照为空；漏传 service 仍可能构造成功而误报 PASS | `tests/consolidation-snapshot.test.mjs`、`tests/consolidation-fork.test.mjs`；种子脚本 |
| PiAiAdapter 要求解析后的 piProvider | 本轮目标核对，非首次引入声明 | — | `piAiProviders.register(route, profile)` 解析模型目录与默认值 | 手工未解析 profile 传给 PiAiAdapter | 优先公开 registry，旧 adapter 只在缺服务时启用 | 自定义整理模型目录为空，整理无法启动 | `tests/fork-model.test.mjs` |
| `agents.create` 仅启动空会话 | `0.4.0-alpha.1` (`e018ed8b99`) | `0.3.0-rc.3` (`d87fa15ef2`) | `agents.create()` 对 `isSeeded` / `seed` / `inheritedEventCount` 抛 `AGENT_INVALID_OPTIONS`；种子 fork 改走 `sessionData.create()` + `agents.createFromData()` | `agents.create({ meta: { isSeeded: true }, inheritedEventCount, seed })` | `lib/host-compat.js:createConsolidationAgent` 按能力探测优先走 `sessionData.create` + `agents.createFromData`，无该接口时回退 `agents.create` | 所有后台整理 fork 在创建阶段直接失败 | `tests/dsh-040-compat.test.mjs` |
| `createFromData` 删除公共 `mode` | `0.4.0-alpha.1` (`e018ed8b99`) | `0.3.0-rc.4` (`9e7a095561`) | 新数据由 registry 固定 startup；统一 `AgentFactory.start` 暴露 `agents.start` | 0.3 的 `mode` 必填，`create` 写 inherited seed marker 并广播 startup；漏传会误作 resume | `unifiedStart = typeof agents.start === 'function'`；新协议省略，旧协议传 `mode:'create'`，不重试 | 0.3 整理 fork 丢 inherited marker，创建被误报为 resume | `tests/host-compat.test.mjs`、`tests/dsh-040-compat.test.mjs` |
| `Workspace` 实体移除 `ws.path` | `0.4.0-alpha.1` (`e018ed8b99`) | `0.3.0-rc.3` (`d87fa15ef2`) | `ws.defaultEnvironmentId` 经 `registry.environments.mainDirectory()` 与 `get().resources` 解析目录 | `ws.path` 直读字符串路径 | `lib/host-compat.js:workspaceDirectories` / `workspaceMainDirectory` 兼容两代结构 | 文件夹视图全部坍缩为 `__default__`，会话过滤与库归档扫描丢失目录 | `tests/dsh-040-compat.test.mjs` |
| 创建 signal 发布后脱离 Agent | `0.4.0-alpha.1` (`e018ed8b99`) | `0.3.0-rc.3` (`d87fa15ef2`) | 创建 `signal` 只取消取得/初始化；发布后的 Agent 用 `agent.cancel(cause)` 停止当前活动，再 `whenIdle()` / `dispose()` | 调用方把创建 signal 当生命周期取消控制器 | `lib/host/compat.js:cancelAgent` 能力探测；有 `cancel` 时调用，旧宿主继续 abort 回退 | 持久整理 worker 的硬停、授权变化与退役会空等 5 秒，后台仍在写工具调用 | `tests/host-compat.test.mjs`、`tests/worker-epoch-service.test.mjs` |
| 精确 Web 路由不继承 `/api` 的 owner-only 检查 | `0.4.0-alpha.1` (`e018ed8b99`) | `0.3.0-rc.3` (`d87fa15ef2`) | `auth:'required'` 只要求任意存活 Peer；身份在 `peer.principal.kind`，精确插件路由需自行要求 `owner` | 旧 Peer 字段 `isOwner` / `role`，或只看是否有 peer | `lib/rpc.js:peerRejection` 同时检查 handler peer 与 `connection.admit()` 返回的 peer；保留 401/403/503 | 非 owner 的共享/访客连接可读取或修改本地记忆 | `tests/webui-auth.test.mjs` |
| Cordis timer 服务键迁移 | `0.4.0-alpha.2` (`22f5e5ba5fe4`) | `0.4.0-alpha.1` (`e018ed8b99`) | TimerService 注册 `std:timer` 并以该键混入 `timeout`/`interval`；调用方须注入 `std:timer` | 服务键为 `timer`；helper 名相同但须注入 `timer` | 父插件静态 `inject` 只含 `tools`；`lib/index.js:bindTimerService` 对两个服务名分别子注入，只绑定先激活的一代并释放另一个容器；`inject` 失败才用 raw timer | 写在静态 `inject` 的旧名使插件在 rc.1 永久 PENDING，记忆工具、RPC 与周期维护都不启动 | `tests/activation.test.mjs`、`scripts/check-coordination-live-host.mjs`（rc.1 实测） |

**稳定接口事实矩阵**：

| 面 | 事实 | 适配约束 |
|---|---|---|
| session-query 包布局 | 支持范围内使用嵌套目录 `packages/session-query/session-query/src/`，冷读入口在 `cold-read.ts` | 源码检索覆盖嵌套包；插件保留 `COLD_LOG_MODULES` 候选 |
| WebServer peer | 现代 prefix handler 的第三个参数是已认证 peer；插件正式与旧前缀均要求 `auth:'required'` | 有 peer 时复用准入；无 peer 才探测 `requestRejection`/`admit`，不要重复准入 |
| library authorization | 已核对宿主不存在 `connection.authorizeLibrary` | 仅作为插件可选预留钩子，不得写成宿主已提供能力 |
| worker tool scope | `getAll(agent)` 返回实际 scope；`restrict({allow})` 对不存在的名称会拒绝整份 allowlist | worker allowlist 取与当前工具集的交集；保留无 `run_code` scope 与旧 registry fallback |
| 右侧栏 guide 图标 | `SidebarRightGuideEntry.icon?: ComponentType<IconProps>`；`GuideBody` 优先绘制该组件，未提供时绘制占位立方体（`GuideBody.tsx`） | guide 条目显式提供内联 SVG 图标（插件用 `GlyphStack`，带 `size` 与 `currentColor`）；不依赖宿主图标包，rc.3 工具网格不再显示空白占位；回归见 `tests/client-render.test.mjs` |

## 13.4 装载与门禁矩阵

| 检查项 | 事实 / 约束 | 插件侧守卫 |
|---|---|---|
| DSH 兼容下界 | `engines.dsh` 存在时宿主只据此门禁；支持下界为 `>=0.2.2-0`，不随当前核对目标上移 | `tests/doc-drift.test.mjs` 检查 prerelease 接纳与声明一致 |
| prerelease metadata | 宿主 `semver.satisfies` 使用 `includePrerelease:true`；npm 默认 semver 还需显式接纳支持的 prerelease 线 | `engines`、peer 范围、lock 与 `dsh.compatibility.dshReleases` 同步 |
| compatibility list | `dsh.compatibility.dshReleases` 是面向人/市场页的记录，宿主加载代码不消费 | 与 §13.1 的已核对构建保持一致 |
| profile reload | 兼容检查发生在 profile 组装时 | 安装或更新插件后重启宿主 |
| patch registration | `dsh.bundle.patch` 指向 `cordis.patch.yml`；匿名 patch 行会在父配置重写后重启 | 保留显式 `id` |
| package contents | 运行时新文件须进入 `package.json` 的 `files` 与 `exports`；`lib/` 是发布内容 | `npm pack --dry-run` 检查实际文件清单 |

## 13.5 未决与假设

| 假设 | 若错会怎样 | 怎么验证 |
|---|---|---|
| 未运行的历史构建与最新构建行为相同 | 旧宿主上某条链路静默降级 | 逐构建补运行验证；不能把最新构建的结果外推到全部历史构建 |
| `admit(req)` 接受 Node `IncomingMessage`（`headers`/`method`/`url`/`socket` 字段够用） | 守卫恒放行或恒拒绝 | 真机一次 `curl` 对照；用例只证明插件侧的探测顺序 |
| `sessionPersistence` 的公开读侧与 `readColdSessionLog` 内部实现一致 | 冷读退化成活视图 → 快照冻结 | `docs/troubleshooting.md` §3.29 的路线；保留候选探测与降级信号 |
| 预设工具面在真机上的可见边界 | 整理 worker 少工具 | `docs/host-api.md` §6.8 |

## 13.6 运行时结构指纹矩阵

| 项目 | 事实 |
|---|---|
| 运行时表面 | `getState()` 通过 `lib/host-surface.js` 暴露只读 `hostSurface`；键与 §13.2 对应，值来自既有能力探测，不读版本号。 |
| 示例 | `{ rpcGuard:'admit', schedule:'global', activation:'flat', coldLog:'session-query' }`；未探测到的面显示 `unknown`。 |
| 用法 | 将运行时指纹与 §13.1 比较；不一致时重新核对目标构建与能力探测。 |
| 展示位置 | WebUI 诊断页的环境卡与引擎/向量代际并列显示。 |

适配与台账维护流程见 `docs/host-adaptation.md` §3、§8。本文件只记录结构化宿主事实；`npm run check` 校验台账行、探测点和兼容声明。
