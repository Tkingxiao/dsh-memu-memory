import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'

// 必须在导入 state/evidence 之前把数据目录指向临时 home。
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-evidence-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home

const evidence = await import('../lib/evidence.js')
const { evidenceDir } = await import('../lib/paths.js')
const { contextVisible } = await import('../lib/context.js')

test.after(() => {
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

const ISO = '2026-12-10T08:00:00.000Z'
const DAY = 86_400_000

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex')
}

function makeInput(libraryId, eventId, overrides = {}) {
  return {
    libraryId,
    sessionId: 'session-1',
    eventId,
    at: ISO,
    role: 'user',
    speakerId: null,
    context: {},
    text: `evidence text for ${eventId}`,
    attachments: [],
    turn: null,
    source: 'test',
    taint: [],
    ...overrides,
  }
}

function append(libraryId, eventId, overrides = {}, options = {}) {
  return evidence.appendEvidence(makeInput(libraryId, eventId, overrides), { now: overrides.at ?? ISO, ...options })
}

function readJsonLines(file) {
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
}

function isCode(code) {
  return (error) => {
    assert.ok(error instanceof Error, 'expected an Error')
    assert.equal(error.code, code)
    return true
  }
}

// 直接向段文件注入一条手工构造的记录（用于制造 hidden 行等模块正常追加不会产生的场景），
// 然后重建 manifest 让元数据重新对齐。
function rawRecord({
  libraryId, eventId, sessionId = 'session-1', at, role = 'user', speakerId = null,
  context = {}, text, attachments = [], turn = null, source = 'raw', taint = [], hidden = false,
}) {
  return {
    ev: evidence.deriveEvidenceId({ libraryId, sessionId, eventId }),
    libraryId,
    sessionId,
    eventId,
    at,
    role,
    speakerId,
    context,
    text,
    attachments,
    turn,
    source,
    taint,
    hidden,
    rev: 1,
    format: 1,
  }
}

function injectRawRecord(record, now = '2026-12-17T00:00:00.000Z') {
  const dir = evidenceDir(record.libraryId)
  fs.mkdirSync(dir, { recursive: true })
  fs.appendFileSync(path.join(dir, `${record.at.slice(0, 7)}.jsonl`), `${JSON.stringify(record)}\n`, 'utf8')
  evidence.rebuildEvidenceManifest(record.libraryId, { now })
}

test('appendEvidence 写入布局/字段/确定性 ev，重复追加幂等且不写第二行', () => {
  const lib = 'lib-basic'
  const derived = evidence.deriveEvidenceId({ libraryId: lib, sessionId: 's-1', eventId: 'evt-1' })
  assert.match(derived, /^e-[0-9a-f]{16}$/)
  assert.equal(derived, `e-${sha256(`${lib}\0s-1\0evt-1`).slice(0, 16)}`)
  assert.equal(evidence.EVIDENCE_FORMAT_VERSION, 1)

  const input = makeInput(lib, 'evt-1', {
    sessionId: 's-1',
    speakerId: 'alice',
    context: {
      channelId: 'ch-1',
      characterId: 'char-1',
      worldId: 'world-1',
      branchId: 'branch-1',
      knownBy: ['char-1', 'char-2'],
    },
    text: '第一行\r\n第二行\u0000结束',
    attachments: [{ kind: 'image', sha256: 'a'.repeat(64), caption: '图' }],
    turn: 2,
    source: 'host.message',
    taint: ['quoted', 'quoted', 42],
  })
  const result = evidence.appendEvidence(input, { now: ISO })
  assert.equal(result.ok, true)
  assert.equal(result.duplicate, false)
  const record = result.record
  assert.deepEqual(Object.keys(record), [
    'ev', 'libraryId', 'sessionId', 'eventId', 'at', 'role', 'speakerId', 'context',
    'text', 'attachments', 'turn', 'source', 'taint', 'hidden', 'rev', 'format',
  ])
  assert.equal(record.ev, derived)
  assert.equal(record.libraryId, lib)
  assert.equal(record.sessionId, 's-1')
  assert.equal(record.eventId, 'evt-1')
  assert.equal(record.at, ISO)
  assert.equal(record.role, 'user')
  assert.equal(record.speakerId, 'alice')
  assert.deepEqual(record.context, {
    channelId: 'ch-1', characterId: 'char-1', worldId: 'world-1', branchId: 'branch-1', knownBy: ['char-1', 'char-2'],
  })
  // 保留原始换行，仅去 NUL。
  assert.equal(record.text, '第一行\r\n第二行结束')
  assert.deepEqual(record.attachments, [{ kind: 'image', sha256: 'a'.repeat(64), caption: '图' }])
  assert.equal(record.turn, 2)
  assert.equal(record.source, 'host.message')
  assert.deepEqual(record.taint, ['quoted'])
  assert.equal(record.hidden, false)
  assert.equal(record.rev, 1)
  assert.equal(record.format, 1)
  assert.equal(Object.hasOwn(record, 'truncated'), false)

  // 文件布局：<home>/evidence/<lib>/<YYYY-MM>.jsonl，一行一 JSON，以 \n 结尾。
  const dir = evidenceDir(lib)
  assert.equal(path.resolve(dir), path.join(path.resolve(home), 'evidence', lib))
  const file = path.join(dir, '2026-12.jsonl')
  assert.ok(file.startsWith(path.join(home, 'evidence') + path.sep))
  const raw = fs.readFileSync(file, 'utf8')
  assert.ok(raw.endsWith('\n'))
  const lines = raw.split('\n').filter(Boolean)
  assert.equal(lines.length, 1)
  assert.deepEqual(JSON.parse(lines[0]), record)

  // manifest：原子写入，字段齐全，hash/bytes/count/start/end 准确。
  const manifest = evidence.getEvidenceManifest(lib)
  assert.ok(manifest)
  assert.equal(manifest.formatVersion, 1)
  assert.equal(manifest.libraryId, lib)
  assert.equal(manifest.updatedAt, ISO)
  assert.equal(manifest.segments.length, 1)
  const segment = manifest.segments[0]
  assert.deepEqual(Object.keys(segment).sort(), ['bytes', 'count', 'end', 'file', 'sha256', 'start'])
  assert.equal(segment.file, '2026-12.jsonl')
  assert.equal(segment.start, ISO)
  assert.equal(segment.end, ISO)
  assert.equal(segment.count, 1)
  assert.equal(segment.bytes, fs.statSync(file).size)
  assert.equal(segment.bytes, Buffer.byteLength(raw, 'utf8'))
  assert.equal(segment.sha256, sha256(fs.readFileSync(file)))

  assert.deepEqual(evidence.getEvidence(lib, derived), record)
  assert.deepEqual(evidence.getEvidence(lib, derived, { includeHidden: false }), record)
  assert.equal(evidence.getEvidence(lib, 'e-0000000000000000'), null)
  assert.deepEqual(evidence.evidenceStats(lib), { segments: 1, records: 1, bytes: segment.bytes })

  // 重复追加：即使正文/角色不同也返回原有记录，不写第二行，manifest 不变。
  const duplicate = evidence.appendEvidence({ ...input, text: '不同的正文', role: 'assistant' }, { now: '2026-12-11T00:00:00.000Z' })
  assert.equal(duplicate.ok, true)
  assert.equal(duplicate.duplicate, true)
  assert.deepEqual(duplicate.record, record)
  assert.equal(fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length, 1)
  const after = evidence.getEvidenceManifest(lib)
  assert.equal(after.updatedAt, ISO)
  assert.equal(after.segments[0].count, 1)
  assert.equal(after.segments[0].bytes, segment.bytes)
  assert.equal(after.segments[0].sha256, segment.sha256)
})

test('appendEvidence 拒绝非法输入并在校验前不创建目录；缺省字段有稳定默认值', () => {
  const lib = 'lib-invalid'
  const base = makeInput(lib, 'e1')
  const bads = [
    null,
    [],
    { ...base, libraryId: '../escape' },
    { ...base, libraryId: 'bad id' },
    { ...base, libraryId: '' },
    { ...base, libraryId: undefined },
    { ...base, eventId: '' },
    { ...base, eventId: '   ' },
    { ...base, eventId: 42 },
    { ...base, sessionId: '' },
    { ...base, sessionId: null },
    { ...base, text: '' },
    { ...base, text: '\u0000\u0000' },
    { ...base, text: null },
    { ...base, role: 'system' },
    { ...base, role: undefined },
    { ...base, at: 'not-a-date' },
    { ...base, at: {} },
    { ...base, context: { knownBy: 'not-array' } },
    { ...base, context: { characterId: 'c'.repeat(129) } },
    { ...base, attachments: 'not-array' },
  ]
  for (const bad of bads) {
    assert.throws(() => evidence.appendEvidence(bad, { now: ISO }), isCode('EVIDENCE_INVALID_INPUT'))
  }
  assert.throws(
    () => evidence.deriveEvidenceId({ libraryId: '../x', sessionId: 's', eventId: 'e' }),
    isCode('EVIDENCE_INVALID_INPUT'),
  )
  assert.throws(
    () => evidence.deriveEvidenceId({ libraryId: lib, sessionId: '', eventId: 'e' }),
    isCode('EVIDENCE_INVALID_INPUT'),
  )
  assert.equal(fs.existsSync(evidenceDir(lib)), false)

  const result = evidence.appendEvidence({
    libraryId: lib, sessionId: 's', eventId: 'defaults', role: 'tool', text: 'hello',
  }, { now: ISO })
  assert.equal(result.ok, true)
  assert.equal(result.duplicate, false)
  assert.equal(result.record.at, ISO)
  assert.equal(result.record.ev, evidence.deriveEvidenceId({ libraryId: lib, sessionId: 's', eventId: 'defaults' }))
  assert.equal(result.record.speakerId, null)
  assert.equal(result.record.source, 'unknown')
  assert.equal(result.record.turn, null)
  assert.deepEqual(result.record.attachments, [])
  assert.deepEqual(result.record.context, {})
  assert.deepEqual(result.record.taint, [])
  assert.equal(result.record.hidden, false)
  assert.equal(Object.hasOwn(result.record, 'truncated'), false)
  assert.equal(evidence.getEvidence(lib, result.record.ev).text, 'hello')
})

test('maxTextChars 截断并标记 truncated；settings 覆盖与默认设置生效', () => {
  const lib = 'lib-truncate'
  const first = append(lib, 'long', { text: '甲'.repeat(80) }, { now: '2026-12-02T00:00:00.000Z', maxTextChars: 64, settings: {} })
  assert.equal(first.record.text, '甲'.repeat(64))
  assert.equal(first.record.text.length, 64)
  assert.equal(first.record.truncated, true)

  const exact = append(lib, 'exact', { text: '乙'.repeat(64) }, { now: '2026-12-02T00:00:01.000Z', maxTextChars: 64 })
  assert.equal(exact.record.text, '乙'.repeat(64))
  assert.equal(Object.hasOwn(exact.record, 'truncated'), false)

  // options 未给 maxTextChars 时读 options.settings。
  const fromSettings = append(lib, 'settings-trunc', { text: '丙'.repeat(100) }, {
    now: '2026-12-02T00:00:02.000Z',
    settings: { evidenceMaxTextChars: 72, evidenceMaxSegmentMB: 32 },
  })
  assert.equal(fromSettings.record.text.length, 72)
  assert.equal(fromSettings.record.truncated, true)

  // 都不给时读 getSettings() 的默认值 12000。
  const big = append('lib-defaults', 'big', { text: 'z'.repeat(12500) }, { now: ISO })
  assert.equal(big.record.text.length, 12000)
  assert.equal(big.record.truncated, true)
  assert.equal(evidence.getEvidenceManifest('lib-defaults').segments[0].file, '2026-12.jsonl')
})

test('maxSegmentMB 轮转生成 -2/-3 段且不重写旧段，manifest 计数与哈希准确', () => {
  const lib = 'lib-rotate'
  const maxSegmentMB = 0.001 // 1048.576 字节
  const maxBytes = maxSegmentMB * 1024 * 1024
  const text = 'rotation payload '.repeat(8)
  const ats = []
  const results = []
  for (let i = 0; i < 6; i += 1) {
    const at = `2026-12-03T00:00:0${i}.000Z`
    ats.push(at)
    results.push(append(lib, `rot-${i}`, { text, at }, { now: at, maxSegmentMB }))
    if (i === 0) {
      // 第一次写入后立即记录首段原始字节，后面要证明它从未被重写。
      fs.readFileSync(path.join(evidenceDir(lib), '2026-12.jsonl'))
    }
  }
  assert.ok(results.every(r => r.ok && r.duplicate === false))
  const firstPath = path.join(evidenceDir(lib), '2026-12.jsonl')
  const firstRaw = fs.readFileSync(firstPath)

  const manifest = evidence.getEvidenceManifest(lib)
  assert.equal(manifest.segments.length, 3)
  assert.deepEqual(manifest.segments.map(s => s.file), ['2026-12.jsonl', '2026-12-2.jsonl', '2026-12-3.jsonl'])
  assert.deepEqual(fs.readFileSync(firstPath), firstRaw, '旧段不得被后续追加重写')

  let totalRecords = 0
  let totalBytes = 0
  for (let i = 0; i < manifest.segments.length; i += 1) {
    const segment = manifest.segments[i]
    const abs = path.join(evidenceDir(lib), segment.file)
    const raw = fs.readFileSync(abs)
    const lines = raw.toString('utf8').split('\n').filter(Boolean)
    assert.equal(segment.count, lines.length)
    assert.equal(segment.count, 2)
    assert.ok(segment.bytes <= Math.floor(maxBytes), '多条记录的段不得超过上限')
    assert.equal(segment.bytes, raw.length)
    assert.equal(segment.bytes, fs.statSync(abs).size)
    assert.equal(segment.sha256, sha256(raw))
    const records = lines.map(line => JSON.parse(line))
    assert.equal(segment.start, records[0].at)
    assert.equal(segment.end, records[records.length - 1].at)
    assert.deepEqual(records.map(r => r.eventId), [`rot-${i * 2}`, `rot-${i * 2 + 1}`])
    assert.equal(raw.toString('utf8').endsWith('\n'), true)
    totalRecords += segment.count
    totalBytes += segment.bytes
  }
  assert.equal(totalRecords, 6)
  assert.deepEqual(evidence.evidenceStats(lib), { segments: 3, records: 6, bytes: totalBytes })

  // 早于最新段的记录仍可读取；旧段里没有新事件。
  assert.ok(evidence.getEvidence(lib, results[0].record.ev))
  assert.ok(evidence.getEvidence(lib, results[5].record.ev))
  assert.equal(readJsonLines(firstPath).some(r => r.eventId === 'rot-5'), false)

  // 单行本身超过上限也应成功落到独立新段（不丢记录）。
  const huge = 'rot-huge-' + 'x'.repeat(1500)
  const hugeResult = append(lib, 'rot-6', { text: huge, at: '2026-12-03T00:00:06.000Z' }, { now: '2026-12-03T00:00:06.000Z', maxSegmentMB })
  assert.equal(hugeResult.ok, true)
  const afterHuge = evidence.getEvidenceManifest(lib)
  assert.equal(afterHuge.segments.length, 4)
  assert.equal(afterHuge.segments[3].file, '2026-12-4.jsonl')
  assert.equal(afterHuge.segments[3].count, 1)
  assert.equal(afterHuge.segments[3].sha256, sha256(fs.readFileSync(path.join(evidenceDir(lib), '2026-12-4.jsonl'))))
})

test('listEvidence：日期/会话过滤、hidden 排除、上下文可见性矩阵与参数校验', () => {
  const lib = 'lib-filter'
  const a1 = append(lib, 'a1', {
    sessionId: 's-a', role: 'user', speakerId: 'speaker-a', at: '2026-10-05T10:00:00.000Z',
    context: { characterId: 'char-a', knownBy: ['char-a'] }, text: 'alpha launch plan for project aurora',
  })
  const a2 = append(lib, 'a2', {
    sessionId: 's-a', role: 'assistant', speakerId: 'char-a', at: '2026-11-15T10:00:00.000Z',
    context: { characterId: 'char-a', knownBy: ['char-a', 'char-b'] }, text: 'beta 记忆测试 关于 星港 计划',
  })
  const b1 = append(lib, 'b1', {
    sessionId: 's-b', role: 'tool', at: '2026-12-01T00:00:00.000Z',
    context: { worldId: 'world-1', branchId: 'main' }, text: 'gamma deployment finished',
  })
  const hidden = rawRecord({
    libraryId: lib, eventId: 'h1', sessionId: 's-a', at: '2026-11-20T00:00:00.000Z',
    context: { characterId: 'char-a', knownBy: ['char-a'] }, text: 'secret hidden alpha note', hidden: true,
  })
  injectRawRecord(hidden)

  const ids = result => result.items.map(item => item.eventId)
  const all = evidence.listEvidence(lib)
  assert.equal(all.total, 3)
  assert.deepEqual(ids(all), ['a1', 'a2', 'b1'])
  assert.equal(all.nextCursor, null)
  assert.deepEqual(all.errors, [])
  assert.equal(all.items[0].ev, a1.record.ev)
  assert.equal(all.items[1].text, a2.record.text)
  assert.equal(all.items[2].ev, b1.record.ev)

  const withHidden = evidence.listEvidence(lib, { includeHidden: true })
  assert.equal(withHidden.total, 4)
  assert.deepEqual(ids(withHidden), ['a1', 'a2', 'h1', 'b1'])

  // getEvidence 默认包含 hidden；显式 false 时隐藏行不可见。
  assert.equal(evidence.getEvidence(lib, hidden.ev).eventId, 'h1')
  assert.equal(evidence.getEvidence(lib, hidden.ev, { includeHidden: false }), null)

  // 日期过滤：含边界。
  assert.deepEqual(ids(evidence.listEvidence(lib, {
    from: '2026-11-01T00:00:00.000Z', to: '2026-12-01T00:00:00.000Z',
  })), ['a2', 'b1'])
  assert.deepEqual(ids(evidence.listEvidence(lib, {
    from: '2026-11-15T10:00:00.000Z', to: '2026-11-15T10:00:00.000Z',
  })), ['a2'])
  assert.deepEqual(ids(evidence.listEvidence(lib, { to: '2026-11-15T10:00:00.000Z' })), ['a1', 'a2'])
  assert.deepEqual(ids(evidence.listEvidence(lib, { from: '2026-11-20T00:00:00.000Z' })), ['b1'])
  assert.deepEqual(ids(evidence.listEvidence(lib, { from: '2026-11-20T00:00:00.000Z', includeHidden: true })), ['h1', 'b1'])

  // 会话过滤与组合过滤。
  assert.deepEqual(ids(evidence.listEvidence(lib, { sessionId: 's-a' })), ['a1', 'a2'])
  assert.equal(evidence.listEvidence(lib, { sessionId: 's-a', includeHidden: true }).total, 3)
  assert.deepEqual(ids(evidence.listEvidence(lib, { sessionId: 's-b' })), ['b1'])
  assert.deepEqual(ids(evidence.listEvidence(lib, { sessionId: 's-a', from: '2026-10-06T00:00:00.000Z' })), ['a2'])
  assert.deepEqual(ids(evidence.listEvidence(lib, { sessionId: 's-none' })), [])

  // 直接对照 contextVisible 的可见性语义。
  assert.equal(contextVisible({ characterId: 'char-a', knownBy: ['char-a'] }, { characterId: 'char-a' }), true)
  assert.equal(contextVisible({ characterId: 'char-a', knownBy: ['char-a'] }, { characterId: 'char-b' }), false)
  assert.equal(contextVisible({ characterId: 'char-a', knownBy: ['char-a'] }, {}), false)
  assert.equal(contextVisible({ knownBy: ['char-a', 'char-b'] }, { characterId: 'char-b' }), true)
  assert.equal(contextVisible({ knownBy: ['char-a', 'char-b'] }, { characterId: 'char-c' }), false)
  assert.equal(contextVisible({ knownBy: ['char-a'] }, {}), false)
  assert.equal(contextVisible({ worldId: 'world-1', branchId: 'main' }, { worldId: 'world-1', branchId: 'main' }), true)
  assert.equal(contextVisible({ worldId: 'world-1', branchId: 'main' }, { worldId: 'world-1', branchId: 'dev' }), false)
  assert.equal(contextVisible({ worldId: 'world-1', branchId: 'main' }, { worldId: 'world-2', branchId: 'main' }), false)
  assert.equal(contextVisible({ worldId: 'world-1', branchId: 'main' }, { characterId: 'char-b' }), false)

  // 列表层的上下文可见性矩阵。
  const matrix = [
    [{ characterId: 'char-a' }, ['a1', 'a2']],
    // a2 的 context.characterId='char-a' 是硬边界，knownBy 里有 char-b 也不能越过边界。
    [{ characterId: 'char-b' }, []],
    [{ characterId: 'char-c' }, []],
    // r1/r2 没有 worldId/branchId 限制，因此在更宽的 scope 下仍可见；r3 只在 world/branch 匹配时可见。
    [{ characterId: 'char-a', worldId: 'world-1', branchId: 'main' }, ['a1', 'a2', 'b1']],
    [{ worldId: 'world-1', branchId: 'main' }, ['b1']],
    [{ worldId: 'world-2', branchId: 'main' }, []],
    [{ worldId: 'world-1', branchId: 'dev' }, []],
    [{}, []],
  ]
  for (const [scopeContext, expected] of matrix) {
    assert.deepEqual(ids(evidence.listEvidence(lib, { scopeContext })), expected, JSON.stringify(scopeContext))
  }
  assert.deepEqual(ids(evidence.listEvidence(lib, { scopeContext: { characterId: 'char-a' }, includeHidden: true })), ['a1', 'a2', 'h1'])

  assert.throws(() => evidence.listEvidence(lib, { from: 'not-a-date' }), isCode('EVIDENCE_INVALID_INPUT'))
  assert.throws(() => evidence.listEvidence(lib, { to: {} }), isCode('EVIDENCE_INVALID_INPUT'))
})

test('searchEvidence：CJK 二元组与英文 token 打分、片段截断、可见性/日期/库隔离', () => {
  const lib = 'lib-search'
  const longText = `aurora project launch plan ${'filler '.repeat(80)}needle token inside long evidence ${'tail '.repeat(60)}`
  const q1 = append(lib, 'q1', {
    sessionId: 's-1', role: 'user', speakerId: 'spk-1', at: '2026-12-02T00:00:00.000Z',
    context: { characterId: 'char-a', knownBy: ['char-a'] }, text: longText,
  })
  const q2 = append(lib, 'q2', {
    sessionId: 's-2', role: 'assistant', at: '2026-12-03T00:00:00.000Z',
    context: { knownBy: ['char-b'] }, text: 'aurora beta notes',
  })
  const q3 = append(lib, 'q3', {
    sessionId: 's-3', role: 'tool', at: '2026-12-04T00:00:00.000Z',
    context: { characterId: 'char-a' }, text: '星港记忆测试与记忆检索',
  })
  const hidden = rawRecord({
    libraryId: lib, eventId: 'h1', at: '2026-12-05T00:00:00.000Z',
    context: { characterId: 'char-a' }, text: 'needle hidden secret aurora', hidden: true,
  })
  injectRawRecord(hidden)
  const otherLib = 'lib-search-other'
  const other = append(otherLib, 'other-1', {
    at: '2026-12-03T00:00:00.000Z', context: { characterId: 'char-a' }, text: 'aurora needle token other library',
  })

  // 同分时按 at 倒序；hidden 行与其他库都不出现。
  const aurora = evidence.searchEvidence({ libraryId: lib, query: 'aurora' })
  assert.deepEqual(aurora.errors, [])
  assert.deepEqual(aurora.items.map(item => item.ev), [q2.record.ev, q1.record.ev])
  assert.ok(aurora.items.every(item => item.score === 1))
  assert.equal(aurora.items.some(item => item.ev === hidden.ev || item.ev === other.record.ev), false)

  // 多 token 重叠越多分越高；返回字段固定；短文本原样作为 snippet。
  const both = evidence.searchEvidence({ libraryId: lib, query: 'AURORA Needle' })
  assert.deepEqual(both.items.map(item => item.ev), [q1.record.ev, q2.record.ev])
  assert.equal(both.items[0].score, 2)
  assert.equal(both.items[1].score, 1)
  assert.deepEqual(Object.keys(both.items[0]), ['ev', 'at', 'sessionId', 'speakerId', 'role', 'text', 'score'])
  assert.equal(both.items[0].sessionId, 's-1')
  assert.equal(both.items[0].speakerId, 'spk-1')
  assert.equal(both.items[0].role, 'user')
  assert.equal(both.items[0].at, '2026-12-02T00:00:00.000Z')
  assert.equal(both.items[1].text, 'aurora beta notes')
  assert.equal(both.items[1].speakerId, null)
  assert.ok(both.items[0].text.length <= 400)

  // 长文本命中点附近截取约 400 字，两侧带省略号且包含命中词。
  const needle = evidence.searchEvidence({ libraryId: lib, query: 'needle' })
  assert.equal(needle.items.length, 1)
  assert.equal(needle.items[0].ev, q1.record.ev)
  assert.ok(needle.items[0].text.length <= 400)
  assert.ok(needle.items[0].text.startsWith('…'))
  assert.ok(needle.items[0].text.endsWith('…'))
  assert.ok(needle.items[0].text.includes('needle'))
  assert.equal(needle.items[0].text.includes('hidden'), false)

  // hidden 行独有的 secret 查不到。
  assert.deepEqual(evidence.searchEvidence({ libraryId: lib, query: 'secret' }).items, [])

  // CJK 二元组：记忆/忆测/测试 三个都命中 → score 3；短语“星”单字也能命中。
  const cjk = evidence.searchEvidence({ libraryId: lib, query: '记忆测试' })
  assert.equal(cjk.items.length, 1)
  assert.equal(cjk.items[0].ev, q3.record.ev)
  assert.equal(cjk.items[0].score, 3)
  assert.equal(cjk.items[0].text, '星港记忆测试与记忆检索')
  const bigram = evidence.searchEvidence({ libraryId: lib, query: '星港' })
  assert.deepEqual(bigram.items.map(item => [item.ev, item.score]), [[q3.record.ev, 1]])

  // 上下文可见性：char-a 能看到 q1；char-b 只能看到 knownBy 含自己的 q2。
  assert.deepEqual(evidence.searchEvidence({
    libraryId: lib, query: 'aurora', scopeContext: { characterId: 'char-a' },
  }).items.map(item => item.ev), [q1.record.ev])
  assert.deepEqual(evidence.searchEvidence({
    libraryId: lib, query: 'aurora', scopeContext: { characterId: 'char-b' },
  }).items.map(item => item.ev), [q2.record.ev])
  assert.deepEqual(evidence.searchEvidence({
    libraryId: lib, query: '记忆测试', scopeContext: { characterId: 'char-a' },
  }).items.map(item => item.ev), [q3.record.ev])
  assert.deepEqual(evidence.searchEvidence({
    libraryId: lib, query: '记忆测试', scopeContext: { characterId: 'char-b' },
  }).items, [])

  // 日期过滤（含边界）与 limit。
  assert.deepEqual(evidence.searchEvidence({
    libraryId: lib, query: 'aurora', from: '2026-12-03T00:00:00.000Z', to: '2026-12-03T00:00:00.000Z',
  }).items.map(item => item.ev), [q2.record.ev])
  assert.deepEqual(evidence.searchEvidence({
    libraryId: lib, query: '记忆', from: '2026-12-04T00:00:00.000Z',
  }).items.map(item => item.ev), [q3.record.ev])
  assert.deepEqual(evidence.searchEvidence({ libraryId: lib, query: 'aurora', limit: 1 }).items.map(item => item.ev), [q2.record.ev])

  // 库隔离：另一个库查到的只是它自己的记录。
  const otherHits = evidence.searchEvidence({ libraryId: otherLib, query: 'needle' })
  assert.deepEqual(otherHits.items.map(item => item.ev), [other.record.ev])
  assert.equal(evidence.searchEvidence({ libraryId: lib, query: 'needle' }).items.some(item => item.ev === other.record.ev), false)

  // 空查询与不存在的库返回空，且不创建目录。
  assert.deepEqual(evidence.searchEvidence({ libraryId: lib, query: '   ' }), { items: [], errors: [] })
  assert.deepEqual(evidence.searchEvidence({ libraryId: lib, query: 'aurora', limit: 10 }).items.length, 2)
  assert.deepEqual(evidence.searchEvidence({ libraryId: 'lib-search-none', query: 'aurora' }), { items: [], errors: [] })
  assert.equal(fs.existsSync(evidenceDir('lib-search-none')), false)
  assert.throws(() => evidence.searchEvidence({ libraryId: lib, query: 'x', from: 'bad' }), isCode('EVIDENCE_INVALID_INPUT'))
})

test('分页游标稳定；新增追加后旧游标返回 changed=true', () => {
  const lib = 'lib-page'
  for (let i = 0; i < 7; i += 1) {
    const at = `2026-12-${String(10 + i).padStart(2, '0')}T00:00:00.000Z`
    append(lib, `page-${i}`, {
      at, sessionId: i % 2 === 0 ? 's-even' : 's-odd', text: `page body ${i}`,
    }, { now: at })
  }
  const p1 = evidence.listEvidence(lib, { limit: 3 })
  assert.equal(p1.total, 7)
  assert.deepEqual(p1.items.map(item => item.eventId), ['page-0', 'page-1', 'page-2'])
  assert.ok(p1.nextCursor)
  const decoded = JSON.parse(Buffer.from(p1.nextCursor, 'base64url').toString('utf8'))
  assert.deepEqual(Object.keys(decoded).sort(), ['offset', 'revision'])
  assert.equal(decoded.offset, 3)
  assert.match(decoded.revision, /^[0-9a-f]{64}$/)

  const p2 = evidence.listEvidence(lib, { limit: 3, cursor: p1.nextCursor })
  assert.equal(p2.total, 7)
  assert.deepEqual(p2.items.map(item => item.eventId), ['page-3', 'page-4', 'page-5'])
  assert.ok(p2.nextCursor)
  const p3 = evidence.listEvidence(lib, { limit: 3, cursor: p2.nextCursor })
  assert.equal(p3.total, 7)
  assert.deepEqual(p3.items.map(item => item.eventId), ['page-6'])
  assert.equal(p3.nextCursor, null)

  // 无写入时同一游标重复使用得到同样的页（稳定）。
  const p1Again = evidence.listEvidence(lib, { limit: 3 })
  assert.deepEqual(p1Again.items, p1.items)
  assert.equal(p1Again.nextCursor, p1.nextCursor)

  // 过滤后的分页：total 是分页前的过滤总数。
  const even1 = evidence.listEvidence(lib, { sessionId: 's-even', limit: 2 })
  assert.equal(even1.total, 4)
  assert.deepEqual(even1.items.map(item => item.eventId), ['page-0', 'page-2'])
  assert.ok(even1.nextCursor)
  const even2 = evidence.listEvidence(lib, { sessionId: 's-even', limit: 2, cursor: even1.nextCursor })
  assert.equal(even2.total, 4)
  assert.deepEqual(even2.items.map(item => item.eventId), ['page-4', 'page-6'])
  assert.equal(even2.nextCursor, null)

  // 新追加改变段集合 revision → 旧游标返回 changed:true。
  const extra = append(lib, 'page-7', {
    at: '2026-12-20T00:00:00.000Z', sessionId: 's-even', text: 'page body 7',
  }, { now: '2026-12-20T00:00:00.000Z' })
  assert.equal(extra.duplicate, false)
  const stale = evidence.listEvidence(lib, { limit: 3, cursor: p1.nextCursor })
  assert.deepEqual(stale, { items: [], total: 0, nextCursor: null, changed: true, errors: [] })
  const staleEven = evidence.listEvidence(lib, { sessionId: 's-even', limit: 2, cursor: even1.nextCursor })
  assert.equal(staleEven.changed, true)
  assert.deepEqual(staleEven.items, [])

  // 新游标可用，且看到新增后的总数。
  const fresh = evidence.listEvidence(lib, { limit: 3 })
  assert.equal(fresh.total, 8)
  assert.equal(fresh.changed, undefined)
  const full = evidence.listEvidence(lib, { limit: 100 })
  assert.equal(full.items.length, 8)
  assert.equal(full.items[7].eventId, 'page-7')

  // 非法游标。
  assert.throws(() => evidence.listEvidence(lib, { cursor: 'not-a-cursor' }), isCode('EVIDENCE_INVALID_CURSOR'))
  const badOffset = Buffer.from(JSON.stringify({ offset: -1, revision: decoded.revision })).toString('base64url')
  assert.throws(() => evidence.listEvidence(lib, { cursor: badOffset }), isCode('EVIDENCE_INVALID_CURSOR'))
  const badRevision = Buffer.from(JSON.stringify({ offset: 0, revision: 'xyz' })).toString('base64url')
  assert.throws(() => evidence.listEvidence(lib, { cursor: badRevision }), isCode('EVIDENCE_INVALID_CURSOR'))
})

test('rebuildEvidenceManifest 隔离坏 JSON 段与非法记录段，保留有效段；缺失文件不隔离', () => {
  const lib = 'lib-corrupt'
  const nov = append(lib, 'nov-1', { at: '2026-11-05T00:00:00.000Z', text: 'november record' })
  const dec = append(lib, 'dec-1', { at: '2026-12-05T00:00:00.000Z', text: 'december record' })
  const oct = append(lib, 'oct-1', { at: '2026-10-05T00:00:00.000Z', text: 'october record' })

  // 11 月段：追加坏 JSON 行。
  const novPath = path.join(evidenceDir(lib), '2026-11.jsonl')
  fs.appendFileSync(novPath, '{"broken":\n', 'utf8')
  // 10 月段：追加一条 JSON 合法但记录非法（ev 与哈希不符）的行。
  const octPath = path.join(evidenceDir(lib), '2026-10.jsonl')
  const tampered = {
    ev: 'e-0000000000000000', libraryId: lib, sessionId: 'session-1', eventId: 'tampered',
    at: '2026-10-06T00:00:00.000Z', role: 'user', speakerId: null, context: {}, text: 'tampered',
    attachments: [], turn: null, source: 'x', taint: [], hidden: false, rev: 1, format: 1,
  }
  fs.appendFileSync(octPath, `${JSON.stringify(tampered)}\n`, 'utf8')

  const rebuilt = evidence.rebuildEvidenceManifest(lib, { now: '2026-12-17T00:00:00.000Z' })
  assert.equal(rebuilt.manifest.formatVersion, 1)
  assert.equal(rebuilt.manifest.libraryId, lib)
  assert.equal(rebuilt.manifest.updatedAt, '2026-12-17T00:00:00.000Z')
  assert.deepEqual(rebuilt.manifest.segments.map(s => s.file), ['2026-12.jsonl'])
  assert.equal(rebuilt.manifest.segments[0].count, 1)
  assert.equal(rebuilt.manifest.segments[0].start, '2026-12-05T00:00:00.000Z')
  assert.equal(rebuilt.manifest.segments[0].end, '2026-12-05T00:00:00.000Z')
  assert.equal(rebuilt.errors.length, 2)
  assert.deepEqual(new Set(rebuilt.errors.map(e => e.file)), new Set(['2026-10.jsonl', '2026-11.jsonl']))
  assert.ok(rebuilt.errors.every(e => typeof e.reason === 'string' && e.reason.length > 0))
  assert.equal(rebuilt.quarantined.length, 2)

  const names = fs.readdirSync(evidenceDir(lib))
  assert.equal(names.includes('2026-10.jsonl'), false)
  assert.equal(names.includes('2026-11.jsonl'), false)
  const quarantinedOct = names.find(name => name.startsWith('2026-10.jsonl.corrupt-'))
  const quarantinedNov = names.find(name => name.startsWith('2026-11.jsonl.corrupt-'))
  assert.ok(quarantinedOct)
  assert.ok(quarantinedNov)
  assert.ok(fs.readFileSync(path.join(evidenceDir(lib), quarantinedNov), 'utf8').includes('{"broken"'))
  assert.ok(fs.readFileSync(path.join(evidenceDir(lib), quarantinedOct), 'utf8').includes('"tampered"'))

  // 有效段完好；被隔离段里的记录不再可读。
  assert.equal(evidence.getEvidence(lib, dec.record.ev).eventId, 'dec-1')
  assert.equal(evidence.getEvidence(lib, nov.record.ev), null)
  assert.equal(evidence.getEvidence(lib, oct.record.ev), null)
  assert.deepEqual(evidence.listEvidence(lib).items.map(item => item.eventId), ['dec-1'])
  assert.equal(evidence.getEvidenceManifest(lib).segments.length, 1)
  assert.deepEqual(evidence.evidenceStats(lib).records, 1)

  // 重建后磁盘与 manifest 一致，再重建没有新错误。
  const clean = evidence.rebuildEvidenceManifest(lib, { now: '2026-12-17T01:00:00.000Z' })
  assert.deepEqual(clean.errors, [])
  assert.deepEqual(clean.manifest.segments.map(s => s.file), ['2026-12.jsonl'])

  // 只是缺失的段文件：不隔离、不报错，只从 manifest 对账掉。
  fs.rmSync(path.join(evidenceDir(lib), '2026-12.jsonl'))
  const afterMissing = evidence.rebuildEvidenceManifest(lib, { now: '2026-12-18T00:00:00.000Z' })
  assert.deepEqual(afterMissing.manifest.segments, [])
  assert.deepEqual(afterMissing.errors, [])
  assert.equal(fs.readdirSync(evidenceDir(lib)).some(name => name.startsWith('2026-12.jsonl.corrupt-')), false)
  assert.deepEqual(evidence.evidenceStats(lib), { segments: 0, records: 0, bytes: 0 })
})

test('manifest 损坏/形状非法/缺失时读取会从有效段重建；纯读取接口不创建文件', () => {
  const lib = 'lib-manifest'
  const nov = append(lib, 'm-nov', { at: '2026-11-05T00:00:00.000Z', text: 'november valid' })
  const dec = append(lib, 'm-dec', { at: '2026-12-05T00:00:00.000Z', text: 'december valid' })
  const dir = evidenceDir(lib)
  const manifestPath = path.join(dir, 'manifest.json')

  // 坏 JSON：getEvidenceManifest 只读返回 null，不改文件；getEvidence 触发修复。
  fs.writeFileSync(manifestPath, '{"formatVersion":1, broken', 'utf8')
  const before = fs.readFileSync(manifestPath, 'utf8')
  const beforeFiles = fs.readdirSync(dir).sort()
  assert.equal(evidence.getEvidenceManifest(lib), null)
  assert.equal(fs.readFileSync(manifestPath, 'utf8'), before)
  assert.deepEqual(fs.readdirSync(dir).sort(), beforeFiles)

  assert.equal(evidence.getEvidence(lib, dec.record.ev).eventId, 'm-dec')
  const healed = evidence.getEvidenceManifest(lib)
  assert.ok(healed)
  assert.equal(healed.formatVersion, 1)
  assert.equal(healed.libraryId, lib)
  assert.deepEqual(healed.segments.map(s => s.file), ['2026-11.jsonl', '2026-12.jsonl'])
  assert.ok(healed.segments.every(s => s.count === 1 && s.sha256 === sha256(fs.readFileSync(path.join(dir, s.file)))))
  assert.equal(healed.segments[0].start, '2026-11-05T00:00:00.000Z')

  // JSON 合法但形状非法：listEvidence 触发重建并拿到全部有效记录。
  fs.writeFileSync(manifestPath, JSON.stringify({ formatVersion: 99, libraryId: lib, segments: [] }), 'utf8')
  assert.equal(evidence.getEvidenceManifest(lib), null)
  const listed = evidence.listEvidence(lib)
  assert.deepEqual(listed.items.map(item => item.eventId), ['m-nov', 'm-dec'])
  assert.equal(listed.total, 2)
  assert.deepEqual(listed.errors, [])
  assert.equal(evidence.getEvidenceManifest(lib).formatVersion, 1)

  // manifest 缺失：getEvidenceManifest 为 null；listEvidence 重建；nov 记录也可读。
  fs.rmSync(manifestPath)
  assert.equal(evidence.getEvidenceManifest(lib), null)
  const listedAgain = evidence.listEvidence(lib, { sessionId: 'session-1' })
  assert.equal(listedAgain.total, 2)
  assert.equal(fs.existsSync(manifestPath), true)
  assert.equal(evidence.getEvidence(lib, nov.record.ev).eventId, 'm-nov')
  assert.deepEqual(fs.readdirSync(dir).filter(name => name.includes('.tmp-') || name.endsWith('.lock')), [])

  // 不存在的库：所有读接口均不创建目录/manifest。
  const ghost = 'lib-ghost-none'
  assert.equal(evidence.getEvidenceManifest(ghost), null)
  assert.deepEqual(evidence.evidenceStats(ghost), { segments: 0, records: 0, bytes: 0 })
  assert.equal(evidence.getEvidence(ghost, 'e-0000000000000000'), null)
  assert.deepEqual(evidence.listEvidence(ghost), { items: [], total: 0, nextCursor: null, errors: [] })
  assert.deepEqual(evidence.searchEvidence({ libraryId: ghost, query: 'anything' }), { items: [], errors: [] })
  assert.equal(fs.existsSync(evidenceDir(ghost)), false)
  assert.equal(evidence.getEvidenceManifest('../lib-manifest'), null)
})

test('pruneEvidence：retentionDays=0/非有限值 no-op；只删整段过旧数据的段并更新 manifest/stats', () => {
  const lib = 'lib-prune'
  append(lib, 'old-a', { at: '2025-01-10T00:00:00.000Z', text: 'old a' }, { now: '2025-01-10T00:00:00.000Z' })
  append(lib, 'old-b', { at: '2025-01-11T00:00:00.000Z', text: 'old b' }, { now: '2025-01-11T00:00:00.000Z' })
  append(lib, 'recent-nov', { at: '2026-11-20T00:00:00.000Z', text: 'recent november' }, { now: '2026-11-20T00:00:00.000Z' })
  append(lib, 'recent-dec', { at: '2026-12-10T00:00:00.000Z', text: 'recent december' }, { now: '2026-12-10T00:00:00.000Z' })

  let stats = evidence.evidenceStats(lib)
  assert.equal(stats.segments, 3)
  assert.equal(stats.records, 4)
  let manifest = evidence.getEvidenceManifest(lib)
  assert.deepEqual(manifest.segments.map(s => s.file), ['2025-01.jsonl', '2026-11.jsonl', '2026-12.jsonl'])
  assert.equal(stats.bytes, manifest.segments.reduce((sum, s) => sum + s.bytes, 0))
  const oldSegment = manifest.segments.find(s => s.file === '2025-01.jsonl')
  const beforeFiles = fs.readdirSync(evidenceDir(lib)).filter(name => name.endsWith('.jsonl')).sort()

  // no-op：0、NaN、负数、Infinity、null 都不删除任何文件。
  for (const retentionDays of [0, NaN, -5, Infinity, null]) {
    const noop = evidence.pruneEvidence({ libraryId: lib, retentionDays, now: Date.parse('2027-06-01T00:00:00.000Z') })
    assert.deepEqual(noop, { removed: [], bytes: 0, errors: [] })
  }
  assert.deepEqual(fs.readdirSync(evidenceDir(lib)).filter(name => name.endsWith('.jsonl')).sort(), beforeFiles)

  // now=2026-12-17 保留 30 天 → cutoff=2026-11-17：只删 2025-01 整段。
  const nowMs = Date.parse('2026-12-17T00:00:00.000Z')
  const pruned = evidence.pruneEvidence({ libraryId: lib, retentionDays: 30, now: nowMs })
  assert.deepEqual(pruned.removed, ['2025-01.jsonl'])
  assert.equal(pruned.bytes, oldSegment.bytes)
  assert.deepEqual(pruned.errors, [])
  assert.equal(fs.existsSync(path.join(evidenceDir(lib), '2025-01.jsonl')), false)
  assert.ok(fs.existsSync(path.join(evidenceDir(lib), '2026-11.jsonl')))
  assert.ok(fs.existsSync(path.join(evidenceDir(lib), '2026-12.jsonl')))
  stats = evidence.evidenceStats(lib)
  assert.deepEqual(stats, {
    segments: 2,
    records: 2,
    bytes: manifest.segments.filter(s => s.file !== '2025-01.jsonl').reduce((sum, s) => sum + s.bytes, 0),
  })
  manifest = evidence.getEvidenceManifest(lib)
  assert.deepEqual(manifest.segments.map(s => s.file), ['2026-11.jsonl', '2026-12.jsonl'])
  assert.equal(manifest.updatedAt, '2026-12-17T00:00:00.000Z')
  assert.deepEqual(evidence.listEvidence(lib).items.map(item => item.eventId), ['recent-nov', 'recent-dec'])

  // 继续推进 now 让“当前最新段”也整体过期：整段可删（不是按单条记录剪裁）。
  const later = evidence.pruneEvidence({ libraryId: lib, retentionDays: 5, now: Date.parse('2026-12-30T00:00:00.000Z') })
  assert.deepEqual(later.removed, ['2026-11.jsonl', '2026-12.jsonl'])
  assert.deepEqual(later.errors, [])
  assert.deepEqual(evidence.evidenceStats(lib), { segments: 0, records: 0, bytes: 0 })
  assert.deepEqual(evidence.listEvidence(lib), { items: [], total: 0, nextCursor: null, errors: [] })

  // libraryId=null：遍历 evidence 下所有安全命名目录；非法命名目录不碰。
  const otherLib = 'lib-prune-other'
  append(otherLib, 'other-old', { at: '2025-02-01T00:00:00.000Z', text: 'other old' }, { now: '2025-02-01T00:00:00.000Z' })
  append(otherLib, 'other-recent', { at: '2026-12-05T00:00:00.000Z', text: 'other recent' }, { now: '2026-12-05T00:00:00.000Z' })
  const unsafeDir = evidenceDir('not safe')
  fs.mkdirSync(unsafeDir, { recursive: true })
  fs.writeFileSync(path.join(unsafeDir, '2024-01.jsonl'), '{}\n', 'utf8')
  const all = evidence.pruneEvidence({ retentionDays: 30, now: nowMs })
  assert.ok(all.removed.includes('2025-02.jsonl'))
  assert.ok(all.bytes > 0)
  assert.deepEqual(all.errors, [])
  assert.deepEqual(fs.readdirSync(evidenceDir(otherLib)).filter(name => name.endsWith('.jsonl')), ['2026-12.jsonl'])
  assert.deepEqual(evidence.listEvidence(otherLib).items.map(item => item.eventId), ['other-recent'])
  assert.equal(fs.existsSync(unsafeDir), true)
  assert.equal(fs.existsSync(path.join(unsafeDir, '2024-01.jsonl')), true)

  // 不存在的库 no-op；非法 libraryId 抛错。
  assert.deepEqual(evidence.pruneEvidence({ libraryId: 'lib-no-such', retentionDays: 30, now: nowMs }), { removed: [], bytes: 0, errors: [] })
  assert.throws(() => evidence.pruneEvidence({ libraryId: '../escape', retentionDays: 30, now: nowMs }), isCode('EVIDENCE_INVALID_INPUT'))
})

test('Promise.all 并发追加 20 条不丢行，manifest 计数与段行数一致；并发重复只落一行', async () => {
  const lib = 'lib-concurrent'
  const count = 20
  const now = '2026-12-12T00:00:00.000Z'
  const results = await Promise.all(Array.from({ length: count }, (_, index) => (
    evidence.appendEvidence(makeInput(lib, `c-${index}`, { text: `concurrent message ${index}` }), { now })
  )))
  assert.equal(results.length, count)
  assert.ok(results.every(result => result.ok === true && result.duplicate === false))
  const evs = new Set(results.map(result => result.record.ev))
  assert.equal(evs.size, count)

  let manifest = evidence.getEvidenceManifest(lib)
  assert.equal(manifest.segments.length, 1)
  assert.equal(manifest.segments[0].count, count)
  const segmentPath = path.join(evidenceDir(lib), manifest.segments[0].file)
  const lines = fs.readFileSync(segmentPath, 'utf8').split('\n').filter(Boolean)
  assert.equal(lines.length, count)
  assert.equal(new Set(lines.map(line => JSON.parse(line).ev)).size, count)
  assert.equal(manifest.segments[0].bytes, fs.statSync(segmentPath).size)
  assert.deepEqual(evidence.evidenceStats(lib), { segments: 1, records: count, bytes: manifest.segments[0].bytes })
  const listed = evidence.listEvidence(lib, { limit: 100 })
  assert.equal(listed.total, count)
  assert.equal(listed.items.length, count)
  assert.deepEqual(new Set(listed.items.map(item => item.ev)), evs)

  // 同一事件并发 10 次：1 次新写 + 9 次 duplicate，磁盘只有一行。
  const same = await Promise.all(Array.from({ length: 10 }, () => (
    evidence.appendEvidence(makeInput(lib, 'same-event', { text: 'same event body' }), { now })
  )))
  assert.ok(same.every(result => result.ok === true))
  assert.equal(same.filter(result => result.duplicate === false).length, 1)
  assert.equal(same.filter(result => result.duplicate === true).length, 9)
  assert.equal(new Set(same.map(result => result.record.ev)).size, 1)
  assert.ok(same.every(result => result.record.text === 'same event body'))
  manifest = evidence.getEvidenceManifest(lib)
  assert.equal(manifest.segments[0].count, count + 1)
  assert.equal(fs.readFileSync(segmentPath, 'utf8').split('\n').filter(Boolean).length, count + 1)
  assert.equal(evidence.evidenceStats(lib).records, count + 1)
})

test('独立子进程重复追加同一事件仍幂等（不写第二行）', () => {
  const lib = 'lib-crossproc'
  const ev = evidence.deriveEvidenceId({ libraryId: lib, sessionId: 'session-1', eventId: 'shared-event' })
  const parent = append(lib, 'shared-event', { text: 'from parent' })
  assert.equal(parent.duplicate, false)
  assert.equal(parent.record.ev, ev)

  const moduleUrl = new URL('../lib/evidence.js', import.meta.url).href
  const childCode = [
    `import { appendEvidence } from ${JSON.stringify(moduleUrl)};`,
    `const result = appendEvidence({ libraryId: ${JSON.stringify(lib)}, sessionId: 'session-1', eventId: 'shared-event', role: 'user', at: ${JSON.stringify(ISO)}, text: 'from child process' }, { now: ${JSON.stringify(ISO)} });`,
    'process.stdout.write(JSON.stringify({ ok: result.ok, duplicate: result.duplicate, ev: result.record.ev, text: result.record.text }));',
  ].join('\n')
  const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', childCode], {
    env: { ...process.env, DSH_MEMU_HOME: home, DSH_MEMU_MEMORY_HOME: home },
    encoding: 'utf8',
  })
  const child = JSON.parse(stdout.trim().split(/\r?\n/).pop())
  assert.equal(child.ok, true)
  assert.equal(child.duplicate, true)
  assert.equal(child.ev, ev)
  assert.equal(child.text, 'from parent')

  const segmentPath = path.join(evidenceDir(lib), '2026-12.jsonl')
  assert.equal(fs.readFileSync(segmentPath, 'utf8').split('\n').filter(Boolean).length, 1)
  const manifest = evidence.getEvidenceManifest(lib)
  assert.equal(manifest.segments[0].count, 1)
  assert.equal(manifest.segments[0].bytes, fs.statSync(segmentPath).size)
  assert.equal(manifest.segments[0].sha256, sha256(fs.readFileSync(segmentPath)))
  assert.equal(manifest.segments[0].start, ISO)
  assert.equal(manifest.segments[0].end, ISO)

  // 子进程追加一个新的唯一事件后，父进程也能看到（manifest 签名变化后重新扫描）。
  const childCode2 = [
    `import { appendEvidence } from ${JSON.stringify(moduleUrl)};`,
    `const result = appendEvidence({ libraryId: ${JSON.stringify(lib)}, sessionId: 'session-1', eventId: 'child-event', role: 'assistant', at: ${JSON.stringify(ISO)}, text: 'child new row' }, { now: ${JSON.stringify(ISO)} });`,
    'process.stdout.write(JSON.stringify({ ok: result.ok, duplicate: result.duplicate, ev: result.record.ev }));',
  ].join('\n')
  const stdout2 = execFileSync(process.execPath, ['--input-type=module', '-e', childCode2], {
    env: { ...process.env, DSH_MEMU_HOME: home, DSH_MEMU_MEMORY_HOME: home },
    encoding: 'utf8',
  })
  const child2 = JSON.parse(stdout2.trim().split(/\r?\n/).pop())
  assert.equal(child2.duplicate, false)
  const listed = evidence.listEvidence(lib, { limit: 100 })
  assert.equal(listed.total, 2)
  assert.ok(listed.items.some(item => item.ev === child2.ev && item.text === 'child new row'))
  assert.equal(evidence.getEvidenceManifest(lib).segments[0].count, 2)
  // 父进程重复追加 child 的事件也能识别为 duplicate。
  const duplicateFromChild = append(lib, 'child-event', { text: 'ignored' })
  assert.equal(duplicateFromChild.duplicate, true)
  assert.equal(duplicateFromChild.record.ev, child2.ev)
  assert.equal(duplicateFromChild.record.text, 'child new row')
  assert.equal(fs.readFileSync(segmentPath, 'utf8').split('\n').filter(Boolean).length, 2)
})

