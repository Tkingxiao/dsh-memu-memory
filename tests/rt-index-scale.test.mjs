import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { Session } from 'node:inspector'
import { performance } from 'node:perf_hooks'
import { bm25 } from '../lib/text-retrieval.js'
import { createRtIndex, clearRtIndexCaches, rtIndexCacheStats, indexLocation } from '../lib/rt-index/reader.js'

const provenance = () => Object.fromEntries(['reader.js', 'builder.js', 'manifest.js', 'format.js'].map(name =>
  [name, crypto.createHash('sha256').update(fs.readFileSync(new URL(`../lib/rt-index/${name}`, import.meta.url))).digest('hex')]))

async function profileQueries(run) {
  const session = new Session()
  session.connect()
  const post = (method, params = {}) => new Promise((resolve, reject) => session.post(method, params,
    (error, value) => error ? reject(error) : resolve(value)))
  const calls = {}
  const originals = new Map()
  let profile
  try {
    await post('Profiler.enable')
    await post('Profiler.setSamplingInterval', { interval: 100 })
    await post('Profiler.start')
    for (const name of ['lstatSync', 'openSync', 'readSync', 'closeSync']) {
      const original = fs[name]
      originals.set(name, original)
      calls[name] = { calls: 0, ms: 0 }
      fs[name] = function (...args) {
        const start = performance.now()
        try { return Reflect.apply(original, this, args) } finally {
          calls[name].calls++
          calls[name].ms += performance.now() - start
        }
      }
    }
    for (let i = 0; i < 9; i++) run()
    ;({ profile } = await post('Profiler.stop'))
  } finally {
    for (const [name, original] of originals) fs[name] = original
    session.disconnect()
  }
  const nodes = new Map(profile.nodes.map(node => [node.id, node.callFrame]))
  const sampled = new Map()
  for (let i = 0; i < profile.samples.length; i++) {
    const frame = nodes.get(profile.samples[i])
    const key = `${frame.functionName || '(anonymous)'} ${frame.url}:${frame.lineNumber + 1}`
    sampled.set(key, (sampled.get(key) || 0) + profile.timeDeltas[i] / 1000)
  }
  return { samples: 9, synchronousFs: calls,
    cpuSelf: [...sampled].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([frame, ms]) => ({ frame, ms })) }
}

