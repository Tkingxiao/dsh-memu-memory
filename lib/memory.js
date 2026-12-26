import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { STORED_VISIBILITIES, LEGACY_SESSION } from './visibility.js'
import { transcriptBody } from './human-text.js'
import {
  DEFAULT_SETTINGS, ensureSession, getSessionBinding, memoryDbPath, globalDbPath,
  loadPrivateIndex, savePrivateIndex, loadGlobalIndex, saveGlobalIndex,
  readPrivateIndex, readGlobalIndex, indexReadRevision,
  updatePrivateIndex, updatePrivateEntry, updateGlobalIndex, stageIndexObservation, privateIndexBatchSnapshot,
  newMemoryId, getSettings, effectiveVectorRoute, getActiveCue, consumeCue, memoryEntrySemanticHash,
  getLibrary, setSessionBinding, setRecallError, effectiveScope, listLibrariesAll,
  listLibraries, listSessionBindings, getWorkspacePolicy, memoryRevision,
  deferIndexBatchEffect, sweepMemoryReferences, onClearCaches, withPrivateIndexBatch,
} from './state.js'
import { stamp, redactSecrets, retryStoreWrite, warn, indexDir, readJson, readFailure, writeJson, memoryRef, memoryRefKey, memoryContentRevision } from './paths.js'
import { scopeGenerationOf } from './consolidation-ledger.js'
import { record } from './activity-log.js'
import { BASE_AROUSAL, derivedValence, emotionActive, moodDecay, normalizeEmotion, readMood } from './mood.js'
import {
  AFFECT_FACTOR_BOUNDS,
  CONTEXT_BOOST_BOUNDS,
  accuracyOf,
  computeAffectFactor,
  fadedValence,
  habituationFactor,
  isTopicSummaryEntry,
  negativityBias,
  recallScore,
  retrievalShare,
  scoreRecallEntry,
  selfReferenceBias,
} from './core/recall/scoring.js'
import { commit, retrieve, forget, memoryCommitPayload } from './memu.js'
import { bumpStats } from './stats.js'
import { recallRelations, pruneOrphanEntities, revertGraphData } from './graph.js'
import { refreshPrivateAutoLinks } from './private-links.js'
import { attachmentRefs, receivedMediaOccurrences, prepareMemoryAttachmentDeletion, deleteMemoryAttachments } from './media.js'
import { normalizeMemoryContext, contextVisible, effectiveEntryContext, sameFactContext } from './context.js'
import { isDisclosureEligible, isMaintenanceEligible, isMemoryEligible } from './core/memory/eligibility.js'
import {
  defaultSpeakerFor, factAuthorityOf, speakerOfEntry, detectSpeakerQuery, speakerMatchesFilter,
  normalizeFactKey, deriveFactKey,
} from './core/memory/speaker.js'
import {
  SALIENT_DUE_LEAD_DAYS, normalizeSalientDate, isDatedSalientDate, deriveSalientDateFromText,
  reconcileSalientDate, salientDaysAhead, salientDateFires,
} from './core/memory/salient-date.js'
import { decayStrength, isTipOfTongue } from './core/memory/decay.js'
import {
  MIXED_WIDE_DOMAINS, librarySharesDomain, domainEntryVisible,
  projectEntryVisible as projectEntryVisibleInCore,
  entryInDomainScope as entryInDomainScopeInCore,
} from './core/memory/domain.js'
import { visibleToSessionWith } from './core/memory/session-visibility.js'
import { findConflict } from './core/memory/conflict.js'
import { activeEntryStamp, assertGeneration, captureGeneration, isVectorStateError } from './vector-profile.js'
import { similarTexts, DUP_DICE, DUP_REJECT_DICE, TOPIC_DICE } from './text-similarity.js'
import { applyAbsorbIndexTransaction } from './curator.js'
import { createBoundedCache } from './bounded-cache.js'
import { recallCache, recallCacheKey } from './recall-cache.js'
import { parseAbsoluteDate, parseTemporalExpression, hasTemporalHint, resolveQueryDates, localDateKeyInZone, DEFAULT_TIME_ZONE } from './temporal.js'
import { validitySignals } from './freshness.js'
import { OVERDUE_REVIEW_DAYS, commitmentOf, commitmentDueDate, commitmentDueState, commitmentReminderDue, isExpiredShortTermOpenCommitment, isOpenThread, normalizeCommitment, patchCommitment } from './commitment.js'
import { detectQueryIntent, decomposeQuery, buildCorpus, bm25, tokenize, meaningfulQueryTokens } from './text-retrieval.js'
import { buildRerankContext, rerankCandidates, extractQueryAnchors } from './non-model-rerank.js'
import { buildRecallPolicy, fusionWeightsFor, isHistoricalQuery } from './recall-policy.js'
import { computeConfidence, decideAbstention } from './recall-confidence.js'
import { BM25_DF_MIN_POOL, BM25_DF_RATIO } from './curator-policy.js'
import { intentTopK } from './budget.js'
import { applyMemoryFeedback } from './feedback.js'
import { pageIndexSources } from './index-pages.js'
import { assertLibraryAccess, libraryAccessible, PROJECTION } from './integration-access.js'
import { guardPrivateWrite } from './write-guard.js'
import { deriveAttention } from './attention.js'
import { queryUnifiedEntryCandidates } from './sqlite-store.js'
import { softFadeEnabled, shouldSoftFade, fadeEntry, restoreFadedEntry, SOFT_FADE_MIN_RELEVANCE } from './soft-fade.js'
import { createMemoryService } from './application/memory-service.js'
import { createMemoryReadService } from './application/memory-read-service.js'
import { createMemoryDeleteService } from './application/memory-delete-service.js'
import { createRecallService } from './application/recall-service.js'

// One shared instance per process: the write queue and pending batch commits must
// stay identical across the public re-exports and every internal write path.
const memoryService = createMemoryService({
  commit,
  forget,
  effectiveVectorRoute,
  readPrivateIndex,
  memoryEntrySemanticHash,
  withPrivateIndexBatch,
})
const {
  commitPrivatePayload,
  compensatePrivateCommit,
  drainPrivateWrites,
  engineRoute,
  finishPrivateBatchCommits,
  managedVectorIntent,
  readImportLedger,
  rollbackPrivateBatchCommits,
  runPrivateRememberBatch,
  trackBatchCommit,
  withManagedGlobalWrite,
  withManagedPrivateWrite,
  writeImportLedger,
} = memoryService

const memoryReadService = createMemoryReadService({
  resolveLibrary,
  assertScopeEnabled,
  sessionIdOf,
  memorySessionId,
  bindingForSession,
  peekBinding,
  domainOf,
  memorySourcesFor,
  domainIsolationEnabled,
  entryInDomainScope,
  isMemoryEligible,
  visibleToSession,
  appliesToDomain,
  getSessionBinding,
  getLibrary,
  readPrivateIndex,
  readGlobalIndex,
  pageIndexSources,
  effectiveVectorRoute,
  engineRoute,
})

const memoryDeleteService = createMemoryDeleteService({
  resolveLibrary,
  assertScopeEnabled,
  sessionIdOf,
  getSessionBinding,
  setSessionBinding,
  getSettings,
  resolveEntryId,
  assertEntryAccess,
  readPrivateIndex,
  loadPrivateIndex,
  updatePrivateIndex,
  loadGlobalIndex,
  updateGlobalIndex,
  sweepMemoryReferences,
  memoryEntryRevision,
  memoryDbPath,
  globalDbPath,
  withManagedPrivateWrite,
  commitPrivatePayload,
  engineRoute,
  forget,
  activeEntryStamp,
  clampText,
  prepareMemoryAttachmentDeletion,
  deleteMemoryAttachments,
  pruneOrphanEntities,
  record,
  warn,
  stamp,
  retryStoreWrite,
  fs,
  path,
  indexDir,
  readJson,
  writeJson,
  now: Date.now,
})

// Lazy singleton: recall depends on module constants declared below, which are
// initialized by the time any caller enters a public recall use case.
let recallService = null
function getRecallService() {
  if (recallService) return recallService
  recallService = createRecallService({
    peekBinding,
    assertScopeEnabled,
    getLibrary,
    assertLibraryEnabled,
    getSettings,
    recallThreshold,
    domainOf,
    memorySourcesFor,
    readPrivateIndex,
    readGlobalIndex,
    loadKnownEntityInfo,
    focusQueryText,
    dominanceQuery,
    effectiveVectorRoute,
    memorySessionId,
    bindingForSession,
    detectSpeakerQuery,
    domainScopedIndex,
    localRecall,
    crossLibraryEligible,
    managedRecall,
    managedVectorIntent,
    recallCrossLibrary,
    setRecallError,
    enrichFiles,
    indexCreatedSpan,
    observedFile,
    moodDecay,
    emotionActive,
    isMemoryEligible,
    visibleToSession,
    isDisclosureEligible,
    privateWeighted,
    record,
    attachmentRefs,
    recallRelations,
    recentRefMap,
    groupConflictCandidates,
    groupWasSeen,
    decayStrength,
    touchAccessMany,
    bumpStats,
    appliesToDomain,
    indexReadRevision,
    gateCacheSuffix,
    cutWeakScores,
    recallPercentile,
    mmrPool,
    mmrSelect,
    scopeGenerationOf,
    warn,
    retrieve,
    loadLexiconRecall: async () => (await import('./lexicon-scope.js')).recallLexicon,
    derivedIndexRevisions,
    TOPIC_SUMMARY_QUERY_RE,
    HYBRID_CANDIDATE_MAX,
    AUTOMATIC_EVIDENCE_FLOOR,
    DATE_MATCH_FACTOR,
    RETRIEVAL_FLOOR,
    SOFT_FADE_MIN_RELEVANCE,
  })
  return recallService
}

export {
  AFFECT_FACTOR_BOUNDS,
  CONTEXT_BOOST_BOUNDS,
  accuracyOf,
  computeAffectFactor,
  fadedValence,
  negativityBias,
  scoreRecallEntry,
  selfReferenceBias,
}

export {
  drainPrivateWrites,
  finishPrivateBatchCommits,
  rollbackPrivateBatchCommits,
  runPrivateRememberBatch,
}

export {
  MIXED_WIDE_DOMAINS,
  SALIENT_DUE_LEAD_DAYS,
  decayStrength,
  deriveFactKey,
  deriveSalientDateFromText,
  detectSpeakerQuery,
  domainEntryVisible,
  findConflict,
  isDatedSalientDate,
  isTipOfTongue,
  librarySharesDomain,
  normalizeFactKey,
  normalizeSalientDate,
  reconcileSalientDate,
  salientDateFires,
  salientDaysAhead,
  speakerOfEntry,
}

// Recall-cache failures fail open, but remain observable through a warning.
recallCache.setErrorHandler((info) => warn('recall cache failed open: ' + (info?.message || info)))

// Habituation: a memory pushed into the prompt three turns in a row stops being
// news. The penalty is bounded and self-clearing — it lifts as soon as the entry is
// edited (it became new information again) or once the window passes, which is the
// "de-habituation" half of the pair. Without this the same two memories fill the
// block every turn and the model learns to skim past them.
// Maximal marginal relevance. Retrieval optimises "relevant", not "different", so a
// library with three variants of the same decision would spend the whole block on it.
// The top hit is always kept; later picks pay lambda x max-similarity-to-what-is-in.
const MMR_LAMBDA = 0.72
// Absolute floor on the retrieval share itself . The relative
// relevanceThreshold cannot stop a near-empty result set from being padded to topK with
// junk that only matched a duplicate cluster; a floor cuts those before selection.
// 0 turns it off entirely — the calibrated default until §13.6 has run.
const RETRIEVAL_FLOOR = 0
// 自动注入的绝对证据门控：单字/长句弱擦边不能仅凭相对分 1.0 过门。只作用于
// 词法候选，向量融合候选、精确 id、日期-only 命中与空查询全部豁免。
const AUTOMATIC_EVIDENCE_FLOOR = 0.3
const COVERAGE_REVERIFY_LIMIT = 30
const CJK_SINGLE_RE = /^[\u3400-\u9fff\uf900-\ufaff]$/
const COVERAGE_STOP_TERMS = new Set([
  '今天', '明天', '昨天', '现在', '已经', '可以', '什么', '怎么', '时候', '这个', '那个',
  '我们', '你们', '他们', '她们', '它们', '这里', '那里', '一下', '一个', '还是', '不是', '就是',
  '今天天气', '顺便', '问下', '记得', '知道', '告诉', '如何', '多少', '多久', '哪里', '哪个', '哪些',
  '时候', '怎么样', '怎么', '什么', '发生', '一下', '我们', '你们', '他们',
])
const COVERAGE_DIGIT_RE = /^\d+(?:\.\d+)?$/

const COVERAGE_AUX_RE = /[的了吗呢吧]/
const COVERAGE_SEGMENTER = new Intl.Segmenter('zh', { granularity: 'word' })

// 用真实分词而非滑窗 n-gram 取覆盖率词项：滑窗会把「今天花了」拆出跨词碎片「天花」冒充强词。
function coverageQueryTerms(query) {
  const out = new Set()
  for (const part of COVERAGE_SEGMENTER.segment(String(query || ''))) {
    if (!part.isWordLike) continue
    const term = part.segment.normalize('NFKC').toLowerCase()
    if (term.length < 2 || COVERAGE_DIGIT_RE.test(term)) continue
    if (COVERAGE_STOP_TERMS.has(term) || COVERAGE_AUX_RE.test(term)) continue
    out.add(term)
  }
  return [...out]
}

function isStrongCoverageTerm(term) {
  return Boolean(term) && !CJK_SINGLE_RE.test(term) && !COVERAGE_DIGIT_RE.test(term)
    && !COVERAGE_STOP_TERMS.has(term) && !COVERAGE_AUX_RE.test(term) && term.length >= 2
}

function entryCoverageText(entry = {}) {
  const tags = Array.isArray(entry.tags) ? entry.tags.join(' ') : ''
  const captions = (Array.isArray(entry.attachments) ? entry.attachments : []).map(item => item?.caption || '').join(' ')
  return `${entry.title || ''} ${entry.content || ''} ${tags} ${captions}`.normalize('NFKC').toLowerCase()
}

function coverageTextHas(text, term) {
  if (!/^[a-z0-9_-]+$/i.test(term)) return text.includes(term)
  // 查询词不含连字符时，连字符视为词边界（如 independent 命中 independent-rare-token）。
  const cls = term.includes('-') ? 'a-z0-9_-' : 'a-z0-9_'
  return new RegExp(`(^|[^${cls}])${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^${cls}])`).test(text)
}

const coverageCorpusCache = new WeakMap()
const COVERAGE_INACTIVE_STATUSES = new Set(['archived', 'suppressed', 'pending_review'])

function coverageCorpusTextsOf(index, fallbackDocs) {
  if (!index?.entries || typeof index.entries !== 'object') return fallbackDocs.map(doc => doc.text)
  const cached = coverageCorpusCache.get(index)
  if (cached) return cached
  const texts = Object.values(index.entries)
    .filter(entry => entry && !COVERAGE_INACTIVE_STATUSES.has(entry.status || 'active'))
    .map(entryCoverageText)
  if (Object.isFrozen(index) || Object.isFrozen(index.entries)) {
    coverageCorpusCache.set(index, texts)
  }
  return texts
}

function annotateLexicalCoverage(files, query, index = null, aliasGroups = []) {
  if (!Array.isArray(files) || !files.length) return files
  const groups = (aliasGroups || []).filter(group => Array.isArray(group) && group.length > 1)
  const groupedAliases = new Set(groups.flat())
  const terms = coverageQueryTerms(query).filter(term => !groupedAliases.has(term))
  const units = [...terms.map(term => [term]), ...groups.map(group => [...new Set(group.map(item => String(item).normalize('NFKC').toLowerCase()))])]
  if (!units.length) return files
  // 只对词法排名前 N 的候选做词面复验；长句在千级库上可能有上千条命中，
  // 对全部命中文档重新分词会同步阻塞主线程 200ms+。
  const candidates = files
    .filter(file => Number(file?.lexical) > 0)
    .slice()
    .sort((a, b) => (Number(b.lexical) || 0) - (Number(a.lexical) || 0))
    .slice(0, COVERAGE_REVERIFY_LIMIT)
  const docs = candidates.map(file => ({ file, text: entryCoverageText(file.entry) }))
  // 词频在完整活跃语料而非 Top-N 命中子集上统计：3 条同主题记忆同时命中子集不应误判为停用词。
  const corpusTexts = coverageCorpusTextsOf(index, docs)
  const dfCap = Math.max(2, Math.ceil(corpusTexts.length * 0.15))
  const unitDf = units.map(unit => {
    let count = 0
    for (const text of corpusTexts) if (unit.some(term => coverageTextHas(text, term))) count += 1
    return count
  })
  for (const { file, text: docText } of docs) {
    let matched = 0
    let strongMatched = false
    for (let i = 0; i < units.length; i += 1) {
      const unit = units[i]
      if (!unit.some(term => coverageTextHas(docText, term))) continue
      matched += 1
      if (unitDf[i] <= dfCap && unit.some(isStrongCoverageTerm)) strongMatched = true
    }
    file.lexicalCoverage = matched === 0 ? 0 : (strongMatched ? 1 : matched / units.length)
  }
  // 未进入 Top-N 复验窗口的候选不能以“无 coverage”绕过自动门控。
  const annotated = new Set(docs.map(doc => doc.file))
  for (const file of files) {
    if (!annotated.has(file) && Number(file?.lexical) > 0) file.lexicalCoverage = 0
  }
  return files
}
// Semantic fusion uses RRF: each route contributes a
// rank term and the merged score is normalised to the best fused hit before the
// existing mood/strength/MMR pipeline sees it. The candidate cap keeps a long
// library from turning every turn into two full scans.
const HYBRID_RRF_K = 60

const LEXICAL_DOMINANT_MIN = 24
const LEXICAL_DOMINANCE_RATIO = 4

function lexicalEvidence(file) {
  return Math.max(0, Number(file?.lexicalEvidence ?? file?.lexical) || 0)
}

// RP 会话常在问题前带场景/世界前缀（如「夜班便利店与灯塔故事这边，...」）。
// 这段前缀对排序是噪声：它会把同世界的背景条目顶到前面，盖住真正被问的主题。
// 只剥离「短场景前缀 + 这边/那边/这里/那里 + 逗号」这种明确形态，不改普通问题。
const TOPIC_SUMMARY_QUERY_RE = /汇总|总结|摘要|清单|目录|盘点|哪组|这组|一组|所有|全部|记得哪些|都有什么|一共|总共/u
function focusQueryText(query) {
  const text = String(query || '').trim()
  const match = text.match(/^[^，,。.!！?？\n]{1,40}(?:这边|那边|这里|那里)[，,]\s*(.+)$/u)
  return match?.[1]?.trim() || text
}

function dominanceQuery(query) {
  const body = transcriptBody(String(query || ''))
  const englishStyle = new Set('please answer respond reply clearly concisely accurately naturally briefly politely with accurate context and natural language avoid repetition unnecessary details use a an the in tone keep responses short concise clear do not repeat yourself'.split(' '))
  let removed = false
  const topic = body.replace(/[^。.!！?？\n]+[。.!！?？]?/g, sentence => {
    const text = sentence.trim().replace(/^\[[^\]\n]{1,64}\]\s*/, '')
    if (/[?？]$/.test(text)) return sentence
    let styleOnly = false
    if (/^(?:请|务必|不要|避免)/.test(text) && /自然|简洁|语气|重复|条理/.test(text)) {
      const rest = text.replace(/请|你|务必|用|以|根据|结合|上下文|准确|理解|我的|问题|不要|避免|机械|重复|给出|自然|简洁|且|有|条理|的|语气|回答|回复|细节|多余|冗长|[\s，,。.!！]/g, '')
      styleOnly = !rest
    }
    if (/^(?:please\s+)?(?:answer|respond|reply|avoid|use|keep|do not)\b/i.test(text)) {
      const words = text.toLowerCase().match(/[a-z]+/g) || []
      styleOnly = words.length > 0 && words.every(word => englishStyle.has(word)) && !/[^a-z\s,.!'-]/i.test(text)
    }
    if (!styleOnly) return sentence
    removed = true
    return ''
  })
  return removed && /[\p{L}\p{N}]/u.test(topic) ? topic.trim() : body
}

function inheritLexicalEvidence(file, source) {
  if (file.lexical === undefined && source.lexical === undefined && file.lexicalEvidence === undefined && source.lexicalEvidence === undefined) return file
  return {
    ...file,
    lexical: Math.max(Number(file.lexical) || 0, Number(source.lexical) || 0),
    lexicalEvidence: Math.max(lexicalEvidence(file), lexicalEvidence(source)),
  }
}

function applyLexicalDominance(files, stage) {
  const ranked = files.slice().sort((a, b) => lexicalEvidence(b) - lexicalEvidence(a))
  const topLex = lexicalEvidence(ranked[0])
  const second = lexicalEvidence(ranked[1])
  const dominant = topLex >= LEXICAL_DOMINANT_MIN && topLex >= second * LEXICAL_DOMINANCE_RATIO
  const floor = 1 / (1 + topLex / 50)
  const scored = files.map(file => {
    const { lexicalDominant, lexicalDiscount, lexicalDominantId, dominanceStage, ...fusion } = file.fusion || {}
    const raw = fusion.rawRetrievalScore ?? file.retrievalScore
    // 微弱词法证据不能比零词法证据更差；每次筛选后从未折减分值重新计算。
    const discount = dominant ? Math.max(floor, Math.sqrt(Math.min(1, lexicalEvidence(file) / topLex))) : 1
    return {
      ...file,
      retrievalScore: Math.min(1, raw * discount),
      fusion: { ...fusion, rawRetrievalScore: raw,
        ...(dominant ? { lexicalDominant: topLex, lexicalDiscount: discount, lexicalDominantId: ranked[0].name, dominanceStage: stage } : {}) },
    }
  })
  return {
    files: scored,
    dominance: dominant ? { topLex, second, id: ranked[0].name, stage, discounted: scored.filter(file => file.fusion.lexicalDiscount < 1).length } : null,
  }
}
const HYBRID_CANDIDATE_MIN = 12
const HYBRID_CANDIDATE_MAX = 40
const HYBRID_SEMANTIC_TIMEOUT_MS = 15_000
// An empty query carries no lexical signal, so the only order available is recency.
// The caller still wants a page of it, never the whole library: every later stage
// (score, weak cut, MMR) is linear or worse in the pool size, and MMR compares each
// remaining candidate against everything it has already chosen.
const EMPTY_QUERY_SCAN_LIMIT = 200
// A query date and an entry's absolute_date agreeing is a tie-breaker, not a score of
// its own. Multiplicative so it can only reorder documents that already matched the
// text; a date-only match is placed strictly below every real hit. Global recall has
// always used 1.35 here — this is the lexical path catching up to it.
const DATE_MATCH_FACTOR = 1.35
const DATE_ONLY_RATIO = 1000
// MMR costs O(pool x limit) similarity calls, and the pool used to be "every document
// with a non-zero lexical score". With CJK unigram tokenisation one common character
// makes that the whole library. MMR needs only a few alternatives for each selection.
const MMR_POOL_FACTOR = 4
const MMR_POOL_MIN = 24
const LAYERS = ['long_term', 'short_term', 'must_remember']
// These three are read back by the injector to decide how a memory may be spoken and
// where it may appear. An unchecked typo would silently mean "no suffix at all", so
// they are validated on the way in rather than trusted on the way out.
const DISCLOSURES = ['can_tell', 'only_if_asked', 'never_say']
const OWNERS = ['me', 'us', 'about_user', 'about_project']
// `session` used to be a third level here. It is gone: see `lib/visibility.js` for why
// a lease on one conversation could not express anything useful, and what replaced it
// (`context`: channel / character / world / branch). Legacy entries are read as shared.
const VISIBILITIES = STORED_VISIBILITIES
// Where the memory came from. This is not decoration: 'user_said' means the words are
// quotable, everything else means they are our own reconstruction and must be hedged
// when repeated. Defaulting to 'user_said' labelled every model-inferred memory as a
// quote, which systematically inflated confidence in things nobody had said.
// Assistant-authored statements and tool results need distinct provenance; they must
// not be presented as user quotations or discarded as non-user events.
const SOURCES = ['user_said', 'assistant_said', 'told', 'imagined', 'inferred', 'tool']
const SOURCE_KINDS = ['user_said', 'assistant_said', 'told', 'imagined', 'inferred', 'tool']

function rememberRecallError(exec, error) {
  const message = String(error?.message || error)
  warn('managed vector recall degraded to lexical: ' + message)
  const sessionId = sessionIdOf(exec)
  if (sessionId) setRecallError(sessionId, message)
  return message
}

function clearRecallError(exec) {
  const sessionId = sessionIdOf(exec)
  if (sessionId) setRecallError(sessionId, null)
}

async function managedRecall({ exec, index, sourceEmpty, query, topK, libraryId, automatic = false, historical = false, allowFaded = false, intent, retrieveImpl, byId = false, domain = null, disclosureAsked = false, speakerFilter = null, binding = undefined, timeoutMs = HYBRID_SEMANTIC_TIMEOUT_MS, vectorCandidateK = null, fusionWeights = null, coverageQuery = null, aliasGroups = [] }) {
  // Private lexical statistics must use the same eligible corpus as final fusion.
  // Exact-id reads and the global domain-scoped route keep their existing contract.
  const gate = { automatic, historical, allowFaded, sessionId: memorySessionId(exec), binding, disclosureAsked, speakerFilter }
  const filter = libraryId && !byId ? (file) => crossLibraryEligible(file.entry, gate) : undefined
  let localCache = null
  const getLocal = () => localCache ||= localRecall(index, query, filter, { libraryId, cacheKey: `${libraryId ? `lib:${libraryId}` : `global:${domain || 'all'}`}:${gateCacheSuffix(gate)}`, topK, allowHistorical: historical, allowFaded, coverageQuery, aliasGroups })
  let local
  try {
    if (intent.error) throw intent.error
    const captured = intent.route === 'managed-local' ? captureGeneration() : null
    if (byId) return { ...getLocal(), recallRoute: 'local' }
    const db = captured ? (libraryId ? captured.libraries[libraryId] : captured.global) : (libraryId ? memoryDbPath(libraryId) : globalDbPath())
    if (!db) {
      // A missing vector database is durable; surfacing the same retrieval error on
      // every turn would invite futile retries. Fall back to local retrieval and keep
      // the condition in diagnostics; semantic retrieval can recover after the vector
      // database is restored.
      // When the index is empty, both retrieval paths are empty, so no warning helps.
      // Reuse the already-loaded full index for this check, not a domain-filtered copy;
      // do not load or clone it again.
      if (!sourceEmpty) {
        warn('managed vector generation has no database for library ' + (libraryId ?? 'global') + ' — recall degraded to local-only')
        record({ kind: 'vector', level: 'warn', scope: libraryId ? 'library' : 'global', message: '向量库未生成，召回降级 local-only', detail: { libraryId, route: intent.route } })
        // 自动追平：向量已启用时 force 重建一次代际，把缺库索引补进向量库（幂等护栏在服务内）。
        // 动态 import：local-vector-service → memu → memory 存在模块环，静态引会扩大环面。
        void import('./local-vector-service.js')
          .then((svc) => svc.maybeAutoRebuildVectorGeneration())
          .catch(() => {})
      }
      return { ...getLocal(), recallRoute: 'local-fallback' }
    }
    // Cache only successful semantic recalls. byId and local-fallback paths bypass it;
    // producer failures are not cached and continue through local fallback. The cache
    // key includes every input that affects fusion: memoryRevision() changes after
    // index/state writes, captureGeneration() changes with the vector generation, and
    // the 120-second TTL covers cross-process writes and missed invalidations.
    // recallCache.bumpGeneration() provides explicit invalidation.
    const binding = peekBinding(exec)
    const configuredVectorK = Number(vectorCandidateK)
    const cacheKey = recallCacheKey({
      query, topK, libraryId, byId, route: intent.route, generation: captured?.token ?? null,
      revision: memoryRevision(), domain, automatic,
      sessionId: memorySessionId(exec), context: binding?.memoryContext ?? null,
      disclosureAsked, speakerFilter, vectorCandidateK: configuredVectorK || null, fusionWeights: fusionWeights || null,
      historical, allowFaded, scopeKey: binding?.scopeKey ?? null,
      scopeGeneration: scopeGenerationOf(binding), domainIsolation: domainIsolationEnabled(),
      folderPolicy: binding?.scopeKey ? getWorkspacePolicy(binding.scopeKey) : null,
    })
    const result = await recallCache.wrap(cacheKey, async () => {
      const effectiveVectorK = Number.isFinite(configuredVectorK) && configuredVectorK > 0
        ? Math.max(1, Math.min(HYBRID_CANDIDATE_MAX, Math.floor(configuredVectorK)))
        : Math.max(24, hybridCandidateLimit(topK))
      const allowedNames = new Set(
        Object.entries(index?.entries || {})
          .filter(([id, entry]) => isActive(entry, { allowHistorical: historical, allowFaded }) && (!filter || filter({ name: id, entry })))
          .map(([id]) => id),
      )
      // Kick the vector request off first, then do the synchronous lexical pass
      // while the engine/worker round-trip is in flight. Cache hits skip both.
      const semanticPromise = retrieveImpl({ query, db, route: intent.route, topK: effectiveVectorK, allowedNames, timeoutMs })
      const localResult = getLocal()
      const semantic = await semanticPromise
      if (semantic?.parseWarning) throw new Error(semantic.parseWarning)
      if (!Array.isArray(semantic?.files)) throw new Error('managed vector recall returned no file list')
      if (captured) assertGeneration(captured)
      const fusedLimit = Number.isFinite(configuredVectorK) && configuredVectorK > 0
        ? Math.max(1, Math.min(HYBRID_CANDIDATE_MAX, Math.max(hybridCandidateLimit(topK), Math.floor(configuredVectorK))))
        : hybridCandidateLimit(topK)
      const fused = fuseRecallCandidates({ local: localResult.files, semantic: semantic.files, index,
        limit: fusedLimit, automatic, allowFaded, allowHistorical: historical,
        disclosureAsked: libraryId ? disclosureAsked : detectQueryIntent(query) === 'boundary',
        speakerFilter: libraryId ? speakerFilter : detectSpeakerQuery(query), sessionId: memorySessionId(exec), route: 'managed-vector-rrf',
        lexicalWeight: fusionWeights?.lexical ?? 1, semanticWeight: fusionWeights?.semantic ?? 1,
        preferSummary: TOPIC_SUMMARY_QUERY_RE.test(query) })
      return { ...semantic, files: fused.files, recallRoute: 'managed-vector-rrf', fusion: fused.debug, vectorGeneration: captured?.token ?? null }
    })
    local = getLocal()
    if (!local.errors?.length) clearRecallError(exec)
    // 缓存命中后仍按当前资格复核一次，避免跨作用域变更窗口带出旧候选。
    const freshFiles = (result.files || []).filter(file => crossLibraryEligible(file.entry, gate) && (!filter || filter(file)))
    const finalResult = freshFiles.length === result.files?.length && freshFiles.every((f, i) => f === result.files[i]) ? result : { ...result, files: freshFiles }
    return local.errors?.length ? { ...finalResult, errors: [...(finalResult.errors || []), ...local.errors] } : finalResult
  } catch (error) {
    const reason = rememberRecallError(exec, error)
    local ||= getLocal()
    return { ...local, recallRoute: 'local-fallback', errors: [...(local.errors || []), 'semantic recall failed: ' + reason] }
  }
}

function checkEnums({ disclosure, owner, visibility, source }) {
  if (disclosure !== undefined && !DISCLOSURES.includes(disclosure)) {
    throw new Error(`disclosure must be ${DISCLOSURES.join(', ')}`)
  }
  if (owner !== undefined && !OWNERS.includes(owner)) {
    throw new Error(`owner must be ${OWNERS.join(', ')}`)
  }
  if (visibility !== undefined && !VISIBILITIES.includes(visibility)) {
    // A model that remembers the old level needs to be told what replaced it, or it will
    // simply retry the same value: `session` was removed because it could not express
    // "readable by this character in another conversation" — that is `context`.
    if (visibility === LEGACY_SESSION) {
      throw new Error("visibility 'session' was removed: use 'shared' (the whole folder) or 'secret' (recall only, never auto-injected), and scope a memory to a channel/character/world/branch with the context fields")
    }
    throw new Error(`visibility must be ${VISIBILITIES.join(', ')}`)
  }
  if (source !== undefined && !SOURCES.includes(source)) {
    throw new Error(`source must be ${SOURCES.join(', ')}`)
  }
}

function checkSourceKind(value) {
  if (value !== undefined && value !== null && !SOURCE_KINDS.includes(value)) {
    throw new Error(`source_kind must be ${SOURCE_KINDS.join(', ')}`)
  }
}

function normalizeQuoteSpan(value) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('quote_span must be an object like {seq, turn, textHash}')
  const span = {}
  for (const key of ['seq', 'turn']) {
    if (value[key] === undefined || value[key] === null) continue
    const number = Number(value[key])
    if (!Number.isSafeInteger(number) || number < 0) throw new Error(`quote_span.${key} must be a non-negative integer`)
    span[key] = number
  }
  if (value.textHash !== undefined && value.textHash !== null) {
    const hash = String(value.textHash)
    if (!hash || hash.length > 128) throw new Error('quote_span.textHash must be a short string')
    span.textHash = hash
  }
  if (value.ev !== undefined && value.ev !== null) {
    const ev = String(value.ev).trim()
    if (!/^e-[0-9a-f]{16}$/.test(ev)) throw new Error('quote_span.ev must be an evidence id like e-0123456789abcdef')
    span.ev = ev
  }
  if (value.quote !== undefined && value.quote !== null) {
    const quote = String(value.quote).trim()
    if (!quote || quote.length > 2000) throw new Error('quote_span.quote must be a non-empty string up to 2000 characters')
    span.quote = quote
  }
  return Object.keys(span).length ? span : null
}

