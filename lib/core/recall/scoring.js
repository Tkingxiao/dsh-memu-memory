import {
  BASE_AROUSAL,
  derivedValence,
  dominanceBias,
  maxShare,
  moodCongruence,
  overlap,
} from '../semantics/index.js'

const NEGATIVE_HALF_LIFE_FACTOR = 0.30
const SELF_HALF_LIFE_FACTOR = 0.15
const FAB_HALF_LIFE_DAYS = { negative: 21, positive: 120 }
const HABITUATION_WINDOW_MS = 12 * 3_600_000
const HABITUATION_STEP = 0.12
const HABITUATION_FLOOR = 0.5
const TOPIC_SUMMARY_ENTRY_RE = /汇总|总结|摘要|清单|目录|概览/u

export const AFFECT_FACTOR_BOUNDS = Object.freeze({ min: 0.70, max: 2.00 })
export const CONTEXT_BOOST_BOUNDS = Object.freeze({ min: 0.75, max: 1.85 })

function clampFactor(value, bounds) {
  if (!Number.isFinite(value)) return 1
  return Math.max(bounds.min, Math.min(bounds.max, value))
}

export function isTopicSummaryEntry(entry) {
  if (!entry || typeof entry !== 'object') return false
  const tags = Array.isArray(entry.tags) ? entry.tags.join(' ') : ''
  return TOPIC_SUMMARY_ENTRY_RE.test(String(entry.title || ''))
    || TOPIC_SUMMARY_ENTRY_RE.test(tags)
    || TOPIC_SUMMARY_ENTRY_RE.test(String(entry.fact_key || ''))
}

/** How much longer an unpleasant memory lives, 1..1.30. Below -0.2 to trigger. */
export function negativityBias(entry) {
  const valence = Number(entry?.moodValence || 0)
  if (!(valence <= -0.2)) return 1
  return 1 + Math.min(NEGATIVE_HALF_LIFE_FACTOR, Math.abs(valence) * NEGATIVE_HALF_LIFE_FACTOR)
}

/** Memories about me/us last longer than memories about the world, 1..1.15. */
export function selfReferenceBias(entry) {
  return entry?.owner === 'me' || entry?.owner === 'us' ? 1 + SELF_HALF_LIFE_FACTOR : 1
}

/**
 * The valence this memory still carries today. Negative tints decay faster
 * than positive ones, so an old grudge reads milder than an old fondness.
 */
export function fadedValence(entry, now = Date.now()) {
  const valence = Number(entry?.moodValence || 0)
  if (!valence) return 0
  const updated = Date.parse(entry?.updatedAt || entry?.createdAt || '') || now
  const days = Math.max(0, (now - updated) / 86_400_000)
  const halfLife = valence < 0 ? FAB_HALF_LIFE_DAYS.negative : FAB_HALF_LIFE_DAYS.positive
  return valence * Math.pow(0.5, days / halfLife)
}

/** Estimate accuracy separately from confidence and vividness. */
export function accuracyOf({ peak = false, arousal = 0.35, confidence = 0.8, observed = true } = {}) {
  const confRaw = Number(confidence)
  const conf = Math.max(0, Math.min(1, Number.isFinite(confRaw) ? confRaw : 0.8))
  const charge = Math.max(0, Math.min(1, Number(arousal) || 0))
  const heightened = peak === true || charge > 0.7
  if (!heightened) return conf * (observed ? 1 : 0.85)
  const discount = Math.min(0.5, Math.max(0, charge - 0.5) * 1.2)
  return Math.round(Math.max(0.2, conf * (1 - discount)) * 100) / 100 * (observed ? 1 : 0.85)
}

export function retrievalShare(file, rank, maxLexical = null) {
  const fused = Number(file?.retrievalScore)
  if (Number.isFinite(fused)) return Math.max(0, Math.min(1, fused))
  const lexical = Number(file?.lexical)
  if (Number.isFinite(lexical) && lexical > 0) {
    const denominator = Math.max(4, Number(maxLexical) > 0 ? Number(maxLexical) : lexical)
    const relative = Math.pow(Math.max(0, Math.min(1, lexical / denominator)), 0.7)
    return 0.85 * relative + 0.15 / (rank + 1)
  }
  return 1 / (rank + 1)
}

