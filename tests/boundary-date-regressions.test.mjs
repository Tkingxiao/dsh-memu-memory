import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-boundary-date-'))
process.env.DSH_HOME = home
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home

const state = await import('../lib/state.js')
const memory = await import('../lib/memory.js')
const rpc = await import('../lib/rpc.js')
const coordination = await import('../lib/coordination-service.js')
const { extractQueryAnchors } = await import('../lib/non-model-rerank.js')
const { classifyQueryType, buildRecallPolicy } = await import('../lib/recall-policy.js')
const { negationPolarity, meaningfulQueryTokens } = await import('../lib/text-retrieval.js')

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
  state.setSessionBinding(sessionId, { useLibrary: true, useGlobal: false, sceneTime: '2026-12-23T12:00:00+08:00' })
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

test('non-string libraryId is rejected and session browseWall stays on its bound library', async () => {
  const a = session('wall-a', { 'mem-a': { title: 'A', content: 'library A private' } })
  const b = session('wall-b', { 'mem-b': { title: 'B', content: 'TOPSECRET-B' } })
  state.updateGlobalIndex(index => {
    index.entries['mem-global-wall-secret'] = {
      id: 'mem-global-wall-secret', title: 'global', content: 'GLOBAL-WALL-SECRET', status: 'active',
      layer: 'long_term', visibility: 'shared', createdAt: '2026-12-20T10:00:00.000Z', updatedAt: '2026-12-20T10:00:00.000Z',
    }
  })
  await assert.rejects(rpc.dispatch({}, 'getMemory', { libraryId: [b.libraryId], id: 'mem-b' }), /libraryId must be a string/)
  await assert.rejects(rpc.dispatch({}, 'addMemory', { libraryId: { id: b.libraryId }, content: 'x' }), /libraryId must be a string/)
  const wall = await rpc.dispatch({}, 'browseWall', { sessionId: a.sessionId })
  assert.ok(wall.items.length > 0)
  assert.ok(wall.items.every(item => item.libraryId === a.libraryId), 'session wall only contains the bound library')
  assert.ok(!wall.items.some(item => String(item.preview).includes('TOPSECRET-B')))
  assert.ok(!wall.items.some(item => item.libraryId === null), 'session wall does not expose the global scope')
  state.updateGlobalIndex(index => { delete index.entries['mem-global-wall-secret'] })
})

test('failed batch mutator leaves no half-applied changes while later writes still commit', async () => {
  const s = session('batch-mut', {
    m1: { title: 'one', content: 'original one' },
    m2: { title: 'two', content: 'original two' },
  })
  let threw = false
  await state.withPrivateIndexBatch(s.libraryId, async (batchToken) => {
    try {
      state.updatePrivateIndex(s.libraryId, index => {
        index.entries.m1.content = 'CHANGED-BEFORE-THROW'
        index.entries.ghost = { title: 'ghost', content: 'ghost', status: 'active', layer: 'long_term' }
        throw new Error('second item failed')
      }, { batchToken })
    } catch { threw = true }
    state.updatePrivateIndex(s.libraryId, index => {
      index.entries.m2.content = 'committed by later item'
    }, { batchToken })
  })
  assert.equal(threw, true)
  const after = state.readPrivateIndex(s.libraryId).entries
  assert.equal(after.m1.content, 'original one')
  assert.equal(after.ghost, undefined)
  assert.equal(after.m2.content, 'committed by later item')
})

test('concurrent batches keep observation flushes paused until the last one ends', async () => {
  const s = session('batch-obs', { m1: { title: 'one', content: 'original one' } })
  let releaseB
  const gate = new Promise(resolve => { releaseB = resolve })
  let bStarted
  const started = new Promise(resolve => { bStarted = resolve })
  const batchB = state.withPrivateIndexBatch(s.libraryId, async (token) => {
    state.stageIndexObservation({ libraryId: s.libraryId, updates: { m1: { accessCount: 5, lastAccessAt: '2026-12-23T00:00:00.000Z' } } })
    assert.equal(state.flushIndexObservations(), 0, 'observation flush must stay paused while another batch is active')
    state.updatePrivateIndex(s.libraryId, index => { index.entries.m1.content = 'updated by B' }, { batchToken: token })
    bStarted()
    await gate
  })
  await state.withPrivateIndexBatch(s.libraryId, async () => {
    await started
  })
  // A has ended while B is still active; flushing now would let B's snapshot
  // overwrite the observation count.
  assert.equal(state.flushIndexObservations(), 0)
  releaseB()
  await batchB
  state.flushIndexObservations()
  const entry = state.readPrivateIndex(s.libraryId).entries.m1
  assert.equal(entry.content, 'updated by B')
  assert.equal(entry.accessCount, 5)
})

