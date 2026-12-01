import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-lexicon-recall-'))
process.env.DSH_HOME = home
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home
const state = await import('../lib/state.js')
// 1.4.6 起默认「按域隔离」（settings.domainIsolation）。本文件的夹具假设
// 「一个文件夹=一个库、只读当前库」，属于 1.4.5 口径下写成的机制用例；域隔离
// 自己的行为见 tests/domain-isolation.test.mjs。
state.updateSettings({ domainIsolation: false })
const lexicon = await import('../lib/lexicon.js')
const scope = await import('../lib/lexicon-scope.js')
const memory = await import('../lib/memory.js')
const inject = await import('../lib/inject.js')
const inbound = await import('../lib/inbound.js')
const paths = await import('../lib/paths.js')
const { dispatch } = await import('../lib/rpc.js')
const { registerTools } = await import('../lib/tools.js')
const { estTokens } = await import('../lib/budget.js')
const { closeLexiconRt, waitForLexiconRt } = await import('../lib/lexicon-rt.js')

test.after(async () => { await closeLexiconRt(); state.flushState(); fs.rmSync(home, { recursive: true, force: true }) })
let serial = 0
function fixture(label, domain = 'coding') {
  const id = `lex-recall-${label}-${++serial}`
  const cwd = path.join(home, id)
  state.updateSettings({ memoryBackend: 'agent', crossLibraryRecall: false, relevanceThreshold: 0,
    injectionTotalTokens: 2000, turnTokens: 640, autoInject: 'per-turn', randomCueChance: 0, habitsInjection: false })
  const original = state.ensureSession(id, { cwd, agentPreset: domain })
  state.setSessionBinding(id, { domainOverride: domain, useGlobal: false, useLibrary: true })
  const binding = () => state.getSessionBinding(id)
  const agent = { session: { header: { id, cwd, origin: 'user', agentPreset: domain }, messages: [] } }
  return { id, cwd, libraryId: original.libraryId, binding, agent, exec: { agent } }
}
const fileFor = libraryId => path.join(home, 'lexicon', `${libraryId}.json`)
function add(f, term, meaning, extra = {}) {
  return lexicon.upsertLexiconTerm({ libraryId: f.libraryId || f, term, meaning, kind: 'term', source: 'user', ...extra }).term
}
function recall(f, query, options) { return scope.recallLexicon(f.binding(), query, options) }
function counts(f, id) { return lexicon.loadLexicon(f.libraryId).terms[id].hitCounts }
function putMemory(f, id, extra = {}) {
  const index = state.loadPrivateIndex(f.libraryId)
  index.entries[id] = { track: 'memory', layer: 'long_term', status: 'active', title: '挫折后沉默',
    content: '上次遇到挫折后沉默了很久。', confidence: 1, strength: 1,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), ...extra }
  state.savePrivateIndex(f.libraryId, index)
}

test('meaning, usage and examples recall concepts without the term or alias appearing', () => {
  const f = fixture('concept')
  const expected = add(f, '破防', '遇到挫折后沉默', { usage: '拒绝继续讨论', examples: ['关机之后独自散步'] })
  for (const query of ['遇到挫折后沉默', '拒绝继续讨论', '关机之后独自散步']) {
    assert.ok(!query.includes(expected.term))
    assert.equal(lexicon.matchLexiconHits(f.libraryId, query, {}).length, 0)
    const result = recall(f, query)
    assert.equal(result.lexicon[0].termId, expected.termId)
    assert.equal(result.lexicon[0].matchedBy, 'recall-bm25')
    assert.equal(result.lexicon[0].ref, `[lex:${expected.termId}]`)
    assert.equal(result.lexicon[0].rrfScore, 1 / 61)
  }
  assert.deepEqual(counts(f, expected.termId), { candidate: 0, injection: 0, query: 0 }, 'retrieval must not book an injection')
})

test('RRF uses k=60, independent <=2 slots, and preserves exact/alias/dice labels', () => {
  const f = fixture('fusion')
  const exact = add(f, '糖刀文学', '明亮开场随后转为悲剧', { aliases: ['糖里藏刀'] })
  for (const [query, matchedBy] of [['糖刀文学', 'exact-term'], ['糖里藏刀', 'exact-alias'], ['糖刀文雪', 'dice']]) {
    const hit = recall(f, query).lexicon.find(hit => hit.termId === exact.termId)
    assert.equal(hit.matchedBy, matchedBy)
    assert.equal(hit.rrfScore, Object.values(hit.ranks).reduce((sum, rank) => sum + 1 / (60 + rank), 0))
  }
  for (const term of ['冷茶', '关窗', '熄灯']) add(f, term, '遇到挫折后沉默')
  assert.equal(recall(f, '遇到挫折后沉默').lexicon.length, 2)
  assert.equal(recall(f, '遇到挫折后沉默').hits.length, 3)
})

