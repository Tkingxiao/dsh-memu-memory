import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DERIVED_STALE_REASON,
  applyDerivedInvalidation,
  checkDerivedValidity,
  derivedStaleStats,
  disclosureRank,
  invalidateDerivedForChange,
  nextDerivedRevision,
  normalizeEvidenceRefs,
  recomputeGuard,
  selectInjectableVersion,
} from '../lib/derived-evidence.js'

const EV1 = 'e-0123456789abcdef'
const EV2 = 'e-abcdef0123456789'
const EV3 = 'e-1111222233334444'
const EV4 = 'e-aaaabbbbccccdddd'
const NOW = Date.parse('2026-06-01T12:00:00.000Z')

// 活跃记忆条目夹具：默认带完整边界键与 knownBy。
function active(extra = {}) {
  return {
    status: 'active',
    context: { channelId: 'chan-1', characterId: 'char-a', knownBy: ['char-a'] },
    disclosure: 'can_tell',
    visibility: 'shared',
    ...extra,
  }
}

// 深冻结用于证明模块不改写入参（任何就地修改都会在严格模式抛错）。
function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreeze(value[key])
  }
  return value
}

test('normalizeEvidenceRefs：混合字符串 / 对象归一化、无效项丢弃、去重且封顶 100', () => {
  const normalized = normalizeEvidenceRefs([
    'mem-1', 'mem-1', 'gmem-2', EV1, EV1,
    { id: 'mem-3' }, { id: 'gmem-4', scope: 'global', libraryId: 'lib' }, { id: EV2, scope: 'private' },
    { memoryId: 'mem-5', evId: EV3 }, { evidenceId: EV1 }, { ev: EV4 },
    null, 42, '', 'mem with space', 'e-XYZ', { id: 'not-an-id' }, { memoryId: EV1 }, { evId: 'mem-9' },
    { scope: 'global' }, ['mem-nested'], { id: 'mem-1' },
  ])
  assert.deepEqual(normalized.memoryIds, ['mem-1', 'gmem-2', 'mem-3', 'gmem-4', 'mem-5'])
  assert.deepEqual(normalized.evidenceIds, [EV1, EV2, EV3, EV4])
  assert.deepEqual(normalizeEvidenceRefs(undefined), { memoryIds: [], evidenceIds: [] })
  assert.deepEqual(normalizeEvidenceRefs(null), { memoryIds: [], evidenceIds: [] })
  assert.deepEqual(normalizeEvidenceRefs([]), { memoryIds: [], evidenceIds: [] })
  assert.deepEqual(normalizeEvidenceRefs('mem-solo'), { memoryIds: ['mem-solo'], evidenceIds: [] })
  assert.deepEqual(normalizeEvidenceRefs({ id: 'gmem-solo' }), { memoryIds: ['gmem-solo'], evidenceIds: [] })
  assert.deepEqual(normalizeEvidenceRefs({ id: EV1 }), { memoryIds: [], evidenceIds: [EV1] })
})

test('normalizeEvidenceRefs：去重项不占上限，合计最多 100 条', () => {
  const refs = []
  for (let index = 0; index < 120; index += 1) {
    refs.push(index % 2 === 0 ? `mem-cap-${index}` : `e-${index.toString(16).padStart(16, '0')}`)
  }
  const capped = normalizeEvidenceRefs(refs)
  assert.equal(capped.memoryIds.length + capped.evidenceIds.length, 100)
  assert.equal(capped.memoryIds.length, 50)
  assert.equal(capped.evidenceIds.length, 50)
  assert.equal(capped.memoryIds[0], 'mem-cap-0')
  assert.equal(capped.memoryIds.at(-1), 'mem-cap-98')
  assert.equal(capped.evidenceIds[0], `e-${(1).toString(16).padStart(16, '0')}`)
  assert.equal(capped.evidenceIds.at(-1), `e-${(99).toString(16).padStart(16, '0')}`)

  const duplicates = normalizeEvidenceRefs(Array(150).fill('mem-dup'))
  assert.deepEqual(duplicates, { memoryIds: ['mem-dup'], evidenceIds: [] })
})

test('checkDerivedValidity：无引用旧数据放行，有效记忆 / 证据引用通过', () => {
  assert.deepEqual(
    checkDerivedValidity({ derived: { title: '旧摘要' } }),
    { valid: true, stale: false, reason: null, invalidRefs: [] },
  )
  assert.equal(checkDerivedValidity({
    derived: { evidence: [{ sessionId: 'sess-1', quote: '没有 id 的旧式 quote 证据' }], references: [] },
  }).valid, true)

  const report = checkDerivedValidity({
    derived: {
      evidence: ['mem-1', { memoryId: 'gmem-1' }, 'garbage'],
      evidenceRefs: [{ id: EV1 }, { id: 'mem-1' }],
      references: [EV2, 'bad'],
      evidenceIds: [],
    },
    entries: { entries: { 'mem-1': active(), 'gmem-1': active() } },
    evidenceExists: id => (id === EV1 ? { ev: EV1, hidden: false } : id === EV2),
  })
  assert.deepEqual(report, { valid: true, stale: false, reason: null, invalidRefs: [] })

  // Map 与整索引两种条目容器都认。
  assert.equal(checkDerivedValidity({
    derived: { evidenceRefs: ['mem-map'] },
    entries: new Map([['mem-map', active()]]),
  }).valid, true)
})

