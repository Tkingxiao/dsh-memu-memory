import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import sharp from 'sharp'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-image-recall-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home
const state = await import('../lib/state.js')
const memory = await import('../lib/memory.js')
const media = await import('../lib/media.js')
const { registerTools } = await import('../lib/tools.js')
const { compactSeedEvents } = await import('../lib/private.js')
const { buildHandoffPack, buildIncrementPack } = await import('../lib/worker-pool.js')
state.updateSettings({ domainIsolation: false })
test.after(() => { state.flushState(); fs.rmSync(home, { recursive: true, force: true }) })
const bytes = await sharp({ create: { width: 30, height: 20, channels: 3, background: '#227799' } }).png().toBuffer()
const sha = crypto.createHash('sha256').update(bytes).digest('hex')
const ref = { attachmentId: sha, mediaType: 'image/png', bytes: bytes.length, width: 30, height: 20, name: 'evidence.png' }
const tools = new Map()
registerTools({ tools: { register: tool => { tools.set(tool.name, tool); return () => {} } } }, { compact: true })
const call = (name, args, f) => tools.get(name).execute(args, f.exec)
let next = 0
async function fixture() {
  const id = `image-recall-${++next}`
  const cwd = path.join(home, id)
  state.ensureSession(id, { cwd })
  const session = { header: { id, cwd } }
  const event = { seq: 9, type: 'user/message', data: { id: `${id}-message`, source: { kind: 'user' },
    content: [{ type: 'text', text: '保存这张故障截图作为环境修复证据。' }, { type: 'image', attachment: ref }] } }
  await media.captureMediaEvent({ get: () => ({ readImage: async () => ({ data: bytes }) }) }, session, event)
  return { id, binding: { ...state.getSessionBinding(id), sessionId: id }, session, event, exec: { agent: { session } } }
}

test('a verified image survives consolidation context, batch writing, exact reading and direct original retrieval', async t => {
  const f = await fixture()
  const context = media.consolidationMediaContext(f.binding, [f.event])
  assert.ok(context.includes(sha))
  assert.match(context, /attachments/)
  const prelude = { type: 'user/message', data: { source: { kind: 'plugin:dsh-memu-memory' }, content: [{ type: 'text', text: context }] } }
  const seeded = compactSeedEvents([f.event], prelude)
  assert.ok(seeded[0].data.content[0].text.includes(sha))
  for (const pack of [buildHandoffPack({ mediaContext: context, snapshot: { fromSeq: 9, throughSeq: 9, eventCount: 1, hash: 'fixture' } }), buildIncrementPack({ mediaContext: context })]) assert.ok(pack.includes(sha))
  const result = await call('memu_private_remember', { items: [{ title: '故障图留证', content: '环境修复的故障截图已经确认，后续复查时使用原图。',
    layer: 'long_term', attachments: [{ sha256: sha }] }] }, f)
  assert.match(result, /新增 1/)
  const [id, entry] = Object.entries(state.loadPrivateIndex(f.binding.libraryId).entries)[0]
  assert.equal(entry.attachments[0].sha256, sha)
  assert.equal(entry.accessCount, 0)
  assert.match(await call('memu_private_recall', { action: 'attachment', query: id, offset: 5 }, f), /does not accept/)
  assert.equal(state.loadPrivateIndex(f.binding.libraryId).entries[id].accessCount, 0)
  const page = await call('memu_private_recall', { query: id, limitChars: 5 }, f)
  assert.ok(page.includes(sha), 'exact-id reads retain image metadata')
  assert.match(page, /action="attachment"/)
  assert.equal(state.loadPrivateIndex(f.binding.libraryId).entries[id].accessCount, 1)
  const revision = /revision=([a-f0-9]{64})/.exec(page)[1]
  await call('memu_private_recall', { query: id, offset: 5, limitChars: 5, revision }, f)
  assert.equal(state.loadPrivateIndex(f.binding.libraryId).entries[id].accessCount, 1, 'continuation pages do not inflate usage')
  const readDir = t.mock.method(fs, 'readdirSync', () => { throw new Error('original lookup must not enumerate directories') })
  let original
  try { original = JSON.parse(await call('memu_private_recall', { action: 'attachment', query: id, sha256: sha.slice(0, 8) }, f)) }
  finally { readDir.mock.restore() }
  assert.equal(original.ref.id, id)
  assert.equal(original.attachments.length, 1)
  assert.equal(original.attachments[0].missing, false)
  assert.deepEqual(fs.readFileSync(original.attachments[0].filePath), bytes)
  assert.equal(state.loadPrivateIndex(f.binding.libraryId).entries[id].accessCount, 2)
})

