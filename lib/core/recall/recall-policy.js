// Recall policy: pure mapping from query intent/type to vector strategy, candidate
// caps and latency budget. No IO, no clock, no model imports.
import { corpus, primitives } from '../retrieval/index.js'

const { negationPolarity, isExactErrorToken } = corpus
const { normalizeText } = primitives

const VERSION_RE = /\b(?:[vV]\d+\.\d+(?:\.\d+)?|\d+\.\d+\.\d+)(?:[-+][\w.]+)?\b/
const ERROR_CODE_RE = /\b[A-Z][A-Z0-9_]{2,}(?:-[A-Z0-9_]+)*\b/
const CAMEL_RE = /\b[a-z]+[A-Z][A-Za-z0-9]*\b/
const BY_ID_RE = /^(?:g?mem)[-_][a-z0-9_-]+(?:\.md)?$/i
export const LATEST_CUE_RE = /最新|现在|当前|目前|现行|如今|\bnow\b|\bcurrent\b|\blatest\b/i
export const HISTORICAL_CUE_RE = /以前|原先|最初|原来|之前(?!有没有)|曾经|历史版本|旧版|\bused to\b|\bpreviously\b|\boriginally\b/i
const MULTIHOP_RE = /关系|谁.*谁|通过谁|之间|关联|\b(?:related|relationship|via|through)\b/i
const A_NOT_A_RE = /([\u3400-\u9fff])不\1|有没有|是不是|记不记得|知不知道|能不能|会不会|要不要|好不好|行不行|可不可以|对不对|来不来|去不去|在不在/g

export function isHistoricalQuery(query) {
  const text = String(query || '')
  return HISTORICAL_CUE_RE.test(text) && !LATEST_CUE_RE.test(text)
}

function isNegationConstraintText(text) {
  return negationPolarity(String(text || '').replace(A_NOT_A_RE, ' '))
}

function isExactSymbol(query) {
  const text = String(query || '')
  if (VERSION_RE.test(text) || CAMEL_RE.test(text)) return true
  for (const match of text.matchAll(new RegExp(ERROR_CODE_RE.source, 'g'))) {
    if (isExactErrorToken(match[0])) return true
  }
  return false
}

export function classifyQueryType({ query = '', intent = 'general', byId = false } = {}) {
  const text = String(query || '').trim()
  if (byId || BY_ID_RE.test(text)) return 'by_id'
  if (isExactSymbol(text)) return 'exact_symbol'
  if (isNegationConstraintText(text)) return 'negation_constraint'
  if (LATEST_CUE_RE.test(text) || HISTORICAL_CUE_RE.test(text)) return 'stale_fact_override'
  if (intent === 'entity' || MULTIHOP_RE.test(text)) return 'multihop'
  return 'semantic'
}

// Query routing for hybrid fusion: structured/entity-heavy questions trust
// lexical exact matches more; semantic/multihop questions keep the default 1:1
// RRF so existing general-query behaviour is unchanged.
export function fusionWeightsFor({ type = 'semantic', intent = 'general' } = {}) {
  if (type === 'multihop' || intent === 'entity') return { lexical: 1.0, semantic: 1.15 }
  if (type === 'stale_fact_override' || ['conflict', 'commitment', 'boundary', 'date'].includes(intent)) {
    return { lexical: 1.2, semantic: 0.9 }
  }
  return { lexical: 1, semantic: 1 }
}

export function buildRecallPolicy({
  query = '',
  intent = 'general',
  purpose = 'explicit',
  byId = false,
  settings = {},
  profile = 'default',
} = {}) {
  const explicit = purpose === 'explicit'
  const type = classifyQueryType({ query, intent, byId })
  const adaptive = settings.adaptiveVectorPolicy !== false
  const configuredTimeout = Number(explicit ? settings.vectorQueryTimeoutMs : settings.automaticVectorTimeoutMs)
  const baseTimeout = Number.isFinite(configuredTimeout) && configuredTimeout > 0
    ? configuredTimeout
    : (explicit ? 1200 : 400)
  const configuredVectorK = Number(settings.vectorCandidateK)
  const baseVectorK = Number.isFinite(configuredVectorK) && configuredVectorK > 0
    ? Math.floor(configuredVectorK)
    : 24
  const configuredRerankK = Number(settings.rerankCandidateK)
  const explicitRerankK = Number.isFinite(configuredRerankK) && configuredRerankK > 0
    ? Math.floor(configuredRerankK)
    : 40
  const lexicalCandidateK = explicit ? 20 : 12
  const rerankCandidateK = explicit ? explicitRerankK : 12
  const cacheKey = `${normalizeText(query)}|${profile}`

  if (!adaptive) {
    return {
      type,
      adaptive: false,
      useVector: true,
      vectorCandidateK: explicit ? baseVectorK : Math.min(baseVectorK, 12),
      lexicalCandidateK,
      rerankCandidateK,
      timeoutMs: baseTimeout,
      cacheKey,
    }
  }

  if (type === 'by_id') {
    return { type, adaptive: true, useVector: false, vectorCandidateK: 0, lexicalCandidateK: 20, rerankCandidateK, timeoutMs: 20, cacheKey }
  }
  if (type === 'exact_symbol') {
    return { type, adaptive: true, useVector: false, vectorCandidateK: 0, lexicalCandidateK: 20, rerankCandidateK, timeoutMs: 80, cacheKey }
  }
  if (type === 'negation_constraint') {
    return { type, adaptive: true, useVector: false, vectorCandidateK: 0, lexicalCandidateK: 20, rerankCandidateK, timeoutMs: 100, cacheKey }
  }
  const vectorCandidateK = explicit ? baseVectorK : Math.min(baseVectorK, 12)
  // Vector-using queries keep the configured timeout: real embedding and retrieval
  // round-trips need the configured budget, and a too-small hard cap causes
  // avoidable timeout failures.
  return { type, adaptive: true, useVector: true, vectorCandidateK, lexicalCandidateK, rerankCandidateK, timeoutMs: baseTimeout, cacheKey }
}