test('checkDerivedValidity：记忆条目缺失、归档、取代、隐藏、过期逐条给出原因', () => {
  const entries = {
    'mem-arch': active({ status: 'archived' }),
    'mem-sup': active({ status: 'superseded' }),
    'mem-hidden': active({ hidden: true }),
    'mem-pending': active({ status: 'pending_review' }),
    'mem-expired': active({ status: 'expired' }),
    'mem-suppressed': active({ status: 'suppressed' }),
    'mem-deleted': active({ status: 'deleted' }),
  }
  const report = checkDerivedValidity({
    derived: {
      evidence: [
        'mem-missing', 'mem-arch', 'mem-sup', 'mem-hidden',
        { memoryId: 'mem-pending' }, { memoryId: 'mem-expired' },
        { memoryId: 'mem-suppressed' }, { memoryId: 'mem-deleted' },
      ],
      evidenceRefs: [EV1, { evId: EV2 }, EV3],
    },
    entries,
    evidenceExists: id => (id === EV1 ? true : id === EV2 ? { hidden: true } : null),
    now: NOW,
  })
  assert.equal(report.valid, false)
  assert.equal(report.stale, true)
  assert.equal(report.reason, 'missing-evidence')
  assert.deepEqual(report.invalidRefs, [
    { kind: 'memory', id: 'mem-missing', reason: 'missing-evidence' },
    { kind: 'memory', id: 'mem-arch', reason: 'evidence-archived' },
    { kind: 'memory', id: 'mem-sup', reason: 'evidence-superseded' },
    { kind: 'memory', id: 'mem-hidden', reason: 'evidence-hidden' },
    { kind: 'memory', id: 'mem-pending', reason: 'evidence-pending_review' },
    { kind: 'memory', id: 'mem-expired', reason: 'evidence-expired' },
    { kind: 'memory', id: 'mem-suppressed', reason: 'evidence-suppressed' },
    { kind: 'memory', id: 'mem-deleted', reason: 'evidence-archived' },
    { kind: 'evidence', id: EV2, reason: 'evidence-hidden' },
    { kind: 'evidence', id: EV3, reason: 'evidence-missing' },
  ])

  const extra = checkDerivedValidity({
    derived: {
      evidenceRefs: ['mem-flag-deleted', 'mem-flag-hidden', 'mem-expiry', 'mem-flag-expired', 'mem-unknown', 'mem-garbage'],
    },
    entries: {
      'mem-flag-deleted': active({ deleted: true }),
      'mem-flag-hidden': active({ hidden: true }),
      'mem-expiry': active({ expiresAt: '2026-05-31T23:59:59.000Z' }),
      'mem-flag-expired': active({ expired: true }),
      'mem-unknown': active({ status: 'fragment' }),
      'mem-garbage': 'not-an-entry-object',
    },
    now: NOW,
  })
  assert.equal(extra.reason, 'evidence-archived')
  assert.deepEqual(extra.invalidRefs, [
    { kind: 'memory', id: 'mem-flag-deleted', reason: 'evidence-archived' },
    { kind: 'memory', id: 'mem-flag-hidden', reason: 'evidence-hidden' },
    { kind: 'memory', id: 'mem-expiry', reason: 'evidence-expired' },
    { kind: 'memory', id: 'mem-flag-expired', reason: 'evidence-expired' },
    { kind: 'memory', id: 'mem-unknown', reason: 'evidence-fragment' },
    { kind: 'memory', id: 'mem-garbage', reason: 'missing-evidence' },
  ])

  // expiresAt 在未来仍然有效。
  assert.equal(checkDerivedValidity({
    derived: { evidenceRefs: ['mem-expiry'] },
    entries: { 'mem-expiry': active({ expiresAt: '2026-06-02T00:00:00.000Z' }) },
    now: NOW,
  }).valid, true)
})

test('checkDerivedValidity：证据 ledger 缺失 / hidden / 抛错 / 布尔返回值', () => {
  const calls = []
  const report = checkDerivedValidity({
    derived: { evidenceRefs: [EV1, { evId: EV2 }, { evidenceId: EV3 }, { ev: EV4 }] },
    evidenceExists: id => {
      calls.push(id)
      if (id === EV1) return true
      if (id === EV2) return { hidden: true, exists: true }
      if (id === EV3) throw new Error('ledger offline for test')
      return { exists: false }
    },
  })
  assert.deepEqual(calls, [EV1, EV2, EV3, EV4])
  assert.equal(report.valid, false)
  assert.equal(report.reason, 'evidence-hidden')
  assert.deepEqual(report.invalidRefs, [
    { kind: 'evidence', id: EV2, reason: 'evidence-hidden' },
    { kind: 'evidence', id: EV3, reason: 'evidence-missing' },
    { kind: 'evidence', id: EV4, reason: 'evidence-missing' },
  ])

  // 未提供 evidenceExists 时默认假设证据仍存在（只校验记忆条目）。
  assert.equal(checkDerivedValidity({ derived: { evidenceRefs: [EV1] } }).valid, true)
  assert.equal(checkDerivedValidity({
    derived: { evidenceRefs: [EV1] },
    evidenceExists: () => ({ exists: true, hidden: false }),
  }).valid, true)
  assert.equal(checkDerivedValidity({
    derived: { evidenceRefs: [EV1] },
    evidenceExists: () => ({ deleted: true }),
  }).invalidRefs[0].reason, 'evidence-missing')
})

test('checkDerivedValidity：automatic 下 secret / never_say 不可用，显式召回仍可读', () => {
  const entries = {
    'mem-secret': active({ visibility: 'secret' }),
    'mem-never': active({ disclosure: 'never_say' }),
    'mem-ask': active({ disclosure: 'only_if_asked' }),
  }
  const derived = { evidenceRefs: ['mem-secret', 'mem-never', 'mem-ask'] }
  const automatic = checkDerivedValidity({ derived, entries, automatic: true })
  assert.equal(automatic.valid, false)
  assert.equal(automatic.reason, 'evidence-hidden')
  assert.deepEqual(automatic.invalidRefs, [
    { kind: 'memory', id: 'mem-secret', reason: 'evidence-hidden' },
    { kind: 'memory', id: 'mem-never', reason: 'evidence-disclosure-restricted' },
  ])
  assert.deepEqual(checkDerivedValidity({ derived, entries }).invalidRefs, [])
  assert.equal(checkDerivedValidity({ derived, entries }).valid, true)
})

