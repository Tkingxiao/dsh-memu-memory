import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { Readable, Writable } from 'node:stream'
import sharp from 'sharp'
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-media-'))
process.env.DSH_MEMU_HOME = home
const state = await import('../lib/state.js')
const media = await import('../lib/media.js')
const memory = await import('../lib/memory.js')
const inject = await import('../lib/inject.js')
const rpc = await import('../lib/rpc.js')
const { registerTools } = await import('../lib/tools.js')
test.after(() => { state.flushState(); fs.rmSync(home, { recursive: true, force: true }) })
const bytes = await sharp({ create: { width: 800, height: 600, channels: 3, background: '#339966' } }).png().toBuffer()
const sha = crypto.createHash('sha256').update(bytes).digest('hex')
const ref = { attachmentId: sha, mediaType: 'image/png', bytes: bytes.length, width: 800, height: 600, name: 'birthday.png' }
const binding = state.ensureSession('images', { cwd: path.join(home, 'rp'), agentPreset: 'rp' })
const libraryId = binding.libraryId
const session = { header: { id: 'images', cwd: path.join(home, 'rp') } }
const exec = { agent: { session } }
const ctx = { get: name => name === 'attachments' ? { readImage: async () => ({ ref, data: bytes }) } : undefined }
const event = (seq, text = '') => ({ type: 'user/message', seq, data: { source: { kind: 'user' }, content: [...(text ? [{ type: 'text', text }] : []), { type: 'image', attachment: ref }] } })

const wrappedCaption = '[私聊:10001]15:38 Example(10001)[主人] #-572625343：[图片][图片含义：[摸摸]]\n（图见附件）\n【本会话是QQ私聊：QQ10001→回复 isGroup=false target=10001；发言用 qq_send 发到本会话，无话不'

test('image captions remove channel envelopes before truncating and retain actual descriptions', () => {
  const cases = [
    [wrappedCaption, '[摸摸]'],
    ['[群:20002]09:01 Alice(10001)[成员] #42：山顶合照 [图片][图片含义：蓝天；[微笑]]\n（图见附件）\n【本会话是QQ群：群20002→回复 isGroup=true target=20002，绝不发往其他窗口】', '山顶合照 蓝天；[微笑]'],
    ['[私聊:10001]12:00 Example(10001) #7：[图片]\n（图见附件）\n【本会话是QQ私聊：QQ10001→回复', ''],
    ['[私聊:10001]12:00 ' + 'nickname'.repeat(40) + '(10001) #9：真正的图片描述', '真正的图片描述'],
    ['[群:20002]12:00 Example(10001)[管理员][头衔:摄影]：没有消息编号的照片说明', '没有消息编号的照片说明'],
    ['[图片含义：[未闭合的旧说明]', '[未闭合的旧说明]'],
    ['这是 QQ 的 target 字段示意，使用 qq_send。', '这是 QQ 的 target 字段示意，使用 qq_send。'],
    ['photo QQ10001.png', 'photo QQ10001.png'],
    ['一行正文\n另一行正文', '一行正文 另一行正文'],
  ]
  for (const [input, expected] of cases) {
    assert.equal(media.mediaCaption(input), expected)
    assert.equal(media.mediaCaption(media.mediaCaption(input)), expected, 'read-time cleanup is idempotent')
  }
  assert.equal(media.mediaCaption('x'.repeat(200)).length, 160)
})

