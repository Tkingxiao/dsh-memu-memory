// 当前会话工作集（Working Set）：把「眼前这几轮真实对话」原样摆回模型面前。
//
// 为什么需要它：记忆召回回答的是「以前发生过什么」，但模型还常常需要知道
// 「刚才这句是在接谁的话、我上一条说了什么、现在是对谁说的」。这些内容在
// 上下文压缩/重建之后会丢失，靠向量召回又找不准，所以这里用纯规则（零模型调用、
// 完全确定）从宿主消息里挑出最近几轮人类与助手文本，按固定格式渲染成一个
// 很小的 <memory-working> 块，交给注入层决定是否投递。
//
// 设计边界：
// - 纯函数：不读状态文件、不写盘、不看时钟；同一输入必得同一输出；不修改入参。
// - 只收「人类文本」与「助手文本」：插件注入（source.kind 以 plugin: 开头）、
//   运行时上下文/技能目录/时间上下文/纪律说明、system/tool 角色、tool_use /
//   tool_result 块一律不进；工具调用步只从最近一条人类文本与助手文本摘要锚定。
// - 成对保留：user → 紧邻的 assistant 回复视为一对；超预算时从最旧的一整对开始丢，
//   丢到只剩最新一对仍放不下时，先试着截短正文把这一对保下来（先截较早那条，
//   再截较新那条）；确实只能留一条时保留最新一条并截短正文，保证最新的话一定在。
// - 隐私优先：secret / never_say / only_if_asked（未明确 asked）/ hidden /
//   restricted / private / 上下文边界不符 / knownBy 不含当前角色的消息在进入候选
//   之前就被剔除；被剔除消息的正文与标题不会出现在返回值的任何字段里。
//
// 导出：
//   WORKING_SET_DEFAULT_TOKENS = 350
//   WORKING_SET_MAX_MESSAGES = 16
//   WORKING_SET_DEFAULT_MESSAGES = 8
//   workingSetEnabled(settings)
//   buildWorkingSet(input, options)
//
// buildWorkingSet 入参：
//   input: { messages, history?, binding?, settings?, query?, agentPreset?, now?,
//            isToolTurn?, targetContext?, scopeContext?, asked?, selfTriggered? }
//     messages/history 为宿主消息（按时间从旧到新排列）；history 用来补足窗口。
//   options: { tokens?, room?, maxMessages?, maxChars?, asked?, scopeContext?,
//              targetContext?, speakerId?, addressee?, isToolTurn?, selfTriggered?,
//              settings? }
//     tokens/room 取更小者作为预算；maxMessages 封顶 16；asked=true 时允许
//     only_if_asked 的消息进入；targetContext 是显式受话目标（定时/自触发任务）。
//
// 返回：
//   { text, ids, count, tokens, messages:[{ id, role, at?, text }], diagnostics }
//   - text: 可直接拼进提示的 <memory-working> 块；没有可放内容时为 ''。
//   - ids: 真正出现在 text 里的消息 id（按出现顺序，含回复引用带进来的补充消息）。
//   - count: 上述消息条数（等于 ids.length，也等于标题里的 N）。
//   - tokens: 对最终 text 用 budget.js 的 estTokens 估算的 token 数；非空时 <= 预算。
//   - messages: 内部元数据（已规整/截短的正文、角色、时间），同样不含被剔除消息。
//   - diagnostics: { addressee, addresseeSource, droppedByBudget, droppedPrivate,
//                    droppedByWindow, toolTurn, selfTriggered, clipped }
//     addressee 为当前受话人（speaker id）或 'unknown'；addresseeSource 为
//     'explicit' | 'message' | 'binding' | 'unknown'；droppedByBudget 因预算被丢掉的
//     条数（含引用补充消息）；droppedPrivate 因隐私过滤被剔除的条数；
//     droppedByWindow 未进入主窗口的条数；clipped 表示有入选消息正文被截短过。
//
// 渲染格式（固定、确定）：
//   <memory-working>
//   当前会话工作集（最近 N 条，仅作为眼前对话上下文）
//   - [user/alice 10:30] 正文
//   - [assistant→alice 10:31] 正文 ↪ 回复 [m1]
//   ↪ 回复 [m1] [assistant→alice 10:29] 被引用的正文
//   </memory-working>
//   没有 speaker 时写 [user 10:30] / [assistant 10:31]；引用目标不在输入里（或已被
//   隐私过滤）时只留 `↪ 回复 m9`，不编造正文。

