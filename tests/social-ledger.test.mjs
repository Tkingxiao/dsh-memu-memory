import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-social-ledger-'))
process.env.DSH_MEMU_MEMORY_HOME = home
process.env.DSH_MEMU_HOME = home

const social = await import('../lib/social-ledger.js')
const { socialLedgerPath } = await import('../lib/paths.js')
const MODULE_URL = new URL('../lib/social-ledger.js', import.meta.url).href

const DAY = 86_400_000
const iso = ms => new Date(ms).toISOString()
const recent = (msAgo = 120_000) => iso(Date.now() - msAgo)
let sequence = 0

function nextLibraryId(prefix = 'lib') {
  sequence += 1
  return `${prefix}_${process.pid}_${sequence}`
}

function baseScope(overrides = {}) {
  return {
    channelId: 'channel-alpha-secret',
    characterId: 'character-alpha',
    worldId: 'world-alpha-secret',
    branchId: 'branch-alpha-secret',
    ...overrides,
  }
}

function presenceInput(libraryId, overrides = {}) {
  sequence += 1
  const {
    at = recent(120_000),
    scopeKey = baseScope(),
    actors = ['speaker-a'],
    sourceEventId = `presence-event-${sequence}`,
    ...rest
  } = overrides
  return { libraryId, at, scopeKey, actors, sourceEventId, ...rest }
}

function disclosureInput(libraryId, overrides = {}) {
  sequence += 1
  const {
    at = recent(120_000),
    scopeKey = baseScope(),
    audience = ['character-alpha'],
    memoryId = 'memory-alpha',
    evidenceId = 'evidence-alpha',
    sourceEventId = `disclosure-event-${sequence}`,
    ...rest
  } = overrides
  return { libraryId, at, scopeKey, audience, memoryId, evidenceId, sourceEventId, ...rest }
}

function readLedger(libraryId) {
  return JSON.parse(fs.readFileSync(socialLedgerPath(libraryId), 'utf8'))
}

test.after(() => {
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

test('constants and pure helpers expose version, limit, enable switch and strict scope matching', () => {
  assert.equal(social.SOCIAL_LEDGER_VERSION, 1)
  assert.equal(social.SOCIAL_LEDGER_MAX_ENTRIES, 5000)
  assert.equal(social.socialLedgerEnabled(), true)
  assert.equal(social.socialLedgerEnabled({}), true)
  assert.equal(social.socialLedgerEnabled(null), true)
  assert.equal(social.socialLedgerEnabled({ socialLedgerEnabled: false }), false)

  assert.deepEqual(
    social.scopeOf({ channelId: ' ch ', speakerId: 'spk', characterId: 'char', worldId: '', branchId: undefined }),
    { channelId: 'ch', characterId: 'char' },
  )
  assert.deepEqual(social.scopeOf(null), {})
  assert.deepEqual(social.scopeOf({ channelId: 'bad\nid' }), {})

  const full = { channelId: 'c', characterId: 'x', worldId: 'w', branchId: 'b' }
  assert.equal(social.scopeCovers(full, { ...full }), true)
  assert.equal(social.scopeCovers(full, { characterId: 'x' }), false)
  assert.equal(social.scopeCovers(full, { ...full, channelId: 'other' }), false)
  assert.equal(social.scopeCovers({ channelId: 'c' }, { channelId: 'c', characterId: '' }), true)
  assert.equal(social.scopeCovers(null, {}), true)
})

test('a missing ledger is an empty healthy ledger and read APIs never create the file', () => {
  const libraryId = nextLibraryId('missing')
  const file = socialLedgerPath(libraryId)
  assert.equal(fs.existsSync(file), false)

  const health = social.ledgerHealth(libraryId)
  assert.equal(health.ok, true)
  assert.equal(health.corrupt, false)
  assert.equal(health.exists, false)
  assert.equal(health.path, file)

  assert.deepEqual(social.listSocialLedger(libraryId), {
    presence: [], disclosures: [], totalPresence: 0, totalDisclosure: 0,
  })
  assert.equal(social.presenceAt(libraryId, baseScope(), Date.now()), null)
  assert.deepEqual(social.presenceRecords(libraryId, baseScope()), [])
  assert.deepEqual(social.knownTo(libraryId, 'memory-x', baseScope()), {
    actors: [], fromPresence: [], fromDisclosure: [], sources: [],
  })
  assert.deepEqual(social.activityForCharacter(libraryId, 'character-alpha'), { lastAt: null, records: [] })
  assert.equal(fs.existsSync(file), false, 'read paths must not create an empty ledger')
})

test('recordPresence normalizes fields, dedupes replay deterministically and survives a fresh process', () => {
  const libraryId = nextLibraryId('presence')
  const at = iso(Date.now() - 5 * 60_000)
  const input = {
    libraryId,
    at,
    scopeKey: { channelId: ' channel-1 ', characterId: 'char-1', worldId: '', branchId: 'branch-1' },
    actors: ['speaker-b', 'speaker-a', 'speaker-a'],
    sourceEventId: ' evt-001 ',
    basis: 'inbound-batch',
    now: Date.now(),
  }
  const first = social.recordPresence(input)
  assert.deepEqual(first, { ok: true, id: first.id, duplicate: false })
  assert.match(first.id, /^p-[0-9a-f]{16}$/)

  const raw = readLedger(libraryId)
  assert.deepEqual(Object.keys(raw), ['version', 'libraryId', 'updatedAt', 'presence', 'disclosures'])
  assert.equal(raw.version, 1)
  assert.equal(raw.libraryId, libraryId)
  assert.ok(Number.isFinite(Date.parse(raw.updatedAt)))
  assert.equal(raw.presence.length, 1)
  assert.equal(raw.disclosures.length, 0)

  const record = raw.presence[0]
  assert.deepEqual(record, {
    id: first.id,
    at: new Date(at).toISOString(),
    scopeKey: { channelId: 'channel-1', characterId: 'char-1', branchId: 'branch-1' },
    actors: ['speaker-a', 'speaker-b'],
    sourceEventId: 'evt-001',
    basis: 'inbound-batch',
  })
  assert.deepEqual(Object.keys(record), ['id', 'at', 'scopeKey', 'actors', 'sourceEventId', 'basis'])

  const replay = social.recordPresence({ ...input, at: iso(Date.now() - 60_000) })
  assert.deepEqual(replay, { ok: true, id: first.id, duplicate: true })
  assert.equal(readLedger(libraryId).presence.length, 1)
  assert.equal(readLedger(libraryId).presence[0].at, record.at, 'first write wins on replay')

  const another = social.recordPresence({ ...input, actors: ['speaker-c'] })
  assert.equal(another.ok, true)
  assert.notEqual(another.id, first.id)
  assert.equal(readLedger(libraryId).presence.length, 2)

  const probe = [
    `import { listSocialLedger } from ${JSON.stringify(MODULE_URL)}`,
    `const result = listSocialLedger(${JSON.stringify(libraryId)})`,
    'process.stdout.write(JSON.stringify({ presence: result.totalPresence, disclosure: result.totalDisclosure, ids: result.presence.map(item => item.id) }))',
  ].join('; ')
  const output = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', probe], {
    env: { ...process.env, DSH_MEMU_MEMORY_HOME: home, DSH_MEMU_HOME: home },
    encoding: 'utf8',
  }))
  assert.equal(output.presence, 2)
  assert.equal(output.disclosure, 0)
  assert.ok(output.ids.includes(first.id))
  assert.ok(output.ids.includes(another.id))
})