test('clearCaches drops pending observations instead of writing them back after restore', () => {
  const s = session('clear-obs', { m1: { title: 'one', content: 'original' } })
  state.stageIndexObservation({ libraryId: s.libraryId, updates: { m1: { accessCount: 7 } } })
  assert.equal(state.readPrivateIndex(s.libraryId).entries.m1.accessCount, 7)
  state.clearCaches()
  assert.equal(state.readPrivateIndex(s.libraryId).entries.m1.accessCount ?? 0, 0)
  assert.equal(state.flushIndexObservations(), 0)
  assert.equal(state.readPrivateIndex(s.libraryId).entries.m1.accessCount ?? 0, 0)
})

test('Chinese date query keeps the normalized date anchor and returns the dated memory', async () => {
  const s = session('date-zh', {
    d1: { title: '2026年11月5日天文馆', content: '2026-11-05 去了天文馆看展', absolute_date: '2026-11-05' },
  })
  state.updateSettings({ relevanceThreshold: 0 })
  assert.deepEqual(extractQueryAnchors('2026年11月5日发生了什么', { dates: ['2026-11-05'] }), ['2026-11-05'])
  const result = await memory.privateRecall({ exec: s.exec, query: '2026年11月5日发生了什么', purpose: 'explicit', topK: 5 })
  assert.equal(result.abstained, false)
  assert.ok(result.files.some(file => file.name === 'd1'))
})

test('ordinary ALL-CAPS words are not exact symbols while real codes still are', () => {
  for (const query of ['WHAT happened', 'WHEN did it happen', 'REMEMBER this']) {
    assert.notEqual(classifyQueryType({ query }), 'exact_symbol')
    assert.deepEqual(extractQueryAnchors(query), [])
  }
  assert.equal(classifyQueryType({ query: 'v2.6.1 怎么回滚' }), 'exact_symbol')
  assert.equal(classifyQueryType({ query: 'ERR_TIMEOUT 是什么' }), 'exact_symbol')
  assert.equal(classifyQueryType({ query: 'ENOENT 怎么处理' }), 'exact_symbol')
  assert.ok(extractQueryAnchors('ERR_TIMEOUT').includes('ERR_TIMEOUT'))
})

test('positive words containing negation glyphs do not trigger negation routing', () => {
  const queries = ['今天天气不错', '特别喜欢香菜', '这两者有什么区别', '类别和级别分别是什么', '别人怎么说', '无锡有什么好玩的']
  for (const query of queries) {
    assert.equal(negationPolarity(query), false, query)
    const policy = buildRecallPolicy({ query, purpose: 'explicit', settings: { adaptiveVectorPolicy: true } })
    assert.equal(policy.type, 'semantic', query)
    assert.equal(policy.useVector, true, query)
  }
  assert.equal(negationPolarity('不要开启自动更新'), true)
  assert.equal(negationPolarity('不发告警'), true)
})

test('two-character content words with 于/里 survive meaningfulQueryTokens', () => {
  assert.ok(meaningfulQueryTokens('于谦是谁').includes('于谦'))
  assert.ok(meaningfulQueryTokens('公里数').includes('公里'))
  assert.ok(meaningfulQueryTokens('里昂').includes('里昂'))
})

test('expired external compaction reservations are pruned on a new begin', () => {
  let clock = 1_000
  const service = coordination.createCoordinationService({ now: () => clock })
  const s = session('coord', {})
  const first = service.beginExternalCompaction(s.sessionId, { leaseMs: 5_000 })
  assert.equal(first.ok, true)
  clock += 6_000
  const second = service.beginExternalCompaction(s.sessionId, { leaseMs: 5_000 })
  assert.equal(second.ok, true)
  assert.equal(service.abortExternalCompaction(first.token).reasonCode, 'reservation-inactive')
  assert.equal(service.abortExternalCompaction(second.token).ok, true)
  service.dispose()
})