import { contextVisible, effectiveEntryContext } from './context.js'
import { estTokens } from './budget.js'

export const WORKING_SET_DEFAULT_TOKENS = 350
export const WORKING_SET_MAX_MESSAGES = 16
export const WORKING_SET_DEFAULT_MESSAGES = 8

// 单条消息正文的字符上限（按 Unicode 码点计，超出加省略号）。
const MAX_ITEM_CHARS = 400
// 回复引用最多额外带入的「不重复」消息数。
const MAX_REPLY_EXTRAS = 2
// 单条消息最多标注的引用目标数。
const MAX_REFS_PER_ITEM = 2

// 宿主塞进 user 角色里的「非人类发言」来源（与 inject.js 的过滤口径保持一致）。
const HARNESS_USER_SOURCES = new Set([
  'runtime-context', 'skill-catalog', 'time-context', 'progress-rules',
  'agent-instructions', 'dsh-ops:step-tail', 'user-approval', 'system-prompt',
  'memory-guide', 'memory-context', 'memory-anchor',
])
// 这些来源即使带后缀（runtime-context:xxx / memory-anchor-nudge）也不算人类发言。
const HARNESS_SOURCE_PREFIXES = [
  'runtime-context', 'skill-catalog', 'time-context', 'agent-instructions',
  'progress-rules', 'memory-guide', 'memory-context', 'memory-anchor',
]
// 正文前缀同属宿主/插件的提示注入，不是人类说的话。
const HARNESS_NOTICE_PREFIXES = [
  '<system-reminder>', '[Plugin context from', '（过程纪律',
  '<memory-working', '<memory-guide', '<memory-recall', '<memory-anchor', '<memory-cue',
]
// 定时/自触发/心跳类预设或来源的名字特征。
const SELF_TRIGGER_RE = /(?:^|[-_:/\s])(?:scheduled?|scheduler|schedule|cron|timer|timed|heartbeat|self[-_ ]?trigger(?:ed)?|self[-_ ]?initiated|autonomous|idle|wakeup|wake[-_ ]?up|background[-_ ]?task)(?:$|[-_:/\s])|定时|自触发|自主触发|心跳/i

const asObject = value => (value && typeof value === 'object' && !Array.isArray(value) ? value : null)

function cleanString(value) {
  if (typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

function firstNonEmpty(...values) {
  for (const value of values) {
    const s = cleanString(value).trim()
    if (s) return s
  }
  return ''
}

// 标签里出现的 speaker / addressee 不能带换行或方括号，避免破坏 `- [..]` 行格式。
function sanitizeTag(value) {
  const s = cleanString(value).replace(/[\r\n\t]+/g, ' ').replace(/[\[\]]/g, '').trim()
  if (!s) return ''
  const chars = [...s]
  return chars.length > 48 ? `${chars.slice(0, 48).join('')}…` : s
}

// 从宿主消息里抽纯文本：字符串内容，或 [{type:'text', text}] 块；tool_use / tool_result
// 等非文本块一律忽略。
function rawMessageText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const parts = []
    for (const block of content) {
      if (typeof block === 'string') { parts.push(block); continue }
      if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    }
    return parts.join('\n')
  }
  if (typeof message?.text === 'string') return message.text
  return ''
}