test('postings score only candidates; a warm scoped corpus is reused', () => {
  const f = fixture('postings')
  const terms = {}
  for (let i = 0; i < 300; i++) terms[`lex-fixture-${i}`] = { term: `label-${i}`, normalizedTerm: `label${i}`,
    meaning: i === 17 ? 'superconductivity resonance' : `catalogue inventory${i}`, context: {}, status: 'active' }
  paths.writeJson(fileFor(f.libraryId), { version: 1, revision: 1, libraryId: f.libraryId, terms })
  const before = lexicon.lexiconRecallDiagnostics()
  assert.equal(recall(f, 'superconductivity').lexicon[0].termId, 'lex-fixture-17')
  const cold = lexicon.lexiconRecallDiagnostics()
  assert.equal(cold.candidates - before.candidates, 1)
  assert.equal(recall(f, 'superconductivity').lexicon[0].termId, 'lex-fixture-17')
  const warm = lexicon.lexiconRecallDiagnostics()
  assert.equal(warm.conceptBuilds, cold.conceptBuilds)
  assert.ok(warm.concept.hits > cold.concept.hits)
  assert.ok(warm.index.bytes <= warm.index.maxBytes)
  assert.ok(warm.concept.bytes <= warm.concept.maxBytes)
})

test('context/knownBy/status/secret gates precede corpus statistics and all automatic projections', () => {
  const f = fixture('privacy')
  state.setSessionBinding(f.id, { memoryContext: { worldId: 'ours', characterId: 'reader' } })
  const visible = add(f, '破防', '遇到挫折后沉默')
  const original = recall(f, '遇到挫折后沉默').lexicon[0]
  add(f, '世界秘密', '遇到挫折后沉默', { context: { worldId: 'other' } })
  add(f, '角色秘密', '遇到挫折后沉默', { knownBy: ['other-character'] })
  add(f, '不可浮出', '遇到挫折后沉默', { visibility: 'secret' })
  const archived = add(f, '归档词条', '遇到挫折后沉默')
  lexicon.archiveLexiconTerm({ libraryId: f.libraryId, termId: archived.termId })
  const after = recall(f, '遇到挫折后沉默')
  assert.deepEqual(after.lexicon.map(hit => hit.termId), [visible.termId])
  assert.equal(after.lexicon[0].score, original.score, 'hidden rows must not affect df or avgdl')
  const turn = inject.injectLexiconTurn({ binding: f.binding(), sessionId: f.id,
    userTexts: ['世界秘密 角色秘密 不可浮出 遇到挫折后沉默'], tokenBudget: 1000 })
  assert.deepEqual(turn.hits.map(hit => hit.termId), [visible.termId])
  const anchor = inject.buildLexiconAnchor(f.binding()).text
  assert.doesNotMatch(anchor, /世界秘密|角色秘密|不可浮出|归档词条/)
})

test('sensitive automatic hits and anchors expose only the term even through semantic matches', () => {
  const f = fixture('sensitive')
  const markers = ['密义不可泄漏', '私用不可泄漏', '私例不可泄漏', '私证不可泄漏']
  const entry = add(f, '红灯', markers[0], { kind: 'trigger', usage: markers[1], examples: [markers[2]],
    evidence: [{ kind: 'message', id: 'e1', quote: markers[3] }], aliases: ['私别不可泄漏'] })
  for (const query of [markers[0], '红灯']) {
    const result = recall(f, query)
    assert.equal(result.lexicon[0].termId, entry.termId)
    for (const key of ['meaning', 'usage', 'examples', 'aliases', 'evidence', 'context']) assert.ok(!(key in result.lexicon[0]), key)
    for (const marker of markers) assert.ok(!JSON.stringify(result).includes(marker), marker)
    const turn = inject.injectLexiconTurn({ binding: f.binding(), sessionId: f.id, userTexts: [query], tokenBudget: 800 })
    assert.ok(turn.text.includes('红灯'))
    for (const marker of markers) assert.ok(!JSON.stringify(turn).includes(marker), marker)
  }
  const anchor = inject.buildLexiconAnchor(f.binding()).text
  assert.match(anchor, /红灯/)
  for (const marker of markers) assert.ok(!anchor.includes(marker), marker)
  assert.ok(recall(f, markers[0], { automatic: false }).lexicon[0].meaning, 'explicit reads keep their existing authority')
})

test('low-level automatic concept/match APIs do not return sensitive definitions either', () => {
  const f = fixture('low-level-sensitive')
  const term = add(f, '红线', 'sensitive definition marker', { sensitivity: 'sensitive', usage: 'usage marker' })
  add(f, '暗线', 'sensitive definition marker', { visibility: 'secret' })
  const concept = lexicon.lexiconConceptHits(f.libraryId, 'definition', {}, { automatic: true })
  const matched = scope.lexiconMatch(f.binding(), '红线 暗线', { automatic: true }).hits
  for (const hits of [concept, matched]) {
    assert.deepEqual(hits.map(hit => hit.termId), [term.termId])
    assert.equal(JSON.stringify(hits).includes('definition marker'), false)
    assert.equal(JSON.stringify(hits).includes('usage marker'), false)
    assert.ok(!('meaning' in hits[0]))
  }
})

test('legacy trigger sensitivity is enforced in automatic projections and direct renderers', () => {
  const f = fixture('legacy-sensitive')
  const marker = 'legacy sensitive definition must stay private'
  const term = add(f, '旧触发词', marker, { kind: 'trigger' })
  const file = fileFor(f.libraryId)
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  delete raw.terms[term.termId].sensitivity
  paths.writeJson(file, raw)
  const result = recall(f, 'definition')
  assert.deepEqual(result.lexicon.map(hit => hit.termId), [term.termId])
  assert.equal(JSON.stringify(result).includes(marker), false)
  assert.equal(inject.buildLexiconAnchor(f.binding()).text.includes(marker), false)
  assert.equal(lexicon.lexiconTurnLine({ ...raw.terms[term.termId], termId: term.termId }).includes(marker), false)
  assert.equal(JSON.stringify(lexicon.lexiconRecallHit({ ...raw.terms[term.termId], termId: term.termId })).includes(marker), false)
  assert.equal(recall(f, 'definition', { automatic: false }).lexicon[0].meaning, marker)
  assert.equal(lexicon.loadLexicon(f.libraryId).terms[term.termId].meaning, marker)
})

