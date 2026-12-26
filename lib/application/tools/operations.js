function recallError(code, message) {
  throw Object.assign(new Error(message), { code })
}

/**
 * Tool use-case operations shared by the conversation, worker and port surfaces.
 *
 * All state, memory, graph, lexicon and engine access for memu_* tools lives
 * behind this factory so lib/tools.js stays a description/schema/rendering
 * adapter. The runtime assembly module injects every dependency.
 */
export function createToolOperations(dependencies = {}) {
  if (!dependencies || typeof dependencies !== 'object' || Array.isArray(dependencies)) {
    throw new TypeError('createToolOperations requires a dependency override object')
  }
  const deps = dependencies

  function resolveToolRef(exec, value, scope = 'private', write = false) {
    const ref = deps.resolveShortMemoryRef(deps.sessionIdOf(exec), value, scope)
    if (!ref) return null
    const binding = deps.peekBinding(exec)
    if (scope === 'private' && (!binding?.libraryId || (write ? binding.libraryId !== ref.libraryId
      : !deps.memorySourcesFor(binding, deps.domainOf(binding)).some(source => source.libraryId === ref.libraryId)))) {
      recallError('MEMORY_LIBRARY_FORBIDDEN', 'that reference is outside the allowed libraries')
    }
    const index = scope === 'global' ? deps.readGlobalIndex() : deps.readPrivateIndex(ref.libraryId)
    const entry = index.entries[ref.id]
    if (!entry) recallError('MEMORY_NOT_FOUND', 'that reference is no longer available')
    if (write && (!deps.privateDomainFilter({ binding, libraryId: ref.libraryId })(entry)
      || !deps.visibleToSession(entry, deps.sessionIdOf(exec), binding))) recallError('MEMORY_NOT_READABLE', 'memory is outside this conversation')
    return ref
  }

  function writeId(exec, id) {
    return resolveToolRef(exec, id, 'private', true)?.id ?? id
  }

  function writeTarget(exec, id) {
    const ref = resolveToolRef(exec, id, 'private', true)
    return ref ? { id: ref.id, exactId: true, expectedScopeGeneration: deps.scopeGenerationOf(deps.peekBinding(exec)) } : { id }
  }

  function resolveQuery(exec, args, scope) {
    const ref = resolveToolRef(exec, args.query, scope)
    if (!ref) return args
    if (Object.hasOwn(args, 'libraryId') && args.libraryId !== ref.libraryId) {
      recallError('MEMORY_LIBRARY_FORBIDDEN', 'libraryId does not match the memory reference')
    }
    return { ...args, query: ref.id, exactId: true, ...(scope === 'private' ? { libraryId: ref.libraryId } : {}) }
  }

  async function runRememberBatch(exec, action) {
    const libraryId = deps.peekBinding(exec)?.libraryId || null
    if (!libraryId) return action(null)
    let batchToken = null
    try {
      await deps.runPrivateRememberBatch(libraryId, (token) => {
        batchToken = token
        return action(token)
      })
      deps.finishPrivateBatchCommits(batchToken)
    } catch (error) {
      await deps.rollbackPrivateBatchCommits(batchToken)
      throw error
    }
  }

  function updatePrivate({ exec, id, fields }) {
    return deps.privateUpdate({ exec, ...writeTarget(exec, id), ...fields })
  }

  function feedbackPrivate({ exec, id, verdict, reason, revision }) {
    return deps.privateFeedback({ exec, ...writeTarget(exec, id), verdict, reason, expectedRevision: revision })
  }

  async function archivePrivate({ exec, id, ids }) {
    if (id !== undefined && ids !== undefined) throw new Error('send either id or ids, not both')
    if (ids !== undefined) {
      if (!Array.isArray(ids) || ids.length < 1 || ids.length > 64) throw new Error('ids must contain 1-64 memory ids')
      const resolved = []
      const failed = []
      const exactIds = new Set()
      const labels = new Map()
      for (const item of ids) {
        try {
          const target = writeTarget(exec, item)
          resolved.push(target.id)
          if (target.exactId) {
            exactIds.add(target.id)
            labels.set(target.id, item)
          }
        } catch (error) { failed.push({ id: item, error: error.message }) }
      }
      const result = resolved.length ? await deps.privateArchiveMany({ exec, ids: resolved, exactIds,
        expectedScopeGeneration: exactIds.size ? deps.scopeGenerationOf(deps.peekBinding(exec)) : undefined }) : { archived: [], alreadyArchived: [], failed: [] }
      result.failed.push(...failed)
      return { batch: true, result, labels }
    }
    if (id === undefined) throw new Error('id or ids is required')
    return { batch: false, result: deps.privateArchive({ exec, ...writeTarget(exec, id) }) }
  }

  function unpinPrivate({ exec, id, reason }) {
    return deps.privateUnpin({ exec, ...writeTarget(exec, id), reason })
  }

  function linkPrivate({ exec, args }) {
    if (args.relationship) {
      const relation = args.relationship
      const updated = deps.updateRelationship({
        exec, fromId: relation.fromEntity, toId: relation.toEntity, state: relation.state,
        evidenceIds: Array.isArray(relation.evidenceIds) ? relation.evidenceIds.map(item => writeId(exec, item)) : relation.evidenceIds,
        reason: args.note,
      })
      return { kind: 'relationship', updated }
    }
    if (args.entity) {
      return { kind: 'entity', result: deps.linkNamedEntity({
        exec, fromId: writeId(exec, args.from), entity: args.entity, kind: args.kind, note: args.note, confidence: args.confidence,
      }) }
    }
    return { kind: 'entry', result: deps.linkEntries({
      exec, fromId: writeId(exec, args.from), toId: writeId(exec, args.to), kind: args.kind, note: args.note, confidence: args.confidence,
    }) }
  }

  async function suggestAutoLinks(exec, rawIds) {
    const binding = deps.peekBinding(exec)
    if (!binding?.libraryId) return { unbound: true }
    const ids = (Array.isArray(rawIds) ? rawIds : []).map(item => writeId(exec, item))
      .map((item) => String(item ?? '').trim())
      .filter(Boolean)
      .slice(0, 20)
    if (!ids.length) return { empty: true }
    const result = await deps.autoLinkPrivateMemories({
      libraryId: binding.libraryId,
      sessionId: deps.sessionIdOf(exec),
      ids,
    })
    return { autoLinked: result.autoLinked || [], candidates: result.candidates || [] }
  }

  function suggestEntityMerges(exec, cursor) {
    const binding = deps.peekBinding(exec)
    if (!binding?.libraryId) return null
    return deps.suggestEntityMergeReviews({
      exec, libraryId: binding.libraryId, cursor, reviewState: 'model',
      ...(binding.entityReviewOnly ? { pairs: binding.entityReviewPairs || [] } : {}),
    })
  }

  function decideEntityMerge(exec, args) {
    const binding = deps.peekBinding(exec)
    if (!binding?.libraryId) return { unbound: true }
    const sourceId = String(args.source_id || '').trim()
    const targetId = String(args.target_id || '').trim()
    const reviewToken = String(args.review_token || '')
    const requestedDecision = String(args.decision || '').trim().toLowerCase()
    const confidence = Number(args.confidence)
    const reason = String(args.reason || '').trim()
    if (!sourceId || !targetId || !/^[a-f0-9]{64}$/.test(reviewToken)) throw new Error('实体候选参数无效；请重新读取候选')
    if (binding.entityReviewOnly && !(binding.entityReviewPairs || []).some(pair => pair.sourceId === sourceId
      && pair.targetId === targetId && pair.reviewToken === reviewToken)) throw new Error('candidate is outside this entity review batch')
    if (!['merge', 'reject', 'hold'].includes(requestedDecision)) throw new Error('decision must be merge, reject or hold')
    if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) throw new Error('confidence must be between 0 and 1')
    if (reason.replace(/\s/gu, '').length < 8 || reason.length > 500) throw new Error('reason must contain 8-500 characters')
    const decision = requestedDecision !== 'hold' && confidence < 0.85 ? 'hold' : requestedDecision
    if (decision === 'hold') {
      deps.holdEntityMergeReview({ exec, libraryId: binding.libraryId, sourceId, targetId, reviewToken, reason, confidence })
      deps.record({ kind: 'consolidate', scope: 'private', libraryId: binding.libraryId,
        sessionId: deps.sessionIdOf(exec), ok: true, message: '实体候选保留待用户裁决',
        detail: { phase: 'entity-review', actor: 'worker', decision: 'hold', sourceId, targetId,
          requestedDecision, confidence, reason: deps.redactSecrets(reason).slice(0, 500) }, refs: [sourceId, targetId] })
      return { ok: true, decision: 'hold', requestedDecision,
        reason: decision !== requestedDecision ? 'confidence-below-threshold' : reason,
        pendingUserReview: true, sourceId, targetId }
    }
    if (decision === 'merge') {
      const result = deps.mergeEntities({ exec, libraryId: binding.libraryId, targetId, sourceIds: [sourceId], reviewToken })
      deps.record({ kind: 'consolidate', scope: 'private', libraryId: binding.libraryId,
        sessionId: deps.sessionIdOf(exec), ok: true, message: '整理 worker 已根据证据合并实体',
        detail: { phase: 'entity-review', actor: 'worker', decision, confidence,
          reason: deps.redactSecrets(reason).slice(0, 500), remappedLinks: result.remappedLinks,
          duplicateLinks: result.duplicateLinks }, refs: [sourceId, targetId] })
      return { ok: true, decision, sourceId, targetId,
        remappedLinks: result.remappedLinks, duplicateLinks: result.duplicateLinks }
    }
    const result = deps.setEntityMergeRejection({ exec, libraryId: binding.libraryId, sourceId, targetId,
      reviewToken, rejected: true, confirmed: true })
    deps.record({ kind: 'consolidate', scope: 'private', libraryId: binding.libraryId,
      sessionId: deps.sessionIdOf(exec), ok: true, message: '整理 worker 已排除不同实体候选',
      detail: { phase: 'entity-review', actor: 'worker', decision, confidence,
        reason: deps.redactSecrets(reason).slice(0, 500) }, refs: [sourceId, targetId] })
    return { ok: true, decision, sourceId, targetId, rejected: result.rejected }
  }

  function searchLexicon(exec, query) {
    const binding = deps.peekBinding(exec)
    if (!binding?.libraryId) return null
    const { items, errors } = deps.lexiconSearch(binding, String(query || ''))
    const foreign = deps.lexiconSources(binding).filter((source) => !source.primary && source.scope === 'private')
    return { binding, items, errors, foreign }
  }

  async function proposeLexicon(exec, args) {
    const binding = deps.peekBinding(exec)
    if (!binding?.libraryId) return { status: 'unbound' }
    if (deps.effectiveScope(binding).useLibrary !== true) return { status: 'library-disabled' }
    try { deps.assertLibraryAccess(deps.getLibrary(binding.libraryId), binding) } catch {
      return { status: 'forbidden' }
    }
    const lexicon = await deps.lexiconApi()
    let result
    try {
      result = await lexicon.upsertLexiconTerm({
        libraryId: binding.libraryId,
        term: args.term,
        kind: args.kind,
        meaning: args.meaning,
        usage: args.usage,
        aliases: args.aliases,
        examples: args.examples,
        context: binding.memoryContext || {},
        domain: deps.domainOf(binding),
        evidence: args.evidence,
        confidence: args.confidence,
        source: 'model-proposal',
      })
    } catch (error) {
      const code = String(error?.code || '')
      const message = String(error?.message || error)
      if (/sensitive/i.test(code) || (/sensitive/i.test(message) && /trigger/i.test(message))) {
        return { status: 'sensitive-refused' }
      }
      throw error
    }
    const termLabel = result?.term && typeof result.term === 'object' ? String(result.term.term || args.term) : String(result?.term || args.term)
    if (result?.created === false) {
      return { status: result?.notOwned === true ? 'not-owned' : 'updated', termLabel }
    }
    return { status: 'created', termLabel }
  }

  function statusSnapshot(exec) {
    const engine = deps.engineStatus()
    const binding = deps.peekBinding(exec)
    const settings = deps.getSettings()
    const libraries = deps.listLibraries()
    const library = binding?.libraryId ? deps.getLibrary(binding.libraryId) : null
    const privateIndex = binding?.libraryId ? deps.loadPrivateIndex(binding.libraryId) : { entries: {} }
    const globalIndex = deps.loadGlobalIndex()
    const health = deps.storageHealth()
    let vectorMissing = []
    try { vectorMissing = deps.getMissingVectorLibraries() } catch { vectorMissing = [] }
    let maintenance = null
    let maintenanceError = null
    if (binding?.libraryId) {
      try { maintenance = deps.maintenanceStatus({ libraryId: binding.libraryId }) }
      catch (error) { maintenanceError = error }
    }
    const sync = deps.syncActivity()
    return {
      engine, engineVersion: deps.engineVersion, binding, settings, libraries, library,
      privateIndex, globalIndex, health, vectorMissing, maintenance, maintenanceError, sync,
    }
  }

  return {
    binding: (exec) => deps.peekBinding(exec),
    sessionId: (exec) => deps.sessionIdOf(exec),
    domain: (binding) => deps.domainOf(binding),
    formatTime: (entry, now) => deps.formatMemoryTime(entry, now),
    isDated: (value) => deps.isDatedSalientDate(value),
    resolveToolRef,
    writeId,
    writeTarget,
    resolveQuery,
    scopeGeneration: (exec) => deps.scopeGenerationOf(deps.peekBinding(exec)),
    remember: (args) => deps.privateRemember(args),
    runRememberBatch,
    recallPrivate: (args) => deps.privateRecall(args),
    recallGlobal: (args) => deps.globalRecall(args),
    listPrivate: (args) => deps.privateList(args),
    listGlobal: (args) => deps.globalList(args),
    updatePrivate,
    feedbackPrivate,
    archivePrivate,
    unpinPrivate,
    readMemory: (args) => deps.readMemoryByRef(args),
    touchAccess: (args) => deps.touchAccessMany(args),
    bumpStats: (libraryId, kind) => deps.bumpStats(libraryId, kind),
    timeline: (args) => deps.timelineRecall(args),
    readEvidence: (args) => deps.readEvidenceForTool(args),
    resolveAttachments: (args) => deps.resolveMemoryAttachments(args),
    linkPrivate,
    suggestAutoLinks,
    suggestEntityMerges,
    decideEntityMerge,
    searchLexicon,
    proposeLexicon,
    statusSnapshot,
  }
}
