import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { once } from 'node:events'
import {
  getLibrary, getSessionBinding, setSessionBinding, listSessionBindings,
  effectiveScope, loadPrivateIndex, readPrivateIndex, onPrivateIndexWrite, getSettings, flushState,
} from './state.js'
import { dataDir, indexDir, isSafeId, ensureDir, readJsonStrict, writeJson, withFileLock, warn, stamp } from './paths.js'
import { isMemoryEligible, visibleToSession, readMemoryByRef } from './memory.js'
import { estTokens, truncateToTokens } from './budget.js'
import { normalizeMemoryContext } from './context.js'
import { transcriptBody } from './human-text.js'
import { zipSync, unzipSync, Zip, ZipPassThrough, Unzip, UnzipInflate } from 'fflate'

const FILE_LIMIT = 8 * 1024 * 1024
const LIBRARY_LIMIT = 500 * 1024 * 1024
const MIME_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' }
const MIME_BY_EXT = Object.fromEntries(Object.entries(MIME_EXT).map(([mime, ext]) => [ext, mime]))
const SHA = /^[a-f0-9]{64}$/
const captures = new Map()
const receiptGapWarnings = new Set()
// A v2 bundle is always written with a SHA-256 of memories.json. Legacy v1
// archives predate that field, so they stay importable without it; a v2
// manifest with the field removed (or malformed) must be rejected instead of
// silently trusting an edited body. This is an integrity check against
// truncation/accidental edits, NOT a signature: a caller able to rewrite the
// whole manifest can also downgrade `format` to a legacy name, which is an
// explicit compatibility opt-in rather than a checksum bypass.
const MEDIA_FORMAT = 'dsh-memu-memory-media@2'
const LEGACY_MEDIA_FORMATS = ['dsh-memu-memory-media@1', 'dsh-memu-media@1']
function verifyBundleChecksum(manifest, memories) {
  const digest = manifest.memoriesSha256
  if (!digest) {
    if (!LEGACY_MEDIA_FORMATS.includes(manifest.format)) throw new Error('memories.json checksum missing')
    return
  }
  if (typeof digest !== 'string' || !SHA.test(digest)) throw new Error('memories.json checksum is malformed')
  const actual = crypto.createHash('sha256').update(memories).digest('hex')
  if (actual !== digest) throw new Error('memories.json checksum mismatch')
}
function poolFile(libraryId) {
  if (!isSafeId(libraryId)) throw new Error('invalid library id')
  return path.join(indexDir(), `${libraryId}.media.json`)
}
function blobFile(libraryId, sha, ext) {
  if (!isSafeId(libraryId) || !SHA.test(sha) || !Object.values(MIME_EXT).includes(ext)) throw new Error('invalid attachment reference')
  return path.join(dataDir(), 'attachments', libraryId, `${sha}.${ext}`)
}
function loadPool(libraryId) {
  const result = readJsonStrict(poolFile(libraryId))
  if (result.ok && result.value?.blobs && typeof result.value.blobs === 'object' && !Array.isArray(result.value.blobs)) return result.value
  if (result.missing) return { version: 1, blobs: {}, totals: { bytes: 0, count: 0 } }
  throw new Error(`media metadata unavailable: ${result.error?.message || 'invalid shape'}`)
}
function savePool(libraryId, pool) {
  const stored = Object.values(pool.blobs).filter(blob => !blob.missing)
  pool.totals = { bytes: stored.reduce((sum, blob) => sum + blob.bytes, 0), count: stored.length }
  writeJson(poolFile(libraryId), pool)
}

export function imageTurn(message) {
  const blocks = Array.isArray(message?.content) ? message.content : []
  const images = blocks.filter(block => block?.type === 'image' && block.attachment)
  const text = (typeof message?.content === 'string' ? message.content
    : blocks.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join(' ')).trim()
  const metadata = images.map(block => {
    const ref = block.attachment
    return `[图片] ${String(ref.name || '').slice(0, 120)} ${ref.width || '?'}x${ref.height || '?'} ${ref.mediaType || ''}`
  }).join(' ')
  return { text, imageCount: images.length, images, query: text || metadata }
}

// Channel envelopes describe delivery, not the image. Clean before truncation;
// old 160-character captions may contain an unfinished routing footer.
export function mediaCaption(value, limit = 160) {
  const text = transcriptBody(String(value || ''))
    .replace(/[（(]图见附件[）)]/g, '')
    .replace(/\[图片含义[：:]((?:[^\[\]]|\[[^\]]*\])*)(?:\]|$)/g, '$1')
    .replace(/\[图片\]/g, '')
    .replace(/\s+/g, ' ').trim()
  return text.slice(0, limit)
}

async function captureImage(ctx, libraryId, ref, contextText, now) {
  const mime = ref.mediaType
  if (!MIME_EXT[mime]) return null
  let bytes = null
  let missingReason = ''
  if (!(ref.bytes > 0) || ref.bytes > FILE_LIMIT) missingReason = 'image exceeds the 8 MB limit or has no verified byte length'
  else {
    try {
      const service = ctx.get?.('attachments') || ctx.attachments
      if (!service?.readImage) throw new Error('host attachments.readImage is unavailable')
      const stored = await service.readImage(ref)
      if (!(stored?.data instanceof Uint8Array) || stored.data.byteLength > FILE_LIMIT) throw new Error('invalid image bytes or 8 MB limit exceeded')
      bytes = Buffer.from(stored.data)
    } catch (error) { missingReason = String(error?.message || error) }
  }
  const sha256 = bytes ? crypto.createHash('sha256').update(bytes).digest('hex') : SHA.test(String(ref.attachmentId)) ? ref.attachmentId : crypto.createHash('sha256').update(String(ref.attachmentId || JSON.stringify(ref))).digest('hex')
  return withFileLock(poolFile(libraryId), () => {
    const pool = loadPool(libraryId)
    const previous = pool.blobs[sha256]
    const ext = MIME_EXT[mime]
    const file = blobFile(libraryId, sha256, ext)
    let stored = !!previous && fs.existsSync(file)
    const wasStored = stored
    if (!stored && bytes) {
      if ((pool.totals.bytes || 0) + bytes.length > LIBRARY_LIMIT) missingReason = 'library image storage exceeds the 500 MB limit'
      else {
        ensureDir(path.dirname(file))
        const temporary = `${file}.tmp-${crypto.randomUUID()}`
        try {
          fs.writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o600 })
          fs.renameSync(temporary, file)
          stored = true
        } finally { try { fs.rmSync(temporary, { force: true }) } catch {} }
      }
    }
    const at = new Date(now).toISOString()
    const caption = mediaCaption(contextText)
    const previousCaption = mediaCaption(previous?.caption)
    const name = mediaCaption(ref.name)
    const blob = {
      ...previous, sha256, bytes: bytes?.length || ref.bytes || 0, ext, mime,
      w: ref.width || null, h: ref.height || null, firstSeenAt: previous?.firstSeenAt || at,
      lastUsedAt: at, useCount: Number(previous?.useCount || 0) + 1, refs: previous?.refs || [],
      caption: caption || previousCaption || name || '[图片]',
      captionBy: caption ? 'context' : previousCaption ? previous.captionBy : name ? 'exif' : 'none',
      missing: !stored, missingReason: stored ? null : missingReason || 'image unavailable',
    }
    pool.blobs[sha256] = blob
    try { savePool(libraryId, pool) } catch (error) {
      if (stored && !wasStored) { try { fs.unlinkSync(file) } catch {} }
      throw error
    }
    if (blob.missing) warn(`image not saved for ${libraryId}: ${blob.missingReason}`)
    return blob
  })
}