test('native and inbound automatic messages mask sensitive meanings including anchor and account after admission', async () => {
  for (const bridge of [false, true]) {
    const f = fixture(`complete-sensitive-${bridge}`)
    const marker = '这段敏感释义绝不允许自动发出'
    const term = add(f, '暂停词', `safeword ${marker}`, { sensitivity: 'sensitive', usage: `用法${marker}`,
      examples: [`例句${marker}`], evidence: [{ kind: 'message', id: 'ev-sensitive', quote: marker }] })
    const secret = add(f, '不可浮出的词面', 'safeword', { visibility: 'secret' })
    const automatic = await memory.privateRecall({ exec: f.exec, query: 'safeword', purpose: 'automatic' })
    assert.deepEqual(automatic.lexicon.map(hit => hit.termId), [term.termId])
    assert.equal(JSON.stringify(automatic.lexicon).includes(marker), false)
    const handlers = new Map()
    const ctx = { on(event, handler) { handlers.set(event, handler); return () => {} }, logger: { warn() {} } }
    const dispose = inject.registerInjection(ctx)
    const user = { id: `sensitive-${bridge}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'safeword' }] }
    if (bridge) inbound.ingestInboundBatch({ sessionId: f.id, session: f.agent.session, ctx: null,
      batch: { type: inbound.INBOUND_TYPE, version: 1, producer: 'friend-app', batchId: user.id,
        messages: [{ id: user.id, role: 'user', context: {}, content: user.content }] } })
    const out = await inject.injectForStep({ agent: f.agent, decision: { kind: 'enter', messages: bridge ? [] : [user] },
      turn: 1, step: 1, signal: { aborted: false }, log() {}, ctx })
    const plugin = out.messages.filter(message => message.source?.kind === 'plugin:dsh-memu-memory')
    const text = plugin.map(message => message.content.map(block => block.text || '').join('\n')).join('\n')
    assert.match(text, /\[lexicon · 敏感词\]/)
    assert.match(text, /<memory-lexicon>/)
    assert.ok(text.includes(`[lex:${term.termId}]`))
    assert.equal(text.includes(marker), false)
    assert.equal(text.includes('不可浮出的词面'), false)
    assert.equal(JSON.stringify(plugin).includes(secret.termId), false)
    assert.ok(estTokens(text) <= state.getSettings().injectionTotalTokens)
    assert.equal(JSON.stringify(state.getSessionBinding(f.id).pendingInjections).includes(marker), false)
    assert.equal(counts(f, term.termId).injection, 0)
    assert.equal(lexicon.lexiconOnCooldown(f.id, term.termId), false)
    for (const message of out.messages) {
      f.agent.session.messages.push(message)
      await handlers.get('session/event')(f.agent.session, { type: 'user/message', data: message })
    }
    assert.equal(counts(f, term.termId).injection, 1)
    assert.ok(lexicon.lexiconOnCooldown(f.id, term.termId))
    assert.equal(counts(f, secret.termId).candidate, 0)
    assert.equal(counts(f, secret.termId).injection, 0)
    dispose()
  }
})

test('a term matched through different source channels still appears once with private priority', () => {
  const f = fixture('cross-channel-priority')
  state.setSessionBinding(f.id, { useGlobal: true })
  const local = add(f, '同义约定', 'sodium')
  for (let i = 0; i < 14; i++) add(f, `布景${i}`, '同义约定')
  add(lexicon.GLOBAL_LEXICON_ID, '同义约定', 'heterophase', { domain: 'universal' })
  const result = recall(f, '同义约定 heterophase')
  assert.deepEqual(result.hits.map(hit => hit.termId), [local.termId])
})

test('sensitive private surfaces retain normalized source priority after their definition is stripped', () => {
  const f = fixture('sensitive-source-priority')
  state.setSessionBinding(f.id, { useGlobal: true })
  const local = add(f, 'ＡＢＣ', 'sodium private definition', { sensitivity: 'sensitive' })
  add(lexicon.GLOBAL_LEXICON_ID, 'abc', 'trichromaticguard global definition', { domain: 'universal' })
  const result = recall(f, 'ABC trichromaticguard')
  assert.deepEqual(result.hits.map(hit => hit.termId), [local.termId])
  assert.equal(JSON.stringify(result).includes('definition'), false)
})

test('automatic lexicon rendering redacts API-shaped keys before clipping anchor and turn lines', () => {
  const f = fixture('key-render')
  const key = `sk-${'abcdef123456'.repeat(12)}`
  add(f, '配置词', `api_key=${key}`)
  const anchor = inject.buildLexiconAnchor(f.binding()).text
  const turn = inject.injectLexiconTurn({ binding: f.binding(), sessionId: f.id, userTexts: ['配置词'], tokenBudget: 800 }).text
  for (const text of [anchor, turn]) {
    assert.equal(/sk-[A-Za-z0-9_-]{12,}/.test(text), false)
    assert.match(text, /REDACTED/)
  }
})

test('cross-library/global/domain visibility exactly reuses the memory-side source decision', () => {
  const homeLib = fixture('home')
  const peer = fixture('peer')
  const foreign = fixture('foreign', 'rp')
  const disabled = fixture('disabled')
  const a = add(homeLib, '本库词', 'manganese')
  const b = add(peer, '同域词', 'manganese', { domain: 'coding' })
  add(peer, '异域戳', 'manganese', { domain: 'rp' })
  add(foreign, '异域库词', 'manganese')
  add(disabled, '关库词', 'manganese')
  state.setWorkspacePolicy(disabled.cwd, { useLibrary: false })
  const g = add(lexicon.GLOBAL_LEXICON_ID, '全局词', 'manganese', { domain: 'universal' })
  add(lexicon.GLOBAL_LEXICON_ID, '全局异域词', 'manganese', { domain: 'rp' })
  assert.deepEqual(recall(homeLib, 'manganese').hits.map(hit => hit.termId), [a.termId])
  state.setSessionBinding(homeLib.id, { useGlobal: true })
  state.updateSettings({ crossLibraryRecall: true })
  const expectedPrivate = memory.crossLibrarySources(homeLib.binding(), memory.domainOf(homeLib.binding())).map(source => source.libraryId)
  assert.deepEqual(scope.lexiconSources(homeLib.binding()).filter(source => source.scope === 'private').map(source => source.libraryId), expectedPrivate)
  assert.deepEqual(new Set(recall(homeLib, 'manganese').hits.map(hit => hit.termId)), new Set([a.termId, b.termId, g.termId]))
  state.setSessionBinding(homeLib.id, { useLibrary: false })
  assert.deepEqual(recall(homeLib, 'manganese').hits.map(hit => hit.termId), [g.termId])
  state.setSessionBinding(homeLib.id, { useGlobal: false })
  assert.deepEqual(recall(homeLib, 'manganese').hits, [])
})

test('same surface in private and global sources keeps the private convention', () => {
  const f = fixture('priority')
  state.setSessionBinding(f.id, { useGlobal: true })
  const local = add(f, '同名词', 'zirconium convention')
  add(lexicon.GLOBAL_LEXICON_ID, '同名词', 'zirconium convention')
  const hits = recall(f, 'zirconium').hits
  assert.deepEqual(hits.map(hit => [hit.libraryId, hit.termId]), [[f.libraryId, local.termId]])
})

test('privateRecall and memu_private_recall expose an independent lexicon array/section without losing memory slots', async () => {
  const f = fixture('public')
  const term = add(f, '破防', '遇到挫折后沉默')
  putMemory(f, 'mem-evidence')
  const result = await memory.privateRecall({ exec: f.exec, query: '遇到挫折后沉默', topK: 1 })
  assert.equal(result.files[0].name, 'mem-evidence')
  assert.equal(result.lexicon[0].termId, term.termId)
  assert.equal(result.files.length, 1)
  assert.ok(!result.refs.some(ref => ref.id === term.termId))
  const tools = []
  registerTools({ tools: { register(tool) { tools.push(tool) } }, logger: { warn() {} } })
  const rendered = await tools.find(tool => tool.name === 'memu_private_recall').execute({ query: '遇到挫折后沉默' }, f.exec)
  const text = typeof rendered === 'string' ? rendered : JSON.stringify(rendered)
  assert.match(text, /lexicon/)
  assert.ok(text.includes(`[lex:${term.termId}]`))
  assert.match(text, /matchedBy=recall-bm25/)
  assert.match(text, /mem-evidence/)
})

test('unbound explicit-library recall does not widen to global or secret vocabulary', async () => {
  const f = fixture('unbound')
  const visible = add(f, '可见术语', 'palladium')
  add(f, '隐秘术语', 'palladium', { visibility: 'secret' })
  add(lexicon.GLOBAL_LEXICON_ID, '全局越权词', 'palladium')
  const result = await memory.privateRecall({ libraryId: f.libraryId, query: 'palladium' })
  assert.deepEqual(result.lexicon.map(hit => hit.termId), [visible.termId])
})

test('a lexicon-only query is returned by the existing recall tool even when memories do not match', async () => {
  const f = fixture('lexicon-only')
  const term = add(f, '破防', '遇到挫折后沉默')
  const tools = []
  registerTools({ tools: { register(tool) { tools.push(tool) } }, logger: { warn() {} } })
  const rendered = await tools.find(tool => tool.name === 'memu_private_recall').execute({ query: '遇到挫折后沉默' }, f.exec)
  const text = typeof rendered === 'string' ? rendered : JSON.stringify(rendered)
  assert.ok(text.includes(`[lex:${term.termId}]`))
  assert.doesNotMatch(text, /没有命中/)
})

test('cached concept views switch with context and honor legacy top-level knownBy', () => {
  const f = fixture('context-cache')
  const publicTerm = add(f, '公共词', 'iridium')
  const hidden = add(f, '私知词', 'iridium')
  const file = fileFor(f.libraryId)
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  raw.terms[hidden.termId].knownBy = ['owner']
  raw.terms[hidden.termId].context = {}
  paths.writeJson(file, raw)
  state.setSessionBinding(f.id, { memoryContext: { characterId: 'reader' } })
  assert.deepEqual(recall(f, 'iridium').hits.map(hit => hit.termId), [publicTerm.termId])
  state.setSessionBinding(f.id, { memoryContext: { characterId: 'owner' } })
  assert.equal(recall(f, 'iridium').hits.length, 2)
  state.setSessionBinding(f.id, { memoryContext: { characterId: 'reader' } })
  assert.deepEqual(recall(f, 'iridium').hits.map(hit => hit.termId), [publicTerm.termId])
  assert.doesNotMatch(inject.buildLexiconAnchor(f.binding()).text, /私知词/)
})

test('cached explicit views cannot bypass later sensitive or secret changes in automatic reads', () => {
  const f = fixture('cached-privacy-change')
  const meaning = 'cadmium definition marker'
  const term = add(f, '缓存约定', meaning)
  assert.equal(recall(f, 'cadmium').lexicon[0].meaning, meaning)
  add(f, term.term, meaning, { sensitivity: 'sensitive' })
  assert.equal(recall(f, 'cadmium', { automatic: false }).lexicon[0].meaning, meaning)
  const automatic = recall(f, 'cadmium')
  assert.equal(automatic.lexicon[0].termId, term.termId)
  assert.equal(JSON.stringify(automatic).includes(meaning), false)
  add(f, term.term, meaning, { sensitivity: 'sensitive', visibility: 'secret' })
  assert.equal(recall(f, 'cadmium', { automatic: false }).lexicon[0].meaning, meaning)
  assert.deepEqual(recall(f, 'cadmium').hits, [])
  assert.deepEqual(scope.lexiconMatch(f.binding(), term.term, { automatic: true }).hits, [])
  assert.equal(inject.buildLexiconAnchor(f.binding()).text.includes(term.term), false)
})

test('full lexicon block fits every supplied budget; proposals do not consume cooldown/accounting', () => {
  const f = fixture('budget')
  const term = add(f, '破防', '遇到挫折后沉默')
  for (let budget = 0; budget <= 220; budget++) {
    const turn = inject.injectLexiconTurn({ binding: f.binding(), sessionId: f.id, userTexts: ['遇到挫折后沉默'], tokenBudget: budget })
    assert.ok(estTokens(turn.text) <= budget, `${estTokens(turn.text)} > ${budget}`)
    assert.equal(turn.selected.length, turn.text ? 1 : 0)
  }
  assert.deepEqual(counts(f, term.termId), { candidate: 0, injection: 0, query: 0 })
  assert.equal(lexicon.lexiconOnCooldown(f.id, term.termId), false)
  const accepted = inject.injectLexiconTurn({ binding: f.binding(), sessionId: f.id, userTexts: ['遇到挫折后沉默'], tokenBudget: 800 })
  inject.commitLexiconTurn({ libraryId: f.libraryId, sessionId: f.id, hits: accepted.hits, selected: accepted.selected, turn: 12 })
  assert.deepEqual(counts(f, term.termId), { candidate: 1, injection: 1, query: 0 })
  assert.equal(inject.injectLexiconTurn({ binding: f.binding(), sessionId: f.id, userTexts: ['遇到挫折后沉默'], tokenBudget: 800 }).text, '')
})

test('lexicon anchors fit the complete budget for every cap, with normal and sensitive rows', () => {
  const f = fixture('anchor-budget')
  for (let i = 0; i < 8; i++) add(f, `普通约定${i}`, 'meaning '.repeat(18))
  for (let i = 0; i < 2; i++) add(f, `敏感约定${i}`, 'definition stays private', { sensitivity: 'sensitive' })
  for (let cap = 0; cap <= 300; cap++) {
    const text = inject.buildLexiconAnchor(f.binding(), f.id, cap).text
    assert.ok(estTokens(text) <= cap, `${estTokens(text)} > ${cap}`)
    assert.equal(text.includes('definition stays private'), false)
  }
})

test('an unadmitted lexicon proposal releases shared tokens; accepted retries and duplicate events charge once', async () => {
  const f = fixture('admission-retry')
  state.setSessionBinding(f.id, { anchorPushed: true })
  const term = add(f, '冷茶', 'indium')
  const handlers = new Map()
  const ctx = { on(event, handler) { handlers.set(event, handler); return () => {} }, logger: { warn() {} } }
  const dispose = inject.registerInjection(ctx)
  try {
    const user = { id: 'retry-lexicon-user', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'indium' }] }
    const run = () => inject.injectForStep({ agent: f.agent, decision: { kind: 'enter', messages: [user] },
      turn: 1, step: 1, signal: { aborted: false }, ctx })
    const first = await run()
    assert.ok(first.messages.some(message => message.content.some(block => block.text?.includes(`[lex:${term.termId}]`))))
    assert.ok(inject.injectionTokenDiagnostics(f.id, 1).estimated > 0)
    assert.equal(inject.injectionTokenDiagnostics(f.id, 1).admittedEstimated, 0)
    assert.equal(counts(f, term.termId).candidate, 0)
    await handlers.get('session/event')(f.agent.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'error' } } })
    assert.equal(inject.injectionTokenDiagnostics(f.id, 1).estimated, 0)
    assert.equal(counts(f, term.termId).injection, 0)
    assert.equal(lexicon.lexiconOnCooldown(f.id, term.termId), false)
    const retry = await run()
    const plugin = retry.messages.filter(message => message.source?.kind === 'plugin:dsh-memu-memory')
    assert.ok(plugin.some(message => message.content.some(block => block.text?.includes(`[lex:${term.termId}]`))))
    for (const message of retry.messages) {
      f.agent.session.messages.push(message)
      await handlers.get('session/event')(f.agent.session, { type: 'user/message', data: message })
    }
    const admitted = inject.injectionTokenDiagnostics(f.id, 1)
    assert.equal(admitted.estimated, admitted.admittedEstimated)
    assert.ok(admitted.estimated <= state.getSettings().injectionTotalTokens)
    assert.deepEqual(counts(f, term.termId), { candidate: 1, injection: 1, query: 0 })
    for (const message of plugin) await handlers.get('session/event')(f.agent.session, { type: 'user/message', data: message })
    assert.equal(inject.injectionTokenDiagnostics(f.id, 1).estimated, admitted.estimated)
    assert.deepEqual(counts(f, term.termId), { candidate: 1, injection: 1, query: 0 })
    await handlers.get('session/event')(f.agent.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'error' } } })
    assert.equal(inject.injectionTokenDiagnostics(f.id, 1).estimated, admitted.estimated)
    assert.equal(counts(f, term.termId).injection, 1)
    assert.ok(lexicon.lexiconOnCooldown(f.id, term.termId))
  } finally { dispose() }
})

test('two slots are shared by admitted batches in the same host turn, even with different terms', () => {
  const f = fixture('turn-slots')
  for (const [term, meaning] of [['破防', 'tungsten'], ['冷茶', 'tungsten'], ['关窗', 'vanadium']]) add(f, term, meaning)
  const first = inject.injectLexiconTurn({ binding: f.binding(), sessionId: f.id, userTexts: ['tungsten'], tokenBudget: 800, turn: 9 })
  assert.equal(first.selected.length, 2)
  inject.commitLexiconTurn({ libraryId: f.libraryId, sessionId: f.id, ...first, turn: 9 })
  const second = inject.injectLexiconTurn({ binding: f.binding(), sessionId: f.id, userTexts: ['vanadium'], tokenBudget: 800, turn: 9 })
  assert.equal(second.selected.length, 0)
  assert.equal(inject.injectLexiconTurn({ binding: f.binding(), sessionId: f.id, userTexts: ['vanadium'], tokenBudget: 800, turn: 10 }).selected.length, 1)
})

test('native and inbound injection share the nominal total and account only on actual host admission', async () => {
  for (const bridge of [false, true]) {
    const f = fixture(`host-${bridge}`)
    state.updateSettings({ injectionTotalTokens: 550, turnTokens: 240 })
    state.setSessionBinding(f.id, { anchorPushed: true })
    const term = add(f, '破防', '遇到挫折后沉默')
    putMemory(f, 'mem-host-evidence')
    const handlers = new Map()
    const ctx = { on(event, handler) { handlers.set(event, handler); return () => {} }, logger: { warn() {} } }
    const dispose = inject.registerInjection(ctx)
    const user = { id: `u-${f.id}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '遇到挫折后沉默' }] }
    if (bridge) inbound.ingestInboundBatch({ sessionId: f.id, session: f.agent.session, ctx: null,
      batch: { type: inbound.INBOUND_TYPE, version: 1, producer: 'friend-app', batchId: f.id,
        messages: [{ id: user.id, role: 'user', context: {}, content: user.content }] } })
    const decision = await inject.injectForStep({ agent: f.agent, decision: { kind: 'enter', messages: bridge ? [] : [user] },
      turn: 1, step: 1, signal: { aborted: false }, log() {}, ctx })
    const messages = decision.messages.filter(message => message.source?.kind === 'plugin:dsh-memu-memory')
    const text = messages.map(message => message.content.map(block => block.text || '').join('\n')).join('\n')
    assert.match(text, /<memory-lexicon>/)
    assert.ok(text.includes(`[lex:${term.termId}]`))
    assert.ok(estTokens(text) <= 550)
    assert.equal(counts(f, term.termId).injection, 0)
    for (const message of decision.messages) {
      f.agent.session.messages.push(message)
      await handlers.get('session/event')(f.agent.session, { type: 'user/message', data: message })
    }
    assert.equal(counts(f, term.termId).injection, 1)
    assert.ok(inject.injectionTokenDiagnostics(f.id, 1).estimated <= 550)
    dispose()
  }
})