test('consolidation references are limited to their source event, context and non-revoked receipt', async () => {
  const f = await fixture()
  const otherMessage = media.consolidationMediaContext(f.binding, [{ ...f.event, data: { ...f.event.data, id: 'other-message' } }])
  assert.match(otherMessage, /图片接收回执缺失/)
  assert.ok(!otherMessage.includes(sha))
  const otherRole = media.consolidationMediaContext({ ...f.binding, memoryContext: { characterId: 'another-role' } }, [f.event])
  assert.match(otherRole, /图片接收回执缺失/)
  assert.ok(!otherRole.includes(sha))
  const pending = f.binding.pendingMedia
  const receipt = { messageId: 'media-admission', media: { scope: pending[0].mediaScope, occurrences: pending } }
  const admitted = { ...f.binding, pendingMedia: [], acceptedMemoryMessages: [receipt] }
  assert.ok(media.consolidationMediaContext(admitted, [f.event]).includes(sha))
  const revoked = media.consolidationMediaContext({ ...admitted, revokedInjectionMessages: ['media-admission'] }, [f.event])
  assert.match(revoked, /图片接收回执缺失/)
  assert.ok(!revoked.includes(sha))
})

test('attachment updates use received references and direct reads enforce lifecycle, role and disclosure', async () => {
  const f = await fixture()
  const saved = await memory.privateRemember({ exec: f.exec, title: '已有事实', content: '修复发生在当前环境，保留明确的验证范围。' })
  assert.match(await call('memu_private_update', { id: saved.id, attachments: [{ sha256: sha }] }, f), /已更新/)
  const siblingId = 'image-other-role'
  state.ensureSession(siblingId, { cwd: f.session.header.cwd })
  state.setSessionBinding(siblingId, { libraryId: f.binding.libraryId, memoryContext: { characterId: 'other' } })
  await memory.privateUpdate({ libraryId: f.binding.libraryId, id: saved.id, context: { characterId: 'owner' } })
  const otherExec = { agent: { session: { header: { id: siblingId } } } }
  assert.throws(() => media.resolveMemoryAttachments({ exec: otherExec, id: saved.id }), /not eligible/)
  await memory.privateUpdate({ libraryId: f.binding.libraryId, id: saved.id, context: {} })
  for (const patch of [{ visibility: 'secret' }, { visibility: 'shared', disclosure: 'never_say' }, { disclosure: 'can_tell', status: 'archived' }]) {
    await memory.privateUpdate({ libraryId: f.binding.libraryId, id: saved.id, ...patch })
    assert.throws(() => media.resolveMemoryAttachments({ exec: f.exec, id: saved.id }), /denied|not eligible/)
  }
})

test('a blob from another role in the same library cannot be attached by update', async () => {
  const f = await fixture()
  const saved = await memory.privateRemember({ exec: f.exec, title: '可见事实', content: '这是仅属于角色 B 的环境约束，不能混入角色 A 的图片。' })
  state.setSessionBinding(f.id, { memoryContext: { characterId: 'B' } })
  const result = await call('memu_private_update', { id: saved.id, attachments: [{ sha256: sha }] }, f)
  assert.match(result, /not received/)
  assert.equal(state.loadPrivateIndex(f.binding.libraryId).entries[saved.id].attachments.length, 0)
})

test('existing images from another domain do not authorize a new attachment', async () => {
  const f = await fixture()
  await memory.privateRemember({ exec: f.exec, title: '编码图片', content: '图片只属于当前编码事实。', attachments: [{ sha256: sha }], layer: 'long_term' })
  state.setSessionBinding(f.id, { domainOverride: 'rp', pendingMedia: [], acceptedMemoryMessages: [] })
  state.updateSettings({ domainIsolation: true })
  try {
    await assert.rejects(memory.privateRemember({ exec: f.exec, title: '角色事实', content: '不能用另一领域的图片引用写入当前角色事实。', attachments: [{ sha256: sha }] }), /not received/)
  } finally { state.updateSettings({ domainIsolation: false }) }
})

