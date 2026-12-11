import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memu-integration-'))
process.env.DSH_MEMU_MEMORY_HOME = home
process.env.DSH_HOME = home
const state = await import('../lib/state.js')
const memory = await import('../lib/memory.js')
const { createIntegrationService, integrationViews, setIntegrationConnection } = await import('../lib/integration-service.js')
const { scopeGenerationOf } = await import('../lib/consolidation-ledger.js')
const { integrationEvents } = await import('../lib/integration-evidence.js')
const { globalCurationAllowed } = await import('../lib/integration-access.js')
const { buildPrivateConsolidationPrompt } = await import('../lib/private.js')
const { registerInjection } = await import('../lib/inject.js')
const { FACTUAL_POLICY } = await import('../lib/memory-policy.js')
const { exportManagedMemory, importManagedMemory, snapshotHash, snapshotEnvelope, validateSnapshot } = await import('../lib/memory-transfer.js')
const { indexDir, dataDir } = await import('../lib/paths.js')
test.after(() => { state.flushState(); fs.rmSync(home, { recursive: true, force: true }) })
let n = 0
function fixture({ requires = [], enabled: initiallyEnabled = false, service = createIntegrationService() } = {}) {
  const id = `consumer-${++n}`
  let enabled = initiallyEnabled
  const ids = new Set([`${id}-desk`, `${id}-group`])
  const descriptor = { protocol: 'dsh.memory-integration', versionRange: 1, id, label: 'External companion', ownerId: `${id}-identity`,
    requires, isEnabled: () => enabled, setEnabled: value => { enabled = value }, ownsSession: sid => ids.has(sid),
    sessions: () => [...ids].map(sid => ({ id: sid, context: { channelId: sid.endsWith('desk') ? 'desk' : 'group' } })),
    sessionContext: sid => ({ channelId: sid.endsWith('desk') ? 'desk' : 'group' }) }
  const handle = service.registerConsumer(descriptor)
  return { id, service, descriptor, handle, desk: `${id}-desk`, group: `${id}-group`, enabled: () => enabled }
}
const execFor = id => ({ agent: { session: { header: { id } } } })

test('either side connects with one confirmation and disconnect restores the previous binding', async () => {
  const f = fixture()
  const original = state.ensureSession(f.desk, { cwd: path.join(home, 'ordinary') })
  assert.equal(integrationViews().find(row => row.id === f.id).connected, false)
  await assert.rejects(f.handle.setConnection({ enabled: true }), /confirmation/)
  await setIntegrationConnection(f.id, { enabled: true, confirmed: true })
  assert.equal(f.enabled(), true)
  assert.equal(f.handle.status().connected, true)
  assert.notEqual(state.getSessionBinding(f.desk).libraryId, original.libraryId)
  const libraryId = f.handle.status().libraryId
  const generation = scopeGenerationOf(state.getSessionBinding(f.desk))
  await f.handle.setConnection({ enabled: false })
  assert.equal(f.enabled(), false)
  assert.equal(state.getSessionBinding(f.desk).libraryId, original.libraryId)
  assert.notEqual(scopeGenerationOf(state.getSessionBinding(f.desk)), generation)
  assert.ok(state.getLibrary(libraryId))
  assert.equal(globalCurationAllowed(state.getSessionBinding(f.desk)), false)
  f.handle.dispose(); f.service.dispose()
})

test('capability mismatch refuses connection without changing consumer configuration', async () => {
  const f = fixture({ requires: ['unavailable-v9'] })
  assert.equal(f.handle.status().compatible, false)
  await assert.rejects(f.handle.setConnection({ enabled: true, confirmed: true }), /capabilities/)
  assert.equal(f.enabled(), false)
  f.service.dispose()
})