test('domain RPC filters/counts share single/all aggregation and preserve source library routing', async () => {
  const f = fixture('domains')
  add(f, '私有编码', 'cobalt', { domain: ' ＣＯＤＩＮＧ ' })
  add(f, '旧词未戳', 'cobalt')
  const archived = add(f, '归档剧情', 'cobalt', { domain: 'rp' })
  lexicon.archiveLexiconTerm({ libraryId: f.libraryId, termId: archived.termId })
  const g = add(lexicon.GLOBAL_LEXICON_ID, '全局编码独有', 'cobalt', { domain: 'coding' })
  const single = await dispatch({}, 'lexiconList', { libraryId: f.libraryId, domain: ' CODING ' })
  assert.equal(single.domain, 'coding')
  assert.deepEqual(single.items.map(item => item.term), ['私有编码'])
  assert.deepEqual(single.domains, ['coding', 'general', 'rp'])
  assert.deepEqual(single.domainCounts, { coding: 1, general: 1, rp: 0 })
  assert.equal(single.counts.term, 1)
  const all = await dispatch({}, 'lexiconList', { libraryId: 'all', domain: 'coding', q: 'cobalt' })
  assert.ok(all.items.every(item => item.domain === 'coding'))
  assert.ok(all.items.some(item => item.id === g.termId && item.libraryId === 'global'))
  assert.ok(all.items.some(item => item.libraryId === f.libraryId))
  const archivedView = await dispatch({}, 'lexiconList', { libraryId: f.libraryId, domain: 'rp', status: 'archived' })
  assert.equal(archivedView.total, 1)
})

