import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-rp-settings-'))
process.env.DSH_MEMU_HOME = home

const state = await import('../lib/state.js')
const rpc = await import('../lib/rpc.js')
const { RP_TUNING_PROFILE } = await import('../lib/rp-profile.js')

test.after(() => {
  try { state.flushState() } catch {}
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

test('RP recall settings have safe defaults and validation', () => {
  const settings = state.getSettings()
  assert.equal(settings.rerankMode, 'bounded')
  assert.equal(settings.explicitConfidenceGate, true)
  assert.equal(settings.confidenceThreshold, 0.40)
  assert.equal(settings.adaptiveVectorPolicy, true)
  assert.equal(settings.vectorQueryTimeoutMs, 1200)
  assert.equal(settings.automaticVectorTimeoutMs, 400)
  assert.equal(settings.vectorCandidateK, 24)
  assert.equal(settings.rerankCandidateK, 40)
  assert.equal(settings.queryEmbedCacheSize, 128)
  assert.equal(settings.explicitOneHopExpansion, false)
  assert.throws(() => state.updateSettings({ rerankMode: 'fast' }), /invalid setting rerankMode/)
  assert.equal(state.updateSettings({ confidenceThreshold: 5 }).confidenceThreshold, 1)
  assert.equal(state.updateSettings({ vectorQueryTimeoutMs: 1 }).vectorQueryTimeoutMs, 100)
  assert.equal(state.updateSettings({ queryEmbedCacheSize: -3 }).queryEmbedCacheSize, 0)
})

test('setSettings and resetSettings carry the new recall keys', async () => {
  const saved = await rpc.dispatch({}, 'setSettings', {
    patch: {
      rerankMode: 'precision', explicitConfidenceGate: false, confidenceThreshold: 0.5,
      adaptiveVectorPolicy: false, vectorQueryTimeoutMs: 900, automaticVectorTimeoutMs: 300,
      vectorCandidateK: 16, rerankCandidateK: 32, queryEmbedCacheSize: 64, explicitOneHopExpansion: true,
    },
  })
  assert.equal(saved.rerankMode, 'precision')
  assert.equal(saved.explicitConfidenceGate, false)
  assert.equal(saved.confidenceThreshold, 0.5)
  assert.equal(saved.adaptiveVectorPolicy, false)
  assert.equal(saved.vectorQueryTimeoutMs, 900)
  assert.equal(saved.automaticVectorTimeoutMs, 300)
  assert.equal(saved.vectorCandidateK, 16)
  assert.equal(saved.rerankCandidateK, 32)
  assert.equal(saved.queryEmbedCacheSize, 64)
  assert.equal(saved.explicitOneHopExpansion, true)
  const reset = await rpc.dispatch({}, 'resetSettings', {})
  assert.equal(reset.rerankMode, 'bounded')
  assert.equal(reset.explicitConfidenceGate, true)
  assert.equal(reset.confidenceThreshold, 0.40)
  assert.equal(reset.adaptiveVectorPolicy, true)
  assert.equal(reset.explicitOneHopExpansion, false)
})

test('applyRpProfile writes the safe profile and keeps isolation on', async () => {
  await rpc.dispatch({}, 'setSettings', { patch: { domainIsolation: false, privateTopK: 2 } })
  const applied = await rpc.dispatch({}, 'applyRpProfile', {})
  for (const [key, value] of Object.entries(RP_TUNING_PROFILE)) {
    assert.deepEqual(applied[key], value, key)
  }
  assert.equal(applied.domainIsolation, true)
  assert.equal(applied.relevanceThreshold, 0.65)
  assert.equal(applied.privateTopK, 4)
})
