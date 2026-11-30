import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import sharp from 'sharp'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-observed-'))
process.env.DSH_MEMU_HOME = home
const state = await import('../lib/state.js')
const memory = await import('../lib/memory.js')
const media = await import('../lib/media.js')

test.after(() => { state.flushState(); fs.rmSync(home, { recursive: true, force: true }) })

test('missing attachment evidence discounts derived strength and accuracy, and restoration reverses it', async () => {
  state.updateSettings({ memoryBackend: 'agent', autoLinkMode: 'off' })
  const binding = state.ensureSession('observed', { cwd: path.join(home, 'project') })
  const bytes = await sharp({ create: { width: 10, height: 10, channels: 3, background: '#339966' } }).png().toBuffer()
  const sha = crypto.createHash('sha256').update(bytes).digest('hex')
  const ref = { attachmentId: sha, mediaType: 'image/png', bytes: bytes.length, width: 10, height: 10 }
  const session = { header: { id: 'observed' } }
  await media.captureMediaEvent({ get: key => key === 'attachments' ? { readImage: async () => ({ ref, data: bytes }) } : null }, session,
    { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'image', attachment: ref }] } })
  const at = new Date().toISOString()
  state.savePrivateIndex(binding.libraryId, { version: 1, entries: { 'mem-observed': {
    title: 'evidence sample', content: 'evidence sample photograph', status: 'active', layer: 'long_term',
    confidence: 0.8, accuracy: 0.8, strength: 1, createdAt: at, updatedAt: at,
    attachments: [{ sha256: sha }],
  } } })
  const exec = { agent: { session } }
  const recall = async () => (await memory.privateRecall({ exec, query: 'mem-observed', purpose: 'automatic', topK: 1 })).files[0]
  const present = await recall()
  assert.equal(present.name, 'mem-observed')
  assert.equal(present.entry.observed, true)
  const blobPath = path.join(home, 'attachments', binding.libraryId, fs.readdirSync(path.join(home, 'attachments', binding.libraryId))[0])
  fs.unlinkSync(blobPath)
  const missing = await recall()
  assert.equal(missing.entry.observed, false)
  assert.ok(Math.abs(missing.strength / present.strength - 0.85) < 1e-8)
  assert.ok(Math.abs(missing.entry.accuracy - 0.68) < 1e-8)
  const persisted = state.readPrivateIndex(binding.libraryId).entries['mem-observed']
  assert.equal(persisted.strength, 1)
  assert.equal(persisted.accuracy, 0.8)
  assert.equal(persisted.observed, undefined, 'derived disk evidence must not rewrite the memory fact')
  fs.writeFileSync(blobPath, bytes)
  const restored = await recall()
  assert.equal(restored.entry.observed, true)
  assert.equal(restored.entry.accuracy, present.entry.accuracy)
  assert.ok(Math.abs(restored.strength - present.strength) < 1e-8)
})