test('capture and legacy projections keep QQ routing out of captions without rewriting images or source messages', async () => {
  const captionBinding = state.ensureSession('caption-cleanup', { cwd: path.join(home, 'caption-cleanup') })
  const captionSession = { header: { id: 'caption-cleanup' } }
  const incoming = event(0, wrappedCaption)
  const [captured] = await media.captureMediaEvent(ctx, captionSession, incoming)
  assert.equal(captured.caption, '[摸摸]')
  assert.equal(captured.captionBy, 'context')
  assert.equal(captured.contextText, '[摸摸]')
  assert.equal(media.imageTurn(incoming.data).text, wrappedCaption, 'the original turn remains intact')
  const saved = await memory.privateRemember({ exec: { agent: { session: captionSession } }, title: 'Caption cleanup', content: 'An image with a useful description.',
    attachments: [{ sha256: sha }], layer: 'long_term' })
  assert.equal(saved.entry.attachments[0].caption, '[摸摸]')
  const poolFile = path.join(home, 'index', `${captionBinding.libraryId}.media.json`)
  const pool = JSON.parse(fs.readFileSync(poolFile, 'utf8'))
  pool.blobs[sha].caption = wrappedCaption.slice(0, 160)
  fs.writeFileSync(poolFile, JSON.stringify(pool))
  state.updatePrivateIndex(captionBinding.libraryId, index => { index.entries[saved.id].attachments[0].caption = wrappedCaption.slice(0, 160) })
  const legacyEntry = state.loadPrivateIndex(captionBinding.libraryId).entries[saved.id]
  const before = fs.readFileSync(poolFile, 'utf8')
  assert.equal(media.attachmentPreview(captionBinding.libraryId, legacyEntry)[0].caption, '[摸摸]')
  assert.equal(media.attachmentRefs(captionBinding.libraryId, [{ sha256: sha }])[0].caption, '[摸摸]')
  assert.equal(media.getAttachment({ libraryId: captionBinding.libraryId, sha256: sha, sessionId: 'caption-cleanup' }).caption, '[摸摸]')
  assert.equal(media.resolveMemoryAttachments({ exec: { agent: { session: captionSession } }, libraryId: captionBinding.libraryId, id: saved.id }).attachments[0].caption, '[摸摸]')
  assert.equal(fs.readFileSync(poolFile, 'utf8'), before, 'legacy metadata is projected without a migration write')
  assert.deepEqual(fs.readFileSync(path.join(home, 'attachments', captionBinding.libraryId, `${sha}.png`)), bytes)
  const [onlyImage] = await media.captureMediaEvent(ctx, captionSession, event(1, '[私聊:10001]12:00 Example(10001) #8：[图片]\n（图见附件）'))
  assert.equal(onlyImage.caption, 'birthday.png')
  assert.equal(onlyImage.captionBy, 'exif')
  assert.equal(onlyImage.contextText, '')
})

test('three image events store one verified blob and hint at a habit, not an automatic memory', async () => {
  for (let i = 0; i < 3; i++) await media.captureMediaEvent(ctx, session, event(i, '这是上次生日留下的照片。'))
  const pool = JSON.parse(fs.readFileSync(path.join(home, 'index', `${libraryId}.media.json`)))
  assert.equal(pool.totals.count, 1)
  assert.equal(pool.blobs[sha].useCount, 3)
  assert.equal(fs.readdirSync(path.join(home, 'attachments', libraryId)).length, 1)
  assert.equal(state.getSessionBinding('images').stickerHint.sha256, sha)
  assert.equal(Object.keys(state.loadPrivateIndex(libraryId).entries).length, 0)
  await media.captureMediaEvent(ctx, session, event(2))
  assert.equal(media.attachmentRefs(libraryId, [{ sha256: sha }])[0].useCount, 3, 'event replay is idempotent')
})

test('image-only turns retrieve a saved image and expose the image count in status', async () => {
  const saved = await memory.privateRemember({ exec, title: '生日照片', content: '上次生日的一张照片。', attachments: [{ sha256: sha }], layer: 'long_term' })
  const message = { id: 'image-only-native-user', role: 'user', ...event(4).data }
  const decision = await inject.injectForStep({ agent: exec.agent, decision: { kind: 'enter', messages: [message] }, turn: 2, step: 1 })
  assert.ok(decision.messages.length > 1)
  const injectedText = decision.messages
    .filter(message => message?.source?.kind === 'plugin:dsh-memu-memory')
    .map(message => String(message?.content?.[0]?.text || '')).join('\n')
  assert.ok(injectedText.includes(saved.id))
  assert.equal(state.getSessionBinding('images').recentQueries.at(-1).imageCount, 1)
  const tools = []
  registerTools({ tools: { register: tool => { tools.push(tool); return () => {} } } })
  assert.match(await tools.find(tool => tool.name === 'memu_status').execute({}, exec), /image_turn: 1/)
})