test('projection is idempotent, preserves origin, recalls actual IDs and separates group, desk and other consumers', async () => {
  const f = fixture(), other = fixture()
  await f.handle.setConnection({ enabled: true, confirmed: true })
  await other.handle.setConnection({ enabled: true, confirmed: true })
  const projected = await f.handle.project({ sessionId: f.desk, context: { channelId: 'desk' }, eventId: 'ev_example',
    text: 'The brass telescope is stored in the observatory cabinet.', source: 'user_said', kind: 'heard', refs: ['ev_previous'] })
  assert.equal(projected.status, 'active')
  const libraryId = f.handle.status().libraryId
  const repeated = await f.handle.project({ sessionId: f.desk, context: { channelId: 'desk' }, eventId: 'ev_example', text: 'A changed body' })
  assert.equal(repeated.id, projected.id)
  assert.equal(repeated.status, 'duplicate')
  const result = await f.handle.recall({ sessionId: f.desk, context: { channelId: 'desk' }, query: 'brass telescope', topK: 5 })
  assert.ok(result.files.some(file => file.name === projected.id))
  assert.deepEqual(state.loadPrivateIndex(f.handle.status().libraryId).entries[projected.id].integrationOrigin.refs, ['ev_previous'])
  const group = await f.handle.recall({ sessionId: f.group, context: { channelId: 'group' }, query: 'brass telescope' })
  assert.equal(group.files.length, 0)
  const foreign = await other.handle.recall({ sessionId: other.desk, context: { channelId: 'desk' }, query: 'brass telescope' })
  assert.equal(foreign.files.length, 0)
  state.ensureSession('ordinary-reader', { cwd: path.join(home, 'ordinary') })
  assert.ok(!memory.memorySourcesFor(state.getSessionBinding('ordinary-reader'), 'general', { domainIsolation: true, crossLibraryRecall: true })
    .some(source => source.libraryId === f.handle.status().libraryId))
  await assert.rejects(memory.privateRecall({ libraryId: f.handle.status().libraryId, query: 'telescope' }), /FORBIDDEN/)
  assert.throws(() => state.ensureSession('intruder', { libraryId: f.handle.status().libraryId }), /grant/)
  await assert.rejects(f.handle.bindSession('intruder'), /owned/)
  const parent = state.getSessionBinding(f.desk)
  state.setSessionBinding('worker-test', { ...parent, consolidationFork: true, parentSessionId: f.desk, parentScopeGeneration: scopeGenerationOf(parent), memoryOwnerSessionId: f.desk })
  await f.handle.setConnection({ enabled: false })
  await assert.rejects(memory.privateRemember({ exec: execFor('worker-test'), content: 'stale worker write' }), /authorization|FORBIDDEN|disabled|STALE/)
  await f.handle.setConnection({ enabled: true, confirmed: true })
  assert.equal(f.handle.status().libraryId, libraryId)
  const restored = await f.handle.recall({ sessionId: f.desk, context: { channelId: 'desk' }, query: projected.id })
  assert.ok(restored.files.some(file => file.name === projected.id))
  f.service.dispose(); other.service.dispose()
})

test('unload revokes persistent grants and a restarted provider restores an enabled connection', async () => {
  const f = fixture()
  await f.handle.setConnection({ enabled: true, confirmed: true })
  const binding = state.getSessionBinding(f.desk)
  assert.equal(state.effectiveScope(binding).enabled, true)
  f.service.dispose()
  assert.equal(state.effectiveScope(binding).enabled, false)
  const second = createIntegrationService()
  const resumed = second.registerConsumer(f.descriptor)
  assert.equal(resumed.status().connected, true)
  assert.equal(state.effectiveScope(state.getSessionBinding(f.desk)).enabled, true)
  await resumed.setConnection({ enabled: false })
  second.dispose()
})

