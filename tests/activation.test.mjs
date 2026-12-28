// The activation line is the only place that answers "is memory actually on" without
// a debugger, and the silent-recall bug would have been visible from it. It was
// written by hand into a doc as an acceptance step nobody could run, because the host
// keeps no log on disk. So the line is asserted here instead: apply() runs against a
// fake context and the message has to match the live settings, not a stale copy.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Context } from '@deepseek-ai/cordis'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-activation-'))
process.env.DSH_MEMU_HOME = home

const plugin = await import('../lib/index.js')
const { ENGINE_VERSION } = await import('../lib/builtin-engine.js')
const state = await import('../lib/state.js')
const { getSettings, getMemoryBackend } = state
const { fakeScheduleService } = await import('./stubs/dsh-schedule.js')

test.after(() => {
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

function fakeCtx() {
  const info = []
  const warn = []
  const tools = []
  const disposers = []
  const handlers = []
  const scope = {
    effect(fn, _label) { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) },
    tools: { register(tool) { tools.push(tool); return () => {} } },
    webServer: { register() { return () => {} } },
    connection: { requestRejection: () => undefined },
    interval() { return 1 },
    // cordis event API: everything this plugin hangs off the agent loop arrives here.
    on(event, handler) { handlers.push({ event, handler }); return () => {} },
  }
  const ctx = {
    ...scope,
    logger: { info: (m) => info.push(m), warn: (m) => warn.push(m) },
    inject(_deps, callback) { callback(scope) },
  }
  return { ctx, info, warn, tools, disposers, handlers }
}

// Retain the registered callback so tests can drive a tick through Cordis.
async function pluginHost(serviceNames, { schedule = null, registry = null } = {}) {
  const ctx = new Context()
  const calls = { timeout: 0, interval: 0, intervalDisposed: 0, intervalCallbacks: [] }
  ctx.provide('tools', { register() { return () => {} } })
  if (schedule) ctx.provide('schedule', schedule)
  if (registry) ctx.provide('workspaceRegistry', registry)
  for (const serviceName of serviceNames) {
    ctx.provide(serviceName, {
      timeout() { calls.timeout += 1; return () => {} },
      interval(callback) { calls.interval += 1; calls.intervalCallbacks.push(callback); return () => { calls.intervalDisposed += 1 } },
    })
  }
  ctx.mixin(serviceNames[0], ['timeout', 'interval'])
  const fiber = ctx.plugin(plugin)
  await fiber
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
  return { ctx, fiber, calls }
}

const LOADED = /^dsh-memu-memory: loaded \(engine (\S+)\) backend=(\S+) autoInject=(\S+) anchorTokens=(\d+) turnTokens=(\d+) mustRememberCap=(\d+) unpinBudget=(\d+)$/

test('the activation line reports the live configuration', () => {
  const { ctx, info, warn } = fakeCtx()
  plugin.apply(ctx)
  const line = info.find((message) => message.startsWith('dsh-memu-memory: loaded'))
  assert.ok(line, 'apply() must log the activation line')
  const match = LOADED.exec(line)
  assert.ok(match, 'the line must keep the shape the docs promise: ' + line)

  const settings = getSettings()
  assert.equal(match[1], ENGINE_VERSION, 'the engine version must be the one the code expects')
  assert.equal(match[2], getMemoryBackend(), 'the backend must be the live one')
  assert.equal(match[3], settings.autoInject)
  assert.equal(Number(match[4]), settings.anchorTokens, 'the budget is config, not a hard-coded number')
  assert.equal(Number(match[5]), settings.turnTokens)
  assert.equal(Number(match[6]), settings.mustRememberCap)
  assert.equal(Number(match[7]), settings.unpinBudgetPerSession)
  assert.equal(warn.filter((m) => m.includes('startup summary failed')).length, 0, 'the summary must not fall back to a warning')
})

test('a changed budget shows up in the next activation', async () => {
  const state = await import('../lib/state.js')
  state.updateSettings({ anchorTokens: 512, turnTokens: 320, mustRememberCap: 7 })
  try {
    const { ctx, info } = fakeCtx()
    plugin.apply(ctx)
    const match = LOADED.exec(info.find((message) => message.startsWith('dsh-memu-memory: loaded')))
    assert.equal(Number(match[4]), 512, 'the line reads the setting, so a tuning change is visible in the log')
    assert.equal(Number(match[5]), 320)
    assert.equal(Number(match[6]), 7)
  } finally {
    state.updateSettings({ anchorTokens: 800, turnTokens: 800, mustRememberCap: 12 })
  }
})

test('a second apply() on the same context warns instead of registering twice', () => {
  const { ctx, tools, warn } = fakeCtx()
  plugin.apply(ctx)
  const first = tools.length
  const infoAfterFirst = warn.length
  plugin.apply(ctx)
  assert.equal(tools.length, first, 'tools must not be registered twice')
  assert.ok(warn.slice(infoAfterFirst).some((m) => /already ran/.test(m)), 'the guard must say so')
})

test('the host timer binding accepts std:timer and the legacy timer name once', async () => {
  assert.deepEqual(plugin.inject, ['tools'], 'static injection must not require either timer service name')
  for (const service of ['std:timer', 'timer']) {
    const host = await pluginHost([service])
    assert.ok(host.calls.timeout > 0, `${service} must back delayed startup`)
    assert.equal(host.calls.interval, 1, `${service} must back exactly one cycle sweep`)
    await host.ctx.fiber.dispose()
    assert.equal(host.calls.intervalDisposed, 1, 'the bound timer scope owns cycle cleanup')
  }

  const both = await pluginHost(['std:timer', 'timer'])
  assert.equal(both.calls.interval, 1, 'a host exposing both names must still register one cycle sweep')
  await both.ctx.fiber.dispose()
  assert.equal(both.calls.intervalDisposed, 1)
})

// A direct pass call would miss a timer scope that hides host services from the sweep.
test('the real cycle tick reaches host services through both timer generations', async () => {
  const original = state.getSettings()
  try {
    state.updateSettings({
      salientWake: 'schedule', salientWakeHour: '09:00', salientWakeTimeZone: 'UTC',
      sleepConsolidation: false, autoCurateEveryHours: 0,
    })
    const cwd = path.join(home, 'cycle-project')
    const binding = state.ensureSession('cycle-context-session', { cwd, agentPreset: 'coding' })
    state.setSessionBinding('cycle-context-session', { useLibrary: true, useGlobal: false })
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)
    const index = state.loadPrivateIndex(binding.libraryId)
    index.entries['cycle-context-remember'] = {
      track: 'memory', layer: 'long_term', title: '明天要交的稿', content: 'body never reaches the prompt',
      status: 'active', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      salientDate: tomorrow,
    }
    state.savePrivateIndex(binding.libraryId, index)
    assert.equal(state.effectiveScope(state.getSessionBinding('cycle-context-session')).useLibrary, true)

    for (const service of ['std:timer', 'timer']) {
      const schedule = fakeScheduleService()
      let registryListCalls = 0
      const registry = { list() { registryListCalls += 1; return [{ path: cwd }] } }
      const host = await pluginHost([service], { schedule, registry })
      try {
        assert.equal(host.calls.interval, 1, `${service} must own exactly one cycle sweep`)
        assert.equal(host.calls.intervalCallbacks.length, 1)
        host.calls.intervalCallbacks[0]()
        const tomorrowTitle = `memu:due:cycle-context-session:${tomorrow}`
        const deadline = Date.now() + 5000
        while (Date.now() < deadline && !schedule.calls.create.some((call) => call.title === tomorrowTitle)) {
          await new Promise((resolve) => setTimeout(resolve, 25))
        }
        assert.ok(registryListCalls > 0, 'the tick must read the workspace registry through the real context')
        // Before 09:00 UTC the same date can also create a preview for today.
        const tomorrowCalls = schedule.calls.create.filter((call) => call.title === tomorrowTitle)
        assert.equal(tomorrowCalls.length, 1, 'the tick must schedule the bound session for tomorrow exactly once')
        for (const call of schedule.calls.create) {
          assert.deepEqual(call.target, { kind: 'session', sessionId: 'cycle-context-session' })
        }
        const task = tomorrowCalls[0]
        assert.deepEqual(task.timing, { kind: 'at', at: { date: tomorrow, time: '09:00:00', time_zone: 'UTC' } })
        assert.match(task.prompt, /^\[dsh-memu-memory 日期提醒\]/)
        assert.ok(task.prompt.includes('明天要交的稿'))
        assert.ok(!task.prompt.includes('body never reaches the prompt'))
      } finally {
        await host.fiber.dispose()
      }
      assert.equal(host.calls.intervalDisposed, 1, `${service} must dispose its cycle sweep on unload`)
    }
  } finally {
    state.updateSettings({
      salientWake: original.salientWake, salientWakeHour: original.salientWakeHour,
      salientWakeTimeZone: original.salientWakeTimeZone,
      sleepConsolidation: original.sleepConsolidation, autoCurateEveryHours: original.autoCurateEveryHours,
    })
    try { state.deleteSessionBinding('cycle-context-session') } catch {}
  }
})

test('registerCycle keeps the legacy single-argument call working', async () => {
  const { registerCycle } = await import('../lib/cycle.js')
  const callbacks = []
  let disposed = 0
  const ctx = {
    interval(callback) { callbacks.push(callback); return () => { disposed += 1 } },
    get() { return undefined },
  }
  const dispose = registerCycle(ctx)
  try {
    assert.equal(callbacks.length, 1, 'the legacy call still arms one sweep')
  } finally {
    dispose()
  }
  assert.equal(disposed, 1, 'the legacy disposer still tears the sweep down')
})
