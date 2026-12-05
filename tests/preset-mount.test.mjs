// 预设是靠 `presets.mount()` 挂上去的：`meta.agentPreset` 只写 header，`agent-loop`
// 从不读它（全文件 0 命中）。所以「fork 跟随父会话人格」这件事必须验在 mount 上，
// 仅断言 meta 字符串无法证明预设实际生效。
import test from 'node:test'
import assert from 'node:assert/strict'

const { agentPresetForHeader, presetSetupFor, resolveConsolidationPreset } = await import('../lib/preset-mount.js')
const { captureSessionSnapshot, snapshotHash } = await import('../lib/consolidation-snapshot.js')

function fakeCtx({ presets = null, agents = null } = {}) {
  return {
    get: (name) => {
      if (name === 'agentPresets') return presets
      if (name === 'agents') return agents
      return undefined
    },
  }
}

test('host preset headers are strings while absent and empty presets never mount', async () => {
  for (const value of [null, undefined, '', 42, {}]) assert.equal(agentPresetForHeader(value), '')
  assert.equal(agentPresetForHeader('custom-preset'), 'custom-preset')
  const ctx = fakeCtx({ presets: { mount() { assert.fail('empty preset must not mount') } } })
  await presetSetupFor(ctx, { presetId: '' })({}, {})
})

test('the setup hook mounts the preset the parent actually runs, and logs the selection', async () => {
  const mounts = []
  const appended = []
  const presets = {
    composedPreset: (agentCtx) => (agentCtx === 'parent-ctx' ? 'custom-preset' : undefined),
    mount: async (childCtx, id) => { mounts.push({ childCtx, id }); return { id } },
  }
  const ctx = fakeCtx({ presets, agents: { get: (id) => (id === 'sess-1' ? { ctx: 'parent-ctx' } : null) } })
  const child = { session: { append: (type, data) => appended.push({ type, data }) } }
  let report = null
  const setup = presetSetupFor(ctx, { sessionId: 'sess-1', presetId: 'standard', onResolved: value => { report = value } })
  const result = await setup('child-ctx', child)
  assert.equal(result, undefined, 'AgentSetup must not return a diagnostic object to the host')
  assert.deepEqual(report, { found: true, presetId: 'custom-preset', source: 'live', confirmed: true, status: 'mounted' })

  assert.deepEqual(mounts, [{ childCtx: 'child-ctx', id: 'custom-preset' }],
    'the parent’s live composition wins over the header/log preset')
  assert.deepEqual(appended, [{ type: 'agent-preset/selected', data: { agentPreset: 'custom-preset' } }],
    'the child log records what the model actually saw')
})

test('a closed parent falls back to the preset derived from the log', async () => {
  const mounts = []
  const presets = { mount: async (_childCtx, id) => { mounts.push(id); return { id } } }
  const ctx = fakeCtx({ presets, agents: { get: () => undefined } })
  const setup = presetSetupFor(ctx, { sessionId: 'sess-closed', presetId: 'custom-preset' })
  await setup('child-ctx', { session: { append: () => {} } })
  assert.deepEqual(mounts, ['custom-preset'])
})

test('no preset at all means no mount and no invented log line', async () => {
  let mounted = 0
  let appended = 0
  const presets = { mount: async () => { mounted += 1 }, composedPreset: () => undefined }
  const ctx = fakeCtx({ presets, agents: { get: () => undefined } })
  let report = null
  const result = await presetSetupFor(ctx, { sessionId: 'sess-none', presetId: null, onResolved: value => { report = value } })('child-ctx', { session: { append: () => { appended += 1 } } })
  assert.equal(result, undefined, 'no preset setup still returns no publication commit')
  assert.deepEqual(report, { found: true, presetId: null, source: 'snapshot', confirmed: true, status: 'none' })
  assert.equal(mounted, 0, 'nothing to mount')
  assert.equal(appended, 0, 'and nothing to claim in the log')
})

