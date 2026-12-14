import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memu-short-refs-'))
process.env.DSH_MEMU_HOME = process.env.DSH_MEMU_MEMORY_HOME = home
const state = await import('../lib/state.js')
const { memoryDisplay, resolveShortMemoryRef, shortMemoryRefs } = await import('../lib/short-refs.js')
const { memoryRefKey } = await import('../lib/paths.js')
test.after(() => { state.flushState(); fs.rmSync(home, { recursive: true, force: true }) })

const bind = id => state.ensureSession(id, { cwd: path.join(home, id), agentPreset: 'coding' })
const ref = (libraryId, id) => ({ scope: 'private', libraryId, id })
const missing = (id, label, scope = 'private') => assert.throws(() => resolveShortMemoryRef(id, label, scope), { code: 'MEMORY_NOT_FOUND' })
const runNode = promisify(execFile)
async function reserveElsewhere(sessionId, refs) {
  const script = `
    import { registerSessionMemoryRefs } from './lib/state.js'
    const labels = registerSessionMemoryRefs(process.argv[1], JSON.parse(process.argv[2]))
    process.stdout.write(JSON.stringify(labels))`
  const { stdout } = await runNode(process.execPath, ['--import', './tests/loader-register.mjs', '--input-type=module', '-e', script,
    sessionId, JSON.stringify(refs)], { cwd: new URL('..', import.meta.url), windowsHide: true })
  return JSON.parse(stdout)
}

test('a pre-upgrade binding keeps its legacy settings, metadata and long IDs when first allocating a number', () => {
  const statePath = path.join(home, 'state.json')
  const libraryId = 'lib_legacy'
  const before = { libraryId, domain: 'coding', injectedAt: { 'mem-legacy': 18 }, extension: { vendor: 'preserved' } }
  fs.writeFileSync(statePath, JSON.stringify({ version: 1, settings: { openLoopRemindDays: 12 }, libraries: { [libraryId]: {} },
    sessions: { legacy: before }, extension: 'untouched' }))
  state.clearCaches()
  assert.equal(resolveShortMemoryRef('legacy', 'mem-legacy', 'private'), null)
  assert.deepEqual(state.registerSessionMemoryRefs('legacy', [ref(libraryId, 'mem-legacy')]), ['M1'])
  const disk = JSON.parse(fs.readFileSync(statePath, 'utf8'))
  assert.equal(disk.settings.openLoopRemindDays, 12)
  assert.equal(disk.settings.overdueCommitmentRemindDays, 3)
  assert.equal(disk.extension, 'untouched')
  const { shortMemoryRefs: table, ...after } = disk.sessions.legacy
  assert.deepEqual(after, before)
  assert.deepEqual(resolveShortMemoryRef('legacy', 'M1', 'private'), ref(libraryId, 'mem-legacy'))
})

test('numbers are reused across 50 ten-memory turns, compaction and restart', async () => {
  const sessionId = 'fifty-turns'
  const { libraryId } = bind(sessionId)
  const first = ref(libraryId, 'mem-0')
  const second = ref(libraryId, 'mem-1')
  assert.equal(resolveShortMemoryRef(sessionId, first.id, 'private'), null)
  missing(sessionId, 'M1')
  for (let turn = 0; turn < 50; turn++) {
    const refs = Array.from({ length: 10 }, (_, i) => ({ ...ref(libraryId, `mem-${turn * 10 + i}`), revision: 'do-not-store-revisions' }))
    const names = shortMemoryRefs(sessionId, refs)
    for (let i = 0; i < refs.length; i++) assert.equal(names.get(memoryRefKey(refs[i])), `M${turn * 10 + i + 1}`)
    if (turn === 1) {
      state.releaseInjected(sessionId)
      state.markReinjectPending(sessionId)
    }
    assert.deepEqual(state.registerSessionMemoryRefs(sessionId, [second, first, second]), ['M2', 'M1', 'M2'])
  }
  const last = ref(libraryId, 'mem-499')
  assert.deepEqual(resolveShortMemoryRef(sessionId, '[M500]', 'private'), last)
  assert.doesNotMatch(fs.readFileSync(path.join(home, 'state.json'), 'utf8'), /do-not-store-revisions/)
  assert.deepEqual(await reserveElsewhere(sessionId, [first, last, ref(libraryId, 'mem-new')]), ['M1', 'M500', 'M501'])
  assert.equal(resolveShortMemoryRef(sessionId, 'M501', 'private').id, 'mem-new')
})

test('same ID in two libraries, other sessions and global memory have distinct targets', () => {
  const sessionId = 'distinct', { libraryId } = bind(sessionId)
  const other = bind('other-session')
  const a = ref(libraryId, 'mem-same'), b = ref(other.libraryId, 'mem-same')
  const global = { scope: 'global', libraryId: null, id: 'gmem-same' }
  assert.deepEqual(state.registerSessionMemoryRefs(sessionId, [a, b, global, b]), ['M1', 'M2', 'M3', 'M2'])
  assert.deepEqual(resolveShortMemoryRef(sessionId, '[M2]', 'private'), b)
  assert.deepEqual(resolveShortMemoryRef(sessionId, 'M3', 'global'), global)
  missing(sessionId, 'M3')
  missing(sessionId, 'M1', 'global')
  missing('other-session', 'M1')
  assert.deepEqual(state.registerSessionMemoryRefs('other-session', [b]), ['M1'])
  assert.deepEqual(resolveShortMemoryRef(sessionId, 'M1', 'private'), a)
})

