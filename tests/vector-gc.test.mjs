import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { listVectorArtifacts, pruneVectorArtifacts, vectorGcCandidates } from '../lib/vector-profile.js'

const DAY = 86_400_000
const NOW = 1_800_000_000_000

test('vector GC keeps active/pending paths and the last N generations', () => {
  const old = NOW - 40 * DAY
  const files = [
    { file: 'global.aaaa.g1.sqlite3', generation: 1, bytes: 10, mtimeMs: old },
    { file: 'global.aaaa.g2.sqlite3', generation: 2, bytes: 10, mtimeMs: old },
    { file: 'global.aaaa.g3.sqlite3', generation: 3, bytes: 10, mtimeMs: old },
    { file: 'vector-ledger.aaaa.g1.json', generation: 1, bytes: 10, mtimeMs: old },
    { file: 'legacy.sqlite3', generation: null, bytes: 10, mtimeMs: old },
  ]
  const candidates = vectorGcCandidates({
    files, activeGeneration: 3, keepGenerations: 2, olderThanDays: 7, now: NOW,
  })
  assert.deepEqual(candidates.map((item) => item.file).sort(), [
    'global.aaaa.g1.sqlite3',
    'vector-ledger.aaaa.g1.json',
  ])

  const kept = vectorGcCandidates({
    files, activeGeneration: 3, keepGenerations: 2, olderThanDays: 7, now: NOW,
    keepPaths: ['global.aaaa.g1.sqlite3'],
  })
  assert.deepEqual(kept.map((item) => item.file), ['vector-ledger.aaaa.g1.json'])

  const recent = vectorGcCandidates({
    files: [{ file: 'global.aaaa.g1.sqlite3', generation: 1, bytes: 10, mtimeMs: NOW - DAY }],
    activeGeneration: 3, keepGenerations: 2, olderThanDays: 7, now: NOW,
  })
  assert.deepEqual(recent, [], 'a recent old generation is left for the retention window')
})

test('vector artifact cleanup skips a linked libraries root', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-vector-gc-'))
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-vector-gc-outside-'))
  const previous = [process.env.DSH_MEMU_HOME, process.env.DSH_MEMU_MEMORY_HOME]
  process.env.DSH_MEMU_HOME = process.env.DSH_MEMU_MEMORY_HOME = home
  fs.mkdirSync(path.join(home, 'index'), { recursive: true })
  const externalDb = path.join(outside, 'global.aaaa.g1.sqlite3')
  fs.writeFileSync(externalDb, 'old generation')
  let linked = false
  try {
    try {
      fs.symlinkSync(outside, path.join(home, 'libraries'), process.platform === 'win32' ? 'junction' : 'dir')
      linked = true
    } catch {}
    if (linked) {
      const info = listVectorArtifacts()
      assert.equal(info.files.some(item => item.file.includes('global.aaaa.g1.sqlite3')), false)
      assert.deepEqual(pruneVectorArtifacts({ apply: true }).removed, [])
    }
    assert.equal(fs.existsSync(externalDb), true)
  } finally {
    if (linked) { try { fs.unlinkSync(path.join(home, 'libraries')) } catch {} }
    if (previous[0] === undefined) delete process.env.DSH_MEMU_HOME
    else process.env.DSH_MEMU_HOME = previous[0]
    if (previous[1] === undefined) delete process.env.DSH_MEMU_MEMORY_HOME
    else process.env.DSH_MEMU_MEMORY_HOME = previous[1]
    fs.rmSync(home, { recursive: true, force: true })
    fs.rmSync(outside, { recursive: true, force: true })
  }
})
