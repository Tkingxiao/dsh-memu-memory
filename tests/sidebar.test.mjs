import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-sidebar-'))
process.env.DSH_MEMU_HOME = home

const state = await import('../lib/state.js')
const { dispatch } = await import('../lib/rpc.js')

test.after(() => {
  try { state.flushState() } catch {}
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

test('the sidebar first screen never lists conversations', async () => {
  const cwd = path.join(home, 'proj')
  const binding = state.ensureSession('sidebar-1', { cwd, agentPreset: 'coding' })
  state.updatePrivateIndex(binding.libraryId, (index) => {
    for (let i = 0; i < 40; i++) {
      index.entries[`mem-${i}`] = {
        id: `mem-${i}`, title: `记忆 ${i}`, content: 'x'.repeat(400),
        layer: 'long_term', status: 'active', updatedAt: '2026-10-02T00:00:00.000Z',
      }
    }
  })

  // Listing sessions reads every session and its title snapshots — the thing that
  // made opening the sidebar take seconds. It must not be called here at all.
  let called = false
  const ctx = {
    get: (name) => (name === 'sessionQuery'
      ? { listSessions: async () => { called = true; throw new Error('must not be called') } }
      : undefined),
  }

  const started = Date.now()
  const view = await dispatch(ctx, 'getSidebarState', { sessionId: 'sidebar-1' })
  const elapsed = Date.now() - started

  assert.equal(called, false, 'getSidebarState must not list conversations')
  assert.ok(elapsed < 500, `first screen took ${elapsed}ms`)
  assert.equal(view.private.active, 40)
  assert.equal(view.private.items.length, 40)
  // Previews are truncated: shipping full bodies is what made the panel heavy.
  assert.ok(view.private.items[0].preview.length <= 160)
  assert.equal(view.sessions, undefined)
  assert.equal(view.libraries, undefined)
})

test('a large library still returns a bounded first screen', async () => {
  const cwd = path.join(home, 'proj-big')
  const binding = state.ensureSession('sidebar-2', { cwd })
  state.updatePrivateIndex(binding.libraryId, (index) => {
    for (let i = 0; i < 500; i++) {
      index.entries[`big-${i}`] = {
        id: `big-${i}`, title: `big ${i}`, content: 'y'.repeat(300),
        layer: 'long_term', status: 'active', updatedAt: '2026-10-02T00:00:00.000Z',
      }
    }
  })
  const started = Date.now()
  const view = await dispatch({}, 'getSidebarState', { sessionId: 'sidebar-2', limit: 100 })
  const elapsed = Date.now() - started
  // 1500ms，不是 500ms：这条守的是「首屏不能退化成列会话 / 全量扫描」那种**秒级**形状
  // 这不是精细性能基线；预算只守住首屏不是秒级退化，真正 O(n²) 的实现仍会越界。
  assert.ok(elapsed < 1500, `500-entry library took ${elapsed}ms`)
  assert.equal(view.private.active, 500)
  assert.equal(view.private.items.length, 100, 'the payload is capped, the count is not')
})

// 列表投影里有两处「每条记忆都重来一次全量读盘」：可见性判断每条重查一次
// binding（562 条 ≈ 226ms），附件预览每条都扫一遍会话绑定表（562 条 ≈ 500ms）。
// 两者都改成「一次拿到、循环里复用」。这条守的是形状不是基线：2000 条的库在修复前
// 单项就过秒，修复后是几十毫秒，600ms 的预算留了十倍余量。
test('a 2000-entry library lists in one pass instead of once per entry', async () => {
  const memory = await import('../lib/memory.js')
  const cwd = path.join(home, 'proj-perf-list')
  const binding = state.ensureSession('sidebar-perf', { cwd, agentPreset: 'coding' })
  state.updatePrivateIndex(binding.libraryId, (index) => {
    for (let i = 0; i < 2000; i++) {
      index.entries[`perf-${i}`] = {
        id: `perf-${i}`, title: `perf ${i}`, content: 'z'.repeat(120),
        layer: 'long_term', status: 'active', updatedAt: '2026-10-02T00:00:00.000Z',
      }
    }
  })
  const exec = { agent: { session: { header: { id: 'sidebar-perf' } } } }
  const listStarted = Date.now()
  const listed = await memory.privateList({ exec })
  const listElapsed = Date.now() - listStarted
  assert.equal(listed.total, 2000, 'the count is right, so the timing below is not measuring an empty list')
  assert.ok(listElapsed < 600, `listing 2000 memories took ${listElapsed}ms`)

  const browseStarted = Date.now()
  const view = await dispatch({}, 'browseLibrary', { libraryId: binding.libraryId })
  const browseElapsed = Date.now() - browseStarted
  assert.equal(view.files.length, 2000)
  assert.ok(browseElapsed < 600, `browsing 2000 memories took ${browseElapsed}ms`)
})
