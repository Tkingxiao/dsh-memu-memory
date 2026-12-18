// 派生摘要与证据联动（纯核心，零 IO / 不改入参）。
//
// 关系快照（graph.js 的 relationship：revision / history / evidenceIds）、全局
// curator 摘要（global index entry：evidence / evidenceRefs / versions）以及
// absorb 合并稿，都可以复用同一套失效判定：
//   - 被引用的私有 / 全局记忆条目仍然存在、是 active 且未被隐藏；
//   - 被引用的 evidence ledger 记录仍存在且未 hidden；
//   - 生成摘要时的 scope / context / knownBy / disclosure / visibility 没有收紧；
//   - 旧版本只有在自身仍通过校验时才能作为注入回退（正文与 history 永不删除）。
//
// 本模块不碰盘、不修改任何入参：所有「更新」都返回新对象，由调用方决定何时落盘。
// 存储层继续使用原有字段；这里只追加 stale / staleReason / staleAt / invalidRefs /
// injectable / activeRevision / fallback / activeVersion 这些派生状态字段。

/** 失效 / 注入状态的原因常量（同时用于 check、select、recomputeGuard）。 */
export const DERIVED_STALE_REASON = Object.freeze({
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
  REVISION_MISMATCH: 'revision-mismatch',
  STALE_CANDIDATE: 'stale-candidate',
  OK: 'ok',
})

// 记忆条目 id：私有 mem-... / 全局 gmem-...（测试夹具里也出现 mem-free 这种写法）。
const MEMORY_ID_RE = /^g?mem(?:[-_][A-Za-z0-9][A-Za-z0-9_-]*)?$/
// 证据 id：与 lib/evidence.js 的 EV_RE 一致，小写十六进制。
const EVIDENCE_ID_RE = /^e-[0-9a-f]{16}$/

// 引用总量上限（记忆 + 证据去重后合计）。
const MAX_EVIDENCE_REFS = 100

// 摘要对象上可能承载证据引用的字段（按出现顺序收集后再统一归一化）。
const REF_FIELDS = ['evidenceRefs', 'evidenceIds', 'evidence', 'references']

// 与 lib/context.js 的 BOUNDARIES 一致：这些键变化会改变可见会话范围。
const CONTEXT_BOUNDARY_KEYS = ['channelId', 'characterId', 'worldId', 'branchId']

// 披露口径的严格程度：can_tell < only_if_asked < never_say。
const DISCLOSURE_RANKS = Object.freeze({ can_tell: 0, only_if_asked: 1, never_say: 2 })

/**
 * 披露口径等级。缺省 / 未知值按 can_tell（0）处理，兼容旧数据。
 * @param {unknown} value
 * @returns {number}
 */
export function disclosureRank(value) {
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

// 从单个引用里提取候选 id 字符串。字段语义优先于内容猜测：
//   memoryId 只接受记忆 id；evId / evidenceId / ev 只接受证据 id；id 两者都认。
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

/**
 * 归一化证据引用。
 *
 * 接受字符串或对象：`{scope?, libraryId?, id}`、`{memoryId}`、`{evId}` /
 * `{evidenceId}` / `{ev}`。字符串与 `id` 按格式区分：`mem-...` / `gmem-...`
 * 是记忆 id，`e-[0-9a-f]{16}` 是证据 id。无效值直接忽略，不抛错；按首次出现
 * 顺序去重，去重后的总条数封顶 100。
 *
 * @param {unknown} refs 数组或单个引用
 * @returns {{memoryIds: string[], evidenceIds: string[]}}
 */
export function normalizeEvidenceRefs(refs) {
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

// 收集派生对象顶层的所有证据引用并归一化。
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

// 条目表可能是 `index.entries` 本身，也可能直接传入整个索引 `{ entries: {...} }`，
// 还可能是 Map。统一成可直接查的表。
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

function copyTableWith(table, id, entry, remove) {
  if (table instanceof Map) {
    const next = new Map(table)
    if (remove) next.delete(id)
    else next.set(id, entry)
    return next
  }
  const next = { ...(isObject(table) ? table : {}) }
  if (remove) delete next[id]
  else next[id] = entry
  return next
}

function normalizeKnownBy(value) {
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter(item => typeof item === 'string' && item))].sort()
}

