import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-state-'))
process.env.DSH_MEMU_HOME = home

const state = await import('../lib/state.js')

test.after(() => {
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

test('rollback cannot revive a timestamp already evicted from the injection window', () => {
  const sessionId = 'state-cap-rollback'
  const binding = state.ensureSession(sessionId, { cwd: path.join(home, sessionId) })
  state.markInjected(sessionId, ['mem-old'], 1)
  state.markInjectedRefs(sessionId, [{ scope: 'private', libraryId: binding.libraryId, id: 'mem-old' }], 2, {
    messageId: 'cap-rollback-message', hostTurn: 2,
  })
  state.markInjected(sessionId, Array.from({ length: 400 }, (_, i) => `mem-new-${i}`), 3)
  state.rollbackInjectionForTurn(sessionId, 2, { messageIds: ['cap-rollback-message'] })
  const after = state.getSessionBinding(sessionId)
  assert.equal(after.injectedAt['mem-old'], undefined)
  assert.equal(Object.keys(after.injectedAt).length, 400)
  assert.deepEqual(new Set(Object.keys(after.injectedAt)), new Set(after.injectedIds))
})

test('same cwd auto-binds to the same library', () => {
  const cwd = path.join(home, 'project-a')
  const a = state.ensureSession('state-a', { cwd, agentPreset: 'coding' })
  const b = state.ensureSession('state-b', { cwd, agentPreset: 'coding' })
  assert.equal(a.libraryId, b.libraryId)
  assert.equal(a.domain, 'coding')
})

test('different cwd gets a different library', () => {
  const a = state.ensureSession('state-c', { cwd: path.join(home, 'project-b') })
  const b = state.ensureSession('state-d', { cwd: path.join(home, 'project-c') })
  assert.notEqual(a.libraryId, b.libraryId)
})

test('an unasked binding follows detectDomain for its domain, and an explicit choice sticks', () => {
  const cwd = path.join(home, 'project-domain-default')
  const binding = state.ensureSession('state-domain-default', { cwd, agentPreset: 'coding' })
  assert.equal(binding.domain, 'coding', 'the detected domain stays as metadata')
  // The old hard `rp` fallback silently put every unasked conversation
  // on the RP track; the fallback now follows the same detectDomain rule as the
  // `domain` metadata, and `domainSource` marks that nobody chose it yet.
  assert.equal(binding.domainOverride, 'coding', 'the unasked fallback follows detectDomain, not a hard rp')
  assert.equal(binding.domainSource, 'auto', 'the fallback is implicit until someone answers')
  state.setSessionBinding('state-domain-default', { domainOverride: 'general', domainSource: 'chosen' })
  const rebound = state.ensureSession('state-domain-default', { cwd, agentPreset: 'coding' })
  assert.equal(rebound.domainOverride, 'general', 'general is a real explicit choice')
  assert.equal(rebound.domainSource, 'chosen', 'an explicit answer is remembered as chosen')
})

test('deleting a session binding keeps the library', () => {
  const cwd = path.join(home, 'project-keep')
  const binding = state.ensureSession('state-keep', { cwd })
  assert.ok(state.getLibrary(binding.libraryId))
  state.deleteSessionBinding('state-keep')
  assert.equal(state.getSessionBinding('state-keep'), null)
  assert.ok(state.getLibrary(binding.libraryId))
})

test('loading legacy integration evidence removes persisted transient Fish projections', () => {
  const file = path.join(home, 'state.json')
  state.flushState()
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  raw.sessions['legacy-fish-projection'] = { integrationEvidence: {
    'native-message': { fingerprint: 'fixture', context: { channelId: 'owner:desk', projection: {
      projectionVersion: 1, sections: [{ text: 'synthetic private Fish identity' }], context: [],
    } } },
  } }
  fs.writeFileSync(file, JSON.stringify(raw, null, 2))
  const loaded = state.loadState()
  assert.deepEqual(loaded.sessions['legacy-fish-projection'].integrationEvidence['native-message'].context, { channelId: 'owner:desk' })
  state.flushState()
  const saved = fs.readFileSync(file, 'utf8')
  assert.ok(!saved.includes('synthetic private Fish identity'))
  assert.ok(!saved.includes('projectionVersion'))
})

test('channel messages use General despite a cwd; RP hints and explicit domains still win', () => {
  const cwd = path.join(home, 'channel-workspace')
  const source = { kind: 'user', form: 'message', channel: 'qq', chatId: 123, isGroup: false }
  const channel = state.ensureSession('channel-fresh', { cwd, agentPreset: 'standard', messageSource: source, createLibrary: false })
  assert.equal(channel.domainOverride, 'general')
  assert.equal(channel.messageChannel, 'qq')
  assert.equal(channel.libraryId, null, 'source detection does not create a library')
  assert.equal(channel.chatId, undefined, 'transport identity does not become a memory scope')
  const rp = state.ensureSession('channel-persona', { cwd, agentPreset: 'persona-alice', messageSource: source, createLibrary: false })
  assert.equal(rp.domainOverride, 'rp')
  assert.equal(state.ensureSession('channel-persona', { cwd, createLibrary: false }).domainOverride, 'rp',
    'an init request without preset metadata must not erase known RP evidence')
  state.setSessionBinding('channel-fresh', { domainOverride: 'coding', domainSource: 'chosen', useGlobal: false,
    memoryContext: { characterId: 'alice', channelId: 'room-a' } })
  const rebound = state.ensureSession('channel-fresh', { cwd, messageSource: source, createLibrary: false })
  assert.equal(rebound.domainOverride, 'coding')
  assert.equal(rebound.useGlobal, false)
  assert.deepEqual(rebound.memoryContext, { characterId: 'alice', channelId: 'room-a' })
})

for (const withLibrary of [false, true]) {
  test('late channel evidence repairs only an automatic Coding guess, library=' + withLibrary, () => {
    const id = 'channel-late-' + withLibrary
    const cwd = path.join(home, id)
    const before = state.ensureSession(id, { cwd, createLibrary: withLibrary })
    assert.equal(before.domainOverride, 'coding')
    const generation = Number(before.scopeGeneration || 0)
    const channel = state.ensureSession(id, { cwd, messageSource: { kind: 'user', channel: 'qq' }, createLibrary: false })
    assert.equal(channel.domainOverride, 'general')
    assert.equal(channel.domainSource, 'auto')
    assert.equal(channel.libraryId, before.libraryId)
    assert.equal(channel.scopeGeneration, generation + 1, 'pending proposals from Coding are invalidated')
    const resumed = state.ensureSession(id, { cwd, createLibrary: false })
    assert.equal(resumed.domainOverride, 'general', 'source evidence survives a plain resume')
    assert.equal(resumed.scopeGeneration, generation + 1, 'the same evidence is idempotent')
  })
}

test('legacy domain overrides without a source marker are not silently migrated', () => {
  const cwd = path.join(home, 'channel-legacy')
  state.setSessionBinding('channel-legacy', { scopeKey: state.normalizeCwd(cwd), domain: 'coding', domainOverride: 'rp' })
  const binding = state.ensureSession('channel-legacy', { cwd, messageSource: { kind: 'user', channel: 'qq' }, createLibrary: false })
  assert.equal(binding.domainOverride, 'rp')
  assert.equal(state.ensureSession('channel-legacy', { cwd, createLibrary: false }).domainOverride, 'rp')
})

test('transport source normalization does not infer a channel from arbitrary plugin or tool metadata', () => {
  assert.equal(state.messageChannelOf({ kind: 'user', channel: 'QQ' }), 'qq')
  assert.equal(state.messageChannelOf({ kind: 'channel-qq' }), 'qq')
  assert.equal(state.messageChannelOf({ kind: 'plugin:other', channel: 'qq' }), null)
  assert.equal(state.messageChannelOf({ kind: 'tool', channel: 'qq' }), null)
  assert.equal(state.messageChannelOf({ kind: 'user', channel: 'bad\nchannel' }), null)
  assert.equal(state.messageChannelOf({ kind: 'user', channel: {} }), null)
  assert.equal(state.detectDomain({ cwd: '/workspace/project' }), 'coding')
  assert.equal(state.detectDomain({}), 'general')
})

test('the unpin marker is gone from session bindings', () => {
  const cwd = path.join(home, 'project-trauma')
  const binding = state.ensureSession('state-trauma', { cwd })
  // Unpin is the model's own call now; nothing user-side arms it any more.
  assert.equal(binding.traumaArmed, undefined)
  assert.equal(binding.traumaArmedAt, undefined)
  assert.equal(typeof state.armTrauma, 'undefined')
  assert.equal(typeof state.consumeTrauma, 'undefined')
})

test('backup creates a timestamped directory', async () => {
  const dest = await state.backupDatabases()
  assert.ok(fs.existsSync(dest))
  assert.ok(fs.existsSync(path.join(dest, 'index')))
})

test('memory ids are path-safe', () => {
  const id = state.newMemoryId('mem')
  assert.match(id, /^mem-[a-z0-9]+-[a-f0-9]+$/)
})

test('the no-workspace placeholder stays a key, never a resolved path', () => {
  assert.equal(state.normalizeCwd('__default__'), '__default__')
  const lib = state.ensureLibraryForCwd('__default__')
  assert.equal(lib.scopeKey, '__default__')
  // Re-asking with nothing at all must land on the same library, not a second one.
  assert.equal(state.ensureLibraryForCwd(undefined).id, lib.id)
  assert.equal(state.createLibrary({ scopeKey: '__default__' }).id, lib.id)
})

test('createLibrary:false binds the session without creating a library', () => {
  const cwd = path.join(home, 'project-opt-out')
  const before = state.listLibraries().length
  const binding = state.ensureSession('state-opt-out', { cwd, createLibrary: false })
  assert.equal(binding.libraryId, null)
  assert.equal(binding.useLibrary, true)
  assert.equal(state.listLibraries().length, before)
})

test('a folder switch off suppresses auto-creation and is inherited by later sessions', () => {
  const cwd = path.join(home, 'project-policy')
  state.setWorkspacePolicy(cwd, { useLibrary: false, useGlobal: false })
  const binding = state.ensureSession('state-policy', { cwd })
  assert.equal(binding.libraryId, null)
  assert.equal(state.effectiveScope(binding).useLibrary, false)
  assert.equal(state.effectiveScope(binding).useGlobal, false)
  const policy = state.listWorkspacePolicies().find((item) => item.scopeKey === binding.scopeKey)
  assert.deepEqual({ useLibrary: policy.useLibrary, useGlobal: policy.useGlobal }, { useLibrary: false, useGlobal: false })
})

test('a folder switch clamps conversations without rewriting their own choice', () => {
  const cwd = path.join(home, 'project-policy-existing')
  const binding = state.ensureSession('state-policy-existing', { cwd })
  assert.ok(binding.libraryId)
  assert.equal(binding.useLibrary, true)

  state.setWorkspacePolicy(cwd, { useLibrary: false, useGlobal: false })
  const after = state.getSessionBinding('state-policy-existing')
  // The stored wish is untouched — the folder is a ceiling, not an edit.
  assert.equal(after.useLibrary, true)
  assert.equal(state.effectiveScope(after).useLibrary, false)
  assert.equal(state.effectiveScope(after).useGlobal, false)

  // Re-enabling the folder restores each conversation's own choice, not a default.
  state.setSessionBinding('state-policy-existing', { useLibrary: false })
  state.setWorkspacePolicy(cwd, { useLibrary: true, useGlobal: true })
  const restored = state.getSessionBinding('state-policy-existing')
  assert.equal(state.effectiveScope(restored).useLibrary, false, 'the conversation that opted out stays out')
})

test('re-binding a session does not reset its switches', () => {
  const cwd = path.join(home, 'project-sticky-switch')
  state.ensureSession('state-sticky', { cwd })
  state.setSessionBinding('state-sticky', { useGlobal: false })
  // ensureSession runs on every step of every turn.
  const rebound = state.ensureSession('state-sticky', { cwd, createLibrary: false })
  assert.equal(rebound.useGlobal, false)
  assert.equal(rebound.useLibrary, true)
})

test('an old Default/__default__ binding is renamed to the conversation folder', () => {
  const cwd = path.join(home, 'project-adopted')
  const legacy = state.ensureLibraryForCwd('__default__')
  state.setSessionBinding('state-adopt', { libraryId: legacy.id, scopeKey: '__default__' })
  const binding = state.ensureSession('state-adopt', { cwd })
  assert.equal(binding.libraryId, legacy.id)
  const library = state.getLibrary(legacy.id)
  assert.equal(library.scopeKey, state.normalizeCwd(cwd))
  assert.equal(library.name, 'project-adopted')
})

test('a fresh install starts with the four conveniences enabled', () => {
  const settings = state.getSettings()
  assert.equal(settings.autoInstallEngine, true)
  assert.equal(settings.newSessionPromptDismissed, false)
  assert.equal(settings.habitsInjection, true)
  assert.equal(settings.sleepConsolidation, true)
})

test('folder backfill binds only opted-in sessions when the library already exists', () => {
  const cwd = path.join(home, 'backfill-existing')
  const scopeKey = state.normalizeCwd(cwd)
  const library = state.createLibrary({ cwd })
  state.setSessionBinding('backfill-yes', { scopeKey, useLibrary: true, libraryId: null })
  state.setSessionBinding('backfill-no', { scopeKey, useLibrary: false, libraryId: null })
  state.setWorkspacePolicy(cwd, { useLibrary: true })
  assert.equal(state.getSessionBinding('backfill-yes').libraryId, library.id, 'the loop must reach the normalized scope')
  assert.equal(state.getSessionBinding('backfill-no').libraryId, null, 'the same loop must respect an explicit opt-out')
  assert.equal(state.getSessionBinding('backfill-no').useLibrary, false)
})

test('both injection paths bound timestamps to the 400 retained memory ids', () => {
  for (const typed of [false, true]) {
    const sessionId = typed ? 'bounded-typed' : 'bounded-legacy'
    state.ensureSession(sessionId, { cwd: path.join(home, sessionId) })
    const ids = Array.from({ length: 405 }, (_, i) => `bounded-${i}`)
    state.setSessionBinding(sessionId, { injectedAt: { obsolete: 0, __anchor__: 0 } })
    if (typed) {
      const refs = ids.map(id => ({ scope: 'global', id, revision: 'r1' }))
      state.markInjectedRefs(sessionId, refs, 10, { messageId: `${sessionId}-first`, actions: { anchor: true } })
    } else state.markInjected(sessionId, ['__anchor__', ...ids], 10)
    let binding = state.getSessionBinding(sessionId)
    assert.deepEqual(binding.injectedIds, ids.slice(-400))
    assert.deepEqual(Object.keys(binding.injectedAt), ids.slice(-400))
    assert.equal(binding.anchorPushed, true, 'anchor admission survives timestamp pruning')
    if (typed) state.markInjectedRefs(sessionId, [{ scope: 'global', id: 'bounded-next', revision: 'r2' }], 11, { messageId: `${sessionId}-next` })
    else state.markInjected(sessionId, ['bounded-next'], 11)
    binding = state.getSessionBinding(sessionId)
    assert.equal(Object.keys(binding.injectedAt).length, 400)
    assert.equal(binding.injectedAt['bounded-5'], undefined, 'evicted ids lose timestamps too')
    assert.equal(binding.injectedAt['bounded-next'], 11)
    assert.equal(binding.injectedAt['bounded-404'], 10, 'retained timestamps keep their clocks')
  }
})

test('the removed vision caption setting no longer exists in defaults', () => {
  // 1.4.6：识图 caption 整链删除（改由多模态模型在整理 fork/worker 里直读图片）。
  // 这里钉住「移除是彻底的」，避免旧默认值被谁悄悄加回来。
  assert.equal('visionCaptionEnabled' in state.getSettings(), false)
})

test('single-entry transactions preserve frozen snapshots, unrelated writes and legacy normalization', () => {
  const library = state.ensureLibraryForCwd(path.join(home, 'entry-transaction'))
  state.savePrivateIndex(library.id, { entries: {
    'mem-a': { content: 'first', status: 'active', context: { characterId: 'A' } },
    'mem-b': { content: 'second', status: 'active' },
  } })
  const old = state.readPrivateIndex(library.id)
  const stale = state.loadPrivateIndex(library.id)
  const updated = state.updatePrivateEntry(library.id, 'mem-a', entry => { entry.status = 'archived'; entry.context.characterId = 'B' })
  assert.equal(updated.status, 'archived')
  assert.equal(old.entries['mem-a'].status, 'active')
  assert.equal(old.entries['mem-a'].context.characterId, 'A')
  stale.entries['mem-b'].content = 'independent write'
  state.savePrivateIndex(library.id, stale)
  const current = state.readPrivateIndex(library.id)
  assert.equal(current.entries['mem-a'].status, 'archived', 'an unrelated stale CAS write preserves the transaction')
  assert.equal(current.entries['mem-b'].content, 'independent write')
  updated.context.characterId = 'caller edit'
  assert.equal(current.entries['mem-a'].context.characterId, 'B', 'returned entries are detached')
  const revision = state.memoryRevision()
  state.updatePrivateEntry(library.id, 'mem-a', () => false)
  assert.equal(state.memoryRevision(), revision, 'a no-op neither writes nor wakes sidebar polling')
  assert.throws(() => state.updatePrivateEntry(library.id, 'missing', () => {}), /unknown memory/)
  assert.throws(() => state.updatePrivateEntry(library.id, 'mem-a', () => Promise.resolve()), /synchronous/)
  assert.equal(state.memoryRevision(), revision)
  const file = path.join(home, 'index', library.id + '.json')
  fs.writeFileSync(file, JSON.stringify({ entries: {
    'mem-a': { content: 'external replacement', status: 'active' },
    'mem-b': { content: 'legacy', visibility: 'session', sessionId: 'old' },
  } }))
  state.updatePrivateEntry(library.id, 'mem-a', entry => { assert.equal(entry.content, 'external replacement'); entry.status = 'archived' })
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(stored.entries['mem-b'].visibility, 'shared')
  assert.equal(stored.entries['mem-b'].sessionId, undefined)
})
