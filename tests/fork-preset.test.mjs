// 派生“只带父人格”的整理预设：纯函数 + 宿主适配器的边界。
// 这一层的失败必须全部 fail-open 到原有 fork/worker 路径，所以每个不可派生的条件
// 都要有一个用例，证明它返回 { ok: false, reason } 而不是抛错。
import test from 'node:test'
import assert from 'node:assert/strict'

const {
  PERSONA_PLUGIN, extractPersonaRows, deriveForkPresetDefinition,
  prepareConsolidationForkPreset, disposeConsolidationForkPreset, derivedPresetSelection,
} = await import('../lib/fork-preset.js')

const personaRow = (prefix = 'You are a companion.', extra = {}) => ({
  id: 'persona', name: PERSONA_PLUGIN, config: { prefix, ...extra },
})

const toolRow = (name) => ({ id: name.replace(/\W/g, '-'), name })

function registryWith(definitions, { register } = {}) {
  return {
    definitions: new Map(Object.entries(definitions).map(([id, plugins]) => [id, { config: { id, plugins } }])),
    register: register || (async (definition) => { registryWith.last = definition; return async () => {} }),
  }
}
function ctxWith(registry) {
  return { get: name => (name === 'agentPresets' ? registry : undefined) }
}

test('only persona rows survive: tool rows, groups and literal disables are dropped', () => {
  const parent = [
    personaRow('You are Aria.', { suffix: 'Stay in character.', includeRuntimeContext: false }),
    toolRow('@deepseek-ai/dsh-tool-pwsh'),
    { id: 'delegation', name: 'cordis:group', group: true, config: [toolRow('@deepseek-ai/dsh-tool-subagent'), personaRow('group persona')] },
    { id: 'disabled-persona', name: PERSONA_PLUGIN, disabled: true, config: { prefix: 'never mounted' } },
    { id: 'conditional-persona', name: PERSONA_PLUGIN, disabled: { __js: "process.platform === 'win32'" }, config: { prefix: 'maybe' } },
  ]
  const rows = extractPersonaRows(parent)
  assert.equal(rows.length, 3, 'top-level + nested persona rows survive, literal disabled does not')
  assert.deepEqual(rows.map(row => row.name), [PERSONA_PLUGIN, PERSONA_PLUGIN, PERSONA_PLUGIN])
  assert.equal(rows[0].config.prefix, 'You are Aria.')
  assert.equal(rows[0].config.suffix, 'Stay in character.')
  assert.equal(rows[0].config.includeRuntimeContext, false)
  assert.equal(rows[1].config.prefix, 'group persona', 'a nested persona row is lifted out of its group')
  assert.deepEqual(rows[2].disabled, { __js: "process.platform === 'win32'" }, 'an unevaluated !!js condition is handed to the host unchanged')
  assert.equal(rows.some(row => row.config && row.config.prefix === 'never mounted'), false)
})

test('a complete persona is derived as non-complete so it cannot swallow the whole prompt', () => {
  const rows = extractPersonaRows([personaRow('You are minimal.', { complete: true })])
  assert.equal(rows[0].config.complete, false)
  assert.equal(rows[0].config.prefix, 'You are minimal.', 'the persona text itself is preserved verbatim')
})

test('derivation never mutates the parent definition', () => {
  const parent = [personaRow('You are Aria.', { complete: true, suffix: 's' }), toolRow('@deepseek-ai/dsh-tool-fs')]
  const before = JSON.stringify(parent)
  const definition = deriveForkPresetDefinition('standard', parent)
  assert.deepEqual(definition.plugins.map(row => row.name), [PERSONA_PLUGIN])
  assert.equal(JSON.stringify(parent), before, 'the parent preset must come out byte-identical')
  assert.notEqual(definition.plugins[0], parent[0], 'rows are copies, not aliases')
  assert.notEqual(definition.plugins[0].config, parent[0].config, 'configs are copies too')
})

