# 新旧插件升级兼容 — dsh-memu-memory

本文件是旧版 `dsh-memu-memory` 数据升级到新版的兼容契约与检查清单。**每次改持久化字段、设置项、数据目录、向量代际、迁移逻辑或准备发布前，先读本文件并更新兼容矩阵。**

## 1. 升级原则

1. **不丢旧数据、不自动删除记忆**：旧索引、全局索引、证据层、词典、图谱、向量代际只做读取归一化或幂等迁移；删除必须显式确认。
2. **旧数据字段缺失 = 中性默认值，不是 `false`**：缺 `attention`/`attentionWeight`、`stale`/`injectable`、`source_kind`、`tags`、`fact_key`、`context` 等字段的旧条目照常可召回；**不做历史回填**（回填等于替过去的话改口供）。
3. **新增设置项向后兼容**：旧 `state.json` 缺新键时由 `DEFAULT_SETTINGS` 合并；旧版完整默认值只按已知 legacy profile 迁移一次，用户显式设置的 route/runner/opt-out/更严格阈值保留。
4. **旧目录与旧路由兼容**：缺少 `~/.dsh/dsh-memu-memory/state.json` 时沿用旧数据目录 `~/.dsh/dsh-memu`，不自动搬迁；旧 `/dsh-memu` 路由继续兼容正式前缀 `/dsh-memu-memory`。
5. **迁移必须幂等、可单库失败隔离、先备份**：一个损坏或只读库不能拖垮启动或其他库；迁移写盘前备份；重复运行结果稳定。
6. **内置 SQLite 存储零破坏接管**：1.6.4 切换至内置 `node:sqlite` + FTS5（`lib/builtin-engine.js`），原 `.json` 真源完整保留并增量镜像至 `memu-unified.sqlite3`；旧 `engine/<旧版本>`、`engine/runtime/uv`、`engine/runtime/python` 绝不自动删除。插件加载后在 DSH 主界面（非 WebUI）自动检测并提示，两次明确确认后才清理；只有明确选择「保留」才记住该批候选，关闭提示不调用删除接口也不会永久跳过提醒，当前 ONNX 向量运行时与模型目录不在清理范围。WebUI 引擎页只保留手动入口，不自动弹窗。
7. **向量空间身份优先**：旧 `vector-active.json` 的 manifest 只发生镜像/元数据漂移（`sources` 等身份不变字段）时可接受并重签；`files`/`graphSha256`/`dimension`/`runtime` 等身份字段变化必须拒绝并重建，不能把不同向量空间混进同一代际。

## 2. 兼容矩阵（旧版 → 当前 1.6.x）

