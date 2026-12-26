// 派生摘要与证据联动（纯核心，零 IO / 不改入参）：仅暴露现役 selectInjectableVersion。
//
// 关系快照（graph.js 的 relationship：revision / history / evidenceIds）在读取与注入时
// 通过 selectInjectableVersion 判定引用是否仍然有效，并在顶层失效时按 revision 回退到
// 仍通过证据校验的最新旧版本（正文与 history 永不删除）。

const DERIVED_STALE_REASON = Object.freeze({
  MISSING_EVIDENCE: 'missing-evidence',
  EVIDENCE_MISSING: 'evidence-missing',
  EVIDENCE_HIDDEN: 'evidence-hidden',
  EVIDENCE_ARCHIVED: 'evidence-archived',
  EVIDENCE_SUPERSEDED: 'evidence-superseded',
  EVIDENCE_EXPIRED: 'evidence-expired',
  EVIDENCE_SCOPE_CHANGED: 'evidence-scope-changed',
  EVIDENCE_DISCLOSURE_TIGHTENED: 'evidence-disclosure-tightened',
  EVIDENCE_DISCLOSURE_RESTRICTED: 'evidence-disclosure-restricted',
  NO_VALID_VERSION: 'no-valid-version',
})

const MEMORY_ID_RE = /^g?mem(?:[-_][A-Za-z0-9][A-Za-z0-9_-]*)?$/
const EVIDENCE_ID_RE = /^e-[0-9a-f]{16}$/
const MAX_EVIDENCE_REFS = 100
const REF_FIELDS = ['evidenceRefs', 'evidenceIds', 'evidence', 'references']
const CONTEXT_BOUNDARY_KEYS = ['channelId', 'characterId', 'worldId', 'branchId']
const DISCLOSURE_RANKS = Object.freeze({ can_tell: 0, only_if_asked: 1, never_say: 2 })

function disclosureRank(value) {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(DISCLOSURE_RANKS, value)
    ? DISCLOSURE_RANKS[value]
    : 0
}

function isObject(value) {
  return value !== null && typeof value === 'object'
}

function hasOwn(object, key) {
  return isObject(object) && Object.prototype.hasOwnProperty.call(object, key)
}

function refCandidates(ref) {
  if (typeof ref === 'string') return [ref.trim()]
  if (!isObject(ref) || Array.isArray(ref)) return []
  const out = []
  if (typeof ref.memoryId === 'string' && MEMORY_ID_RE.test(ref.memoryId.trim())) out.push(ref.memoryId.trim())
  for (const key of ['evId', 'evidenceId', 'ev']) {
    if (typeof ref[key] === 'string' && EVIDENCE_ID_RE.test(ref[key].trim())) out.push(ref[key].trim())
  }
  if (typeof ref.id === 'string') {
    const id = ref.id.trim()
    if (MEMORY_ID_RE.test(id) || EVIDENCE_ID_RE.test(id)) out.push(id)
  }
  return out
}

function normalizeEvidenceRefs(refs) {
  const memoryIds = []
  const evidenceIds = []
  const seenMemory = new Set()
  const seenEvidence = new Set()
  let total = 0
  const list = Array.isArray(refs) ? refs : (refs === undefined || refs === null ? [] : [refs])
  for (const ref of list) {
    if (total >= MAX_EVIDENCE_REFS) break
    for (const id of refCandidates(ref)) {
      if (total >= MAX_EVIDENCE_REFS) break
      if (MEMORY_ID_RE.test(id)) {
        if (seenMemory.has(id)) continue
        seenMemory.add(id)
        memoryIds.push(id)
        total += 1
      } else if (EVIDENCE_ID_RE.test(id)) {
        if (seenEvidence.has(id)) continue
        seenEvidence.add(id)
        evidenceIds.push(id)
        total += 1
      }
    }
  }
  return { memoryIds, evidenceIds }
}