test('checkDerivedValidity：previousEntries 捕获边界键 / knownBy / scopeKey 变化', () => {
  const entries = { 'mem-x': active() }
  const previous = {
    'mem-x': active({ context: { channelId: 'chan-0', characterId: 'char-a', knownBy: ['char-a'] } }),
  }
  // 无快照时无法发现历史变化 → 有效。
  assert.equal(checkDerivedValidity({ derived: { evidenceRefs: ['mem-x'] }, entries }).valid, true)

  // 边界键变化。
  const boundary = checkDerivedValidity({
    derived: { evidenceRefs: ['mem-x'] },
    entries,
    previousEntries: previous,
  })
  assert.equal(boundary.reason, 'evidence-scope-changed')
  assert.deepEqual(boundary.invalidRefs, [{ kind: 'memory', id: 'mem-x', reason: 'evidence-scope-changed' }])

  // 每个边界键变化都算作用域变化。
  for (const [key, value] of [['channelId', 'chan-other'], ['characterId', 'char-other'], ['worldId', 'world-other'], ['branchId', 'branch-other']]) {
    const beforeContext = { channelId: 'chan-1', characterId: 'char-a', knownBy: ['char-a'], [key]: 'old-value' }
    const afterContext = { ...beforeContext, [key]: value }
    const result = checkDerivedValidity({
      derived: { evidenceRefs: ['mem-x'] },
      entries: { 'mem-x': active({ context: afterContext }) },
      previousEntries: { 'mem-x': active({ context: beforeContext }) },
    })
    assert.equal(result.reason, 'evidence-scope-changed', key)
  }

  // knownBy 增删或换人 → 失效；仅顺序不同不算变化。
  assert.equal(checkDerivedValidity({
    derived: { evidenceRefs: ['mem-x'] },
    entries: { 'mem-x': active({ context: { channelId: 'chan-1', characterId: 'char-a', knownBy: ['char-a', 'char-b'] } }) },
    previousEntries: { 'mem-x': active({ context: { channelId: 'chan-1', characterId: 'char-a', knownBy: ['char-a'] } }) },
  }).reason, 'evidence-scope-changed')
  assert.equal(checkDerivedValidity({
    derived: { evidenceRefs: ['mem-x'] },
    entries: { 'mem-x': active({ context: { channelId: 'chan-1', characterId: 'char-a', knownBy: ['char-a'] } }) },
    previousEntries: { 'mem-x': active({ context: { channelId: 'chan-1', characterId: 'char-a', knownBy: ['char-b'] } }) },
  }).reason, 'evidence-scope-changed')
  assert.equal(checkDerivedValidity({
    derived: { evidenceRefs: ['mem-x'] },
    entries: { 'mem-x': active({ context: { channelId: 'chan-1', characterId: 'char-a', knownBy: ['char-b', 'char-a'] } }) },
    previousEntries: { 'mem-x': active({ context: { channelId: 'chan-1', characterId: 'char-a', knownBy: ['char-a', 'char-b'] } }) },
  }).valid, true)
  // 顶层 knownBy（旧夹具可能不放进 context）同样参与比较。
  assert.equal(checkDerivedValidity({
    derived: { evidenceRefs: ['mem-x'] },
    entries: { 'mem-x': { status: 'active', context: { channelId: 'chan-1' }, knownBy: ['char-b'] } },
    previousEntries: { 'mem-x': { status: 'active', context: { channelId: 'chan-1' }, knownBy: ['char-a'] } },
  }).reason, 'evidence-scope-changed')

  // scopeKey 变化。
  assert.equal(checkDerivedValidity({
    derived: { evidenceRefs: ['mem-x'] },
    entries: { 'mem-x': active({ scopeKey: 'session:s2' }) },
    previousEntries: { 'mem-x': active({ scopeKey: 'session:s1' }) },
  }).reason, 'evidence-scope-changed')

  // occurredAt 不是可见边界：仅它变化仍有效。
  assert.equal(checkDerivedValidity({
    derived: { evidenceRefs: ['mem-x'] },
    entries: { 'mem-x': active({ context: { channelId: 'chan-1', characterId: 'char-a', knownBy: ['char-a'], occurredAt: '2026-06-02T00:00:00.000Z' } }) },
    previousEntries: { 'mem-x': active({ context: { channelId: 'chan-1', characterId: 'char-a', knownBy: ['char-a'], occurredAt: '2026-06-01T00:00:00.000Z' } }) },
  }).valid, true)
})

test('checkDerivedValidity：披露收紧失效、放宽不失效；visibility 变 secret 失效', () => {
  const check = (previousEntry, currentEntry) => checkDerivedValidity({
    derived: { evidenceRefs: ['mem-x'] },
    entries: { 'mem-x': currentEntry },
    previousEntries: { 'mem-x': previousEntry },
  })

  const tightened = check(active({ disclosure: 'can_tell' }), active({ disclosure: 'only_if_asked' }))
  assert.equal(tightened.valid, false)
  assert.equal(tightened.reason, 'evidence-disclosure-tightened')
  assert.equal(check(active({ disclosure: 'only_if_asked' }), active({ disclosure: 'never_say' })).reason, 'evidence-disclosure-tightened')
  // 旧数据缺省 disclosure 视为 can_tell。
  assert.equal(check(active({ disclosure: undefined }), active({ disclosure: 'only_if_asked' })).reason, 'evidence-disclosure-tightened')

  assert.equal(check(active({ disclosure: 'never_say' }), active({ disclosure: 'can_tell' })).valid, true)
  assert.equal(check(active({ disclosure: 'only_if_asked' }), active({ disclosure: 'can_tell' })).valid, true)
  assert.equal(check(active({ disclosure: 'never_say' }), active({ disclosure: 'only_if_asked' })).valid, true)

  const secret = check(active({ visibility: 'shared' }), active({ visibility: 'secret' }))
  assert.equal(secret.valid, false)
  assert.equal(secret.reason, 'evidence-disclosure-tightened')
  assert.equal(check(active({ visibility: 'secret' }), active({ visibility: 'shared' })).valid, true)

  // 同时改了作用域与披露：作用域变化优先报告。
  const both = check(
    active({ disclosure: 'can_tell' }),
    active({ disclosure: 'never_say', context: { channelId: 'chan-2', characterId: 'char-a', knownBy: ['char-a'] } }),
  )
  assert.equal(both.reason, 'evidence-scope-changed')

  // 快照里没有该 id（例如新增引用）时不比较。
  assert.equal(checkDerivedValidity({
    derived: { evidenceRefs: ['mem-new'] },
    entries: { 'mem-new': active({ disclosure: 'never_say' }) },
    previousEntries: { 'mem-old': active() },
  }).valid, true)
})