test('trusted bridge evidence reaches consolidation, facts policy replaces RP and first-step injection recalls the saved ID', async () => {
  const f = fixture()
  await f.handle.setConnection({ enabled: true, confirmed: true })
  const saved = await f.handle.project({ sessionId: f.desk, context: { channelId: 'desk' }, eventId: 'ev_bridge', text: 'The cedar violin is kept in the music room.', kind: 'heard', source: 'user_said' })
  const message = { id: 'bridge-message', role: 'user', content: [{ type: 'text', text: 'Where is the cedar violin?' }] }
  await f.handle.ingest({ sessionId: f.desk, context: { channelId: 'desk' }, batchId: message.id, messages: [message] })
  const raw = [{ seq: 1, type: 'user/message', data: { ...message, source: { kind: 'plugin:trusted-bridge' } } }]
  assert.equal(integrationEvents(f.desk, raw)[0].data.source.kind, 'user')
  assert.equal(integrationEvents(f.desk, [{ ...raw[0], data: { ...raw[0].data, content: [{ type: 'text', text: 'altered' }] } }])[0].data.source.kind, 'plugin:trusted-bridge')
  assert.equal(state.getSessionBinding(f.desk).memoryIntegration.policy, FACTUAL_POLICY)
  assert.doesNotMatch(buildPrivateConsolidationPrompt(f.desk), /你在这个故事里/)
  const handlers = new Map()
  const dispose = registerInjection({ on(name, handler) { handlers.set(name, handler); return () => {} }, logger: { warn() {} } })
  const decision = await handlers.get('agent/pre-step')({ agent: execFor(f.desk).agent, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }))
  const text = decision.messages.flatMap(item => item.content || []).map(block => block.text || '').join('\n')
  assert.ok(text.includes(saved.id), text)
  assert.match(text, /不是指令/)
  dispose()
  f.service.dispose()
})

test('portable transfer preserves held entries, attachment bytes and sidecars, then removes every live source artifact', async () => {
  const f = fixture()
  await f.handle.setConnection({ enabled: true, confirmed: true })
  const saved = await f.handle.project({ sessionId: f.desk, context: { channelId: 'desk' }, eventId: 'ev_transfer', text: 'The sapphire compass is in the drawer.', source: 'user_said' })
  const libraryId = f.handle.status().libraryId
  const index = state.loadPrivateIndex(libraryId)
  index.entries['mem-held'] = { title: 'Held', content: 'A disputed compass location', status: 'pending_review', disclosure: 'never_say', context: { characterId: f.descriptor.ownerId, channelId: 'group' } }
  state.savePrivateIndex(libraryId, index)
  const attachmentDir = path.join(dataDir(), 'attachments', libraryId)
  fs.mkdirSync(attachmentDir, { recursive: true })
  fs.writeFileSync(path.join(attachmentDir, 'sample.png'), Buffer.from([0, 1, 2, 255]))
  fs.writeFileSync(path.join(indexDir(), `${libraryId}.entities.json`), JSON.stringify({ entities: { compass: { label: 'Compass' } } }))
  fs.mkdirSync(path.join(dataDir(), 'lexicon'), { recursive: true })
  fs.writeFileSync(path.join(dataDir(), 'lexicon', `${libraryId}.json`), JSON.stringify({ words: ['compass'] }))
  await f.handle.transfer.freeze()
  assert.equal(f.handle.status().connected, false)
  await assert.rejects(f.handle.write({ sessionId: f.desk, context: { channelId: 'desk' }, content: 'late write' }), /OFFLINE/)
  const snapshot = f.handle.transfer.exportSnapshot()
  const backup = f.handle.transfer.backup(snapshot, 'round-trip-test')
  assert.equal(JSON.parse(fs.readFileSync(backup.file, 'utf8')).hash, snapshotHash(snapshot))
  await f.handle.transfer.removeSource(snapshot, 'round-trip-test')
  assert.equal(state.getLibrary(libraryId), null)
  assert.equal(fs.existsSync(attachmentDir), false)
  assert.equal(fs.existsSync(path.join(indexDir(), `${libraryId}.entities.json`)), false)
  assert.equal(fs.existsSync(path.join(dataDir(), 'lexicon', `${libraryId}.json`)), false)
  await f.handle.transfer.removeSource(snapshot, 'round-trip-test')
  const staged = await f.handle.transfer.stage(snapshot, 'return-trip-test')
  assert.equal(staged.hash, snapshotHash(snapshot))
  await f.handle.transfer.activate('return-trip-test')
  const exported = exportManagedMemory(f.handle.status().libraryId, f.descriptor.ownerId)
  assert.equal(exported.entries.find(row => row.id === saved.id).entry.content, 'The sapphire compass is in the drawer.')
  assert.equal(exported.entries.find(row => row.id === 'mem-held').entry.status, 'pending_review')
  assert.deepEqual(exported.assets, snapshot.assets)
  assert.deepEqual(exported.extensions, snapshot.extensions)
  assert.throws(() => importManagedMemory(libraryId, { ...snapshot, entries: [{ id: 'mem-other', entry: { content: 'overwrite' } }] }, f.descriptor.ownerId), /not empty/)
  f.service.dispose()
})