function normalizeKnownBy(value) {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value) || value.length > 30) throw new Error('known_by must be an array of at most 30 identities')
  const result = []
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim() || item.length > 128) throw new Error('known_by entries must be non-empty strings up to 128 characters')
    if (!result.includes(item.trim())) result.push(item.trim())
  }
  return result
}

function factContextOf(entry) {
  return effectiveEntryContext(entry) || {}
}

function reviewDraftEntry(entry, context, changes = {}) {
  const draft = { ...structuredClone(entry), ...changes, context: structuredClone(context || {}) }
  if (draft.context.branchId) draft.branch_id = draft.context.branchId
  else delete draft.branch_id
  if (Array.isArray(draft.context.knownBy) && draft.context.knownBy.length) draft.known_by = [...draft.context.knownBy]
  else delete draft.known_by
  return draft
}

function nextFactVersion(entries, factKey, context, excludeId = null) {
  let max = 0
  for (const [id, entry] of Object.entries(entries || {})) {
    if (id === excludeId || !entry || entry.fact_key !== factKey) continue
    if (!sameFactContext(factContextOf(entry), context)) continue
    const version = Number(entry.version)
    if (Number.isFinite(version)) max = Math.max(max, version)
  }
  return max + 1
}

function relationTarget(index, ref, { context, sessionId, label, exactRelation }) {
  const targetId = resolveEntryId(index, ref, exactRelation)
  const target = index.entries[targetId]
  if (!target) throw new Error(`${label} target is missing: ${targetId}`)
  if (['archived', 'suppressed', 'superseded', 'pending_review'].includes(target.status)) {
    throw new Error(`${label} target ${targetId} is ${target.status}; only an active memory can be related to`)
  }
  if (!sameFactContext(factContextOf(target), context)) throw new Error(`${label} target belongs to another conversation scope`)
  if (sessionId && !visibleForDedupe(target, sessionId)) throw new Error(`${label} target is not visible in this conversation`)
  return { id: targetId, entry: target }
}

// Below this, the present-mood read is noise and must not bend retrieval at all.
const MOOD_MIN_STRENGTH = 0.15
// Three host shapes reach this function: a ToolExecution / pre-step payload /
// system-prompt context (`{ agent }`), and — on the injection path — the Agent
// itself. The Agent has no `.agent`, so reading only the first shape returned
// null there and made every per-turn recall fail silently.
export function sessionIdOf(exec) {
  return exec?.agent?.session?.header?.id
    || exec?.session?.header?.id
    || exec?.agent?.id
    || null
}

export function bindingFor(exec) {
  const sessionId = sessionIdOf(exec)
  if (!sessionId) return null
  const header = exec?.agent?.session?.header || {}
  return ensureSession(sessionId, { cwd: header.cwd, agentPreset: header.agentPreset })
}

// Read-only twin of `bindingFor`. The agent-facing paths want `ensureSession`
// because a first write should auto-bind the conversation to its folder's library;
// pure reads must not create anything, since an RPC that invents an empty cwd
// would otherwise materialize a placeholder library for an unbound conversation.
export function peekBinding(exec) {
  const sessionId = sessionIdOf(exec)
  return sessionId ? getSessionBinding(sessionId) : null
}

function memorySessionId(exec) {
  return peekBinding(exec)?.memoryOwnerSessionId || sessionIdOf(exec)
}

/**
 * The binding a caller already holds is only a valid shortcut for the session-scoped
 * visibility lookup when it is the session that rule would read. A consolidation
 * fork reads through `memoryOwnerSessionId`, which is a different binding, so those
 * paths keep the old per-call lookup instead of borrowing the wrong context.
 */
function bindingForSession(exec, binding, sessionId) {
  return binding && sessionIdOf(exec) && sessionIdOf(exec) === sessionId ? binding : undefined
}

export function domainOf(binding) {
  return binding?.domainOverride || binding?.domain || 'general'
}

// The memory browser works on a library directly, with no session in hand, while
// every agent-facing path resolves through the session binding.
export function resolveLibrary({ exec, libraryId, readOnly = false }) {
  const id = libraryId === undefined || libraryId === null || libraryId === '' ? null : String(libraryId)
  if (id !== null) {
    const lib = getLibrary(id)
    if (!lib) throw new Error(`unknown library: ${id}`)
    const binding = peekBinding(exec)
    assertLibraryAccess(lib, binding)
    if (sessionIdOf(exec) && (!binding || binding.libraryId !== id)) throw new Error('library is not bound to this conversation')
    if (binding) assertScopeEnabled(binding)
    // 无会话调用没有 binding：退到库所属文件夹的策略，同类判据一处不漏。
    else assertLibraryEnabled(lib)
    return { libraryId: lib.id, binding }
  }
  const binding = readOnly ? peekBinding(exec) : bindingFor(exec)
  if (!binding) throw new Error('no bound session')
  assertConsolidationParent(binding)
  // A binding without a library means the conversation explicitly opted out of
  // private memory. Writing through it used to land in `index/null.json` — a
  // "successful" write that can never be recalled. Refuse with an actionable
  // message instead.
  if (!binding.libraryId) {
    throw new Error('this conversation has no memory library; enable private memory in Settings → Folders or pick a library for the new session')
  }
  assertLibraryAccess(getLibrary(binding.libraryId), binding)
  return { libraryId: binding.libraryId, binding }
}

// The sidebar switches (and the folder ceiling behind them) must constrain tool
// calls too, not just injection. One gate, sourced from `effectiveScope` so the
// folder policy is always part of the answer.
function assertConsolidationParent(binding) {
  if (!binding?.consolidationFork) return
  const parent = getSessionBinding(binding.parentSessionId)
  if (!parent || !binding.parentScopeGeneration || scopeGenerationOf(parent) !== binding.parentScopeGeneration) {
    throw new Error('DSH_MEMU_SCOPE_STALE: consolidation worker parent authorization changed')
  }
}

function assertScopeEnabled(binding, { layer = 'library' } = {}) {
  if (!binding) return
  assertConsolidationParent(binding)
  if (binding.consolidationFork && layer === 'global') throw new Error('DSH_MEMU_WORKER_RESTRICTED: private worker cannot access global memory')
  const scope = effectiveScope(binding)
  if (layer === 'library' && binding.libraryId) assertLibraryAccess(getLibrary(binding.libraryId), binding)
  if (layer === 'library' && !scope.useLibrary) {
    throw new Error(scope.libraryBlocked
      ? 'private memory is disabled for this folder; enable it in Settings → Folders first'
      : 'private memory is turned off for this conversation')
  }
  if (layer === 'global' && !scope.useGlobal) {
    throw new Error(scope.globalBlocked
      ? 'global memory is disabled for this folder; enable it in Settings → Folders first'
      : 'global memory is turned off for this conversation')
  }
}

/**
 * 无会话调用（MCP server / 脚本）没有 binding 可查，退到库所属文件夹的策略。
 * 用户在设置里关掉的库，不能因为「调用方没有会话」就重新打开——否则同一份数据
 * 在宿主里被禁、换个入口又能写。
 */
function assertLibraryEnabled(lib) {
  if (!lib) return
  assertLibraryAccess(lib, null)
  if (getWorkspacePolicy(lib.scopeKey)?.useLibrary === false) {
    throw new Error('private memory is disabled for this folder; enable it in Settings → Folders first')
  }
}

function clampText(text, max) {
  const s = String(text || '')
  return s.length > max ? s.slice(0, max) : s
}

/**
 * Accepts a full id, or an unambiguous prefix of one. Models mistype long ids;
 * failing the whole call over one character costs a retry and the tokens that go
 * with it, while an ambiguous prefix can safely list its candidates.
 */
export function resolveEntryId(index, ref, exact = false) {
  const clean = String(ref || '').trim().replace(/\.md$/, '')
  if (!clean) throw new Error('id is required')
  if (index.entries?.[clean]) return clean
  if (exact) throw memoryReadError('MEMORY_NOT_FOUND', 'that reference is no longer available')
  const matches = Object.keys(index.entries || {}).filter((id) => id.startsWith(clean))
  if (matches.length === 1) return matches[0]
  if (matches.length > 1) {
    throw new Error(`ambiguous id "${ref}"; candidates: ${matches.slice(0, 8).join(', ')}${matches.length > 8 ? ', …' : ''}`)
  }
  throw new Error(`unknown memory: ${ref}`)
}

function parseExplicitInstant(value, label) {
  if (value === undefined || value === null || String(value).trim() === '') return null
  const at = Date.parse(String(value))
  if (!Number.isFinite(at)) throw new Error(`${label} must be an explicit ISO date/time`)
  return new Date(at)
}

// The turn's logical time is the only clock a relative date may be resolved
// against. A user saying "明天" in a scene set in 1998 must not get the wall
// clock's tomorrow. Order: an explicit per-write stamp, the context's occurredAt,
// then the conversation's sceneTime, and only then the wall clock.
function sceneTimeOf({ binding, context, observedAt } = {}) {
  return parseExplicitInstant(observedAt, 'observed_at')
    || parseExplicitInstant(context?.occurredAt, 'occurred_at')
    || parseExplicitInstant(binding?.sceneTime, 'scene_time')
    || new Date()
}

function dateOnlyFieldOrNull(value) {
  if (value === undefined || value === null || String(value).trim() === '') return null
  return parseAbsoluteDate(value) || null
}

function dateOnlyField(value, label) {
  if (value === undefined) return undefined
  if (value === null || String(value).trim() === '') return null
  const normalized = parseAbsoluteDate(value)
  if (!normalized) throw new Error(`${label} must be YYYY-MM-DD`)
  return normalized
}

const DATE_PRECISIONS = ['day', 'month', 'year', 'unknown']

/**
 * Writes the structured date fields event_time / observed_at / absolute_date /
 * date_precision / valid_from / valid_to / date_source without rewriting the body.
 * Do not guess failed parses; use date_precision=unknown only when relative time
 * language is present.
 */
function temporalFieldsOf({ title, content, scene, salientDate, absoluteDate, validFrom, validTo, datePrecision }) {
  if (datePrecision !== undefined && datePrecision !== null && !DATE_PRECISIONS.includes(datePrecision)) {
    throw new Error(`date_precision must be ${DATE_PRECISIONS.join(', ')}`)
  }
  const fields = {
    event_time: scene.toISOString(),
    observed_at: scene.toISOString(),
  }
  const explicit = dateOnlyField(absoluteDate, 'absolute_date')
  const fromSalient = isDatedSalientDate(salientDate) ? salientDate : null
  if (explicit) {
    fields.absolute_date = explicit
    fields.date_precision = datePrecision || 'day'
    fields.date_source = 'explicit'
  } else if (fromSalient) {
    fields.absolute_date = fromSalient
    fields.date_precision = datePrecision || 'day'
    fields.date_source = 'explicit'
  } else {
    const text = `${title || ''}\n${content || ''}`
    const parsed = parseTemporalExpression(text, { now: scene, timeZone: DEFAULT_TIME_ZONE })
    if (parsed) {
      if (parsed.absoluteDate) fields.absolute_date = parsed.absoluteDate
      fields.date_precision = datePrecision || parsed.precision
      fields.date_source = parsed.dateSource
    } else if (hasTemporalHint(text)) {
      fields.date_precision = 'unknown'
      fields.date_source = 'relative'
      // No body/query in diagnostics: failed dates must be visible without leaking
      // private text or pretending an unresolved phrase has a calendar day.
      record({ kind: 'system', level: 'warn', ok: false, message: '日期提示无法解析：保留 unknown 精度，不推断具体日',
        detail: { code: 'TEMPORAL_PARSE_UNRESOLVED', precision: 'unknown' } })
      warn('temporal date parse unresolved; date precision remains unknown')
    }
  }
  const from = dateOnlyField(validFrom, 'valid_from')
  const to = dateOnlyField(validTo, 'valid_to')
  if (from) fields.valid_from = from
  if (to) fields.valid_to = to
  if (fields.valid_from && fields.valid_to && fields.valid_from > fields.valid_to) {
    throw new Error('valid_from must not be after valid_to')
  }
  return fields
}

function observedFile(file, libraryId) {
  if (!libraryId || !file.entry?.attachments?.length) return file
  const attachments = file.entry.attachments.map(item => {
    try { return { ...item, ...attachmentRefs(libraryId, [{ sha256: item.sha256 }])[0] } }
    catch { return { ...item, missing: true } }
  })
  const observed = attachments.some(item => !item.missing)
  return { ...file, strength: (file.strength ?? decayStrength(file.entry)) * (observed ? 1 : 0.85),
    entry: { ...file.entry, attachments, observed,
      accuracy: accuracyOf({ ...file.entry, observed }),
    },
  }
}

// Duplicate/conflict gates may only consult entries this conversation could
// actually surface. `secret` never auto-surfaces; knownBy/context-hidden rows are
// equally invisible. A hidden hit must not leak its id (5.1).
function visibleForDedupe(entry, sessionId) {
  if (!entry || entry.visibility === 'secret') return false
  // Session-less management callers have no conversation binding to apply.
  // Their callers still compare sameFactContext, so include every scoped row
  // instead of treating all boundary-bearing rows as invisible.
  if (!sessionId) return true
  return visibleToSession(entry, sessionId)
}

// Critical-section re-check for the duplicate gate (5.4): the pre-flight scan
// runs before the backend await, so a concurrent writer can land a twin while the
// commit is in flight. Same ruler, same visible scope, one pass inside the lock.
function findNearDuplicate(entries, { id, title, content, context, sessionId, excludeId = null }) {
  const text = `${title || ''} ${content || ''}`
  let duplicate = null
  let hidden = false
  for (const [otherId, other] of Object.entries(entries || {})) {
    if (otherId === id || otherId === excludeId) continue
    if (!isMemoryEligible(other)) continue
    if (!sameFactContext(factContextOf(other), context)) continue
    const similarity = similarTexts(text, `${other.title || ''} ${other.content || ''}`)
    if (!visibleForDedupe(other, sessionId)) {
      if (similarity >= DUP_REJECT_DICE) hidden = true
      continue
    }
    if (similarity > (duplicate?.similarity ?? 0)) duplicate = { id: otherId, similarity }
  }
  return { duplicate, hidden }
}

// The visible tail that the rewrite adds/changes, for a rejection response. Only
// ever computed against a VISIBLE duplicate — a hidden twin's text must not leak.
function nearDuplicateDiff(existingText, candidateText, max = 180) {
  const a = String(existingText || '')
  const b = String(candidateText || '')
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1
  let end = 0
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end += 1
  const added = b.slice(start, b.length - end).trim()
  return clampText(added || b, max)
}

function enrichFiles(result, index) {
  const files = Array.isArray(result?.files) ? result.files : []
  const segments = Array.isArray(result?.segments) ? result.segments : []
  const byName = index?.entries || {}
  return {
    files: files.map((file) => {
      const entry = byName[file.name] || null
      return {
        ...file,
        content: entry ? String(entry.content || '') : '',
        entry,
        strength: decayStrength(entry),
        createdAtIdentity: entry?.createdAt || null,
      }
    }),
    segments,
    resources: Array.isArray(result?.resources) ? result.resources : [],
    raw: result?.raw,
    parseWarning: result?.parseWarning,
  }
}

export { isDisclosureEligible, isMaintenanceEligible, isMemoryEligible }

const isActive = (entry, options = {}) => isMemoryEligible(entry, options)

function assertEntryAccess(entry, exec) {
  if (sessionIdOf(exec) && !visibleToSession(entry, memorySessionId(exec))) {
    throw new Error('memory is not visible to this conversation')
  }
}

// Local mode has no embedding service to rank candidates, so the index itself is
// the retrieval source. The legacy scorer is kept behind
// DSH_MEMU_RECALL_LEXICAL=includes for A/B and one-release rollback; the default
// path is BM25 over the same corpus the curator already uses.
function recallLexicalMode() {
  return process.env.DSH_MEMU_RECALL_LEXICAL === 'includes' ? 'includes' : 'bm25'
}

// 已知实体名单（已确认实体的名字与别名）供查询解析做锚点。只读、fail-open，
// 按库 mtime + TTL 缓存，避免每轮召回重读实体 JSON。
const MAX_KNOWN_ENTITY_NAMES = 2000
const MAX_KNOWN_ENTITY_NAMES_PER_LIB = 1000
const KNOWN_ENTITY_TTL_MS = 45_000
const KNOWN_ENTITY_STOPWORDS = new Set(['我们', '你们', '他们', '她们', '它们', '这里', '那里', '这个', '那个', '自己', '什么', '怎么', '为什么', '现在', '以前', '然后', '但是', '因为', '所以', '可以', '没有', '不是'])
const knownEntityCache = new Map()

function knownEntityFile(libraryId) {
  return path.join(indexDir(), `${libraryId}.entities.json`)
}

async function loadKnownEntityInfo(exec, sources) {
  if (process.env.DSH_MEMU_KNOWN_ENTITIES === '0') return { names: [], groups: [] }
  try {
    const { recallEntities } = await import('./graph.js')
    const names = []
    const groups = []
    const seen = new Set()
    const seenGroups = new Set()
    const sessionId = sessionIdOf(exec) || ''
    const binding = peekBinding(exec)
    const contextKey = JSON.stringify(binding?.memoryContext || null)
    for (const source of sources) {
      const libraryId = source.libraryId
      let items = []
      try {
        const file = knownEntityFile(libraryId)
        const mtimeMs = (() => { try { return fs.statSync(file).mtimeMs } catch { return -1 } })()
        if (mtimeMs < 0) continue
        const now = Date.now()
        const cacheKey = `${libraryId}:${sessionId}:${contextKey}`
        const cached = knownEntityCache.get(cacheKey)
        if (cached && cached.mtimeMs === mtimeMs && now - cached.at < KNOWN_ENTITY_TTL_MS) {
          items = cached.items
        } else {
          const listed = recallEntities({ libraryId, exec, binding, index: source.index })
          items = listed
            .sort((a, b) => Number(Boolean(b.linked)) - Number(Boolean(a.linked))
              || String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
          if (knownEntityCache.size >= 64) knownEntityCache.clear()
          knownEntityCache.set(cacheKey, { mtimeMs, at: now, items })
        }
      } catch { continue }
      let added = 0
      for (const entity of items) {
        const surfaces = [...new Set([entity.name, ...(entity.aliases || [])]
          .map(name => String(name || '').trim())
          .filter(clean => clean.length >= 2 && clean.length <= 30 && !KNOWN_ENTITY_STOPWORDS.has(clean)))]
        if (!surfaces.length) continue
        const groupKey = surfaces.slice().sort().join('\u0000')
        if (!seenGroups.has(groupKey)) {
          seenGroups.add(groupKey)
          groups.push({ name: surfaces[0], aliases: surfaces })
        }
        for (const clean of surfaces) {
          if (!seen.has(clean)) {
            seen.add(clean)
            names.push(clean)
            added += 1
          }
          if (added >= MAX_KNOWN_ENTITY_NAMES_PER_LIB) break
          if (names.length >= MAX_KNOWN_ENTITY_NAMES) return { names, groups }
        }
        if (added >= MAX_KNOWN_ENTITY_NAMES_PER_LIB) break
      }
    }
    return { names, groups }
  } catch {
    return { names: [], groups: [] }
  }
}

function queryTokens(query) {
  const text = String(query || '').toLowerCase()
  const tokens = new Set(text.match(/[a-z0-9_]+/g) || [])
  for (const run of text.match(/[\u3400-\u9fff]+/g) || []) {
    for (let i = 0; i < run.length; i += 1) {
      tokens.add(run[i])
      if (i + 1 < run.length) tokens.add(run.slice(i, i + 2))
    }
  }
  return [...tokens].filter(Boolean)
}

// Legacy includes-count scorer: no IDF, no length normalisation. Only the
// DSH_MEMU_RECALL_LEXICAL=includes path uses it now; it stays so an install can
// be compared or rolled back without editing code.
function lexicalScore(entry, tokens, queryDates = []) {
  if (!tokens.length && !queryDates.length) return 0
  const title = String(entry?.title || '').toLowerCase()
  const content = [entry?.content || '', ...(entry?.attachments || []).map(item => `${item.caption || ''} 图片 ${item.kind || 'image'}`)].join(' ').toLowerCase()
  const tags = (Array.isArray(entry?.tags) ? entry.tags : []).join(' ').toLowerCase()
  let score = 0
  for (const token of tokens) {
    if (title.includes(token)) score += 4
    if (tags.includes(token)) score += 2
    if (content.includes(token)) score += 1
  }
  // Search structured date fields even when the date does not appear in the body.
  if (entry?.absolute_date && queryDates.includes(entry.absolute_date)) score += 4
  // Longer queries should not win just by having more tokens in common; the
  // average keeps scores comparable across one-word and sentence queries.
  return tokens.length ? score / tokens.length : score
}

// Everything the old includes scorer could match must be in the BM25 document too:
// title, body, tags and attachment captions. Dropping tags/captions here would be a
// silent recall regression, not a ranking tweak.
function lexicalDocumentText(entry) {
  const tags = Array.isArray(entry?.tags) ? entry.tags.join(' ') : ''
  const captions = (entry?.attachments || [])
    .map(item => `${item.caption || ''} 图片 ${item.kind || 'image'}`)
    .join(' ')
  return [entry?.content || '', tags, captions].filter(Boolean).join(' ')
}

function byUpdatedDesc(a, b) {
  return String(b.entry?.updatedAt || b.entry?.createdAt || '')
    .localeCompare(String(a.entry?.updatedAt || a.entry?.createdAt || ''))
}

// Fingerprints are admitted at cold load / successful write in state.js.
// Cache scope also carries binding/context/scene qualification; expiry still runs
// on every query, and a changed eligible count changes the corpus key immediately.
const lexicalCorpusCache = createBoundedCache({ name: 'lexicalCorpus', maxBytes: 96 * 1024 * 1024, maxEntries: 32, ttlMs: 60000 })
const derivedIndexRevisions = new WeakMap()
export function lexicalCacheStats() { return lexicalCorpusCache.stats() }

function lexicalCorpusLookupKey(files, cacheKey, revision = null) {
  return cacheKey && revision ? JSON.stringify([cacheKey, revision, files.length]) : null
}

function lexicalCorpusHas(files, cacheKey, revision = null) {
  const key = lexicalCorpusLookupKey(files, cacheKey, revision)
  return Boolean(key && lexicalCorpusCache.get(key))
}

function lexicalCorpusFor(files, cacheKey, revision = null) {
  const key = lexicalCorpusLookupKey(files, cacheKey, revision)
  const cached = key ? lexicalCorpusCache.get(key) : null
  if (cached) return cached
  const corpus = buildCorpus(files.map((file) => ({
    id: file.name,
    title: file.entry?.title || '',
    content: lexicalDocumentText(file.entry),
  })))
  // Recall only consumes tf/len/df and postings. Do not pin a second copy of
  // bodies or token Sets merely because buildCorpus also serves pair matching.
  for (const doc of corpus.docs.values()) { delete doc.entry; delete doc.tokens }
  if (key) lexicalCorpusCache.set(key, corpus)
  return corpus
}

function localIndexFiles(index) {
  return Object.entries(index?.entries || {}).map(([name, entry]) => ({
    name,
    description: entry?.title || '',
    content: String(entry?.content || ''),
    entry,
    strength: decayStrength(entry),
    createdAtIdentity: entry?.createdAt || null,
  }))
}

const CORE_QUERY_STOPWORDS = new Set([
  '是', '谁', '什么', '怎么', '怎样', '怎么样', '哪里', '哪儿', '哪个', '哪些', '为什么', '吗', '呢', '的', '了',
  '和', '与', '及', '在', '有', '做', '干', '发生', '那', '这', '他们', '我们', '你们', '你', '我', '他', '她', '它',
  '请', '问', '一下', '时候', '哪天', '几号', '多久', '多少', '如何', '告诉', '记得', '知道',
])
const CORE_QUERY_STOP_RE = /是|谁|什么|怎么|怎样|怎么样|哪里|哪儿|哪个|哪些|为什么|吗|呢|的|了|和|与|及|在|有|做|干|发生|那|这|他们|我们|你们|你|我|他|她|它|请|问|一下|时候|哪天|几号|多久|多少|如何|告诉|记得|知道/g

const NEGATION_QUERY_RE = /不让|不许|不准|不可以|不可|不能|不要|不得|禁止|别再?|避免/g

function expandedQueryTokens(query) {
  const text = String(query || '')
  const base = tokenize(text)
  if (!NEGATION_QUERY_RE.test(text)) return base
  NEGATION_QUERY_RE.lastIndex = 0
  const canonical = text.replace(NEGATION_QUERY_RE, '不要')
  NEGATION_QUERY_RE.lastIndex = 0
  if (canonical === text) return base
  return [...new Set([...base, ...tokenize(canonical)])]
}

function coreQueryTokens(query) {
  const text = String(query || '').replace(CORE_QUERY_STOP_RE, ' ').normalize('NFKC').toLowerCase()
  const out = new Set()
  const cjkRuns = text.match(/[\u3400-\u9fff\uf900-\ufaff]+/g) || []
  for (const run of cjkRuns) {
    if (run.length < 2) continue
    if (run.length <= 3) {
      if (!CORE_QUERY_STOPWORDS.has(run)) out.add(run)
      continue
    }
    const pieces = []
    let singleBuf = ''
    for (const part of COVERAGE_SEGMENTER.segment(run)) {
      if (!part.isWordLike) continue
      const seg = part.segment.trim()
      if (!seg) continue
      if (seg.length === 1) {
        singleBuf += seg
      } else {
        if (singleBuf.length >= 2) pieces.push(singleBuf)
        else if (singleBuf.length === 1) {
          if (pieces.length) pieces[pieces.length - 1] += singleBuf
          else pieces.push(singleBuf + seg)
          if (pieces[pieces.length - 1].endsWith(singleBuf + seg)) { singleBuf = ''; continue }
        }
        singleBuf = ''
        pieces.push(seg)
      }
    }
    if (singleBuf.length >= 2) pieces.push(singleBuf)
    else if (singleBuf.length === 1 && pieces.length) pieces[pieces.length - 1] += singleBuf
    for (const term of pieces) {
      if (term.length >= 2 && !CORE_QUERY_STOPWORDS.has(term)) out.add(term)
    }
  }
  const nonCjk = text.replace(/[\u3400-\u9fff\uf900-\ufaff]+/g, ' ')
  for (const token of tokenize(nonCjk)) {
    if (token.length >= 2 && !CORE_QUERY_STOPWORDS.has(token)) out.add(token)
  }
  return [...out]
}

/**
 * When every meaningful query term is corpus-wide (BM25 df gate drops them),
 * the remaining terms are usually function words like 是/谁 and recall ranks
 * the wrong memory. Fall back to title/tag matches for the gated core terms,
 * bounded to small libraries so hot paths stay O(1) on large stores.
 */
function expandGatedCoreCandidates(index, query, filter, result, { allowHistorical = false, allowFaded = false, coverageQuery = null, aliasGroups = [] } = {}) {
  try {
    const entries = Object.entries(index?.entries || {})
    if (!entries.length || entries.length > 2000) return result
    const core = coreQueryTokens(query)
    if (!core.length) return result
    const eligible = []
    for (const [id, entry] of entries) {
      if (!isActive(entry, { allowHistorical, allowFaded })) continue
      if (filter && !filter({ name: id, entry })) continue
      eligible.push([id, entry])
    }
    if (!eligible.length) return result
    const dfCap = Math.max(BM25_DF_MIN_POOL, Math.ceil(BM25_DF_RATIO * eligible.length))
    const texts = new Map()
    const df = new Map(core.map(token => [token, 0]))
    for (const [id, entry] of eligible) {
      const title = String(entry.title || '').normalize('NFKC').toLowerCase()
      const content = String(entry.content || '').normalize('NFKC').toLowerCase()
      const tags = (Array.isArray(entry.tags) ? entry.tags : []).join(' ').normalize('NFKC').toLowerCase()
      texts.set(id, { title, content, tags })
      for (const token of core) {
        if (title.includes(token) || content.includes(token) || tags.includes(token)) df.set(token, df.get(token) + 1)
      }
    }
    if (!core.every(token => (df.get(token) || 0) > dfCap)) return result
    const existing = new Set((result.files || []).map(file => file.name))
    const added = []
    for (const [id, entry] of eligible) {
      if (existing.has(id)) continue
      const { title, content, tags } = texts.get(id)
      const titleHits = core.filter(token => title.includes(token)).length
      const contentHits = core.filter(token => content.includes(token)).length
      const tagHits = core.filter(token => tags.includes(token)).length
      if (!titleHits && !tagHits) continue
      const rawScore = (4 * titleHits + 1 * contentHits + 2 * tagHits) / core.length
      const score = rawScore / ((1 + title.length / 60) * (1 + content.length / 120))
      added.push({
        name: id, description: entry.title || '', content: String(entry.content || ''), entry,
        strength: decayStrength(entry), createdAtIdentity: entry.createdAt || null,
        lexical: score, lexicalEvidence: score,
      })
    }
    const files = [...(result.files || []), ...added]
      .sort((a, b) => (Number(b.lexical) || 0) - (Number(a.lexical) || 0) || byUpdatedDesc(a, b))
    annotateLexicalCoverage(files, coverageQuery || query, index, aliasGroups)
    return { ...result, files }
  } catch { return result }
}

function localRecall(index, query, filter = () => true, { cacheKey = null, topK = null, libraryId, allowHistorical = false, allowFaded = false, coverageQuery = null, aliasGroups = [] } = {}) {
  const empty = files => ({ files, segments: [], resources: [], raw: null, parseWarning: null })
  const fileFor = id => {
    const entry = index.entries[id]
    return { name: id, description: entry?.title || '', content: String(entry?.content || ''), entry,
      strength: decayStrength(entry), createdAtIdentity: entry?.createdAt || null }
  }
  const lexicalQuery = coverageQuery || query
  const coverageOpts = { allowHistorical, allowFaded, coverageQuery: lexicalQuery, aliasGroups }
  if (/^(?:g?mem)[-_][a-z0-9_-]+(?:\.md)?$/i.test(String(query || '').trim())) {
    let id = null
    try { id = resolveEntryId(index, String(query).trim()) } catch { return empty([]) }
    const entry = index.entries[id]
    const file = entry ? fileFor(id) : null
    return empty(file && isActive(entry, { allowHistorical, allowFaded }) && filter(file) ? [{ ...file, lexical: 5, lexicalCoverage: 1 }] : [])
  }
  const result = localRecallSource(index, query, filter, { cacheKey, topK, libraryId, allowHistorical, allowFaded })
  annotateLexicalCoverage(result.files, lexicalQuery, index, aliasGroups)
  return expandGatedCoreCandidates(index, query, filter, result, coverageOpts)
}

function localRecallSource(index, query, filter = () => true, { cacheKey = null, topK = null, libraryId = null, allowHistorical = false, allowFaded = false } = {}) {
  const files = localIndexFiles(index).filter((file) => isActive(file.entry, { allowHistorical, allowFaded }) && filter(file))
  if (/^(?:g?mem)[-_][a-z0-9_-]+(?:\.md)?$/i.test(String(query || '').trim())) {
    const id = resolveEntryId(index, String(query).trim())
    return { files: files.filter(file => file.name === id).map(file => ({ ...file, lexical: 5, lexicalCoverage: 1 })), segments: [], resources: [], raw: null, parseWarning: null }
  }
  const queryDates = String(query || '').match(/\d{4}-\d{2}-\d{2}/g) || []
  const topic = dominanceQuery(query)
  const evidenceChanged = topic !== String(query || '')
  if (recallLexicalMode() === 'includes') {
    const tokens = queryTokens(query)
    const evidenceTokens = evidenceChanged ? queryTokens(topic) : null
    const ordered = tokens.length === 0
      ? files.sort(byUpdatedDesc).slice(0, emptyQueryLimit(topK))
      : files
        .map((file) => ({ ...file, lexical: lexicalScore(file.entry, tokens, queryDates),
          lexicalEvidence: lexicalScore(file.entry, evidenceTokens || tokens, []) }))
        .filter((file) => file.lexical > 0)
        .sort((a, b) => b.lexical - a.lexical || byUpdatedDesc(a, b))
    return { files: ordered, segments: [], resources: [], raw: null, parseWarning: null }
  }
  const tokens = expandedQueryTokens(query)
  if (tokens.length === 0) {
    return { files: files.sort(byUpdatedDesc).slice(0, emptyQueryLimit(topK)), segments: [], resources: [], raw: null, parseWarning: null }
  }
  const corpusRevision = indexReadRevision(index) || derivedIndexRevisions.get(index)
  const cacheHit = lexicalCorpusHas(files, cacheKey, corpusRevision)
  const corpus = lexicalCorpusFor(files, cacheKey, corpusRevision)
  const evidenceTokens = evidenceChanged ? expandedQueryTokens(topic) : null
  // When corpus.inverted is already hot in memory for the current index revision,
  // every document with bm25 > 0 is guaranteed to be in corpus.inverted, so avoid
  // opening SQLite synchronously on hot turns; cold turns still pre-filter & resync.
  const ftsCandidates = !cacheHit && files.length > 512 && libraryId
    ? queryUnifiedEntryCandidates({ scope: 'private', libraryId, query, limit: Math.max(256, (Number(topK) || 24) * 8) })
    : null
  let candidateIds = null
  if (files.length > 512 && corpus?.inverted) {
    const dfCap = Math.max(BM25_DF_MIN_POOL, Math.ceil(BM25_DF_RATIO * corpus.size))
    candidateIds = new Set(ftsCandidates || [])
    const allTerms = evidenceTokens ? new Set([...tokens, ...evidenceTokens]) : tokens
    for (const term of allTerms) {
      if ((corpus.df.get(term) || 0) > dfCap) continue
      const postings = corpus.inverted.get(term)
      if (postings) {
        for (const id of postings) candidateIds.add(id)
      }
    }
  }
  const scoreTargets = candidateIds
    ? (candidateIds.size > 0 || queryDates.length > 0
      ? files.filter((file) => candidateIds.has(file.name) || (file.entry?.absolute_date && queryDates.includes(file.entry.absolute_date)))
      : [])
    : files
  const scored = scoreTargets.map((file) => {
    const doc = corpus.docs.get(file.name)
    const lexical = doc ? bm25(tokens, doc, corpus) : 0
    return {
      file,
      lexical,
      lexicalEvidence: evidenceTokens && doc ? bm25(evidenceTokens, doc, corpus) : lexical,
      dateMatch: Boolean(file.entry?.absolute_date && queryDates.includes(file.entry.absolute_date)),
    }
  })
  const best = scored.reduce((max, item) => Math.max(max, item.lexical), 0)
  // With no text hit at all there is nothing to sit below, so a date match gets a
  // seat at all; otherwise it lands a thousandth of the best hit — present, last.
  const dateOnly = best > 0 ? best / DATE_ONLY_RATIO : 1
  const ordered = scored
    .map(({ file, lexical, lexicalEvidence: evidence, dateMatch }) => ({
      ...file,
      ...(evidence === undefined ? {} : { lexicalEvidence: evidence }),
      lexical: lexical > 0
        ? lexical * (dateMatch ? DATE_MATCH_FACTOR : 1)
        : (dateMatch ? dateOnly : 0),
    }))
    .filter((file) => file.lexical > 0)
    .sort((a, b) => b.lexical - a.lexical || byUpdatedDesc(a, b))
  return { files: ordered, segments: [], resources: [], raw: null, parseWarning: null }
}

/** The per-route candidate cap for a requested topK; bounded on both ends. */
export function hybridCandidateLimit(topK) {
  const wanted = Math.max(1, Number(topK) || 1)
  return Math.max(HYBRID_CANDIDATE_MIN, Math.min(HYBRID_CANDIDATE_MAX, wanted * 4))
}

const conflictBacklinks = new WeakMap()
function conflictBacklinksFor(index) {
  if (!index || typeof index !== 'object') return new Map()
  const cached = conflictBacklinks.get(index)
  if (cached) return cached
  const reverse = new Map()
  for (const [id, entry] of Object.entries(index.entries || {})) {
    if (!entry.conflicts_with) continue
    if (!reverse.has(entry.conflicts_with)) reverse.set(entry.conflicts_with, [])
    reverse.get(entry.conflicts_with).push(id)
  }
  conflictBacklinks.set(index, reverse)
  return reverse
}

export function groupConflictCandidates(files, indexesByLibrary, { scope = 'private', canRead = entry => isMemoryEligible(entry, { automatic: true }), maxMembers = 8 } = {}) {
  const indexes = indexesByLibrary instanceof Map ? indexesByLibrary : new Map(Object.entries(indexesByLibrary || {}))
  const libraryGraphs = new Map()
  const graphFor = libraryId => {
    if (libraryGraphs.has(libraryId)) return libraryGraphs.get(libraryId)
    const index = indexes.get(libraryId) || (indexes.size === 1 ? indexes.values().next().value : null)
    const source = index?.entries || {}
    const reverse = conflictBacklinksFor(index)
    const entries = new Map()
    const roots = new Map()
    const components = new Map()
    // Traverse only components touched by actual candidates. The immutable index
    // shares a reverse-edge directory; permission decisions remain request-local.
    const find = id => {
      if (roots.has(id)) return roots.get(id)
      const pending = [id]
      const seen = new Set()
      const members = []
      while (pending.length) {
        const current = pending.pop()
        if (seen.has(current)) continue
        seen.add(current)
        const entry = source[current]
        if (!entry || !canRead(entry, libraryId)) continue
        entries.set(current, entry)
        members.push(current)
        if (entry.conflicts_with) pending.push(entry.conflicts_with)
        for (const from of reverse.get(current) || []) pending.push(from)
      }
      const root = members.slice().sort()[0] || id
      for (const member of members) roots.set(member, root)
      components.set(root, members)
      return root
    }
    const graph = { entries, components, find }
    libraryGraphs.set(libraryId, graph)
    return graph
  }
  const roots = new Map()
  for (const file of files || []) {
    const libraryId = scope === 'global' ? null : file.libraryId ?? indexes.keys().next().value ?? null
    const graph = graphFor(libraryId)
    const root = graph.find(file.name)
    if (!graph.entries.has(file.name)) continue
    const key = JSON.stringify([libraryId, root])
    if (!roots.has(key)) roots.set(key, { libraryId, graph, root, candidates: [] })
    roots.get(key).candidates.push(file)
  }
  return [...roots.values()].map(({ libraryId, graph, root, candidates }) => {
    const ids = graph.components.get(root).slice().sort()
    const unavailableIds = [...new Set(ids.map(id => graph.entries.get(id).conflicts_with).filter(id => id && !graph.entries.has(id)))].sort()
    const key = JSON.stringify([scope, libraryId, [...new Set([...ids, ...unavailableIds])].sort()])
    const ranked = candidates.slice().sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0))
    const byId = new Map(ranked.map(file => [file.name, file]))
    const groupFiles = ids.slice(0, maxMembers).map(id => {
      const file = byId.get(id)
      const entry = file?.entry || graph.entries.get(id)
      return { ...(file || {}), name: id, libraryId, entry, description: entry.title || '', content: String(entry.content || ''),
        strength: file?.strength ?? decayStrength(entry), createdAtIdentity: entry.createdAt || null }
    })
    const refs = groupFiles.map(file => memoryRef({ scope, libraryId, id: file.name, entry: file.entry }))
    const revision = crypto.createHash('sha256').update(JSON.stringify([refs.map(ref => [ref.id, ref.revision]), unavailableIds, ids.length])).digest('hex')
    for (let i = 0; i < groupFiles.length; i++) {
      const ref = { ...refs[i], groupKey: key, groupRevision: revision }
      refs[i] = ref
      groupFiles[i].ref = ref
      groupFiles[i].groupKey = key
      groupFiles[i].groupRevision = revision
    }
    const conflict = ids.length > 1 || unavailableIds.length > 0 || ids.some(id => graph.entries.get(id).conflicts_with)
    return { key, name: key, revision, scope, libraryId, files: groupFiles, refs, conflict,
      complete: unavailableIds.length === 0 && ids.length <= maxMembers && (!conflict || ids.length > 1), truncated: ids.length > maxMembers,
      unavailableIds, memberCount: ids.length, candidateRows: candidates.length,
      score: Number(ranked[0]?.score) || 0, retrieval: Number(ranked[0]?.retrieval) || 0,
      entry: ranked[0]?.entry || null, content: groupFiles.map(file => `${file.entry.title || ''} ${file.content}`).join('\n') }
  })
}

