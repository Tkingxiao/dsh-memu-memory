import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-entity-anchors-'))
process.env.DSH_HOME = home
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home

const state = await import('../lib/state.js')
const memory = await import('../lib/memory.js')
const graph = await import('../lib/graph.js')
const { indexDir } = await import('../lib/paths.js')

test.after(() => {
  try { state.flushState() } catch {}
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

let seq = 0
function session(name) {
  seq += 1
  const cwd = path.join(home, 'ws', `${name}-${seq}`)
  const sessionId = `${name}-${seq}`
  const binding = state.ensureSession(sessionId, { cwd, agentPreset: 'rp' })
  return {
    sessionId,
    libraryId: binding.libraryId,
    exec: { agent: { session: { header: { id: sessionId, cwd, agentPreset: 'rp' } } } },
  }
}

test('confirmed entity names and aliases feed query intent, unconfirmed ones do not', async () => {
  const { exec, libraryId } = session('entity-alias')
  await memory.privateRemember({ exec, title: '码头送别', content: '林眠傍晚一个人去了码头。' })
  graph.createEntity({ exec, libraryId, name: '林眠', kind: 'person', aliases: ['阿眠'], status: 'confirmed' })
  graph.createEntity({ exec, libraryId, name: '未确认角色', kind: 'person', aliases: ['小未'], status: 'provisional' })

  const confirmed = await memory.privateRecall({ exec, query: '阿眠去了哪里', relevanceThreshold: 0 })
  assert.equal(confirmed.trace.request.intent, 'entity')
  assert.equal(confirmed.trace.rerank.mode, 'bounded')
  assert.ok(confirmed.trace.rerank.anchors >= 1, 'confirmed alias enters rerank anchors')
  const provisional = await memory.privateRecall({ exec, query: '小未去了哪里', relevanceThreshold: 0 })
  assert.equal(provisional.trace.request.intent, 'general')
  assert.equal(provisional.trace.rerank.anchors, 0)
})

test('entity store read failure fails open and recall still answers', async () => {
  const { exec, libraryId } = session('entity-fail-open')
  await memory.privateRemember({ exec, title: '码头送别', content: '林眠傍晚一个人去了码头。' })
  fs.writeFileSync(path.join(indexDir(), `${libraryId}.entities.json`), '{broken')
  const result = await memory.privateRecall({ exec, query: '林眠去了哪里', relevanceThreshold: 0 })
  assert.ok(result.files.some(file => file.name))
})