test('native admission followed by another inbound batch shares the same two lexicon slots', async () => {
  const f = fixture('host-shared-slots')
  state.setSessionBinding(f.id, { anchorPushed: true })
  for (const [term, meaning] of [['冷茶', 'tungsten'], ['关窗', 'tungsten'], ['熄灯', 'vanadium']]) add(f, term, meaning)
  const handlers = new Map()
  const ctx = { on(event, handler) { handlers.set(event, handler); return () => {} }, logger: { warn() {} } }
  const dispose = inject.registerInjection(ctx)
  const user = { id: 'native-slots', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'tungsten' }] }
  const run = (decision, step) => inject.injectForStep({ agent: f.agent, decision, turn: 1, step,
    signal: { aborted: false }, log() {}, ctx })
  const first = await run({ kind: 'enter', messages: [user] }, 1)
  const textOf = decision => decision.messages.filter(message => message.source?.kind === 'plugin:dsh-memu-memory')
    .map(message => message.content.map(block => block.text || '').join('\n')).join('\n')
  assert.match(textOf(first), /<memory-lexicon>/)
  for (const message of first.messages) {
    f.agent.session.messages.push(message)
    await handlers.get('session/event')(f.agent.session, { type: 'user/message', data: message })
  }
  assert.equal(Object.values(lexicon.loadLexicon(f.libraryId).terms).reduce((n, entry) => n + entry.hitCounts.injection, 0), 2)
  inbound.ingestInboundBatch({ sessionId: f.id, session: f.agent.session, ctx: null,
    batch: { type: inbound.INBOUND_TYPE, version: 1, producer: 'friend-app', batchId: 'after-native',
      messages: [{ id: 'after-native-user', role: 'user', context: {}, content: [{ type: 'text', text: 'vanadium' }] }] } })
  const second = await run({ kind: 'enter', messages: [] }, 2)
  assert.doesNotMatch(textOf(second), /<memory-lexicon>/)
  assert.ok(inject.injectionTokenDiagnostics(f.id, 1).estimated <= 2000)
  dispose()
})

