// Confidence estimation and explicit-recall abstention. Pure functions: no IO,
// no clock, no model imports. Auto-injection never abstains; it only observes.
import { corpus, primitives } from '../retrieval/index.js'

const { anchorMatches } = corpus
const { normalizeText } = primitives

export const LEXICAL_HALF_SATURATION = 4
export const CONFIDENCE_LEVELS = { high: 0.68, medium: 0.50, low: 0.32 }

const MAX_CONTENT_CHARS = 4000

function clamp(value, min = 0, max = 1) {
  if (!Number.isFinite(value)) return min
  return Math.max(min, Math.min(max, value))
}

function fileText(file) {
  const entry = file?.entry
  if (!entry || typeof entry !== 'object') return ''
  const tags = Array.isArray(entry.tags) ? entry.tags.join(' ') : ''
  const captions = (Array.isArray(entry.attachments) ? entry.attachments : [])
    .map(attachment => `${attachment?.caption || ''}`)
    .join(' ')
  return normalizeText([entry.title || '', String(entry.content || '').slice(0, MAX_CONTENT_CHARS), tags, captions, entry.absolute_date || ''].filter(Boolean).join(' '))
}

export function rawScore(file) {
  const fusedRaw = file?.retrievalScore
  const fused = fusedRaw === null || fusedRaw === undefined || fusedRaw === '' ? NaN : Number(fusedRaw)
  if (Number.isFinite(fused)) return clamp(fused)
  const lexicalRaw = file?.lexical
  const lexical = lexicalRaw === null || lexicalRaw === undefined || lexicalRaw === '' ? NaN : Number(lexicalRaw)
  if (Number.isFinite(lexical) && lexical > 0) return lexical / (lexical + LEXICAL_HALF_SATURATION)
  const retrievalRaw = file?.retrieval
  const retrieval = retrievalRaw === null || retrievalRaw === undefined || retrievalRaw === '' ? NaN : Number(retrievalRaw)
  if (Number.isFinite(retrieval) && retrieval > 0) return clamp(retrieval)
  return 0
}

