import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-recall-storage-'))
process.env.DSH_HOME = home
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home

const state = await import('../lib/state.js')
const memory = await import('../lib/memory.js')
const graph = await import('../lib/graph.js')
const { executeReadOnlyReview } = await import('../lib/maintenance-review.js')
const { planLibraryRepair } = await import('../lib/entity-repair.js')
const { buildRecallPolicy } = await import('../lib/recall-policy.js')
const { extractQueryAnchors, rerankCandidates } = await import('../lib/non-model-rerank.js')
const { candidateCovered, planCarryCandidates } = await import('../lib/private.js')
const { meaningfulQueryTokens } = await import('../lib/text-retrieval.js')
const { tokenize: tokenizeV2 } = await import('../lib/tokenizer-v2.js')
const { containmentScore } = await import('../lib/outbound-guard.js')

test.after(() => {
  try { state.flushState() } catch {}
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

let seq = 0
function session(name, entries = {}) {
  seq += 1
  const cwd = path.join(home, `ws-${name}-${seq}`)
  const sessionId = `${name}-${seq}`
  state.ensureSession(sessionId, { cwd, agentPreset: 'rp' })
  const binding = state.setSessionBinding(sessionId, { useLibrary: true, useGlobal: false, sceneTime: '2026-12-23T12:00:00+08:00' })
  const library = state.createLibrary({ name: `${name}-${seq}`, scopeKey: cwd })
  state.setSessionBinding(sessionId, { libraryId: library.id, useLibrary: true, useGlobal: false, sceneTime: '2026-12-23T12:00:00+08:00' })
  if (Object.keys(entries).length) {
    state.updatePrivateIndex(library.id, index => {
      for (const [id, entry] of Object.entries(entries)) {
        index.entries[id] = {
          id, layer: 'long_term', status: 'active', visibility: 'shared', disclosure: 'can_tell',
          createdAt: '2026-12-20T10:00:00.000Z', updatedAt: '2026-12-20T10:00:00.000Z', ...entry,
        }
      }
    })
  }
  return { sessionId, libraryId: library.id, cwd, exec: { agent: { session: { header: { id: sessionId, cwd, agentPreset: 'rp' } } } } }
}

test('chunked llm.stream output parses without newline injection and retry keeps context', async () => {
  state.updateSettings({ reviewModel: 'mock/model', sleepConsolidation: true })
  const seen = []
  const chunked = {
    get(name) {
      if (name !== 'llm') return null
      return {
        async *stream(options) {
          seen.push(options.messages)
          const payload = JSON.stringify({ results: [{ assignedId: 'mem-1', libraryId: 'lib', entryRevision: 'r1', result: 'insufficient_evidence', evidence: [] }] })
          for (let i = 0; i < payload.length; i += 5) yield { type: 'text-delta', index: 0, text: payload.slice(i, i + 5) }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }
    },
  }
  const ok = await executeReadOnlyReview(chunked, {
    sessionId: 's-review', items: [{ assignedId: 'mem-1', libraryId: 'lib', entryRevision: 'r1', title: 'demo' }], evidence: [],
  })
  assert.equal(ok.ok, true)
  assert.equal(ok.results.length, 1)
  assert.equal(seen.length, 1)

  const retrySeen = []
  let attempts = 0
  const retry = {
    get(name) {
      if (name !== 'llm') return null
      return {
        async *stream(options) {
          retrySeen.push(options.messages)
          attempts += 1
          const text = attempts === 1
            ? 'not json at all'
            : JSON.stringify({ results: [{ assignedId: 'mem-1', libraryId: 'lib', entryRevision: 'r1', result: 'keep_open', evidence: [] }] })
          for (let i = 0; i < text.length; i += 4) yield { type: 'text-delta', text: text.slice(i, i + 4) }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }
    },
  }
  const fixed = await executeReadOnlyReview(retry, {
    sessionId: 's-review', items: [{ assignedId: 'mem-1', libraryId: 'lib', entryRevision: 'r1', title: 'demo' }], evidence: [],
  })
  assert.equal(fixed.ok, true)
  assert.equal(retrySeen.length, 2)
  assert.equal(retrySeen[1].length, 1, 'one-shot host input stays a single user message')
  assert.ok(JSON.stringify(retrySeen[1]).includes('mem-1'))
  assert.ok(JSON.stringify(retrySeen[1]).includes('not json at all'))
})

test('observation overlay keeps read-only view frozen with revision', () => {
  const { libraryId } = session('overlay', {
    'm1': { title: '第一', content: '第一段内容' },
    'm2': { title: '第二', content: '第二段内容' },
  })
  const before = state.readPrivateIndex(libraryId)
  assert.equal(Object.isFrozen(before), true)
  assert.ok(state.indexDataRevision(before))
  memory.noteInjected({ libraryId, ids: ['m1'] })
  const during = state.readPrivateIndex(libraryId)
  assert.equal(Object.isFrozen(during), true)
  assert.ok(state.indexDataRevision(during))
  assert.equal(during.entries.m1.injectCount, 1)
  state.flushIndexObservations()
})

test('automatic coverage keeps a two-character entity, rejects noise, and recalls a faded short query', async () => {
  const a = session('coverage', {
    m1: { title: '香菜忌口', content: '用户讨厌香菜，嘱咐以后做菜绝对不要放香菜。' },
  })
  const hit = await memory.privateRecall({ exec: a.exec, query: '今晚我们去吃火锅吧，记得别点香菜就行', purpose: 'automatic', relevanceThreshold: 0 })
  assert.deepEqual(hit.files.map(file => file.name), ['m1'])

  const b = session('noise', { m1: { title: '日常', content: '昨天花了10元买本子，我今天整理了桌面。' } })
  const miss = await memory.privateRecall({ exec: b.exec, query: '我今天花了10块钱买奶茶，顺便问下天气', purpose: 'automatic', relevanceThreshold: 0 })
  assert.deepEqual(miss.files, [])

  const c = session('faded', {
    m1: { title: '猫窝位置', content: '阳台的猫窝放在藤椅旁边', status: 'faded' },
  })
  const faded = await memory.privateRecall({ exec: c.exec, query: '猫窝', purpose: 'explicit' })
  assert.ok(faded.files.some(file => file.name === 'm1'))
})

test('graph entities are soft signals, aliases expand, and decimal dates are not versions', async () => {
  const s = session('entities')
  const lin = graph.maintenanceCreateEntity({ libraryId: s.libraryId, name: '林晚', aliases: ['晚晚'], kind: 'person', status: 'confirmed' })
  graph.maintenanceCreateEntity({ libraryId: s.libraryId, name: '希望', kind: 'person', status: 'confirmed' })
  state.updatePrivateIndex(s.libraryId, index => {
    index.entries.key = { id: 'key', title: '备用钥匙位置', content: '林晚把家里的备用钥匙藏在了玄关花盆底下', layer: 'long_term', status: 'active', links: [{ to: lin.id, kind: 'person', note: '人物备用钥匙关联记录' }] }
    index.entries.fire = { id: 'fire', title: '夏日烟花大会地点', content: '去年夏日烟花大会是在南岸防波堤看的', layer: 'long_term', status: 'active' }
    index.entries.date = { id: 'date', title: '海边夏日烟花', content: '7月15日晚上一起去海边看了夏日烟花大会', layer: 'long_term', status: 'active', absolute_date: '2026-07-15' }
  })
  const alias = await memory.privateRecall({ exec: s.exec, query: '晚晚把家里的备用钥匙藏哪了', purpose: 'explicit' })
  assert.ok(alias.files.some(file => file.name === 'key'))
  assert.equal(alias.abstained, false)
  const verb = await memory.privateRecall({ exec: s.exec, query: '希望还记得夏日烟花大会在哪看的', purpose: 'explicit' })
  assert.ok(verb.files.some(file => file.name === 'fire'))
  assert.equal(verb.abstained, false)
  const policy = buildRecallPolicy({ query: '7.15那天去海边看烟花了吗', settings: state.getSettings(), purpose: 'explicit' })
  assert.equal(policy.type, 'semantic')
  assert.equal(policy.useVector, true)
  const dateRecall = await memory.privateRecall({ exec: s.exec, query: '7.15去海边看了什么', purpose: 'explicit' })
  assert.ok(dateRecall.files.some(file => file.name === 'date'))
})

test('third-person distilled memory covers a carry candidate while archived rows do not', () => {
  const index = { entries: {
    'mem-3p': { id: 'mem-3p', title: '香菜忌口', content: '用户讨厌吃香菜，嘱咐以后做菜不要放香菜。', status: 'active', layer: 'long_term' },
    'mem-arch': { id: 'mem-arch', title: '旧饮食', content: '我不吃香菜也不吃折耳根', status: 'archived', layer: 'long_term' },
  } }
  assert.equal(candidateCovered({ text: '我讨厌吃香菜，以后做菜别放香菜' }, ['mem-3p'], index), true)
  assert.equal(candidateCovered({ text: '父亲周末去图书馆还书' }, ['mem-3p'], { entries: { 'mem-3p': { title: '', content: '父亲周末去图书馆借书' } } }), false)
  const carry = planCarryCandidates([{ text: '我不吃香菜也不吃折耳根', kind: 'rule' }], [], index)
  assert.equal(carry.deferred.length, 1)
})

test('long CJK input does not overflow and email/url redaction stays linear', async () => {
  assert.doesNotThrow(() => tokenizeV2('测试连续中文长文本栈溢出'.repeat(3800)))
  const started = performance.now()
  tokenizeV2('a'.repeat(6000) + '! ' + 'b.c.'.repeat(3000))
  assert.ok(performance.now() - started < 200)
  const { redactSecrets } = await import('../lib/paths.js')
  const t2 = performance.now()
  redactSecrets('https://' + 'a:'.repeat(4500) + 'end')
  assert.ok(performance.now() - t2 < 100)
})

test('relative-date explicit recall and explicit global disclosure work', async () => {
  const s = session('global-explicit', {
    m1: { title: '冬至饺子', content: '冬至吃了韭菜鸡蛋饺子', absolute_date: '2026-12-22' },
    m2: { title: '昨日记录', content: '昨天下午整理了书架', absolute_date: '2026-12-22' },
  })
  state.updateGlobalIndex(index => {
    index.entries.secret = { id: 'secret', title: '口令', content: '启动口令是北极星七号', domain: 'rp', status: 'active', disclosure: 'never_say' }
    index.entries.ask = { id: 'ask', title: '旧伤', content: '林晚左肩旧伤是火灾留下的', domain: 'rp', status: 'active', disclosure: 'only_if_asked' }
  })
  state.setSessionBinding(s.sessionId, { useGlobal: true })
  const relative = await memory.privateRecall({ exec: s.exec, query: '昨天发生了什么', purpose: 'explicit' })
  assert.equal(relative.abstained, false)
  assert.ok(relative.files.length > 0)
  const never = await memory.globalRecall({ exec: s.exec, query: '启动口令是什么', purpose: 'explicit' })
  assert.ok(never.files.some(file => file.name === 'secret'))
  const ask = await memory.globalRecall({ exec: s.exec, query: '林晚左肩旧伤怎么来的', purpose: 'explicit' })
  assert.ok(ask.files.some(file => file.name === 'ask'))
})

test('concurrent write during batch abort survives on disk', async () => {
  const s = session('batch-concurrent')
  let concurrentReturned = false
  await assert.rejects(async () => {
    await state.withPrivateIndexBatch(s.libraryId, async (token) => {
      state.updatePrivateIndex(s.libraryId, index => {
        index.entries.tmp = { id: 'tmp', title: 'tmp', content: 'batch', layer: 'long_term', status: 'active' }
      }, { batchToken: token })
      await new Promise(resolve => setTimeout(resolve, 10))
      state.updatePrivateIndex(s.libraryId, index => {
        index.entries.concurrent = { id: 'concurrent', title: 'concurrent', content: 'unrelated', layer: 'long_term', status: 'active' }
      })
      concurrentReturned = true
      throw new Error('simulated abort')
    })
  }, /simulated abort/)
  assert.equal(concurrentReturned, true)
  assert.ok(state.readPrivateIndex(s.libraryId).entries.concurrent)
  assert.equal(state.readPrivateIndex(s.libraryId).entries.tmp, undefined)
})

test('entity scan, anchors, negation, A-not-A and historical versions stay compatible', async () => {
  const ent = state.createLibrary({ name: 'entity-92', scopeKey: path.join(home, 'ws-ent') })
  for (let i = 1; i <= 92; i += 1) {
    graph.maintenanceCreateEntity({ libraryId: ent.id, name: `人物甲乙丙${String(i).padStart(3, '0')}`, kind: 'person', status: 'confirmed' })
  }
  const plan = planLibraryRepair(ent.id)
  assert.equal(plan.deferred, false)
  assert.equal(plan.partial, false)
  assert.deepEqual(extractQueryAnchors('花了100元买书'), ['100元'])
  assert.deepEqual(extractQueryAnchors('电量剩50%的时候'), ['50%'])
  const reranked = rerankCandidates([
    { name: 'pos', score: 0.80, entry: { title: '饮食记录', content: '做菜很喜欢放香菜' } },
    { name: 'neg', score: 0.79, entry: { title: '饮食禁忌', content: '做菜绝对不要放香菜' } },
  ], { query: '做菜不要放香菜', anchors: [], queryNegated: true, mode: 'bounded', tokens: meaningfulQueryTokens('做菜不要放香菜') })
  assert.equal(reranked.items[0].name, 'neg')
  for (const query of ['你还记不记得我们第一次去海边看烟花', '之前有没有聊过搬去南方的打算', '今天天气不错，适合去上次说的公园吗']) {
    assert.equal(buildRecallPolicy({ query, purpose: 'explicit', settings: state.getSettings() }).type, 'semantic')
  }
  const s = session('historical', {
    old: { title: '旧住址', content: '以前住在老城区梧桐巷12号', status: 'superseded', valid_to: '2026-06-01' },
    now: { title: '现住址', content: '现在搬到了滨海新区星港路88号', status: 'active', supersedes: 'old' },
  })
  const hist = await memory.privateRecall({ exec: s.exec, query: '以前住在老城区哪条巷子', purpose: 'explicit' })
  assert.ok(hist.files.some(file => file.name === 'old'))
})

test('repeated-character draft does not collapse the containment denominator', () => {
  const draft = '哈哈哈哈哈哈哈哈哈哈哈哈哈哈哈哈哈哈哈哈今天天气真不错呀朋友！'
  const secret = '这是一段很长的私密日记记录，今天天气真不错呀朋友，顺便记一下我的私人保险箱密码是北极星998877。'
  assert.ok(containmentScore(draft, secret) < 0.72)
})