function sameStringArray(a, b) {
  return a.length === b.length && a.every((value, index) => value === b[index])
}

// 对比生成摘要时记录的条目与当前条目：边界键 / knownBy / scopeKey 是否变化。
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

// 披露是否收紧：口径等级上升，或 visibility 从非 secret 变成 secret。
function disclosureTightened(previous, current) {
  if (disclosureRank(current?.disclosure) > disclosureRank(previous?.disclosure)) return true
  if (previous?.visibility !== 'secret' && current?.visibility === 'secret') return true
  return false
}

// 派生对象自身携带的 scope / context 约束是否仍与当前条目兼容。
// 只认明确的 context 形状（边界键或 knownBy 数组），避免误伤普通 context 字符串。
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
  // 派生对象面向的 knownBy 受众必须仍被当前条目的受众覆盖；条目受众收紧即失效。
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

function toIso(now) {
  return new Date(toNowMs(now)).toISOString()
}

// 单个记忆引用条目是否仍可作为证据；返回 null 表示有效，否则返回失效原因。
function memoryRefReason({ id, entry, previous, derived, automatic, nowMs }) {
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
  // 与生成摘要时的快照比较：scope / 披露只允许放宽，收紧或改动即失效。
  if (isObject(previous)) {
    if (scopeChanged(previous, entry)) return DERIVED_STALE_REASON.EVIDENCE_SCOPE_CHANGED
    if (disclosureTightened(previous, entry)) return DERIVED_STALE_REASON.EVIDENCE_DISCLOSURE_TIGHTENED
  }
  if (derivedScopeMismatch(derived, entry)) return DERIVED_STALE_REASON.EVIDENCE_SCOPE_CHANGED
  // 自动注入面对 secret / never_say 不可用；显式召回（automatic=false）仍可读取。
  if (automatic) {
    if (entry.visibility === 'secret') return DERIVED_STALE_REASON.EVIDENCE_HIDDEN
    if (entry.disclosure === 'never_say') return DERIVED_STALE_REASON.EVIDENCE_DISCLOSURE_RESTRICTED
  }
  return null
}

// 单个证据 ledger 引用的存在性判定；evidenceExists 可返回布尔或记录对象。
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

/**
 * 检查派生摘要当前是否仍然有效。
 *
 * 没有任何可识别引用（包括只有旧式 quote 的 `evidence`）时按旧数据放行：
 * `{valid:true, stale:false, reason:null, invalidRefs:[]}`。只要有引用无效，
 * `reason` 取第一条无效引用的原因，`invalidRefs` 逐条列出。
 *
 * @param {object} args
 * @param {object} args.derived 关系快照 / 全局摘要 / absorb 合并稿等派生对象
 * @param {object|Map} [args.entries] 当前条目表（可直接传索引 `{entries}`）
 * @param {(id: string) => (boolean|{hidden?: boolean, exists?: boolean, missing?: boolean}|null|undefined)} [args.evidenceExists]
 * @param {boolean} [args.automatic=false] 自动注入面（secret / never_say 不可用）
 * @param {number|string|Date} [args.now=Date.now()]
 * @param {object|Map|null} [args.previousEntries] 生成摘要时的条目快照（用于发现 scope / 披露收紧）
 * @returns {{valid: boolean, stale: boolean, reason: string|null, invalidRefs: Array<{kind: 'memory'|'evidence', id: string, reason: string}>}}
 */
export function checkDerivedValidity({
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
    const reason = memoryRefReason({ id, entry, previous, derived, automatic, nowMs })
    if (reason) invalidRefs.push({ kind: 'memory', id, reason })
  }
  for (const id of refs.evidenceIds) {
    const reason = evidenceRefReason(id, evidenceCheck)
    if (reason) invalidRefs.push({ kind: 'evidence', id, reason })
  }
  const valid = invalidRefs.length === 0
  return { valid, stale: !valid, reason: valid ? null : invalidRefs[0].reason, invalidRefs }
}