export function computeConfidence(files, { tokens = [], anchors = [], queryDates = [], aliasGroups = [] } = {}) {
  const list = Array.isArray(files) ? files : []
  if (!list.length) {
    return {
      level: 'none',
      score: 0,
      signals: { retrieval: 0, coverage: 0, margin: 0, anchor: 0 },
      top1: null,
      margin: 0,
      reason: 'empty',
    }
  }
  const top = list[0]
  let rawTop1 = rawScore(top)
  const sameLineage = (a, b) => {
    const left = a?.entry || {}
    const right = b?.entry || {}
    return Boolean((left.fact_key && right.fact_key && left.fact_key === right.fact_key)
      || (left.supersedes && (left.supersedes === right.id || left.supersedes === b?.name))
      || (right.supersedes && (right.supersedes === left.id || right.supersedes === a?.name)))
  }
  const second = list.slice(1).find(file => !sameLineage(top, file)) || null
  const rawTop2 = second ? rawScore(second) : null
  const normalizedTokens = [...new Set((Array.isArray(tokens) ? tokens : []).map(normalizeText).filter(Boolean))]
  const text = fileText(top)
  // Coverage spans the top few candidates: a question can legitimately be answered
  // by two memories (each holding part of it), and abstention is about whether the
  // library has evidence at all, not whether one row contains every token.
  const topTexts = list.slice(0, 3).map(fileText)
  const topDate = top?.entry?.absolute_date || ''
  const dateMatched = Array.isArray(queryDates) && queryDates.length > 0 && Boolean(topDate)
    && queryDates.some(qd => topDate === qd || ((qd.length === 7 || qd.length === 4) && topDate.startsWith(`${qd}-`)))
  const groups = (Array.isArray(aliasGroups) ? aliasGroups : []).filter(group => Array.isArray(group) && group.length)
  const slotCount = normalizedTokens.length + groups.length
  const hitCount = normalizedTokens.reduce((sum, token) => sum + (topTexts.some(candidate => candidate.includes(token)) ? 1 : 0), 0)
    + groups.reduce((sum, group) => sum + (group.some(alias => topTexts.some(candidate => candidate.includes(normalizeText(alias)))) ? 1 : 0), 0)
  const coverage = slotCount ? hitCount / slotCount : 0
  const effectiveCoverage = dateMatched ? Math.max(coverage, 0.5) : coverage
  const effectiveRetrieval = dateMatched ? Math.max(clamp(rawTop1), 0.6) : clamp(rawTop1)
  const margin = second && rawTop1 > 0
    ? clamp((rawTop1 - rawTop2) / rawTop1)
    : (list.length >= 1 && rawTop1 > 0 ? 0.6 : 0)
  const normalizedAnchors = [...new Set((Array.isArray(anchors) ? anchors : []).map(normalizeText).filter(Boolean))]
  const matchedAnchors = normalizedAnchors.reduce((sum, anchor) => sum + (anchorMatches(text, anchor) ? 1 : 0), 0)
  const anchor = normalizedAnchors.length ? matchedAnchors / normalizedAnchors.length : 1
  const signals = { retrieval: effectiveRetrieval, coverage: effectiveCoverage, margin, anchor }
  // Calibrated on the RP golden fixture: coverage and margin carry more signal
  // than raw lexical retrieval, which saturates early on small libraries.
  let score = clamp(0.30 * effectiveRetrieval + 0.30 * effectiveCoverage + 0.25 * margin + 0.15 * anchor)
  const capped = normalizedAnchors.length > 0 && matchedAnchors === 0
  if (capped) score = Math.min(score, 0.35)
  const level = score >= CONFIDENCE_LEVELS.high ? 'high'
    : score >= CONFIDENCE_LEVELS.medium ? 'medium'
      : score >= CONFIDENCE_LEVELS.low ? 'low' : 'none'
  let reason = 'ok'
  if (capped) reason = 'no_anchor_match'
  else if (level === 'low' || level === 'none') {
    const weakest = [
      ['low_retrieval', effectiveRetrieval],
      ['low_coverage', effectiveCoverage],
      ['low_margin', margin],
    ].sort((a, b) => a[1] - b[1])[0][0]
    reason = weakest
  }
  return {
    level,
    score,
    signals,
    top1: {
      id: top?.name ?? top?.id ?? null,
      score: Number.isFinite(Number(top?.score)) ? Number(top.score) : null,
      lexical: top?.lexical === null || top?.lexical === undefined ? null : (Number.isFinite(Number(top.lexical)) ? Number(top.lexical) : null),
      retrieval: top?.retrievalScore !== null && top?.retrievalScore !== undefined && Number.isFinite(Number(top.retrievalScore))
        ? Number(top.retrievalScore)
        : (top?.retrieval !== null && top?.retrieval !== undefined && Number.isFinite(Number(top.retrieval)) ? Number(top.retrieval) : null),
    },
    margin,
    reason,
  }
}

export function decideAbstention(confidence, {
  purpose = 'explicit',
  explicitConfidenceGate = true,
  confidenceThreshold = 0.40,
  anchors = [],
} = {}) {
  if (purpose !== 'explicit' || !explicitConfidenceGate) return { abstained: false, abstainReason: null }
  if (!confidence || confidence.reason === 'empty') return { abstained: false, abstainReason: null }
  const normalizedAnchors = (Array.isArray(anchors) ? anchors : []).filter(Boolean)
  const noAnchor = normalizedAnchors.length > 0 && confidence.signals?.anchor === 0 && confidence.level !== 'high'
  const threshold = Number.isFinite(Number(confidenceThreshold)) ? Number(confidenceThreshold) : 0.40
  const abstained = confidence.score < threshold || noAnchor
  if (!abstained) return { abstained: false, abstainReason: null }
  return { abstained: true, abstainReason: noAnchor ? 'no_anchor_match' : 'low_confidence' }
}
