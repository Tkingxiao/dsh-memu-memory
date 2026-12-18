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
  updatePrivateIndex, updatePrivateEntry, updateGlobalIndex,
  newMemoryId, getSettings, effectiveVectorRoute, getActiveCue, consumeCue,
  getLibrary, setSessionBinding, setRecallError, effectiveScope, listLibrariesAll,
  listLibraries, listSessionBindings, getWorkspacePolicy, memoryRevision,
} from './state.js'
import { stamp, redactSecrets, retryStoreWrite, warn, indexDir, readJson, readFailure, writeJson, memoryRef, memoryRefKey } from './paths.js'
import { scopeGenerationOf } from './consolidation-ledger.js'
import { record } from './activity-log.js'
import { BASE_AROUSAL, derivedValence, dominanceBias, emotionActive, maxShare, moodCongruence, moodDecay, normalizeEmotion, overlap, readMood } from './mood.js'
import { commit, retrieve, listFiles, forget } from './memu.js'
import { bumpStats } from './stats.js'
import { recallRelations, pruneOrphanEntities, revertGraphData } from './graph.js'
import { refreshPrivateAutoLinks } from './private-links.js'
import { attachmentRefs, receivedMediaOccurrences, prepareMemoryAttachmentDeletion, deleteMemoryAttachments } from './media.js'
import { normalizeMemoryContext, contextVisible, sameFactContext } from './context.js'
import { activeEntryStamp, assertGeneration, assertVectorWriteAllowed, captureGeneration, enrollActiveLibrary, hasActiveVectorGeneration, isVectorStateError, readVectorState, withVectorWrite } from './vector-profile.js'
import { similarTexts, similarityDetail, DUP_DICE, DUP_REJECT_DICE, TOPIC_DICE } from './text-similarity.js'
import { applyAbsorbIndexTransaction } from './curator.js'
import { createBoundedCache } from './bounded-cache.js'
import { recallCache, recallCacheKey } from './recall-cache.js'
import { parseAbsoluteDate, parseTemporalExpression, hasTemporalHint, resolveQueryDates, localDateKeyInZone, DEFAULT_TIME_ZONE } from './temporal.js'
import { validitySignals } from './freshness.js'
import { OVERDUE_REVIEW_DAYS, commitmentOf, commitmentDueDate, commitmentDueState, commitmentReminderDue, isExpiredShortTermOpenCommitment, isOpenThread, normalizeCommitment, patchCommitment } from './commitment.js'
import { detectQueryIntent, decomposeQuery, buildCorpus, bm25, longestSharedToken, polarityAt, tokenize } from './text-retrieval.js'
import { intentTopK } from './budget.js'
import { feedbackAccessFactor, applyMemoryFeedback } from './feedback.js'
import { pageIndexSources } from './index-pages.js'
import { getRtQueryView, noteRtComparison, readRtBody } from './rt-index-service.js'
import { createQueryView } from './rt-index/reader.js'
import { assertLibraryAccess, libraryAccessible, PROJECTION } from './integration-access.js'
import { guardPrivateWrite } from './write-guard.js'
import { normalizeAttentionWeight, deriveAttention } from './attention.js'
import { softFadeEnabled, shouldSoftFade, fadeEntry, restoreFadedEntry, SOFT_FADE_MIN_RELEVANCE } from './soft-fade.js'

// Recall-cache failures fail open, but remain observable through a warning.
recallCache.setErrorHandler((info) => warn('recall cache failed open: ' + (info?.message || info)))

const HALF_LIFE_DAYS = 14
// A short-term entry is meant to live for the length of a conversation, not a
// season, so it fades on its own short half-life: by the time it reaches the
// anchor as a pointer it is already weak, and it never outranks a durable memory
// of the same age. Anything worth keeping has to be promoted before it expires.
const SHORT_TERM_HALF_LIFE_DAYS = 1
// Habituation: a memory pushed into the prompt three turns in a row stops being
// news. The penalty is bounded and self-clearing — it lifts as soon as the entry is
// edited (it became new information again) or once the window passes, which is the
// "de-habituation" half of the pair. Without this the same two memories fill the
// block every turn and the model learns to skim past them.
const HABITUATION_WINDOW_MS = 12 * 3_600_000
const HABITUATION_STEP = 0.12
const HABITUATION_FLOOR = 0.5
// Maximal marginal relevance. Retrieval optimises "relevant", not "different", so a
// library with three variants of the same decision would spend the whole block on it.
// The top hit is always kept; later picks pay lambda x max-similarity-to-what-is-in.
const MMR_LAMBDA = 0.72
// Absolute floor on the retrieval share itself . The relative
// relevanceThreshold cannot stop a near-empty result set from being padded to topK with
// junk that only matched a duplicate cluster; a floor cuts those before selection.
// 0 turns it off entirely — the calibrated default until §13.6 has run.
const RETRIEVAL_FLOOR = 0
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

function managedVectorIntent() {
  if (effectiveVectorRoute() !== 'managed-local') return { managed: false, route: effectiveVectorRoute(), state: null, error: null }
  try {
    const state = readVectorState({ tolerateMissing: true }).state
    return { managed: true, route: 'managed-local', state, error: null }
  } catch (error) {
    return { managed: true, route: 'managed-local', state: null, error }
  }
}

// 引擎调用用的路由。受管路由被选中但还没有任何代际时，MemU 的 envFor 会直接拒绝
// managed-local（"managed local vector profile is not active"），写入/删除/列举都会连带
// 失败。这时引擎这一步按词法处理：索引照常写，等下一次迁移把历史补进向量库。
// 召回仍按原路由走，好让侧边栏继续显示降级原因，而不是悄悄退回词法。
function engineRoute() {
  const route = effectiveVectorRoute()
  return route === 'managed-local' && !hasActiveVectorGeneration() ? 'lexical' : route
}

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

// Serialize backend-bearing private writes across every route in this module.
// Acquire this queue BEFORE the vector lease; neither waits while holding a
// synchronous file lock. This is not a cross-process/backend transaction.
const privateWriteTails = new Map()
export async function drainPrivateWrites(libraryId) { await privateWriteTails.get(libraryId) }
async function withManagedPrivateWrite(libraryId, action) {
  const previous = privateWriteTails.get(libraryId) || Promise.resolve()
  const running = previous.then(() => withManagedPrivateWriteImpl(libraryId, action))
  const settled = running.then(() => {}, () => {})
  privateWriteTails.set(libraryId, settled)
  try { return await running } finally {
    if (privateWriteTails.get(libraryId) === settled) privateWriteTails.delete(libraryId)
  }
}

function assertCompensationResult(result, operation) {
  if (!result || typeof result !== 'object' || Array.isArray(result) || result.ok === false || result.error || result.parseWarning
    || (operation === 'backend compensation delete' && (!Number.isSafeInteger(result.deleted) || result.deleted < 0))) {
    throw new Error(operation + ' was not acknowledged')
  }
}

// The index remains authoritative. Refuse destructive repair if another index
// writer replaced the expected pre-await entry; otherwise rebuild that old row.
// No transaction spans these external calls: crashes/other processes can still
// interrupt compensation. Never describe an uncertain repair as success.
async function compensatePrivateCommit(error, { libraryId, id, route, db, expectedEntry }) {
  try {
    const current = readPrivateIndex(libraryId).entries[id]
    if (JSON.stringify(current ?? null) !== JSON.stringify(expectedEntry ?? null)) {
      throw new Error('memory changed before backend compensation')
    }
    const snapshot = JSON.stringify(current)
    assertCompensationResult(await forget({ route, db, name: id }), 'backend compensation delete')
    if (current && !['pending_review', 'superseded'].includes(current.status)) {
      assertCompensationResult(await commit({ route, db, payload: {
        recall_files: [{ name: id, track: current.track || 'memory', description: clampText(current.title, 180), content: current.content }],
        resource: [], user: {},
      } }), 'backend compensation restore')
    }
    if (JSON.stringify(readPrivateIndex(libraryId).entries[id]) !== snapshot) {
      throw new Error('memory changed during backend compensation')
    }
  } catch (compensationError) {
    const failure = new Error('private memory index write failed; backend compensation uncertain: ' + String(compensationError?.message || compensationError), { cause: error })
    failure.code = 'PRIVATE_BACKEND_COMPENSATION_FAILED'
    failure.compensationError = compensationError
    warn(failure.message)
    throw failure
  }
  throw error
}

/**
 * A managed-local vector commit accelerates the index but is not its source of
 * truth. If MemU is unavailable, the JSON index still records the memory with
 * `vectorPending: true`; migration or a later backend switch can backfill it.
 * Remote API routes remain fail-closed because that backend is the store.
 */
async function commitPrivatePayload({ payload, route, db, libraryId, id }) {
  try {
    const result = await commit({ payload, route, db })
    return { result, committedDb: db, warning: null }
  } catch (error) {
    if (route !== 'managed-local') throw error
    const warning = String(error?.message || error)
    warn(`managed vector commit deferred for ${id}: ${warning}`)
    try {
      record({
        kind: 'vector', level: 'warn', scope: 'private', libraryId,
        message: '向量提交失败，已仅写索引（待迁移补向量）',
        detail: { id, error: warning }, refs: [id],
      })
    } catch {}
    return { result: { ok: false, deferred: true, error: warning }, committedDb: null, warning }
  }
}

async function withManagedPrivateWriteImpl(libraryId, action) {  const intent = managedVectorIntent()
  if (!intent.managed) return action()
  // 选了本地向量、但下载完模型后从没跑过迁移（vector-active 只有 requested）：这里
  // 没有可对齐的代际，写入必须降级成索引 + 引擎，而不是把整次整理写死。召回侧一直是
  // 这个口径（local-fallback），写入侧漏了同样的降级 —— 结果就是整理跑完一条没写进来。
  if (!hasActiveVectorGeneration()) {
    warn('managed vector write degraded to index+engine: no active vector generation; run the profile switch to enable vectors')
    record({ kind: 'vector', level: 'warn', libraryId, message: '向量未激活，写入已降级为索引+引擎', detail: { reason: 'no active vector generation' } })
    return action()
  }
  return withVectorWrite(async () => {
    assertVectorWriteAllowed()
    enrollActiveLibrary(libraryId)
    return action()
  })
}

async function withManagedGlobalWrite(action) {
  const intent = managedVectorIntent()
  if (!intent.managed) return action()
  if (!hasActiveVectorGeneration()) {
    warn('managed vector write degraded to index+engine: no active vector generation; run the profile switch to enable vectors')
    record({ kind: 'vector', level: 'warn', scope: 'global', message: '向量未激活，全局写入已降级为索引+引擎', detail: { reason: 'no active vector generation' } })
    return action()
  }
  return withVectorWrite(() => { assertVectorWriteAllowed(); return action() })
}

async function managedRecall({ exec, index, sourceEmpty, query, topK, libraryId, automatic = false, intent, retrieveImpl, byId = false, domain = null, disclosureAsked = false, speakerFilter = null, binding = undefined }) {
  // Private lexical statistics must use the same eligible corpus as final fusion.
  // Exact-id reads and the global domain-scoped route keep their existing contract.
  const gate = { automatic, sessionId: memorySessionId(exec), binding, disclosureAsked, speakerFilter }
  const filter = libraryId && !byId ? (file) => crossLibraryEligible(file.entry, gate) : undefined
  const local = localRecall(index, query, filter, { libraryId, cacheKey: `${libraryId ? `lib:${libraryId}` : `global:${domain || 'all'}`}:${gateCacheSuffix(gate)}`, topK })
  try {
    if (intent.error) throw intent.error
    const captured = intent.route === 'managed-local' ? captureGeneration() : null
    if (byId) return { ...local, recallRoute: 'local' }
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
      return { ...local, recallRoute: 'local-fallback' }
    }
    // Cache only successful semantic recalls. byId and local-fallback paths bypass it;
    // producer failures are not cached and continue through local fallback. The cache
    // key includes every input that affects fusion: memoryRevision() changes after
    // index/state writes, captureGeneration() changes with the vector generation, and
    // the 120-second TTL covers cross-process writes and missed invalidations.
    // recallCache.bumpGeneration() provides explicit invalidation.
    const binding = peekBinding(exec)
    const cacheKey = recallCacheKey({
      query, topK, libraryId, byId, route: intent.route, generation: captured?.token ?? null,
      revision: memoryRevision(), domain, automatic,
      sessionId: memorySessionId(exec), context: binding?.memoryContext ?? null,
    })
    const result = await recallCache.wrap(cacheKey, async () => {
      const semantic = await retrieveImpl({ query, db, route: intent.route, timeoutMs: HYBRID_SEMANTIC_TIMEOUT_MS })
      if (semantic?.parseWarning) throw new Error(semantic.parseWarning)
      if (!Array.isArray(semantic?.files)) throw new Error('managed vector recall returned no file list')
      if (captured) assertGeneration(captured)
      const fused = fuseRecallCandidates({ local: local.files, semantic: semantic.files, index,
        limit: hybridCandidateLimit(topK), automatic, disclosureAsked: libraryId ? disclosureAsked : detectQueryIntent(query) === 'boundary',
        speakerFilter: libraryId ? speakerFilter : detectSpeakerQuery(query), sessionId: memorySessionId(exec), route: 'managed-vector-rrf' })
      return { ...semantic, files: fused.files, recallRoute: 'managed-vector-rrf', fusion: fused.debug, vectorGeneration: captured?.token ?? null }
    })
    if (!local.errors?.length) clearRecallError(exec)
    return local.errors?.length ? { ...result, errors: [...(result.errors || []), ...local.errors] } : result
  } catch (error) {
    const reason = rememberRecallError(exec, error)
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

function defaultSpeakerFor(kind) {
  if (kind === 'user_said') return 'user'
  if (kind === 'assistant_said') return 'assistant'
  if (kind === 'tool') return 'tool'
  return 'unknown'
}

// Local, derived authority for the conflict card order. It is not a truth score:
// a direct quote outranks a reconstruction, a tool/relay sits between, and an
// imagined memory is last. The card still says "未确认哪版为准".
function factAuthorityOf(kind) {
  if (kind === 'user_said') return 3
  if (kind === 'tool' || kind === 'told') return 2
  if (kind === 'inferred') return 1
  if (kind === 'imagined') return 0
  return 1
}

/** Old entries have no speaker_id/source_kind; derive the closest honest answer. */
export function speakerOfEntry(entry) {
  if (!entry || typeof entry !== 'object') return 'unknown'
  if (typeof entry.speaker_id === 'string' && entry.speaker_id.trim()) return entry.speaker_id.trim()
  return defaultSpeakerFor(entry.source_kind || entry.source)
}

/**
 * When a query asks who said something, use that speaker as a recall direction.
 * Exclude only entries known to have a different speaker; retain legacy entries
 * without speaker metadata so they do not disappear from recall.
 */
export function detectSpeakerQuery(query) {
  const text = String(query || '')
  if (/(?:我(?:之前|先前)?(?:说过|说了|提过|讲过|问过|答应的?))/u.test(text)) return 'user'
  if (/(?:你(?:之前|先前)?(?:说过|说了|提过|讲过|答应过|答应的?|承诺过))/u.test(text)) return 'assistant'
  if (/(?:[他她](?:们)?(?:之前|先前)?(?:说过|说了|提过|讲到|讲了))/u.test(text)) return 'third'
  return null
}

function speakerMatchesFilter(entry, filter) {
  if (!filter) return true
  const speaker = speakerOfEntry(entry)
  if (speaker === 'unknown') return true
  if (filter === 'user') return speaker === 'user'
  if (filter === 'assistant') return speaker === 'assistant'
  if (filter === 'third') return speaker !== 'user' && speaker !== 'assistant' && speaker !== 'tool'
  return true
}

// `fact_key` normalizes the identity of a versioned fact. Preserve an explicit key;
// otherwise derive one from owner and title. It groups versions without changing
// the existing conflict rules.
export function normalizeFactKey(value) {
  if (value === undefined || value === null) return null
  const text = String(value).normalize('NFKC').trim().toLowerCase()
  if (!text) return null
  const cleaned = text.replace(/\s+/g, '_').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 200)
  return cleaned || null
}

export function deriveFactKey({ owner = 'me', title = '', content = '' } = {}) {
  const source = String(title || content || '').normalize('NFKC').toLowerCase()
  const cleaned = source.replace(/[\s\p{P}\p{S}]+/gu, '').slice(0, 160)
  if (!cleaned) return null
  return `${String(owner || 'me').toLowerCase()}:${cleaned}`
}