test('a parent without a persona row is not derivable and never registers an empty preset', () => {
  assert.equal(extractPersonaRows([toolRow('@deepseek-ai/dsh-tool-fs')]).length, 0)
  assert.equal(extractPersonaRows([]).length, 0)
  assert.equal(extractPersonaRows(null).length, 0)
  assert.equal(deriveForkPresetDefinition('standard', [toolRow('@deepseek-ai/dsh-tool-fs')]), null)
})

test('repeated derivation yields unique ids but the same persona payload', () => {
  const first = deriveForkPresetDefinition('standard', [personaRow()])
  const second = deriveForkPresetDefinition('standard', [personaRow()])
  assert.notEqual(first.id, second.id, 'the host rejects a duplicate preset id, so concurrent forks need their own')
  assert.match(first.id, /^memu-fork-/)
  assert.deepEqual(first.plugins, second.plugins)
  assert.equal(first.order > 0, true)
})

test('a healthy host gets a temporary preset registered from the parent persona', async () => {
  let disposed = 0
  const presets = registryWith({
    standard: [personaRow('You are Aria.'), toolRow('@deepseek-ai/dsh-tool-pwsh')],
  }, { register: async (definition) => { presets.last = definition; return async () => { disposed += 1 } } })
  const lease = await prepareConsolidationForkPreset(ctxWith(presets), { sessionId: 's1', parentPresetId: 'standard' })
  assert.equal(lease.ok, true, lease.reason)
  assert.equal(presets.last.plugins.length, 1)
  assert.equal(presets.last.plugins[0].name, PERSONA_PLUGIN)
  assert.equal(presets.last.plugins[0].config.prefix, 'You are Aria.')
  assert.deepEqual(derivedPresetSelection(lease), {
    found: true, presetId: presets.last.id, source: 'derived', parentPresetId: 'standard',
  })
  assert.equal(await disposeConsolidationForkPreset(lease), true)
  assert.equal(await disposeConsolidationForkPreset(lease), false, 'release is idempotent')
  assert.equal(disposed, 1)
})

test('every unavailable capability degrades to a reason, never an exception', async () => {
  const cases = [
    ['no-parent-preset', ctxWith(registryWith({ standard: [personaRow()] })), { parentPresetId: null }],
    ['no-preset-registry', ctxWith(null), { parentPresetId: 'standard' }],
    ['no-preset-definitions', ctxWith({ register: async () => async () => {} }), { parentPresetId: 'standard' }],
    ['no-parent-plugins', ctxWith(registryWith({})), { parentPresetId: 'missing' }],
    ['no-persona-row', ctxWith(registryWith({ standard: [toolRow('@deepseek-ai/dsh-tool-fs')] })), { parentPresetId: 'standard' }],
  ]
  for (const [reason, ctx, options] of cases) {
    const lease = await prepareConsolidationForkPreset(ctx, options)
    assert.equal(lease.ok, false, reason)
    assert.equal(lease.reason, reason)
    assert.equal(derivedPresetSelection(lease), null)
  }
})

test('a rejected register call keeps the parent preset path', async () => {
  const presets = registryWith({ standard: [personaRow()] }, {
    register: async () => { throw new Error('agent preset standard: row failed') },
  })
  const lease = await prepareConsolidationForkPreset(ctxWith(presets), { parentPresetId: 'standard' })
  assert.equal(lease.ok, false)
  assert.equal(lease.reason, 'register-failed')
  assert.match(lease.error, /row failed/)
})

test('a host whose register returns no disposer is never used twice', async () => {
  const presets = registryWith({ standard: [personaRow()] }, { register: async () => undefined })
  const first = await prepareConsolidationForkPreset(ctxWith(presets), { parentPresetId: 'standard' })
  assert.equal(first.ok, false)
  assert.equal(first.reason, 'no-unregister')
  // 第一次已经往预设表里留了一条脏数据，第二次连注册都不该再试。
  const second = await prepareConsolidationForkPreset(ctxWith(presets), { parentPresetId: 'standard' })
  assert.equal(second.ok, false)
  assert.equal(second.reason, 'host-register-without-disposer')
})

test('a missing lease is a no-op release', async () => {
  assert.equal(await disposeConsolidationForkPreset(null), false)
  assert.equal(await disposeConsolidationForkPreset({}), false)
})