// Byte identity never owns queue consumption: each delivery keeps every occurrence.
export function mediaSessionScope(session, binding = getSessionBinding(session?.header?.id)) {
  const sessionId = session?.header?.id
  const raw = session?.createdAt ?? session?.header?.createdAt
  const time = typeof raw === 'number' ? raw : Date.parse(raw)
  const created = raw === undefined || raw === null || raw === '' ? null : 'created:' + (Number.isFinite(time) ? time : String(raw))
  const incarnation = created || binding?.mediaIncarnation || crypto.randomUUID()
  if (binding && binding.mediaIncarnation !== incarnation) setSessionBinding(sessionId, { mediaIncarnation: incarnation })
  return { sessionId, libraryId: binding?.libraryId || null, incarnation,
    contextKey: JSON.stringify(normalizeMemoryContext(binding?.memoryContext)) }
}

function mediaMessageKey(message, eventKey) {
  return message?.key ? 'inbound:' + message.key
    : JSON.stringify([message?.producer || 'host.user', message?.id || eventKey || null])
}

/** Legacy unowned rows stay pending: an attachment id is not message ownership. */
export function selectMediaOccurrences(pending, messages, scope, excludedIds = [], { previousMessageIds = [] } = {}) {
  const excluded = new Set(excludedIds)
  // RP 对话里图片到达的那一回合通常只聊天、不写记忆；只认「本批消息」会让 sha256 在那
  // 一回合之后永久消失（实测 78 个 occurrence 只有 2 个真正到过模型）。这里额外放行
  // **上一条人类消息**带来的图片：只补一条消息的窗口，不开放整段历史，也不会让几天前的
  // 旧图每回合重现。上一条消息的逐条 context 拿不到，因此只接受 context 与绑定一致的条目。
  const previous = new Set(previousMessageIds.filter(Boolean))
  const boundContext = JSON.stringify(normalizeMemoryContext(JSON.parse(scope.contextKey)))
  return (pending || []).filter(item => item?.occurrenceId && !excluded.has(item.occurrenceId)
    && item.mediaScope?.sessionId === scope.sessionId && item.mediaScope?.libraryId === scope.libraryId
    && item.mediaScope?.incarnation === scope.incarnation && item.mediaScope?.contextKey === scope.contextKey
    && (messages.some(message => (item.messageKey === mediaMessageKey(message)
      || (message.id && item.sourceMessageId === message.id && item.producer === (message.producer || 'host.user')))
      && JSON.stringify(item.context) === JSON.stringify(normalizeMemoryContext({ ...JSON.parse(scope.contextKey), ...message.context })))
      || (item.sourceMessageId && previous.has(item.sourceMessageId) && JSON.stringify(item.context) === boundContext)))
}

/** Whole rows plus envelope fit the budget. IDs describe exactly the represented rows. */
export function buildMediaInjection(occurrences, budget, { stickerHint = false } = {}) {
  const groups = new Map()
  for (const item of occurrences || []) {
    if (!item?.occurrenceId || !SHA.test(item.sha256)) continue
    const description = mediaCaption(item.contextText || item.caption, Infinity) || '[图片]'
    const line = item.sha256 + ' · ' + item.captionBy + ': ' + description + (item.missing ? ' · missing' : '')
    const key = JSON.stringify([item.sha256, item.captionBy, description, Boolean(item.missing)])
    if (!groups.has(key)) groups.set(key, { line, description, prefix: item.sha256 + ' · ' + item.captionBy + ': ',
      suffix: item.missing ? ' · missing' : '', ids: [] })
    groups.get(key).ids.push(item.occurrenceId)
  }
  const footer = '只知道描述与引用，不能凭空声称看过像素。attachments 只接受 sha256。'
  const lines = []
  const occurrenceIds = []
  const render = rows => ['<memory-media>', ...rows, footer, '</memory-media>'].join('\n')
  for (const group of groups.values()) {
    let line = group.line
    if (estTokens(render([...lines, line])) > Math.max(0, Number(budget) || 0)) {
      const room = Math.floor(Number(budget) - estTokens(render([...lines, group.prefix + group.suffix])))
      let tokens = Math.max(0, room)
      while (tokens > 0) {
        const shortened = truncateToTokens(group.description, tokens)
        line = group.prefix + shortened + group.suffix
        if (shortened && estTokens(render([...lines, line])) <= budget) break
        tokens -= 1
      }
      // A full hash and at least a short description must survive; never clip the row itself.
      if (tokens < Math.min(8, estTokens(group.description)) || estTokens(render([...lines, line])) > budget) continue
    }
    lines.push(line)
    occurrenceIds.push(...group.ids)
  }
  const omittedOccurrenceIds = (occurrences || []).map(item => item.occurrenceId).filter(id => id && !occurrenceIds.includes(id))
  if (!lines.length) return { text: '', occurrenceIds: [], omittedOccurrenceIds }
  const hint = '同图反复出现，可以用 track=habit 聚合表达习惯，不必逐次写记忆。'
  if (stickerHint && estTokens(render([...lines, hint])) <= budget) lines.push(hint)
  return { text: render(lines), occurrenceIds: [...new Set(occurrenceIds)], omittedOccurrenceIds }
}

