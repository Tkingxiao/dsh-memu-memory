// Non-model rerank: pure functions, no IO, no clock, no model/network imports.
// Bounded multiplicative factors reorder near-ties; they never replace retrieval.
import { corpus, primitives } from '../retrieval/index.js'
import { LATEST_CUE_RE, HISTORICAL_CUE_RE } from './recall-policy.js'

const { negationPolarity, polarityAt, meaningfulQueryTokens, isExactErrorToken, anchorMatches } = corpus
const { normalizeText } = primitives

const VERSION_RE = /\b(?:[vV]\d+\.\d+(?:\.\d+)?|\d+\.\d+\.\d+)(?:[-+][\w.]+)?\b/g
const ERROR_CODE_RE = /\b[A-Z][A-Z0-9_]{2,}(?:-[A-Z0-9_]+)*\b/g
const CAMEL_RE = /\b[a-z]+[A-Z][A-Za-z0-9]*\b/g
const NUMBER_UNIT_RE = /\b\d+(?:\.\d+)?\s*(?:ms|s|kb|mb|gb|tb|px|hz|fps)(?![A-Za-z])|\d+(?:\.\d+)?\s*(?:%|次|天|小时|分钟|元|块|条|字)/gi
const PORT_RE = /端口\s*[:：]?\s*(\d{2,5})/g
const TITLE_STOPWORDS = new Set([
  '是', '谁', '什么', '怎么', '怎样', '怎么样', '哪里', '哪儿', '哪个', '哪些', '为什么', '吗', '呢', '的', '了',
  '和', '与', '及', '在', '有', '做', '干', '发生', '那', '这', '他们', '我们', '你们', '你', '我', '他', '她', '它',
  '请', '问', '一下', '时候', '哪天', '几号', '多久', '多少', '如何', '告诉', '记得', '知道',
])
const MAX_ANCHORS = 6
const MAX_CONTENT_CHARS = 4000

export { normalizeText }

function clamp(value, min, max) {
  if (!Number.isFinite(value)) return 1
  return Math.max(min, Math.min(max, value))
}

export function extractQueryAnchors(query, { entities = [], dates = [] } = {}) {
  const text = String(query || '')
  const out = []
  const seen = new Set()
  const add = (value) => {
    const raw = String(value || '').trim()
    if (raw.length < 1 || raw.length > 40) return
    const key = normalizeText(raw)
    if (!key || seen.has(key)) return
    seen.add(key)
    out.push(raw)
  }
  for (const entity of Array.isArray(entities) ? entities : []) add(entity)
  for (const date of Array.isArray(dates) ? dates : []) add(date)
  for (const match of text.matchAll(VERSION_RE)) add(match[0])
  for (const match of text.matchAll(ERROR_CODE_RE)) {
    const token = match[0]
    if (isExactErrorToken(token)) add(token)
  }
  for (const match of text.matchAll(CAMEL_RE)) add(match[0])
  for (const match of text.matchAll(NUMBER_UNIT_RE)) add(match[0].replace(/\s+/g, ''))
  for (const match of text.matchAll(PORT_RE)) add(match[1])
  return out.slice(0, MAX_ANCHORS)
}

export function buildRerankContext({ query = '', intent = 'general', decomposed = null, tokens = [], now = null, mode = 'bounded', lexicalEvidenceFactor = false } = {}) {
  const text = String(query || '')
  const entities = decomposed?.entities || []
  const dates = decomposed?.dates || []
  const anchors = extractQueryAnchors(text, { entities, dates })
  const normalized = normalizeText(text)
  let temporalCue = null
  if (LATEST_CUE_RE.test(normalized)) temporalCue = 'latest'
  else if (HISTORICAL_CUE_RE.test(normalized)) temporalCue = 'historical'
  const sourceTokens = Array.isArray(tokens) && tokens.length ? tokens : meaningfulQueryTokens(text)
  const meaningfulTokens = [...new Set(sourceTokens
    .map(normalizeText)
    .filter(token => token && !TITLE_STOPWORDS.has(token) && (/[a-z0-9]/.test(token) || token.length >= 2)))]
  const metadataBoost = !temporalCue && /汇总|总结|摘要|清单|目录|盘点|哪些|哪组|这组|一组|所有|全部|记得哪些|还记得|都有什么|一共|总共|是什么|什么意思|是指|怎么算|什么说法|啥意思|关于.+的事/u.test(text)
  return {
    enabled: true,
    mode: mode === 'precision' ? 'precision' : 'bounded',
    query: text,
    intent,
    tokens: meaningfulTokens,
    anchors,
    queryNegated: negationPolarity(text),
    temporalCue,
    queryDates: Array.isArray(dates) ? dates.slice() : [],
    now,
    lexicalEvidenceFactor: lexicalEvidenceFactor === true,
    metadataBoost,
  }
}