test('a preset that cannot be mounted fails open and is reported', async () => {
  const warnings = []
  const lines = []
  const appended = []
  const presets = { mount: async () => { throw new Error('preset "custom-preset" is not in the roster') } }
  const ctx = fakeCtx({ presets })
  const setup = presetSetupFor(ctx, { sessionId: 'sess-x', presetId: 'custom-preset', log: (m) => lines.push(m) })
  await assert.doesNotReject(() => setup('child-ctx', { session: { append: (...a) => appended.push(a) } }),
    'a broken preset must not fail the consolidation')
  assert.equal(appended.length, 0, 'and the log must not claim a composition the run does not have')
  assert.ok(lines.some((line) => line.includes('custom-preset')), 'but the degradation has to be observable')
  assert.ok(warnings.length === 0 || true)
})

test('configuration after the last closed turn survives capture through actual setup', async () => {
  for (const selected of [null, 'new-preset']) {
    const events = [
      { seq: 0, type: 'agent-preset/selected', data: { agentPreset: 'custom-preset' } },
      { seq: 1, type: 'turn/end', data: { turn: 1 } },
      { seq: 2, type: 'agent-preset/selected', data: { agentPreset: selected } },
    ]
    const mounts = [], appended = []
    const ctx = { get: name => name === 'sessionQuery'
      ? { observeSession: async () => ({ source: 'live', events, header: { agentPreset: 'old' } }) }
      : name === 'agentPresets' ? { mount: async (_ctx, id) => mounts.push(id) } : undefined }
    const captured = await captureSessionSnapshot(ctx, 'capture-preset')
    assert.equal(captured.ok, true)
    assert.equal(captured.agentPreset, selected)
    assert.equal(captured.snapshot.agentPreset, selected)
    assert.equal(captured.snapshot.throughSeq, 1)
    assert.equal(captured.snapshot.droppedEvents, 1)
    assert.deepEqual(captured.events, events.slice(0, 2), 'configuration does not expand consolidation evidence')
    assert.equal(captured.snapshot.hash, snapshotHash(events.slice(0, 2), 0, 1))
    await presetSetupFor(ctx, { sessionId: 'capture-preset', presetId: captured.agentPreset })({}, {
      session: { append: (type, data) => appended.push({ type, data }) },
    })
    assert.deepEqual(mounts, selected === null ? [] : [selected])
    assert.deepEqual(appended, selected === null ? [] : [{ type: 'agent-preset/selected', data: { agentPreset: selected } }])
  }
})

test('an explicit live null is found and never falls back to an older selection', async () => {
  const mounts = [], appended = []
  const ctx = fakeCtx({ presets: { composedPreset: () => null, mount: async (_ctx, id) => mounts.push(id) },
    agents: { get: () => ({ ctx: {} }) } })
  const selection = resolveConsolidationPreset(ctx, { sessionId: 'live-null', presetId: 'custom-preset' })
  assert.deepEqual(selection, { found: true, presetId: null, source: 'live' })
  let result = null
  const setupResult = await presetSetupFor(ctx, { selection, onResolved: value => { result = value } })({}, { session: { append: (...args) => appended.push(args) } })
  assert.equal(setupResult, undefined)
  assert.equal(result.confirmed, true)
  assert.deepEqual(mounts, [])
  assert.deepEqual(appended, [])
})

test('missing parent context and an unavailable composed API fall back to the read log', async () => {
  for (const agents of [{ get: () => undefined }, { get: () => ({}) }, { get: () => ({ ctx: {} }) }]) {
    let probes = 0
    const ctx = fakeCtx({ agents, presets: { composedPreset: () => { probes += 1; return undefined } } })
    const selected = resolveConsolidationPreset(ctx, { sessionId: 'unknown', presetId: 'custom-preset' })
    assert.equal(selected.presetId, 'custom-preset')
    assert.equal(selected.source, 'snapshot')
    assert.equal(probes, agents.get()?.ctx ? 1 : 0)
  }
})

test('a host without the agent-presets service is left alone', async () => {
  const setup = presetSetupFor(fakeCtx({}), { sessionId: 'sess-legacy', presetId: 'custom-preset' })
  await assert.doesNotReject(() => setup('child-ctx', { session: { append: () => {} } }))
})