test('missing originals return missing without paths; damaged originals refuse to send and do not count as use', async () => {
  const f = await fixture()
  const saved = await memory.privateRemember({ exec: f.exec, title: '图片原件', content: '保留这张验证图作为修复证据。', attachments: [{ sha256: sha }], layer: 'long_term' })
  const file = path.join(home, 'attachments', f.binding.libraryId, `${sha}.png`)
  fs.writeFileSync(file, Buffer.from('corrupted image'))
  assert.match(await call('memu_private_recall', { action: 'attachment', query: saved.id }, f), /integrity check failed/)
  assert.equal(state.loadPrivateIndex(f.binding.libraryId).entries[saved.id].accessCount, 0)
  fs.unlinkSync(file)
  const result = JSON.parse(await call('memu_private_recall', { action: 'attachment', query: saved.id }, f))
  assert.equal(result.attachments[0].missing, true)
  assert.equal(result.attachments[0].filePath, undefined)
  assert.equal(state.loadPrivateIndex(f.binding.libraryId).entries[saved.id].accessCount, 0)
})

test('confirmed deletion removes the body and last original while keeping shared and archived image references', async () => {
  const f = await fixture()
  const first = await memory.privateRemember({ exec: f.exec, title: '故障截图', content: '甲环境的故障证据需要保留供后续复核。', attachments: [{ sha256: sha }], layer: 'long_term' })
  const second = await memory.privateRemember({ exec: f.exec, title: '修复截图', content: '乙环境验证完成，截图也用于第二份独立检查记录。', attachments: [{ sha256: sha }], layer: 'long_term', allowDuplicate: true })
  assert.notEqual(first.id, second.id)
  await memory.privateUpdate({ libraryId: f.binding.libraryId, id: first.id, status: 'archived' })
  await memory.privateUpdate({ libraryId: f.binding.libraryId, id: second.id, status: 'archived' })
  const file = path.join(home, 'attachments', f.binding.libraryId, `${sha}.png`)
  media.reconcileMedia(f.binding.libraryId, state.loadPrivateIndex(f.binding.libraryId), { now: Date.now() + 90 * 86400000 })
  assert.equal(fs.existsSync(file), true, 'archiving preserves originals beyond the orphan GC window')
  await memory.privateDelete({ libraryId: f.binding.libraryId, id: first.id })
  assert.equal(fs.existsSync(file), true, 'another archived memory still owns the same image')
  assert.equal(state.loadPrivateIndex(f.binding.libraryId).entries[first.id], undefined)
  await memory.privateDelete({ libraryId: f.binding.libraryId, id: second.id })
  assert.equal(fs.existsSync(file), false)
  const pool = JSON.parse(fs.readFileSync(path.join(home, 'index', `${f.binding.libraryId}.media.json`)))
  assert.equal(pool.blobs[sha], undefined)
  assert.equal(pool.totals.count, 0)
  assert.equal(fs.existsSync(path.join(home, 'index', `${f.binding.libraryId}.deleted.json`)), false)
})

test('a locked original leaves a durable cleanup intent that the next index write retries', async t => {
  const f = await fixture()
  const saved = await memory.privateRemember({ exec: f.exec, title: '待删原图', content: '验证原图被占用时仍能在释放后完成清理。', attachments: [{ sha256: sha }], layer: 'long_term' })
  await memory.privateUpdate({ libraryId: f.binding.libraryId, id: saved.id, status: 'archived' })
  const file = path.join(home, 'attachments', f.binding.libraryId, `${sha}.png`)
  const poolFile = path.join(home, 'index', `${f.binding.libraryId}.media.json`)
  const remove = fs.rmSync
  const locked = t.mock.method(fs, 'rmSync', (target, options) => {
    if (String(target) === file) throw Object.assign(new Error('fixture file is busy'), { code: 'EBUSY' })
    return remove(target, options)
  })
  try {
    await assert.rejects(memory.privateDelete({ libraryId: f.binding.libraryId, id: saved.id }), /image cleanup is pending/)
  } finally { locked.mock.restore() }
  assert.equal(state.loadPrivateIndex(f.binding.libraryId).entries[saved.id], undefined)
  assert.equal(fs.existsSync(file), true)
  assert.equal(JSON.parse(fs.readFileSync(poolFile)).blobs[sha].deletePending, true)
  state.updatePrivateIndex(f.binding.libraryId, index => { index.entries['mem-after-delete'] = { title: '后续事实', content: '文件释放后重试清理。' } })
  assert.equal(fs.existsSync(file), false)
  assert.equal(JSON.parse(fs.readFileSync(poolFile)).blobs[sha], undefined)
})
