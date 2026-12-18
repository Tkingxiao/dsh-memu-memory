// 连续性呈现与「指回」。
//
// 这个模块只生成确定性的短文本，不调用模型：
// - 连续性头：当前时间、上次在当前作用域活动的时间与间隔、同角色今天在别处有交流时的
//   一句提示（不暴露其他作用域名称/频道/world/branch）。
// - 指回：本压缩周期内已经注入过的条目不重复整张标题卡，只给一句带短引用的回指。
//   所有条目仍要过现有自动资格、披露、context/knownBy、域过滤；看不到的不出现。

import { estTokens } from './budget.js'
import { DEFAULT_TIME_ZONE, localDayStartMs } from './temporal.js'
import { getSessionBinding, listSessionBindings, loadPrivateIndex, loadGlobalIndex } from './state.js'
import {
  isMemoryEligible, visibleToSession, privateDomainFilter, domainIsolationEnabled,
  domainOf,
} from './memory.js'
import { memoryContentRevision } from './paths.js'
import { contextVisible } from './context.js'

function pad2(value) {
  return String(value).padStart(2, '0')
}

export function formatLocalClock(value = new Date(), timeZone = DEFAULT_TIME_ZONE) {
  const date = value instanceof Date ? value : new Date(value)
  if (!Number.isFinite(date.getTime())) return ''
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timeZone || DEFAULT_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(date)
    const at = Object.fromEntries(parts.map(part => [part.type, part.value]))
    return `${at.year}-${pad2(at.month)}-${pad2(at.day)} ${pad2(at.hour)}:${pad2(at.minute)}`
  } catch {
    return ''
  }
}

export function localDayKey(value = new Date(), timeZone = DEFAULT_TIME_ZONE) {
  const clock = formatLocalClock(value, timeZone)
  return clock ? clock.slice(0, 10) : ''
}

export function describeGap(previousAt, now = Date.now()) {
  const prev = typeof previousAt === 'number' ? previousAt : Date.parse(String(previousAt || ''))
  const current = typeof now === 'number' ? now : Date.parse(String(now))
  if (!Number.isFinite(prev) || !Number.isFinite(current)) return ''
  const diff = Math.max(0, current - prev)
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  return `${Math.floor(diff / 86_400_000)} 天前`
}

// 一行连续性头。previousActivityAt 是更新本次活动前的旧值（调用方需在 touchSession 前取）。
export function buildContinuityHeader({ now = new Date(), previousActivityAt = null, otherScopeActiveToday = false, timeZone = DEFAULT_TIME_ZONE } = {}) {
  const at = now instanceof Date ? now : new Date(now)
  if (!Number.isFinite(at.getTime())) return { text: '', tokens: 0 }
  const clock = formatLocalClock(at, timeZone)
  const previousText = previousActivityAt
    ? `${formatLocalClock(previousActivityAt, timeZone) || String(previousActivityAt)}（${describeGap(previousActivityAt, at)}）`
    : '暂无记录'
  const parts = [`现在：${clock}`, `上次在这里聊：${previousText}`]
  if (otherScopeActiveToday) parts.push('今天在别处有过交流')
  const text = `<memory-continuity>${parts.join(' · ')}</memory-continuity>`
  return { text, tokens: estTokens(text) }
}

// 只返回布尔值：是否同角色今天在其他可访问作用域有过活动。绝不返回作用域名、会话 id 或正文。
export function hasOtherScopeActivityToday({ sessionId = null, binding = null, now = new Date(), timeZone = DEFAULT_TIME_ZONE, socialApi = null } = {}) {
  const characterId = binding?.memoryContext?.characterId
  if (!characterId) return false
  const today = localDayKey(now, timeZone)
  if (!today) return false
  const since = localDayStartMs(today, timeZone)
  const current = now instanceof Date ? now.getTime() : Date.parse(String(now))
  if (!Number.isFinite(since) || !Number.isFinite(current)) return false
  // 先看在场/告知账本（如果可用）：只问同角色是否有近期事件，不取 scope 名称。
  if (socialApi && binding?.libraryId && typeof socialApi.hasRecentCharacterActivity === 'function') {
    try {
      if (socialApi.hasRecentCharacterActivity({ libraryId: binding.libraryId, characterId, since, until: current })) return true
    } catch {}
  }
  // 退回进程内绑定：同角色、同库/域的其它会话今天有活动。只输出 boolean。
  try {
    const rows = listSessionBindings()
    const list = Array.isArray(rows) ? rows : Object.values(rows || {})
    for (const row of list) {
      const id = row?.sessionId || row?.id
      const other = row?.binding || row
      if (!id || id === sessionId) continue
      if (other?.memoryContext?.characterId !== characterId) continue
      if (binding?.libraryId && other.libraryId && other.libraryId !== binding.libraryId) continue
      const last = Date.parse(String(other.lastTurnAt || other.lastInjectedAt || ''))
      if (Number.isFinite(last) && last >= since && last <= current && localDayKey(last, timeZone) === today) return true
    }
  } catch {}
  return false
}

