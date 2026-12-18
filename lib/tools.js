import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  privateRemember, privateRecall, privateList, privateUpdate, privateArchive, privateArchiveMany, privateFeedback,
  privateUnpin, globalRecall, globalList, bindingFor, peekBinding, sessionIdOf, domainOf, formatMemoryTime,
  isDatedSalientDate, readMemoryByRef, touchAccessMany, memorySourcesFor, privateDomainFilter, visibleToSession,
} from './memory.js'
import { engineStatus, ENGINE_VERSION } from './engine.js'
import { getMissingVectorLibraries } from './local-vector-service.js'
import { centeredSnippetWindow } from './snippet.js'
import { memoryRefKey, redactSecrets } from './paths.js'
import { resolveShortMemoryRef, shortMemoryRefs, memoryDisplay } from './short-refs.js'
import { timelineRecall, readEvidenceForTool } from './timeline.js'
import { scopeGenerationOf } from './consolidation-ledger.js'
import { linkEntries, linkNamedEntity, updateRelationship, suggestEntityMergeReviews, holdEntityMergeReview, mergeEntities, setEntityMergeRejection } from './graph.js'
import { autoLinkPrivateMemories } from './private-links.js'
import { readGlobalIndex, readPrivateIndex, getSettings, listLibraries, getLibrary, loadPrivateIndex, loadGlobalIndex, storageHealth, syncActivity } from './state.js'
import { lexiconSearch, lexiconSources } from './lexicon-scope.js'
import { maintenanceStatus } from './maintenance-ledger.js'
import { record } from './activity-log.js'
import { resolveMemoryAttachments } from './media.js'
import { bumpStats } from './stats.js'
import { compactToolDefinitions } from './tool-surface.js'

function text(value) {
  return String(value ?? '')
}

function truncate(value, max = 1600) {
  const s = text(value)
  return s.length > max ? `${s.slice(0, max)}…` : s
}

function errorText(error) {
  const message = error?.message || String(error)
  if (error?.code === 'MEMU_ENGINE_NOT_READY') {
    return [
      'MemU 引擎还没就绪（安装中或未安装）。',
      '请到 DSH 设置 → MemU 查看进度，或运行 `npx dsh-memu-memory-setup`。',
    ].join('\n')
  }
  if (error?.code === 'MEMU_COMMAND_FAILED') {
    return `MemU 命令失败：${message}`
  }
  const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(error.code) ? ` [${error.code}]` : ''
  return `dsh-memu-memory error${code}: ${redactSecrets(message)}`
}

function recallError(code, message) {
  throw Object.assign(new Error(message), { code })
}

// Resolve before passing through the ordinary tool checks. Never let a deleted
// alias fall through to prefix lookup, nor a foreign ID target a local namesake.
function resolveToolRef(exec, value, scope = 'private', write = false) {
  const ref = resolveShortMemoryRef(sessionIdOf(exec), value, scope)
  if (!ref) return null
  const binding = peekBinding(exec)
  if (scope === 'private' && (!binding?.libraryId || (write ? binding.libraryId !== ref.libraryId
    : !memorySourcesFor(binding, domainOf(binding)).some(source => source.libraryId === ref.libraryId)))) {
    recallError('MEMORY_LIBRARY_FORBIDDEN', 'that reference is outside the allowed libraries')
  }
  const index = scope === 'global' ? readGlobalIndex() : readPrivateIndex(ref.libraryId)
  const entry = index.entries[ref.id]
  if (!entry) recallError('MEMORY_NOT_FOUND', 'that reference is no longer available')
  if (write && (!privateDomainFilter({ binding, libraryId: ref.libraryId })(entry)
    || !visibleToSession(entry, sessionIdOf(exec), binding))) recallError('MEMORY_NOT_READABLE', 'memory is outside this conversation')
  return ref
}

function writeId(exec, id) {
  return resolveToolRef(exec, id, 'private', true)?.id ?? id
}

function writeTarget(exec, id) {
  const ref = resolveToolRef(exec, id, 'private', true)
  return ref ? { id: ref.id, exactId: true, expectedScopeGeneration: scopeGenerationOf(peekBinding(exec)) } : { id }
}

function resolveQuery(exec, args, scope) {
  const ref = resolveToolRef(exec, args.query, scope)
  if (!ref) return args
  if (Object.hasOwn(args, 'libraryId') && args.libraryId !== ref.libraryId) {
    recallError('MEMORY_LIBRARY_FORBIDDEN', 'libraryId does not match the memory reference')
  }
  return { ...args, query: ref.id, exactId: true, ...(scope === 'private' ? { libraryId: ref.libraryId } : {}) }
}

// Only the conversation surface uses short output. Saved worker transcripts
// and ports continue to exchange canonical IDs and existing page metadata.
function displayFiles(exec, files, scope, libraryId = null) {
  if (!exec || !files?.length) return files
  const refs = files.map(file => ({ scope, libraryId: file.libraryId || libraryId, id: file.name }))
  const related = files.map((file, i) => (file.related || []).map(row => ({
    scope, libraryId: row.libraryId ?? refs[i].libraryId, id: row.id,
  })))
  const names = shortMemoryRefs(sessionIdOf(exec), [...refs, ...related.flat()])
  return files.map((file, i) => {
    const name = names.get(memoryRefKey(refs[i]))
    return name ? { ...file, name, short: true, related: (file.related || []).map((row, j) => ({
      ...row, id: names.get(memoryRefKey(related[i][j])) ?? row.id,
    })) } : file
  })
}

// The host's value-schema DSL has no minimum/maximum or cross-field rules.
// Validate before any memory access; natural searches cannot target a library.
function parseRecallRequest(args, scope) {
  if (typeof args.query !== 'string' || !args.query.trim()) recallError('INVALID_RECALL_ARGUMENT', 'query is required')
  const exact = !/\s/.test(args.query) && /^g?mem[-_][a-z0-9_-]+(?:\.md)?$/i.test(args.query)
  const view = args.view === undefined ? 'auto' : args.view
  if (!['auto', 'snippet', 'full'].includes(view)) recallError('INVALID_RECALL_ARGUMENT', 'view must be auto, snippet or full')
  if (args.topK !== undefined && (!Number.isInteger(args.topK) || args.topK < 1 || args.topK > 20)) {
    recallError('INVALID_RECALL_ARGUMENT', 'topK must be an integer in 1..20')
  }
  if (!exact && view === 'full') recallError('EXACT_ID_REQUIRED', 'view=full requires an exact memory id (no whitespace)')
  if (!exact && ['libraryId', 'offset', 'limitChars', 'revision'].some((key) => Object.hasOwn(args, key))) {
    recallError('INVALID_RECALL_ARGUMENT', 'libraryId/offset/limitChars/revision require an exact memory id, not a natural-language query')
  }
  if (Object.hasOwn(args, 'libraryId') && (scope !== 'private' || typeof args.libraryId !== 'string' || !args.libraryId.trim())) {
    recallError('INVALID_RECALL_ARGUMENT', 'libraryId is a nonempty string for private exact reads only')
  }
  const offset = args.offset === undefined ? 0 : args.offset
  const limitChars = args.limitChars === undefined ? 2000 : args.limitChars
  if (!Number.isSafeInteger(offset) || offset < 0) recallError('INVALID_RECALL_ARGUMENT', 'offset must be an integer >= 0')
  if (!Number.isInteger(limitChars) || limitChars < 1 || limitChars > 8000) recallError('INVALID_RECALL_ARGUMENT', 'limitChars must be an integer in 1..8000')
  if (args.revision !== undefined && (typeof args.revision !== 'string' || !args.revision)) recallError('INVALID_RECALL_ARGUMENT', 'revision must be a nonempty string')
  if (offset > 0 && !args.revision) recallError('REVISION_REQUIRED', 'offset > 0 requires revision from the first page')
  return { exact, exactId: args.exactId, query: args.query, view: view === 'auto' ? (exact ? 'full' : 'snippet') : view,
    topK: args.topK, libraryId: args.libraryId ?? null, offset, limitChars, revision: args.revision ?? null }
}

function recallReadParameters() {
  return {
    view: { type: 'string', enum: ['auto', 'snippet', 'full'], default: 'auto', description: 'auto: exact id reads full, natural query returns a snippet. full requires an exact id; snippet stays short.' },
    offset: { type: 'integer', description: 'Exact id only: 0-based offset in redacted Unicode code points, integer >= 0. Continuing requires revision.' },
    limitChars: { type: 'integer', description: 'Exact id only: page size in redacted Unicode code points, 1..8000; default 2000.' },
    revision: { type: 'string', description: 'Exact id only: redacted body SHA256 from the first page; required when offset > 0. Changed bodies return MEMORY_CHANGED.' },
  }
}

function timelineParameters() {
  return {
    from: { type: 'string', description: 'Timeline only: start bound (YYYY-MM-DD, YYYY-MM, YYYY, ISO datetime or an existing relative date expression like 昨天/上周).' },
    to: { type: 'string', description: 'Timeline only: inclusive end bound, same formats as from.' },
    topic: { type: 'string', description: 'Timeline only: optional keyword filter applied after visibility/domain filtering.' },
    limit: { type: 'integer', description: 'Timeline only: page size 1..100, default 20.' },
    cursor: { type: 'string', description: 'Timeline only: opaque cursor from the previous page; changes return MEMORY_CHANGED.' },
    includeEvidence: { type: 'boolean', description: 'Timeline only: include raw-evidence skeleton rows (preview only, no full body) for the same range.' },
  }
}

function renderTimeline(result, scope, exec = null) {
  const display = exec && scope === 'private' && result.libraryId
    ? memoryDisplay(sessionIdOf(exec), result.libraryId)
    : null
  const title = scope === 'private' ? '私有' : '全局'
  const lines = [`${title}时间线骨架（共 ${result.total} 条，本页 ${result.items.length} 条，scope=${result.scope}${result.libraryId ? ` library=${result.libraryId}` : ''}）`]
  for (const item of result.items) {
    const ref = item.kind === 'evidence' || !display
      ? `[${item.id}]`
      : `[${display.id(item.id, scope === 'private' ? result.libraryId : null)}]`
    const tags = [
      `time=${item.time || 'unknown'}`, `source=${item.sourceKind}`, `layer=${item.layer}`,
      `scope=${item.scopeLabel}`, `hasBody=${item.hasBody !== false}`,
    ]
    if (item.datePrecision && item.datePrecision !== 'day') tags.push(`datePrecision=${item.datePrecision}`)
    if (item.visibility === 'secret') tags.push('visibility=secret')
    if (item.disclosure && item.disclosure !== 'can_tell') tags.push(`disclosure=${item.disclosure}`)
    if (item.kind === 'evidence') tags.push(`role=${item.role}`, `speaker=${item.speakerId || '?'}`)
    lines.push(`- ${ref} ${redactSecrets(item.title || '(untitled)')} · ${tags.join(' · ')}${item.preview ? ` · preview=${item.preview}` : ''}`)
  }
  if (!result.items.length) lines.push('没有符合条件的记忆。')
  if (result.nextCursor) {
    lines.push(`next: memu_${scope}_recall action="timeline" cursor="${result.nextCursor}" limit=${result.filters.limit}${result.filters.from ? ` from=${JSON.stringify(result.filters.from)}` : ''}${result.filters.to ? ` to=${JSON.stringify(result.filters.to)}` : ''}${result.filters.topic ? ` topic=${JSON.stringify(result.filters.topic)}` : ''}${result.filters.includeEvidence ? ' includeEvidence=true' : ''}`)
  }
  lines.push('骨架不含正文：记忆用 query=<id> view="full" 展开；证据条目用 action="evidence" query="<ev>" 展开。')
  const output = lines.join('\n')
  return display ? display.render(output) : output
}

