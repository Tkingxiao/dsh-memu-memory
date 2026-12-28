// 情绪模型的跨模块链路：这些行为不在 mood.js 的单元测试范围里，但任何一条断了都
// 会让情绪「写进去、存得住、展示不出」或者「整理时把当前心情当成事件情绪」。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-emotion-chain-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home

const state = await import('../lib/state.js')
const memory = await import('../lib/memory.js')
const rpc = await import('../lib/rpc.js')
const { registerTools } = await import('../lib/tools.js')

test.after(() => {
  state.flushState()
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

function setup(name, agentPreset = 'rp') {
  const cwd = path.join(home, 'proj-' + name)
  const sessionId = 'chain-' + name
  const { libraryId } = state.ensureSession(sessionId, { cwd, agentPreset })
  return { cwd, sessionId, libraryId, exec: { agent: { session: { header: { id: sessionId, cwd, agentPreset } } } } }
}

function codingWithMood(name) {
  const scope = setup(name, 'coding')
  state.setSessionMood(scope.sessionId, { emotion: { joy: 0, anger: 0, sorrow: 1, fear: 0 }, arousal: 0.9, dominance: -0.6 })
  assert.equal(memory.domainOf(state.getSessionBinding(scope.sessionId)), 'coding')
  return scope
}

function assertNeutral(entry) {
  assert.equal(entry.emotionSource, 'unknown')
  assert.equal(entry.emotion, null)
  assert.equal(entry.moodValence, 0)
  assert.equal(entry.arousal, 0.35)
  assert.equal(entry.dominance, 0)
}

test('the rpc projection carries the composition, the control axis and the source', async () => {
  const { exec } = setup('projection')
  const saved = await memory.privateRemember({
    exec,
    content: '他把伞朝我这边偏了偏。',
    title: '伞',
    emotion: { joy: 0.2, anger: 0, sorrow: 0.6, fear: 0.2 },
    dominance: 0.55,
    arousal: 0.72,
  })
  const binding = state.getSessionBinding(exec.agent.session.header.id)
  // The wall and the drawer read through these two endpoints; a field missing here is
  // a field the user can never see, even though it is stored correctly.
  const listed = await rpc.dispatch(null, 'browseLibrary', { libraryId: binding.libraryId })
  const file = (listed.files || []).find(item => item.id === saved.id)
  assert.ok(file, 'the written entry must appear in the library listing')
  assert.equal(Math.round(file.emotion.sorrow * 100) / 100, 0.6)
  assert.equal(file.dominance, 0.55)
  assert.equal(file.emotionSource, 'model')

  const detail = await rpc.dispatch(null, 'getMemory', { libraryId: binding.libraryId, id: saved.id })
  assert.equal(Math.round(detail.entry.emotion.fear * 100) / 100, 0.2)
})

test('session-scoped addMemory preserves omitted vs explicit owner in coding', async () => {
  const { sessionId, libraryId } = codingWithMood('coding-rpc')
  const add = async (content, options) => {
    const { id } = await rpc.dispatch(null, 'addMemory', { libraryId, sessionId, content, ...options })
    assert.ok(id)
    return state.loadPrivateIndex(libraryId).entries[id]
  }
  const technical = await add('本地服务使用 4810 端口，启动参数由环境配置提供。')
  assert.equal(technical.owner, 'me')
  assertNeutral(technical)
  const personal = await add('我和同事在茶水间聊了上周的发布过程。', { owner: 'me' })
  assert.equal(personal.emotionSource, 'session')
  assert.equal(personal.emotion.sorrow, 1)
})

test('RPC writes immediately after switching domain or character do not inherit an earlier mood', async () => {
  const { sessionId, libraryId } = setup('rpc-switch')
  const setMood = () => state.setSessionMood(sessionId, { emotion: { joy: 1, anger: 0, sorrow: 0, fear: 0 }, arousal: 0.8 })
  const add = async content => {
    const { id } = await rpc.dispatch(null, 'addMemory', { libraryId, sessionId, content })
    assert.ok(id)
    return state.loadPrivateIndex(libraryId).entries[id]
  }
  await rpc.dispatch(null, 'setDomain', { sessionId, domain: 'rp' })
  setMood()
  await rpc.dispatch(null, 'setDomain', { sessionId, domain: 'general' })
  assertNeutral(await add('车站的时刻表每月一号更新。'))

  await rpc.dispatch(null, 'setMemoryContext', { sessionId, context: { characterId: 'alice' } })
  setMood()
  await rpc.dispatch(null, 'setMemoryContext', { sessionId, context: { characterId: 'alice' } })
  assert.equal((await add('她把一本书放在书桌上。')).emotionSource, 'session')
  await rpc.dispatch(null, 'setMemoryContext', { sessionId, context: { characterId: 'bob' } })
  assertNeutral(await add('另一位成员在前台提交了申请表。'))
})

test('compact remember and batch items use the same event mood rules', async () => {
  const { exec, libraryId } = codingWithMood('coding-tools')
  const tools = new Map()
  const dispose = registerTools({ tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) } } }, { compact: true })
  try {
    const remember = args => tools.get('memu_private_remember').execute(args, exec)
    assert.match(await remember({ title: '路由', content: '服务路由表由配置文件生成，启动时载入。' }), /已写入/)
    assert.match(await remember({ defaults: { layer: 'long_term' }, items: [
      { title: '归档', content: '冷备份以日期分区，每周进行一次校验。' },
      { title: '体验', content: '我和队友一起回顾了代码评审过程。', owner: 'us' },
      { title: '项目', content: '开心是文档里用于示范分词的样例。', owner: 'about_project' },
      { title: '感受', content: '今天收到了同事寄来的明信片，我很开心。' },
    ] }), /新增 4/)
    const entries = Object.values(state.loadPrivateIndex(libraryId).entries)
    const byTitle = title => entries.find(entry => entry.title === title)
    assert.equal(entries.length, 5)
    for (const title of ['路由', '归档', '项目']) assertNeutral(byTitle(title))
    assert.equal(byTitle('体验').emotionSource, 'session')
    assert.equal(byTitle('体验').emotion.sorrow, 1)
    assert.equal(byTitle('感受').emotionSource, 'content')
    assert.equal(byTitle('感受').emotion.joy, 1)
  } finally { dispose() }
})

test('the consolidation fork does not inherit the parent conversation mood', () => {
  // Shape guard: the child binding is built inside requestPrivateConsolidation, which
  // needs a live host agent to run. The one thing that must not silently disappear is
  // the explicit `mood: null`: the parent's present mood is not evidence about past events.
  const source = fs.readFileSync(path.join(import.meta.dirname, '..', 'lib', 'application', 'consolidation-execution-service.js'), 'utf8')
  const start = source.indexOf('setSessionBinding(childId')
  assert.ok(start > 0, 'the child binding block moved; update this guard')
  const block = source.slice(start, start + 1200)
  assert.match(block, /mood:\s*null/, 'the fork must declare "no present mood" instead of inheriting the parent one')
})