function nextFactVersion(entries, factKey, context, excludeId = null) {
  let max = 0
  for (const [id, entry] of Object.entries(entries || {})) {
    if (id === excludeId || !entry || entry.fact_key !== factKey) continue
    if (!sameFactContext(entry.context, context)) continue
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
  if (!sameFactContext(target.context, context)) throw new Error(`${label} target belongs to another conversation scope`)
  if (sessionId && !visibleForDedupe(target, sessionId)) throw new Error(`${label} target is not visible in this conversation`)
  return { id: targetId, entry: target }
}

// Below this, the present-mood read is noise and must not bend retrieval at all.
const MOOD_MIN_STRENGTH = 0.15
// Long enough that the reason has to say what happened and why it can be let go,
// not just "让它过去吧".
const UNPIN_MIN_REASON = 20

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

// A salient date is one of two different things, and conflating them lost data:
//   'MM-DD'     an anniversary — the same day comes back every year (a birthday).
//   'YYYY-MM-DD' a dated memory — one specific day ("the driving test is on
//               YYYY-MM-DD"). Dropping the year turns a one-time date into an annual
//               anniversary.
// Anything unparseable is rejected rather than guessed, because a wrong date is
// worse than none — but silently dropping a date the caller did supply looked
// like success while throwing away the only part it cared about, so callers now
// get an error instead (see privateRemember / privateUpdate).
const SALIENT_SHORT = /^(\d{1,2})-(\d{1,2})$/
const SALIENT_FULL = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s].*)?$/

function pad2(n) {
  return String(n).padStart(2, '0')
}

// Day 0 of the following month is the last day of this one; UTC so a DST change
// cannot move the answer.
function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

export function normalizeSalientDate(value) {
  if (typeof value !== 'string' || !value.trim()) return null
  const text = value.trim()
  const short = SALIENT_SHORT.exec(text)
  if (short) {
    const month = Number(short[1])
    const day = Number(short[2])
    // A leap-year reference admits 02-29 without admitting impossible month-days.
    if (!(month >= 1 && month <= 12) || !(day >= 1 && day <= daysInMonth(2000, month))) return null
    return `${pad2(month)}-${pad2(day)}`
  }
  // Parse a calendar date as text, never through Date.parse: date-only parsing can
  // shift across local/UTC boundaries or silently roll impossible dates into another
  // month.
  const full = SALIENT_FULL.exec(text)
  if (!full) return null
  const year = Number(full[1])
  const month = Number(full[2])
  const day = Number(full[3])
  if (!(month >= 1 && month <= 12)) return null
  if (!(day >= 1 && day <= daysInMonth(year, month))) return null
  // The year is kept: a dated memory is checked against the calendar once.
  return `${String(year).padStart(4, '0')}-${pad2(month)}-${pad2(day)}`
}

export function isDatedSalientDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
}

// "明天要去考驾照" is one appointment, not something that recurs every year. An
// extractor that resolves 明天 to 10-29 and hands back MM-DD turns the appointment
// into a yearly anniversary that resurfaces every 29 October forever — the memory
// says "tomorrow" and the schedule says "every year". The write side settles it:
// when the text names a relative day and the MM-DD matches that day, store the
// fully dated form, which injects as a due date instead of an anniversary.
const RELATIVE_DAY_OFFSETS = [
  [/the\s+day\s+after\s+tomorrow/i, 2], [/后天/, 2], [/次日/, 1],
  [/tomorrow/i, 1], [/明天|明日/, 1], [/tonight/i, 0], [/today/i, 0], [/今天|今晚/, 0],
]

/**
 * 从标题/正文里取唯一的显式日期，作为"模型忘了填 salient_date"的兜底。
 * 只接受全篇唯一的 YYYY-MM-DD；出现多个候选就不猜（宁可为空，也不把日志里的日期
 * 误装成纪念日）。相对日期不在这里解析，交给 reconcileSalientDate。
 */
export function deriveSalientDateFromText(title, content) {
  const dates = new Set()
  for (const text of [title, content]) {
    for (const match of String(text || '').matchAll(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/g)) {
      const normalized = normalizeSalientDate(`${match[1]}-${match[2]}-${match[3]}`)
      if (normalized && isDatedSalientDate(normalized)) dates.add(normalized)
    }
  }
  return dates.size === 1 ? [...dates][0] : null
}

export function reconcileSalientDate(value, text, now = new Date()) {
  if (!SALIENT_SHORT.test(String(value || ''))) return value
  const body = String(text || '')
  if (!body) return value
  const short = String(value)
  // An explicit full date in the same memory wins: it is the anchor the text itself
  // committed to, and it settles the year without guessing.
  for (const match of body.matchAll(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/g)) {
    if (`${pad2(match[2])}-${pad2(match[3])}` === short) return `${match[1]}-${pad2(match[2])}-${pad2(match[3])}`
  }
  const offset = RELATIVE_DAY_OFFSETS.find(([pattern]) => pattern.test(body))?.[1]
  if (offset === undefined) return value
  // Only convert when the stated month-day is the day the relative word points at.
  // A mismatch means the date came from somewhere else and must not be rewritten.
  const target = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset)
  if (`${pad2(target.getMonth() + 1)}-${pad2(target.getDate())}` !== short) return value
  return `${target.getFullYear()}-${pad2(target.getMonth() + 1)}-${pad2(target.getDate())}`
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

// How many days ahead today is from a dated memory (0 = due today, negative =
// already past). An anniversary has no distance: it is true every year.
export function salientDaysAhead(salientDate, now = new Date()) {
  const value = normalizeSalientDate(salientDate)
  if (!isDatedSalientDate(value)) return null
  const parts = value.split('-').map(Number)
  const due = Date.UTC(parts[0], parts[1] - 1, parts[2])
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())
  if (!Number.isFinite(today)) return null
  return Math.round((due - today) / 86_400_000)
}

// One day of warning: a dated memory is useful the day before ("it is tomorrow")
// and useful on the day itself. A window rather than a single match because the
// conversation that needs the reminder may not be happening on the exact date.
export const SALIENT_DUE_LEAD_DAYS = 1

// The single place that decides whether a salient date surfaces on `now`. Both
// the injector and any future surface must ask this, so a one-off can never be
// read as an anniversary by one path and as an appointment by another.
export function salientDateFires(salientDate, now = new Date()) {
  const value = normalizeSalientDate(salientDate)
  if (!value) return false
  if (!isDatedSalientDate(value)) {
    // 02-29 has no substitute in common years; anniversaries have no lead day.
    return value === `${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`
  }
  const ahead = salientDaysAhead(value, now)
  return ahead !== null && ahead >= 0 && ahead <= SALIENT_DUE_LEAD_DAYS
}

// A pinned memory still fades — just slowly enough that it never becomes noise.
// Without a half-life it stayed at 1.0 forever, which made "permanent" mean
// "verbatim forever"; the floor is what keeps the tip-of-the-tongue effect
// (below) from eating details of things that must not be forgotten.
const MUST_REMEMBER_HALF_LIFE_DAYS = 365
const MUST_REMEMBER_FLOOR = 0.35

// Negativity bias: unpleasant memories are rehearsed more, so they hold on
// longer. Self-reference does the same for anything about me or us. Both are
// multipliers on the half-life rather than on the score, because they change how
// long a memory lives, not how loudly it competes right now.
const NEGATIVE_HALF_LIFE_FACTOR = 0.30
const SELF_HALF_LIFE_FACTOR = 0.15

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

const strengthCache = new WeakMap()

export function decayStrength(entry) {
  if (!entry || typeof entry !== 'object') return 1
  const now = Date.now()
  const bucket = Math.floor(now / 3_600_000)
  // Frozen entry identity is its revision. Mutable writer snapshots also need a
  // scalar signature so same-timestamp edits cannot reuse an old derived value.
  const revision = Object.isFrozen(entry) ? entry : JSON.stringify([
    entry.updatedAt, entry.createdAt, entry.strength, entry.accessCount, entry.layer,
    entry.owner, entry.moodValence, entry.marginalized, entry.feedback?.confirm, entry.feedback?.deny, entry.attentionWeight,
  ])
  const cached = strengthCache.get(entry)
  if (cached?.revision === revision && cached.bucket === bucket) return cached.value
  const updated = cached?.revision === revision ? cached.updated : (Date.parse(entry.updatedAt || entry.createdAt || '') || null)
  const value = computeDecayStrength(entry, now, updated ?? now)
  strengthCache.set(entry, { revision, bucket, updated, value })
  return value
}

function computeDecayStrength(entry, now, updated) {
  if (entry.marginalized) return 0.2
  // 注意力权重只乘入 base（旧条目缺省 1.0，公式结构不改）。
  const base = (typeof entry.strength === 'number' ? entry.strength : 1) * normalizeAttentionWeight(entry.attentionWeight)
  const days = Math.max(0, (now - updated) / 86_400_000)
  const access = feedbackAccessFactor(entry)
  if (entry.layer === 'must_remember') {
    const decay = Math.pow(0.5, days / MUST_REMEMBER_HALF_LIFE_DAYS)
    return Math.max(MUST_REMEMBER_FLOOR, Math.min(1.5, base * decay * access))
  }
  const halfLife = entry.layer === 'short_term' ? SHORT_TERM_HALF_LIFE_DAYS : HALF_LIFE_DAYS
  const biased = halfLife * negativityBias(entry) * selfReferenceBias(entry)
  const decay = Math.pow(0.5, days / biased)
  return Math.max(0.05, Math.min(1.5, base * decay * access))
}

// Fading affect bias: the feeling of a bad memory goes neutral faster than the
// feeling of a good one. The events keep their place in the library; what bleeds
// away is the tint, which is why this returns a valence and not a strength.
const FAB_HALF_LIFE_DAYS = { negative: 21, positive: 120 }

/**
 * The valence this memory still carries today. Negative tints decay 6x faster
 * than positive ones (21 vs 120 days), so an old grudge reads milder than it did
 * while an old fondness keeps its colour.
 */
export function fadedValence(entry, now = Date.now()) {
  const valence = Number(entry?.moodValence || 0)
  if (!valence) return 0
  const updated = Date.parse(entry?.updatedAt || entry?.createdAt || '') || now
  const days = Math.max(0, (now - updated) / 86_400_000)
  const halfLife = valence < 0 ? FAB_HALF_LIFE_DAYS.negative : FAB_HALF_LIFE_DAYS.positive
  return valence * Math.pow(0.5, days / halfLife)
}

/**
 * Flashbulb memory: high arousal makes a memory feel vivid, and vividness is not
 * accuracy. `confidence` stays what the model said it was sure of; `accuracy` is
 * our own estimate, discounted by arousal and peakness. The two are stored apart
 * so a memory can be "clearly remembered, possibly wrong" — a state people are
 * in all the time and that a single confidence number cannot express.
 */
