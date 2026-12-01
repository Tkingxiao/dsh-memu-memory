// Deterministic scale measurements; no production home or network services are used.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import { performance } from 'node:perf_hooks'

const self = fileURLToPath(import.meta.url)
const root = path.resolve(path.dirname(self), '..')
const loader = path.join(root, 'tests/loader-register.mjs')
const args = process.argv.slice(2)
const arg = (key, fallback) => args.includes(key) ? args[args.indexOf(key) + 1] : fallback
const samples = Number(arg('--samples', '7'))
const seed = Number(arg('--seed', '1444'))
const operations = arg('--operations', 'all').split(',')
const rtMode = arg('--rt-mode', process.env.DSH_MEMU_RT_INDEX || 'shadow')
if (!['off', 'shadow', 'on'].includes(rtMode)) throw new Error('invalid --rt-mode')
process.env.DSH_MEMU_RT_INDEX = rtMode
const selected = name => operations.includes('all') || operations.includes(name)
const timed = (name, fn, count = samples, warm = true) => selected(name)
  ? measure(fn, count, warm) : { unavailable: true, reason: 'not measured: excluded by --operations' }
const epoch = '2026-11-01T12:00:00.000Z'
const quantiles = values => {
  const sorted = values.slice().sort((a, b) => a - b)
  const percentile = p => sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]
  return { samples: values.length, p50Ms: percentile(0.5), p95Ms: percentile(0.95), minMs: sorted[0], maxMs: sorted.at(-1) }
}
function randomSource(initial) {
  let value = initial >>> 0
  return () => { value = (Math.imul(value, 1664525) + 1013904223) >>> 0; return value / 2 ** 32 }
}
function child(argv, env = {}) {
  const result = spawnSync(process.execPath, ['--import', pathToFileURL(loader).href, self, ...argv], {
    cwd: root, env: { ...process.env, ...env }, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
  })
  if (result.status !== 0) throw new Error(`benchmark child failed (${result.status}): ${result.stderr}\n${result.stdout}`)
  return JSON.parse(result.stdout)
}
async function measure(fn, count = samples, warm = true) {
  let firstCallMs = null
  if (warm) {
    const start = performance.now()
    await fn(-1)
    firstCallMs = performance.now() - start
  }
  const times = []
  for (let i = 0; i < count; i++) {
    const start = performance.now()
    await fn(i)
    times.push(performance.now() - start)
  }
  return { ...quantiles(times), firstCallMs }
}