// 规整成单行文本：统一换行、去掉控制字符、折叠空白。
function normalizeText(text) {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function matchesSelfTrigger(value) {
  const s = cleanString(value)
  return Boolean(s) && SELF_TRIGGER_RE.test(s)
}

// 只允许 user / assistant 两种角色进入工作集；system、tool 及未知角色直接排除。
function isConversationalRole(message) {
  return message?.role === 'user' || message?.role === 'assistant'
}

function isHarnessMessage(message) {
  const kind = cleanString(message?.source?.kind).trim().toLowerCase()
  if (!kind) return false
  if (kind === 'plugin' || kind.startsWith('plugin:') || kind.startsWith('plugin-')) return true
  if (kind.startsWith('tool') || kind.startsWith('system')) return true
  if (HARNESS_USER_SOURCES.has(kind)) return true
  for (const prefix of HARNESS_SOURCE_PREFIXES) {
    if (kind === prefix || kind.startsWith(`${prefix}:`) || kind.startsWith(`${prefix}-`) || kind.startsWith(`${prefix}_`)) return true
  }
  return false
}

function isNoticeText(text) {
  for (const prefix of HARNESS_NOTICE_PREFIXES) {
    if (text.startsWith(prefix)) return true
    if (prefix.startsWith('[') && text.toLowerCase().startsWith(prefix.toLowerCase())) return true
  }
  return false
}

// 隐私过滤：任何一条命中即整条剔除（fail-closed）。
// 元数据可以挂在消息顶层、message.metadata 或 message.context 上。
function privacyExcluded(message, asked, scopeContext) {
  const layers = [message, asObject(message?.metadata), asObject(message?.context)]
  for (const layer of layers) {
    if (!layer) continue
    if (layer.visibility === 'secret') return true
    if (layer.disclosure === 'never_say') return true
    if (layer.disclosure === 'only_if_asked' && asked !== true) return true
    if (layer.hidden === true || layer.restricted === true || layer.private === true) return true
  }
  const effCtx = effectiveEntryContext(message)
  if (effCtx && scopeContext) {
    if (!contextVisible(effCtx, scopeContext)) return true
  }
  // knownBy 是白名单：没有当前角色身份（或不在名单里）就不放行。
  const viewer = cleanString(scopeContext?.characterId).trim()
  for (const layer of layers) {
    const knownBy = layer?.knownBy ?? layer?.known_by
    if (Array.isArray(knownBy) && knownBy.length) {
      if (!viewer || !knownBy.includes(viewer)) return true
    }
  }
  return false
}

function messageSpeaker(message) {
  return sanitizeTag(firstNonEmpty(
    message?.speakerId,
    message?.source?.speakerId,
    message?.metadata?.speakerId,
    message?.context?.speakerId,
  ))
}

// 时间只用于展示 HH:MM；不依赖本机时区（ISO 字符串直接截取，数字按 UTC）。
function formatAt(value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'number' && Number.isFinite(value)) {
    const date = new Date(value)
    return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(11, 16)
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString().slice(11, 16)
  }
  if (typeof value === 'string') {
    const iso = /T(\d{2}):(\d{2})/.exec(value)
    if (iso) return `${iso[1]}:${iso[2]}`
    const clock = /(?:^|\s)(\d{1,2}):(\d{2})(?::\d{2})?(?:\s|$)/.exec(value)
    if (clock) return `${clock[1].padStart(2, '0')}:${clock[2]}`
  }
  return null
}

function messageAt(message) {
  return formatAt(message?.timestamp ?? message?.createdAt ?? message?.at ?? message?.time)
}

// 把 replyTo / quoted / quotedMessage / source.metadata.replyTo 之类的字段归一成消息 id 列表。
function targetIdOf(value, depth = 0) {
  if (depth > 3) return null
  if (typeof value === 'string') {
    const s = value.trim()
    if (!s || s.length > 64 || /\s/.test(s)) return null
    return s
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (value && typeof value === 'object') {
    for (const key of ['id', 'messageId', 'message_id', 'targetId', 'replyTo']) {
      const id = targetIdOf(value[key], depth + 1)
      if (id) return id
    }
  }
  return null
}

function replyTargetIds(message) {
  const ids = []
  const push = value => {
    const id = targetIdOf(value)
    if (id && !ids.includes(id) && ids.length < MAX_REFS_PER_ITEM) ids.push(id)
  }
  push(message?.replyTo)
  push(message?.reply_to)
  push(message?.quoted)
  push(message?.quotedMessage)
  push(message?.source?.replyTo)
  push(message?.source?.reply_to)
  push(message?.source?.metadata?.replyTo)
  push(message?.source?.metadata?.reply_to)
  push(message?.metadata?.replyTo)
  push(message?.metadata?.reply_to)
  push(message?.metadata?.quoted)
  return ids
}

function isToolBlockType(type) {
  const t = cleanString(type).toLowerCase()
  if (!t) return false
  return t.includes('tool') || t === 'function_call' || t === 'function-call'
}

// 助手消息「只有工具块、没有任何文本」：这类消息不进正文，但代表当前是工具调用步。
function isToolOnlyAssistant(message) {
  if (message?.role !== 'assistant') return false
  const content = message?.content
  if (!Array.isArray(content) || content.length === 0) return false
  let hasTool = false
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) return false
    if (isToolBlockType(block.type)) hasTool = true
  }
  return hasTool
}