function candidateText(item) {
  const entry = item?.entry
  if (!entry || typeof entry !== 'object') return ''
  const tags = Array.isArray(entry.tags) ? entry.tags.join(' ') : ''
  const captions = (Array.isArray(entry.attachments) ? entry.attachments : [])
    .map(attachment => `${attachment?.caption || ''}`)
    .join(' ')
  const content = String(entry.content || '').slice(0, MAX_CONTENT_CHARS)
  return normalizeText([entry.title || '', content, tags, captions, entry.absolute_date || ''].filter(Boolean).join(' '))
}

function itemTitle(item) {
  return normalizeText(item?.entry?.title || '')
}

function itemMetadata(item) {
  const entry = item?.entry
  if (!entry || typeof entry !== 'object') return { tags: '', key: '' }
  return {
    tags: normalizeText((Array.isArray(entry.tags) ? entry.tags : []).join(' ')),
    key: normalizeText(String(entry.fact_key || entry.key || '')),
  }
}

function itemTimestamp(item) {
  const entry = item?.entry
  if (!entry || typeof entry !== 'object') return null
  const raw = entry.updatedAt || entry.observedAt || entry.createdAt || ''
  const parsed = Date.parse(raw)
  return Number.isFinite(parsed) ? parsed : null
}

function modeRanges(mode, options) {
  const precision = mode === 'precision'
  const defaults = precision
    ? { anchorMin: 0.85, anchorMax: 1.50, negMin: 0.75, negMax: 1.20, temporalK: 0.18, titleK: 0.16, metadataK: 0.35, minBoost: 0.65, maxBoost: 1.60 }
    : { anchorMin: 0.92, anchorMax: 1.18, negMin: 0.92, negMax: 1.10, temporalK: 0.10, titleK: 0.10, metadataK: 0.25, minBoost: 0.80, maxBoost: 1.30 }
  if (Number.isFinite(options?.minBoost)) defaults.minBoost = options.minBoost
  if (Number.isFinite(options?.maxBoost)) defaults.maxBoost = options.maxBoost
  return defaults
}

