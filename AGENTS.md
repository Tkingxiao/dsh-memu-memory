# AGENTS.md — dsh-memu-memory

给**改这个仓库的人和 agent** 的**索引**：只答「去哪份文件找」。细节全在 `docs/`，本文件刻意短。

仓库事实：纯 JS、ESM、**两个单文件构建产物**——图谱引擎 bundle（改 `lib/webui/graph-view.js` 必须 `npm run build:graph`）与前端单闭包（改 `lib/client-src/` 必须 `npm run build:client` 生成 `lib/client.js`，宿主与测试加载的都是产物）；文本统一使用 UTF-8 / CRLF，遵循 `.editorconfig` 与 `.gitattributes`；全量测试 + 验收 59 条（均由脚本核对）；版本见 `package.json`；MIT + NO CLAUDE（MITNC-1.0）。

包名为 `dsh-memu-memory`。旧 `/dsh-memu` 路由兼容正式前缀；缺少新 `state.json` 时沿用旧数据目录，不自动搬迁。记忆墙与设置使用同一 WebUI 入口。整理失败须退避重试，不记为完成。能力与限制见 `README.md`。

> **本文件吃宿主预算。** `@deepseek-ai/dsh-agent-instructions` 的 `maxBytes` 是 65536 字节，只算 `AGENTS.md`/`CLAUDE.md`（项目各级目录 + `~/.dsh/AGENTS.md` + `.local` overlay）**渲染后的整条基线消息**；超了会**静默截断尾部**——只发一条通知、不报错，被切掉的部分模型永远看不到。`docs/` 不在预算里。所以：**本文件只做索引，细节写进 `docs/`**，`npm run check` 有 60000 字节闸门。

---

## 1. 硬规则（不放宽）

1. **不改 DSH 源码**，只用插件、公开 service、RPC、slot；只用公开扩展点。宿主差异用能力探测（方法/字段存在性），不写版本号比较；宁可降级并留一行日志，也不 fail closed（→ `docs/host-adaptation.md`）。
2. **不让主 agent 写全局记忆**：全局只由 curator 写，主 agent 只读。
3. **记忆规则与动态记忆都走 plugin 消息**：当前版本不再注册 system prompt 段；静态 guide 在回合首步以 `<memory-guide rules="…">` 投放（`rulesKey` 处理切域/改稿/压缩丢失），动态记忆走独立 plugin 消息，保护 KV cache 并让注入可折叠。
4. **不每步注入**：普通回合首步注入，记忆块紧跟人类消息之后；长工具回合只在出现尚未处理的真实人类消息批次时追加一次，另有受控的「回合中途补充召回」（默认每回合 ≤2 次、独立子上限并服从同 turn 总额，见 `docs/memory-semantics.md` §8.4）。工具日志、心跳不算人类消息。
5. **不自动删除记忆**：永久记忆移出 = 边缘化；删库必须显式确认；删会话默认只解绑。
6. **内置引擎为 `node:sqlite`，不再安装或调用 Python 引擎**：向量计算走本地 ONNX worker（`onnxruntime-node`）或远程 HTTP `/embeddings`；禁止重新引入 Python venv / uv 自动安装链。
7. **不自动删除旧环境文件**：遗留 Python venv / uv 只经引擎页旧环境卡片的预览 + 二次确认手动清理；升级与启动路径绝不自动删除，也绝不触碰当前向量运行时目录（`downloads/embeddings` 或 `vector-profile` 扫描到的运行时）。
8. **不碰共享 `/api`**：RPC 只走 `/dsh-memu-memory` 前缀（`webServer.register` + 宿主入口守卫 `requestRejection`/`admit`，0.2.3-alpha.1 起只剩后者 → `docs/host-versions.md` §13.3）。
9. **日志与提示词里不放 API key。**
10. **注入失败 fail-open，但必须留可观测信号。** 吞掉异常是允许的，但**不许把真实故障一起吞**：fail-open 必配 `logger.warn` + binding 上的 `lastRecallError`（侧边栏可见），单测断言**召回到的 id**，不能只断言「消息插进去了」。**不能靠「没报错就是好了」。** 成因与守卫 → `docs/troubleshooting.md` §3.1。
11. **跑批与复测的输出一律重定向文件**（`> logs/x.log 2>&1`），禁用 `| tail` 管道——管道只留尾巴，故障段不可回查。清理宿主数据必须先确认宿主进程完全退出（活宿主的内存态会回写覆盖清理结果）。
12. **整理快照必须做持久日志交叉核对**：`captureSessionSnapshot` 的活视图（observeSession/readSession）落后于持久日志时，用 `sessionPersistence` + `readColdSessionLog` 冷读并取更长的日志（source `persisted-ahead`）；只信活视图 = 外部追加不可见 → 快照冻结/整理洪水。`host`/`custom` 模型模式也不得探测父会话 route（resume 会把父会话钉成活视图）。成因链与排错路线 → `docs/troubleshooting.md` §3.29。
13. **整理 worker 工具面与租约口径（2026-11-15）**：link 两件挂回 worker 面，候选逐条裁决写进任务书（共享提示词正文不写工具名）；整理窗 500 事件、预算恒 600s；整理租约跟随预算+90s 而非固定 15 分钟；召回 no-database 静默降级不进 errors；childEnvironment 泛化剥离 *_API_KEY。向量代际缺库自动探测：索引非空但不在代际 → memu_status 显式提示 + 每代际自动 force 重建 ≤2 次（`maybeAutoRebuildVectorGeneration`，召回降级分支触发）。成因与守卫 → `docs/troubleshooting.md` §3.32。思考强度被模型拒学进拒绝表并自动降档（防 snapshot-failed 冻结数天）。成因与守卫 → `docs/troubleshooting.md` §3.33。
fork cwd 残留死路径兜底 dataDir；保持宿主原权限，不自动覆盖为全权限。成因与守卫 → `docs/troubleshooting.md` §3.34。
14. **发布版本号必须紧跟 git tag**：当前最新 tag 为 `vX.Y.Z` 时，下一个发布只能是 `X.Y.(Z+1)`，禁止跳号；一个发布对应一个 tag 与一条 CHANGELOG 条目，**绝不把多个提交拆成多个版本连续发布**，也不擅自补写未发布版本的历史条目。推送前核对 `package.json` / `package-lock.json` / `README` / `README.zh` / `CHANGELOG` 版本一致（→ `docs/contributing.md` §10）。
15. **新旧插件升级兼容**：旧数据目录（无新 `state.json` 时沿用 `~/.dsh/dsh-memu`）与旧 `/dsh-memu` 路由继续兼容；旧 `state.json` 缺设置键按 `DEFAULT_SETTINGS` 合并，旧索引缺字段按中性默认值、绝不历史回填；`visibility: 'session'` 读取归一化为 `shared` 并幂等迁移，保留 `context` 边界；旧 lexicon pending、旧全局证据、旧关系快照、旧 `quoteSpan.textHash` 均中性兼容；向量 profile 仅身份不变时接受 metadata drift，身份变化必须重建；不得自动升级/删除旧 MemU venv；每次升级/改持久化字段必读并更新 `docs/plugin-upgrade-compat.md`，并跑 `tests/legacy-upgrade-compat.test.mjs` 与全量验证。
---

