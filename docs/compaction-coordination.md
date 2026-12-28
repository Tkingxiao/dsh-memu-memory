# `dsh-memu-memory` 与外部压缩插件的协同契约

本文档定义 `dsh-memu-memory` 向同一进程内旁路压缩插件提供的 Cordis 服务。它用于局部历史折叠与 MemU 整理、注入去重之间的协同，不替代宿主原生 `compaction/end`，也不授予压缩插件读取或写入记忆库的权限。

当前协议：

```ts
service: 'memuCoordination'
protocol: 'dsh.memu-coordination'
version: 1
```

压缩插件应通过 Cordis 依赖注入发现服务：

```js
ctx.inject(['memuCoordination'], scope => {
  const memu = scope.get('memuCoordination')
  if (memu.protocol !== 'dsh.memu-coordination' || memu.version !== 1) return
  // 使用 memu
})
```

调用方不需要 `registerConsumer`，也不拥有会话归属权。未安装 `dsh-memu-memory`、服务不可用或协议版本不匹配时，压缩插件应保持原有功能并静默降级。

## 1. 查询会话同步状态

```ts
getSessionSyncState(sessionId: string): {
  bound: boolean
  /** 当前绑定属于 MemU 的 consolidation fork / worker / 内部投影会话。 */
  internal: boolean
  /** 有效私有或全局记忆开关至少一个开启。旧版 v1 可能缺少此字段。 */
  memoryActive: boolean
  /** 普通会话当前具备私有整理所需的库和作用域。旧版 v1 可能缺少此字段。 */
  consolidationEligible: boolean
  libraryId: string | null
  checkedThroughSeq: number | null
  pendingThroughSeq: number | null
  checkedAt: string | null
  consolidating: {
    active: boolean
    kind: 'consolidate' | 'entity-review' | string | null
    leaseUntil: number | null
  }
  externalFold: {
    active: boolean
    leaseUntil: number | null
    throughSeq: number | null
  }
} | null
```

该方法纯只读。未绑定会话返回 `bound: false`，两个新字段均为 `false`，不会创建 binding 或记忆库；非法 `sessionId` 返回 `null`。

字段语义：

- `bound` 只表示存在会话绑定。默认关闭记忆的新会话也可能有绑定，甚至保留已有的 `libraryId`。
- `memoryActive` 反映 `effectiveScope(binding).enabled`，已考虑会话开关、文件夹限制和托管授权。它不代表自动注入正在运行，也不用于决定是否等待整理。
- `consolidationEligible` 仅在非内部绑定有 `libraryId` 且有效私有开关开启时为 `true`。它描述私有整理的作用域条件，不保证已排队、自动调度开启或一定能完成。`sleepConsolidation` 关闭时仍可手动整理。每次计划折叠时重新查询，不要按会话永久缓存。
- `checkedThroughSeq` 是账本中已经完成并核验通过的最大整理边界。旧会话没有账本检查结果时，才回退兼容字段 `lastSleepSeq`。调用方不要将两者取较大值，否则损坏或超前的兼容字段会被误当成已整理内容。
- `pendingThroughSeq` 是已登记待整理的最大边界，不代表整理已经成功。
- `internal` 标识内部绑定，包括整理 fork、持有 `memoryOwnerSessionId` 的旧 worker，以及 `memu-consolidate-*`、`memu-maintenance-*` 绑定。先排除这些会话；未绑定或旧版服务下仍需保留调用方的内部会话过滤。
- `consolidating.active` 同时考虑进程内已占用、但尚未写出持久租约的任务，以及账本中尚未过期的任务租约。它覆盖 `consolidate` 与 `entity-review`。
- `leaseUntil` 是 Unix 毫秒时间戳。租约会由 MemU 续期，压缩插件不要用固定墙钟超时替代该字段。
- `externalFold` 报告另一个压缩调用是否已经持有许可。摘要生成成本较高时，调用方可以在生成摘要前先检查该字段，避免等到 `beginExternalCompaction` 才发现要退让。返回值不包含持有者 token。

### 非紧急自动折叠如何判断

先排除内部会话和调用方无权处理的会话。未绑定时没有 MemU 游标限制，也不能申请许可；已绑定时，若 `consolidating.active` 或 `externalFold.active` 为 `true`，本轮让路。其余已绑定普通会话按下表处理：

| 当前情况 | `memoryActive` | `consolidationEligible` | 游标限制 |
|---|---|---|---|
| 记忆全关，或文件夹禁用两种记忆 | `false` | `false` | 按压缩插件自身水位折叠 |
| 仅全局有效，或私有开关开启但尚无 `libraryId` | `true` | `false` | 同上，仍需许可和通知 |
| 私有记忆有效且已有库，尚无核验游标 | `true` | `true` | 暂缓本轮普通折叠 |
| 私有记忆有效且已有库，已核验到 `N` | `true` | `true` | 最多折叠到 `N`（含） |