if (args.includes('--cold')) {
  const state = await import('../lib/state.js')
  const started = performance.now()
  const index = (state.readPrivateIndex || state.loadPrivateIndex)(arg('--library'))
  process.stdout.write(JSON.stringify({ ms: performance.now() - started, count: Object.keys(index.entries).length, rss: process.memoryUsage().rss }))
} else if (args.includes('--worker')) {
  const count = Number(arg('--count'))
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-scale-'))
  process.env.DSH_MEMU_HOME = home
  let rtService
  try {
    const state = await import('../lib/state.js')
    const paths = await import('../lib/paths.js')
    const memory = await import('../lib/memory.js')
    rtService = await import('../lib/rt-index-service.js')
    const { dispatch } = await import('../lib/rpc.js')
    const graph = await import('../lib/graph.js')
    const { recallCache } = await import('../lib/recall-cache.js')
    state.updateSettings({ memoryBackend: 'agent', autoLinkMode: 'off' })
    const lib = state.createLibrary({ name: `scale-${count}`, cwd: path.join(home, 'workspace') })
    const sessionId = `scale-session-${count}`
    state.ensureSession(sessionId, { cwd: path.join(home, 'workspace'), libraryId: lib.id })
    state.setSessionBinding(sessionId, { domainOverride: 'general' })
    const random = randomSource(seed)
    const syllables = [...'今天我们一起回到海边看星星讨论工作学习计划朋友旅行音乐家庭生活记忆城市春天花园雨水故事约定生日咖啡程序测试']
    const domains = ['general', 'work', 'study', 'life', 'rp', 'coding']
    const index = { version: 1, entries: {} }
    const entities = { version: 1, entities: {}, relationships: {} }
    const digest = value => crypto.createHash('sha256').update(String(value)).digest('hex')
    const id = i => `mem-scale-${String(i).padStart(7, '0')}`
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN2cAAAAASUVORK5CYII=', 'base64')
    const presentSha = crypto.createHash('sha256').update(png).digest('hex')
    for (let i = 0; i < Math.floor(count * 0.3); i++) {
      const entityId = `ent-scale-${i}`
      entities.entities[entityId] = { id: entityId, name: `人物${i}`, kind: 'person', createdAt: epoch, updatedAt: epoch, status: 'confirmed' }
    }
    for (let i = 0; i < count; i++) {
      const length = 40 + Math.floor(random() * 561)
      const cjkRatio = 0.6 + random() * 0.35
      let content = ''
      for (let j = 0; j < length; j++) content += random() < cjkRatio ? syllables[Math.floor(random() * syllables.length)] : ' abcdef0123456789'[Math.floor(random() * 17)]
      const links = [{ to: id((i + 97) % count), kind: 'relation', note: '合成关系', confidence: 0.7 }]
      if (i < Math.floor(count * 0.2)) links.push({ to: `ent-scale-${i}`, kind: 'person', note: '合成人物', confidence: 0.8 })
      index.entries[id(i)] = {
        title: `海边计划 ${i}`, content, domain: domains[i % 6], status: i % 29 === 0 ? 'archived' : 'active',
        visibility: i % 3 === 0 ? 'secret' : 'shared', context: i % 3 === 2 ? { characterId: 'scale-character' } : undefined,
        layer: i % 7 === 0 ? 'short_term' : 'long_term', createdAt: epoch, updatedAt: epoch, strength: 0.8, links,
        attachments: i % 10 === 0 ? [{ sha256: i % 100 < 30 ? digest(`missing-${i}`) : presentSha, kind: 'image' }] : [],
      }
    }
    // Fixtures are intentionally seeded in one real index write, outside all timers.
    state.savePrivateIndex(lib.id, index)
    paths.writeJson(path.join(paths.indexDir(), `${lib.id}.entities.json`), entities)
    const terms = {}
    for (let i = 0; i < 5000; i++) terms[`lex-scale-${i}`] = { id: `lex-scale-${i}`, term: `合成词条${i}`, meaning: `词义${i}`, status: 'active', aliases: [], createdAt: epoch, updatedAt: epoch }
    paths.writeJson(path.join(paths.dataDir(), 'lexicon', `${lib.id}.json`), { version: 1, revision: 1, libraryId: lib.id, terms, rejected: {} })
    const media = path.join(paths.dataDir(), 'attachments', lib.id)
    fs.mkdirSync(media, { recursive: true })
    fs.writeFileSync(path.join(media, presentSha + '.png'), png)
    const blobs = { [presentSha]: { sha256: presentSha, ext: 'png', mime: 'image/png', bytes: png.length, w: 1, h: 1, firstSeenAt: epoch, useCount: 1 } }
    for (let i = 0; i < count; i += 10) if (i % 100 < 30) {
      const sha = digest(`missing-${i}`)
      blobs[sha] = { sha256: sha, ext: 'png', mime: 'image/png', missing: true, bytes: 0 }
    }
    paths.writeJson(path.join(paths.indexDir(), `${lib.id}.media.json`), { version: 1, blobs, totals: { count: 1, bytes: png.length } })
    // Optional opaque image payloads exercise backup I/O, without decoding images.
    const attachmentMiB = Number(arg('--attachment-mib', '0'))
    for (let i = 0; i < attachmentMiB; i++) {
      const bytes = Buffer.alloc(1024 * 1024, i % 256)
      fs.writeFileSync(path.join(media, digest(bytes) + '.png'), bytes)
    }
    let rtBuild = { skipped: 'off-or-not-requested' }
    if (args.includes('--build-rt') && rtMode !== 'off') {
      const start = performance.now()
      const result = rtService.rebuildRt(lib.id)
      rtBuild = { ok: result.ok, code: result.code || null, ms: performance.now() - start }
    }
    const cold = []
    if (selected('coldLoad')) for (let i = 0; i < Math.min(samples, 3); i++) cold.push(child(['--cold', '--library', lib.id], { DSH_MEMU_HOME: home }).ms)
    const metrics = { coldLoad: cold.length ? quantiles(cold) : { unavailable: true, reason: 'not measured: excluded by --operations' } }
    const read = state.readPrivateIndex || state.loadPrivateIndex
    metrics.hotRead = await timed('hotRead', () => read(lib.id))
    metrics.hotMutableLoad = await timed('hotMutableLoad', () => state.loadPrivateIndex(lib.id))
    metrics.lexicalRecall = await timed('lexicalRecall', async i => {
      recallCache.clear()
      await memory.privateRecall({ libraryId: lib.id, query: `海边计划 ${i < 0 ? count : i}`, topK: 8 })
    })
    metrics.privateList = await timed('privateList', () => memory.privateList({ libraryId: lib.id, preferIndex: true, limit: 40 }))
    metrics.sidebar = await timed('sidebar', async () => {
      const view = await dispatch({}, 'getSidebarState', { sessionId })
      if (!view.private?.items?.length || view.private.items.length > 60) throw new Error('sidebar probe did not return a bounded populated page')
    })
    metrics.browseWall = await timed('browseWall', () => dispatch({}, 'browseWall', { libraryId: lib.id, limit: 40, offset: 0 }))
    metrics.getGraph = await timed('getGraph', () => graph.getGraph({ libraryId: lib.id, limit: 200, depth: 1, offset: 0 }))
    metrics.getGraphOverview = typeof graph.getGraphOverview === 'function'
      ? await timed('getGraphOverview', () => graph.getGraphOverview({ libraryId: lib.id }))
      : { unavailable: true, reason: 'getGraphOverview is not implemented' }
    metrics.remember = await timed('remember', async i => {
      const nonce = digest(`${seed}:${count}:write:${i}`)
      const result = await memory.privateRemember({ libraryId: lib.id, title: nonce.slice(0, 24), content: nonce + digest(nonce), domain: 'general', confidence: 0.8 })
      if (!result?.id || result.deduped) throw new Error('remember probe did not insert a real new memory')
    }, samples, false)
    metrics.archive = await timed('archive', async i => {
      const target = id((i + 1) * 29 + 1)
      await dispatch({}, 'archiveMemory', { libraryId: lib.id, id: target })
      if (state.readPrivateIndex(lib.id).entries[target]?.status !== 'archived') throw new Error('archive did not persist')
    }, samples, false)
    metrics.delete = await timed('delete', async i => {
      const target = id(i * 29)
      const result = await dispatch({}, 'deleteMemory', { libraryId: lib.id, id: target, confirmed: true })
      if (!result.safety || state.readPrivateIndex(lib.id).entries[target]) throw new Error('delete did not persist with a fresh backup')
    }, samples, false)
    process.stdout.write(JSON.stringify({ count, rtMode, rtBuild, rtService: rtService.rtServiceDiagnostics(), fixture: { seed, epoch, cjkRatio: [0.6, 0.95], length: [40, 600], domains: 6, visibilityBands: ['secret', 'shared', 'shared+character'], attachmentRatio: 0.1, missingAttachmentRatio: 0.3, attachmentMiB, entities: Math.floor(count * 0.3), edges: count + Math.floor(count * 0.2), lexiconTerms: 5000 }, metrics, rssBytes: process.memoryUsage().rss, peakRssBytes: process.resourceUsage().maxRSS * 1024, cache: { recall: recallCache.stats(), index: state.indexCacheStats?.(), lexical: memory.lexicalCacheStats?.() } }))
  } finally {
    await rtService?.closeRtIndexService()
    // This exact path is created by this process; no caller-supplied home is removed.
    fs.rmSync(home, { recursive: true, force: true })
  }
} else {
  if (!Number.isInteger(samples) || samples < 3 || !Number.isSafeInteger(seed)) throw new Error('--samples must be >=3; --seed must be an integer')
  const allowed = new Set(['all', 'coldLoad', 'hotRead', 'hotMutableLoad', 'lexicalRecall', 'privateList', 'sidebar', 'browseWall', 'getGraph', 'getGraphOverview', 'remember', 'archive', 'delete'])
  if (operations.some(name => !allowed.has(name))) throw new Error('invalid --operations')
  const sizes = String(arg('--sizes', '1000,5000,20000,100000')).split(',').map(Number)
  if (sizes.some(n => !Number.isSafeInteger(n) || n < 10 || n > 1_000_000)) throw new Error('invalid --sizes')
  const attachmentMiB = Number(arg('--attachment-mib', '0'))
  if (!Number.isSafeInteger(attachmentMiB) || attachmentMiB < 0 || attachmentMiB > 256) throw new Error('invalid --attachment-mib')
  if ((selected('archive') || selected('delete')) && sizes.some(n => n <= samples * 29 + 1)) throw new Error('archive/delete require sizes > samples * 29 + 1')
  const label = arg('--label', 'scale')
  const output = path.resolve(root, arg('--out', `logs/scale-bench-${label}-${new Date().toISOString().replace(/[:.]/g, '-')}`))
  const provenanceFiles = ['package.json', 'scripts/scale-bench.mjs', ...fs.readdirSync(path.join(root, 'lib'), { recursive: true })
    .filter(file => /\.(?:js|json|md)$/.test(file)).map(file => `lib/${file.replaceAll('\\', '/')}`)].sort()
  const fingerprint = () => {
    const hash = crypto.createHash('sha256')
    for (const file of provenanceFiles) hash.update(file).update('\0').update(fs.readFileSync(path.join(root, file)))
    return hash.digest('hex')
  }
  const result = { label, startedAt: new Date().toISOString(), node: process.version, platform: process.platform, seed, samples, operations, sourceFingerprint: fingerprint(), sourceFiles: provenanceFiles, indexCow: process.env.DSH_MEMU_INDEX_COW ?? 'default', gold: false, notes: ['Synthetic performance only; not retrieval-quality validation.', 'Cold timers include first index read/parse/normalization, exclude module startup; separate process per sample.', 'firstCallMs is the pre-sample call with source already loaded; it is not a cold-process first screen.', 'Recall clears result cache per sample; corpus cache is warm after warmup.', 'remember includes real dedupe, full JSON persistence, sidecars and activity; it is not constant-time.', 'Host imports use repository loader stubs; storage, memory functions and RPC handlers are real.'], results: [] }
  for (const count of sizes) {
    console.error(`scale-bench ${label}: ${count} entries`)
    result.results.push(child(['--worker', '--count', String(count), '--samples', String(samples), '--seed', String(seed), '--operations', operations.join(','), '--rt-mode', rtMode, '--attachment-mib', String(attachmentMiB), ...(args.includes('--build-rt') ? ['--build-rt'] : [])]))
    result.sourceFingerprintAfter = fingerprint()
    result.sourceStable = result.sourceFingerprintAfter === result.sourceFingerprint
    fs.mkdirSync(path.dirname(output), { recursive: true })
    fs.writeFileSync(output + '.json', JSON.stringify(result, null, 2) + '\n')
    if (!result.sourceStable) throw new Error('benchmark source changed during measurement; results are not frozen evidence')
  }
  const lines = [`# Scale benchmark: ${label}`, '', `Node ${result.node}; ${result.platform}; seed ${seed}; ${samples} samples; gold: false.`, '', '| N | operation | P50 ms | P95 ms |', '|---:|---|---:|---:|']
  for (const row of result.results) for (const [key, value] of Object.entries(row.metrics)) lines.push(value.unavailable ? `| ${row.count} | ${key} | unavailable | ${value.reason} |` : `| ${row.count} | ${key} | ${value.p50Ms.toFixed(3)} | ${value.p95Ms.toFixed(3)} |`)
  for (const row of result.results) lines.push('', `N=${row.count}: RSS ${(row.rssBytes / 1048576).toFixed(1)} MiB; peak RSS ${(row.peakRssBytes / 1048576).toFixed(1)} MiB.`)
  lines.push('', ...result.notes.map(note => '- ' + note), '')
  fs.writeFileSync(output + '.md', lines.join('\r\n'))
  console.log(JSON.stringify(result, null, 2))
}
