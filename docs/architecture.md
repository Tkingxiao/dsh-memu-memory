# 架构边界与迁移状态

本文记录当前已落地的模块边界、兼容入口与实现取舍；重构历史与阶段性执行记录不入库。

## 1. 已迁移的边界

`lib/core/` 放无宿主、无文件与数据库 IO 的领域计算：

| 目录 | 职责 |
|---|---|
| `core/retrieval/` | tokenizer、文本相似度、BM25/候选评分与策展召回规则 |
| `core/recall/` | 召回重排、置信度、abstention、融合策略与纯评分公式 |
| `core/semantics/` | 时间表达式、日期语义、情绪计算、context、承诺、时效与软淡化规则 |
| `core/memory/` | 记忆资格、visibility、说话人/fact_key、salient_date、强度衰减、域可见性与冲突判定纯规则 |
| `core/graph/` | 关系强度衰减/冷却、实体名称匹配与合并候选纯规则 |
| `core/auto-link/` | 自动关联资格、提及匹配、decide 规则与抑制键纯计算 |
| `core/consolidation/` | 整理种子压缩、系统头选择、显著度筛选、必写候选与覆盖核对纯规则 |
| `core/lexicon/` | 词条规范化、作用域冲突、敏感字段差异、匹配与排序纯规则 |

`lib/host/` 放宿主公开接口的形状探测与参数适配。`host/compat.js` 统一目录解析、
工具注册表查询，以及有种子/无种子子 Agent 创建。`host/session-reader.js` 统一
sessionQuery / sessionPersistence 获取和会话列表、标题、读取调用。快照的租约、
持久日志领先核对与失败分类仍由 `consolidation-snapshot.js` 管理。适配按能力存在性选择。

`lib/contracts/capabilities.js` 从 `RPC_ROUTE_POLICY` 派生不可变能力目录，每项声明 operation、
授权模式、副作用和 `externalExposed`，默认不对外开放。RPC 授权策略仍是唯一端点来源；
授权实现已迁至 `lib/application/authorization.js`，`lib/rpc-auth.js` 仅保留兼容 barrel。

`lib/application/routes/` 按 session、library、memory、graph、review、lexicon、maintenance
和 settings 拆分 117 个 RPC handler。`lib/rpc.js` 保留 HTTP 入口、准入、envelope、错误信封和
旧 `dispatch` 导出。各域使用冻结的独立依赖对象，共用 helper、惰性加载器和视图投影单独放置。
注册表在加载时检查重复 handler，并核对与 `RPC_ROUTE_POLICY` 的集合一致性。

`lib/composition/runtime.js` 是真实组合根：`createRuntime` 装配授权表面与可覆盖的 runtime，
`defaultRuntime` 供 `lib/rpc.js` 使用；默认 `dispatch` 惰性加载
`lib/application/routes/index.js`，不在组合根启动时预载路由注册表。

`lib/storage/observation-buffer.js` 管理观测 overlay、延迟写入、失败重试、恢复暂停与 batch 引用计数。
`lib/storage/state-store.js` 管理 state 主缓存、延迟 flush、锁内磁盘合并与 SQLite 同步回调；
`lib/storage/index-store.js` 管理索引快照基线、锁内 CAS、观测字段并发合并与持久化回调。
`lib/storage/state-document.js` 管理默认 state 形状、旧设置 profile 迁移与瞬态证据清理。
`lib/storage/policy-store.js` 承接设置、prompt domain、目录策略与 `effectiveScope`；
`session-binding-store.js` 与 `session-state-store.js` 承接绑定读写、会话引用、注入凭据/回滚与提醒记账；
`index-repository.js` 统一承接私有/全局索引缓存、锁内 CAS、观测合并与批次写入；`library-files.js` 与
`backup-store.js` 承接库文件清理和备份/恢复编排。`lib/state.js` 已缩到约 608 行的薄装配与委托层，
全部 116 个原有导出保持不变。

宿主协议适配集中在 `lib/host/`：`llm.js` 统一 llm 模型查询/发现与 custom route 注册能力探测，
`tool-guards.js` 统一 `tools/pre-execute` 与 `tools.guard` 注册；`fork-model.js` 与 `outbound-guard.js`
均经这些适配器访问宿主。除 `lib/host/` 外，子 Agent 创建只允许走 `host/compat.js` 的
`createConsolidationAgent`，由架构边界测试静态约束。

`lib/application/consolidation-service.js` 承接整理 fork 的模型选项继承、预设派生、子 Agent 创建和失败清理；
`memory-service.js` 承接私有写队列、managed-local 写入降级、批次补偿与 import ledger（状态/索引能力全部注入）；
`global-curation-service.js` 承接全局整理激活编排。已落地并提交的服务还有
`memory-read-service.js`、`memory-delete-service.js`、`recall-service.js`、
`consolidation-window-service.js`、`consolidation-run-service.js`、`global-curation-runner.js`、
`library-service.js`、`worker-epoch-service.js` 与 `consolidation-execution-service.js`（历史/窗口整理端到端编排）。
`lib/private.js` 已缩到约 457 行，保留实时整理入口与薄委托；`tools.js` 只保留工具描述、schema、参数映射与
文本渲染，业务调用 `lib/application/tools/operations.js`（由 `tools/runtime.js` 装配）。`lib/rpc.js` 约 310 行，
只保留 HTTP 路径、准入守卫、envelope、媒体导入导出与静态资源响应，业务分发走 `defaultRuntime.dispatch`。

存储与检索保持以下取舍：

