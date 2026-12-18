# 记忆能力优化（1.6.0）验证记录

日期：2026-12-17（Asia/Shanghai）。所有运行使用独立临时 `DSH_HOME` / `DSH_MEMU_HOME`，未触碰运行中的用户桌面 profile 或生产记忆数据；原始输出留在 `logs/`（未被 git 跟踪）。

## 1. 单测与验收

- 各模块单测：`evidence-layer`、`working-set`、`social-ledger`、`outbound-guard`、`attention` + `soft-fade`、
  `soft-fade-integration`、`derived-evidence`、`continuity`、`timeline`、`turn-taint` + `write-guard`、
  `quick-signals` + `quick-signals-wiring`、`session-intelligence`、`settings-plumbing` / `ui-defaults`。
- 本地验收：`node scripts/acceptance-local.mjs` → **60/60 passed, 0 failed**（新增 K-1–K-10）。
- `npm run check`：语法、文本 CRLF、i18n、图谱 bundle、RPC 方法计数、test-tracking、宿主台账门禁通过。
- 全量 `npm test`（反馈修复回归后）：**tests 3302 / pass 3297 / fail 0 / skipped 5，exit 0**（`logs/report-fixes-full-test-2.log`）。

## 2. 真实宿主（DSH 0.3.0-rc.2 / 0.3.0-rc.3）

脚本：`scripts/check-memory-enhancements-live-host.mjs`（隔离 profile；rc.2 使用 launcher 自带 `bin.js`，rc.3 使用源码 checkout 重建后的 `apps/cli/lib/bin.js --host-bin`）。
在 DSH `0.3.0-rc.3`（源码重建、Node 24.22.3）与 rc.2 上运行结果均为 `ok: true`，以下 9 项检查通过；rc.3 还额外执行 `scripts/check-dsh-rc3-host-smoke.mjs`：**10/10**（dump-config、headless+mock 两轮真实回合、工具表、guide 一次、anchor 含绑定记忆、证据 2 条、turn/end completed、Web 认证、设置 RPC、独立 WebUI、共享壳客户端、共享设置页 `MemU 记忆`）；协作服务探针 **5/5**，seed 兼容检查 **PASS**。

1. `tools-registered`：真实宿主工具注册表可见 `memu_*`（含 `memu_private_recall` / `memu_global_recall`）。
2. `timeline-evidence-schema-compiled`：经宿主编译后的 recall 参数仍暴露 `timeline` 与 `evidence` 动作。
3. `outbound-guard-surface-guard-and-pre-execute`：真实宿主同时暴露 `tools.guard` 与 `tools/pre-execute`；能力探测以同步 `guard` 为可靠主面并并行挂 `pre-execute`，不再仅凭通用 `ctx.on` 误判。
4. `host-session-events-to-evidence`：通过插件采集器接收宿主形状 user/assistant/tool-result 事件，证据落盘 3 条。
5. `host-session-events-to-social-ledger`：同事件写入在场与告知账本。
6. `host-tool-result-taint`：工具结果使当前回合进入污点态。
7. `write-guard-tool-taint-in-host`：污点回合里带已核实用户原话引用的写入保持 `user_said`；无引用的外部工具内容写 `user_said` 仍被降为 `inferred` 并记录 provenance。
8. `timeline-recall-in-host`：真实宿主进程内时间线骨架可读（含证据骨架）。
9. `outbound-guard-executes-in-host`：守护在真实宿主进程内可执行检查；同作用域普通对话原话公开不再被误拦，逐字公开真正受限记忆仍被拒。

说明：宿主自身的 `session/event` 数据服务要求真实 Session 对象，脚本不伪造宿主 Session，而是直接调用已在真实宿主加载的插件采集入口验证同一条插件链路；工具面/钩子能力走真实宿主服务。真实宿主探针验证了同时存在 `tools.guard` 与 `tools/pre-execute` 时优先把同步 `guard` 作为可靠主面、并行挂 `pre-execute`，但没有通过真实工具调用触发注册的 waterfall 监听器，也没有在真实宿主内执行真实模型复核（`reviewer` 与即时信号 runner 由集成层注入；缺失时公开复核按配置 fail-closed、即时信号跳过且不调用模型）。`check-dsh-rc3-host-smoke.mjs` 的真实回合用 mock 模型验证工具面与注入，不是语义质量评估；插件在共享设置页的 `MemU 记忆` 分区与独立 WebUI 已实际渲染，右侧栏 guide 图标由注册形状单测覆盖。