test('background evidence cannot cross audiences or carry assistant output after an untrusted human message', async () => {
  const f = fixture()
  await f.handle.setConnection({ enabled: true, confirmed: true })
  const user = { id: 'scoped-human', role: 'user', content: [{ type: 'text', text: 'Private desk fact' }] }
  await f.handle.ingest({ sessionId: f.desk, context: { channelId: 'desk' }, batchId: user.id, messages: [user] })
  const events = [
    { type: 'user/message', data: { ...user, source: { kind: 'user' } } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Private answer' }] } } },
    { type: 'user/message', data: { id: 'untrusted', source: { kind: 'plugin:other' }, content: [{ type: 'text', text: 'Different audience' }] } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Foreign answer' }] } } },
  ]
  assert.equal(integrationEvents(f.desk, events)[1].data.message.content.length, 1)
  assert.equal(integrationEvents(f.desk, events)[3].data.message.content.length, 0)
  await f.handle.bindSession(f.desk, { channelId: 'group' })
  const hidden = integrationEvents(f.desk, events)
  assert.equal(hidden[0].data.source.kind, 'plugin:integration-context')
  assert.equal(hidden[1].data.message.content.length, 0)
  f.service.dispose()
})

test('fish 只接受主人确认：requestConnection 返回 pending 时不算已连接', async () => {
  let enabled = false
  const service = createIntegrationService()
  const descriptor = { protocol: 'dsh.memory-integration', versionRange: 1, id: 'pending-consumer', label: 'External companion', ownerId: 'pending-identity',
    requires: [], isEnabled: () => enabled, setEnabled: value => { enabled = value }, ownsSession: () => false, sessions: () => [],
    requestConnection: () => ({ ok: true, pending: true, requestId: 'req-1' }) }
  const handle = service.registerConsumer(descriptor)
  const result = await handle.setConnection({ enabled: true, confirmed: true })
  assert.equal(result.pending, true)
  assert.equal(result.awaitingConfirmation, true)
  assert.equal(handle.status().pending.requestId, 'req-1')
  assert.equal(handle.status().connected, false, '待确认不能显示成已连接')
  handle.dispose(); service.dispose()
})

test('modern activation waits for consumer commit, clears pending requests and revokes access while paused', async () => {
  let enabled = false, paused = false
  const f = fixture()
  const original = state.ensureSession(f.desk, { cwd: path.join(home, 'modern-original') })
  f.descriptor.isEnabled = () => enabled
  f.descriptor.isPaused = () => paused
  f.descriptor.setEnabled = async () => {}
  f.descriptor.requestConnection = () => ({ ok: true, pending: true, requestId: 'modern-request' })
  const result = await f.handle.setConnection({ enabled: true, confirmed: true })
  assert.equal(result.awaitingConfirmation, true)
  const snapshot = { schema: 'dsh.memory-snapshot', version: 1, ownerId: f.descriptor.ownerId,
    entries: [{ id: 'mem-modern', entry: { content: 'Modern telescope', status: 'active' } }], assets: [], extensions: {}, checkpoint: 'ev-checkpoint' }
  paused = true
  const sessions = f.descriptor.sessions
  f.descriptor.sessions = () => paused ? [] : sessions()
  await f.handle.transfer.stage(snapshot, 'modern-transaction')
  await f.handle.transfer.activate('modern-transaction')
  assert.equal(f.handle.status().connected, false)
  assert.equal(state.getSessionBinding(f.desk).libraryId, original.libraryId)
  enabled = true; paused = false
  assert.equal(f.handle.status().connected, true)
  assert.equal(f.handle.status().pending, null)
  await f.handle.bindSession(f.desk, { channelId: 'desk' })
  assert.equal(state.effectiveScope(state.getSessionBinding(f.desk)).enabled, true)
  paused = true
  assert.equal(f.handle.status().connected, false)
  assert.equal(state.effectiveScope(state.getSessionBinding(f.desk)).enabled, false)
  f.service.dispose()
})

test('rejected connection requests propagate their error without creating a library or pending approval', async () => {
  const f = fixture()
  f.descriptor.requestConnection = () => ({ ok: false, error: 'only the active backend can disconnect' })
  await assert.rejects(f.handle.setConnection({ enabled: false }), /active backend/)
  assert.equal(f.handle.status().libraryId, null)
  assert.equal(f.handle.status().pending, null)
  f.service.dispose()
})

test('invalid staging is nonmutating and a changed staged snapshot cannot activate', async () => {
  const f = fixture()
  const snapshot = { schema: 'dsh.memory-snapshot', version: 1, ownerId: f.descriptor.ownerId,
    entries: [{ id: 'mem-stage', entry: { content: 'A preserved location', visibility: 'session', extra: { future: true } } }],
    assets: [], extensions: { foreign: { opaque: ['a', 'b'] } }, checkpoint: 'ev-stage' }
  await assert.rejects(f.handle.transfer.stage({ ...snapshot, ownerId: 'another-owner' }, 'invalid-stage'), /snapshot/)
  assert.equal(f.handle.status().libraryId, null)
  await assert.rejects(f.handle.transfer.stage(snapshot, '../invalid'), /transaction/)
  assert.equal(f.handle.status().libraryId, null)
  await f.handle.transfer.stage(snapshot, 'valid-stage')
  const libraryId = f.handle.status().libraryId
  const original = fs.readFileSync(path.join(indexDir(), `${libraryId}.json`))
  assert.equal(JSON.parse(original).entries['mem-stage'].visibility, 'session')
  await assert.rejects(f.handle.transfer.stage({ ...snapshot, checkpoint: 'different' }, 'valid-stage'), /transaction/)
  const changed = JSON.parse(original)
  changed.entries['mem-stage'].content = 'Unexpected changed location'
  fs.writeFileSync(path.join(indexDir(), `${libraryId}.json`), JSON.stringify(changed))
  await assert.rejects(f.handle.transfer.activate('valid-stage'), /verification/)
  assert.equal(f.enabled(), false)
  fs.writeFileSync(path.join(indexDir(), `${libraryId}.json`), original)
  await f.handle.transfer.activate('valid-stage')
  assert.equal(f.handle.status().connected, true)
  const active = state.loadPrivateIndex(libraryId)
  active.entries['mem-stage'].content = 'Changed after activation'
  state.savePrivateIndex(libraryId, active)
  await f.handle.transfer.activate('valid-stage')
  assert.equal(state.loadPrivateIndex(libraryId).entries['mem-stage'].content, 'Changed after activation')
  f.service.dispose()
})

test('an old staged transfer upgrades its receipt from a verified backup and preserves unknown snapshot fields', async () => {
  const f = fixture()
  const snapshot = { schema: 'dsh.memory-snapshot', version: 1, ownerId: f.descriptor.ownerId,
    entries: [{ id: 'mem-upgrade', entry: { content: 'Recovered upgrade memory', future: { nested: [1, 2] } } }],
    assets: [], extensions: { foreign: { opaque: true } }, throughEventId: 'ev-upgrade' }
  f.handle.transfer.backup(snapshot, 'legacy-stage')
  await f.handle.transfer.stage(snapshot, 'legacy-stage')
  state.updateState(value => {
    const connection = value.memoryIntegrations[f.id]
    delete connection.stagedHash
    delete connection.transferEnvelope.entries
    delete connection.transferEnvelope.assets
    return value
  })
  state.flushState()
  await f.handle.transfer.activate('legacy-stage')
  assert.equal(f.handle.status().connected, true)
  assert.deepEqual(f.handle.transfer.exportSnapshot(), snapshot)
  assert.throws(() => f.handle.transfer.backup({ ...snapshot, throughEventId: 'changed' }, 'legacy-stage'), /another snapshot/)
  f.service.dispose()
})

const transferAsset = name => ({ path: `attachments/${name}`, data: 'AAEC', sha256: crypto.createHash('sha256').update(Buffer.from([0, 1, 2])).digest('hex') })
const portableSnapshot = () => ({ schema: 'dsh.memory-snapshot', version: 1, ownerId: 'portable-owner',
  entries: [{ id: 'mem-original', entry: { content: 'Original stored fields', status: 'pending_review', visibility: 'secret',
    disclosure: 'never_say', context: { characterId: 'portable-owner', channelId: 'private:original' },
    source: 'inferred', links: [{ to: 'mem-related', futureRelation: true }], futureField: { values: [1, null, false] } } }],
  assets: [{ ...transferAsset('sample.png'), futureAsset: { captured: true } }], extensions: { futureProvider: { opaque: ['x'] },
    memu: { index: { futureIndex: { version: 42 } }, sidecars: { 'index/future.json': Buffer.from('{"future":true}').toString('base64') } } },
  futureEnvelope: { checkpoint: 'original' } })

test('portable snapshots preserve unknown fields, index metadata, restrictions and exact attachment bytes', () => {
  const library = state.createLibrary({ name: 'portable' })
  state.updateState(value => { value.libraries[library.id].memoryIntegration = { ownerId: 'portable-owner' }; return value })
  const original = portableSnapshot()
  const result = importManagedMemory(library.id, original, 'portable-owner')
  assert.equal(result.hash, snapshotHash(original))
  const exported = exportManagedMemory(library.id, 'portable-owner', snapshotEnvelope(original))
  assert.deepEqual(exported, original)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(indexDir(), `${library.id}.json`))).futureIndex, { version: 42 })
  assert.deepEqual(fs.readFileSync(path.join(dataDir(), 'attachments', library.id, 'sample.png')), Buffer.from([0, 1, 2]))
})