test('recordDisclosure stores normalized audience and references with deterministic kind-sensitive ids', () => {
  const libraryId = nextLibraryId('disclosure')
  const at = iso(Date.now() - 3 * 60_000)
  const first = social.recordDisclosure({
    libraryId,
    at,
    memoryId: ' memory-1 ',
    evidenceId: ' evidence-1 ',
    audience: ['char-b', 'char-a', 'char-a'],
    scopeKey: { channelId: 'c', characterId: 'char-a' },
    sourceEventId: 'evt-d1',
  })
  assert.equal(first.ok, true)
  assert.equal(first.duplicate, false)
  assert.match(first.id, /^d-[0-9a-f]{16}$/)

  const record = readLedger(libraryId).disclosures[0]
  assert.deepEqual(record, {
    id: first.id,
    at: new Date(at).toISOString(),
    memoryId: 'memory-1',
    evidenceId: 'evidence-1',
    audience: ['char-a', 'char-b'],
    scopeKey: { channelId: 'c', characterId: 'char-a' },
    sourceEventId: 'evt-d1',
    kind: 'assistant-said',
  })
  assert.deepEqual(Object.keys(record), ['id', 'at', 'memoryId', 'evidenceId', 'audience', 'scopeKey', 'sourceEventId', 'kind'])

  const replay = social.recordDisclosure({
    libraryId,
    at,
    memoryId: 'memory-1',
    evidenceId: 'evidence-1',
    audience: ['char-b', 'char-a'],
    scopeKey: { characterId: 'char-a', channelId: 'c' },
    sourceEventId: 'evt-d1',
  })
  assert.deepEqual(replay, { ok: true, id: first.id, duplicate: true })

  const manual = social.recordDisclosure({
    libraryId,
    at,
    memoryId: 'memory-1',
    evidenceId: 'evidence-1',
    audience: ['char-b', 'char-a'],
    scopeKey: { characterId: 'char-a', channelId: 'c' },
    sourceEventId: 'evt-d1',
    kind: 'manual-confirm',
  })
  assert.equal(manual.ok, true)
  assert.notEqual(manual.id, first.id, 'kind participates in the deterministic id')
  assert.equal(readLedger(libraryId).disclosures.find(item => item.id === manual.id).kind, 'manual-confirm')

  const noRefs = social.recordDisclosure({
    libraryId,
    at,
    audience: ['char-a'],
    scopeKey: { characterId: 'char-a' },
    sourceEventId: 'evt-d2',
  })
  assert.equal(noRefs.ok, true)
  const noRefRecord = readLedger(libraryId).disclosures.find(item => item.id === noRefs.id)
  assert.equal(noRefRecord.memoryId, null)
  assert.equal(noRefRecord.evidenceId, null)
})