test('ordinary images are short-lived drafts, important ones retain separate accuracy and habits aggregate', async () => {
  const draft = await memory.privateRemember({ exec, title: '普通图', content: '今天收到的图。', attachments: [{ sha256: sha }] })
  assert.equal(draft.entry.layer, 'short_term')
  assert.ok(Math.abs(Date.parse(draft.entry.expiresAt) - Date.now() - 72 * 3_600_000) < 5000)
  const important = await memory.privateRemember({ exec, title: '重要瞬间', content: '这是生日纪念。', attachments: [{ sha256: sha }], layer: 'long_term', salientDate: '10-28', arousal: .95, confidence: .9 })
  assert.ok(important.entry.accuracy < important.entry.confidence)
  const habit = await memory.privateRemember({ exec, title: '表达习惯', content: '他无语时习惯发这张图。', attachments: [{ sha256: sha }], track: 'habit' })
  assert.equal(habit.entry.track, 'habit')
  assert.equal(habit.entry.layer, 'long_term')
  const aggregate = await memory.privateRemember({ exec, title: '表达习惯', content: '他无语时经常发这张图，不必逐次复述。', attachments: [{ sha256: sha }], track: 'habit' })
  assert.equal(aggregate.id, habit.id, 'an agent write aggregates the same image habit instead of appending another')
})

test('thumbnail authorization rejects secrets, session mismatches and disabled scopes; captions respect never_say', async () => {
  const privateSession = state.ensureSession('private-image', { cwd: path.join(home, 'private') })
  await media.captureMediaEvent(ctx, { header: { id: 'private-image' } }, event(0, 'hidden caption'))
  const secret = await memory.privateRemember({ exec: { agent: { session: { header: { id: 'private-image' } } } }, content: 'secret body', title: 'secret', visibility: 'secret', attachments: [{ sha256: sha }], layer: 'long_term' })
  assert.throws(() => media.getAttachment({ libraryId: privateSession.libraryId, sha256: sha, sessionId: 'private-image' }), error => error.status === 403)
  await memory.privateUpdate({ libraryId: privateSession.libraryId, id: secret.id, visibility: 'shared', disclosure: 'never_say' })
  assert.equal(media.getAttachment({ libraryId: privateSession.libraryId, sha256: sha, sessionId: 'private-image' }).caption, null)
  assert.throws(() => media.getAttachment({ libraryId, sha256: sha, sessionId: 'unknown' }), error => error.status === 403)
  state.setSessionBinding('private-image', { useLibrary: false })
  assert.throws(() => media.getAttachment({ libraryId: privateSession.libraryId, sha256: sha, sessionId: 'private-image' }), error => error.status === 403)
  const thumb = await media.attachmentThumbnail({ libraryId, sha256: sha, sessionId: 'images' })
  const metadata = await sharp(thumb.data).metadata()
  assert.equal(metadata.width, 512)
  assert.equal(metadata.height, 384)
})

test('the size guard never reads an oversized image and still allows a missing-image memory', async () => {
  const refTooLarge = { ...ref, attachmentId: 'f'.repeat(64), bytes: 9 * 1024 * 1024 }
  let reads = 0
  const out = await media.captureMediaEvent({ get: () => ({ readImage: async () => { reads++; throw new Error('must not read') } }) }, session,
    { ...event(10), data: { source: { kind: 'user' }, content: [{ type: 'image', attachment: refTooLarge }] } })
  assert.equal(reads, 0)
  assert.equal(out[0].missing, true)
  const saved = await memory.privateRemember({ exec, content: '图太大但记得收到过。', title: '大图', attachments: [{ sha256: refTooLarge.attachmentId }] })
  assert.equal(saved.entry.attachments[0].missing, true)
})

test('preview URLs are only generated for images the thumbnail visibility gate can serve', async () => {
  const scoped = state.ensureSession('preview-lifecycle', { cwd: path.join(home, 'preview-lifecycle') })
  const scopedSession = { header: { id: 'preview-lifecycle' } }
  await media.captureMediaEvent(ctx, scopedSession, event(0, 'image evidence'))
  const saved = await memory.privateRemember({ exec: { agent: { session: scopedSession } },
    title: 'preview lifecycle', content: 'The image belongs to this memory.', attachments: [{ sha256: sha }], layer: 'long_term' })
  const patches = [
    { status: 'archived' }, { status: 'pending_review' }, { status: 'suppressed' },
    { status: 'superseded' }, { status: 'expired' }, { expiresAt: '2000-01-01T00:00:00Z' },
    { visibility: 'secret' }, { disclosure: 'never_say' },
  ]
  for (const patch of patches) {
    state.updatePrivateIndex(scoped.libraryId, index => {
      index.entries[saved.id] = { ...saved.entry, ...patch }
    })
    const entry = state.loadPrivateIndex(scoped.libraryId).entries[saved.id]
    const preview = media.attachmentPreview(scoped.libraryId, entry)[0]
    assert.equal(preview.hidden, true, JSON.stringify(patch))
    assert.equal(preview.url, undefined, 'a hidden attachment must not issue a doomed HTTP request')
    if (patch.disclosure !== 'never_say') {
      assert.throws(() => media.getAttachment({ libraryId: scoped.libraryId, sha256: sha, sessionId: scopedSession.header.id }), error => error.status === 403)
    }
  }
  state.updatePrivateIndex(scoped.libraryId, index => { index.entries[saved.id] = saved.entry })
  const preview = media.attachmentPreview(scoped.libraryId, saved.entry)[0]
  assert.ok(preview.url.includes('sessionId=preview-lifecycle'))
  const thumbnail = await media.attachmentThumbnail({ libraryId: scoped.libraryId, sha256: sha, sessionId: scopedSession.header.id })
  assert.equal((await sharp(thumbnail.data).metadata()).format, 'webp')
})

