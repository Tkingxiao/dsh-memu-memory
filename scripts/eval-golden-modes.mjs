#!/usr/bin/env node
// Golden benchmark runner across lexical and local-vector (e5) modes.
// Supports the repo RP golden fixture (memories + queries) and the T4 fixture
// shape (corpus + queries with expectedIds/shouldAbstain/forbiddenStaleIds).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
if (!process.env.DSH_MEMU_EVAL_GOLDEN_CHILD) {
  const child = spawnSync(process.execPath, [
    '--import', './tests/loader-register.mjs',
    fileURLToPath(import.meta.url),
    ...process.argv.slice(2),
  ], { cwd: ROOT, stdio: 'inherit', env: { ...process.env, DSH_MEMU_EVAL_GOLDEN_CHILD: '1' } })
  process.exit(typeof child.status === 'number' ? child.status : 1)
}

const args = process.argv.slice(2)
const option = (name, fallback) => args.includes(name) ? args[args.indexOf(name) + 1] : fallback
const fixturePath = path.resolve(option('--fixture', path.join(ROOT, 'tests', 'fixtures', 'rp-memory-golden.json')))
const modeArg = option('--modes', 'lexical,vector')
const modes = modeArg.split(',').map(item => item.trim()).filter(Boolean)
const modelId = option('--model-id', 'multilingual-e5-small')
const runtimeDir = option('--runtime-dir', process.env.DSH_MEMU_EMBED_RUNTIME_DIR || '')
const home = option('--home', '') ? path.resolve(option('--home')) : fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-golden-'))
const data = path.join(home, 'dsh-memu-memory')
fs.mkdirSync(data, { recursive: true })
process.env.DSH_HOME = home
process.env.DSH_MEMU_HOME = data
process.env.DSH_MEMU_MEMORY_HOME = data
if (runtimeDir) process.env.DSH_MEMU_EMBED_RUNTIME_DIR = runtimeDir
// Golden evaluation measures retrieval ranking, not the disposable RT shadow index;
// keep RT off by default so first-query builds do not add fallback noise or latency.
if (!process.env.DSH_MEMU_RT_INDEX) process.env.DSH_MEMU_RT_INDEX = 'off'

const state = await import('../lib/state.js')
const memory = await import('../lib/memory.js')
const port = await import('../lib/port-memory.js')
const svc = await import('../lib/local-vector-service.js')
const { closeMemuResident, prewarmMemuResident } = await import('../lib/memu.js')
const { closeEmbeddingWorkers } = await import('../lib/local-embedding-manager.js')
const { recallCache } = await import('../lib/recall-cache.js')

const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'))
const isT4 = Array.isArray(fixture.corpus)
const reuse = args.includes('--reuse')
const runTag = reuse ? 'reuse' : Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
const workspace = path.join(home, 'workspace-' + runTag)
const libraryName = 'golden-' + path.basename(fixturePath) + '-' + runTag
const existingLibrary = reuse ? state.listLibraries().find(item => item.name === libraryName) : null
const library = existingLibrary || state.createLibrary({ name: libraryName, cwd: workspace })
const reused = Boolean(existingLibrary)
const libraryId = library.id
const sessionId = 'golden-session-' + runTag
state.ensureSession(sessionId, { cwd: workspace, agentPreset: 'rp', libraryId })
state.setSessionBinding(sessionId, { libraryId })
const exec = { agent: { session: { header: { id: sessionId, cwd: workspace, agentPreset: 'rp' } } } }