function alreadyShownInStep(shownRefs, id, libraryId, entry) {
  const revision = memoryContentRevision(entry)
  return (shownRefs || []).some(ref => ref?.id === id && (ref.libraryId ?? null) === (libraryId ?? null) && ref.revision === revision)
}

/**
 * 指回本周期已注入过的条目。返回的 ids 已真实进入 text；调用方仍把 text 计入总预算。
 * @param {object} input
 * @param {object} input.binding
 * @param {object} input.settings
 * @param {string} input.sessionId
 * @param {ReturnType<import('./short-refs.js').memoryDisplay>} input.display
 */
export function buildReferBacks({
  binding, settings = {}, sessionId = null, display = null, excludeIds = [], shownRefs = [], now = Date.now(), limit = 2, query = '',
} = {}) {
  const empty = { text: '', ids: [], refs: [] }
  if (!binding || settings.referBackEnabled !== true) return empty
  const queryNorm = String(query || '').normalize('NFKC').toLowerCase()
  const queryTokens = new Set()
  for (const word of queryNorm.match(/[a-z0-9]{3,}/g) || []) queryTokens.add(word)
  for (const run of queryNorm.match(/[\u4e00-\u9fff]{2,}/g) || []) {
    for (let i = 0; i < run.length - 1; i += 1) queryTokens.add(run.slice(i, i + 2))
  }
  if (!queryTokens.size) return empty
  const injected = Array.isArray(binding.injectedIds) ? binding.injectedIds : []
  if (!injected.length) return empty
  const excluded = new Set((excludeIds || []).filter(Boolean))
  const privateIndex = binding.libraryId && binding.useLibrary !== false ? loadPrivateIndex(binding.libraryId) : { entries: {} }
  const globalIndex = binding.useGlobal !== false ? loadGlobalIndex() : { entries: {} }
  const inDomain = binding.libraryId && binding.useLibrary !== false
    ? privateDomainFilter({ binding, isolate: domainIsolationEnabled(settings) })
    : () => false
  const lines = []
  const ids = []
  const refs = []
  const seen = new Set()
  const max = Math.max(1, Math.min(5, Number(limit) || 2))
  for (let index = injected.length - 1; index >= 0 && lines.length < max; index -= 1) {
    const id = injected[index]
    if (!id || id === '__anchor__' || excluded.has(id) || seen.has(id)) continue
    let entry = null
    let libraryId = null
    let scope = null
    if (binding.libraryId && binding.useLibrary !== false && privateIndex.entries?.[id]) {
      entry = privateIndex.entries[id]
      libraryId = binding.libraryId
      scope = 'private'
    } else if (binding.useGlobal !== false && globalIndex.entries?.[id]) {
      entry = globalIndex.entries[id]
      libraryId = null
      scope = 'global'
    } else continue
    if (!isMemoryEligible(entry, { automatic: true, now })) continue
    if ((entry.disclosure || 'can_tell') !== 'can_tell') continue // 自动指回只给可自动披露的条目。
    if (entry.visibility === 'secret') continue
    if (!contextVisible(entry.context, binding.memoryContext)) continue
    if (scope === 'private') {
      if (sessionId && !visibleToSession(entry, sessionId, binding)) continue
      if (!inDomain(entry)) continue
    } else {
      const domain = domainOf(binding)
      const targetDomain = entry.domain || 'unknown'
      if (targetDomain !== 'unknown' && targetDomain !== domain && !targetDomain.startsWith('project:')) continue
    }
    if (alreadyShownInStep(shownRefs, id, libraryId, entry)) continue
    const haystack = `${entry.title || ''}\n${entry.content || ''}`.normalize('NFKC').toLowerCase()
    let relevant = false
    for (const token of queryTokens) if (haystack.includes(token)) { relevant = true; break }
    if (!relevant) continue
    seen.add(id)
    const title = String(entry.title || entry.description || '').replace(/\s+/g, ' ').trim().slice(0, 40) || '(untitled)'
    const refText = display && typeof display.id === 'function'
      ? `[${display.id(id, libraryId)}]`
      : `[${id}]`
    const line = `↩ ${refText} 已在此前提供（${title}）`
    const nextText = [...lines, line].join('\n')
    if (lines.length > 0 && estTokens(nextText) > Math.max(40, Number(settings.referBackTokens) || 120)) break
    lines.push(line)
    ids.push(id)
    refs.push({ scope, libraryId, id, revision: memoryContentRevision(entry) })
  }
  if (!lines.length) return empty
  const text = lines.join('\n')
  return { text, ids, refs, tokens: estTokens(text) }
}

export { getSessionBinding }
