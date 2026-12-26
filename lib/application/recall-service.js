import { memoryRef, memoryRefKey } from '../paths.js'
import { corpus } from '../core/retrieval/index.js'
import {
  buildRecallPolicy,
  computeConfidence,
  decideAbstention,
  extractQueryAnchors,
  fusionWeightsFor,
  habituationFactor,
  isHistoricalQuery,
  retrievalShare,
} from '../core/recall/index.js'
import { DEFAULT_TIME_ZONE, resolveQueryDates } from '../core/semantics/index.js'
import { intentTopK } from '../budget.js'

const { detectQueryIntent, decomposeQuery, meaningfulQueryTokens } = corpus

/**
 * Application boundary for private and global recall use cases.
 *
 * The service owns the recall orchestration: scope checks, candidate
 * preparation, retrieval, ranking, confidence/abstention, expansion, access
 * accounting and fail-open signals. Index access, eligibility predicates and
 * side-effect sinks stay injected from `memory.js` so this module cannot form
 * an import cycle with `memory.js` or `state.js`.
 */
export function createRecallService(dependencies = {}) {
  const {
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
    loadLexiconRecall,
    derivedIndexRevisions,
    TOPIC_SUMMARY_QUERY_RE,
    HYBRID_CANDIDATE_MAX,
    AUTOMATIC_EVIDENCE_FLOOR,
    DATE_MATCH_FACTOR,
    RETRIEVAL_FLOOR,
    SOFT_FADE_MIN_RELEVANCE,
  } = dependencies

  const requiredFunctions = {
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
    loadLexiconRecall,
  }
  for (const [name, value] of Object.entries(requiredFunctions)) {
    if (typeof value !== 'function') throw new TypeError(`createRecallService requires ${name}`)
  }
  if (!(derivedIndexRevisions instanceof WeakMap)) throw new TypeError('createRecallService requires derivedIndexRevisions WeakMap')
  if (!(TOPIC_SUMMARY_QUERY_RE instanceof RegExp)) throw new TypeError('createRecallService requires TOPIC_SUMMARY_QUERY_RE RegExp')
  for (const [name, value] of Object.entries({
    HYBRID_CANDIDATE_MAX,
    AUTOMATIC_EVIDENCE_FLOOR,
    DATE_MATCH_FACTOR,
    RETRIEVAL_FLOOR,
    SOFT_FADE_MIN_RELEVANCE,
  })) {
    if (!Number.isFinite(value)) throw new TypeError(`createRecallService requires finite ${name}`)
  }

  async function privateRecall(args) {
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
    const domain = domainOf(scope)
    // 跨库聚合只对会话成立：无会话时只读显式指定的那一个库（最小权限）。
    // 域隔离开启时这是「当前库 + 同域库」；关闭时回到 1.4.5 的 opt-in 跨库。
    const sources = (binding
      ? memorySourcesFor(binding, domain, settings)
      : [{ libraryId: scope.libraryId, primary: true }])
      .map((source) => ({ ...source, index: readPrivateIndex(source.libraryId) }))
    const entityStarted = performance.now()
    const knownEntityInfo = await loadKnownEntityInfo(exec, sources)
    const knownEntities = knownEntityInfo.names
    const entityMs = performance.now() - entityStarted
    const recallIntent = detectQueryIntent(query, { now: sceneAt, timeZone: DEFAULT_TIME_ZONE, knownEntities })
    const decomposed = decomposeQuery(query, recallIntent, { now: sceneAt, timeZone: DEFAULT_TIME_ZONE, knownEntities })
    // 别名只用于召回扩写（同义组等价命中），不改写 decomposed.entities 以免稀释硬锚点槽位。
    const aliasGroups = []
    for (const surface of decomposed.entities) {
      for (const group of knownEntityInfo.groups) {
        if (group.aliases.includes(surface)) aliasGroups.push([...new Set([group.name, ...group.aliases, surface])])
      }
    }
    const entityExpansion = [...new Set(aliasGroups.flat())]
    if (entityExpansion.length) {
      decomposed.aliasGroups = aliasGroups
      decomposed.expanded = [query, ...entityExpansion].filter(Boolean).join(' ').trim()
    }
    const queryDates = decomposed.dates
    const searchQuery = focusQueryText(decomposed.expanded)
    const rerankQuery = dominanceQuery(focusQueryText(query)) || String(query || '')
    const route = effectiveVectorRoute(settings)
    const requested = Math.max(1, Math.min(20, Math.floor(Number(topK ?? settings.privateTopK) || 5)))
    let candidateK = intentTopK(recallIntent, requested)
    const wanted = requested
    const policy = buildRecallPolicy({ query: rerankQuery, intent: recallIntent, purpose, byId, settings, profile: settings.vectorSource || 'local' })
    const useVector = route !== 'lexical' && policy.useVector && !byId
    const effectiveRoute = useVector ? route : 'lexical'
    const topicSummaryQuery = TOPIC_SUMMARY_QUERY_RE.test(rerankQuery)
    const fusionWeights = useVector ? fusionWeightsFor({ type: policy.type, intent: recallIntent }) : null
    if (purpose === 'automatic') {
      const allowed = new Set(sources.map(source => source.libraryId))
      const excludedCount = excludedRefs.filter(ref => ref?.scope === 'private' && allowed.has(ref.libraryId)).length
      if (excludedCount) candidateK = Math.min(HYBRID_CANDIDATE_MAX, candidateK + excludedCount)
    }
    const generationAtStart = scopeGenerationOf(binding)
    // Single-source lexical scoring uses the same eligibility gate as the cross-library corpus.
    // `binding` rides along so the per-entry visibility check does not re-read state for
    // every candidate (一条 562 条记忆的库 = 226ms 的重复 loadState)。
    const historicalQuery = purpose === 'explicit' && isHistoricalQuery(query)
    const gate = { automatic: purpose === 'automatic', historical: historicalQuery, allowFaded: purpose !== 'automatic', sessionId: memorySessionId(exec),
      binding: bindingForSession(exec, binding, memorySessionId(exec)),
      disclosureAsked: recallIntent === 'boundary', speakerFilter: detectSpeakerQuery(query) }
    const coverageQuery = focusQueryText(query)
    // The cross-library merge only
    // exists when another qualifying library is actually present.
    const retrievalStarted = performance.now()
    // 单源路径过去直接拿裸索引，等于给当前库开了「不按域过滤」的后门；这里补上同一道闸。
    const singleIndex = sources.length === 1
      ? domainScopedIndex(sources[0].index, { domain, binding, libraryId: sources[0].libraryId, primary: true })
      : null
    const result = sources.length === 1
      ? (!useVector || byId
        ? { ...localRecall(singleIndex, searchQuery, byId ? undefined : (file) => crossLibraryEligible(file.entry, gate), { libraryId: sources[0].libraryId, cacheKey: `lib:${sources[0].libraryId}:${gateCacheSuffix(gate)}`, topK: candidateK, allowHistorical: historicalQuery, allowFaded: purpose !== 'automatic', coverageQuery, aliasGroups }), recallRoute: 'local' }
        : await managedRecall({ exec, index: singleIndex, sourceEmpty: Object.keys(singleIndex.entries || {}).length === 0,
          query: searchQuery, topK: candidateK, libraryId: sources[0].libraryId, ...gate, intent: managedVectorIntent(), retrieveImpl, byId, domain,
          timeoutMs: policy.timeoutMs, vectorCandidateK: policy.vectorCandidateK, fusionWeights, coverageQuery, aliasGroups }))
      : await recallCrossLibrary({ exec, sources, query: searchQuery, topK: candidateK, route: effectiveRoute, byId, automatic: purpose === 'automatic', historical: historicalQuery, allowFaded: purpose !== 'automatic', intent: managedVectorIntent(), retrieveImpl, domain, binding: gate.binding,
        disclosureAsked: recallIntent === 'boundary', speakerFilter: detectSpeakerQuery(query),
        timeoutMs: policy.timeoutMs, vectorCandidateK: policy.vectorCandidateK, fusionWeights, coverageQuery, aliasGroups })
    const retrievalMs = performance.now() - retrievalStarted
    if (binding && result.errors?.some(error => error.includes('RT_'))) {
      // 后台 worker 正在追平时的 RT_REVISION_MISMATCH / RT_COMPACTION_REQUIRED 是瞬态，
      // 只留在本次 trace.errors 与内部 rt.fallback 计数，不写持久 lastRecallError。
      const persistent = result.errors.filter(error => !/RT_REVISION_MISMATCH|RT_COMPACTION_REQUIRED/.test(error))
      if (persistent.length) setRecallError(memorySessionId(exec), persistent.join('; '))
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
    const canRead = entry => isMemoryEligible(entry, { automatic: purpose === 'automatic', allowFaded: purpose !== 'automatic', allowHistorical: historicalQuery }) && visibleToSession(entry, memorySessionId(exec))
      && isDisclosureEligible(entry, { automatic: purpose === 'automatic', asked: recallIntent === 'boundary' })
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
      allowHistorical: historicalQuery,
      query: rerankQuery,
      decomposed,
      topicSummary: topicSummaryQuery,
      purpose,
      rerankMode: settings.rerankMode || 'bounded',
      rerankCandidateK: settings.rerankCandidateK,
      lexicalEvidenceGate: effectiveRoute === 'lexical' && !byId,
      evidenceFloor: AUTOMATIC_EVIDENCE_FLOOR,
      now: Date.now(),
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
    // 置信度与显式召回门控必须在任何一跳扩展与访问计数之前完成：被拒答的噪音候选
    // 不应被扩展、也不应累加 accessCount 反向强化。
    const confidenceStarted = performance.now()
    // 图谱实体只做软加权，不作为硬拒答锚点；仅精确技术符号保留硬锚点。
    const confidenceAnchors = extractQueryAnchors(rerankQuery, { entities: [], dates: [] })
    const confidenceTokens = [...new Set([...meaningfulQueryTokens(rerankQuery), ...queryDates])]
    const confidence = computeConfidence(scored.files || [], { tokens: confidenceTokens, anchors: confidenceAnchors, queryDates, aliasGroups })
    const decision = byId ? { abstained: false, abstainReason: null } : decideAbstention(confidence, {
      purpose,
      explicitConfidenceGate: settings.explicitConfidenceGate !== false,
      confidenceThreshold: settings.confidenceThreshold,
      anchors: confidenceAnchors,
    })
    scored.confidence = confidence
    scored.abstained = decision.abstained
    scored.abstainReason = decision.abstainReason
    scored.trace.confidence = { level: confidence.level, score: confidence.score, reason: confidence.reason }
    if (scored.trace.latency) scored.trace.latency.confidenceMs = performance.now() - confidenceStarted
    if (decision.abstained) {
      scored.files = []
      scored.groups = []
      scored.refs = []
      delete scored.conflictPairs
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
    if (!decision.abstained && purpose === 'automatic' && expansionLimit > 0) {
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
    } else if (!decision.abstained && purpose !== 'automatic' && settings.explicitOneHopExpansion === true) {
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
    scored.trace.request = { purpose, intent: recallIntent, requestedTopK: requested, candidateTopK: candidateK, maxGroups: purpose === 'automatic' ? wanted : null,
      policy: { type: policy.type, useVector, timeoutMs: policy.timeoutMs, vectorCandidateK: policy.vectorCandidateK } }
    scored.trace.latency = {
      entityMs, embedMs: 0, vectorMs: useVector ? retrievalMs : 0, lexicalMs: useVector ? 0 : retrievalMs,
      fusionMs: 0, rerankMs: scored.trace.rerank?.ms || 0, confidenceMs: 0,
    }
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
    try { if (includeLexicon) lexiconRecall = await loadLexiconRecall() } catch (error) {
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
    scored.trace.legs = {
      lexicalBm25: true,
      vectorCosine: Boolean(useVector),
      graphOneHop: expanded.length > 0,
      lexiconMatch: Array.isArray(scored.lexicon) && scored.lexicon.length > 0,
      temporalOrWorkingSet: Boolean(queryDates.length || decomposed.timeRange),
    }
    // Account the final delivered set, including one-hop expansion, in its owning libraries.
    if (!decision.abstained) {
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
    }
    return scored
  }

  async function globalRecall(args) {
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
    const globalById = /^(?:g?mem)[-_][a-z0-9_-]+(?:\.md)?$/i.test(String(query || '').trim())
    const finalizeGlobal = (out) => {
      const cleanQuery = dominanceQuery(query) || String(query || '')
      const anchors = extractQueryAnchors(cleanQuery, { entities: [], dates: [] })
      const confidence = computeConfidence(out.files || [], { tokens: [...new Set([...meaningfulQueryTokens(cleanQuery), ...queryDates])], anchors, queryDates })
      const decision = globalById ? { abstained: false, abstainReason: null } : decideAbstention(confidence, {
        purpose,
        explicitConfidenceGate: settings.explicitConfidenceGate !== false,
        confidenceThreshold: settings.confidenceThreshold,
        anchors,
      })
      const next = { ...out, confidence, abstained: decision.abstained, abstainReason: decision.abstainReason }
      next.trace = { ...(out.trace || {}), confidence: { level: confidence.level, score: confidence.score, reason: confidence.reason } }
      if (decision.abstained) {
        next.files = []
        next.groups = []
        next.refs = []
        delete next.conflictPairs
      }
      return next
    }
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
    const automaticGlobal = purpose === 'automatic'
    const globalHistorical = purpose === 'explicit' && isHistoricalQuery(query)
    const globalGate = { automatic: automaticGlobal, historical: globalHistorical, allowFaded: !automaticGlobal, sessionId: memorySessionId(exec), binding, disclosureAsked: queryIntent === 'boundary' }
    const retrievalStarted = performance.now()
    let result
    if (effectiveVectorRoute() !== 'lexical') {
      const domainIndex = { ...index, entries: Object.fromEntries(Object.entries(index.entries || {})
        .filter(([, entry]) => appliesToDomain(entry, binding) && crossLibraryEligible(entry, globalGate))) }
      derivedIndexRevisions.set(domainIndex, indexReadRevision(index))
      result = await managedRecall({ exec, index: domainIndex, sourceEmpty: Object.keys(index.entries || {}).length === 0,
        query: searchQuery, topK: candidateK, libraryId: null, ...globalGate, intent, retrieveImpl, domain: domainOf(binding), byId: globalById })
    } else {
      result = localRecall(index, searchQuery, file => appliesToDomain(file.entry, binding) && crossLibraryEligible(file.entry, globalGate), {
        libraryId: null, cacheKey: `global:${domainOf(binding)}:${binding.scopeKey || ''}:${gateCacheSuffix(globalGate)}`, topK: candidateK,
        allowHistorical: globalHistorical, allowFaded: !automaticGlobal,
      })
    }
    const retrievalMs = performance.now() - retrievalStarted
    if (peeked && result.errors?.some(error => error.includes('RT_'))) {
      const persistent = result.errors.filter(error => !/RT_REVISION_MISMATCH|RT_COMPACTION_REQUIRED/.test(error))
      if (persistent.length) setRecallError(memorySessionId(exec), persistent.join('; '))
    }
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
      .filter((f) => isMemoryEligible(f.entry, { automatic: automaticGlobal, allowFaded: !automaticGlobal, allowHistorical: globalHistorical }))
      .filter((f) => {
        if (!automaticGlobal) return true
        if (f.lexicalCoverage === undefined || f.lexicalCoverage === null) return true
        if (queryDates.length && f.entry?.absolute_date && queryDates.includes(f.entry.absolute_date)) return true
        return Number(f.lexicalCoverage) >= AUTOMATIC_EVIDENCE_FLOOR
      })
      .filter((f) => appliesToDomain(f.entry, binding))
      .filter((f) => visibleToSession(f.entry, memorySessionId(exec)) && isDisclosureEligible(f.entry, { automatic: automaticGlobal, asked: queryIntent === 'boundary' }))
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
      return finalizeGlobal({ ...enriched, files, refs: files.map(file => file.ref), groups: ranked.chosen,
        trace: { request: { purpose, intent: queryIntent, requestedTopK: wanted, candidateTopK: candidateK, maxGroups: wanted },
          retrievalMs, selectionMs: performance.now() - selectionStarted,
          counts: { retrievedRows: enriched.files.length, ineligibleRows: enriched.files.length - filtered.length,
            qualifiedRows: strong.length, weakRows: filtered.length - strong.length,
            recentRows: recentGroups.reduce((sum, group) => sum + group.candidateRows, 0), recentGroups: recentGroups.length,
            candidateGroups: groups.length, oversizedGroups: groups.filter(group => group.truncated).length,
            poolOmittedRows: fresh.slice(pool.length).reduce((sum, group) => sum + group.candidateRows, 0), poolOmittedGroups: fresh.length - pool.length,
            duplicateRows: ranked.skipped.reduce((sum, collapsed) => sum + collapsed.dropped.reduce((count, key) => count + (groups.find(group => group.key === key)?.files.length || 0), 0), 0),
            selectedRows: files.length, selectedGroups: ranked.chosen.length } },
        dedup: { collapsed: ranked.skipped, clusterCount: ranked.skipped.length }, domain: domainOf(binding), unbound: !peeked })
    }
    const strongActive = strong.filter(file => file.entry?.status !== 'faded')
    const pool = mmrPool(strongActive, wanted)
    const ranked = mmrSelect(pool, wanted)
    // 全局显式召回同样把 faded 放在末尾并卡相关度门槛，不让零习惯化惩罚的 faded 反超活跃条目。
    const fadedTail = filtered
      .filter(file => file.entry?.status === 'faded')
      .map((file, i) => ({ ...file, score: file.retrieval, retrieval: file.retrieval ?? retrievalShare(file, i, bestLexical) }))
      .filter(item => item.retrieval >= SOFT_FADE_MIN_RELEVANCE || item.score >= SOFT_FADE_MIN_RELEVANCE)
      .sort((a, b) => b.retrieval - a.retrieval)
      .slice(0, Math.max(0, wanted - ranked.chosen.length))
    const selectedGlobal = [...ranked.chosen, ...fadedTail]
    for (const file of selectedGlobal) file.ref = memoryRef({ scope: 'global', id: file.name, entry: file.entry })
    return finalizeGlobal({
      ...enriched,
      files: selectedGlobal, refs: selectedGlobal.map(file => file.ref),
      trace: { request: { purpose, intent: queryIntent, requestedTopK: wanted, candidateTopK: candidateK },
        retrievalMs, selectionMs: performance.now() - selectionStarted,
        counts: { retrievedRows: enriched.files.length, ineligibleRows: enriched.files.length - filtered.length,
          weakRows: filtered.length - strong.length, poolOmittedRows: strong.length - pool.length,
          duplicateRows: new Set(ranked.skipped.flatMap(group => group.dropped || [])).size, selectedRows: selectedGlobal.length } },
      dedup: { collapsed: ranked.skipped, clusterCount: ranked.skipped.length },
      domain: domainOf(binding),
      unbound: !peeked,
    })
  }

  return Object.freeze({ privateRecall, globalRecall })
}
