import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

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
const { exportManagedMemory, importManagedMemory, snapshotHash } = await import('../lib/memory-transfer.js')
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
  const result = await handle.setConnection({ enabled: true })
  assert.equal(result.pending, true)
  assert.equal(result.awaitingConfirmation, true)
  assert.equal(handle.status().pending.requestId, 'req-1')
  assert.equal(handle.status().connected, false, '待确认不能显示成已连接')
  handle.dispose(); service.dispose()
})
