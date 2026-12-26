import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-pure-core-'))
process.env.DSH_MEMU_HOME = home

const memory = await import('../lib/memory.js')
const speaker = await import('../lib/core/memory/speaker.js')
const salient = await import('../lib/core/memory/salient-date.js')
const decay = await import('../lib/core/memory/decay.js')
const domain = await import('../lib/core/memory/domain.js')
const conflict = await import('../lib/core/memory/conflict.js')
const sessionVisibility = await import('../lib/core/memory/session-visibility.js')
const { normalizeAttentionWeight } = await import('../lib/attention.js')
const { feedbackAccessFactor } = await import('../lib/feedback.js')
const { negativityBias, selfReferenceBias } = await import('../lib/core/recall/scoring.js')

test.after(() => {
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

const localDate = (year, month, day) => new Date(year, month - 1, day)
const closeTo = (actual, expected, epsilon = 1e-9) => {
  assert.ok(Math.abs(actual - expected) <= epsilon, `${actual} should be within ${epsilon} of ${expected}`)
}

test('memory.js re-exports the extracted pure rules by identity', () => {
  const shared = [
    [speaker, 'speakerOfEntry'],
    [speaker, 'detectSpeakerQuery'],
    [speaker, 'normalizeFactKey'],
    [speaker, 'deriveFactKey'],
    [salient, 'normalizeSalientDate'],
    [salient, 'isDatedSalientDate'],
    [salient, 'deriveSalientDateFromText'],
    [salient, 'reconcileSalientDate'],
    [salient, 'salientDaysAhead'],
    [salient, 'salientDateFires'],
    [salient, 'SALIENT_DUE_LEAD_DAYS'],
    [decay, 'decayStrength'],
    [decay, 'isTipOfTongue'],
    [conflict, 'findConflict'],
    [domain, 'MIXED_WIDE_DOMAINS'],
    [domain, 'librarySharesDomain'],
    [domain, 'domainEntryVisible'],
  ]
  for (const [module, name] of shared) {
    assert.equal(memory[name], module[name], `memory.${name} must be the core export`)
  }
})

test('speaker rules and fact keys stay pure and deterministic', () => {
  assert.equal(speaker.speakerOfEntry({ speaker_id: '  character:lin  ' }), 'character:lin')
  assert.equal(speaker.speakerOfEntry({ source_kind: 'user_said' }), 'user')
  assert.equal(speaker.speakerOfEntry({ source: 'assistant_said' }), 'assistant')
  assert.equal(speaker.speakerOfEntry({ source: 'tool' }), 'tool')
  assert.equal(speaker.speakerOfEntry({ source: 'imagined' }), 'unknown')
  assert.equal(speaker.speakerOfEntry(null), 'unknown')

  assert.equal(speaker.detectSpeakerQuery('我说过要早点睡'), 'user')
  assert.equal(speaker.detectSpeakerQuery('你说过会帮我查机票'), 'assistant')
  assert.equal(speaker.detectSpeakerQuery('他说过要早点睡'), 'third')
  assert.equal(speaker.detectSpeakerQuery('冰岛在哪里'), null)

  assert.equal(speaker.normalizeFactKey('  Home:Floor  Color  '), 'home:floor_color')
  assert.equal(speaker.normalizeFactKey('   '), null)
  assert.equal(speaker.normalizeFactKey(undefined), null)
  assert.equal(speaker.deriveFactKey({ owner: 'Me', title: ' 喝茶！ ' }), 'me:喝茶')
  assert.equal(speaker.deriveFactKey({ content: 'Hello, World!' }), 'me:helloworld')
  assert.equal(speaker.deriveFactKey({ title: '   ' }), null)

  assert.equal(speaker.defaultSpeakerFor('user_said'), 'user')
  assert.equal(speaker.factAuthorityOf('user_said') > speaker.factAuthorityOf('inferred'), true)
  assert.equal(speaker.speakerMatchesFilter({ source_kind: 'assistant_said' }, 'user'), false)
  assert.equal(speaker.speakerMatchesFilter({ source_kind: 'assistant_said' }, 'assistant'), true)
  assert.equal(speaker.speakerMatchesFilter({ source_kind: 'tool' }, 'third'), false)
})

test('salient date parsing, derivation, reconciliation and firing are pure', () => {
  assert.equal(salient.normalizeSalientDate('2026/10/29'), '2026-10-29')
  assert.equal(salient.normalizeSalientDate('2026-10-29T08:00:00+08:00'), '2026-10-29')
  assert.equal(salient.normalizeSalientDate('3-5'), '03-05')
  assert.equal(salient.normalizeSalientDate('2026-02-30'), null)
  assert.equal(salient.normalizeSalientDate(''), null)
  assert.equal(salient.isDatedSalientDate('2026-10-29'), true)
  assert.equal(salient.isDatedSalientDate('10-29'), false)

  assert.equal(salient.deriveSalientDateFromText('定在 2026-10-29 见面', '没有别的日期'), '2026-10-29')
  assert.equal(salient.deriveSalientDateFromText('2026-10-29 和 2026-11-01', ''), null)

  const now = localDate(2026, 10, 28)
  assert.equal(salient.reconcileSalientDate('10-29', '明天要去考驾照', now), '2026-10-29')
  assert.equal(salient.reconcileSalientDate('10-30', '明天要去考驾照', now), '10-30')
  assert.equal(salient.reconcileSalientDate('10-29', '定在 2027-10-29 见面', now), '2027-10-29')
  assert.equal(salient.reconcileSalientDate('2026-10-29', '明天', now), '2026-10-29')

  assert.equal(salient.salientDaysAhead('2026-10-29', localDate(2026, 10, 28)), 1)
  assert.equal(salient.salientDaysAhead('10-29', localDate(2026, 10, 28)), null)
  assert.equal(salient.salientDaysAhead('2026-10-29', new Date(NaN)), null)
  assert.equal(salient.salientDateFires('10-29', localDate(2031, 10, 29)), true)
  assert.equal(salient.salientDateFires('2026-10-29', localDate(2026, 10, 28)), true)
  assert.equal(salient.salientDateFires('2026-10-29', localDate(2026, 10, 29)), true)
  assert.equal(salient.salientDateFires('2026-10-29', localDate(2026, 10, 30)), false)
  assert.equal(salient.SALIENT_DUE_LEAD_DAYS, 1)
})

test('decay strength matches the outer pure formulas exactly', () => {
  const now = Date.UTC(2026, 9, 29)
  const updated = now - 3 * 86_400_000
  const entry = {
    strength: 0.8, attentionWeight: 1.15, accessCount: 3,
    feedback: { confirm: 2, deny: 1 }, layer: 'long_term',
    owner: 'me', moodValence: -0.6,
  }
  const expected = (value, at, since) => {
    if (value.marginalized) return 0.2
    const base = (typeof value.strength === 'number' ? value.strength : 1)
      * normalizeAttentionWeight(value.attentionWeight)
    const days = Math.max(0, (at - since) / 86_400_000)
    const access = feedbackAccessFactor(value)
    if (value.layer === 'must_remember') {
      return Math.max(0.35, Math.min(1.5, base * Math.pow(0.5, days / 365) * access))
    }
    const halfLife = value.layer === 'short_term' ? 1 : 14
    const biased = halfLife * negativityBias(value) * selfReferenceBias(value)
    return Math.max(0.05, Math.min(1.5, base * Math.pow(0.5, days / biased) * access))
  }
  closeTo(decay.computeDecayStrength(entry, now, updated), expected(entry, now, updated))
  for (const variant of [
    { ...entry, attentionWeight: 0 },
    { ...entry, attentionWeight: '1.25' },
    { ...entry, attentionWeight: 'not-a-number' },
    { ...entry, layer: 'short_term' },
    { ...entry, layer: 'must_remember', strength: 1.4 },
    { ...entry, marginalized: true },
    { ...entry, owner: 'us', moodValence: 0.8 },
  ]) {
    closeTo(decay.computeDecayStrength(variant, now, updated), expected(variant, now, updated))
  }

  assert.equal(decay.decayStrength(null), 1)
  assert.equal(decay.decayStrength({ strength: 1, updatedAt: new Date(now).toISOString(), layer: 'long_term', marginalized: true }), 0.2)
  assert.equal(decay.isTipOfTongue({ layer: 'must_remember', confidence: 0.1 }), false)
  assert.equal(decay.isTipOfTongue({ layer: 'long_term', marginalized: true }), true)
  assert.equal(decay.isTipOfTongue({ layer: 'long_term', confidence: 0.4 }), true)
  assert.equal(decay.isTipOfTongue({ layer: 'long_term', confidence: 0.9, strength: 1, updatedAt: new Date().toISOString() }), false)
})

test('domain visibility rules are pure and keep the mixed/project gates', () => {
  assert.equal(domain.librarySharesDomain(new Set(['rp', 'coding']), 'mixed'), true)
  assert.equal(domain.librarySharesDomain(new Set(['rp', 'coding']), 'mixed', { mixedWide: false }), false)
  assert.equal(domain.librarySharesDomain(new Set(['rp']), 'coding'), false)
  assert.equal(domain.librarySharesDomain(new Set(['coding']), 'coding'), true)
  assert.equal(domain.librarySharesDomain(null, 'coding'), false)

  assert.equal(domain.folderKey('D:\\Code\\Proj\\', 'D:/Code/Proj'), 'd:/code/proj')
  assert.equal(domain.folderKey('/srv/Project/', '/srv/Project'), '/srv/Project')
  assert.equal(domain.domainEntryVisible({ domain: null }, { domain: 'coding' }), true)
  assert.equal(domain.domainEntryVisible({ domain: 'universal' }, { domain: 'coding' }), true)
  assert.equal(domain.domainEntryVisible({ domain: 'project:Project' }, { domain: 'coding', binding: { scopeKey: 'D:/code/project' } }), true)
  assert.equal(domain.domainEntryVisible({ domain: 'project:Project' }, { domain: 'coding', binding: { scopeKey: '/srv/project' } }), false)
  assert.equal(domain.domainEntryVisible({ domain: 'rp' }, { domain: 'mixed' }), true)
  assert.equal(domain.domainEntryVisible({ domain: 'mixed' }, { domain: 'rp' }), false)

  const binding = { libraryId: 'lib_a', scopeKey: '/ws/a' }
  assert.equal(domain.projectEntryVisible({ domain: 'coding' }, { domain: 'coding', binding, libraryId: 'lib_b', libraryScopeKey: '/ws/a' }), true)
  assert.equal(domain.projectEntryVisible({ domain: 'coding' }, { domain: 'coding', binding, libraryId: 'lib_b', libraryScopeKey: '/ws/b' }), false)
  assert.equal(domain.projectEntryVisible({ domain: 'coding' }, { domain: 'coding', binding, libraryId: 'lib_a', libraryScopeKey: '/ws/b' }), true)
  assert.equal(domain.projectEntryVisible({ domain: 'project:Other' }, { domain: 'coding', binding, libraryId: 'lib_b', libraryScopeKey: '/ws/b' }), true)
  assert.equal(domain.projectEntryVisible({ domain: 'rp' }, { domain: 'rp', binding, libraryId: 'lib_b', libraryScopeKey: '/ws/b' }), true)

  let lookups = 0
  const lookupLibraryScopeKey = () => {
    lookups += 1
    return '/ws/a'
  }
  assert.equal(domain.entryInDomainScope({ domain: 'coding' }, { domain: 'coding', binding, libraryId: 'lib_b', lookupLibraryScopeKey }), true)
  assert.equal(lookups, 1, 'the library scope lookup is lazy and only paid when project narrowing applies')
  assert.equal(domain.entryInDomainScope({ domain: 'rp' }, { domain: 'coding', binding, libraryId: 'lib_b', lookupLibraryScopeKey }), false)
  assert.equal(lookups, 1, 'a denied domain must not trigger the library lookup')

  assert.equal(memory.projectEntryVisible({ domain: 'coding' }, { domain: 'coding', binding, libraryId: 'lib_a' }), true)
  assert.equal(memory.entryInDomainScope({ domain: 'coding' }, { domain: 'coding', binding, libraryId: 'lib_a' }), true)
})

test('visibleToSessionWith is the pure half of the session visibility wrapper', () => {
  const binding = { memoryContext: { characterId: 'lin', channelId: 'guild' } }
  assert.equal(sessionVisibility.visibleToSessionWith(binding, { context: { characterId: 'lin', channelId: 'guild' } }, 's1'), true)
  assert.equal(sessionVisibility.visibleToSessionWith(binding, { context: { characterId: 'other' } }, 's1'), false)
  assert.equal(sessionVisibility.visibleToSessionWith(binding, { context: { channelId: 'other' } }, 's1'), false)
  assert.equal(sessionVisibility.visibleToSessionWith(binding, { visibility: 'secret' }, null), false)
  assert.equal(sessionVisibility.visibleToSessionWith(binding, { visibility: 'secret' }, ''), false)
  assert.equal(sessionVisibility.visibleToSessionWith(binding, { visibility: 'secret' }, 's1'), true)
  assert.equal(sessionVisibility.visibleToSessionWith(binding, null, 's1'), true)
  assert.equal(sessionVisibility.visibleToSessionWith(undefined, { context: { characterId: 'lin' } }, 's1'), false)
  assert.equal(memory.visibleToSession(null, 's1'), true)
  assert.equal(memory.visibleToSession({ visibility: 'secret' }, null), false)
})

test('findConflict keeps the same-title, negation and clause-polarity rules', () => {
  const entries = {
    'mem-tea': { title: '喝茶', content: '他喜欢喝茶', status: 'active' },
  }
  assert.equal(conflict.findConflict(entries, { title: '喝茶（复述）', content: '他喜欢喝茶，别忘了' }), null)
  const sameTitle = conflict.findConflict(
    { 'mem-a': { title: '客厅地板', content: '客厅地板是木色的。', status: 'active' } },
    { title: '客厅地板', content: '客厅地板是灰色瓷砖。' },
  )
  assert.equal(sameTitle.id, 'mem-a')
  assert.equal(sameTitle.reason, 'same_title')

  const shortBody = '周五提交这份报告'
  const longBody = '他先说明自己这周的工作安排，又提到评审会和排期，最后他说他不准备周五提交这份报告，'
    + '因为上游依赖还没合并，需要等下周一起看，并且已经把这件事记在了待办里，提醒自己别忘了。'
  const negated = conflict.findConflict(
    { 'mem-long': { title: '周报初稿', content: longBody, status: 'active' } },
    { title: '周报（复述）', content: shortBody },
  )
  assert.equal(negated.reason, 'negation')
  const restated = conflict.findConflict(
    { 'mem-pos': { title: '周报初稿', content: longBody.replace('他不准备', '他准备'), status: 'active' } },
    { title: '周报（复述）', content: shortBody },
  )
  assert.equal(restated, null)
  assert.equal(conflict.findConflict({ 'mem-archived': { ...entries['mem-tea'], status: 'archived' } }, { title: '喝茶', content: '他讨厌喝茶' }), null)
})
