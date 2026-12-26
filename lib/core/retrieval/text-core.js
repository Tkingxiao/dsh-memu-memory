// Shared dependency-free text primitives: normalization, cleaning, n-grams,
// set overlap metrics, and V1/V2 tokenization.
//
// Keep this module free of state, IO, clock, and host dependencies so
// tokenizer-v2.js, text-similarity.js, text-retrieval.js, non-model-rerank.js,
// recall-confidence.js, and recall-policy.js all share one implementation.

// —— Normalization & cleaning ——

/** NFKC normalization + lowercase. */
export function normalizeText(text) {
  return String(text || '').normalize('NFKC').toLowerCase()
}

/** Alias kept for tokenizer-v2.js compatibility. */
export const normalizeAndLower = normalizeText

/** Lowercase and strip whitespace, punctuation, and symbols. */
export function cleanText(text) {
  return String(text || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

/** Lowercase, strip whitespace/punctuation/symbols, then collect character bigrams. */
export function bigrams(text) {
  const c = cleanText(text)
  const out = new Set()
  for (let i = 0; i < c.length - 1; i += 1) out.add(c.slice(i, i + 2))
  return out
}

/** Dice coefficient over two sets; 0 when either side is empty. */
export function dice(a, b) {
  if (a.size === 0 || b.size === 0) return 0
  let shared = 0
  for (const gram of a) if (b.has(gram)) shared += 1
  return (2 * shared) / (a.size + b.size)
}

/** Set Jaccard coefficient; 0 when either side is empty. */
export function jaccard(a, b) {
  if (a.size === 0 || b.size === 0) return 0
  let shared = 0
  for (const item of a) if (b.has(item)) shared += 1
  return shared / (a.size + b.size - shared)
}

// —— Shared regexes & helpers ——

const LATIN_TOKEN_RE = /[a-z0-9]+(?:[._-][a-z0-9]+)*/g
const CJK_RANGE = /[\u3400-\u9fff\uf900-\ufaff]+/g
const CJK_RUN_KEEP_MAX = 4
const IDENT_PREV_BOUNDARY = /[a-z0-9._-]/
const IDENT_NEXT_BOUNDARY = /[a-z0-9_-]/
const URL_TRAILING_PUNCT = `)]}.,;:!?'"。，、；：！？）》」』…`

function tokenizeEnglishTokens(s) {
  const out = []
  for (const m of s.matchAll(LATIN_TOKEN_RE)) {
    if (m[0].length >= 2) out.push(m[0])
  }
  return out
}

// —— V1 tokenization (latin >=2 + CJK bigrams) ——

/** V1 token stream (with duplicates) — used by V1 BM25 fallback. */
export function tokenStreamV1(text) {
  const s = normalizeText(text)
  const out = []
  for (const token of tokenizeEnglishTokens(s)) out.push(token)
  for (const m of s.matchAll(CJK_RANGE)) {
    const run = m[0]
    if (run.length === 1) out.push(run)
    else for (let i = 0; i < run.length - 1; i += 1) out.push(run.slice(i, i + 2))
  }
  return out
}

/** V1 deduplicated tokens (insertion order) — fixed ruler for IDF-blind blocking & Jaccard. */
export function tokenizeV1(text) {
  return [...new Set(tokenStreamV1(text))]
}

// —— V2 tokenization (tiered CJK n-grams + entity protection) ——

function tokenizeCJKRun(run) {
  const out = []
  if (run.length === 1) {
    out.push(run)
    return out
  }
  for (let i = 0; i < run.length; i += 1) out.push(run[i])
  for (let i = 0; i < run.length - 1; i += 1) out.push(run.slice(i, i + 2))
  if (run.length >= 3) {
    for (let i = 0; i < run.length - 2; i += 1) out.push(run.slice(i, i + 3))
  }
  if (run.length === CJK_RUN_KEEP_MAX) out.push(run)
  return out
}

function numberStandalone(text, index, length) {
  const prev = index > 0 ? text[index - 1] : ''
  const next = index + length < text.length ? text[index + length] : ''
  if (IDENT_PREV_BOUNDARY.test(prev)) return false
  if (IDENT_NEXT_BOUNDARY.test(next)) return false
  return true
}

function extractEntitySpans(text) {
  const items = []
  const push = (value, start, end, priority) => items.push({ value, start, end, priority })

  // 1. Dates (full dates take precedence over month-day substrings)
  for (const pattern of [
    /\d{4}-\d{1,2}-\d{1,2}/g,
    /\d{4}年\d{1,2}月\d{1,2}日/g,
  ]) {
    for (const match of text.matchAll(pattern)) push(match[0], match.index, match.index + match[0].length, 1)
  }
  for (const pattern of [/\d{1,2}月\d{1,2}[日号]/g, /(?:周|星期)[一二三四五六日天]/g]) {
    for (const match of text.matchAll(pattern)) push(match[0], match.index, match.index + match[0].length, 2)
  }

  // 2. Standalone numbers & percentages
  for (const match of text.matchAll(/\d+(?:\.\d+)?/g)) {
    if (numberStandalone(text, match.index, match[0].length)) push(match[0], match.index, match.index + match[0].length, 3)
  }
  for (const match of text.matchAll(/\d+(?:\.\d+)?%/g)) {
    if (numberStandalone(text, match.index, match[0].length)) push(match[0], match.index, match.index + match[0].length, 4)
  }

  // 3. Email addresses ('@' short-circuit prevents quadratic backtracking)
  if (text.includes('@')) {
    for (const match of text.matchAll(/(?<![a-z0-9._%+-])[a-z0-9._%+-]{1,64}@[a-z0-9.-]{1,255}\.[a-z]{2,24}/g)) {
      push(match[0], match.index, match.index + match[0].length, 1)
    }
  }

  // 4. URLs (linear trailing punctuation strip; excludes CJK and full-width punctuation)
  for (const match of text.matchAll(/https?:\/\/[^\s\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]+/g)) {
    let end = match[0].length
    while (end > 0 && URL_TRAILING_PUNCT.includes(match[0][end - 1])) end -= 1
    if (end > 0) push(match[0].slice(0, end), match.index, match.index + end, 5)
  }

  items.sort((a, b) => a.priority - b.priority || a.start - b.start || b.end - a.end)
  const spans = []
  for (const item of items) {
    if (item.priority <= 2 && spans.some((s) => s[3] <= 2 && item.start < s[1] && item.end > s[0])) continue
    spans.push([item.start, item.end, item.value, item.priority])
  }
  return spans
}

function extractEntities(text) {
  return extractEntitySpans(text).map((span) => span[2])
}

function tokenizeEnglishTokensWithoutDateDuplicates(text, dateTokens) {
  return tokenizeEnglishTokens(text).filter((token) => !dateTokens.has(token))
}

/** V2 token stream (with duplicates) — used by BM25 term frequency calculation. */
export function tokenStreamV2(text) {
  const normalized = normalizeText(text)
  const out = []
  const entities = extractEntities(normalized)
  const dateTokens = new Set(entities.filter((t) => /^\d{4}-/.test(t)))

  for (const token of entities) out.push(token)
  for (const token of tokenizeEnglishTokensWithoutDateDuplicates(normalized, dateTokens)) out.push(token)
  for (const match of normalized.matchAll(CJK_RANGE)) {
    for (const token of tokenizeCJKRun(match[0])) out.push(token)
  }

  return out
}

/** V2 deduplicated token Set (insertion order). */
export function tokenizeV2(text) {
  return new Set(tokenStreamV2(text))
}

/** V2 deduplicated token array (insertion order). */
export function tokenize(text) {
  return [...tokenizeV2(text)]
}

/** Token type breakdown statistics for diagnostics and tests. */
export function tokenizeStats(text) {
  const tokens = tokenize(text)
  const byType = new Map()

  for (const token of tokens) {
    let type = 'unknown'
    if (/^\d+$/.test(token)) type = 'number'
    else if (/^\d{4}-\d{1,2}-\d{1,2}$/.test(token)) type = 'date_iso'
    else if (/^\d+(?:\.\d+)?%$/.test(token)) type = 'percent'
    else if (/^[0-9a-z._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(token)) type = 'email'
    else if (/^https?:\/\//i.test(token)) type = 'url'
    else if (/^[\u3400-\u9fff\uf900-\ufaff]$/.test(token)) type = 'cjk_unigram'
    else if (/^[\u3400-\u9fff\uf900-\ufaff]{2}$/.test(token)) type = 'cjk_bigram'
    else if (/^[\u3400-\u9fff\uf900-\ufaff]{3}$/.test(token)) type = 'cjk_trigram'
    else if (/^[\u3400-\u9fff\uf900-\ufaff]{4,}$/.test(token)) type = 'cjk_run'
    else if (/^[a-z0-9]+$/i.test(token)) type = 'english'

    byType.set(type, (byType.get(type) || 0) + 1)
  }

  return {
    total: tokens.length,
    byType: Object.fromEntries(byType),
  }
}