function recentRefMap(refs, scope) {
  return new Map((refs || []).filter(ref => ref?.scope === scope && ref.id && ref.revision).map(ref => [memoryRefKey(ref), ref]))
}

function groupWasSeen(group, recent) {
  return group.refs.length > 0 && group.refs.every(ref => {
    const previous = recent.get(memoryRefKey(ref))
    if (!previous || previous.revision !== ref.revision) return false
    if (!previous.groupKey) return !group.conflict
    return previous.groupKey === group.key && previous.groupRevision === group.revision
  })
}

/** How much of a recency-only result set is worth passing on. */
function emptyQueryLimit(topK) {
  const wanted = Number(topK)
  return Number.isFinite(wanted) && wanted > 0 ? hybridCandidateLimit(wanted) : EMPTY_QUERY_SCAN_LIMIT
}

/**
 * Cap the pool MMR is allowed to see. Order is preserved: the caller has already
 * sorted by score, so the head is exactly what MMR would have picked from first.
 */
function mmrPool(items, max) {
  const limit = Number(max || 0)
  if (!(limit > 0)) return items
  const cap = Math.max(MMR_POOL_MIN, limit * MMR_POOL_FACTOR)
  return items.length <= cap ? items : items.slice(0, cap)
}

/**
 * Reciprocal-rank fusion of lexical index hits and MemU vector hits.
 *
 * Filtering happens before the per-route cap and before fusion: a pending review,
 * an out-of-context entry or an automatic secret must not occupy a candidate slot
 * and then be dropped later. Ids are canonicalised against the live index so the
 * two routes cannot return the same memory twice under a prefix or a .md suffix.
 *
 * The returned retrievalScore is the normalised RRF share with lexical dominance applied.
 * fusion.rawRetrievalScore retains its unadjusted value for later eligibility filtering.
 */
export function fuseRecallCandidates({ local = [], semantic = [], index, limit = HYBRID_CANDIDATE_MIN, automatic = false, allowFaded = false, allowHistorical = false, disclosureAsked = false, speakerFilter = null, sessionId = null, now = Date.now(), route = 'vector-rrf', lexicalWeight = 1, semanticWeight = 1, preferSummary = false } = {}) {
  const entries = index?.entries || {}
  const canonical = (ref) => {
    const raw = String(ref || '').trim()
    if (!raw) return null
    try { return resolveEntryId(index, raw) } catch {
      const clean = raw.replace(/\.md$/i, '')
      return entries[clean] ? clean : null
    }
  }
  const eligible = (file, route, rank) => {
    const id = canonical(file?.name)
    if (!id) return null
    const entry = entries[id] || file?.entry || null
    if (!entry) return null
    if (!isMemoryEligible(entry, { automatic, now, allowFaded, allowHistorical })) return null
    if (!visibleToSession(entry, sessionId)) return null
    if (automatic && entry.visibility === 'secret') return null
    if (!isDisclosureEligible(entry, { automatic, asked: disclosureAsked })) return null
    if (!speakerMatchesFilter(entry, speakerFilter)) return null
    return { id, entry, file, route, rank }
  }
  const take = (files, route, collapsed) => {
    const picked = []
    // One route can name the same canonical entry more than once: a caller may
    // pass both `mem-x` and `mem-x.md`, and an engine can repeat a hit. Dedupe by
    // canonical id before scoring and truncating, keeping the first (best) rank.
    // Otherwise every duplicate adds another 1/(k+rank) and consumes a slot.
    const seen = new Map()
    // Fact-level folding : id dedupe cannot see "same fact,
    // different id", so a paraphrase cluster would spend one candidate slot per
    // member and crowd real memories out before any ranking runs. A candidate that
    // an accepted candidate already speaks for (slot-aware score >= DUP_DICE on
    // title + body) is recorded and skipped: one cluster, one candidate slot.
    const textCache = new Map()
    const textOf = (item) => {
      let text = textCache.get(item.id)
      if (text === undefined) {
        text = `${item.entry?.title || ''} ${item.entry?.content || ''}`
        textCache.set(item.id, text)
      }
      return text
    }
    for (const file of Array.isArray(files) ? files : []) {
      const item = eligible(file, route, picked.length + 1)
      if (!item) continue
      const duplicate = seen.get(item.id)
      if (duplicate) {
        duplicate.file = inheritLexicalEvidence(duplicate.file, item.file)
        continue
      }
      // Topic-summary queries ask for the grouped memory, not one detail fact:
      // do not fold a summary away merely because its body contains a detail.
      const twin = preferSummary && isTopicSummaryEntry(item.entry)
        ? null
        : picked.find((accepted) => similarTexts(textOf(item), textOf(accepted)) >= DUP_DICE)
      if (twin) {
        seen.set(item.id, twin)
        twin.file = inheritLexicalEvidence(twin.file, item.file)
        collapsed.push({ kept: twin.id, dropped: item.id })
        continue
      }
      seen.set(item.id, item)
      picked.push(item)
      if (picked.length >= limit) break
    }
    return picked
  }
  const routeCollapsed = []
  const localPicked = take(local, 'local', routeCollapsed)
  const semanticPicked = take(semantic, 'semantic', routeCollapsed)
  const merged = new Map()
  const routeWeight = routeName => routeName === 'local' ? Number(lexicalWeight) || 1 : Number(semanticWeight) || 1
  const add = (item) => {
    const current = merged.get(item.id) || { id: item.id, entry: item.entry, file: item.file, rrf: 0, bestRank: Infinity, localRank: null, semanticRank: null, semanticScore: null, routes: [], mergedTogether: [] }
    current.rrf += routeWeight(item.route) / (HYBRID_RRF_K + item.rank)
    current.bestRank = Math.min(current.bestRank, item.rank)
    if (item.route === 'local') current.localRank = item.rank
    else {
      current.semanticRank = item.rank
      // 命中自带原始相似度时透传，跨库融合才有可比分数；缺失保持 null，
      // 上层据此退回显式标记的 rank-only，不伪造可比性。
      const score = item.file?.score == null ? NaN : Number(item.file.score)
      if (Number.isFinite(score)) current.semanticScore = Math.max(current.semanticScore ?? -Infinity, score)
    }
    if (!current.routes.includes(item.route)) current.routes.push(item.route)
    // Prefer the local object when both routes carry the entry: it already has the
    // lexical score and the index-backed content used below by enrichFiles.
    current.file = item.route === 'local'
      ? inheritLexicalEvidence(item.file, current.file)
      : inheritLexicalEvidence(current.file, item.file)
    merged.set(item.id, current)
  }
  for (const item of localPicked) add(item)
  for (const item of semanticPicked) add(item)
  const rows = [...merged.values()]
  // Cross-leg folding . Each leg folded within itself, but the
  // two legs can still meet the same fact under two ids. Keep the highest-rrf member
  // of each cross-leg cluster and let the rest ride along as mergedTogether metadata
  // instead of spending recall slots; this must happen BEFORE mmrSelect, so the
  // diversity ceiling is set by a real spread of memories rather than a cluster.
  const fusionCollapsed = []
  const absorbed = new Set()
  const rowTexts = new Map()
  const textOfRow = (row) => {
    let text = rowTexts.get(row.id)
    if (text === undefined) {
      text = `${row.entry?.title || ''} ${row.entry?.content || ''}`
      rowTexts.set(row.id, text)
    }
    return text
  }
  const hosts = []
  for (const row of rows.slice().sort((a, b) => b.rrf - a.rrf || a.id.localeCompare(b.id))) {
    const rowSummary = preferSummary && isTopicSummaryEntry(row.entry)
    const host = rowSummary && !hosts.some(kept => isTopicSummaryEntry(kept.entry))
      ? null
      : hosts.find((kept) => similarTexts(textOfRow(row), textOfRow(kept)) >= DUP_DICE)
    if (host) {
      host.file = inheritLexicalEvidence(host.file, row.file)
      host.localRank = Math.min(host.localRank ?? Infinity, row.localRank ?? Infinity)
      host.semanticRank = Math.min(host.semanticRank ?? Infinity, row.semanticRank ?? Infinity)
      if (!Number.isFinite(host.localRank)) host.localRank = null
      if (!Number.isFinite(host.semanticRank)) host.semanticRank = null
      if (row.semanticScore !== null) host.semanticScore = Math.max(host.semanticScore ?? -Infinity, row.semanticScore)
      host.routes = [...new Set([...host.routes, ...row.routes])]
      host.bestRank = Math.min(host.bestRank, row.bestRank)
      host.rrf = (host.localRank === null ? 0 : routeWeight('local') / (HYBRID_RRF_K + host.localRank))
        + (host.semanticRank === null ? 0 : routeWeight('semantic') / (HYBRID_RRF_K + host.semanticRank))
      host.mergedTogether.push(row.id)
      absorbed.add(row.id)
      fusionCollapsed.push({ kept: host.id, dropped: row.id })
    } else {
      hosts.push(row)
    }
  }
  const collapsedGroups = new Map()
  for (const { kept, dropped } of [...routeCollapsed, ...fusionCollapsed]) {
    if (!collapsedGroups.has(kept)) collapsedGroups.set(kept, { kept, dropped: [] })
    const group = collapsedGroups.get(kept)
    // The same pair can meet on both routes; report it once.
    if (!group.dropped.includes(dropped)) group.dropped.push(dropped)
  }
  const collapsed = [...collapsedGroups.values()]
  const survivors = rows.filter(row => !absorbed.has(row.id))
  const maxRrf = survivors.reduce((max, row) => Math.max(max, row.rrf), 0) || 1
  const adjusted = applyLexicalDominance(survivors.map(row => ({
    ...row.file,
    name: row.id,
    entry: row.entry,
    retrievalScore: row.rrf / maxRrf,
    fusion: { rrf: row.rrf, bestRank: row.bestRank, localRank: row.localRank, semanticRank: row.semanticRank, routes: row.routes.slice(),
      ...(row.semanticScore !== null ? { semanticScore: row.semanticScore } : {}) },
    ...(row.mergedTogether.length ? { mergedTogether: row.mergedTogether.slice() } : {}),
  })), 'library')
  const files = adjusted.files
    .sort((a, b) => b.retrievalScore - a.retrievalScore
      || a.fusion.bestRank - b.fusion.bestRank
      || a.name.localeCompare(b.name))
  const localIds = new Set(localPicked.map((item) => item.id))
  const semanticIds = new Set(semanticPicked.map((item) => item.id))
  return {
    files,
    debug: {
      route,
      k: HYBRID_RRF_K,
      weights: { lexical: Number(lexicalWeight) || 1, semantic: Number(semanticWeight) || 1 },
      candidateLimit: limit,
      localCandidates: localPicked.length,
      semanticCandidates: semanticPicked.length,
      fused: files.length,
      localOnly: [...localIds].filter((id) => !semanticIds.has(id)).length,
      semanticOnly: [...semanticIds].filter((id) => !localIds.has(id)).length,
      shared: [...localIds].filter((id) => semanticIds.has(id)).length,
      collapsed,
      clusterCount: collapsed.length,
      lexicalDominance: adjusted.dominance,
    },
  }
}

// `relevanceThreshold` is relative, not absolute: recallScore is a product of
// bounded biases, so its scale depends on the library and a fixed cutoff would mean
// different things in different conversations. "Keep what scores within N of the best
// hit" is scale-free, and 0 turns the filter off entirely.
// `retrievalFloor` is the absolute complement : whatever the
// library looks like, a hit whose retrieval share never cleared the floor must not
// pad a topK that a duplicate cluster emptied. 0 turns it off entirely.
function recallThreshold(override, purpose, settings) {
  if (override !== undefined) return override
  // Keep related versions and promises in explicit searches at the stock
  // setting. Respect customized cutoffs, including strict cutoffs and zero.
  if (purpose === 'explicit' && settings.relevanceThreshold === DEFAULT_SETTINGS.relevanceThreshold) return 0.4
  return settings.relevanceThreshold
}

function cutWeakScores(files, threshold, retrievalFloor = 0, percentile = 0) {
  let out = files
  const cut = Number(threshold)
  if (Number.isFinite(cut) && cut > 0) {
    const best = Number(out[0]?.score || 0)
    if (best > 0) out = out.filter((f) => Number(f.score || 0) >= best * cut)
  }
  const floor = Number(retrievalFloor)
  if (Number.isFinite(floor) && floor > 0) out = out.filter((f) => Number(f.retrieval ?? retrievalShare(f, 0)) >= floor)
  // Optional percentile cutoff, disabled by default. Do not pad the result count: a
  // clear no-match stays empty. Input is already sorted by descending score.
  const p = Number(percentile)
  if (Number.isFinite(p) && p > 0 && p < 100 && out.length > 1) {
    const keep = Math.max(1, Math.ceil(out.length * (1 - p / 100)))
    out = out.slice(0, keep)
  }
  return out
}

function recallPercentile() {
  return process.env.DSH_MEMU_RECALL_PERCENTILE === '1' ? 75 : 0
}

function privateWeighted(result, max, context = {}) {
  const started = performance.now()
  const ctx = {
    moodEnabled: false,
    moodValence: 0,
    emotion: null,
    arousal: BASE_AROUSAL,
    dominance: 0,
    firstCreatedAt: null,
    lastCreatedAt: null,
    sessionId: null,
    now: Date.now(),
    queryDates: [],
    speakerFilter: null,
    intent: 'general',
    disclosureAsked: false,
    retrievalFloor: RETRIEVAL_FLOOR,
    lexicalEvidenceGate: false,
    evidenceFloor: AUTOMATIC_EVIDENCE_FLOOR,
    query: '',
    decomposed: null,
    purpose: 'explicit',
    rerankMode: 'bounded',
    rerankCandidateK: 40,
    topicSummary: false,
    ...context,
  }
  const eligible = (result.files || [])
    .filter((f) => isMemoryEligible(f.entry, { automatic: ctx.automatic, now: ctx.now, allowFaded: ctx.automatic !== true, allowHistorical: ctx.allowHistorical === true }))
    // Context is the only scope left: a memory written inside a channel / character /
    // world / branch is recalled only inside that same scope, and a blank scope (`{}`)
    // is one shared scope, so conversations that filled nothing in read each other's
    // memories. Filtering here keeps the anchor and the recall block in agreement.
    .filter((f) => visibleToSession(f.entry, ctx.sessionId))
    .filter((f) => !ctx.automatic || f.entry?.visibility !== 'secret')
    // S6：never_say 由 isMemoryEligible 挡掉；only_if_asked 只在 boundary 意图时放行。
    .filter((f) => isDisclosureEligible(f.entry, { automatic: ctx.automatic === true, asked: ctx.disclosureAsked === true }))
    // S3.2：明确问“我说过/你说过/他说的”时，只留下说话人对得上的条目；
    // 没有 speaker 字段的旧条目保留，避免一次查询把历史记忆全清空。
    .filter((f) => speakerMatchesFilter(f.entry, ctx.speakerFilter))
  let evidenceGatedRows = 0
  const normalEligible = (ctx.automatic === true ? eligible : eligible.filter(f => f.entry?.status !== 'faded'))
    .filter((f) => {
      if (!ctx.automatic || !ctx.lexicalEvidenceGate) return true
      if (f.entry?.absolute_date && Array.isArray(ctx.queryDates) && ctx.queryDates.includes(f.entry.absolute_date)) return true
      if (f.lexicalCoverage === undefined || f.lexicalCoverage === null) return true
      const keep = Number(f.lexicalCoverage) >= (Number.isFinite(Number(ctx.evidenceFloor)) ? Number(ctx.evidenceFloor) : AUTOMATIC_EVIDENCE_FLOOR)
      if (!keep) evidenceGatedRows += 1
      return keep
    })
  const fadedEligible = ctx.automatic === true ? [] : eligible.filter(f => f.entry?.status === 'faded')
  const lexicalMax = Math.max(0, ...eligible.map(f => Number(f.lexical) || 0))
  ctx.lexicalMax = lexicalMax
  const adjusted = result.files?.[0]?.fusion?.rawRetrievalScore === undefined ? null : applyLexicalDominance(normalEligible, 'eligible')
  let items = (adjusted?.files || normalEligible)
    .map((f, i) => {
      const scored = scoreRecallEntry(f, i, ctx)
      return { ...f, score: scored.score, retrieval: scored.retrieval, scoreBreakdown: scored.breakdown }
    })
    .sort((a, b) => b.score - a.score)
  let rerankDebug = null
  let rerankCtx = null
  let rerankMs = 0
  const fusedSemantic = Boolean(result?.fusion && (String(result.recallRoute || '').includes('vector')
    || result.fusion.crossLibrarySemantic === 'score' || result.fusion.crossLibrarySemantic === 'rank-only'))
  const rerankMode = ['off', 'precision'].includes(ctx.rerankMode) ? ctx.rerankMode : 'bounded'
  const rerankEnabled = rerankMode !== 'off' && Boolean(String(ctx.query || '').trim())
  const rerankHead = (list) => {
    if (!rerankEnabled) return list
    const rerankStarted = performance.now()
    const precision = rerankMode === 'precision' && ctx.purpose === 'explicit'
    const configuredK = Number(ctx.rerankCandidateK)
    const k = ctx.automatic ? 12 : (Number.isFinite(configuredK) && configuredK > 0 ? Math.floor(configuredK) : 40)
    const head = list.slice(0, k)
    const tail = list.slice(k)
    rerankCtx = buildRerankContext({
      query: ctx.query,
      intent: ctx.intent,
      decomposed: ctx.decomposed,
      tokens: meaningfulQueryTokens(ctx.query),
      now: ctx.now,
      mode: precision ? 'precision' : 'bounded',
      lexicalEvidenceFactor: fusedSemantic,
    })
    const reranked = rerankCandidates(head, rerankCtx, {
      debug: true,
      maxBoost: precision ? 1.60 : 1.30,
      minBoost: precision ? 0.65 : 0.80,
    })
    rerankDebug = reranked.debug
    const merged = !tail.length ? reranked.items : [...reranked.items, ...tail]
      .map((item, index) => ({ item, index }))
      .sort((a, b) => b.item.score - a.item.score || a.index - b.index)
      .map(row => row.item)
    rerankMs = performance.now() - rerankStarted
    return merged
  }
  items = rerankHead(items)
  const rerankTrace = rerankDebug
    ? {
      mode: rerankCtx?.mode || rerankMode,
      anchors: rerankCtx?.anchors?.length || 0,
      top: (rerankDebug.top || []).slice(0, 3).map(({ id, baseScore, score, factor, factors }) => ({ id, baseScore, score, factor, factors })),
      ms: rerankMs,
      ...(rerankDebug.error ? { error: rerankDebug.error } : {}),
    }
    : rerankMode === 'off' ? { mode: 'off' } : { mode: rerankMode, ...(rerankEnabled ? {} : { skipped: 'empty-query' }) }
  const strong = cutWeakScores(items, ctx.relevanceThreshold, ctx.retrievalFloor, recallPercentile())
  if (ctx.automatic) {
    const recent = recentRefMap(ctx.excludedRefs, 'private')
    const groups = groupConflictCandidates(strong, ctx.indexesByLibrary, { scope: 'private', canRead: ctx.canRead })
    for (const group of groups) {
      const previous = group.refs.map(ref => recent.get(memoryRefKey(ref)))
      group.reintroducedForConflict = group.conflict && previous.some(Boolean) && !groupWasSeen(group, recent)
      group.reintroducedForRevision = group.refs.some((ref, i) => previous[i] && previous[i].revision !== ref.revision)
    }
    const oversized = groups.filter(group => group.truncated)
    const recentGroups = groups.filter(group => !group.truncated && groupWasSeen(group, recent))
    const fresh = groups.filter(group => !group.truncated && !groupWasSeen(group, recent))
    const pool = mmrPool(fresh, max)
    const ranked = mmrSelect(pool, max)
    const files = ranked.chosen.flatMap(group => group.files)
    const allGroups = new Map(groups.map(group => [group.key, group]))
    const skipped = ranked.skipped.map(group => ({
      ...group, kept: allGroups.get(group.kept)?.files[0]?.name || group.kept,
      dropped: group.dropped.flatMap(key => allGroups.get(key)?.files.map(file => file.name) || []),
    }))
    const fusionCollapsed = Array.isArray(result.fusion?.collapsed) ? result.fusion.collapsed : []
    const collapsed = [...fusionCollapsed, ...skipped]
    return { ...result, files, groups: ranked.chosen,
      ...(adjusted ? { fusion: { ...result.fusion, lexicalDominance: adjusted.dominance } } : {}),
      dedup: { collapsed, clusterCount: collapsed.length },
      omittedGroups: oversized.map(group => ({ key: group.key, reason: 'conflict-group-too-large', members: group.memberCount })),
      trace: { rerank: rerankTrace, counts: { retrievedRows: result.files?.length || 0, ineligibleRows: (result.files?.length || 0) - eligible.length,
        qualifiedRows: strong.length, weakRows: items.length - strong.length + evidenceGatedRows, evidenceGatedRows,
        recentRows: recentGroups.reduce((sum, group) => sum + group.candidateRows, 0),
        candidateGroups: groups.length, recentGroups: recentGroups.length, oversizedGroups: oversized.length,
        poolOmittedRows: fresh.slice(pool.length).reduce((sum, group) => sum + group.candidateRows, 0), poolOmittedGroups: fresh.length - pool.length,
        duplicateRows: skipped.reduce((sum, group) => sum + group.dropped.length, 0),
        selectedRows: files.length, selectedGroups: ranked.chosen.length }, selectionMs: performance.now() - started } }
  }
  const pool = mmrPool(strong, max)
  const { chosen, skipped } = mmrSelect(pool, max)
  // 软淡化条目只在显式检索且相关度足够高时补在末尾，不挤占正常候选。
  let fadedTail = []
  if (!ctx.automatic && fadedEligible.length) {
    let fadedItems = fadedEligible
      .map((f, i) => {
        const scored = scoreRecallEntry(f, i, ctx)
        return { ...f, score: scored.score, retrieval: scored.retrieval, scoreBreakdown: scored.breakdown }
      })
      .filter(item => item.retrieval >= SOFT_FADE_MIN_RELEVANCE || item.score >= SOFT_FADE_MIN_RELEVANCE)
      .sort((a, b) => b.score - a.score)
    if (rerankEnabled) {
      const fadedReranked = rerankCandidates(fadedItems, rerankCtx, {
        debug: false,
        maxBoost: rerankMode === 'precision' && ctx.purpose === 'explicit' ? 1.60 : 1.30,
        minBoost: rerankMode === 'precision' && ctx.purpose === 'explicit' ? 0.65 : 0.80,
      })
      fadedItems = fadedReranked.items
    }
    const room = Math.max(0, max - chosen.length)
    fadedTail = fadedItems.slice(0, room)
  }
  // Observation for the dedup thresholds : candidate folding
  // (①②) reports through result.fusion, the ranking-level hard skips (③) come back
  // from mmrSelect. One merged list — without it, a mistuned threshold eats real
  // memories invisibly. Fail-open: metadata only, never a recall failure.
  const fusionCollapsed = Array.isArray(result.fusion?.collapsed) ? result.fusion.collapsed : []
  const collapsed = [...fusionCollapsed, ...skipped]
  return { ...result, files: [...chosen, ...fadedTail],
    ...(adjusted ? { fusion: { ...result.fusion, lexicalDominance: adjusted.dominance } } : {}),
    dedup: { collapsed, clusterCount: collapsed.length },
    trace: { rerank: rerankTrace, counts: { retrievedRows: result.files?.length || 0, ineligibleRows: (result.files?.length || 0) - eligible.length,
      weakRows: items.length - strong.length + evidenceGatedRows, evidenceGatedRows, poolOmittedRows: strong.length - pool.length,
      duplicateRows: new Set(skipped.flatMap(group => group.dropped || [])).size, selectedRows: chosen.length },
      selectionMs: performance.now() - started } }
}

/**
 * Greedy maximal marginal relevance over already-scored files.
 *
 * Similarity is lexical on purpose (slot-aware title+body similarity, the same
 * shared ruler the write-side duplicate gate uses): it must be cheap enough to run
 * on every recall and predictable enough to explain. An embedding version would
 * need a second engine round trip just to de-duplicate four lines.
 *
 * Two bands :
 *   · score >= DUP_DICE  — the candidate describes a fact something already chosen
 *     describes: it is never selected, only reported as `skipped`.
 *   · TOPIC_DICE <= score < DUP_DICE — same topic, different fact: the existing soft
 *     penalty (lambda x overlap x ceiling) still applies.
 * Below TOPIC_DICE the two memories do not interact. A number/date/time/name change
 * caps the score below TOPIC_DICE, so a revised fact keeps its own seat.
 */
function mmrSelect(items, max, lambda = MMR_LAMBDA) {
  const limit = Number(max || 0)
  if (!(limit > 0)) return { chosen: items, skipped: [] }
  if (items.length <= 1) return { chosen: items.slice(0, limit), skipped: [] }
  const chosen = []
  const pool = items.slice()
  // 跨库候选里同一个裸 id 可以是两条不同事实，文本/相似度缓存必须按
  // [libraryId,id] 区分，否则第二条会读到第一条的正文。组对象的 .key 本身
  // 已是复合身份，直接沿用，skipped 报告形状不变。
  const itemKey = (item) => item.key ?? JSON.stringify([item.libraryId ?? null, item.name])
  const textCache = new Map()
  const textOf = (file) => {
    const key = itemKey(file)
    if (textCache.has(key)) return textCache.get(key)
    const text = `${file.entry?.title || ''} ${file.entry?.content || ''}`
    textCache.set(key, text)
    return text
  }
  const pairCache = new Map()
  const similarityOf = (a, b) => {
    const ka = itemKey(a)
    const kb = itemKey(b)
    const key = ka < kb ? `${ka}\u0000${kb}` : `${kb}\u0000${ka}`
    if (pairCache.has(key)) return pairCache.get(key)
    const value = similarTexts(textOf(a), textOf(b))
    pairCache.set(key, value)
    return value
  }
  // Anchor the penalty to the best raw score so the diversity term is on the same
  // scale as relevance instead of being dominated by it.
  const ceiling = Number(items[0]?.score || 0) || 1
  // dropped identity -> kept/dropped names. Recorded across rounds; an item
  // hard-blocked in one round stays blocked (chosen only grows), and the map keeps
  // it reported exactly once.
  const blocked = new Map()
  while (pool.length > 0 && chosen.length < limit) {
    let bestIdx = -1
    let bestScore = -Infinity
    for (let i = 0; i < pool.length; i += 1) {
      let overlap = 0
      let twin = null
      for (const picked of chosen) {
        const similarity = similarityOf(pool[i], picked)
        if (similarity >= DUP_DICE) { twin = picked; break }
        if (similarity >= TOPIC_DICE) overlap = Math.max(overlap, similarity)
      }
      if (twin) { blocked.set(itemKey(pool[i]), { kept: twin.name, dropped: pool[i].name }); continue }
      const adjusted = Number(pool[i].score || 0) - lambda * overlap * ceiling
      if (adjusted > bestScore) { bestScore = adjusted; bestIdx = i }
    }
    if (bestIdx === -1) break // nothing selectable is left: only hard duplicates remain
    chosen.push(pool.splice(bestIdx, 1)[0])
  }
  const skipped = []
  for (const { kept, dropped } of blocked.values()) {
    let group = skipped.find((g) => g.kept === kept)
    if (!group) { group = { kept, dropped: [] }; skipped.push(group) }
    group.dropped.push(dropped)
  }
  return { chosen, skipped }
}

