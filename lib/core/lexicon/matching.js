import { bigrams, dice } from '../retrieval/text-similarity.js'
import {
  BUCKET_WIDTH, LEXICON_DICE_THRESHOLD, LEXICON_MAX_BUCKETS, LEXICON_MAX_CANDIDATES, LEXICON_MAX_TERMS,
} from './constants.js'
import { sensitiveLexiconEntry } from './normalize.js'
import { displayRank } from './scoring.js'

export function buildLexiconIndex(data) {
  const byNormalizedTerm = new Map()
  const byAlias = new Map()
  const prefixBuckets = new Map()
  const grams = new Map()
  const surfacesByTerm = new Map()
  const activeEntries = []
  const archivedEntries = []
  const pendingEntries = []
  for (const [termId, entry] of Object.entries(data.terms)) {
    const status = entry.status || 'active'
    if (status === 'active') activeEntries.push({ termId, entry })
    else if (status === 'archived') archivedEntries.push({ termId, entry })
    else if (status === 'pending') pendingEntries.push({ termId, entry })
    const surfaces = []
    if (entry.normalizedTerm) surfaces.push({ surface: entry.normalizedTerm, via: 'term' })
    const aliases = Array.isArray(entry.normalizedAliases) ? entry.normalizedAliases : []
    for (const alias of aliases) {
      if (alias && alias !== entry.normalizedTerm) surfaces.push({ surface: alias, via: 'alias' })
    }
    if (surfaces.length) surfacesByTerm.set(termId, surfaces)
    for (const { surface, via } of surfaces) {
      const target = via === 'term' ? byNormalizedTerm : byAlias
      let ids = target.get(surface)
      if (!ids) { ids = []; target.set(surface, ids) }
      ids.push(termId)
      // 前缀桶：与原 bucketKeysOf 同口径——词面前 BUCKET_WIDTH 字，过短词面用自身。
      const prefixKey = surface.length >= BUCKET_WIDTH ? surface.slice(0, BUCKET_WIDTH) : surface
      let bucket = prefixBuckets.get(prefixKey)
      if (!bucket) { bucket = new Set(); prefixBuckets.set(prefixKey, bucket) }
      bucket.add(termId)
      // gram 倒排：searchLexicon 的反向包含（query ⊆ 词面）靠它收候选。正向包含
      // （词面 ⊆ query）也可以用它，但前缀桶的候选集更小（词面必须以该窗口开头），
      // 所以正向走前缀桶。
      for (let i = 0; i + BUCKET_WIDTH <= surface.length; i++) {
        const gram = surface.slice(i, i + BUCKET_WIDTH)
        let set = grams.get(gram)
        if (!set) { set = new Set(); grams.set(gram, set) }
        set.add(termId)
      }
    }
  }
  // 展示序在构建时定死（strength → updatedAt → termId）：过滤是保序的，调用方
  // 不必再对可见子集排序——排序键全是静态字段，与可见性无关，两个顺序等价。
  activeEntries.sort(displayRank)
  archivedEntries.sort(displayRank)
  pendingEntries.sort(displayRank)
  return { data, activeEntries, archivedEntries, pendingEntries, byNormalizedTerm, byAlias, prefixBuckets, grams, surfacesByTerm }
}

/**
 * 文本侧窗口：穷举 BUCKET_WIDTH 字符窗口并去重，按前缀桶中命中的词条数
 * 降序取 top-N，避免仅按出现顺序截断时遗漏长文本后部的相关窗口。
 * 命中数相同的窗口保持出现顺序（sort 稳定），输出可复现。
 *
 * 命中数取索引里该桶的全量大小（含 archived/pending）：窗口排序只是「哪些窗口
 * 值得展开」的成本决策，可见性仍由逐候选的 isVisible 复核，不会被这里放宽。
 */
