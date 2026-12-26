export const MIXED_WIDE_DOMAINS = new Set(['rp', 'coding', 'mixed'])

/** 某个库的会话域集合能不能被 `domain` 读：相等，或 mixed 的单向宽。 */
export function librarySharesDomain(domains, domain, { mixedWide = true } = {}) {
  if (!domains) return false
  if (domains.has(domain)) return true
  // mixed 的单向宽只在域隔离开启时成立：关闭时保持 1.4.5 的「领域严格相等」口径。
  if (!mixedWide || domain !== 'mixed') return false
  for (const item of domains) if (MIXED_WIDE_DOMAINS.has(item)) return true
  return false
}

// Windows drive/UNC paths ignore case; POSIX project directories do not.
export function folderKey(value, reference = value) {
  const text = String(value || '').replace(/\\/g, '/').replace(/\/+$/, '')
  return /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(String(reference || '')) ? text.toLowerCase() : text
}

/**
 * 这条记忆的域能不能进当前会话。判据只认 `entry.domain`，与它来自哪个库无关——
 * 这正是「同会话不同域不召回」的那一刀。
 */
export function domainEntryVisible(entry, { domain, binding = null } = {}) {
  const entryDomain = entry?.domain || null
  if (!entryDomain) return true
  if (entryDomain === 'universal' || entryDomain === 'personal') return true
  // `general` 是「没声明域」的兜底，不是一档硬边界：会话侧它是升级前 / 没设域的
  // 老会话（当严格档处理会让它们整片读不到自己的记忆），条目侧它是没打域标的老
  // 条目（当通用处理，与「无域存量不动」同一个口径）。
  if (domain === 'general' || entryDomain === 'general') return true
  if (entryDomain.startsWith('project:')) {
    const project = entryDomain.slice('project:'.length)
    return Boolean(project) && folderKey(binding?.scopeKey).includes(folderKey(project, binding?.scopeKey))
  }
  if (entryDomain === domain) return true
  if (domain === 'mixed' && MIXED_WIDE_DOMAINS.has(entryDomain)) return true
  const applies = Array.isArray(entry?.appliesTo) ? entry.appliesTo : []
  return applies.includes('all') || applies.includes(domain)
}

/**
 * coding 的项目收窄。没打 project:<name> 标签的条目算「它所在库的项目」，所以只有
 * 同一个文件夹的编码会话读得到；打了标签的已经由 domainEntryVisible 按 cwd 判过。
 * mixed 读 coding 条目时走同一条，否则 mixed 会变成跨项目的后门。
 *
 * Pure form: pass `libraryScopeKey` directly, or inject `lookupLibraryScopeKey`
 * from the outer wrapper that owns getLibrary(libraryId).
 */
export function projectEntryVisible(entry, {
  domain, binding = null, libraryId = null, libraryScopeKey,
  lookupLibraryScopeKey = null,
} = {}) {
  const narrowing = domain === 'coding' || (domain === 'mixed' && entry?.domain === 'coding')
  if (!narrowing) return true
  const entryDomain = entry?.domain || null
  if (entryDomain && entryDomain.startsWith('project:')) return true
  if (!libraryId || !binding?.libraryId || libraryId === binding.libraryId) return true
  const scopeKey = libraryScopeKey !== undefined
    ? libraryScopeKey
    : typeof lookupLibraryScopeKey === 'function' ? lookupLibraryScopeKey(libraryId) : undefined
  return folderKey(scopeKey) === folderKey(binding?.scopeKey)
}

/** 域 + 项目两道闸合起来：索引、条目过滤、记忆墙都调这一个。 */
export function entryInDomainScope(entry, scope = {}) {
  return domainEntryVisible(entry, scope) && projectEntryVisible(entry, scope)
}