function refText(scope, libraryId, id) {
  if (/^M[1-9]\d*$/.test(id)) return `scope=${scope} id=${JSON.stringify(id)}`
  return `scope=${scope} libraryId=${JSON.stringify(libraryId ?? null)} id=${JSON.stringify(id)}`
}

// Only the read API's redacted page and whitelisted metadata are rendered. No
// entry/raw body fallback, second body read or conflict expansion is permitted.
function renderMemoryPage(page, request, exec = null) {
  const [file] = displayFiles(exec, [{ name: page.ref.id, libraryId: page.ref.libraryId, related: page.related }], page.ref.scope)
  const name = file.short && file.name
  const ref = name ? { ...page.ref, id: name } : page.ref
  const library = name ? (ref.libraryId && ref.libraryId !== peekBinding(exec)?.libraryId ? '跨库只读 · ' : '') : `library=${ref.libraryId ?? 'global'} · `
  const provenance = page.provenance || {}
  const restrictions = page.restrictions || {}
  let body = page.body
  let pagination = page.pagination
  if (request.view === 'snippet') {
    const snippet = centeredSnippetWindow(body, request.query)
    const offset = pagination.offset + snippet.start
    const end = pagination.offset + snippet.end
    pagination = { offset, returnedChars: snippet.returnedChars, totalChars: pagination.totalChars,
      truncated: offset > 0 || end < pagination.totalChars, nextOffset: end < pagination.totalChars ? end : null }
    body = snippet.body
  }
  const lines = [
    `${ref.scope === 'private' ? '私有' : '全局'}记忆 [${ref.id}] ${redactSecrets(page.title || '(untitled)')}`,
    `${library}source=${provenance.source || 'inferred'} · source_kind=${provenance.sourceKind || provenance.source || 'inferred'} · speaker_id=${provenance.speakerId ?? '?'} · view=${request.view}`,
    `ref: ${refText(ref.scope, ref.libraryId, ref.id)}`,
    `visibility=${restrictions.visibility || 'shared'} · disclosure=${restrictions.disclosure || 'can_tell'} · status=${restrictions.status || 'active'} · layer=${restrictions.layer || 'long_term'}`,
    `domain=${page.domain || 'unknown'} · unbound=${page.unbound === true}`,
    `pagination: unit=codepoint · offset=${pagination.offset} · returned_chars=${pagination.returnedChars} · total_chars=${pagination.totalChars} · truncated=${pagination.truncated} · next_offset=${pagination.nextOffset ?? 'null'}`,
    `revision=${page.revision}`,
  ]
  const when = formatMemoryTime(page.timestamps)
  if (when) lines.push(when)
  const header = redactSecrets(lines.join('\n'))
  const footer = []
  if (pagination.nextOffset !== null) {
    footer.push(`next: memu_${ref.scope}_recall query=${JSON.stringify(ref.id)} view="full"${!name && ref.scope === 'private' ? ` libraryId=${JSON.stringify(ref.libraryId)}` : ''} offset=${pagination.nextOffset} limitChars=${request.limitChars} revision=${JSON.stringify(page.revision)}`)
  }
  for (const related of file.related || []) {
    if (related.kind === 'conflict') footer.push(`conflict: [${related.id}] ${refText(ref.scope, related.libraryId, related.id)}· available=${related.available !== false}（尚未读取另一版，不能据此裁决）`)
  }
  for (const image of page.attachments || []) footer.push(`image: ${image.sha256} ${image.caption || '[图片]'}${image.missing ? ' [missing]' : ''} (${image.captionBy || 'none'})`)
  if (page.attachments?.length && ref.scope === 'private') footer.push(`originals: memu_private_recall action="attachment" query=${JSON.stringify(ref.id)}${name ? '' : ` libraryId=${JSON.stringify(ref.libraryId)}`} (direct local files for the sending tool; no filesystem search)`)
  return `${header}\nbody:\n${body}${footer.length ? '\n' + redactSecrets(footer.join('\n')) : ''}`
}

function searchSnippet(item, query) {
  // Redact before cutting: a key split at the snippet boundary must not leak.
  return centeredSnippetWindow(redactSecrets(item.content || ''), query)
}

function searchRefLine(scope, item, snippet, homeLibraryId = null) {
  return `   view=snippet · ref: ${refText(scope, scope === 'private' ? (item.libraryId || homeLibraryId) : null, item.name)} · unit=codepoint · offset=${snippet.start} · returned_chars=${snippet.returnedChars} · total_chars=${snippet.totalChars} · truncated=${snippet.truncated}`
}

// 词典核心按需加载，避免模块加载失败影响其它工具注册；失败后允许重试。
let lexiconModulePromise = null
function lexiconApi() {
  if (!lexiconModulePromise) {
    lexiconModulePromise = import('./lexicon.js').catch((error) => {
      lexiconModulePromise = null
      throw error
    })
  }
  return lexiconModulePromise
}

// Compile and register tools independently so one rejected schema does not block
// unrelated tools. memu_status reports failures through registrationReport.
let registrationReport = { attempted: 0, registered: 0, failures: [] }

function compileTool(name, description, parameters, execute, options = {}) {
  registrationReport.attempted += 1
  try {
    return defineTool({
      name,
      description,
      parameters,
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value) }],
      },
      timeoutMs: options.timeoutMs ?? 60_000,
      // Memory belongs to the conversation. Each defineTool compiler keeps the field it knows.
      host: 'independent',
      environment: 'independent',
      isConcurrencySafe: options.isConcurrencySafe ?? (() => false),
      async execute(args, exec) {
        try {
          if (peekBinding(exec)?.entityReviewOnly && !['memu_private_entity_merge_suggest', 'memu_private_entity_merge_decide'].includes(name)) {
            throw new Error('entity review worker may only read and adjudicate its entity candidate batch')
          }
          return await execute(args || {}, exec)
        } catch (error) {
          try { exec?.logger?.warn?.(`dsh-memu-memory ${name}: ${error?.stack || error}`) } catch {}
          return errorText(error)
        }
      },
    })
  } catch (error) {
    registrationReport.failures.push({ name, message: String(error?.message || error) })
    return null
  }
}

// Use distinct, consistent labels for one-off dates and recurring anniversaries.
function salientTag(entry) {
  if (!entry || !entry.salientDate) return ''
  return isDatedSalientDate(entry.salientDate) ? `date=${entry.salientDate}` : `anniversary=${entry.salientDate}`
}

// 四轴名在展示层就地映射：这是给人读的一行摘要，不是本地化词条。
const EMOTION_LABELS = { joy: '喜', anger: '怒', sorrow: '哀', fear: '惧' }
const EMOTION_AXES_IN_ORDER = ['joy', 'anger', 'sorrow', 'fear']

// 摘要最多保留两项达到显示阈值的情绪份额，控制单行标签长度。
function emotionBrief(entry) {
  const emotion = entry.emotion
  if (!emotion || typeof emotion !== 'object') return ''
  const shares = EMOTION_AXES_IN_ORDER
    .map((axis) => ({ axis, share: Number(emotion[axis]) || 0 }))
    .filter((item) => item.share >= 0.05)
    .sort((a, b) => b.share - a.share)
    .slice(0, 2)
  if (!shares.length) return ''
  const parts = shares.map((item) => `${EMOTION_LABELS[item.axis]}${item.share.toFixed(2)}`)
  const dominance = Number(entry.dominance)
  if (Number.isFinite(dominance)) parts.push(`dom${dominance >= 0 ? '+' : ''}${dominance.toFixed(2)}`)
  const arousal = Number(entry.arousal)
  if (Number.isFinite(arousal)) parts.push(`a${arousal.toFixed(2)}`)
  return parts.join(' · ')
}

function formatPrivateItem(item, index, options = {}) {
  const entry = item.entry || {}
  const layer = entry.layer || 'long_term'
  const status = entry.status || 'active'
  const source = entry.source || 'inferred'
  // 省略默认 layer/status；显式读取始终标明来源，避免把推断当成引文。
  const flags = [
    layer !== 'long_term' ? `layer=${layer}` : '',
    status !== 'active' ? `status=${status}` : '',
    entry.marginalized ? 'marginalized' : '',
    entry.openLoop ? 'open_loop' : '',
  ].filter(Boolean).join(' ')
  const lines = [`${index}. [${item.name}] ${entry.title || item.description || '(untitled)'}`]
  if (flags) lines.push(`   ${flags}`)
  lines.push(`   source=${source}`)
  if (entry.source_kind) lines.push(`   source_kind=${entry.source_kind}`)
  if (entry.speaker_id) lines.push(`   speaker_id=${entry.speaker_id}`)
  const when = formatMemoryTime(entry)
  if (when) lines.push(`   ${when}`)
  if (entry.disclosure && entry.disclosure !== 'can_tell') lines.push(`   disclosure=${entry.disclosure}`)
  if (entry.owner && entry.owner !== 'me') lines.push(`   owner=${entry.owner}`)
  // Cross-library recall is read-only: the id is real, but updates/archives
  // still resolve against the bound library. Say where it lives so the model
  // does not treat "unknown memory" as "it was deleted".
  if (options.homeLibraryId && item.libraryId && item.libraryId !== options.homeLibraryId) {
    lines.push(item.short ? '   跨库只读' : `   library=${item.libraryId}（跨库只读；写入仍落在当前库）`)
  }
  if (entry.visibility && entry.visibility !== 'shared') {
    // 'secret' is a presentation rule, not a lock: it stays out of the prompt and out of
    // automatic recall, but anyone in the same folder can still pull it up on purpose.
    // Saying so is what keeps the model from treating it as a private vault.
    const note = entry.visibility === 'secret'
      ? '（不进提示词、不会自动浮现；同文件夹里主动检索仍可读到，别在正文里复述）'
      : ''
    lines.push(`   visibility=${entry.visibility}${note}`)
  }
  if (entry.peak === true) lines.push('   peak')
  // Distinguish a one-off appointment from a recurring anniversary.
  const tag = salientTag(entry)
  if (tag) lines.push(`   ${tag}`)
  // 有构成就讲构成：同一个 valence 可能来自怒，也可能来自哀，一个数字分不出来。
  const brief = emotionBrief(entry)
  if (brief) lines.push(`   emo=${brief}`)
  else if (typeof entry.moodValence === 'number' && entry.moodValence !== 0) lines.push(`   mood=${entry.moodValence.toFixed(2)}`)
  const snippet = searchSnippet(item, options.query)
  lines.push(searchRefLine('private', item, snippet, options.homeLibraryId))
  if (snippet.body) lines.push('   ' + snippet.body.replace(/\n/g, '\n   '))
  for (const related of item.related || []) {
    if (related.kind === 'conflict') lines.push(`   conflict: ${refText('private', related.libraryId || item.libraryId || options.homeLibraryId, related.id)} · conflictComplete=${related.complete === true} · available=${related.available !== false}（关系指针，不包含另一版正文）`)
    else lines.push(`   related: [${related.id}] ${related.title} (${related.kind})`)
  }
  for (const image of entry.attachments || []) lines.push(`   image: ${image.sha256} ${image.caption || '[图片]'}${image.missing ? ' [missing]' : ''} (${image.captionBy || 'none'})`)
  if (entry.attachments?.length) lines.push(`   originals: memu_private_recall action="attachment" query=${JSON.stringify(item.name)}${item.short ? '' : ` libraryId=${JSON.stringify(item.libraryId || options.homeLibraryId)}`}; no filesystem search`)
  return redactSecrets(lines.join('\n'))
}

