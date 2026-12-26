import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { startEmbeddingWorker } from '../lib/local-embedding-worker.js'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-recall-latency-'))
process.env.DSH_HOME = home
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home

const state = await import('../lib/state.js')
const memory = await import('../lib/memory.js')

test.after(() => {
  try { state.flushState() } catch {}
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

let seq = 0
function session(name) {
  seq += 1
  const cwd = path.join(home, 'ws', `${name}-${seq}`)
  const sessionId = `${name}-${seq}`
  state.ensureSession(sessionId, { cwd, agentPreset: 'rp' })
  return { exec: { agent: { session: { header: { id: sessionId, cwd, agentPreset: 'rp' } } } } }
}

test('adaptive policy skips vector for exact symbols and keeps latency trace free of query text', async () => {
  const { exec } = session('latency-policy')
  await memory.privateRemember({ exec, title: '升级 v2.6.1 说明', content: 'v2.6.1 修复了配置加载问题。' })
  const previous = state.getSettings()
  state.updateSettings({ memoryBackend: 'api', vectorSource: 'local', adaptiveVectorPolicy: true, rerankMode: 'bounded' })
  try {
    const exact = await memory.privateRecall({ exec, query: 'v2.6.1 怎么配置', relevanceThreshold: 0 })
    assert.equal(exact.trace.request.policy.type, 'exact_symbol')
    assert.equal(exact.trace.request.policy.useVector, false)
    assert.equal(exact.recallRoute, 'local')
    assert.ok(exact.trace.latency.entityMs >= 0)
    assert.ok(exact.trace.latency.rerankMs >= 0)
    assert.ok(!JSON.stringify(exact.trace).includes('v2.6.1 怎么配置'), 'trace must not record the query text')

    state.updateSettings({ adaptiveVectorPolicy: false })
    const fixed = await memory.privateRecall({ exec, query: 'v2.6.1 怎么配置', relevanceThreshold: 0 })
    assert.equal(fixed.trace.request.policy.useVector, true)
    assert.ok(['local-fallback', 'managed-vector-rrf', 'local'].includes(fixed.recallRoute))
  } finally {
    state.updateSettings({
      memoryBackend: previous.memoryBackend, vectorSource: previous.vectorSource,
      adaptiveVectorPolicy: previous.adaptiveVectorPolicy,
    })
  }
})

function fakeAdapter() {
  const calls = []
  return {
    calls,
    encode: async (inputs) => {
      calls.push([...inputs])
      return inputs.map((text) => {
        const seed = [...String(text)].reduce((sum, ch) => sum + ch.codePointAt(0), 0)
        return Array.from({ length: 8 }, (_, index) => Math.sin(seed * 0.31 + index) + 0.2)
      })
    },
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = http.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      server.close(error => error ? reject(error) : resolve(port))
    })
  })
}

const TOKEN = 'test-worker-token-0123456789abcdef'
const MODEL = 'bge-small-zh-v1.5@r1+mean-l2-512'

test('access bookkeeping does not bump the recall revision', async () => {
  const { exec } = session('latency-touch')
  const written = await memory.privateRemember({ exec, title: '访问计数不失效缓存', content: '这条记忆用来验证访问计数写入不递增召回修订号。' })
  const libraryId = state.getSessionBinding('latency-touch-' + seq).libraryId
  const before = state.memoryRevision()
  memory.touchAccessMany({ libraryId, ids: [written.id] })
  assert.equal(state.memoryRevision(), before, 'observation-only access writes keep cached recalls valid')
  assert.equal(state.loadPrivateIndex(libraryId).entries[written.id].accessCount, 1)
})

test('query embeddings are cached in memory and document or disabled caches are not', async () => {
  const adapter = fakeAdapter()
  const port = await freePort()
  const worker = await startEmbeddingWorker({
    port, modelDir: home, runtimeDir: home, token: TOKEN, adapter, queryCacheSize: 4,
    manifest: { id: 'bge-small-zh-v1.5', revision: 'r1', protocol: 'mean-l2-512', verified: true, dimension: 8, graph: 'model.onnx', tokenizer: { file: 'tokenizer.json' } },
    logger: { info() {}, warn() {}, error() {}, log() {} },
  })
  const post = (body) => fetch(worker.url, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).then(async response => ({ status: response.status, body: await response.json() }))
  try {
    adapter.calls.length = 0
    const queryBody = { model: MODEL + ':query', input: '部署窗口' }
    const first = await post(queryBody)
    assert.equal(first.status, 200)
    const second = await post(queryBody)
    assert.equal(second.status, 200)
    assert.deepEqual(second.body.data[0].embedding, first.body.data[0].embedding)
    assert.equal(adapter.calls.length, 1, 'second identical query hits the cache')
    await post({ model: MODEL + ':query', input: '另一个问题' })
    assert.equal(adapter.calls.length, 2)
    const docBody = { model: MODEL, input: '部署窗口' }
    await post(docBody)
    await post(docBody)
    assert.equal(adapter.calls.length, 4, 'document embeddings are not cached')
  } finally {
    await worker.close()
  }

  const adapter2 = fakeAdapter()
  const port2 = await freePort()
  const worker2 = await startEmbeddingWorker({
    port: port2, modelDir: home, runtimeDir: home, token: TOKEN, adapter: adapter2, queryCacheSize: 0,
    manifest: { id: 'bge-small-zh-v1.5', revision: 'r1', protocol: 'mean-l2-512', verified: true, dimension: 8, graph: 'model.onnx', tokenizer: { file: 'tokenizer.json' } },
    logger: { info() {}, warn() {}, error() {}, log() {} },
  })
  try {
    adapter2.calls.length = 0
    await fetch(worker2.url, {
      method: 'POST', headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
      body: JSON.stringify({ model: MODEL + ':query', input: '部署窗口' }),
    })
    await fetch(worker2.url, {
      method: 'POST', headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
      body: JSON.stringify({ model: MODEL + ':query', input: '部署窗口' }),
    })
    assert.equal(adapter2.calls.length, 2, 'size 0 disables the query cache')
  } finally {
    await worker2.close()
  }
})
