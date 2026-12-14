import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-turn-tokens-'))
process.env.DSH_HOME = home
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home
const state = await import('../lib/state.js')
const { displayedIds } = await import('./displayed-refs.mjs')
const inject = await import('../lib/inject.js')
const { estTokens } = await import('../lib/budget.js')
const { listDiagnostics } = await import('../lib/diagnostics.js')
const activity = await import('../lib/activity-log.js')
const workers = await import('../lib/worker-pool.js')
const handlers = new Map()
const warns = []
const dispose = inject.registerInjection({ on: (topic, fn) => { handlers.set(topic, fn); return () => {} }, get: () => undefined, logger: { warn: message => warns.push(message) } })
test.after(() => { dispose(); state.flushState(); fs.rmSync(home, { recursive: true, force: true }) })
const textOf = message => (message.content || []).map(block => block.text || '').join('\n')
const memoryMessages = messages => messages.filter(message => message.source?.kind === 'plugin:dsh-memu-memory')
function fixture(id) {
  state.updateSettings({ autoInject: 'smart', injectionTotalTokens: 2000, turnTokens: 640, randomCueChance: 0, habitsInjection: false, midTurnRecall: true, midTurnCooldownMs: 0 })
  const cwd = path.join(home, id)
  const binding = state.ensureSession(id, { cwd, agentPreset: 'coding' })
  state.setSessionBinding(id, { useGlobal: false })
  const index = state.loadPrivateIndex(binding.libraryId)
  index.entries['mem-token-budget'] = { track: 'memory', layer: 'long_term', title: 'deploy staging script', content: 'The deploy staging script lives in tools/deploy.ps1. Run the staging smoke test before deployment.', status: 'active', confidence: 0.9, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
  state.savePrivateIndex(binding.libraryId, index)
  const user = { id: id + '-user', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'where is the deploy staging script' }] }
  const agent = { session: { header: { id, cwd, agentPreset: 'coding', origin: 'user' }, messages: [] } }
  const pre = (messages, turn = 1, step = 1) => handlers.get('agent/pre-step')({ agent, turn, step, signal: { aborted: false } }, async () => ({ kind: 'enter', messages }))
  const emit = event => handlers.get('session/event')(agent.session, event)
  return { id, agent, user, pre, emit }
}
async function accept(f, messages) {
  for (const message of messages) {
    f.agent.session.messages.push(message)
    await f.emit({ type: 'user/message', data: message })
  }
}
const tools = seed => Array.from({ length: 3 }, (_, i) => ({ id: `${seed}-${i}`, role: 'tool', source: { kind: 'tool' }, content: [{ type: 'text', text: 'x'.repeat(150) + seed + i }] }))

test('first-step + guide + two possible mid-turn hints share one total, even with delta-only tool batches', async () => {
  const f = fixture('shared-allowance')
  const first = await f.pre([f.user])
  const initial = memoryMessages(first.messages)
  assert.ok(initial.some(message => textOf(message).includes('<memory-guide')), 'guide marker intact')
  assert.ok(displayedIds(f.id, initial).includes('mem-token-budget'), 'real recalled id retained')
  await accept(f, first.messages)
  const used = initial.reduce((sum, message) => sum + estTokens(textOf(message)), 0)
  assert.equal(inject.injectionTokenDiagnostics(f.id, 1).estimated, used)
  const hint = '[回合中途补充 · 这不是用户新说的话 · 本回合已跑 5 步]\n如果你需要更早的上下文，可以调用 memu_private_recall 按关键词查。'
  const total = used + estTokens(hint) + 1
  state.updateSettings({ injectionTotalTokens: total })
  const mid = await f.pre(tools('a'), 1, 5)
  const hints = memoryMessages(mid.messages)
  assert.equal(hints.length, 1)
  assert.equal(textOf(hints[0]), hint, 'semantic hint card was not cut')
  await accept(f, hints)
  const mid2 = await f.pre(tools('b'), 1, 9)
  assert.equal(memoryMessages(mid2.messages).length, 0, 'second hint cannot spend the first step allowance twice')
  const metrics = inject.injectionTokenDiagnostics(f.id, 1)
  assert.ok(metrics.estimated <= total)
  assert.equal(metrics.admittedEstimated, metrics.estimated)
  const nextTurn = await f.pre(tools('next'), 2, 5)
  assert.equal(memoryMessages(nextTurn.messages).length, 1, 'new host turn gets a fresh budget')
})