test('cache invalidation observes writes, archives, same-length external replacements and corruption', () => {
  const f = fixture('invalidation')
  const term = add(f, '破防', 'niobium')
  assert.equal(recall(f, 'niobium').lexicon[0].termId, term.termId)
  const before = lexicon.lexiconRecallDiagnostics().invalidations
  add(f, '破防', 'hafnium')
  assert.equal(recall(f, 'niobium').hits.length, 0)
  assert.equal(recall(f, 'hafnium').lexicon[0].termId, term.termId)
  const file = fileFor(f.libraryId)
  const originalStat = fs.statSync(file)
  const raw = fs.readFileSync(file, 'utf8')
  fs.writeFileSync(file, raw.replace('hafnium', 'rhenium'), 'utf8')
  fs.utimesSync(file, originalStat.atime, originalStat.mtime)
  assert.equal(recall(f, 'hafnium').hits.length, 0)
  assert.equal(recall(f, 'rhenium').lexicon[0].termId, term.termId)
  lexicon.archiveLexiconTerm({ libraryId: f.libraryId, termId: term.termId })
  assert.equal(recall(f, 'rhenium').hits.length, 0)
  assert.ok(lexicon.lexiconRecallDiagnostics().invalidations > before)
  fs.writeFileSync(file, '{invalid json')
  assert.throws(() => recall(f, 'rhenium'), error => /^LEXICON_/.test(error.code))
  assert.throws(() => recall(f, 'rhenium'), error => /^LEXICON_/.test(error.code))
  assert.ok(lexicon.lexiconRecallDiagnostics().readFailures >= 2)
})