只有明确的 `consolidationEligible === false` 才解除私有整理游标限制，即使存在旧游标也一样。字段缺失时保留旧版保守判断。`checkedThroughSeq`、`pendingThroughSeq` 同时为 `null` 也可能是首次整理前，不能据此放行。若受游标限制且 `checkedThroughSeq = N`（包括 `0`）：

- 当裁剪点表示“最后一个被折叠的 seq”时，最大值为 `N`。
- 当裁剪点表示“第一个被保留的 seq”时，可设为 `N + 1`。

紧急水位、手动压缩或溢出保护可以穿透游标限制，但仍应使用下面的外部折叠许可避免与整理同时修改历史。

**折叠不等于删除原文。** 当前普通会话的快照从宿主事件日志取安全前缀，fork 种子过滤非人类来源的 `user/message`。这不保证每条原话都会进入种子，也不是协议对未来执行器或冷归档可读性的承诺。许可只协调并发，不能据此删除或改写原始日志。

## 2. 外部折叠许可与提交流程

单次 `getSessionSyncState` 查询到空闲，并不能保证查询之后到替换完成之前没有整理启动。严格防撞车必须持有短期许可：

```text
getSessionSyncState(sessionId)
  ↓
beginExternalCompaction(sessionId, { throughSeq?, leaseMs? })
  ↓
执行宿主 surfaceOp: replace
  ├─ 成功：commitExternalCompaction(token, notification)
  └─ 失败：abortExternalCompaction(token)
```

方法：

```ts
beginExternalCompaction(
  sessionId: string,
  options?: {
    throughSeq?: number | null
    leaseMs?: number
  }
): {
  ok: true
  token: string
  leaseUntil: number
  checkedThroughSeq: number | null
} | {
  ok: false
  reasonCode: string
}

renewExternalCompaction(
  token: string,
  options?: { leaseMs?: number }
): { ok: boolean; leaseUntil?: number; reasonCode?: string }

commitExternalCompaction(
  token: string,
  notification: ExternalCompactionNotification
): {
  ok: boolean
  reasonCode?: string
  releasedMessageIds?: string[]
  releasedMemoryIds?: string[]
  leaseReleased?: boolean
}

abortExternalCompaction(token: string): {
  ok: boolean
  reasonCode?: string
}
```

默认许可为 5 分钟，允许范围为 5 秒到 30 分钟。摘要生成可能超过默认租期时，在过期前调用 `renewExternalCompaction`。

`beginExternalCompaction` 会在以下情况拒绝申请：

- `lease-held`：会话已有 MemU 整理任务。
- `external-fold-held`：已有另一个外部折叠许可。
- `unbound`：会话尚未绑定 MemU。
- `disposed`：服务正在卸载。
- `invalid-argument`：`throughSeq` 或 `leaseMs` 不符合取值范围。该类错误通过返回值报告，不抛出异常。

`throughSeq` 与 `leaseMs` 都必须是原生 JavaScript `number` 类型的非负安全整数，不接受字符串、布尔值或空串。`throughSeq` 省略或显式传 `null` 表示未声明边界，查询结果中的 `externalFold.throughSeq` 也为 `null`，不会因 `Number(null) === 0` 被改写成零。第二个参数传 `null` 等同于省略 options；传数组或其它非对象值返回 `invalid-argument`。

许可只应覆盖一次替换从开始到提交的窗口。不要在 `surfaceOp: replace` 成功之前提交通知；提前撤销去重会让仍留在上下文里的注入被重复召回。

如果宿主写入失败或压缩插件决定放弃替换，调用 `abortExternalCompaction`。若进程崩溃，许可会在 `leaseUntil` 到期后失效。

MemU 在每次取得外部折叠许可时推进持久版本号。整理任务在捕获快照前后核对版本，因此其他进程不会在折叠结束后提交折叠前取得的旧快照。压缩插件不需要读取或管理该版本号。

同一轮压缩可以只申请一个许可，连续完成多次 `surfaceOp: replace`，再在最后一次成功写入后提交一次。提交时传入所有已成功移除的消息 ID 并集，以及最终 surface 的 guide/anchor 状态。中途部分写入成功时，只提交成功部分；一次都没有写成就取消许可。许可没有限定替换次数，长操作应在租期结束前续期。

`commitExternalCompaction` 会先校验通知参数。参数不合法时返回 `{ ok: false, reasonCode: 'invalid-notification', error }`，并保持许可有效，调用方可以修正参数后重试，或直接取消。不要把“参数无效”当作宿主替换失败而再次修改 surface。

## 3. 局部折叠通知

通知形状：