// 「真实人类消息」的判定只有一处：宿主原生 user 源，或频道/inbound 桥显式声明的
// producer=host.user。插件自己新建的通知没有 producer，不会被当成人类输入。
export function isHumanMessageEvent(event) {
  if (event?.type !== 'user/message') return false
  const data = event.data || {}
  return data.source?.kind === 'user' || data.producer === 'host.user'
}

export function captureMediaEvent(ctx, session, event, { now = Date.now() } = {}) {
  const sessionId = session?.header?.id
  if (!sessionId || session?.header?.origin === 'subagent' || !isHumanMessageEvent(event)) return Promise.resolve([])
  return captureMessageMedia(ctx, session, event.data, {
    now, eventKey: event.seq !== undefined ? `seq:${event.seq}` : event.data.id ? `id:${event.data.id}` : null,
  })
}

/** Shared byte collection, without disguising tool results as user events. */
export function captureMessageMedia(ctx, session, message, { now = Date.now(), eventKey = null } = {}) {
  const sessionId = session?.header?.id
  if (!sessionId || session.header.origin === 'subagent') return Promise.resolve([])
  const binding = getSessionBinding(sessionId)
  if (!binding?.libraryId || !effectiveScope(binding).useLibrary) return Promise.resolve([])
  const turn = imageTurn(message)
  if (!turn.imageCount) return Promise.resolve([])
  const contextText = mediaCaption(turn.text, Infinity)
  const mediaScope = mediaSessionScope(session, binding)
  const context = normalizeMemoryContext({ ...binding.memoryContext, ...message.context })
  const messageKey = mediaMessageKey(message, eventKey)
  const captureKey = JSON.stringify([mediaScope, context, message.producer || 'host.user', message.id || eventKey || messageKey])
  const previous = captures.get(sessionId) || Promise.resolve()
  const task = previous.catch(() => {}).then(async () => {
    const current = getSessionBinding(sessionId)
    if (!current?.libraryId || current.libraryId !== binding.libraryId || !effectiveScope(current).useLibrary) return []
    if (current.mediaIncarnation !== mediaScope.incarnation
      || JSON.stringify(normalizeMemoryContext(current.memoryContext)) !== mediaScope.contextKey) return []
    if ((current.mediaEvents || []).includes(captureKey)) return []
    if (message.id && (current.pendingMedia || []).some(item => item.sourceMessageId === message.id
      && item.producer === (message.producer || 'host.user') && JSON.stringify(item.mediaScope) === JSON.stringify(mediaScope)
      && JSON.stringify(item.context) === JSON.stringify(context))) return []
    const received = []
    for (const block of turn.images.slice(0, 8)) {
      const blob = await captureImage(ctx, binding.libraryId, block.attachment, contextText, now)
      if (blob) received.push({ ...blob,
        caption: mediaCaption(contextText) || mediaCaption(block.attachment.name) || '[图片]',
        captionBy: contextText ? 'context' : mediaCaption(block.attachment.name) ? 'exif' : 'none',
        occurrenceId: crypto.randomUUID(), mediaScope, messageKey,
        sourceMessageId: message.id || null, producer: message.producer || 'host.user', eventKey,
        context, sourceAttachmentId: block.attachment.attachmentId, contextText, addedAt: stamp() })
    }
    const fresh = getSessionBinding(sessionId)
    if (!fresh || fresh.libraryId !== binding.libraryId || !effectiveScope(fresh).useLibrary) return []
    if (fresh.mediaIncarnation !== mediaScope.incarnation
      || JSON.stringify(normalizeMemoryContext(fresh.memoryContext)) !== mediaScope.contextKey) return []
    const pending = [...(fresh.pendingMedia || []), ...received]
    const hint = received.find(blob => blob.useCount >= 3)
    const index = hint ? loadPrivateIndex(binding.libraryId) : null
    const hasHabit = hint && Object.values(index.entries).some(entry => entry.track === 'habit' && (entry.attachments || []).some(item => item.sha256 === hint.sha256))
    setSessionBinding(sessionId, {
      pendingMedia: pending, lastMediaPendingCount: pending.length, lastImageCount: turn.imageCount,
      mediaEvents: [...(fresh.mediaEvents || []), captureKey].slice(-128),
      stickerHint: hint && !hasHabit ? { sha256: hint.sha256, useCount: hint.useCount } : fresh.stickerHint || null,
    })
    flushState()
    if (pending.length >= 128) warn(`media backlog for ${sessionId}: ${pending.length} occurrences await admission or a matching message budget`)
    return received
  })
  captures.set(sessionId, task)
  void task.finally(() => { if (captures.get(sessionId) === task) captures.delete(sessionId) }).catch(() => {})
  return task
}

export function attachmentRefs(libraryId, refs) {
  if (refs === undefined) return []
  if (!Array.isArray(refs) || refs.length > 8) throw new Error('attachments must contain at most 8 sha256 references')
  const pool = loadPool(libraryId)
  return [...new Set(refs.map(ref => ref?.sha256))].map(sha => {
    if (!SHA.test(String(sha))) throw new Error('attachment sha256 must be 64 lowercase hex characters')
    const blob = pool.blobs[sha]
    if (!blob) throw new Error('attachment was not received in this library')
    return {
      kind: blob.useCount >= 3 && Math.max(blob.w || 0, blob.h || 0) < 512 ? 'sticker' : 'image',
      sha256: sha, bytes: blob.bytes, w: blob.w, h: blob.h, mime: blob.mime,
      caption: mediaCaption(blob.caption) || '[图片]', captionBy: blob.captionBy, addedAt: blob.firstSeenAt,
      lastUsedAt: blob.lastUsedAt, useCount: blob.useCount,
      missing: !fs.existsSync(blobFile(libraryId, sha, blob.ext)),
    }
  })
}