test('an attachment archive round-trips bytes and missing files do not break memory recall', async () => {
  const exported = await rpc.dispatch({}, 'exportLibrary', { libraryId, includeAttachments: true })
  const other = state.createLibrary({ name: 'imported', cwd: path.join(home, 'imported') })
  const result = await rpc.dispatch({}, 'importMemories', { libraryId: other.id, archiveBase64: exported.base64 })
  assert.ok(result.imported > 0)
  assert.ok(fs.existsSync(path.join(home, 'attachments', other.id, `${sha}.png`)))
  fs.unlinkSync(path.join(home, 'attachments', libraryId, `${sha}.png`))
  assert.equal(media.getAttachment({ libraryId, sha256: sha, sessionId: 'images' }).missing, true)
  assert.ok((await memory.privateRecall({ exec, query: '生日', relevanceThreshold: 0 })).files.length)
})

test('GC keeps referenced images and deletes only unused month-old bytes', () => {
  const file = path.join(home, 'index', `${libraryId}.media.json`)
  const pool = JSON.parse(fs.readFileSync(file))
  const orphan = 'e'.repeat(64)
  fs.writeFileSync(path.join(home, 'attachments', libraryId, `${orphan}.png`), bytes)
  pool.blobs[orphan] = { ...pool.blobs[sha], refs: [], lastUsedAt: '2026-01-01T00:00:00Z', sha256: orphan }
  fs.writeFileSync(file, JSON.stringify(pool))
  media.reconcileMedia(libraryId, state.loadPrivateIndex(libraryId), { now: Date.parse('2026-10-28T00:00:00Z') })
  assert.ok(!fs.existsSync(path.join(home, 'attachments', libraryId, `${orphan}.png`)))
  assert.ok(Object.keys(state.loadPrivateIndex(libraryId).entries).length > 0)
})

test('streaming archives round-trip without base64 and reject zip-slip paths', async () => {
  const { zipSync } = await import('fflate')
  const source = state.createLibrary({ name: 'stream-source', cwd: path.join(home, 'stream-source') })
  state.ensureSession('stream-session', { cwd: path.join(home, 'stream-source') })
  await media.captureMediaEvent(ctx, { header: { id: 'stream-session' } }, event(0, 'verified source image'))
  await memory.privateRemember({ exec: { agent: { session: { header: { id: 'stream-session' } } } }, title: 'stream', content: 'streamed image evidence', attachments: [{ sha256: sha }], layer: 'long_term' })
  const payload = await rpc.dispatch({}, 'exportLibrary', { libraryId: source.id })
  const chunks = []
  const output = new Writable({ write(chunk, _encoding, done) { chunks.push(Buffer.from(chunk)); done() } })
  output.writeHead = () => {}
  await media.streamMediaExport(source.id, payload, output)
  const dest = state.createLibrary({ name: 'stream-dest', cwd: path.join(home, 'stream-dest') })
  const archive = await media.importMediaStream(dest.id, Readable.from([Buffer.concat(chunks)]))
  assert.equal(archive.memories.length, 1)
  assert.ok(fs.existsSync(path.join(home, 'attachments', dest.id, `${sha}.png`)))
  const malicious = zipSync({ '../outside.json': Buffer.from('{}') })
  await assert.rejects(media.importMediaStream(dest.id, Readable.from([malicious])), /unsupported/)
})
