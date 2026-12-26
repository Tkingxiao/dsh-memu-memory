import { getSessionBinding, loadPrivateIndex } from '../../../state.js'
import { decayStrength, isMemoryEligible, privateList, visibleToSession } from '../../../memory.js'
import { graphDomain } from '../../../graph.js'
import { attachmentPreview } from '../../../media.js'

// List one library's memories. Retrieval needs the MemU backend, but the sidecar
// index holds the same rows, so an unavailable or broken engine degrades to the
// index instead of failing the browser.
async function privateListView(scope, { limit = null, offset = 0, snapshotRevision = null, status = null, domain = null, query = '', previewChars = 4000 } = {}) {
  const viewerSessionId = scope.exec ? scope.exec?.agent?.session?.header?.id : undefined
  const libraryId = scope.libraryId ?? getSessionBinding(viewerSessionId)?.libraryId
  // 4000 的上限原本是"预览"口径，但浏览库的卡片是可编辑的 textarea：正文一旦
  // 被截断，用户改一个字保存就会把尾部丢掉。列表默认仍是 4000（侧栏轻量预览），
  // 浏览库显式要大值时按真实长度给。
  const contentLimit = Math.max(40, Math.min(200_000, Number(previewChars) || 4000))
  const itemLimit = Number.isInteger(limit) && limit > 0 ? Math.min(500, limit) : null
  const shape = (fileLibraryId, id, e, content, libraryName = null) => ({
    id,
    libraryId: fileLibraryId,
    ...(libraryName ? { libraryName } : {}),
    title: e?.title || '',
    domain: graphDomain(e?.domain) || 'general',
    layer: e?.layer || 'long_term',
    status: e?.status || 'active',
    marginalized: e?.marginalized === true,
    openLoop: e?.openLoop === true,
    // Tone and provenance, not content. The browser needs them to explain why a
    // memory reads the way it does once it is injected.
    disclosure: e?.disclosure || 'can_tell',
    owner: e?.owner || 'me',
    visibility: e?.visibility || 'shared',
    // Where the memory came from: user_said / inferred / imagined / told. The
    // browser shows it as a tag so a mislabelled quote stops being invisible.
    source: e?.source || 'inferred',
    expiresAt: e?.expiresAt || null,
    tags: Array.isArray(e?.tags) ? e.tags : [],
    confidence: e?.confidence ?? null,
    // Vividness vs accuracy (appendix B-13): shown side by side so a confidently
    // remembered but probably-off entry is visible as such.
    accuracy: e?.accuracy ?? null,
    strength: e?.strength ?? null,
    // 0..1 of the live recall strength, so the UI can draw a decay bar without
    // re-implementing the half-life math.
    decay: Math.min(1, Math.max(0, decayStrength(e) / 1.5)),
    moodValence: e?.moodValence ?? null,
    arousal: e?.arousal ?? null,
    // 构成与掌控感分开投影：同一个 valence 说得出"多难过"，说不出"是怒还是怕"。
    emotion: e?.emotion ?? null,
    dominance: e?.dominance ?? null,
    // 来源是审计字段，只读：面板显示"这个情绪是谁给的"，不给改。
    emotionSource: e?.emotionSource ?? null,
    peak: e?.peak === true,
    salientDate: e?.salientDate || null,
    attachments: attachmentPreview(fileLibraryId, e || {}, viewerSessionId),
    context: e?.context || {},
    accessCount: e?.accessCount ?? 0,
    lastAccessAt: e?.lastAccessAt || null,
    createdAt: e?.createdAt || null,
    updatedAt: e?.updatedAt || e?.createdAt || null,
    content: String(content ?? e?.content ?? '').slice(0, contentLimit),
    // 正文被列表口径截断时标出来：浏览页的 textarea 一旦被编辑就会把截断版写回，
    // 客户端据此在聚焦时用 getMemory 补拉全文（§7.4「列表项预览就地截断」）。
    truncated: String(content ?? e?.content ?? '').length > contentLimit,
  })
  // 引擎与索引不保证顺序；列表、浏览库与侧栏统一按更新时间从新到旧排序。
  const newestFirst = (a, b) => String(b.updatedAt || b.createdAt || '')
    .localeCompare(String(a.updatedAt || a.createdAt || ''))
    || String(a.id).localeCompare(String(b.id))
  try {
    const result = await privateList({ ...scope, preferIndex: true, limit: itemLimit, offset, snapshotRevision, status, domain, query })
    const files = (result.files || []).map((f) => shape(f.libraryId || libraryId, f.name, f.entry, f.content, f.libraryName)).sort(newestFirst)
    return {
      libraryId: result.libraryId,
      ...(result.libraries ? { libraries: result.libraries } : {}),
      source: result.source || 'engine',
      total: result.total ?? files.length, offset: result.offset || 0, snapshotRevision: result.snapshotRevision,
      domains: result.domains, counts: result.counts,
      files,
    }
  } catch (error) {
    if (error?.code !== 'MEMU_ENGINE_NOT_READY') throw error
    const index = loadPrivateIndex(libraryId)
    return {
      libraryId,
      source: 'index',
      files: Object.entries(index.entries || {}).filter(([, entry]) => !scope.exec || (isMemoryEligible(entry) && visibleToSession(entry, scope.exec?.agent?.session?.header?.id))).map(([id, e]) => shape(libraryId, id, e)).sort(newestFirst),
    }
  }
}

export { privateListView }