| 旧数据 / 旧行为 | 当前读取/迁移行为 | 守卫与测试 |
|---|---|---|
| 旧 `state.json` 缺新设置键 | `mergeState` 用 `DEFAULT_SETTINGS` 补默认；保留用户旧自定义值 | `tests/legacy-upgrade-compat.test.mjs`、`tests/state.test.mjs` |
| 旧 `memoryMode: cloud` / `vectorSource: api\|local` | 映射到 `vectorSource`；其余路由设置按 legacy profile 迁移一次 | `lib/storage/state-document.js:mergeState/costSettings` |
| 旧索引条目缺 `attention*`/`stale`/`injectable`/`source_kind`/`tags`/`fact_key`/`context` | 按中性默认值读取；可召回、可更新；不补写历史字段 | `tests/legacy-upgrade-compat.test.mjs`、`lib/memory.js` |
| 旧条目只有 `moodValence`，或旧会话仅有 `valence` | 保留旧召回路径，不反推四轴；过期心情不再传给新记忆。不会重算、清除或回填既有条目的情绪与来源，无需重建索引 | `tests/legacy-upgrade-compat.test.mjs`、`tests/emotion-contract.test.mjs`、`tests/emotion-chain.test.mjs` |
| 旧 `visibility: 'session'` + `sessionId` | 读取时归一化为 `shared` 并清掉死维度；保留 `context` 的角色/分支/世界边界；迁移 pass 幂等写盘 | `tests/visibility-migration.test.mjs`、`lib/migrate.js`、`lib/visibility.js` |
| 旧词典 `status: 'pending'` / revision draft | 迁移为 `active`/`archived` 生命周期；无变化不写盘 | `tests/lexicon*.test.mjs`、`lib/migrate.js` |
| 旧全局条目只有 `quote` 证据、无证据 id | 视为中性有效，不判 stale；仍可召回 | `tests/legacy-upgrade-compat.test.mjs`、`lib/derived-evidence.js` |
| 旧关系快照（1.5.4 形状） | 可读、可更新；证据失效时关系置空/可回退，不崩 | `tests/legacy-upgrade-compat.test.mjs`、`lib/graph.js` |
| 旧 `quoteSpan: { textHash }` 十六进制指针 | 保持中性指针语义，不参与新证据接地；新 `{ quote }` 才走逐字接地 | `tests/legacy-upgrade-compat.test.mjs`、`lib/write-guard.js` |
| 旧 `/dsh-memu` 路由 / 旧数据目录 | 路由别名兼容；新目录无 `state.json` 时回退旧目录 | `AGENTS.md`、`lib/paths.js`、`tests/` |
| 旧向量 profile 的 `manifestMetadataDrift: ["sources"]` | 身份未变时接受已记录 profile，不重算向量；可用 `resign-vector-profile` 重签；身份变了必须重建 | `lib/vector-profile.js`、`tests/vector-*.test.mjs` |
| 旧向量库缺库 / 未建库 | 召回降级 local-only，不把持久缺库当每轮错误；自动追平有次数护栏 | `lib/memory.js`、`lib/local-vector-service.js` |
| 旧向量 SQLite 的 `memu_recall_files` 缺少 `UNIQUE(name)` 约束 | `ensureRecallSchema` 检测单列非部分唯一索引：无重复名时保留现有行并补建 `UNIQUE(name)` 索引，写入继续使用 upsert；已有重复名时先按 `updated_at DESC, id DESC` 防御性读取最新行，下一次写入该名称时在同一事务内清理其它重复行及其 segments，不丢失最新内容，之后可补建唯一索引 | `lib/sqlite-store.js`、`tests/sqlite-store.test.mjs` |
| 旧 uv / Python / MemU 运行时（`engine/<旧版本>`、`engine/runtime/uv`、`engine/runtime/python`） | 绝不自动删除。插件加载后由 DSH 主界面 `MainGate`/`LegacyRuntimeGate` 调 `getLegacyRuntimeCleanup` 检测并自动弹窗；只有明确选择「保留」才把排序后的候选 id 签名记入浏览器 `localStorage`（`dsh-memu-memory:legacy-runtime-kept:<signature>`），同一批候选刷新后不再自动弹，新候选变化后重新提示；关闭提示仅收起本次展示，不删除也不永久跳过。点「删除」先调 `removeLegacyRuntime({})` 只取一次性预览 token 和候选清单，再点「再次确认删除这些旧文件」才调 `removeLegacyRuntime({ confirmed: true, token })` 真正删除；候选与执行前都校验真实路径位于插件数据根内，后端 token 单次使用、5 分钟 TTL，且绝不触碰 `downloads/` 当前向量运行时与记忆索引。WebUI 引擎页保留手动「查看/清理旧版运行时」按钮，不自动弹窗。 | `lib/legacy-runtime.js`、`lib/path-safety.js`、`lib/client.js`、`lib/application/routes/settings-routes.js`、`tests/legacy-runtime-cleanup.test.mjs`、`scripts/check-dsh-rc3-host-smoke.mjs` |
| 旧数据目录中的受管子目录被符号链接或 Windows junction 重定向 | 不读取外部索引/附件/词典/证据，也不向外部写入、隔离或删除；真实路径必须仍在插件数据根内。证据读写明确报错，manifest 快照保留无副作用的 `null` 并警告；SQLite 镜像跳过不可信源且不误删既有镜像。移动整个数据根、普通真实目录、直接编辑根内 JSON 和首次写入仍受支持，不自动改链、迁移或删除目标 | `lib/path-safety.js`、`lib/state.js`、`lib/storage/index-repository.js`、`lib/storage/library-files.js`、`lib/backup.js`、`lib/memory-transfer.js`、`lib/evidence.js`、`lib/sqlite-store.js`、`lib/vector-profile.js`、`lib/turn-log.js`、`tests/managed-root-escape-*.test.mjs` |
| 旧条目只有顶层 `branch_id` / `known_by`，或管理面修改/清空上下文 | 读取时计算有效上下文，不回填历史字段；候选、事实键、实体提及和确定性关系统一按该边界隔离，编辑冲突使用更新后的上下文；恢复删除暂存前按暂存条目重新授权，拒绝时索引、向量与暂存均不变 | `lib/core/semantics/context.js`、`lib/memory.js`、`lib/private-links.js`、`lib/core/auto-link/decide.js`、`lib/application/memory-delete-service.js`、`tests/context-scope.test.mjs`、`tests/auto-link-decide.test.mjs`、`tests/ops-hardening.test.mjs` |
| 旧整理失败 `lastSleepError` / 归档会话错误 | 归档会话与终态跳过清失败；超过 24h 且不在重试/冻结窗口的历史失败不再钉死 `workers=degraded` | `lib/cycle.js`、`lib/environment-check.js`、`tests/cycle.test.mjs`、`tests/diagnostic-report.test.mjs` |
| 旧诊断里的预期 warning（host 无 `authorizeLibrary`、向量 metadata drift、冷却重试） | 新事件记 info；旧历史条目保留可查，不再污染 warn 层 | `lib/diagnostics.js`、`tests/diagnostic-report.test.mjs` |
| 新召回/重排/融合逻辑处理旧条目（无 tags/context/fact_key） | 缺字段不抛错；焦点查询、主题汇总偏置、词法份额与融合路由只读现有字段；不要求旧数据补字段 | `tests/ranking-boost.test.mjs`、`tests/legacy-upgrade-compat.test.mjs` |
| 旧 `state.json` 含已移除历史设置键（如 `rtIndexMode`、Python 安装源键） | 列入 `REMOVED_LEGACY_SETTING_KEYS`，读取/升级时静默忽略不报错；JSON 索引增量镜像至 `memu-unified.sqlite3` | `lib/settings-schema.js`、`lib/sqlite-store.js`、`tests/sqlite-store.test.mjs` |
| 旧诊断日志行无 `formatVersion` | 新写入记录带加性字段 `formatVersion: 1`，读取时直接信任已投影 `message`（不再二次洗成 `Exception text withheld`）并恢复 `lastAtMs`；无标记旧行仍按 legacy 规则二次投影 | `lib/diagnostics.js`、`tests/diagnostics*.test.mjs` |
| 整理账本旧租约 / 旧游标 | 显式 `deferred` 走 `deferJob`（不增 `attempts`、不记 failed operation）；`completeJob`/`skipRange` 拒绝游标倒退与越权清理他人租约；周期 `lastCurateAt` 用实际覆盖会话的 `coveredLastTurnAt` 推进，不回填历史时间 | `lib/consolidation-ledger.js`、`lib/curator.js`、`lib/cycle.js` |
| 旧 `memuCoordination` v1 只报告绑定与游标 | `memoryActive` 和 `consolidationEligible` 按查询时的有效范围计算，不落盘、不迁移。压缩插件遇到旧版缺字段时不得当成 `false`，继续按核验游标限制非紧急折叠 | `docs/compaction-coordination.md`、`tests/coordination-service.test.mjs` |
| 托管集成旧连接 / 旧迁移目标库 | 断开重连与 `transfer.stage` 清空内存态 `previousBindings` 快照，不继承旧连接的会话绑定缓存；二次迁移按 replaceExisting 清理复用库旧索引 sidecar；不写新持久化 schema | `lib/integration-service.js`、`lib/memory-transfer.js` |
| 旧插件回滚（新版本已写盘后降级） | 新字段（含诊断 `formatVersion`）均为加性字段，旧版忽略未知字段；但 `session -> shared`、lexicon 状态迁移不可逆，回滚前必须用升级前备份恢复数据目录 | `docs/contributing.md`、本文件 §4 |
| 旧 `0.3` Agent 注册表的 `createFromData(data, options)` | 带种子的整理 fork 按公开方法签名传 `mode: 'create'`，以保留 inherited seed marker 和 startup 事件。`0.4` 的第二个参数可选，省略 `mode`。两代宿主均在调用时接管数据，创建失败后也由宿主关闭 | `docs/host-versions.md` §13.2、`lib/host/compat.js`、`tests/host-compat.test.mjs`、`tests/dsh-040-compat.test.mjs` |