function collectDerivedRefs(derived) {
  if (!isObject(derived)) return { memoryIds: [], evidenceIds: [] }
  const combined = []
  for (const key of REF_FIELDS) {
    const value = derived[key]
    if (!Array.isArray(value)) continue
    for (const item of value) combined.push(item)
  }
  return normalizeEvidenceRefs(combined)
}

function entriesTable(entries) {
  if (!isObject(entries)) return {}
  if (entries instanceof Map) return entries
  if (isObject(entries.entries) && !(entries.entries instanceof Map) && !Array.isArray(entries.entries)) return entries.entries
  if (entries.entries instanceof Map) return entries.entries
  return entries
}

function lookupEntry(table, id) {
  if (table instanceof Map) return table.get(id)
  if (!isObject(table)) return undefined
  return hasOwn(table, id) ? table[id] : undefined
}

function normalizeKnownBy(value) {
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter(item => typeof item === 'string' && item))].sort()
}

function sameStringArray(a, b) {
  return a.length === b.length && a.every((value, index) => value === b[index])
}

function scopeChanged(previous, current) {
  const before = isObject(previous?.context) ? previous.context : {}
  const after = isObject(current?.context) ? current.context : {}
  for (const key of CONTEXT_BOUNDARY_KEYS) {
    if ((before[key] ?? '') !== (after[key] ?? '')) return true
  }
  const beforeKnownBy = Array.isArray(before.knownBy) ? before.knownBy : previous?.knownBy
  const afterKnownBy = Array.isArray(after.knownBy) ? after.knownBy : current?.knownBy
  if (!sameStringArray(normalizeKnownBy(beforeKnownBy), normalizeKnownBy(afterKnownBy))) return true
  if ((previous?.scopeKey ?? null) !== (current?.scopeKey ?? null)) return true
  return false
}

function disclosureTightened(previous, current) {
  if (disclosureRank(current?.disclosure) > disclosureRank(previous?.disclosure)) return true
  if (previous?.visibility !== 'secret' && current?.visibility === 'secret') return true
  return false
}

function derivedScopeMismatch(derived, entry) {
  if (!isObject(derived) || !isObject(entry)) return false
  if (derived.scopeKey !== undefined && derived.scopeKey !== null
    && entry.scopeKey !== undefined && entry.scopeKey !== null
    && String(derived.scopeKey) !== String(entry.scopeKey)) return true
  const expected = derived.context
  if (!isObject(expected) || Array.isArray(expected)) return false
  const hasContextShape = CONTEXT_BOUNDARY_KEYS.some(key => expected[key] !== undefined) || Array.isArray(expected.knownBy)
  if (!hasContextShape) return false
  const actual = isObject(entry.context) ? entry.context : {}
  for (const key of CONTEXT_BOUNDARY_KEYS) {
    if ((expected[key] ?? '') !== (actual[key] ?? '')) return true
  }
  const expectedKnownBy = normalizeKnownBy(expected.knownBy)
  const actualKnownBy = normalizeKnownBy(Array.isArray(actual.knownBy) ? actual.knownBy : entry.knownBy)
  if (actualKnownBy.length > 0) {
    if (expectedKnownBy.length === 0) return true
    if (expectedKnownBy.some(id => !actualKnownBy.includes(id))) return true
  }
  return false
}

function toNowMs(now) {
  if (typeof now === 'number' && Number.isFinite(now)) return now
  if (now instanceof Date) {
    const at = now.getTime()
    if (Number.isFinite(at)) return at
  }
  if (typeof now === 'string') {
    const at = Date.parse(now)
    if (Number.isFinite(at)) return at
  }
  return Date.now()
}