function affectFadeFactor(entry, now = Date.now()) {
  const valence = entry.emotion ? derivedValence(entry.emotion) : Number(entry.moodValence || 0)
  if (!valence) return 0
  const updated = Date.parse(entry.updatedAt || entry.createdAt || '') || now
  const days = Math.max(0, (now - updated) / 86_400_000)
  const halfLife = valence < 0 ? FAB_HALF_LIFE_DAYS.negative : FAB_HALF_LIFE_DAYS.positive
  return Math.pow(0.5, days / halfLife)
}

function arousalBias(entry, context) {
  const present = Number(context.arousal == null ? BASE_AROUSAL : context.arousal)
  const drive = Math.max(-0.35, Math.min(0.65, present - BASE_AROUSAL))
  const intensity = Math.max(
    entry.peak === true ? 1 : 0,
    Math.min(1, Math.max(0, Number(entry.arousal || 0))),
    Math.min(1, maxShare(entry.emotion)),
    Math.min(1, Math.abs(Number(entry.moodValence || 0)) * 0.8),
  )
  return 1 + 0.5 * drive * (intensity - 0.5)
}

export function habituationFactor(entry, now = Date.now()) {
  const count = Number(entry?.injectCount || 0)
  if (!(count > 1)) return 1
  const last = Date.parse(entry?.lastInjectAt || '') || 0
  if (last && now - last > HABITUATION_WINDOW_MS) return 1
  const updated = Date.parse(entry?.updatedAt || '') || 0
  if (updated && last && updated > last) return 1
  return Math.max(HABITUATION_FLOOR, 1 - HABITUATION_STEP * (count - 1))
}

export function computeAffectFactor(entry = {}, context = {}, file = null) {
  const createdAtIdentity = file?.createdAtIdentity ?? entry?.createdAtIdentity ?? entry?.createdAt ?? null
  const moodBias = !context.moodEnabled
    ? 1
    : (context.emotion && entry.emotion
      ? 1 + 0.3 * affectFadeFactor(entry, context.now) * (2 * overlap(entry.emotion, context.emotion) - 1)
      : 1 + 0.3 * moodCongruence(fadedValence(entry, context.now), context.moodValence))
  const peak = entry.peak === true ? 1 : Math.max(0, Number(entry.arousal || 0))
  const end = context.lastCreatedAt && createdAtIdentity === context.lastCreatedAt ? 1 : 0
  const peakEnd = 1 + 0.25 * Math.max(peak, end)
  const primacy = context.firstCreatedAt && createdAtIdentity === context.firstCreatedAt ? 1.2 : 1
  const arousalTerm = context.moodEnabled ? arousalBias(entry, context) : 1
  const dominanceTerm = context.moodEnabled ? dominanceBias(entry.dominance, context.dominance) : 1
  return clampFactor(moodBias * peakEnd * primacy * arousalTerm * dominanceTerm, AFFECT_FACTOR_BOUNDS)
}

export function scoreRecallEntry(file, rank, context = {}) {
  const entry = file?.entry || {}
  const retrieval = retrievalShare(file, rank, context.lexicalMax)
  const strength = Number.isFinite(Number(file?.strength)) ? Number(file.strength) : 1
  const strengthTerm = 0.6 + 0.4 * strength
  const marginal = entry.marginalized ? 0.35 : 1
  const habituation = habituationFactor(entry, context.now)
  const duplicateFactor = entry.duplicateOf ? 0.7 : 1
  const lifecycle = strengthTerm * marginal * habituation * duplicateFactor
  const openLoopBias = entry.openLoop ? 1.25 : 1
  const temporalFactor = Array.isArray(context.queryDates) && entry.absolute_date
    && context.queryDates.includes(entry.absolute_date) ? 1.35 : 1
  const topicSummaryFactor = context.topicSummary && isTopicSummaryEntry(entry) ? 1.35 : 1
  const utteranceStream = entry.integrationOrigin?.kind === 'utterance'
    && !entry.openLoop && !entry.commitment && !(Array.isArray(entry.links) && entry.links.length)
  const projectionFactor = utteranceStream ? 0.85 : 1
  const contextBoost = clampFactor(
    openLoopBias * temporalFactor * topicSummaryFactor * projectionFactor,
    CONTEXT_BOOST_BOUNDS,
  )
  const affectFactor = computeAffectFactor(entry, context, file)
  const score = retrieval * lifecycle * contextBoost * affectFactor
  return {
    score,
    retrieval,
    breakdown: { retrieval, lifecycle, contextBoost, affectFactor },
  }
}

export function recallScore(file, rank, context) {
  return scoreRecallEntry(file, rank, context).score
}
