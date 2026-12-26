const IDENTITIES = ['channelId', 'speakerId', 'characterId', 'worldId', 'branchId']
const BOUNDARIES = ['channelId', 'characterId', 'worldId', 'branchId']

export function normalizeMemoryContext(value) {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('memory context must be an object')
  const result = {}
  for (const key of IDENTITIES) {
    if (value[key] === undefined || value[key] === null) continue
    if (typeof value[key] !== 'string') throw new Error(`invalid memory context ${key}`)
    const trimmed = value[key].trim()
    // 纯空白边界裁剪后为空串仍落 key 会让 contextVisible 的 `context[key]` 判假而跳过边界；
    // 一律先裁剪再判空（空串/纯空白视为未设置该边界）。
    if (!trimmed) continue
    if (trimmed.length > 128 || /[\u0000-\u001f]/.test(value[key])) throw new Error(`invalid memory context ${key}`)
    result[key] = trimmed
  }
  if (value.knownBy !== undefined) {
    if (!Array.isArray(value.knownBy) || value.knownBy.length > 30 || value.knownBy.some(id => typeof id !== 'string' || !id.trim() || id.trim().length > 128)) throw new Error('knownBy must contain at most 30 character identities')
    result.knownBy = [...new Set(value.knownBy.map(id => id.trim()))]
  }
  if (value.occurredAt !== undefined) {
    if (!Number.isFinite(Date.parse(value.occurredAt))) throw new Error('occurredAt must be an explicit ISO date/time, not a guessed scene time')
    result.occurredAt = new Date(value.occurredAt).toISOString()
  }
  return result
}

export function contextVisible(context, current) {
  if (!context) return true
  for (const key of BOUNDARIES) if (context[key] && context[key] !== current?.[key]) return false
  if (Array.isArray(context.knownBy) && context.knownBy.length && !context.knownBy.includes(current?.characterId)) return false
  return true
}

export function effectiveEntryContext(entry) {
  if (!entry || typeof entry !== 'object') return null
  const base = entry.context && typeof entry.context === 'object' && !Array.isArray(entry.context) ? entry.context : null
  const topBranch = typeof entry.branch_id === 'string' && entry.branch_id.trim() ? entry.branch_id.trim() : null
  const topKnown = Array.isArray(entry.known_by) && entry.known_by.length ? entry.known_by : null
  if (!topBranch && !topKnown) return base
  return {
    ...(base || {}),
    ...(topBranch && !base?.branchId ? { branchId: topBranch } : {}),
    ...(topKnown && !(Array.isArray(base?.knownBy) && base.knownBy.length) ? { knownBy: topKnown } : {}),
  }
}

export function sameFactContext(a, b) {
  return IDENTITIES.every(key => (a?.[key] || '') === (b?.[key] || ''))
}