test('hint is omitted whole when first-step allowance has only ten tokens left', async () => {
  const f = fixture('hint-no-room')
  const first = await f.pre([f.user])
  await accept(f, first.messages)
  const before = inject.injectionTokenDiagnostics(f.id, 1).estimated
  state.updateSettings({ injectionTotalTokens: before + 10 })
  const mid = await f.pre(tools('no-room'), 1, 5)
  assert.equal(memoryMessages(mid.messages).length, 0)
  assert.equal(inject.injectionTokenDiagnostics(f.id, 1).estimated, before)
  await f.emit({ type: 'compaction/end', data: {} })
  assert.equal(inject.injectionTokenDiagnostics(f.id, 1).estimated, before, 'compaction cannot replenish same-turn allowance')
  state.setSessionBinding(f.id, { domainOverride: 'general' })
  const retry = await f.pre([f.user], 1, 1)
  assert.equal(memoryMessages(retry.messages).length, 0, 'scope change cannot replenish allowance')
  assert.equal(inject.injectionTokenDiagnostics(f.id, 1).estimated, before)
})

test('unadmitted rollback releases reservation and accepted retry remains charged', async () => {
  const f = fixture('reservation-rollback')
  const first = await f.pre([f.user])
  const proposed = inject.injectionTokenDiagnostics(f.id, 1)
  assert.ok(proposed.estimated > 0)
  assert.equal(proposed.admittedEstimated, 0)
  await f.emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'error' } } })
  assert.equal(inject.injectionTokenDiagnostics(f.id, 1).estimated, 0)
  const retry = await f.pre([f.user], 1, 1)
  assert.ok(memoryMessages(retry.messages).length > 0)
  await accept(f, retry.messages)
  const accepted = inject.injectionTokenDiagnostics(f.id, 1).estimated
  await f.emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'error' } } })
  assert.equal(inject.injectionTokenDiagnostics(f.id, 1).estimated, accepted)
  const duplicated = await f.pre([f.user], 1, 1)
  assert.equal(memoryMessages(duplicated.messages).length, 0)
  assert.equal(inject.injectionTokenDiagnostics(f.id, 1).estimated, accepted)
  assert.ok(first.messages.length > 1)
})

test('public request usage produces privacy-safe diagnostics without memory attribution', async () => {
  const f = fixture('usage-observation')
  const out = await f.pre([f.user])
  await accept(f, out.messages)
  await f.emit({ type: 'assistant/message', seq: 100, data: { turn: 1, step: 1, usage: { inputTokens: 1000, cacheReadTokens: 500, cacheWriteTokens: 0, outputTokens: 30 } } })
  const metrics = inject.injectionTokenDiagnostics(f.id, 1)
  assert.equal(metrics.requestUsage.last.promptTokens, 1500)
  assert.equal(metrics.memoryActual, null)
  assert.equal(metrics.calibration, 'unverified')
  await f.emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  const diagnostics = listDiagnostics({ code: 'MEMU_TOKEN_BUDGET' })
  const serialized = JSON.stringify(diagnostics)
  assert.ok(serialized.includes('whole-request'))
  assert.ok(serialized.includes('unverified'))
  const observation = diagnostics.items.find(entry => entry.code === 'MEMU_TOKEN_BUDGET')
  assert.equal(observation.operation, 'accounting')
  assert.equal(observation.context.turn, 1)
  assert.equal(observation.context.estimated, metrics.estimated)
  assert.match(observation.action, /No repair or retry is required/)
  assert.ok(!serialized.includes('tools/deploy.ps1'))
  assert.ok(!serialized.includes('where is the deploy'))
})