test('invalid inputs fail softly with structured errors and never throw or leave files behind', () => {
  const libraryId = nextLibraryId('invalid')
  const expectRecordFailure = (fn, error) => {
    let output
    assert.doesNotThrow(() => { output = fn() })
    assert.equal(output.ok, false)
    assert.equal(output.id, null)
    assert.equal(output.duplicate, false)
    assert.equal(output.error, error)
    return output
  }

  expectRecordFailure(() => social.recordPresence({ ...presenceInput(libraryId), libraryId: '../escape' }), 'invalid-library-id')
  expectRecordFailure(() => social.recordPresence({ ...presenceInput(libraryId), sourceEventId: '   ' }), 'invalid-source-event-id')
  expectRecordFailure(() => social.recordPresence({ ...presenceInput(libraryId), sourceEventId: 123 }), 'invalid-source-event-id')
  expectRecordFailure(() => social.recordPresence({ ...presenceInput(libraryId), actors: [] }), 'invalid-actors')
  expectRecordFailure(() => social.recordPresence({ ...presenceInput(libraryId), actors: ['ok', ''] }), 'invalid-actors')
  expectRecordFailure(() => social.recordPresence({ ...presenceInput(libraryId), actors: Array.from({ length: 31 }, (_, i) => `spk-${i}`) }), 'invalid-actors')
  expectRecordFailure(() => social.recordPresence({ ...presenceInput(libraryId), basis: 'guess' }), 'invalid-basis')
  expectRecordFailure(() => social.recordPresence({ ...presenceInput(libraryId), at: 'not-a-date' }), 'invalid-at')
  expectRecordFailure(() => social.recordPresence({ ...presenceInput(libraryId), at: 123 }), 'invalid-at')
  expectRecordFailure(() => social.recordPresence({ ...presenceInput(libraryId), at: '2026-02-30T10:00:00Z' }), 'invalid-at')
  expectRecordFailure(() => social.recordPresence({ ...presenceInput(libraryId), at: '2026-12-17T25:00:00Z' }), 'invalid-at')
  expectRecordFailure(() => social.recordPresence({ ...presenceInput(libraryId), scopeKey: { channelId: 'bad\nchannel' } }), 'invalid-scope')
  expectRecordFailure(() => social.recordPresence({ ...presenceInput(libraryId), scopeKey: 'channel' }), 'invalid-scope')
  expectRecordFailure(() => social.recordPresence({ ...presenceInput(libraryId), now: 'bad-now' }), 'invalid-now')
  expectRecordFailure(() => social.recordDisclosure({ ...disclosureInput(libraryId), memoryId: 42 }), 'invalid-memory-id')
  expectRecordFailure(() => social.recordDisclosure({ ...disclosureInput(libraryId), evidenceId: {} }), 'invalid-evidence-id')
  expectRecordFailure(() => social.recordDisclosure({ ...disclosureInput(libraryId), audience: [] }), 'invalid-audience')
  expectRecordFailure(() => social.recordDisclosure({ ...disclosureInput(libraryId), kind: 'model-claim' }), 'invalid-kind')
  expectRecordFailure(() => social.recordPresence(null), 'invalid-input')
  expectRecordFailure(() => social.recordDisclosure(null), 'invalid-input')
  expectRecordFailure(() => social.recordDisclosure(), 'invalid-library-id')
  assert.equal(fs.existsSync(socialLedgerPath(libraryId)), false, 'rejected writes leave no file')

  const badList = social.listSocialLedger('../escape')
  assert.deepEqual(badList.presence, [])
  assert.deepEqual(badList.disclosures, [])
  assert.equal(badList.error, 'invalid-library-id')
  assert.equal(social.listSocialLedger(libraryId, { kind: 'other' }).error, 'invalid-kind')
  assert.equal(social.listSocialLedger(libraryId, { scopeKey: [] }).error, 'invalid-scope')
  assert.equal(social.presenceAt('../escape', baseScope(), Date.now()), null)
  assert.equal(social.presenceAt(libraryId, baseScope(), 'bad'), null)
  assert.equal(social.presenceAt(libraryId, baseScope(), Date.now(), { windowMs: -1 }), null)

  const badKnown = social.knownTo(libraryId, '', baseScope())
  assert.deepEqual(badKnown.actors, [])
  assert.equal(badKnown.error, 'invalid-memory-id')
  assert.equal(social.knownTo(libraryId, 'memory-x', baseScope(), { at: 'bad' }).error, 'invalid-at')
  const badActivity = social.activityForCharacter(libraryId, 'character-alpha', { before: 'bad' })
  assert.deepEqual(badActivity.records, [])
  assert.equal(badActivity.error, 'invalid-before')
  assert.deepEqual(social.activityForCharacter(libraryId, ''), { lastAt: null, records: [] })

  const badDelete = social.deleteSocialRecord(libraryId, { kind: 'presence', id: 'p-x', scopeKey: 'bad' })
  assert.equal(badDelete.ok, false)
  assert.equal(badDelete.removed, false)
  assert.equal(badDelete.error, 'invalid-scope')
  assert.equal(social.deleteSocialRecord(libraryId, { kind: 'other', id: 'p-x' }).error, 'invalid-kind')

  const badPrune = social.pruneSocialLedger({ libraryId: '../escape' })
  assert.equal(badPrune.removed, 0)
  assert.equal(badPrune.error, 'invalid-library-id')
  assert.deepEqual(badPrune.disabled, [])
})

