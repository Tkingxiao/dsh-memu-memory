import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-confidence-int-'))
process.env.DSH_HOME = home
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home

const state = await import('../lib/state.js')
const memory = await import('../lib/memory.js')
const port = await import('../lib/port-memory.js')
const { registerTools } = await import('../lib/tools.js')

test.after(() => {
  try { state.flushState() } catch {}
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

const cwd = path.join(home, 'ws')
state.ensureSession('conf-session', { cwd, agentPreset: 'rp' })
const exec = { agent: { session: { header: { id: 'conf-session', cwd, agentPreset: 'rp' } } } }

function tools() {
  const map = new Map()
  registerTools({ tools: { register(tool) { map.set(tool.name, tool); return () => {} } }, logger: { warn() {} } })
  return map
}

test('explicit low-confidence recall abstains and clears files/groups while automatic never abstains', async () => {
  await memory.privateRemember({ exec, title: '紫色石英项链', content: '紫色石英项链放在书桌抽屉里。' })
  const previous = state.getSettings()
  state.updateSettings({ explicitConfidenceGate: true, confidenceThreshold: 0.42, rerankMode: 'bounded' })
  try {
    const miss = await memory.privateRecall({ exec, query: 'v9.9.9 项链', purpose: 'explicit', relevanceThreshold: 0 })
    assert.equal(miss.abstained, true)
    assert.equal(miss.abstainReason, 'no_anchor_match')
    assert.deepEqual(miss.files, [])
    assert.deepEqual(miss.groups, [])
    assert.equal(miss.conflictPairs, undefined)
    assert.ok(miss.confidence && typeof miss.confidence.score === 'number')
    assert.deepEqual(structuredClone(miss.confidence), miss.confidence)
    assert.ok(miss.trace.confidence)

    const automatic = await memory.privateRecall({ exec, query: 'v9.9.9 项链', purpose: 'automatic', relevanceThreshold: 0 })
    assert.equal(automatic.abstained, false)
    assert.equal(automatic.abstainReason, null)
    assert.ok(automatic.confidence)

    const hit = await memory.privateRecall({ exec, query: '紫色石英项链', purpose: 'explicit', relevanceThreshold: 0 })
    assert.equal(hit.abstained, false)
    assert.ok(hit.files.length > 0)
    assert.ok(['high', 'medium', 'low'].includes(hit.confidence.level))
  } finally {
    state.updateSettings({
      explicitConfidenceGate: previous.explicitConfidenceGate,
      confidenceThreshold: previous.confidenceThreshold,
    })
  }
})

test('disabling the gate restores baseline explicit results', async () => {
  const previous = state.getSettings()
  state.updateSettings({ explicitConfidenceGate: false })
  try {
    const result = await memory.privateRecall({ exec, query: 'v9.9.9 项链', purpose: 'explicit', relevanceThreshold: 0 })
    assert.equal(result.abstained, false)
    assert.ok(result.confidence)
  } finally {
    state.updateSettings({ explicitConfidenceGate: previous.explicitConfidenceGate })
  }
})

test('port passthrough and tool text expose confidence and abstention', async () => {
  const previous = state.getSettings()
  state.updateSettings({ explicitConfidenceGate: true, confidenceThreshold: 0.42 })
  try {
    const ported = await port.privateRecall({ exec, query: 'v9.9.9 项链', relevanceThreshold: 0 })
    assert.equal(ported.abstained, true)
    assert.ok(ported.confidence)
    assert.equal(ported.abstainReason, 'no_anchor_match')

    const text = await tools().get('memu_private_recall').execute({ query: 'v9.9.9 项链' }, exec)
    assert.match(text, /没有足够证据/)
    assert.match(text, /置信度：/)
    assert.match(text, /未返回记忆/)
  } finally {
    state.updateSettings({
      explicitConfidenceGate: previous.explicitConfidenceGate,
      confidenceThreshold: previous.confidenceThreshold,
    })
  }
})