test('checkDerivedValidity：派生对象自带 context / scopeKey 约束', () => {
  const fullContext = { channelId: 'chan-1', characterId: 'char-a', worldId: 'world-1', branchId: 'main' }
  const entriesFor = (context, extra = {}) => ({ 'mem-x': active({ context, ...extra }) })

  // 派生摘要面向更窄的 knownBy 受众 → 有效。
  assert.equal(checkDerivedValidity({
    derived: { evidenceRefs: ['mem-x'], context: { ...fullContext, knownBy: ['char-a'] } },
    entries: entriesFor({ ...fullContext, knownBy: ['char-a', 'char-b'] }),
  }).valid, true)

  // 条目受众收紧，不再覆盖派生摘要的受众 → 失效。
  assert.equal(checkDerivedValidity({
    derived: { evidenceRefs: ['mem-x'], context: { ...fullContext, knownBy: ['char-a', 'char-b'] } },
    entries: entriesFor({ ...fullContext, knownBy: ['char-a'] }),
  }).reason, 'evidence-scope-changed')

  // 条目不给 knownBy（对所有角色可见）也覆盖派生受众；反过来派生受众为全体而条目收紧则失效。
  assert.equal(checkDerivedValidity({
    derived: { evidenceRefs: ['mem-x'], context: { ...fullContext, knownBy: ['char-a'] } },
    entries: entriesFor(fullContext),
  }).valid, true)
  assert.equal(checkDerivedValidity({
    derived: { evidenceRefs: ['mem-x'], context: fullContext },
    entries: entriesFor({ ...fullContext, knownBy: ['char-a'] }),
  }).reason, 'evidence-scope-changed')

  // 条目边界键与派生约束不一致。
  assert.equal(checkDerivedValidity({
    derived: { evidenceRefs: ['mem-x'], context: fullContext },
    entries: entriesFor({ ...fullContext, channelId: 'chan-2' }),
  }).reason, 'evidence-scope-changed')
  // 条目多出派生没有的边界键（受众被收窄）同样失效。
  assert.equal(checkDerivedValidity({
    derived: { evidenceRefs: ['mem-x'], context: { channelId: 'chan-1', knownBy: ['char-a'] } },
    entries: entriesFor({ ...fullContext, knownBy: ['char-a'] }),
  }).reason, 'evidence-scope-changed')

  // 不带 context 形状的普通对象不参与约束。
  assert.equal(checkDerivedValidity({
    derived: { evidenceRefs: ['mem-x'], context: { note: '只是普通备注' } },
    entries: entriesFor({ ...fullContext, knownBy: ['char-a'] }),
  }).valid, true)

  // scopeKey 双方都有且不同 → 失效；只有一边有不算冲突。
  assert.equal(checkDerivedValidity({
    derived: { evidenceRefs: ['mem-x'], scopeKey: 'library:1' },
    entries: entriesFor(fullContext, { scopeKey: 'library:2' }),
  }).reason, 'evidence-scope-changed')
  assert.equal(checkDerivedValidity({
    derived: { evidenceRefs: ['mem-x'], scopeKey: 'library:1' },
    entries: entriesFor(fullContext),
  }).valid, true)
})

test('disclosureRank：can_tell < only_if_asked < never_say，缺省 / 未知按 can_tell', () => {
  assert.equal(disclosureRank('can_tell'), 0)
  assert.equal(disclosureRank('only_if_asked'), 1)
  assert.equal(disclosureRank('never_say'), 2)
  assert.equal(disclosureRank(undefined), 0)
  assert.equal(disclosureRank(null), 0)
  assert.equal(disclosureRank('unknown'), 0)
  assert.equal(Object.isFrozen(DERIVED_STALE_REASON), true)
  assert.equal(DERIVED_STALE_REASON.EVIDENCE_DISCLOSURE_TIGHTENED, 'evidence-disclosure-tightened')
  assert.equal(DERIVED_STALE_REASON.EVIDENCE_SCOPE_CHANGED, 'evidence-scope-changed')
})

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
  // 入参与正文 / 版本数组保持原样。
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

  // 关系快照形状：history 项没有 revision，按历史顺序（旧 → 新）合成序号。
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

test('applyDerivedInvalidation：失效 → 回退旧版，证据恢复 → 清空陈旧标记并重新可注入', () => {
  const versions = [
    { revision: 3, title: '旧版 v3', content: '旧版正文', evidenceRefs: ['mem-old'] },
  ]
  const history = [{ note: '审计历史' }]
  const derived = deepFreeze({
    id: 'sum-4',
    revision: 4,
    title: '当前摘要',
    content: '当前仍然活跃的正文',
    evidenceRefs: ['mem-top'],
    versions,
    history,
  })
  const entriesArchived = deepFreeze({ 'mem-top': active({ status: 'archived' }), 'mem-old': active() })
  const stale = applyDerivedInvalidation(derived, { entries: entriesArchived, now: NOW })
  assert.equal(stale.stale, true)
  assert.equal(stale.staleReason, 'evidence-archived')
  assert.equal(stale.staleAt, '2026-06-01T12:00:00.000Z')
  assert.equal(stale.injectable, true)
  assert.equal(stale.fallback, true)
  assert.equal(stale.activeRevision, 3)
  assert.deepEqual(stale.activeVersion, versions[0])
  assert.notEqual(stale.activeVersion, versions[0])
  assert.deepEqual(stale.invalidRefs, [{ kind: 'memory', id: 'mem-top', reason: 'evidence-archived' }])
  assert.equal(stale.content, '当前仍然活跃的正文')
  assert.deepEqual(stale.versions, versions)
  assert.deepEqual(stale.history, history)
  // 原对象不被修改。
  assert.equal(derived.stale, undefined)
  assert.equal(hasOwn(derived, 'activeVersion'), false)

  // 证据恢复：重新从顶层评效，回退快照被清掉。
  const entriesRestored = deepFreeze({ 'mem-top': active(), 'mem-old': active() })
  const recovered = applyDerivedInvalidation(stale, { entries: entriesRestored, now: NOW + 1000 })
  assert.equal(recovered.stale, false)
  assert.equal(recovered.staleReason, null)
  assert.equal(recovered.staleAt, null)
  assert.deepEqual(recovered.invalidRefs, [])
  assert.equal(recovered.injectable, true)
  assert.equal(recovered.fallback, false)
  assert.equal(recovered.activeRevision, 4)
  assert.equal(hasOwn(recovered, 'activeVersion'), false)
  assert.equal(recovered.content, '当前仍然活跃的正文')
  assert.deepEqual(recovered.versions, versions)
  assert.deepEqual(recovered.history, history)
  // 先前的失效结果本身也不被改写。
  assert.equal(stale.stale, true)
  assert.equal(stale.activeVersion.title, '旧版 v3')

  // 旧数据（无引用）走有效路径，且保留原字段。
  const legacy = deepFreeze({ id: 'legacy-1', title: '旧摘要', evidence: [{ quote: '无 id 的原话' }] })
  const evaluated = applyDerivedInvalidation(legacy, { now: NOW })
  assert.equal(evaluated.stale, false)
  assert.equal(evaluated.staleReason, null)
  assert.equal(evaluated.staleAt, null)
  assert.deepEqual(evaluated.invalidRefs, [])
  assert.equal(evaluated.injectable, true)
  assert.equal(evaluated.activeRevision, null)
  assert.equal(evaluated.title, '旧摘要')
})