let queries
if (isT4) {
  const entries = {}
  for (const item of fixture.corpus) {
    const id = String(item.id || item.name || item.memId || '')
    if (!id) continue
    entries[id] = { ...item, id: undefined }
    delete entries[id].id
    if (!entries[id].title && item.title) entries[id].title = item.title
    if (!entries[id].content && item.content) entries[id].content = item.content
    entries[id].status ??= 'active'
    entries[id].layer ??= 'long_term'
  }
  if (!reused) state.savePrivateIndex(libraryId, { entries })
  queries = fixture.queries.map((q, index) => ({
    id: q.id || `Q${index + 1}`,
    query: String(q.query || q.question || '').trim(),
    expectedIds: Array.isArray(q.expectedIds) ? q.expectedIds : [],
    forbiddenStaleIds: Array.isArray(q.forbiddenStaleIds) ? q.forbiddenStaleIds : (Array.isArray(q.must_not_retrieve) ? q.must_not_retrieve : []),
    category: q.category || q.dimension || 'general',
    difficulty: q.difficulty || null,
    retrievalMode: q.retrieval_mode || null,
    context: q.context && typeof q.context === 'object' ? q.context : null,
    now: q.now || null,
    shouldAbstain: Boolean(q.shouldAbstain),
    purpose: 'explicit',
  }))
} else {
  if (!reused) {
    const idMap = new Map()
    for (const item of fixture.memories || []) {
      const written = await port.privateRemember({ libraryId, title: item.title, content: item.content })
      idMap.set(item.id, written.id)
    }
    const patchFields = ['tags', 'openLoop', 'absolute_date', 'disclosure', 'visibility', 'arousal', 'peak', 'moodValence', 'status', 'fact_key', 'conflicts_with', 'supersedes']
    state.updatePrivateIndex(libraryId, (index) => {
      for (const item of fixture.memories || []) {
        const actualId = idMap.get(item.id)
        const entry = index.entries[actualId]
        if (!entry) continue
        delete index.entries[actualId]
        for (const field of patchFields) {
          if (item[field] === undefined) continue
          entry[field] = ['conflicts_with', 'supersedes'].includes(field) ? idMap.get(item[field]) || item[field] : item[field]
        }
        index.entries[item.id] = entry
      }
    })
  }
  queries = fixture.queries.map((q, index) => ({
    id: q.id || `Q${index + 1}`,
    query: String(q.query || '').trim(),
    expectedIds: Array.isArray(q.expectedIds) ? q.expectedIds : [],
    forbiddenStaleIds: Array.isArray(q.forbiddenStaleIds) ? q.forbiddenStaleIds : [],
    category: q.category || 'general',
    shouldAbstain: Boolean(q.shouldAbstain || (Array.isArray(q.expectedIds) && q.expectedIds.length === 0 && q.category === 'abstain')),
    purpose: q.purpose || 'explicit',
  }))
}

const vectorCandidateK = Number(option('--vector-k', 24))
const rerankCandidateK = Number(option('--rerank-k', 40))
state.updateSettings({
  autoInstallEngine: false, sleepConsolidation: false, rerankMode: 'bounded', adaptiveVectorPolicy: true,
  explicitConfidenceGate: true, privateTopK: 5,
  vectorCandidateK: Number.isFinite(vectorCandidateK) && vectorCandidateK > 0 ? vectorCandidateK : 24,
  rerankCandidateK: Number.isFinite(rerankCandidateK) && rerankCandidateK > 0 ? rerankCandidateK : 40,
  domainIsolation: false, crossLibraryRecall: false,
})

function percentile(values, p) {
  if (!values.length) return 0
  const sorted = values.slice().sort((a, b) => a - b)
  return sorted[Math.max(0, Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1))]
}
const round4 = value => Math.round(value * 10000) / 10000

function resetAccessBookkeeping() {
  // 每个模式独立评测：上一个模式跑过的查询会累计 accessCount/injectCount，
  // 反馈加成会污染下一个模式的排序，必须清零后再测。
  state.updatePrivateIndex(libraryId, (index) => {
    for (const entry of Object.values(index.entries || {})) {
      entry.accessCount = 0
      entry.lastAccessAt = null
      entry.injectCount = 0
      entry.lastInjectAt = null
    }
  })
}