export function textBuckets(normalizedText, index, maxBuckets = LEXICON_MAX_BUCKETS) {
  const keys = []
  const seen = new Set()
  for (let i = 0; i + BUCKET_WIDTH <= normalizedText.length; i++) {
    const key = normalizedText.slice(i, i + BUCKET_WIDTH)
    if (seen.has(key)) continue
    seen.add(key)
    keys.push(key)
  }
  return keys
    .map((key, order) => ({ key, order, hits: index?.prefixBuckets?.get(key)?.size || 0 }))
    .sort((a, b) => b.hits - a.hits || a.order - b.order)
    .slice(0, maxBuckets)
    .map((item) => item.key)
}

/**
 * 桶内 dice 兜底：对每个候选词条，在文本里定位它桶键的出现位置，取等长窗口算
 * Dice，取最大值。候选 ≤ maxCandidates、命中 ≤ maxTerms，O(C) 有界（§6）。
 */
export function diceFallback(normalizedText, candidates, { threshold = LEXICON_DICE_THRESHOLD, maxCandidates = LEXICON_MAX_CANDIDATES, maxTerms = LEXICON_MAX_TERMS } = {}) {
  const textGrams = bigrams(normalizedText)
  if (!textGrams.size) return []
  const scored = []
  for (const hit of candidates.slice(0, maxCandidates)) {
    let best = 0
    for (const surface of [hit.normalizedTerm, ...(hit.normalizedAliases || [])]) {
      if (!surface || surface.length < BUCKET_WIDTH) continue
      const key = surface.slice(0, BUCKET_WIDTH)
      const surfaceGrams = bigrams(surface)
      const textLen = normalizedText.length
      // 采样窗口数封顶 128：长重复粘贴文本不在每个候选位置无上限重算 bigrams(surface) 卡死主线程。
      const maxWindows = 128
      let step = 1
      if (textLen > surface.length * maxWindows) {
        // 命中极密时按均匀跨度抽样，兼顾首尾覆盖
        step = Math.max(1, Math.floor(textLen / maxWindows))
      }
      let pos = normalizedText.indexOf(key)
      let checked = 0
      while (pos >= 0 && checked < maxWindows) {
        const window = normalizedText.slice(pos, pos + surface.length)
        const score = dice(bigrams(window), surfaceGrams)
        if (score > best) best = score
        if (best >= 1) break
        checked += 1
        pos = normalizedText.indexOf(key, pos + step)
      }
      if (best >= threshold) break
    }
    if (best >= threshold) scored.push({ ...hit, kindOfHit: 'dice', score: best })
  }
  scored.sort((a, b) => (b.score - a.score)
    || (Number(b.strength) || 0) * (Number(b.confidence) || 0) - (Number(a.strength) || 0) * (Number(a.confidence) || 0)
    || String(a.termId).localeCompare(String(b.termId)))
  return scored.slice(0, maxTerms)
}

export function hitOf(entry, termId, kindOfHit, score) {
  return {
    termId,
    term: entry.term,
    normalizedTerm: entry.normalizedTerm,
    kind: entry.kind,
    meaning: entry.meaning,
    usage: entry.usage,
    sensitivity: entry.sensitivity || (entry.kind === 'trigger' ? 'sensitive' : 'normal'),
    strength: entry.strength,
    confidence: entry.confidence,
    // 频率先验（§6.3）的输入：stableRank 的 effective 因子按三计数算 Wilson 下界。
    hitCounts: entry.hitCounts && typeof entry.hitCounts === 'object' ? entry.hitCounts : { candidate: 0, injection: 0, query: 0 },
    context: entry.context,
    updatedAt: entry.updatedAt,
    status: entry.status,
    kindOfHit,
    score,
  }
}

/** Automatic surfaces expose sensitive terms through a strict allowlist. */
export function lexiconRecallHit(hit, { automatic = true } = {}) {
  const matchedBy = hit.matchedBy || hit.kindOfHit
  const ref = `[lex:${hit.termId}]`
  if (automatic && sensitiveLexiconEntry(hit)) return {
    termId: hit.termId, term: hit.term, sensitivity: 'sensitive', matchedBy, kindOfHit: hit.kindOfHit, score: hit.score, ref,
  }
  return { ...hit, matchedBy, ref }
}