- JSON（`state.json`、`index/*.json`、`lexicon/*.json`）仍是唯一真相源与备份清单对象；
  `lib/sqlite-store.js` 维护 `<dataDir>/memu-unified.sqlite3` 统一镜像，供 FTS5 候选预筛、
  词典与状态快照读取。镜像随写入增量同步，并通过文件 `mtime/ctime/size` 发现外部改写后重同步；
  JSON 文件不删除，外部脚本直接改 JSON 仍受支持。
- `memu_entries_fts` 只做候选预筛，绝不直接用全表 `bm25()` 参与最终排序。最终 BM25 与排序仍基于
  当前会话的可见子集；大库用 FTS 候选与可见倒排取并集，隐藏、归档或跨上下文条目不能改变可见条目
  的得分与排序，也不能挤占候选名额。
- 向量以 `Float32Array` 小端 BLOB 存入 SQLite，余弦检索为纯 JS 实现；没有 `node:sqlite` 之外的
  本地引擎进程或 Python 依赖。旧向量库在 `ensureRecallSchema` 中按需补齐索引与缺失列。

## 2. 旧入口兼容

以下旧路径保留为 re-export，现有调用方无需同步改路径：

| 旧路径 | 新实现 |
|---|---|
| `lib/text-core.js`、`lib/tokenizer-v2.js` | `lib/core/retrieval/` |
| `lib/text-similarity.js`、`lib/text-retrieval.js`、`lib/curator-policy.js` | `lib/core/retrieval/` |
| `lib/non-model-rerank.js`、`lib/recall-policy.js`、`lib/recall-confidence.js` | `lib/core/recall/` |
| `lib/temporal.js` | `lib/core/semantics/` |
| `lib/mood.js` | `lib/core/semantics/mood.js` |
| `lib/host-compat.js` | `lib/host/compat.js` |
| `lib/rpc.js` | `lib/application/routes/index.js` 的 `dispatch` |
| `lib/rpc-auth.js` | `lib/application/authorization.js` |
| `lib/visibility.js`、`lib/context.js` | `lib/core/memory/visibility.js`、`lib/core/semantics/context.js` |
| `lib/commitment.js`、`lib/freshness.js`、`lib/soft-fade.js` | `lib/core/semantics/` 同名模块 |
| `lib/auto-link/decide.js`、`normalize.js`、`policy.js` | `lib/core/auto-link/` 同名模块 |

兼容入口至少保留一个完整发布周期。移除前需检查仓库外消费者与 `package.json#exports`。

## 3. 验证边界

`tests/dsh-040-compat.test.mjs` 验证旧入口身份与宿主形状。`host-session-reader.test.mjs`、
`capability-contract.test.mjs`、`route-dependencies-boundary.test.mjs` 和各 storage/application
测试固定方法适配、授权集合、边界职责、CAS、旧设置迁移、纯评分和失败补偿。
`tests/architecture-boundaries.test.mjs` 固化 contracts/core 依赖方向、授权单边依赖、
纯 application 服务依赖及组合根形状；`tests/composition-runtime.test.mjs` 验证
`rpc-auth.js` re-export 身份、`createRuntime` 覆盖与默认 runtime 的惰性路由分发。

WebUI 继续使用宿主直接加载的 `lib/client.js` ModuleLoader 闭包；该文件是由
`lib/client-src/` 下独立 ESM 源模块经 `npm run build:client`（`scripts/build-client.mjs`）
按依赖拓扑拼装出的产物，勿手改。构建脚本校验显式命名 import、无循环依赖、无跨模块未声明引用，
`npm run check` 包含 `--check` 漂移门禁。前端已拆分为 i18n、theme、sync、rpc、ui-primitives、
session-scope、memory-browser、graph（canvas/shared/management/studio/actions 等子模块）、
entity-review（review/）、memory-wall（wall/）、lexicon（lexicon/）、settings-page（settings/
下各区块与动作/模型/外壳模块，`SettingsPage` 主组件约 979 行）、sidebar（sidebar/ 下提醒、行渲染等）、
new-session-gate（gate/）与 legacy-runtime、entry 等模块；侧栏实体提醒卡保持 v1.6.3 样式。
源模块可直接被 Node 作为 ESM import，测试仍通过 `lib/client.js` 验证宿主真实加载形态。实体复核和运行时清理的
无头浏览器脚本分别覆盖候选裁决流程及预览、二次确认和活跃文件保护。
真实宿主隔离冒烟 `scripts/check-dsh-rc3-host-smoke.mjs` 当前 14/14 通过，其中
`main-shell-legacy-runtime-cleanup` 覆盖不进入 WebUI 即检测旧运行时、保留后同批不再提示、
二次确认删除，以及当前向量运行时和记忆索引不被触碰。

## 4. 推迟项与保留边界

- 没有外置 MCP/JSON-RPC 适配器。外置接线按需推迟：当前没有真实外部调用方需求，
  不造空壳；`lib/contracts/capabilities.js` 的 `externalExposed` 保持全部 `false`。
- 兼容入口至少保留一个完整发布周期，不在本周期内提前删除。
- `lib/memory.js` 与 `lib/inject.js` 中剩余的是带锁/向量代际/宿主生命周期耦合的领域用例与注入生命周期编排；
  纯计算规则已抽入 `core/`，跨边界 service 均通过依赖注入解耦。
- 前端源码已拆到 `lib/client-src/`，产物 `lib/client.js` 保持
  `window.__ModuleLoader__.load` 单闭包格式，不依赖 esbuild，宿主加载方式不变。

若后续启动外置适配器，仍须复用同一套 `application` service 与 `authorization`，并验证权限、召回 ID、
候选 reviewToken、跨 context 边界和 DTO 脱敏一致性。
