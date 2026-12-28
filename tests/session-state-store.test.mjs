import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { buildDefaultSettings } from '../lib/settings-schema.js'
import {
  createSessionStateStore,
  mergeState,
  normalizeCwd,
  policyFor,
} from '../lib/storage/index.js'
import { memoryRefKey } from '../lib/paths.js'
import { scopeGenerationOf } from '../lib/consolidation-ledger.js'
import { libraryAccessible } from '../lib/integration-access.js'
import { normalizeMemoryContext } from '../lib/context.js'
import { BASE_AROUSAL, normalizeEmotion, derivedValence } from '../lib/mood.js'
import { localCalendarDay } from '../lib/temporal.js'

function messageChannelOf(source) {
  const channel = source?.kind === 'user' ? source.channel
    : /^channel[-:]/.test(source?.kind || '') ? source.kind.slice(8) : null
  return typeof channel === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(channel.trim())
    ? channel.trim().toLowerCase() : null
}

function detectDomain({ agentPreset, cwd, messageChannel } = {}) {
  const text = `${agentPreset || ''} ${cwd || ''}`.toLowerCase()
  if (/(roleplay|role-play|character|persona|rp[-_ ]|沉浸|角色扮演)/.test(text)) return 'rp'
  if (messageChannel) return 'general'
  if (cwd) return 'coding'
  return 'general'
}

function createHarness({ sessions = {}, libraries = {}, settings = {}, workspacePolicies = {}, stamp, libraryIds = [], warn = () => {} } = {}) {
  let current = mergeState({ settings, libraries, sessions, workspacePolicies }, buildDefaultSettings())
  let writes = 0
  let flushes = 0
  let mergedWrites = 0
  let externallyChanged = false
  let readFailure = false
  let uuidCounter = 0
  const clock = stamp || (() => new Date().toISOString())
  const fixture = {
    get state() { return current },
    get writes() { return writes },
    get flushes() { return flushes },
    get mergedWrites() { return mergedWrites },
    setExternallyChanged(value) { externallyChanged = value },
    setReadFailure(value) { readFailure = value },
    loadState: () => current,
    saveState(next) {
      current = next
      writes += 1
      return next
    },
    updateState(fn) {
      const draft = structuredClone(current)
      const next = fn(draft) || draft
      current = next
      writes += 1
      return next
    },
    updateMergedLocked(fn) {
      const draft = structuredClone(current)
      const result = fn(draft)
      current = draft
      mergedWrites += 1
      return result
    },
    flushState() { flushes += 1 },
    pendingCacheExternallyChanged: () => externallyChanged,
    isReadFailureFallback: () => readFailure,
    stamp: clock,
    randomUUID: () => `fixed-${++uuidCounter}`,
  }
  const ids = [...libraryIds]
  const ensureLibraryForCwd = (cwd) => {
    const scopeKey = normalizeCwd(cwd) || '__default__'
    const existing = Object.entries(current.libraries)
      .find(([, lib]) => !lib.memoryIntegration && lib.scopeKey === scopeKey && lib.archived !== true)
    if (existing) return { id: existing[0], ...structuredClone(existing[1]) }
    const id = ids.shift() || `lib-${Object.keys(current.libraries).length + 1}`
    const library = {
      id,
      scopeKey,
      name: scopeKey === '__default__' ? 'Default' : scopeKey.split('/').pop(),
      archived: false,
      updatedAt: clock(),
    }
    current.libraries[id] = library
    return { ...library }
  }
  const restoreLibrary = (id) => {
    const library = current.libraries[id]
    if (!library) return null
    library.archived = false
    delete library.archivedBy
    library.updatedAt = clock()
    return { ...library }
  }
  const adoptDefaultLibrary = (id, cwd) => {
    const library = current.libraries[id]
    const scopeKey = normalizeCwd(cwd)
    if (!library || !scopeKey || scopeKey === '__default__') return null
    library.scopeKey = scopeKey
    library.name = scopeKey.split('/').pop() || library.name
    library.updatedAt = clock()
    return { ...library }
  }
  const harness = {
    fixture,
    store: createSessionStateStore({
      loadState: fixture.loadState,
      saveState: fixture.saveState,
      updateState: fixture.updateState,
      flushState: fixture.flushState,
      pendingCacheExternallyChanged: fixture.pendingCacheExternallyChanged,
      isReadFailureFallback: fixture.isReadFailureFallback,
      updateMergedLocked: fixture.updateMergedLocked,
      stamp: clock,
      warn,
      memoryRefKey,
      scopeGenerationOf,
      normalizeCwd,
      policyFor,
      libraryAccessible,
      detectDomain,
      messageChannelOf,
      restoreLibrary,
      adoptDefaultLibrary,
      ensureLibraryForCwd,
      normalizeMemoryContext,
      normalizeEmotion,
      derivedValence,
      baseArousal: BASE_AROUSAL,
      localCalendarDay,
      randomUUID: fixture.randomUUID,
    }),
    warn,
  }
  return harness
}

function sessionState(sessionId, scopeKey = normalizeCwd(path.join('workspace', 'demo'))) {
  return {
    [sessionId]: {
      scopeKey,
      libraryId: 'lib1',
      useLibrary: true,
      useGlobal: true,
      domain: 'coding',
      domainOverride: 'coding',
      domainSource: 'auto',
    },
  }
}