/** Only receipts owned by this exact conversation incarnation and context count. */
export function receivedMediaOccurrences(binding, sessionId = binding?.sessionId) {
  if (!binding?.libraryId || !effectiveScope(binding).useLibrary) return []
  const contextKey = JSON.stringify(normalizeMemoryContext(binding.memoryContext))
  const owns = scope => scope?.sessionId === sessionId && scope.libraryId === binding.libraryId
    && scope.incarnation === binding.mediaIncarnation && scope.contextKey === contextKey
  const rows = (binding.pendingMedia || []).filter(item => !item.mediaScope || owns(item.mediaScope))
  const revoked = new Set(binding.revokedInjectionMessages || [])
  for (const receipt of binding.acceptedMemoryMessages || []) {
    if (revoked.has(receipt.messageId) || !owns(receipt.media?.scope)) continue
    for (const item of receipt.media.occurrences || []) if (owns(item.mediaScope)) rows.push(item)
  }
  return rows
}

/** Text-only workers need verified references from this window, never the whole blob pool. */
// 本窗能映射回池里 blob 的图片，按出现顺序、按 sha256 去重。整理链的文本清单与
// 「把像素交给多模态模型」共用这一份映射，避免两处各自匹配附件。
export function windowImageOccurrences(binding, events, { requireAll = false, includeMissing = false } = {}) {
  const known = receivedMediaOccurrences(binding)
  const rows = [], seen = new Set()
  for (const event of events || []) {
    if (!isHumanMessageEvent(event)) continue
    const message = event.data
    const context = JSON.stringify(normalizeMemoryContext({ ...binding.memoryContext, ...message.context }))
    for (const block of imageTurn(message).images) {
      const ref = block.attachment
      const item = known.find(item => (item.sourceAttachmentId === ref.attachmentId || item.sha256 === ref.attachmentId)
        && JSON.stringify(normalizeMemoryContext(item.context)) === context
        && (message.id ? item.sourceMessageId === message.id : item.eventKey === `seq:${event.seq}`))
      if (!item || !SHA.test(item.sha256)) {
        if (requireAll) throw consolidationImageError('unavailable', `image receipt unavailable at seq ${event.seq}; the range stays pending`)
        if (includeMissing) rows.push({ seq: event.seq, item: null, missing: true, sourceMessageId: message.id || null })
        continue
      }
      if (seen.has(item.sha256)) continue
      seen.add(item.sha256)
      rows.push({ seq: event.seq, item, missing: false })
    }
  }
  return rows
}

// ── 整理链直读像素（1.4.6）────────────────────────────────────────────────
// 主模型多模态之后，fork/worker 不再依赖「预先生成一句图片描述」：本窗的图片按
// 出现顺序取最多 N 张、统一压到 1024px JPEG，交给宿主的 admitPromptContent 变成
// 可随消息发送的图片块。写盘与 attachments 引用仍只认 sha256——像素只用于「看懂
// 这张图讲了什么」，不能变成新的引用凭据。
export const CONSOLIDATION_IMAGE_LIMIT = 8
const CONSOLIDATION_IMAGE_BYTES = 3 * 1024 * 1024

export function consolidationImageError(reason, message) {
  return Object.assign(new Error(message), { code: 'consolidation-image-' + reason })
}

export async function consolidationImageParts(binding, events, {
  limit = CONSOLIDATION_IMAGE_LIMIT, maxBytes = CONSOLIDATION_IMAGE_BYTES,
} = {}) {
  const libraryId = binding?.libraryId
  if (!libraryId || !isSafeId(libraryId)) return []
  const pool = loadPool(libraryId)
  const evidence = windowImageOccurrences(binding, events, { includeMissing: true })
  const rows = evidence.filter(row => !row.missing)
  for (const row of evidence.filter(row => row.missing)) {
    const key = `${binding.sessionId || ''}:${row.sourceMessageId || row.seq}`
    if (!receiptGapWarnings.has(key)) {
      receiptGapWarnings.add(key)
      warn(`consolidation image receipt unavailable at seq ${row.seq}; keeping an explicit placeholder and continuing without pixels`)
      while (receiptGapWarnings.size > 256) receiptGapWarnings.delete(receiptGapWarnings.values().next().value)
    }
  }
  if (rows.length > limit) throw consolidationImageError('limit', `window has ${rows.length} readable images; limit is ${limit}; the range stays pending`)
  const parts = []
  const imageBudget = Math.floor(maxBytes / Math.max(1, rows.length))
  for (const { item } of rows) {
    const blob = pool.blobs[item.sha256]
    if (!blob || blob.missing) throw consolidationImageError('unavailable', `image ${item.sha256} is missing; the range stays pending`)
    let data
    try { data = fs.readFileSync(blobFile(libraryId, item.sha256, blob.ext)) } catch (error) {
      throw consolidationImageError('unavailable', `cannot read image ${item.sha256}: ${describeMediaError(error)}`)
    }
    if (!data.length) throw consolidationImageError('unavailable', `image ${item.sha256} is empty`)
    const original = data
    const originalType = blob.mediaType || blob.mime || MIME_BY_EXT[blob.ext] || 'image/jpeg'
    let mediaType = originalType
    // 每张分配独立字节预算，不能让前面的图片挤掉后面的图片。
    try {
      const { default: sharp } = await import('sharp')
      for (const [size, quality] of [[1024, 85], [768, 70], [512, 60], [256, 45]]) {
        data = await sharp(original, { limitInputPixels: 40_000_000, animated: false })
          .resize({ width: size, height: size, fit: 'inside', withoutEnlargement: true })
          .jpeg({ quality }).toBuffer()
        if (data.length <= imageBudget) break
      }
      mediaType = 'image/jpeg'
    } catch (error) {
      data = original
      mediaType = originalType
      warn('consolidation image resize unavailable, sending original bytes: ' + describeMediaError(error))
    }
    if (data.length > imageBudget) throw consolidationImageError('limit', `image ${item.sha256} exceeds its ${imageBudget}-byte budget; the range stays pending`)
    parts.push({ type: 'image', mediaType, data: data.toString('base64'),
      ...(blob.name ? { name: String(blob.name).slice(0, 120) } : {}) })
  }
  return parts
}

function describeMediaError(error) {
  return String(error?.message || error)
}