test('scope matching is exact on all four boundary keys; narrow records never leak to wider queries', () => {
  const libraryId = nextLibraryId('scope')
  const narrow = { channelId: 'chan-narrow-secret', characterId: 'char-a', worldId: 'world-a', branchId: 'branch-a' }
  const variants = {
    otherChannel: { ...narrow, channelId: 'chan-other-secret' },
    otherCharacter: { ...narrow, characterId: 'char-b' },
    otherWorld: { ...narrow, worldId: 'world-b' },
    otherBranch: { ...narrow, branchId: 'branch-b' },
  }
  const partial = { channelId: 'chan-narrow-secret', characterId: 'char-a' }
  const t1 = recent(5 * 60_000)
  const t2 = recent(4 * 60_000)
  const t3 = recent(3 * 60_000)
  const t4 = recent(2 * 60_000)
  let current = t1
  assert.equal(social.recordPresence(presenceInput(libraryId, { at: t1, scopeKey: narrow, actors: ['speaker-a'], sourceEventId: 'scope-narrow' })).ok, true)
  for (const [name, scopeKey] of Object.entries(variants)) {
    assert.equal(social.recordPresence(presenceInput(libraryId, { at: t2, scopeKey, actors: [`speaker-${name}`], sourceEventId: `scope-${name}` })).ok, true)
  }
  assert.equal(social.recordDisclosure(disclosureInput(libraryId, {
    at: t3, scopeKey: narrow, memoryId: 'memory-scope', audience: ['char-a'], sourceEventId: 'scope-disclosure',
  })).ok, true)

  current = Date.now()
  const found = social.presenceAt(libraryId, { branchId: 'branch-a', worldId: 'world-a', characterId: 'char-a', channelId: '  chan-narrow-secret  ' }, current)
  assert.equal(found?.sourceEventId, 'scope-narrow')
  for (const wide of [{ characterId: 'char-a' }, { channelId: 'chan-narrow-secret', characterId: 'char-a' }, {}, { worldId: 'world-a', branchId: 'branch-a' }]) {
    assert.equal(social.presenceAt(libraryId, wide, current), null, `wide query leaked: ${JSON.stringify(wide)}`)
  }
  for (const [name, scopeKey] of Object.entries(variants)) {
    assert.equal(social.presenceAt(libraryId, scopeKey, current)?.sourceEventId, `scope-${name}`, name)
  }
  assert.equal(social.presenceAt(libraryId, { ...narrow, channelId: 'chan-other-secret', branchId: 'branch-other' }, current), null)
  assert.equal(social.presenceAt(libraryId, { ...narrow, worldId: 'world-b', channelId: 'chan-other-secret' }, current), null)

  assert.equal(social.recordPresence(presenceInput(libraryId, { at: t4, scopeKey: partial, actors: ['speaker-partial'], sourceEventId: 'scope-partial' })).ok, true)

  const all = social.listSocialLedger(libraryId, { limit: 100 })
  assert.equal(all.totalPresence, 6)
  assert.equal(all.totalDisclosure, 1)

  const onlyNarrow = social.listSocialLedger(libraryId, { scopeKey: narrow, limit: 100 })
  assert.equal(onlyNarrow.totalPresence, 1)
  assert.equal(onlyNarrow.totalDisclosure, 1)
  assert.equal(onlyNarrow.presence[0].sourceEventId, 'scope-narrow')
  assert.ok(onlyNarrow.presence.every(item => social.scopeCovers(narrow, item.scopeKey) && social.scopeCovers(item.scopeKey, narrow)))
  assert.ok(onlyNarrow.disclosures.every(item => item.memoryId === 'memory-scope' && item.scopeKey.channelId === 'chan-narrow-secret'))

  const onlyPartial = social.listSocialLedger(libraryId, { scopeKey: partial, limit: 100 })
  assert.equal(onlyPartial.totalPresence, 1)
  assert.equal(onlyPartial.totalDisclosure, 0)
  assert.equal(onlyPartial.presence[0].sourceEventId, 'scope-partial')
  assert.deepEqual(onlyPartial.disclosures, [])

  const onlyDisclosures = social.listSocialLedger(libraryId, { scopeKey: narrow, kind: 'disclosure', limit: 100 })
  assert.deepEqual(onlyDisclosures.presence, [])
  assert.equal(onlyDisclosures.disclosures.length, 1)
  const onlyPresence = social.listSocialLedger(libraryId, { scopeKey: narrow, kind: 'presence', limit: 100 })
  assert.equal(onlyPresence.presence.length, 1)
  assert.deepEqual(onlyPresence.disclosures, [])

  assert.deepEqual(social.knownTo(libraryId, 'memory-scope', narrow).fromDisclosure, ['char-a'])
  assert.deepEqual(social.knownTo(libraryId, 'memory-scope', partial).fromDisclosure, [])
  assert.deepEqual(social.knownTo(libraryId, 'memory-scope', {}).fromDisclosure, [])
  assert.deepEqual(social.knownTo(libraryId, 'memory-scope', {}).fromPresence, [])
  assert.deepEqual(social.knownTo(libraryId, 'memory-scope', { characterId: 'char-a' }).actors, [])
})

test('activityForCharacter exposes only timestamps and kinds, across channels, without scope or speaker leakage', () => {
  const libraryId = nextLibraryId('activity')
  const secretSpeaker = 'SPEAKER_SECRET_9f3a'
  const secretChannel = 'CHANNEL_SECRET_7c1b'
  const secretWorld = 'WORLD_SECRET_2de4'
  const secretBranch = 'BRANCH_SECRET_5a6f'
  const t1 = recent(60 * 60_000)
  const t2 = recent(50 * 60_000)
  const t3 = recent(40 * 60_000)
  const t4 = recent(30 * 60_000)
  const t5 = recent(20 * 60_000)

  assert.equal(social.recordPresence(presenceInput(libraryId, {
    at: t1,
    scopeKey: { channelId: secretChannel, characterId: 'char-a', worldId: secretWorld, branchId: secretBranch },
    actors: [secretSpeaker],
    sourceEventId: 'act-1',
  })).ok, true)
  assert.equal(social.recordPresence(presenceInput(libraryId, {
    at: t2,
    scopeKey: { channelId: 'other-channel-secret', characterId: 'char-a', worldId: 'other-world', branchId: 'other-branch' },
    actors: [secretSpeaker],
    sourceEventId: 'act-2',
  })).ok, true)
  assert.equal(social.recordDisclosure(disclosureInput(libraryId, {
    at: t3,
    scopeKey: { channelId: secretChannel, characterId: 'char-a' },
    memoryId: 'memory-act',
    audience: [secretSpeaker],
    sourceEventId: 'act-3',
  })).ok, true)
  assert.equal(social.recordPresence(presenceInput(libraryId, {
    at: t4,
    scopeKey: { channelId: secretChannel, characterId: 'char-b', worldId: secretWorld, branchId: secretBranch },
    actors: ['char-b-actor-secret'],
    sourceEventId: 'act-4',
  })).ok, true)
  assert.equal(social.recordDisclosure(disclosureInput(libraryId, {
    at: t5,
    scopeKey: { channelId: 'scope-char-b-secret', characterId: 'char-b' },
    memoryId: 'memory-act-2',
    audience: ['char-a'],
    sourceEventId: 'act-5',
  })).ok, true)

  const all = social.activityForCharacter(libraryId, 'char-a')
  assert.deepEqual(all.records.map(item => item.kind), ['presence', 'presence', 'disclosure', 'disclosure'])
  assert.deepEqual(all.records.map(item => item.at), [t1, t2, t3, t5])
  assert.equal(all.lastAt, t5)
  for (const item of all.records) assert.deepEqual(Object.keys(item).sort(), ['at', 'kind'])

  const serialized = JSON.stringify(all)
  for (const marker of [
    secretSpeaker, secretChannel, secretWorld, secretBranch,
    'other-channel-secret', 'scope-char-b-secret', 'char-b-actor-secret',
    'sourceEventId', 'evidenceId', 'memoryId', 'channelId', 'characterId', 'branchId', 'worldId',
  ]) {
    assert.equal(serialized.includes(marker), false, `activity leaked ${marker}`)
  }

  const bounded = social.activityForCharacter(libraryId, 'char-a', { after: t2, before: t3 })
  assert.deepEqual(bounded.records.map(item => item.at), [t2, t3])
  assert.equal(bounded.lastAt, t3)
  const beforeOnly = social.activityForCharacter(libraryId, 'char-a', { before: t1 })
  assert.deepEqual(beforeOnly.records.map(item => item.at), [t1])
  const afterOnly = social.activityForCharacter(libraryId, 'char-a', { after: t5 })
  assert.deepEqual(afterOnly.records, [{ at: t5, kind: 'disclosure' }])
  assert.equal(afterOnly.lastAt, t5)
  assert.deepEqual(social.activityForCharacter(libraryId, 'char-c'), { lastAt: null, records: [] })
})