async function evaluate(mode) {
  resetAccessBookkeeping()
  if (mode === 'vector') {
    const install = svc.getLocalVectorState().installations[modelId]
    if (!install?.installed) {
      const downloaded = await svc.downloadLocalVectorModel(modelId, { confirmed: true, provider: 'modelscope' })
      if (!downloaded.state.installations[modelId]?.installed) throw new Error('model download failed: ' + modelId)
    }
    svc.selectLocalVectorModel(modelId)
    await svc.switchLocalVectorProfile({ force: !reused })
    state.updateSettings({ memoryBackend: 'api', vectorSource: 'local' })
    await prewarmMemuResident()
  } else {
    state.updateSettings({ memoryBackend: 'agent' })
  }
  recallCache.bumpGeneration()
  const rows = []
  for (const q of queries) {
    if (q.context || q.now) {
      state.setSessionBinding(sessionId, {
        ...(q.context ? { memoryContext: q.context } : {}),
        ...(q.now ? { sceneTime: q.now } : {}),
      })
    }
    const started = performance.now()
    const result = await memory.privateRecall({ exec, query: q.query, topK: 5, relevanceThreshold: 0, purpose: q.purpose })
    const latencyMs = performance.now() - started
    const files = result.files || []
    const ranked = files.map(file => ({ id: file.name, superseded: Boolean(file.entry?.superseded || file.entry?.status === 'superseded') }))
    const rankedIds = ranked.map(row => row.id)
    const expected = new Set(q.expectedIds || [])
    const stale = new Set(q.forbiddenStaleIds || [])
    const abstained = Boolean(result.abstained) || rankedIds.length === 0
    const top10 = rankedIds.slice(0, 10)
    const forbiddenHit = stale.size > 0 && top10.some(id => stale.has(id))
    let recallAt5 = null, rrAt10 = null, ndcgAt10 = null, top1Hit = null, staleSuppressed = null, abstainCorrect = null, falseAbstain = false
    if (q.shouldAbstain) {
      abstainCorrect = abstained
    } else {
      falseAbstain = abstained
      const top5 = rankedIds.slice(0, 5)
      recallAt5 = q.expectedIds.length ? q.expectedIds.filter(id => top5.includes(id)).length / q.expectedIds.length : 0
      const first = top10.findIndex(id => expected.has(id))
      rrAt10 = first >= 0 ? 1 / (first + 1) : 0
      const dcg = top10.reduce((sum, id, index) => sum + (expected.has(id) ? 1 / Math.log2(index + 2) : 0), 0)
      const ideal = Array.from({ length: Math.min(10, expected.size) }, (_, index) => 1 / Math.log2(index + 2)).reduce((sum, value) => sum + value, 0)
      ndcgAt10 = ideal > 0 ? dcg / ideal : 0
      top1Hit = rankedIds.length > 0 && expected.has(rankedIds[0])
      if (q.category === 'stale_fact_override') {
        const expectedIdx = rankedIds.findIndex(id => expected.has(id))
        const staleIdx = rankedIds.findIndex(id => stale.has(id))
        const top1Stale = rankedIds.length > 0 && stale.has(rankedIds[0]) && !ranked[0]?.superseded
        staleSuppressed = expectedIdx >= 0 && expectedIdx < 5 && !top1Stale && (staleIdx === -1 || expectedIdx < staleIdx)
      }
    }
    rows.push({
      id: q.id, query: q.query, category: q.category, difficulty: q.difficulty, retrievalMode: q.retrievalMode,
      shouldAbstain: q.shouldAbstain, purpose: q.purpose,
      expectedCount: q.expectedIds.length, forbiddenCount: q.forbiddenStaleIds.length, forbiddenHit,
      leaked: q.purpose === 'automatic' ? files.filter(file => file.entry?.disclosure === 'never_say' || file.entry?.visibility === 'secret').map(file => file.name) : [],
      abstained, abstainReason: result.abstainReason || null, confidence: result.confidence ? { level: result.confidence.level, score: result.confidence.score, reason: result.confidence.reason } : null,
      route: result.recallRoute || null, files: rankedIds, recallAt5, rrAt10, ndcgAt10, top1Hit, staleSuppressed, abstainCorrect, falseAbstain,
      latencyMs, vectorMs: result.trace?.latency?.vectorMs || 0, errors: result.errors || [],
    })
  }
  const positive = rows.filter(row => !row.shouldAbstain && row.expectedCount > 0)
  const abstain = rows.filter(row => row.shouldAbstain)
  const staleCases = rows.filter(row => row.category === 'stale_fact_override')
  const negationCases = rows.filter(row => row.category === 'negation_constraint')
  const avg = list => list.length ? list.reduce((sum, value) => sum + value, 0) / list.length : 0
  const tp = abstain.filter(row => row.abstained).length
  const fp = positive.filter(row => row.abstained).length
  const summary = {
    mode, model: mode === 'vector' ? modelId : 'lexical', queries: rows.length,
    positive: positive.length, abstainCases: abstain.length,
    RecallAt5: round4(avg(positive.map(row => row.recallAt5))),
    MRRAt10: round4(avg(positive.map(row => row.rrAt10))),
    NDCGAt10: round4(avg(positive.map(row => row.ndcgAt10))),
    OverallTop1Acc: round4(avg(positive.map(row => row.top1Hit ? 1 : 0))),
    ForbiddenCases: rows.filter(row => row.forbiddenCount > 0).length,
    ForbiddenHitRate: rows.length ? round4(rows.filter(row => row.forbiddenHit).length / rows.length) : null,
    IsolationViolationRate: rows.length ? round4(rows.filter(row => row.forbiddenHit).length / rows.length) : null,
    StaleFactSuppressionRate: staleCases.length ? round4(avg(staleCases.map(row => row.staleSuppressed ? 1 : 0))) : null,
    NegationTop1Acc: negationCases.length ? round4(avg(negationCases.map(row => row.top1Hit ? 1 : 0))) : null,
    abstentionRecall: abstain.length ? round4(tp / abstain.length) : null,
    abstentionPrecision: (tp + fp) > 0 ? round4(tp / (tp + fp)) : null,
    FalseAbstainRate: positive.length ? round4(fp / positive.length) : null,
    AvgLatencyMs: round4(avg(rows.map(row => row.latencyMs))),
    P50LatencyMs: round4(percentile(rows.map(row => row.latencyMs), 50)),
    P95LatencyMs: round4(percentile(rows.map(row => row.latencyMs), 95)),
    routes: [...new Set(rows.map(row => row.route))],
    errors: rows.filter(row => row.errors.length).length,
    secretLeaks: rows.reduce((sum, row) => sum + row.leaked.length, 0),
  }
  return { summary, rows }
}

