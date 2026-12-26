# 移植到 MCP / 其它宿主

给**想把这个插件搬到 MCP server、CLI 或别的 agent 宿主的人**看的。目标只有一个：让适配器复用这里的记忆实现，而不是 fork 一份再各改各的。

结论先放前面：**工具面和存储层已经可以复用，注入层和界面层不可能复用**——这不是工程量问题，是协议边界。

---

## 1. MCP 能接手什么，接不了什么

| 插件里的东西 | MCP 能否接手 | 说明 |
|---|---|---|
| 记忆读写、召回、库管理 | ✅ 能 | 走 `dsh-memu-memory/port`，见 §2 |
| 工具声明的 name / description / inputSchema | ✅ 能 | `collectToolSpecs()` 直接给，`toInputSchema()` 转格式 |
| 内置存储与索引（`node:sqlite` + FTS5） | ✅ 能 | 数据目录自持；远程 embedding 才需要 HTTP 端点与凭据，不依赖宿主 |
| **逐轮自动注入** | ❌ 不能 | MCP 只有 tools/resources/prompts；`agent/pre-step` 那种「每轮往上下文插一条消息」没有对应通道 |
| **会话身份** | ❌ 不能自动继承 | 请求可携带元数据，但协议没有提供可信的 DSH sessionId、cwd 或角色授权；不能把模型填写的身份当成宿主身份 |
| **宿主模型路由** | ❌ 不能 | MCP server 是外部进程，拿不到宿主的 `llm` 服务；得自己配 key |
| **WebUI / 设置页** | ❌ 不能 | 那是宿主 RPC + slot + React 组件 |

所以现实的做法是**双形态**：MCP server 提供工具，宿主插件保留注入与界面。两边共用 `port` 入口和同一份数据目录。

---

## 2. 现成入口：`dsh-memu-memory/port`

**独立 Node.js / MCP 进程只需要记忆操作时，使用 `dsh-memu-memory/port-memory`。**
它与 `port` 共用同一套受限读写实现，但不会加载宿主工具声明，因而不要求安装
`@deepseek-ai/dsh-tools`。`port` 继续保留原有工具规格与 schema 转换，兼容已有调用方。
独立适配器不能直接执行宿主的 `spec.execute`；工具参数须显式传给记忆函数。
写入去重结果保留 `deduped` / `pending` 标记与新草稿 id；已有目标可见时才提供 `existingId`，隐藏重复不提供目标 id。适配器须将待复核草稿与活动写入区分开。

```js
const {
  collectToolSpecs, toInputSchema,          // 工具声明
  privateRecall, privateList, privateRemember, privateUpdate, privateArchive,
  globalRecall, globalList,                 // 受限的记忆读写
  listLibraries, getLibrary,                // 库元数据
} = await import('dsh-memu-memory/port')
```

`lib/port-surface.js` 提供受限读取包装、写入目标检查和 schema 转换。**适配器只依赖它，不要 import `lib/index.js`**——那是宿主插件入口，注册的是 ctx 服务、注入钩子和 RPC。原始索引加载器、永久删除、删除预览、删除恢复与全局状态写入不在 port 导出面；这些能力留在需确认和备份的宿主管理入口。

### 工具声明怎么拿

```js
const specs = collectToolSpecs()   // 私有读写、词典、全局读取与状态工具声明
// specs[i] = { name, description, parameters, execute, output, timeoutMs, ... }

const tools = specs.map((spec) => ({
  name: spec.name,
  description: spec.description,
  inputSchema: toInputSchema(spec.parameters),
}))
```

`parameters` 是**宿主的值 schema 方言**，和标准 JSON Schema 只差一处：必填写成属性上的 `required: true`，而 JSON Schema 要父级 `required: [...]`。`toInputSchema()` 就是干这个的，别再自己写一遍。

`collectToolSpecs()` 内部用一个只收集不注册的假 ctx 跑一遍 `registerTools`，跑完还原注册报告，所以**调用它不会影响 `memu_status` 的注册清单**。

---

## 3. 最小的适配器骨架

```js
import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { z } from 'zod'
import { privateRecall, privateRemember } from 'dsh-memu-memory/port-memory'

const LIBRARY = process.env.MEMU_LIBRARY_ID   // 适配器自己的作用域来源

if (!LIBRARY) throw new Error('MEMU_LIBRARY_ID must name an existing library')

serveStdio(() => {
  const server = new McpServer({ name: 'memu', version: '1.0.0' })
  server.registerTool('memu_private_recall', {
    description: 'Search one explicitly configured memory library.',
    inputSchema: z.strictObject({ query: z.string().trim().min(1), topK: z.number().int().min(1).max(20).optional() }),
  }, args => result(() => privateRecall({ ...args, libraryId: LIBRARY })))
  server.registerTool('memu_private_remember', {
    description: 'Store one evidenced fact in the configured library.',
    inputSchema: z.strictObject({ content: z.string().trim().min(1), title: z.string().optional() }),
  }, args => result(() => privateRemember({ ...args, libraryId: LIBRARY })))
  return server
})

async function result(action) {
  try {
    return { content: [{ type: 'text', text: JSON.stringify(await action()) }] }
  } catch {
    return { isError: true, content: [{ type: 'text', text: 'Memory operation failed; check server diagnostics.' }] }
  }
}
```

