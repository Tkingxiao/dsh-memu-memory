// 注意力加权：把「这条记忆是在什么注意力条件下形成的」变成一个
// 0.8–1.25 的有界排序乘数，而不是一条新的召回硬门槛。
//
// 纯函数模块：不读写状态、不 import 任何有 IO 的模块，方便单测与旧库兼容。
//   - 档位优先级（从强到弱）：direct > mentioned > opened > participating > ambient
//   - 每个档位的语义权重见 ATTENTION_WEIGHTS；条目上只存标量 `attentionWeight`
//     （缺省 1.0，历史条目没有该字段时按中性处理，不反推强注意力档位）
//   - 乘数只用于在语义相近的候选之间微调排序，不得压过明确的语义命中
//   - `deriveAttention` 只给出确定性的档位判定，不调用模型、不读时钟

export const ATTENTION_LEVELS = ['direct', 'mentioned', 'participating', 'ambient', 'opened']

export const ATTENTION_WEIGHTS = Object.freeze({
  direct: 1.25,
  mentioned: 1.15,
  participating: 1.05,
  ambient: 1.0,
  opened: 1.10,
})

export const ATTENTION_MIN_WEIGHT = 0.8
export const ATTENTION_MAX_WEIGHT = 1.25

const LEVEL_SET = new Set(ATTENTION_LEVELS)

// NFKC 折叠全角/半角与兼容字符，再小写并合并空白，用于名字与档位比较。
function foldText(value) {
  if (typeof value !== 'string') return ''
  return value.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()
}

function normalizeLevelKey(value) {
  const key = foldText(value)
  return LEVEL_SET.has(key) ? key : ''
}

// 名字候选：字符串、字符串数组，或 { name, alias, aliases, characterName, characterNames }。
function addName(target, value, depth = 0) {
  if (depth > 4 || value === null || value === undefined) return
  if (typeof value === 'string') {
    const key = foldText(value).replace(/^@+/, '')
    if (key) target.add(key)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) addName(target, item, depth + 1)
    return
  }
  if (typeof value === 'object') {
    for (const field of ['name', 'alias', 'aliases', 'characterName', 'characterNames']) {
      addName(target, value[field], depth + 1)
    }
  }
}

// 身份 id（characterId 等）只用于 addressee / replyTo / @id 匹配，不当作名字在正文里找。
function addId(target, value, depth = 0) {
  if (depth > 3 || value === null || value === undefined) return
  if (typeof value === 'string' || typeof value === 'number') {
    const key = foldText(String(value))
    if (key) target.add(key)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) addId(target, item, depth + 1)
  }
}

function collectBindingIdentity(binding) {
  const names = new Set()
  const ids = new Set()
  if (!binding || typeof binding !== 'object') return { names, ids }
  addName(names, binding.characterName)
  addName(names, binding.characterNames)
  addName(names, binding.character)
  addName(names, binding.context?.characterName)
  addName(names, binding.context?.characterNames)
  addName(names, binding.memoryContext?.characterName)
  addName(names, binding.memoryContext?.characterNames)
  for (const source of [binding, binding.context, binding.memoryContext, binding.character]) {
    if (!source || typeof source !== 'object') continue
    addId(ids, source.characterId)
    addId(ids, source.characterIds)
    addId(ids, source.character?.id)
  }
  return { names, ids }
}

// 说话人身份别名：addressee / replyTo 若直接指向她，也算直接对话。
const ASSISTANT_ALIASES = new Set([
  'assistant', 'character', 'her', 'she', 'self', 'bot', 'ai',
  '她', '角色', '助手',
])

function candidateFolded(value) {
  if (typeof value === 'string') return foldText(value).replace(/^@+/, '')
  if (typeof value === 'number') return foldText(String(value))
  return ''
}

