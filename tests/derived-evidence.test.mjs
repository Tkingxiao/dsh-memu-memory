import test from 'node:test'
import assert from 'node:assert/strict'

import { selectInjectableVersion } from '../lib/derived-evidence.js'

const EV1 = 'e-0123456789abcdef'
const EV2 = 'e-abcdef0123456789'
const NOW = Date.parse('2026-06-01T12:00:00.000Z')

function active(extra = {}) {
  return {
    status: 'active',
    context: { channelId: 'chan-1', characterId: 'char-a', knownBy: ['char-a'] },
    disclosure: 'can_tell',
    visibility: 'shared',
    ...extra,
  }
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreeze(value[key])
  }
  return value
}

test('selectInjectableVersion：顶层有效直接注入，revision 回退到最高版本', () => {
  const derived = deepFreeze({
    id: 'sum-1',
    revision: 2,
    title: '当前摘要',
    content: '正文',
    evidenceRefs: ['mem-1'],
    evidence: [{ quote: 'q' }],
    versions: [{ revision: 1, title: '旧版', content: '旧正文' }],
  })
  const entries = deepFreeze({ 'mem-1': active() })
  const selected = selectInjectableVersion(derived, { entries })
  assert.deepEqual(selected, {
    injectable: true,
    stale: false,
    fallback: false,
    activeVersion: derived,
    activeRevision: 2,
    reason: null,
  })
  assert.equal(selected.activeVersion, derived)

  const noRevision = deepFreeze({
    evidenceRefs: ['mem-1'],
    versions: [{ revision: 1, title: 'a' }, { revision: 2, title: 'b' }],
  })
  const selectedNoRevision = selectInjectableVersion(noRevision, { entries })
  assert.equal(selectedNoRevision.injectable, true)
  assert.equal(selectedNoRevision.activeRevision, 2)
  assert.equal(selectedNoRevision.activeVersion, noRevision)

  const bare = deepFreeze({ evidenceRefs: ['mem-1'], title: '没有 revision 也没有 versions' })
  assert.equal(selectInjectableVersion(bare, { entries }).activeRevision, null)
})

test('selectInjectableVersion：顶层失效时回退到仍有效且 revision 最高的旧版本（返回副本）', () => {
  const versions = deepFreeze([
    { revision: 1, summary: 'v1 摘要', evidenceRefs: ['mem-v1'] },
    { revision: 2, summary: 'v2 摘要', evidenceRefs: ['mem-v2'] },
    { revision: 3, summary: 'v3 摘要', evidenceRefs: ['mem-v3'] },
  ])
  const derived = deepFreeze({
    id: 'sum-2',
    revision: 3,
    summary: '当前摘要',
    content: '当前正文',
    evidenceRefs: ['mem-top'],
    versions,
  })
  const entries = deepFreeze({
    'mem-top': active({ status: 'archived' }),
    'mem-v1': active(),
    'mem-v2': active({ status: 'archived' }),
    'mem-v3': active({ status: 'archived' }),
  })
  const selected = selectInjectableVersion(derived, { entries })
  assert.equal(selected.injectable, true)
  assert.equal(selected.stale, true)
  assert.equal(selected.fallback, true)
  assert.equal(selected.activeRevision, 1)
  assert.equal(selected.reason, 'evidence-archived')
  assert.deepEqual(selected.activeVersion, versions[0])
  assert.notEqual(selected.activeVersion, versions[0])
  assert.equal(derived.summary, '当前摘要')
  assert.equal(derived.versions.length, 3)
  assert.equal(versions[0].summary, 'v1 摘要')
})