```ts
interface ExternalCompactionNotification {
  /** 本次替换实际从派生 surface 中移除的消息 ID。 */
  foldedMessageIds: string[]

  /** 可选诊断信息，不用于识别应撤销哪些消息。 */
  foldedRange?: {
    startSeq: number
    endSeq: number
  }

  /** 替换后的真实 surface 是否仍包含最新 <memory-guide>。 */
  preservedGuide: boolean

  /** 替换后的真实 surface 是否仍包含 Memory Anchor。 */
  preservedAnchor: boolean
}
```

`foldedMessageIds` 必须是宿主消息对象的稳定 `message.id`，尤其包括被移除的 `plugin:dsh-memu-memory` 注入消息。不要传事件 `seq`、替换区间、墓碑消息 ID 或摘要消息 ID。仅凭 `foldedRange` 无法区分区间内的用户、助手、工具和 MemU 注入消息，因此它只作为诊断字段。

`preservedGuide` 与 `preservedAnchor` 必须根据替换完成后的实际上下文显式传入，不能省略：

- 对应最新节点仍保留时传 `true`，MemU 保持现有 guide/anchor 状态。
- 最新节点已被移除时传 `false`，MemU 才标记 guide 丢失或要求下一轮重投锚点。
- 历史重复节点被折叠，但最新节点仍保留时，应传 `true`。

提交成功后返回：

```ts
{
  releasedMessageIds: string[]
  releasedMemoryIds: string[]
}
```

MemU 按接纳记录精确撤销这些消息：

- 不递增 `injectionEpoch`，不触发 `replayIds` 或全量重投。
- 同一个记忆同时存在于被折叠消息和保留消息中时，仍由保留消息维持去重。
- 重复通知幂等；已撤销、未知或旧作用域的消息 ID 不产生改动。
- guide、anchor、媒体消费、提醒等由该消息持有的状态与记忆引用在同一次状态写入中处理。

单独暴露的 `notifyExternalCompaction(sessionId, notification)` 只适合没有并发整理风险的兼容路径。需要严格防撞车时，应把通知交给 `commitExternalCompaction`，让撤销与许可释放按顺序完成。

如果宿主替换已经成功，但 `commitExternalCompaction` 返回 `reservation-expired`，历史移除是事实，可以调用一次兼容入口 `notifyExternalCompaction(sessionId, notification)` 补做精确撤销。通知幂等，不会误改保留消息。单独调用兼容入口时，参数不合法会抛出 `TypeError`；正式许可流程中的 `commitExternalCompaction` 则返回 `invalid-notification`。

## 4. 推荐接入顺序

1. 压缩插件在启动时通过 `ctx.inject` 获取 `memuCoordination`。
2. 处理普通会话事件前，跳过 MemU 的 worker、fork、maintenance 等内部会话。
3. 调用 `getSessionSyncState`，区分未绑定和已绑定。以下步骤适用于已绑定会话；整理或其他折叠活跃时让路。
4. 非紧急自动折叠按 §1 判断是否等待游标；紧急或手动模式可穿透游标限制。
5. 修改 surface 前调用 `beginExternalCompaction`，拿到 token 后才执行 `surfaceOp: replace`。如果摘要生成耗时较长，写入前复核作用域和游标；持有自己的许可时 `externalFold.active` 为 `true` 属正常现象。计划不再适用时取消许可并重新规划。
6. 记录替换前派生 surface 中实际被移除的 MemU 消息 ID，以及替换后 guide/anchor 是否仍存在。
7. 替换成功后调用 `commitExternalCompaction`；失败则调用 `abortExternalCompaction`。
8. 压缩插件自身保持 fail-open。协同失败不应阻塞用户对话，也不能通过写 MemU 文件或伪造 `compaction/end` 补救。

## 5. 旧版本降级边界

已有 v1 服务但没有新增字段（如 `1.6.4`）时，用 `state.consolidationEligible === false` 做能力判断，不要用 `!state.consolidationEligible`。字段缺失是未知，不是关闭。对已绑定普通会话继续按已核验游标限制；没有有效游标时跳过本轮非紧急自动折叠，不阻塞对话。原有紧急保护及许可流程不变。

对于没有 `memuCoordination` 的旧版 `dsh-memu-memory`，压缩插件可以保留只读文件桥接作为降级，但需要遵守：

- 文件读取失败或 Schema 不匹配视为“状态未知”，不要推断为安全空闲。
- 只读桥接不能安全执行局部去重撤销；此时应跳过联动或保守处理，不要直接修改 `state.json`。
- 不要通过外部读取 `index/*.json` 自行实现标题摘要。可见性、域隔离、披露级别和上下文过滤应由 MemU 在权限边界内完成。
- 固定墙钟超时只能作为自身防死锁保护，不能替代 MemU 的持久租约和续期状态。
- 协议版本不匹配时继续使用旧行为，不要猜测字段语义。

协议 v1 不提供长期记忆标题摘要。判断已核验范围只看 `checkedThroughSeq`，`pendingThroughSeq` 不能作为已整理的证据，不需要读取记忆正文或标题。