function matchesCharacter(value, names, ids, depth = 0) {
  if (depth > 4 || value === null || value === undefined) return false
  if (Array.isArray(value)) return value.some(item => matchesCharacter(item, names, ids, depth + 1))
  if (typeof value === 'boolean') return value === true
  if (typeof value === 'string' || typeof value === 'number') {
    const key = candidateFolded(value)
    return !!key && (ASSISTANT_ALIASES.has(key) || names.has(key) || ids.has(key))
  }
  if (typeof value !== 'object') return false
  for (const field of ['isAssistant', 'fromAssistant', 'assistant', 'self', 'isCharacter']) {
    if (value[field] === true) return true
  }
  for (const field of [
    'role', 'speaker', 'speakerId', 'from', 'author', 'sender', 'name',
    'character', 'characterName', 'characterId', 'target', 'addressee', 'to',
    'recipient', 'mention', 'mentioned',
  ]) {
    if (value[field] === undefined) continue
    if (matchesCharacter(value[field], names, ids, depth + 1)) return true
  }
  return false
}

// 渠道名是否显示为私聊/私信。显式 isGroup 优先于渠道字符串猜测。
const PRIVATE_CHANNEL_RE = /(?:^|[^a-z])(?:dm|direct|private|priv)(?=$|[^a-z])|[私单]聊|私信|一对一|直接对话/i

function channelIndicatesPrivate(binding) {
  if (!binding || typeof binding !== 'object') return false
  const candidates = [
    binding.channelId, binding.channel, binding.chatType, binding.surface,
    binding.context?.channelId, binding.memoryContext?.channelId,
    binding.source?.channel, binding.kind,
  ]
  for (const value of candidates) {
    const key = foldText(value)
    if (key && PRIVATE_CHANNEL_RE.test(key)) return true
  }
  return false
}

function textMentionsName(text, names) {
  if (!text || !names.size) return false
  for (const name of names) {
    if (name && text.includes(name)) return true
  }
  return false
}

function textAtMentionsIdentity(text, names, ids) {
  if (!text) return false
  for (const key of names) {
    if (key && text.includes('@' + key)) return true
  }
  for (const key of ids) {
    if (key && text.includes('@' + key)) return true
  }
  return false
}

/**
 * 从一组上下文信号推导注意力档位。确定性优先级：
 *   1. direct       私聊（isGroup === false，或渠道名含 dm/private 等；isGroup 显式为 true
 *                   时不猜私聊），或正文 @ 她/她的别名/@ 她的角色 id，或 replyTo / addressee
 *                   指向她（角色名、角色 id、assistant/character/她 等别名）。
 *   2. mentioned    正文包含任一角色名/别名（NFKC + 大小写不敏感，子串匹配）。
 *   3. opened       内容是被工具展开/读取的（contentOpenedByTool === true）。
 *   4. participating 她最近在这个会话说过话（assistantSpokeRecently === true）。
 *   5. ambient      其余（群聊旁听、无强信号）。
 *
 * `speakerId` 为调用方对称保留，不参与判定：由谁发出本身不构成用户注意力证据。
 * 返回 `{ level, weight }`；weight 始终是 ATTENTION_WEIGHTS 中的有界值。
 */
export function deriveAttention(options = {}) {
  const {
    text = '', binding = null, isGroup = null, characterNames = [],
    assistantSpokeRecently = false, contentOpenedByTool = false, replyTo = null, addressee = null,
  } = options && typeof options === 'object' ? options : {}

  const foldedText = foldText(typeof text === 'string' ? text : '')
  const names = new Set()
  addName(names, characterNames)
  const bindingIdentity = collectBindingIdentity(binding)
  for (const name of bindingIdentity.names) names.add(name)
  const ids = bindingIdentity.ids

  const privateChat = isGroup === false
    || (isGroup !== true && channelIndicatesPrivate(binding))
  const direct = privateChat
    || textAtMentionsIdentity(foldedText, names, ids)
    || matchesCharacter(replyTo, names, ids)
    || matchesCharacter(addressee, names, ids)

  let level = 'ambient'
  if (direct) level = 'direct'
  else if (textMentionsName(foldedText, names)) level = 'mentioned'
  else if (contentOpenedByTool === true) level = 'opened'
  else if (assistantSpokeRecently === true) level = 'participating'

  return { level, weight: ATTENTION_WEIGHTS[level] }
}