test('only displayed card fields receive numbers, even with quoted IDs and same-ID library matches', () => {
  const id = 'render-order', { libraryId } = bind(id)
  const local = ref(libraryId, 'mem-same'), remote = ref(bind('remote').libraryId, local.id)
  const display = memoryDisplay(id, libraryId)
  const card = row => `[${display.id(row.id, row.libraryId)}] title${display.library(row, ' · ')}`
  card(ref(libraryId, 'mem-skipped')) // discarded by the budget
  const quoted = `- [mem-same] quoted · library=${remote.libraryId}`
  const localCard = card(local)
  const rendered = display.render([quoted, card(remote), localCard, card(remote)].join('\n'))
  assert.deepEqual(rendered.split('\n'), [quoted, '[M1] title · 跨库只读', '[M2] title', '[M1] title · 跨库只读'])
  assert.deepEqual(resolveShortMemoryRef(id, 'M1', 'private'), remote)
  assert.deepEqual(resolveShortMemoryRef(id, 'M2', 'private'), local)
  missing(id, 'M3')
})

test('a scope change retires old numbers, including after switching back', () => {
  const id = 'scope-change', { libraryId } = bind(id)
  const original = ref(libraryId, 'mem-original')
  assert.deepEqual(state.registerSessionMemoryRefs(id, [original]), ['M1'])
  state.setSessionBinding(id, { memoryContext: { characterId: 'changed' } })
  missing(id, 'M1')
  assert.deepEqual(state.registerSessionMemoryRefs(id, [original]), ['M2'])
  state.setSessionBinding(id, { libraryId: bind('alternate-library').libraryId })
  state.setSessionBinding(id, { libraryId })
  missing(id, 'M2')
  assert.deepEqual(state.registerSessionMemoryRefs(id, [original]), ['M3'])
  state.setSessionBinding(id, { useLibrary: false })
  missing(id, 'M3')
})

test('unbinding, pruning and library deletion retire aliases even when the host reuses a session id', () => {
  const id = 'reused', { libraryId } = bind(id)
  assert.deepEqual(state.registerSessionMemoryRefs(id, [ref(libraryId, 'mem-initial')]), ['M1'])
  state.deleteSessionBinding(id)
  missing(id, 'M1')
  assert.deepEqual(state.registerSessionMemoryRefs(id, [ref(bind(id).libraryId, 'mem-rebound')]), ['M2'])
  state.setSessionBinding(id, { lastTurnAt: '2000-01-01T00:00:00Z' })
  assert.ok(state.pruneSessionBindings({ dryRun: false }).removed.includes(id))
  const restored = bind(id)
  assert.deepEqual(state.registerSessionMemoryRefs(id, [ref(restored.libraryId, 'mem-restored')]), ['M3'])
  state.archiveLibrary(restored.libraryId)
  assert.equal(state.deleteLibrary(restored.libraryId).ok, true)
  assert.deepEqual(state.registerSessionMemoryRefs(id, [ref(bind(id).libraryId, 'mem-recreated')]), ['M4'])
  for (const label of ['M1', 'M2', 'M3']) missing(id, label)
})

test('concurrent processes allocate once per target without clobbering pending local bookkeeping', async () => {
  const id = 'concurrent', { libraryId } = bind(id)
  const shared = ref(libraryId, 'mem-shared')
  const targets = ['mem-a', 'mem-b', 'mem-c'].map(name => ref(libraryId, name))
  const batches = await Promise.all(targets.map(item => reserveElsewhere(id, [shared, item])))
  assert.deepEqual(batches.map(labels => labels[0]), ['M1', 'M1', 'M1'])
  assert.deepEqual(batches.map(labels => labels[1]).sort(), ['M2', 'M3', 'M4'])
  batches.forEach((labels, i) => assert.deepEqual(resolveShortMemoryRef(id, labels[1], 'private'), targets[i]))
  state.setSessionBinding(id, { lastInjectedTurn: 29 })
  assert.deepEqual(state.registerSessionMemoryRefs(id, [shared, ref(libraryId, 'mem-four')]), ['M1', 'M5'])
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'state.json'), 'utf8')).sessions[id].lastInjectedTurn, 29)
})

test('malformed slots cannot be treated as a memory id and a damaged table fails open to full IDs', () => {
  const id = 'damaged', target = ref(bind(id).libraryId, 'mem-original')
  state.registerSessionMemoryRefs(id, [target])
  const original = state.getSessionBinding(id).shortMemoryRefs
  for (const encoded of ['not-json', 'null', '["private","../other","mem-id"]', '["private","lib",["mem-id"]]']) {
    state.setSessionBinding(id, { shortMemoryRefs: { ...original, slots: [encoded] } })
    missing(id, 'M1')
  }
  state.setSessionBinding(id, { shortMemoryRefs: { ...original, offset: -1 } })
  missing(id, 'M1')
  assert.equal(shortMemoryRefs(id, [target]).size, 0)
  assert.match(state.getSessionBinding(id).lastRecallError, /memory reference/)
})