此骨架仅演示已经接通的两项工具，未提供产品级分页、脱敏与诊断。SDK v2 的高层 `registerTool` 使用 Zod 等受支持的 schema；`toInputSchema()` 得到的原始 JSON Schema 供低层协议工具声明使用，不能直接当作高层注册的 Zod schema。

**先说清楚**：这些工具中，目前只有读写/库管理这批能直接无会话调用；`memu_status`、词典工具、`link_suggest` 这些要么依赖会话诊断，要么需要补充作用域参数。移植时按需逐个接，别指望一次全通。

---

## 4. 无会话调用的边界

**① 无会话的 `privateRecall` 只读显式指定的那一个库。**
跨库聚合、情绪衰减、场景时间全部退回中性值。要跨库请自己按库循环——别指望它替你扫全部库。

**② 无会话读取统一受限。**
`privateRecall`、`privateList`、`globalRecall`、`globalList` 都拒绝 `secret`，并通过 `contextVisible` 拒绝有 `channelId` / `characterId` / `worldId` / `branchId` / `knownBy` 边界的条目；归档与待复核等不具备读取资格的条目也不返回。port 包装层强制受限列表，传 `restricted: false`、`admin: true` 或更改列表后端均不能放宽。已有宿主会话仍按其身份读取，显式私有召回保留原有 secret 规则。

port 返回的是可见记忆文件与已通过权限检查的关联端点；不返回原始引擎文本、完整候选诊断、冲突组内部引用、不可见关系占位或原始图记录。新增/更新带作用域的条目不授予读取身份：结果条目若不可见，`entry` 为 `null`。更新和归档的目标必须已可见；歧义前缀也只枚举可见 id。内部 WebUI/RPC 的管理列表不经 port，仍可管理 secret、归档、待复核和带 context 的条目。

**③ `spec.execute(args, {})` 不会抛错，而是返回一段错误文本。**
因为 `toolBase` 统一做了 fail-open 包装，无会话错误可能返回 `"dsh-memu-memory error: no bound session"`。适配器**不要**把 `spec.execute` 直接当 MCP handler，否则每个调用都会"成功"返回一句错误。handler 请走 §3 那种显式库函数。

**④ 无会话不做会话级授权，但库级约束仍然生效。**
`libraryId` 必须真实存在（否则 `unknown library`），且该库所属文件夹在设置里被关掉时会拒绝读写（`private memory is disabled for this folder`）。换句话说：`libraryId` 只定位那一个库，不授予额外的读取或管理权限；调用方没有会话也不能绕开用户关掉的开关。这是刻意的——适配器不该替用户重新打开他关掉的记忆。

---

## 5. MCP 配置的两个坑

**环境变量会被清洗。** DSH 的 MCP stdio 客户端 spawn 子进程时，会删掉所有匹配 `/KEY|PASSWORD|SECRET|TOKEN/i` 的环境变量名——`MEMU_API_KEY` 正好中招。所以必须显式传：

```yaml
- id: mcp-memu
  name: '@deepseek-ai/dsh-mcp-client'
  config:
    serverName: memu
    transport: stdio
    command: node
    args: ['D:/path/to/memu-mcp/server.js']
    expandTemplates: true
    env:
      MEMU_API_KEY: '${credential:MEMU_API_KEY}'
```

不这么做，远程 embedding 或自定义远程模型调用会缺少凭据并降级；内置 `node:sqlite`/词法与本地
ONNX 路径不需要这个 key。是否缺少凭据应看对应诊断，不要笼统归因于“引擎未就绪”。

**工具名会带前缀。** 在 DSH 里它们显示为 `mcp__memu__memu_private_recall`。前缀是 `mcp__<serverName>__`，建议 `serverName: memu`。

---

## 6. 别做的事

- **复用公开 port 入口。** MCP 适配不需要改写宿主 `ctx`、客户端界面或注入链路。
- **别给工具加 `sessionId` 参数。** 那是把宿主概念漏进协议，而且模型根本不知道自己的 sessionId。
- **别试图用 MCP 复刻注入。** `agent/pre-step` 往上下文插消息这件事，MCP 协议里没有对应物；写 `AGENTS.md` 也不行——DSH 的 `agent-instructions` 不监视外部编辑，只在成功的 `read`/`write`/`edit` 或恢复会话时才重新对账。

---

## 7. 相关代码位置

| 想改什么 | 去哪 |
|---|---|
| 工具定义与 handler | `lib/tools.js`（`registerTools` / `collectToolSpecs`）+ `lib/application/tools/operations.js` |
| 召回、读写、库解析 | `lib/memory.js`（`privateRecall` 的 `scope` 分支是给无会话调用方的） |
| 移植入口 | `lib/port-surface.js` |
| 内置引擎、存储与凭据 | `lib/builtin-engine.js`、`lib/sqlite-store.js`、`lib/memu.js`、`lib/memu-config.js` |
| 宿主集成点全貌 | `lib/index.js`（服务注册）、`lib/inject.js`（注入）、`lib/rpc.js` 与 `lib/application/routes/`（WebUI/RPC） |