test('applyDerivedInvalidation：无有效版本时 injectable=false，失效原因与计数可审计', () => {
  const derived = deepFreeze({
    id: 'sum-5',
    revision: 2,
    title: '保留的标题',
    content: '保留的正文',
    evidenceRefs: ['mem-a'],
    versions: [{ revision: 1, title: 'v1', evidenceRefs: ['mem-a'] }],
  })
  const entries = deepFreeze({ 'mem-a': active({ status: 'superseded' }) })
  const invalid = applyDerivedInvalidation(derived, { entries, now: NOW })
  assert.equal(invalid.stale, true)
  assert.equal(invalid.staleReason, 'evidence-superseded')
  assert.equal(invalid.staleAt, '2026-06-01T12:00:00.000Z')
  assert.equal(invalid.injectable, false)
  assert.equal(invalid.fallback, false)
  assert.equal(invalid.activeRevision, null)
  assert.equal(hasOwn(invalid, 'activeVersion'), false)
  assert.deepEqual(invalid.invalidRefs, [{ kind: 'memory', id: 'mem-a', reason: 'evidence-superseded' }])
  assert.equal(invalid.title, '保留的标题')
  assert.equal(invalid.content, '保留的正文')
  assert.deepEqual(invalid.versions, derived.versions)

  const stats = derivedStaleStats([applyDerivedInvalidation(derived, { entries: { 'mem-a': active() }, now: NOW }), invalid])
  assert.deepEqual(stats, { total: 2, stale: 1, fallback: 0, disabled: 1 })
})

test('invalidateDerivedForChange：只更新同作用域且引用命中的派生对象，不跨 scope', () => {
  const list = deepFreeze([
    { id: 'snap-s1', scopeKey: 'session:s1', revision: 1, evidenceIds: ['mem-1'], title: 's1' },
    { id: 'snap-s2', scopeKey: 'session:s2', revision: 1, evidenceIds: ['mem-1'], title: 's2' },
    { id: 'snap-other', scopeKey: 'session:s1', revision: 1, evidenceIds: ['mem-2'], title: 'other' },
    { id: 'snap-ev', scopeKey: 'session:s1', revision: 1, evidenceRefs: [{ id: EV1 }], title: 'ev' },
    { id: 'snap-legacy', scopeKey: 'session:s1', revision: 1, evidence: [{ quote: '没有 id 的旧证据' }], title: 'legacy' },
    { id: 'snap-global', scopeKey: 'global', revision: 1, evidenceRefs: ['gmem-1'], title: 'global' },
  ])
  const entries = deepFreeze({ 'mem-1': active({ status: 'archived' }), 'mem-2': active() })

  const scoped = invalidateDerivedForChange(
    { type: 'archive', memoryId: 'mem-1', scopeKey: 'session:s1' },
    list,
    { entries, evidenceExists: () => true, now: NOW },
  )
  assert.deepEqual(scoped.affected, ['snap-s1'])
  assert.equal(scoped.updated.length, 1)
  assert.equal(scoped.updated[0].id, 'snap-s1')
  assert.equal(scoped.updated[0].stale, true)
  assert.equal(scoped.updated[0].staleReason, 'evidence-archived')
  assert.equal(scoped.updated[0].injectable, false)
  assert.equal(scoped.updated[0].activeRevision, null)
  assert.equal(scoped.updated[0].scopeKey, 'session:s1')
  assert.deepEqual(scoped.unchanged.map(item => item.id), ['snap-s2', 'snap-other', 'snap-ev', 'snap-legacy', 'snap-global'])
  // 未命中的对象沿用原引用，未改任何输入。
  assert.equal(scoped.unchanged[0], list[1])
  assert.equal(list[0].stale, undefined)

  // 变化不带 scopeKey 时，两个会话的摘要都命中。
  const unscoped = invalidateDerivedForChange(
    { type: 'archive', memoryId: 'mem-1' },
    list,
    { entries, now: NOW },
  )
  assert.deepEqual(unscoped.affected, ['snap-s1', 'snap-s2'])

  // 旧证据字段（无 id）属旧数据中性：不会被任何变化误伤。
  const otherMemory = invalidateDerivedForChange(
    { type: 'delete', memoryId: 'mem-2', scopeKey: 'session:s1' },
    list,
    { entries, now: NOW },
  )
  assert.deepEqual(otherMemory.affected, ['snap-other'])
  assert.equal(otherMemory.updated[0].staleReason, 'missing-evidence')

  // 证据 ledger 变化：type=hide 自动按 hidden 处理。
  const hiddenEvidence = invalidateDerivedForChange(
    { type: 'hide', evidenceId: EV1, scopeKey: 'session:s1' },
    list,
    { entries, now: NOW },
  )
  assert.deepEqual(hiddenEvidence.affected, ['snap-ev'])
  assert.equal(hiddenEvidence.updated[0].stale, true)
  assert.equal(hiddenEvidence.updated[0].staleReason, 'evidence-hidden')
  assert.deepEqual(hiddenEvidence.updated[0].invalidRefs, [{ kind: 'evidence', id: EV1, reason: 'evidence-hidden' }])

  // 全局 gmem 变化不误伤同名的私有 mem-1，也不跨到 session 作用域。
  const global = invalidateDerivedForChange(
    { type: 'archive', memoryId: 'gmem-1', scopeKey: 'global' },
    list,
    { entries: { 'gmem-1': active({ status: 'archived' }), 'mem-1': active() }, now: NOW },
  )
  assert.deepEqual(global.affected, ['snap-global'])
  assert.equal(global.updated[0].staleReason, 'evidence-archived')

  // 没有任何引用命中时不产生更新。
  const miss = invalidateDerivedForChange(
    { type: 'archive', memoryId: 'mem-unknown' },
    list,
    { entries, now: NOW },
  )
  assert.deepEqual(miss, { affected: [], updated: [], unchanged: [...list] })
})