export function accuracyOf({ peak = false, arousal = 0.35, confidence = 0.8, observed = true } = {}) {
  const confRaw = Number(confidence)
  const conf = Math.max(0, Math.min(1, Number.isFinite(confRaw) ? confRaw : 0.8))
  const charge = Math.max(0, Math.min(1, Number(arousal) || 0))
  const heightened = peak === true || charge > 0.7
  if (!heightened) return conf * (observed ? 1 : 0.85)
  // The higher the charge, the wider the gap between "vivid" and "correct".
  const discount = Math.min(0.5, Math.max(0, charge - 0.5) * 1.2)
  return Math.round(Math.max(0.2, conf * (1 - discount)) * 100) / 100 * (observed ? 1 : 0.85)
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

/**
 * Tip of the tongue: the memory is reachable but the wording is not. True for
 * anything we are unsure of, and for anything old enough to have worn down — but
 * never for must_remember, whose whole point is that the wording survives.
 */
export function isTipOfTongue(entry) {
  if (!entry) return false
  if (entry.layer === 'must_remember') return false
  if (entry.marginalized) return true
  const confidence = Number(entry.confidence)
  if (Number.isFinite(confidence) && confidence < 0.5) return true
  return decayStrength(entry) < 0.4
}

// ---- Contradiction detection (appendix B-14) ----
// Not semantic entailment: two bigram sets and a negation test. It only has to be
// good enough to stop "he likes tea" and "he hates tea" from sitting side by side
// as equally true, and quiet enough that ordinary rewordings do not trip it.
// The bigrams/dice measure lives in lib/text-similarity.js so recall-side folding
// and the write-side duplicate gate measure with the exact same ruler.
const NEGATION_RE = /不|没|别|无|never|not|no longer|doesn't|don't/i

/**
 * Same subject, opposite claim. Returns the entry it collides with, or null.
 * Two tests, in order of confidence:
 *   1. same normalised title and clearly different body → conflict
 *   2. similar body but only one side carries a negation → conflict
 */
export function findConflict(entries, candidate) {
  const title = String(candidate?.title || '').trim().toLowerCase()
  const body = String(candidate?.content || '')
  const candidateNegated = NEGATION_RE.test(body)
  for (const [id, entry] of Object.entries(entries || {})) {
    if (!entry || entry.status === 'archived' || entry.status === 'suppressed') continue
    if (!sameFactContext(entry.context, candidate?.context)) continue
    if (entry.status === 'pending_review' || entry.status === 'superseded') continue
    const otherTitle = String(entry.title || '').trim().toLowerCase()
    const otherBody = String(entry.content || '')
    // A bare dice() was wrong in both directions. A short claim and the 200-character
    // rewrite of it share almost no bigrams once the lengths diverge — the gate prunes
    // that pair to 0 by design — so a genuine contradiction went unnoticed; and a
    // negation marker anywhere in the body, even in an unrelated trailing clause
    // ("他喜欢喝茶，别忘了"), flipped one side's polarity and turned a plain restatement
    // into a conflict. similarityDetail adds the containment probes and the slot test;
    // polarityAt narrows the negation test to the clause that actually carries the
    // shared claim. These are the same rulers the curator's global pre-screen uses, so
    // a write and a later sweep cannot disagree about whether two memories contradict.
    const detail = similarityDetail(body, otherBody)
    const similarity = detail.raw
    if (title && title === otherTitle) {
      // A same-title memory that only changed a number/date/time is a correction,
      // not a duplicate: hold it for review instead of letting the duplicate gate
      // swallow it. Non-slot rewrites keep the original 0.95 behaviour.
      if (detail.slotConflict) return { id, entry, reason: 'slot_conflict' }
      if (similarity < 0.95) return { id, entry, reason: 'same_title' }
      continue
    }
    if (similarity < 0.55) continue
    // No shared anchor means nothing to scope the negation to; fall back to the whole
    // body, which is the old behaviour and stays conservative there.
    const anchor = longestSharedToken(body, otherBody)
    const differs = anchor
      ? polarityAt(body, anchor) !== polarityAt(otherBody, anchor)
      : candidateNegated !== NEGATION_RE.test(otherBody)
    if (differs) return { id, entry, reason: 'negation' }
  }
  return null
}

// Duplicate/conflict gates may only consult entries this conversation could
// actually surface. `secret` never auto-surfaces; knownBy/context-hidden rows are
// equally invisible. A hidden hit must not leak its id (5.1).
function visibleForDedupe(entry, sessionId) {
  if (!entry || entry.visibility === 'secret') return false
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
    if (!sameFactContext(other.context, context)) continue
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

function mirrorContent(file) {
  const raw = file?.content
  if (typeof raw === 'string' && raw.trim()) return raw
  const filePath = file?.path
  if (typeof filePath !== 'string' || !filePath) return ''
  try {
    const resolved = path.resolve(filePath)
    const allowedRoots = [path.join(os.homedir(), '.memu'), path.join(os.homedir(), '.dsh', 'dsh-memu-memory')]
    if (!allowedRoots.some((root) => resolved.startsWith(path.resolve(root) + path.sep))) return ''
    return fs.readFileSync(resolved, 'utf8')
  } catch {
    return ''
  }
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

export function isMemoryEligible(entry, { automatic = false, now = Date.now(), timeZone, allowFaded = false } = {}) {
  if (!entry) return false
  // 派生摘要：被判定失效/回退不可用的条目立即退出自动注入与召回资格。
  if (entry.stale === true || entry.injectable === false) return false
  // pending_review is a held claim: it must not compete in recall or reach a
  // prompt until a human (or the next consolidation pass) settles it — same rule
  // as the anchor and the anniversary injections.
  if (entry.status === 'archived' || entry.status === 'suppressed' || entry.status === 'expired' || entry.status === 'pending_review') return false
  // A claim waiting for review is not yet a memory. Injecting it before a human
  // settles the conflict would put both halves of a contradiction into the prompt
  // and let the model pick a side on its own.
  if (entry.status === 'superseded') return false
  // 软淡化：faded 不参与自动注入/锚点；只有显式检索允许传入 allowFaded 作为末尾候选。
  if (entry.status === 'faded' && (automatic || allowFaded !== true)) return false
  // Defensive second gate: the sweep runs on a timer, so between two sweeps the
  // deadline itself has to be authoritative. An expired draft must never reach a
  // prompt just because the cleaner has not run yet.
  if (entry.status !== 'faded' && entry.expiresAt && (Date.parse(entry.expiresAt) || 0) <= now) return false
  // S1 有效窗口：只有显式写下的 valid_from/valid_to 才参与；缺字段的旧数据照常召回。
  if (!validitySignals(entry, { now, timeZone }).valid) return false
  if (automatic && entry.visibility === 'secret') return false
  // S6：never_say 不自动进入任何注入面（召回、锚点、提醒）；显式工具召回仍可读。
  if (automatic && entry.disclosure === 'never_say') return false
  return true
}

/** `only_if_asked` is automatically injected only when the user asks about it. */
export function isDisclosureEligible(entry, { automatic = false, asked = false } = {}) {
  if (!automatic) return true
  const disclosure = entry?.disclosure || 'can_tell'
  if (disclosure === 'never_say') return false
  if (disclosure === 'only_if_asked') return asked === true
  return true
}

/** Maintenance never releases held claims. Context is checked separately with
 * visibleToSession; expiry and past valid_to are reasons to review a candidate.
 */
export function isMaintenanceEligible(entry, { automatic = true, now = Date.now(), timeZone } = {}) {
  if (!entry) return false
  if (['archived', 'suppressed', 'superseded', 'pending_review'].includes(entry.status)) return false
  if (entry.status === 'expired' && entry.layer !== 'short_term') return false
  if (validitySignals(entry, { now, timeZone }).reasons.some(reason => reason.startsWith('valid-from-future:'))) return false
  if (automatic && entry.visibility === 'secret') return false
  return isDisclosureEligible(entry, { automatic, asked: false })
}

const isActive = (entry) => isMemoryEligible(entry)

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

// P1: fingerprints are admitted at cold load / successful write in state.js.
// Cache scope also carries binding/context/scene qualification; expiry still runs
// on every query, and a changed eligible count changes the corpus key immediately.
const lexicalCorpusCache = createBoundedCache({ name: 'lexicalCorpus', maxBytes: 96 * 1024 * 1024, maxEntries: 32, ttlMs: 60000 })
const derivedIndexRevisions = new WeakMap()
const derivedIndexSources = new WeakMap()
export function lexicalCacheStats() { return lexicalCorpusCache.stats() }

function lexicalCorpusFor(files, cacheKey, revision = null) {
  const key = cacheKey && revision ? JSON.stringify([cacheKey, revision, files.length]) : null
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

function localRecall(index, query, filter = () => true, { cacheKey = null, topK = null, libraryId } = {}) {
  const empty = files => ({ files, segments: [], resources: [], raw: null, parseWarning: null })
  const fileFor = id => {
    const entry = index.entries[id]
    return { name: id, description: entry?.title || '', content: String(entry?.content || ''), entry,
      strength: decayStrength(entry), createdAtIdentity: entry?.createdAt || null }
  }
  if (/^(?:g?mem)[-_][a-z0-9_-]+(?:\.md)?$/i.test(String(query || '').trim())) {
    const id = resolveEntryId(index, String(query).trim())
    const entry = index.entries[id]
    const file = entry ? fileFor(id) : null
    return empty(file && isActive(entry) && filter(file) ? [{ ...file, lexical: 5 }] : [])
  }
  const root = derivedIndexSources.get(index) || index
  const rt = libraryId === undefined || recallLexicalMode() === 'includes' ? null : getRtQueryView({
    index: root, libraryId, cacheKey,
    isVisible: (entry, id) => Object.hasOwn(index.entries, id) && isActive(entry) && filter({ name: id, entry }),
  })
  if (!rt?.view || !tokenize(query).length) {
    const result = localRecallSource(index, query, filter, { cacheKey, topK })
    if (rt?.fallback) result.errors = [`derived recall fallback: ${rt.fallback}`]
    return result
  }
  const tokens = tokenize(query)
  const ranked = rt.view.score(tokens)
  const topic = dominanceQuery(query)
  const evidence = topic !== String(query || '') ? rt.view.score(tokenize(topic)) : ranked
  const evidenceById = new Map(evidence.hits.map(hit => [hit.id, hit.score]))
  const queryDates = String(query || '').match(/\d{4}-\d{2}-\d{2}/g) || []
  const lexicalById = new Map(ranked.hits.map(hit => [hit.id, hit.score]))
  const dateIds = new Set(queryDates.flatMap(date => rt.dates.get(date) || []))
  const best = ranked.hits.reduce((max, hit) => Math.max(max, hit.score), 0)
  const dateOnly = best > 0 ? best / DATE_ONLY_RATIO : 1
  const ids = new Set([...lexicalById.keys(), ...dateIds])
  const ordered = [...ids].map(id => ({ ...fileFor(id), lexicalEvidence: evidenceById.get(id) || 0,
    lexical: lexicalById.has(id) ? lexicalById.get(id) * (dateIds.has(id) ? DATE_MATCH_FACTOR : 1) : dateOnly }))
    .sort((a, b) => b.lexical - a.lexical || byUpdatedDesc(a, b))
  const result = empty(ordered)
  const fallbackCodes = [...new Set([ranked.fallback, evidence.fallback].filter(Boolean))]
  if (rt.mode === 'shadow') {
    const source = localRecallSource(index, query, filter, { cacheKey, topK })
    const errors = fallbackCodes.map(code => `derived recall fallback: ${code}`)
    if (!noteRtComparison(source.files, ordered)) errors.push('derived recall RT_SHADOW_MISMATCH; source result retained')
    if (errors.length) source.errors = errors
    return source
  }
  if (fallbackCodes.length) result.errors = fallbackCodes.map(code => `derived recall fallback: ${code}`)
  result.rt = { backend: ranked.backend, candidates: ranked.hits.length }
  return result
}

function localRecallSource(index, query, filter = () => true, { cacheKey = null, topK = null } = {}) {
  // Keep the source oracle independent of the disposable index without holding
  // a second large corpus. Its N/df/totalLen still cover every eligible entry.
  if (recallLexicalMode() !== 'includes' && Object.keys(index.entries || {}).length > 2048 && tokenize(query).length) {
    const queryDates = String(query || '').match(/\d{4}-\d{2}-\d{2}/g) || []
    const tokens = tokenize(query)
    const topic = dominanceQuery(query)
    const evidenceTokens = topic !== String(query || '') ? tokenize(topic) : tokens
    const ids = Object.keys(index.entries).filter(id => isActive(index.entries[id]) && filter({ name: id, entry: index.entries[id] }))
    const source = { index, revision: indexReadRevision(index) || derivedIndexRevisions.get(index) || 'source-oracle' }
    const view = createQueryView(source, { visibleIds: ids })
    const data = view.queryPostings([...new Set([...tokens, ...evidenceTokens])])
    const scored = new Map()
    let best = 0
    for (const [id, doc] of data.docs) {
      const lexical = bm25(tokens, doc, data.corpus)
      best = Math.max(best, lexical)
      if (lexical > 0) scored.set(id, { lexical, lexicalEvidence: bm25(evidenceTokens, doc, data.corpus) })
    }
    const dateOnly = best > 0 ? best / DATE_ONLY_RATIO : 1
    const files = []
    for (const id of ids) {
      const entry = index.entries[id]
      const match = scored.get(id)
      const dateMatch = Boolean(entry.absolute_date && queryDates.includes(entry.absolute_date))
      if (!match && !dateMatch) continue
      const evidence = match?.lexicalEvidence ?? (data.docs.has(id) ? bm25(evidenceTokens, data.docs.get(id), data.corpus) : 0)
      files.push({ name: id, description: entry.title || '', content: String(entry.content || ''), entry,
        strength: decayStrength(entry), createdAtIdentity: entry.createdAt || null, lexicalEvidence: evidence,
        lexical: match ? match.lexical * (dateMatch ? DATE_MATCH_FACTOR : 1) : dateOnly })
    }
    files.sort((a, b) => b.lexical - a.lexical || byUpdatedDesc(a, b))
    return { files, segments: [], resources: [], raw: null, parseWarning: null }
  }
  const files = localIndexFiles(index).filter((file) => isActive(file.entry) && filter(file))
  if (/^(?:g?mem)[-_][a-z0-9_-]+(?:\.md)?$/i.test(String(query || '').trim())) {
    const id = resolveEntryId(index, String(query).trim())
    return { files: files.filter(file => file.name === id).map(file => ({ ...file, lexical: 5 })), segments: [], resources: [], raw: null, parseWarning: null }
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
  const tokens = tokenize(query)
  if (tokens.length === 0) {
    return { files: files.sort(byUpdatedDesc).slice(0, emptyQueryLimit(topK)), segments: [], resources: [], raw: null, parseWarning: null }
  }
  const corpus = lexicalCorpusFor(files, cacheKey, indexReadRevision(index) || derivedIndexRevisions.get(index))
  const evidenceTokens = evidenceChanged ? tokenize(topic) : null
  // The date boost came over from the includes scorer unchanged (+4), where it shared
  // a ruler with "title matches = 4". BM25 has no upper bound and its IDF depends on
  // the library (about 2.7 at N=21/df=1, a typical hit scoring 2-5), so an additive +4
  // could put an unrelated meeting note stamped with the queried date above the
  // document that actually described the work — and it pulled entries with no lexical
  // hit at all past the `lexical > 0` filter below, spending candidate slots on them.
  const scored = files.map((file) => {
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
export function fuseRecallCandidates({ local = [], semantic = [], index, limit = HYBRID_CANDIDATE_MIN, automatic = false, disclosureAsked = false, speakerFilter = null, sessionId = null, now = Date.now(), route = 'vector-rrf' } = {}) {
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
    if (!isMemoryEligible(entry, { automatic, now })) return null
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
      const twin = picked.find((accepted) => similarTexts(textOf(item), textOf(accepted)) >= DUP_DICE)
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
  const add = (item) => {
    const current = merged.get(item.id) || { id: item.id, entry: item.entry, file: item.file, rrf: 0, bestRank: Infinity, localRank: null, semanticRank: null, semanticScore: null, routes: [], mergedTogether: [] }
    current.rrf += 1 / (HYBRID_RRF_K + item.rank)
    current.bestRank = Math.min(current.bestRank, item.rank)
    if (item.route === 'local') current.localRank = item.rank
    else {
      current.semanticRank = item.rank
      // R4：引擎命中自带原始相似度时透传，跨库融合才有可比分数；缺失保持 null，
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
    const host = hosts.find((kept) => similarTexts(textOfRow(row), textOfRow(kept)) >= DUP_DICE)
    if (host) {
      host.file = inheritLexicalEvidence(host.file, row.file)
      host.localRank = Math.min(host.localRank ?? Infinity, row.localRank ?? Infinity)
      host.semanticRank = Math.min(host.semanticRank ?? Infinity, row.semanticRank ?? Infinity)
      if (!Number.isFinite(host.localRank)) host.localRank = null
      if (!Number.isFinite(host.semanticRank)) host.semanticRank = null
      if (row.semanticScore !== null) host.semanticScore = Math.max(host.semanticScore ?? -Infinity, row.semanticScore)
      host.routes = [...new Set([...host.routes, ...row.routes])]
      host.bestRank = Math.min(host.bestRank, row.bestRank)
      host.rrf = (host.localRank === null ? 0 : 1 / (HYBRID_RRF_K + host.localRank))
        + (host.semanticRank === null ? 0 : 1 / (HYBRID_RRF_K + host.semanticRank))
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

// The retrieval component of recallScore: a fused file carries its own normalised
// RRF share; falling back to the old rank decay keeps every lexical caller
// byte-for-byte compatible. Shared with the retrieval-floor cut so the two can
// never disagree about what "retrieval" means.
function retrievalShare(file, rank) {
  const fused = Number(file?.retrievalScore)
  return Number.isFinite(fused) ? Math.max(0, Math.min(1, fused)) : 1 / (rank + 1)
}

// Human-like recall ordering. Retrieval answers first (semantic match is still
// the primary signal, which is why it stays a rank decay), then these biases
// re-order within that set:
//   · mood-congruent  — a sad present state pulls up sad memories
//   · peak-end        — emotionally strong moments and the newest ones stand out
//   · primacy         — the earliest memories of a library stay easy to reach
// Every factor is bounded so no bias can outrank a good semantic hit by luck.
function recallScore(file, rank, context) {
  const entry = file.entry || {}
  const retrieval = retrievalShare(file, rank)
  const strengthTerm = 0.6 + 0.4 * file.strength
  const marginal = entry.marginalized ? 0.35 : 1

  // Fading affect bias: what pulls is the tint the memory still carries today, not
  // the one it was written with. Old grievances quieten down; old fondness does not.
  //
  // Two paths, one decision: when both sides carry a composition, compare the
  // compositions (how much of the present shape the memory shares). Otherwise fall
  // back to the legacy signed-valence congruence. Entries written before this model
  // existed have no composition and must keep working unchanged.
  const moodBias = !context.moodEnabled
    ? 1
    : (context.emotion && entry.emotion
      ? 1 + 0.3 * affectFadeFactor(entry, context.now) * (2 * overlap(entry.emotion, context.emotion) - 1)
      : 1 + 0.3 * moodCongruence(fadedValence(entry, context.now), context.moodValence))
  const peak = entry.peak === true ? 1 : Math.max(0, Number(entry.arousal || 0))
  const end = context.lastCreatedAt && file.createdAtIdentity === context.lastCreatedAt ? 1 : 0
  const peakEnd = 1 + 0.25 * Math.max(peak, end)
  const primacy = context.firstCreatedAt && file.createdAtIdentity === context.firstCreatedAt ? 1.2 : 1
  // Arousal narrows recall: a charged present pulls up the charged memories, a calm
  // one favours the quiet ones. Same family as mood-congruence but on intensity rather
  // than valence, which is why it is bounded tighter (+-16%) and rides on the same
  // "there is a mood worth using" gate. peakEnd below asks "was this moment loud?";
  // this asks "does its loudness match the room right now?" — different questions that
  // only look like duplicates.
  const arousalTerm = context.moodEnabled ? arousalBias(entry, context) : 1
  // Dominance asks a third question: who was steering. Two equally sad memories pull
  // differently depending on whether the present state is "I can fix this" or "nothing
  // I do matters". Bounded to +-10% so it can only reorder near-ties.
  const dominanceTerm = context.moodEnabled ? dominanceBias(entry.dominance, context.dominance) : 1
  // An open loop is an unfinished thread — a promise, a question, a plan nobody
  // closed. Those are what a person brings up unprompted, so they get a nudge and not
  // a trump card: 1.25 still loses to a clearly better semantic hit.
  const openLoopBias = entry.openLoop ? 1.25 : 1
  const habituation = habituationFactor(entry, context.now)
  // Fact-level dedup down-weight . A near-copy that arrived
  // later is tagged duplicateOf at write time; without this factor the copy would
  // ride the same touch/decay loop as the original and could outlive it in rank —
  // the "duplicates age better than the truth" loop this closes.
  const duplicateFactor = entry.duplicateOf ? 0.7 : 1
  // A date explicitly named in the query is a strong signal; boost it modestly so
  // semantic relevance still determines the ranking.
  const temporalFactor = Array.isArray(context.queryDates) && entry.absolute_date
    && context.queryDates.includes(entry.absolute_date) ? 1.35 : 1

  return retrieval * strengthTerm * marginal * moodBias * peakEnd * primacy * openLoopBias * habituation * arousalTerm * dominanceTerm * duplicateFactor * temporalFactor
}

/**
 * How much of a memory's original tint is still there, 0..1.
 *
 * Same curve as `fadedValence`, but returned as a bare factor so the composition path
 * applies the *fading* to the whole comparison instead of decaying the shares (shares
 * sum to 1, so decaying them proportionally would change nothing).
 */
function affectFadeFactor(entry, now = Date.now()) {
  const valence = entry.emotion ? derivedValence(entry.emotion) : Number(entry.moodValence || 0)
  if (!valence) return 0
  const updated = Date.parse(entry.updatedAt || entry.createdAt || '') || now
  const days = Math.max(0, (now - updated) / 86_400_000)
  const halfLife = valence < 0 ? FAB_HALF_LIFE_DAYS.negative : FAB_HALF_LIFE_DAYS.positive
  return Math.pow(0.5, days / halfLife)
}

/**
 * How well a memory's emotional intensity fits the present state.
 *
 * drive = present arousal above/below the resting baseline. intensity = how charged the
 * memory itself was written (peak flags, stored arousal, or a strong valence as proxy).
 * Both are pushed to [-0.5, 0.5] before multiplying, so the factor stays within
 * 0.84..1.16 and can never outrank a semantic hit — it only reorders near-ties.
 */
function arousalBias(entry, context) {
  const present = Number(context.arousal == null ? BASE_AROUSAL : context.arousal)
  const drive = Math.max(-0.35, Math.min(0.65, present - BASE_AROUSAL))
  // A composed entry can be *very* angry while its legacy valence projection looks
  // mild, so the largest share counts as intensity alongside the stored arousal.
  const intensity = Math.max(
    entry.peak === true ? 1 : 0,
    Math.min(1, Math.max(0, Number(entry.arousal || 0))),
    Math.min(1, maxShare(entry.emotion)),
    Math.min(1, Math.abs(Number(entry.moodValence || 0)) * 0.8),
  )
  return 1 + 0.5 * drive * (intensity - 0.5)
}

/** How worn out a memory is; 1 = fresh, floor-bounded. */
function habituationFactor(entry, now = Date.now()) {
  const count = Number(entry?.injectCount || 0)
  if (!(count > 1)) return 1
  const last = Date.parse(entry?.lastInjectAt || '') || 0
  if (last && now - last > HABITUATION_WINDOW_MS) return 1
  // Edited since the last injection: it says something new, so the wear resets.
  const updated = Date.parse(entry?.updatedAt || '') || 0
  if (updated && last && updated > last) return 1
  return Math.max(HABITUATION_FLOOR, 1 - HABITUATION_STEP * (count - 1))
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
    ...context,
  }
  const eligible = (result.files || [])
    .filter((f) => isMemoryEligible(f.entry, { automatic: ctx.automatic, now: ctx.now, allowFaded: ctx.automatic !== true }))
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
  const normalEligible = ctx.automatic === true ? eligible : eligible.filter(f => f.entry?.status !== 'faded')
  const fadedEligible = ctx.automatic === true ? [] : eligible.filter(f => f.entry?.status === 'faded')
  const adjusted = result.files?.[0]?.fusion?.rawRetrievalScore === undefined ? null : applyLexicalDominance(normalEligible, 'eligible')
  const items = (adjusted?.files || normalEligible)
    .map((f, i) => ({ ...f, score: recallScore(f, i, ctx), retrieval: retrievalShare(f, i) }))
    .sort((a, b) => b.score - a.score)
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
      trace: { counts: { retrievedRows: result.files?.length || 0, ineligibleRows: (result.files?.length || 0) - eligible.length,
        qualifiedRows: strong.length, weakRows: items.length - strong.length,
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
    const fadedItems = fadedEligible
      .map((f, i) => ({ ...f, score: recallScore(f, i, ctx), retrieval: retrievalShare(f, i) }))
      .filter(item => item.retrieval >= SOFT_FADE_MIN_RELEVANCE || item.score >= SOFT_FADE_MIN_RELEVANCE)
      .sort((a, b) => b.score - a.score)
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
    trace: { counts: { retrievedRows: result.files?.length || 0, ineligibleRows: (result.files?.length || 0) - eligible.length,
      weakRows: items.length - strong.length, poolOmittedRows: strong.length - pool.length,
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
  // R4：跨库候选里同一个裸 id 可以是两条不同事实，文本/相似度缓存必须按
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
  // P0: a session-less port caller has no identity with which to read a secret.
  if (!sessionId && entry.visibility === 'secret') return false
  const scope = binding === undefined ? getSessionBinding(sessionId) : binding
  return contextVisible(entry.context, scope?.memoryContext)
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
  const quote = normalizeQuoteSpan(quoteSpan)
  const known = normalizeKnownBy(knownBy)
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
    const index = loadPrivateIndex(scope.libraryId)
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

  const index = loadPrivateIndex(scope.libraryId)
  const previousHabit = track === 'habit' && media.length
    ? Object.entries(index.entries).find(([, item]) => item.track === 'habit' && isMemoryEligible(item)
      && sameFactContext(item.context, memoryContext) && visibleToSession(item, memorySessionId(exec))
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
        && other.fact_key === requestedFactKey && sameFactContext(other.context, memoryContext)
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
      if (!sameFactContext(other.context, entry.context)) continue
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
    const pendingEntry = {
      ...entry,
      status: 'pending_review',
      reviewReason: 'near_duplicate',
      conflictingWith: duplicate ? duplicate.id : null,
      ...(duplicate ? { duplicateOf: duplicate.id } : {}),
    }
    await retryStoreWrite(() => updatePrivateIndex(scope.libraryId, (fresh) => {
      if (fresh.entries[id]) throw new Error('memory changed concurrently; retry')
      fresh.entries[id] = pendingEntry
    }))
    if (duplicate) {
      const diff = nearDuplicateDiff(
        `${visibleTarget?.title || ''} ${visibleTarget?.content || ''}`,
        `${entry.title || ''} ${entry.content || ''}`,
      )
      return {
        id,
        entry: pendingEntry,
        pending: true,
        deduped: true,
        existingId: duplicate.id,
        similarity: duplicate.similarity,
        hint: `库内已有一条几乎相同的记忆；新正文已暂存待复核（near_duplicate）。差异片段：${diff || '(无可见差异)'}。若确属两次独立观测，带 allowDuplicate=true 重写；要合并请改用 memu_private_update。`,
      }
    }
    return {
      id,
      entry: pendingEntry,
      pending: true,
      deduped: true,
      similarityBand: '0.90+',
      hint: '库内已有一条几乎相同的记忆，但它不在当前会话的可见范围内；新正文已暂存待复核（near_duplicate）。',
    }
  }
  if (duplicate && duplicate.similarity >= TOPIC_DICE) entry.duplicateOf = duplicate.id
  const payload = {
    recall_files: [{
      name: id,
      track: 'memory',
      description: clampText(entry.title, 180),
      content: String(content),
    }],
    resource: [],
    user: {},
  }
  // A held (pending_review) claim stays index-only: committing it to MemU now
  // would make a contested memory retrievable before anyone decided it. Accepting
  // the review later is what commits it (see resolveReview → privateUpdate).
  const route = engineRoute()
  const db = route !== 'lexical' && !conflict ? memoryDbPath(scope.libraryId) : null
  const commitOutcome = db
    ? await commitPrivatePayload({ payload, route, db, libraryId: scope.libraryId, id })
    : { result: { ok: true, backend: route, held: conflict ? true : undefined }, committedDb: null, warning: null }
  const result = commitOutcome.result
  try {
  if (commitOutcome.warning) entry.vectorPending = true
  else delete entry.vectorPending
  // 记下"这条进没进向量库"：只有真的带代际提交成功才写，冲突暂扣/降级都不写。
  // 之前没有任何字段能回答"哪条记忆进向量库了"，只能靠猜。
  if (route !== 'lexical' && !conflict && result?.ok !== false && !result?.parseWarning) {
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
    if (previousHabit && JSON.stringify(fresh.entries[id]) !== JSON.stringify(previousHabit[1])) throw new Error('habit changed concurrently; recall and retry')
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
  }))
  } catch (error) {
    if (commitOutcome.committedDb) await compensatePrivateCommit(error, { libraryId: scope.libraryId, id, route, db: commitOutcome.committedDb, expectedEntry: previousHabit?.[1] || null })
    throw error
  }
  if (!previousHabit) bumpStats(scope.libraryId, 'written')
  if (layer === 'must_remember' && pinSource === 'side_event') {
    consumeCue(sessionIdOf(exec), sideEventId)
  }
  // 这条写入带着字段证据（显式 conflicts_with / supersedes，或同 fact_key 配对）时，
  // 立即把确定性边同步到图上，不等下一次整理；失败只 warn，写入已经成功。
  if (relationId) {
    await refreshPrivateAutoLinks({ libraryId: scope.libraryId, sessionId: memorySession, ids: [id, relationId] })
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
        context: normalizeMemoryContext(item.context),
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
        ...(importBatchId ? { importedBundle: String(importBatchId) } : {}),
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
  if (route !== 'lexical') {
    try {
      await commit({
        payload: {
          recall_files: entries.map(({ id, entry }) => ({
            name: id,
            track: "memory",
            description: clampText(entry.title, 180),
            content: entry.content,
          })),
          resource: [],
          user: {},
        },
        route, db: memoryDbPath(libraryId),
      })
    } catch (error) {
      if (managed || isVectorStateError(error)) throw error
      engineWarning = String(error?.message || error)
    }
  }
  // 批量恢复与单条写入同口径：提交成功就在条目上落"已入向量库"戳，否则这些条目
  // 在向量计数（membership 的戳腿）里永远缺失。受管提交失败直接抛，不会走到这里。
  if (route !== 'lexical' && engineWarning === null) {
    const vector = activeEntryStamp(route)
    if (vector) for (const item of entries) item.entry.vector = vector
  }
  const idMap = Object.fromEntries(entries.filter(item => item.entry.importedFrom).map(item => [item.entry.importedFrom, item.id]))
  await retryStoreWrite(() => updatePrivateIndex(libraryId, (fresh) => {
    for (const { id, entry } of entries) {
      // The body stays in the index (that is what recall reads from); a restore that
      // dropped it would leave titles pointing at nothing.
      fresh.entries[id] = { ...entry, links: entry.links.map(link => ({ ...link, to: idMap[link.to] || link.to })), description: entry.description || clampText(entry.content, 180) }
    }
  }))
  bumpStats(libraryId, 'written', entries.length)
  return { imported: entries.length, ids: entries.map((item) => item.id), idMap, counts, examples, engineWarning }
}
// Cross-library recall. A library qualifies when at least one non-fork conversation
// bound to it shares the current domain and the folder policy allows private memory.
// Every source, including the bound library, uses the same entry-level domain gate.
// Exported because the lexicon reads the same scope (lib/lexicon-scope.js): one
// switch must not make memory cross-folder while the lexicon stays in one folder.
// ── 域隔离（§8.15 修订，1.4.6）────────────────────────────────────────────
// 隔离单位是**域**，不是库（文件夹）。四条判据全部收在这一个文件里，召回、逐条读取、
// 列表、记忆墙、词典都从这里取，免得五条链各写一份尺子。
//
//   * 同域：跨会话、跨文件夹共享。域隔离开启时不再要求先打开 crossLibraryRecall。
//   * 不同域：同文件夹也读不到——当前绑定库不再享受「主源不按域过滤」的豁免。
//   * mixed 单向宽：mixed 会话看得见 rp / coding / mixed，反过来不行。
//   * 无域存量：当通用（所有域可见）。升级只影响以后写入的条目，旧条目不重标。
//   * coding 额外按项目收窄：带 project:<name> 的按 cwd 匹配；没标签的条目归属它
//     所在库的文件夹，别的文件夹的编码会话读不到（rp / general 不做这一步）。
export const MIXED_WIDE_DOMAINS = new Set(['rp', 'coding', 'mixed'])

/** 域隔离开关：缺省（旧 state.json 没有这个键）按开启处理，1.4.6 起是默认口径。 */
export function domainIsolationEnabled(settings = getSettings()) {
  return settings?.domainIsolation !== false
}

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
function folderKey(value, reference = value) {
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
 */
export function projectEntryVisible(entry, { domain, binding = null, libraryId = null } = {}) {
  const narrowing = domain === 'coding' || (domain === 'mixed' && entry?.domain === 'coding')
  if (!narrowing) return true
  const entryDomain = entry?.domain || null
  if (entryDomain && entryDomain.startsWith('project:')) return true
  if (!libraryId || !binding?.libraryId || libraryId === binding.libraryId) return true
  const library = getLibrary(libraryId)
  return folderKey(library?.scopeKey) === folderKey(binding?.scopeKey)
}

/** 域 + 项目两道闸合起来：索引、条目过滤、记忆墙都调这一个。 */
export function entryInDomainScope(entry, scope) {
  return domainEntryVisible(entry, scope) && projectEntryVisible(entry, scope)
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
  derivedIndexSources.set(view, derivedIndexSources.get(index) || index)
  return view
}

// R4：进入统一语料前的资格门，与 privateWeighted 的过滤链同一套谓词。不可见
// 条目不能先占候选位再被丢弃，更不能进 BM25 语料改变 IDF 后影响可见条目的排序
// （侧信道）。secret 的自动排除已含在 isMemoryEligible({automatic}) 内。
function crossLibraryEligible(entry, { automatic, sessionId, binding, disclosureAsked, speakerFilter }) {
  return isMemoryEligible(entry, { automatic })
    && visibleToSession(entry, sessionId, binding)
    && isDisclosureEligible(entry, { automatic, asked: disclosureAsked })
    && speakerMatchesFilter(entry, speakerFilter)
}

// 资格标志进缓存 key：自动/显式的授权语料不同，共用 key 会让交替召回每次指纹失配重建。
function gateCacheSuffix({ automatic, disclosureAsked, speakerFilter, sessionId, binding }) {
  return JSON.stringify([Boolean(automatic), Boolean(disclosureAsked), speakerFilter ?? null, sessionId ?? null,
    binding?.memoryContext ?? null, binding?.sceneTime ?? null, binding?.scopeKey ?? null, binding?.domainOverride ?? binding?.domain ?? null,
    domainIsolationEnabled()])
}

// R4：跨库统一词法评分。文档身份是复合 [libraryId,id] key，两库同 id 是两份
// 文档而不是同一份；语料指纹含复合 id，任一成员库内容变化都会失效共享语料。
// 评分规则与 localRecall 的 BM25 分支一致（日期加成、证据分离、date-only 末位），
// 只是 IDF/avgdl 来自授权集合的统一语料，分数跨库可比。
function crossLibraryLexical(files, query, { cacheKey = null, revision = null, topK = null, rtSources = null } = {}) {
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
  if (rtSources) {
    const rtErrors = new Set()
    const evidenceTokens = evidenceChanged ? tokenize(topic) : null
    const needed = [...new Set([...tokens, ...(evidenceTokens || [])])]
    const collect = useOracle => {
      const df = new Map()
      const docs = new Map()
      const identities = new Map()
      let size = 0
      let totalLen = 0
      for (let sourcePosition = 0; sourcePosition < rtSources.length; sourcePosition++) {
        const source = rtSources[sourcePosition]
        const view = useOracle && source.oracle ? source.oracle : source.view
        const data = view.queryPostings(needed)
        if (data.fallback) rtErrors.add(`${source.libraryId}: ${data.fallback}`)
        size += data.corpus.size
        totalLen += data.totalLen
        for (const [term, count] of data.corpus.df) df.set(term, (df.get(term) || 0) + count)
        for (const [id, doc] of data.docs) {
          const key = JSON.stringify([source.libraryId ?? null, id])
          docs.set(key, doc)
          identities.set(key, { id, libraryId: source.libraryId, entry: source.index.entries[id], sourcePosition, order: doc.order })
        }
        // Dates are an independent legacy candidate source, including documents
        // with no query posting. They never alter N/df/avgdl or lexical evidence.
        for (const date of queryDates) for (const id of source.dates.get(date) || []) {
          const key = JSON.stringify([source.libraryId ?? null, id])
          if (!identities.has(key)) identities.set(key, {
            id, libraryId: source.libraryId, entry: source.index.entries[id], sourcePosition,
            order: source.orderOf(id),
          })
        }
      }
      const corpus = { size, avgdl: size ? totalLen / size : 0, df }
      const scored = []
      let best = 0
      for (const [key, identity] of identities) {
        const doc = docs.get(key)
        const lexical = doc ? bm25(tokens, doc, corpus) : 0
        best = Math.max(best, lexical)
        scored.push({ ...identity, lexical,
          lexicalEvidence: evidenceTokens && doc ? bm25(evidenceTokens, doc, corpus) : lexical,
          dateMatch: Boolean(identity.entry?.absolute_date && queryDates.includes(identity.entry.absolute_date)),
        })
      }
      const dateOnly = best > 0 ? best / DATE_ONLY_RATIO : 1
      return scored.map(row => ({ ...row, lexical: row.lexical > 0
        ? row.lexical * (row.dateMatch ? DATE_MATCH_FACTOR : 1) : row.dateMatch ? dateOnly : 0 }))
        .filter(row => row.lexical > 0)
        .sort((a, b) => b.lexical - a.lexical
          || String(b.entry?.updatedAt || b.entry?.createdAt || '').localeCompare(String(a.entry?.updatedAt || a.entry?.createdAt || ''))
          || a.sourcePosition - b.sourcePosition || a.order - b.order)
        .map(row => ({ name: row.id, libraryId: row.libraryId, entry: row.entry, description: row.entry?.title || '',
          content: String(row.entry?.content || ''), strength: decayStrength(row.entry), createdAtIdentity: row.entry?.createdAt || null,
          lexical: row.lexical, lexicalEvidence: row.lexicalEvidence }))
    }
    const actual = collect(false)
    const shadow = rtSources.find(source => source.mode === 'shadow' && source.controller)
    if (shadow) {
      const expected = collect(true)
      const comparisonRows = rows => rows.map(row => ({ id: JSON.stringify([row.libraryId ?? null, row.name]), score: row.lexical }))
      const expectedRows = comparisonRows(expected)
      const actualRows = comparisonRows(actual)
      const comparison = shadow.controller.compareFinal(expectedRows, actualRows)
      // Service counters also use composite identities; two libraries may share
      // a canonical memory ID without referring to the same fact.
      noteRtComparison(expectedRows.map(row => ({ name: row.id, lexical: row.score })),
        actualRows.map(row => ({ name: row.id, lexical: row.score })))
      const expectedEvidence = new Map(expected.map(row => [JSON.stringify([row.libraryId ?? null, row.name]), row.lexicalEvidence]))
      if (comparison.agreement !== 1 || comparison.scoreDifferences || !comparison.orderEqual
        || actual.some(row => expectedEvidence.get(JSON.stringify([row.libraryId ?? null, row.name])) !== row.lexicalEvidence)) {
        shadow.controller.invalidate('RT_SHADOW_MISMATCH')
        rtErrors.add(`${shadow.libraryId}: RT_SHADOW_MISMATCH`)
      }
      return { files: expected, mode: 'unified-bm25', errors: [...rtErrors] }
    }
    return { files: actual, mode: 'unified-bm25', errors: [...rtErrors] }
  }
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

// R4：跨库融合不再把各库榜单当同等投票（各库第一名同分会让弱外库首名挤掉强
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

async function recallCrossLibrary({ exec, sources, query, topK, route, byId, automatic, intent, retrieveImpl, domain, disclosureAsked = false, speakerFilter = null, binding = undefined }) {
  const sessionId = memorySessionId(exec)
  const gate = { automatic, sessionId, binding, disclosureAsked, speakerFilter }
  const rowKey = (libraryId, name) => JSON.stringify([libraryId ?? null, name])
  let rtSources = null
  const rtErrors = []
  if (route === 'lexical' && !byId && recallLexicalMode() !== 'includes' && tokenize(query).length) {
    const { getRtQueryView, rtMode } = await import('./rt-index-service.js')
    const candidates = sources.map(source => {
      const inDomain = privateDomainFilter({ domain, binding, libraryId: source.libraryId, primary: source.primary })
      const isVisible = entry => inDomain(entry) && crossLibraryEligible(entry, gate)
      const cacheKey = `cross:${source.primary ? 'primary' : domain || 'all'}:${gateCacheSuffix(gate)}`
      const context = getRtQueryView({ index: source.index, libraryId: source.libraryId, cacheKey, isVisible })
      if (context?.fallback) rtErrors.push(`${source.libraryId}: ${context.fallback}`)
      return { ...source, isVisible, context }
    })
    if (candidates.some(source => source.context?.view?.queryPostings)) {
      const { createQueryView } = await import('./rt-index/reader.js')
      rtSources = candidates.map(source => {
        const context = source.context
        const view = context?.view || createQueryView({ index: source.index, revision: indexReadRevision(source.index) || 'uncached-cross-library' }, { isVisible: source.isVisible })
        const dates = context?.dates || new Map()
        if (!context?.dates) for (const id of view.ids) {
          const date = source.index.entries[id].absolute_date
          if (date) { if (!dates.has(date)) dates.set(date, []); dates.get(date).push(id) }
        }
        return { libraryId: source.libraryId, index: source.index, view, dates, orderOf: view.orderOf,
          mode: context?.mode || rtMode(), controller: context?.controller || null,
          oracle: context?.view && context.mode === 'shadow'
            ? createQueryView(context.source, { visibleIds: view.ids }) : null,
        }
      })
    }
  }
  const lists = []
  for (const source of sources) {
    if (rtSources) { lists.push({ libraryId: source.libraryId, files: [] }); continue }
    const scoped = domainScopedIndex(source.index, { domain, binding, libraryId: source.libraryId, primary: source.primary })
    if (route === 'lexical' || byId) {
      // byId：这条 id 未必在每一本来源库里。单源时代遇不到，域隔离把同域库并进来
      // 之后就会——缺这本就跳过它，「别的库没有这条 id」不该把整次精确读取打成失败。
      const files = byId
        ? localRecallByExactId(scoped, query, { cacheKey: `lib:${source.libraryId}:${domain || 'all'}`, topK })
        : localIndexFiles(scoped).filter((file) => crossLibraryEligible(file.entry, gate))
      lists.push({ libraryId: source.libraryId, files: files.map((file) => ({ ...file, libraryId: source.libraryId })) })
      continue
    }
    const managed = await managedRecall({
      exec, index: scoped, sourceEmpty: Object.keys(source.index.entries || {}).length === 0,
      query, topK, libraryId: source.libraryId, automatic, intent, retrieveImpl, byId, domain, disclosureAsked, speakerFilter,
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
    errors: [...rtErrors, ...lists.flatMap((list) => (list.errors || []).map((error) => `${list.libraryId}: ${error}`))],
  }
  const primaryId = sources.find((source) => source.primary)?.libraryId || null
  if (byId) {
    // 精确 id 保留每个库自己的文档；本库优先只决定顺序，不丢外库同 id 事实。
    const files = lists.flatMap((list) => list.files)
      .map((file) => ({ ...file, retrievalScore: 1, fusion: { rawRetrievalScore: 1, crossLibraryLexical: 'exact-id' } }))
      .sort((a, b) => (a.libraryId === primaryId ? 0 : 1) - (b.libraryId === primaryId ? 0 : 1))
    return { ...base, files, fusion: { crossLibraryLexical: 'exact-id' } }
  }
  if (route === 'lexical') {
    const cacheKey = `cross:${sources.map((source) => source.libraryId).join('|')}:${domain || 'all'}:${gateCacheSuffix(gate)}`
    const revision = JSON.stringify(sources.map(source => indexReadRevision(source.index)))
    const unified = crossLibraryLexical(lists.flatMap((list) => list.files), query, { cacheKey, revision, topK, rtSources })
    if (unified.errors?.length) base.errors.push(...unified.errors)
    if (unified.mode === 'recency') {
      return { ...base, files: unified.files, fusion: { crossLibraryLexical: 'recency' } }
    }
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
  const fusedRows = [...rows.values()].map((row) => {
    const lex = lexicalRank.get(row.key)
    const sem = semanticRank.get(row.key)
    const rrf = (lex ? 1 / (HYBRID_RRF_K + lex) : 0) + (sem ? 1 / (HYBRID_RRF_K + sem) : 0)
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
  const body = redactSecrets(readRtBody({ index, libraryId: source.libraryId, id: canonical }))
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
  return structuredClone(await privateRecallImpl(args))
}

async function privateRecallImpl({ exec, libraryId: explicitLibraryId, includeLexicon = true, query, topK, relevanceThreshold, purpose = 'explicit', excludedRefs = [], retrieveImpl = retrieve }) {
  const binding = peekBinding(exec)
  // 绑定是会话级的：没有会话就没有默认库，必须显式给 libraryId。这条口子是给
  // 无宿主调用方（MCP server / 脚本 / 移植适配器）留的，宿主内的行为一字不变。
  if (!binding && !explicitLibraryId) throw new Error('no bound session')
  // scope 是下游唯一的取数口径：有会话时就是原 binding（逐字等价），无会话时是
  // 只带库的最小只读 scope——跨库聚合、情绪、场景时间都退回中性值。
  const scope = binding ?? { libraryId: String(explicitLibraryId), sceneTime: null, mood: null, memoryOwnerSessionId: null }
  if (!scope.libraryId) throw new Error('this conversation has no memory library')
  assertScopeEnabled(binding)
  // 无会话路径没有 binding 可校验，必须自己确认库存在、且没有被文件夹策略关掉：
  // 否则一个拼错的 libraryId 会静默返回空结果（loadPrivateIndex 对未知库给空索引），
  // 既违反「召回为空必须留信号」，也绕过了用户在设置里关掉的那个开关。
  if (!binding) {
    const library = getLibrary(scope.libraryId)
    if (!library) throw new Error(`unknown library: ${scope.libraryId}`)
    assertLibraryEnabled(library)
  }
  const settings = getSettings()
  const threshold = recallThreshold(relevanceThreshold, purpose, settings)
  const byId = /^(?:g?mem)[-_][a-z0-9_-]+(?:\.md)?$/i.test(String(query || '').trim())
  // Resolve relative dates against this turn's logical sceneTime before recall.
  // Extract intent, dates, and entities together; intent controls candidate count and
  // filtering.
  const sceneAt = Number.isFinite(Date.parse(scope.sceneTime || '')) ? new Date(scope.sceneTime) : new Date()
  const recallIntent = detectQueryIntent(query, { now: sceneAt, timeZone: DEFAULT_TIME_ZONE })
  const decomposed = decomposeQuery(query, recallIntent, { now: sceneAt, timeZone: DEFAULT_TIME_ZONE })
  const queryDates = decomposed.dates
  const searchQuery = decomposed.expanded
  const route = effectiveVectorRoute(settings)
  const requested = Math.max(1, Math.min(20, Math.floor(Number(topK ?? settings.privateTopK) || 5)))
  let candidateK = intentTopK(recallIntent, requested)
  const wanted = requested
  const domain = domainOf(scope)
  // 跨库聚合只对会话成立：无会话时只读显式指定的那一个库（最小权限）。
  // 域隔离开启时这是「当前库 + 同域库」；关闭时回到 1.4.5 的 opt-in 跨库。
  const sources = (binding
    ? memorySourcesFor(binding, domain, settings)
    : [{ libraryId: scope.libraryId, primary: true }])
    .map((source) => ({ ...source, index: readPrivateIndex(source.libraryId) }))
  if (purpose === 'automatic') {
    const allowed = new Set(sources.map(source => source.libraryId))
    const excludedCount = excludedRefs.filter(ref => ref?.scope === 'private' && allowed.has(ref.libraryId)).length
    if (excludedCount) candidateK = Math.min(HYBRID_CANDIDATE_MAX, candidateK + excludedCount)
  }
  const generationAtStart = scopeGenerationOf(binding)
  // Single-source lexical scoring uses the same eligibility gate as the cross-library corpus.
  // `binding` rides along so the per-entry visibility check does not re-read state for
  // every candidate (一条 562 条记忆的库 = 226ms 的重复 loadState)。
  const gate = { automatic: purpose === 'automatic', sessionId: memorySessionId(exec),
    binding: bindingForSession(exec, binding, memorySessionId(exec)),
    disclosureAsked: recallIntent === 'boundary', speakerFilter: detectSpeakerQuery(query) }
  // The cross-library merge only
  // exists when another qualifying library is actually present.
  const retrievalStarted = performance.now()
  // 单源路径过去直接拿裸索引，等于给当前库开了「不按域过滤」的后门；这里补上同一道闸。
  const singleIndex = sources.length === 1
    ? domainScopedIndex(sources[0].index, { domain, binding, libraryId: sources[0].libraryId, primary: true })
    : null
  const result = sources.length === 1
    ? (route === 'lexical' || byId
      ? { ...localRecall(singleIndex, searchQuery, byId ? undefined : (file) => crossLibraryEligible(file.entry, gate), { libraryId: sources[0].libraryId, cacheKey: `lib:${sources[0].libraryId}:${gateCacheSuffix(gate)}`, topK: candidateK }), recallRoute: 'local' }
      : await managedRecall({ exec, index: singleIndex, sourceEmpty: Object.keys(singleIndex.entries || {}).length === 0,
        query: searchQuery, topK: candidateK, libraryId: sources[0].libraryId, ...gate, intent: managedVectorIntent(), retrieveImpl, byId, domain }))
    : await recallCrossLibrary({ exec, sources, query: searchQuery, topK: candidateK, route, byId, automatic: purpose === 'automatic', intent: managedVectorIntent(), retrieveImpl, domain, binding: gate.binding,
      disclosureAsked: recallIntent === 'boundary', speakerFilter: detectSpeakerQuery(query) })
  const retrievalMs = performance.now() - retrievalStarted
  if (binding && result.errors?.some(error => error.includes('RT_'))) {
    setRecallError(memorySessionId(exec), result.errors.join('; '))
  }
  const current = peekBinding(exec)
  // 无会话没有「中途换库」这回事（scope 是调用方给的常量），跳过这轮校验；
  // 有会话时保持原来的并发守卫。
  if (binding && (!current || current.libraryId !== scope.libraryId || scopeGenerationOf(current) !== generationAtStart)) throw new Error('memory scope changed during recall; retry')
  assertScopeEnabled(current)
  const index = readPrivateIndex(scope.libraryId)
  const indexByLibrary = new Map(sources.map((source) => [source.libraryId,
    domainScopedIndex(source.index, { domain, binding, libraryId: source.libraryId, primary: source.libraryId === scope.libraryId })]))
  // enrichFiles fills body/strength from one index; doing that against the bound
  // library would blank every foreign hit. Cross-library files already carry
  // their entry from the library that produced them.
  const enriched = sources.length === 1
    ? enrichFiles(result, index)
    : {
      files: result.files || [],
      segments: result.segments || [],
      resources: result.resources || [],
      raw: result.raw,
      parseWarning: result.parseWarning,
    }
  // enrichFiles rebuilds the result object; carry the route/error metadata across
  // so buildRecall can report a degraded semantic leg and the tool can warn.
  if (result?.recallRoute) enriched.recallRoute = result.recallRoute
  if (result?.errors) enriched.errors = result.errors.slice()
  if (result?.fusion) enriched.fusion = result.fusion
  if (result?.libraries) enriched.libraries = result.libraries.slice()
  const spans = sources.map(source => indexCreatedSpan(source.libraryId === scope.libraryId ? index : source.index))
  const span = {
    first: spans.map(item => item.first).filter(Boolean).sort()[0] || null,
    last: spans.map(item => item.last).filter(Boolean).sort().at(-1) || null,
  }
  enriched.files = enriched.files.map(file => observedFile(file, file.libraryId || scope.libraryId))
  const mood = moodDecay(scope.mood)
  const canRead = entry => isMemoryEligible(entry, { automatic: true }) && visibleToSession(entry, memorySessionId(exec))
    && isDisclosureEligible(entry, { automatic: true, asked: recallIntent === 'boundary' })
  const scored = privateWeighted(enriched, wanted, {
    // Three independent legs: a clear composition, an arousal away from rest, or a
    // clear sense of control. A null composition only closes the first one — a tense
    // room with no clear good/bad reading still changes which memories come up.
    moodEnabled: emotionActive({ emotion: mood.emotion, arousal: mood.arousal, dominance: mood.dominance }),
    moodValence: mood.valence,
    emotion: mood.emotion,
    arousal: mood.arousal,
    dominance: mood.dominance,
    firstCreatedAt: span.first,
    lastCreatedAt: span.last,
    relevanceThreshold: threshold,
    queryDates,
    intent: recallIntent,
    disclosureAsked: recallIntent === 'boundary',
    speakerFilter: detectSpeakerQuery(query),
    // The asking conversation's context is what memories are filtered against; the id is
    // only how that context is looked up.
    sessionId: memorySessionId(exec),
    automatic: purpose === 'automatic', excludedRefs, indexesByLibrary: indexByLibrary, canRead,
  })
  const paired = new Set(scored.files.map(file => JSON.stringify([file.libraryId || scope.libraryId, file.name])))
  const groupsByKey = new Map((scored.groups || []).map(group => [group.key, group]))
  const conflictPairs = []
  const pairKeys = new Set()
  for (const file of scored.files) {
    const group = groupsByKey.get(file.groupKey)
    const otherId = file.entry?.conflicts_with || (group?.conflict ? group.files.find(other => other.name !== file.name)?.name : null)
    if (!otherId) continue
    const owner = file.libraryId || scope.libraryId
    file.conflictPair = otherId
    file.conflictComplete = group ? group.complete : otherId !== file.name && paired.has(JSON.stringify([owner, otherId]))
    if (!file.conflictComplete) continue
    const key = JSON.stringify([owner, [file.name, otherId].sort()])
    if (pairKeys.has(key)) continue
    pairKeys.add(key)
    conflictPairs.push({ a: file.name, b: otherId, libraryId: owner })
  }
  if (conflictPairs.length) scored.conflictPairs = conflictPairs
  // Fact-level dedup observation . Fail-open signal, not
  // bookkeeping: without it a mistuned DUP_DICE silently eats real memories and
  // nobody can tell "recalled N" from "recalled N members of one fact".
  if (scored.dedup?.collapsed?.length) {
    const folded = scored.dedup.collapsed.reduce((n, group) => n + group.dropped.length, 0)
    record({
      kind: 'recall',
      scope: 'private',
      sessionId: memorySessionId(exec),
      libraryId: scope.libraryId,
      message: `去重折叠 ${folded} 条候选（${scored.dedup.clusterCount} 簇）`,
      detail: { collapsed: scored.dedup.collapsed, clusterCount: scored.dedup.clusterCount },
      refs: scored.dedup.collapsed.map((group) => group.kept).slice(0, 20),
    })
  }
  for (const file of scored.files || []) {
    const fileLibraryId = file.libraryId || scope.libraryId
    const fileIndex = indexByLibrary.get(fileLibraryId) || index
    file.ref ??= memoryRef({ scope: 'private', libraryId: fileLibraryId, id: file.name, entry: file.entry })
    if (file.entry?.attachments?.length) {
      file.entry = { ...file.entry, attachments: file.entry.attachments.map(item => {
        try { return { ...item, ...attachmentRefs(fileLibraryId, [{ sha256: item.sha256 }])[0] } } catch { return { ...item, missing: true } }
      }) }
    }
    try { file.related = recallRelations(fileLibraryId, fileIndex, file.name, memorySessionId(exec)) } catch { file.related = [] }
    if (file.conflictPair) {
      const other = fileIndex.entries[file.conflictPair]
      const available = Boolean(other && isMemoryEligible(other, { automatic: purpose === 'automatic' })
        && visibleToSession(other, memorySessionId(exec)) && isDisclosureEligible(other, { automatic: purpose === 'automatic', asked: recallIntent === 'boundary' }))
      file.related = [...file.related.filter(item => item.id !== file.conflictPair), {
        id: file.conflictPair, libraryId: fileLibraryId, kind: 'conflict', available,
        complete: file.conflictComplete, title: available ? other.title || '(untitled)' : '不可见或不可用版本',
      }]
    }
  }
  // Expand one hop over explicit links for person, event, or time clues, filling only
  // unused topK slots. Do not expand after the result is full; conflict pairs are
  // included earlier and do not consume this expansion allowance.
  const rankingSelectedRows = scored.groups ? scored.groups.reduce((sum, group) => sum + group.candidateRows, 0) : scored.files.length
  const conflictAddedRows = Math.max(0, scored.files.length - rankingSelectedRows)
  const expansionRoom = Math.max(0, Number(wanted) - (scored.groups?.length ?? scored.files.length))
  const expansionLimit = Math.min(recallIntent === 'entity' ? 3 : 2, expansionRoom)
  const knownIds = new Set(scored.files.map(file => JSON.stringify([file.libraryId || scope.libraryId, file.name])))
  const expanded = []
  let expandedGroups = 0
  // One hop is a guess: "the query hit this, and this is linked to it". A relation
  // whose retention has decayed below the floor is a guess about something the user
  // stopped caring about, and spending one of the two expansion seats on it costs a
  // memory that actually matched. The floor is deliberately low — this filters dead
  // edges, it does not rank friendships.
  const EXPANSION_RETENTION_FLOOR = 0.2
  if (purpose === 'automatic' && expansionLimit > 0) {
    const candidates = []
    const collected = new Set()
    for (const file of scored.files) {
      for (const link of file.related || []) {
        const libraryId = file.libraryId || scope.libraryId
        const key = JSON.stringify([libraryId, link?.id])
        if (!link?.id || link.missing || link.kind === 'conflict' || knownIds.has(key) || collected.has(key)) continue
        if (Number.isFinite(link.retention) && link.retention < EXPANSION_RETENTION_FLOOR) continue
        const entry = indexByLibrary.get(libraryId)?.entries[link.id]
        if (!entry || !canRead(entry)) continue
        collected.add(key)
        candidates.push({ name: link.id, libraryId, entry, score: file.score || groupsByKey.get(file.groupKey)?.score || 0,
          relatedTo: file.name, relationKind: link.kind || 'related' })
        if (candidates.length >= HYBRID_CANDIDATE_MAX) break
      }
      if (candidates.length >= HYBRID_CANDIDATE_MAX) break
    }
    const recent = recentRefMap(excludedRefs, 'private')
    for (const group of groupConflictCandidates(candidates, indexByLibrary, { scope: 'private', canRead })) {
      if (expandedGroups >= expansionLimit) break
      if (group.truncated || groupWasSeen(group, recent) || group.refs.some(ref => knownIds.has(JSON.stringify([ref.libraryId, ref.id])))) continue
      const root = group.files.find(file => file.relatedTo)
      for (const file of group.files) {
        file.relatedTo = root?.relatedTo || null
        file.relationKind = root?.relationKind || 'related'
        file.conflictComplete = group.complete
        knownIds.add(JSON.stringify([file.libraryId, file.name]))
        expanded.push({ from: file.relatedTo, to: file.name, libraryId: file.libraryId, kind: file.relationKind })
      }
      scored.groups.push(group)
      scored.files.push(...group.files)
      expandedGroups += 1
    }
  } else if (purpose !== 'automatic') {
    for (const file of scored.files.slice()) {
      if (expanded.length >= expansionLimit) break
      for (const link of file.related || []) {
        const fileLibraryId = file.libraryId || scope.libraryId
        const ref = JSON.stringify([fileLibraryId, link?.id])
        if (!link?.id || link.missing || link.kind === 'conflict' || knownIds.has(ref)) continue
        if (Number.isFinite(link.retention) && link.retention < EXPANSION_RETENTION_FLOOR) continue
        const fileIndex = indexByLibrary.get(fileLibraryId) || index
        const target = fileIndex.entries[link.id]
        if (!target) continue
        if (!isMemoryEligible(target, { automatic: false })) continue
        if (!visibleToSession(target, memorySessionId(exec)) || !isDisclosureEligible(target, { automatic: false, asked: recallIntent === 'boundary' })) continue
        knownIds.add(ref)
        scored.files.push({ name: link.id, libraryId: fileLibraryId, description: target.title || '', content: String(target.content || ''),
          entry: target, strength: decayStrength(target), createdAtIdentity: target.createdAt || null,
          relatedTo: file.name, relationKind: link.kind || 'related' })
        expanded.push({ from: file.name, to: link.id, kind: link.kind || 'related' })
        if (expanded.length >= expansionLimit) break
      }
    }
  }
  if (expanded.length) scored.expanded = expanded
  if (sources.length > 1) scored.libraries = sources.map((source) => source.libraryId)
  scored.trace.retrievalMs = retrievalMs
  scored.trace.request = { purpose, intent: recallIntent, requestedTopK: requested, candidateTopK: candidateK, maxGroups: purpose === 'automatic' ? wanted : null }
  scored.trace.counts.rankingSelectedRows = rankingSelectedRows
  scored.trace.counts.conflictAddedRows = conflictAddedRows
  scored.trace.counts.expandedRows = expanded.length
  scored.trace.counts.expandedGroups = expandedGroups
  scored.trace.counts.selectedRows = scored.files.length
  if (scored.groups) scored.trace.counts.selectedGroups = scored.groups.length
  for (const file of scored.files) file.ref ??= memoryRef({ scope: 'private', libraryId: file.libraryId || scope.libraryId, id: file.name, entry: file.entry })
  scored.refs = scored.files.map(file => file.ref)
  // The lexicon owns separate postings, privacy gates and <=2 slots; memory MMR is unchanged.
  let lexiconRecall
  try { if (includeLexicon) lexiconRecall = (await import('./lexicon-scope.js')).recallLexicon } catch (error) {
    scored.lexiconErrors = [`lexicon unavailable: ${error?.message || error}`]
  }
  const lexiconBinding = binding ? peekBinding(exec) : { ...scope, useGlobal: false, useLibrary: true }
  if (binding && (!lexiconBinding || lexiconBinding.libraryId !== scope.libraryId
    || scopeGenerationOf(lexiconBinding) !== generationAtStart)) throw new Error('memory scope changed during recall; retry')
  scored.lexicon = []
  if (lexiconRecall) {
    try {
      const recalled = lexiconRecall(lexiconBinding, query, { automatic: purpose === 'automatic' || !binding })
      scored.lexicon = recalled.lexicon
      if (recalled.errors.length) scored.lexiconErrors = recalled.errors
    } catch (error) { scored.lexiconErrors = [`lexicon recall failed: ${error?.message || error}`] }
  }
  if (scored.lexiconErrors?.length) {
    warn(`lexicon recall degraded (fail-open): ${scored.lexiconErrors.join('; ')}`)
    if (binding) setRecallError(memorySessionId(exec), scored.lexiconErrors.join('; '))
  }
  // Account the final delivered set, including one-hop expansion, in its owning libraries.
  const recalledByLibrary = new Map()
  for (const file of scored.files) {
    const libraryId = file.libraryId || scope.libraryId
    if (!recalledByLibrary.has(libraryId)) recalledByLibrary.set(libraryId, new Set())
    recalledByLibrary.get(libraryId).add(file.name)
  }
  for (const [libraryId, ids] of recalledByLibrary) {
    if (purpose !== 'automatic') touchAccessMany({ libraryId, ids: [...ids] })
    bumpStats(libraryId, 'recalled', ids.size)
  }
  return scored
}

async function privateListRaw({ exec, libraryId, preferIndex = false, restricted = false }) {
  const scope = resolveLibrary({ exec, libraryId, readOnly: true })
  if (scope.binding) assertScopeEnabled(scope.binding)
  const index = readPrivateIndex(scope.libraryId)
  const viewSessionId = sessionIdOf(exec) ? memorySessionId(exec) : null
  // 每条记忆都重查一次 binding 会把跨库列表拖到 250ms（562 条 ≈ 226ms）；这里已经
  // 从 resolveLibrary 拿到了同一条 binding，直接交给谓词。
  const viewBinding = bindingForSession(exec, scope.binding, viewSessionId)
  const inDomain = privateDomainFilter({ binding: scope.binding, libraryId: scope.libraryId })
  const allowed = (entry) => inDomain(entry) && ((!viewSessionId && !restricted)
    || (!!entry && isMemoryEligible(entry) && visibleToSession(entry, viewSessionId, viewBinding)))
  const settings = getSettings()
  // The sidebar list follows the same scope as recall when the setting is on.
  // An explicit libraryId is the browser's library selector and must stay
  // single-library, or "which library am I looking at" stops having an answer.
  const crossSources = !libraryId && scope.binding
    ? memorySourcesFor(scope.binding, domainOf(scope.binding), settings)
    : null
  if (crossSources && crossSources.length > 1) {
    const libraries = []
    const files = []
    // `getLibrary` 是 `loadState()` + 一次对象展开：放进逐条循环里就是每条记忆都
    // 重读一次 state（真机 800 条 ≈ 160ms，侧栏首屏的大头）。库名在一条来源里是常量，
    // 提到来源层查一次。
    const domain = domainOf(scope.binding)
    for (const source of crossSources) {
      const sourceIndex = source.libraryId === scope.libraryId ? index : readPrivateIndex(source.libraryId)
      const scoped = domainScopedIndex(sourceIndex, { domain, binding: scope.binding, libraryId: source.libraryId, primary: source.primary })
      const libraryName = getLibrary(source.libraryId)?.name || source.libraryId
      for (const file of localIndexFiles(scoped)) {
        if (!allowed(file.entry)) continue
        files.push({
          name: file.name,
          description: file.description,
          content: file.content,
          entry: file.entry,
          libraryId: source.libraryId,
          libraryName,
        })
      }
      libraries.push({ id: source.libraryId, name: libraryName })
    }
    files.sort((a, b) => String(b.entry?.updatedAt || b.entry?.createdAt || '').localeCompare(String(a.entry?.updatedAt || a.entry?.createdAt || ''))
      || a.name.localeCompare(b.name))
    return {
      libraryId: scope.libraryId,
      libraries,
      source: 'index',
      warning: null,
      files,
      raw: null,
      parseWarning: null,
    }
  }
  // UI 列表直接读索引：索引是权威，引擎只是一面镜子。走引擎意味着起 Python 和
  // embedding worker startup can delay a simple refresh after archive or restore.
  const route = preferIndex ? 'lexical' : engineRoute()
  // 引擎没有可用代际时列表照样能从索引给出答案，但必须说清为什么这里没有向量：
  // 静默返回"空库"曾被当成"记忆丢了"。
  const warning = !preferIndex && effectiveVectorRoute() !== 'lexical' && route === 'lexical'
    ? '本地向量未激活（只有 requested，尚未建成 active 代际）；以下列表来自索引，向量库为空'
    : null
  if (route === 'lexical') {
    return {
      libraryId: scope.libraryId,
      source: 'index',
      warning,
      files: localIndexFiles(index).filter(file => allowed(file.entry)).map((file) => ({
        name: file.name,
        description: file.description,
        content: file.content,
        entry: file.entry,
      })),
      raw: null,
      parseWarning: null,
    }
  }
  const result = await listFiles({ route, db: memoryDbPath(scope.libraryId) })
  const files = Array.isArray(result?.recall_files) ? result.recall_files : []
  return {
    libraryId: scope.libraryId,
    source: 'engine',
    warning: null,
    files: files.filter(file => allowed(index.entries[file.name])).map((file) => ({
      ...file,
      entry: index.entries[file.name] || null,
      content: String(index.entries[file.name]?.content || ''),
    })),
    raw: result?.raw,
    parseWarning: result?.parseWarning,
  }
}

/** 分页只切返回值；不传 limit 保持全量（现有 UI/RPC 调用方行为不变）。 */
export async function privateList({ exec, libraryId, preferIndex = false, limit = null, offset = 0, restricted = false, snapshotRevision = null, status = null, domain = null, query = '' }) {
  if (preferIndex || engineRoute() === 'lexical') {
    const scope = resolveLibrary({ exec, libraryId, readOnly: true })
    if (scope.binding) assertScopeEnabled(scope.binding)
    const viewSessionId = sessionIdOf(exec) ? memorySessionId(exec) : null
    const viewBinding = bindingForSession(exec, scope.binding, viewSessionId) ?? getSessionBinding(viewSessionId)
    const currentDomain = domainOf(scope.binding)
    const cross = !libraryId && scope.binding
      ? memorySourcesFor(scope.binding, currentDomain) : [{ libraryId: scope.libraryId, primary: true }]
    const isolateDomain = domainIsolationEnabled()
    const sources = cross.map(source => ({ ...source, scope: 'private', index: readPrivateIndex(source.libraryId) }))
    const page = pageIndexSources({ sources, limit, offset, snapshotRevision, status, domain, query,
      viewKey: JSON.stringify(['privateList', viewSessionId, viewBinding?.memoryContext, scope.binding?.scopeKey, restricted, currentDomain, isolateDomain]),
      filter: (entry, source) => (isolateDomain
        ? entryInDomainScope(entry, { domain: currentDomain, binding: scope.binding, libraryId: source.libraryId, primary: source.primary === true })
        : (source.primary || !entry.domain || entry.domain === currentDomain))
        && ((!viewSessionId && !restricted) || (isMemoryEligible(entry) && visibleToSession(entry, viewSessionId, viewBinding))),
    })
    const names = new Map(sources.map(source => [source.libraryId, getLibrary(source.libraryId)?.name || source.libraryId]))
    const multi = sources.length > 1
    return {
      libraryId: scope.libraryId, source: 'index',
      warning: !preferIndex && effectiveVectorRoute() !== 'lexical'
        ? '本地向量未激活（只有 requested，尚未建成 active 代际）；以下列表来自索引，向量库为空' : null,
      ...(multi ? { libraries: sources.map(source => ({ id: source.libraryId, name: names.get(source.libraryId) })) } : {}),
      total: page.total, offset: page.offset, snapshotRevision: page.snapshotRevision, domains: page.domains, counts: page.counts,
      summary: page.summary,
      files: structuredClone(page.rows.map(({ id, source, entry }) => ({ name: id, description: entry.title || '', content: String(entry.content || ''), entry,
        ...(multi ? { libraryId: source.libraryId, libraryName: names.get(source.libraryId) } : {}),
      }))), raw: null, parseWarning: null,
    }
  }
  const result = await privateListRaw({ exec, libraryId, preferIndex, restricted })
  const files = Array.isArray(result.files) ? result.files : []
  const total = files.length
  const start = Math.max(0, Math.floor(Number(offset) || 0))
  const size = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : null
  return {
    ...result,
    total,
    offset: start,
    files: structuredClone(size ? files.slice(start, start + size) : files),
  }
}

// Observational access/injection/vector bookkeeping must not invalidate a review.
const MEMORY_OBSERVATION_FIELDS = new Set(['injectCount', 'lastInjectAt', 'lastAccessAt', 'accessCount', 'vector', 'vectorPending'])

/** Stable business-content revision shared by maintenance readers and writers. */
export function memoryEntryRevision(entry) {
  const canonical = (value, root = false) => {
    if (Array.isArray(value)) return value.map(item => canonical(item))
    if (!value || typeof value !== 'object') return value
    return Object.fromEntries(Object.keys(value).sort()
      .filter(key => !root || !MEMORY_OBSERVATION_FIELDS.has(key))
      .map(key => [key, canonical(value[key])]))
  }
  return crypto.createHash('sha256').update(JSON.stringify(canonical(entry ?? null, true))).digest('hex')
}

function assertMemoryEntryRevision(entry, expectedRevision) {
  if (expectedRevision === undefined) return
  if (typeof expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(expectedRevision)) throw new Error('expectedRevision must be a memory entry revision')
  if (memoryEntryRevision(entry) !== expectedRevision) {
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
  const nextContext = context === undefined ? entry.context : normalizeMemoryContext(context)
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
    const conflict = findConflict(visibleOthers, { ...entry, title: nextTitle, content: nextContent ?? entry.content })
    if (conflict) {
      const pendingId = await holdRejectedDraft({ libraryId: scope.libraryId, id: id_, index, entry,
        draft: { ...entry, title: nextTitle, content: nextContent ?? entry.content, context: nextContext }, operation: 'update',
        duplicateId: conflict.id, reviewReason: 'conflict', exec, scene, expectedScopeGeneration: scopeGenerationOf(getSessionBinding(memorySession)) })
      throw draftRefusal(`content conflicts with ${conflict.id}; review the preserved draft`, pendingId)
    }
    text = `${nextTitle} ${nextContent ?? entry.content}`
    for (const [otherId, other] of Object.entries(allOthers)) {
      // 与 remember 的门同一过滤集（isMemoryEligible + sameFactContext），再排除它原本的
      // duplicateOf 关系——那对条目是写入时就获准共存的，向它继续靠拢不该被拦。
      if (!isMemoryEligible(other)) continue
      if (otherId === entry.duplicateOf) continue
      if (!sameFactContext(other.context, nextContext)) continue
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
        draft: { ...entry, title: nextTitle, content: nextContent ?? entry.content, context: nextContext }, operation: 'update',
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
        draft: { ...entry, title: nextTitle, content: nextContent ?? entry.content, context: nextContext }, operation: 'update',
        duplicateId: duplicate.id, exec, scene, expectedScopeGeneration: scopeGenerationOf(getSessionBinding(memorySession)) })
      throw draftRefusal(`update refused: the rewritten text is nearly identical to ${duplicate.id} (dice ${duplicate.similarity.toFixed(2)}); differences: ${diff || '(none visible)'}; review the preserved draft`, pendingId)
    }
  }
  const route = engineRoute()
  const managed = route === 'managed-local'
  let committedDb = null
  let commitWarning = null
  let commitAttempted = false
  if ((nextContent !== undefined || managed) && entry.status !== 'pending_review' && status !== 'pending_review') {
    const payload = {
      recall_files: [{
        name: id_,
        track: entry.track || 'memory',
        description: clampText(title || entry.title || nextContent, 180),
        content: nextContent === undefined ? entry.content : nextContent,
      }],
      resource: [],
      user: {},
    }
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
    if (JSON.stringify(target) !== JSON.stringify(entry)) throw new Error('memory changed concurrently; reload and retry')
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
      const branch = branchId === null ? null : String(branchId).trim()
      if (branch !== null && (!branch || branch.length > 128)) throw new Error('branch_id must be a non-empty string up to 128 characters')
      if (branch) target.branch_id = branch
      else delete target.branch_id
    }
    if (knownBy !== undefined) {
      const known = normalizeKnownBy(knownBy)
      if (known && known.length) target.known_by = known
      else delete target.known_by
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
    // S1：改写正文等于产生一次新的说法；重算日期字段，旧日期没有依据就删掉。
    if (textChanged || absoluteDate !== undefined) {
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
      if (from) target.valid_from = from
      else delete target.valid_from
    }
    if (validTo !== undefined) {
      const to = dateOnlyField(validTo, 'valid_to')
      if (to) target.valid_to = to
      else delete target.valid_to
    }
    if (target.valid_from && target.valid_to && target.valid_from > target.valid_to) {
      throw new Error('valid_from must not be after valid_to')
    }
    if (context !== undefined) {
      const nextContext = normalizeMemoryContext(context)
      if (sessionIdOf(exec) && ['channelId', 'characterId', 'worldId', 'branchId'].some(key => (target.context?.[key] || '') !== (nextContext[key] || ''))) throw new Error('only the user can change a stored memory boundary')
      if (sessionIdOf(exec) && !contextVisible({ ...nextContext, knownBy: [] }, peekBinding(exec)?.memoryContext)) throw new Error('memory context is outside this conversation')
      target.context = nextContext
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
      if (!sameFactContext(other.context, next.context)) continue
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
        payload: { recall_files: [{ name: id, track: next.track || 'memory', description: clampText(next.title, 180), content: next.content }], resource: [], user: {} },
        route: reviewRoute,
        db: libraryId ? memoryDbPath(libraryId) : globalDbPath(),
      })
      // pending_review 从不提交，所以被接受的那一刻才第一次真正进向量库：补上戳，
      // 否则这条在向量计数里永远缺失。
      next.vector = activeEntryStamp(reviewRoute) || next.vector
    }
  }
  const mutate = fresh => {
    if (JSON.stringify(fresh.entries[id]) !== JSON.stringify(entry)
      || JSON.stringify(fresh.entries[entry.conflictingWith]) !== JSON.stringify(index.entries[entry.conflictingWith])) {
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
        previous.validTo = at
        next.supersedes = entry.conflictingWith
      }
      next.validFrom = at
      delete next.reviewReason
    }
    fresh.entries[id] = next
  }
  await retryStoreWrite(() => libraryId ? updatePrivateIndex(libraryId, mutate) : updateGlobalIndex(mutate))
  if (libraryId && action === 'reject') bumpStats(libraryId, 'archived')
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
      if (JSON.stringify(fresh.entries[id]) !== JSON.stringify(entry)) throw new Error('review changed; reload and retry')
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
    if (!sameFactContext(other.context, next.context)) continue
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
      payload: { recall_files: [{ name: id, track: next.track || 'memory', description: clampText(next.title, 180), content: next.content }], resource: [], user: {} },
      route: reviewRoute,
      db: globalDbPath(),
    })
    next.vector = activeEntryStamp(reviewRoute) || next.vector
  }
  // 单事务：§4.11 步骤 3c-6。merged 入索引、target superseded、sources archived、
  // rewire links、写 absorbSnapshot，然后清 pendingAbsorb/reviewReason/conflictingWith。
  await retryStoreWrite(() => updateGlobalIndex((fresh) => {
    if (JSON.stringify(fresh.entries[id]) !== JSON.stringify(entry)) throw new Error('review changed; reload and retry')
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
    candidates.push({ id, snapshot: JSON.stringify(entry) })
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
          if (JSON.stringify(current) !== candidate.snapshot) {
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
const DELETED_KEEP = 50
// A permanent delete keeps a short, local undo buffer. It is not an archive: the
// body must not live forever on disk or travel into backups. Entries without a
// usable deletedAt (or older than the TTL) are dropped on every read and write.
const DELETED_TTL_MS = 7 * 24 * 60 * 60 * 1000
function liveDeletedItems(items, now = Date.now()) {
  return Object.fromEntries(Object.entries(items || {}).filter(([, item]) => {
    const at = Date.parse(item?.deletedAt || '')
    return Number.isFinite(at) && now - at < DELETED_TTL_MS && item?.entry
  }))
}
function deletedStorePath(libraryId) {
  return path.join(indexDir(), `${libraryId}.deleted.json`)
}

function readDeletedStore(libraryId) {
  try {
    const value = readJson(deletedStorePath(libraryId), { items: {} })
    if (!value?.items || typeof value.items !== 'object' || Array.isArray(value.items)) return { items: {} }
    return { items: liveDeletedItems(value.items) }
  } catch {
    return { items: {} }
  }
}

function writeDeletedStore(libraryId, store) {
  const kept = Object.entries(liveDeletedItems(store.items))
    .sort((a, b) => String(a[1]?.deletedAt || '').localeCompare(String(b[1]?.deletedAt || '')) || a[0].localeCompare(b[0]))
    .slice(-DELETED_KEEP)
  writeJson(deletedStorePath(libraryId), { items: Object.fromEntries(kept) })
}

/** Sweep expired undo buffers across every library. Called by the startup
 *  sweep, so a library that is never deleted from still gets its stash cleaned. */
export function pruneDeletedStores({ now = Date.now() } = {}) {
  const result = { scanned: 0, removed: 0, failed: [] }
  let names = []
  try { names = fs.readdirSync(indexDir()).filter(name => name.endsWith('.deleted.json')) } catch { return result }
  for (const name of names) {
    const id = name.slice(0, -'.deleted.json'.length)
    try {
      const file = path.join(indexDir(), name)
      const raw = readJson(file, { items: {} })
      const before = Object.keys(raw?.items || {}).length
      const items = liveDeletedItems(raw?.items, now)
      result.scanned += 1
      result.removed += before - Object.keys(items).length
      if (before !== Object.keys(items).length) writeJson(file, { items })
    } catch (error) {
      result.failed.push({ libraryId: id, error: String(error?.message || error) })
    }
  }
  return result
}

/** Builds a read-only delete plan for the browser to preview. */
export function previewDelete({ exec, libraryId, id }) {
  const scope = resolveLibrary({ exec, libraryId, readOnly: true })
  const index = readPrivateIndex(scope.libraryId)
  const id_ = resolveEntryId(index, id)
  const entry = index.entries[id_]
  if (!entry) throw new Error(`unknown memory: ${id_}`)
  if (sessionIdOf(exec)) assertEntryAccess(entry, exec)
  const inboundLinks = Object.values(index.entries).filter((other) => other
    && (other.links || []).some((link) => link?.to === id_)).length
  const deletable = ['archived', 'suppressed', 'expired'].includes(entry.status)
  return {
    id: id_, libraryId: scope.libraryId, title: entry.title || '', status: entry.status,
    deletable,
    reason: deletable ? null : 'only archived memories can be deleted permanently; archive it first',
    attachments: Array.isArray(entry.attachments) ? entry.attachments.length : 0,
    inboundLinks,
    plan: { deleteFromIndex: true, forgetFromVector: engineRoute() !== 'lexical', cascadeLinks: inboundLinks },
  }
}

/** Restores the most recent permanently deleted version from the local stash. */
export async function restoreDeleted({ exec, libraryId, id }) {
  const scope = resolveLibrary({ exec, libraryId })
  if (scope.binding) assertScopeEnabled(scope.binding)
  const id_ = String(id || '').trim()
  if (!id_) throw new Error('memory id is required')
  return withManagedPrivateWrite(scope.libraryId, async () => {
    const store = readDeletedStore(scope.libraryId)
    const item = store.items[id_]
    if (!item?.entry) throw new Error('no deleted memory with that id')
    const index = loadPrivateIndex(scope.libraryId)
    if (index.entries[id_]) throw new Error('a memory with that id already exists')
    const route = engineRoute()
    const restored = {
      ...item.entry,
      status: 'active',
      restoredAt: stamp(),
      updatedAt: stamp(),
      ...(route !== 'lexical' ? { vectorPending: true } : {}),
    }
    await retryStoreWrite(() => updatePrivateIndex(scope.libraryId, (fresh) => {
      if (fresh.entries[id_]) throw new Error('memory id was restored concurrently; retry')
      fresh.entries[id_] = restored
    }))
    if (route !== 'lexical') {
      const outcome = await commitPrivatePayload({
        payload: {
          recall_files: [{ name: id_, track: restored.track || 'memory', description: clampText(restored.title, 180), content: restored.content }],
          resource: [], user: {},
        },
        route, db: memoryDbPath(scope.libraryId), libraryId: scope.libraryId, id: id_,
      })
      await retryStoreWrite(() => updatePrivateIndex(scope.libraryId, (fresh) => {
        const target = fresh.entries[id_]
        if (!target) return
        if (outcome.warning) target.vectorPending = true
        else {
          delete target.vectorPending
          const vector = activeEntryStamp(route)
          if (vector) target.vector = vector
        }
      }))
    }
    delete store.items[id_]
    try { writeDeletedStore(scope.libraryId, store) } catch (error) { warn(`restore deleted: stash rewrite skipped: ${error?.message || error}`) }
    record({ kind: 'write', scope: 'private', libraryId: scope.libraryId, message: '恢复已删除记忆 ' + id_, detail: { id: id_ }, refs: [id_] })
    return { id: id_, libraryId: scope.libraryId, entry: loadPrivateIndex(scope.libraryId).entries[id_] || restored }
  })
}

async function privateDeleteImpl({ exec, libraryId, id }) {
  const scope = resolveLibrary({ exec, libraryId })
  if (scope.binding) assertScopeEnabled(scope.binding)
  const index = readPrivateIndex(scope.libraryId)
  const id_ = resolveEntryId(index, id)
  const entry = index.entries[id_]
  assertEntryAccess(entry, exec)
  if (!entry) throw new Error(`unknown memory: ${id}`)
  if (!['archived', 'suppressed', 'expired'].includes(entry.status)) {
    throw new Error('only archived memories can be deleted permanently; archive it first')
  }
  const backend = engineRoute()
  let engine = null
  if (backend !== 'lexical') {
    engine = await forget({ route: backend, db: memoryDbPath(scope.libraryId), name: id_ })
  }
  prepareMemoryAttachmentDeletion(scope.libraryId, entry.attachments || [])
  await retryStoreWrite(() => updatePrivateIndex(scope.libraryId, (fresh) => {
    if (JSON.stringify(fresh.entries[id_]) !== JSON.stringify(entry)) throw new Error('memory changed during deletion; reload and retry')
    delete fresh.entries[id_]
    // Cascade: inbound edges live in *other* entries' links[], so dropping the
    // row without sweeping them leaves links that point at a memory nothing can
    // resolve any more (outbound links die with the row itself). In place, O(N
    // over links) — same style as the unlink mutator, no deep clone. Archived /
    // suppressed entries keep their links on purpose: only this permanent path
    // cascades, so archiving stays reversible.
    for (const other of Object.values(fresh.entries)) {
      if (Array.isArray(other.links) && other.links.some(link => link.to === id_)) {
        other.links = other.links.filter(link => link.to !== id_)
      }
      // duplicateOf is a soft penalty on one row that points at another. Without
      // this, permanently deleting the host leaves the copy paying ×0.7 forever
      // with no UI path to clear the dangling tag.
      if (other.duplicateOf === id_) delete other.duplicateOf
    }
  }))
  // New permanent deletes keep no body-bearing undo copy. Legacy stashes remain
  // readable only for deletes made by older builds.
  const store = readDeletedStore(scope.libraryId)
  if (store.items[id_]) {
    delete store.items[id_]
    writeDeletedStore(scope.libraryId, store)
  }
  const attachments = deleteMemoryAttachments(scope.libraryId, entry.attachments || [])
  // Collect entities this row was the last thing keeping alive. Cleanup after
  // the fact, not a correctness step: if it fails (lock contention, a store
  // another writer holds) the delete stands, and the startup sweep gets the
  // orphans on the next launch.
  try {
    pruneOrphanEntities(scope.libraryId)
  } catch (error) {
    warn(`orphan entity prune after permanent delete skipped: ${error?.message || error}`)
  }
  return { id: id_, libraryId: scope.libraryId, deleted: true, backend, engine, attachments }
}

/**
 * Taking a memory out of permanent memory is the model's own call. A person does
 * not stamp their own grief before letting something go, so the human gate that
 * used to live in the sidebar is gone; what replaces it is visibility after the
 * fact (`marginalReason` is shown in the sidebar) plus three guardrails: a real
 * reason, a per-conversation quota, and a cooldown.
 */
export function privateUnpin({ exec, id, exactId = false, reason }) {
  const sessionId = sessionIdOf(exec)
  const binding = sessionId ? getSessionBinding(sessionId) : null
  if (!binding) throw new Error('no bound session')
  assertScopeEnabled(binding)

  const text = String(reason || '').trim()
  if (text.replace(/\s/g, '').length < UNPIN_MIN_REASON) {
    throw new Error(`unpin needs a first-person reason of at least ${UNPIN_MIN_REASON} characters: what the blow was and why it can be let go now`)
  }

  const settings = getSettings()
  const budget = Math.max(1, Number(settings.unpinBudgetPerSession ?? 2))
  const cooldownMs = Math.max(0, Number(settings.unpinCooldownMinutes ?? 3)) * 60 * 1000
  const used = Number(binding.unpinCount || 0)
  if (used >= budget) {
    throw new Error(`unpin quota for this conversation is used up (${used}/${budget}); memories stay permanent`)
  }
  const lastAt = Date.parse(binding.lastUnpinAt || '') || 0
  const waitMs = lastAt + cooldownMs - Date.now()
  if (lastAt > 0 && waitMs > 0) {
    throw new Error(`unpin is on cooldown for another ${Math.ceil(waitMs / 1000)}s; do not reach for it in the middle of the same feeling`)
  }

  let resolvedId = id
  const updated = updatePrivateIndex(binding.libraryId, (index) => {
    const entryId = resolveEntryId(index, id, exactId)
    resolvedId = entryId
    const entry = index.entries[entryId]
    assertEntryAccess(entry, exec)
    if (entry.layer !== 'must_remember') throw new Error('memory is not in must_remember')
    entry.layer = 'long_term'
    entry.marginalized = true
    entry.marginalReason = text.slice(0, 500)
    entry.originalPinReason = entry.pinReason
    entry.originalPinSource = entry.pinSource
    entry.pinReason = null
    entry.pinSource = null
    entry.sideEventId = null
    entry.strength = Math.max(0.05, (entry.strength || 1) * 0.2)
    delete entry.recallPenalty
    entry.unpinnedBy = 'model'
    entry.unpinnedAt = stamp()
    entry.updatedAt = entry.unpinnedAt
  })

  setSessionBinding(sessionId, {
    unpinCount: used + 1,
    lastUnpinAt: stamp(),
  })
  return { id: resolvedId, entry: updated.entries[resolvedId], remaining: Math.max(0, budget - used - 1) }
}

export async function privateRemember(args) {
  const libraryId = resolveLibrary(args).libraryId
  const result = await withManagedPrivateWrite(libraryId, () => privateRememberImpl({ ...args, libraryId }))
  const deduped = result?.deduped === true
  record({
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
  return result
}

async function holdRejectedDraft({ libraryId = null, id, index, entry, draft, operation, duplicateId = null, reviewReason = 'near_duplicate', exec = null, sessionId = null, scene = new Date(), expectedScopeGeneration }) {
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
      if (JSON.stringify(fresh.entries[id]) !== JSON.stringify(entry)
        || JSON.stringify(fresh.entries[entry.conflictingWith]) !== JSON.stringify(index.entries[entry.conflictingWith])) throw new Error('review changed; reload and retry')
    } else assertMemoryEntryRevision(fresh.entries[id], memoryEntryRevision(entry))
    const previous = Object.entries(fresh.entries).find(([, value]) => value.status === 'pending_review'
      && value.draftOf === id && value.draftOperation === operation
      && value.title === proposal.title && value.content === proposal.content)
    if (previous) { heldId = previous[0]; return }
    if (fresh.entries[pendingId]) throw new Error('draft id collision; retry')
    fresh.entries[pendingId] = proposal
  }
  await retryStoreWrite(() => libraryId ? updatePrivateIndex(libraryId, mutate) : updateGlobalIndex(mutate))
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
  const libraryId = resolveLibrary(args).libraryId
  const result = await withManagedPrivateWrite(libraryId, () => privateDeleteImpl({ ...args, libraryId }))
  record({
    kind: 'write',
    scope: 'private',
    sessionId: sessionIdOf(args.exec) || null,
    libraryId,
    message: '删除 ' + (args.id || '?'),
    detail: { id: args.id || null, deleted: result?.deleted !== false },
    refs: args.id ? [args.id] : [],
  })
  return result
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
const importLedgerFile = (libraryId) => path.join(indexDir(), `${libraryId}.imports.json`)

function readImportLedger(libraryId) {
  const raw = readJson(importLedgerFile(libraryId), null)
  const batches = raw && typeof raw === 'object' && raw.batches && typeof raw.batches === 'object' && !Array.isArray(raw.batches)
    ? raw.batches
    : {}
  return { version: 1, batches }
}

function writeImportLedger(libraryId, ledger) {
  try {
    writeJson(importLedgerFile(libraryId), { version: 1, batches: ledger.batches || {} })
    return true
  } catch (error) {
    // Fail-open on purpose: the memories still revert from the index tag, and losing
    // the ledger costs the graph/lexicon half, not the whole undo.
    warn(`import ledger for ${libraryId} could not be written: ${error?.message || error}`)
    return false
  }
}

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
    if (engineRoute() !== 'lexical') {
      const route = engineRoute()
      const db = memoryDbPath(libraryId)
      for (const memoryId of [...new Set([...ids, ...deferredBefore])]) {
        try { await forget({ route, db, name: memoryId }) } catch (error) {
          pendingForget.push(memoryId)
          warn(`revert import: backend forget deferred for ${memoryId}: ${error?.message || error}`)
        }
      }
    }
    if (ids.length) {
      await retryStoreWrite(() => updatePrivateIndex(libraryId, (fresh) => {
        for (const memoryId of ids) {
          if (fresh.entries[memoryId]?.importedBundle === id) delete fresh.entries[memoryId]
        }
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
  const result = await globalRecallImpl(args)
  if (args.purpose !== 'automatic' && result.files?.length) {
    touchAccessMany({ scope: 'global', ids: result.files.map(file => file.name) })
  }
  return structuredClone(result)
}

async function globalRecallImpl({ exec, query, topK, relevanceThreshold, purpose = 'explicit', excludedRefs = [], retrieveImpl = retrieve }) {
  // peek, not ensure: injection has already bound any live session before a tool
  // can run, so a missing binding here means a read from an unbound conversation.
  // That fallback quietly narrows results to the `general` domain, so it is
  // reported instead of being invisible.
  const peeked = peekBinding(exec)
  const binding = peeked || { domain: 'general' }
  // The global switch is enforced here too: a conversation that turned global
  // memory off must not get it back by asking the tool.
  if (peeked) assertScopeEnabled(peeked, { layer: 'global' })
  const settings = getSettings()
  const threshold = recallThreshold(relevanceThreshold, purpose, settings)
  const sceneAt = Number.isFinite(Date.parse(binding.sceneTime || '')) ? new Date(binding.sceneTime) : new Date()
  const queryDates = resolveQueryDates(query, { now: sceneAt, timeZone: DEFAULT_TIME_ZONE })
  const searchQuery = queryDates.length ? `${query} ${queryDates.join(' ')}` : query
  const wanted = Math.max(1, Math.min(20, Math.floor(Number(topK ?? settings.globalTopK) || 5)))
  const queryIntent = detectQueryIntent(query)
  let candidateK = intentTopK(queryIntent, wanted)
  if (purpose === 'automatic') {
    const excludedCount = excludedRefs.filter(ref => ref?.scope === 'global').length
    if (excludedCount) candidateK = Math.min(HYBRID_CANDIDATE_MAX, candidateK + excludedCount)
  }
  const generationAtStart = scopeGenerationOf(peeked)
  let index = readGlobalIndex()
  const intent = managedVectorIntent()
  const globalGate = { automatic: true, sessionId: memorySessionId(exec), binding, disclosureAsked: queryIntent === 'boundary' }
  const retrievalStarted = performance.now()
  let result
  if (effectiveVectorRoute() !== 'lexical') {
    const domainIndex = { ...index, entries: Object.fromEntries(Object.entries(index.entries || {})
      .filter(([, entry]) => appliesToDomain(entry, binding) && crossLibraryEligible(entry, globalGate))) }
    derivedIndexRevisions.set(domainIndex, indexReadRevision(index))
    derivedIndexSources.set(domainIndex, index)
    result = await managedRecall({ exec, index: domainIndex, sourceEmpty: Object.keys(index.entries || {}).length === 0,
      query: searchQuery, topK: candidateK, libraryId: null, ...globalGate, intent, retrieveImpl, domain: domainOf(binding) })
  } else {
    result = localRecall(index, searchQuery, file => appliesToDomain(file.entry, binding) && crossLibraryEligible(file.entry, globalGate), {
      libraryId: null, cacheKey: `global:${domainOf(binding)}:${binding.scopeKey || ''}:${gateCacheSuffix(globalGate)}`, topK: candidateK,
    })
  }
  const retrievalMs = performance.now() - retrievalStarted
  if (peeked && result.errors?.some(error => error.includes('RT_'))) setRecallError(memorySessionId(exec), result.errors.join('; '))
  if (peeked) {
    const current = peekBinding(exec)
    if (!current || scopeGenerationOf(current) !== generationAtStart) throw new Error('memory binding changed during recall; retry')
    assertScopeEnabled(current, { layer: 'global' })
  }
  index = readGlobalIndex()
  const enriched = enrichFiles(result, index)
  if (result?.recallRoute) enriched.recallRoute = result.recallRoute
  if (result?.errors) enriched.errors = result.errors.slice()
  if (result?.fusion) enriched.fusion = result.fusion
  // Same ruler as private recall: `retrieval` is a share in (0, 1], never a raw BM25
  // score. Global's lexical leg returned the latter, so with relevanceThreshold = 0.8
  // a private runner-up at 0.75 survived while a global best of 5.4 and runner-up of
  // 0.9 had the runner-up cut outright — the same setting meant two different things
  // depending on which layer asked. Normalise against the best hit of this query.
  const selectionStarted = performance.now()
  const bestLexical = enriched.files.reduce((max, f) => Math.max(max, Number(f.lexical) || 0), 0)
  const filtered = enriched.files
    .filter((f) => isMemoryEligible(f.entry, { automatic: true }))
    .filter((f) => appliesToDomain(f.entry, binding))
    .filter((f) => visibleToSession(f.entry, memorySessionId(exec)) && isDisclosureEligible(f.entry, { automatic: true, asked: queryIntent === 'boundary' }))
    .map((f, i) => {
      const fused = Number(f.retrievalScore)
      const lexical = Number(f.lexical) || 0
      // Confidence still nudges ties, and a cross-session fact that has been injected
      // three turns running gets the same wear penalty as a private one. `retrieval`
      // mirrors the retrieval term of the score, so the absolute floor cut sees the
      // same number the score was built from.
      const retrieval = Number.isFinite(fused)
        ? Math.max(0, Math.min(1, fused))
        : lexical > 0 && bestLexical > 0
          ? lexical / bestLexical
          : 1 / (i + 1)
      return {
        ...f,
        retrieval,
        score: retrieval
          * (0.85 + 0.15 * Number(f.entry.confidence ?? 0.5))
          * habituationFactor(f.entry)
          * (queryDates.length && f.entry.absolute_date && queryDates.includes(f.entry.absolute_date) ? DATE_MATCH_FACTOR : 1),
      }
    })
    .sort((a, b) => b.score - a.score)
  const strong = cutWeakScores(filtered, threshold, RETRIEVAL_FLOOR, recallPercentile())
  if (purpose === 'automatic') {
    const recent = recentRefMap(excludedRefs, 'global')
    const groups = groupConflictCandidates(strong, new Map([[null, index]]), {
      scope: 'global', canRead: entry => isMemoryEligible(entry, { automatic: true }) && appliesToDomain(entry, binding)
        && visibleToSession(entry, memorySessionId(exec)) && isDisclosureEligible(entry, { automatic: true, asked: queryIntent === 'boundary' }),
    })
    for (const group of groups) {
      group.reintroducedForConflict = group.conflict && group.refs.some(ref => recent.has(memoryRefKey(ref))) && !groupWasSeen(group, recent)
      group.reintroducedForRevision = group.refs.some(ref => recent.get(memoryRefKey(ref)) && recent.get(memoryRefKey(ref)).revision !== ref.revision)
    }
    const fresh = groups.filter(group => !group.truncated && !groupWasSeen(group, recent))
    const pool = mmrPool(fresh, wanted)
    const ranked = mmrSelect(pool, wanted)
    const files = ranked.chosen.flatMap(group => group.files)
    const recentGroups = groups.filter(group => !group.truncated && groupWasSeen(group, recent))
    return { ...enriched, files, refs: files.map(file => file.ref), groups: ranked.chosen,
      trace: { request: { purpose, intent: queryIntent, requestedTopK: wanted, candidateTopK: candidateK, maxGroups: wanted },
        retrievalMs, selectionMs: performance.now() - selectionStarted,
        counts: { retrievedRows: enriched.files.length, ineligibleRows: enriched.files.length - filtered.length,
          qualifiedRows: strong.length, weakRows: filtered.length - strong.length,
          recentRows: recentGroups.reduce((sum, group) => sum + group.candidateRows, 0), recentGroups: recentGroups.length,
          candidateGroups: groups.length, oversizedGroups: groups.filter(group => group.truncated).length,
          poolOmittedRows: fresh.slice(pool.length).reduce((sum, group) => sum + group.candidateRows, 0), poolOmittedGroups: fresh.length - pool.length,
          duplicateRows: ranked.skipped.reduce((sum, collapsed) => sum + collapsed.dropped.reduce((count, key) => count + (groups.find(group => group.key === key)?.files.length || 0), 0), 0),
          selectedRows: files.length, selectedGroups: ranked.chosen.length } },
      dedup: { collapsed: ranked.skipped, clusterCount: ranked.skipped.length }, domain: domainOf(binding), unbound: !peeked }
  }
  const pool = mmrPool(strong, wanted)
  const ranked = mmrSelect(pool, wanted)
  for (const file of ranked.chosen) file.ref = memoryRef({ scope: 'global', id: file.name, entry: file.entry })
  return {
    ...enriched,
    files: ranked.chosen, refs: ranked.chosen.map(file => file.ref),
    trace: { request: { purpose, intent: queryIntent, requestedTopK: wanted, candidateTopK: candidateK },
      retrievalMs, selectionMs: performance.now() - selectionStarted,
      counts: { retrievedRows: enriched.files.length, ineligibleRows: enriched.files.length - filtered.length,
        weakRows: filtered.length - strong.length, poolOmittedRows: strong.length - pool.length,
        duplicateRows: new Set(ranked.skipped.flatMap(group => group.dropped || [])).size, selectedRows: ranked.chosen.length } },
    dedup: { collapsed: ranked.skipped, clusterCount: ranked.skipped.length },
    domain: domainOf(binding),
    unbound: !peeked,
  }
}

export async function globalList(args) {
  return structuredClone(await globalListImpl(args))
}

async function globalListImpl({ exec, domain, preferIndex = false, restricted = false, limit = null, offset = 0, snapshotRevision = null }) {
  const binding = peekBinding(exec)
  if (binding) assertScopeEnabled(binding, { layer: 'global' })
  const index = readGlobalIndex()
  // The domain parameter is a filter, not just a label: the tool schema promises
  // "Optional domain filter", so a caller asking for one domain must not get all.
  const domainFilter = (file) => (!domain || (file.entry?.domain || 'unknown') === domain)
    && ((!sessionIdOf(exec) && !restricted) || (isMemoryEligible(file.entry)
      && visibleToSession(file.entry, memorySessionId(exec), binding)
      && (!sessionIdOf(exec) || appliesToDomain(file.entry, binding || { domain: 'general' }))))
  // 与 privateList 同一条口径：受管路由还没有 active 代际时，引擎必然抛
  // "managed local vector profile is not active"；列表本身其实能答，就按索引答，
  // 并把原因带上。否则全局记忆页会闪一下红字再消失。
  const route = preferIndex ? 'lexical' : engineRoute()
  const warning = !preferIndex && effectiveVectorRoute() !== 'lexical' && route === 'lexical'
    ? '本地向量未激活（只有 requested，尚未建成 active 代际）；以下列表来自索引，向量库为空'
    : null
  if (route === 'lexical') {
    const page = pageIndexSources({ sources: [{ scope: 'global', libraryId: null, index }], limit, offset, snapshotRevision,
      viewKey: JSON.stringify(['globalList', sessionIdOf(exec), binding?.memoryContext, domainOf(binding), domain, restricted]),
      filter: entry => domainFilter({ entry }),
    })
    return {
      domain: domain || (binding ? domainOf(binding) : 'general'),
      source: 'index',
      warning,
      total: page.total, offset: page.offset, snapshotRevision: page.snapshotRevision,
      files: page.rows.map(({ id, entry }) => ({
        name: id,
        description: entry.title || '',
        content: String(entry.content || ''),
        entry,
      })),
      raw: null,
      parseWarning: null,
    }
  }
  const result = await listFiles({ route, db: globalDbPath() })
  const files = Array.isArray(result?.recall_files) ? result.recall_files : []
  const enriched = files.map((file) => ({
    ...file,
    entry: index.entries[file.name] || null,
    content: mirrorContent(file),
  }))
  return {
    domain: domain || (binding ? domainOf(binding) : 'general'),
    source: 'engine',
    warning: null,
    files: domainFilter ? enriched.filter(domainFilter) : enriched,
    raw: result?.raw,
    parseWarning: result?.parseWarning,
  }
}

// One load, one write. Recalls used to bump counters entry by entry, which rewrote the
// index once per hit; more importantly, nothing ever called the single-id version, so
// `accessCount` never moved and the +50% strength bonus in decayStrength was dead
// weight. This is what makes that bonus real.
export function touchAccessMany({ libraryId, ids = [], scope = 'private' }) {
  if ((scope !== 'global' && !libraryId) || !ids?.length) return 0
  let touched = 0
  const mutate = index => {
    for (const id of new Set(ids)) {
      const entry = index.entries?.[id]
      if (!entry) continue
      entry.accessCount = Math.max(0, Number(entry.accessCount) || 0) + 1
      entry.lastAccessAt = stamp()
      touched += 1
    }
  }
  if (scope === 'global') updateGlobalIndex(mutate)
  else updatePrivateIndex(libraryId, mutate)
  return touched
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
  let touched = 0
  for (const id of ids) {
    const entry = index.entries?.[id]
    if (!entry) continue
    entry.injectCount = (Number(entry.injectCount) || 0) + 1
    entry.lastInjectAt = at
    touched += 1
  }
  // Quiet write: being injected does not change what the next recall would find, and
  // the injector runs right after every successful recall. A revision bump here made
  // "recall -> inject -> write -> revision++ -> both recall caches miss" the steady
  // state of a dense conversation.
  if (touched > 0) savePrivateIndex(libraryId, index, { bumpRevision: false })
  if (touched > 0) bumpStats(libraryId, 'injected', touched)
  return touched
}

/** Same, for the global layer (which lives in its own index file). */
export function noteGlobalInjected({ ids = [], at = stamp() }) {
  if (!ids.length) return 0
  const index = loadGlobalIndex()
  let touched = 0
  for (const id of ids) {
    const entry = index.entries?.[id]
    if (!entry) continue
    entry.injectCount = (Number(entry.injectCount) || 0) + 1
    entry.lastInjectAt = at
    touched += 1
  }
  if (touched > 0) saveGlobalIndex(index, { bumpRevision: false })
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
  const target = String(id || '').trim()
  if (!target) throw new Error('memory id is required')
  const index = loadGlobalIndex()
  const entry = index.entries[target]
  if (!entry) throw new Error(`unknown global memory: ${target}`)
  if (!['archived', 'suppressed', 'expired'].includes(entry.status)) {
    throw new Error('only archived memories can be deleted permanently; archive it first')
  }
  if (Array.isArray(entry.absorbedFrom) && entry.absorbedFrom.length) {
    throw new Error('this merged memory still carries its absorb snapshot; undo the merge first')
  }
  const merged = Object.entries(index.entries).find(([otherId, other]) => otherId !== target
    && other?.status === 'active' && Array.isArray(other.absorbedFrom) && other.absorbedFrom.includes(target))
  if (merged) throw new Error(`this memory is a source of merged memory ${merged[0]}; undo the merge first`)
  const backend = engineRoute()
  let engine = null
  if (backend !== 'lexical') {
    engine = await forget({ route: backend, db: globalDbPath(), name: target })
  }
  await retryStoreWrite(() => updateGlobalIndex((fresh) => {
    if (JSON.stringify(fresh.entries[target]) !== JSON.stringify(entry)) throw new Error('memory changed during deletion; reload and retry')
    delete fresh.entries[target]
    for (const other of Object.values(fresh.entries)) {
      if (Array.isArray(other.links) && other.links.some(link => link?.to === target)) {
        other.links = other.links.filter(link => link?.to !== target)
      }
      if (other.duplicateOf === target) delete other.duplicateOf
      if (other.relatedTo === target) delete other.relatedTo
      if (other.conflictingWith === target) delete other.conflictingWith
      if (other.supersededBy === target) delete other.supersededBy
      if (other.absorbedBy === target) delete other.absorbedBy
    }
  }))
  record({
    kind: 'write', scope: 'global', libraryId: null,
    message: '全局记忆永久删除（管理面）',
    detail: { id: target, backend }, refs: [target],
  })
  return { id: target, libraryId: null, deleted: true, backend, engine }
}

// Local calendar day (not UTC): "today" for a reminder is the user's today, the same
// unit `salientDaysAhead` measures in.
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