test('knownTo unions same-scope presence actors and disclosure audiences, respecting at and memory scope', () => {
  const libraryId = nextLibraryId('known')
  const scope = baseScope()
  const t0 = Date.now() - 10 * 60_000
  const t1 = Date.now() - 8 * 60_000
  const t2 = Date.now() - 6 * 60_000
  const t3 = Date.now() - 4 * 60_000

  assert.equal(social.recordPresence(presenceInput(libraryId, { at: iso(t0), scopeKey: scope, actors: ['alice'], sourceEventId: 'known-p0' })).ok, true)
  assert.equal(social.recordPresence(presenceInput(libraryId, { at: iso(t1), scopeKey: scope, actors: ['bob', 'alice'], sourceEventId: 'known-p1' })).ok, true)
  assert.equal(social.recordDisclosure(disclosureInput(libraryId, { at: iso(t1), scopeKey: scope, memoryId: 'mem-1', audience: ['carol'], sourceEventId: 'known-d1' })).ok, true)
  assert.equal(social.recordDisclosure(disclosureInput(libraryId, { at: iso(t2), scopeKey: scope, memoryId: 'mem-2', audience: ['dave'], sourceEventId: 'known-d2' })).ok, true)
  assert.equal(social.recordDisclosure(disclosureInput(libraryId, { at: iso(t3), scopeKey: { ...scope, channelId: 'channel-other' }, memoryId: 'mem-1', audience: ['eve'], sourceEventId: 'known-d3' })).ok, true)
  assert.equal(social.recordDisclosure(disclosureInput(libraryId, { at: iso(t3), scopeKey: { ...scope, characterId: 'character-other' }, memoryId: 'mem-1', audience: ['frank'], sourceEventId: 'known-d4' })).ok, true)

  const result = social.knownTo(libraryId, 'mem-1', scope)
  assert.deepEqual(result.fromPresence, ['alice', 'bob'])
  assert.deepEqual(result.fromDisclosure, ['carol'])
  assert.deepEqual(result.actors, ['alice', 'bob', 'carol'])
  assert.equal(result.sources.length, 3)
  assert.ok(result.sources.every(item => Object.keys(item).sort().join(',') === 'at,id,type'))
  const serialized = JSON.stringify(result)
  for (const leaked of ['dave', 'eve', 'frank']) assert.equal(serialized.includes(leaked), false)

  const at0 = social.knownTo(libraryId, 'mem-1', scope, { at: iso(t0) })
  assert.deepEqual(at0.actors, ['alice'])
  assert.equal(at0.sources.length, 1)
  const at1 = social.knownTo(libraryId, 'mem-1', scope, { at: iso(t1) })
  assert.deepEqual(at1.actors, ['alice', 'bob', 'carol'])
  assert.equal(at1.sources.length, 3)
  assert.deepEqual(social.knownTo(libraryId, 'mem-1', scope, { at: iso(t0 - 1) }), {
    actors: [], fromPresence: [], fromDisclosure: [], sources: [],
  })

  const mem2Before = social.knownTo(libraryId, 'mem-2', scope, { at: iso(t1) })
  assert.deepEqual(mem2Before.fromDisclosure, [])
  assert.deepEqual(mem2Before.fromPresence, ['alice', 'bob'])
  assert.deepEqual(social.knownTo(libraryId, 'mem-1', { characterId: 'character-alpha' }).actors, [])
})

test('deleteSocialRecord enforces matching scope and actor when provided, then persists the removal', () => {
  const libraryId = nextLibraryId('delete')
  const scopeA = baseScope()
  const scopeB = { ...scopeA, channelId: 'channel-beta' }
  const pA = social.recordPresence(presenceInput(libraryId, { at: recent(4 * 60_000), scopeKey: scopeA, actors: ['speaker-a', 'speaker-b'], sourceEventId: 'del-pA' }))
  const pB = social.recordPresence(presenceInput(libraryId, { at: recent(3 * 60_000), scopeKey: scopeA, actors: ['speaker-b'], sourceEventId: 'del-pB' }))
  const dB = social.recordDisclosure(disclosureInput(libraryId, { at: recent(2 * 60_000), scopeKey: scopeB, memoryId: 'm-del', audience: ['speaker-b'], sourceEventId: 'del-dB' }))
  assert.equal(pA.ok && pB.ok && dB.ok, true)

  const file = socialLedgerPath(libraryId)
  const beforeBytes = fs.readFileSync(file, 'utf8')
  assert.deepEqual(social.deleteSocialRecord(libraryId, { kind: 'presence', id: pA.id, scopeKey: scopeB }), {
    ok: false, removed: false, error: 'scope-mismatch',
  })
  assert.equal(fs.readFileSync(file, 'utf8'), beforeBytes, 'scope mismatch must not rewrite the ledger')
  assert.deepEqual(social.deleteSocialRecord(libraryId, { kind: 'disclosure', id: dB.id, scopeKey: scopeB, actor: 'speaker-a' }), {
    ok: false, removed: false, error: 'actor-mismatch',
  })
  const wrongKind = social.deleteSocialRecord(libraryId, { kind: 'disclosure', id: pA.id, scopeKey: scopeA })
  assert.equal(wrongKind.ok, false)
  assert.equal(wrongKind.error, 'not-found')

  assert.deepEqual(social.deleteSocialRecord(libraryId, { kind: 'presence', id: pA.id, scopeKey: scopeA, actor: 'speaker-a' }), {
    ok: true, removed: true,
  })
  const afterFirstDelete = readLedger(libraryId)
  assert.equal(JSON.stringify(afterFirstDelete).includes(pA.id), false)
  assert.equal(afterFirstDelete.presence.length, 1)
  assert.equal(afterFirstDelete.presence[0].id, pB.id)
  assert.deepEqual(social.deleteSocialRecord(libraryId, { kind: 'presence', id: pA.id, scopeKey: scopeA }), {
    ok: false, removed: false, error: 'not-found',
  })

  assert.deepEqual(social.deleteSocialRecord(libraryId, { kind: 'disclosure', id: dB.id, scopeKey: scopeB }), {
    ok: true, removed: true,
  })
  assert.equal(readLedger(libraryId).disclosures.length, 0)

  const pFree = social.recordPresence(presenceInput(libraryId, { sourceEventId: 'del-free' }))
  assert.deepEqual(social.deleteSocialRecord(libraryId, { kind: 'presence', id: pFree.id }), { ok: true, removed: true })
})