function memoryRefReason({ entry, previous, derived, automatic, nowMs }) {
  if (!isObject(entry)) return DERIVED_STALE_REASON.MISSING_EVIDENCE
  if (entry.hidden === true) return DERIVED_STALE_REASON.EVIDENCE_HIDDEN
  if (entry.deleted === true) return DERIVED_STALE_REASON.EVIDENCE_ARCHIVED
  const status = entry.status
  if (status === 'archived' || status === 'deleted') return DERIVED_STALE_REASON.EVIDENCE_ARCHIVED
  if (status === 'superseded') return DERIVED_STALE_REASON.EVIDENCE_SUPERSEDED
  if (status !== undefined && status !== null && status !== 'active') return `evidence-${status}`
  if (entry.expired === true) return DERIVED_STALE_REASON.EVIDENCE_EXPIRED
  if (typeof entry.expiresAt === 'string') {
    const expiresAt = Date.parse(entry.expiresAt)
    if (Number.isFinite(expiresAt) && expiresAt <= nowMs) return DERIVED_STALE_REASON.EVIDENCE_EXPIRED
  }
  if (isObject(previous)) {
    if (scopeChanged(previous, entry)) return DERIVED_STALE_REASON.EVIDENCE_SCOPE_CHANGED
    if (disclosureTightened(previous, entry)) return DERIVED_STALE_REASON.EVIDENCE_DISCLOSURE_TIGHTENED
  }
  if (derivedScopeMismatch(derived, entry)) return DERIVED_STALE_REASON.EVIDENCE_SCOPE_CHANGED
  if (automatic) {
    if (entry.visibility === 'secret') return DERIVED_STALE_REASON.EVIDENCE_HIDDEN
    if (entry.disclosure === 'never_say') return DERIVED_STALE_REASON.EVIDENCE_DISCLOSURE_RESTRICTED
  }
  return null
}

function evidenceRefReason(id, evidenceCheck) {
  let result
  try {
    result = evidenceCheck(id)
  } catch {
    result = undefined
  }
  if (result === true) return null
  if (!result) return DERIVED_STALE_REASON.EVIDENCE_MISSING
  if (typeof result === 'object') {
    if (result.hidden === true) return DERIVED_STALE_REASON.EVIDENCE_HIDDEN
    if (result.exists === false || result.missing === true || result.deleted === true) return DERIVED_STALE_REASON.EVIDENCE_MISSING
  }
  return null
}

function checkDerivedValidity({
  derived,
  entries = {},
  evidenceExists = () => true,
  automatic = false,
  now = Date.now(),
  previousEntries = null,
} = {}) {
  const refs = collectDerivedRefs(derived)
  const invalidRefs = []
  if (!refs.memoryIds.length && !refs.evidenceIds.length) {
    return { valid: true, stale: false, reason: null, invalidRefs }
  }
  const table = entriesTable(entries)
  const previousTable = previousEntries ? entriesTable(previousEntries) : null
  const nowMs = toNowMs(now)
  const evidenceCheck = typeof evidenceExists === 'function' ? evidenceExists : () => true
  for (const id of refs.memoryIds) {
    const entry = lookupEntry(table, id)
    const previous = previousTable ? lookupEntry(previousTable, id) : undefined
    const reason = memoryRefReason({ entry, previous, derived, automatic, nowMs })
    if (reason) invalidRefs.push({ kind: 'memory', id, reason })
  }
  for (const id of refs.evidenceIds) {
    const reason = evidenceRefReason(id, evidenceCheck)
    if (reason) invalidRefs.push({ kind: 'evidence', id, reason })
  }
  const valid = invalidRefs.length === 0
  return { valid, stale: !valid, reason: valid ? null : invalidRefs[0].reason, invalidRefs }
}

function comparableNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const number = Number(value)
    if (Number.isFinite(number)) return number
  }
  return null
}

function compareDigitChunks(left, right) {
  const a = left.replace(/^0+(?=\d)/, '')
  const b = right.replace(/^0+(?=\d)/, '')
  if (a.length !== b.length) return a.length < b.length ? -1 : 1
  return a < b ? -1 : a > b ? 1 : 0
}