/**
 * Whether a memory may be recalled in this conversation.
 *
 * Context is the only scope left. `shared` and `secret` are both library-wide; `secret`
 * only changes whether the memory may surface on its own (it stays out of the anchor and
 * out of automatic recall), never who may recall it on purpose. A blank `context` is one
 * shared scope, which is why conversations that filled nothing in can read each other's
 * memories — including the secret ones, on an explicit recall.
 *
 * The removed `session` level is normalized to `shared` before it ever reaches this
 * function (`lib/state.js` on load, `lib/visibility.js` for the rule), so there is no
 * per-conversation branch to check here anymore.
 */
/**
 * One entry against the conversation's context filters.
 *
 * `binding` is an optional third argument for callers that already hold it. Per-entry
 * lookups are the difference between a list that takes 250ms and one that takes 30ms:
 * `getSessionBinding` re-reads state, and a cross-library list runs this for every
 * entry in every source (真机 562 条 ≈ 226ms，侧栏首屏的大头).
 */
export function visibleToSession(entry, sessionId, binding = undefined) {
  if (!entry) return true
  // A session-less port caller has no identity with which to read a secret.
  if (!sessionId && entry.visibility === 'secret') return false
  const scope = binding === undefined ? getSessionBinding(sessionId) : binding
  return visibleToSessionWith(scope, entry, sessionId)
}

// The library's span endpoints, used by the primacy and end effects.
function createdAtSpan(files) {
  const stamps = files
    .map((f) => f.entry?.createdAt)
    .filter((v) => typeof v === 'string' && v)
    .sort()
  return { first: stamps[0] || null, last: stamps[stamps.length - 1] || null }
}

const createdSpans = new WeakMap()
function indexCreatedSpan(index) {
  const cached = createdSpans.get(index)
  if (cached) return cached
  let first = null, last = null
  for (const entry of Object.values(index.entries || {})) {
    const at = entry?.createdAt
    if (typeof at !== 'string' || !at) continue
    if (!first || at < first) first = at
    if (!last || at > last) last = at
  }
  const span = { first, last }
  createdSpans.set(index, span)
  return span
}

/**
 * Decide what an entry's affect actually is, and which tier answered.
 *
 * Order: the model said it; the conversation is in a mood and inheritance is allowed;
 * the memory's own text reads as emotional; nothing. `emotionSource` keeps "neutral"
 * and "no idea" distinguishable — they drive the same recall multiplier, but only one
 * of them means the write path worked.
 *
 * Engineering facts stay neutral on purpose. A bug being hard to fix is not the
 * project feeling sad, and letting the turn's mood leak into a technical entry is how
 * "the deployment failed and we were furious" becomes a fact about the deployment.
 */
function resolveEntryEmotion({ emotion, dominance, emotionSource, owner, content, binding }) {
  const providedDominance = Number(dominance)
  const explicitDominance = dominance !== null && dominance !== undefined && Number.isFinite(providedDominance)
    ? Math.max(-1, Math.min(1, providedDominance))
    : null
  // Three states, and they are not the same thing: omitted = inherit (a caller that
  // says nothing wants the turn's context), null = explicitly neutral (the model looked
  // and found nothing), an object = the model's reading. Collapsing null into "omitted"
  // would silently reinstate inherited mood on a memory the model called neutral.
  const explicitNeutral = emotion === null
  const fromModel = emotion !== undefined && emotion !== null
  let resolved = null
  let sourceName = 'unknown'
  let inheritedDominance = null
  if (fromModel) {
    resolved = normalizeEmotion(emotion)
    sourceName = 'model'
  } else if (!explicitNeutral && owner !== 'about_project') {
    const sessionMood = binding && binding.mood ? binding.mood : null
    if (sessionMood && sessionMood.emotion) {
      resolved = normalizeEmotion(sessionMood.emotion)
      sourceName = resolved ? 'session' : 'unknown'
      const sessionDominance = Number(sessionMood.dominance)
      if (Number.isFinite(sessionDominance)) inheritedDominance = Math.max(-1, Math.min(1, sessionDominance))
    }
    if (resolved === null && sourceName === 'unknown') {
      const read = readMood(content)
      if (read.emotion) {
        resolved = read.emotion
        sourceName = 'content'
        inheritedDominance = read.dominance
      }
    }
  }
  return {
    emotion: resolved,
    dominance: explicitDominance === null ? (inheritedDominance === null ? 0 : inheritedDominance) : explicitDominance,
    source: explicitNeutral ? 'model' : (emotionSource || sourceName),
    neutral: explicitNeutral,
  }
}

function assertReceivedAttachments(exec, scope, media) {
  if (!sessionIdOf(exec) || !media?.length) return
  const ownerId = memorySessionId(exec)
  const owner = getSessionBinding(ownerId) || scope.binding
  const known = new Set(receivedMediaOccurrences(owner, ownerId).map(item => item.sha256))
  const inDomain = privateDomainFilter({ binding: owner, libraryId: scope.libraryId })
  for (const entry of Object.values(loadPrivateIndex(scope.libraryId).entries)) {
    if (inDomain(entry) && visibleToSession(entry, ownerId, owner)) for (const item of entry.attachments || []) known.add(item.sha256)
  }
  if (media.some(item => !known.has(item.sha256))) throw new Error('attachment was not received in this conversation')
}

async function privateRememberImpl({
  exec, libraryId, content, title, layer, pinReason = null, pinSource = null,
  sideEventId = null, tags = [], openLoop = false, disclosure = 'can_tell',
  owner = 'me', visibility = 'shared', source = 'inferred', confidence = 0.8,
  moodValence = null, arousal = null, peak = false, salientDate = null,
  emotion = undefined, dominance = undefined, emotionSource = null,
  attachments, track = 'memory',
  context,
  // Normalize time fields. observed_at defaults to the turn's logical time; callers
  // that already know an absolute date can supply it directly instead of deriving it
  // from prose.
  observedAt = null, absoluteDate = null, validFrom = null, validTo = null, datePrecision = null,
  // Preserve provenance: who said it and how it is known.
  speakerId = null, sourceKind = null, quoteSpan = null,
  storylineId = null, branchId = null, knownBy = null,
  // Preserve `open_loop` as a compatibility flag; when a commitment object exists,
  // its status is authoritative.
  commitment = null,
  // Versioned facts: an explicit fact_key identifies versions of the same fact;
  // conflicts_with keeps both active and cross-linked, while supersedes retires the
  // old row without deleting its text.
  factKey = null, conflictsWith = null, supersedes = null, exactRelation = false, expectedScopeGeneration,
  // Escape hatch for the duplicate gate : two genuine
  // observations of the same fact on the same day are a legal write. Off by
  // default — the model must say it looked, not default past the gate.
  allowDuplicate = false,
  batchToken = null,
  [PROJECTION]: projection = null,
}) {
  const scope = resolveLibrary({ exec, libraryId })
  const binding = scope.binding
  assertExpectedMemoryScope(exec, scope.libraryId, expectedScopeGeneration)
  const integrationGeneration = binding?.memoryIntegration ? scopeGenerationOf(binding) : null
  const scene = sceneTimeOf({ binding, context, observedAt })
  const memoryContext = normalizeMemoryContext({ ...binding?.memoryContext, ...context })
  if (sessionIdOf(exec) && ['channelId', 'characterId', 'worldId', 'branchId'].some(key => binding?.memoryContext?.[key] && memoryContext[key] !== binding.memoryContext[key])) throw new Error('memory context cannot widen or change the bound conversation')
  if (sessionIdOf(exec) && !contextVisible({ ...memoryContext, knownBy: [] }, binding?.memoryContext)) {
    throw new Error('set the conversation memory context before writing into a different channel, character, world or branch')
  }
  const media = attachmentRefs(scope.libraryId, attachments)
  if (track !== 'memory' && track !== 'habit') throw new Error('track must be memory or habit')
  if (layer === undefined) layer = media.length && track !== 'habit' ? 'short_term' : 'long_term'
  assertReceivedAttachments(exec, scope, media)
  // The folder switch is the ceiling and the conversation switch is the floor:
  // if either has private memory off, a write must be refused rather than
  // quietly landing in a library nobody reads.
  if (binding) assertScopeEnabled(binding)
  if (!content || !String(content).trim()) throw new Error('content is required')
  // An unreadable date is refused instead of dropped. Dropping it looked like
  // success to the caller while losing the only part of the memory it asked for:
  // a date that never fires is indistinguishable from no date at all.
  let normalizedSalientDate = reconcileSalientDate(normalizeSalientDate(salientDate), `${title || ''} ${content || ''}`, scene)
  // 模型常把日期写进正文却漏填 salient_date（详情页日期栏因此为空）。只有显式传了
  // 非法值才报错；什么都没传时，从文本取唯一的 YYYY-MM-DD 作为兜底。
  const explicitDate = salientDate !== null && salientDate !== undefined && String(salientDate).trim()
  if (normalizedSalientDate === null && !explicitDate) {
    normalizedSalientDate = deriveSalientDateFromText(title, content)
  }
  if (normalizedSalientDate === null && explicitDate) {
    throw new Error('salient_date must be MM-DD (recurs every year) or YYYY-MM-DD (one specific day)')
  }
  content = redactSecrets(content)
  if (title !== undefined) title = redactSecrets(title)
  if (!LAYERS.includes(layer)) throw new Error(`unknown layer: ${layer}; use ${LAYERS.join(', ')}`)
  checkEnums({ disclosure, owner, visibility, source })
  const temporal = temporalFieldsOf({
    title, content, scene, salientDate: normalizedSalientDate,
    absoluteDate, validFrom, validTo, datePrecision,
  })
  checkSourceKind(sourceKind)
  if (sourceKind && source !== 'inferred' && source !== sourceKind) {
    throw new Error('source and source_kind disagree; send one provenance for this memory')
  }
  if (sourceKind) source = sourceKind
  let effectiveSourceKind = SOURCE_KINDS.includes(source) ? source : 'inferred'
  const explicitSpeaker = speakerId === null || speakerId === undefined ? null : String(speakerId).trim()
  if (explicitSpeaker !== null && (!explicitSpeaker || explicitSpeaker.length > 128)) {
    throw new Error('speaker_id must be a non-empty string up to 128 characters')
  }
  let effectiveSpeaker = explicitSpeaker || memoryContext.speakerId || defaultSpeakerFor(effectiveSourceKind)
  const explicitStoryline = storylineId === null || storylineId === undefined ? null : String(storylineId).trim()
  if (explicitStoryline !== null && (!explicitStoryline || explicitStoryline.length > 128)) {
    throw new Error('storyline_id must be a non-empty string up to 128 characters')
  }
  const explicitBranch = branchId === null || branchId === undefined ? null : String(branchId).trim()
  if (explicitBranch !== null && (!explicitBranch || explicitBranch.length > 128)) {
    throw new Error('branch_id must be a non-empty string up to 128 characters')
  }
  if (sessionIdOf(exec) && explicitBranch && binding?.memoryContext?.branchId && explicitBranch !== binding.memoryContext.branchId) {
    throw new Error('memory context cannot widen or change the bound conversation')
  }
  const quote = normalizeQuoteSpan(quoteSpan)
  const known = normalizeKnownBy(knownBy)
  if (explicitBranch && !memoryContext.branchId) memoryContext.branchId = explicitBranch
  if (known !== undefined) {
    if (known.length) memoryContext.knownBy = known
    else delete memoryContext.knownBy
  }
  // 写入核验：写入前证据核验与污点。旧库/证据层未激活时保持中性；拒绝只给可行动原因。
  const guard = guardPrivateWrite({
    libraryId: scope.libraryId, sessionId: memorySessionId(exec), sourceKind: effectiveSourceKind,
    speakerId: effectiveSpeaker, explicitSpeaker: explicitSpeaker !== null, quoteSpan: quote,
    title, content, owner, layer, context: memoryContext,
    humanSpeakerId: memoryContext.speakerId || binding?.memoryContext?.speakerId || null,
  })
  if (!guard.ok) throw Object.assign(new Error(guard.message), { code: guard.code, guard: true })
  let provenanceNote = guard.patch.provenanceNote || null
  if (guard.patch.sourceKind && guard.patch.sourceKind !== effectiveSourceKind) {
    source = guard.patch.sourceKind
    effectiveSourceKind = guard.patch.sourceKind
  }
  if (Object.hasOwn(guard.patch, 'speakerId')) effectiveSpeaker = guard.patch.speakerId
  if (guard.patch.confidenceCap !== undefined) {
    const currentConfidence = Number.isFinite(Number(confidence)) ? Number(confidence) : 0.8
    confidence = Math.min(currentConfidence, guard.patch.confidenceCap)
  }
  const provenance = {
    speaker_id: effectiveSpeaker,
    source_kind: effectiveSourceKind,
    ...(quote ? { quote_span: quote } : {}),
    ...(explicitStoryline ? { storyline_id: explicitStoryline } : {}),
    branch_id: explicitBranch || memoryContext.branchId || null,
    ...(known !== undefined
      ? { known_by: known }
      : (memoryContext.knownBy?.length ? { known_by: memoryContext.knownBy } : {})),
  }
  // An unfinished thread is not necessarily a promise. Event dates describe the
  // event; only an explicit due_at establishes a commitment deadline.
  const explicitCommitment = normalizeCommitment(commitment)
  // A short-term entry is a draft with a deadline. With the layer switched off the
  // write is refused rather than quietly upgraded to permanent memory, because the
  // model asked for something disposable and would otherwise pollute the durable
  // layer without either of us noticing.
  let expiresAt = null
  if (layer === 'short_term') {
    const ttl = Number(getSettings().shortTermTtlHours || 0)
    if (!(ttl > 0)) throw new Error('short-term memory is disabled (shortTermTtlHours=0); write long_term instead')
    expiresAt = new Date(Date.now() + ttl * 3_600_000).toISOString()
  }
  if (layer === 'must_remember') {
    if (!pinReason || !String(pinReason).trim()) throw new Error('pin_reason is required for must_remember')
    if (!['user_explicit', 'side_event', 'self'].includes(pinSource)) {
      throw new Error('pin_source must be user_explicit, side_event or self')
    }
    if (pinSource === 'side_event' && !sideEventId) throw new Error('side_event_id is required for side_event pins')
    const index = privateIndexBatchSnapshot(batchToken) || loadPrivateIndex(scope.libraryId)
    const pinned = Object.values(index.entries).filter((e) => e.layer === 'must_remember' && e.status !== 'archived').length
    if (pinSource === 'side_event') {
      const active = getActiveCue(sessionIdOf(exec))
      if (!active || active.id !== sideEventId) {
        throw new Error('side_event_id does not match an active side-event cue')
      }
    }
    const cap = Number(getSettings().mustRememberCap || 12)
    if (pinned >= cap && pinSource === 'self') {
      throw new Error(`must_remember soft cap reached (${cap}); merge, marginalize, or use user_explicit`)
    }
  }

  const index = privateIndexBatchSnapshot(batchToken) || loadPrivateIndex(scope.libraryId)
  const previousHabit = track === 'habit' && media.length
    ? Object.entries(index.entries).find(([, item]) => item.track === 'habit' && isMemoryEligible(item)
      && sameFactContext(factContextOf(item), memoryContext) && visibleForDedupe(item, memorySessionId(exec))
      && (item.attachments || []).some(attachment => media.some(candidate => candidate.sha256 === attachment.sha256)))
    : null
  const id = projection?.id || previousHabit?.[0] || newMemoryId('mem')
  // Resolve explicit conflicts_with/supersedes targets first. If fact_key is explicit
  // but no relation is supplied, pair the newest active entry with the same key; keep
  // both entries and link them in both directions.
  const memorySession = memorySessionId(exec)
  const requestedFactKey = normalizeFactKey(factKey)
  if (factKey !== null && factKey !== undefined && !requestedFactKey) throw new Error('fact_key must be a non-empty string')
  if (conflictsWith && supersedes) throw new Error('a memory cannot both conflict with and supersede another memory')
  let relation = null
  if (conflictsWith) {
    relation = { kind: 'conflict', ...relationTarget(index, conflictsWith, { context: memoryContext, sessionId: memorySession, exactRelation, label: 'conflicts_with' }) }
  } else if (supersedes) {
    relation = { kind: 'supersede', ...relationTarget(index, supersedes, { context: memoryContext, sessionId: memorySession, exactRelation, label: 'supersedes' }) }
  }
  if (!relation && requestedFactKey) {
    const candidates = Object.entries(index.entries)
      .filter(([otherId, other]) => otherId !== id && other && isMemoryEligible(other)
        && other.fact_key === requestedFactKey && sameFactContext(factContextOf(other), memoryContext)
        && visibleForDedupe(other, memorySession))
      .sort((a, b) => String(b[1].updatedAt || b[1].createdAt || '').localeCompare(String(a[1].updatedAt || a[1].createdAt || ''))
        || a[0].localeCompare(b[0]))
    if (candidates.length) relation = { kind: 'conflict', id: candidates[0][0], entry: candidates[0][1] }
  }
  const factKeyValue = requestedFactKey || relation?.entry?.fact_key
    || deriveFactKey({ owner, title: title || content, content })
  const relationId = relation?.id || null
  const relationKind = relation?.kind || null
  const relationEntry = relation?.entry || null
  const version = relationId
    ? Math.max(1, Number(relationEntry?.version) || 1) + 1
    : (previousHabit?.[1]?.fact_key === factKeyValue
      ? Math.max(1, Number(previousHabit[1].version) || 1)
      : nextFactVersion(index.entries, factKeyValue, memoryContext, id))
  // A malformed share is refused here rather than clamped later: a negative or
  // non-finite composition is a caller bug, and repairing it silently would keep the
  // bug alive while the entry looks fine.
  if (emotion !== null && emotion !== undefined) normalizeEmotion(emotion)
  if (dominance !== null && dominance !== undefined && !Number.isFinite(Number(dominance))) throw new Error('dominance must be a number between -1 and 1')
  const resolvedAffect = resolveEntryEmotion({ emotion, dominance, owner, content: String(content), binding })
  // 注意力：写入时确定性派生（不改旧公式；缺省按 ambient 1.0 旧语义兼容）。
  const attention = deriveAttention({
    text: `${title || ''}\n${content || ''}`, speakerId: effectiveSpeaker, binding: { ...(binding || {}), memoryContext },
    isGroup: /^group:/i.test(effectiveSpeaker || '') ? true : (memoryContext?.isGroup === true ? true : undefined),
    characterNames: [binding?.memoryContext?.characterId, binding?.characterId].filter(value => typeof value === 'string' && value),
    assistantSpokeRecently: Boolean(binding?.lastInjectedTurn),
    contentOpenedByTool: guard.notes?.includes('tool-evidence-source-kind') === true,
  })
  const entry = {
    ...(previousHabit?.[1] || {}),
    ...(projection ? { integrationOrigin: projection.origin } : {}),
    track,
    // Domain stamps what kind of conversation wrote this entry, so cross-library
    // recall can keep "same domain only" true for new memories. Entries written
    // before this field existed fall back to their library's bound-session domain.
    ...(binding ? { domain: domainOf(binding) } : {}),
    attachments: media,
    context: memoryContext,
    layer,
    title: clampText(title || content, 120),
    content: String(content),
    pinReason: layer === 'must_remember' ? String(pinReason) : null,
    pinSource: layer === 'must_remember' ? pinSource : null,
    sideEventId: layer === 'must_remember' ? sideEventId : null,
    // Only short_term carries a deadline; privateUpdate can promote it later.
    expiresAt,
    createdAt: previousHabit?.[1]?.createdAt || stamp(),
    updatedAt: stamp(),
    lastAccessAt: null,
    accessCount: previousHabit?.[1]?.accessCount || 0,
    strength: layer === 'must_remember' ? 1 : 0.8,
    marginalized: false,
    openLoop: explicitCommitment ? explicitCommitment.status === 'open' : !!openLoop,
    ...(explicitCommitment ? { commitment: explicitCommitment } : {}),
    disclosure,
    owner,
    visibility,
    source,
    attention: attention.level,
    attentionWeight: attention.weight,
    // An explicit 0 is a real answer ("I am sure this is unreliable") and must
    // survive; only a missing / non-numeric value falls back to the default.
    confidence: (() => { const v = Number(confidence); return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0.8 })(),
    status: 'active',
    tags: Array.isArray(tags) ? tags.slice(0, 20) : [],
    // Retrieval lens + resurface metadata. When the agent does not state a mood,
    // the current session read is stored instead, so a memory written during a
    // hard conversation is tinted by it without the model having to name it.
    // `moodValence` stays as the legacy projection of the four shares; the shares
    // themselves are what the new recall path compares.
    moodValence: resolvedAffect.emotion
      ? derivedValence(resolvedAffect.emotion)
      : (resolvedAffect.neutral
        ? 0
        : (moodValence === null || moodValence === undefined
          ? (binding?.mood ? Number(binding.mood.valence) || 0 : 0)
          : Math.max(-1, Math.min(1, Number(moodValence) || 0)))),
    emotion: resolvedAffect.emotion,
    dominance: resolvedAffect.dominance,
    emotionSource: resolvedAffect.source,
    arousal: arousal === null || arousal === undefined
      ? (binding?.mood ? Number(binding.mood.arousal) || 0.35 : 0.35)
      : Math.max(0, Math.min(1, Number(arousal) || 0)),
    peak: peak === true,
    salientDate: normalizedSalientDate,
    ...temporal,
    ...provenance,
    ...(provenanceNote ? { provenanceNote } : {}),
    ...(factKeyValue ? {
      fact_key: factKeyValue,
      version,
      fact_authority: factAuthorityOf(effectiveSourceKind),
      ...(quote ? { fact_evidence: quote } : {}),
    } : {}),
    ...(relationKind === 'conflict' && relationId ? { conflicts_with: relationId } : {}),
    ...(relationKind === 'supersede' && relationId ? { supersedes: relationId } : {}),
  }
  // Flashbulb memory: store vividness and accuracy separately. `confidence` is
  // what the model claims; `accuracy` is what a charged moment is actually worth.
  entry.accuracy = accuracyOf({ peak: entry.peak, arousal: entry.arousal, confidence: entry.confidence })
  // Contradiction check (appendix B-14). A memory that argues with one already in
  // the library is not silently appended: it lands as pending_review with the id it
  // collides with, so the conflict surfaces instead of both copies being read as
  // true. Same mechanism the global curator uses; until now the private side had none.
  // Hidden rows are excluded (5.1): otherwise a visible write could learn an id
  // through conflictingWith, and a hidden claim could hold an unrelated new one.
  // Explicit conflict pairs and supersession chains are represented by relation fields,
  // so they do not use the legacy pending_review fallback.
  const conflict = relationId
    ? null
    : findConflict(Object.fromEntries(Object.entries(index.entries).filter(([key, other]) => key !== id && visibleForDedupe(other, memorySession))), entry)
  if (conflict) {
    entry.status = 'pending_review'
    entry.conflictingWith = conflict.id
    entry.reviewReason = conflict.reason === 'same_title'
      ? `与已有记忆「${clampText(conflict.entry.title || conflict.id, 60)}」同题但内容不同`
      : conflict.reason === 'slot_conflict'
        ? `与已有记忆「${clampText(conflict.entry.title || conflict.id, 60)}」同题但数字/日期/时间或专名发生了变化`
        : `与已有记忆「${clampText(conflict.entry.title || conflict.id, 60)}」说法相反`
  }
  if (guard.patch.forcePendingReview) {
    entry.status = 'pending_review'
    entry.reviewReason = entry.reviewReason || guard.patch.reviewReason || 'rule-unauthorized'
    entry.reviewRisk = Math.max(Number(entry.reviewRisk) || 0, 0.8)
    entry.reviewRiskReasons = [...new Set([...(entry.reviewRiskReasons || []), 'rule-unauthorized'])]
  }
  // 习惯聚合撞到冲突或规则暂扣时绝不原地覆盖既有 active 习惯：草稿走新 pendingId，原正文保留。
  if (previousHabit && entry.status === 'pending_review') {
    const heldId = await holdRejectedDraft({
      libraryId: scope.libraryId, id: previousHabit[0], index, entry: previousHabit[1],
      draft: entry, operation: 'habit-aggregate', duplicateId: entry.conflictingWith || conflict?.id || null,
      reviewReason: entry.reviewReason || 'habit-review', exec, scene,
      expectedScopeGeneration, batchToken,
    })
    const heldIndex = privateIndexBatchSnapshot(batchToken) || loadPrivateIndex(scope.libraryId)
    const heldEntry = heldIndex.entries[heldId] || { ...entry, status: 'pending_review' }
    return { id: heldId, entry: heldEntry, result: { ok: true, held: true }, pending: true, held: true, reviewReason: entry.reviewReason || null,
      conflict: entry.conflictingWith || null, conflictsWith: null, supersedes: null }
  }
  // Fact-level duplicate gate . Strictly AFTER the conflict
  // check — in the same-title band a contradictory rewording must land as
  // pending_review, not be swallowed as a duplicate — and strictly AFTER
  // redactSecrets, so key material cannot leak into the similarity metric. Measures
  // with the shared dice the recall side folds with: one ruler for "same fact".
  // Never deletes or rewrites anything: a hit either refuses the new entry, or tags
  // it duplicateOf so recall can keep one seat per fact.
  let duplicate = null
  let hiddenDuplicate = null
  if (!conflict && !relationId && allowDuplicate !== true) {
    const text = `${entry.title || ''} ${content || ''}`
    for (const [otherId, other] of Object.entries(index.entries)) {
      if (otherId === id || !isMemoryEligible(other)) continue
      if (!sameFactContext(factContextOf(other), factContextOf(entry))) continue
      const similarity = similarTexts(text, `${other.title || ''} ${other.content || ''}`)
      if (!visibleForDedupe(other, memorySession)) {
        // Hidden near-duplicate: refuse generically, never return its id/similarity.
        if (similarity >= DUP_REJECT_DICE) hiddenDuplicate = { similarity }
        continue
      }
      if (similarity > (duplicate?.similarity ?? 0)) duplicate = { id: otherId, similarity }
    }
  }
  if (hiddenDuplicate || (duplicate && duplicate.similarity >= DUP_REJECT_DICE)) {
    // 5.3：拒写不丢文本——新正文作为 pending_review 暂存，进入现有复核队列；
    // 可见重复给出 id 与差异片段，隐藏重复只说“有重复”，不泄露 id/正文。
    const visibleTarget = duplicate ? index.entries[duplicate.id] || null : null
    const pendingId = previousHabit ? newMemoryId('mem') : id
    const pendingEntry = {
      ...entry,
      status: 'pending_review',
      reviewReason: 'near_duplicate',
      conflictingWith: duplicate ? duplicate.id : null,
      ...(duplicate ? { duplicateOf: duplicate.id } : {}),
    }
    await retryStoreWrite(() => updatePrivateIndex(scope.libraryId, (fresh) => {
      if (fresh.entries[pendingId]) throw new Error('memory changed concurrently; retry')
      fresh.entries[pendingId] = pendingEntry
    }, { batchToken }))
    if (duplicate) {
      const diff = nearDuplicateDiff(
        `${visibleTarget?.title || ''} ${visibleTarget?.content || ''}`,
        `${entry.title || ''} ${entry.content || ''}`,
      )
      return {
        id: pendingId,
        entry: pendingEntry,
        pending: true,
        deduped: true,
        existingId: duplicate.id,
        similarity: duplicate.similarity,
        hint: `库内已有一条几乎相同的记忆；新正文已暂存待复核（near_duplicate）。差异片段：${diff || '(无可见差异)'}。若确属两次独立观测，带 allowDuplicate=true 重写；要合并请改用 memu_private_update。`,
      }
    }
    return {
      id: pendingId,
      entry: pendingEntry,
      pending: true,
      deduped: true,
      similarityBand: '0.90+',
      hint: '库内已有一条几乎相同的记忆，但它不在当前会话的可见范围内；新正文已暂存待复核（near_duplicate）。',
    }
  }
  if (duplicate && duplicate.similarity >= TOPIC_DICE) entry.duplicateOf = duplicate.id
  const payload = memoryCommitPayload([{ name: id, description: clampText(entry.title, 180), content: String(content) }])
  // A held (pending_review) claim stays index-only: committing it to MemU now
  // would make a contested memory retrievable before anyone decided it. Accepting
  // the review later is what commits it (see resolveReview → privateUpdate).
  const route = engineRoute()
  const isHeld = entry.status === 'pending_review'
  const db = route !== 'lexical' && !isHeld ? memoryDbPath(scope.libraryId) : null
  const commitOutcome = db
    ? await commitPrivatePayload({ payload, route, db, libraryId: scope.libraryId, id })
    : { result: { ok: true, backend: route, held: isHeld ? true : undefined }, committedDb: null, warning: null }
  const result = commitOutcome.result
  if (batchToken && commitOutcome.committedDb) {
    trackBatchCommit(batchToken, { libraryId: scope.libraryId, id, route, db: commitOutcome.committedDb })
  }
  try {
  if (commitOutcome.warning) entry.vectorPending = true
  else delete entry.vectorPending
  // 记下"这条进没进向量库"：只有真的带代际提交成功才写，冲突暂扣/降级都不写。
  // 之前没有任何字段能回答"哪条记忆进向量库了"，只能靠猜。
  if (route !== 'lexical' && !isHeld && result?.ok !== false && !result?.parseWarning) {
    entry.vector = activeEntryStamp(route) || entry.vector
  }
  // Re-read after the await: a curator job or another turn may have written in
  // the meantime, and saving the pre-await snapshot would erase it.
  await retryStoreWrite(() => updatePrivateIndex(scope.libraryId, (fresh) => {
    const currentBinding = peekBinding(exec)
    assertExpectedMemoryScope(exec, scope.libraryId, expectedScopeGeneration)
    if (integrationGeneration && scopeGenerationOf(currentBinding) !== integrationGeneration) throw new Error('memory integration authorization changed during write')
    if (sessionIdOf(exec) && (!currentBinding || currentBinding.libraryId !== scope.libraryId)) throw new Error('memory scope changed during write; retry')
    if (currentBinding) assertScopeEnabled(currentBinding)
    if (previousHabit && memoryEntryRevision(fresh.entries[id] ?? null) !== memoryEntryRevision(previousHabit[1])) throw new Error('habit changed concurrently; recall and retry')
    const latestConflict = relationId
      ? null
      : findConflict(Object.fromEntries(Object.entries(fresh.entries).filter(([key, other]) => key !== id && visibleForDedupe(other, memorySession))), entry)
    if (latestConflict && !conflict) {
      if (commitOutcome.committedDb) throw new Error('memory conflict changed during write; retry for review')
      entry.status = 'pending_review'
      entry.conflictingWith = latestConflict.id
      entry.reviewReason = 'concurrent conflicting memory; review required'
    }
    // 5.4：预检在 await 之前，提交期间另一个 turn 可能刚写入同事实。临界区用同一
    // 尺子重扫；命中就 retry（有向量则 throw 让 compensation 撤掉刚提交的行），
    // lexical 路由直接暂扣为 near_duplicate，不双写也不丢文本。
    const latestDuplicate = allowDuplicate || relationId
      ? { duplicate: null, hidden: false }
      : findNearDuplicate(fresh.entries, {
        id, title: entry.title, content: entry.content, context: entry.context, sessionId: memorySession,
      })
    if (latestDuplicate.hidden || (latestDuplicate.duplicate && latestDuplicate.duplicate.similarity >= DUP_REJECT_DICE)) {
      if (commitOutcome.committedDb) throw new Error('memory duplicate changed during write; retry')
      entry.status = 'pending_review'
      entry.reviewReason = 'near_duplicate'
      entry.conflictingWith = latestDuplicate.duplicate?.id || null
    }
    if (layer === 'must_remember' && pinSource === 'self') {
      const pinned = Object.values(fresh.entries).filter(e => e.layer === 'must_remember' && isMemoryEligible(e)).length
      if (pinned >= Number(getSettings().mustRememberCap || 12)) throw new Error('must_remember soft cap reached; retry as long_term')
    }
    fresh.entries[id] = entry
    // Write both directions of the relation in the same index transaction.
    if (relationId && relationKind === 'conflict') {
      const target = fresh.entries[relationId]
      if (!target) throw new Error('conflict target disappeared during write; retry')
      target.conflicts_with = id
      target.conflictAt = stamp()
    }
    if (relationId && relationKind === 'supersede') {
      const target = fresh.entries[relationId]
      if (!target) throw new Error('supersede target disappeared during write; retry')
      target.status = 'superseded'
      target.supersededBy = id
      // 旧正文保留，只落下有效期终点；validTo 兼容旧 UI/复核字段。
      const endedAt = localDateKeyInZone(scene, DEFAULT_TIME_ZONE)
      target.valid_to = endedAt
      target.validTo = endedAt
    }
  }, { batchToken }))
  } catch (error) {
    // 批内失败由外层整批回滚统一按磁盘索引对齐后端，避免双重补偿互相踩踏。
    if (commitOutcome.committedDb && !batchToken) {
      await compensatePrivateCommit(error, { libraryId: scope.libraryId, id, route, db: commitOutcome.committedDb, expectedEntry: previousHabit?.[1] || null })
    }
    throw error
  }
  const deferSideEffect = (effect) => { if (!deferIndexBatchEffect(batchToken, effect)) effect() }
  if (!previousHabit) deferSideEffect(() => bumpStats(scope.libraryId, 'written'))
  if (layer === 'must_remember' && pinSource === 'side_event') {
    deferSideEffect(() => consumeCue(sessionIdOf(exec), sideEventId))
  }
  // 这条写入带着字段证据（显式 conflicts_with / supersedes，或同 fact_key 配对）时，
  // 立即把确定性边同步到图上，不等下一次整理；失败只 warn，写入已经成功。
  if (relationId) {
    await refreshPrivateAutoLinks({ libraryId: scope.libraryId, sessionId: memorySession, ids: [id, relationId], batchToken })
  }
  return { id, entry, result, conflict: entry.conflictingWith || null, conflictsWith: entry.conflicts_with || null, supersedes: entry.supersedes || null,
    ...(entry.status === 'pending_review' ? { held: true, reviewReason: entry.reviewReason || null } : {}) }
}