## 2. 三条路

| 你要做的 | 去哪 |
|---|---|
| 现象不对、有报错 | `docs/troubleshooting.md`（先看症状速查表） |
| 改现有行为 / 加新东西 / 提交前自检 | `docs/contributing.md` |
| **DSH 发新版本、要适配新宿主** | `docs/host-adaptation.md`（检查流程 / 公开调用链 / 适配决策 / 隔离验证） |
| **新旧插件升级 / 兼容旧数据** | `docs/plugin-upgrade-compat.md`（兼容矩阵 / 迁移边界 / 升级检查清单 / 回滚） |
| **哪个宿主构建核对到哪一步 / 某个宿主面在各版本长什么样** | `docs/host-versions.md` §13（当前基准行 / 结构化事实矩阵 / 变更账本） |
| **要把记忆搬到 MCP / 别的宿主** | `docs/mcp-porting.md`（工具面与存储层走 `dsh-memu-memory/port`；注入与 UI 搬不走） |
| 忘了宿主 API 长什么样 | `docs/host-api.md`；三种 exec 形状在 `docs/troubleshooting.md` 附录 D |
| 动 UI | `docs/client-conventions.md` |
| 改记忆语义 / 提示词正文 | `docs/memory-semantics.md` |
| 搭环境 / 装引擎 / 跑命令 | `docs/env-and-commands.md` |

症状速查（细节在各小节）：
```text
只剩锚点 / 召回从不出现 → T3.1     会话打不开 → T3.2, T3.7
整库变空 → T3.3                    明明写了少一条 → T3.4
面板不刷新 → T3.5                  UI 错位 / 悬停提示没了 → T3.6
提示词改了不生效 → T3.7            引擎装不上 / 检索变差 → T3.8
待复核的记忆被用上 → T3.9          改了没反应 / 没有 memu_* → T3.10
待发区冒出整理提示 → T3.11         新对话读不到文件夹记忆 → T3.12
注入整段没了 → T3.13               日期语义错 / 看不见日期 → T3.14
保存成功但没变 / 字段改不回来 → T3.15   记忆凭空消失 / 侧边栏空 → T3.17
弹窗选了却两侧都勾上 → T3.16            聊很久一条记忆都没写 → T3.18
人格预设会话里完全没有记忆 → T3.19   鉴权 401/403 说不清 → T3.20
日期到点没唤醒 → T3.21              时效提示没出现 → T3.22
实体合并 / 怕丢记忆 → T3.23
失败一轮后锚点/日期没了 → T3.24
图谱改了没生效 / 缩到最小打架 → T3.27
WebUI 开着 GPU 占用高 / 时钟钉高档 → T3.28
引擎装完一直 installing、current=none、召回只走关键词 → T3.49
两个角色 / 两个域的记忆互相串 → T3.55
新会话 / 未选择对话不弹记忆选择窗 → T3.56
工具返回后重复召回或回复割裂 → T3.60
```

