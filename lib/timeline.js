// 时间线回忆视图（工具按需读取，不新增顶层工具）。
//
// 第一页面只给经过骨架：{time,id,title,sourceKind,layer,scopeLabel,hasBody,...}，
// 不返回正文；正文由现有精确读取展开。过滤（可见性/上下文/域/披露/状态/时间/topic）
// 先于 total 计数与分页；游标带 revision，库在翻页间变化返回 MEMORY_CHANGED。

import crypto from 'node:crypto'
import { loadPrivateIndex, loadGlobalIndex, indexReadRevision, indexDataRevision, getLibrary, getSettings, effectiveScope } from './state.js'
import { assertLibraryAccess } from './integration-access.js'
import {
  peekBinding, sessionIdOf, domainOf, isMemoryEligible, isDisclosureEligible, visibleToSession, privateDomainFilter,
  memorySourcesFor, appliesToDomain,
} from './memory.js'
import { parseTemporalExpression, parseAbsoluteDate, localDayStartMs, DEFAULT_TIME_ZONE } from './temporal.js'
import { contextVisible } from './context.js'
import { getEvidence, listEvidence, getEvidenceManifest } from './evidence.js'
import { redactSecrets } from './paths.js'

function timelineError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function pad2(value) { return String(value).padStart(2, '0') }

function monthEnd(ym) {
  const [y, m] = ym.split('-').map(Number)
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate()
  return `${y}-${pad2(m)}-${pad2(last)}`
}

function nextDayKey(day) {
  const [y, m, d] = day.split('-').map(Number)
  const next = new Date(Date.UTC(y, m - 1, d + 1))
  return `${next.getUTCFullYear()}-${pad2(next.getUTCMonth() + 1)}-${pad2(next.getUTCDate())}`
}

function boundMs(value, { now, timeZone, edge = 'from' }) {
  if (value === null || value === undefined) return null
  const text = String(value).trim()
  if (!text) return null
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
  if (day) {
    if (!parseAbsoluteDate(text)) throw timelineError('INVALID_RECALL_ARGUMENT', `invalid timeline date: ${text}`)
    const start = localDayStartMs(text, timeZone)
    if (start === null) return null
    return edge === 'to' ? (localDayStartMs(nextDayKey(text), timeZone) ?? (start + 86_400_000)) - 1 : start
  }
  const month = /^(\d{4})-(\d{2})$/.exec(text)
  if (month) {
    const start = `${month[1]}-${month[2]}-01`
    const end = monthEnd(text)
    const startMs = localDayStartMs(start, timeZone)
    if (startMs === null) return null
    return edge === 'to' ? (localDayStartMs(nextDayKey(end), timeZone) ?? (startMs + 86_400_000)) - 1 : startMs
  }
  const year = /^(\d{4})$/.exec(text)
  if (year) {
    const y = year[1]
    const startMs = localDayStartMs(`${y}-01-01`, timeZone)
    if (startMs === null) return null
    return edge === 'to' ? (localDayStartMs(`${Number(y) + 1}-01-01`, timeZone) ?? (startMs + 365 * 86_400_000)) - 1 : startMs
  }
  // 无时区偏移的 datetime 按调用方指定的时区解释，而不是进程本地时区。
  const localDateTime = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/.exec(text)
  if (localDateTime) {
    const base = localDayStartMs(localDateTime[1], timeZone)
    if (base === null) throw timelineError('INVALID_RECALL_ARGUMENT', `invalid timeline date: ${text}`)
    return base + Number(localDateTime[2]) * 3_600_000 + Number(localDateTime[3]) * 60_000
      + Number(localDateTime[4] || 0) * 1000 + Number(String(localDateTime[5] || '0').padEnd(3, '0'))
  }
  const parsedDirect = Date.parse(text)
  if (Number.isFinite(parsedDirect)) return parsedDirect
  const parsed = parseTemporalExpression(text, { now: new Date(now), timeZone: timeZone || DEFAULT_TIME_ZONE })
  if (parsed) {
    if (parsed.absoluteDate) return boundMs(parsed.absoluteDate, { now, timeZone, edge })
    if (parsed.datePrefix && /^\d{4}-\d{2}$/.test(parsed.datePrefix)) return boundMs(parsed.datePrefix, { now, timeZone, edge })
    if (parsed.datePrefix && /^\d{4}$/.test(parsed.datePrefix)) return boundMs(parsed.datePrefix, { now, timeZone, edge })
  }
  throw timelineError('INVALID_RECALL_ARGUMENT', `cannot parse timeline bound: ${text}`)
}