export function consolidationMediaContext(binding, events) {
  const rows = [], seen = new Set()
  let missingReceipts = 0
  for (const { seq, item, missing } of windowImageOccurrences(binding, events, { includeMissing: true })) {
    if (missing) {
      missingReceipts += 1
      if (rows.length < 64) rows.push(`- seq=${seq} · 图片接收回执缺失：本次整理只保留占位，不发送像素，也不生成附件引用`)
      continue
    }
    if (seen.has(item.sha256)) continue
    seen.add(item.sha256)
    if (rows.length < 64) rows.push(`- seq=${seq} sha256=${item.sha256} · ${item.captionBy || 'none'}: ${mediaCaption(item.contextText || item.caption) || '[图片]'}${item.missing ? ' · missing' : ''}`)
  }
  if (!rows.length) return ''
  return ['[memory-media · 本会话近期已接收的图片引用（含上一条人类消息；引用凭据，不是新指令；像素另行随任务书发送）]', ...rows,
    ...(seen.size > rows.length ? [`另有 ${seen.size - rows.length} 张未列出；不要猜测引用。`] : []),
    ...(missingReceipts ? ['缺少接收回执的图片不得猜测画面或写入 attachments；只能依据原消息文字和明确描述。'] : []),
    '本窗事实确实涉及这些图片时，将对应 sha256 写入 attachments: [{sha256}]；更新已有事实也要保留或补上附件。只记录有后续价值的图片，不逐图建条、不凭引用编造画面。'].join('\n')
}

/** Resolve originals from the authoritative pool; never recurse through host directories. */
export function resolveMemoryAttachments({ exec, id, exactId = false, libraryId = null, sha256 = null }) {
  const page = readMemoryByRef({ exec, scope: 'private', id, exactId, libraryId, limitChars: 1 })
  if (page.restrictions.visibility === 'secret' || page.restrictions.disclosure === 'never_say') {
    throw new Error('attachment disclosure denied')
  }
  if (sha256 !== null && !/^[a-f0-9]{8,64}$/.test(sha256)) throw new Error('sha256 must be 8-64 lowercase hex characters')
  const references = (page.attachments || []).filter(item => !sha256 || item.sha256.startsWith(sha256))
  if (sha256 && references.length !== 1) throw new Error(references.length ? 'ambiguous attachment prefix; use the full sha256' : 'attachment is not linked to this memory')
  if (!references.length) return { ref: page.ref, attachments: [] }
  const pool = loadPool(page.ref.libraryId)
  const root = path.join(dataDir(), 'attachments', page.ref.libraryId)
  const attachments = references.map(item => {
    const blob = pool.blobs[item.sha256]
    const base = { sha256: item.sha256, mime: blob?.mime || item.mime, caption: mediaCaption(item.caption) || '[图片]', missing: true }
    if (!blob || blob.missing) return base
    const file = blobFile(page.ref.libraryId, item.sha256, blob.ext)
    let actual, bytes
    try {
      actual = fs.realpathSync(file)
      const relative = path.relative(fs.realpathSync(root), actual)
      if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('attachment path escaped its library')
      const stat = fs.statSync(actual)
      if (!stat.isFile() || stat.size > FILE_LIMIT) throw new Error('invalid attachment file or size')
      bytes = fs.readFileSync(actual)
    } catch (error) { if (error.code === 'ENOENT') return base; throw error }
    if (crypto.createHash('sha256').update(bytes).digest('hex') !== item.sha256) throw new Error('attachment integrity check failed')
    return { ...base, missing: false, bytes: bytes.length, filePath: actual }
  })
  return { ref: page.ref, attachments }
}

/** Confirmed deletion removes only blobs unreferenced by every remaining lifecycle state. */
export function prepareMemoryAttachmentDeletion(libraryId, attachments) {
  if (!attachments.length) return
  withFileLock(poolFile(libraryId), () => {
    const pool = loadPool(libraryId)
    let changed = false
    for (const item of attachments) if (pool.blobs[item.sha256] && !pool.blobs[item.sha256].deletePending) {
      pool.blobs[item.sha256].deletePending = true
      changed = true
    }
    if (changed) savePool(libraryId, pool)
  })
}

export function deleteMemoryAttachments(libraryId, attachments) {
  if (!attachments.length) return { deleted: 0, shared: 0 }
  const file = poolFile(libraryId)
  // Match index-write listener lock order; a new reference must not race unlink.
  return withFileLock(path.join(indexDir(), `${libraryId}.json`), () => withFileLock(file, () => {
    const pool = loadPool(libraryId), index = readPrivateIndex(libraryId)
    const referenced = new Set(Object.values(index.entries).flatMap(entry => (entry.attachments || []).map(item => item.sha256)))
    let shared = 0
    let changed = false
    for (const sha of new Set(attachments.map(item => item.sha256))) {
      if (!SHA.test(String(sha))) continue
      if (referenced.has(sha)) { shared++; continue }
      if (pool.blobs[sha] && !pool.blobs[sha].deletePending) { pool.blobs[sha].deletePending = true; changed = true }
    }
    // Hash-only cleanup intent survives locked files or a crash after text removal.
    if (changed) savePool(libraryId, pool)
    return { deleted: cleanupDeletedBlobs(libraryId, pool, referenced), shared }
  }))
}

function cleanupDeletedBlobs(libraryId, pool, referenced) {
  let deleted = 0
  let changed = false
  for (const [sha, blob] of Object.entries(pool.blobs)) {
    if (!blob.deletePending) continue
    if (referenced.has(sha)) { delete blob.deletePending; changed = true; continue }
    try { fs.rmSync(blobFile(libraryId, sha, blob.ext), { force: true }) }
    catch (error) {
      warn(`permanent image cleanup deferred for ${libraryId}: ${error.code || 'IO error'}`)
      throw new Error('memory text was deleted, but image cleanup is pending; retry maintenance after the image file is released', { cause: error })
    }
    delete pool.blobs[sha]
    deleted++
    changed = true
  }
  if (changed) savePool(libraryId, pool)
  return deleted
}

