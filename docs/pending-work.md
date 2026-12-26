# 待决事项与维护边界 — dsh-memu-memory

本文记录仍需评估或产品决策的事项，以及已明确的能力边界。状态变化时同步相关规范。

## 14. 推迟项台账

### 14.1 现有能力边界

| 项 | 当前契约 | 实现或规范 |
|---|---|---|
| 整理退避 | `sleepFrozenUntil` 与 `sleepRetryAt` 分开记录，冻结不应惩罚新的会话活动 | `lib/cycle.js` |
| RPC 入口守卫 | 按 `requestRejection`、`admit`、`isTrustedApiRequest` 的存在性选择接口 | `lib/rpc.js:requestRejectionOf`；`docs/host-versions.md` §13.3 |
| 冷读持久日志 | `readColdSessionLog` 通过 read 模式打开会话，插件保留候选探测与 `COLD_LOG_READER_UNAVAILABLE` 降级 | `lib/consolidation-snapshot.js`；`docs/host-versions.md` §13.2 |

### 14.2 仍需评估或决策

| 项 | 边界与下一步 | 前置条件 |
|---|---|---|
| 注入预算、整理成本与完整性能对照 | 离线 harness 只验证插件决策；真实 token、延迟与费用需按 `docs/active-memory-ab.md` 的隔离运行方法单独测量 | 明确宿主、provider、预算与联网授权 |
| secret 的分层剥离 | 先明确剥离发生在落盘还是进入 prompt 前，再定义转述、来源追踪和失败重试规则 | 产品语义决策；参见 `docs/memory-semantics.md` §8.10 |
| 主动记忆数据集人工复核 | `annotationSource: synthetic-proxy`、`review: pending`、`gold: false` 不等于金标；人工逐条确认后才能改变状态 | 人工审阅；参见 `docs/active-memory-ab.md` §8 |
| 召回相关度与偏置边界 | 在固定语料上对比相关度与强度、首因、峰终偏置，检查偏置是否覆盖更相关结果 | 代表性语料与独立评测 |
| 宿主运行验证 | `0.2.2-rc.5` 与 `0.2.3-alpha.*` 的运行覆盖以宿主台账为准，不把源码核对升级为运行验证 | 对应宿主环境；参见 `docs/host-versions.md` §13.1 |
| 附件预览性能 | 按带图条目规模评估绑定查找与索引复用；优化必须保留每条目的可见会话授权 | 代表性带图数据与性能测量 |
| 100k 端到端与缓存超限 | 已接快照分页、SQLite FTS 候选预筛、图谱概览/视口下推；冷建仍需 O(N+E)，真库写入仍整库 JSON O(N)。大于单缓存预算会拒收并反复冷载，不能据合成热命中宣称整体达标 | `docs/scale-performance.md`、`docs/graph-scale.md`；最终同树完整 service 与写入实测 |
| 预设工具面与 worker 限制 | fork 已在真实宿主按最终模型请求表核对（`scripts/check-fork-preset-live-host.mjs`：派生人格预设后只剩记忆工具 + 宿主程序入口）；worker 复用父预设，其最终请求表仍只按注册表与 restrict 结果推断，需要隔离示例预设再验证 | 自带工具的隔离示例预设；参见 `docs/host-api.md` §6.8 |
| 宿主程序入口不进派生工具面 | `cua_run_code`（部分宿主还有 `run_code`）由宿主按 agent 作用域挂载，既不是预设行也不受 `tools.restrict()` 裁剪，派生 fork 一定看得到；执行层守卫同样按 agent 作用域查找，无法据此断言它们被拦。当前只靠任务书「只使用列出的工具」约束，并记 `CONSOLIDATION_DERIVED_FORK_HOST_ENTRY` 诊断 | 宿主提供隐藏/派生预设或按 agent 关闭程序入口的公开 API |
| 外发守护同步路径的覆盖面 | 宿主只提供 `ctx.tools.guard` 时，那条回调是同步的，只能做「受限来源代码比对」；`outboundGuardEvidence` 的异步证据读取需要 `tools/pre-execute`。启用它而只有 guard 时只打一条 warn，不代表证明层检查已生效（当前守护本身为零模型检查） | 宿主提供同步可用的证据读取接口，或统一到 `tools/pre-execute` |
| 本地向量启动自检与已装 profile 不一致 | 启动复用检查（`inspectPlan` deep）判不存在时反复记 `LOCAL_VECTOR_RUNTIME_ABSENT`（`alert:true`），而同一份报告里组件证据显示 runtime 已装、模型/库齐全，只带 `manifestMetadataDrift: ["sources"]`；成功健康检查才自动清告警 | 需要复现环境导出 `plan.errors`，或在自检里补更细的校验项诊断 |
| Cross-Encoder 精排（暂不实现） | 定位为可选的本地精排层，不是默认必经链路：只用本地 ONNX 小模型/量化模型，复用受管 embedding runtime；只在显式召回或复杂查询对 Top-12–20 候选精排，自动注入保持现有规则重排且不增加延迟预算；必须排在可见性/秘密边界/冲突/失效过滤之后，超时或失败 fail-open 回退现有重排；不采用远程 API，避免记忆内容外发；上线前需完成模型体积/许可/冷启动评估、分数校准、mock 测试，并在扩充后的 RP 金标与 memory-recall-bank 难例上证明 Top-1/MRR 收益且不劣化精确符号/否定/边界场景 | 先完成 RP 金标难例扩充与融合/路由/元数据/粒度优化；确认语义精排是主要瓶颈后再立项实现 |

### 14.3 存量数据与实体修复

- 新候选使用完整表面优先，避免把滑窗片段直接当作实体名；`CANDIDATE_VERSION` 控制候选快照重建。
- `lib/entity-repair.js` 与 `lib/index.js:runEntityRepairPass` 处理可证明的名称碎片。写入前备份，合并通过 `graph.mergeEntities` 执行；备份失败时以 `ENTITY_REPAIR_DEFERRED` 延后，不能写完成标记。
- 同步证明有实体数、完整候选、正文和重建预算；超过预算返回 `partial/deferred`，整轮不写入、不备份、不标完成。大库由图管理按批核对，不以部分证据自动合并。CLI 不完整规划退出2；边界见 `docs/memory-semantics.md` §8.14。
- 仅相似的名称不自动合并；图谱与管理入口需展示待处理候选并逐组核对，诊断同时保留技术线索。命令行先运行 `scripts/entity-dedupe.mjs` 查看报告；`--apply --include-similar` 会执行相似候选，应由使用者明确选择。
- 跨实体的最长表面判定需按存量库情况评估，不能因提名侧规则变化就推断旧数据已修复。
- 全局图与记忆墙的域筛选、显示使用服务端返回的 `domain` 与 `domains`，不代表布局引擎按域分块。

### 14.4 明确不纳入的能力

| 项 | 当前边界与依据 |
|---|---|
| 助手重复提示 | 未纳入插件运行时；合成评测方法不能证明所有防重复技术有效或无效 |
| 情绪四轴的 WebUI 编辑控件 | `docs/emotion-model-spec.md` §1.2 定为非目标，保留只读展示 |
| 跨库与全局↔私有实体归并 | `docs/memory-semantics.md` §8.16 明确不做；恢复依赖备份 |
| 超时推进 `lastSleepSeq` | 没有有效回执就无法证明覆盖范围，不能将超时当作结算依据 |
| 图谱按域分色或分块布局 | 引擎对域无感知；域用于服务端过滤与界面显示，见 `docs/client-conventions.md` §7.6 |