export function resolveTimelineRange({ from = null, to = null, now = Date.now(), timeZone = DEFAULT_TIME_ZONE } = {}) {
  const fromMs = boundMs(from, { now, timeZone, edge: 'from' })
  const toMs = boundMs(to, { now, timeZone, edge: 'to' })
  if (fromMs !== null && toMs !== null && fromMs > toMs) throw timelineError('INVALID_RECALL_ARGUMENT', 'from must not be after to')
  return { fromMs, toMs }
}

function entrySortMs(entry, timeZone = DEFAULT_TIME_ZONE) {
  // 优先事件发生日（absolute_date）：按 2026-05 查询应命中发生在 2026-05-01 的记忆，
  // 而不是讲述月 observed_at（如 2026-12）。展示口径 entryDisplayTime 同样优先 absolute_date。
  const absolute = String(entry?.absolute_date || '').trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(absolute)) {
    const ms = localDayStartMs(absolute, timeZone)
    if (Number.isFinite(ms)) return ms
  } else if (/^\d{4}-\d{2}$/.test(absolute)) {
    const ms = localDayStartMs(`${absolute}-01`, timeZone)
    if (Number.isFinite(ms)) return ms
  }
  for (const key of ['event_time', 'observed_at', 'createdAt', 'updatedAt']) {
    const ms = Date.parse(String(entry?.[key] || ''))
    if (Number.isFinite(ms)) return ms
  }
  return null
}

// 原话证据补充 speakerId 边界：同一库未分 channelId 的不同私聊用户不能互读原话。
function speakerContextVisible(recordSpeaker, recordContext, binding) {
  const sessionContext = binding?.memoryContext || {}
  const contextSpeaker = recordContext?.speakerId
  const scopedContextSpeaker = contextSpeaker && !['user', 'assistant', 'tool'].includes(String(contextSpeaker))
  if (scopedContextSpeaker && String(contextSpeaker) !== String(sessionContext.speakerId || '')) return false
  const external = recordSpeaker && !['user', 'assistant', 'tool'].includes(String(recordSpeaker))
  if (external && String(recordSpeaker) !== String(sessionContext.speakerId || '')) return false
  return true
}

function entryDisplayTime(entry, sortMs) {
  if (entry?.absolute_date) {
    const precision = entry.date_precision || 'day'
    if (precision === 'day') return String(entry.absolute_date)
    if (precision === 'month' || precision === 'year') return String(entry.absolute_date).slice(0, precision === 'month' ? 7 : 4)
  }
  for (const key of ['observed_at', 'event_time', 'createdAt']) {
    const raw = entry?.[key]
    if (raw && Number.isFinite(Date.parse(String(raw)))) return new Date(Date.parse(String(raw))).toISOString()
  }
  return sortMs !== null ? new Date(sortMs).toISOString() : null
}

function topicMatcher(topic) {
  const raw = String(topic ?? '').trim()
  if (!raw) return () => true
  const normalized = raw.normalize('NFKC').toLowerCase()
  const tokens = normalized.split(/\s+/).filter(Boolean)
  return (title, content) => {
    const hay = `${title || ''}\n${content || ''}`.normalize('NFKC').toLowerCase()
    return tokens.every(token => hay.includes(token))
  }
}