test('record writes enforce the retention window, reject expired events and honor the enable switch', () => {
  const libraryId = nextLibraryId('rolling')
  const now = Date.now()
  const oldAt = iso(now - 40 * DAY)
  const recentAt = iso(now - 2 * DAY)
  const freshAt = iso(now - 60_000)
  const scope = baseScope()

  const old = social.recordPresence({ libraryId, at: oldAt, actors: ['old'], sourceEventId: 'roll-old', scopeKey: scope, settings: { socialLedgerRetentionDays: 0 }, now })
  assert.equal(old.ok, true)
  const keep = social.recordPresence({ libraryId, at: recentAt, actors: ['keep'], sourceEventId: 'roll-keep', scopeKey: scope, settings: { socialLedgerRetentionDays: 0 }, now })
  assert.equal(keep.ok, true)
  assert.equal(readLedger(libraryId).presence.length, 2)

  const fresh = social.recordPresence({ libraryId, at: freshAt, actors: ['fresh'], sourceEventId: 'roll-fresh', scopeKey: scope, settings: { socialLedgerRetentionDays: 30 }, now })
  assert.equal(fresh.ok, true)
  const ids = readLedger(libraryId).presence.map(item => item.id)
  assert.equal(ids.includes(old.id), false)
  assert.equal(ids.includes(keep.id), true)
  assert.equal(ids.includes(fresh.id), true)

  const expiredLibrary = nextLibraryId('rolling-expired')
  const expired = social.recordPresence({
    libraryId: expiredLibrary, at: oldAt, actors: ['old'], sourceEventId: 'roll-expired',
    scopeKey: scope, settings: { socialLedgerRetentionDays: 30 }, now,
  })
  assert.deepEqual(expired, { ok: false, id: null, duplicate: false, error: 'outside-retention-window' })
  assert.equal(fs.existsSync(socialLedgerPath(expiredLibrary)), false)

  const disabled = social.recordPresence({
    libraryId: expiredLibrary, actors: ['x'], sourceEventId: 'roll-disabled',
    scopeKey: scope, settings: { socialLedgerEnabled: false },
  })
  assert.deepEqual(disabled, { ok: false, id: null, duplicate: false, disabled: true, error: 'disabled' })
  assert.equal(fs.existsSync(socialLedgerPath(expiredLibrary)), false)
})

test('pruneSocialLedger enforces retention and per-list caps, no-ops when retention is disabled, and scans libraries', () => {
  const libraryId = nextLibraryId('prune')
  const now = Date.now()
  const oldAt = iso(now - 40 * DAY)
  const fresh1 = iso(now - 3 * 60_000)
  const fresh2 = iso(now - 2 * 60_000)
  const noAutoPrune = { settings: { socialLedgerRetentionDays: 0 }, now }
  const scope = baseScope()

  for (const input of [
    { libraryId, at: oldAt, actors: ['old'], sourceEventId: 'prune-p0', scopeKey: scope, ...noAutoPrune },
    { libraryId, at: fresh1, actors: ['a'], sourceEventId: 'prune-p1', scopeKey: scope, ...noAutoPrune },
    { libraryId, at: fresh2, actors: ['b'], sourceEventId: 'prune-p2', scopeKey: scope, ...noAutoPrune },
  ]) assert.equal(social.recordPresence(input).ok, true)
  for (const input of [
    { libraryId, at: oldAt, memoryId: 'm-old', audience: ['a'], sourceEventId: 'prune-d0', scopeKey: scope, ...noAutoPrune },
    { libraryId, at: fresh1, memoryId: 'm-new', audience: ['a'], sourceEventId: 'prune-d1', scopeKey: scope, ...noAutoPrune },
  ]) assert.equal(social.recordDisclosure(input).ok, true)

  const pruned = social.pruneSocialLedger({ libraryId, retentionDays: 30, maxEntries: 1, now })
  assert.equal(pruned.libraries, 1)
  assert.equal(pruned.removed, 3)
  assert.deepEqual(pruned.disabled, [])
  const raw = readLedger(libraryId)
  assert.equal(raw.presence.length, 1)
  assert.equal(raw.presence[0].sourceEventId, 'prune-p2')
  assert.equal(raw.disclosures.length, 1)
  assert.equal(raw.disclosures[0].sourceEventId, 'prune-d1')
  assert.equal(raw.updatedAt, iso(now))

  const maxLibrary = nextLibraryId('prune-max')
  for (let i = 0; i < 4; i++) {
    const result = social.recordPresence({ libraryId: maxLibrary, at: iso(now - (10 - i) * 60_000), actors: [`a${i}`], sourceEventId: `max-p${i}`, scopeKey: scope, now })
    assert.equal(result.ok, true)
  }
  for (let i = 0; i < 3; i++) {
    const result = social.recordDisclosure({ libraryId: maxLibrary, at: iso(now - (10 - i) * 60_000), memoryId: `m${i}`, audience: ['a'], sourceEventId: `max-d${i}`, scopeKey: scope, now })
    assert.equal(result.ok, true)
  }
  const prunedMax = social.pruneSocialLedger({ libraryId: maxLibrary, retentionDays: 365, maxEntries: 2, now })
  assert.equal(prunedMax.libraries, 1)
  assert.equal(prunedMax.removed, 3)
  const rawMax = readLedger(maxLibrary)
  assert.deepEqual(rawMax.presence.map(item => item.sourceEventId), ['max-p2', 'max-p3'])
  assert.deepEqual(rawMax.disclosures.map(item => item.sourceEventId), ['max-d1', 'max-d2'])

  const noopLibrary = nextLibraryId('prune-noop')
  for (let i = 0; i < 3; i++) {
    assert.equal(social.recordPresence({ libraryId: noopLibrary, at: iso(now - (i + 1) * 60_000), actors: [`n${i}`], sourceEventId: `noop-${i}`, scopeKey: scope, now }).ok, true)
  }
  const beforeBytes = fs.readFileSync(socialLedgerPath(noopLibrary), 'utf8')
  const noop = social.pruneSocialLedger({ libraryId: noopLibrary, retentionDays: 0, maxEntries: 1, now })
  assert.deepEqual(noop, { libraries: 0, removed: 0, disabled: [], noop: true })
  assert.equal(fs.readFileSync(socialLedgerPath(noopLibrary), 'utf8'), beforeBytes)
  assert.equal(readLedger(noopLibrary).presence.length, 3)

  const all = social.pruneSocialLedger({ retentionDays: 30, maxEntries: 2, now })
  assert.ok(all.libraries >= 4)
  assert.ok(all.removed >= 1)
  assert.equal(all.disabled.includes(libraryId), false)
})

