import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { buildDefaultSettings } from '../lib/settings-schema.js'
import {
  createPolicyStore,
  createSessionBindingStore,
  defaultState,
  mergeState,
  normalizeCwd,
  stripFishProjectionEvidence,
} from '../lib/storage/index.js'

function memoryStore(initial) {
  let state = initial
  let writes = 0
  return {
    get state() { return state },
    get writes() { return writes },
    loadState: () => state,
    updateState(fn) {
      const draft = structuredClone(state)
      const next = fn(draft) || draft
      state = next
      writes += 1
      return next
    },
  }
}

test('state document supplies defaults and preserves legacy migration order', () => {
  const defaults = buildDefaultSettings()
  assert.deepEqual(defaultState().settings, defaults)
  const merged = mergeState({
    memoryCostDefaults: 0,
    settings: {
      memoryMode: 'cloud',
      turnTokens: 800,
      privateTopK: 9,
      rtIndexMode: 'shadow',
    },
  }, defaults)
  assert.equal(merged.settings.vectorSource, 'api', 'legacy cloud profile migrates before removed keys disappear')
  assert.equal(merged.settings.turnTokens, defaults.turnTokens, 'known legacy profile is normalized once')
  assert.equal(merged.settings.privateTopK, 9, 'explicit non-profile settings survive')
  assert.equal(Object.hasOwn(merged.settings, 'rtIndexMode'), false)
  assert.equal(merged.memoryCostDefaults, 1)

  const explicit = mergeState({ settings: { memoryMode: 'cloud', vectorSource: 'local' } }, defaults)
  assert.equal(explicit.settings.vectorSource, 'local', 'an explicit modern route is never overwritten by the legacy mode')
})

test('state document strips transient integration projections without touching durable evidence', () => {
  const raw = mergeState({
    settings: {},
    sessions: {
      s1: {
        integrationEvidence: {
          keep: { fingerprint: 'fp', context: { channelId: 'room', projection: { secret: 'drop' } } },
          alreadyClean: { fingerprint: 'fp2', context: { channelId: 'room-2' } },
        },
      },
    },
  }, buildDefaultSettings())
  const session = raw.sessions.s1.integrationEvidence
  assert.equal(stripFishProjectionEvidence(raw), true)
  assert.equal(stripFishProjectionEvidence(raw), false)
  assert.equal(session.keep.context.projection, undefined)
  assert.equal(session.keep.context.channelId, 'room')
  assert.equal(session.keep.fingerprint, 'fp')
  assert.equal(session.alreadyClean.context.channelId, 'room-2')
})

test('policy store validates settings and persists folder policy ceiling semantics', () => {
  const cwd = path.join('workspace', 'policy-project')
  const scopeKey = normalizeCwd(cwd)
  const defaults = buildDefaultSettings()
  const fixture = memoryStore(mergeState({
    settings: { turnTokens: 777, promptDomains: ['RP', 'general', 'rp', 'bad value', 'dev_1'] },
    libraries: { lib1: { scopeKey, archived: false } },
    sessions: {
      repair: { scopeKey, useLibrary: true, libraryId: null },
      optedOut: { scopeKey, useLibrary: false, libraryId: null },
      alreadyBound: { scopeKey, useLibrary: true, libraryId: 'other' },
    },
    workspacePolicies: {},
  }, defaults))
  const store = createPolicyStore({
    loadState: fixture.loadState,
    updateState: fixture.updateState,
    stamp: () => '2026-12-24T12:00:00.000Z',
    defaultSettings: defaults,
  })

  assert.equal(store.getSettings().turnTokens, 777)
  assert.deepEqual(store.getPromptDomains(), ['rp', 'dev_1'])
  assert.deepEqual(store.updateSettings({ privateTopK: 99 }).privateTopK, 20)
  assert.throws(() => store.updateSettings({ privateTopK: 'invalid' }), /finite number/)
  assert.equal(store.getSettings().privateTopK, 20, 'a rejected patch leaves the state unchanged')

  const policy = store.setWorkspacePolicy(cwd, { useLibrary: true, useGlobal: false, ignored: true })
  assert.equal(policy.scopeKey, scopeKey)
  assert.equal(policy.useLibrary, true)
  assert.equal(policy.useGlobal, false)
  assert.equal(policy.updatedAt, '2026-12-24T12:00:00.000Z')
  assert.equal(Object.hasOwn(policy, 'ignored'), false)
  assert.deepEqual(store.getWorkspacePolicy(scopeKey), policy)
  assert.ok(store.listWorkspacePolicies().some((item) => item.scopeKey === scopeKey && item.useGlobal === false))

  const sessions = fixture.state.sessions
  assert.equal(sessions.repair.libraryId, 'lib1', 'a re-enabled folder repairs only eligible bindings')
  assert.equal(sessions.optedOut.libraryId, null, 'an explicit conversation opt-out is preserved')
  assert.equal(sessions.alreadyBound.libraryId, 'other')
  assert.equal(sessions.repair.useLibrary, true, 'the folder policy never rewrites conversation wishes')
})