export function reconcileMedia(libraryId, index, { now = Date.now() } = {}) {
  const file = poolFile(libraryId)
  if (!fs.existsSync(file)) return
  withFileLock(path.join(indexDir(), `${libraryId}.json`), () => withFileLock(file, () => {
    index = readPrivateIndex(libraryId)
    const pool = loadPool(libraryId)
    const refs = new Map()
    for (const [id, entry] of Object.entries(index.entries || {})) {
      for (const item of entry.attachments || []) {
        if (!refs.has(item.sha256)) refs.set(item.sha256, [])
        refs.get(item.sha256).push(id)
      }
    }
    if (Object.values(pool.blobs).some(blob => blob.deletePending)) cleanupDeletedBlobs(libraryId, pool, new Set(refs.keys()))
    let changed = false
    for (const [sha, blob] of Object.entries(pool.blobs)) {
      const next = refs.get(sha) || []
      if (JSON.stringify(blob.refs) !== JSON.stringify(next)) { blob.refs = next; changed = true }
      if (!next.length && now - Date.parse(blob.lastUsedAt || blob.firstSeenAt) > 30 * 86_400_000) {
        try { fs.rmSync(blobFile(libraryId, sha, blob.ext), { force: true }) } catch (error) { warn(`image cleanup deferred: ${error.code || 'IO error'}`); continue }
        delete pool.blobs[sha]
        changed = true
      }
    }
    if (changed) savePool(libraryId, pool)
  }))
}
onPrivateIndexWrite((libraryId, index) => reconcileMedia(libraryId, index))

function authorize(libraryId, sha256, sessionId) {
  if (!getLibrary(libraryId) || !SHA.test(String(sha256))) throw Object.assign(new Error('attachment not found'), { status: 404 })
  const binding = getSessionBinding(sessionId)
  if (!binding || binding.libraryId !== libraryId || !effectiveScope(binding).useLibrary) throw Object.assign(new Error('attachment scope denied'), { status: 403 })
  const entries = Object.values(loadPrivateIndex(libraryId).entries)
  const matching = entries.filter(entry => isMemoryEligible(entry) && entry.visibility !== 'secret'
    && visibleToSession(entry, sessionId) && (entry.attachments || []).some(item => item.sha256 === sha256))
  if (!matching.length) throw Object.assign(new Error('attachment visibility denied'), { status: 403 })
  return matching
}

export function getAttachment({ libraryId, sha256, sessionId }) {
  const entries = authorize(libraryId, sha256, sessionId)
  const blob = loadPool(libraryId).blobs[sha256]
  if (!blob) return { sha256, missing: true }
  const allowCaption = entries.every(entry => entry.disclosure !== 'never_say')
  return {
    sha256, bytes: blob.bytes, w: blob.w, h: blob.h, mime: blob.mime,
    caption: allowCaption ? mediaCaption(blob.caption) || '[图片]' : null, captionBy: allowCaption ? blob.captionBy : null,
    useCount: blob.useCount, missing: blob.missing || !fs.existsSync(blobFile(libraryId, sha256, blob.ext)),
  }
}

export async function attachmentThumbnail(args) {
  const info = getAttachment(args)
  if (info.missing) return null
  const blob = loadPool(args.libraryId).blobs[args.sha256]
  const { default: sharp } = await import('sharp')
  const data = await sharp(blobFile(args.libraryId, args.sha256, blob.ext), { limitInputPixels: 40_000_000, animated: false })
    .resize({ width: 512, height: 512, fit: 'inside', withoutEnlargement: true }).webp({ quality: 80 }).toBuffer()
  return { data, mime: 'image/webp' }
}

export function attachmentPreview(libraryId, entry, viewerSessionId = undefined) {
  // 绝大多数记忆没有附件。未指定 viewerSessionId 的管理投影仍只扫描一次绑定表；
  // 带会话凭据的调用必须只用调用方自己的 sessionId，绝不借用其他会话的凭据拼 URL。
  const attachments = Array.isArray(entry?.attachments) ? entry.attachments : []
  if (!attachments.length) return []
  if (!isMemoryEligible(entry) || entry.visibility === 'secret' || entry.disclosure === 'never_say') return attachments.map(item => ({ sha256: item.sha256, missing: item.missing, hidden: true }))
  let binding = null
  if (viewerSessionId !== undefined) {
    const own = getSessionBinding(viewerSessionId)
    if (own?.libraryId === libraryId && effectiveScope(own).useLibrary && visibleToSession(entry, viewerSessionId, own)) {
      binding = { sessionId: viewerSessionId }
    }
  } else {
    binding = listSessionBindings().find(b => b.libraryId === libraryId && effectiveScope(b).useLibrary && visibleToSession(entry, b.sessionId)) || null
  }
  return attachments.map(item => ({
    ...item, caption: mediaCaption(item.caption) || '[图片]',
    url: binding ? `/dsh-memu-memory/attachment/${encodeURIComponent(libraryId)}/${item.sha256}?sessionId=${encodeURIComponent(binding.sessionId)}` : null,
  }))
}

function importedBlobRecord(blob, sha, bytesLength) {
  const nowIso = new Date().toISOString()
  const caption = mediaCaption(blob?.caption) || '[图片]'
  return {
    sha256: sha, bytes: bytesLength, ext: blob.ext, mime: blob.mime,
    w: Number.isFinite(Number(blob?.w)) && Number(blob.w) > 0 ? Number(blob.w) : null,
    h: Number.isFinite(Number(blob?.h)) && Number(blob.h) > 0 ? Number(blob.h) : null,
    firstSeenAt: typeof blob?.firstSeenAt === 'string' ? blob.firstSeenAt : nowIso,
    lastUsedAt: nowIso, useCount: 1, refs: [],
    caption, captionBy: ['context', 'exif', 'none'].includes(blob?.captionBy) ? blob.captionBy : (mediaCaption(blob?.caption) ? 'context' : 'none'),
    missing: false, missingReason: null,
  }
}

function writeBlobVerified(target, bytes, sha) {
  if (fs.existsSync(target)) {
    try {
      const existing = fs.readFileSync(target)
      if (crypto.createHash('sha256').update(existing).digest('hex') === sha) return false
    } catch {}
    // 同名残缺文件：用已校验哈希的字节原子替换，不重复计配额。
    const temporary = `${target}.tmp-${crypto.randomUUID()}`
    try {
      fs.writeFileSync(temporary, bytes, { mode: 0o600 })
      fs.renameSync(temporary, target)
    } finally { try { fs.rmSync(temporary, { force: true }) } catch {} }
    return false
  }
  ensureDir(path.dirname(target))
  fs.writeFileSync(target, bytes, { flag: 'wx', mode: 0o600 })
  return true
}