// Opt in explicitly: this is a foundation benchmark, not an end-to-end recall claim.
const count = Number(process.env.DSH_MEMU_RT_SCALE_COUNT || 0)
test('bounded streaming foundation at the explicitly requested corpus size', { skip: !count, timeout: 600000 }, async t => {
  const sourceProvenance = provenance()
  assert.ok(Number.isSafeInteger(count) && count >= 100 && count <= 100000)
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dmm-rt-scale-'))
  t.after(() => { clearRtIndexCaches(); fs.rmSync(directory, { recursive: true, force: true }) })
  const options = { directory, libraryId: 'foundation-scale', mode: 'on', logger: { warn() {} } }
  const controller = createRtIndex(options)
  const entries = {}
  const syllables = [...'今天我们一起回到海边看星星讨论工作学习计划朋友旅行音乐家庭生活记忆城市春天花园雨水故事约定生日咖啡程序测试']
  let seed = 1444
  const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 2 ** 32 }
  for (let i = 0; i < count; i++) {
    const length = 40 + Math.floor(random() * 561)
    const ratio = 0.6 + random() * 0.35
    const characters = []
    for (let j = 0; j < length; j++) characters.push(random() < ratio ? syllables[Math.floor(random() * syllables.length)] : ' abcdef0123456789'[Math.floor(random() * 17)])
    const hidden = i % 3 === 0
    entries[`mem-scale-${i}`] = { title: `海边计划 ${i}`, content: characters.join('') + ` needle${i}`, visibility: hidden ? 'secret' : 'shared',
      status: 'active', layer: 'long_term', createdAt: '2026-11-01T12:00:00Z', updatedAt: '2026-11-01T12:00:00Z' }
  }
  const source = { index: { entries }, revision: 'scale-r1', count }
  globalThis.gc?.()
  const beforeBuild = process.memoryUsage()
  let start = performance.now()
  const build = controller.rebuild(source)
  const buildMs = performance.now() - start
  const afterBuild = process.memoryUsage()
  globalThis.gc?.()
  const afterBuildGc = process.memoryUsage()
  assert.equal(build.ok, true, JSON.stringify(build))
  const { root } = indexLocation(options)
  const pointer = JSON.parse(fs.readFileSync(path.join(root, 'current.json'), 'utf8'))
  const manifest = JSON.parse(fs.readFileSync(path.join(root, pointer.generation, 'manifest.json'), 'utf8'))
  const bytes = manifest.segments.reduce((sum, segment) => sum + Object.values(segment.files).reduce((n, file) => n + file.size, 0), 0)
  const postingsBytes = manifest.segments.reduce((sum, segment) => sum + segment.files['postings.bin'].size, 0)
  const artifactCount = manifest.segments.reduce((sum, segment) => sum + Object.keys(segment.files).length, 0)
  let predicates = 0
  start = performance.now()
  const view = controller.createView(source, { isVisible: entry => { predicates++; return entry.visibility !== 'secret' } })
  const coldViewCreateMs = performance.now() - start
  const query = ['needle1']
  start = performance.now()
  const first = view.score(query)
  const coldQueryMs = performance.now() - start
  assert.equal(first.backend, 'rt')
  assert.deepEqual(first.hits.map(hit => hit.id), ['mem-scale-1'])
  assert.equal(first.corpus.size, count - Math.ceil(count / 3))
  let freshPredicates = 0
  start = performance.now()
  const freshView = controller.createView(source, { isVisible: entry => { freshPredicates++; return entry.visibility !== 'secret' } })
  const authorizedViewCreateMs = performance.now() - start
  start = performance.now()
  const freshResult = freshView.score(query)
  const authorizedViewFirstQueryMs = performance.now() - start
  assert.equal(freshResult.backend, 'rt')
  assert.deepEqual(freshResult.hits, first.hits)
  assert.deepEqual(freshResult.corpus, first.corpus)
  assert.equal(freshPredicates, count)
  const admittedBefore = rtIndexCacheStats().io.admittedBytes
  const samples = []
  const readsBefore = rtIndexCacheStats().io.postingBytes
  for (let i = 0; i < 9; i++) {
    start = performance.now()
    const result = view.score(query)
    samples.push(performance.now() - start)
    assert.equal(result.backend, 'rt')
    assert.deepEqual(result.hits, first.hits)
  }
  assert.equal(predicates, count, 'warm queries must not rerun full-library visibility')
  const cache = rtIndexCacheStats()
  assert.equal(cache.io.admittedBytes, admittedBefore, 'warm queries must not cold-admit/hash all artifacts again')
  assert.ok(cache.io.postingBytes - readsBefore < postingsBytes, 'query reads term spans, never complete postings')
  assert.equal(cache.oversized, 0)
  samples.sort((a, b) => a - b)
  const profile = process.env.DSH_MEMU_RT_PROFILE === '1' ? await profileQueries(() => {
    const result = view.score(query)
    assert.equal(result.backend, 'rt')
    assert.deepEqual(result.hits, first.hits)
  }) : null
  const frequentStart = performance.now()
  const frequent = view.queryPostings(['海'])
  const frequentQueryMs = performance.now() - frequentStart
  assert.equal(frequent.backend, 'rt')
  assert.ok(frequent.docs.size > 0)
  assert.equal(frequent.docs.size, frequent.corpus.df.get('海'))
  let frequentScores = null
  if (process.env.DSH_MEMU_RT_GATE_PROFILE === '1') {
    frequentScores = []
    for (const tokens of [['海'], ['海', 'needle1', 'needle1']]) {
      const rows = []
      const memoryBefore = process.memoryUsage()
      let result
      for (let i = 0; i < 9; i++) {
        start = performance.now()
        result = view.score(tokens)
        rows.push(performance.now() - start)
        assert.equal(result.backend, 'rt')
        assert.equal(result.stats.candidates, frequent.docs.size)
        assert.equal(result.corpus.df.get('海'), frequent.docs.size)
        assert.deepEqual(result.hits.map(hit => hit.id), tokens.length === 1 ? [] : ['mem-scale-1'])
      }
      rows.sort((a, b) => a - b)
      frequentScores.push({ tokens, samples: rows.length, samplesMs: rows, p50Ms: rows[4], p95Ms: rows[8],
        stats: result.stats, corpusSize: result.corpus.size, avgdl: result.corpus.avgdl,
        df: [...result.corpus.df], hits: result.hits, memoryBefore, memoryAfter: process.memoryUsage(),
        profile: process.env.DSH_MEMU_RT_PROFILE === '1' ? await profileQueries(() => {
          assert.deepEqual(view.score(tokens).hits, result.hits)
        }) : null })
    }
  }
  let sourcePredicates = 0
  start = performance.now()
  const sourceView = createRtIndex({ ...options, mode: 'off' }).createView(source,
    { isVisible: entry => { sourcePredicates++; return entry.visibility !== 'secret' } })
  const sourceViewCreateMs = performance.now() - start
  start = performance.now()
  const sourceResult = sourceView.score(query)
  const sourceQueryMs = performance.now() - start
  assert.equal(sourceResult.backend, 'source')
  assert.deepEqual(first.hits, sourceResult.hits)
  assert.deepEqual(first.corpus, sourceResult.corpus)
  assert.equal(sourcePredicates, count)
  assert.equal(predicates, count)
  if (frequentScores) {
    const sourcePostings = sourceView.queryPostings(['海', 'needle1'])
    for (const result of frequentScores) {
      const expected = [...sourcePostings.docs].map(([id, doc]) => ({ id, score: bm25(result.tokens, doc, sourcePostings.corpus) }))
        .filter(hit => hit.score > 0)
      assert.deepEqual(result.hits, expected)
      assert.equal(result.corpusSize, sourcePostings.corpus.size)
      assert.equal(result.avgdl, sourcePostings.corpus.avgdl)
      for (const [term, df] of result.df) assert.equal(df, sourcePostings.corpus.df.get(term))
    }
    assert.deepEqual([...frequent.docs.keys()], [...sourcePostings.docs.keys()])
  }
  assert.deepEqual(provenance(), sourceProvenance, 'rt implementation must not change during the measurement')
  console.log(JSON.stringify({ fixture: { count, seed: 1444, length: [40, 600], cjkRatio: [0.6, 0.95], gold: false },
    scope: 'foundation-only; excludes JSON persistence, service, final memory ranking, shadow and host',
    sourceProvenance, buildMs, segments: build.segments, artifactCount, artifactBytes: bytes, postingsBytes, coldViewCreateMs, coldQueryMs,
    authorizedView: { createMs: authorizedViewCreateMs, firstQueryMs: authorizedViewFirstQueryMs,
      totalMs: authorizedViewCreateMs + authorizedViewFirstQueryMs },
    source: { createMs: sourceViewCreateMs, queryMs: sourceQueryMs, totalMs: sourceViewCreateMs + sourceQueryMs },
    warmRareQuery: { samples: samples.length, samplesMs: samples, p50Ms: samples[4], p95Ms: samples[8] },
    frequentQueryMs, frequentCandidates: frequent.docs.size, frequentScores, cache, profile,
    memory: { beforeBuild, afterBuild, afterBuildGc, after: process.memoryUsage(), processPeakRssBytes: process.resourceUsage().maxRSS * 1024 },
  }))
})