---

## 3. 验证（四件，缺一条不许提交）

```bash
node --check lib/<改过的文件>.js     # 语法（源码是 ESM，别用 require 试）
npm test                             # 全量；真实引擎用例默认跳过
node scripts/acceptance-local.mjs    # 59/59
npm run check                        # node --check + i18n + package.json + 文档预算 + 图谱 bundle 漂移
```

**浏览器加载的是两个生成产物**：改 `lib/webui/graph-view.js` 后先 `npm run build:graph`；改 `lib/client-src/` 后先 `npm run build:client`（`lib/client.js` 由脚本拼装，勿手改），再验证——单测 import 源码或读产物，不重构建就是「测试全绿、页面照旧」（→ `docs/troubleshooting.md` §3.27）。

**结果口径**：以当次 `node --test` 的 tests / pass / fail / skipped 和进程退出码为准，区分明确跳过与断言失败。计时与日期断言须兼容整包并行和任意执行时刻；测试使用独立临时数据。提交前核对 `docs/contributing.md` §10。

---

## 4. 文档索引

| 文件 | 内容 |
|---|---|
| `docs/troubleshooting.md` | §3 全部症状/落点/守卫 + 症状速查表 + 守卫索引表 + 附录（模块地图 §2.1、调用链 §2.2、数据铁律 §2.3、三种 exec 形状 §6.3、硬规则全文 §1） |
| `docs/contributing.md` | §4 改动流程（四步 / 验证三件套 / 连带清单 / 文档同步）+ §5 六个扩展点 + §10 提交前清单 |
| `docs/host-api.md` | §6.1 / 6.2 / 6.4–6.8：embedding、workspaceRegistry、历史会话与标题、fork/followup、定时器、RPC+slot+折叠、预设工具面真机证据边界 |
| `docs/host-adaptation.md` | 可复用的宿主版本适配手册：宿主面清单、公开调用链、新版本检查流程、隔离验证方法与能力探测决策 |
| `docs/host-versions.md` | §13 结构化事实矩阵：逐构建核对等级/指纹/未覆盖面、宿主面矩阵、破坏性变更、门禁与运行时指纹；不存放本机日志路径 |
| `docs/architecture.md` | 当前 core/host 边界、旧入口兼容与未迁移批次；架构重构不可把阶段性边界写成全量完成 |
| `docs/pending-work.md` | §14 推迟项台账：有效限制、未验证边界及其前置条件 |
| `docs/scale-performance.md` | P1 只读索引、派生缓存/回退、规模脚本与 1k–100k 测量证据及未达标边界 |
| `docs/token-budget.md` | 同 turn 共享注入预算、整请求 usage 与记忆块估算边界、worker 域内系数及验证 |
| `docs/memory-enhancements.md` | 记忆能力增强（1.6.0）配置键、能力边界、旁路存储与回滚说明 |
| `docs/client-conventions.md` | §7：两个壳一份实现、颜色 token、控件纪律、数据与刷新、文案与结构、图谱工作台（§7.6）、合成负载（§7.7） |
| `docs/memory-semantics.md` | §8：三层、写入规则、全局记忆、注入（含预设会话首步 `<memory-guide>` 一次性投放）、提示词管理 |
| `docs/env-and-commands.md` | §9：Windows 命令环境、CRLF 规范、本地 link、内置引擎与旧运行时清理、本地向量受管运行时的安装/状态命令（§9.5） |

**整理执行器（实验功能）**：设置 → 记忆维护 →「整理执行器」，`fork`（默认，每窗新 fork）/ `worker`（持久 worker，按 200k 字符 / 16 窗换新）。作用、差异与回滚 → `docs/memory-semantics.md` §8.18。

节号跨文件不变：看到「（§8.4）」就去 `docs/memory-semantics.md` 找 §8.4。

## 5. 三条容易记反的

- **注入是新增一条消息**（`source.kind = plugin:dsh-memu-memory`），不改用户消息。
- **折叠是宿主做的**，插件不做折叠。
- **召回为空必须留信号**（§1 规则 10）。

## 6. 改这份索引本身

加内容前先问「这条属不属于索引」：只有**必须每回合都知道、且不知道就会做错**的才留在这里。其余写进 `docs/` 对应文件，并在上面两张表里加指针。改完跑 `npm run check`（超 60000 字节会红）。