## 3. 多天假模型烟测模拟

脚本：`scripts/memory-enhancements-smoke.mjs`（隔离数据目录，固定 2026-12-01 起的 5 天场景时钟，假模型只返回预置 JSON/文本）。

结果：`ok: true`，**9/9** 检查通过：

- Day1：宿主形状事件 → 证据 3 条 / 在场 1 / 告知 1 / 工具污点；污染回合写入降为 `inferred`，用户下一回合确认后以证据引用恢复 `user_said` 并纠正说话人；发送前守护在独立无在场会话先拒绝（固定不含秘密理由），账本证明受众已知后放行。
- Day2：即时信号假模型通过白名单引文校验（丢弃不匹配项），不创建记忆；间隔拒绝、次日恢复、非法输出无操作；注意力权重乘入衰减；短期到期软淡化保留正文、自动不可注入、晋升恢复 active 且清除淡化元数据。
- Day3：时间线跨天升序骨架分页、不泄露正文、翻页间新增条目返回 `MEMORY_CHANGED`；派生关系快照引用的证据归档后 stale 并回退有效历史版本，恢复后重新可注入，revision 栅栏拒绝过期写。
- Day4：证据保留期只清理整段过期分段，最近记录保留。
- Day5：假模型 turn/end 批次链路写入引文校验后的标注侧车，不新增私有记忆。

报告文件：`logs/memory-enhancements-smoke.json`。

## 4. 未覆盖 / 限制

- 真实模型语义质量、真实 QQ/群聊宿主发送工具链与后台整理模型路由未在本次自动化内运行；发送前守护的模型复核与即时信号模型调用通过可注入 runner 验证。
- 私有条目生命周期当前未把所有关系快照/全局摘要的 `stale` 字段批量回写落盘；读取侧按当前索引即时重算并回退/隐藏。
- 插件注入/合成消息不入证据层；通道入站队列仍依赖宿主既有事件桥接，未额外抓取原始入站原始载荷。
- 证据/账本/即时信号为旁路存储，管理页暂无逐条浏览 UI；备份/恢复已覆盖证据目录。

## 5. 独立复审与修复

独立只读复审发现并已修复的确认问题（均有回归：`tests/memory-enhancements-review-fixes.test.mjs`）：

- 公开渠道不再使用「受众已知」放行；非公开渠道仍可用受众已知例外；软淡化但可显式读取的受限条目仍受发送前守护保护。
- 模型复核缓存键加入库/上下文/渠道，避免跨作用域复用允许判定。
- 工作集证据读取带当前 `scopeContext` 并保留上下文/隐私元数据，切换上下文后不泄漏旧上下文原话；证据备份在锁内只复制命名段与 manifest，排除锁/隔离文件。
- 采集器使用 `effectiveScope(binding).useLibrary` 并在授权撤销时停用所有角色采集；工作区策略停用不再写入证据/账本。
- 即时信号队列按会话+库+上下文隔离，切换后不把旧库文本送给新库模型；并发批次进程内串行（第二个返回 `busy` 并保留队列），等待期间新消息不丢失。
- 到期软淡化条目在后续清扫保持 `faded`（不转 expired）；晋升/再激活恢复 active。
- 写入核验拒绝纯标点/归一化为空的引用；仅 `seq/turn/textHash` 的旧指针保持中性不冒充证据来源；规则型整理主张进入待复核。
- 注意力权重只乘入衰减 base，不再重复乘入召回排序；时间线/连续性日历边界按传入时区换算（不再硬编码 +08:00）；关系回退校验按自动资格考虑披露/secret 限制；整理提交路径已接入 `guardCuratorMemories`。

仍保留的限制：即时信号跨进程每日额度预留不是原子事务（进程内并发已串行）；自动采集的助手告知事件以 `memoryId:null` 写入，事后按记忆关联的受众已知需集成层显式补记；模型复核/即时信号的生产模型 runner 仍需集成层注入（UI/文档已明确，不会静默声称已生效）；真实宿主探针直接调用采集入口而非宿主 Session 事件总线，且未触发注册后的真实工具调用 waterfall。

## 6. 旧版本文件升级兼容