function naturalCompare(left, right) {
  const a = String(left)
  const b = String(right)
  const aParts = a.match(/\d+|\D+/g) || []
  const bParts = b.match(/\d+|\D+/g) || []
  const length = Math.max(aParts.length, bParts.length)
  for (let index = 0; index < length; index += 1) {
    const x = aParts[index]
    const y = bParts[index]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const xNumeric = /^\d+$/.test(x)
    const yNumeric = /^\d+$/.test(y)
    if (xNumeric && yNumeric) {
      const order = compareDigitChunks(x, y)
      if (order !== 0) return order
    } else if (x !== y) {
      return x < y ? -1 : 1
    }
  }
  return 0
}

function compareRevisionValues(left, right) {
  const a = comparableNumber(left)
  const b = comparableNumber(right)
  if (a !== null && b !== null) return a < b ? -1 : a > b ? 1 : 0
  return naturalCompare(left, right)
}

function versionHasOwnRefs(version) {
  return REF_FIELDS.some(key => Array.isArray(version?.[key]))
}

function versionView(derived, version) {
  const view = { ...derived, ...version }
  if (versionHasOwnRefs(version)) {
    for (const key of REF_FIELDS) {
      if (!(key in version) || !Array.isArray(version[key])) delete view[key]
    }
  } else {
    for (const key of REF_FIELDS) {
      if (!Array.isArray(derived?.[key])) delete view[key]
    }
  }
  return view
}

function versionsOf(derived) {
  if (Array.isArray(derived?.versions) && derived.versions.length) {
    return derived.versions.filter(version => isObject(version))
  }
  if (Array.isArray(derived?.history)) return derived.history.filter(version => isObject(version))
  return []
}

function sortKeyForVersion(version, index) {
  const revision = version?.revision
  if (typeof revision === 'number' && Number.isFinite(revision)) return revision
  if (typeof revision === 'string' && revision.trim() !== '') return revision
  return index + 1
}

/**
 * 在当前版本失效时挑选可注入的版本。
 *
 * 顶层派生对象有效 → 直接用顶层；顶层失效 → 在所有版本中按 revision 从高到低
 * 找第一条仍通过证据校验的版本回退（返回副本）；一个都没有 → injectable:false。
 *
 * @param {object} derived
 * @param {object} [context] （entries / evidenceExists / automatic / now / previousEntries）
 * @returns {{injectable: boolean, stale: boolean, fallback: boolean, activeVersion: object|null, activeRevision: any, reason: string|null}}
 */
export function selectInjectableVersion(derived, context = {}) {
  const options = isObject(context) ? context : {}
  const versions = versionsOf(derived)
  const sorted = versions
    .map((version, index) => ({ version, index, key: sortKeyForVersion(version, index) }))
    .sort((a, b) => {
      const order = compareRevisionValues(b.key, a.key)
      return order !== 0 ? order : b.index - a.index
    })
  const topCheck = checkDerivedValidity({ ...options, derived })
  const topRevision = derived?.revision !== undefined && derived?.revision !== null
    ? derived.revision
    : (sorted.length ? (sorted[0].version.revision !== undefined && sorted[0].version.revision !== null ? sorted[0].version.revision : sorted[0].key) : null)
  if (topCheck.valid) {
    return {
      injectable: true,
      stale: false,
      fallback: false,
      activeVersion: derived,
      activeRevision: topRevision,
      reason: null,
    }
  }
  for (const candidate of sorted) {
    const view = versionView(derived, candidate.version)
    const check = checkDerivedValidity({ ...options, derived: view })
    if (!check.valid) continue
    const activeRevision = candidate.version.revision !== undefined && candidate.version.revision !== null
      ? candidate.version.revision
      : candidate.key
    return {
      injectable: true,
      stale: true,
      fallback: true,
      activeVersion: { ...candidate.version },
      activeRevision,
      reason: topCheck.reason,
    }
  }
  return {
    injectable: false,
    stale: true,
    fallback: false,
    activeVersion: null,
    activeRevision: null,
    reason: DERIVED_STALE_REASON.NO_VALID_VERSION,
  }
}
