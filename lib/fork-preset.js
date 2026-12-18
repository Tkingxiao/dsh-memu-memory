// 整理 fork 的「只带父人格」临时预设。
//
// 为什么需要这一层：整理 fork 原先直接挂父会话的预设，于是父预设里的 bash / 文件 /
// 搜索 / jobs / cua 等插件行在 fork 自己的组合里注册出工具。`tools.restrict()` 只裁剪
// **继承**工具，作用域自身的注册与 inclusion 一律保留；`tools.guard()` 只能在执行层
// 拒绝，改不了模型请求里的工具表。模型继承父转录里的工具调用示例照着做，回合就被宿主
// 标成 blocked（`fork turn ended blocked`）。改走隔离 worker 的自动回退只是止血。
//
// 这里把父预设里「确定不注册模型工具」的人格行抽出来，临时注册成一个派生预设：
// 子组合只剩人格 + 本插件挂进子 scope 的记忆工具。`agentPresets.register()` 是宿主
// 公开 API；读取父预设的原始 plugins 只能靠运行时私有表 `definitions`，因此每一步都做
// 特性探测，任何一环不成立都返回 `{ ok: false, reason }`，由调用方退回原 fork/worker
// 路径——派生失败绝不能让整理变成中断（硬规则 10）。
import { createHash } from 'node:crypto'
import { warn } from './paths.js'

/** 唯一被识别的人格插件行。自定义人格插件没有白名单保证，一律视为不可派生。 */
export const PERSONA_PLUGIN = '@deepseek-ai/dsh-persona'
/** 派生预设的 id 前缀：会话日志里一眼能看出这是内部临时组合，不是用户的预设。 */
export const DERIVED_PRESET_PREFIX = 'memu-fork-'
const DERIVED_NAME = 'MemU 整理（内部）'
const DERIVED_DESCRIPTION = 'temporary persona-only preset for consolidation fork'
const DERIVED_ORDER = 9999

let derivedSequence = 0
// 拿不到注销函数就等于往用户预设列表里留了一条永久脏数据；记一次，之后不再尝试。
let registryWithoutDisposer = false

/**
 * 深拷贝插件行的配置：普通对象与数组逐层复制，函数 / JsExpr 之类的不透明值按引用
 * 原样带过去（`!!js` 表达式要交给宿主在子组合里按同样的规则求值，不能在这里展开）。
 */
function cloneEntry(value) {
  if (Array.isArray(value)) return value.map(item => cloneEntry(item))
  if (!value || typeof value !== 'object') return value
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return value
  const copy = {}
  for (const [key, item] of Object.entries(value)) copy[key] = cloneEntry(item)
  return copy
}

/**
 * 从父预设的插件行里递归挑出人格行，输出新数组，绝不改入参。
 *
 * - 分组行（`group: true`）只作为容器：组里的其它行全部丢掉，人格行提到顶层
 *   （分组本身只影响 isolate 域，人格不需要）。
 * - 字面量 `disabled: true` 的人格行在父组合里也没生效，直接不要；`!!js` 求值结果
 *   这里看不到，原样保留交给宿主在子组合里同样求值。
 * - `complete` 固定置 false：父人格若声明了 `complete: true`，它会把整段 system
 *   prompt 压成一句人格；派生组合里没有别的段，而宿主其它来源还可能有 complete 段
 *   （多于一段装配直接失败）。保留 prefix/suffix 文本、不接管整段提示词。
 */
export function extractPersonaRows(plugins, out = []) {
  for (const row of Array.isArray(plugins) ? plugins : []) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue
    if (row.group === true) {
      extractPersonaRows(row.config, out)
      continue
    }
    if (row.name !== PERSONA_PLUGIN || row.disabled === true) continue
    const config = row.config && typeof row.config === 'object' && !Array.isArray(row.config)
      ? cloneEntry(row.config)
      : {}
    config.complete = false
    const next = { name: PERSONA_PLUGIN, config }
    if (typeof row.id === 'string' && row.id) next.id = row.id
    if (row.disabled !== undefined) next.disabled = cloneEntry(row.disabled)
    out.push(next)
  }
  return out
}

/** 派生预设定义；没有可识别的人格行时返回 null（不注册空预设假装已修好）。 */
export function deriveForkPresetDefinition(parentId, plugins) {
  const personaRows = extractPersonaRows(plugins)
  if (personaRows.length === 0) return null
  return {
    id: derivedPresetId(parentId, personaRows),
    name: DERIVED_NAME,
    description: DERIVED_DESCRIPTION,
    order: DERIVED_ORDER,
    plugins: personaRows,
    personaRowCount: personaRows.length,
  }
}