function formatGlobalItem(item, index, options = {}) {
  const entry = item.entry || {}
  const domain = entry.domain || 'unknown'
  // unknown 域使用 guide 的默认语义，省略重复标注；confidence 保留。
  const head = [
    domain !== 'unknown' ? `domain=${domain}` : '',
    entry.confidence !== undefined ? `confidence=${entry.confidence}` : '',
  ].filter(Boolean).join(' ')
  const lines = [`${index}. [${item.name}] ${entry.title || item.description || '(untitled)'}`]
  if (head) lines.push(`   ${head}`)
  const when = formatMemoryTime(entry)
  if (when) lines.push(`   ${when}`)
  if (Array.isArray(entry.appliesTo) && entry.appliesTo.length > 0) lines.push(`   applies_to=${entry.appliesTo.join(',')}`)
  lines.push(`   source=${entry.source || 'inferred'} · source_kind=${entry.source_kind || entry.source || 'inferred'}`)
  if (entry.speaker_id) lines.push(`   speaker_id=${entry.speaker_id}`)
  if (entry.visibility) lines.push(`   visibility=${entry.visibility}`)
  if (entry.disclosure) lines.push(`   disclosure=${entry.disclosure}`)
  const snippet = searchSnippet(item, options.query)
  lines.push(searchRefLine('global', item, snippet))
  if (snippet.body) lines.push('   ' + snippet.body.replace(/\n/g, '\n   '))
  return redactSecrets(lines.join('\n'))
}

/**
 * 单条 remember 与批量 remember_batch 共用参数映射，避免字段漂移。
 * 批量工具把重复率最高的公共字段放在 defaults 里，每条 item 只补差异字段。
 */
async function rememberFromArgs(exec, args = {}) {
  const conflictsWith = writeId(exec, args.conflicts_with)
  const supersedes = writeId(exec, args.supersedes)
  const exactRelation = conflictsWith !== args.conflicts_with || supersedes !== args.supersedes
  return privateRemember({
    exec,
    content: args.content,
    title: args.title,
    layer: args.layer,
    track: args.track,
    attachments: args.attachments,
    context: args.context,
    pinReason: args.pin_reason,
    pinSource: args.pin_source,
    sideEventId: args.side_event_id,
    tags: args.tags,
    openLoop: args.open_loop,
    commitment: args.commitment,
    factKey: args.fact_key ?? null,
    conflictsWith, supersedes, exactRelation,
    expectedScopeGeneration: exactRelation ? scopeGenerationOf(peekBinding(exec)) : undefined,
    disclosure: args.disclosure,
    owner: args.owner,
    visibility: args.visibility,
    source: args.source,
    sourceKind: args.source_kind,
    speakerId: args.speaker_id ?? null,
    quoteSpan: args.quote_span ?? null,
    storylineId: args.storyline_id,
    branchId: args.branch_id,
    knownBy: args.known_by,
    confidence: args.confidence,
    moodValence: args.mood_valence ?? null,
    arousal: args.arousal ?? null,
    emotion: args.emotion,
    dominance: args.dominance ?? null,
    peak: args.peak === true,
    salientDate: args.salient_date ?? null,
    observedAt: args.observed_at ?? null,
    absoluteDate: args.absolute_date ?? null,
    validFrom: args.valid_from,
    validTo: args.valid_to,
    datePrecision: args.date_precision,
    allowDuplicate: args.allow_duplicate === true,
  })
}

/** 把 privateRemember 的结果压成 worker 能直接读的一行/一段；去重与冲突必须显式说。 */
function describeRememberResult(result, label = '') {
  const prefix = label ? label + ': ' : ''
  if (result?.deduped === true) {
    return `${prefix}未写入：库内已有几乎相同的记忆 [${result.existingId}]（相似度 ${(Number(result.similarity) || 0).toFixed(2)}）；要补充请用 memu_private_update id=${result.existingId}。`
  }
  const entry = result?.entry
  if (result?.conflict) {
    return `${prefix}已记录但与 [${result.conflict}] 冲突，进入待复核（id=${entry?.id}）；复核前不会出现在召回或注入里。`
  }
  if (result?.held === true) {
    return `${prefix}已记录但进入待复核（pending_review，id=${entry?.id}，原因=${result.reviewReason || entry?.reviewReason || 'rule-unauthorized'}）；复核前不会出现在召回或注入里。`
  }
  return `${prefix}已写入私有记忆：${result?.id} · layer=${entry?.layer || 'long_term'} · title=${entry?.title || ''}`
}

function displayWrite(exec, result) {
  if (!exec) return result
  const binding = peekBinding(exec)
  if (!binding?.libraryId || binding.consolidationFork) return result
  const field = result.deduped ? 'existingId' : result.conflict ? 'conflict' : 'id'
  const ref = { scope: 'private', libraryId: binding.libraryId, id: result[field] }
  const name = shortMemoryRefs(sessionIdOf(exec), [ref]).get(memoryRefKey(ref))
  return name ? { ...result, [field]: name } : result
}

async function rememberOneOutcome(exec, args, compact) {
  try {
    const result = await rememberFromArgs(exec, args)
    return { ok: true, result, text: describeRememberResult(displayWrite(compact ? exec : null, result)) }
  } catch (error) {
    return { ok: false, text: '未写入：' + errorText(error).replace(/\n/g, ' ') }
  }
}