## 3. 每次升级 / 改持久化前的检查清单

1. **读旧数据**：用旧版 `state.json`、`index/*.json`、`global.json`、`lexicon/*.json`、`vector-active.json` 样本跑当前代码；缺字段按默认值，不抛错、不清空、不丢条目。
2. **设置兼容**：以 `lib/settings-schema.js` 的 `SETTINGS_SCHEMA` 为唯一真源；新增键同时进入默认值、校验、UI/RPC 可写与可重置派生表，默认由 `lib/state.js` 消费。旧 `state.json` 缺键自动补默认，退役键列在 `REMOVED_LEGACY_SETTING_KEYS` 并静默丢弃。
3. **字段兼容**：新字段在读取侧缺失时按中性默认值；不得做历史回填；需要重写时提供幂等迁移 + 备份 + 单库失败隔离。
4. **迁移兼容**：`visibility: 'session'`、lexicon `pending`、旧证据指针、旧关系快照保持中性兼容；迁移 pass 失败只记录、不阻塞启动。
5. **向量/引擎兼容**：不自动升级或删除旧 Python/uv/MemU 运行时；旧向量库缺列/索引按需补齐，读取侧先按名称选最新行，写入同名记录时只清理已被最新记录取代的重复行与 segments，不把不同名称合并成一条。向量身份变化必须重建，身份不变 metadata drift 才可接受/重签。
6. **诊断兼容**：历史失败与预期 warning 不永久钉死健康状态；旧诊断记录仍可查，不伪造导出堆栈。
7. **测试**：至少跑 `node --import ./tests/loader-register.mjs --test tests/legacy-upgrade-compat.test.mjs`，再跑全量 `npm test`、`node scripts/acceptance-local.mjs`、`npm run check`。新增持久化变更要补旧快照用例。
8. **真机抽检**：复制真实旧数据到临时目录（不要直接改用户数据），用新代码只读加载全部库/会话并抽检召回；确认条目数不丢、无旧字段异常。
9. **发布**：版本号紧跟 git tag，`CHANGELOG.md` 写明升级兼容影响；推送前核对 `package.json` / `package-lock.json` / README / CHANGELOG 版本一致。