test('duplicate session listeners record one token observation and preserve changed usage', async () => {
  const f = fixture('duplicate-budget-observation')
  const out = await f.pre([f.user])
  await accept(f, out.messages)
  const duplicateHandlers = new Map()
  const off = inject.registerInjection({ on: (topic, fn) => { duplicateHandlers.set(topic, fn); return () => {} }, get: () => undefined, logger: { warn () {} } })
  try {
    const end = { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }
    const observations = () => activity.listEvents({ sessionId: f.id, q: '记忆 token 预算观测' })
    await f.emit(end)
    await duplicateHandlers.get('session/event')(f.agent.session, end)
    assert.equal(observations().length, 1, 'unchanged metrics are emitted once across listeners')
    await f.emit({ type: 'assistant/message', seq: 101, data: { turn: 1, usage: { inputTokens: 100, outputTokens: 10 } } })
    await f.emit(end)
    assert.equal(observations().length, 2, 'new request evidence is still reported')
    assert.equal(observations()[0].detail.requestUsage.last.inputTokens, 100)
    assert.equal(observations()[0].detail.admittedEstimated, inject.injectionTokenDiagnostics(f.id, 1).admittedEstimated)
  } finally { off() }
})

test('recordEpochProgress learns complete character windows by domain, ignoring legacy/partial/late data', () => {
  const id = 'worker-factor-integration'
  state.ensureSession(id, { cwd: home, agentPreset: 'coding' })
  const domain = 'factor-integration'
  state.setSessionBinding(id, { domainOverride: domain, workerEpoch: { forkSessionId: 'factor-child', chars: 0, windows: 0, outputFactorDomain: domain } })
  const binding = () => ({ ...state.getSessionBinding(id), sessionId: id })
  const measurement = { serializationErrors: 0, dispatched: { inputChars: 100, estimatedTokens: 30 }, observed: { outputTextChars: 100, toolArgumentsChars: 0, toolResultsChars: 0, estimatedTokens: 30 }, usage: { inputTokens: 1000000, outputTokens: 1, cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null } }
  assert.equal(workers.workerOutputFactor(domain).factor, 3)
  const pending = workers.recordEpochProgress(binding(), { measurement })
  assert.equal(workers.workerOutputFactor(domain).factor, 3, 'progress alone is not a settled sample')
  assert.equal(pending.outputFactorPending.inputChars, 100)
  workers.recordEpochProgress(binding(), { settled: true, progress: false })
  workers.recordEpochProgress(binding(), { settled: true, progress: false })
  assert.equal(workers.workerOutputFactor(domain).factor, 2)
  assert.equal(workers.workerOutputFactor('another-domain').factor, 3)
  workers.recordEpochProgress(binding(), { incrementChars: 100, workerOutputChars: 10000, settled: true })
  workers.recordEpochProgress(binding(), { measurement: { ...measurement, serializationErrors: 1 }, settled: true })
  workers.recordEpochProgress(binding(), { measurement, settled: true, countWindow: false })
  workers.recordEpochProgress(binding(), { measurement, settled: true, timeout: true })
  assert.equal(workers.workerOutputFactor(domain).samples, 1)
  const result = workers.recordEpochProgress(binding(), { measurement: { ...measurement, observed: { ...measurement.observed, outputTextChars: 900 } }, settled: true })
  assert.equal(result.outputFactor.factor, 3, 'mean of clamped 2 and 4')
  assert.equal(result.outputFactor.samples, 2)
  assert.equal(workers.budgetFit({ chars: 0, outputFactorDomain: domain }, 100, { workerEpochCharLimit: 250 }), false)
})