export function registerTools(ctx, { only = null, compact = false } = {}) {
  const tools = []
  // Keep author schemas, rather than trying to reverse the host's compiled schema.
  const useCompact = compact && !only
  const toolBase = (...definition) => useCompact ? definition : compileTool(...definition)
  // 仅宿主全量装载更新全局 registrationReport；worker 的按需挂载保留全局清单，
  // 避免 memu_status 将局部工具子集显示为完整注册结果。
  const reportSaved = only ? registrationReport : null
  if (!only) registrationReport = { attempted: 0, registered: 0, failures: [] }
  tools.push(toolBase(
    'memu_private_link',
    'Connect two existing memories or a memory and an existing entity in the bound library. kind is relation, commitment, event, person, conflict or supersede. Requires an evidence note of 8-500 characters; confidence defaults to 0.7. This is also the adjudication tool for memu_private_link_suggest candidates: link a pair only when the note cites concrete evidence of the same entity or event, and pass entity {name, kind} to create or reuse that named entity. Cannot delete links or cross conversation visibility boundaries. When to use it: a new memory supersedes an older statement of the same fact → link to the old entry (supersede); several memories about the same person/thing → link them to a named entity; a promise or commitment was made → commitment; two memories contradict each other → conflict. When link_suggest returns candidates, adjudicate every one explicitly — link with evidence or discard; never leave candidates unjudged.',
    {
      from: { type: 'string', description: 'Exact source memory id; required unless updating a relationship snapshot.' },
      to: { type: 'string', description: 'Exact target memory or entity id; required unless entity or relationship is supplied.' },
      kind: { type: 'string', description: 'relation, commitment, event, person, conflict or supersede; required when linking. supersede marks a newer version replacing an older statement of the same fact.' },
      note: { type: 'string', required: true, description: '8-500 character reason grounded in the conversation, not a guess. For a memu_private_link_suggest candidate, quote the transcript line that proves the same entity or event.' },
      confidence: { type: 'number', description: '0-1 confidence, default 0.7.' },
      entity: { type: 'object', properties: { name: { type: 'string' }, kind: { type: 'string' } }, additionalProperties: true, description: 'Optional named entity to create and link to instead of to; an entity with the same normalized name is reused (case/width-insensitive). New names require a complete quoted, introduced, or separately delimited name in the source memory; sentence fragments and a name invented only in the note are rejected. Existing names and aliases are reused. Never infer a person from an ambiguous pronoun.' },
      relationship: { type: 'object', properties: {
        fromEntity: { type: 'string' }, toEntity: { type: 'string' },
        evidenceIds: { type: 'array', items: { type: 'string' } },
        state: { type: 'object', properties: { trust: { type: 'number' }, warmth: { type: 'number' }, familiarity: { type: 'number' },
          boundaries: { type: 'array', items: { type: 'string' } }, callbacks: { type: 'array', items: { type: 'string' } }, openPromises: { type: 'array', items: { type: 'string' } } }, additionalProperties: true },
      }, additionalProperties: true, description: 'Optional complete relationship snapshot between two existing entities, with 1-20 visible evidenceIds. Unknown dimensions stay null. Never infer affection from turn counts; preserve boundaries and concrete promises.' },
    },
    (args, exec) => {
      if (args.relationship) {
        const relation = args.relationship
        const updated = updateRelationship({ exec, fromId: relation.fromEntity, toId: relation.toEntity, state: relation.state, evidenceIds: Array.isArray(relation.evidenceIds) ? relation.evidenceIds.map(id => writeId(exec, id)) : relation.evidenceIds, reason: args.note })
        const r = updated?.relationship || updated || {}
        // 完整 history（≤50 版）不进模型上下文：只回一行，需要细节时再查。
        return `已更新关系 ${r.fromId ?? relation.fromEntity}→${r.toId ?? relation.toEntity} · revision ${r.revision ?? '?'} · evidence ${Array.isArray(r.evidenceIds) ? r.evidenceIds.length : 0}`
      }
      if (args.entity) return JSON.stringify(linkNamedEntity({ exec, fromId: writeId(exec, args.from), entity: args.entity, kind: args.kind, note: args.note, confidence: args.confidence }))
      return JSON.stringify(linkEntries({ exec, fromId: writeId(exec, args.from), toId: writeId(exec, args.to), kind: args.kind, note: args.note, confidence: args.confidence }))
    },
  ))

  tools.push(toolBase(
    'memu_private_link_suggest',
    'Local algorithm pass over the memories this consolidation just wrote. It refreshes only deterministic evidence edges (mentions of confirmed entities, conflicts_with / supersedes / same fact_key) and returns uncertain statistical pairs for you to adjudicate with memu_private_link. Similarity and shared tokens never create an edge. Call it once after writing, with the ids you created or updated; it needs no extra transcript read and never returns full memory bodies. Every returned pair must be adjudicated explicitly in this turn: link with memu_private_link (note quoting the transcript evidence) or discard — silence is not adjudication.',
    {
      ids: {
        type: 'array',
        items: { type: 'string' },
        // 宿主 schema DSL 不允许在数组节点上写 required（与 tags/aliases 同），
        // 所以"必填"由描述 + 运行时校验表达，schema 面只能标成可选。
        description: 'Required: ids created or updated in this consolidation, 1-20. Only the entries this run touched need to be listed.',
      },
    },
    async (args, exec) => {
      // Read-only for the binding itself: an unbound chat gets an answer, not a library.
      const binding = peekBinding(exec)
      if (!binding?.libraryId) return '当前对话没有绑定记忆库，无法计算私有自动关联候选。'
      const ids = (Array.isArray(args.ids) ? args.ids : []).map(id => writeId(exec, id))
        .map((id) => String(id ?? '').trim())
        .filter(Boolean)
        .slice(0, 20)
      if (!ids.length) return '没有可关联的 id：请传本轮创建/更新的记忆 id（1-20 个）。'
      const result = await autoLinkPrivateMemories({
        libraryId: binding.libraryId,
        sessionId: sessionIdOf(exec),
        ids,
      })
      // Compact contract: what was already linked, then the uncertain pairs. A run
      // with no candidates still reports autoLinked so "nothing applied" and
      // "nothing needed" stay distinguishable.
      return JSON.stringify({ autoLinked: result.autoLinked || [], candidates: result.candidates || [] })
    },
    { isConcurrencySafe: () => false, timeoutMs: 120_000 },
  ))

  tools.push(toolBase(
    'memu_private_entity_merge_suggest',
    'Read a bounded batch of similar-entity candidates in the bound private library, with visible linked-memory summaries and relationship evidence. Similar names are only a discovery signal. Use after consolidating memories; do not start another fork or read outside the returned evidence. Continue with nextCursor only when scanComplete is false.',
    { cursor: { type: 'string', description: 'Optional continuation cursor returned by the previous batch.' } },
    (args, exec) => {
      const binding = peekBinding(exec)
      if (!binding?.libraryId) return JSON.stringify({ items: [], total: 0, totalExact: true, scanComplete: true, nextCursor: null, unbound: true })
      const result = suggestEntityMergeReviews({ exec, libraryId: binding.libraryId, cursor: args.cursor, reviewState: 'model',
        ...(binding.entityReviewOnly ? { pairs: binding.entityReviewPairs || [] } : {}) })
      return JSON.stringify(result)
    },
    { isConcurrencySafe: () => true, timeoutMs: 120_000 },
  ))

  tools.push(toolBase(
    'memu_private_entity_merge_decide',
    'Adjudicate one exact candidate from memu_private_entity_merge_suggest. Merge only when visible memory and relationship evidence establish the same identity; reject only when evidence establishes distinct identities; otherwise hold. Names, edit distance, shared surname, family relation or role similarity alone never justify a merge. Confidence below 0.85 is always converted to hold. Uses the current candidate reviewToken and cannot cross libraries or visibility boundaries.',
    {
      source_id: { type: 'string', required: true, description: 'Copy source.id from the suggested item.' },
      target_id: { type: 'string', required: true, description: 'Copy target.id from the suggested item.' },
      review_token: { type: 'string', required: true, description: 'Exact reviewToken returned for this candidate.' },
      decision: { type: 'string', required: true, description: 'merge, reject, or hold.' },
      confidence: { type: 'number', required: true, description: 'Your evidence-based confidence, 0..1. Below 0.85 becomes hold.' },
      reason: { type: 'string', required: true, description: 'At least 8 characters, citing the specific returned memory/relationship evidence.' },
    },
    (args, exec) => {
      const binding = peekBinding(exec)
      if (!binding?.libraryId) return '当前整理 worker 没有绑定记忆库，候选未处理。'
      const sourceId = String(args.source_id || '').trim()
      const targetId = String(args.target_id || '').trim()
      const reviewToken = String(args.review_token || '')
      const requestedDecision = String(args.decision || '').trim().toLowerCase()
      const confidence = Number(args.confidence)
      const reason = String(args.reason || '').trim()
      if (!sourceId || !targetId || !/^[a-f0-9]{64}$/.test(reviewToken)) throw new Error('实体候选参数无效；请重新读取候选')
      if (binding.entityReviewOnly && !(binding.entityReviewPairs || []).some(pair => pair.sourceId === sourceId
        && pair.targetId === targetId && pair.reviewToken === reviewToken)) throw new Error('candidate is outside this entity review batch')
      if (!['merge', 'reject', 'hold'].includes(requestedDecision)) throw new Error('decision must be merge, reject or hold')
      if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) throw new Error('confidence must be between 0 and 1')
      if (reason.replace(/\s/gu, '').length < 8 || reason.length > 500) throw new Error('reason must contain 8-500 characters')
      const decision = requestedDecision !== 'hold' && confidence < 0.85 ? 'hold' : requestedDecision
      if (decision === 'hold') {
        holdEntityMergeReview({ exec, libraryId: binding.libraryId, sourceId, targetId, reviewToken, reason, confidence })
        record({ kind: 'consolidate', scope: 'private', libraryId: binding.libraryId,
          sessionId: sessionIdOf(exec), ok: true, message: '实体候选保留待用户裁决',
          detail: { phase: 'entity-review', actor: 'worker', decision: 'hold', sourceId, targetId,
            requestedDecision, confidence, reason: redactSecrets(reason).slice(0, 500) }, refs: [sourceId, targetId] })
        return JSON.stringify({ ok: true, decision: 'hold', requestedDecision,
          reason: decision !== requestedDecision ? 'confidence-below-threshold' : reason,
          pendingUserReview: true, sourceId, targetId })
      }
      if (decision === 'merge') {
        const result = mergeEntities({ exec, libraryId: binding.libraryId, targetId, sourceIds: [sourceId], reviewToken })
        record({ kind: 'consolidate', scope: 'private', libraryId: binding.libraryId,
          sessionId: sessionIdOf(exec), ok: true, message: '整理 worker 已根据证据合并实体',
          detail: { phase: 'entity-review', actor: 'worker', decision, confidence,
            reason: redactSecrets(reason).slice(0, 500), remappedLinks: result.remappedLinks,
            duplicateLinks: result.duplicateLinks }, refs: [sourceId, targetId] })
        return JSON.stringify({ ok: true, decision, sourceId, targetId,
          remappedLinks: result.remappedLinks, duplicateLinks: result.duplicateLinks })
      }
      const result = setEntityMergeRejection({ exec, libraryId: binding.libraryId, sourceId, targetId,
        reviewToken, rejected: true, confirmed: true })
      record({ kind: 'consolidate', scope: 'private', libraryId: binding.libraryId,
        sessionId: sessionIdOf(exec), ok: true, message: '整理 worker 已排除不同实体候选',
        detail: { phase: 'entity-review', actor: 'worker', decision, confidence,
          reason: redactSecrets(reason).slice(0, 500) }, refs: [sourceId, targetId] })
      return JSON.stringify({ ok: true, decision, sourceId, targetId, rejected: result.rejected })
    },
    { isConcurrencySafe: () => false, timeoutMs: 120_000 },
  ))

  tools.push(toolBase(
    'memu_private_remember',
    'Write one durable private memory. Match the domain; never copy a transcript or invent evidence. layer=must_remember requires pin_reason and pin_source.',
    {
      content: { type: 'string', required: true, description: 'Self-contained 50-170 char body: people, place, time, event, exact words. Coding keeps conclusion and verification; RP keeps evidenced moments, no invented facts.' },
      title: { type: 'string', description: '8-40 chars naming the concrete fact; title is a permanent index, the anchor shows only titles WITHOUT the body. No empty labels. Defaults to content.' },
      layer: { type: 'string', description: 'long_term (default), short_term, must_remember. short_term expires unless promoted.' },
      pin_reason: { type: 'string', description: 'Required for must_remember; first-person reason.' },
      pin_source: { type: 'string', description: 'user_explicit, side_event, or self.' },
      side_event_id: { type: 'string', description: 'Required when pin_source=side_event.' },
      fact_key: { type: 'string', description: 'Optional stable key. Reusing it marks another version of the same fact (conflict pair unless supersedes).' },
      conflicts_with: { type: 'string', description: 'Existing memory id with a different version of the same fact; both stay active and recall together.' },
      supersedes: { type: 'string', description: 'Existing memory id this explicitly replaces; old text stays but is retired.' },
      tags: { type: 'array', items: { type: 'string' }, description: 'Optional tags.' },
      open_loop: { type: 'boolean', description: 'Unfinished promise/task; prefer commitment.' },
      commitment: {
        type: 'object',
        properties: {
          counterparty: { type: 'string' },
          action: { type: 'string' },
          due_at: { type: 'string' },
          status: { type: 'string' },
          closed_by: { type: 'string' },
          evidence_seq: { type: 'integer' },
        },
        additionalProperties: false,
        description: 'Promise: counterparty, action, due_at (YYYY-MM-DD/ISO), status (open/done/cancelled/expired), closed_by/evidence_seq.',
      },
      disclosure: { type: 'string', description: 'can_tell, only_if_asked, never_say.' },
      owner: { type: 'string', description: 'me, us, about_user, about_project.' },
      visibility: { type: 'string', description: 'shared (default) or secret (no automatic injection/recall).' },
      source: {
        type: 'string',
        description: 'inferred (default), user_said (quotable), assistant_said, imagined, told, tool.',
      },
      source_kind: { type: 'string', description: 'Same values as source; assistant promises/plans must not be user_said.' },
      speaker_id: { type: 'string', description: 'user, assistant, character:<id>, group:<id>; never infer from a name.' },
      quote_span: {
        type: 'object',
        properties: { seq: { type: 'integer' }, turn: { type: 'integer' }, textHash: { type: 'string' }, ev: { type: 'string' }, quote: { type: 'string' } },
        additionalProperties: false,
        description: 'Optional source pointer: seq/turn/textHash, or evidence id ev (e-...) and/or a short verbatim quote to verify against the captured evidence layer. Do not paste a whole transcript.',
      },
      storyline_id: { type: 'string', description: 'Optional storyline id.' },
      branch_id: { type: 'string', description: 'Optional branch id.' },
      known_by: { type: 'array', items: { type: 'string' }, description: 'Character ids that know this fact.' },
      confidence: { type: 'number', description: '0-1; below 0.45 is injected as a hedge.' },
      mood_valence: { type: 'number', description: '-1..1; omit to inherit the conversation reading.' },
      arousal: { type: 'number', description: '0-1 intensity.' },
      emotion: {
        type: 'object',
        properties: { joy: { type: 'number' }, anger: { type: 'number' }, sorrow: { type: 'number' }, fear: { type: 'number' } },
        // 四个轴是封闭集合：多写的键只会被误当成第五种情绪。
        additionalProperties: false,
        description: 'joy/anger/sorrow/fear for the remembered event, not the consolidation mood. Omit to inherit; all-zero is neutral.',
      },
      dominance: { type: 'number', description: '-1..1; omit to inherit.' },
      peak: { type: 'boolean', description: 'High/low point of the arc.' },
      allow_duplicate: { type: 'boolean', description: 'Only for a genuinely independent second observation; default false refuses near-duplicates.' },
      salient_date: { type: 'string', description: 'MM-DD for yearly recurrence; YYYY-MM-DD for a one-off appointment. Resolve 今天/明天/下周 to the absolute date; never send a bare MM-DD for a one-off.' },
      observed_at: { type: 'string', description: 'ISO scene time of this statement; relative dates resolve against it, never the wall clock. Omit to use the conversation sceneTime.' },
      absolute_date: { type: 'string', description: 'YYYY-MM-DD this fact is about; omit to let the plugin resolve observed_at + relative wording.' },
      valid_from: { type: 'string', description: 'Optional YYYY-MM-DD when the fact starts.' },
      valid_to: { type: 'string', description: 'Optional YYYY-MM-DD after which it no longer holds.' },
      date_precision: { type: 'string', description: 'day, month, year, or unknown.' },
      track: { type: 'string', description: 'memory (default) or habit (aggregated repeated expression).' },
      attachments: { type: 'array', items: { type: 'object', properties: { sha256: { type: 'string', required: true } }, additionalProperties: true }, description: 'At most 8 sha256 refs from the <memory-media> rows of this conversation; never paths or bytes. Attach one when the memory is about what the image shows, or when the picture itself is the thing worth finding later; a sticker you only reacted to does not need one.' },
      context: { type: 'object', properties: {
        speakerId: { type: 'string' }, channelId: { type: 'string' }, characterId: { type: 'string' }, worldId: { type: 'string' }, branchId: { type: 'string' },
        knownBy: { type: 'array', items: { type: 'string' } }, occurredAt: { type: 'string' },
      }, additionalProperties: true, description: 'Stable identities only; scope inherits the conversation and cannot widen it.' },
    },
    async (args, exec) => {
      // 与 remember_batch 共用参数映射，避免字段漂移。
      const result = displayWrite(useCompact ? exec : null, await rememberFromArgs(exec, args))
      // 去重结果为 { deduped, existingId, hint }，没有 entry，需先处理此分支。
      if (result.deduped === true) {
        return [
          `未写入：库内已有几乎相同的记忆 [${result.existingId}]（相似度 ${(Number(result.similarity) || 0).toFixed(2)}）。`,
          `要补充内容请改用 memu_private_update 传该 id 合并；若确属两次独立观测，带 allow_duplicate=true 重写。`,
        ].join('\n')
      }
      const entry = result.entry
      if (result.conflict) {
        // A pending_review entry is stored but excluded from recall and injection
        // until accepted; report the held state explicitly.
        return [
          `已记录但与现有记忆 [${result.conflict}] 冲突，进入待复核（pending_review）。`,
          `复核接受之前它不会出现在召回或注入里；如需要可查看复核队列并裁决。`,
          `layer=${entry.layer} title=${entry.title}`,
        ].join('\n')
      }
      if (result.held === true) {
        return [
          `已记录但进入待复核（pending_review）：${result.reviewReason || entry.reviewReason || 'rule-unauthorized'}`,
          `复核接受之前它不会出现在召回或注入里。`,
          `layer=${entry.layer} title=${entry.title}`,
        ].join('\n')
      }
      return [
        `已写入私有记忆：${result.id}`,
        `layer=${entry.layer} title=${entry.title}`,
        entry.expiresAt ? `expires_at=${entry.expiresAt}（到期前用 memu_private_update layer=long_term 可升级）` : '',
        entry.pinReason ? `pin_reason=${entry.pinReason}` : '',
      ].filter(Boolean).join('\n')
    },
    { timeoutMs: 180_000 },
  ))

  tools.push(toolBase(
    'memu_private_remember_batch',
    'Write several private memories in one call. Put shared fields in defaults and only per-item differences in items; each item is one fact. Use this instead of calling memu_private_remember once per entry. Items that dedupe or conflict are reported per line.',
    {
      defaults: {
        type: 'object',
        properties: {
          speaker_id: { type: 'string' },
          source_kind: { type: 'string' },
          source: { type: 'string' },
          owner: { type: 'string' },
          confidence: { type: 'number' },
          observed_at: { type: 'string' },
          absolute_date: { type: 'string' },
          date_precision: { type: 'string' },
          tags: { type: 'array', items: { type: 'string' } },
          layer: { type: 'string' },
          attachments: { type: 'array', items: { type: 'object', properties: { sha256: { type: 'string', required: true } }, additionalProperties: false }, description: 'Up to 8 verified sha256 refs received in this conversation.' },
        },
        additionalProperties: true,
        description: 'Shared fields for every item; per-item values override these.',
      },
      items: {
        type: 'array',
        description: 'Supply 1-8 facts; only the first 8 items are processed. Each item needs title and content; per-item fields override defaults.',
        items: {
          type: 'object',
          properties: {
            title: { type: 'string', required: true },
            content: { type: 'string', required: true },
            observed_at: { type: 'string' },
            absolute_date: { type: 'string' },
            date_precision: { type: 'string' },
            speaker_id: { type: 'string' },
            source_kind: { type: 'string' },
            source: { type: 'string' },
            owner: { type: 'string' },
            confidence: { type: 'number' },
            tags: { type: 'array', items: { type: 'string' } },
            emotion: {
              type: 'object',
              properties: { joy: { type: 'number' }, anger: { type: 'number' }, sorrow: { type: 'number' }, fear: { type: 'number' } },
              additionalProperties: false,
            },
            commitment: { type: 'object', additionalProperties: true },
            conflicts_with: { type: 'string' },
            salient_date: { type: 'string' },
            open_loop: { type: 'boolean' },
            layer: { type: 'string' },
            attachments: { type: 'array', items: { type: 'object', properties: { sha256: { type: 'string', required: true } }, additionalProperties: false }, description: 'Image-bearing facts must attach verified sha256 refs, not just mention a hash in prose.' },
          },
          additionalProperties: true,
        },
      },
    },
    async (args, exec) => {
      const defaults = args?.defaults && typeof args.defaults === 'object' ? args.defaults : {}
      const items = Array.isArray(args?.items) ? args.items.slice(0, 8) : []
      if (items.length === 0) return '未写入：items 为空；每条至少需要 title 和 content。'
      const lines = []
      let written = 0
      let deduped = 0
      let held = 0
      for (let index = 0; index < items.length; index += 1) {
        const item = items[index]
        if (!item || typeof item !== 'object') {
          lines.push(`${index + 1}. 未写入：item 不是对象`)
          continue
        }
        const outcome = await rememberOneOutcome(exec, { ...defaults, ...item }, useCompact)
        lines.push(`${index + 1}. ${outcome.text}`)
        if (!outcome.ok) continue
        if (outcome.result?.deduped === true) deduped += 1
        else if (outcome.result?.entry?.status === 'pending_review' || outcome.result?.conflict) held += 1
        else written += 1
      }
      return [`批量写入完成：新增 ${written} · 去重 ${deduped} · 待复核 ${held}`, ...lines].join('\n')
    },
    { timeoutMs: 300_000 },
  ))

  tools.push(toolBase(
    'memu_private_recall',
    'Retrieve relevant private memories from the library bound to this conversation. Natural queries return short snippets plus a separate lexicon section (up to 2 scene conventions, [lex:termId] references and matchedBy); lexicon concept search also matches meaning/usage without naming the term. Lexicon rows are conventions, not remembered facts. Exact mem- ids (or unique prefixes, optionally .md, no whitespace) read one redacted body page with auto/full. Secret memories remain explicitly readable with disclosure restrictions. Use libraryId only to disambiguate an allowed exact reference, never to widen scope.',
    {
      query: { type: 'string', description: 'Natural-language search, session ID M1 etc., or exact mem- id / unique prefix (optional .md, no whitespace). Required unless action is timeline.' },
      action: { type: 'string', enum: ['search', 'attachment', 'timeline', 'evidence'], description: 'search (default) recalls text. attachment returns verified original image filePath values for an exact memory id. timeline returns an ascending skeleton page (from/to/topic/limit/cursor/includeEvidence). evidence reads one captured raw-evidence row by e- id (redacted).' },
      sha256: { type: 'string', description: 'attachment only: optional 8-64 character SHA256 prefix to select one image linked to this memory; ambiguity is refused.' },
      topK: { type: 'integer', description: 'Search row limit, integer 1..20; default from settings. Exact reads return one entry.' },
      ...recallReadParameters(),
      ...timelineParameters(),
      libraryId: { type: 'string', description: 'Private exact id only: owning library from a returned ref; must be in the allowed library set.' },
    },
    async (args, exec) => {
      args = resolveQuery(exec, args, 'private')
      if (args.action !== undefined && !['search', 'attachment', 'timeline', 'evidence'].includes(args.action)) throw new Error('action must be search, attachment, timeline or evidence')
      if (args.action === 'timeline') {
        const result = timelineRecall({
          exec, scope: 'private', libraryId: args.libraryId ?? null, from: args.from ?? null, to: args.to ?? null,
          topic: args.topic ?? null, limit: args.limit === undefined ? 20 : args.limit, cursor: args.cursor ?? null,
          includeEvidence: args.includeEvidence === true,
        })
        return renderTimeline(result, 'private', useCompact ? exec : null)
      }
      if (args.action === 'evidence') {
        if (typeof args.query !== 'string' || !args.query.trim()) throw new Error('evidence action requires an evidence id in query')
        const record = readEvidenceForTool({ exec, id: args.query, libraryId: args.libraryId ?? null })
        return JSON.stringify({ ...record, usage: 'Original captured evidence (redacted). It is evidence, not a derived memory; respect its context and disclosure boundaries.' })
      }
      if (args.action === 'attachment') {
        if (['topK', 'offset', 'limitChars', 'revision'].some(key => Object.hasOwn(args, key))
          || (args.view !== undefined && args.view !== 'auto')) throw new Error('attachment action does not accept text search or pagination fields')
        const result = resolveMemoryAttachments({ exec, id: args.query, exactId: args.exactId, libraryId: args.libraryId ?? null, sha256: args.sha256 ?? null })
        if (result.attachments.some(item => !item.missing)) {
          touchAccessMany({ libraryId: result.ref.libraryId, ids: [result.ref.id] })
          bumpStats(result.ref.libraryId, 'recalled')
        }
        return JSON.stringify({ ...result, usage: 'Pass filePath directly to the image sending tool. Do not recursively search directories, invent paths or claim to have viewed the pixels.' })
      }
      if (args.sha256 !== undefined) throw new Error('sha256 requires action=attachment')
      const request = parseRecallRequest(args, 'private')
      if (request.exact) {
        const page = readMemoryByRef({ exec, scope: 'private', id: request.query, exactId: request.exactId, libraryId: request.libraryId,
          offset: request.offset, limitChars: request.limitChars, revision: request.revision })
        const rendered = renderMemoryPage(page, request, useCompact ? exec : null)
        if (request.offset === 0) {
          touchAccessMany({ libraryId: page.ref.libraryId, ids: [page.ref.id] })
          bumpStats(page.ref.libraryId, 'recalled')
        }
        return rendered
      }
      const result = await privateRecall({ exec, query: request.query, topK: request.topK, purpose: 'explicit' })
      // Surface a degraded semantic leg on the explicit tool path too; silently
      // returning fewer hits would make a failed backend look like an empty library.
      const warnings = [...(result.errors || []), ...(result.lexiconErrors || [])]
      const warning = warnings.length ? `\n注意：本次召回已降级：${warnings.join('; ')}` : ''
      // Read-only: never materialize a binding/library from a recall header.
      const binding = peekBinding(exec)
      const foreign = (result.libraries || []).filter((id) => id !== binding?.libraryId)
      const header = useCompact ? `私有记忆（domain=${domainOf(binding)}）` : `私有记忆（library=${binding?.libraryId || '?'}, domain=${domainOf(binding)}${foreign.length ? `，跨库=${foreign.join(',')}` : ''}）`
      const lines = [header, ...displayFiles(useCompact ? exec : null, result.files || [], 'private', binding?.libraryId).map((f, i) => formatPrivateItem(f, i + 1, { query: args.query, homeLibraryId: binding?.libraryId || null }))]
      if (result.lexicon?.length) lines.push('lexicon · 场景约定（不是记忆事实）', ...result.lexicon.map(hit => redactSecrets(
        `- [lex:${hit.termId}] ${hit.term}${hit.meaning || hit.usage ? `：${hit.meaning || hit.usage}` : ''} · matchedBy=${hit.matchedBy} · library=${hit.libraryId}`)))
      if (!result.files?.length && !result.lexicon?.length) lines.push('没有命中。')
      return lines.join('\n\n') + warning
    },
    { isConcurrencySafe: () => true },
  ))

  tools.push(toolBase(
    'memu_private_list',
    'List private memory metadata for the library bound to this conversation. When cross-library recall is on, same-domain libraries are included too. Does not return full bodies. Paged: default 50 rows, use offset to continue.',
    {
      limit: { type: 'number', description: 'Rows in this page; default 50, max 200.' },
      offset: { type: 'number', description: '0-based row offset; for the next page pass the last returned offset + count.' },
    },
    async (args, exec) => {
      // A list is a pure read: if the conversation has no binding yet, say so
      // instead of ensureSession() silently creating a placeholder library.
      if (!peekBinding(exec)?.libraryId) return '当前对话没有绑定记忆库。'
      const limit = Math.min(200, Math.max(1, Math.floor(Number(args?.limit) || 50)))
      const offset = Math.max(0, Math.floor(Number(args?.offset) || 0))
      const result = await privateList({ exec, limit, offset })
      const warning = result.warning ? `\n注意：${result.warning}` : ''
      const foreign = (result.libraries || []).filter((library) => library.id !== result.libraryId)
      const scopeNote = foreign.length ? `，跨库=${foreign.map((library) => library.name || library.id).join(',')}` : ''
      const total = Number.isFinite(result.total) ? result.total : (result.files?.length || 0)
      if (!total) return `私有记忆库 ${result.libraryId} 为空${scopeNote}。${warning}`
      const pageEnd = offset + (result.files?.length || 0)
      const lines = [`私有记忆库 ${result.libraryId}（共 ${total} 条，本页 ${offset + 1}-${pageEnd}${scopeNote}）`]
      for (const file of displayFiles(useCompact ? exec : null, result.files, 'private', result.libraryId)) {
        const e = file.entry || {}
        const tag = salientTag(e)
        const when = formatMemoryTime(e)
        const owner = file.libraryId && file.libraryId !== result.libraryId
          ? ` · lib=${file.libraryName || file.libraryId}`
          : ''
        lines.push(`- [${file.name}] ${e.title || file.description || '(untitled)'} · ${e.layer || 'long_term'} · ${e.status || 'active'}${e.marginalized ? ' · marginalized' : ''}${tag ? ` · ${tag}` : ''}${when ? ` · ${when}` : ''}${owner}`)
      }
      const more = pageEnd < total ? `\n还有 ${total - pageEnd} 条：用 offset=${pageEnd} 继续。` : ''
      return redactSecrets(lines.join('\n')) + more + warning
    },
    { isConcurrencySafe: () => true },
  ))

  tools.push(toolBase(
    'memu_private_update',
    'Update supplied fields of a private memory in the bound library. Commitment is patched and keeps omitted subfields. Set clear_commitment=true to remove the commitment and clear open_loop, or clear_commitment_due=true to remove only its deadline. Content changes rewrite the stored body; metadata-only changes stay local. Update the title when needed.',
    {
      id: { type: 'string', required: true, description: 'Memory id or the M-number shown in this session.' },
      content: { type: 'string', description: 'New 50-170 char body.' },
      title: { type: 'string', description: '8-40 chars naming the concrete fact; title is a permanent index, the anchor shows only titles WITHOUT the body. No empty labels. Omit to keep.' },
      tags: { type: 'array', items: { type: 'string' } },
      status: { type: 'string', description: 'active, archived, fragment, suppressed, expired.' },
      layer: { type: 'string', description: 'long_term (promote), short_term (re-arm expiry); must_remember only via remember.' },
      open_loop: { type: 'boolean' },
      clear_commitment: { type: 'boolean', description: 'Remove the commitment and synchronized open_loop flag. Do not also send commitment or clear_commitment_due.' },
      clear_commitment_due: { type: 'boolean', description: 'Explicitly clear commitment.due_at; the host schema cannot express string-or-null. Other supplied commitment fields are patched.' },
      commitment: {
        type: 'object',
        properties: {
          counterparty: { type: 'string' },
          action: { type: 'string' },
          due_at: { type: 'string' },
          status: { type: 'string' },
          closed_by: { type: 'string' },
          evidence_seq: { type: 'integer' },
        },
        additionalProperties: false,
        description: 'Patch commitment; omitted fields keep their values. status=done/cancelled/expired closes it. Use clear_commitment_due to remove a deadline.',
      },
      disclosure: { type: 'string', description: 'can_tell, only_if_asked, never_say.' },
      owner: { type: 'string', description: 'me, us, about_user, about_project.' },
      visibility: { type: 'string', description: 'shared or secret.' },
      confidence: { type: 'number' },
      // Expose provenance and track so callers can correct classification metadata
      // through the same validated update path as the panel.
      source: { type: 'string', description: 'user_said, assistant_said, told, imagined, inferred, tool.' },
      source_kind: { type: 'string', description: 'Same values as source; keep in sync.' },
      speaker_id: { type: 'string', description: 'user, assistant, character:<id>, group:<id>; empty clears.' },
      quote_span: { type: 'object', properties: { seq: { type: 'integer' }, turn: { type: 'integer' }, textHash: { type: 'string' }, ev: { type: 'string' }, quote: { type: 'string' } }, additionalProperties: false, description: 'Source pointer object: seq/turn/textHash or evidence id ev + verbatim quote; omit to keep the existing pointer.' },
      storyline_id: { type: 'string', description: 'Storyline id; empty clears.' },
      branch_id: { type: 'string', description: 'Branch id; empty clears.' },
      known_by: { type: 'array', items: { type: 'string' }, description: 'Character ids; empty clears.' },
      track: { type: 'string', description: 'memory or habit.' },
      attachments: { type: 'array', items: { type: 'object', properties: { sha256: { type: 'string', required: true } }, additionalProperties: false }, description: 'Replace attachment refs with up to 8 SHA256 values received in this conversation; omit to keep, [] clears.' },
      peak: { type: 'boolean', description: 'Flashbulb flag.' },
      mood_valence: { type: 'number', description: '-1..1 retrieval lens; omit keeps.' },
      arousal: { type: 'number', description: '0..1 retrieval lens; omit keeps.' },
      emotion: {
        type: 'object',
        properties: { joy: { type: 'number' }, anger: { type: 'number' }, sorrow: { type: 'number' }, fear: { type: 'number' } },
        additionalProperties: false,
        description: 'Omit to keep; an object replaces the event emotion after normalisation. An all-zero object records a neutral event.',
      },
      dominance: { type: 'number', description: '-1..1; omit keeps.' },
      salient_date: { type: 'string', description: 'MM-DD yearly or YYYY-MM-DD one-off; empty clears.' },
      observed_at: { type: 'string', description: 'ISO scene time for this edit; omit uses conversation sceneTime.' },
      absolute_date: { type: 'string', description: 'YYYY-MM-DD; omit re-derives, empty clears.' },
      valid_from: { type: 'string', description: 'YYYY-MM-DD start; empty clears.' },
      valid_to: { type: 'string', description: 'YYYY-MM-DD end; empty clears.' },
    },
    async (args, exec) => {
      for (const key of ['clear_commitment', 'clear_commitment_due']) {
        if (args[key] !== undefined && typeof args[key] !== 'boolean') throw new Error(key + ' must be boolean')
      }
      let commitment = args.commitment
      if (args.clear_commitment) {
        if (commitment !== undefined || args.clear_commitment_due) throw new Error('clear_commitment cannot be combined with commitment or clear_commitment_due')
        commitment = null
      } else if (args.clear_commitment_due) {
        if (commitment !== undefined && (!commitment || typeof commitment !== 'object' || Array.isArray(commitment))) throw new Error('commitment must be an object when clearing its deadline')
        if (commitment && ['due_at', 'dueAt'].some(key => Object.hasOwn(commitment, key) && commitment[key] !== null)) throw new Error('cannot clear and set commitment deadline together')
        commitment = { ...(commitment || {}), due_at: null }
      }
      const result = await privateUpdate({
        exec, ...writeTarget(exec, args.id), content: args.content, title: args.title, tags: args.tags,
        status: args.status, openLoop: args.open_loop, commitment, disclosure: args.disclosure, confidence: args.confidence,
        layer: args.layer, owner: args.owner, visibility: args.visibility,
        source: args.source, track: args.track, peak: args.peak, attachments: args.attachments,
        sourceKind: args.source_kind, speakerId: args.speaker_id,
        quoteSpan: args.quote_span, storylineId: args.storyline_id,
        branchId: args.branch_id, knownBy: args.known_by,
        moodValence: args.mood_valence, arousal: args.arousal,
        // undefined 就是"省略"，必须原样传下去；换成 null 会把保留变成清除。
        emotion: args.emotion, dominance: args.dominance,
        // Sentinel: absent means "leave the date as it is", '' means "clear it".
        salientDate: args.salient_date,
        observedAt: args.observed_at,
        absoluteDate: args.absolute_date,
        validFrom: args.valid_from,
        validTo: args.valid_to,
      })
      return `已更新 ${displayWrite(useCompact ? exec : null, result).id}: ${result.entry.title} (${result.entry.layer}, ${result.entry.status})`
    },
    { timeoutMs: 180_000 },
  ))

  tools.push(toolBase(
    'memu_private_feedback',
    'Record observed confirmation, denial or irrelevance of a private memory in the bound library. Use only explicit feedback, with a reason; do not infer a verdict from silence or recall alone. Confirm/deny adjust strength; two denials marginalize without deleting or unpinning. A new fact replacing an old one still uses link kind=supersede.',
    {
      id: { type: 'string', required: true, description: 'Memory id in the bound library.' },
      verdict: { type: 'string', required: true, enum: ['confirm', 'deny', 'irrelevant'] },
      reason: { type: 'string', required: true, description: 'Brief evidence of the observed feedback; never invent it.' },
      revision: { type: 'string', description: 'Optional content revision for optimistic concurrency.' },
    },
    (args, exec) => {
      const result = privateFeedback({ exec, ...writeTarget(exec, args.id), verdict: args.verdict, reason: args.reason, expectedRevision: args.revision })
      return `已记录反馈 ${displayWrite(useCompact ? exec : null, result).id}: ${args.verdict} (confirm=${result.entry.feedback.confirm}, deny=${result.entry.feedback.deny}${result.entry.marginalized ? ', marginalized' : ''})`
    },
  ))

  tools.push(toolBase(
    'memu_private_archive',
    'Archive one or several private memories. They stay in the library but are filtered out of normal retrieval. Use ids (1-64) for an explicitly authorised cleanup pass; one failed row does not block the others.',
    {
      id: { type: 'string', description: 'One memory id or unambiguous prefix.' },
      ids: { type: 'array', items: { type: 'string' }, description: 'Batch archive: 1-64 memory ids. Do not send together with id.' },
    },
    async (args, exec) => {
      if (args.id !== undefined && args.ids !== undefined) throw new Error('send either id or ids, not both')
      if (args.ids !== undefined) {
        if (!Array.isArray(args.ids) || args.ids.length < 1 || args.ids.length > 64) throw new Error('ids must contain 1-64 memory ids')
        const ids = []
        const failed = []
        const exactIds = new Set()
        const labels = new Map()
        for (const id of args.ids) {
          try {
            const target = writeTarget(exec, id)
            ids.push(target.id)
            if (target.exactId) {
              exactIds.add(target.id)
              labels.set(target.id, id)
            }
          } catch (error) { failed.push({ id, error: error.message }) }
        }
        const result = ids.length ? await privateArchiveMany({ exec, ids, exactIds,
          expectedScopeGeneration: exactIds.size ? scopeGenerationOf(peekBinding(exec)) : undefined }) : { archived: [], alreadyArchived: [], failed: [] }
        result.failed.push(...failed)
        const lines = [`已归档 ${result.archived.length} 条。`]
        if (result.alreadyArchived.length) lines.push(`已是归档：${result.alreadyArchived.map(id => labels.get(id) ?? id).join(', ')}`)
        if (result.failed.length) lines.push(`未处理 ${result.failed.length} 条：${result.failed.map((item) => `${labels.get(item.id) ?? item.id}（${item.error}）`).join('; ')}`)
        return lines.join('\n')
      }
      if (args.id === undefined) throw new Error('id or ids is required')
      const result = privateArchive({ exec, ...writeTarget(exec, args.id) })
      return `已归档 ${displayWrite(useCompact ? exec : null, result).id}。`
    },
  ))

  tools.push(toolBase(
    'memu_private_unpin',
    'Move a must_remember memory back to long_term as marginalized when its constraint or lasting significance has genuinely changed. Requires a first-person reason of at least 20 characters with evidence of that change; no invented emotional event is needed. Per-conversation quota and cooldown apply. Do not unpin effective constraints just for space or age.',
    {
      id: { type: 'string', required: true },
      reason: { type: 'string', required: true, description: 'First-person reason for letting it go.' },
    },
    async (args, exec) => {
      const result = privateUnpin({ exec, ...writeTarget(exec, args.id), reason: args.reason })
      return `已移出永久记忆并边缘化：${displayWrite(useCompact ? exec : null, result).id}\n${result.entry.marginalReason}`
    },
  ))

  tools.push(toolBase(
    'memu_lexicon_search',
    'Search the ACTIVE lexicon (user-coined slang, memes, triggers and terms) this conversation can see: the bound library plus the global lexicon, and — when cross-library recall is on — other same-domain libraries; archived entries are excluded. Read-only. When a user-coined word or phrase appears and you are not sure what it means, look it up here before asking or guessing; returns term → meaning/usage with short evidence. Hits from outside the bound library are read-only: writing still lands in the bound library.',
    {
      query: { type: 'string', required: true, description: 'The word or phrase to look up. Exact term/alias match first with a bounded fuzzy fallback; short queries work best.' },
    },
    async (args, exec) => {
      // Read-only: never materialize a binding or a library from a lexicon query,
      // same rule as memu_private_recall.
      const binding = peekBinding(exec)
      if (!binding?.libraryId) return '当前对话没有绑定记忆库，无法查询词典。请先初始化或绑定记忆库。'
      const { items, errors } = lexiconSearch(binding, String(args.query || ''))
      const warning = errors.length ? `\n注意：本次词典查询已降级：${errors.join('; ')}` : ''
      // 作用域头：当前库 + 全局（+ 开关打开时的同域库）。同词面只留优先级最高的一份
      // （lexicon-scope 的源序：当前库 → 同域库 → 全局）。
      const foreign = lexiconSources(binding).filter((source) => !source.primary && source.scope === 'private')
      const scopeSuffix = foreign.length ? `，跨库=${foreign.map((source) => source.name || source.libraryId).join(',')}` : ''
      const scopeLabel = `library=${binding.libraryId} + 全局${scopeSuffix}`
      if (!items.length) return `词典（${scopeLabel}）没有命中「${truncate(args.query, 80)}」。${warning}`
      const lines = [`词典命中（${scopeLabel}，${items.length} 条）`]
      for (const [index, hit] of items.entries()) {
        const e = hit?.entry && typeof hit.entry === 'object' ? hit.entry : hit
        const evidence = (Array.isArray(e.evidence) ? e.evidence : []).slice(0, 2)
          .map((item) => String(item?.quote || item?.id || '')).filter(Boolean).join(' / ')
        const home = hit.lexiconScope === 'global'
          ? '   home=全局词典（只读；写入仍落在当前库）'
          : hit.libraryId && hit.libraryId !== binding.libraryId
            ? `   home=${hit.libraryName || hit.libraryId}（跨库只读；写入仍落在当前库）`
            : ''
        lines.push([
          `${index + 1}. [${e.term || '?'}] kind=${e.kind || 'term'} status=${e.status || 'active'}`,
          home,
          `   meaning=${truncate(e.meaning, 300)}`,
          e.usage ? `   usage=${truncate(e.usage, 200)}` : '',
          evidence ? `   evidence=${truncate(evidence, 200)}` : '',
        ].filter(Boolean).join('\n'))
      }
      return redactSecrets(lines.join('\n')) + warning
    },
    { isConcurrencySafe: () => true },
  ))

  tools.push(toolBase(
    'memu_lexicon_propose',
    'Write one lexicon entry (slang / meme / term) for the library bound to this conversation. The entry becomes ACTIVE immediately: there is no pending state and no human review, and it is injected from the next turn. term is the index key, meaning is the explanation. Search first with memu_lexicon_search and propose only what this conversation evidences, one entry per term. Sensitive triggers cannot be created or updated by the model — those stay user-managed. There is no lexicon delete from the model side.',
    {
      term: { type: 'string', required: true, description: 'The index key / title of the entry: short, stable, spelled the way the user actually writes it (normally 1-12 characters, at most a short phrase). Not a sentence and not the explanation — that goes in meaning.' },
      kind: { type: 'string', required: true, description: 'slang, meme, trigger, or term. trigger is rejected here: sensitive triggers are user-managed.' },
      meaning: { type: 'string', required: true, description: 'The explanation of term: what it means in this library, in one or two sentences.' },
      usage: { type: 'string', description: 'When or how the word is used.' },
      aliases: { type: 'array', items: { type: 'string' }, description: 'Alternative spellings or short forms, at most 20.' },
      examples: { type: 'array', items: { type: 'string' }, description: 'Short real quotes from this conversation showing the usage, at most 8. Never invent quotes.' },
      evidence: { type: 'array', items: { type: 'object', properties: { kind: { type: 'string' }, id: { type: 'string' }, quote: { type: 'string' } }, additionalProperties: true }, description: 'Where the meaning came from: short quotes with stable ids only, no full transcripts.' },
      confidence: { type: 'number', description: '0-1; how sure you are of the meaning. Use it honestly — it sets the entry display strength.' },
    },
    async (args, exec) => {
      const binding = peekBinding(exec)
      if (!binding?.libraryId) return '当前对话没有绑定记忆库，无法写入词条。请先初始化或绑定记忆库。'
      const lexicon = await lexiconApi()
      let result
      try {
        result = await lexicon.upsertLexiconTerm({
          libraryId: binding.libraryId,
          term: args.term,
          kind: args.kind,
          meaning: args.meaning,
          usage: args.usage,
          aliases: args.aliases,
          examples: args.examples,
          // 词条继承当前会话的场景身份；没有场景就是空 context（全场景可见）。
          context: binding.memoryContext || {},
          // 领域戳：跨库召回判「同域」靠它（§8.15），与 privateRemember 同一口径。
          domain: domainOf(binding),
          evidence: args.evidence,
          confidence: args.confidence,
          // 来源固定 model-proposal；普通词条直接 active（§2.1），sensitive trigger 由
          // 核心层 typed 拒绝。
          source: 'model-proposal',
        })
      } catch (error) {
        // typed rejection 翻译：sensitive trigger 不允许模型写入是核心层的硬规则，
        // 原始错误码对模型没有行动价值，翻成"该让用户做什么"。
        const code = String(error?.code || '')
        const message = String(error?.message || error)
        if (/sensitive/i.test(code) || (/sensitive/i.test(message) && /trigger/i.test(message))) {
          return '未写入：sensitive trigger 不能由模型写入或修改。这类触发词请让用户在词典页手动添加。'
        }
        throw error
      }
      // 核心返回 { term: 词条对象(含 termId), created, notOwned? }。
      const termLabel = result?.term && typeof result.term === 'object' ? String(result.term.term || args.term) : String(result?.term || args.term)
      if (result?.created === false) {
        // 没新建：要么词条归用户（归档/墓碑/草稿），要么同名 active 词条被原地更新。
        if (result?.notOwned === true) {
          return `未改动：词条「${termLabel}」已归档或归用户管理，模型不能覆盖它。如需恢复或编辑请让用户在词典页操作。`
        }
        return `已更新现有生效词条「${termLabel}」（status=active）；若字段与原来一致则等于没变。sensitive trigger 只能由用户手动管理。`
      }
      return [
        `已写入词条「${termLabel}」（status=active，下一回合起参与注入）。`,
        '词条已自动生效，无需用户审核；sensitive trigger 只能由用户手动添加。',
      ].join('\n')
    },
  ))

  tools.push(toolBase(
    'memu_global_recall',
    'Retrieve cross-session global memories applicable to the current domain. Natural queries return snippets; exact gmem- ids (or unique prefixes, optionally .md, no whitespace) read one redacted body page with auto/full. Global memory stays read-only with existing automatic/domain eligibility.',
    {
      query: { type: 'string', description: 'Natural-language search, session ID M1 etc., or exact gmem- id / unique prefix (optional .md, no whitespace). Required unless action is timeline.' },
      action: { type: 'string', enum: ['search', 'timeline'], description: 'search (default) recalls text. timeline returns an ascending skeleton page (from/to/topic/limit/cursor/includeEvidence).' },
      topK: { type: 'integer', description: 'Search row limit, integer 1..20; default from settings. Exact reads return one entry.' },
      ...recallReadParameters(),
      ...timelineParameters(),
    },
    async (args, exec) => {
      if (args.action !== undefined && !['search', 'timeline'].includes(args.action)) throw new Error('action must be search or timeline')
      if (args.action === 'timeline') {
        const result = timelineRecall({
          exec, scope: 'global', from: args.from ?? null, to: args.to ?? null, topic: args.topic ?? null,
          limit: args.limit === undefined ? 20 : args.limit, cursor: args.cursor ?? null, includeEvidence: false,
        })
        return renderTimeline(result, 'global', useCompact ? exec : null)
      }
      const request = parseRecallRequest(resolveQuery(exec, args, 'global'), 'global')
      if (request.exact) {
        const page = readMemoryByRef({ exec, scope: 'global', id: request.query, exactId: request.exactId,
          offset: request.offset, limitChars: request.limitChars, revision: request.revision })
        const rendered = renderMemoryPage(page, request, useCompact ? exec : null)
        if (request.offset === 0) touchAccessMany({ scope: 'global', ids: [page.ref.id] })
        return rendered
      }
      const result = await globalRecall({ exec, query: request.query, topK: request.topK, purpose: 'explicit' })
      const warning = (result.errors || []).length ? `\n注意：本次召回已降级：${(result.errors || []).join('; ')}` : ''
      if (!result.files?.length) return `全局记忆（domain=${result.domain}）没有命中。${warning}`
      return [
        `全局记忆（domain=${result.domain}）`,
        ...displayFiles(useCompact ? exec : null, result.files, 'global').map((f, i) => formatGlobalItem(f, i + 1, { query: request.query })),
      ].join('\n\n') + warning
    },
    { isConcurrencySafe: () => true },
  ))

  tools.push(toolBase(
    'memu_global_list',
    'List global memory metadata. Global memory is read-only for the main agent.',
    { domain: { type: 'string', description: 'Optional domain filter.' } },
    async (args, exec) => {
      const result = await globalList({ exec, domain: args.domain })
      if (!result.files?.length) return '全局记忆为空。'
      const lines = [`全局记忆（${result.files.length} 条）`]
      for (const file of displayFiles(useCompact ? exec : null, result.files, 'global')) {
        const e = file.entry || {}
        const when = formatMemoryTime(e)
        lines.push(`- [${file.name}] ${e.title || file.description || '(untitled)'} · ${e.domain || 'unknown'} · ${e.status || 'active'}${when ? ` · ${when}` : ''}`)
      }
      return lines.join('\n')
    },
    { isConcurrencySafe: () => true },
  ))

  tools.push(toolBase(
    'memu_status',
    'Show MemU engine, memory library, session binding, and injection status. Use it when memory is unavailable or the user asks what you remember.',
    {},
    async (_args, exec) => {
      const engine = engineStatus()
      // Status is a read: never let answering "what do you remember" create a
      // binding (and potentially a placeholder library) for an unbound chat.
      const binding = peekBinding(exec)
      const settings = getSettings()
      const libraries = listLibraries()
      const library = binding?.libraryId ? getLibrary(binding.libraryId) : null
      const privateIndex = binding?.libraryId ? loadPrivateIndex(binding.libraryId) : { entries: {} }
      const globalIndex = loadGlobalIndex()
      const pinned = Object.values(privateIndex.entries || {}).filter((e) => e.layer === 'must_remember' && e.status !== 'archived').length
      const activeEntries = Object.values(privateIndex.entries || {}).filter((e) => !['archived', 'suppressed', 'expired'].includes(e.status))
      const shortCount = activeEntries.filter((e) => e.layer === 'short_term').length
      const globalCount = Object.keys(globalIndex.entries || {}).filter((id) => ['active'].includes(globalIndex.entries[id].status || 'active')).length
      const health = storageHealth()
      const storageLines = []
      if (health.issues.length > 0) {
        storageLines.push(`storage: ${health.issues.length} unreadable file(s), writes blocked — ${health.issues.map((i) => `${i.file} (${i.code || i.message})`).join('; ')}`)
      }
      if (health.quarantined.length > 0) {
        storageLines.push(`storage: quarantined copies kept — ${health.quarantined.join(', ')}`)
      }
      const recallLines = binding?.lastRecallError
        ? [`recall: degraded at ${binding.lastRecallErrorAt || '?'} — ${binding.lastRecallError}`]
        : []
      // Separates "nothing was written" from "the panes were never told": a write
      // with no heartbeat means no surface is polling; a heartbeat after a write
      // means the write was visible within one beat.
      // 显式报告向量代际缺库，为 no-database 降级提供诊断线索。
      let vectorMissingLine = ''
      try {
        const vectorMissing = getMissingVectorLibraries()
        if (vectorMissing.length) {
          vectorMissingLine = `vector_missing: ${vectorMissing.join(', ')} — semantic recall is local-only for these libraries; a forced vector rebuild (Settings → MemU → 本地向量 · force 切换) will backfill them`
        }
      } catch { }
      let maintenanceLine = ''
      if (binding?.libraryId) {
        try {
          const queue = maintenanceStatus({ libraryId: binding.libraryId })
          const reasons = Object.entries(queue.blockedReasons).map(([reason, count]) => reason + ':' + count).join(', ')
          maintenanceLine = 'maintenance: pending=' + queue.pending + ', deferred=' + queue.deferred + ', blocked=' + queue.blocked + ', inflight=' + queue.inflight + ', retry=' + queue.retry + ', next=' + (queue.nextReviewAt || 'none') + (reasons ? ' (' + reasons + ')' : '')
        } catch (error) { maintenanceLine = 'maintenance: degraded — ' + redactSecrets(String(error?.code || 'ledger unreadable')) }
      }
      const sync = syncActivity()
      const ago = (at) => {
        if (!at) return 'never'
        const seconds = Math.max(0, Math.round((Date.now() - at) / 1000))
        if (seconds < 120) return `${seconds}s ago`
        const minutes = Math.round(seconds / 60)
        return minutes < 120 ? `${minutes}m ago` : `${Math.round(minutes / 60)}h ago`
      }
      const write = sync.lastWrite
      const syncLine = `sync: heartbeat ${ago(sync.lastBeatAt)}, last write ${write ? `${write.kind}${write.libraryId ? `@${write.libraryId}` : ''} ${ago(write.at)}` : 'none since startup'}`
      return [
        `engine: ${engine.status} (recommended ${ENGINE_VERSION}, current ${engine.current?.version || 'none'})`,
        `python: ${engine.current?.python || 'none'}`,
        `tools: ${registrationReport.registered}/${registrationReport.attempted} registered${registrationReport.failures.length ? ` (refused: ${registrationReport.failures.map((failure) => failure.name).join(', ')})` : ''}`,
        `session: ${sessionIdOf(exec) || '?'}`,
        `library: ${library ? `${library.name} (${library.id})` : 'none'}`,
        `domain: ${domainOf(binding)}`,
        `useLibrary=${binding?.useLibrary !== false} useGlobal=${binding?.useGlobal !== false} autoInject=${settings.autoInject}`,
        `private: ${activeEntries.length} active, ${pinned}/${settings.mustRememberCap} pinned`,
        `short_term: ${shortCount} active (ttl ${Number(settings.shortTermTtlHours) || 0}h)`,
        `global: ${globalCount} active`,
        `libraries: ${libraries.length}`,
        ...storageLines,
        ...recallLines,
        ...(maintenanceLine ? [maintenanceLine] : []),
        ...(vectorMissingLine ? [vectorMissingLine] : []),
        syncLine,
        binding?.inbound || binding?.lastInboundOutcome ? `inbound: pending=${binding.inbound?.pending?.length || 0}, logical=${binding.inbound?.clock || 0}, last=${binding.lastInboundOutcome?.reason || 'none'}` : '',
        binding?.lastInboundError ? `inbound_error: ${redactSecrets(binding.lastInboundError)}` : '',
        binding?.lastRecallOutcome ? `recall_outcome: ${binding.lastRecallOutcome.reason}, candidates=${binding.lastRecallOutcome.candidateCount}, injected=${binding.lastRecallOutcome.injectedCount}` : '',
        binding?.lastImageCount ? `image_turn: ${binding.lastImageCount} image(s); pending ${(binding.pendingMedia || []).length}` : '',
        engine.status !== 'ready'
          ? 'warning: engine is not ready; run `npx dsh-memu-memory-setup` or open Settings → MemU.'
          : `injection: smart, privateTopK=${settings.privateTopK}, globalTopK=${settings.globalTopK}`,
      ].join('\n')
    },
    { isConcurrencySafe: () => true },
  ))

  // 整理 worker 的挂载面（private.js 的 fork 兼容）：只挂 WORKER_WRITE_TOOLS +
  // WORKER_READ_TOOLS（记忆读写 + 关联裁决/候选 + 词典检索/写入），不把
  // archive/delete/unpin 这些破坏性工具暴露给一个后台子会话。
  const wanted = Array.isArray(only) && only.length > 0 ? only : null
  const compiled = useCompact ? compactToolDefinitions(tools).map(definition => compileTool(...definition)) : tools
  const usable = compiled.filter((tool) => tool && (!wanted || wanted.includes(tool.name)))
  if (only) {
    registrationReport = reportSaved
    if (usable.length !== wanted.length) {
      try {
        ctx?.logger?.warn?.(`dsh-memu-memory: worker tool mount compiled ${usable.length}/${wanted.length}: ${wanted.join(', ')}`)
      } catch {}
    }
  } else {
    registrationReport.registered = usable.length
    if (registrationReport.failures.length > 0) {
      try {
        ctx?.logger?.warn?.(`dsh-memu-memory: host schema DSL refused ${registrationReport.failures.length} of ${registrationReport.attempted} tools: ${registrationReport.failures.map((failure) => `${failure.name} (${failure.message})`).join('; ')}`)
      } catch {}
    }
  }
  // 每项注册独立 fail-open；宿主拒绝单个工具时，仍保留已成功注册工具的 disposer，
  // 使 worker scope 能完整卸载这些注册。
  const disposers = []
  const attached = []
  const refused = []
  for (const tool of usable) {
    try {
      const dispose = ctx.tools.register(tool)
      disposers.push(typeof dispose === 'function' ? dispose : null)
      attached.push(tool.name)
    } catch (error) {
      refused.push(`${tool.name} (${String(error?.message || error)})`)
      // 全量装载（宿主）才进 registrationReport：memu_status 的 refused 清单要如实反映
      // 编译 + register 两道关都被拒了谁；worker 的按需挂载照旧不碰全局报告。
      if (!only) registrationReport.failures.push({ name: tool.name, message: String(error?.message || error) })
    }
  }
  if (refused.length > 0) {
    if (!only) registrationReport.registered = attached.length
    try {
      ctx?.logger?.warn?.(`dsh-memu-memory: tool mount refused ${refused.length}/${usable.length} at register: ${refused.join('; ')}`)
    } catch {}
  }
  // 返回值仍是可直接调用的 disposer（private.js attachWorkerTools 与宿主装载都这么用），
  // 但附挂结构化名单：attached = 编译 + register 都真正成功的工具名；requested = 请求
  // 名单（宿主全量装载没有 only，为 null）。部分编译/注册失败时调用方据此写活动日志，
  // 不再把 wanted 全量误报成已挂载。
  const disposeAll = () => {
    for (const dispose of disposers) {
      try { dispose?.() } catch {}
    }
  }
  disposeAll.attached = attached
  disposeAll.requested = wanted
  return disposeAll
}

/**
 * 工具规格快照，给无宿主调用方用（MCP server / 移植适配器 / 脚本）。
 *
 * 用一个只收集、不注册的假 ctx 跑一遍 `registerTools`，拿到的就是宿主本来会看到
 * 的那批 defineTool 对象：`name` / `description` / `parameters`（已是 JSON Schema）
 * / `execute(args, exec)`。parameters 需要 toInputSchema 转为标准 JSON Schema；
 * execute 仍依赖真实宿主会话，不能用空 exec 作为 MCP handler。独立进程的记忆
 * 操作从 port-memory.js 导入，作用域由适配器显式提供。
 *
 * 不碰任何既有注册路径；跑完把模块级 `registrationReport` 还原，所以 `memu_status`
 * 的注册清单不会因为「有人问了一次规格」而变。
 */
export function collectToolSpecs({ compact = false } = {}) {
  const saved = registrationReport
  const collected = []
  try {
    registerTools({
      tools: { register: (tool) => { collected.push(tool); return () => {} } },
      logger: { warn() {} },
    }, { compact })
  } finally {
    registrationReport = saved
  }
  return collected
}