test('invalidateDerivedForChange：restore 重新评效恢复；change 自带 entry / previousEntry 可驱动 scope / 披露判定', () => {
  const items = deepFreeze([
    {
      id: 'proj-restore', scopeKey: 'session:s1', revision: 2, evidenceRefs: ['mem-1'], title: '等待恢复',
      injectable: false, stale: true, staleReason: 'evidence-archived', staleAt: '2026-05-01T00:00:00.000Z',
      invalidRefs: [{ kind: 'memory', id: 'mem-1', reason: 'evidence-archived' }], fallback: false, activeRevision: null,
    },
    { id: 'proj-disclosure', scopeKey: 'session:s1', revision: 1, evidenceRefs: ['mem-2'], title: '披露收紧' },
    { id: 'proj-context', scopeKey: 'session:s1', revision: 1, evidenceRefs: ['mem-3'], title: '上下文变化' },
    { id: 'proj-ev', scopeKey: 'session:s1', revision: 1, evidenceRefs: [EV2], title: '证据隐藏' },
  ])
  const baseEntries = {
    'mem-1': active({ status: 'archived' }),
    'mem-2': active(),
    'mem-3': active(),
  }

  // restore 自带恢复后的 entry 与之前的 previousEntry；上下文里的 entries 还是旧的归档态。
  const restored = invalidateDerivedForChange(
    { type: 'restore', memoryId: 'mem-1', entry: active(), previousEntry: active({ status: 'archived' }) },
    items,
    { entries: baseEntries, now: NOW },
  )
  assert.deepEqual(restored.affected, ['proj-restore'])
  assert.equal(restored.updated[0].stale, false)
  assert.equal(restored.updated[0].staleReason, null)
  assert.equal(restored.updated[0].staleAt, null)
  assert.deepEqual(restored.updated[0].invalidRefs, [])
  assert.equal(restored.updated[0].injectable, true)
  assert.equal(restored.updated[0].fallback, false)
  assert.equal(restored.updated[0].activeRevision, 2)
  assert.equal(hasOwn(restored.updated[0], 'activeVersion'), false)
  assert.equal(items[0].stale, true)

  // 披露收紧：previousEntry can_tell → entry only_if_asked / never_say。
  const tightened = invalidateDerivedForChange(
    {
      type: 'disclosure', memoryId: 'mem-2', scopeKey: 'session:s1',
      entry: active({ disclosure: 'never_say' }), previousEntry: active({ disclosure: 'can_tell' }),
    },
    items,
    { entries: { ...baseEntries, 'mem-2': active() }, now: NOW },
  )
  assert.deepEqual(tightened.affected, ['proj-disclosure'])
  assert.equal(tightened.updated[0].stale, true)
  assert.equal(tightened.updated[0].staleReason, 'evidence-disclosure-tightened')
  assert.equal(tightened.updated[0].injectable, false)

  // 披露放宽不失效：previous never_say → entry can_tell。
  const loosened = invalidateDerivedForChange(
    {
      type: 'disclosure', memoryId: 'mem-2', scopeKey: 'session:s1',
      entry: active({ disclosure: 'can_tell' }), previousEntry: active({ disclosure: 'never_say' }),
    },
    items,
    { entries: { ...baseEntries, 'mem-2': active({ disclosure: 'never_say' }) }, now: NOW },
  )
  assert.equal(loosened.updated[0].stale, false)
  assert.equal(loosened.updated[0].injectable, true)

  // 边界键变化 → evidence-scope-changed。
  const scoped = invalidateDerivedForChange(
    {
      type: 'context', memoryId: 'mem-3', scopeKey: 'session:s1',
      entry: active({ context: { channelId: 'chan-2', characterId: 'char-a', knownBy: ['char-a'] } }),
      previousEntry: active(),
    },
    items,
    { entries: baseEntries, now: NOW },
  )
  assert.deepEqual(scoped.affected, ['proj-context'])
  assert.equal(scoped.updated[0].stale, true)
  assert.equal(scoped.updated[0].staleReason, 'evidence-scope-changed')

  // 隐藏证据 → evidence-hidden；type=delete 则按缺失处理。
  const hidden = invalidateDerivedForChange(
    { type: 'hide', evidenceId: EV2, scopeKey: 'session:s1' },
    items,
    { entries: baseEntries, now: NOW },
  )
  assert.deepEqual(hidden.affected, ['proj-ev'])
  assert.equal(hidden.updated[0].staleReason, 'evidence-hidden')
  const deleted = invalidateDerivedForChange(
    { type: 'delete', evidenceId: EV2 },
    items,
    { entries: baseEntries, now: NOW },
  )
  assert.equal(deleted.affected[0], 'proj-ev')
  assert.equal(deleted.updated[0].staleReason, 'evidence-missing')

  // 未知变化：无人命中。
  const noop = invalidateDerivedForChange({ type: 'archive', memoryId: 'mem-nobody' }, items, { entries: baseEntries, now: NOW })
  assert.deepEqual(noop.affected, [])
  assert.equal(noop.unchanged.length, items.length)
})

test('invalidateDerivedForChange：对象表输入按 key 返回命中项；无 id 的数组项用下标', () => {
  const map = deepFreeze({
    alpha: { id: 'alpha', scopeKey: 's', revision: 1, evidenceRefs: ['mem-1'] },
    beta: { id: 'beta', scopeKey: 's', revision: 1, evidenceRefs: ['mem-2'] },
  })
  const result = invalidateDerivedForChange(
    { type: 'archive', memoryId: 'mem-1', scopeKey: 's' },
    map,
    { entries: { 'mem-1': { status: 'archived' } }, now: NOW },
  )
  assert.deepEqual(result.affected, ['alpha'])
  assert.equal(result.updated[0].stale, true)
  assert.deepEqual(result.unchanged, [map.beta])
  assert.equal(map.alpha.stale, undefined)

  const anonymous = deepFreeze([{ revision: 1, evidenceRefs: ['mem-1'] }, { revision: 1, evidenceRefs: ['mem-2'] }])
  const byIndex = invalidateDerivedForChange(
    { type: 'archive', memoryId: 'mem-1' },
    anonymous,
    { entries: { 'mem-1': { status: 'archived' } }, now: NOW },
  )
  assert.deepEqual(byIndex.affected, [0])
  assert.equal(byIndex.updated[0].stale, true)
  assert.deepEqual(byIndex.unchanged, [anonymous[1]])
})

test('recomputeGuard：接受候选版本、拒绝旧候选、拒绝并发修订不一致', () => {
  assert.deepEqual(recomputeGuard(2, 3, 2), { accept: true, reason: 'ok', currentRevision: 2 })
  assert.deepEqual(recomputeGuard(2, 2, 2), { accept: false, reason: 'stale-candidate', currentRevision: 2 })
  assert.deepEqual(recomputeGuard(2, 1, 2), { accept: false, reason: 'stale-candidate', currentRevision: 2 })
  assert.deepEqual(recomputeGuard(2, 3, 1), { accept: false, reason: 'revision-mismatch', currentRevision: 2 })
  assert.deepEqual(recomputeGuard(2, 3, undefined), { accept: false, reason: 'revision-mismatch', currentRevision: 2 })
  assert.deepEqual(recomputeGuard(2, 3, null), { accept: false, reason: 'revision-mismatch', currentRevision: 2 })
  assert.deepEqual(recomputeGuard(2, null, 2), { accept: false, reason: 'stale-candidate', currentRevision: 2 })
  assert.deepEqual(recomputeGuard(2, undefined, 2), { accept: false, reason: 'stale-candidate', currentRevision: 2 })
  assert.deepEqual(recomputeGuard(2, Number.NaN, 2), { accept: false, reason: 'stale-candidate', currentRevision: 2 })
  assert.equal(recomputeGuard(2, 2.5, 2).accept, true)

  // 没有 revision 视为 0。
  assert.deepEqual(recomputeGuard(undefined, 1, undefined), { accept: true, reason: 'ok', currentRevision: null })
  assert.deepEqual(recomputeGuard(undefined, 1, 0), { accept: true, reason: 'ok', currentRevision: null })
  assert.deepEqual(recomputeGuard(0, 1, 0), { accept: true, reason: 'ok', currentRevision: 0 })
  assert.deepEqual(recomputeGuard(undefined, 0, undefined), { accept: false, reason: 'stale-candidate', currentRevision: null })
  assert.deepEqual(recomputeGuard(0, 0, 0), { accept: false, reason: 'stale-candidate', currentRevision: 0 })

  // 数字字符串按数值比较。
  assert.equal(recomputeGuard(2, '3', '2').accept, true)
  assert.equal(recomputeGuard('9', '10', '9').accept, true)
})