## 4. 回滚边界

- 升级前建议保留数据目录备份（`state.json`、`index/`、`lexicon/`、`evidence/`、`graph` 相关文件、`vector-active.json` 与向量 DB）。
- 仅新增字段/设置时旧版通常可读；但 `visibility: 'session' -> 'shared'`、lexicon `pending -> active/archived` 等迁移会改变落盘状态，旧版回滚应恢复升级前备份，而不是直接降级运行。
- 不自动删除旧 MemU venv/runtime、旧向量代际或旧备份；主界面仅收集提示，关闭提示不调用删除接口，只有明确选择「保留」才记住候选签名，真正清理仍须预览 token 加二次确认且校验受信路径。

## 5. 已验证记录

- `tests/legacy-upgrade-compat.test.mjs`：覆盖 1.5.4 风格 state/索引、缺新检索设置的旧条目、旧全局证据、旧关系快照与旧 `quoteSpan` 指针的读取兼容。
- `tests/sqlite-store.test.mjs`：覆盖旧向量库缺 `UNIQUE(name)` 时自动补索引，以及含重复名时读取最新行、下一次写入清理被取代的重复行与 segments。
- 真实旧数据副本抽检（`~/.dsh/dsh-memu` 的 `state.json` + `index/*.json` + `lexicon/*.json` 复制到临时目录，不写回用户目录）：166 sessions / 10 libraries / 1234 条私有记忆 / 6 条全局记忆成功加载；内存中旧 `visibility: 'session'` 与旧 lexicon pending 均为 0；缺少向量库副本时召回按预期回退 local-only 并返回结果，未出现数据损坏或解析失败。