const results = []
for (const mode of modes) results.push(await evaluate(mode))
const output = { fixture: path.basename(fixturePath), modes: results.map(result => result.summary), details: results }
if (args.includes('--json')) {
  process.stdout.write(JSON.stringify(output, null, 2) + '\n')
} else {
  console.log(`golden: ${path.basename(fixturePath)} · ${queries.length} queries`)
  for (const row of output.modes) {
    console.log(`${row.mode.padEnd(7)} model=${row.model.padEnd(20)} Recall@5=${(row.RecallAt5 * 100).toFixed(1)}% Top1=${(row.OverallTop1Acc * 100).toFixed(1)}% MRR@10=${row.MRRAt10.toFixed(3)} NDCG@10=${row.NDCGAt10 == null ? '—' : row.NDCGAt10.toFixed(3)} Forbidden=${row.ForbiddenHitRate == null ? '—' : (row.ForbiddenHitRate * 100).toFixed(1) + '%'} NegTop1=${row.NegationTop1Acc == null ? '—' : (row.NegationTop1Acc * 100).toFixed(1) + '%'} StaleSup=${row.StaleFactSuppressionRate == null ? '—' : (row.StaleFactSuppressionRate * 100).toFixed(1) + '%'} Abstain=${row.abstentionRecall == null ? '—' : (row.abstentionRecall * 100).toFixed(1) + '%'} FalseAbstain=${row.FalseAbstainRate == null ? '—' : (row.FalseAbstainRate * 100).toFixed(1) + '%'} Avg=${row.AvgLatencyMs}ms P95=${row.P95LatencyMs}ms leaks=${row.secretLeaks} routes=${row.routes.join('|')} errors=${row.errors}`)
  }
}

try { state.flushState() } catch {}
try { closeMemuResident() } catch {}
try { closeEmbeddingWorkers() } catch {}
try { svc.closeLocalVectorService() } catch {}
if (!option('--home', '')) { try { fs.rmSync(home, { recursive: true, force: true }) } catch {} }
process.exit(results.some(result => result.summary.errors > 0) ? 1 : 0)