// Bulk restore of an exported library. This is a *restore*, not a decision, so it
// writes the index directly instead of going through privateRemember: the pin cap,
// the short-term deadline and the "no duplicate text" check would otherwise turn a
// faithful restore into a pile of downgrades.
async function importMemoriesImpl({ libraryId, memories, maxFiles = 2000, now = Date.now(), importBatchId = null }) {
  const library = getLibrary(libraryId)
  if (!library) throw new Error('library not found')
  const list = Array.isArray(memories) ? memories : []
  if (list.length === 0) throw new Error('nothing to import')
  if (list.length > maxFiles) throw new Error("too many memories in one import (" + list.length + " > " + maxFiles + "); split the file")
  const settings = getSettings()
  const ttlHours = Number(settings.shortTermTtlHours ?? 72)
  const index = loadPrivateIndex(libraryId)
  const fingerprint = (value) => String(value || "").replace(/\s+/g, " ").trim().toLowerCase()
  const seen = new Set()
  for (const entry of Object.values(index.entries || {})) {
    if (!entry) continue
    if (entry.status === 'archived' || entry.status === 'suppressed' || entry.status === 'expired') continue
    seen.add(fingerprint(entry.content))
  }
  // A `session` entry from an older export is imported as shared and counted under
  // `downgraded`: the file should not silently lose a memory, but the report has to say
  // that a reader who was scoped to one conversation now shares the folder.
  const counts = { imported: 0, duplicate: 0, invalid: 0, dead: 0, expired: 0, downgraded: 0 }
  const examples = { duplicate: [], invalid: [], expired: [], downgraded: [] }
  const note = (bucket, text) => {
    counts[bucket] += 1
    if (examples[bucket] && examples[bucket].length < 5) examples[bucket].push(text)
  }
  const isoOr = (value, fallback) => {
    const stamp = Date.parse(String(value || ""))
    return Number.isFinite(stamp) ? new Date(stamp).toISOString() : fallback
  }
  const entries = []
  for (const item of list) {
    if (!item || typeof item !== "object") { note("invalid", "not an object"); continue }
    const content = String(item.content || "").trim()
    if (!content) { note('invalid', String(item.id || item.title || 'untitled') + ': empty content'); continue }
    const title = String(item.title || content.slice(0, 60)).slice(0, 180)
    if (['archived', 'suppressed', 'expired', 'pending_review', 'superseded'].includes(item.status)) { note('dead', title); continue }
    const originalExpiry = item.expiresAt ? Date.parse(String(item.expiresAt)) : NaN
    if (Number.isFinite(originalExpiry) && originalExpiry <= now) { note("expired", title); continue }
    const print = fingerprint(content)
    if (seen.has(print)) { note("duplicate", title); continue }
    seen.add(print)
    let layer = LAYERS.includes(item.layer) ? item.layer : 'long_term'
    let pinReason = typeof item.pinReason === "string" ? item.pinReason.trim() : ""
    let pinSource = ['user_explicit', 'side_event', 'self'].includes(item.pinSource) ? item.pinSource : 'self'
    if (layer === 'must_remember' && (!pinReason || pinSource === 'side_event')) {
      // A pin without a reason (or one that refers to a side event we no longer have)
      // would sit in the anchor as a permanent promise nobody can explain.
      layer = 'long_term'
      pinReason = ""
      pinSource = null
      note("downgraded", title + ": must_remember -> long_term")
    }
    let expiresAt = null
    if (layer === 'short_term') {
      if (ttlHours > 0) {
        const expiry = Number.isFinite(originalExpiry) ? Math.min(originalExpiry, now + ttlHours * 3_600_000) : now + ttlHours * 3_600_000
        expiresAt = new Date(expiry).toISOString()
      } else {
        layer = 'long_term'
        note("downgraded", title + ": short_term -> long_term (short layer disabled)")
      }
    }
    // An export from an older version can still say `session`. That level is gone. Dropping
    // the entry would look exactly like the data loss this upgrade exists to stop, so it
    // lands as `shared` with the same marker a stored entry gets — and the report says so,
    // because the reader goes from "one conversation" to "the whole folder". Anything that
    // must stay narrower is expressed with `context`, not with a level.
    const legacySession = item.visibility === LEGACY_SESSION
    if (legacySession) note('downgraded', title + ': session -> shared (that level was removed; use context to narrow it)')
    const visibility = legacySession || !VISIBILITIES.includes(item.visibility) ? 'shared' : item.visibility
    const createdAt = isoOr(item.createdAt, new Date(now).toISOString())
    const updatedAt = isoOr(item.updatedAt, createdAt)
    entries.push({
      id: newMemoryId(),
      entry: {
        title,
        track: item.track === 'habit' ? 'habit' : 'memory',
        context: normalizeMemoryContext({
          ...(item.context && typeof item.context === 'object' && !Array.isArray(item.context) ? item.context : {}),
          ...(typeof item.branch_id === 'string' && item.branch_id.trim() && !item.context?.branchId ? { branchId: item.branch_id.trim() } : {}),
          ...(Array.isArray(item.known_by) && item.known_by.length && !item.context?.knownBy ? { knownBy: item.known_by } : {}),
        }),
        ...(typeof item.storyline_id === 'string' && item.storyline_id.trim() ? { storyline_id: item.storyline_id.trim().slice(0, 128) } : {}),
        ...(typeof item.branch_id === 'string' && item.branch_id.trim() ? { branch_id: item.branch_id.trim().slice(0, 128) } : {}),
        ...(Array.isArray(item.known_by) && item.known_by.length ? { known_by: normalizeKnownBy(item.known_by) } : {}),
        description: String(item.description || content).slice(0, 180),
        layer,
        createdAt,
        updatedAt,
        expiresAt,
        pinReason: pinReason || null,
        pinSource,
        sideEventId: null,
        tags: Array.isArray(item.tags) ? item.tags.filter((tag) => typeof tag === "string").slice(0, 20) : [],
        openLoop: item.openLoop === true,
        // Access counters carry meaning only inside the library that produced them.
        accessCount: 0,
        lastAccessAt: null,
        strength: layer === 'must_remember' ? 1 : 0.8,
        marginalized: false,
        disclosure: DISCLOSURES.includes(item.disclosure) ? item.disclosure : "can_tell",
        owner: OWNERS.includes(item.owner) ? item.owner : "me",
        visibility,
        ...(legacySession ? { migratedFromVisibility: LEGACY_SESSION, visibilityMigratedAt: new Date(now).toISOString() } : {}),
        source: typeof item.source === "string" && item.source ? item.source : "imported",
        confidence: Number.isFinite(Number(item.confidence)) ? Math.max(0, Math.min(1, Number(item.confidence))) : 0.8,
        status: "active",
        ...(importBatchId ? { importedBundle: String(importBatchId).slice(0, 80) } : {}),
        // 保留 1.6.x 时间/事实版本/来源字段（白名单拷贝，避免导入对象注入任意字段）。
        ...(dateOnlyFieldOrNull(item.absolute_date) ? { absolute_date: dateOnlyFieldOrNull(item.absolute_date), date_precision: item.date_precision || 'day' } : {}),
        ...(dateOnlyFieldOrNull(item.valid_from || item.validFrom) ? { valid_from: dateOnlyFieldOrNull(item.valid_from || item.validFrom) } : {}),
        ...(dateOnlyFieldOrNull(item.valid_to || item.validTo) ? { valid_to: dateOnlyFieldOrNull(item.valid_to || item.validTo) } : {}),
        ...(typeof item.fact_key === 'string' && item.fact_key ? { fact_key: item.fact_key.slice(0, 120), version: Math.max(1, Number(item.version) || 1) } : {}),
        ...(typeof item.supersedes === 'string' && item.supersedes ? { supersedes: item.supersedes.slice(0, 80) } : {}),
        ...(typeof item.conflicts_with === 'string' && item.conflicts_with ? { conflicts_with: item.conflicts_with.slice(0, 80) } : {}),
        ...(typeof item.speaker_id === 'string' && item.speaker_id ? { speaker_id: item.speaker_id.slice(0, 128) } : {}),
        ...(SOURCE_KINDS.includes(item.source_kind) ? { source_kind: item.source_kind } : {}),
        ...(item.quote_span && typeof item.quote_span === 'object' ? { quote_span: item.quote_span } : {}),
        ...(item.commitment && typeof item.commitment === 'object' ? { commitment: normalizeCommitment(item.commitment) || undefined } : {}),
        ...(item.emotion && typeof item.emotion === 'object' ? { emotion: normalizeEmotion(item.emotion) } : {}),
        ...(Number.isFinite(Number(item.dominance)) ? { dominance: Math.max(-1, Math.min(1, Number(item.dominance))) } : {}),
        ...(typeof item.domain === 'string' && item.domain ? { domain: item.domain.slice(0, 80) } : {}),
        moodValence: Number.isFinite(Number(item.moodValence)) ? Math.max(-1, Math.min(1, Number(item.moodValence))) : 0,
        arousal: Number.isFinite(Number(item.arousal)) ? Math.max(0, Math.min(1, Number(item.arousal))) : 0.35,
        peak: item.peak === true,
        // An imported entry usually carries an already settled date, but a legacy
        // "10-29" whose body says 明天 was never settled at all. Settling it on the
        // way in keeps the appointment from arriving as a yearly anniversary.
        salientDate: reconcileSalientDate(normalizeSalientDate(item.salientDate), `${title} ${content}`),
        injected: null,
        importedFrom: typeof item.id === "string" ? item.id : null,
        importedAt: new Date(now).toISOString(),
        content,
        links: Array.isArray(item.links) ? item.links.filter(link => ['relation', 'commitment', 'event', 'person', 'conflict'].includes(link?.kind)
          && typeof link.to === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(link.to) && typeof link.note === 'string').slice(0, 100)
          .map(link => ({ to: link.to, kind: link.kind, note: link.note.slice(0, 500), confidence: Number.isFinite(link.confidence) ? Math.max(0, Math.min(1, link.confidence)) : .7, createdAt: isoOr(link.createdAt, updatedAt) })) : [],
        attachments: Array.isArray(item.attachments) ? item.attachments.slice(0, 8).filter(media => /^[a-f0-9]{64}$/.test(media?.sha256)).map(media => {
          try { return attachmentRefs(libraryId, [{ sha256: media.sha256 }])[0] } catch {
            return { kind: media.kind === 'sticker' ? 'sticker' : 'image', sha256: media.sha256, caption: String(media.caption || '[图片]').slice(0, 160), captionBy: 'context', missing: true }
          }
        }) : [],
      },
    })
    counts.imported += 1
  }
  if (entries.length === 0) {
    return { imported: 0, ids: [], counts, examples, engineWarning: null }
  }
  // With the api backend recall goes through MemU, so the restored bodies have to be
  // committed there too or they would only show up in the browser. Best effort: a
  // failed commit must not roll back a restore that already passed validation.
  let engineWarning = null
  const route = engineRoute()
  const managed = route === 'managed-local'
  const db = route !== 'lexical' ? memoryDbPath(libraryId) : null
  if (route !== 'lexical') {
    try {
      const commitResult = await commit({
        payload: memoryCommitPayload(entries.map(({ id, entry }) => ({
          name: id, description: clampText(entry.title, 180), content: entry.content,
        }))),
        route, db,
      })
      // 后端 exit 0 也可能返回 {ok:false} / {parseWarning} 软失败：视同失败标 vectorPending 而不打 vector 戳。
      if (commitResult && typeof commitResult === 'object'
        && (commitResult.ok === false || commitResult.error || commitResult.parseWarning)) {
        engineWarning = String(commitResult.error || commitResult.parseWarning || 'memu commit returned ok:false')
      }
    } catch (error) {
      if (managed || isVectorStateError(error)) throw error
      engineWarning = String(error?.message || error)
    }
  }
  // 批量恢复与单条写入同口径：只有确认提交成功才打 vector 戳；失败一律标 vectorPending 待补。
  if (route !== 'lexical' && engineWarning === null) {
    const vector = activeEntryStamp(route)
    if (vector) for (const item of entries) item.entry.vector = vector
  } else if (route !== 'lexical' && engineWarning !== null) {
    for (const item of entries) item.entry.vectorPending = true
  }
  const idMap = Object.fromEntries(entries.filter(item => item.entry.importedFrom).map(item => [item.entry.importedFrom, item.id]))
  // 导出包里被跳过未导入的记忆 id：悬空 link 直接剔除；实体 link（ent-*）保留给随后 restoreGraphData 重映射。
  const exportedMemoryIds = new Set(list.map((item) => (item?.id != null ? String(item.id) : '')).filter(Boolean))
  try {
    await retryStoreWrite(() => updatePrivateIndex(libraryId, (fresh) => {
      for (const { id, entry } of entries) {
        const remappedLinks = entry.links
          .filter((link) => !exportedMemoryIds.has(link.to) || idMap[link.to])
          .map((link) => (idMap[link.to] ? { ...link, to: idMap[link.to] } : link))
        const nextEntry = { ...entry, links: remappedLinks, description: entry.description || clampText(entry.content, 180) }
        for (const refKey of ['supersedes', 'conflicts_with']) {
          const rawRef = nextEntry[refKey]
          if (!rawRef) continue
          if (idMap[rawRef]) nextEntry[refKey] = idMap[rawRef]
          else if (exportedMemoryIds.has(rawRef)) delete nextEntry[refKey]
        }
        fresh.entries[id] = nextEntry
      }
    }))
  } catch (error) {
    // 索引未落盘时撤销已提交的向量行，避免导入重试产生孤儿向量行。
    if (db) {
      for (const { id } of entries) {
        try { await forget({ db, name: id }) } catch (forgetError) { warn(`import vector rollback failed for ${id}: ${forgetError?.message || forgetError}`) }
      }
    }
    throw error
  }
  bumpStats(libraryId, 'written', entries.length)
  return { imported: entries.length, ids: entries.map((item) => item.id), idMap, counts, examples, engineWarning }
}
// Cross-library recall. A library qualifies when at least one non-fork conversation
// bound to it shares the current domain and the folder policy allows private memory.
// Every source, including the bound library, uses the same entry-level domain gate.
// Exported because the lexicon reads the same scope (lib/lexicon-scope.js): one
// switch must not make memory cross-folder while the lexicon stays in one folder.
// ── 域隔离（§8.15 修订，1.4.6）────────────────────────────────────────────
// 隔离单位是**域**，不是库（文件夹）。纯判据收在 lib/core/memory/domain.js，这里保留
// 需要读 state 的开关默认值与 getLibrary 注入包装，召回、逐条读取、列表、记忆墙、词典
// 都从这里取，免得五条链各写一份尺子。
//
//   * 同域：跨会话、跨文件夹共享。域隔离开启时不再要求先打开 crossLibraryRecall。
//   * 不同域：同文件夹也读不到——当前绑定库不再享受「主源不按域过滤」的豁免。
//   * mixed 单向宽：mixed 会话看得见 rp / coding / mixed，反过来不行。
//   * 无域存量：当通用（所有域可见）。升级只影响以后写入的条目，旧条目不重标。
//   * coding 额外按项目收窄：带 project:<name> 的按 cwd 匹配；没标签的条目归属它
//     所在库的文件夹，别的文件夹的编码会话读不到（rp / general 不做这一步）。

/** 域隔离开关：缺省（旧 state.json 没有这个键）按开启处理，1.4.6 起是默认口径。 */
export function domainIsolationEnabled(settings = getSettings()) {
  return settings?.domainIsolation !== false
}

const libraryScopeKeyOf = (libraryId) => getLibrary(libraryId)?.scopeKey

/** 域 + 项目两道闸合起来；getLibrary 只在需要按项目收窄时懒查一次。 */
export function projectEntryVisible(entry, options = {}) {
  return projectEntryVisibleInCore(entry, { ...options, lookupLibraryScopeKey: libraryScopeKeyOf })
}

/** 域 + 项目两道闸合起来：索引、条目过滤、记忆墙都调这一个。 */
export function entryInDomainScope(entry, scope = {}) {
  return entryInDomainScopeInCore(entry, { ...scope, lookupLibraryScopeKey: libraryScopeKeyOf })
}

/** Capture settings once per source, before filtering or building a cached corpus. */
export function privateDomainFilter({ binding = null, domain = domainOf(binding), libraryId = binding?.libraryId ?? null,
  primary = true, isolate = domainIsolationEnabled() } = {}) {
  const scope = { domain, binding, libraryId, primary }
  return isolate
    ? entry => entryInDomainScope(entry, scope)
    : entry => primary || !entry?.domain || entry.domain === domain
}

/**
 * 一次读取能碰哪几个库。域隔离开启时恒为「当前库 + 同域库」；关闭时回到 1.4.5
 * 的 crossLibraryRecall 口径（opt-in，且当前库不按域过滤）。
 */
// 一个外部库值不值得并进来：只要它还有一条能过「域 + 项目」闸的条目。
// 没有这一步，任何 coding 会话（detectDomain 对带文件夹的会话一律回 coding）都会
// 走进跨库合并路径，而按项目收窄之后那些库其实一条也贡献不了——白付合并与 RRF 的
// 代价，还把「单库召回」的诊断口径全改了。索引有界缓存，扫一遍是内存操作。
function sourceContributes(libraryId, binding, domain) {
  let index
  try {
    index = readPrivateIndex(libraryId)
  } catch {
    // 辅源读不出来就当它不贡献：主源照常，坏库不该把整段召回带走。
    return false
  }
  const scope = { domain, binding, libraryId, primary: false }
  for (const entry of Object.values(index.entries || {})) {
    if (entryInDomainScope(entry, scope)) return true
  }
  return false
}

/**
 * 给侧栏的一句话提示：现在按什么隔离、同域还能读到哪几个库、本库有多少条无域旧记忆
 * 对所有域可见。只读，不参与任何判定。
 */
export function describeDomainScope(binding, settings = getSettings()) {
  if (!binding?.libraryId) return null
  const domain = domainOf(binding)
  const isolated = domainIsolationEnabled(settings) && Boolean(domain) && domain !== 'general'
  const sharedLibraries = isolated
    ? memorySourcesFor(binding, domain, settings)
      .filter((source) => !source.primary)
      .map((source) => getLibrary(source.libraryId)?.name || source.libraryId)
    : []
  let universalEntries = 0
  try {
    const index = readPrivateIndex(binding.libraryId)
    for (const entry of Object.values(index.entries || {})) if (!entry?.domain) universalEntries += 1
  } catch {}
  return { isolated, domain, sharedLibraries, universalEntries }
}

export function memorySourcesFor(binding, domain, settings = getSettings(), { pruneEmpty = true } = {}) {
  if (!binding?.libraryId) return []
  if (!libraryAccessible(getLibrary(binding.libraryId), binding)) return []
  const primary = [{ libraryId: binding.libraryId, primary: true }]
  if (binding.memoryIntegration) return primary
  // 域隔离只对**显式声明**的域生效。没声明域（`general`，也就是没设 preset 映射、
  // 也没切过域的老会话）仍按文件夹单库读——否则升级当天每个未配置会话都会开始
  // 把全机的 general 库并进召回，那是比「串味」更糟的整片污染。
  const declared = Boolean(domain) && domain !== 'general'
  if (domainIsolationEnabled(settings) && declared) {
    return crossLibrarySources(binding, domain, { mixedWide: true })
      .filter((source) => source.primary || !pruneEmpty || sourceContributes(source.libraryId, binding, domain))
  }
  return settings?.crossLibraryRecall === true
    ? crossLibrarySources(binding, domain, { mixedWide: false })
    : primary
}

export function crossLibrarySources(binding, domain, { mixedWide = true } = {}) {
  const domains = new Map()
  for (const item of listSessionBindings()) {
    if (!item?.libraryId || item.consolidationFork) continue
    if (!domains.has(item.libraryId)) domains.set(item.libraryId, new Set())
    domains.get(item.libraryId).add(item.domainOverride || item.domain || 'general')
  }
  const sources = [{ libraryId: binding.libraryId, primary: true }]
  for (const library of listLibraries()) {
    if (!libraryAccessible(library, binding)) continue
    if (library.id === binding.libraryId) continue
    if (!librarySharesDomain(domains.get(library.id), domain, { mixedWide })) continue
    try {
      if (getWorkspacePolicy(library.scopeKey).useLibrary === false) continue
    } catch {}
    sources.push({ libraryId: library.id, primary: false })
  }
  return sources
}

// 索引视图：域隔离开启时按「域 + 项目」过滤（当前库也不例外）；关闭时保持 1.4.5
// 的口径（主源不按域过滤，辅源按域相等）。`derivedIndex*` 两张表让上游缓存知道
// 这个视图对应哪份源索引，避免每次召回都重建。
function domainScopedIndex(index, { domain, binding = null, libraryId = null, primary = false, isolate = null } = {}) {
  const keep = privateDomainFilter({ domain, binding, libraryId, primary, isolate: isolate ?? domainIsolationEnabled() })
  const view = {
    ...index,
    entries: Object.fromEntries(Object.entries(index.entries || {}).filter(([, entry]) => keep(entry))),
  }
  derivedIndexRevisions.set(view, indexReadRevision(index) || derivedIndexRevisions.get(index))
  return view
}

// 进入统一语料前的资格门，与 privateWeighted 的过滤链同一套谓词。不可见
// 条目不能先占候选位再被丢弃，更不能进 BM25 语料改变 IDF 后影响可见条目的排序
// （侧信道）。secret 的自动排除已含在 isMemoryEligible({automatic}) 内。
function crossLibraryEligible(entry, { automatic, historical = false, allowFaded = automatic !== true, sessionId, binding, disclosureAsked, speakerFilter }) {
  return isMemoryEligible(entry, { automatic, allowHistorical: historical, allowFaded })
    && visibleToSession(entry, sessionId, binding)
    && isDisclosureEligible(entry, { automatic, asked: disclosureAsked })
    && speakerMatchesFilter(entry, speakerFilter)
}

// 资格标志进缓存 key：自动/显式的授权语料不同，共用 key 会让交替召回每次指纹失配重建。
function gateCacheSuffix({ automatic, historical = false, allowFaded = false, disclosureAsked, speakerFilter, sessionId, binding }) {
  return JSON.stringify([Boolean(automatic), Boolean(historical), Boolean(allowFaded), Boolean(disclosureAsked), speakerFilter ?? null, sessionId ?? null,
    binding?.memoryContext ?? null, binding?.sceneTime ?? null, binding?.scopeKey ?? null, binding?.domainOverride ?? binding?.domain ?? null,
    domainIsolationEnabled()])
}

// 跨库统一词法评分。文档身份是复合 [libraryId,id] key，两库同 id 是两份
// 文档而不是同一份；语料指纹含复合 id，任一成员库内容变化都会失效共享语料。
// 评分规则与 localRecall 的 BM25 分支一致（日期加成、证据分离、date-only 末位），
// 只是 IDF/avgdl 来自授权集合的统一语料，分数跨库可比。
function crossLibraryLexical(files, query, { cacheKey = null, revision = null, topK = null } = {}) {
  const queryDates = String(query || '').match(/\d{4}-\d{2}-\d{2}/g) || []
  const topic = dominanceQuery(query)
  const evidenceChanged = topic !== String(query || '')
  if (recallLexicalMode() === 'includes') {
    const tokens = queryTokens(query)
    if (tokens.length === 0) return { files: files.slice().sort(byUpdatedDesc).slice(0, emptyQueryLimit(topK)), mode: 'recency' }
    const evidenceTokens = evidenceChanged ? queryTokens(topic) : null
    const ordered = files
      .map((file) => ({ ...file, lexical: lexicalScore(file.entry, tokens, queryDates),
        lexicalEvidence: lexicalScore(file.entry, evidenceTokens || tokens, []) }))
      .filter((file) => file.lexical > 0)
      .sort((a, b) => b.lexical - a.lexical || byUpdatedDesc(a, b))
    return { files: ordered, mode: 'includes' }
  }
  const tokens = tokenize(query)
  if (tokens.length === 0) return { files: files.slice().sort(byUpdatedDesc).slice(0, emptyQueryLimit(topK)), mode: 'recency' }
  const docId = (file) => JSON.stringify([file.libraryId ?? null, file.name])
  const corpus = lexicalCorpusFor(files.map((file) => ({ name: docId(file), entry: file.entry })), cacheKey, revision)
  const evidenceTokens = evidenceChanged ? tokenize(topic) : null
  const scored = files.map((file) => {
    const doc = corpus.docs.get(docId(file))
    const lexical = doc ? bm25(tokens, doc, corpus) : 0
    return {
      file,
      lexical,
      lexicalEvidence: evidenceTokens && doc ? bm25(evidenceTokens, doc, corpus) : lexical,
      dateMatch: Boolean(file.entry?.absolute_date && queryDates.includes(file.entry.absolute_date)),
    }
  })
  const best = scored.reduce((max, item) => Math.max(max, item.lexical), 0)
  const dateOnly = best > 0 ? best / DATE_ONLY_RATIO : 1
  const ordered = scored
    .map(({ file, lexical, lexicalEvidence: evidence, dateMatch }) => ({
      ...file,
      ...(evidence === undefined ? {} : { lexicalEvidence: evidence }),
      lexical: lexical > 0
        ? lexical * (dateMatch ? DATE_MATCH_FACTOR : 1)
        : (dateMatch ? dateOnly : 0),
    }))
    .filter((file) => file.lexical > 0)
    .sort((a, b) => b.lexical - a.lexical || byUpdatedDesc(a, b))
  return { files: ordered, mode: 'unified-bm25' }
}

// 跨库融合不再把各库榜单当同等投票（各库第一名同分会让弱外库首名挤掉强
// 本库命中），也不按裸 id 折叠（两库同 id 是两条事实）。词法腿用统一授权语料的
// 可比分数；向量腿在原始相似度齐全且同代际时按分数全局排序，否则保留显式标记
// 的 rank-only 限制。RRF 只用于“词法与向量两种方法对同一候选集合”的融合。
// 逐库的精确 id 召回：本库没有这条 id 返回空列表，其他错误照旧抛。
function localRecallByExactId(index, id, options) {
  try {
    return localRecall(index, id, undefined, options).files
  } catch (error) {
    if (/unknown memory/i.test(String(error?.message || ''))) return []
    throw error
  }
}

async function recallCrossLibrary({ exec, sources, query, topK, route, byId, automatic, historical = false, allowFaded = false, intent, retrieveImpl, domain, disclosureAsked = false, speakerFilter = null, binding = undefined, timeoutMs = HYBRID_SEMANTIC_TIMEOUT_MS, vectorCandidateK = null, fusionWeights = null, coverageQuery = null, aliasGroups = [] }) {
  const sessionId = memorySessionId(exec)
  const gate = { automatic, historical, allowFaded, sessionId, binding, disclosureAsked, speakerFilter }
  const rowKey = (libraryId, name) => JSON.stringify([libraryId ?? null, name])
  const lists = []
  for (const source of sources) {
    const scoped = domainScopedIndex(source.index, { domain, binding, libraryId: source.libraryId, primary: source.primary })
    if (route === 'lexical' || byId) {
      // byId：这条 id 未必在每一本来源库里。单源时代遇不到，域隔离把同域库并进来
      // 之后就会——缺这本就跳过它，「别的库没有这条 id」不该把整次精确读取打成失败。
      const files = byId
        ? localRecallByExactId(scoped, query, { cacheKey: `lib:${source.libraryId}:${domain || 'all'}`, topK, allowHistorical: historical, allowFaded })
        : localIndexFiles(scoped).filter((file) => crossLibraryEligible(file.entry, gate))
      lists.push({ libraryId: source.libraryId, files: files.map((file) => ({ ...file, libraryId: source.libraryId })) })
      continue
    }
    const managed = await managedRecall({
      exec, index: scoped, sourceEmpty: Object.keys(source.index.entries || {}).length === 0,
      query, topK, libraryId: source.libraryId, automatic, historical, allowFaded, intent, retrieveImpl, byId, domain, disclosureAsked, speakerFilter,
      binding, timeoutMs, vectorCandidateK, fusionWeights, coverageQuery, aliasGroups,
    })
    lists.push({
      libraryId: source.libraryId,
      vectorGeneration: managed.vectorGeneration ?? null,
      files: (managed.files || []).filter((file) => crossLibraryEligible(file.entry, gate)).map((file) => ({ ...file, libraryId: source.libraryId })),
      errors: managed.errors || [],
    })
  }
  const base = {
    segments: [],
    resources: [],
    raw: null,
    parseWarning: null,
    recallRoute: 'cross-library',
    libraries: sources.map((source) => source.libraryId),
    errors: lists.flatMap((list) => (list.errors || []).map((error) => `${list.libraryId}: ${error}`)),
  }
  const primaryId = sources.find((source) => source.primary)?.libraryId || null
  if (byId) {
    // 精确 id 保留每个库自己的文档；本库优先只决定顺序，不丢外库同 id 事实。
    const files = lists.flatMap((list) => list.files)
      .map((file) => ({ ...file, retrievalScore: 1, lexicalCoverage: 1, fusion: { rawRetrievalScore: 1, crossLibraryLexical: 'exact-id' } }))
      .sort((a, b) => (a.libraryId === primaryId ? 0 : 1) - (b.libraryId === primaryId ? 0 : 1))
    return { ...base, files, fusion: { crossLibraryLexical: 'exact-id' } }
  }
  if (route === 'lexical') {
    const cacheKey = `cross:${sources.map((source) => source.libraryId).join('|')}:${domain || 'all'}:${gateCacheSuffix(gate)}`
    const revision = JSON.stringify(sources.map(source => indexReadRevision(source.index)))
    const unified = crossLibraryLexical(lists.flatMap((list) => list.files), query, { cacheKey, revision, topK })
    if (unified.errors?.length) base.errors.push(...unified.errors)
    if (unified.mode === 'recency') {
      return { ...base, files: unified.files, fusion: { crossLibraryLexical: 'recency' } }
    }
    const combinedIndex = {
      entries: Object.fromEntries(lists.flatMap((list) => list.files.map((file) => [`${list.libraryId}:${file.name}`, file.entry]))),
    }
    annotateLexicalCoverage(unified.files, coverageQuery || query, combinedIndex, aliasGroups)
    const maxLexical = unified.files.reduce((max, file) => Math.max(max, Number(file.lexical) || 0), 0) || 1
    const adjusted = applyLexicalDominance(unified.files.map((file) => ({
      ...file,
      entry: file.entry || null,
      content: String(file.content ?? file.entry?.content ?? ''),
      strength: Number.isFinite(Number(file.strength)) ? Number(file.strength) : decayStrength(file.entry),
      createdAtIdentity: file.createdAtIdentity ?? file.entry?.createdAt ?? null,
      retrievalScore: Math.min(1, (Number(file.lexical) || 0) / maxLexical),
      fusion: { rawRetrievalScore: Math.min(1, (Number(file.lexical) || 0) / maxLexical), crossLibraryLexical: unified.mode },
    })), 'cross-library')
    return {
      ...base,
      files: adjusted.files.sort((a, b) => b.retrievalScore - a.retrievalScore
        || String(b.entry?.updatedAt || b.entry?.createdAt || '').localeCompare(String(a.entry?.updatedAt || a.entry?.createdAt || ''))),
      fusion: { lexicalDominance: adjusted.dominance, crossLibraryLexical: unified.mode },
    }
  }
  // hybrid：各库 managedRecall 保留自己的缓存与降级；合并后对候选并集做统一
  // 词法评分与方法间 RRF。并集随 query 变化，不做语料缓存（有界小集合）。
  const rows = new Map()
  for (const list of lists) {
    for (const file of list.files) {
      const key = rowKey(list.libraryId, file.name)
      // Number(null) 是 0：词法-only 行的 fusion.semanticRank 显式为 null，
      // 不先挡掉会被当成合法的 rank 0 混进向量腿。
      const rawScore = file.fusion?.semanticScore
      const rawRank = file.fusion?.semanticRank
      const score = rawScore == null ? NaN : Number(rawScore)
      const rank = rawRank == null ? NaN : Number(rawRank)
      const current = rows.get(key)
      if (current) {
        current.file = inheritLexicalEvidence(current.file, file)
        if (Number.isFinite(score)) current.semanticScore = Math.max(current.semanticScore ?? -Infinity, score)
        if (Number.isFinite(rank)) current.semanticRank = Math.min(current.semanticRank ?? Infinity, rank)
        continue
      }
      rows.set(key, {
        key,
        file: { ...file, libraryId: list.libraryId },
        semanticScore: Number.isFinite(score) ? score : null,
        semanticRank: Number.isFinite(rank) ? rank : null,
        vectorGeneration: list.vectorGeneration ?? null,
      })
    }
  }
  const semanticRows = [...rows.values()].filter((row) => row.semanticRank !== null)
  const generations = new Set(semanticRows.map((row) => row.vectorGeneration))
  const semanticComparable = semanticRows.length > 0
    && semanticRows.every((row) => row.semanticScore !== null)
    && generations.size <= 1
  const semanticMode = semanticRows.length === 0 ? 'none' : semanticComparable ? 'score' : 'rank-only'
  const unified = crossLibraryLexical([...rows.values()].map((row) => row.file), query, { topK })
  const lexicalRank = new Map(unified.files.map((file, position) => [rowKey(file.libraryId, file.name), position + 1]))
  const lexicalByKey = new Map(unified.files.map((file) => [rowKey(file.libraryId, file.name), file]))
  const semanticRank = semanticComparable
    ? new Map(semanticRows.slice()
      .sort((a, b) => b.semanticScore - a.semanticScore || a.key.localeCompare(b.key))
      .map((row, position) => [row.key, position + 1]))
    : new Map(semanticRows.map((row) => [row.key, row.semanticRank]))
  const lexicalWeight = Number(fusionWeights?.lexical) || 1
  const semanticWeight = Number(fusionWeights?.semantic) || 1
  const fusedRows = [...rows.values()].map((row) => {
    const lex = lexicalRank.get(row.key)
    const sem = semanticRank.get(row.key)
    const rrf = (lex ? lexicalWeight / (HYBRID_RRF_K + lex) : 0) + (sem ? semanticWeight / (HYBRID_RRF_K + sem) : 0)
    const bestRank = Math.min(lex ?? Infinity, sem ?? Infinity)
    return { ...row, rrf, bestRank: Number.isFinite(bestRank) ? bestRank : null, lexicalFile: lexicalByKey.get(row.key) || null }
  })
  const maxRrf = fusedRows.reduce((max, row) => Math.max(max, row.rrf), 0) || 1
  const adjusted = applyLexicalDominance(fusedRows.map((row) => ({
    ...row.file,
    ...(row.lexicalFile ? { lexical: row.lexicalFile.lexical, lexicalEvidence: row.lexicalFile.lexicalEvidence ?? row.lexicalFile.lexical } : {}),
    entry: row.file.entry || null,
    content: String(row.file.content ?? row.file.entry?.content ?? ''),
    strength: Number.isFinite(Number(row.file.strength)) ? Number(row.file.strength) : decayStrength(row.file.entry),
    createdAtIdentity: row.file.createdAtIdentity ?? row.file.entry?.createdAt ?? null,
    retrievalScore: row.rrf / maxRrf,
    fusion: { ...(row.file.fusion || {}), rawRetrievalScore: row.rrf / maxRrf, crossLibraryRrf: row.rrf, bestRank: row.bestRank,
      crossLibraryLexical: unified.mode, crossLibrarySemantic: semanticMode },
  })), 'cross-library')
  return {
    ...base,
    files: adjusted.files.sort((a, b) => b.retrievalScore - a.retrievalScore
      || String(b.entry?.updatedAt || b.entry?.createdAt || '').localeCompare(String(a.entry?.updatedAt || a.entry?.createdAt || ''))),
    fusion: { lexicalDominance: adjusted.dominance, crossLibraryLexical: unified.mode, crossLibrarySemantic: semanticMode },
  }
}