/** 档位名 → 权重；未知/缺失 → 1.0，数值输入按标量权重归一化并夹到 [0.8, 1.25]。 */
export function attentionWeightFor(level) {
  if (typeof level === 'number') return normalizeAttentionWeight(level)
  const key = normalizeLevelKey(level)
  return key ? ATTENTION_WEIGHTS[key] : 1
}

/** 标量注意力权重归一化：缺失/非数值/非有限 → 1.0，其余夹到 [0.8, 1.25]。 */
export function normalizeAttentionWeight(value) {
  if (value === undefined || value === null) return 1
  if (typeof value !== 'number' && typeof value !== 'string') return 1
  if (typeof value === 'string' && !value.trim()) return 1
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return 1
  return Math.min(ATTENTION_MAX_WEIGHT, Math.max(ATTENTION_MIN_WEIGHT, parsed))
}

/** 条目上存的标量注意力乘数；旧条目缺字段时返回中性的 1.0。 */
export function attentionMultiplier(entry) {
  return normalizeAttentionWeight(entry?.attentionWeight)
}

/**
 * 把注意力权重乘到基础强度上。权重必须是有限正数才生效；缺失、0、负数、
 * 非有限或非数值一律原样返回 base（避免把强度清零）。
 */
export function applyAttentionWeight(baseStrength, value) {
  const base = Number(baseStrength)
  if (!Number.isFinite(base)) return base
  const raw = Number(value)
  if (!Number.isFinite(raw) || raw <= 0) return base
  return base * normalizeAttentionWeight(raw)
}

/** 召回打分处使用的注意力增益（与 attentionMultiplier 同口径，语义化别名）。 */
export function attentionBoostForRecall(entry) {
  return attentionMultiplier(entry)
}

function statsLevelOf(entry) {
  const raw = entry?.attention
  if (typeof raw === 'string') return normalizeLevelKey(raw) || 'unknown'
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return normalizeLevelKey(raw.level) || 'unknown'
  }
  if (raw !== undefined && raw !== null) return 'unknown'
  // 旧条目：没有 attention 档位；若连标量权重也没有，单列为 legacy，不编造强档位。
  if (entry?.attentionWeight !== undefined && entry?.attentionWeight !== null) return 'unknown'
  return 'legacy'
}

function statsWeightOf(entry, level) {
  const candidates = [entry?.attentionWeight]
  if (entry?.attention && typeof entry.attention === 'object' && !Array.isArray(entry.attention)) {
    candidates.push(entry.attention.weight)
  }
  for (const value of candidates) {
    if (value === undefined || value === null || value === '') continue
    if (typeof value !== 'number' && typeof value !== 'string') continue
    const raw = Number(value)
    if (Number.isFinite(raw) && raw > 0) return normalizeAttentionWeight(raw)
  }
  if (level === 'unknown' || level === 'legacy') return 1
  return ATTENTION_WEIGHTS[level] ?? 1
}

/**
 * 注意力分布统计：只读传入的条目数组，不改写条目、不推断历史强档位。
 * counts 含五个档位 + unknown（有但无法识别的 attention 值/只有标量权重）+ legacy
 * （既无 attention 也无标量权重的旧条目）。weightedAverage 先取标量 attentionWeight，
 * 其次取 attention.weight，最后按档位权重；legacy/unknown 兜底 1.0。空集合为 0。
 */
export function deriveAttentionStats(entries) {
  const counts = {
    direct: 0, mentioned: 0, participating: 0, ambient: 0, opened: 0, unknown: 0, legacy: 0,
  }
  const list = Array.isArray(entries) ? entries.filter(entry => entry && typeof entry === 'object') : []
  let sum = 0
  for (const entry of list) {
    const level = statsLevelOf(entry)
    counts[level] += 1
    sum += statsWeightOf(entry, level)
  }
  return { counts, weightedAverage: list.length ? sum / list.length : 0 }
}