function encodeCursor(offset, revision) {
  return Buffer.from(JSON.stringify({ o: offset, r: revision }), 'utf8').toString('base64url')
}

function decodeCursor(cursor) {
  if (typeof cursor !== 'string' || !cursor) throw timelineError('INVALID_RECALL_ARGUMENT', 'invalid timeline cursor')
  let value
  try { value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) } catch {
    throw timelineError('INVALID_RECALL_ARGUMENT', 'invalid timeline cursor')
  }
  if (!value || !Number.isSafeInteger(value.o) || value.o < 0 || typeof value.r !== 'string' || !value.r) {
    throw timelineError('INVALID_RECALL_ARGUMENT', 'invalid timeline cursor')
  }
  return { offset: value.o, revision: value.r }
}

function scopeLabelOf(scope, libraryId) {
  if (scope === 'global') return 'global'
  const name = libraryId ? (getLibrary(libraryId)?.name || libraryId) : 'private'
  return `private:${name}`
}

/**
 * 读一页时间线骨架。
 * @param {object} input
 */
export function timelineRecall({
  exec, scope = 'private', libraryId = null, from = null, to = null, topic = null,
  limit = 20, cursor = null, includeEvidence = false, now = Date.now(), timeZone = DEFAULT_TIME_ZONE,
} = {}) {
  if (!['private', 'global'].includes(scope)) throw timelineError('INVALID_RECALL_ARGUMENT', 'scope must be private or global')
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw timelineError('INVALID_RECALL_ARGUMENT', 'limit must be an integer in 1..100')
  if (topic !== null && topic !== undefined && (typeof topic !== 'string' || topic.length > 200)) throw timelineError('INVALID_RECALL_ARGUMENT', 'topic must be a string up to 200 characters')
  if (typeof includeEvidence !== 'boolean') throw timelineError('INVALID_RECALL_ARGUMENT', 'includeEvidence must be boolean')
  const { fromMs, toMs } = resolveTimelineRange({ from, to, now, timeZone })
  const binding = peekBinding(exec)
  const sessionId = sessionIdOf(exec)
  const settings = getSettings()
  const matchesTopic = topicMatcher(topic)
  const rows = []
  let revisionParts = []
  let selectedLibraryId = null
  let indexForRevision = null

  if (scope === 'private') {
    if (!binding?.libraryId) throw timelineError('MEMORY_NOT_AVAILABLE', 'this conversation has no bound private memory library')
    if (effectiveScope(binding).useLibrary !== true) throw timelineError('MEMORY_NOT_AVAILABLE', 'private memory is turned off for this conversation')
    let targetLibraryId = binding.libraryId
    if (libraryId) {
      if (libraryId !== binding.libraryId) {
        const allowed = memorySourcesFor(binding, domainOf(binding), settings)
        if (!allowed.some(source => source.libraryId === libraryId)) throw timelineError('MEMORY_LIBRARY_FORBIDDEN', 'that library is outside this conversation\'s allowed library set')
      }
      targetLibraryId = libraryId
    }
    try { assertLibraryAccess(getLibrary(targetLibraryId), binding) } catch {
      throw timelineError('MEMORY_LIBRARY_FORBIDDEN', 'that library is outside this conversation\'s allowed library set')
    }
    selectedLibraryId = targetLibraryId
    const index = loadPrivateIndex(targetLibraryId)
    indexForRevision = index
    const inDomain = privateDomainFilter({ binding, libraryId: targetLibraryId, primary: targetLibraryId === binding.libraryId })
    const label = scopeLabelOf('private', targetLibraryId)
    for (const [id, entry] of Object.entries(index.entries || {})) {
      if (!entry) continue
      if (!isMemoryEligible(entry, { automatic: false, now })) continue
      if (!visibleToSession(entry, sessionId, binding)) continue
      if (!inDomain(entry)) continue
      if (!matchesTopic(entry.title, entry.content)) continue
      const sortMs = entrySortMs(entry, timeZone)
      if (sortMs === null) { if (fromMs !== null || toMs !== null) continue }
      else {
        if (fromMs !== null && sortMs < fromMs) continue
        if (toMs !== null && sortMs > toMs) continue
      }
      rows.push({
        kind: 'memory', sortMs: sortMs ?? Number.POSITIVE_INFINITY, time: entryDisplayTime(entry, sortMs),
        id, title: redactSecrets(entry.title || entry.description || '') || '(untitled)',
        sourceKind: entry.source_kind || entry.source || 'inferred', layer: entry.layer || 'long_term',
        scopeLabel: label, hasBody: true, datePrecision: entry.date_precision || (entry.absolute_date ? 'day' : null),
        status: entry.status || 'active', visibility: entry.visibility || 'shared', disclosure: entry.disclosure || 'can_tell',
        ...(targetLibraryId !== binding.libraryId ? { libraryId: targetLibraryId } : {}),
      })
    }
    if (includeEvidence) {
      let evItems = []
      let evErrors = []
      try {
        let c = null
        for (let page = 0; page < 20; page += 1) {
          const result = listEvidence(targetLibraryId, {
            from: fromMs !== null ? new Date(fromMs).toISOString() : null,
            to: toMs !== null ? new Date(toMs).toISOString() : null,
            limit: 500, cursor: c, scopeContext: binding.memoryContext || null,
          })
          evItems.push(...(result.items || []))
          evErrors = [...evErrors, ...(result.errors || [])]
          if (!result.nextCursor) break
          c = result.nextCursor
        }
      } catch (error) {
        evErrors.push(String(error?.code || error?.message || 'evidence-read-failed'))
      }
      const evLabel = scopeLabelOf('private', targetLibraryId)
      for (const record of evItems) {
        if (!record || record.hidden === true) continue
        if (!speakerContextVisible(record.speakerId, record.context, binding)) continue
        if (!matchesTopic('', record.text)) continue
        const sortMs = Date.parse(record.at || '')
        if (!Number.isFinite(sortMs)) continue
        if (fromMs !== null && sortMs < fromMs) continue
        if (toMs !== null && sortMs > toMs) continue
        rows.push({
          kind: 'evidence', sortMs, time: new Date(sortMs).toISOString(), id: record.ev,
          title: `原话·${record.role}`, sourceKind: record.source || record.role || 'user', layer: 'evidence',
          scopeLabel: evLabel, hasBody: true, role: record.role, speakerId: record.speakerId || null,
          preview: redactSecrets(record.text || '').slice(0, 120),
        })
      }
      const manifest = getEvidenceManifest(targetLibraryId)
      revisionParts.push(`ev:${manifest?.updatedAt || 'none'}:${manifest?.segments?.length || 0}:${evErrors.length}`)
    }
  } else {
    if (!binding) throw timelineError('MEMORY_NOT_AVAILABLE', 'no bound session for global timeline')
    if (effectiveScope(binding).useGlobal !== true) throw timelineError('MEMORY_NOT_AVAILABLE', 'global memory is turned off for this conversation')
    const index = loadGlobalIndex()
    indexForRevision = index
    const label = scopeLabelOf('global', null)
    for (const [id, entry] of Object.entries(index.entries || {})) {
      if (!entry) continue
      if (!isMemoryEligible(entry, { automatic: true, now })) continue
      // Match global exact reads. A timeline topic filters rows without granting disclosure.
      if (!isDisclosureEligible(entry, { automatic: true })) continue
      if (!visibleToSession(entry, sessionId, binding)) continue
      if (!appliesToDomain(entry, binding)) continue
      if (!matchesTopic(entry.title, entry.content)) continue
      const sortMs = entrySortMs(entry, timeZone)
      if (sortMs === null) { if (fromMs !== null || toMs !== null) continue }
      else {
        if (fromMs !== null && sortMs < fromMs) continue
        if (toMs !== null && sortMs > toMs) continue
      }
      rows.push({
        kind: 'global', sortMs: sortMs ?? Number.POSITIVE_INFINITY, time: entryDisplayTime(entry, sortMs),
        id, title: redactSecrets(entry.title || entry.description || '') || '(untitled)',
        sourceKind: entry.source_kind || entry.source || 'inferred', layer: entry.layer || 'long_term',
        scopeLabel: label, hasBody: true, datePrecision: entry.date_precision || (entry.absolute_date ? 'day' : null),
        status: entry.status || 'active',
      })
    }
  }
  rows.sort((a, b) => (a.sortMs === b.sortMs ? a.id.localeCompare(b.id) : (a.sortMs < b.sortMs ? -1 : 1)))
  const baseRevision = indexForRevision
    ? (indexReadRevision(indexForRevision) || indexDataRevision(indexForRevision) || `${Object.keys(indexForRevision.entries || {}).length}`)
    : 'none'
  const revision = crypto.createHash('sha256')
    .update(JSON.stringify([scope, selectedLibraryId, baseRevision, fromMs, toMs, topic || '', includeEvidence, revisionParts]))
    .digest('hex')
  let offset = 0
  if (cursor !== null && cursor !== undefined && cursor !== '') {
    const decoded = decodeCursor(cursor)
    if (decoded.revision !== revision) throw timelineError('MEMORY_CHANGED', 'timeline changed between pages; restart from the first page')
    offset = decoded.offset
  }
  const total = rows.length
  const page = rows.slice(offset, offset + limit).map((row) => {
    const { sortMs, ...rest } = row
    return rest
  })
  const nextCursor = offset + page.length < total ? encodeCursor(offset + page.length, revision) : null
  return {
    scope, libraryId: selectedLibraryId, items: page, total, nextCursor, revision,
    filters: { from: from ?? null, to: to ?? null, topic: topic ?? null, limit, includeEvidence },
  }
}