function memoryReadError(code, message) {
  return Object.assign(new Error(message), { code })
}

export function readMemoryByRef({ exec, scope = 'private', id, exactId = false, libraryId = null, offset = 0, limitChars = 2000, revision = null }) {
  if (!['private', 'global'].includes(scope)) throw memoryReadError('MEMORY_SCOPE_INVALID', 'scope must be private or global')
  if (!/^(?:g?mem)[-_][a-z0-9_-]+(?:\.md)?$/i.test(String(id || '').trim())) throw memoryReadError('EXACT_ID_REQUIRED', 'full-body reads require a memory id')
  if (!Number.isInteger(offset) || offset < 0) throw memoryReadError('MEMORY_OFFSET_INVALID', 'offset must be a non-negative code point integer')
  if (!Number.isInteger(limitChars) || limitChars < 1 || limitChars > 8000) throw memoryReadError('MEMORY_LIMIT_INVALID', 'limitChars must be an integer from 1 to 8000')
  if (revision !== null && typeof revision !== 'string') throw memoryReadError('MEMORY_REVISION_INVALID', 'revision must be the token from the previous page')
  if (offset > 0 && !revision) throw memoryReadError('REVISION_REQUIRED', 'continuation pages require the previous body revision')
  if (libraryId !== null && (scope !== 'private' || typeof libraryId !== 'string')) throw memoryReadError('MEMORY_LIBRARY_FORBIDDEN', 'libraryId is only supported for private memory ids')
  const binding = peekBinding(exec)
  if (scope === 'private' && !binding?.libraryId) throw memoryReadError('MEMORY_UNBOUND', 'this conversation has no bound memory library')
  assertScopeEnabled(binding, { layer: scope === 'private' ? 'library' : 'global' })
  const generation = binding ? scopeGenerationOf(binding) : null
  const domain = domainOf(binding || { domain: 'general' })
  const sources = scope === 'global' ? [{ libraryId: null, primary: true }]
    : memorySourcesFor(binding, domain)
  if (libraryId !== null && !sources.some(source => source.libraryId === libraryId)) throw memoryReadError('MEMORY_LIBRARY_FORBIDDEN', 'that library is outside this conversation memory scope')
  const matches = []
  for (const source of sources.filter(source => libraryId === null || source.libraryId === libraryId)) {
    const index = scope === 'global' ? readGlobalIndex() : readPrivateIndex(source.libraryId)
    if (readFailure(path.join(indexDir(), scope === 'global' ? 'global.json' : source.libraryId + '.json'))) throw memoryReadError('MEMORY_STORAGE_UNAVAILABLE', 'the memory index could not be read safely')
    let canonical
    try { canonical = resolveEntryId(index, String(id).trim(), exactId) } catch (error) {
      if (/ambiguous/i.test(error.message)) throw memoryReadError('MEMORY_ID_AMBIGUOUS', error.message)
      continue
    }
    matches.push({ source, index, canonical, entry: index.entries[canonical] })
    if (source.primary) break
  }
  if (!matches.length) throw memoryReadError('MEMORY_NOT_FOUND', 'the memory id was not found in the allowed libraries')
  if (matches.length > 1) throw memoryReadError('MEMORY_ID_AMBIGUOUS', 'the id exists in several libraries; specify its libraryId')
  const { source, index, canonical, entry } = matches[0]
  const automatic = scope === 'global'
  const inDomain = privateDomainFilter({ domain, binding, libraryId: source.libraryId, primary: source.primary })
  const canRead = candidate => isMemoryEligible(candidate, { automatic }) && visibleToSession(candidate, memorySessionId(exec))
    && isDisclosureEligible(candidate, { automatic, asked: false })
    && (scope === 'global' ? appliesToDomain(candidate, binding || { domain: 'general' }) : inDomain(candidate))
  if (!canRead(entry)) throw memoryReadError('MEMORY_NOT_READABLE', 'that memory is not eligible in this conversation')
  const body = redactSecrets(String(entry?.content || ''))
  const bodyRevision = crypto.createHash('sha256').update(body).digest('hex')
  if (revision !== null && revision !== bodyRevision) throw memoryReadError('MEMORY_CHANGED', 'memory changed between pages; read again from offset 0')
  const points = Array.from(body)
  if (offset > points.length) throw memoryReadError('MEMORY_OFFSET_OUT_OF_RANGE', 'offset exceeds the redacted body length')
  const page = points.slice(offset, offset + limitChars)
  const nextOffset = offset + page.length < points.length ? offset + page.length : null
  const current = peekBinding(exec)
  if ((current ? scopeGenerationOf(current) : null) !== generation) throw memoryReadError('MEMORY_SCOPE_CHANGED', 'conversation memory scope changed; read again')
  assertScopeEnabled(current, { layer: scope === 'private' ? 'library' : 'global' })
  if (scope === 'private' && source.libraryId !== current.libraryId) {
    const allowed = current ? memorySourcesFor(current, domainOf(current)) : []
    if (!allowed.some(item => item.libraryId === source.libraryId)) throw memoryReadError('MEMORY_SCOPE_CHANGED', 'the source library is no longer allowed')
  }
  const otherId = entry.conflicts_with || null
  const other = otherId ? index.entries[otherId] : null
  return {
    ref: { scope, libraryId: source.libraryId, id: canonical },
    title: redactSecrets(String(entry.title || '(untitled)')),
    body: page.join(''),
    revision: bodyRevision,
    pagination: { offset, returnedChars: page.length, totalChars: points.length, truncated: nextOffset !== null, nextOffset },
    provenance: { source: entry.source || 'inferred', sourceKind: entry.source_kind || null, speakerId: entry.speaker_id || null },
    timestamps: { updatedAt: entry.updatedAt || null, createdAt: entry.createdAt || null },
    restrictions: { visibility: entry.visibility || 'shared', disclosure: entry.disclosure || 'can_tell', status: entry.status || 'active', layer: entry.layer || 'long_term' },
    attachments: scope === 'private' ? (entry.attachments || []).slice(0, 8).map(item => ({
      sha256: item.sha256, mime: item.mime, caption: redactSecrets(String(item.caption || '[图片]')),
      captionBy: item.captionBy || 'none', missing: Boolean(item.missing),
    })) : [],
    related: otherId ? [{ id: otherId, libraryId: source.libraryId, kind: 'conflict', available: Boolean(other && canRead(other)) }] : [],
    domain,
    unbound: !binding,
  }
}

export async function privateRecall(args) {
  return getRecallService().privateRecall(args)
}

export async function privateList(args) {
  return memoryReadService.privateList(args)
}

export function memoryEntryRevision(entry) {
  return memoryEntrySemanticHash(entry)
}

function assertMemoryEntryRevision(entry, expectedRevision) {
  if (expectedRevision === undefined || expectedRevision === null) return
  if (typeof expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(expectedRevision)) throw new Error('expectedRevision must be a memory entry revision')
  // 兼容工具/页面展示给模型的三种 revision 口径：条目语义 revision、内容引用 revision、正文分页 bodyRevision。
  const accepted = new Set([
    memoryEntryRevision(entry),
    memoryContentRevision(entry),
    crypto.createHash('sha256').update(redactSecrets(String(entry?.content || ''))).digest('hex'),
  ])
  if (!accepted.has(expectedRevision)) {
    const error = new Error('memory changed during maintenance; reload and retry')
    error.code = 'MEMORY_CHANGED'
    throw error
  }
}

function assertExpectedMemoryScope(exec, libraryId, expectedScopeGeneration) {
  if (expectedScopeGeneration === undefined) return
  const current = getSessionBinding(memorySessionId(exec))
  if (!current || current.libraryId !== libraryId || scopeGenerationOf(current) !== expectedScopeGeneration || !effectiveScope(current).useLibrary) {
    const error = new Error('memory scope changed during maintenance; reload and retry')
    error.code = 'MEMORY_SCOPE_CHANGED'
    throw error
  }
}

// Everything a memory *is* stays editable, not only its words: `track`, `peak`, the
// mood lens and the attachment list all change how an entry is scored, aggregated or
// rendered, so a wrong value in any of them was a permanent mis-filing that could
// only be undone by archiving the memory and writing it again.
async function privateUpdateImpl({ exec, libraryId, id, exactId = false, content, title, tags, status, openLoop, disclosure, confidence, layer, owner, visibility, source, salientDate, track, peak, moodValence, arousal, emotion, dominance, attachments, context, validFrom, validTo, absoluteDate, observedAt, speakerId, sourceKind, quoteSpan, storylineId, branchId, knownBy, commitment, expectedRevision, expectedScopeGeneration }) {
  // `source` is editable because it is a claim about provenance, and claims get
  // corrected: a memory the model first filed as `inferred` may turn out to be
  // something the user actually said. Enum-checked like the rest — a typo here
  // silently downgrades a quote into an inference.
  checkEnums({ disclosure, owner, visibility, source })
  checkSourceKind(sourceKind)
  if (sourceKind && source !== undefined && source !== sourceKind) throw new Error('source and source_kind disagree; send one provenance for this memory')
  const scope = resolveLibrary({ exec, libraryId })
  if (scope.binding) assertScopeEnabled(scope.binding)
  if (scope.binding?.memoryIntegration && expectedScopeGeneration === undefined) expectedScopeGeneration = scopeGenerationOf(scope.binding)
  const index = loadPrivateIndex(scope.libraryId)
  const memorySession = memorySessionId(exec)
  const id_ = resolveEntryId(index, id, exactId)
  const entry = index.entries[id_]
  assertEntryAccess(entry, exec)
  assertMemoryEntryRevision(entry, expectedRevision)
  assertExpectedMemoryScope(exec, scope.libraryId, expectedScopeGeneration)
  const scene = sceneTimeOf({ binding: scope.binding, context: entry.context, observedAt })
  if (layer !== undefined && (!LAYERS.includes(layer) || layer === 'must_remember' && entry.layer !== layer)) throw new Error('invalid layer update; must_remember needs a pin_reason')
  if (status !== undefined && !['active', 'archived', 'fragment', 'suppressed', 'expired', 'pending_review', 'superseded'].includes(status)) throw new Error('invalid memory status')
  if (status !== undefined && status !== entry.status && ['pending_review', 'superseded'].includes(entry.status)) throw new Error('held or superseded memories require review')
  // Same rule as the write path: a value the caller did supply is either accepted or
  // refused, never quietly dropped. `confidence: 'high'` used to come back as a
  // successful update that changed nothing at all.
  if (track !== undefined && track !== 'memory' && track !== 'habit') throw new Error('track must be memory or habit')
  if (confidence !== undefined && !Number.isFinite(Number(confidence))) throw new Error('confidence must be a number between 0 and 1')
  if (moodValence !== undefined && !Number.isFinite(Number(moodValence))) throw new Error('moodValence must be a number between -1 and 1')
  if (arousal !== undefined && !Number.isFinite(Number(arousal))) throw new Error('arousal must be a number between 0 and 1')
  if (emotion !== undefined && emotion !== null) normalizeEmotion(emotion)
  if (dominance !== undefined && dominance !== null && !Number.isFinite(Number(dominance))) throw new Error('dominance must be a number between -1 and 1')
  // Throws for anything the library never received: an attachment list you cannot
  // correct would leave a mis-filed image attached forever.
  const nextAttachments = attachments === undefined ? undefined : attachmentRefs(scope.libraryId, attachments)
  assertReceivedAttachments(exec, scope, nextAttachments)
  // Archiving through an edit is the same act as the archive button, so it counts
  // the same way. Capture before the update: `entry` is the pre-update snapshot.
  const wasArchived = entry.status === 'archived'
  const nextContent = content === undefined ? undefined : redactSecrets(content)
  // 改写文本（title 或 content 任一变化）要过与 remember 写入门同口径的两道门
  // ：先矛盾、后重复，度量是同一把 dice 尺。此前只有新建
  // 被拦——把一条记忆改写成与另一条几乎相同就能从更新路径绕开门，这里补上。
  // 门在 backend commit 之前跑：拒绝时引擎里什么都没写，compensation 路径不受影响。
  const textChanged = nextContent !== undefined || title !== undefined
  const nextTitle = title !== undefined ? clampText(title, 120) : (entry.title || '')
  const requestedBranch = branchId === undefined
    ? undefined
    : branchId === null ? null : String(branchId).trim()
  if (requestedBranch !== undefined && requestedBranch !== null && (!requestedBranch || requestedBranch.length > 128)) {
    throw new Error('branch_id must be a non-empty string up to 128 characters')
  }
  const requestedKnown = knownBy === undefined ? undefined : normalizeKnownBy(knownBy)
  let nextContext = context === undefined ? factContextOf(entry) : normalizeMemoryContext(context)
  if (requestedBranch !== undefined) {
    if (context !== undefined && (nextContext.branchId || '') !== (requestedBranch || '')) {
      throw new Error('branchId and context.branchId disagree')
    }
    if (context === undefined) {
      nextContext = { ...nextContext }
      if (requestedBranch) nextContext.branchId = requestedBranch
      else delete nextContext.branchId
    }
  }
  if (knownBy !== undefined) {
    if (context !== undefined) {
      const contextual = [...(nextContext.knownBy || [])].sort()
      const explicit = [...(requestedKnown || [])].sort()
      if (JSON.stringify(contextual) !== JSON.stringify(explicit)) throw new Error('knownBy and context.knownBy disagree')
      nextContext = { ...nextContext }
      if (requestedKnown?.length) nextContext.knownBy = requestedKnown
      else delete nextContext.knownBy
    } else {
      nextContext = { ...nextContext }
      if (requestedKnown?.length) nextContext.knownBy = requestedKnown
      else delete nextContext.knownBy
    }
  }
  // 写入核验：更新同样过证据/污点校验（改写正文/来源/说话人/引用时）。
  let updateGuard = { patch: {} }
  if (quoteSpan !== undefined || content !== undefined || title !== undefined || source !== undefined || sourceKind !== undefined || speakerId !== undefined) {
    const guardResult = guardPrivateWrite({
      libraryId: scope.libraryId, sessionId: memorySession,
      sourceKind: sourceKind ?? source ?? entry.source_kind ?? entry.source ?? 'inferred',
      speakerId: speakerId !== undefined ? speakerId : entry.speaker_id,
      explicitSpeaker: speakerId !== undefined,
      quoteSpan: quoteSpan !== undefined ? normalizeQuoteSpan(quoteSpan) : entry.quote_span,
      title: nextTitle, content: nextContent ?? entry.content,
      owner: owner ?? entry.owner, layer: layer ?? entry.layer, context: nextContext,
      humanSpeakerId: scope.binding?.memoryContext?.speakerId || nextContext?.speakerId || null,
    })
    if (!guardResult.ok) throw Object.assign(new Error(guardResult.message), { code: guardResult.code, guard: true })
    updateGuard = guardResult
  }
  const scanned = textChanged && entry.status !== 'pending_review'
  let duplicate = null
  let hiddenDuplicate = null
  let text = null
  if (scanned) {
    const allOthers = Object.fromEntries(Object.entries(index.entries).filter(([key]) => key !== id_))
    const visibleOthers = Object.fromEntries(Object.entries(allOthers).filter(([, other]) => visibleForDedupe(other, memorySession)))
    // Compare against the boundary the update is actually writing. `nextContext`
    // already folds in a branch migration / knownBy change / context clear, but the
    // stored entry still carries the OLD top-level branch_id/known_by. Spreading it
    // and only adding `context` lets effectiveEntryContext() prefer those stale
    // top-level fields, so a west->east move would be compared as if still west.
    // Synchronize both mirrors from nextContext before comparing or holding a draft.
    const draftEntry = reviewDraftEntry(entry, nextContext, {
      title: nextTitle,
      content: nextContent ?? entry.content,
    })
    const conflict = findConflict(visibleOthers, draftEntry)
    if (conflict) {
      const pendingId = await holdRejectedDraft({ libraryId: scope.libraryId, id: id_, index, entry,
        draft: draftEntry, operation: 'update',
        duplicateId: conflict.id, reviewReason: 'conflict', exec, scene, expectedScopeGeneration: scopeGenerationOf(getSessionBinding(memorySession)) })
      throw draftRefusal(`content conflicts with ${conflict.id}; review the preserved draft`, pendingId)
    }
    text = `${nextTitle} ${nextContent ?? entry.content}`
    for (const [otherId, other] of Object.entries(allOthers)) {
      // 与 remember 的门同一过滤集（isMemoryEligible + sameFactContext），再排除它原本的
      // duplicateOf 关系——那对条目是写入时就获准共存的，向它继续靠拢不该被拦。
      if (!isMemoryEligible(other)) continue
      if (otherId === entry.duplicateOf) continue
      if (!sameFactContext(factContextOf(other), nextContext)) continue
      const similarity = similarTexts(text, `${other.title || ''} ${other.content || ''}`)
      if (!visibleForDedupe(other, memorySession)) {
        if (similarity >= DUP_REJECT_DICE) hiddenDuplicate = { similarity }
        continue
      }
      if (similarity > (duplicate?.similarity ?? 0)) duplicate = { id: otherId, similarity }
    }
    if (hiddenDuplicate) {
      record({
        kind: 'write', scope: 'private', sessionId: sessionIdOf(exec) || null, libraryId: scope.libraryId,
        message: '拒绝重复更新：改写后与当前会话不可见的记忆几乎相同',
        detail: { id: id_, deduped: true, hidden: true, similarityBand: '0.90+' },
        refs: [id_],
      })
      const pendingId = await holdRejectedDraft({ libraryId: scope.libraryId, id: id_, index, entry,
        draft: draftEntry, operation: 'update',
        exec, scene, expectedScopeGeneration: scopeGenerationOf(getSessionBinding(memorySession)) })
      throw draftRefusal('update refused: a nearly identical memory exists outside this conversation\'s visible scope; review the preserved draft', pendingId)
    }
    if (duplicate && duplicate.similarity >= DUP_REJECT_DICE) {
      const target = index.entries[duplicate.id]
      const diff = nearDuplicateDiff(`${target?.title || ''} ${target?.content || ''}`, text)
      record({
        kind: 'write', scope: 'private', sessionId: sessionIdOf(exec) || null, libraryId: scope.libraryId,
        message: '拒绝重复更新：' + id_ + ' 改写后与 ' + duplicate.id + ' 几乎相同',
        detail: { id: id_, deduped: true, existingId: duplicate.id, similarity: duplicate.similarity },
        refs: [id_, duplicate.id],
      })
      const pendingId = await holdRejectedDraft({ libraryId: scope.libraryId, id: id_, index, entry,
        draft: draftEntry, operation: 'update',
        duplicateId: duplicate.id, exec, scene, expectedScopeGeneration: scopeGenerationOf(getSessionBinding(memorySession)) })
      throw draftRefusal(`update refused: the rewritten text is nearly identical to ${duplicate.id} (dice ${duplicate.similarity.toFixed(2)}); differences: ${diff || '(none visible)'}; review the preserved draft`, pendingId)
    }
  }
  const route = engineRoute()
  const managed = route === 'managed-local'
  let committedDb = null
  let commitWarning = null
  let commitAttempted = false
  const heldByGuard = updateGuard.patch.forcePendingReview === true
  if (heldByGuard && entry.status !== 'pending_review') {
    const draftProposal = reviewDraftEntry(entry, nextContext, {
      title: nextTitle,
      content: nextContent === undefined ? entry.content : nextContent,
      ...(tags !== undefined ? { tags: Array.isArray(tags) ? tags.slice(0, 20) : entry.tags } : {}),
      ...(disclosure !== undefined ? { disclosure } : {}),
      ...(owner !== undefined ? { owner } : {}),
      ...(visibility !== undefined ? { visibility } : {}),
      ...(confidence !== undefined ? { confidence: Math.max(0, Math.min(1, Number(confidence))) } : {}),
    })
    const effectiveSource = updateGuard.patch.sourceKind || sourceKind || source
    if (effectiveSource) {
      draftProposal.source_kind = effectiveSource
      draftProposal.source = source ?? effectiveSource
      draftProposal.fact_authority = factAuthorityOf(draftProposal.source_kind)
    }
    if (Object.hasOwn(updateGuard.patch, 'speakerId')) {
      if (updateGuard.patch.speakerId) draftProposal.speaker_id = updateGuard.patch.speakerId
      else delete draftProposal.speaker_id
    } else if (speakerId !== undefined) {
      const cleanSpeaker = speakerId === null ? null : String(speakerId).trim()
      if (cleanSpeaker) draftProposal.speaker_id = cleanSpeaker
      else delete draftProposal.speaker_id
    }
    if (updateGuard.patch.confidenceCap !== undefined) {
      draftProposal.confidence = Math.min(Number(draftProposal.confidence ?? 0.8), updateGuard.patch.confidenceCap)
    }
    if (updateGuard.patch.provenanceNote) {
      draftProposal.provenanceNote = [draftProposal.provenanceNote, updateGuard.patch.provenanceNote].filter(Boolean).join('; ')
    }
    const reviewReason = updateGuard.patch.reviewReason || 'rule-unauthorized'
    draftProposal.reviewRisk = Math.max(Number(draftProposal.reviewRisk) || 0, 0.8)
    draftProposal.reviewRiskReasons = [...new Set([...(draftProposal.reviewRiskReasons || []), 'rule-unauthorized'])]
    const heldId = await holdRejectedDraft({
      libraryId: scope.libraryId, id: id_, index, entry,
      draft: draftProposal, operation: 'update', duplicateId: id_,
      reviewReason, exec, scene,
      expectedScopeGeneration: scopeGenerationOf(getSessionBinding(memorySession)),
    })
    const heldEntry = loadPrivateIndex(scope.libraryId).entries[heldId] || { ...draftProposal, status: 'pending_review', reviewReason }
    return { id: heldId, entry: heldEntry, held: true, pending: true, draftOf: id_, reviewReason }
  }
  if ((nextContent !== undefined || managed) && !heldByGuard && entry.status !== 'pending_review' && status !== 'pending_review') {
    const payload = memoryCommitPayload([{
      name: id_, description: clampText(title || entry.title || nextContent, 180),
      content: nextContent === undefined ? entry.content : nextContent,
    }])
    if (route !== 'lexical') {
      const db = memoryDbPath(scope.libraryId)
      commitAttempted = true
      const outcome = await commitPrivatePayload({ payload, route, db, libraryId: scope.libraryId, id: id_ })
      committedDb = outcome.committedDb
      commitWarning = outcome.warning
    }
  }
  let updated
  try {
  updated = await retryStoreWrite(() => updatePrivateIndex(scope.libraryId, (fresh) => {
    const target = fresh.entries[id_]
    if (!target) throw new Error(`unknown memory: ${id_}`)
    assertMemoryEntryRevision(target, expectedRevision)
    assertExpectedMemoryScope(exec, scope.libraryId, expectedScopeGeneration)
    if (memoryEntryRevision(target ?? null) !== memoryEntryRevision(entry ?? null)) throw new Error('memory changed concurrently; reload and retry')
    assertEntryAccess(target, exec)
    const currentBinding = peekBinding(exec)
    if (sessionIdOf(exec) && (!currentBinding || currentBinding.libraryId !== scope.libraryId)) throw new Error('memory scope changed during update; retry')
    if (currentBinding) assertScopeEnabled(currentBinding)
    if (scanned) {
      const latestDuplicate = findNearDuplicate(fresh.entries, {
        id: id_, title: nextTitle, content: nextContent ?? entry.content, context: nextContext,
        sessionId: memorySession, excludeId: entry.duplicateOf,
      })
      if (latestDuplicate.hidden || (latestDuplicate.duplicate && latestDuplicate.duplicate.similarity >= DUP_REJECT_DICE)) {
        throw new Error('duplicate changed during update; retry')
      }
      if (latestDuplicate.duplicate) duplicate = latestDuplicate.duplicate
    }
    if (title !== undefined) target.title = clampText(title, 120)
    if (nextContent !== undefined) target.content = nextContent
    // 打标带与 remember 同口径：[0.55, 0.90) 改写后仍与另一条同主题 → duplicateOf。
    // 旧打标的去留也按同一把尺重新裁定：文本改过、且与新文本最相似的条目不在打标带，
    // 但原 duplicateOf 对象仍与改写后文本同主题（它被排除在拒绝扫描之外，不代表相似
    // 消失）→ 保留；否则（相似依据消失，或原指向对象已不可召回）摘除——留着会错误
    // 压低这条记忆的召回权重。未扫（无文本变化）不动。
    if (scanned) {
      const previousHost = target.duplicateOf ? fresh.entries[target.duplicateOf] : null
      const stillHosted = previousHost && isMemoryEligible(previousHost)
        && similarTexts(text, `${previousHost.title || ''} ${previousHost.content || ''}`) >= TOPIC_DICE
      if (duplicate && duplicate.similarity >= TOPIC_DICE) target.duplicateOf = duplicate.id
      else if (!stillHosted) delete target.duplicateOf
    }
    if (tags !== undefined) target.tags = Array.isArray(tags) ? tags.slice(0, 20) : target.tags
    if (status !== undefined) target.status = status
    if (status === 'active' && (target.fadedAt || target.fadeReason)) {
      delete target.fadedAt
      delete target.fadeReason
    }
    // A supplied commitment patch takes precedence over the legacy boolean;
    // explicit null clears the object and its synchronized openLoop flag.
    if (commitment !== undefined) {
      const normalized = patchCommitment(target.commitment, commitment)
      if (normalized) target.commitment = normalized
      else delete target.commitment
      target.openLoop = normalized?.status === 'open'
    } else if (openLoop !== undefined) {
      target.openLoop = !!openLoop
      const current = commitmentOf(target)
      if (current && !!openLoop !== (current.status === 'open')) {
        target.commitment = patchCommitment(current, { status: openLoop ? 'open' : 'done' })
      }
    }
    if (disclosure !== undefined) target.disclosure = disclosure
    if (source !== undefined) target.source = source
    if (sourceKind !== undefined) {
      target.source_kind = sourceKind
      if (source === undefined) target.source = sourceKind
      if (speakerId === undefined && target.speaker_id === undefined) target.speaker_id = defaultSpeakerFor(sourceKind)
    } else if (source !== undefined) {
      // Correcting only `source` must not leave the old source_kind (and its
      // authority) behind: the two fields are the same provenance claim.
      target.source_kind = source
    }
    if (source !== undefined || sourceKind !== undefined) {
      target.fact_authority = factAuthorityOf(target.source_kind ?? target.source)
    }
    if (speakerId !== undefined) {
      const speaker = speakerId === null ? null : String(speakerId).trim()
      if (speaker !== null && (!speaker || speaker.length > 128)) throw new Error('speaker_id must be a non-empty string up to 128 characters')
      if (speaker) target.speaker_id = speaker
      else delete target.speaker_id
    }
    if (quoteSpan !== undefined) {
      const span = normalizeQuoteSpan(quoteSpan)
      if (span) {
        target.quote_span = span
        target.fact_evidence = span
      } else {
        delete target.quote_span
        delete target.fact_evidence
      }
    }
    if (storylineId !== undefined) {
      const storyline = storylineId === null ? null : String(storylineId).trim()
      if (storyline !== null && (!storyline || storyline.length > 128)) throw new Error('storyline_id must be a non-empty string up to 128 characters')
      if (storyline) target.storyline_id = storyline
      else delete target.storyline_id
    }
    if (branchId !== undefined) {
      const branch = requestedBranch
      if (sessionIdOf(exec)) {
        const storedBranch = effectiveEntryContext(target)?.branchId || null
        const boundBranch = String(peekBinding(exec)?.memoryContext?.branchId || '').trim() || null
        const backfill = storedBranch === null && branch !== null && boundBranch !== null && branch === boundBranch
        if (branch !== storedBranch && !backfill) throw new Error('only the user can change a stored memory boundary')
      }
      if (branch) {
        target.branch_id = branch
        target.context = { ...(target.context || {}), branchId: branch }
      } else {
        delete target.branch_id
        if (target.context && typeof target.context === 'object') {
          const nextCtx = { ...target.context }
          delete nextCtx.branchId
          target.context = nextCtx
        }
      }
    }
    if (knownBy !== undefined) {
      const known = requestedKnown
      if (known && known.length) {
        target.known_by = known
        target.context = { ...(target.context || {}), knownBy: known }
      } else {
        delete target.known_by
        if (target.context && typeof target.context === 'object') {
          const nextCtx = { ...target.context }
          delete nextCtx.knownBy
          target.context = nextCtx
        }
      }
    }
    if (salientDate !== undefined) {
      // undefined leaves it alone, null or '' clears it, a value re-dates it. Re-
      // dating has to be possible: before this, a memory filed as an anniversary
      // whose year was silently dropped could only be repaired by editing JSON.
      if (salientDate === null || (typeof salientDate === 'string' && !salientDate.trim())) {
        delete target.salientDate
      } else {
        const normalized = normalizeSalientDate(salientDate)
        if (!normalized) throw new Error('salient_date must be MM-DD (recurs every year) or YYYY-MM-DD (one specific day)')
        // Re-dating goes through the same settlement as a fresh write. A repair that
        // re-submits "10-29" for a body that says 明天 would otherwise re-create the
        // annual entry it was meant to fix.
        target.salientDate = reconcileSalientDate(normalized, `${target.title || ''} ${target.content || ''}`, scene)
      }
    }
    // S1：改写正文或修改 salientDate 都要重算日期字段，旧日期没有依据就删掉。
    if (textChanged || absoluteDate !== undefined || salientDate !== undefined) {
      const temporal = temporalFieldsOf({
        title: nextTitle,
        content: nextContent === undefined ? entry.content : nextContent,
        scene,
        salientDate: target.salientDate,
        absoluteDate,
      })
      for (const key of ['absolute_date', 'date_precision', 'date_source']) {
        if (temporal[key] === undefined) delete target[key]
        else target[key] = temporal[key]
      }
      target.event_time = temporal.event_time
      target.observed_at = temporal.observed_at
    }
    if (validFrom !== undefined) {
      const from = dateOnlyField(validFrom, 'valid_from')
      if (from) { target.valid_from = from; target.validFrom = from }
      else { delete target.valid_from; delete target.validFrom }
    }
    if (validTo !== undefined) {
      const to = dateOnlyField(validTo, 'valid_to')
      if (to) { target.valid_to = to; target.validTo = to }
      else { delete target.valid_to; delete target.validTo }
    }
    if (target.valid_from && target.valid_to && target.valid_from > target.valid_to) {
      throw new Error('valid_from must not be after valid_to')
    }
    if (context !== undefined) {
      const storedContext = effectiveEntryContext(target) || {}
      const fixedBoundaryChanged = ['channelId', 'characterId', 'worldId'].some(key => (storedContext[key] || '') !== (nextContext[key] || ''))
      const storedBranch = storedContext.branchId || null
      const nextBranch = nextContext.branchId || null
      const boundBranch = String(peekBinding(exec)?.memoryContext?.branchId || '').trim() || null
      const backfill = storedBranch === null && nextBranch !== null && boundBranch !== null && nextBranch === boundBranch
      if (sessionIdOf(exec) && (fixedBoundaryChanged || (storedBranch !== nextBranch && !backfill))) throw new Error('only the user can change a stored memory boundary')
      if (sessionIdOf(exec) && !contextVisible({ ...nextContext, knownBy: [] }, peekBinding(exec)?.memoryContext)) throw new Error('memory context is outside this conversation')
      target.context = nextContext
      if (branchId === undefined) {
        if (nextContext.branchId) target.branch_id = nextContext.branchId
        else delete target.branch_id
      }
      if (knownBy === undefined) {
        if (nextContext.knownBy?.length) target.known_by = nextContext.knownBy
        else delete target.known_by
      }
    }
    if (owner !== undefined) target.owner = owner
    if (visibility !== undefined) target.visibility = visibility
    if (confidence !== undefined) target.confidence = Math.max(0, Math.min(1, Number(confidence)))
    if (updateGuard.patch.sourceKind) {
      target.source_kind = updateGuard.patch.sourceKind
      if (source === undefined) target.source = updateGuard.patch.sourceKind
      target.fact_authority = factAuthorityOf(target.source_kind ?? target.source)
    }
    if (Object.hasOwn(updateGuard.patch, 'speakerId')) {
      if (updateGuard.patch.speakerId) target.speaker_id = updateGuard.patch.speakerId
      else delete target.speaker_id
    }
    if (updateGuard.patch.confidenceCap !== undefined) {
      target.confidence = Math.min(Number(target.confidence ?? 0.8), updateGuard.patch.confidenceCap)
    }
    if (updateGuard.patch.provenanceNote) {
      target.provenanceNote = [target.provenanceNote, updateGuard.patch.provenanceNote].filter(Boolean).join('; ')
    }
    if (updateGuard.patch.forcePendingReview) {
      target.status = 'pending_review'
      target.reviewReason = updateGuard.patch.reviewReason || 'rule-unauthorized'
      target.reviewRisk = Math.max(Number(target.reviewRisk) || 0, 0.8)
    }
    if (track !== undefined) target.track = track
    if (peak !== undefined) target.peak = peak === true
    if (moodValence !== undefined) target.moodValence = Math.max(-1, Math.min(1, Number(moodValence)))
    if (arousal !== undefined) target.arousal = Math.max(0, Math.min(1, Number(arousal)))
    // Three states, not two: omitted keeps the stored composition, an explicit null
    // clears it (and the source becomes "we no longer know"), an object replaces it.
    // Collapsing null into "keep" would make it impossible to repair a wrong reading.
    if (emotion !== undefined) {
      if (emotion === null) {
        target.emotion = null
        target.emotionSource = 'unknown'
        target.moodValence = Number(moodValence) || 0
      } else {
        target.emotion = normalizeEmotion(emotion)
        target.emotionSource = 'model'
        target.moodValence = derivedValence(target.emotion)
      }
    }
    if (dominance !== undefined) target.dominance = dominance === null ? 0 : Math.max(-1, Math.min(1, Number(dominance)))
    if (nextAttachments !== undefined) target.attachments = nextAttachments
    // 受管路由下这次更新把这一行重新提交进了当前向量空间（managed 时 commit 无条件发生）。
    // 戳要跟着刷新：它现在描述的是"这条在当前代际的空间里"，membership 的戳腿靠它计数。
    if (commitWarning) target.vectorPending = true
    else if (commitAttempted && committedDb) delete target.vectorPending
    if (committedDb) {
      const vector = activeEntryStamp(route)
      if (vector) target.vector = vector
    }
    // Vividness and accuracy are derived, not typed in: correcting the peak flag or
    // the arousal reading has to move `accuracy` too, otherwise the repair would only
    // change how the entry is stored and not how much it is trusted when recalled.
    if (peak !== undefined || arousal !== undefined || confidence !== undefined) {
      target.accuracy = accuracyOf({
        peak: target.peak === true,
        arousal: Number(target.arousal) || 0.35,
        confidence: Number(target.confidence),
      })
    }
    if (layer !== undefined) {
      if (!LAYERS.includes(layer)) throw new Error(`unknown layer: ${layer}; use ${LAYERS.join(', ')}`)
      // Permanence is not something an update can grant: it needs a reason and a
      // source, and it counts against the soft cap. That path stays in remember.
      if (layer === 'must_remember') throw new Error('must_remember needs a pin_reason; write it with memu_private_remember')
      if (layer === 'short_term') {
        const ttl = Number(getSettings().shortTermTtlHours || 0)
        if (!(ttl > 0)) throw new Error('short-term memory is disabled (shortTermTtlHours=0)')
        // Asking for short_term again is a re-arm, not a no-op: the tool description
        // already promised "re-arm the deadline", but the whole block used to be
        // skipped when the layer did not change, so the only way to extend a draft
        // was to promote it to long_term first — which also stamped promotedFrom and
        // claimed the entry had proven worth keeping.
        target.expiresAt = new Date(Date.now() + ttl * 3_600_000).toISOString()
        if (target.status === 'faded') {
          Object.assign(target, restoreFadedEntry(target))
          delete target.fadedAt
          delete target.fadeReason
        }
      } else if (layer !== target.layer) {
        // Promotion — the decision the idle pass exists to make: this entry outlived
        // the conversation that produced it, so it stops being disposable.
        delete target.expiresAt
        if (target.layer === 'short_term') {
          target.promotedFrom = 'short_term'
          target.promotedAt = stamp()
          target.strength = Math.max(Number(target.strength) || 0, 0.8)
        }
        if (target.status === 'faded') {
          Object.assign(target, restoreFadedEntry(target))
          delete target.fadedAt
          delete target.fadeReason
        }
      }
      if (layer !== target.layer) target.layer = layer
    }
    target.updatedAt = stamp()
  }))
  } catch (error) {
    if (committedDb) await compensatePrivateCommit(error, { libraryId: scope.libraryId, id: id_, route, db: committedDb, expectedEntry: entry })
    throw error
  }
  if (status === 'archived' && !wasArchived) bumpStats(scope.libraryId, 'archived')
  return { id: id_, entry: updated.entries[id_] }
}