test('policy store keeps prompt-domain mutations ordered, deduplicated and persisted', () => {
  const defaults = buildDefaultSettings()
  const fixture = memoryStore(mergeState({ settings: { promptDomains: ['rp'] } }, defaults))
  const store = createPolicyStore({
    loadState: fixture.loadState,
    updateState: fixture.updateState,
    stamp: () => 'fixed',
    defaultSettings: defaults,
  })
  assert.deepEqual(store.addPromptDomain(' Novel '), ['rp', 'novel'])
  const writes = fixture.writes
  assert.deepEqual(store.addPromptDomain('novel'), ['rp', 'novel'])
  assert.equal(fixture.writes, writes, 'duplicate domain does not rewrite state')
  assert.deepEqual(store.removePromptDomain('RP'), ['novel'])
  assert.throws(() => store.addPromptDomain('general'), /built-in/)
  assert.throws(() => store.addPromptDomain('../evil'), /domain id/)
})

test('session binding store preserves scope generation, legacy owners and safe delete semantics', () => {
  const defaults = buildDefaultSettings()
  const fixture = memoryStore(mergeState({
    settings: {},
    libraries: { keep: { scopeKey: '__default__', archived: false } },
    sessions: {},
  }, defaults))
  let uuid = 0
  const store = createSessionBindingStore({
    loadState: fixture.loadState,
    updateState: fixture.updateState,
    randomUUID: () => `fixed-${++uuid}`,
  })

  const created = store.setSessionBinding('s1', {
    libraryId: 'keep',
    useLibrary: true,
    lastInjectedUserMessageId: 'message-1',
  })
  assert.equal(created.scopeGeneration, 1)
  assert.equal(created.injectionOwners.lastInjectedUserMessageId, 'legacy:fixed-1')

  const unrelated = store.setSessionBinding('s1', { reinjectPending: true })
  assert.equal(unrelated.scopeGeneration, 1, 'unrelated bookkeeping does not invalidate a scope')
  const narrowed = store.setSessionBinding('s1', { useLibrary: false })
  assert.equal(narrowed.scopeGeneration, 2)
  assert.equal(narrowed.reinjectPending, true)
  assert.deepEqual(store.listSessionBindings(), [{ sessionId: 's1', ...narrowed }])

  store.setSessionBinding('__proto__', { useGlobal: true })
  assert.equal(store.getSessionBinding('__proto__').useGlobal, true)
  assert.equal(Object.getPrototypeOf(fixture.state.sessions), Object.prototype)

  store.deleteSessionBinding('s1')
  assert.equal(store.getSessionBinding('s1'), null)
  assert.ok(fixture.state.libraries.keep, 'deleting a binding never deletes its library')
  assert.throws(() => store.setSessionBinding('', {}), /invalid session id/)
})