test('recomputeGuard：单调字符串（rev-N / ISO 时间戳）按自然序比较', () => {
  assert.deepEqual(recomputeGuard('rev-9', 'rev-10', 'rev-9'), { accept: true, reason: 'ok', currentRevision: 'rev-9' })
  assert.deepEqual(recomputeGuard('rev-10', 'rev-9', 'rev-10'), { accept: false, reason: 'stale-candidate', currentRevision: 'rev-10' })
  assert.deepEqual(recomputeGuard('rev-9', 'rev-10', 'rev-8'), { accept: false, reason: 'revision-mismatch', currentRevision: 'rev-9' })
  assert.equal(recomputeGuard('2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', '2026-01-01T00:00:00.000Z').accept, true)
  assert.equal(recomputeGuard('2026-01-02T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z').accept, false)
  assert.equal(recomputeGuard('abc', 'abd', 'abc').accept, true)
  assert.equal(recomputeGuard('abc', 'abb', 'abc').accept, false)
  assert.equal(recomputeGuard('rev-1', 'rev-2', 'rev-1').accept, true)
  assert.equal(recomputeGuard('rev-1', 'rev-1', 'rev-1').reason, 'stale-candidate')
})

test('recomputeGuard + nextDerivedRevision：并发写入后旧 expected 被挡下，重读后重试成功', () => {
  const derived = { id: 'sum-concurrency', revision: 3, evidenceRefs: ['mem-1'], title: 'v3' }
  const firstCandidate = { ...derived, revision: nextDerivedRevision(derived), title: 'A 的候选' }
  assert.equal(firstCandidate.revision, 4)
  assert.equal(recomputeGuard(derived.revision, firstCandidate.revision, 3).accept, true)

  // A 先写入成功，当前版本变成 4。B 用同一次读取的 expected=3 提交。
  const secondCandidate = { ...derived, revision: nextDerivedRevision(derived), title: 'B 的候选' }
  assert.equal(secondCandidate.revision, 4)
  const conflict = recomputeGuard(4, secondCandidate.revision, 3)
  assert.deepEqual(conflict, { accept: false, reason: 'revision-mismatch', currentRevision: 4 })

  // B 重读当前版本后重试：candidate=5 > existing=4，expected=4。
  const retry = recomputeGuard(4, 5, 4)
  assert.deepEqual(retry, { accept: true, reason: 'ok', currentRevision: 4 })

  assert.equal(nextDerivedRevision(undefined), 1)
  assert.equal(nextDerivedRevision({}), 1)
  assert.equal(nextDerivedRevision({ revision: 3 }), 4)
  assert.equal(nextDerivedRevision({ revision: '7' }), 8)
  assert.equal(nextDerivedRevision({ revision: 'rev-3' }), 1)
})

test('derivedStaleStats：统计 total / stale / fallback / disabled，忽略空项', () => {
  const list = [
    { stale: false, injectable: true },
    { stale: true, fallback: true, injectable: true, activeVersion: { revision: 1 } },
    { stale: true, fallback: false, injectable: false },
    {},
    null,
    { stale: true, fallback: false, injectable: true },
  ]
  assert.deepEqual(derivedStaleStats(list), { total: 5, stale: 3, fallback: 1, disabled: 1 })
  assert.deepEqual(derivedStaleStats([]), { total: 0, stale: 0, fallback: 0, disabled: 0 })
  assert.deepEqual(derivedStaleStats(null), { total: 0, stale: 0, fallback: 0, disabled: 0 })
  const map = { a: { stale: false, injectable: true }, b: { stale: true, fallback: true, injectable: true } }
  assert.deepEqual(derivedStaleStats(map), { total: 2, stale: 1, fallback: 1, disabled: 0 })
  // 只有 activeVersion 的旧回退记录也计入 fallback。
  assert.equal(derivedStaleStats([{ stale: true, injectable: true, activeVersion: { revision: 1 } }]).fallback, 1)
})

