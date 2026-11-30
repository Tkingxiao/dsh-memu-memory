// Real CLI consumers must not turn an incomplete plan into a clean result or writes.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-entity-dedupe-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home
const state = await import('../lib/state.js')
const { indexDir } = await import('../lib/paths.js')

test.after(() => {
  state.flushState()
  fs.rmSync(home, { recursive: true, force: true })
})

test.afterEach(() => {
  for (const library of state.listLibraries()) state.archiveLibrary(library.id)
  state.flushState()
})

function fixture(name, names) {
  const id = state.createLibrary({ name, cwd: path.join(home, name) }).id
  const entities = Object.fromEntries(names.map((name, i) => {
    const entityId = `ent-cli-${i}`
    return [entityId, { id: entityId, name, kind: 'person', status: 'confirmed', aliases: [] }]
  }))
  state.savePrivateIndex(id, { entries: {
    'mem-proof': { title: '南宫晚晴的午后', content: '南宫晚晴坐在窗边讲这件事。',
      status: 'active', visibility: 'shared', layer: 'long_term' },
  } })
  fs.writeFileSync(path.join(indexDir(), `${id}.entities.json`), JSON.stringify({ version: 1, entities, relationships: {} }))
  state.flushState()
  return id
}

function runCli(args = []) {
  state.flushState()
  const run = spawnSync(process.execPath, ['--import', './tests/loader-register.mjs', 'scripts/entity-dedupe.mjs', ...args], {
    cwd: root, encoding: 'utf8', timeout: 30_000, windowsHide: true,
    env: { ...process.env, DSH_MEMU_HOME: home, DSH_MEMU_MEMORY_HOME: home },
  })
  assert.ifError(run.error)
  assert.equal(run.signal, null, run.stderr)
  return run
}

function truthSnapshot(ids) {
  return [path.join(home, 'state.json'), ...ids.flatMap(id => [
    path.join(indexDir(), `${id}.json`), path.join(indexDir(), `${id}.entities.json`),
  ])].map(file => [file, fs.readFileSync(file)])
}

function assertUnchanged(before, backups) {
  for (const [file, bytes] of before) assert.deepEqual(fs.readFileSync(file), bytes, file)
  assert.deepEqual(state.listBackups(), backups, 'an incomplete plan must not create a backup')
}

function assertDeferred(run) {
  assert.equal(run.status, 2, run.stdout + run.stderr)
  assert.match(run.stdout, /ENTITY_REPAIR_DEFERRED/)
  assert.match(run.stdout, /规划未完成/)
  assert.match(run.stdout, /"partial":true/)
  assert.match(run.stdout, /"deferred":true/)
  assert.match(run.stdout, /图管理/)
  assert.doesNotMatch(run.stdout, /没有需要处理的实体组|没有可自动合并的组|dry-run：可自动合并|图备份：|已合并 \d+ 组/)
}

test('large-library CLI dry-run and apply both expose deferral and preserve every truth file', () => {
  const id = fixture('cli-large', Array.from({ length: 257 }, (_, i) => `Person ${String(i).padStart(4, '0')}`))
  const before = truthSnapshot([id])
  const backups = state.listBackups()
  for (const flags of [[], ['--apply', '--include-similar']]) {
    const run = runCli(['--library', id, ...flags])
    assertDeferred(run)
    assert.ok(run.stdout.includes(`[${id}]`), 'an empty deferred group list must still render its library')
    assert.match(run.stdout, /"reason":"entity-limit"/)
    assert.match(run.stdout, /"totalEntities":257/)
    assert.match(run.stdout, /"totalEntitiesExact":true/)
    assert.match(run.stdout, /"scanned":0/)
    assert.match(run.stdout, /"entityLimit":256/)
    assertUnchanged(before, backups)
  }
})

test('one partial library blocks all apply writes even when another library has a proven group', () => {
  const small = fixture('cli-mixed-small', ['南宫晚', '宫晚晴'])
  const large = fixture('cli-mixed-large', Array.from({ length: 257 }, (_, i) => `Person ${String(i).padStart(4, '0')}`))
  const before = truthSnapshot([small, large])
  const backups = state.listBackups()
  const run = runCli(['--apply', '--include-similar'])
  assertDeferred(run)
  assert.match(run.stdout, /1 组可证明/, 'the mixed fixture must contain actual work that would otherwise write')
  assert.match(run.stdout, /"totalEntities":259/)
  assert.match(run.stdout, /"scanned":2/)
  assertUnchanged(before, backups)
})

test('an unreadable entity store is failed/deferred rather than a clean empty CLI plan', () => {
  const id = fixture('cli-corrupt', ['南宫晚', '宫晚晴'])
  fs.writeFileSync(path.join(indexDir(), `${id}.entities.json`), '{ not json')
  const before = truthSnapshot([id])
  const backups = state.listBackups()
  const run = runCli(['--library', id, '--apply'])
  assertDeferred(run)
  assert.match(run.stdout, /规划失败/)
  assert.match(run.stdout, /"totalEntitiesExact":false/)
  assert.match(run.stdout, /"failedLibraries":1/)
  assertUnchanged(before, backups)
})

test('complete small CLI plans retain dry-run, backup-before-merge and clean rerun behavior', () => {
  const id = fixture('cli-complete', ['南宫晚', '宫晚晴'])
  const before = truthSnapshot([id])
  const backups = state.listBackups()
  const dry = runCli(['--library', id])
  assert.equal(dry.status, 0, dry.stdout + dry.stderr)
  assert.match(dry.stdout, /dry-run：可自动合并 1 组/)
  assert.doesNotMatch(dry.stdout, /ENTITY_REPAIR_DEFERRED/)
  assertUnchanged(before, backups)

  const applied = runCli(['--library', id, '--apply'])
  assert.equal(applied.status, 0, applied.stdout + applied.stderr)
  assert.match(applied.stdout, /已合并 1 组/)
  const current = JSON.parse(fs.readFileSync(path.join(indexDir(), `${id}.entities.json`), 'utf8'))
  assert.deepEqual(Object.values(current.entities).map(row => row.name), ['南宫晚晴'])
  const made = state.listBackups().filter(row => !backups.some(old => old.name === row.name))
  assert.equal(made.length, 1)
  const backedUp = path.join(made[0].dir, 'index', `${id}.entities.json`)
  assert.deepEqual(fs.readFileSync(backedUp), before.find(([file]) => file.endsWith(`${id}.entities.json`))[1], 'backup contains the pre-merge truth')
  const originalMemory = JSON.parse(before.find(([file]) => file.endsWith(`${id}.json`))[1])
  const currentMemory = JSON.parse(fs.readFileSync(path.join(indexDir(), `${id}.json`), 'utf8'))
  assert.equal(currentMemory.entries['mem-proof'].content, originalMemory.entries['mem-proof'].content)
  const clean = runCli(['--library', id])
  assert.equal(clean.status, 0, clean.stdout + clean.stderr)
  assert.match(clean.stdout, /没有需要处理的实体组/)
  assert.doesNotMatch(clean.stdout, /ENTITY_REPAIR_DEFERRED/)
})