function derivedPresetId(parentId, personaRows) {
  let digest
  try {
    digest = createHash('sha256').update(JSON.stringify([parentId, personaRows])).digest('hex').slice(0, 12)
  } catch {
    digest = createHash('sha256').update(String(parentId) + ':' + derivedSequence).digest('hex').slice(0, 12)
  }
  // 同一父预设的并发整理不能用同一个 id（宿主 register 对重复 id 直接抛错），
  // 所以带上进程内序号；`parentId` 仍留在前缀语义里给人看。
  derivedSequence += 1
  return `${DERIVED_PRESET_PREFIX}${digest}-${derivedSequence.toString(36)}`
}

function registryOf(ctx) {
  try { return ctx?.get?.('agentPresets') || null } catch { return null }
}

/** 宿主运行时私有表：不是稳定性承诺，只作特性探测；缺失就整条路不启用。 */
function definitionsOf(registry) {
  const definitions = registry?.definitions
  return definitions && typeof definitions.get === 'function' ? definitions : null
}

function pluginsOf(record) {
  const plugins = record?.config?.plugins ?? record?.plugins
  return Array.isArray(plugins) ? plugins : null
}

function unavailable(reason) {
  return { ok: false, reason }
}

/**
 * 注册一份只含父人格的临时预设，返回可注销的 lease。
 *
 * 失败一律返回 `{ ok: false, reason }`（不抛错）：调用方据此退回父预设 fork 或
 * 隔离 worker。诊断只记原因码与行数，不记人格正文。
 */
export async function prepareConsolidationForkPreset(ctx, { sessionId = null, parentPresetId = null } = {}) {
  if (registryWithoutDisposer) return unavailable('host-register-without-disposer')
  if (typeof parentPresetId !== 'string' || parentPresetId === '') return unavailable('no-parent-preset')
  const registry = registryOf(ctx)
  if (!registry || typeof registry.register !== 'function') return unavailable('no-preset-registry')
  const definitions = definitionsOf(registry)
  if (!definitions) return unavailable('no-preset-definitions')
  let record = null
  try { record = definitions.get(parentPresetId) || null } catch { record = null }
  const plugins = pluginsOf(record)
  if (!plugins) return unavailable('no-parent-plugins')
  const definition = deriveForkPresetDefinition(parentPresetId, plugins)
  if (!definition) return unavailable('no-persona-row')
  let unregister = null
  try {
    unregister = await registry.register({
      id: definition.id,
      name: definition.name,
      description: definition.description,
      order: definition.order,
      plugins: definition.plugins,
    })
  } catch (error) {
    try { warn(`consolidation fork preset was not registered; this run keeps the parent preset: ${error?.message || error}`) } catch {}
    return { ok: false, reason: 'register-failed', error: String(error?.message || error) }
  }
  if (typeof unregister !== 'function') {
    registryWithoutDisposer = true
    try { warn('consolidation fork preset cannot be unregistered on this host; the derived preset stays unused') } catch {}
    return { ok: false, reason: 'no-unregister' }
  }
  return {
    ok: true,
    id: definition.id,
    parentPresetId,
    personaRowCount: definition.personaRowCount,
    sessionId,
    unregister,
    disposed: false,
  }
}

/** 幂等注销：拿不到 lease、已注销过、或宿主抛错都只降级成一次 warn，不影响整理结果。 */
export async function disposeConsolidationForkPreset(lease) {
  if (!lease || lease.disposed === true) return false
  lease.disposed = true
  const unregister = lease.unregister
  lease.unregister = null
  if (typeof unregister !== 'function') return false
  try {
    await unregister()
    return true
  } catch (error) {
    try { warn(`consolidation fork preset could not be released: ${error?.message || error}`) } catch {}
    return false
  }
}

/** fork 的 presetSelection：派生成功时 header / mount / 子会话日志三处都必须是这个 id。 */
export function derivedPresetSelection(lease) {
  if (lease?.ok !== true) return null
  return { found: true, presetId: lease.id, source: 'derived', parentPresetId: lease.parentPresetId }
}

export default {
  PERSONA_PLUGIN, DERIVED_PRESET_PREFIX, extractPersonaRows, deriveForkPresetDefinition,
  prepareConsolidationForkPreset, disposeConsolidationForkPreset, derivedPresetSelection,
}