test('集成形状：关系快照（revision / history / evidenceIds）失效回退、恢复后复原', () => {
  const liveEntries = {
    'mem-1': active(),
    'mem-2': active(),
  }
  const snapshot = deepFreeze({
    fromId: 'ent-1',
    toId: 'ent-2',
    state: { trust: 0.6, warmth: 0.3, boundaries: [] },
    evidenceIds: ['mem-1'],
    reason: '第二次关系更新以 mem-1 为证据。',
    revision: 2,
    validFrom: '2026-05-01T00:00:00.000Z',
    history: [{
      state: { trust: 0.4, warmth: 0.2 },
      evidenceIds: ['mem-2'],
      reason: '首次关系更新以 mem-2 为证据。',
      validFrom: '2026-04-01T00:00:00.000Z',
      validTo: '2026-05-01T00:00:00.000Z',
      retention_strength: 1,
    }],
  })

  // 当前证据活跃：顶层有效，直接可注入。
  assert.equal(checkDerivedValidity({ derived: snapshot, entries: liveEntries }).valid, true)
  const selected = selectInjectableVersion(snapshot, { entries: liveEntries })
  assert.equal(selected.injectable, true)
  assert.equal(selected.stale, false)
  assert.equal(selected.activeRevision, 2)

  // mem-1 归档：顶层失效，回退到引用 mem-2 的历史版本。
  const archivedEntries = {
    'mem-1': active({ status: 'archived' }),
    'mem-2': active(),
  }
  const stale = applyDerivedInvalidation(snapshot, {
    entries: archivedEntries,
    previousEntries: liveEntries,
    now: NOW,
  })
  assert.equal(stale.stale, true)
  assert.equal(stale.staleReason, 'evidence-archived')
  assert.equal(stale.staleAt, '2026-06-01T12:00:00.000Z')
  assert.equal(stale.injectable, true)
  assert.equal(stale.fallback, true)
  assert.equal(stale.activeRevision, 1)
  assert.deepEqual(stale.activeVersion, snapshot.history[0])
  assert.equal(stale.state.trust, 0.6)
  assert.deepEqual(stale.history, snapshot.history)
  assert.equal(snapshot.stale, undefined)

  // mem-1 与 mem-2 都归档：没有任何有效版本，不可注入但历史完整保留。
  const bothArchived = invalidateDerivedForChange(
    { type: 'archive', memoryId: 'mem-1' },
    [snapshot],
    { entries: { 'mem-1': active({ status: 'archived' }), 'mem-2': active({ status: 'archived' }) }, now: NOW },
  )
  assert.deepEqual(bothArchived.affected, [0])
  assert.equal(bothArchived.updated[0].injectable, false)
  assert.equal(bothArchived.updated[0].activeRevision, null)
  assert.equal(bothArchived.updated[0].staleReason, 'evidence-archived')
  assert.equal(bothArchived.updated[0].history.length, 1)
  assert.equal(bothArchived.updated[0].state.trust, 0.6)

  // 恢复 mem-1：重新评估后回到当前版本，清空失效字段与回退快照。
  const recovered = applyDerivedInvalidation(stale, {
    entries: liveEntries,
    previousEntries: archivedEntries,
    now: NOW + 5000,
  })
  assert.equal(recovered.stale, false)
  assert.equal(recovered.staleReason, null)
  assert.equal(recovered.staleAt, null)
  assert.deepEqual(recovered.invalidRefs, [])
  assert.equal(recovered.injectable, true)
  assert.equal(recovered.fallback, false)
  assert.equal(recovered.activeRevision, 2)
  assert.equal(hasOwn(recovered, 'activeVersion'), false)
  assert.deepEqual(recovered.state, snapshot.state)
  assert.deepEqual(recovered.history, snapshot.history)
  // 原来的失效对象不被顺手改掉。
  assert.equal(stale.stale, true)
})

test('集成形状：curator 全局摘要（evidence / versions）与 absorb 归档来源', () => {
  const summary = deepFreeze({
    id: 'gmem-summary-1',
    revision: 2,
    title: '用户偏好总结',
    content: 'curator 写的摘要正文',
    evidenceRefs: ['gmem-1', { evId: EV1 }],
    evidence: [{ sessionId: 'sess-1', quote: '转录原话（旧式 quote，无 id）' }],
    versions: [
      { revision: 1, title: 'v1 摘要', content: '旧摘要正文', evidenceRefs: ['gmem-1'] },
      { revision: 2, title: 'v2 摘要', content: '新摘要正文', evidenceRefs: ['gmem-1', { evId: EV1 }] },
    ],
  })
  const entries = { 'gmem-1': active() }

  // 全部证据可用：顶层有效。
  assert.equal(checkDerivedValidity({ derived: summary, entries, evidenceExists: id => id === EV1 }).valid, true)
  const top = selectInjectableVersion(summary, { entries, evidenceExists: id => id === EV1 })
  assert.equal(top.injectable, true)
  assert.equal(top.stale, false)
  assert.equal(top.activeRevision, 2)

  // 证据 ledger 记录变为 hidden：当前版失效，回退到只引用 gmem-1 的 v1。
  const evidenceHidden = id => (id === EV1 ? { hidden: true } : false)
  const invalid = checkDerivedValidity({ derived: summary, entries, evidenceExists: evidenceHidden })
  assert.equal(invalid.valid, false)
  assert.equal(invalid.reason, 'evidence-hidden')
  assert.deepEqual(invalid.invalidRefs, [{ kind: 'evidence', id: EV1, reason: 'evidence-hidden' }])
  const fallback = selectInjectableVersion(summary, { entries, evidenceExists: evidenceHidden })
  assert.equal(fallback.injectable, true)
  assert.equal(fallback.fallback, true)
  assert.equal(fallback.activeRevision, 1)
  assert.equal(fallback.activeVersion.title, 'v1 摘要')
  assert.equal(fallback.reason, 'evidence-hidden')

  // gmem-1 也归档：两个版本都失效，不可注入，但正文与版本数组保留。
  const allGone = applyDerivedInvalidation(summary, {
    entries: { 'gmem-1': active({ status: 'archived' }) },
    evidenceExists: evidenceHidden,
    now: NOW,
  })
  assert.equal(allGone.injectable, false)
  assert.equal(allGone.stale, true)
  assert.equal(allGone.activeRevision, null)
  assert.equal(allGone.staleReason, 'evidence-archived')
  assert.equal(allGone.content, 'curator 写的摘要正文')
  assert.deepEqual(allGone.versions, summary.versions)
  assert.equal(hasOwn(allGone, 'activeVersion'), false)

  // absorb 之后：合并稿 active，被吸收的来源 archived；引用来源的投影失效，引用合并稿的仍有效。
  const absorbEntries = {
    'gmem-target': active(),
    'gmem-source-1': active({ status: 'archived', absorbedBy: 'gmem-merged' }),
    'gmem-merged': active({ absorbedFrom: ['gmem-target', 'gmem-source-1'] }),
  }
  const mergedProjection = deepFreeze({ id: 'proj-merged', revision: 1, evidenceRefs: ['gmem-merged'], title: '基于合并稿' })
  const sourceProjection = deepFreeze({ id: 'proj-source', revision: 1, evidenceRefs: ['gmem-source-1'], title: '引用被吸收来源' })
  assert.equal(checkDerivedValidity({ derived: mergedProjection, entries: absorbEntries }).valid, true)
  const sourceCheck = checkDerivedValidity({ derived: sourceProjection, entries: absorbEntries })
  assert.equal(sourceCheck.valid, false)
  assert.equal(sourceCheck.reason, 'evidence-archived')
  assert.equal(selectInjectableVersion(sourceProjection, { entries: absorbEntries }).injectable, false)

  const stats = derivedStaleStats([
    applyDerivedInvalidation(mergedProjection, { entries: absorbEntries, now: NOW }),
    applyDerivedInvalidation(sourceProjection, { entries: absorbEntries, now: NOW }),
  ])
  assert.deepEqual(stats, { total: 2, stale: 1, fallback: 0, disabled: 1 })
  // 归档来源上的 absorb 指针保持原样。
  assert.equal(absorbEntries['gmem-source-1'].status, 'archived')
  assert.equal(absorbEntries['gmem-merged'].absorbedFrom.length, 2)
})

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key)
}
