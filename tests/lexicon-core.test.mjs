import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as core from '../lib/core/lexicon/index.js'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-lexicon-core-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home
const lexicon = await import('../lib/lexicon.js')

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CORE_DIR = path.resolve(HERE, '../lib/core')
const CORE_LEXICON_DIR = path.join(CORE_DIR, 'lexicon')

test.after(() => {
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

function jsFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name)
    return entry.isDirectory() ? jsFiles(full) : entry.isFile() && entry.name.endsWith('.js') ? [full] : []
  })
}

test('core lexicon modules stay pure and never import IO, state, memory or process environment', () => {
  const files = jsFiles(CORE_LEXICON_DIR)
  assert.ok(files.length >= 6, 'core lexicon must contain the extracted pure modules')
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8')
    assert.doesNotMatch(source, /\bprocess\s*(?:\.\s*env|\[\s*['"]env['"]\s*\])/, path.relative(CORE_DIR, file))
    const imports = [...source.matchAll(/(?:from\s*|import\s*\(\s*)['"]([^'"]+)['"]/g)].map(match => match[1])
    for (const specifier of imports) {
      assert.equal(/^(?:node:)?(?:fs|child_process|sqlite|sqlite3)(?:\/|$)/.test(specifier), false,
        `${path.relative(CORE_DIR, file)} imports ${specifier}`)
      if (!specifier.startsWith('.')) continue
      const target = path.resolve(path.dirname(file), specifier)
      const relative = path.relative(CORE_DIR, target)
      assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative),
        `${path.relative(CORE_DIR, file)} crosses out of core through ${specifier}`)
    }
  }
})

test('normalize helpers keep known lexeme, list and evidence results', () => {
  assert.equal(core.normalizeLexeme('糖 刀！'), '糖刀')
  assert.equal(core.normalizeLexeme('Ｔｅａ, Time!'), 'teatime')
  assert.equal(core.normalizeLexeme('Tea-time…'), 'teatime')
  assert.equal(core.normalizeLexeme('  '), '')
  assert.equal(core.normalizeLexeme('!!!'), '')

  assert.equal(core.clip('abcdef', 3), 'abc')
  assert.equal(core.clip('abc', 5), 'abc')
  assert.equal(core.clip(null, 5), '')
  assert.equal(core.clip(12345, 2), '12')

  assert.deepEqual(core.normalizeStringList(['  a ', '', 'bbbb'], { maxCount: 2, maxChars: 3, label: 'TEST' }), ['a', 'bbb'])
  assert.deepEqual(core.normalizeStringList(null, { maxCount: 2, maxChars: 3, label: 'TEST' }), [])
  assert.throws(() => core.normalizeStringList('not-an-array', { maxCount: 2, maxChars: 3, label: 'TEST' }),
    error => error.code === 'LEXICON_INVALID_TEST')

  assert.deepEqual(core.normalizeEvidence([
    { kind: 'message', id: 'm1', quote: '  hi  ' },
    null,
    { id: '', quote: '   ' },
  ]), [{ kind: 'message', id: 'm1', quote: '  hi  ' }])
  const long = core.normalizeEvidence([{ kind: 'message', id: 'e'.repeat(300), quote: 'q'.repeat(500) }])[0]
  assert.equal(long.id.length, 160)
  assert.equal(long.quote.length, 200)
  assert.deepEqual(core.normalizeEvidence(undefined), [])
  assert.throws(() => core.normalizeEvidence('not-an-array'), error => error.code === 'LEXICON_INVALID_EVIDENCE')

  assert.equal(core.sensitiveLexiconEntry({ sensitivity: 'sensitive' }), true)
  assert.equal(core.sensitiveLexiconEntry({ kind: 'trigger' }), true)
  assert.equal(core.sensitiveLexiconEntry({ kind: 'trigger', sensitivity: 'normal' }), false)
  assert.equal(core.sensitiveLexiconEntry({ kind: 'term', sensitivity: 'normal' }), false)
})

test('smartLexemeQuery blocks matches inside Latin words and splits sentence boundaries', () => {
  const email = core.smartLexemeQuery('my email')
  assert.equal(email.text, 'myemail')
  assert.equal(email.includes('ai'), false)

  const standalone = core.smartLexemeQuery('AI 助手')
  assert.equal(standalone.text, 'ai助手')
  assert.equal(standalone.includes('ai'), true)

  assert.equal(core.smartLexemeQuery('hi。there').text, 'hi\nthere')
  assert.equal(core.smartLexemeQuery('hi。').text, 'hi')
})

test('sensitiveDelta reports exactly the documented sensitive fields', () => {
  assert.deepEqual(core.SENSITIVE_FIELDS, ['term', 'kind', 'sensitivity', 'context', 'meaning'])
  const base = {
    term: '糖刀', kind: 'meme', sensitivity: 'normal', context: { channelId: 'c1' }, meaning: '旧义',
    usage: '旧用法', aliases: ['a'], strength: 0.5, evidence: [],
  }
  assert.deepEqual(core.sensitiveDelta(base, {
    ...base, usage: '新用法', aliases: ['b'], strength: 0.9, evidence: [{ id: 'x' }],
  }), [])
  assert.deepEqual(core.sensitiveDelta(base, { ...base, meaning: '新义' }), ['meaning'])
  assert.deepEqual(core.sensitiveDelta(base, { ...base, term: '糖刀2', context: { channelId: 'c2' } }), ['term', 'context'])
})

test('findScopeCollision scopes by sameFactContext and ignores other scopes', () => {
  const terms = {
    t1: {
      term: '糖刀', normalizedTerm: '糖刀', normalizedAliases: ['藏刀'],
      context: { channelId: 'c1', characterId: 'hero' }, status: 'active',
    },
  }
  assert.equal(core.findScopeCollision(terms, {
    normalizedTerm: '糖刀', normalizedAliases: [], context: { channelId: 'c1', characterId: 'hero' },
  })?.termId, 't1')
  assert.equal(core.findScopeCollision(terms, {
    normalizedTerm: '糖刀', normalizedAliases: [], context: { channelId: 'c1', characterId: 'other' },
  }), null)
  assert.equal(core.findScopeCollision(terms, {
    normalizedTerm: '糖刀', normalizedAliases: [], context: { channelId: 'c1' },
  }), null)
  assert.equal(core.findScopeCollision(terms, {
    normalizedTerm: '藏刀', normalizedAliases: [], context: { channelId: 'c1', characterId: 'hero' },
  })?.via, 'alias')
})

test('findScopeCollision gates archived entries behind includeArchived and exact-term equality', () => {
  const terms = {
    archived: {
      term: '旧词', normalizedTerm: '旧词', normalizedAliases: ['旧别名'],
      context: { channelId: 'c1' }, status: 'archived',
    },
  }
  assert.equal(core.findScopeCollision(terms, {
    normalizedTerm: '旧词', normalizedAliases: [], context: { channelId: 'c1' },
  }), null)
  const hit = core.findScopeCollision(terms, {
    normalizedTerm: '旧词', normalizedAliases: [], context: { channelId: 'c1' }, includeArchived: true,
  })
  assert.equal(hit?.termId, 'archived')
  assert.equal(hit?.via, 'archived')
  assert.equal(core.findScopeCollision(terms, {
    normalizedTerm: '旧别名', normalizedAliases: [], context: { channelId: 'c1' }, includeArchived: true,
  }), null, 'archived entries only occupy the exact term')
  assert.equal(core.findScopeCollision(terms, {
    normalizedTerm: '旧词', normalizedAliases: [], context: { channelId: 'c2' }, includeArchived: true,
  }), null)
})

test('findScopeCollision treats rejected tombstones as skippable only when requested', () => {
  const terms = {
    tomb: {
      term: '糖刀', normalizedTerm: '糖刀', normalizedAliases: ['藏刀'], context: {}, status: 'rejected',
    },
  }
  assert.equal(core.findScopeCollision(terms, {
    normalizedTerm: '糖刀', normalizedAliases: [], context: {},
  })?.termId, 'tomb')
  assert.equal(core.findScopeCollision(terms, {
    normalizedTerm: '糖刀', normalizedAliases: [], context: {}, skipRejected: true,
  }), null)
  assert.equal(core.findScopeCollision(terms, {
    normalizedTerm: '藏刀', normalizedAliases: [], context: {},
  })?.via, 'alias')
  assert.equal(core.findScopeCollision(terms, {
    normalizedTerm: '藏刀', normalizedAliases: [], context: {}, skipRejected: true,
  }), null)
})

test('findScopeCollision ranks active targets before archived entries and legacy revision drafts', () => {
  const draft = {
    term: '糖刀', normalizedTerm: '糖刀', normalizedAliases: [], context: {}, status: 'active', revisionOf: 'target',
  }
  const target = { term: '糖刀', normalizedTerm: '糖刀', normalizedAliases: [], context: {}, status: 'active' }
  const archived = { term: '糖刀', normalizedTerm: '糖刀', normalizedAliases: [], context: {}, status: 'archived' }
  const terms = { draft, target }

  const activeHit = core.findScopeCollision(terms, { normalizedTerm: '糖刀', normalizedAliases: [], context: {} })
  assert.equal(activeHit?.termId, 'target')
  assert.equal(core.findScopeCollision(terms, {
    normalizedTerm: '糖刀', normalizedAliases: [], context: {}, ignoreTermId: 'target',
  })?.termId, 'draft')
  assert.equal(core.findScopeCollision({ draft, archived, target }, {
    normalizedTerm: '糖刀', normalizedAliases: [], context: {}, includeArchived: true,
  })?.termId, 'target')
  assert.equal(core.findScopeCollision({ draft, archived }, {
    normalizedTerm: '糖刀', normalizedAliases: [], context: {}, includeArchived: true,
  })?.termId, 'archived')
})

test('buildLexiconIndex builds status groups, surface maps and deterministic display order', () => {
  const data = {
    terms: {
      a: { term: 'Alpha', normalizedTerm: 'alpha', normalizedAliases: ['a1'], status: 'active', strength: 0.5, updatedAt: '2026-01-01', context: {} },
      b: { term: 'Beta', normalizedTerm: 'beta', normalizedAliases: [], status: 'active', strength: 0.9, updatedAt: '2025-01-01', context: {} },
      c: { term: 'Old', normalizedTerm: 'old', normalizedAliases: [], status: 'archived', strength: 0.4, updatedAt: '2026-01-01', context: {} },
      d: { term: 'Legacy', normalizedTerm: 'legacy', normalizedAliases: [], status: 'pending', strength: 0.7, updatedAt: '2026-01-01', context: {} },
      e: { term: 'Tomb', normalizedTerm: 'tomb', normalizedAliases: [], status: 'rejected', strength: 1, updatedAt: '2026-01-01', context: {} },
    },
  }
  const index = core.buildLexiconIndex(data)
  assert.deepEqual(index.activeEntries.map(item => item.termId), ['b', 'a'])
  assert.deepEqual(index.archivedEntries.map(item => item.termId), ['c'])
  assert.deepEqual(index.pendingEntries.map(item => item.termId), ['d'])
  assert.equal(index.activeEntries.some(item => item.termId === 'e'), false)
  assert.deepEqual(index.byNormalizedTerm.get('alpha'), ['a'])
  assert.deepEqual(index.byAlias.get('a1'), ['a'])
  assert.deepEqual(index.surfacesByTerm.get('a'), [
    { surface: 'alpha', via: 'term' },
    { surface: 'a1', via: 'alias' },
  ])
  assert.equal(index.prefixBuckets.get('al').has('a'), true)
  assert.equal(index.prefixBuckets.get('a1').has('a'), true)
  assert.equal(index.grams.get('a1').has('a'), true)
})

test('textBuckets, diceFallback and hitOf preserve pure matching behaviour', () => {
  const index = {
    prefixBuckets: new Map([
      ['ab', new Set(['t1', 't2'])],
      ['bc', new Set(['t1'])],
      ['cd', new Set(['t1'])],
    ]),
  }
  assert.deepEqual(core.textBuckets('abcdab', index), ['ab', 'bc', 'cd', 'da'])
  assert.deepEqual(core.textBuckets('abcdab', index, 2), ['ab', 'bc'])

  const candidates = [
    { termId: 't1', normalizedTerm: '糖刀', normalizedAliases: [], strength: 0.5, confidence: 0.8 },
    { termId: 't2', normalizedTerm: '糖', normalizedAliases: [], strength: 1, confidence: 1 },
  ]
  assert.deepEqual(core.diceFallback('这个糖刀很好', candidates).map(hit => [hit.termId, hit.kindOfHit, hit.score]), [['t1', 'dice', 1]])
  assert.deepEqual(core.diceFallback('', candidates), [])
  assert.deepEqual(core.diceFallback('这个糖刀很好', candidates, { threshold: 1.01 }), [])

  const hit = core.hitOf({
    term: '触发词', normalizedTerm: '触发词', kind: 'trigger', meaning: 'm', usage: 'u',
    strength: 0.7, confidence: 0.9, context: {}, updatedAt: 't', status: 'active',
  }, 'lex-1', 'exact-term', 1)
  assert.equal(hit.sensitivity, 'sensitive')
  assert.deepEqual(hit.hitCounts, { candidate: 0, injection: 0, query: 0 })
  assert.equal(hit.termId, 'lex-1')
  assert.equal(hit.kindOfHit, 'exact-term')
  assert.equal(hit.score, 1)
})

test('scoring helpers keep bounded frequency prior and deterministic ranking', () => {
  assert.equal(core.usageLowerBound(undefined), 0)
  assert.equal(core.usageLowerBound({ candidate: 0, injection: 0, query: 0 }), 0)
  const bad = core.usageLowerBound({ candidate: 10, injection: 1 })
  const good = core.usageLowerBound({ candidate: 10, injection: 9 })
  const full = core.usageLowerBound({ candidate: 10, injection: 10 })
  assert.ok(bad > 0 && good > bad && full > good && full <= 1)

  const entries = [
    { termId: 'b', entry: { strength: 0.5, updatedAt: '2026-01-01' } },
    { termId: 'a', entry: { strength: 0.5, updatedAt: '2026-01-01' } },
    { termId: 'c', entry: { strength: 0.9, updatedAt: '2025-01-01' } },
    { termId: 'd', entry: { strength: 0.5, updatedAt: '2026-02-01' } },
  ]
  assert.deepEqual([...entries].sort(core.displayRank).map(item => item.termId), ['c', 'd', 'a', 'b'])

  const base = {
    strength: 0.5, confidence: 0.8, hitCounts: { candidate: 0, injection: 0, query: 0 },
    updatedAt: '2026-01-01', context: {},
  }
  const hits = [
    { ...base, termId: 'dice', kindOfHit: 'dice', score: 0.9, sensitivity: 'normal' },
    { ...base, termId: 'alias', kindOfHit: 'exact-alias', score: 0.7, sensitivity: 'normal' },
    { ...base, termId: 'term', kindOfHit: 'exact-term', score: 0.5, sensitivity: 'normal' },
    { ...base, termId: 'sensitive', kindOfHit: 'dice', score: 0.1, sensitivity: 'sensitive' },
  ]
  assert.deepEqual(core.rankLexiconHits(hits).map(hit => hit.termId), ['sensitive', 'term', 'alias', 'dice'])
  assert.deepEqual(core.rankLexiconHits(hits).map(hit => hit.termId), core.stableRank(hits).map(hit => hit.termId))
})

test('lexiconRecallHit applies the automatic sensitive allowlist', () => {
  const sensitive = {
    termId: 'lex-1', term: '禁词', kind: 'trigger', meaning: 'secret meaning', usage: 'secret usage',
    sensitivity: 'sensitive', kindOfHit: 'exact-term', score: 1, context: { channelId: 'c1' }, hitCounts: {},
  }
  const automatic = core.lexiconRecallHit(sensitive)
  assert.deepEqual(Object.keys(automatic).sort(), ['kindOfHit', 'matchedBy', 'ref', 'score', 'sensitivity', 'term', 'termId'])
  assert.equal(automatic.ref, '[lex:lex-1]')
  assert.equal(automatic.matchedBy, 'exact-term')
  assert.equal('meaning' in automatic, false)
  assert.equal('usage' in automatic, false)

  const explicit = core.lexiconRecallHit(sensitive, { automatic: false })
  assert.equal(explicit.meaning, 'secret meaning')
  assert.equal(explicit.ref, '[lex:lex-1]')
  assert.equal(explicit.matchedBy, 'exact-term')

  const normal = core.lexiconRecallHit({
    termId: 'lex-2', term: '普通', kind: 'term', meaning: '释义', sensitivity: 'normal',
    kindOfHit: 'exact-term', score: 1,
  })
  assert.equal(normal.meaning, '释义')
  assert.equal(normal.sensitivity, 'normal')
})

test('lexicon.js re-exports the exact core function and constant references', () => {
  const functions = ['normalizeLexeme', 'usageLowerBound', 'rankLexiconHits', 'lexiconRecallHit']
  for (const name of functions) {
    assert.equal(typeof core[name], 'function', `core.${name} must be a function`)
    assert.equal(lexicon[name], core[name], `lexicon.${name} must re-export the core reference`)
  }
  const constants = [
    'LEXICON_DICE_THRESHOLD', 'LEXICON_MAX_BUCKETS', 'LEXICON_MAX_CANDIDATES',
    'LEXICON_MAX_TERMS', 'LEXICON_MIN_INCLUDE_LEN', 'HIT_COUNT_CAP', 'WILSON_Z',
  ]
  for (const name of constants) {
    assert.equal(lexicon[name], core[name], `lexicon.${name} must match the core value`)
  }
  for (const name of [
    'smartLexemeQuery', 'clip', 'sensitiveLexiconEntry', 'normalizeStringList', 'normalizeEvidence',
    'findScopeCollision', 'sensitiveDelta', 'displayRank', 'buildLexiconIndex', 'textBuckets',
    'diceFallback', 'hitOf', 'effectiveWeight', 'stableRank',
  ]) {
    assert.equal(typeof core[name], 'function', `core.${name} must be a function`)
  }
})