test('setSessionMood seeds the 0.35 arousal baseline while keeping explicit zero and legacy defaults', () => {
  const harness = createHarness({
    libraries: { lib1: { scopeKey: '__default__', archived: false } },
    sessions: sessionState('s1', '__default__'),
  })
  const { store } = harness
  const emotion = normalizeEmotion({ joy: 1, anger: 0, sorrow: 0, fear: 0 })

  for (const arousal of [undefined, null, 'loud', Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(store.setSessionMood('s1', { emotion, arousal }).mood.arousal, BASE_AROUSAL)
  }
  for (const [arousal, expected] of [[0, 0], [5, 1], [-3, 0]]) {
    assert.equal(store.setSessionMood('s1', { emotion, arousal }).mood.arousal, expected)
  }

  // Legacy valence-only shape: valence kept, arousal baseline, dominance still defaults to 0.
  const legacy = store.setSessionMood('s1', { valence: -0.6 }).mood
  assert.equal(legacy.emotion, null)
  assert.equal(legacy.valence, -0.6)
  assert.equal(legacy.arousal, BASE_AROUSAL)
  assert.equal(legacy.dominance, 0)
  const legacyClamp = store.setSessionMood('s1', { valence: 9, dominance: -9 }).mood
  assert.equal(legacyClamp.valence, 1)
  assert.equal(legacyClamp.dominance, -1)
})

test('mood boundary: ensureSession auto domain repair retires a stale session mood', () => {
  const cwd = path.join('workspace', 'domain-bypass')
  const scopeKey = normalizeCwd(cwd)
  const mood = () => ({ valence: 0.8, emotion: { joy: 1, anger: 0, sorrow: 0, fear: 0 }, arousal: 0.6, dominance: 0, at: 1 })
  const harness = createHarness({
    libraries: { lib1: { scopeKey, archived: false } },
    sessions: {
      switched: {
        scopeKey, libraryId: 'lib1', useLibrary: true, useGlobal: true,
        domain: 'coding', domainOverride: 'coding', domainSource: 'auto', mood: mood(),
      },
      kept: {
        scopeKey, libraryId: 'lib1', useLibrary: true, useGlobal: true,
        domain: 'general', domainOverride: 'general', domainSource: 'auto', mood: mood(),
      },
    },
  })
  const channel = { kind: 'user', channel: 'lobby' }
  const switched = harness.store.ensureSession('switched', { cwd, messageSource: channel })
  assert.equal(switched.domainOverride, 'general', 'auto repair moved the effective domain')
  assert.equal(switched.mood, null, 'a bypassed automatic domain change retires the old mood')

  const kept = harness.store.ensureSession('kept', { cwd, messageSource: channel })
  assert.equal(kept.mood.emotion.joy, 1, 'an unchanged domain keeps the mood')
})

test('mood boundary: setSessionBinding retires mood on domain or fixed identity change only', () => {
  const { store } = createHarness({})
  const freshMood = () => ({ valence: 0.8, emotion: { joy: 1, anger: 0, sorrow: 0, fear: 0 }, arousal: 0.6, dominance: 0, at: 1 })
  const baseBinding = () => ({ domain: 'general', domainOverride: 'general', domainSource: 'chosen',
    memoryContext: { characterId: 'alice', worldId: 'world', branchId: 'main', channelId: 'room' }, scopeGeneration: 2 })
  const seed = (sessionId, extra = {}) => store.setSessionBinding(sessionId, { ...baseBinding(), ...extra, mood: freshMood() })
  const moodOf = sessionId => store.getSessionBinding(sessionId).mood

  for (const key of ['characterId', 'worldId', 'channelId', 'branchId']) {
    seed(key)
    store.setSessionBinding(key, { memoryContext: { ...baseBinding().memoryContext, [key]: 'elsewhere' } })
    assert.equal(moodOf(key), null, key + ' switch retires the old mood')
  }
  seed('domain')
  store.setSessionBinding('domain', { domainOverride: 'coding', domainSource: 'chosen' })
  assert.equal(moodOf('domain'), null)

  seed('same')
  for (const patch of [
    { domainOverride: 'general' }, { domain: 'rp' },
    { memoryContext: { ...baseBinding().memoryContext, knownBy: ['alice'] } },
    { memoryContext: { ...baseBinding().memoryContext, speakerId: 'speaker-2' } },
    { sceneTime: '2026-01-01T00:00:00.000Z' }, { scopeGeneration: 99 },
  ]) {
    store.setSessionBinding('same', patch)
    assert.deepEqual(moodOf('same'), freshMood(), JSON.stringify(patch))
  }
  seed('empty-identity', { memoryContext: { channelId: 'room' } })
  store.setSessionBinding('empty-identity', { memoryContext: { channelId: 'room', characterId: '', worldId: null } })
  assert.deepEqual(moodOf('empty-identity'), freshMood(), 'empty or absent identity is equivalent')

  // An explicit mood carried by the same patch wins over the boundary reset.
  seed('explicit')
  const explicit = { valence: -0.5, emotion: { joy: 0, anger: 0, sorrow: 1, fear: 0 }, arousal: 0.4, dominance: -0.2, at: 2 }
  store.setSessionBinding('explicit', { domainOverride: 'coding', mood: explicit })
  assert.deepEqual(moodOf('explicit'), explicit, 'an explicit mood survives a boundary change')
})

test('session state store validates dependencies and never imports state.js', () => {
  assert.throws(() => createSessionStateStore(), /requires loadState/)
  const source = fs.readFileSync(new URL('../lib/storage/session-state-store.js', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /from\s+['"]\.\.\/state\.js['"]/)
})

test('ensureSession creates or adopts libraries while keeping explicit conversation switches', () => {
  const cwd = path.join('workspace', 'ensure-project')
  const scopeKey = normalizeCwd(cwd)
  const harness = createHarness({
    settings: { newSessionDefault: 'off' },
    libraries: { lib1: { scopeKey: normalizeCwd(path.join('workspace', 'other')), archived: false } },
    libraryIds: ['lib-new'],
  })
  const created = harness.store.ensureSession('s1', { cwd, agentPreset: 'coding' })
  assert.equal(created.libraryId, 'lib-new', 'folder policy creates a library even when injection defaults off')
  assert.equal(created.useLibrary, false)
  assert.equal(created.useGlobal, false)
  assert.equal(created.domain, 'coding')
  assert.equal(created.domainSource, 'auto')
  assert.equal(created.scopeSource, 'auto')

  harness.fixture.state.settings.newSessionDefault = 'both'
  const second = harness.store.ensureSession('s2', { cwd: path.join('workspace', 'ensure-project'), createLibrary: false })
  assert.equal(second.libraryId, 'lib-new', 'an existing folder library is adopted without creating one')
  assert.equal(second.useLibrary, true)
  assert.equal(second.useGlobal, true)

  harness.store.setSessionBinding('s1', { useLibrary: true, useGlobal: false, domainOverride: 'rp', domainSource: 'chosen' })
  const rebound = harness.store.ensureSession('s1', { cwd, agentPreset: 'coding' })
  assert.equal(rebound.useLibrary, true, 'an explicit switch survives re-ensure')
  assert.equal(rebound.useGlobal, false)
  assert.equal(rebound.domainOverride, 'rp', 'an explicit domain survives re-ensure')
  assert.equal(rebound.domainSource, 'chosen')
})

test('ensureSession revives archived libraries, repairs placeholder libraries and bumps generation on late evidence', () => {
  const cwd = path.join('workspace', 'revive-project')
  const scopeKey = normalizeCwd(cwd)
  const harness = createHarness({
    settings: { newSessionDefault: 'both' },
    sessions: { auto: { scopeKey, libraryId: 'archived-lib', domain: 'coding', domainOverride: 'coding', domainSource: 'auto' } },
    libraries: {
      'archived-lib': { scopeKey, name: 'Default', archived: true, archivedBy: 'scan' },
      'placeholder-lib': { scopeKey: '__default__', name: '__default__', archived: false },
    },
  })
  const restored = harness.store.ensureSession('auto', { cwd, agentPreset: 'coding' })
  assert.equal(harness.fixture.state.libraries['archived-lib'].archived, false)
  assert.equal(restored.libraryId, 'archived-lib')
  assert.equal(restored.scopeGeneration, undefined, 'revival returns the restored binding without rewriting it')

  harness.store.setSessionBinding('placeholder', { libraryId: 'placeholder-lib', scopeKey: '__default__' })
  const adopted = harness.store.ensureSession('placeholder', { cwd })
  assert.equal(adopted.libraryId, 'placeholder-lib')
  assert.equal(harness.fixture.state.libraries['placeholder-lib'].scopeKey, scopeKey)
  assert.equal(harness.fixture.state.libraries['placeholder-lib'].name, 'revive-project')
  harness.store.ensureSession('placeholder', { cwd })
  assert.ok(harness.fixture.state.libraries['placeholder-lib'].lastUsedAt)

  harness.store.setSessionBinding('user-archived', { libraryId: 'user-lib', scopeKey })
  harness.fixture.state.libraries['user-lib'] = { scopeKey, name: 'User', archived: true, archivedBy: 'user' }
  const bound = harness.store.ensureSession('user-archived', { cwd })
  assert.equal(harness.fixture.state.libraries['user-lib'].archived, true, 'a user archive is never auto-revived')
  assert.equal(bound.libraryId, 'user-lib')

  harness.store.setSessionBinding('late', { scopeKey, libraryId: 'archived-lib', domain: 'coding', domainOverride: 'coding', domainSource: 'auto' })
  const before = harness.store.getSessionBinding('late').scopeGeneration || 0
  const channel = { kind: 'user', channel: 'qq' }
  const repaired = harness.store.ensureSession('late', { cwd, messageSource: channel })
  assert.equal(repaired.domainOverride, 'general')
  assert.equal(repaired.domainSource, 'auto')
  assert.equal(repaired.scopeGeneration, before + 1)
  const resumed = harness.store.ensureSession('late', { cwd })
  assert.equal(resumed.domainOverride, 'general')
  assert.equal(resumed.scopeGeneration, before + 1, 'the same evidence is idempotent')
})

test('ensureSession rejects managed libraries without an active grant', () => {
  const harness = createHarness({
    settings: { newSessionDefault: 'both' },
    libraries: { managed: { scopeKey: '__default__', memoryIntegration: { consumerId: 'c', ownerId: 'o' } } },
  })
  assert.throws(() => harness.store.ensureSession('s', { libraryId: 'managed' }), /active integration grant/)
})

test('memory references allocate once, persist high-water marks and retire on scope change', () => {
  const scopeKey = normalizeCwd(path.join('workspace', 'refs'))
  const harness = createHarness({
    libraries: { lib1: { scopeKey, archived: false } },
    sessions: sessionState('s1', scopeKey),
  })
  const { store, fixture } = harness
  const a = { scope: 'private', libraryId: 'lib1', id: 'mem-a' }
  const b = { scope: 'private', libraryId: 'lib1', id: 'mem-b' }
  const c = { scope: 'global', libraryId: null, id: 'mem-c' }
  assert.deepEqual(store.registerSessionMemoryRefs('s1', [a, b, a]), ['M1', 'M2', 'M1'])
  assert.equal(store.sessionMemoryRefAt('s1', 1), memoryRefKey(a))
  assert.equal(store.sessionMemoryRefAt('s1', 0), null)
  assert.equal(store.sessionMemoryRefAt('s1', 3), null)
  assert.equal(store.sessionMemoryRefAt('', 1), null)
  const before = fixture.writes
  assert.deepEqual(store.registerSessionMemoryRefs('s1', [b]), ['M2'])
  assert.equal(fixture.writes, before, 'known references do not rewrite state')
  assert.deepEqual(store.registerSessionMemoryRefs('s1', [b, c]), ['M2', 'M3'])
  assert.equal(fixture.mergedWrites, 2, 'new references reserve their whole batch on disk')
  assert.equal(fixture.state.sessions.s1.shortMemoryRefs.offset, 0)
  assert.equal(fixture.state.shortMemoryHighWater[Object.keys(fixture.state.shortMemoryHighWater)[0]], 3)

  fixture.setExternallyChanged(true)
  assert.equal(store.sessionMemoryRefAt('s1', 3), memoryRefKey(c))
  assert.equal(fixture.flushes, 1, 'externally changed state is flushed before trusting cached references')
  fixture.setExternallyChanged(false)

  store.setSessionBinding('s1', { memoryContext: { characterId: 'other' } })
  assert.equal(store.sessionMemoryRefAt('s1', 1), null, 'scope change retires aliases')
  assert.deepEqual(store.registerSessionMemoryRefs('s1', [a, c]), ['M4', 'M5'])

  store.deleteSessionBinding('s1')
  store.setSessionBinding('s1', { scopeKey, libraryId: 'lib1', useLibrary: true, useGlobal: true })
  assert.deepEqual(store.registerSessionMemoryRefs('s1', [a]), ['M6'], 'detached bindings keep their high-water mark')
  assert.equal(store.registerSessionMemoryRefs('', [a]).length, 0)

  fixture.setReadFailure(true)
  assert.deepEqual(store.registerSessionMemoryRefs('s1', [b]), [])
  fixture.setReadFailure(false)

  store.setSessionBinding('s1', { shortMemoryRefs: { offset: -1, scope: 'bad', slots: [] } })
  assert.throws(() => store.registerSessionMemoryRefs('s1', [b]), /invalid memory reference table/)
  store.setSessionBinding('s1', { shortMemoryRefs: undefined, shortMemoryHighWater: undefined })
  fixture.state.shortMemoryHighWater = { [memoryRefKey({ scope: 'private', libraryId: 'lib1', id: 'mem-a' })]: -1 }
  assert.equal(store.sessionMemoryRefAt('s1', 1), null, 'non-matching counter hash ignores unrelated entries')
})

test('markInjectedRefs commits immutable accepted messages and releases them cleanly', () => {
  const scopeKey = normalizeCwd(path.join('workspace', 'inject'))
  const harness = createHarness({
    stamp: () => '2026-12-24T10:00:00.000Z',
    libraries: { lib1: { scopeKey, archived: false } },
    sessions: sessionState('s1', scopeKey),
  })
  const { store, fixture } = harness
  const ref = { scope: 'private', libraryId: 'lib1', id: 'mem-1', revision: 'r1', entry: { content: 'never stored' } }
  const committed = store.markInjectedRefs('s1', [ref, { scope: 'private' }, { scope: 'global', id: 'g1' }], 5, {
    messageId: 'msg-1',
    hostTurn: 3,
    actions: {
      anchor: true,
      cue: { id: 'cue-1', text: 'remember this', sourceId: 'mem-1' },
      patch: { textureKey: 'warm' },
      anniversaries: { 'mem-1': '2026-12-24' },
      nudgeIds: ['mem-1'],
    },
  })
  assert.equal(committed.messageId, 'msg-1')
  assert.equal(committed.refs.length, 1, 'malformed references are filtered')
  assert.equal(committed.refs[0].entry, undefined)
  assert.equal(committed.effects.textureKey.value, undefined)
  assert.equal(fixture.flushes, 1)
  ref.revision = 'mutated'
  assert.equal(store.getSessionBinding('s1').acceptedMemoryMessages[0].refs[0].revision, 'r1')
  assert.equal(store.getSessionBinding('s1').anchorPushed, true)
  assert.equal(store.getSessionBinding('s1').activeCue.id, 'cue-1')
  assert.equal(store.getSessionBinding('s1').textureKey, 'warm')
  assert.equal(store.getSessionBinding('s1').anniversariesShown['mem-1'], '2026-12-24')
  assert.ok(store.getSessionBinding('s1').openLoopRemindedAt['mem-1'])
  assert.equal(store.getSessionBinding('s1').lastInjectedTurn, 5)

  const flushCount = fixture.flushes
  const snapshot = structuredClone(fixture.state)
  assert.equal(store.markInjectedRefs('s1', [ref], 6, { messageId: 'msg-1' }), null)
  assert.equal(fixture.flushes, flushCount, 'a duplicate admission does not flush')
  assert.deepEqual(fixture.state, snapshot, 'a duplicate admission is a no-op')

  const binding = store.getSessionBinding('s1')
  assert.deepEqual(store.recentMemoryRefs(binding, 6, 4).map(item => item.id), ['mem-1'])
  assert.deepEqual(store.recentMemoryRefs(binding, 2, 4), [])
  assert.deepEqual(store.recentMemoryRefs(binding, 6, 0), [])
  assert.deepEqual(store.recentMemoryRefs(binding, NaN, 4), [])

  store.setSessionBinding('s1', { scopeGeneration: 1 })
  assert.equal(store.markInjectedRefs('s1', [ref], 7, { messageId: 'msg-stale', generation: 0 }), null)
  const drifted = store.markInjectedRefs('s1', [ref], 7, { messageId: 'msg-drift', admittedToTranscript: true })
  assert.equal(drifted.generation, 1)

  store.setSessionBinding('s1', { injectionEpoch: 2 })
  assert.equal(store.markInjectedRefs('s1', [ref], 8, { messageId: 'msg-old-epoch', epoch: 0 }), null)

  fixture.state.sessions.s1.injectionEpoch = 0
  fixture.state.sessions.s1.scopeGeneration = 0
  const many = Array.from({ length: 405 }, (_, i) => ({ scope: 'global', id: `wide-${i}`, revision: 'r' }))
  const wide = store.markInjectedRefs('s1', many, 9, { messageId: 'msg-wide' })
  assert.equal(wide.refs.length, 400)
  assert.equal(store.getSessionBinding('s1').injectedIds.length, 400)
  assert.equal(store.getSessionBinding('s1').injectedIds[0], 'wide-5')
})

test('pending injection credentials keep only fresh entries and honor media restrictions', () => {
  const harness = createHarness({
    libraries: { lib1: { scopeKey: '__default__', archived: false } },
    sessions: sessionState('s1', '__default__'),
  })
  const { store, fixture } = harness
  for (let i = 0; i < 9; i += 1) {
    store.rememberPendingInjection('s1', { digest: `d-${i}`, messageId: `m-${i}`, turn: i, clock: i })
  }
  assert.equal(store.getSessionBinding('s1').pendingInjections.length, 8)
  assert.equal(store.findPendingInjection('s1', 'd-0'), null, 'oldest credential is evicted')
  assert.equal(store.findPendingInjection('s1', 'd-8').messageId, 'm-8')

  store.rememberPendingInjection('s1', {
    digest: 'media',
    messageId: 'media-message',
    actions: { media: { occurrenceIds: ['occ-1'] } },
  })
  assert.equal(store.findPendingInjection('s1', 'media'), null, 'media credentials require a matching message id')
  assert.equal(store.findPendingInjection('s1', 'media', 'other-message'), null)
  assert.equal(store.findPendingInjection('s1', 'media', 'media-message').messageId, 'media-message')

  fixture.updateState((state) => {
    state.sessions.s1.pendingInjections[0].at = new Date(Date.now() - 31 * 60 * 1000).toISOString()
    return state
  })
  const staleDigest = fixture.state.sessions.s1.pendingInjections[0].digest
  assert.equal(store.findPendingInjection('s1', staleDigest), null, 'credentials expire after 30 minutes')
  store.rememberPendingInjection('s1', { digest: 'fresh', messageId: 'fresh-message' })
  assert.equal(fixture.state.sessions.s1.pendingInjections.some(item => item.digest === staleDigest), false,
    'writes sweep expired credentials')
  store.forgetPendingInjection('s1', 'fresh-message')
  assert.equal(fixture.state.sessions.s1.pendingInjections.some(item => item.messageId === 'fresh-message'), false)
  assert.equal(store.rememberPendingInjection('s1', {}), null)
  assert.equal(store.findPendingInjection('s1', ''), null)
  assert.equal(store.forgetPendingInjection('s1', ''), null)
})

test('legacy injection accounting, error fields and reinjection markers stay observable', () => {
  const harness = createHarness({
    stamp: () => '2026-12-24T10:00:00.000Z',
    libraries: { lib1: { scopeKey: '__default__', archived: false } },
    sessions: sessionState('s1', '__default__'),
  })
  const { store, fixture } = harness
  store.markInjected('s1', ['__anchor__', 'mem-a'], 4)
  let binding = store.getSessionBinding('s1')
  assert.equal(binding.anchorPushed, true)
  assert.deepEqual(binding.injectedIds, ['mem-a'])
  assert.equal(binding.injectedAt['mem-a'], 4)
  assert.equal(binding.lastInjectedTurn, 4)
  assert.equal(binding.lastInjectedAt, '2026-12-24T10:00:00.000Z')
  assert.match(binding.injectionOwners['id:mem-a'], /^legacy:fixed-/)
  assert.equal(store.markInjected('', ['x'], 1), undefined)

  store.setRecallError('s1', 'recall failed')
  binding = store.getSessionBinding('s1')
  assert.equal(binding.lastRecallError, 'recall failed')
  assert.ok(binding.lastRecallErrorAt)
  const snapshot = structuredClone(fixture.state)
  store.setRecallError('s1', 'recall failed')
  assert.deepEqual(fixture.state, snapshot, 'the same error leaves state unchanged')
  store.setRecallError('s1', null)
  assert.equal(store.getSessionBinding('s1').lastRecallError, undefined)
  assert.equal(store.getSessionBinding('s1').lastRecallErrorAt, undefined)

  store.setInboundError('s1', 'inbound failed')
  assert.equal(store.getSessionBinding('s1').lastInboundError, 'inbound failed')
  store.setInboundError('s1', null)
  assert.equal(store.getSessionBinding('s1').lastInboundError, undefined)

  const pending = store.markReinjectPending('s1')
  assert.equal(pending.reinjectPending, true)
  assert.equal(pending.injectionEpoch, 1)
  assert.equal(store.clearReinjectPending('s1').reinjectPending, false)
  const released = store.releaseInjected('s1')
  assert.deepEqual(released.sessions.s1.injectedIds, [])
  assert.deepEqual(released.sessions.s1.injectedAt, {})
  assert.equal(released.sessions.s1.injectionEpoch, 2)
})

test('cues, mood, sleep, anniversaries and open loops keep their bounded bookkeeping', () => {
  const now = new Date(2026, 11, 24, 12, 0, 0)
  const harness = createHarness({
    stamp: () => new Date().toISOString(),
    libraries: { lib1: { scopeKey: '__default__', archived: false } },
    sessions: sessionState('s1', '__default__'),
  })
  const { store, fixture } = harness
  const armed = store.armCue('s1', { id: 'cue-1', text: 'x'.repeat(600), sourceId: 'mem-1', recallQuery: 'q'.repeat(300) })
  assert.equal(armed.activeCue.text.length, 500)
  assert.equal(armed.activeCue.recallQuery.length, 200)
  assert.equal(store.getActiveCue('s1').id, 'cue-1')
  assert.equal(store.consumeCue('s1', 'wrong'), false)
  assert.equal(store.consumeCue('s1', 'cue-1'), true)
  assert.equal(store.getActiveCue('s1'), null)
  assert.equal(store.getActiveCue('missing'), null)

  const emotion = normalizeEmotion({ joy: 0.5, anger: 0.2, sorrow: 0.2, fear: 0.1 })
  const mood = store.setSessionMood('s1', { emotion, arousal: 5, dominance: -5 })
  assert.ok(Math.abs(mood.mood.valence - derivedValence(emotion)) < 1e-12)
  assert.equal(mood.mood.arousal, 1)
  assert.equal(mood.mood.dominance, -1)
  assert.ok(Math.abs(store.getSessionMood('s1').emotion.joy - emotion.joy) < 1e-12)

  const slept = store.setLastSleepAt('s1')
  assert.ok(slept.lastSleepAt)
  assert.equal(store.setLastSleepAt('s1', '2026-12-24T00:00:00.000Z').lastSleepAt, '2026-12-24T00:00:00.000Z')
  assert.equal(store.getLastSleepAt('s1'), '2026-12-24T00:00:00.000Z')
  assert.equal(store.getLastSleepAt('missing'), null)

  store.markAnniversaryShown('s1', 'old', '2026-12-23')
  store.markAnniversaryShown('s1', 'mem-1', '2026-12-24')
  assert.equal(store.wasAnniversaryShown('s1', 'mem-1', '2026-12-24'), true)
  assert.equal(store.wasAnniversaryShown('s1', 'mem-1', '2026-12-25'), false)
  assert.equal(store.getSessionBinding('s1').anniversariesShown.old, undefined, 'only the current day survives')
  assert.match(store.getSessionBinding('s1').injectionOwners['anniversary:mem-1'], /^legacy:fixed-/)

  assert.equal(store.markOpenLoopReminded('missing', 'mem-1', now), null, 'no binding means no reminder stub')
  store.markOpenLoopReminded('s1', 'mem-1', now)
  assert.equal(store.wasOpenLoopRemindedToday('s1', 'mem-1', new Date(2026, 11, 24, 23, 30, 0)), true)
  assert.equal(store.wasOpenLoopRemindedToday('s1', 'mem-1', new Date(2026, 11, 25, 0, 1, 0)), false)
  assert.equal(store.wasOpenLoopRemindedToday('', 'mem-1', now), false)

  fixture.updateState((state) => {
    state.sessions.s1.openLoopRemindedAt.stale = new Date(2026, 11, 24 - 91, 12, 0, 0).toISOString()
    return state
  })
  store.markOpenLoopReminded('s1', 'mem-2', now)
  assert.equal(store.getSessionBinding('s1').openLoopRemindedAt.stale, undefined, 'entries older than 90 days are pruned')
  assert.ok(store.getSessionBinding('s1').openLoopRemindedAt['mem-2'])

  assert.equal(store.isInternalSessionBinding({ consolidationFork: true }), true)
  assert.equal(store.isInternalSessionBinding({ memoryOwnerSessionId: 'parent' }), true)
  assert.equal(store.isInternalSessionBinding({}, 'memu-consolidate-1'), true)
  assert.equal(store.isInternalSessionBinding({}, 'memu-maintenance-1'), true)
  assert.equal(store.isInternalSessionBinding({}, 'normal-user'), false)
})

test('rollback revokes accepted messages and consumes one-shot accounting without double rollback', () => {
  const scopeKey = normalizeCwd(path.join('workspace', 'rollback'))
  const harness = createHarness({
    stamp: () => '2026-12-24T10:00:00.000Z',
    libraries: { lib1: { scopeKey, archived: false } },
    sessions: sessionState('s1', scopeKey),
  })
  const { store } = harness
  const ref = { scope: 'private', libraryId: 'lib1', id: 'same', revision: 'r1' }
  const actions = {
    patch: { replayIds: ['old'], textureKey: 'old', lastInjectedUserMessageId: 'old' },
    anniversaries: { same: 'old-day' },
    nudgeIds: ['same'],
  }
  store.markInjectedRefs('s1', [ref], 1, { messageId: 'owner-old', hostTurn: 1, actions })
  store.markInjectedRefs('s1', [{ ...ref, revision: 'r2' }], 2, {
    messageId: 'owner-new',
    hostTurn: 2,
    actions: {
      patch: { replayIds: ['new'], textureKey: 'new', lastInjectedUserMessageId: 'new' },
      anniversaries: { same: 'new-day' },
      nudgeIds: ['same'],
    },
  })
  const rolled = store.rollbackInjectionForTurn('s1', 1, { messageIds: ['owner-old'] })
  assert.deepEqual(rolled.ids, ['same'])
  const after = store.getSessionBinding('s1')
  assert.deepEqual(after.replayIds, ['new'])
  assert.equal(after.textureKey, 'new')
  assert.equal(after.lastInjectedUserMessageId, 'new')
  assert.equal(after.anniversariesShown.same, 'new-day')
  assert.equal(after.injectedAt.same, 2)
  assert.deepEqual(after.revokedInjectionMessages, ['owner-old'])
  assert.deepEqual(store.recentMemoryRefs(after, 3, 10).map(item => item.id), ['same'])
  assert.equal(store.rollbackInjectionForTurn('', 1), null)
  assert.equal(store.rollbackInjectionForTurn('s1', 'bad'), null)

  store.markInjected('s1', ['same', '__anchor__'], 3)
  store.markAnniversaryShown('s1', 'same', 'day')
  store.markOpenLoopReminded('s1', 'same', new Date(2026, 11, 24, 12))
  store.setSessionBinding('s1', { lastInjectedUserMessageId: 'human', guideRulesKey: 'rules', guideMessageAt: 'at' })
  const record = store.recordInjectionRollback('s1', {
    hostTurn: 4, ids: ['same'], guideKey: 'rules', nudgeIds: ['same'], anniversaryIds: ['same'],
  })
  assert.equal(record.hostTurn, 4)
  assert.deepEqual(record.ids, ['same'])
  const merged = store.recordInjectionRollback('s1', { hostTurn: 4, ids: ['same'] })
  assert.deepEqual(merged.ids, ['same'])

  store.markInjected('s1', ['same', '__anchor__'], 3)
  store.markAnniversaryShown('s1', 'same', 'day')
  store.markOpenLoopReminded('s1', 'same', new Date(2026, 11, 24, 12))
  store.setSessionBinding('s1', { lastInjectedUserMessageId: 'human', guideRulesKey: 'rules', guideMessageAt: 'at' })
  const legacyRollback = store.rollbackInjectionForTurn('s1', 4)
  assert.deepEqual(legacyRollback.ids, [])
  const kept = store.getSessionBinding('s1')
  assert.equal(kept.anchorPushed, true)
  assert.equal(kept.lastInjectedUserMessageId, 'human')
  assert.equal(kept.guideRulesKey, 'rules')
  assert.equal(kept.injectedAt.same, 3)
  assert.equal(kept.anniversariesShown.same, 'day')
  assert.ok(kept.openLoopRemindedAt.same)
  assert.equal(kept.injectionRollback, undefined)

  store.recordInjectionRollback('s1', { hostTurn: 5, ids: ['same'] })
  assert.equal(store.consumeInjectionRollback('s1', 4), false)
  assert.equal(store.consumeInjectionRollback('s1', 5), true)
  assert.equal(store.getSessionBinding('s1').injectionRollback, undefined)
})

test('revokeAcceptedInjections releases folded messages and records guide and anchor loss', () => {
  const scopeKey = normalizeCwd(path.join('workspace', 'revoke'))
  const harness = createHarness({
    libraries: { lib1: { scopeKey, archived: false } },
    sessions: sessionState('s1', scopeKey),
  })
  const { store } = harness
  const refs = [
    { scope: 'private', libraryId: 'lib1', id: 'mem-a', revision: 'r1' },
    { scope: 'private', libraryId: 'lib1', id: 'mem-b', revision: 'r1' },
  ]
  store.markInjectedRefs('s1', [refs[0]], 1, { messageId: 'fold-a', hostTurn: 1 })
  store.markInjectedRefs('s1', [refs[1]], 2, { messageId: 'fold-b', hostTurn: 2 })
  const result = store.revokeAcceptedInjections('s1', ['fold-a'], { guideLost: true, anchorLost: true })
  assert.deepEqual(result.releasedMessageIds, ['fold-a'])
  assert.deepEqual(result.releasedMemoryIds, ['mem-a'])
  const binding = store.getSessionBinding('s1')
  assert.equal(binding.guideLost, true)
  assert.equal(binding.anchorPushed, false)
  assert.equal(binding.reinjectPending, true)
  assert.match(binding.injectionOwners.anchorPushed, /^legacy:fixed-/)
  assert.equal(binding.injectedIds.includes('mem-a'), false)
  assert.equal(binding.injectedIds.includes('mem-b'), true)
  assert.equal(store.recentMemoryRefs(binding, 3, 10).some(item => item.id === 'mem-a'), false)
  assert.equal(store.recentMemoryRefs(binding, 3, 10).some(item => item.id === 'mem-b'), true)
  assert.deepEqual(store.revokeAcceptedInjections('s1', ['fold-a'], { guideLost: true, anchorLost: true }), {
    releasedMessageIds: [], releasedMemoryIds: [],
  })
  assert.deepEqual(store.revokeAcceptedInjections('missing', ['x']), { releasedMessageIds: [], releasedMemoryIds: [] })
})

test('pruneSessionBindings keeps its guards, busy veto and fresh-copy revalidation', () => {
  const now = Date.parse('2026-12-24T12:00:00.000Z')
  const warnings = []
  const harness = createHarness({
    libraries: { lib1: { scopeKey: '__default__', archived: false } },
    sessions: {
      old: { lastTurnAt: new Date(now - 40 * 86_400_000).toISOString(), libraryId: 'lib1' },
      fresh: { lastTurnAt: new Date(now - 2 * 86_400_000).toISOString(), libraryId: 'lib1' },
      unparseable: { libraryId: 'lib1' },
      busy: { lastTurnAt: new Date(now - 60 * 86_400_000).toISOString(), libraryId: 'lib1' },
      throwing: { lastTurnAt: new Date(now - 60 * 86_400_000).toISOString(), libraryId: 'lib1' },
      refreshed: { lastTurnAt: new Date(now - 60 * 86_400_000).toISOString(), libraryId: 'lib1' },
      'apply-throwing': { lastTurnAt: new Date(now - 60 * 86_400_000).toISOString(), libraryId: 'lib1' },
    },
  })
  const store = createSessionStateStore({
    loadState: harness.fixture.loadState,
    saveState: harness.fixture.saveState,
    updateState: harness.fixture.updateState,
    flushState: harness.fixture.flushState,
    pendingCacheExternallyChanged: harness.fixture.pendingCacheExternallyChanged,
    isReadFailureFallback: harness.fixture.isReadFailureFallback,
    updateMergedLocked: harness.fixture.updateMergedLocked,
    stamp: harness.fixture.stamp,
    warn: (message) => warnings.push(String(message)),
    memoryRefKey,
    scopeGenerationOf,
    normalizeCwd,
    policyFor,
    libraryAccessible,
    detectDomain,
    messageChannelOf,
    restoreLibrary: () => null,
    adoptDefaultLibrary: () => null,
    ensureLibraryForCwd: () => null,
    normalizeMemoryContext,
    normalizeEmotion,
    derivedValence,
    baseArousal: BASE_AROUSAL,
    localCalendarDay,
    randomUUID: harness.fixture.randomUUID,
  })

  assert.throws(() => store.pruneSessionBindings({ olderThanDays: 0 }), /positive number of days/)
  assert.throws(() => store.pruneSessionBindings({ olderThanDays: -1 }), /positive number of days/)
  const dry = store.pruneSessionBindings({
    olderThanDays: 30,
    now,
    isBusy: (id) => {
      if (id === 'throwing') throw new Error('lease unreadable')
      return id === 'busy'
    },
  })
  assert.equal(dry.dryRun, true)
  assert.equal(dry.removed.length, 0)
  assert.ok(dry.candidates.some(item => item.sessionId === 'old'))
  assert.ok(dry.candidates.some(item => item.sessionId === 'throwing') === false, 'busy sessions are skipped')
  assert.deepEqual(dry.skipped.map(item => item.sessionId).sort(), ['busy', 'throwing'])
  assert.equal(harness.fixture.state.sessions.old !== undefined, true, 'dry-run never deletes')

  const calls = new Map()
  const applied = store.pruneSessionBindings({
    olderThanDays: 30,
    dryRun: false,
    now,
    isBusy: (id) => {
      calls.set(id, (calls.get(id) || 0) + 1)
      if (id === 'busy') return true
      if (id === 'throwing') throw new Error('lease unreadable')
      if (id === 'apply-throwing') {
        if (calls.get(id) === 1) return false
        throw new Error('lease vanished')
      }
      if (id === 'refreshed') {
        if (calls.get(id) === 1) harness.fixture.state.sessions.refreshed.lastTurnAt = new Date(now).toISOString()
        return false
      }
      return false
    },
  })
  assert.deepEqual(applied.removed, ['old'])
  assert.deepEqual(applied.revalidated, ['refreshed', 'apply-throwing'])
  assert.equal(harness.fixture.state.sessions.old, undefined)
  assert.ok(harness.fixture.state.sessions.fresh)
  assert.ok(harness.fixture.state.sessions.busy)
  assert.ok(harness.fixture.state.sessions.throwing)
  assert.ok(harness.fixture.state.sessions.unparseable)
  assert.ok(harness.fixture.state.sessions['apply-throwing'])
  assert.ok(warnings.some(line => /liveness check failed for throwing/.test(line)))
  assert.ok(warnings.some(line => /apply liveness check failed for apply-throwing/.test(line)))
  assert.deepEqual(store.pruneSessionBindings({ olderThanDays: 30, dryRun: false, now, isBusy: () => true }).removed, [])
})
