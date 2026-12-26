# 绑定生命周期 — dsh-memu-memory

本文说明会话绑定哪些状态会落盘、何时可回收，以及删除会话与删除库的边界。

## 12.1 持久状态与进程状态

会话记忆属于**持久绑定**：`state.json` 的 `sessions[sessionId]` 保存 `scopeKey`、`libraryId`、
使用范围开关、`memoryContext`、待注入队列、注入/接纳记账、整理游标与失败状态等。它跨重启、fork
和插件重载保留，只有显式状态写入才会改变；`sessionId` 是身份，标题、agent 实例和时间都不是。

以下信息只在当前进程内：`lib/preset-scope.js` 挂在宿主 context 上的监听器、入站/媒体任务、
私有整理 in-flight、curator 作业与各类有界读取缓存。它们不写回 `state.json`，也不会被磁盘诊断
计成 binding；替换宿主 context 只影响这些运行时对象。

## 12.2 生命周期

- **首次绑定**：会话第一次进入记忆流程时由 `ensureSession` 创建。同一 `sessionId` 重连复用原绑定，
  不重复建库；文件夹策略是上限，对话自身开关是选择，生效值取两者的交集。
- **等待建库**：`useLibrary: true` 且 `libraryId: null` 可以是正常状态；注入路径可按需延迟建库。
- **context 或预设变化**：旧监听器随 context 释放，下一次 attach 重新挂载；已有 binding、作用域、
  库指针与待注入队列不变。
- **同名不同会话**：标题只是展示标签，永远不能用于合并、复制或删除绑定。
- **宿主暂时不可读**：`agents` 缺失、返回空或查询失败只能说明运行时不可观察，不能推出会话已删除；
  绑定、库与队列必须保留。
- **会话被宿主删除**：整理扫描确认会话不存在时，在绑定上写 `sessionGone` 并清空失败/重试字段，
  但保留原库、作用域与待注入队列供恢复；同一 `sessionId` 再次进入记忆流程时清掉删除标记并复用绑定。
- **显式解绑/删除会话**：`unbindSession` 删除的是会话绑定，不删除记忆库、正文或词典。
- **库指针异常**：`libraryId` 指向不存在的库或归档库只作为诊断事实，不在读取路径自动改写指针；
  归档库仍与绑定同寿命，删除或恢复由管理面显式操作。

## 12.3 自动回收边界

没有后台默认删除 bound session 的路径。周期 `runRetentionPass` 只有在用户显式开启
`retentionSessionBindingsEnabled` 且 `retentionDryRun !== true` 时，才按
`retentionSessionBindingDays` 清理长期无活动的绑定；候选还受三项守卫：

1. 宿主 `agents.get(sessionId)` 必须可读且该会话不在场；查询失败按“未知/仍忙”处理。
2. `lastTurnAt` 必须是有效时间并严格早于保留截止线；无时间或刚有新活动的绑定保留。
3. 该会话的整理租约不得处于活跃期；应用阶段在状态写锁内重读绑定与状态并再次检查，失败或变化就跳过。

清理后同时移除对应进程内记账；缺失/损坏的 `state.json` 不得解释成空绑定表。回收的是绑定指针，
不是记忆库、词典或备份。状态损坏、锁内变化和宿主不可用的原因必须在结果/告警中保留。

## 12.4 与其它生命周期的关系

- 文件夹策略只作为上限读取，关闭不自动删除已有 binding；重新打开可按既有规则回填缺失库指针。
- 整理 fork/worker 的内部绑定不属于用户会话；它们不参与普通自动整理和用户活跃度统计，退役后由
  对应服务清理。
- 备份/恢复会整体恢复 `state.json`，因此也恢复绑定、游标与待注入队列；恢复前先停止并发写入。
- 删除记忆条目、归档库或删库不会顺带删除会话绑定；需要解除绑定请用显式操作。

验证入口：`tests/retention.test.mjs`、`tests/state.test.mjs`、`tests/inbound.test.mjs` 与
`tests/storage-policy-session-store.test.mjs`。