// 数字（含纯数字字符串）按数值比较；否则按自然字符串序（rev-9 < rev-10，ISO 时间戳字典序一致）。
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

function revisionsEqual(left, right) {
  const a = comparableNumber(left)
  const b = comparableNumber(right)
  if (a !== null && b !== null) return a === b
  return String(left) === String(right)
}

function expectedMatchesRevision(existingRevision, expectedRevision) {
  const existingMissing = existingRevision === undefined || existingRevision === null
  const expectedMissing = expectedRevision === undefined || expectedRevision === null
  if (existingMissing) {
    if (expectedMissing) return true
    // 没有 revision 的旧对象等价于 revision 0。
    return comparableNumber(expectedRevision) === 0
  }
  if (expectedMissing) return false
  return revisionsEqual(existingRevision, expectedRevision)
}

function versionHasOwnRefs(version) {
  return REF_FIELDS.some(key => Array.isArray(version?.[key]))
}

// 版本缺少自身引用时继承当前派生对象的引用；有自身引用时只使用它自己的那几组，
// 避免与顶层字段合并出错误的引用并集。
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
  // 关系快照的 history 没有 revision 字段：按历史顺序（旧 -> 新）合成序号。
  return index + 1
}

/**
 * 在当前版本失效时挑选可注入的版本。
 *
 * 顶层派生对象有效 → 直接用顶层；顶层失效 → 在所有版本中按 revision 从高到低
 * 找第一条仍通过 checkDerivedValidity 的版本回退（返回副本）；一个都没有 →
 * injectable:false。整个过程不删除正文、版本数组或 history。
 *
 * @param {object} derived
 * @param {object} [context] 与 checkDerivedValidity 相同的选项（entries / evidenceExists / automatic / now / previousEntries）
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

/**
 * 应用一次失效 / 恢复复评，返回带派生状态字段的新对象（不改入参）。
 *
 * - 有效：stale=false、staleReason/staleAt 清空（null）、invalidRefs=[]、injectable=true；
 * - 失效但有可用旧版：stale=true、fallback=true、activeVersion 为旧版副本；
 * - 完全不可注入：injectable=false、activeVersion 被清掉。
 * 原对象的正文、versions、history 等字段原样保留。
 *
 * @param {object} derived
 * @param {object} [context] 与 selectInjectableVersion 相同
 * @returns {object}
 */
export function applyDerivedInvalidation(derived, context = {}) {
  const options = isObject(context) ? context : {}
  const check = checkDerivedValidity({ ...options, derived })
  const selection = selectInjectableVersion(derived, options)
  const base = isObject(derived) ? derived : {}
  const next = { ...base }
  delete next.activeVersion
  next.stale = selection.stale
  next.staleReason = selection.stale ? (check.reason || selection.reason || null) : null
  next.staleAt = selection.stale ? toIso(options.now) : null
  next.invalidRefs = check.invalidRefs
  next.injectable = selection.injectable
  next.activeRevision = selection.activeRevision
  next.fallback = selection.fallback === true
  if (selection.fallback && selection.activeVersion) next.activeVersion = selection.activeVersion
  return next
}

function changeRefs(change) {
  if (!isObject(change)) return { memoryIds: [], evidenceIds: [] }
  const combined = []
  for (const key of ['memoryId', 'memoryIds', 'evidenceId', 'evidenceIds']) {
    const value = change[key]
    if (value === undefined || value === null) continue
    if (Array.isArray(value)) combined.push(...value)
    else combined.push(value)
  }
  return normalizeEvidenceRefs(combined)
}

function sameDerivedScope(change, derived) {
  if (change?.scopeKey !== undefined && change?.scopeKey !== null
    && derived?.scopeKey !== undefined && derived?.scopeKey !== null
    && String(change.scopeKey) !== String(derived.scopeKey)) return false
  if (change?.libraryId !== undefined && change?.libraryId !== null
    && derived?.libraryId !== undefined && derived?.libraryId !== null
    && String(change.libraryId) !== String(derived.libraryId)) return false
  return true
}