/** Review activation and invalidation of the previous claim are one index commit. */
async function resolveMemoryReviewImpl({ libraryId = null, id, action, resolution = 'replace', reason = '', content, title, sessionId = null }) {
  if (!['accept', 'reject'].includes(action)) throw new Error('action must be accept or reject')
  if (libraryId && !getLibrary(libraryId)) throw new Error('library not found')
  const index = libraryId ? loadPrivateIndex(libraryId) : loadGlobalIndex()
  const entry = index.entries[id]
  if (!entry || entry.status !== 'pending_review') throw new Error('no such pending review')
  // pendingAbsorb（spec §4.11 review-all / 安全门触发的 pending absorb）：走专用复核
  // 分支——提案是"整簇合并稿"，accept/reject 的落库动作与普通复核完全不同。
  if (!libraryId && entry.pendingAbsorb) {
    return resolveAbsorbReviewImpl({ id, entry, index, action, resolution, reason, content, title, sessionId })
  }
  if (!['replace', 'coexist'].includes(resolution)) throw new Error('resolution must be replace or coexist')
  if (resolution === 'coexist' && String(reason).trim().length < 8) throw new Error('coexist needs a reason describing the distinct conditions (at least 8 characters)')
  const next = { ...entry }
  if (action === 'accept') {
    if (typeof content === 'string' && content.trim()) next.content = content
    if (typeof title === 'string' && title.trim()) next.title = title
    // 接受即写入（accept 会把这条提交进向量库并转为 active），所以它与 remember /
    // privateUpdate 过同一道重复门：≥ 0.90 拒绝接受（复核保持
    // 暂扣，不丢数据——换内容或先归档对方后可重试），[0.55, 0.90) 接受但打 duplicateOf。
    // 排除它自己和 conflictingWith：后者正是这次复核要替代/共存的对象，与它相似是
    // 复核的本来含义，不是重复。
    const text = `${next.title || ''} ${next.content || ''}`
    let duplicate = null
    let hiddenDuplicate = null
    for (const [otherId, other] of Object.entries(index.entries || {})) {
      if (otherId === id || otherId === entry.conflictingWith) continue
      if (!isMemoryEligible(other)) continue
      if (!sameFactContext(factContextOf(other), factContextOf(next))) continue
      const similarity = similarTexts(text, `${other.title || ''} ${other.content || ''}`)
      if (!visibleForDedupe(other, sessionId)) {
        if (similarity >= DUP_REJECT_DICE) hiddenDuplicate = { similarity }
        continue
      }
      if (similarity > (duplicate?.similarity ?? 0)) duplicate = { id: otherId, similarity }
    }
    if (hiddenDuplicate) {
      record({
        kind: 'write', scope: libraryId ? 'private' : 'global', libraryId: libraryId || null,
        message: '拒绝复核接受：接受稿与当前会话不可见的记忆几乎相同',
        detail: { id, deduped: true, hidden: true, similarityBand: '0.90+' },
        refs: [id],
      })
      const pendingId = await holdRejectedDraft({ libraryId, id, index, entry, draft: next, operation: 'review-accept', sessionId,
        scene: sceneTimeOf({ binding: sessionId ? getSessionBinding(sessionId) : null, context: next.context }) })
      throw draftRefusal('review accept refused: a nearly identical memory exists outside the visible scope; review the preserved draft', pendingId)
    }
    if (duplicate && duplicate.similarity >= DUP_REJECT_DICE) {
      const target = index.entries[duplicate.id]
      const diff = nearDuplicateDiff(`${target?.title || ''} ${target?.content || ''}`, text)
      record({
        kind: 'write', scope: libraryId ? 'private' : 'global', libraryId: libraryId || null,
        message: '拒绝复核接受：' + id + ' 与 ' + duplicate.id + ' 几乎相同',
        detail: { id, deduped: true, existingId: duplicate.id, similarity: duplicate.similarity },
        refs: [id, duplicate.id],
      })
      const pendingId = await holdRejectedDraft({ libraryId, id, index, entry, draft: next, operation: 'review-accept', duplicateId: duplicate.id, sessionId,
        scene: sceneTimeOf({ binding: sessionId ? getSessionBinding(sessionId) : null, context: next.context }) })
      throw draftRefusal(`review accept refused: the accepted text is nearly identical to ${duplicate.id} (dice ${duplicate.similarity.toFixed(2)}); differences: ${diff || '(none visible)'}; review the preserved draft`, pendingId)
    }
    if (duplicate && duplicate.similarity >= TOPIC_DICE) next.duplicateOf = duplicate.id
    const reviewRoute = engineRoute()
    if (reviewRoute !== 'lexical') {
      await commit({
        payload: { recall_files: [{ name: id, track: 'memory', description: clampText(next.title, 180), content: next.content }], resource: [], user: {} },
        route: reviewRoute,
        db: libraryId ? memoryDbPath(libraryId) : globalDbPath(),
      })
      // pending_review 从不提交，所以被接受的那一刻才第一次真正进向量库：补上戳，
      // 否则这条在向量计数里永远缺失。
      next.vector = activeEntryStamp(reviewRoute) || next.vector
    }
  }
  const mutate = fresh => {
    if (memoryEntryRevision(fresh.entries[id] ?? null) !== memoryEntryRevision(entry ?? null)
      || memoryEntryRevision(fresh.entries[entry.conflictingWith] ?? null) !== memoryEntryRevision(index.entries[entry.conflictingWith] ?? null)) {
      throw new Error('review changed; reload and retry')
    }
    if (action === 'accept') {
      const latestDuplicate = findNearDuplicate(fresh.entries, {
        id, title: next.title, content: next.content, context: next.context,
        sessionId, excludeId: entry.conflictingWith,
      })
      if (latestDuplicate.hidden || (latestDuplicate.duplicate && latestDuplicate.duplicate.similarity >= DUP_REJECT_DICE)) {
        throw new Error('review changed; reload and retry')
      }
    }
    const at = stamp()
    const validDay = at.slice(0, 10)
    next.status = action === 'accept' ? 'active' : 'archived'
    next.reviewedAt = at
    next.updatedAt = at
    next.reviewResolution = resolution
    if (reason) next.reviewNote = String(reason).trim().slice(0, 1000)
    if (action === 'accept') {
      const previous = fresh.entries[entry.conflictingWith]
      if (previous && resolution === 'replace') {
        previous.status = 'superseded'
        previous.supersededBy = id
        previous.valid_to = validDay
        previous.validTo = validDay
        next.supersedes = entry.conflictingWith
      }
      next.valid_from = validDay
      next.validFrom = validDay
      delete next.reviewReason
    }
    fresh.entries[id] = next
  }
  await retryStoreWrite(() => libraryId ? updatePrivateIndex(libraryId, mutate) : updateGlobalIndex(mutate))
  if (libraryId && action === 'reject') bumpStats(libraryId, 'archived')
  if (libraryId && action === 'reject') {
    const reviewRoute = engineRoute()
    if (reviewRoute !== 'lexical') {
      try { await forget({ route: reviewRoute, db: libraryId ? memoryDbPath(libraryId) : globalDbPath(), name: id }) }
      catch (error) { warn(`review reject vector cleanup deferred for ${id}: ${error?.message || error}`) }
    }
  }
  // accept+replace 会把旧条目标成 superseded、给新条目写 supersedes 字段：这是
  // 字段证据的变化，立即重算两端的确定性边，避免图上还挂着“已不成立”的旧关系。
  if (libraryId && action === 'accept' && resolution === 'replace' && entry.conflictingWith) {
    await refreshPrivateAutoLinks({ libraryId, sessionId, ids: [id, entry.conflictingWith] })
  }
  return { id, status: next.status, resolution }
}

/**
 * pendingAbsorb 复核分支（spec §3.3/§4.11/§6.7）。只作用于全局队列（私有索引里
 * 不存在 pendingAbsorb）。
 *
 * accept：resolution 必须 replace——合并稿不能与自己的来源"并存"，coexist 直接抛错；
 * 重复门排除 [id, conflictingWith, ...sourceIds]，否则合并稿会被自己的来源判重；
 * 快照校验 target/sources 仍 active 且 updatedAt === expectedUpdatedAt，否则抛
 * 'review changed; reload and retry'；向量库只提交提案 id 本身（绝不提交 sources，
 * §6.7 复核）；然后单事务落 §4.11 步骤 3c-6 并清 pendingAbsorb/reviewReason/
 * conflictingWith。索引写失败时 pending 保持、已提交向量行未激活（现有行为，
 * 本版不额外补偿）。
 *
 * reject：提案 archived；target/sources 原样。
 */
async function resolveAbsorbReviewImpl({ id, entry, index, action, resolution, reason, content, title, sessionId = null }) {
  const pa = entry.pendingAbsorb || {}
  const targetId = String(pa.targetId || '')
  const sourceIds = (Array.isArray(pa.sourceIds) ? pa.sourceIds : []).map(String)
  if (action === 'reject') {
    await retryStoreWrite(() => updateGlobalIndex((fresh) => {
      if (memoryEntryRevision(fresh.entries[id] ?? null) !== memoryEntryRevision(entry ?? null)) throw new Error('review changed; reload and retry')
      const at = stamp()
      const next = { ...entry, status: 'archived', reviewedAt: at, updatedAt: at, reviewResolution: resolution }
      if (reason) next.reviewNote = String(reason).trim().slice(0, 1000)
      fresh.entries[id] = next
    }))
    return { id, status: 'archived', resolution }
  }
  // —— accept ——
  if (resolution !== 'replace') {
    throw new Error('absorb review accept requires the replace resolution; a merged entry cannot coexist with its own sources')
  }
  const next = { ...entry }
  if (typeof content === 'string' && content.trim()) next.content = content
  if (typeof title === 'string' && title.trim()) next.title = title
  const exclude = new Set([id, entry.conflictingWith, targetId, ...sourceIds].filter(Boolean))
  const text = `${next.title || ''} ${next.content || ''}`
  let duplicate = null
  let hiddenDuplicate = null
  for (const [otherId, other] of Object.entries(index.entries || {})) {
    if (exclude.has(otherId)) continue
    if (!isMemoryEligible(other)) continue
    if (!sameFactContext(factContextOf(other), factContextOf(next))) continue
    const similarity = similarTexts(text, `${other.title || ''} ${other.content || ''}`)
    if (!visibleForDedupe(other, sessionId)) {
      if (similarity >= DUP_REJECT_DICE) hiddenDuplicate = { similarity }
      continue
    }
    if (similarity > (duplicate?.similarity ?? 0)) duplicate = { id: otherId, similarity }
  }
  if (hiddenDuplicate) {
    record({
      kind: 'write', scope: 'global', libraryId: null,
      message: '拒绝集合吸收接受：接受稿与当前会话不可见的记忆几乎相同',
      detail: { id, deduped: true, hidden: true, similarityBand: '0.90+' },
      refs: [id],
    })
    throw new Error('review accept refused: a nearly identical memory exists outside the visible scope; pass different content or change the review scope first')
  }
  if (duplicate && duplicate.similarity >= DUP_REJECT_DICE) {
    const target = index.entries[duplicate.id]
    const diff = nearDuplicateDiff(`${target?.title || ''} ${target?.content || ''}`, text)
    record({
      kind: 'write', scope: 'global', libraryId: null,
      message: '拒绝集合吸收接受：' + id + ' 与 ' + duplicate.id + ' 几乎相同',
      detail: { id, deduped: true, existingId: duplicate.id, similarity: duplicate.similarity },
      refs: [id, duplicate.id],
    })
    throw new Error(`review accept refused: the accepted text is nearly identical to ${duplicate.id} (dice ${duplicate.similarity.toFixed(2)}); differences: ${diff || '(none visible)'}; pass different content or archive ${duplicate.id} first`)
  }
  if (duplicate && duplicate.similarity >= TOPIC_DICE) next.duplicateOf = duplicate.id
  // 快照校验（§4.11 accept 3）：target/sources 仍 active 且 updatedAt 未被并发改写。
  const expected = pa.expectedUpdatedAt || {}
  for (const memberId of [targetId, ...sourceIds].filter(Boolean)) {
    const current = index.entries[memberId]
    if (!current || current.status !== 'active'
      || (expected[memberId] !== undefined && current.updatedAt !== expected[memberId])) {
      throw new Error('review changed; reload and retry')
    }
  }
  // 向量提交：只提交提案 id，绝不提交 sources（§6.7 复核）。
  const reviewRoute = engineRoute()
  if (reviewRoute !== 'lexical') {
    await commit({
      payload: { recall_files: [{ name: id, track: 'memory', description: clampText(next.title, 180), content: next.content }], resource: [], user: {} },
      route: reviewRoute,
      db: globalDbPath(),
    })
    next.vector = activeEntryStamp(reviewRoute) || next.vector
  }
  // 单事务：§4.11 步骤 3c-6。merged 入索引、target superseded、sources archived、
  // rewire links、写 absorbSnapshot，然后清 pendingAbsorb/reviewReason/conflictingWith。
  await retryStoreWrite(() => updateGlobalIndex((fresh) => {
    if (memoryEntryRevision(fresh.entries[id] ?? null) !== memoryEntryRevision(entry ?? null)) throw new Error('review changed; reload and retry')
    const at = stamp()
    next.status = 'active'
    next.updatedAt = at
    next.reviewedAt = at
    next.reviewResolution = resolution
    next.validFrom = at
    if (reason) next.reviewNote = String(reason).trim().slice(0, 1000)
    const outcome = applyAbsorbIndexTransaction(fresh, {
      mergedId: id, merged: next, targetId, sourceIds, expectedUpdatedAt: expected, now: at,
    })
    if (!outcome.landed) throw new Error('review changed; reload and retry')
    const stored = fresh.entries[id]
    delete stored.pendingAbsorb
    delete stored.reviewReason
    delete stored.conflictingWith
  }))
  return { id, status: 'active', resolution }
}

/**
 * Short-term entries expire instead of being deleted. Deleting would throw away the
 * only copy before the consolidation pass could decide what it was worth; flipping
 * the status keeps the text for the archive view while taking it out of retrieval,
 * the anchor, and the counts in one place.
 */
export function expireShortTerm({ now = Date.now() } = {}) {
  const expired = []
  const libraries = []
  const faded = []
  const fadedLibraries = []
  let skipped = 0
  const settings = getSettings()
  const softFade = softFadeEnabled(settings)
  for (const lib of listLibrariesAll()) {
    let index = null
    try { index = loadPrivateIndex(lib.id) } catch { skipped += 1; continue }
    let changed = false
    const pending = []
    const pendingFaded = []
    for (const [id, entry] of Object.entries(index.entries || {})) {
      if (!entry || entry.layer !== 'short_term') continue
      if (['archived', 'suppressed', 'expired', 'pending_review', 'superseded', 'faded'].includes(entry.status)) continue
      const at = Date.parse(entry.expiresAt || '') || 0
      // A short_term entry saved before the deadline existed has no expiry to
      // enforce; it is left alone rather than being expired on a guess.
      if (!at || at > now) continue
      if (softFade && shouldSoftFade(entry, { now, settings })) {
        Object.assign(entry, fadeEntry(entry, now))
        changed = true
        pendingFaded.push({ libraryId: lib.id, id })
        continue
      }
      entry.status = 'expired'
      entry.expiredAt = new Date(now).toISOString()
      entry.updatedAt = new Date(now).toISOString()
      changed = true
      pending.push({ libraryId: lib.id, id })
    }
    if (changed) {
      try {
        savePrivateIndex(lib.id, index)
        expired.push(...pending)
        if (pendingFaded.length) faded.push(...pendingFaded)
        libraries.push(lib.id)
        if (pendingFaded.length) fadedLibraries.push(lib.id)
      } catch {
        skipped += 1
      }
    }
  }
  return { expired, libraries, skipped, faded, fadedLibraries }
}

// A grace card is a separate, local-only hint. Do not widen the ordinary
// retrieval corpus (including exact reads) or use the later sweep timestamp
// as a new deadline. A date, a single character or a generic question alone
// is not evidence that this conversation is revisiting the same subject.
const GRACE_STOP_WORDS = new Set([
  '之前', '最近', '现在', '今天', '昨天', '明天', '记得', '什么', '怎么', '那个', '这个', '一下', '事情', '用户', '我们', '继续', '问题',
  'that', 'this', 'what', 'when', 'where', 'with', 'about', 'from', 'your', 'have', 'will', 'would', 'could', 'please', 'today', 'yesterday', 'tomorrow', 'remember',
])

export function recentExpiredShortTerm({ sessionId, binding: snapshot, query,
  now = Date.now(), settings = getSettings(), excludedRefs = [] } = {}) {
  const days = Number(settings.expiredShortTermRecallDays ?? 3)
  const at = Number(now)
  if (!sessionId || !Number.isFinite(at) || !Number.isFinite(days) || days <= 0) return null
  // Retrieval may have yielded while a conversation changed its library or
  // context. Never authorize an expired hint from an old binding snapshot.
  const binding = getSessionBinding(sessionId)
  if (!binding?.libraryId || !effectiveScope(binding).useLibrary || binding.consolidationFork
    || snapshot && (snapshot.useLibrary === false || snapshot.libraryId !== binding.libraryId
      || Number(snapshot.scopeGeneration || 0) !== Number(binding.scopeGeneration || 0))) return null
  const text = String(query || '').normalize('NFKC').trim().toLowerCase()
  const terms = new Set(tokenize(text).filter(term => !GRACE_STOP_WORDS.has(term)
    && (/^\p{Script=Han}{2}$/u.test(term) || /^[a-z][a-z0-9_.-]{3,}$/i.test(term))))
  if (!terms.size) return null
  const { libraryId } = binding
  const library = getLibrary(libraryId)
  if (!library || library.archived || !libraryAccessible(library, binding)) return null
  const index = readPrivateIndex(libraryId)
  const inDomain = privateDomainFilter({ binding, isolate: domainIsolationEnabled(settings) })
  const excluded = new Set(excludedRefs.filter(ref => ref?.scope === 'private' && ref.libraryId === libraryId).map(ref => ref.id))
  const cutoff = at - Math.min(30, days) * 86_400_000
  let best = null
  for (const [id, entry] of Object.entries(index.entries)) {
    if (entry?.layer !== 'short_term' || !['active', 'fragment', 'expired'].includes(entry.status)
      || !String(entry.title || '').trim() || entry.marginalized || entry.commitment || entry.openLoop || entry.conflicts_with || excluded.has(id)) continue
    const deadline = Date.parse(entry.expiresAt || '')
    if (!(deadline > cutoff && deadline <= at) || conflictBacklinksFor(index).has(id)) continue
    // Bypass only the two TTL gates on a transient view. Return the original
    // expired status and revision, never an active replacement for the draft.
    if (!isMemoryEligible({ ...entry, status: 'active', expiresAt: null }, { automatic: true, now: at })
      || !isDisclosureEligible(entry, { automatic: true }) || !inDomain(entry) || !visibleToSession(entry, sessionId, binding)) continue
    const title = new Set(tokenize(entry.title))
    const body = new Set(tokenize(entry.content))
    // Require a whole word or two matching bigrams. Single-character and
    // partial English word matches are too weak to reintroduce stale text.
    let hits = 0, score = 0
    for (const term of new Set([...title, ...body])) {
      if (!terms.has(term)) continue
      hits += term.length >= 4 || term === text ? 2 : 1
      score += title.has(term) ? 2 : 1
    }
    if (hits < 2 || best && (score < best.score || score === best.score && deadline <= best.deadline)) continue
    best = { id, entry, deadline, score }
  }
  if (!best) return null
  const { id, entry } = best
  return { id, entry: structuredClone(entry), ref: memoryRef({ scope: 'private', libraryId, id, entry }), expiresAt: entry.expiresAt }
}

// 过期草稿只退出检索，正文留着供归档视图升级；但这个"第二机会"不能没有期限，
// 否则索引无限膨胀、UI 永远清不完。超过保留期改标 archived（仍不删除），
// 归档与 expired 一样可被人工永久删除。
export const EXPIRED_DRAFT_RETENTION_DAYS = 30

export function archiveExpiredDrafts({ now = Date.now(), retentionDays = EXPIRED_DRAFT_RETENTION_DAYS } = {}) {
  const days = Number(retentionDays)
  if (!(days > 0)) return { archived: [], libraries: [], skipped: 0 }
  const cutoff = now - days * 86_400_000
  const archived = []
  const libraries = []
  let skipped = 0
  for (const lib of listLibrariesAll()) {
    if (lib.archived === true) continue
    let index = null
    try { index = loadPrivateIndex(lib.id) } catch { skipped += 1; continue }
    let changed = false
    const pending = []
    for (const [id, entry] of Object.entries(index.entries || {})) {
      if (!entry || entry.layer !== 'short_term' || entry.status !== 'expired') continue
      // Keep the same id until the obligation is closed. The expired body stays out of recall.
      if (commitmentOf(entry)?.status === 'open') continue
      // 没有过期时刻就不猜：宁可留在归档视图里等人处理，也不按写入时间装作知道。
      const at = Date.parse(entry.expiredAt || entry.expiresAt || '') || 0
      if (!at || at > cutoff) continue
      entry.status = 'archived'
      entry.archivedAt = new Date(now).toISOString()
      entry.updatedAt = new Date(now).toISOString()
      changed = true
      pending.push({ libraryId: lib.id, id })
    }
    if (changed) {
      try {
        savePrivateIndex(lib.id, index)
        archived.push(...pending)
        libraries.push(lib.id)
      } catch {
        skipped += 1
      }
    }
  }
  return { archived, libraries, skipped }
}

// Short-term text and an explicit obligation have independent lifetimes. Only
// the action survives in reminder candidates. Keep the original identity and
// visibility constraints so closure, context changes and rollback work in place.
export function commitmentReminderEntry(entry, now = Date.now()) {
  if (!isExpiredShortTermOpenCommitment(entry, { now })) return entry
  const commitment = commitmentOf(entry)
  const { domain, appliesTo, context, visibility, disclosure, marginalized, valid_from, valid_to,
    validFrom, validTo, createdAt, updatedAt, owner, speaker_id, source, source_kind } = entry
  return { domain, appliesTo, context, visibility, disclosure, marginalized, valid_from, valid_to,
    validFrom, validTo, createdAt, updatedAt, owner, speaker_id, source, source_kind,
    commitment, status: 'active', openLoop: true, title: commitment.action, content: '' }
}

/**
 * 逾期未结案的承诺：open 且过了 due_at 至少 `minOverdueDays` 天。
 *
 * 只读、不裁决。整理任务书用它把欠账列给 worker；周期扫描用它提醒"该结案了"。
 * 状态只能由证据推动（done / cancelled / expired），这里永远不改 status——
 * 承诺有没有兑现是事实问题，不是清理策略能替人回答的。
 */
export function overdueOpenCommitments({ libraryId, now = Date.now(), minOverdueDays = OVERDUE_REVIEW_DAYS, limit = 20, maintenance = false, allCandidates = false, excludeIds = [], sessionId = null, binding = getSessionBinding(sessionId), isolate = domainIsolationEnabled(), timeZone } = {}) {
  if (!libraryId) return []
  let index = null
  try { index = readPrivateIndex(libraryId) } catch { return [] }
  const minDays = Math.max(0, Number(minOverdueDays) || 0)
  const excluded = new Set(excludeIds || [])
  const inDomain = privateDomainFilter({ binding, libraryId, isolate })
  const rows = []
  for (const [id, stored] of Object.entries(index.entries || {})) {
    const entry = commitmentReminderEntry(stored, now)
    if (!entry || entry.marginalized || excluded.has(id)) continue
    if (!entry.commitment || typeof entry.commitment !== 'object') continue
    const commitment = commitmentOf(entry)
    if (!commitment || commitment.status !== 'open') continue
    const eligible = maintenance ? isMaintenanceEligible : isMemoryEligible
    if (!eligible(entry, { automatic: true, now, timeZone }) || !isDisclosureEligible(entry, { automatic: true })) continue
    if (!inDomain(entry) || !visibleToSession(entry, sessionId, binding)) continue
    const due = commitmentDueState(commitment, { now, timeZone })
    if (!due.overdue || due.daysUntil === null) continue
    const daysOverdue = due.daysOverdue ?? Math.max(0, -due.daysUntil)
    if (daysOverdue < minDays) continue
    rows.push({ id, entry, commitment, dueAt: due.dueAt, daysOverdue })
  }
  rows.sort((a, b) => b.daysOverdue - a.daysOverdue
    || String(a.dueAt || '').localeCompare(String(b.dueAt || ''))
    || String(a.entry.updatedAt || a.entry.createdAt || '').localeCompare(String(b.entry.updatedAt || b.entry.createdAt || ''))
    || a.id.localeCompare(b.id))
  return structuredClone(allCandidates ? rows : rows.slice(0, Math.max(0, Number(limit) || 0)))
}

// Feedback is a bound-library metadata write, never a cross-library or global one.
export function privateFeedback({ exec, id, exactId = false, verdict, reason, expectedRevision }) {
  const binding = peekBinding(exec)
  if (!binding?.libraryId) throw new Error('no bound session')
  assertScopeEnabled(binding)
  const libraryId = binding.libraryId
  const generation = scopeGenerationOf(binding)
  const snapshot = loadPrivateIndex(libraryId)
  const resolvedId = resolveEntryId(snapshot, id, exactId)
  const entry = snapshot.entries[resolvedId]
  assertEntryAccess(entry, exec)
  assertMemoryEntryRevision(entry, expectedRevision)
  const revision = memoryEntryRevision(entry)
  const at = stamp()
  const next = structuredClone(entry)
  applyMemoryFeedback(next, verdict, redactSecrets(reason), at)
  const updated = updatePrivateIndex(libraryId, fresh => {
    assertExpectedMemoryScope(exec, libraryId, generation)
    const current = fresh.entries[resolvedId]
    assertEntryAccess(current, exec)
    assertMemoryEntryRevision(current, revision)
    // Preserve any concurrent observational counters excluded from the content CAS.
    applyMemoryFeedback(current, verdict, redactSecrets(reason), at)
  })
  record({ kind: 'write', scope: 'private', sessionId: sessionIdOf(exec), libraryId,
    message: '记忆反馈已记录', refs: [resolvedId], detail: { id: resolvedId, verdict } })
  return { id: resolvedId, entry: updated.entries[resolvedId] }
}

function privateArchiveImpl({ exec, libraryId, id, exactId = false, expectedRevision, expectedScopeGeneration }, { reviewGate = false } = {}) {
  const scope = resolveLibrary({ exec, libraryId })
  if (scope.binding) assertScopeEnabled(scope.binding)
  const index = readPrivateIndex(scope.libraryId)
  const id_ = resolveEntryId(index, id, exactId)
  let changed = false
  const entry = updatePrivateEntry(scope.libraryId, id_, current => {
    assertEntryAccess(current, exec)
    assertMemoryEntryRevision(current, expectedRevision)
    assertExpectedMemoryScope(exec, scope.libraryId, expectedScopeGeneration)
    if (reviewGate && ['pending_review', 'superseded'].includes(current.status)) throw new Error('held or superseded memories require review')
    if (current.status === 'archived') return false
    current.status = 'archived'
    current.updatedAt = stamp()
    changed = true
  })
  if (changed) bumpStats(scope.libraryId, 'archived')
  return { id: id_, entry }
}

export function privateArchive(args) {
  return privateArchiveImpl(args)
}