- 用 git 基线 `2188acd`（1.5.4）在临时 worktree 中**真实生成旧数据目录**：旧 `state.json`（含旧自定义设置）、私有索引（长期/短期/secret 条目）、全局摘要、实体与关系快照、旧版备份；再由当前代码在同一目录执行读取、召回、时间线、工作集、关系校验、旧式/新式引用写入、更新、关系失效恢复与旧备份恢复：**13/13 检查通过**（`logs/legacy-baseline-check.log`）。
- 固化回归测试 `tests/legacy-upgrade-compat.test.mjs`（4/4）：旧 `state.json` 缺少全部新设置键时默认值合并且旧自定义值保留；旧条目缺少 `attention/attentionWeight/stale/injectable/source_kind` 时按中性处理且可召回/更新；旧全局摘要的 quote-only evidence 不被误判 stale；旧关系快照可读且引用归档后失效、恢复后回归；证据层启用后旧十六进制 `textHash` 指针仍保持中性，而新式 `quote` 缺失时正确拒绝、匹配时正确落地。
- 覆盖边界：以上针对 1.5.4 基线的落盘结构及既有迁移路径；更早历史格式仍依赖仓库原有迁移逻辑，本轮未另造更早版本数据。旧备份（无 `evidence/`）可被当前版本恢复；恢复按既有语义只覆盖备份中列出的文件，不会删除升级后新采集的 evidence 旁路文件。旧版 `quoteSpan{seq,turn,textHash}` 仅作指针保留，不参与新证据接地；只有新字段 `quote` / `ev` 才触发证据核验。

## 7. 1.6.0 实测反馈修复

针对 `1.5.4` 源码包携带 Unreleased 1.6.0 增强项的实测反馈，已新增 `tests/feedback-1-6-0-fixes.test.mjs`（8/8）并修复以下问题：

- 发送前守护默认不再把同作用域近 30 天普通对话证据当受限秘密源；`outboundGuardEvidence` 默认 `false`、纳入默认配置/RPC 白名单/设置页控件，开启时也只纳入带受限/隐藏/保密标记的证据。真实宿主探针确认普通原话公开放行、受限记忆仍拦截。
- 证据层新增尾部倒序单次扫描 `listRecentEvidence` 与按库/字节数/sha256 校验的有界段解析缓存（活动段追加同步更新）。工作集读取最新对话、写入核验读取最新 2,000 条；3,300 条跨多段夹具验证最新 4 条、角色过滤、排除当前消息、追加后可见性与旧升序分页仍兼容。
- `memu_private_recall` / `memu_global_recall` 等只读记忆查询不再标工具污点；已核实全部来自用户逐字原话的写入也不再因同回合工具污点降级，外部工具输出仍降级。
- 绑定的人类说话人与已核实用户原话可提出规则，`character:*` / 助手 / 工具主张仍进入待复核；写入与整理核验共用该口径。
- `<memory-working>` 仅在压缩/重建 `reinjectPending` 时注入；连续性头不把工作集本身算作已有内容，只在锚点/召回/词典/媒体等真实内容旁出现。
- `outboundGuardSurface` 以 `ctx.tools.guard` 为可靠同步主面并并行挂 `tools/pre-execute`，同一 execution 只判定一次；真实宿主回归 9/9、协同探针 5/5、rc.3 烟测 10/10。
- 统一 `referBackEnabled === true` 口径；协同服务 `internal` 复用 `isInternalSessionBinding()` 覆盖旧 owner 链接与内部会话命名前缀。
- 版本收口为 `1.6.0`（`package.json` / lock / README / CHANGELOG 一致），保留 1.5.4 旧数据真实基线兼容检查（13/13）。

### 整理器继承工具冲突自动回退验证

- 新增 `tests/consolidation-fork.test.mjs` 两条专项回归：fork 子会话保留被 guard 的 `ops_bash` / `cua_run_code` 等额外工具并返回 `turn ended blocked` 时，同一窗口自动改用隔离 worker 成功，随后窗口直接走 worker，不再重复坏 fork；旧版本已连续失败两次并冻结为 `snapshot-failed-too-many` 的快照，也能在下一次调用自动回退 worker 并推进游标。
- 相关整理/worker 测试 **187/187** 通过；本地验收 **60/60**；全量测试记录见 `logs/auto-worker-fallback-full-test.log`。自动回退不修改用户的 `consolidationRunner` 设置，活动日志新增 informational 回退记录，结果带 `runnerFallback` 元数据。