// change 自带的 entry / previousEntry / evidence 状态叠加到调用方上下文上，
// 生成一份新的有效上下文（不修改原 context）。
function effectiveContextForChange(change, context) {
  const options = isObject(context) ? { ...context } : {}
  const info = isObject(change) ? change : {}
  const memoryId = typeof info.memoryId === 'string' ? info.memoryId : null
  let entries = entriesTable(options.entries ?? {})
  let previousEntries = options.previousEntries ? entriesTable(options.previousEntries) : null
  if (memoryId) {
    if (hasOwn(info, 'entry')) {
      entries = info.entry === null || info.entry === undefined
        ? copyTableWith(entries, memoryId, undefined, true)
        : copyTableWith(entries, memoryId, info.entry, false)
    } else if (info.type === 'delete' || info.deleted === true) {
      entries = copyTableWith(entries, memoryId, undefined, true)
    }
    if (hasOwn(info, 'previousEntry')) {
      const prior = previousEntries ?? {}
      previousEntries = info.previousEntry === null || info.previousEntry === undefined
        ? copyTableWith(prior, memoryId, undefined, true)
        : copyTableWith(prior, memoryId, info.previousEntry, false)
    }
    if (hasOwn(info, 'entry') || info.type === 'delete' || info.deleted === true) options.entries = entries
    if (previousEntries !== null) options.previousEntries = previousEntries
  }
  const evidenceId = typeof info.evidenceId === 'string' ? info.evidenceId : null
  if (evidenceId) {
    let evidenceState
    if (hasOwn(info, 'hidden')) evidenceState = info.hidden === true ? 'hidden' : 'visible'
    else if (info.type === 'delete') evidenceState = 'missing'
    else if (info.type === 'hide' || info.type === 'archive' || info.type === 'supersede') evidenceState = 'hidden'
    else if (info.type === 'restore' || info.type === 'unhide') evidenceState = 'visible'
    if (evidenceState !== undefined) {
      const baseCheck = typeof options.evidenceExists === 'function' ? options.evidenceExists : () => true
      options.evidenceExists = id => {
        if (id !== evidenceId) return baseCheck(id)
        if (evidenceState === 'missing') return false
        if (evidenceState === 'hidden') return { hidden: true }
        return true
      }
    }
  }
  return options
}

/**
 * 由一次条目 / 证据变化定位并更新受影响的派生对象。
 *
 * change 形如 `{type:'archive'|'hide'|'delete'|'restore'|'supersede'|'merge'|'context'|'disclosure',
 * memoryId, evidenceId?, previousEntry?, entry?, scopeKey?, libraryId?}`。只处理引用命中
 * memoryId / evidenceId 的派生对象；change 与 derived 都带 scopeKey（或 libraryId）
 * 且不同则跳过，避免跨库 / 跨作用域误伤。restore 会重新核验，证据恢复有效的派生对象
 * 会恢复为 stale=false / injectable=true。
 *
 * 返回的 `affected` 是命中的 id（数组项没有字符串 id 时为下标；对象表时为键名）；
 * `updated` 是命中项经 applyDerivedInvalidation 后的新对象；`unchanged` 是未命中项
 * 的原对象引用。不删除、不改写任何输入。
 *
 * @param {object} change
 * @param {object[]|Record<string, object>} derivedList
 * @param {object} [context]
 * @returns {{affected: Array<string|number>, updated: object[], unchanged: object[]}}
 */
