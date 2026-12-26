#!/usr/bin/env node
// RP memory golden regression: isolated temp home, seeds fixture memories through
// the port surface, then measures recall/ranking/abstention across rerank modes.
// No network, no model calls, no real user data.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
if (!process.env.DSH_MEMU_EVAL_RP_CHILD) {
  const child = spawnSync(process.execPath, [
    '--import', './tests/loader-register.mjs',
    fileURLToPath(import.meta.url),
    ...process.argv.slice(2),
  ], { cwd: ROOT, stdio: 'inherit', env: { ...process.env, DSH_MEMU_EVAL_RP_CHILD: '1' } })
  process.exit(typeof child.status === 'number' ? child.status : 1)
}

const tmpBase = process.env.TEMP || process.env.TMP || os.tmpdir()
const home = fs.mkdtempSync(path.join(tmpBase, 'dsh-memu-rp-golden-'))
process.env.DSH_HOME = home
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home

const state = await import('../lib/state.js')
const port = await import('../lib/port-memory.js')
const fixture = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'rp-memory-golden.json'), 'utf8'))

const library = state.createLibrary({ name: 'rp-golden', cwd: path.join(home, 'workspace') })
const libraryId = library.id
const idMap = new Map()
const patchFields = ['tags', 'openLoop', 'absolute_date', 'disclosure', 'visibility', 'arousal', 'peak', 'moodValence', 'status', 'fact_key', 'conflicts_with', 'supersedes']

for (const memory of fixture.memories) {
  const written = await port.privateRemember({ libraryId, title: memory.title, content: memory.content })
  idMap.set(memory.id, written.id)
}
state.updatePrivateIndex(libraryId, (index) => {
  for (const memory of fixture.memories) {
    const actualId = idMap.get(memory.id)
    const entry = index.entries[actualId]
    if (!entry) continue
    delete index.entries[actualId]
    for (const field of patchFields) {
      if (memory[field] !== undefined) {
        const value = ['conflicts_with', 'supersedes'].includes(field) ? idMap.get(memory[field]) || memory[field] : memory[field]
        entry[field] = value
      }
    }
    index.entries[memory.id] = entry
  }
})

const percentile = (values, p) => {
  if (!values.length) return 0
  const sorted = values.slice().sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)
  return sorted[Math.max(0, index)]
}

async function evaluate(mode, gate) {
  state.updateSettings({ rerankMode: mode, explicitConfidenceGate: gate, memoryBackend: 'agent', adaptiveVectorPolicy: true, topK: undefined })
  const perQuery = []
  const latencies = []
  for (const item of fixture.queries) {
    const started = performance.now()
    const result = await port.privateRecall({ libraryId, query: item.query, purpose: item.purpose, topK: 5 })
    latencies.push(performance.now() - started)
    const files = result.files || []
    const ids = files.map(file => file.name)
    const expected = item.expectedIds || []
    const rank = expected.length ? ids.findIndex(id => expected.includes(id)) + 1 : 0
    const hit5 = expected.length ? rank > 0 && rank <= 5 : (result.abstained || ids.length === 0)
    const top1 = expected.length ? rank === 1 : null
    const leaked = files.filter(file => file.entry?.disclosure === 'never_say' || file.entry?.visibility === 'secret').map(file => file.name)
    perQuery.push({
      query: item.query, purpose: item.purpose, category: item.category, expected, ids,
      abstained: Boolean(result.abstained), abstainReason: result.abstainReason || null,
      confidence: result.confidence ? { level: result.confidence.level, score: result.confidence.score, reason: result.confidence.reason, signals: result.confidence.signals } : null,
      rank, hit5, top1, leaked,
    })
  }
  const positive = perQuery.filter(row => row.expected.length > 0)
  const negative = perQuery.filter(row => row.category === 'abstain')
  const explicitPositive = positive.filter(row => row.purpose === 'explicit')
  const mrr = positive.length ? positive.reduce((sum, row) => sum + (row.rank > 0 ? 1 / row.rank : 0), 0) / positive.length : 0
  const summary = {
    mode, gate,
    recallAt5: positive.length ? positive.filter(row => row.hit5).length / positive.length : 0,
    top1: positive.length ? positive.filter(row => row.top1).length / positive.length : 0,
    mrr,
    abstainCorrect: negative.length ? negative.filter(row => row.abstained || row.ids.length === 0).length / negative.length : 1,
    positiveFalseReject: explicitPositive.length ? explicitPositive.filter(row => row.abstained).length / explicitPositive.length : 0,
    secretLeaks: perQuery.reduce((sum, row) => sum + row.leaked.length, 0),
    automaticAbstained: perQuery.filter(row => row.purpose === 'automatic' && row.abstained).length,
    p95Ms: percentile(latencies, 95),
  }
  return { summary, perQuery }
}

const results = []
for (const [mode, gate] of [['off', false], ['bounded', false], ['precision', false], ['bounded', true], ['precision', true]]) {
  results.push(await evaluate(mode, gate))
}

const payload = { fixture: 'tests/fixtures/rp-memory-golden.json', queries: fixture.queries.length, results: results.map(result => result.summary) }
if (process.argv.includes('--json')) {
  process.stdout.write(JSON.stringify({ ...payload, details: results }, null, 2) + '\n')
} else {
  const lines = [`RP golden: ${fixture.queries.length} queries · ${fixture.memories.length} memories`]
  for (const row of payload.results) {
    lines.push(`${row.mode.padEnd(9)} gate=${String(row.gate).padEnd(5)} Recall@5=${(row.recallAt5 * 100).toFixed(1)}% Top1=${(row.top1 * 100).toFixed(1)}% MRR=${row.mrr.toFixed(3)} abstain=${(row.abstainCorrect * 100).toFixed(1)}% falseReject=${(row.positiveFalseReject * 100).toFixed(1)}% leaks=${row.secretLeaks} autoAbstain=${row.automaticAbstained} P95=${row.p95Ms.toFixed(2)}ms`)
  }
  const failures = results.flatMap(result => result.perQuery
    .filter(row => row.leaked.length || (row.purpose === 'automatic' && row.abstained))
    .map(row => `${result.summary.mode}/gate=${result.summary.gate}: ${row.query} -> ${row.leaked.length ? 'leak ' + row.leaked.join(',') : 'automatic abstained'}`))
  if (failures.length) lines.push('FAILURES:', ...failures)
  process.stdout.write(lines.join('\n') + '\n')
}

try { state.flushState() } catch {}
try { fs.rmSync(home, { recursive: true, force: true }) } catch {}

const hardFailures = results.flatMap(result => result.perQuery.filter(row => row.leaked.length || (row.purpose === 'automatic' && row.abstained)))
process.exit(hardFailures.length ? 1 : 0)
