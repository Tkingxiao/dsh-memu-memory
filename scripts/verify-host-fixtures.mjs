#!/usr/bin/env node
// Uses only the isolated snapshot and the installed host peers; no test stubs.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const runArgument = process.argv.find(arg => arg.startsWith('--run='))
if (!runArgument) throw new Error('--run=<isolated recovery-host directory> required')
const run = fs.realpathSync(runArgument.slice('--run='.length))
if (!path.basename(run).startsWith('recovery-host-')) throw new Error('isolated recovery-host directory required')
const data = path.join(run, 'home/dsh-memu-memory')
assert.equal(path.resolve(process.env.DSH_MEMU_HOME || ''), data)
assert.equal(path.resolve(process.env.DSH_MEMU_MEMORY_HOME || ''), data)
const snapshot = path.join(run, 'home/profiles/recovery-host/node_modules/dsh-memu-memory')
const fixtures = JSON.parse(fs.readFileSync(path.join(run, 'fixtures/private.json'), 'utf8'))
const statePath = path.join(data, 'state.json')
const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const importSnapshot = file => import(pathToFileURL(path.join(snapshot, 'lib', file)).href)
const { privateRecall, readMemoryByRef } = await importSnapshot('memory.js')
const { flushState, setSessionBinding } = await importSnapshot('state.js')
const results = []
const execFor = fixture => ({ agent: { id: fixture.sessionId, session: { header: { id: fixture.sessionId } } } })

for (const fixture of fixtures) {
  const file = path.join(data, 'index', fixture.libraryId + '.json')
  assert.equal(hash(file), fixture.originalIndexSha256)
  const originalIndex = JSON.parse(fs.readFileSync(file, 'utf8'))
  const byId = await privateRecall({ exec: execFor(fixture), query: fixture.id, topK: 5 })
  const actualIds = byId.files.map(item => item.name)
  assert.ok(actualIds.includes(fixture.id), 'exact recall must contain the actual copied ID')
  const natural = await privateRecall({ exec: execFor(fixture), query: fixture.query, topK: 5, relevanceThreshold: 0 })
  const naturalIds = natural.files.map(item => item.name)
  assert.ok(naturalIds.includes(fixture.id), 'title query must contain the actual copied ID')
  const page = readMemoryByRef({ exec: execFor(fixture), id: fixture.id })
  assert.equal(page.ref.id, fixture.id)
  assert.ok(page.body.length > 0)
  const currentIndex = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(Object.keys(currentIndex.entries).sort(), Object.keys(originalIndex.entries).sort())
  const changedObservationFields = new Set()
  for (const [id, entry] of Object.entries(currentIndex.entries)) {
    const previous = originalIndex.entries[id]
    for (const key of new Set([...Object.keys(previous), ...Object.keys(entry)])) {
      if (JSON.stringify(previous[key]) === JSON.stringify(entry[key])) continue
      assert.ok(['lastAccessAt', 'accessCount'].includes(key), 'explicit recall may only update access observations')
      changedObservationFields.add(key)
    }
  }
  results.push({ kind: 'real', domain: fixture.domain, expectedId: fixture.id, actualIds, naturalIds, bodyRead: true,
    factualFieldsUnchanged: true, changedObservationFields: [...changedObservationFields].sort() })
}

const [coding, rp] = fixtures
for (const [target, foreign] of [[coding, rp], [rp, coding]]) {
  let actualIds = []
  let deniedAsUnknown = false
  try {
    const recall = await privateRecall({ exec: execFor(target), query: foreign.id, topK: 5, relevanceThreshold: 0 })
    actualIds = recall.files.map(item => item.name)
  } catch (error) {
    assert.equal(error.message, 'unknown memory: ' + foreign.id)
    deniedAsUnknown = true
  }
  assert.ok(!actualIds.includes(foreign.id), 'foreign-domain actual ID must be absent')
  assert.throws(() => readMemoryByRef({ exec: execFor(target), id: foreign.id, libraryId: foreign.libraryId }),
    error => error.code === 'MEMORY_LIBRARY_FORBIDDEN')
  results.push({ kind: 'real-cross-domain', domain: target.domain, foreignDomain: foreign.domain,
    forbiddenId: foreign.id, actualIds, deniedAsUnknown, exactBodyDenied: true })
}

// The production sample contains no secrets. Synthetic copies test those gates explicitly.
const restrictedId = 'mem_recovery_secret'
const contextId = 'mem_recovery_context'
const indexFile = path.join(data, 'index', coding.libraryId + '.json')
const original = fs.readFileSync(indexFile)
const rawState = fs.readFileSync(statePath)
try {
  const index = JSON.parse(original)
  const sample = structuredClone(index.entries[coding.id])
  index.entries[restrictedId] = { ...sample, title: 'recovery secrecy sentinel', content: 'recovery secrecy sentinel', visibility: 'secret' }
  index.entries[contextId] = { ...sample, title: 'recovery context sentinel', content: 'recovery context sentinel',
    context: { characterId: 'recovery-other-character', worldId: 'recovery-other-world' } }
  fs.writeFileSync(indexFile, JSON.stringify(index), { mode: 0o600 })
  // Module cache invalidation follows disk revision and a fresh session binding.
  setSessionBinding(coding.sessionId, { memoryContext: { characterId: 'recovery-current-character', worldId: 'recovery-current-world' } })
  for (const id of [restrictedId, contextId]) {
    const recall = await privateRecall({ exec: execFor(coding), query: id, topK: 5, purpose: 'automatic' })
    const actualIds = recall.files.map(item => item.name)
    assert.ok(!actualIds.includes(id))
    if (id === contextId) {
      assert.throws(() => readMemoryByRef({ exec: execFor(coding), id }), error => error.code === 'MEMORY_NOT_READABLE')
    } else {
      const explicit = readMemoryByRef({ exec: execFor(coding), id })
      assert.equal(explicit.ref.id, id, 'secret remains available on explicit bound recall')
      const unbound = await privateRecall({ libraryId: coding.libraryId, query: id, topK: 5 })
      assert.ok(!unbound.files.some(item => item.name === id), 'unbound caller may not read secret')
    }
    results.push({ kind: 'synthetic-restriction', forbiddenAutomaticId: id, actualIds,
      exactBodyDenied: id === contextId, explicitBoundSecretAllowed: id === restrictedId })
  }
  flushState()
} finally {
  fs.writeFileSync(indexFile, original, { mode: 0o600 })
  fs.writeFileSync(statePath, rawState, { mode: 0o600 })
}
fs.writeFileSync(path.join(run, 'fixtures-report.json'), JSON.stringify({ ok: true, results }, null, 2) + '\r\n', { mode: 0o600 })
console.log(JSON.stringify({ ok: true, cases: results.length, realFixtures: fixtures.length, productionAccess: false }))