test('证据文件全部位于 DSH_MEMU_HOME/evidence/<lib> 下，私有权限且无残留锁/临时文件', () => {
  const lib = 'lib-perm'
  const result = append(lib, 'p1', { text: 'permission probe' })
  const dir = evidenceDir(lib)
  assert.equal(path.resolve(dir), path.join(path.resolve(home), 'evidence', lib))
  const evidenceRoot = fs.realpathSync(path.join(home, 'evidence'))
  assert.ok(fs.realpathSync(dir).startsWith(evidenceRoot + path.sep))
  const names = fs.readdirSync(dir).sort()
  assert.deepEqual(names, ['2026-12.jsonl', 'manifest.json'])
  for (const name of names) {
    const abs = path.join(dir, name)
    assert.ok(path.resolve(abs).startsWith(path.resolve(dir) + path.sep))
    const stat = fs.statSync(abs)
    assert.equal(stat.isFile(), true)
    if (process.platform !== 'win32') assert.equal(stat.mode & 0o077, 0, `${name} 应对其他用户不可读`)
  }
  assert.ok(fs.readFileSync(path.join(dir, '2026-12.jsonl'), 'utf8').endsWith('\n'))
  assert.equal(evidence.getEvidence(lib, result.record.ev).eventId, 'p1')
  assert.ok(path.resolve(evidenceDir(lib), 'manifest.json').startsWith(path.resolve(home, 'evidence') + path.sep))
})

test('pruneEvidence refuses a linked evidence root and never touches the external target', () => {
  const evidenceRoot = path.join(home, 'evidence')
  const savedRoot = path.join(home, 'evidence-saved-for-link-test')
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-evidence-outside-'))
  fs.mkdirSync(path.join(outside, 'lib-linked'), { recursive: true })
  const externalSegment = path.join(outside, 'lib-linked', '2025-01.jsonl')
  fs.writeFileSync(externalSegment, '{}\n', 'utf8')
  fs.renameSync(evidenceRoot, savedRoot)
  let linked = false
  try {
    fs.symlinkSync(outside, evidenceRoot, process.platform === 'win32' ? 'junction' : 'dir')
    linked = true
    const result = evidence.pruneEvidence({
      libraryId: 'lib-linked',
      retentionDays: 30,
      now: Date.parse('2027-01-01T00:00:00.000Z'),
    })
    assert.deepEqual(result.removed, [])
    assert.ok(result.errors.length > 0)
    assert.equal(fs.existsSync(externalSegment), true)
  } finally {
    if (linked) { try { fs.unlinkSync(evidenceRoot) } catch {} }
    fs.renameSync(savedRoot, evidenceRoot)
    fs.rmSync(outside, { recursive: true, force: true })
  }
})
