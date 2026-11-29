import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memu-maintenance-status-'))
process.env.DSH_MEMU_HOME = home
const state = await import('../lib/state.js')
const memory = await import('../lib/memory.js')
const { registerTools } = await import('../lib/tools.js')
const { mutateMaintenanceLedger } = await import('../lib/maintenance-ledger.js')
const tools = []
const dispose = registerTools({ tools: { register(tool) { tools.push(tool); return () => {} } }, logger: { warn() {} } })
const own = state.ensureSession('status-owner', { cwd: path.join(home, 'owner'), agentPreset: 'coding' })
const other = state.ensureSession('status-other', { cwd: path.join(home, 'other'), agentPreset: 'coding' })
const exec = { agent: { session: { header: { id: 'status-owner' } } } }
test.after(() => { dispose(); state.flushState(); fs.rmSync(home, { recursive: true, force: true }) })

test('status reports only the bound library maintenance counts', async () => {
  mutateMaintenanceLedger(ledger => {
    ledger.items = {
      own: { libraryId: own.libraryId, state: 'pending', reason: 'open-loop-review', nextReviewAt: '2026-12-01T00:00:00Z' },
      foreign: { libraryId: other.libraryId, state: 'blocked', reason: 'foreign-reason', blockedReason: 'foreign-private-marker', nextReviewAt: '2026-11-01T00:00:00Z' },
    }
  })
  const result = await tools.find(tool => tool.name === 'memu_status').execute({}, exec)
  assert.match(result, /maintenance: pending=1, deferred=0, blocked=0/)
  assert.equal(result.includes('foreign-private-marker'), false)
  assert.match(result, /next=2026-12-01T00:00:00Z/)
})

test('model clear flags pass through the real update tool without making fake deadlines', async () => {
  state.updateSettings({ memoryMode: 'local' })
  const saved = await memory.privateRemember({ exec, title: 'synthetic commitment clear test', content: 'A synthetic dated commitment used only by this isolated regression.', commitment: { action: 'deliver synthetic report', due_at: '2026-12-15', status: 'open' }, absoluteDate: '2026-11-01' })
  const update = tools.find(tool => tool.name === 'memu_private_update')
  await update.execute({ id: saved.id, clear_commitment_due: true }, exec)
  let entry = state.loadPrivateIndex(own.libraryId).entries[saved.id]
  assert.equal(entry.commitment.due_at, null)
  assert.equal(entry.commitment.action, 'deliver synthetic report')
  assert.equal(entry.commitment.status, 'open')
  const rejected = await update.execute({ id: saved.id, clear_commitment: true, commitment: { status: 'done' } }, exec)
  assert.match(rejected, /cannot be combined/)
  assert.equal(state.loadPrivateIndex(own.libraryId).entries[saved.id].commitment.status, 'open')
  await update.execute({ id: saved.id, clear_commitment: true }, exec)
  entry = state.loadPrivateIndex(own.libraryId).entries[saved.id]
  assert.equal(entry.commitment, undefined)
  assert.equal(entry.openLoop, false)
})

test('pending media from an old context cannot authorize a memory in a new context', async () => {
  const { captureMessageMedia } = await import('../lib/media.js')
  const before = state.getSessionBinding('status-owner')
  const data = Buffer.from('synthetic scoped media bytes')
  const ref = { attachmentId: 'scoped-image-ref', mediaType: 'image/png', bytes: data.length, width: 1, height: 1 }
  const ctx = { get(name) { return name === 'attachments' ? { async readImage() { return { data, ref } } } : undefined } }
  state.setSessionBinding('status-owner', { memoryContext: { worldId: 'source-world' } })
  try {
    const received = await captureMessageMedia(ctx, { header: { id: 'status-owner' } }, { id: 'scoped-user-image', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Synthetic source-world picture.' }, { type: 'image', attachment: ref }] }, { eventKey: 'source-image-event' })
    assert.equal(received.length, 1)
    state.setSessionBinding('status-owner', { memoryContext: { worldId: 'target-world' } })
    await assert.rejects(() => memory.privateRemember({ exec, title: 'must not transfer scoped image', content: 'An image from another world must not become memory attachment authority here.', attachments: [{ sha256: received[0].sha256 }] }), /attachment was not received/)
    assert.ok(state.getSessionBinding('status-owner').pendingMedia.some(item => item.sha256 === received[0].sha256))
  } finally { state.setSessionBinding('status-owner', { memoryContext: before.memoryContext || {} }) }
})

test('maintenance scope CAS rejects a shared entry after only its parent context changed', async () => {
  const { scopeGenerationOf } = await import('../lib/consolidation-ledger.js')
  const saved = await memory.privateRemember({ exec, title: 'shared scope CAS regression', content: 'A distinct synthetic investigation remains open until scoped evidence has been reviewed.', openLoop: true })
  const before = state.getSessionBinding('status-owner')
  const expectedScopeGeneration = scopeGenerationOf(before)
  const expectedRevision = memory.memoryEntryRevision(state.loadPrivateIndex(own.libraryId).entries[saved.id])
  state.setSessionBinding('status-owner', { memoryContext: { worldId: 'changed-world' } })
  try {
    await assert.rejects(() => memory.privateUpdate({ exec, id: saved.id, openLoop: false, expectedRevision, expectedScopeGeneration }), error => error.code === 'MEMORY_SCOPE_CHANGED')
    assert.equal(state.loadPrivateIndex(own.libraryId).entries[saved.id].openLoop, true)
  } finally { state.setSessionBinding('status-owner', { memoryContext: before.memoryContext || {} }) }
})