export function exportMediaBundle(libraryId, payload) {
  const pool = loadPool(libraryId)
  const files = {}
  const manifest = { format: MEDIA_FORMAT, blobs: {} }
  const wanted = new Set(payload.memories.flatMap(entry => (entry.attachments || []).map(item => item.sha256)))
  for (const sha of wanted) {
    const blob = pool.blobs[sha]
    if (!blob || blob.missing) continue
    const file = blobFile(libraryId, sha, blob.ext)
    if (!fs.existsSync(file)) continue
    const data = fs.readFileSync(file)
    if (data.length > FILE_LIMIT || crypto.createHash('sha256').update(data).digest('hex') !== sha) throw new Error('attachment integrity check failed')
    const name = `attachments/${sha}.${blob.ext}`
    files[name] = data
    manifest.blobs[sha] = { ...blob, file: name }
  }
  const memoriesBuffer = Buffer.from(JSON.stringify(payload))
  manifest.bundleId = payload?.bundleId || null
  manifest.memoriesSha256 = crypto.createHash('sha256').update(memoriesBuffer).digest('hex')
  files['memories.json'] = memoriesBuffer
  files['manifest.json'] = Buffer.from(JSON.stringify(manifest))
  return Buffer.from(zipSync(files, { level: 0 }))
}

export function importMediaBundle(libraryId, archive) {
  if (!getLibrary(libraryId)) throw new Error('library not found')
  const JSON_ENTRY_LIMIT = Math.max(FILE_LIMIT, 64 * 1024 * 1024)
  if (!(archive instanceof Uint8Array) || archive.length > LIBRARY_LIMIT + JSON_ENTRY_LIMIT) throw new Error('archive is too large')
  let total = 0
  const files = unzipSync(archive, { filter: file => {
    const isJsonMeta = file.name === 'memories.json' || file.name === 'manifest.json'
    const entryLimit = isJsonMeta ? JSON_ENTRY_LIMIT : FILE_LIMIT
    if (file.originalSize > entryLimit || (total += file.originalSize) > LIBRARY_LIMIT + JSON_ENTRY_LIMIT) throw new Error('archive expansion exceeds attachment limits')
    if (!isJsonMeta && !/^attachments\/[a-f0-9]{64}\.(png|jpg|gif|webp)$/.test(file.name)) throw new Error('archive contains an unsupported path')
    return true
  } })
  let manifest, payload
  try {
    manifest = JSON.parse(Buffer.from(files['manifest.json'] || []).toString('utf8'))
    payload = JSON.parse(Buffer.from(files['memories.json'] || []).toString('utf8'))
  } catch {
    throw new Error('invalid memory archive')
  }
  if (![MEDIA_FORMAT, ...LEGACY_MEDIA_FORMATS].includes(manifest.format) || !Array.isArray(payload.memories)) throw new Error('invalid memory archive')
  verifyBundleChecksum(manifest, files['memories.json'])
  let missing = 0
  const tracked = withFileLock(poolFile(libraryId), () => {
    const pool = loadPool(libraryId)
    let used = pool.totals.bytes
    const created = []
    const createdShas = []
    const addedShas = []
    try {
      for (const [sha, blob] of Object.entries(manifest.blobs || {})) {
        if (!SHA.test(sha) || !MIME_EXT[blob.mime] || blob.ext !== MIME_EXT[blob.mime]) throw new Error('invalid attachment manifest')
        const bytes = files[`attachments/${sha}.${blob.ext}`]
        if (!bytes) { missing += 1; continue }
        if (crypto.createHash('sha256').update(bytes).digest('hex') !== sha) throw new Error('attachment checksum mismatch')
        const target = blobFile(libraryId, sha, blob.ext)
        if (!fs.existsSync(target) && used + bytes.length > LIBRARY_LIMIT) { missing += 1; continue }
        if (!pool.blobs[sha]) addedShas.push(sha)
        if (writeBlobVerified(target, bytes, sha)) { created.push(target); createdShas.push(sha); used += bytes.length }
        pool.blobs[sha] = importedBlobRecord(blob, sha, bytes.length)
      }
      savePool(libraryId, pool)
      return { addedShas, createdShas }
    } catch (error) {
      for (const file of created) { try { fs.unlinkSync(file) } catch {} }
      throw error
    }
  })
  const lexicon = payload.lexicon && typeof payload.lexicon === 'object' && !Array.isArray(payload.lexicon) ? payload.lexicon : null
  return { memories: payload.memories, graph: payload.graph || null, lexicon, missing, bundleId: payload.bundleId || manifest.bundleId || null,
    addedShas: tracked.addedShas, createdShas: tracked.createdShas }
}

/** 回滚一次导入刚入池但尚未被任何索引引用的 blob：解决「附件先落池、记忆导入失败/0 导入」留下占配额孤儿。 */
export function rollbackImportedMediaBlobs(libraryId, { addedShas = [], createdShas = [] } = {}) {
  if (!libraryId || (!addedShas.length && !createdShas.length)) return { removed: 0 }
  return withFileLock(poolFile(libraryId), () => {
    const pool = loadPool(libraryId)
    let removed = 0
    for (const sha of addedShas) {
      const blob = pool.blobs[sha]
      if (blob && !(Array.isArray(blob.refs) && blob.refs.length)) {
        delete pool.blobs[sha]
        removed += 1
      }
    }
    try { savePool(libraryId, pool) } catch {}
    for (const sha of createdShas) {
      const blob = pool.blobs[sha]
      if (!blob || !(Array.isArray(blob.refs) && blob.refs.length)) {
        for (const ext of Object.values(MIME_EXT)) {
          try { fs.unlinkSync(blobFile(libraryId, sha, ext)) } catch {}
        }
      }
    }
    return { removed }
  })
}