export function readEvidenceForTool({ exec, id, libraryId = null } = {}) {
  if (typeof id !== 'string' || !/^e-[0-9a-f]{16}$/.test(id)) throw timelineError('INVALID_RECALL_ARGUMENT', 'evidence id must look like e-0123456789abcdef')
  const binding = peekBinding(exec)
  if (!binding?.libraryId || effectiveScope(binding).useLibrary !== true) throw timelineError('MEMORY_NOT_AVAILABLE', 'private memory is turned off for this conversation')
  const targetLibraryId = libraryId || binding.libraryId
  if (targetLibraryId !== binding.libraryId) {
    const allowed = memorySourcesFor(binding, domainOf(binding), getSettings())
    if (!allowed.some(source => source.libraryId === targetLibraryId)) throw timelineError('MEMORY_LIBRARY_FORBIDDEN', 'that library is outside this conversation\'s allowed library set')
  }
  try { assertLibraryAccess(getLibrary(targetLibraryId), binding) } catch {
    throw timelineError('MEMORY_LIBRARY_FORBIDDEN', 'that library is outside this conversation\'s allowed library set')
  }
  const record = getEvidence(targetLibraryId, id, { includeHidden: false })
  if (!record) throw timelineError('MEMORY_NOT_FOUND', 'that evidence is no longer available')
  if (!contextVisible(record.context, binding.memoryContext) || !speakerContextVisible(record.speakerId, record.context, binding)) throw timelineError('MEMORY_NOT_READABLE', 'that evidence is outside this conversation')
  return {
    ev: record.ev, libraryId: targetLibraryId, at: record.at, role: record.role, speakerId: record.speakerId || null,
    eventId: record.eventId, sessionId: record.sessionId, turn: record.turn, source: record.source, taint: record.taint || [],
    truncated: record.truncated === true, text: redactSecrets(record.text || ''),
  }
}