export function rerankCandidates(items, context, options = {}) {
  const list = Array.isArray(items) ? items : []
  const mode = context?.mode === 'precision' ? 'precision' : 'bounded'
  const debug = { mode, anchors: context?.anchors?.length || 0, top: [] }
  if (!list.length || !context || context.enabled === false) return { items: list, debug }
  try {
    const ranges = modeRanges(mode, options)
    const anchors = Array.isArray(context.anchors) ? context.anchors : []
    const normalizedAnchors = anchors.map(normalizeText).filter(Boolean)
    const tokens = [...new Set(Array.isArray(context.tokens) ? context.tokens.map(normalizeText).filter(Boolean) : [])]
    const textCache = new Map()
    const timestamps = list.map(itemTimestamp).filter(Number.isFinite)
    const minTs = timestamps.length ? Math.min(...timestamps) : null
    const maxTs = timestamps.length ? Math.max(...timestamps) : null
    const useTemporal = Boolean(context.temporalCue) && (!Array.isArray(context.queryDates) || context.queryDates.length === 0)
      && minTs !== null && maxTs !== null && maxTs > minTs
    const lexicalValues = list.map(item => Math.max(0, Number(item?.lexicalEvidence ?? item?.lexical) || 0))
    const sortedLexical = lexicalValues.slice().sort((a, b) => b - a)
    const maxLexical = sortedLexical[0] || 0
    const secondLexical = sortedLexical[1] || 0
    const lexicalDominant = context.lexicalEvidenceFactor === true && maxLexical >= 4
      && (secondLexical === 0 || maxLexical >= secondLexical * 1.3)

    const rows = list.map((item, index) => {
      const baseScore = Number(item?.score) || 0
      const hasEntry = Boolean(item?.entry && typeof item.entry === 'object')
      let factor = 1
      let anchorHitCount = 0
      let titleCoverage = 0
      const factors = { anchor: 1, negation: 1, temporal: 1, titleCoverage: 1, metadataCoverage: 1, lexical: 1 }
      if (hasEntry) {
        let text = textCache.get(item)
        if (text === undefined) { text = candidateText(item); textCache.set(item, text) }
        if (normalizedAnchors.length) {
          anchorHitCount = normalizedAnchors.reduce((sum, anchor) => sum + (anchorMatches(text, anchor) ? 1 : 0), 0)
          const ratio = anchorHitCount / normalizedAnchors.length
          factors.anchor = anchorHitCount > 0
            ? 1 + (ranges.anchorMax - 1) * ratio
            : ranges.anchorMin
        }
        if (context.queryNegated) {
          let shared = normalizedAnchors.filter(anchor => text.includes(anchor))
          if (!shared.length) shared = tokens.filter(token => token.length >= 2 && text.includes(token))
          if (shared.length) {
            const queryNeg = shared.some(anchor => polarityAt(context.query, anchor))
            if (queryNeg) {
              const candidateNeg = shared.some(anchor => polarityAt(text, anchor))
              factors.negation = candidateNeg ? ranges.negMax : ranges.negMin
            }
          }
        }
        if (useTemporal) {
          const ts = itemTimestamp(item)
          if (ts !== null) {
            const position = clamp((ts - minTs) / (maxTs - minTs), 0, 1)
            const oriented = context.temporalCue === 'historical' ? 1 - position : position
            factors.temporal = 1 + ranges.temporalK * oriented
          }
        }
        if (tokens.length) {
          const title = itemTitle(item)
          const metadata = itemMetadata(item)
          const hit = tokens.reduce((sum, token) => sum + (title.includes(token) ? 1 : 0), 0)
          titleCoverage = hit / tokens.length
          factors.titleCoverage = 1 + ranges.titleK * titleCoverage
          // Structured metadata (tags / fact_key) is a compact, high-precision
          // signal: consolidation digests and lexicon entries often carry the
          // answer in title/tags/key while long body text dilutes BM25. Only
          // apply it when the query asks for a grouped/definition answer;
          // general queries already get title/tags in BM25 and must not have
          // common title words boosted over rare-term body hits.
          if (context.metadataBoost) {
            const metadataHits = tokens.reduce((sum, token) => sum
              + (title.includes(token) ? 2 : 0)
              + (metadata.tags.includes(token) ? 1 : 0)
              + (metadata.key.includes(token) ? 2 : 0), 0)
            const metadataCoverage = clamp(metadataHits / (tokens.length * 2), 0, 1)
            factors.metadataCoverage = 1 + ranges.metadataK * metadataCoverage
          }
        }
      }
      if (lexicalDominant) {
        const ratio = clamp(lexicalValues[index] / maxLexical, 0, 1)
        factors.lexical = clamp(0.82 + 0.48 * ratio, 0.82, 1.30)
      }
      const rawFactor = factors.anchor * factors.negation * factors.temporal * factors.titleCoverage * factors.metadataCoverage * factors.lexical
      factor = clamp(rawFactor, ranges.minBoost, ranges.maxBoost)
      if (normalizedAnchors.length && anchorHitCount === 0) factor = Math.min(factor, 1)
      const score = baseScore * factor
      return {
        item: { ...item, score },
        index,
        baseScore,
        score,
        factor,
        factors,
        anchorMatches: anchorHitCount,
        titleCoverage,
        updatedAt: String(item?.entry?.updatedAt || item?.entry?.observedAt || item?.entry?.createdAt || ''),
        name: String(item?.name || ''),
      }
    })

    rows.sort((a, b) => b.score - a.score
      || b.anchorMatches - a.anchorMatches
      || b.titleCoverage - a.titleCoverage
      || b.updatedAt.localeCompare(a.updatedAt)
      || a.name.localeCompare(b.name)
      || a.index - b.index)

    if (options.debug !== false) {
      debug.top = rows.slice(0, 3).map(row => ({
        id: row.name,
        baseScore: row.baseScore,
        score: row.score,
        factor: row.factor,
        factors: row.factors,
      }))
    }
    return { items: rows.map(row => row.item), debug }
  } catch (error) {
    return { items: list, debug: { mode, anchors: 0, top: [], error: String(error?.message || error) } }
  }
}