test('a corrupt ledger disables all access and is never overwritten, quarantined, or repaired implicitly', () => {
  const libraryId = nextLibraryId('corrupt')
  const file = socialLedgerPath(libraryId)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, Buffer.from('{"version":1,"broken":', 'utf8'))
  const before = fs.readFileSync(file)

  const health = social.ledgerHealth(libraryId)
  assert.equal(health.ok, false)
  assert.equal(health.corrupt, true)
  assert.equal(health.error, 'corrupt-json')
  assert.equal(health.path, file)

  const list = social.listSocialLedger(libraryId)
  assert.deepEqual(
    { presence: list.presence, disclosures: list.disclosures, totalPresence: list.totalPresence, totalDisclosure: list.totalDisclosure },
    { presence: [], disclosures: [], totalPresence: 0, totalDisclosure: 0 },
  )
  assert.equal(list.disabled, true)
  assert.equal(list.error, 'corrupt-json')
  assert.equal(social.presenceAt(libraryId, baseScope(), Date.now()), null)
  assert.deepEqual(social.presenceRecords(libraryId, baseScope()), [])

  const known = social.knownTo(libraryId, 'm-1', baseScope())
  assert.equal(known.disabled, true)
  assert.equal(known.error, 'corrupt-json')
  assert.deepEqual(known.actors, [])
  const activity = social.activityForCharacter(libraryId, 'character-alpha')
  assert.equal(activity.disabled, true)
  assert.equal(activity.error, 'corrupt-json')
  assert.deepEqual(activity.records, [])

  for (const result of [
    social.recordPresence(presenceInput(libraryId)),
    social.recordDisclosure(disclosureInput(libraryId)),
  ]) {
    assert.equal(result.ok, false)
    assert.equal(result.disabled, true)
    assert.equal(result.error, 'corrupt-json')
    assert.equal(result.id, null)
    assert.equal(result.duplicate, false)
  }

  const deleted = social.deleteSocialRecord(libraryId, { kind: 'presence', id: 'p-0000000000000000', scopeKey: baseScope() })
  assert.equal(deleted.ok, false)
  assert.equal(deleted.removed, false)
  assert.equal(deleted.disabled, true)
  assert.equal(deleted.error, 'corrupt-json')

  const pruned = social.pruneSocialLedger({ libraryId, retentionDays: 30, now: Date.now() })
  assert.equal(pruned.removed, 0)
  assert.ok(pruned.disabled.includes(libraryId))
  assert.equal(pruned.errors?.[0]?.error, 'corrupt-json')

  assert.deepEqual(fs.readFileSync(file), before, 'corrupt bytes must remain untouched')
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter(name => name.includes(libraryId)), [`${libraryId}.social.json`])

  const shapeLibrary = nextLibraryId('shape')
  const shapeFile = socialLedgerPath(shapeLibrary)
  fs.writeFileSync(shapeFile, JSON.stringify({ version: 1, libraryId: shapeLibrary, updatedAt: iso(Date.now()), presence: {}, disclosures: [] }))
  const shapeBytes = fs.readFileSync(shapeFile)
  const shapeHealth = social.ledgerHealth(shapeLibrary)
  assert.equal(shapeHealth.ok, false)
  assert.equal(shapeHealth.corrupt, true)
  assert.equal(shapeHealth.error, 'invalid-ledger-shape')
  const shapeWrite = social.recordPresence(presenceInput(shapeLibrary))
  assert.equal(shapeWrite.ok, false)
  assert.equal(shapeWrite.disabled, true)
  assert.equal(shapeWrite.error, 'invalid-ledger-shape')
  assert.deepEqual(fs.readFileSync(shapeFile), shapeBytes, 'invalid-shape bytes must remain untouched')

  fs.writeFileSync(shapeFile, JSON.stringify({ version: 1, libraryId: shapeLibrary, updatedAt: iso(Date.now()), presence: [], disclosures: [] }))
  assert.equal(social.ledgerHealth(shapeLibrary).ok, true, 'restored file is picked up without a stale cache')
  const restored = social.recordPresence(presenceInput(shapeLibrary))
  assert.equal(restored.ok, true)
  assert.equal(readLedger(shapeLibrary).presence.length, 1)
})

