import crypto from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { isDeepStrictEqual } from 'node:util'
import {
  createLibrary, getLibrary, getSessionBinding, setSessionBinding, deleteSessionBinding,
  loadState, updateState, flushState, loadPrivateIndex, readPrivateIndex,
  saveState,
  bumpMemoryRevision,
} from './state.js'
import { privateRecall, privateRemember, privateUpdate, readMemoryByRef, drainPrivateWrites } from './memory.js'
import { ingestInboundBatch, INBOUND_TYPE } from './inbound.js'
import { grantIntegration, revokeIntegration, integrationAuthorized, PROJECTION, registerHumanFilter, removeHumanFilter } from './integration-access.js'
import { FACTUAL_POLICY } from './memory-policy.js'
import { rememberIntegrationEvidence } from './integration-evidence.js'
import { scopeGenerationOf } from './consolidation-ledger.js'
import { normalizeMemoryContext } from './context.js'
import { memoryRef } from './paths.js'
import { fishProjectionOrigins, shownInFishProjection } from './fish-projection.js'
import { exportManagedMemory, backupTransfer, readTransferBackup, importManagedMemory, removeManagedMemory, snapshotHash, snapshotEnvelope, validateSnapshot, validateTransactionId } from './memory-transfer.js'

export const INTEGRATION_PROTOCOL = 'dsh.memory-integration'
export const INTEGRATION_VERSION = 1
export const INTEGRATION_SERVICE = 'memoryIntegration'
export const INTEGRATION_CAPABILITIES = Object.freeze([
  'managed-library', 'session-binding', 'factual-policy', 'recall', 'read', 'write', 'update', 'projection', 'human-inbound', 'consolidation', 'disconnect', 'portable-transfer',
])
const services = new Set()
const preparingInputs = new AsyncLocalStorage()

// A consumer can relay the native desk message back to us in beforeMemoryStep.
// Share the host journal and its admission checks only for that exact input.
function mirrorsNativeInput(row, binding, batchId, messages) {
  const step = preparingInputs.getStore()
  if (step?.row !== row || step.sessionId !== binding.memoryIntegration?.sessionId
    || step.generation !== scopeGenerationOf(binding) || messages?.length !== 1) return false
  const message = messages[0]
  if (message?.role !== 'user' || message.id !== batchId) return false
  const context = normalizeMemoryContext({ ...binding.memoryContext, ...message.context })
  return step.native.some(native => native.id === message.id
    && (!native.source.speakerId || native.source.speakerId === context.speakerId)
    && isDeepStrictEqual(normalizeMemoryContext(native.context), context)
    && isDeepStrictEqual(native.content, message.content))
}

const hash = value => crypto.createHash('sha256').update(value).digest('hex').slice(0, 24)
const projectedMemoryId = (consumerId, ownerId, eventId) => `mem-${hash(JSON.stringify([consumerId, ownerId, eventId]))}`
const execFor = id => ({ agent: { session: { header: { id } } } })
const idOf = value => {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,159}$/.test(value)) throw new Error('invalid integration identity')
  return value
}

export function integrationViews() { return [...services].flatMap(service => service.list()) }
export function prepareIntegrationStep(payload) {
  const sessionId = payload?.agent?.session?.header?.id
  const active = [...services].filter(service => service.ownsActiveSession(sessionId))
  if (!active.length) return null
  return (async () => {
    let prepared
    for (const service of active) prepared = await service.prepareStep(payload)
    return prepared
  })()
}

// Resolve only cited events and keep their current revisions local to this call.
// A room switch or revoked grant during beforeMemoryStep invalidates the snapshot.
function handoffRefs(projection, binding, generation) {
  const integration = binding?.memoryIntegration
  if (!integration || integration.consumerId !== `dsh-fish:${integration.ownerId}`
    || binding.memoryContext?.channelId !== 'owner:desk' || !binding.libraryId || binding.useLibrary === false
    || generation !== scopeGenerationOf(binding) || !integrationAuthorized(binding)) return []
  const origins = fishProjectionOrigins(projection, integration.sessionId)
  if (!origins.size) return []
  const { libraryId } = binding
  const { entries } = readPrivateIndex(libraryId)
  const refs = []
  for (const eventId of origins.keys()) {
    const id = projectedMemoryId(integration.consumerId, integration.ownerId, eventId)
    const entry = entries[id]
    if (entry?.integrationOrigin?.eventId === eventId && shownInFishProjection(entry, origins, integration)) {
      refs.push(memoryRef({ scope: 'private', libraryId, id, entry }))
    }
  }
  return refs
}

