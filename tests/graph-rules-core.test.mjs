import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import {
  MERGE_REASON_ORDER,
  MERGE_REJECTION_LIMIT,
  MERGE_SCAN_PAIR_LIMIT,
  accessRelationship,
  compareText,
  entityMergePair,
  graphDomain,
  hasCompleteEntityName,
  hoursBetween,
  isNameCorePair,
  mergeReviewIdentity,
  normalizeAliases,
  relationshipRetentionAt,
  withinEditDistance,
} from '../lib/core/graph/index.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const CORE_DIR = path.join(ROOT, 'lib', 'core')
const CORE_GRAPH_DIR = path.join(CORE_DIR, 'graph')
const GRAPH_FILE = path.join(ROOT, 'lib', 'graph.js')

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-graph-rules-core-'))
process.env.DSH_MEMU_HOME = home
const graph = await import('../lib/graph.js')
test.after(() => { fs.rmSync(home, { recursive: true, force: true }) })

test('core graph modules stay free of filesystem, state, memory and process env', () => {
  const files = fs.readdirSync(CORE_GRAPH_DIR, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.js'))
    .map(entry => path.join(CORE_GRAPH_DIR, entry.name))
  assert.ok(files.length >= 4, 'core graph scan must cover every module')
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8')
    const label = path.relative(ROOT, file).replace(/\\/g, '/')
    assert.doesNotMatch(source, /\bprocess\s*(?:\.\s*env|\[\s*['"]env['"]\s*\])/, `${label} reads process.env`)
    const patterns = [
      /(?:^|\n)\s*import\s+(?:[^;'"]*?\s+from\s+)?['"]([^'"]+)['"]/g,
      /(?:^|\n)\s*export\s+(?:\*(?:\s+as\s+[A-Za-z_$][\w$]*)?|\{[^}]*\})\s+from\s*['"]([^'"]+)['"]/g,
    ]
    for (const pattern of patterns) {
      for (const match of source.matchAll(pattern)) {
        const specifier = match[1]
        assert.ok(!['fs', 'node:fs', 'node:sqlite'].includes(specifier), `${label} imports ${specifier}`)
        if (!specifier.startsWith('.')) continue
        const target = path.resolve(path.dirname(file), specifier)
        const relativeToCore = path.relative(CORE_DIR, target)
        assert.equal(relativeToCore.startsWith('..') || path.isAbsolute(relativeToCore), false,
          `${label} imports outside lib/core: ${specifier}`)
        const relativeRepo = path.relative(ROOT, target).replace(/\\/g, '/')
        assert.notEqual(relativeRepo, 'lib/state.js', `${label} imports lib/state.js`)
        assert.notEqual(relativeRepo, 'lib/memory.js', `${label} imports lib/memory.js`)
      }
    }
  }
})

test('relationship retention and access cooldown are pure calculations', () => {
  assert.equal(hoursBetween('2026-01-01T00:00:00.000Z', '2026-01-01T02:00:00.000Z'), 2)
  assert.equal(hoursBetween('2026-01-01T02:00:00.000Z', '2026-01-01T00:00:00.000Z'), 0, 'clock rollback clamps elapsed hours to zero')
  assert.equal(hoursBetween(null, '2026-01-01T00:00:00.000Z'), 0)

  assert.equal(relationshipRetentionAt(1, 24), 0.5)
  assert.equal(relationshipRetentionAt(1, 48), 0.25)
  assert.equal(relationshipRetentionAt(0.8, 12, 24), Math.min(1, 0.8 * Math.pow(0.5, 0.5)))
  assert.equal(relationshipRetentionAt(1, -5), 1, 'clock rollback never boosts retention')
  assert.equal(relationshipRetentionAt(1, 0), 1)
  assert.equal(relationshipRetentionAt(0, 24), 0)
  assert.equal(relationshipRetentionAt(2, 12), 1, 'retention is capped at 1')

  assert.equal(accessRelationship(0.5, { now: 10_000_000, lastAccessAt: null }), 0.525)
  assert.equal(accessRelationship(0.5, { now: 10_000_000, lastAccessAt: new Date(10_000_000 - 1000).toISOString() }), 0.5, 'cooldown blocks a second bump')
  assert.equal(accessRelationship(0.5, { now: 10_000_000, lastAccessAt: new Date(10_000_000 - 3_600_000).toISOString() }), 0.525, 'access resumes once the cooldown elapses')
  assert.equal(accessRelationship(1, { now: 10_000_000, lastAccessAt: null }), 1)
})

test('name normalization and complete-name boundaries keep known cases', () => {
  assert.equal(graphDomain('  ＡＢＣ  '), 'abc')
  assert.equal(graphDomain('General / RP'), 'general / rp')
  assert.equal(graphDomain(null), '')
  assert.equal(graphDomain(undefined), '')

  assert.equal(hasCompleteEntityName('Lin', 'The name is Lin and she left'), true)
  assert.equal(hasCompleteEntityName('Lin', 'Her name is Lin'), true)
  assert.equal(hasCompleteEntityName('Lin', 'Lin'), true)
  assert.equal(hasCompleteEntityName('Lin', 'Linear algebra'), false, 'a longer word is not a complete name')
  assert.equal(hasCompleteEntityName('Atlas', 'Atlas!'), true)
  assert.equal(hasCompleteEntityName('阿澈', '她叫阿澈'), true)
  assert.equal(hasCompleteEntityName('阿澈', '她叫阿澈。'), true)
  assert.equal(hasCompleteEntityName('阿澈', '名字是「阿澈」'), true)
  assert.equal(hasCompleteEntityName('', 'anything'), false)

  assert.deepEqual(normalizeAliases(['  Zhou ', 'Zhou', '', '  ', 'Old Zhou']), ['Zhou', 'Old Zhou'])
  assert.equal(normalizeAliases(Array.from({ length: 35 }, (_, index) => `alias-${index}`)).length, 30)
  assert.equal(normalizeAliases(['a'.repeat(130)])[0].length, 120)
  assert.throws(() => normalizeAliases('Zhou'), /aliases must be an array of strings/)
  assert.throws(() => normalizeAliases(['Zhou', 3]), /aliases must be an array of strings/)
})

test('merge candidate rules classify containment, edit distance and CJK name cores', () => {
  assert.deepEqual(MERGE_REASON_ORDER, { containment: 0, 'edit-distance': 1, 'name-core': 2 })
  assert.equal(MERGE_REJECTION_LIMIT, 1000)
  assert.equal(MERGE_SCAN_PAIR_LIMIT, 4096)

  assert.equal(compareText('a', 'b'), -1)
  assert.equal(compareText('b', 'a'), 1)
  assert.equal(compareText('a', 'a'), 0)

  assert.equal(withinEditDistance('lin', 'liu', 1), true)
  assert.equal(withinEditDistance('lin', 'liu', 0), false)
  assert.equal(withinEditDistance('abc', 'xyz', 3), true)
  assert.equal(withinEditDistance('abc', 'xyz', 2), false)
  assert.equal(withinEditDistance('lin', 'lin', 0), true)
  assert.equal(withinEditDistance('lin', 'linmian', 2), false, 'length gap exceeds the edit budget')

  assert.equal(isNameCorePair('欢欢', '顾清欢'), true)
  assert.equal(isNameCorePair('欢', '顾清欢'), true)
  assert.equal(isNameCorePair('晴', '顾清欢'), false)
  assert.equal(isNameCorePair('空气', '气候'), false, 'one shared character is not a name core')
  assert.equal(isNameCorePair('lin', 'linmian'), false, 'rule is CJK only')
  assert.equal(isNameCorePair('欢欢', '顾清欢欢欢欢'), false, 'longer side is capped at five characters')

  const containment = entityMergePair({ id: 'a', kind: 'person', key: 'lin' }, { id: 'b', kind: 'person', key: 'linmian' })
  assert.deepEqual(containment, { sourceId: 'a', targetId: 'b', reason: 'containment', sourceKey: 'lin', targetKey: 'linmian' })

  const editDistance = entityMergePair({ id: 'a', kind: 'person', key: 'lin' }, { id: 'b', kind: 'person', key: 'liu' })
  assert.deepEqual(editDistance, { sourceId: 'b', targetId: 'a', reason: 'edit-distance', sourceKey: 'liu', targetKey: 'lin' })

  const nameCore = entityMergePair({ id: 'a', kind: 'person', key: '顾清欢' }, { id: 'b', kind: 'person', key: '欢欢' })
  assert.deepEqual(nameCore, { sourceId: 'b', targetId: 'a', reason: 'name-core', sourceKey: '欢欢', targetKey: '顾清欢' })

  assert.equal(entityMergePair({ id: 'a', kind: 'person', key: 'lin' }, { id: 'b', kind: 'place', key: 'linmian' }), null, 'kinds must match')
  assert.equal(entityMergePair({ id: 'a', kind: 'person', key: 'lin' }, { id: 'b', kind: 'person', key: 'lin' }), null, 'identical keys are not candidates')
})

test('mergeReviewIdentity is order-independent and stays a sha256 signature', () => {
  const left = { id: 'b', kind: 'person', key: 'lin' }
  const right = { id: 'a', kind: 'person', key: 'linmian' }
  const identity = mergeReviewIdentity(left, right)
  const expectedSignature = createHash('sha256')
    .update(JSON.stringify([['a', 'person', 'linmian'], ['b', 'person', 'lin']]))
    .digest('hex')
  assert.equal(identity.key, '["a","b"]')
  assert.equal(identity.signature, expectedSignature)
  assert.equal(identity.signature, '9350f8cae34ede52effcb2040a3dd8c3ec688d5c056ffc57ac72666754e6841d')
  assert.deepEqual(mergeReviewIdentity(right, left), identity)
})

test('graph.js re-exports the original public functions from core by identity', () => {
  assert.equal(graph.relationshipRetentionAt, relationshipRetentionAt)
  assert.equal(graph.accessRelationship, accessRelationship)
  assert.equal(graph.hasCompleteEntityName, hasCompleteEntityName)
  assert.equal(graph.graphDomain, graphDomain)
  assert.equal(graph.MERGE_SCAN_PAIR_LIMIT, MERGE_SCAN_PAIR_LIMIT)
  assert.equal(graph.relationshipRetentionAt(1, 24), 0.5)

  const graphSource = fs.readFileSync(GRAPH_FILE, 'utf8')
  for (const helper of [
    'relationshipRetentionAt', 'accessRelationship', 'hasCompleteEntityName', 'graphDomain',
    'normalizeAliases', 'compareText', 'withinEditDistance', 'isNameCorePair',
    'entityMergePair', 'mergeReviewIdentity',
  ]) {
    assert.doesNotMatch(graphSource, new RegExp(`function\\s+${helper}\\b`), `graph.js must not keep a duplicate ${helper}`)
  }
  assert.doesNotMatch(graphSource, /const\s+MERGE_SCAN_PAIR_LIMIT\s*=/)
})