test('twenty concurrent recordPresence writers persist every unique record without lost updates', async () => {
  const libraryId = nextLibraryId('concurrent')
  const now = Date.now()
  const calls = Array.from({ length: 20 }, (_, i) => Promise.resolve().then(() => social.recordPresence({
    libraryId,
    at: iso(now - (20 - i) * 1000),
    scopeKey: baseScope(),
    actors: [`speaker-${i}`],
    sourceEventId: `concurrent-${i}`,
    now,
  })))
  const results = await Promise.all(calls)
  assert.equal(results.length, 20)
  assert.ok(results.every(result => result.ok === true && result.duplicate === false))
  assert.equal(new Set(results.map(result => result.id)).size, 20)

  const raw = readLedger(libraryId)
  assert.equal(raw.presence.length, 20)
  assert.equal(new Set(raw.presence.map(item => item.sourceEventId)).size, 20)
  const list = social.listSocialLedger(libraryId, { limit: 100 })
  assert.equal(list.totalPresence, 20)
  assert.equal(fs.existsSync(`${socialLedgerPath(libraryId)}.lock`), false)
})

test('listSocialLedger paginates newest-first and honors kind, limit, offset and scope filters', () => {
  const libraryId = nextLibraryId('list')
  const now = Date.now()
  for (let i = 0; i < 5; i++) {
    const result = social.recordPresence(presenceInput(libraryId, {
      at: iso(now - (5 - i) * 60_000), sourceEventId: `list-${i}`, now,
    }))
    assert.equal(result.ok, true)
  }
  for (let i = 0; i < 2; i++) {
    const result = social.recordDisclosure(disclosureInput(libraryId, {
      at: iso(now - (2 - i) * 60_000), sourceEventId: `list-d${i}`, now,
    }))
    assert.equal(result.ok, true)
  }
  const page1 = social.listSocialLedger(libraryId, { limit: 2, offset: 0 })
  assert.equal(page1.totalPresence, 5)
  assert.equal(page1.totalDisclosure, 2)
  assert.deepEqual(page1.presence.map(item => item.sourceEventId), ['list-4', 'list-3'])
  assert.deepEqual(page1.disclosures.map(item => item.sourceEventId), ['list-d1', 'list-d0'])
  const page2 = social.listSocialLedger(libraryId, { limit: 2, offset: 2 })
  assert.deepEqual(page2.presence.map(item => item.sourceEventId), ['list-2', 'list-1'])
  const page3 = social.listSocialLedger(libraryId, { limit: 2, offset: 4 })
  assert.deepEqual(page3.presence.map(item => item.sourceEventId), ['list-0'])
  assert.deepEqual(page3.disclosures, [])
  const onlyPresence = social.listSocialLedger(libraryId, { kind: 'presence', limit: 100 })
  assert.equal(onlyPresence.presence.length, 5)
  assert.deepEqual(onlyPresence.disclosures, [])
  assert.equal(onlyPresence.totalDisclosure, 2)
  const onlyDisclosures = social.listSocialLedger(libraryId, { kind: 'disclosure', limit: 100 })
  assert.deepEqual(onlyDisclosures.presence, [])
  assert.equal(onlyDisclosures.disclosures.length, 2)
  const none = social.listSocialLedger(libraryId, { limit: 0 })
  assert.deepEqual(none.presence, [])
  assert.deepEqual(none.disclosures, [])
})

test('presenceAt picks the latest same-scope snapshot at or before target within window', () => {
  const libraryId = nextLibraryId('presence-at')
  const now = Date.now()
  const t0 = now - 30 * 60 * 60_000
  const t1 = now - 20 * 60 * 60_000
  const t2 = now - 60 * 60_000
  for (const [at, sourceEventId] of [[t0, 'pa-0'], [t1, 'pa-1'], [t2, 'pa-2']]) {
    const result = social.recordPresence(presenceInput(libraryId, { at: iso(at), actors: [sourceEventId], sourceEventId, scopeKey: baseScope() }))
    assert.equal(result.ok, true)
  }

  assert.equal(social.presenceAt(libraryId, baseScope(), now)?.sourceEventId, 'pa-2')
  assert.equal(social.presenceAt(libraryId, baseScope(), now, { windowMs: 2 * 60 * 60_000 })?.sourceEventId, 'pa-2')
  assert.equal(social.presenceAt(libraryId, baseScope(), now - 19 * 60 * 60_000)?.sourceEventId, 'pa-1')
  assert.equal(social.presenceAt(libraryId, baseScope(), now - 19 * 60 * 60_000, { windowMs: 30 * 60_000 }), null)
  assert.equal(social.presenceAt(libraryId, baseScope(), now - 25 * 60 * 60_000)?.sourceEventId, 'pa-0')
  assert.equal(social.presenceAt(libraryId, baseScope(), now - 31 * 60 * 60_000), null)
  assert.equal(social.presenceAt(libraryId, baseScope(), now + 10 * 60 * 60_000)?.sourceEventId, 'pa-2')
  assert.equal(social.presenceAt(libraryId, baseScope(), iso(t1), { withinMs: 0 })?.sourceEventId, 'pa-1')
  assert.equal(social.presenceAt(libraryId, baseScope(), iso(t1 + 1), { withinMs: 0 }), null)

  const records = social.presenceRecords(libraryId, baseScope())
  assert.deepEqual(records.map(item => item.sourceEventId), ['pa-0', 'pa-1', 'pa-2'])
  const bounded = social.presenceRecords(libraryId, baseScope(), { after: iso(t0), before: iso(t1) })
  assert.deepEqual(bounded.map(item => item.sourceEventId), ['pa-0', 'pa-1'])
})
