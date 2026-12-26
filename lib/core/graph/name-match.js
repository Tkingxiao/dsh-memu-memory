// Pure text and name rules shared by graph filtering, entity-name boundaries
// and merge candidate comparison. No filesystem, state or host access.

// Graph filtering is read-only: normalize legacy stamps without rewriting them.
// Shared with the global graph so both sides agree on what "same domain" means.
export function graphDomain(value) { return String(value ?? '').normalize('NFKC').trim().toLowerCase() }

// Unknown names need a complete source surface. Existing, asserted entities use
// the broader mention matcher; guessing Chinese word boundaries here would turn
// title n-grams into identities again. An evidence note is not source evidence.
export function hasCompleteEntityName(name, text) {
  const term = String(name || '').normalize('NFKC').toLowerCase().trim()
  const source = String(text || '').normalize('NFKC').toLowerCase()
  if (!term) return false
  const quoted = /「([^」\n]+)」|『([^』\n]+)』|“([^”\n]+)”|‘([^’\n]+)’|"([^"\n]+)"|'([^'\n]+)'|《([^》\n]+)》/gu
  for (const match of source.matchAll(quoted)) {
    if (match.slice(1).some(value => value !== undefined && value.trim() === term)) return true
  }
  const word = /[\p{L}\p{N}\p{M}_.’'-]/u
  for (let at = source.indexOf(term); at !== -1; at = source.indexOf(term, at + term.length)) {
    const left = source.slice(0, at)
    const right = source.slice(at + term.length)
    const rightBoundary = !right || !word.test([...right][0])
    const leftBoundary = !left || !word.test([...left].at(-1))
    if (leftBoundary && rightBoundary) return true
    if (rightBoundary && /(?:名叫|名字(?:是|叫|为)?|称呼(?:是|叫|为)?|自称|叫|username|nickname)\s*[:：=]?\s*$/u.test(left)) return true
  }
  return false
}

export function normalizeAliases(aliases) {
  if (!Array.isArray(aliases) || aliases.some(alias => typeof alias !== 'string')) throw new Error('aliases must be an array of strings')
  return [...new Set(aliases.map(alias => alias.trim()).filter(Boolean))].slice(0, 30).map(alias => alias.slice(0, 120))
}

export function compareText(a, b) { return a < b ? -1 : a > b ? 1 : 0 }

// Bounded Levenshtein. Row minima never decrease, so once a row's best cell is
// already above the budget the remaining rows cannot recover; scanning stops.
export function withinEditDistance(a, b, max) {
  if (a === b) return true
  if (Math.abs(a.length - b.length) > max) return false
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index)
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i]
    let best = i
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      const value = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost)
      current[j] = value
      if (value < best) best = value
    }
    if (best > max) return false
    previous = current
  }
  return previous[b.length] <= max
}

/** Pure-read helper: does this CJK pair look like one name written two ways? */
// 同一个人常被写成全称、昵称和单字称呼（顾清欢 / 欢欢 / 晴），三种表面互不包含、
// 编辑距离又太远，于是各自成节点。只在「一端收尾、另一端起头」的共享字串上提议合并，
// 并要求较长一侧去掉重叠后还剩两个字——空气/气候这种共用一个字的词对不提议。
// 永远是候选，由用户点两次确认，绝不自动合并。
export function isNameCorePair(shorter, longer) {
  const cjkOnly = value => /^[\u3400-\u9fff\uf900-\ufaff]+$/u.test(value)
  if (!cjkOnly(shorter) || !cjkOnly(longer)) return false
  if (longer.length > 5) return false
  if (shorter.length === 1) return longer.includes(shorter)
  const overlap = (first, second) => {
    for (let size = Math.min(first.length, second.length); size >= 1; size -= 1) {
      if (first.slice(-size) === second.slice(0, size)) return size
    }
    return 0
  }
  const shared = Math.max(overlap(shorter, longer), overlap(longer, shorter))
  return shared >= 1 && longer.length - shared >= 2
}