// Archive several rows in one index transaction. The conversation tool uses this
// for an explicitly authorised cleanup pass so one slow model turn does not spend
// a tool call and a file lock on every id. Each row is checked independently: a
// bad, hidden or concurrently changed row is reported without blocking its peers.
export async function privateArchiveMany({ exec, libraryId, ids, exactIds, expectedScopeGeneration } = {}) {
  const refs = Array.isArray(ids) ? ids : []
  if (refs.length < 1 || refs.length > 64) throw new Error('ids must contain 1-64 memory ids')
  const scope = resolveLibrary({ exec, libraryId })
  if (scope.binding) assertScopeEnabled(scope.binding)
  assertExpectedMemoryScope(exec, scope.libraryId, expectedScopeGeneration)
  const index = readPrivateIndex(scope.libraryId)
  const failed = []
  const alreadyArchived = []
  const seen = new Set()
  const candidates = []

  for (const raw of refs) {
    const ref = String(raw ?? '').trim()
    if (!ref) {
      failed.push({ id: ref, error: 'id is required' })
      continue
    }
    let id
    try { id = resolveEntryId(index, ref, exactIds?.has(ref)) } catch (error) {
      failed.push({ id: redactSecrets(ref), error: redactSecrets(String(error?.message || error)) })
      continue
    }
    if (seen.has(id)) continue
    seen.add(id)
    const entry = index.entries[id]
    try { assertEntryAccess(entry, exec) } catch (error) {
      failed.push({ id: redactSecrets(id), error: redactSecrets(String(error?.message || error)) })
      continue
    }
    if (['pending_review', 'superseded'].includes(entry.status)) {
      failed.push({ id: redactSecrets(id), error: 'held or superseded memories require review' })
      continue
    }
    if (entry.status === 'archived') {
      alreadyArchived.push(id)
      continue
    }
    candidates.push({ id, snapshot: memoryEntryRevision(entry) })
  }

  let outcome = { archived: [], alreadyArchived, failed }
  if (candidates.length > 0) {
    await retryStoreWrite(() => {
      const archived = []
      const nextAlreadyArchived = [...alreadyArchived]
      const nextFailed = [...failed]
      updatePrivateIndex(scope.libraryId, (fresh) => {
        for (const candidate of candidates) {
          const current = fresh.entries[candidate.id]
          if (!current) {
            nextFailed.push({ id: redactSecrets(candidate.id), error: 'unknown memory' })
            continue
          }
          try {
            assertEntryAccess(current, exec)
            assertExpectedMemoryScope(exec, scope.libraryId, expectedScopeGeneration)
          } catch (error) {
            nextFailed.push({ id: redactSecrets(candidate.id), error: redactSecrets(String(error?.message || error)) })
            continue
          }
          if (['pending_review', 'superseded'].includes(current.status)) {
            nextFailed.push({ id: redactSecrets(candidate.id), error: 'held or superseded memories require review' })
            continue
          }
          if (current.status === 'archived') {
            nextAlreadyArchived.push(candidate.id)
            continue
          }
          if (memoryEntryRevision(current) !== candidate.snapshot) {
            nextFailed.push({ id: redactSecrets(candidate.id), error: 'memory changed; reload and retry' })
            continue
          }
          current.status = 'archived'
          current.updatedAt = stamp()
          archived.push(candidate.id)
        }
      })
      outcome = { archived, alreadyArchived: nextAlreadyArchived, failed: nextFailed }
    })
  }
  if (outcome.archived.length > 0) bumpStats(scope.libraryId, 'archived', outcome.archived.length)
  record({
    kind: 'write', scope: 'private', sessionId: sessionIdOf(exec) || null, libraryId: scope.libraryId,
    message: `批量归档 ${outcome.archived.length}/${new Set(refs.map((ref) => String(ref || '').trim()).filter(Boolean)).size} 条`,
    detail: { archived: outcome.archived, alreadyArchived: outcome.alreadyArchived, failed: outcome.failed },
    refs: outcome.archived.slice(0, 50),
  })
  return { ...outcome, ids: outcome.archived }
}

/**
 * Permanent deletion, and the only path in this plugin that actually loses text.
 * Everything else (archive, suppress, expire) keeps the body and only changes what
 * the entry is allowed to do, because a memory you cannot re-read is a memory you
 * cannot correct. Deleting is therefore gated: only an entry that is already out of
 * retrieval (archived / suppressed / expired) can go, so a live memory cannot be
 * destroyed by one click on the wrong row.
 *
 * Order matters. The engine row is removed first: if the engine refuses, the index
 * keeps the entry and the user sees an error instead of a half-deleted memory. If
 * the index save fails after the engine row is gone, the worst case is a body that
 * is still in the index and no longer in the engine — visible in the browser, still
 * deletable, never recalled from a ghost row.
 */
export function pruneDeletedStores({ now = Date.now() } = {}) {
  return memoryDeleteService.pruneDeletedStores({ now })
}

export function previewDelete({ exec, libraryId, id }) {
  return memoryDeleteService.previewDelete({ exec, libraryId, id })
}

export async function restoreDeleted({ exec, libraryId, id }) {
  return memoryDeleteService.restoreDeleted({ exec, libraryId, id })
}

/**
 * Taking a memory out of permanent memory is the model's own call. A person does
 * not stamp their own grief before letting something go, so the human gate that
 * used to live in the sidebar is gone; what replaces it is visibility after the
 * fact (`marginalReason` is shown in the sidebar) plus three guardrails: a real
 * reason, a per-conversation quota, and a cooldown.
 */
export function privateUnpin({ exec, id, exactId = false, reason }) {
  return memoryDeleteService.privateUnpin({ exec, id, exactId, reason })
}

export async function privateRemember(args) {
  const libraryId = resolveLibrary(args).libraryId
  const run = () => privateRememberImpl({ ...args, libraryId })
  const result = args.batchToken ? await run() : await withManagedPrivateWrite(libraryId, run)
  const deduped = result?.deduped === true
  const logEvent = () => record({
    kind: 'write',
    scope: 'private',
    sessionId: sessionIdOf(args.exec) || null,
    libraryId,
    message: deduped
      ? '拒绝重复写入：与 ' + (result.existingId || '?') + ' 几乎相同'
      : '写入 ' + (result?.id || '?') + '：' + clampText(args.title || args.content, 60) + (result?.conflict ? '（待复核）' : ''),
    detail: deduped
      ? { deduped: true, existingId: result.existingId || null, similarity: result.similarity ?? null }
      : { id: result?.id || null, title: args.title || null, layer: args.layer || null, conflict: result?.conflict || null },
    refs: deduped ? [result.existingId] : (result?.id ? [result.id] : []),
  })
  if (!deferIndexBatchEffect(args.batchToken, logEvent)) logEvent()
  return result
}

async function holdRejectedDraft({ libraryId = null, id, index, entry, draft, operation, duplicateId = null, reviewReason = 'near_duplicate', exec = null, sessionId = null, scene = new Date(), expectedScopeGeneration, batchToken = null }) {
  const pendingId = newMemoryId('mem')
  const at = stamp()
  const proposal = { ...structuredClone(draft),
    title: redactSecrets(draft.title || ''), content: redactSecrets(draft.content || ''),
    status: 'pending_review', reviewReason, draftOf: id, draftOperation: operation,
    createdAt: at, updatedAt: at, injected: null, accessCount: 0,
  }
  // This is a new, index-only proposal. It must not inherit vector ownership,
  // supersession effects, feedback, or dates unsupported by its replacement text.
  for (const key of ['vector', 'links', 'supersedes', 'supersededBy', 'conflictingWith', 'duplicateOf', 'feedback', 'recallPenalty', 'absolute_date', 'date_precision', 'date_source', 'salientDate', 'reviewedAt', 'reviewResolution', 'reviewNote']) delete proposal[key]
  Object.assign(proposal, temporalFieldsOf({ title: proposal.title, content: proposal.content, scene }))
  proposal.description = proposal.content.slice(0, 180)
  if (duplicateId) {
    proposal.conflictingWith = duplicateId
    if (reviewReason === 'near_duplicate') proposal.duplicateOf = duplicateId
  }
  let heldId = pendingId
  const mutate = fresh => {
    if (exec) assertExpectedMemoryScope(exec, libraryId, expectedScopeGeneration)
    if (operation === 'review-accept') {
      if (memoryEntryRevision(fresh.entries[id] ?? null) !== memoryEntryRevision(entry ?? null)
        || memoryEntryRevision(fresh.entries[entry.conflictingWith] ?? null) !== memoryEntryRevision(index.entries[entry.conflictingWith] ?? null)) throw new Error('review changed; reload and retry')
    } else if (fresh.entries[id] && memoryEntryRevision(fresh.entries[id]) !== memoryEntryRevision(entry)) {
      throw new Error('draft base memory changed concurrently')
    }
    const previous = Object.entries(fresh.entries).find(([, value]) => value.status === 'pending_review'
      && value.draftOf === id && value.draftOperation === operation
      && value.title === proposal.title && value.content === proposal.content)
    if (previous) { heldId = previous[0]; return }
    if (fresh.entries[pendingId]) throw new Error('draft id collision; retry')
    fresh.entries[pendingId] = proposal
  }
  await retryStoreWrite(() => libraryId ? updatePrivateIndex(libraryId, mutate, { batchToken }) : updateGlobalIndex(mutate))
  record({ kind: 'write', scope: libraryId ? 'private' : 'global', libraryId, sessionId: sessionId || sessionIdOf(exec),
    message: '拒写稿已保留为待复核条目', refs: [heldId, id], detail: { pendingId: heldId, draftOf: id, operation } })
  return heldId
}

function draftRefusal(message, pendingId) {
  const error = new Error(`${message}; draft preserved as ${pendingId} (pending_review)`)
  error.code = 'MEMORY_DRAFT_HELD'
  error.pendingId = pendingId
  return error
}

export async function privateUpdate(args) {
  const libraryId = resolveLibrary(args).libraryId
  // The wall uses update(status) for archive. Deactivation needs no embedding
  // commit, but must retain update's review/revision/scope gates and write queue.
  const archiveOnly = args.status === 'archived' && Object.entries(args).every(([key, value]) => value === undefined
    || ['exec', 'libraryId', 'id', 'status', 'exactId', 'expectedRevision', 'expectedScopeGeneration'].includes(key))
  const result = await withManagedPrivateWrite(libraryId, () => archiveOnly
    ? privateArchiveImpl({ ...args, libraryId }, { reviewGate: true })
    : privateUpdateImpl({ ...args, libraryId }))
  record({
    kind: 'write',
    scope: 'private',
    sessionId: sessionIdOf(args.exec) || null,
    libraryId,
    message: '更新 ' + (result?.id || args.id || '?') + (args.content ? '：' + clampText(args.content, 60) : ''),
    detail: { id: result?.id || args.id || null, fields: Object.keys(args).filter(key => key !== 'exec' && key !== 'id') },
    refs: result?.id || args.id ? [result?.id || args.id] : [],
  })
  return result
}

export async function privateDelete(args) {
  return memoryDeleteService.privateDelete(args)
}

export async function importMemories(args) {
  const result = await withManagedPrivateWrite(args.libraryId, () => importMemoriesImpl(args))
  record({
    kind: 'write',
    scope: 'private',
    libraryId: args.libraryId || null,
    message: '导入 ' + (result?.imported ?? 0) + ' 条' + (result?.engineWarning ? '（引擎警告：' + clampText(result.engineWarning, 80) + '）' : ''),
    detail: { imported: result?.imported ?? 0, counts: result?.counts || null, engineWarning: result?.engineWarning || null },
    refs: Array.isArray(result?.ids) ? result.ids.slice(0, 20) : [],
  })
  return result
}

// ------------------------------------------------------------- import batches
//
// One import can create memories, graph entities and lexicon terms. "Undo the package"
// has to undo all three, and the index tag alone cannot do it: entities and terms live
// in other stores and carry no memory id. This ledger is the batch's manifest of what
// it created — written once per import, and the only reason a revert can promise
// "exactly this package" instead of "whatever happens to be tagged".
//
// `pendingForget` is the other half. The engine (MemU) is a separate store with no
// transactions of its own, so a forget that fails there leaves a row the index no
// longer knows about. It is recorded here rather than only warned about: a warn in a
// log nobody reads is not a cleanup strategy, and the next revert (or the startup
// sweep) retries it.
// The ledger file lives in `application/memory-service.js` with the batch
// compensation helpers that also record orphan vectors into it.

/** Remember what one import batch created, so it can be undone precisely. */
export function recordImportBatch({ libraryId, batchId, memories = [], entities = [], lexicon = [] }) {
  const id = String(batchId || '').trim()
  if (!libraryId || !id) return false
  const ledger = readImportLedger(libraryId)
  ledger.batches[id] = {
    at: stamp(),
    memories: memories.map(String).slice(0, 20000),
    entities: entities.map(String).slice(0, 4000),
    lexicon: lexicon.map(String).slice(0, 10000),
  }
  return writeImportLedger(libraryId, ledger)
}

/**
 * Reverts one import batch.
 *
 * Memories are found by their `importedBundle` tag, which a later user edit does not
 * strip, so the whole installed package rolls back without touching pre-existing
 * memories. Entities and lexicon terms come from the ledger. Attachment blobs are
 * content-addressed and shared, so they are left to the normal orphan/GC path rather
 * than deleted here — a revert that removed a blob another memory still points at
 * would be data loss disguised as cleanup. No text is injected anywhere.
 */
export async function revertImportBatch({ libraryId, batchId }) {
  if (!libraryId || !getLibrary(libraryId)) throw new Error('library not found')
  const id = String(batchId || '').trim()
  if (!id) throw new Error('revertBatchId is required')
  return withManagedPrivateWrite(libraryId, async () => {
    const ledger = readImportLedger(libraryId)
    const batch = ledger.batches[id] || null
    const index = loadPrivateIndex(libraryId)
    const ids = Object.entries(index.entries || {})
      .filter(([, entry]) => entry?.importedBundle === id)
      .map(([memoryId]) => memoryId)
    // A previous revert may have left engine rows behind. Retrying them here keeps the
    // leak bounded by "one failed attempt between sweeps" instead of "forever".
    const deferredBefore = Array.isArray(batch?.pendingForget) ? batch.pendingForget : []
    const pendingForget = []
    {
      // forget 直接清理本地/后端 sqlite 行；切回 lexical 路由后同样要清理历史向量行。
      const db = memoryDbPath(libraryId)
      for (const memoryId of [...new Set([...ids, ...deferredBefore])]) {
        try { await forget({ db, name: memoryId }) } catch (error) {
          pendingForget.push(memoryId)
          warn(`revert import: backend forget deferred for ${memoryId}: ${error?.message || error}`)
        }
      }
    }
    if (ids.length) {
      await retryStoreWrite(() => updatePrivateIndex(libraryId, (fresh) => {
        const removedIds = []
        for (const memoryId of ids) {
          if (fresh.entries[memoryId]?.importedBundle === id) { delete fresh.entries[memoryId]; removedIds.push(memoryId) }
        }
        sweepMemoryReferences(fresh.entries, removedIds)
      }))
    }
    const entityIds = Array.isArray(batch?.entities) ? batch.entities : []
    const graph = entityIds.length ? revertGraphData({ libraryId, entityIds }) : { removed: [], failed: [] }
    // Keep the record only while it still has work left in it; anything fully undone is
    // dropped so the ledger cannot grow one entry per import forever.
    const leftover = { ...(batch || { at: stamp(), memories: [], lexicon: [] }), pendingForget, entities: graph.failed.map((item) => item.entityId) }
    if (!pendingForget.length && !leftover.entities.length) delete ledger.batches[id]
    else ledger.batches[id] = leftover
    writeImportLedger(libraryId, ledger)
    record({
      kind: 'write', scope: 'private', libraryId,
      message: `回滚导入批次 ${id}：移除 ${ids.length} 条记忆、${graph.removed.length} 个实体`,
      detail: { batchId: id, removed: ids.length, entities: graph.removed.length, pendingForget: pendingForget.length },
      refs: ids.slice(0, 20),
    })
    return {
      libraryId,
      batchId: id,
      removed: ids.length,
      ids,
      entities: graph.removed,
      entityFailures: graph.failed,
      // The caller owns the lexicon module (it is loaded lazily there), so the ids go
      // back in the response instead of memory.js reaching across for them.
      lexiconTermIds: Array.isArray(batch?.lexicon) ? batch.lexicon : [],
      pendingForget,
    }
  })
}

export async function resolveMemoryReview(args) {
  const action = () => resolveMemoryReviewImpl(args)
  const result = args.libraryId ? await withManagedPrivateWrite(args.libraryId, action) : await withManagedGlobalWrite(action)
  record({
    kind: 'write',
    scope: args.libraryId ? 'private' : 'global',
    libraryId: args.libraryId || null,
    message: '复核 ' + (args.id || '?') + ' → ' + (args.action || '?'),
    detail: { id: args.id || null, action: args.action || null, status: result?.status || null },
    refs: args.id ? [args.id] : [],
  })
  return result
}

export function appliesToDomain(entry, binding) {
  const domain = domainOf(binding)
  if (!entry) return domain === 'general'
  const entryDomain = entry.domain || 'unknown'
  if (entryDomain === 'universal' || entryDomain === 'personal') return true
  if (entryDomain === domain) return true
  if (entryDomain.startsWith('project:')) {
    const project = entryDomain.slice('project:'.length)
    const cwd = binding?.scopeKey || ''
    return project && cwd.toLowerCase().includes(project.toLowerCase())
  }
  const applies = Array.isArray(entry.appliesTo) ? entry.appliesTo : []
  if (applies.includes('all') || applies.includes(domain)) return true
  return false
}

export async function globalRecall(args) {
  return getRecallService().globalRecall(args)
}

export async function globalList(args) {
  return memoryReadService.globalList(args)
}

// One load, one write. Recalls used to bump counters entry by entry, which rewrote the
// index once per hit; more importantly, nothing ever called the single-id version, so
// `accessCount` never moved and the +50% strength bonus in decayStrength was dead
// weight. This is what makes that bonus real.
export function touchAccessMany({ libraryId, ids = [], scope = 'private' }) {
  if ((scope !== 'global' && !libraryId) || !ids?.length) return 0
  const index = scope === 'global' ? loadGlobalIndex() : loadPrivateIndex(libraryId)
  const at = stamp()
  const updates = {}
  for (const id of new Set(ids)) {
    const entry = index.entries?.[id]
    if (!entry) continue
    entry.accessCount = Math.max(0, Number(entry.accessCount) || 0) + 1
    entry.lastAccessAt = at
    updates[id] = { accessCount: entry.accessCount, lastAccessAt: at }
  }
  // accessCount / lastAccessAt are observation fields: persisting them must not
  // bump the recall revision, otherwise every explicit recall invalidates the
  // recall cache and the lexical corpus on the very next identical query. They are
  // staged in the debounced observation overlay instead of rewriting the whole index.
  if (Object.keys(updates).length) stageIndexObservation({ scope, libraryId: scope === 'global' ? null : libraryId, updates })
  return Object.keys(updates).length
}

export function touchAccess({ exec, id, scope = 'private' }) {
  const binding = bindingFor(exec)
  if (!binding || !id) return null
  if (scope === 'global') {
    const index = loadGlobalIndex()
    const entry = index.entries[id]
    if (!entry) return null
    entry.updatedAt = entry.updatedAt || stamp()
    saveGlobalIndex(index)
    return entry
  }
  const index = loadPrivateIndex(binding.libraryId)
  const entry = index.entries[id]
  if (!entry) return null
  entry.accessCount = (entry.accessCount || 0) + 1
  entry.lastAccessAt = stamp()
  savePrivateIndex(binding.libraryId, index)
  return entry
}

/**
 * How long ago something happened, in the words a person would use.
 *
 * Two formatters were drifting apart: the injector printed layer/confidence while the
 * tools printed dates, so the same memory read differently in the prompt and in a tool
 * result. One function keeps them honest — and relative time is what actually tells the
 * model whether "已经改过了" is this morning or last spring.
 * @param iso - ISO timestamp (or anything Date.parse understands).
 * @param now - reference instant, injectable for tests.
 * @returns a short human phrase, or '' when the stamp is unusable.
 */
export function relativeTime(iso, now = Date.now()) {
  const at = Date.parse(String(iso || ''))
  if (!Number.isFinite(at)) return ''
  const ms = Math.max(0, now - at)
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return minutes + ' 分钟前'
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return hours + ' 小时前'
  const days = Math.floor(hours / 24)
  if (days < 30) return days + ' 天前'
  const months = Math.floor(days / 30)
  if (months < 12) return months + ' 个月前'
  return Math.floor(days / 365) + ' 年前'
}

const memoryTimeFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: DEFAULT_TIME_ZONE,
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
})

/** Shared update time for injection and tools; never invent hours for date-only records. */
export function formatMemoryTime(entry, now = Date.now()) {
  const iso = [entry?.updatedAt, entry?.createdAt]
    .find(value => value && Number.isFinite(Date.parse(String(value))))
  if (!iso) return ''
  const value = String(iso)
  let absolute = value
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const parts = Object.fromEntries(memoryTimeFormatter.formatToParts(new Date(value))
      .map(part => [part.type, part.value]))
    absolute = `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`
  }
  return `updated=${absolute} · ${relativeTime(iso, now)}`
}

/** Days since a stamp, or null when unknown. Used for the "this thread is old" nudge. */
export function daysSince(iso, now = Date.now()) {
  const at = Date.parse(String(iso || ''))
  if (!Number.isFinite(at)) return null
  return Math.max(0, Math.floor((now - at) / 86_400_000))
}

/**
 * Record that these memories were injected, which is what makes habituation possible.
 *
 * Kept separate from touchAccessMany on purpose: being retrieved (a tool call, a
 * search) is attention the user asked for and should raise strength, while being
 * *pushed* into the prompt is attention the plugin decided on and should wear off.
 * One batched index write, same as the access touch.
 */
export function noteInjected({ libraryId, ids = [], at = stamp() }) {
  if (!libraryId || !ids.length) return 0
  const index = loadPrivateIndex(libraryId)
  const updates = {}
  for (const id of ids) {
    const entry = index.entries?.[id]
    if (!entry) continue
    entry.injectCount = (Number(entry.injectCount) || 0) + 1
    entry.lastInjectAt = at
    updates[id] = { injectCount: entry.injectCount, lastInjectAt: at }
  }
  // Quiet observation: being injected does not change what the next recall would find,
  // and the injector runs right after every successful recall. Stage it in the
  // debounced overlay instead of cloning + rewriting the whole index every turn.
  const touched = Object.keys(updates).length
  if (touched > 0) stageIndexObservation({ scope: 'private', libraryId, updates })
  if (touched > 0) bumpStats(libraryId, 'injected', touched)
  return touched
}

/** Same, for the global layer (which lives in its own index file). */
export function noteGlobalInjected({ ids = [], at = stamp() }) {
  if (!ids.length) return 0
  const index = loadGlobalIndex()
  const updates = {}
  for (const id of ids) {
    const entry = index.entries?.[id]
    if (!entry) continue
    entry.injectCount = (Number(entry.injectCount) || 0) + 1
    entry.lastInjectAt = at
    updates[id] = { injectCount: entry.injectCount, lastInjectAt: at }
  }
  const touched = Object.keys(updates).length
  if (touched > 0) stageIndexObservation({ scope: 'global', updates })
  return touched
}

// 全局生命周期是用户管理面动作（与 resolveReview 的全局元数据动作同鉴权口径），
// 不是 curator 的内容写入：只改 status。召回/锚点/注入都过 isMemoryEligible，
// archived 立即自动排除，向量行无需改动（与 privateArchive 同口径）。
export async function globalSetStatus({ id, status }) {
  const target = String(id || '').trim()
  if (!target) throw new Error('memory id is required')
  if (!['active', 'archived'].includes(status)) throw new Error('global lifecycle only supports active and archived')
  let result = null
  let changed = false
  await retryStoreWrite(() => updateGlobalIndex((index) => {
    const entry = index.entries[target]
    if (!entry) throw new Error(`unknown global memory: ${target}`)
    if (status === 'archived') {
      if (entry.status === 'pending_review') throw new Error('a pending global memory must be resolved in the review queue first')
      if (entry.status === 'archived') { result = { id: target, entry }; return }
    } else if (entry.status !== 'archived') {
      throw new Error('only archived global memories can be restored')
    }
    entry.status = status
    entry.updatedAt = stamp()
    changed = true
    result = { id: target, entry }
  }))
  if (changed) {
    record({
      kind: 'write', scope: 'global', libraryId: null,
      message: status === 'archived' ? '全局记忆归档（管理面）' : '全局记忆恢复（管理面）',
      detail: { id: target, status }, refs: [target],
    })
  }
  return result
}

/**
 * 全局永久删除，与 privateDeleteImpl 同序：先删引擎/向量行（引擎拒绝则索引不动），
 * 再在单事务里删行并级联清掉他条指向它的 links 与指针字段。合并稿与活跃合并的
 * 来源拒删——absorbSnapshot 是撤销合并的唯一依据，删掉成员会让撤销悬空。
 * 安全网是 RPC 层的两段确认 + backupDatabases，与私有单条删除一致。
 */
export async function globalDelete({ id }) {
  return memoryDeleteService.globalDelete({ id })
}

// Local calendar day (not UTC): "today" for a reminder is the user's today, the same
// unit `salientDaysAhead` measures in.
function pad2(n) {
  return String(n).padStart(2, '0')
}

function localDateKey(date, timeZone) {
  if (timeZone) {
    try {
      new Intl.DateTimeFormat('en', { timeZone }).format(date)
      return localDateKeyInZone(date, timeZone)
    } catch {}
  }
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

// The overdue leg: dated promises that already slipped their day. Kept out of the
// regular filter because it answers a different question (see dueOpenLoops).
function overdueDatedOpenLoops(rows, { now, remindDays = 0, remindedAt = {}, excludeIds = new Set(), timeZone }) {
  const nowMs = new Date(now).getTime()
  const today = new Date(nowMs)
  const todayKey = localDateKey(today, timeZone)
  const remindMs = Math.max(0, Number(remindDays) || 0) * 86_400_000
  const reminded = remindedAt && typeof remindedAt === 'object' ? remindedAt : {}
  return rows
    .filter(([id, entry]) => {
      if (!entry || excludeIds.has(id)) return false
      if (!isOpenThread(entry) || entry.marginalized) return false
      const commitment = commitmentOf(entry)
      if (!isMemoryEligible(entry, { automatic: true, now: nowMs, timeZone }) || !isDisclosureEligible(entry, { automatic: true })) return false
      if (commitment) {
        // ISO promises may be overdue earlier on this very day. An explicit
        // undated promise must not borrow the event's salient date as a deadline.
        const due = commitmentDueState(commitment, { now: nowMs, timeZone })
        return due.overdue && commitmentReminderDue(commitment, due, { now: nowMs, timeZone, remindedAt: reminded[id], remindDays })
      }
      if (!isDatedSalientDate(entry.salientDate) || entry.salientDate >= todayKey) return false
      const last = Date.parse(String(reminded[id] || ''))
      if (Number.isFinite(last)) {
        if (localDateKey(new Date(last), timeZone) === todayKey) return false
        if (remindMs > 0 && nowMs - last < remindMs) return false
      }
      return true
    })
    // Oldest date first: the promise that has been overdue longest is the one that
    // matters most. Ties fall back to age, then id, so the pick is deterministic.
    .sort((a, b) => String(commitmentOf(a[1])?.due_at || a[1].salientDate).localeCompare(String(commitmentOf(b[1])?.due_at || b[1].salientDate))
      || String(a[1].updatedAt || a[1].createdAt || '').localeCompare(String(b[1].updatedAt || b[1].createdAt || ''))
      || a[0].localeCompare(b[0]))
    .map(([id, entry]) => ({ id, entry, recurring: true }))
}

/**
 * Unfinished threads old enough to be worth raising.
 *
 * An open loop that was mentioned yesterday is still context; one that has been open
 * for a week is the thing a friend opens with ("那个 review 后来呢?"). Silently
 * retrieving it among four other lines is not the same as resurfacing it, so the
 * injector gets its own small query for this — sorted oldest-first, and never the ones
 * that were already pushed this session.
 *
 * Two legs share the result, in this order:
 *
 * 1. `includeOverdueDated` adds dated promises that already slipped their day
 *    (`YYYY-MM-DD`, date < local today, `openLoop`). They are *not* subject to the
 *    3-day age threshold — being a day late is exactly when it matters — and they
 *    are *not* silenced by `skipIds`/`injectedIds`: a promise that was mentioned
 *    once and never closed has to come back. Their own clock is `remindedAt`
 *    (memoryId -> ISO) plus `remindDays`: already repeated today → skip, last
 *    repeat younger than the interval → skip.
 * 2. The regular leg, unchanged: `openLoop`, not marginalized, eligible, at least
 *    `days` old, not in `skipIds`, not repeated this same turn (`excludeIds`).
 */
export function dueOpenLoops({
  libraryId, days = 3, limit = 1, now = Date.now(), skipIds = [],
  remindDays = 0, remindedAt = {}, includeOverdueDated = false, includeDatedCommitments = true, excludeIds = [], sessionId = null, timeZone, allCandidates = false,
  binding = getSessionBinding(sessionId), isolate = domainIsolationEnabled(),
}) {
  if (!libraryId) return []
  const index = readPrivateIndex(libraryId)
  const skip = new Set(skipIds || [])
  const excluded = new Set(excludeIds || [])
  // Filtered before the limit, not after: otherwise an entry this conversation may
  // not see would eat the single slot and leave the block empty.
  const inDomain = privateDomainFilter({ binding, libraryId, isolate })
  const visible = (entry) => inDomain(entry) && visibleToSession(entry, sessionId, binding)
  const rows = Object.entries(index.entries || {})
    .filter(([, entry]) => isOpenThread(entry) && !entry.marginalized && (includeDatedCommitments || !commitmentOf(entry)?.due_at))
    .map(([id, entry]) => [id, commitmentReminderEntry(entry, now)])
  const regular = rows
    .filter(([id, entry]) => {
      if (!entry || skip.has(id) || excluded.has(id)) return false
      if (includeOverdueDated && commitmentOf(entry)?.due_at) return false
      if (!isMemoryEligible(entry, { automatic: true, now, timeZone }) || !isDisclosureEligible(entry, { automatic: true })) return false
      if (!visible(entry)) return false
      const age = daysSince(entry.updatedAt || entry.createdAt, now)
      return age !== null && age >= days
    })
    .sort((a, b) => String(a[1].updatedAt || a[1].createdAt || '').localeCompare(String(b[1].updatedAt || b[1].createdAt || '')) || a[0].localeCompare(b[0]))
    .map(([id, entry]) => ({ id, entry, recurring: false }))
  const overdue = includeOverdueDated
    ? overdueDatedOpenLoops(rows, { now, remindDays, remindedAt, excludeIds: excluded, timeZone }).filter(({ entry }) => visible(entry))
    : []
  // A dated promise that already slipped outranks a vague 3-day-old loop: the date
  // is a commitment, the other one is just unfinished.
  const seen = new Set()
  const candidates = [...overdue, ...regular].filter(({ id }) => !seen.has(id) && seen.add(id))
  return structuredClone(allCandidates ? candidates : candidates.slice(0, Math.max(0, Number(limit) || 0)))
}

/**
 * Returns unfinished commitments that are overdue, due today, or due tomorrow,
 * sorted by due_at and capped at limit. Only explicit commitment objects use this
 * path; dueOpenLoops handles legacy openLoop entries. Callers pass skipIds so an item
 * is not surfaced twice.
 */
export function dueCommitments({ libraryId, now = Date.now(), sessionId = null, limit = 3, skipIds = [], excludeIds = [], allCandidates = false, binding = getSessionBinding(sessionId), isolate = domainIsolationEnabled(), timeZone } = {}) {
  if (!libraryId) return []
  const index = readPrivateIndex(libraryId)
  const skip = new Set([...(skipIds || []), ...(excludeIds || [])])
  const inDomain = privateDomainFilter({ binding, libraryId, isolate })
  const reminders = []
  for (const [id, stored] of Object.entries(index.entries || {})) {
    if (!stored?.commitment || skip.has(id) || stored.marginalized) continue
    const commitment = commitmentOf(stored)
    if (!commitment || commitment.status !== 'open') continue
    const entry = commitmentReminderEntry(stored, now)
    if (!isMemoryEligible(entry, { automatic: true, now, timeZone }) || !isDisclosureEligible(entry, { automatic: true })) continue
    if (!inDomain(entry) || !visibleToSession(entry, sessionId, binding)) continue
    const due = commitmentDueState(commitment, { now, timeZone })
    if (!due.dueAt || !due.dueSoon) continue
    reminders.push({ id, entry, commitment, ...due })
  }
  reminders.sort((a, b) => String(a.dueAt).localeCompare(String(b.dueAt))
    || String(a.entry.updatedAt || a.entry.createdAt || '').localeCompare(String(b.entry.updatedAt || b.entry.createdAt || ''))
    || a.id.localeCompare(b.id))
  return structuredClone(allCandidates ? reminders : reminders.slice(0, Math.max(0, Number(limit) || 0)))
}

/**
 * Memories a sensory cue may be derived from.
 *
 * A cue used to be one of eight hard-coded sentences, so the "something surfaces from
 * nowhere" moment was the same eight moments forever, unrelated to what the library
 * actually holds. The echo should come out of a real memory instead.
 *
 * Exclusions are the anti-loop: an entry that was itself written off a cue
 * (`sideEventId` set, or pinned as `side_event`) never sources a new cue, so
 * memory -> cue -> memory cannot feed itself. Fresh entries are skipped too — something
 * written five minutes ago is still in the window, so echoing it is just repetition,
 * not resurfacing. And a memory that may not be spoken (`never_say`, `secret`) never
 * becomes a cue: the cue text is a fragment of its body.
 */
export function cueCandidates({ libraryId, sessionId = null, now = Date.now(), minAgeHours = 12, skipIds = [], limit = 8, binding = getSessionBinding(sessionId) }) {
  if (!libraryId) return []
  const index = readPrivateIndex(libraryId)
  const skip = new Set(skipIds || [])
  const minAgeMs = Math.max(0, Number(minAgeHours) || 0) * 3_600_000
  const inDomain = privateDomainFilter({ binding, libraryId })
  return Object.entries(index.entries || {})
    .filter(([id, entry]) => {
      if (!entry || skip.has(id)) return false
      if (!isActive(entry)) return false
      if (!inDomain(entry) || !visibleToSession(entry, sessionId, binding)) return false
      if (entry.sideEventId || entry.pinSource === 'side_event') return false
      // S6：cue 是自动浮现；only_if_asked / never_say 都要等用户先问。
      if (!isDisclosureEligible(entry, { automatic: true, asked: false })) return false
      if (entry.visibility === 'secret') return false
      if (!String(entry.content || '').trim()) return false
      const at = Date.parse(entry.updatedAt || entry.createdAt || '')
      if (!Number.isFinite(at)) return false
      return now - at >= minAgeMs
    })
    .map(([id, entry]) => ({
      id,
      entry,
      // Least-used first: an echo is most interesting when it is something we had
      // stopped thinking about, not the entry we already paste every turn.
      weight: 1 + Math.min(20, Number(entry.accessCount) || 0) + (Number(entry.injectCount) || 0),
    }))
    .sort((a, b) => a.weight - b.weight || String(b.entry.updatedAt || b.entry.createdAt || '')
      .localeCompare(String(a.entry.updatedAt || a.entry.createdAt || '')))
    .slice(0, Math.max(0, Number(limit) || 0))
    .map(row => ({ ...row, entry: structuredClone(row.entry) }))
}
