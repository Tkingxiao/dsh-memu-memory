import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-compact-tools-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home
const { registerTools, collectToolSpecs } = await import('../lib/tools.js')
const { compactToolGuide } = await import('../lib/tool-surface.js')
const state = await import('../lib/state.js')
const { WORKER_TOOL_ALLOW } = await import('../lib/consolidation-worker.js')
state.updateSettings({ domainIsolation: false })
test.after(() => { state.flushState(); fs.rmSync(home, { recursive: true, force: true }) })
const tools = new Map()
registerTools({ tools: { register: tool => { tools.set(tool.name, tool); return () => {} } } }, { compact: true })
const exec = { agent: { session: { header: { id: 'compact-tools', cwd: path.join(home, 'project') } } } }
const call = (name, args) => tools.get(name).execute(args, exec)

test('the conversation surface compiles exactly 11 tools, with the old surface available for explicit compatibility', async () => {
  assert.equal(tools.size, 11)
  for (const tool of tools.values()) {
    assert.equal(tool.host, 'independent', `${tool.name} must not target the selected host`)
    assert.equal(tool.environment, 'independent', `${tool.name} must not target the legacy environment`)
  }
  for (const alias of ['memu_private_list', 'memu_global_list', 'memu_private_remember_batch', 'memu_private_archive', 'memu_private_unpin', 'memu_private_feedback']) assert.equal(tools.has(alias), false)
  assert.equal(collectToolSpecs().length, 17)
  assert.deepEqual(collectToolSpecs({ compact: true }).map(tool => tool.name).sort(), [...tools.keys()].sort())
  assert.match(await call('memu_status', {}), /tools: 11\/11 registered/)
  const worker = []
  registerTools({ tools: { register: tool => { worker.push(tool.name); return () => {} } } }, { compact: true, only: WORKER_TOOL_ALLOW })
  assert.deepEqual(worker.sort(), [...WORKER_TOOL_ALLOW].sort())
})

test('the merged tools write, browse, record feedback and archive through the original guards', async () => {
  assert.match(await call('memu_private_remember', { content: '测试环境必须使用独立临时数据，避免改动真实用户记忆。', title: '测试数据隔离' }), /已写入/)
  assert.match(await call('memu_private_remember', { defaults: { layer: 'long_term' }, items: [
    { title: '验收约束', content: '发布前运行全量验收脚本并核对进程退出码。' },
    { title: '日志约束', content: '批处理必须把完整输出重定向文件以便追查故障。' },
  ] }), /新增 2/)
  const binding = state.getSessionBinding('compact-tools')
  const ids = Object.keys(state.loadPrivateIndex(binding.libraryId).entries)
  assert.equal(ids.length, 3)
  const listed = await call('memu_private_recall', { action: 'list', limit: 1, offset: 1 })
  assert.match(listed, /本页 2-2/)
  assert.match(await call('memu_global_recall', { action: 'list' }), /全局记忆/)
  assert.match(await call('memu_private_update', { action: 'feedback', id: ids[0], verdict: 'confirm', reason: '用户明确确认这条约束适用于当前项目。' }), /已记录反馈/)
  assert.match(await call('memu_private_update', { action: 'archive', id: ids[0] }), /已归档/)
  assert.equal(state.loadPrivateIndex(binding.libraryId).entries[ids[0]].status, 'archived')
  assert.match(await call('memu_private_update', { action: 'unpin', id: ids[1], reason: 'too short' }), /reason|must_remember|永久|20/)
})

test('merged action dispatch refuses mixed payloads, empty search and an oversized batch', async () => {
  const binding = state.getSessionBinding('compact-tools')
  const id = Object.keys(state.loadPrivateIndex(binding.libraryId).entries).at(-1)
  assert.match(await call('memu_private_update', { action: 'archive', id, content: 'must not overwrite' }), /unsupported fields/)
  assert.equal(state.loadPrivateIndex(binding.libraryId).entries[id].status, 'active')
  assert.match(await call('memu_private_recall', { action: 'list', query: 'ignored query' }), /unsupported fields/)
  assert.match(await call('memu_private_recall', {}), /query is required/)
  assert.match(await call('memu_private_update', { action: 'archive', id, ids: [id] }), /either id or ids/)
  assert.match(await call('memu_private_update', { action: 'update', ids: [id] }), /only for archive/)
  assert.match(await call('memu_private_update', { action: 'update' }), /id is required/)
  assert.match(await call('memu_private_remember', { items: Array.from({ length: 9 }, () => ({ title: 'x', content: 'y' })) }), /1-8/)
  assert.match(await call('memu_private_remember', { content: 'x', items: [{ title: 'x', content: 'y' }] }), /unsupported fields/)
})

test('explicitly delegated archive cleanup batches rows and reports partial failures', async () => {
  const written = await call('memu_private_remember', { items: [
    { title: '旧计划甲', content: '已经结束的短期计划甲，留作归档批处理测试。' },
    { title: '旧计划乙', content: '已经结束的短期计划乙，留作归档批处理测试。' },
  ] })
  assert.match(written, /新增 2/)
  const binding = state.getSessionBinding('compact-tools')
  const entries = state.loadPrivateIndex(binding.libraryId).entries
  const ids = Object.keys(entries).slice(-2)
  const reply = await call('memu_private_update', { action: 'archive', ids: [...ids, 'missing-memory', ids[0]] })
  assert.match(reply, /已归档 2 条/)
  assert.match(reply, /missing-memory.*unknown memory/)
  const after = state.loadPrivateIndex(binding.libraryId).entries
  assert.ok(ids.every(id => after[id].status === 'archived'))
  const repeated = await call('memu_private_update', { action: 'archive', ids })
  assert.match(repeated, /已归档 0 条/)
  assert.match(repeated, /已是归档/)
})

test('saved guide aliases are translated to available actions without changing unrelated text', () => {
  const guide = 'memu_private_list memu_global_list memu_private_remember_batch memu_private_archive memu_private_unpin memu_private_feedback; keep evidence'
  const rendered = compactToolGuide(guide)
  for (const action of ['list', 'archive', 'unpin', 'feedback']) assert.ok(rendered.includes(`action=${action}`))
  assert.ok(rendered.includes('items=[...]'))
  assert.ok(rendered.endsWith('keep evidence'))
  assert.equal(compactToolGuide(rendered), rendered)
})