test('relative data homes use absolute cache identity when the working directory changes', () => {
  const cwd = process.cwd()
  const oldHomes = Object.fromEntries(['DSH_HOME', 'DSH_MEMU_HOME', 'DSH_MEMU_MEMORY_HOME'].map(key => [key, process.env[key]]))
  const roots = ['relative-a', 'relative-b'].map(name => path.join(home, name))
  for (const [i, root] of roots.entries()) {
    const directory = path.join(root, 'relative-home', 'lexicon')
    fs.mkdirSync(directory, { recursive: true })
    paths.writeJson(path.join(directory, 'relative-book.json'), { version: 1, revision: 1, terms: {
      [`lex-relative-${i}`]: { term: `相对约定${i}`, normalizedTerm: `相对约定${i}`, status: 'active', context: {}, meaning: 'copperguard' },
    } })
  }
  const read = () => lexicon.lexiconConceptHits('relative-book', 'copperguard', {}, { scopeKey: 'cwd-isolation' })
  try {
    for (const key of Object.keys(oldHomes)) process.env[key] = 'relative-home'
    process.chdir(roots[0])
    assert.deepEqual(read().map(hit => hit.termId), ['lex-relative-0'])
    process.chdir(roots[1])
    assert.deepEqual(read().map(hit => hit.termId), ['lex-relative-1'])
    const before = lexicon.lexiconRecallDiagnostics()
    process.chdir(roots[0])
    assert.deepEqual(read().map(hit => hit.termId), ['lex-relative-0'])
    assert.equal(lexicon.lexiconRecallDiagnostics().builds, before.builds, 'the first absolute file remains independently cached')
  } finally {
    process.chdir(cwd)
    for (const [key, value] of Object.entries(oldHomes)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('the former oversized corpus streams fallback and uses compact persistent postings after a worker build', async () => {
  const f = fixture('oversized-corpus')
  const terms = {}
  for (let i = 0; i < 900; i++) {
    const tokens = Array.from({ length: 220 }, (_, j) => `v${i.toString(36)}x${j.toString(36)}`)
    const term = `大库约定${i}`
    terms[`lex-large-${i}`] = { term, normalizedTerm: lexicon.normalizeLexeme(term), status: 'active', context: {},
      meaning: tokens.slice(0, 60).join(' '), usage: tokens.slice(60, 100).join(' '),
      examples: Array.from({ length: 5 }, (_, j) => tokens.slice(100 + 24 * j, 124 + 24 * j).join(' ')) }
  }
  paths.writeJson(fileFor(f.libraryId), { version: 1, revision: 1, terms })
  const before = lexicon.lexiconRecallDiagnostics()
  const rssBefore = process.memoryUsage().rss
  assert.equal(recall(f, 'v0x0').lexicon[0].termId, 'lex-large-0')
  const first = lexicon.lexiconRecallDiagnostics()
  assert.equal(first.concept.maxBytes, 8 * 1024 * 1024)
  assert.equal(first.index.maxBytes, 64 * 1024 * 1024)
  assert.equal(first.rt.builds, before.rt.builds, 'a synchronous query cannot build persistent postings')
  assert.ok(first.largestConceptBytes < first.concept.maxBytes, 'the old complete corpus is no longer retained')
  const expected = recall(f, 'v0x0').lexicon.map(hit => [hit.termId, hit.score])
  await waitForLexiconRt({ timeoutMs: 60000 })
  const previousMode = process.env.DSH_MEMU_RT_INDEX
  process.env.DSH_MEMU_RT_INDEX = 'on'
  try {
    const indexedBefore = lexicon.lexiconRecallDiagnostics()
    assert.deepEqual(recall(f, 'v0x0').lexicon.map(hit => [hit.termId, hit.score]), expected)
    const indexedAfter = lexicon.lexiconRecallDiagnostics()
    assert.equal(indexedAfter.rt.rtQueries, indexedBefore.rt.rtQueries + 1)
    assert.ok(indexedAfter.rt.postingsVisited - indexedBefore.rt.postingsVisited < 900)
  } finally {
    if (previousMode === undefined) delete process.env.DSH_MEMU_RT_INDEX
    else process.env.DSH_MEMU_RT_INDEX = previousMode
  }
  const second = lexicon.lexiconRecallDiagnostics()
  assert.ok(second.concept.bytes <= second.concept.maxBytes)
  console.info(JSON.stringify({ case: 'lexicon-former-oversized-persistent', rows: 900, tokensPerRow: 220,
    largestViewEstimatedBytes: second.largestConceptBytes,
    derivedCacheEstimatedBytes: second.rt.derivedEstimatedBytes, derivedCacheCapBytes: second.rt.derivedCacheCapBytes,
    truthSnapshotEstimatedBytes: second.index.bytes, truthSnapshotCapBytes: second.index.maxBytes,
    processRssBefore: rssBefore, processRssAfter: process.memoryUsage().rss }))
})

test('failed primary lexicon never becomes a successful empty read or blocks memory results', async () => {
  const f = fixture('fail-open')
  putMemory(f, 'mem-survives')
  add(f, '破防', '遇到挫折后沉默')
  fs.writeFileSync(fileFor(f.libraryId), '{invalid json')
  const warnings = []
  paths.setWarnSink(message => warnings.push(message))
  const result = await memory.privateRecall({ exec: f.exec, query: '遇到挫折后沉默' })
  assert.equal(result.files[0].name, 'mem-survives')
  assert.deepEqual(result.lexicon, [])
  assert.ok(result.lexiconErrors.length)
  assert.match(state.getSessionBinding(f.id).lastRecallError, /lexicon/)
  assert.ok(warnings.some(message => /lexicon/.test(message)))
  paths.setWarnSink(null)
})

test('auxiliary corrupt lexicon reports degradation while preserving a healthy primary hit', () => {
  const f = fixture('aux-primary')
  const peer = fixture('aux-broken')
  const term = add(f, '破防', 'ytterbium')
  add(peer, '坏词', 'ytterbium')
  fs.writeFileSync(fileFor(peer.libraryId), '{invalid json')
  state.updateSettings({ crossLibraryRecall: true })
  const result = recall(f, 'ytterbium')
  assert.equal(result.lexicon[0].termId, term.termId)
  assert.ok(result.errors.some(error => error.includes(peer.libraryId)))
})

test('cooldown storage is bounded even when every session remains active', () => {
  for (let i = 0; i < 540; i++) lexicon.lexiconMarkInjected(`bounded-session-${i}`, [`term-${i}`], Date.now(), { turn: 1 })
  assert.ok(lexicon.lexiconCooldownStore.size <= 512)
  lexicon.lexiconMarkInjected('bounded-many-terms', Array.from({ length: 600 }, (_, i) => `term-${i}`))
  assert.ok(lexicon.lexiconCooldownStore.get('bounded-many-terms').size <= 512)
})