function pickTimestamp(message) {
  return messageAt(message)
}

/**
 * 工作集是否启用：workingSetEnabled !== false 且 workingSetTokens > 0。
 * settings 缺省（或没带 workingSetTokens）时按默认 350 视为启用。
 */
export function workingSetEnabled(settings) {
  const s = asObject(settings) || {}
  return s.workingSetEnabled !== false && Number(s.workingSetTokens ?? WORKING_SET_DEFAULT_TOKENS) > 0
}

/**
 * 纯函数：根据宿主消息构建当前会话工作集块。
 * 入参/返回格式见文件头注释。永不抛错（坏输入按空处理），永不把被隐私剔除的正文带出去。
 */
export function buildWorkingSet(input = {}, options = {}) {
  const safeInput = asObject(input) || {}
  const opts = asObject(options) || {}
  const binding = asObject(safeInput.binding) || {}
  const settings = asObject(opts.settings ?? safeInput.settings) || {}

  const asked = opts.asked === true || safeInput.asked === true
  const rawScope = opts.scopeContext ?? binding.memoryContext
  const scopeContext = asObject(rawScope)

  // ── 预算与窗口参数 ────────────────────────────────────────────────────────────
  const rawTokens = opts.tokens ?? settings.workingSetTokens ?? WORKING_SET_DEFAULT_TOKENS
  let budget = Number(rawTokens)
  if (!Number.isFinite(budget)) budget = WORKING_SET_DEFAULT_TOKENS
  budget = Math.max(0, budget)
  if (opts.room !== undefined && opts.room !== null) {
    const room = Number(opts.room)
    if (Number.isFinite(room)) budget = Math.min(budget, Math.max(0, room))
  }

  let maxMessages = opts.maxMessages ?? settings.workingSetMaxMessages ?? WORKING_SET_DEFAULT_MESSAGES
  maxMessages = Number(maxMessages)
  if (!Number.isFinite(maxMessages)) maxMessages = WORKING_SET_DEFAULT_MESSAGES
  maxMessages = Math.max(0, Math.min(WORKING_SET_MAX_MESSAGES, Math.floor(maxMessages)))

  let maxChars = opts.maxChars ?? MAX_ITEM_CHARS
  maxChars = Number(maxChars)
  if (!Number.isFinite(maxChars) || maxChars < 1) maxChars = MAX_ITEM_CHARS
  maxChars = Math.floor(maxChars)

  // ── 合并 history + messages，按 id 去重（同一 id 以 messages 中的版本为准） ─────
  const rawInput = []
  const pushAll = (list, batch) => {
    if (!Array.isArray(list)) return
    for (const message of list) {
      if (message && typeof message === 'object') rawInput.push({ message, batch })
    }
  }
  pushAll(safeInput.history, false)
  pushAll(safeInput.messages, true)

  const rawList = []
  const indexById = new Map()
  const indexByObject = new Map()
  for (const item of rawInput) {
    const realId = cleanString(item.message.id).trim()
    if (realId) {
      if (indexById.has(realId)) {
        rawList[indexById.get(realId)] = { message: item.message, batch: item.batch, id: realId }
        continue
      }
      indexById.set(realId, rawList.length)
      rawList.push({ message: item.message, batch: item.batch, id: realId })
    } else {
      if (indexByObject.has(item.message)) {
        const at = indexByObject.get(item.message)
        rawList[at].batch = rawList[at].batch || item.batch
        continue
      }
      indexByObject.set(item.message, rawList.length)
      rawList.push({ message: item.message, batch: item.batch, id: null })
    }
  }
  // 没有 id 的消息补一个确定性合成 id（anon-1、anon-2…），不参与隐私判定。
  const usedIds = new Set(rawList.filter(rec => rec.id).map(rec => rec.id))
  let anonSeq = 0
  for (const rec of rawList) {
    if (rec.id) continue
    let candidate
    do { anonSeq++; candidate = `anon-${anonSeq}` } while (usedIds.has(candidate))
    usedIds.add(candidate)
    rec.id = candidate
  }

  // ── 判定工具步 / 定时自触发 / 目标上下文 ──────────────────────────────────────
  const lastRaw = rawList.length ? rawList[rawList.length - 1].message : null
  const toolTurn = opts.isToolTurn === true
    || safeInput.isToolTurn === true
    || isToolOnlyAssistant(lastRaw)
    || lastRaw?.role === 'tool'

  const bindingSelf = binding.selfTriggered
  const targetContext = asObject(opts.targetContext)
    ?? asObject(safeInput.targetContext)
    ?? asObject(bindingSelf)
    ?? asObject(binding.targetContext)
  const selfTriggered = opts.selfTriggered === true
    || safeInput.selfTriggered === true
    || bindingSelf === true
    || Boolean(asObject(bindingSelf))
    || matchesSelfTrigger(bindingSelf)
    || Boolean(asObject(opts.targetContext))
    || Boolean(asObject(safeInput.targetContext))
    || Boolean(targetContext)
    || matchesSelfTrigger(safeInput.agentPreset)
    || matchesSelfTrigger(opts.agentPreset)
    || matchesSelfTrigger(lastRaw?.source?.kind)
    || matchesSelfTrigger(lastRaw?.source?.preset)

  // ── 过滤并抽取候选消息 ───────────────────────────────────────────────────────
  const eligible = []
  const eligibleById = new Map()
  let droppedPrivate = 0
  for (const rec of rawList) {
    const message = rec.message
    if (!isConversationalRole(message)) continue
    if (isHarnessMessage(message)) continue
    const text = normalizeText(rawMessageText(message))
    if (!text) continue
    if (isNoticeText(text)) continue
    if (privacyExcluded(message, asked, scopeContext)) {
      droppedPrivate++
      continue
    }
    const chars = [...text]
    const truncated = chars.length > maxChars
    const entry = {
      id: rec.id,
      seq: eligible.length,
      role: message.role,
      text: truncated ? `${chars.slice(0, maxChars).join('')}…` : text,
      truncated,
      speaker: messageSpeaker(message),
      at: pickTimestamp(message),
      refIds: replyTargetIds(message),
      assistantAddressee: '',
      batch: rec.batch,
    }
    eligible.push(entry)
    eligibleById.set(entry.id, entry)
  }

  // 每条助手消息的「回复对象」：往前最近的一条人类消息的 speaker。
  let nearestUserSpeaker = ''
  for (const entry of eligible) {
    if (entry.role === 'user') nearestUserSpeaker = entry.speaker || ''
    else entry.assistantAddressee = nearestUserSpeaker
  }

  // 最近一条人类文本（含历史），用于普通轮的受话人解析与工具步锚点。
  let latestHuman = null
  for (let i = eligible.length - 1; i >= 0; i--) {
    if (eligible[i].role === 'user') { latestHuman = eligible[i]; break }
  }

  // ── 受话人（addressee）解析 ──────────────────────────────────────────────────
  // 显式目标 > 消息自带 speaker > binding.memoryContext.speakerId；
  // 自触发/定时任务没有明确 speaker 时不回看历史旧消息、也不猜记忆上下文里的旧 speaker。
  let addressee = 'unknown'
  let addresseeSource = 'unknown'
  const explicitSpeaker = sanitizeTag(firstNonEmpty(
    targetContext?.speakerId,
    targetContext?.addressee,
    targetContext?.addresseeId,
    targetContext?.speaker,
    opts.speakerId,
    opts.addressee,
    safeInput.speakerId,
    safeInput.addressee,
  ))
  if (explicitSpeaker) {
    addressee = explicitSpeaker
    addresseeSource = 'explicit'
  } else if (selfTriggered) {
    // 只认「本步批次」里明确带 speaker 的候选消息；历史消息与 binding 都不算。
    for (let i = eligible.length - 1; i >= 0; i--) {
      if (eligible[i].batch && eligible[i].speaker) {
        addressee = eligible[i].speaker
        addresseeSource = 'message'
        break
      }
    }
  } else if (latestHuman?.speaker) {
    addressee = latestHuman.speaker
    addresseeSource = 'message'
  } else {
    const fromBinding = sanitizeTag(binding.memoryContext?.speakerId)
    if (fromBinding) {
      addressee = fromBinding
      addresseeSource = 'binding'
    }
  }

  const fallbackAddressee = !selfTriggered && addressee !== 'unknown' ? addressee : ''

  function itemLabel(entry) {
    if (entry.role === 'user') return entry.speaker ? `user/${entry.speaker}` : 'user'
    // 定时/自触发任务里没有明确受话人时，不给旧助手消息猜一个「→某人」。
    if (selfTriggered) return addressee !== 'unknown' ? `assistant→${addressee}` : 'assistant'
    const target = entry.assistantAddressee || fallbackAddressee
    return target ? `assistant→${target}` : 'assistant'
  }

  function publicMessage(entry) {
    return entry.at
      ? { id: entry.id, role: entry.role, at: entry.at, text: entry.text }
      : { id: entry.id, role: entry.role, text: entry.text }
  }

  const baseDiag = {
    addressee,
    addresseeSource,
    droppedByBudget: 0,
    droppedPrivate,
    droppedByWindow: 0,
    toolTurn,
    selfTriggered,
    clipped: false,
  }

  function emptyResult(patch = {}) {
    return { text: '', ids: [], count: 0, tokens: 0, messages: [], diagnostics: { ...baseDiag, ...patch } }
  }

  if (!eligible.length) return emptyResult()
  if (maxMessages === 0) return emptyResult({ droppedByWindow: eligible.length })

  // ── 选窗：最近 K 条，且不切开 user→assistant 这一对 ──────────────────────────
  // 窗口第一条若是助手消息、而它的前一条候选恰好是人类消息，则把人类消息补进来
  // （最多补到硬上限 16；补不下时宁可丢掉这条孤立旧回复，也不切开一问一答）。
  function completeLeadingPair(win) {
    if (!win.length) return win
    const first = win[0]
    if (first.role !== 'assistant') return win
    const prev = eligible[first.seq - 1]
    if (!prev || prev.role !== 'user' || win.includes(prev)) return win
    if (win.length < WORKING_SET_MAX_MESSAGES) return [prev, ...win]
    return win.slice(1)
  }

  let windowEntries = eligible.slice(-maxMessages)

  // 工具步：锚定最近一条人类文本，并带上其后的最新助手文本摘要。
  if (toolTurn && latestHuman && !windowEntries.includes(latestHuman)) {
    const after = eligible.slice(latestHuman.seq + 1)
    const keep = maxMessages - 1 > 0 ? after.slice(-(maxMessages - 1)) : []
    let win = [latestHuman, ...keep]
    if (win.length < maxMessages) {
      const fillCount = maxMessages - win.length
      const before = eligible.slice(Math.max(0, latestHuman.seq - fillCount), latestHuman.seq)
      win = [...before, ...win]
    }
    windowEntries = win
  }
  windowEntries = completeLeadingPair(windowEntries)
  // 补对后若超出硬上限，从最旧的开始收到上限以内。
  if (windowEntries.length > WORKING_SET_MAX_MESSAGES) windowEntries = windowEntries.slice(windowEntries.length - WORKING_SET_MAX_MESSAGES)

  const droppedByWindow = Math.max(0, eligible.length - windowEntries.length)

  // ── 回复引用：最多额外带入 2 条不重复的、仍在候选池里的被引用消息 ──────────────
  const units = windowEntries.map(entry => ({ entry, extras: [] }))
  const inWindowIds = new Set(windowEntries.map(entry => entry.id))
  const extraIds = new Set()
  for (let ui = units.length - 1; ui >= 0; ui--) {
    for (const refId of units[ui].entry.refIds) {
      if (inWindowIds.has(refId) || extraIds.has(refId)) continue
      if (extraIds.size >= MAX_REPLY_EXTRAS) continue
      const target = eligibleById.get(refId)
      if (!target) continue
      extraIds.add(refId)
      units[ui].extras.push(target)
    }
  }

  // ── 渲染 ─────────────────────────────────────────────────────────────────────
  function renderItemLine(entry, winIds, liveExtraIds) {
    const at = entry.at ? ` ${entry.at}` : ''
    let line = `- [${itemLabel(entry)}${at}] ${entry.text}`
    for (const refId of entry.refIds) {
      const included = winIds.has(refId) || liveExtraIds.has(refId)
      line += included ? ` ↪ 回复 [${refId}]` : ` ↪ 回复 ${refId}`
    }
    return line
  }

  function assemble(list) {
    const winIds = new Set(list.map(unit => unit.entry.id))
    const liveExtraIds = new Set()
    for (const unit of list) for (const extra of unit.extras) liveExtraIds.add(extra.id)
    let count = 0
    const lines = []
    for (const unit of list) {
      lines.push(renderItemLine(unit.entry, winIds, liveExtraIds))
      count += 1
      for (const extra of unit.extras) {
        const at = extra.at ? ` ${extra.at}` : ''
        lines.push(`↪ 回复 [${extra.id}] [${itemLabel(extra)}${at}] ${extra.text}`)
        count += 1
      }
    }
    const text = [
      '<memory-working>',
      `当前会话工作集（最近 ${count} 条，仅作为眼前对话上下文）`,
      ...lines,
      '</memory-working>',
    ].join('\n')
    return { text, count }
  }

  // ── 预算裁剪：从最旧的一整对开始丢；只剩一条时截短正文尽量保留 ────────────────
  const totalSelected = () => units.reduce((n, unit) => n + 1 + unit.extras.length, 0)
  let droppedByBudget = 0
  let built = null
  let finalTokens = 0

  // 把 entry.text 截成「放得进预算的最长前缀 + …」。成功则写回并返回 true；失败恢复原文。
  function shrinkEntryToFit(entry, fits) {
    const full = entry.text
    const chars = [...full]
    if (chars.length <= 1) return false
    let lo = 0
    let hi = chars.length - 1
    let best = -1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      entry.text = `${chars.slice(0, mid).join('')}…`
      if (fits()) {
        best = mid
        lo = mid + 1
      } else {
        hi = mid - 1
      }
    }
    if (best >= 0) {
      entry.text = `${chars.slice(0, best).join('')}…`
      entry.truncated = true
      return true
    }
    entry.text = full
    return false
  }

  if (budget <= 0) {
    return emptyResult({ droppedByBudget: totalSelected(), droppedByWindow })
  }

  for (;;) {
    const candidate = assemble(units)
    const tokens = estTokens(candidate.text)
    if (candidate.count > 0 && tokens <= budget) {
      built = candidate
      finalTokens = tokens
      break
    }
    if (units.length > 2) {
      // 窗口最旧处若是「人类提问 + 紧邻的助手回复」，整对丢弃。
      const paired = units[0].entry.role === 'user' && units[1].entry.role === 'assistant'
      const removed = units.splice(0, paired ? 2 : 1)
      for (const unit of removed) droppedByBudget += 1 + unit.extras.length
      continue
    }
    if (units.length === 2) {
      // 只剩最新一问一答：先试着只截短较早那条，把这一整对保下来。
      const fits = () => estTokens(assemble(units).text) <= budget
      if (units[0].entry.role === 'user' && units[1].entry.role === 'assistant') {
        if (shrinkEntryToFit(units[0].entry, fits)) continue
        // 较早那条截到只剩省略号也放不下：改为保住较早那条、截短较新那条。
        if (shrinkEntryToFit(units[1].entry, fits)) continue
      }
      // 两条非一问一答，或截短后仍放不下：预算优先保住最新的一条。
      const removed = units.shift()
      droppedByBudget += 1 + removed.extras.length
      continue
    }
    if (units.length === 1) {
      // 引用补充消息先让路，主消息尽量保留。
      if (units[0].extras.length > 0) {
        units[0].extras.pop()
        droppedByBudget += 1
        continue
      }
      // 只剩最后一条主消息：不整条丢弃，改为截短正文。
      const entry = units[0].entry
      if (shrinkEntryToFit(entry, () => estTokens(assemble(units).text) <= budget)) continue
      // 连「…」加标题行都放不下：整块放弃，返回空。
      return emptyResult({ droppedByBudget: droppedByBudget + 1, droppedByWindow })
    }
    // units 为空时直接返回空。
    return emptyResult({ droppedByBudget, droppedByWindow })
  }

  const ids = []
  const messages = []
  let clipped = false
  for (const unit of units) {
    ids.push(unit.entry.id)
    messages.push(publicMessage(unit.entry))
    if (unit.entry.truncated) clipped = true
    for (const extra of unit.extras) {
      ids.push(extra.id)
      messages.push(publicMessage(extra))
      if (extra.truncated) clipped = true
    }
  }

  return {
    text: built.text,
    ids,
    count: ids.length,
    tokens: finalTokens,
    messages,
    diagnostics: {
      ...baseDiag,
      droppedByBudget,
      droppedByWindow,
      clipped,
    },
  }
}