test('selectInjectableVersion：版本缺自身引用时继承当前引用；自带空引用则按旧数据放行；history 回退', () => {
  const entries = deepFreeze({ 'mem-gone': active({ status: 'archived' }), 'mem-live': active() })
  const derived = deepFreeze({
    revision: 3,
    evidenceRefs: ['mem-gone'],
    versions: [
      { revision: 1, title: '继承当前引用 → 同样失效' },
      { revision: 2, title: '自带空引用 → 旧数据放行', evidenceRefs: [] },
      { revision: 3, title: '引用已归档', evidenceRefs: ['mem-gone'] },
    ],
  })
  const inherited = selectInjectableVersion(derived, { entries })
  assert.equal(inherited.injectable, true)
  assert.equal(inherited.fallback, true)
  assert.equal(inherited.activeRevision, 2)
  assert.equal(inherited.activeVersion.title, '自带空引用 → 旧数据放行')
  assert.equal(inherited.reason, 'evidence-archived')

  const relationship = deepFreeze({
    fromId: 'ent-1', toId: 'ent-2', revision: 2, evidenceIds: ['mem-gone'],
    history: [
      { state: { trust: 0.4 }, evidenceIds: ['mem-live'], reason: '旧版' },
      { state: { trust: 0.5 }, reason: '新版缺自身引用 → 继承当前引用，失效' },
    ],
  })
  const historySelection = selectInjectableVersion(relationship, { entries })
  assert.equal(historySelection.injectable, true)
  assert.equal(historySelection.fallback, true)
  assert.equal(historySelection.activeRevision, 1)
  assert.deepEqual(historySelection.activeVersion, relationship.history[0])
  assert.notEqual(historySelection.activeVersion, relationship.history[0])
})

test('selectInjectableVersion：证据 ledger、automatic 披露限制与作用域收紧均可触发回退或拒注', () => {
  const entries = deepFreeze({
    'mem-secret': active({ visibility: 'secret' }),
    'mem-live': active(),
  })
  const secretRel = deepFreeze({
    revision: 2,
    evidenceIds: ['mem-secret'],
    history: [{ revision: 1, evidenceIds: ['mem-live'], state: { trust: 0.3 } }],
  })
  assert.equal(selectInjectableVersion(secretRel, { entries, automatic: false }).stale, false)
  const autoSelected = selectInjectableVersion(secretRel, { entries, automatic: true })
  assert.equal(autoSelected.fallback, true)
  assert.equal(autoSelected.activeRevision, 1)

  const evRel = deepFreeze({
    revision: 1,
    evidenceRefs: [EV1, { evId: EV2 }],
  })
  assert.equal(selectInjectableVersion(evRel, { evidenceExists: id => id === EV1 || id === EV2 }).injectable, true)
  assert.equal(selectInjectableVersion(evRel, { evidenceExists: id => (id === EV1 ? true : { hidden: true }) }).injectable, false)
})

test('selectInjectableVersion：没有任何有效版本时不可注入，正文 / 版本 / history 一律保留', () => {
  const derived = deepFreeze({
    id: 'sum-3',
    revision: 5,
    title: '必须保留的正文',
    content: '任何情况下都不删除正文',
    evidenceRefs: ['mem-a'],
    versions: [{ revision: 1, title: 'v1', evidenceRefs: ['mem-a'] }, { revision: 2, title: 'v2', evidenceRefs: ['mem-b'] }],
    history: [{ note: '审计记录必须留下' }],
  })
  const before = JSON.stringify(derived)
  const entries = deepFreeze({ 'mem-a': active({ status: 'archived' }), 'mem-b': active({ status: 'archived' }) })
  const selected = selectInjectableVersion(derived, { entries, now: NOW })
  assert.deepEqual(selected, {
    injectable: false,
    stale: true,
    fallback: false,
    activeVersion: null,
    activeRevision: null,
    reason: 'no-valid-version',
  })
  assert.equal(JSON.stringify(derived), before)

  const empties = deepFreeze({ revision: 1, title: '无版本可回退', evidenceRefs: ['mem-a'] })
  assert.equal(selectInjectableVersion(empties, { entries }).injectable, false)
  assert.equal(selectInjectableVersion(empties, { entries }).reason, 'no-valid-version')
})
