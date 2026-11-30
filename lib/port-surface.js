// 移植适配器的稳定入口（`package.json` exports: "./port"）。
//
// 为什么单独一个文件：MCP server / 脚本 / 其它宿主只需要「工具规格 + 记忆读写 +
// 库路由」，不该为了这三样去读 tools.js 里三十段内联闭包，也不该依赖
// lib/index.js——那是宿主插件入口，注册的是 ctx 服务、注入钩子和 RPC。
//
// 无会话调用方（MCP server、CLI）：
//   const specs = collectToolSpecs()                 // 30 个 { name, description, parameters, execute }
//   await privateRecall({ libraryId, query, topK })  // 显式库，不需要会话
//   await privateRemember({ libraryId, content, title })
//   listLibraries() / privateList({ libraryId })
// Raw index loaders and destructive lifecycle functions are intentionally not
// exported: indexes bypass identity filtering; deletion requires the RPC safety
// confirmation and a fresh backup.
//
// 有会话调用方照旧传 exec（{ agent: { session: { header: { id, cwd } } } }），沿用
// 宿主会话身份与读取资格；返回值仍使用 port 的受限投影。
//
// 两条必须知道的边界（都是刻意的）：
//   1. 无会话的 privateRecall 只读显式指定的那个库：跨库聚合、情绪、场景时间全部
//      退回中性值（见 lib/memory.js 里 scope 的注释）。要跨库请自己按库循环。
//   2. 没有会话就没有 memoryContext，所以带 channelId/characterId 等边界的记忆对
//      无会话调用方不可见（context.js 的 contextVisible）。这是安全默认，不是 bug。
//
// 本文件的包装层固定受限读取与返回投影；内部 RPC 管理列表保持原有语义。
// toInputSchema 是纯函数，把宿主 schema 方言翻译成 MCP / JSON Schema。

export { collectToolSpecs } from './tools.js'

/**
 * 把宿主值 schema 方言的「属性映射」转成标准 JSON Schema 的 object 节点。
 *
 * 两者只差一处：宿主把必填写成属性上的 `required: true`，JSON Schema 要求父级
 * `required: [...]`。其余键（type/description/title/default/examples/enum/const/
 * properties/additionalProperties/items）语义一致，原样保留。
 *
 * @param {object} parameters `collectToolSpecs()` 里某个工具的 `parameters`
 * @returns {{type:'object', properties:object, required?:string[]}}
 */
export function toInputSchema(parameters) {
  const { properties, required } = convertProperties(parameters || {})
  return { type: 'object', properties, ...(required.length ? { required } : {}) }
}

function convertProperties(map) {
  const properties = {}
  const required = []
  for (const [key, spec] of Object.entries(map || {})) {
    if (!spec || typeof spec !== 'object') { properties[key] = spec; continue }
    const { required: isRequired, ...rest } = spec
    properties[key] = convertNode(rest)
    if (isRequired === true) required.push(key)
  }
  return { properties, required }
}

function convertNode(node) {
  if (Array.isArray(node)) return node.map(convertNode)
  if (!node || typeof node !== 'object') return node
  const out = {}
  for (const [key, value] of Object.entries(node)) {
    // 嵌套属性映射同样把 required 提到该层 object 上。
    if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
      const nested = convertProperties(value)
      out.properties = nested.properties
      if (nested.required.length) out.required = nested.required
      continue
    }
    out[key] = convertNode(value)
  }
  return out
}

import * as memory from './memory.js'
import { loadPrivateIndex } from './state.js'

export {
  importMemories, domainOf, decayStrength, appliesToDomain,
  visibleToSession, isMemoryEligible,
} from './memory.js'

// Port reads are always restricted, even when the caller supplies admin-like
// options. Internal RPC management calls keep their existing list semantics.
export async function privateList(args = {}) {
  return portReadResult(await memory.privateList({ ...args, restricted: true, preferIndex: true }))
}

export async function globalList(args = {}) {
  return portReadResult(await memory.globalList({ ...args, restricted: true, preferIndex: true }))
}

export async function privateRecall(args = {}) {
  return portReadResult(await memory.privateRecall(args))
}

export async function globalRecall(args = {}) {
  return portReadResult(await memory.globalRecall(args))
}

function portReadResult(result) {
  // Port exposes visible memory data, not engine dumps, candidate traces or raw
  // graph records (which can contain ids of inaccessible conflict versions).
  const files = (result.files || []).map(file => {
    const related = (file.related || []).filter(item => item.available !== false && !item.missing)
    const disclosed = new Set(related.map(item => item.id))
    const clean = { ...file, related }
    for (const key of ['groupKey', 'groupRevision', 'conflictPair', 'conflictComplete', 'ref']) delete clean[key]
    if (!file.entry) return clean
    const entry = { ...file.entry }
    // These are internal undo/review/runtime records, not user memory fields.
    for (const key of ['absorbSnapshot', 'pendingAbsorb', 'vector', 'reviewReason', 'maintenance', 'maintenanceReview', 'maintenanceSnapshot', 'audit', 'auditTrail']) delete entry[key]
    if (entry.links) entry.links = entry.links.filter(link => disclosed.has(link.to))
    if (Array.isArray(entry.absorbedFrom)) entry.absorbedFrom = entry.absorbedFrom.filter(id => disclosed.has(id))
    for (const key of ['conflictingWith', 'conflicts_with', 'supersedes', 'supersededBy', 'absorbedBy', 'absorbedInto', 'representativeId']) {
      if (entry[key] && !disclosed.has(entry[key])) delete entry[key]
    }
    return { ...clean, entry, related }
  })
  const output = { files, raw: null }
  for (const key of ['libraryId', 'domain', 'source', 'warning', 'total', 'offset', 'recallRoute']) {
    if (result[key] !== undefined) output[key] = result[key]
  }
  return output
}

function portWriteResult(result, exec) {
  if (!result?.entry) return result
  const readable = memory.visibleToSession(result.entry, memory.sessionIdOf(exec))
  return {
    id: result.id,
    entry: readable ? portReadResult({ files: [{ entry: result.entry }] }).files[0].entry : null,
  }
}

export async function privateRemember(args = {}) {
  return portWriteResult(await memory.privateRemember(args), args.exec)
}

function readableTarget(args) {
  const scope = memory.resolveLibrary(args)
  const index = loadPrivateIndex(scope.libraryId)
  // Resolve prefixes against visible entries only, so an ambiguity error cannot
  // enumerate hidden ids. Exact-id checks avoid scanning the library.
  const sessionId = memory.sessionIdOf(args.exec)
  const allowed = entry => entry && memory.isMemoryEligible(entry)
    && memory.visibleToSession(entry, sessionId)
  const clean = String(args.id || '').trim().replace(/\.md$/, '')
  const exact = index.entries?.[clean]
  const visible = exact
    ? (allowed(exact) ? { [clean]: exact } : {})
    : Object.fromEntries(Object.entries(index.entries || {}).filter(([id, entry]) => id.startsWith(clean) && allowed(entry)))
  const id = memory.resolveEntryId({ entries: visible }, args.id)
  return { ...args, libraryId: scope.libraryId, id }
}

export async function privateUpdate(args = {}) {
  return portWriteResult(await memory.privateUpdate(readableTarget(args)), args.exec)
}

export function privateArchive(args = {}) {
  return portWriteResult(memory.privateArchive(readableTarget(args)), args.exec)
}

export {
  listLibraries, listLibrariesAll, getLibrary, createLibrary, ensureLibraryForCwd,
  getSessionBinding, ensureSession, effectiveScope,
} from './state.js'