export function sanitizeIntegrationMemory(sessionId, decision) {
  for (const service of services) decision = service.sanitizeDecision(sessionId, decision)
  return decision
}
export function setIntegrationConnection(id, options) {
  const service = [...services].find(item => item.list().some(row => row.id === id))
  if (!service) throw new Error('memory consumer is unavailable')
  return service.setConnection(id, options)
}

/** Public, optional Cordis service. Consumers are trusted plugins, never model input. */
export function createIntegrationService({ ctx = null, changed = bumpMemoryRevision } = {}) {
  const consumers = new Map()
  let closed = false
  const manifest = Object.freeze({ protocol: INTEGRATION_PROTOCOL, version: INTEGRATION_VERSION, provider: 'dsh-memu-memory', backend: 'memu', label: 'MemU', capabilities: INTEGRATION_CAPABILITIES,
    tools: ['memu_private_remember', 'memu_private_update', 'memu_private_recall', 'memu_private_list', 'memu_private_archive', 'memu_private_unpin'] })
  const saved = id => loadState().memoryIntegrations?.[id] || null
  const persist = (id, connection) => {
    saveState(updateState(state => { state.memoryIntegrations ||= {}; state.memoryIntegrations[id] = connection; return state }))
    flushState()
    changed()
  }
  const view = row => {
    const connection = saved(row.id)
    const transfer = row.descriptor.transferStatus?.() || null
    if (row.pendingRequest && ((row.pendingRequest.enabled === row.descriptor.isEnabled() && !row.descriptor.isPaused?.())
      || (transfer && transfer.id !== row.pendingRequest.transferId))) row.pendingRequest = null
    return { id: row.id, label: row.descriptor.label, version: row.descriptor.version || '',
      compatible: row.compatible, missingCapabilities: row.missing,
      connected: row.descriptor.isEnabled() === true && row.descriptor.isPaused?.() !== true && connection?.enabled === true && !connection.frozen && !row.suspended && row.compatible,
      paused: row.descriptor.isPaused?.() === true || (connection?.enabled === true && connection?.frozen === true) || row.suspended === true,
      transfer,
      // 连接请求可能需要用户在原插件确认，单独展示待确认状态。
      pending: row.pendingRequest || null,
      libraryId: connection?.libraryId || null, ownerId: row.ownerId,
      lastError: row.lastError || null, capabilities: manifest.capabilities }
  }
  function requireActive(row) {
    if (closed || consumers.get(row.id) !== row || !view(row).connected) throw new Error('MEMORY_INTEGRATION_OFFLINE: reconnect the memory provider')
    return saved(row.id)
  }
  function grant(row, connection) {
    grantIntegration(connection, sessionId => row.descriptor.isEnabled() === true && row.descriptor.isPaused?.() !== true
      && !row.suspended && row.descriptor.ownsSession(sessionId) === true)
  }
  function restoreSession(id, connection) {
    const binding = getSessionBinding(id)
    if (binding?.memoryIntegration?.connectionId !== connection.connectionId) return
    const previous = connection.previousBindings?.[id]
    deleteSessionBinding(id)
    // Keep a privacy tombstone even after restoring the original scope.
    setSessionBinding(id, { ...(previous || { libraryId: null, useLibrary: false, useGlobal: false }),
      ...(connection.exclusive ? { useLibrary: false, useGlobal: false } : {}),
      globalCurationAllowed: false, scopeGeneration: Number(binding.scopeGeneration || 0) + 1,
      guideRulesKey: null, guideLost: true, injectedIds: [], lastInjectedUserMessageId: null })
  }
  async function bind(row, sessionId, context = {}) {
    const connection = requireActive(row)
    idOf(sessionId)
    if (!row.descriptor.ownsSession(sessionId)) throw new Error('session is not owned by the registered consumer')
    const old = getSessionBinding(sessionId)
    if (old?.consolidationFork) throw new Error('a consolidation worker cannot be claimed as a primary integration session')
    if (old?.memoryIntegration && (old.memoryIntegration.consumerId !== row.id || old.memoryIntegration.ownerId !== row.ownerId)) throw new Error('session already belongs to another memory integration')
    if (!Object.hasOwn(connection.previousBindings || {}, sessionId)) {
      connection.previousBindings = { ...connection.previousBindings, [sessionId]: old ? structuredClone(old) : null }
      persist(row.id, connection)
    }
    const memoryContext = { characterId: row.ownerId, channelId: context.channelId || `session:${sessionId}` }
    if (context.speakerId) memoryContext.speakerId = context.speakerId
    if (old?.memoryIntegration?.connectionId === connection.connectionId
      && JSON.stringify(old.memoryContext) === JSON.stringify(memoryContext)) return old
    const library = getLibrary(connection.libraryId)
    return setSessionBinding(sessionId, {
      libraryId: library.id, scopeKey: library.scopeKey, useLibrary: true, useGlobal: false,
      domain: 'general', domainOverride: 'general', domainSource: 'integration', scopeSource: 'integration',
      memoryIntegration: { consumerId: row.id, ownerId: row.ownerId, connectionId: connection.connectionId, sessionId, policy: FACTUAL_POLICY },
      memoryContext, globalCurationAllowed: false,
      guideRulesKey: null, guideLost: true, injectedIds: [], lastInjectedUserMessageId: null,
    })
  }
  function enqueue(row, fn) {
    const work = row.queue.catch(() => {}).then(fn)
    row.queue = work.catch(error => { row.lastError = String(error?.message || error); changed() })
    return work
  }
  async function operation(row, fn) {
    requireActive(row)
    const task = Promise.resolve().then(fn)
    row.operations.add(task)
    try { return await task } finally { row.operations.delete(task) }
  }
  // Legacy consumers can switch directly; modern consumers reach this activation
  // only through the verified transfer endpoint after their owner confirms.
  async function change(row, { enabled, confirmed = false } = {}) {
    if (typeof enabled !== 'boolean') throw new Error('enabled must be boolean')
    if (enabled && confirmed !== true) throw new Error('connection confirmation is required')
    if (enabled && !row.compatible) throw new Error(`unsupported memory capabilities: ${row.missing.join(', ')}`)
    const before = saved(row.id)
    if (!enabled) {
      await row.descriptor.setEnabled(false)
      if (before) {
        revokeIntegration(before)
        for (const id of Object.keys(before.previousBindings || {})) restoreSession(id, before)
        // 已恢复全部原绑定后清空 previousBindings：下次重连 bind 时才记录当时的最新绑定，二次断开不再拿陈旧快照覆盖用户配置。
        persist(row.id, { ...before, enabled: false, previousBindings: {} })
      }
      row.lastError = null
      return view(row)
    }
    if (before?.enabled && !before.frozen && before.ownerId === row.ownerId && row.descriptor.isEnabled()) {
      row.suspended = false
      grant(row, before)
      return view(row)
    }
    const scopeKey = `memory-integration-${hash(row.id + ':' + row.ownerId)}`
    const library = createLibrary({ name: row.descriptor.label, scopeKey })
    updateState(state => { state.libraries[library.id].memoryIntegration = { consumerId: row.id, ownerId: row.ownerId }; return state })
    const connection = { ...before, consumerId: row.id, ownerId: row.ownerId, connectionId: crypto.randomUUID(), libraryId: library.id, exclusive: Boolean(row.descriptor.requestConnection),
      enabled: true, frozen: false, connectedAt: before?.ownerId === row.ownerId ? before.connectedAt : new Date().toISOString(), previousBindings: {} }
    persist(row.id, connection)
    row.suspended = false
    grant(row, connection)
    try {
      await row.descriptor.setEnabled(true)
      for (const session of row.descriptor.sessions()) await bind(row, session.id, session.context)
      row.lastError = null
      return view(row)
    } catch (error) {
      revokeIntegration(connection)
      for (const id of Object.keys(saved(row.id)?.previousBindings || {})) restoreSession(id, saved(row.id))
      persist(row.id, before || { ...connection, enabled: false })
      await row.descriptor.setEnabled(false)
      throw error
    }
  }
  const service = {
    manifest,
    sanitizeDecision(sessionId, decision) {
      const row = [...consumers.values()].find(row => view(row).connected && row.descriptor.ownsSession(sessionId))
      if (!row?.descriptor.sanitizeMemory || !Array.isArray(decision?.messages)) return decision
      return { ...decision, messages: decision.messages.map(message => {
        if (message?.source?.kind !== 'plugin:dsh-memu-memory') return message
        return { ...message, content: (message.content || []).map(block => block.type === 'text' && !block.text.startsWith('<memory-guide')
          ? { ...block, text: row.descriptor.sanitizeMemory(block.text) } : block) }
      }) }
    },
    ownsActiveSession: sessionId => Boolean(sessionId && [...consumers.values()].some(row => view(row).connected && row.descriptor.ownsSession(sessionId))),
    async prepareStep(payload) {
      const sessionId = payload?.agent?.session?.header?.id
      if (!sessionId) return
      let shownRefs
      for (const row of consumers.values()) {
        if (!view(row).connected || !row.descriptor.ownsSession(sessionId)) continue
        const context = row.descriptor.contextForStep?.(payload) || row.descriptor.sessionContext?.(sessionId) || {}
        const binding = await bind(row, sessionId, context)
        const messages = payload.decision?.messages || []
        const lastAssistant = messages.findLastIndex(message => message?.role === 'assistant')
        const native = messages.slice(lastAssistant + 1)
          .filter(message => message?.role === 'user' && message.source?.kind === 'user'
            && (!row.descriptor.acceptHuman || row.descriptor.acceptHuman(message, sessionId)))
          .map(message => ({ ...message, context: { characterId: row.ownerId,
            ...(row.descriptor.contextForStep?.({ ...payload, decision: { ...payload.decision, messages: [message] } }) || context) } }))
        rememberIntegrationEvidence(sessionId, native)
        const step = { row, sessionId, generation: scopeGenerationOf(binding), native }
        try { await preparingInputs.run(step, () => row.descriptor.beforeMemoryStep?.(payload)) }
        finally { step.native = [] }
        if (context.projection && (payload.step == null || payload.step === 1) && payload.decision?.kind === 'enter') {
          shownRefs = handoffRefs(context.projection, getSessionBinding(sessionId), step.generation)
        }
      }
      return shownRefs
    },
    list: () => [...consumers.values()].map(view),
    setConnection(id, options) {
      const row = consumers.get(id)
      if (!row || closed) throw new Error('memory consumer is unavailable')
      if (typeof options?.enabled !== 'boolean') return Promise.reject(new Error('enabled must be boolean'))
      if (options.enabled && !row.compatible) return Promise.reject(new Error(`unsupported memory capabilities: ${row.missing.join(', ')}`))
      if (row.descriptor.requestConnection) {
        return Promise.resolve(row.descriptor.requestConnection(options)).then(result => {
          if (result?.ok === false) throw new Error(result.error || 'memory connection request failed')
          row.pendingRequest = result?.pending ? { requestId: result.requestId, enabled: options.enabled,
            transferId: row.descriptor.transferStatus?.()?.id || null, at: new Date().toISOString() } : null
          changed()
          return { ...result, awaitingConfirmation: Boolean(row.pendingRequest) }
        })
      }
      return enqueue(row, () => change(row, options))
    },
    registerConsumer(descriptor) {
      if (closed || descriptor?.protocol !== INTEGRATION_PROTOCOL || descriptor.versionRange !== 1) throw new Error('unsupported memory integration protocol')
      const id = idOf(descriptor.id), ownerId = idOf(descriptor.ownerId)
      if (consumers.has(id)) throw new Error('memory consumer is already registered')
      for (const key of ['isEnabled', 'setEnabled', 'ownsSession', 'sessions']) if (typeof descriptor[key] !== 'function') throw new Error(`consumer requires ${key}`)
      const missing = (descriptor.requires || []).filter(capability => !manifest.capabilities.includes(capability))
      const row = { id, ownerId, descriptor, missing, compatible: missing.length === 0, suspended: descriptor.isPaused?.() === true, queue: Promise.resolve(), operations: new Set(), lastError: null }
      consumers.set(id, row)
      const previous = saved(id)
      registerHumanFilter({ consumerId: id, ownerId }, descriptor.acceptHuman)
      if (previous?.enabled && !previous.frozen && !row.suspended && previous.ownerId === ownerId && descriptor.isEnabled() && row.compatible) {
        grant(row, previous)
        for (const session of descriptor.sessions()) void bind(row, session.id, session.context).catch(error => { row.lastError = String(error?.message || error); changed() })
      }
      else if (previous?.enabled && previous.ownerId === ownerId && !descriptor.isEnabled()) {
        for (const sessionId of Object.keys(previous.previousBindings || {})) restoreSession(sessionId, previous)
        persist(id, { ...previous, enabled: false })
      }
      changed()
      return {
        manifest, status: () => view(row), setConnection: options => service.setConnection(id, options),
        transfer: {
          async freeze() {
            const connection = saved(id)
            if (!connection) throw new Error('source memory connection is missing')
            persist(id, { ...connection, frozen: true })
            revokeIntegration(connection)
            await Promise.allSettled([...row.operations, row.queue])
            await drainPrivateWrites(connection.libraryId)
          },
          exportSnapshot() {
            const connection = saved(id)
            return exportManagedMemory(connection?.libraryId, ownerId, connection?.transferEnvelope || {})
          },
          backup: (snapshot, transactionId) => backupTransfer(validateSnapshot(snapshot, ownerId), 'memory', transactionId),
          async stage(snapshot, transactionId) {
            validateTransactionId(transactionId)
            validateSnapshot(snapshot, ownerId)
            const previous = saved(id)
            if (previous?.enabled && !previous.frozen) throw new Error('target provider must be inactive before migration')
            if (previous?.stagedTransaction === transactionId && previous.stagedHash && previous.stagedHash !== snapshotHash(snapshot)) throw new Error('staged snapshot does not match the transaction')
            const scopeKey = `memory-integration-${hash(id + ':' + ownerId)}`
            const library = createLibrary({ name: descriptor.label, scopeKey })
            updateState(state => { state.libraries[library.id].memoryIntegration = { consumerId: id, ownerId }; return state })
            persist(id, { consumerId: id, ownerId, libraryId: library.id, enabled: false, frozen: true,
              connectionId: crypto.randomUUID(), previousBindings: {}, stagedTransaction: transactionId,
              transferEnvelope: snapshotEnvelope(snapshot) })
            // 二次迁移复用同一 scopeKey 托管库时显式重置目标内容，避免残留旧库触发 "target memory library is not empty" 永久卡死。
            const result = importManagedMemory(library.id, snapshot, ownerId, { replaceExisting: true })
            persist(id, { ...saved(id), stagedHash: result.hash })
            return result
          },
          activate: transactionId => enqueue(row, async () => {
            validateTransactionId(transactionId)
            let connection = saved(id)
            if (connection?.stagedTransaction !== transactionId) throw new Error('staged provider memory does not match the transaction')
            if (connection.activatedTransaction === transactionId && connection.enabled && !connection.frozen
              && descriptor.isEnabled() && descriptor.isPaused?.() !== true) return view(row)
            if (!connection.stagedHash) {
              // Older staged connections omitted their receipt and JSON key positions.
              const snapshot = readTransferBackup(transactionId, ownerId)
              connection = { ...connection, stagedHash: snapshotHash(snapshot), transferEnvelope: snapshotEnvelope(snapshot) }
              persist(id, connection)
            }
            if (snapshotHash(exportManagedMemory(connection.libraryId, ownerId, connection.transferEnvelope)) !== connection.stagedHash) throw new Error('staged memory verification failed; activation blocked')
            await change(row, { enabled: true, confirmed: true })
            persist(id, { ...saved(id), activatedTransaction: transactionId })
            return view(row)
          }),
          async removeSource(snapshot, transactionId) {
            validateTransactionId(transactionId)
            validateSnapshot(snapshot, ownerId)
            const connection = saved(id)
            if (connection?.removedTransaction === transactionId && !getLibrary(connection.libraryId)) {
              if (connection.removalHash !== snapshotHash(snapshot)) throw new Error('source cleanup receipt mismatch')
              return removeManagedMemory(connection.libraryId, ownerId, connection.removalHash, connection.transferEnvelope || {}, { resumeCleanup: true })
            }
            if (!connection?.frozen) throw new Error('source provider must be frozen before cleanup')
            if (snapshotHash(exportManagedMemory(connection.libraryId, ownerId, connection.transferEnvelope || {})) !== snapshotHash(snapshot)) throw new Error('source memory changed during migration; source retained')
            // Restore session scopes before deleting the managed library and its bindings.
            for (const sessionId of Object.keys(connection.previousBindings || {})) restoreSession(sessionId, connection)
            persist(id, { ...connection, enabled: false, removedTransaction: transactionId, removalHash: snapshotHash(snapshot) })
            await removeManagedMemory(connection.libraryId, ownerId, snapshotHash(snapshot), connection.transferEnvelope || {})
          },
        },
        bindSession: (sessionId, context) => bind(row, sessionId, context),
        releaseSession(sessionId) {
          const connection = saved(id)
          if (connection) restoreSession(sessionId, connection)
        },
        async recall({ sessionId, context, query, topK = 5 }) {
          return operation(row, async () => {
            await bind(row, sessionId, context)
            return privateRecall({ exec: execFor(sessionId), query, topK })
          })
        },
        async read({ sessionId, context, id: memoryId }) {
          await bind(row, sessionId, context)
          return readMemoryByRef({ exec: execFor(sessionId), id: memoryId })
        },
        async write({ sessionId, context, ...input }) {
          return operation(row, async () => {
            await bind(row, sessionId, context)
            return privateRemember({ ...input, exec: execFor(sessionId) })
          })
        },
        async update({ sessionId, context, ...input }) {
          return operation(row, async () => {
            await bind(row, sessionId, context)
            return privateUpdate({ ...input, exec: execFor(sessionId) })
          })
        },
        async consolidate({ sessionId, context, ...options }) {
          return operation(row, async () => {
            await bind(row, sessionId, context)
            const { requestPrivateConsolidation } = await import('./private.js')
            return requestPrivateConsolidation(ctx, sessionId, options)
          })
        },
        project(input) {
          return enqueue(row, async () => {
            const connection = requireActive(row)
            if (!row.descriptor.ownsSession(input.sessionId)) throw new Error('session is not owned by the registered consumer')
            if (getSessionBinding(input.sessionId)?.memoryIntegration?.connectionId !== connection.connectionId) await bind(row, input.sessionId, input.context)
            const sourceId = idOf(input.eventId)
            const origin = { consumerId: id, ownerId, eventId: sourceId, refs: (input.refs || []).filter(value => typeof value === 'string').slice(0, 16),
              kind: String(input.kind || 'inferred').slice(0, 40), occurredAt: input.occurredAt || null }
            const memoryId = projectedMemoryId(id, ownerId, sourceId)
            const existing = loadPrivateIndex(connection.libraryId).entries[memoryId]
            if (existing) return { id: memoryId, status: existing.status === 'pending_review' ? 'pending_review' : 'duplicate' }
            // Projection never changes the live room's audience or worker generation.
            const parent = getSessionBinding(input.sessionId)
            const projectionSession = `projection-${crypto.randomUUID()}`
            // A projected event carries its own affect; the live room's running mood must
            // not tint an independent historical event, so the fork starts with mood: null.
            setSessionBinding(projectionSession, { ...parent, consolidationFork: true, mood: null, parentSessionId: input.sessionId,
              parentScopeGeneration: scopeGenerationOf(parent), memoryOwnerSessionId: null,
              memoryContext: normalizeMemoryContext({ ...input.context, characterId: ownerId }) })
            try {
              const result = await privateRemember({ exec: execFor(projectionSession), content: input.text, title: input.title,
                observedAt: input.occurredAt, source: input.source || 'inferred', speakerId: input.speakerId || null,
                allowDuplicate: true, [PROJECTION]: { id: memoryId, origin } })
              return { id: result.id, status: result.entry?.status === 'pending_review' ? 'pending_review' : 'active' }
            } finally { deleteSessionBinding(projectionSession) }
          })
        },
        async ingest({ sessionId, context, batchId, messages }) {
          const binding = await bind(row, sessionId, context)
          const producer = mirrorsNativeInput(row, binding, batchId, messages) ? 'host.user' : id
          const result = ingestInboundBatch({ ctx, sessionId, batch: { type: INBOUND_TYPE, version: 1, producer, batchId, messages } })
          rememberIntegrationEvidence(sessionId, messages)
          return result
        },
        dispose() {
          if (consumers.get(id) !== row) return
          const connection = saved(id)
          if (connection) revokeIntegration(connection)
          removeHumanFilter({ consumerId: id, ownerId })
          consumers.delete(id)
          changed()
        },
      }
    },
    dispose() {
      closed = true
      for (const row of consumers.values()) { const connection = saved(row.id); if (connection) revokeIntegration(connection); removeHumanFilter({ consumerId: row.id, ownerId: row.ownerId }) }
      consumers.clear()
      services.delete(service)
      changed()
    },
  }
  services.add(service)
  return service
}

export function registerIntegrationService(ctx) {
  if (typeof ctx.provide !== 'function') { ctx.logger?.warn?.('dsh-memu-memory: optional memoryIntegration service unavailable'); return () => {} }
  const service = createIntegrationService({ ctx })
  ctx.provide(INTEGRATION_SERVICE, service)
  const off = ctx.inject?.(['fishMemory'], scope => {
    const directory = scope.get?.('fishMemory')
    if (directory?.manifest?.protocol !== INTEGRATION_PROTOCOL || directory.manifest.version !== 1) return
    const unregister = directory.registerProvider(service)
    scope.effect?.(() => unregister)
  })
  return async () => { if (typeof off === 'function') await off(); else await off?.dispose?.(); service.dispose() }
}