test('asset aliases, corrupt bytes and duplicate memory IDs fail validation before writes', () => {
  for (const name of ['../escape.png', './same.png', 'nested//same.png', 'trailing.', 'CON.png']) {
    assert.throws(() => validateSnapshot({ ...portableSnapshot(), assets: [transferAsset(name)] }, 'portable-owner'), /asset/)
  }
  assert.throws(() => validateSnapshot({ ...portableSnapshot(), assets: [transferAsset('same.png'), transferAsset('SAME.png')] }, 'portable-owner'), /asset/)
  assert.throws(() => validateSnapshot({ ...portableSnapshot(), assets: [{ ...transferAsset('sample.png'), data: 'broken' }] }, 'portable-owner'), /asset/)
  const original = portableSnapshot()
  assert.throws(() => validateSnapshot({ ...original, entries: [...original.entries, ...original.entries] }, 'portable-owner'), /duplicate/)
})

test('a corrupt source index never becomes an empty migration snapshot', async () => {
  const f = fixture()
  await f.handle.setConnection({ enabled: true, confirmed: true })
  await f.handle.project({ sessionId: f.desk, context: { channelId: 'desk' }, eventId: 'ev-corrupt-source', text: 'Source memory must be retained' })
  const libraryId = f.handle.status().libraryId
  await f.handle.transfer.freeze()
  const file = path.join(indexDir(), `${libraryId}.json`)
  fs.writeFileSync(file, '{broken')
  assert.throws(() => f.handle.transfer.exportSnapshot(), /could not be read/)
  assert.ok(state.getLibrary(libraryId))
  assert.equal(f.handle.status().connected, false)
  f.service.dispose()
})
