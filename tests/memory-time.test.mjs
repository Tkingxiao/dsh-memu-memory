import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-time-'))
process.env.DSH_MEMU_HOME = home

const state = await import('../lib/state.js')
const memory = await import('../lib/memory.js')
const inject = await import('../lib/inject.js')
const { registerTools } = await import('../lib/tools.js')

test.after(() => {
  state.flushState()
  fs.rmSync(home, { recursive: true, force: true })
})

test('memory time keeps minutes in Shanghai time across date boundaries without a timezone suffix', () => {
  const now = Date.parse('2026-12-07T06:36:00Z')
  assert.equal(memory.formatMemoryTime({ updatedAt: '2026-11-08T06:35:59.987Z' }, now),
    'updated=2026-11-08 14:35 · 29 天前')
  for (const iso of ['2026-11-08T16:05:42Z', '2026-11-08T11:05:42-05:00', '2026-11-09T00:05:42+08:00']) {
    assert.match(memory.formatMemoryTime({ updatedAt: iso }, now), /^updated=2026-11-09 00:05 · /)
  }
  assert.match(memory.formatMemoryTime({ updatedAt: '2026-11-08T15:59:59Z' }, now),
    /^updated=2026-11-08 23:59 · /)
})

test('legacy memory times fall back safely without fabricating missing minutes', () => {
  const createdAt = '2026-11-08T06:35:00Z'
  const now = Date.parse('2026-12-07T06:36:00Z')
  for (const updatedAt of [undefined, null, '', 'not a date']) {
    assert.equal(memory.formatMemoryTime({ createdAt, updatedAt }, now),
      'updated=2026-11-08 14:35 · 29 天前')
  }
  assert.equal(memory.formatMemoryTime({ updatedAt: '2026-11-08' }, now), 'updated=2026-11-08 · 29 天前')
  for (const entry of [null, {}, { updatedAt: 'not a date' }]) assert.equal(memory.formatMemoryTime(entry, now), '')
})

function fixture(sessionId) {
  const cwd = path.join(home, sessionId)
  const binding = state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  const entry = {
    title: 'Minute relay protocol', content: 'Minute relay protocol keeps the deployment receipt.',
    status: 'active', layer: 'must_remember', source: 'user_said', domain: 'coding', confidence: 0.9,
    salientDate: '2026-11-08', absolute_date: '2026-11-08',
    createdAt: '2026-11-07T02:00:00Z', updatedAt: '2026-11-08T06:35:59Z',
  }
  state.savePrivateIndex(binding.libraryId, { version: 1, entries: { 'mem-minute': entry } })
  state.saveGlobalIndex({ version: 1, entries: {
    'gmem-minute': { ...entry, title: 'Minute relay protocol globally', layer: 'long_term' },
  } })
  return { binding, exec: { agent: { session: { header: { id: sessionId, cwd, agentPreset: 'coding' } } } } }
}

const minuteTag = 'updated=2026-11-08 14:35'

test('private and global anchor and automatic recall cards carry the same minute time', async () => {
  const { binding, exec } = fixture('minute-inject')
  const settings = { ...state.getSettings(), anchorTokens: 2400, turnTokens: 1800,
    autoInject: 'per-turn', relevanceThreshold: 0, freshnessHint: false }
  const anchor = inject.buildAnchor(binding, settings, 'minute-inject')
  const recall = await inject.buildRecall(binding, 'minute relay protocol', 1, settings, exec, 'minute-inject')
  for (const result of [anchor, recall]) {
    for (const id of ['mem-minute', 'gmem-minute']) {
      assert.ok(result.ids.includes(id), `missing ${id}: ${result.text}`)
      const line = result.text.split('\n').find(row => row.includes(`[${id}]`))
      assert.ok(line.includes(minuteTag), line)
      assert.doesNotMatch(line, /14:35(?::|\+|Z)/)
    }
    assert.match(result.text, /date=2026-11-08 · updated=2026-11-08 14:35/)
  }
})

test('private and global tool search, exact pages, snippets and lists retain minute time', async () => {
  const { exec } = fixture('minute-tools')
  const tools = []
  const dispose = registerTools({ tools: { register(tool) { tools.push(tool); return () => {} } }, logger: { warn() {} } })
  try {
    for (const scope of ['private', 'global']) {
      const id = scope === 'private' ? 'mem-minute' : 'gmem-minute'
      const recall = tools.find(tool => tool.name === `memu_${scope}_recall`)
      for (const args of [{ query: 'minute relay protocol' }, { query: id }, { query: id, view: 'snippet' }]) {
        const reply = await recall.execute(args, exec)
        assert.ok(reply.includes(`[${id}]`), reply)
        assert.ok(reply.includes(minuteTag), reply)
      }
      const reply = await tools.find(tool => tool.name === `memu_${scope}_list`).execute({}, exec)
      assert.ok(reply.includes(`[${id}]`), reply)
      assert.ok(reply.includes(minuteTag), reply)
    }
  } finally { dispose() }
})