export function invalidateDerivedForChange(change, derivedList, context = {}) {
  const info = isObject(change) ? change : {}
  const wanted = changeRefs(info)
  const wantedMemory = new Set(wanted.memoryIds)
  const wantedEvidence = new Set(wanted.evidenceIds)
  const hasWanted = wantedMemory.size > 0 || wantedEvidence.size > 0
  let items
  let isArrayInput = false
  if (Array.isArray(derivedList)) {
    items = derivedList.map((item, index) => ({ item, id: index, key: item }))
    isArrayInput = true
  } else if (isObject(derivedList)) {
    items = Object.entries(derivedList).map(([key, item]) => ({ item, id: key, key }))
  } else {
    items = []
  }
  const affected = []
  const updated = []
  const unchanged = []
  const effectiveContext = effectiveContextForChange(info, context)
  for (const { item, id } of items) {
    if (!isObject(item)) continue
    const refs = collectDerivedRefs(item)
    const hit = hasWanted && (
      refs.memoryIds.some(ref => wantedMemory.has(ref))
      || refs.evidenceIds.some(ref => wantedEvidence.has(ref))
    )
    if (!hit || !sameDerivedScope(info, item)) {
      unchanged.push(item)
      continue
    }
    const identifier = isArrayInput
      ? (typeof item.id === 'string' && item.id ? item.id : id)
      : id
    affected.push(identifier)
    updated.push(applyDerivedInvalidation(item, effectiveContext))
  }
  return { affected, updated, unchanged }
}

/**
 * 修订栅栏：只有期望版本等于当前版本、且候选版本严格大于当前版本时才接受写入。
 *
 * revision 支持数字（含纯数字字符串）或单调字符串（如 `rev-9` < `rev-10`、
 * ISO 时间戳）。缺少 revision 视为 0。并发窗口里别人先写入会使 expected 与
 * 当前版本不一致 → `revision-mismatch`；候选不新于当前版本 → `stale-candidate`。
 *
 * @param {number|string|undefined|null} existingRevision 当前已存版本
 * @param {number|string|undefined|null} candidateRevision 准备写入的新版本
 * @param {number|string|undefined|null} expectedRevision 调用方读取时的版本
 * @returns {{accept: boolean, reason: 'revision-mismatch'|'stale-candidate'|'ok', currentRevision: any}}
 */
export function recomputeGuard(existingRevision, candidateRevision, expectedRevision) {
  const currentRevision = existingRevision === undefined ? null : existingRevision
  if (!expectedMatchesRevision(existingRevision, expectedRevision)) {
    return { accept: false, reason: DERIVED_STALE_REASON.REVISION_MISMATCH, currentRevision }
  }
  const candidateMissing = candidateRevision === undefined || candidateRevision === null
    || (typeof candidateRevision === 'string' && candidateRevision.trim() === '')
  if (candidateMissing || (comparableNumber(candidateRevision) === null && typeof candidateRevision !== 'string')) {
    return { accept: false, reason: DERIVED_STALE_REASON.STALE_CANDIDATE, currentRevision }
  }
  const base = existingRevision === undefined || existingRevision === null ? 0 : existingRevision
  if (compareRevisionValues(candidateRevision, base) <= 0) {
    return { accept: false, reason: DERIVED_STALE_REASON.STALE_CANDIDATE, currentRevision }
  }
  return { accept: true, reason: DERIVED_STALE_REASON.OK, currentRevision }
}

/**
 * 下一个派生修订号：`(Number(derived.revision) || 0) + 1`。
 * @param {object} derived
 * @returns {number}
 */
export function nextDerivedRevision(derived) {
  return (Number(derived?.revision) || 0) + 1
}

/**
 * 统计一组派生对象的失效 / 回退 / 不可注入数量。
 * @param {object[]|Record<string, object>} list
 * @returns {{total: number, stale: number, fallback: number, disabled: number}}
 */
export function derivedStaleStats(list) {
  const items = Array.isArray(list)
    ? list
    : (isObject(list) ? Object.values(list) : [])
  let total = 0
  let stale = 0
  let fallback = 0
  let disabled = 0
  for (const item of items) {
    if (!isObject(item)) continue
    total += 1
    if (item.stale === true) stale += 1
    if (item.fallback === true || (item.stale === true && item.injectable === true && item.activeVersion !== null && item.activeVersion !== undefined)) fallback += 1
    if (item.injectable === false) disabled += 1
  }
  return { total, stale, fallback, disabled }
}