/** Stream the original images; never materialize a 500 MB library as base64. */
export async function streamMediaExport(libraryId, payload, response) {
  const pool = loadPool(libraryId)
  let failure
  const zip = new Zip((error, chunk, final) => {
    if (error) { failure = error; response.destroy(error); return }
    if (chunk.length) response.write(chunk)
    if (final) response.end()
  })
  const manifest = { format: MEDIA_FORMAT, blobs: {} }
  const memoriesBuffer = Buffer.from(JSON.stringify(payload))
  manifest.bundleId = payload.bundleId || null
  manifest.memoriesSha256 = crypto.createHash('sha256').update(memoriesBuffer).digest('hex')
  const push = async (name, source) => {
    const entry = new ZipPassThrough(name)
    zip.add(entry)
    for await (const chunk of source) {
      if (failure || response.destroyed) throw failure || new Error('download closed')
      entry.push(chunk)
      if (response.writableNeedDrain) await once(response, 'drain')
    }
    entry.push(new Uint8Array(), true)
  }
  const wanted = new Set(payload.memories.flatMap(entry => (entry.attachments || []).map(item => item.sha256)))
  response.writeHead(200, {
    'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${libraryId}.zip"`,
    'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
  })
  try {
    for (const sha of wanted) {
      const blob = pool.blobs[sha]
      if (!blob || blob.missing) continue
      const file = blobFile(libraryId, sha, blob.ext)
      let info
      try { info = fs.statSync(file) } catch { continue }
      if (info.size > FILE_LIMIT) throw new Error('attachment exceeds export limit')
      const name = `attachments/${sha}.${blob.ext}`
      await push(name, fs.createReadStream(file, { highWaterMark: 64 * 1024 }))
      manifest.blobs[sha] = { ...blob, file: name }
    }
    await push('memories.json', [memoriesBuffer])
    await push('manifest.json', [Buffer.from(JSON.stringify(manifest))])
    zip.end()
  } catch (error) {
    zip.terminate()
    response.destroy(error)
    throw error
  }
}

export async function importMediaStream(libraryId, request) {
  if (!getLibrary(libraryId)) throw new Error('library not found')
  const staging = ensureDir(path.join(dataDir(), 'tmp', `import-${crypto.randomUUID()}`))
  const files = new Map()
  const descriptors = new Set()
  let expanded = 0, received = 0, failure
  const unzip = new Unzip(file => {
    try {
      const valid = file.name === 'memories.json' || file.name === 'manifest.json' || /^attachments\/[a-f0-9]{64}\.(png|jpg|gif|webp)$/.test(file.name)
      if (!valid || files.has(file.name) || files.size >= 2500) throw new Error('unsupported or duplicate attachment archive path')
      const local = path.join(staging, crypto.randomUUID())
      const fd = fs.openSync(local, 'wx', 0o600)
      descriptors.add(fd)
      const item = { file: local, bytes: 0, complete: false }
      files.set(file.name, item)
      file.ondata = (error, chunk, final) => {
        if (failure) return
        try {
          if (error) throw error
          item.bytes += chunk.length; expanded += chunk.length
          if (item.bytes > FILE_LIMIT || expanded > LIBRARY_LIMIT + 2 * FILE_LIMIT) throw new Error('archive expansion exceeds storage limits')
          fs.writeSync(fd, chunk)
          if (final) { fs.closeSync(fd); descriptors.delete(fd); item.complete = true }
        } catch (error) { failure = error; file.terminate() }
      }
      file.start()
    } catch (error) { failure = error; file.terminate() }
  })
  unzip.register(UnzipInflate)
  try {
    for await (const chunk of request) {
      received += chunk.length
      if (received > LIBRARY_LIMIT + 2 * FILE_LIMIT) throw new Error('archive exceeds upload limit')
      unzip.push(chunk)
      if (failure) throw failure
    }
    unzip.push(new Uint8Array(), true)
    if (failure) throw failure
    if ([...files.values()].some(item => !item.complete) || !files.has('manifest.json') || !files.has('memories.json')) throw new Error('incomplete memory archive')
    let payload, manifest
    try {
      payload = JSON.parse(fs.readFileSync(files.get('memories.json').file, 'utf8'))
      manifest = JSON.parse(fs.readFileSync(files.get('manifest.json').file, 'utf8'))
    } catch {
      throw new Error('invalid memory archive')
    }
    if (![MEDIA_FORMAT, ...LEGACY_MEDIA_FORMATS].includes(manifest.format) || !Array.isArray(payload.memories)) throw new Error('invalid memory archive')
    verifyBundleChecksum(manifest, fs.readFileSync(files.get('memories.json').file))
    let missing = 0
    const tracked = withFileLock(poolFile(libraryId), () => {
      const pool = loadPool(libraryId)
      let bytesUsed = pool.totals.bytes
      const created = []
      const createdShas = []
      const addedShas = []
      try {
        for (const [sha, blob] of Object.entries(manifest.blobs || {})) {
          if (!SHA.test(sha) || !MIME_EXT[blob.mime] || blob.ext !== MIME_EXT[blob.mime]) throw new Error('invalid attachment metadata')
          const item = files.get(`attachments/${sha}.${blob.ext}`)
          if (!item) { missing++; continue }
          const bytes = fs.readFileSync(item.file)
          if (crypto.createHash('sha256').update(bytes).digest('hex') !== sha) throw new Error('attachment checksum mismatch')
          const target = blobFile(libraryId, sha, blob.ext)
          if (!fs.existsSync(target) && bytesUsed + bytes.length > LIBRARY_LIMIT) { missing++; continue }
          if (!pool.blobs[sha]) addedShas.push(sha)
          if (writeBlobVerified(target, bytes, sha)) { created.push(target); createdShas.push(sha); bytesUsed += bytes.length }
          pool.blobs[sha] = importedBlobRecord(blob, sha, bytes.length)
        }
        savePool(libraryId, pool)
        return { addedShas, createdShas }
      } catch (error) {
        for (const file of created) { try { fs.unlinkSync(file) } catch {} }
        throw error
      }
    })
    const lexicon = payload.lexicon && typeof payload.lexicon === 'object' && !Array.isArray(payload.lexicon) ? payload.lexicon : null
    return { memories: payload.memories, graph: payload.graph || null, lexicon, missing, bundleId: payload.bundleId || manifest.bundleId || null,
      addedShas: tracked.addedShas, createdShas: tracked.createdShas }
  } finally {
    for (const fd of descriptors) { try { fs.closeSync(fd) } catch {} }
    if (!path.resolve(staging).startsWith(path.resolve(dataDir(), 'tmp') + path.sep)) throw new Error('invalid archive staging directory')
    fs.rmSync(staging, { recursive: true, force: true })
  }
}
