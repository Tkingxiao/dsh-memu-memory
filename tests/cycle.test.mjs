import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-cycle-'))
process.env.DSH_MEMU_HOME = home

const state = await import('../lib/state.js')
const cycle = await import('../lib/cycle.js')
// These lifecycle fixtures use short idle periods to exercise dispatch and cleanup.
state.updateSettings({ activeMemoryStarvationMinutes: 15, activeMemoryCooldownMinutes: 0 })

test.after(() => {
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

// A ctx stand-in for a host that can read a transcript and fork it. Consolidation
// never asks `agents.get` for anything any more, so the recorder counts both sides:
// followups handed to the user's own live agent (must stay 0) and followups handed
// to a scratch fork (must be 1 per consolidated session).
function fakeCtx({ live = [], forkable = null, gone = [], archived = [], transcript = null, parentOptions = { provider: 'test-provider', model: 'test-model' }, turnReason = { kind: 'completed' } } = {}) {
  const liveSet = new Set(live)
  const forkSet = new Set(forkable || live)
  const goneSet = new Set(gone)
  const archivedSet = new Set(archived)
  const created = []
  const disposed = []
  const liveFollowups = []
  const forkFollowups = []
  const seeds = []
  const sessionHandlers = []
  // A transcript that actually contains a person: the value gate reads it before a
  // fork exists, so a fixture with bare `{seq}` markers would be judged empty.
  const events = transcript || [
    { seq: 0, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '帮我看一下这个插件为什么空闲整理从来没跑过，日志里只有 skip 一行' }] } },
    { seq: 1, type: 'assistant/message', data: { message: { content: [{ type: 'tool-call', name: 'read', arguments: '{}' }] } } },
  ]
  const ctx = {
    created, disposed, liveFollowups, forkFollowups, seeds,
    on: (name, handler) => {
      if (name !== 'session/event') return () => {}
      sessionHandlers.push(handler)
      return () => {
        const index = sessionHandlers.indexOf(handler)
        if (index >= 0) sessionHandlers.splice(index, 1)
      }
    },
    get: (name) => {
      if (name === 'workspaceRegistry') return { archivedSessionIds: [...archivedSet] }
      if (name === 'agents') {
        return {
          get: (id) => (liveSet.has(id)
            ? { followup: (message) => liveFollowups.push({ id, message }), options: parentOptions }
            : undefined),
          create: async (spec) => {
            created.push(spec)
            seeds.push(spec.seed)
            const childSession = { id: spec.sessionId }
            return {
              agent: {
                session: childSession,
                followup: (message) => {
                  forkFollowups.push({ child: spec.sessionId, message })
                  const proof = { version: 1, jobId: state.getSessionBinding(spec.sessionId).jobId, snapshotHash: state.getSessionBinding(spec.sessionId).snapshotHash, status: 'completed', outcome: 'no_value', checkedRange: { fromSeq: 0, throughSeq: events.at(-1).seq }, createdIds: [], updatedIds: [], heldIds: [] }
                  const tick = String.fromCharCode(96).repeat(3)
                  for (const handler of sessionHandlers) {
                    handler(childSession, { type: 'assistant/message', seq: 99, data: { message: { content: [{ type: 'text', text: tick + 'memu-consolidation-receipt\n' + JSON.stringify(proof) + '\n' + tick }] } } })
                    handler(childSession, { type: 'turn/end', seq: 100, data: { turn: 1, reason: turnReason } })
                  }
                },
                whenIdle: async () => {},
              },
              dispose: async () => { disposed.push(spec.sessionId) },
            }
          },
        }
      }
      if (name === 'sessionQuery') {
        return {
          readSession: async (id) => {
            if (goneSet.has(id)) throw new Error(`session "${id}" not found`)
            return forkSet.has(id) ? { events, session: { cwd: path.join(home, 'p'), agentPreset: 'rp' } } : { events: [] }
          },
        }
      }
      return undefined
    },
  }
  return ctx
}

function touchAgo(sessionId, minutesAgo) {
  state.setSessionBinding(sessionId, { lastTurnAt: new Date(Date.now() - minutesAgo * 60_000).toISOString() })
}

test('sleep pass does nothing unless it is turned on', async () => {
  // Fresh installs now default this on, so turn it off explicitly to test the
  // disabled branch without depending on the default.
  state.updateSettings({ sleepConsolidation: false })
  const binding = state.ensureSession('cycle-off', { cwd: path.join(home, 'p-off'), agentPreset: 'rp' })
  touchAgo('cycle-off', 120)
  const out = await cycle.runSleepPass(fakeCtx({ live: ['cycle-off'] }))
  assert.equal(out.skipped, 'disabled')
  assert.equal(state.getLastSleepAt('cycle-off'), null)
})

test('an idle live session is consolidated in a fork, never in its own chat', async () => {
  state.updateSettings({ sleepConsolidation: true, sleepAfterIdleMinutes: 10 })
  const binding = state.ensureSession('cycle-idle', { cwd: path.join(home, 'p-idle'), agentPreset: 'rp' })
  touchAgo('cycle-idle', 30)

  const ctx = fakeCtx({ live: ['cycle-idle'] })
  const first = await cycle.runSleepPass(ctx)
  assert.equal(first.ran, 1)
  assert.ok(state.getLastSleepAt('cycle-idle'))

  // The reason this whole path exists: a consolidation prompt queued on the chat
  // the user is looking at shows up as a pending draft above the composer and then
  // lives in that transcript forever. The live agent must never be handed one.
  assert.equal(ctx.liveFollowups.length, 0, 'the live session must not get a queued draft')
  assert.equal(ctx.created.length, 1, 'exactly one scratch fork')
  assert.equal(ctx.forkFollowups.length, 1, 'the fork is what carries the work')
  assert.equal(ctx.disposed.length, 1, 'the fork is thrown away afterwards')
  const child = ctx.created[0].sessionId
  assert.match(child, /^memu-consolidate-/)
  assert.equal(ctx.created[0].meta.origin, 'subagent', 'a subagent fork stays out of the window list and the injection path')
  assert.equal(ctx.created[0].meta.parentSession, 'cycle-idle')
  assert.equal(ctx.seeds[0].lastSeq, 1, 'the seed is the parent transcript')
  assert.equal(state.getSessionBinding(child), null, 'worker binding is removed after disposal')

  const second = await cycle.runSleepPass(fakeCtx({ live: ['cycle-idle'] }))
  assert.equal(second.ran, 0)
  assert.equal(second.skipped, undefined)
})

test('a session that was not idle long enough is left alone', async () => {
  state.updateSettings({ sleepConsolidation: true, sleepAfterIdleMinutes: 30 })
  state.ensureSession('cycle-recent', { cwd: path.join(home, 'p-recent'), agentPreset: 'rp' })
  touchAgo('cycle-recent', 2)
  const out = await cycle.runSleepPass(fakeCtx({ live: ['cycle-recent'] }))
  assert.equal(out.ran, 0)
  assert.equal(state.getLastSleepAt('cycle-recent'), null)
})

test('an unreadable transcript backs off without claiming a completed sleep', async () => {
  state.updateSettings({ sleepConsolidation: true, sleepAfterIdleMinutes: 5 })
  state.ensureSession('cycle-dead', { cwd: path.join(home, 'p-dead'), agentPreset: 'rp' })
  touchAgo('cycle-dead', 60)
  const logs = []
  await cycle.runSleepPass({ get: () => undefined }, { log: (m) => logs.push(m) })
  assert.equal(state.getLastSleepAt('cycle-dead'), null)
  const failed = state.getSessionBinding('cycle-dead')
  assert.ok(Date.parse(failed.sleepRetryAt) > Date.now())
  assert.equal(failed.sleepAttempts, 1)
  await cycle.runSleepPass({ get: () => undefined })
  assert.equal(state.getSessionBinding('cycle-dead').sleepAttempts, 1, 'backoff suppresses immediate retries')
  assert.ok(logs.some((m) => /consolidation skipped for cycle-dead/.test(m)), 'skip logged: ' + logs.join(' | '))
  state.setSessionBinding('cycle-dead', { sleepRetryAt: new Date(0).toISOString() })
  await cycle.runSleepPass(fakeCtx({ live: ['cycle-dead'] }))
  assert.ok(state.getLastSleepAt('cycle-dead'), 'a recovered host retries without another user turn')
  assert.equal(state.getSessionBinding('cycle-dead').lastSleepError, null)
})

test('a fork that cannot be created is logged, not dropped silently', async () => {
  state.updateSettings({ sleepConsolidation: true, sleepAfterIdleMinutes: 5 })
  state.ensureSession('cycle-hist', { cwd: path.join(home, 'p-hist'), agentPreset: 'rp' })
  touchAgo('cycle-hist', 60)
  const logs = []
  const ctx = {
    get: (name) => {
      if (name === 'sessionQuery') return { readSession: async () => ({ events: [
        { seq: 0, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '这个 fork 一直建不起来，帮我看下为什么，日志里只有 skipped 一行' }] } },
      ], session: {} }) }
      if (name === 'agents') return {
        get: () => ({ options: { provider: 'test-provider', model: 'test-model' } }),
        create: async () => { throw new Error('no fork in test env') },
      }
      return undefined
    },
  }
  await cycle.runSleepPass(ctx, { log: (m) => logs.push(m) })
  assert.ok(logs.some((m) => /consolidation skipped for cycle-hist: .*no fork in test env/.test(m)), 'attempt logged: ' + logs.join(' | '))
  assert.equal(state.getLastSleepAt('cycle-hist'), null)
  assert.match(state.getSessionBinding('cycle-hist').lastSleepError, /no fork/)
})

test('a fork whose turn errors is backed off, not marked asleep', async () => {
  state.updateSettings({ sleepConsolidation: true, sleepAfterIdleMinutes: 5 })
  state.ensureSession('cycle-fork-error', { cwd: path.join(home, 'p-fork-error'), agentPreset: 'rp' })
  touchAgo('cycle-fork-error', 60)
  const out = await cycle.runSleepPass(fakeCtx({
    live: ['cycle-fork-error'],
    turnReason: { kind: 'error', error: { message: 'prompt variable "{{model}}" has no value' } },
  }))
  assert.equal(out.ran, 0)
  assert.equal(state.getLastSleepAt('cycle-fork-error'), null, 'a failed turn is still unslept')
  const failed = state.getSessionBinding('cycle-fork-error')
  assert.equal(failed.sleepAttempts, 1)
  assert.match(failed.lastSleepError, /fork turn ended error/)
  assert.ok(Date.parse(failed.sleepRetryAt) > Date.now(), 'the scheduler backs off instead of losing the work')
})

test('a turn newer than the last sleep makes the session eligible again', async () => {
  state.updateSettings({ sleepConsolidation: true, sleepAfterIdleMinutes: 5 })
  state.ensureSession('cycle-again', { cwd: path.join(home, 'p-again'), agentPreset: 'rp' })
  // Slept 40 minutes ago, then the conversation continued 15 minutes ago: the
  // earlier sleep is stale and a new one is due.
  state.setLastSleepAt('cycle-again', new Date(Date.now() - 40 * 60_000).toISOString())
  touchAgo('cycle-again', 15)

  const out = await cycle.runSleepPass(fakeCtx({ live: ['cycle-again'] }))
  assert.equal(out.ran, 1)
  assert.ok(Date.parse(state.getLastSleepAt('cycle-again')) > Date.parse(new Date(Date.now() - 15 * 60_000).toISOString()) - 60_000)
})

test('a conversation the host says is gone is marked once and never retried', async () => {
  state.updateSettings({ sleepConsolidation: true, sleepAfterIdleMinutes: 5 })
  state.ensureSession('cycle-ghost', { cwd: path.join(home, 'p-ghost'), agentPreset: 'rp' })
  touchAgo('cycle-ghost', 120)
  const logs = []
  const out = await cycle.runSleepPass(fakeCtx({ live: ['cycle-ghost'], gone: ['cycle-ghost'] }), { log: (m) => logs.push(m) })
  assert.equal(out.ran, 0)
  const binding = state.getSessionBinding('cycle-ghost')
  assert.equal(binding.sessionGone, true, 'the mark is what stops the hourly retry')
  assert.equal(binding.sleepAttempts, 0, 'a deleted session is not a transient failure')
  assert.equal(binding.sleepRetryAt, null, 'nothing to retry later')
  assert.equal(binding.lastSleepError, null, 'a deleted session must not keep pinning diagnostics degraded')
  assert.ok(logs.some((m) => /no longer exists/.test(m)), 'explained once: ' + logs.join(' | '))
  const quiet = await cycle.runSleepPass(fakeCtx({ live: ['cycle-ghost'] }))
  assert.equal(quiet.ran, 0, 'the next sweep does not consolidate a deleted session again')
})

test('a session whose folder disabled private memory clears stale failure instead of retrying', async () => {
  state.updateSettings({ sleepConsolidation: true, sleepAfterIdleMinutes: 5 })
  const cwd = path.join(home, 'p-policy')
  state.setWorkspacePolicy(cwd, { useLibrary: false })
  state.ensureSession('cycle-policy-off', { cwd, agentPreset: 'rp' })
  touchAgo('cycle-policy-off', 60)
  state.setSessionBinding('cycle-policy-off', {
    lastSleepError: 'private memory is disabled for this session or folder', sleepAttempts: 2,
  })
  const ctx = fakeCtx({ live: ['cycle-policy-off'] })
  const out = await cycle.runSleepPass(ctx)
  assert.equal(out.ran, 0)
  assert.equal(ctx.created.length, 0, 'policy-off must not create a fork or retry hourly')
  const binding = state.getSessionBinding('cycle-policy-off')
  assert.equal(binding.lastSleepError, null)
  assert.equal(binding.sleepAttempts, 0)
  assert.ok(state.getLastSleepAt('cycle-policy-off'), 'the policy skip advances the covered point')
})

test('an archived session clears stale sleep failure instead of pinning diagnostics degraded', async () => {
  state.updateSettings({ sleepConsolidation: true, sleepAfterIdleMinutes: 5 })
  state.ensureSession('cycle-archived', { cwd: path.join(home, 'p-archived'), agentPreset: 'rp' })
  touchAgo('cycle-archived', 60)
  state.setSessionBinding('cycle-archived', {
    lastSleepError: 'session is archived; unarchive it before consolidating',
    sleepRetryAt: new Date().toISOString(), sleepAttempts: 2,
  })
  const ctx = fakeCtx({ live: ['cycle-archived'], archived: ['cycle-archived'] })
  const out = await cycle.runSleepPass(ctx)
  assert.equal(out.ran, 0)
  assert.equal(ctx.created.length, 0, 'an archived session must not fork')
  const binding = state.getSessionBinding('cycle-archived')
  assert.equal(binding.lastSleepError, null)
  assert.equal(binding.sleepRetryAt, null)
  assert.equal(binding.sleepAttempts, 0)
})

test('a policy greeting skip does not claim a completed worker check', async () => {
  state.updateSettings({ sleepConsolidation: true, sleepAfterIdleMinutes: 5 })
  state.ensureSession('cycle-smalltalk', { cwd: path.join(home, 'p-small'), agentPreset: 'rp' })
  touchAgo('cycle-smalltalk', 20)
  const ctx = fakeCtx({ live: ['cycle-smalltalk'], transcript: [
    { seq: 0, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '谢谢' }] } },
    { seq: 1, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '不客气' }] } } },
  ] })
  const out = await cycle.runSleepPass(ctx)
  assert.equal(out.ran, 0, 'a policy skip is not a verified worker receipt')
  assert.equal(ctx.created.length, 0, 'no fork for small talk')
  assert.ok(state.getLastSleepAt('cycle-smalltalk'), 'a terminal skip is recorded so the same greetings are not re-read every sweep')
})

test('auto curation stays off unless an interval is set', async () => {
  const out = await cycle.runCurationPass(fakeCtx({ live: ['cycle-idle'] }))
  assert.equal(out.skipped, 'disabled')
})

test('auto curation waits for a live parent and does not advance the schedule', async () => {
  state.updateSettings({ autoCurateEveryHours: 1, autoCurateSessionLimit: 5 })
  state.setCycleState({ lastCurateAt: null })
  state.ensureSession('cycle-curate', { cwd: path.join(home, 'p-curate'), agentPreset: 'rp' })
  touchAgo('cycle-curate', 5)

  const out = await cycle.runCurationPass(fakeCtx({ live: [] }))
  assert.equal(out.skipped, 'no-live-parent')
  assert.equal(out.ran, 0)
  assert.ok(!state.getCycleState().lastCurateAt, 'a run that never started must not reschedule')
})

function quietOtherSessions() {
  const saved = state.listSessionBindings().map((b) => ({ id: b.sessionId, lastTurnAt: b.lastTurnAt }))
  for (const b of saved) state.setSessionBinding(b.id, { lastTurnAt: new Date(Date.now() - 24 * 3_600_000).toISOString() })
  return () => { for (const b of saved) state.setSessionBinding(b.id, { lastTurnAt: b.lastTurnAt }) }
}

test('auto curation never selects a conversation already marked gone', async () => {
  state.updateSettings({ autoCurateEveryHours: 1, autoCurateSessionLimit: 30 })
  const restore = quietOtherSessions()
  try {
    for (const id of ['cycle-curation-live', 'cycle-curation-gone']) {
      state.ensureSession(id, { cwd: path.join(home, 'p-' + id), agentPreset: 'rp' })
      state.setSessionBinding(id, { lastTurnAt: new Date(Date.now() - 3_600_000).toISOString() })
    }
    state.setSessionBinding('cycle-curation-gone', { sessionGone: true })
    state.setCycleState({ lastCurateAt: new Date(Date.now() - 2 * 3_600_000).toISOString(), lastCurateJob: null, curationRetryAt: null })
    const started = []
    const out = await cycle.runCurationPass(fakeCtx({ live: ['cycle-curation-live'] }), {
      start: async (_ctx, args) => { started.push(args); return { id: 'test-curation-job' } },
    })
    assert.equal(out.ran, 1)
    assert.equal(started.length, 1)
    assert.deepEqual(started[0].sessionIds, ['cycle-curation-live'])
  } finally {
    for (const id of ['cycle-curation-live', 'cycle-curation-gone']) state.setSessionBinding(id, { lastTurnAt: new Date(Date.now() - 24 * 3_600_000).toISOString() })
    restore()
    state.setCycleState({ lastCurateJob: null, curationRetryAt: null })
  }
})

test('auto curation advances the schedule only after the job succeeds', async () => {
  state.updateSettings({ autoCurateEveryHours: 1, autoCurateSessionLimit: 30 })
  const restore = quietOtherSessions()
  try {
    state.ensureSession('cycle-curation-settle', { cwd: path.join(home, 'p-curation-settle'), agentPreset: 'rp' })
    state.setSessionBinding('cycle-curation-settle', { lastTurnAt: new Date(Date.now() - 3_600_000).toISOString() })
    const prior = new Date(Date.now() - 2 * 3_600_000).toISOString()
    state.setCycleState({ lastCurateAt: prior, lastCurateJob: null, curationRetryAt: null, lastCurateError: null })
    const now = Date.now()
    let pending = null
    const started = await cycle.runCurationPass(fakeCtx({ live: ['cycle-curation-settle'] }), {
      now,
      start: async (_ctx, args) => { pending = args; return { id: 'job-settle-test' } },
    })
    assert.equal(started.ran, 1)
    assert.equal(state.getCycleState().lastCurateAt, prior, 'starting a job must not mark it done')
    pending.onSettled({ ok: true, job: { id: 'job-settle-test' } })
    assert.equal(state.getCycleState().lastCurateAt, new Date(now).toISOString())

    state.setCycleState({ lastCurateAt: prior, lastCurateJob: null, curationRetryAt: null })
    const failed = await cycle.runCurationPass(fakeCtx({ live: ['cycle-curation-settle'] }), {
      now: now + 1000,
      start: async (_ctx, args) => { pending = args; return { id: 'job-fail-test' } },
    })
    assert.equal(failed.ran, 1)
    pending.onSettled({ ok: false, aborted: false, error: 'provider down', job: { id: 'job-fail-test' } })
    assert.equal(state.getCycleState().lastCurateAt, prior, 'a failed job leaves the schedule where it was')
    assert.ok(Date.parse(state.getCycleState().curationRetryAt) > now)
  } finally {
    state.setSessionBinding('cycle-curation-settle', { lastTurnAt: new Date(Date.now() - 24 * 3_600_000).toISOString() })
    restore()
    state.setCycleState({ lastCurateJob: null, curationRetryAt: null, lastCurateError: null })
  }
})

function registryCtx(paths) {
  return {
    get: (name) => (name === 'workspaceRegistry' ? { list: () => paths.map((p) => ({ path: p })) } : undefined),
  }
}

test('a library is archived only when its workspace leaves the DSH registry', () => {
  const lib = state.createLibrary({ name: 'cycle-ws', cwd: '/work/cycle-ws' })
  assert.ok(state.listLibraries().some((l) => l.id === lib.id), 'starts active')

  // Registered: this library must not be touched (other leftovers from earlier
  // tests may legitimately archive in the same sweep, so assert only about ours).
  const stillThere = cycle.runLibraryHousekeeping(registryCtx(['/work/cycle-ws', '/work/other']))
  assert.ok(!stillThere.archived.includes(lib.id))

  // Unregistered (but still on disk): archived.
  const removed = cycle.runLibraryHousekeeping(registryCtx(['/work/other']))
  assert.ok(removed.archived.includes(lib.id), 'library should archive when its workspace is unregistered')
  assert.ok(state.listArchivedLibraries().map((l) => l.id).includes(lib.id))
  assert.ok(state.listLibraries().every((l) => l.id !== lib.id), 'archived libraries leave the active list')
})

test('an absent or empty registry archives nothing (fail-open)', () => {
  const lib = state.createLibrary({ name: 'cycle-safe', cwd: '/work/cycle-safe' })
  // No workspaceRegistry service at all.
  const noService = cycle.runLibraryHousekeeping({ get: () => undefined })
  assert.deepEqual(noService.archived, [])
  assert.deepEqual(noService.revived, [])
  // Registry present but empty — a fresh install must not wipe the library list.
  const empty = cycle.runLibraryHousekeeping(registryCtx([]))
  assert.deepEqual(empty.archived, [])
  assert.ok(state.getLibrary(lib.id))
})

test('a workspace coming back revives its library', () => {
  const lib = state.createLibrary({ name: 'cycle-revive', cwd: '/work/cycle-revive' })
  cycle.runLibraryHousekeeping(registryCtx(['/work/other']))
  assert.ok(state.listArchivedLibraries().some((l) => l.id === lib.id), 'should have been archived')
  const back = cycle.runLibraryHousekeeping(registryCtx(['/work/cycle-revive']))
  assert.ok(back.revived.includes(lib.id))
  assert.ok(state.listLibraries().some((l) => l.id === lib.id), 'should be active again')
})

test('archived libraries are kept forever unless an age is set', () => {
  const lib = state.createLibrary({ name: 'cycle-keep', cwd: '/work/cycle-keep' })
  state.archiveLibrary(lib.id)
  state.updateSettings({ purgeArchivedAfterDays: 0 })
  const manual = cycle.runLibraryHousekeeping(registryCtx(['/work/somewhere-else']))
  assert.deepEqual(manual.purged, [])
  assert.ok(state.getLibrary(lib.id), 'manual mode must not delete')

  // Now make it old and turn on purging.
  const st = state.loadState()
  st.libraries[lib.id].archivedAt = new Date(Date.now() - 40 * 86_400_000).toISOString()
  state.saveState(st)
  state.updateSettings({ purgeArchivedAfterDays: 30 })
  const purged = cycle.runLibraryHousekeeping(registryCtx(['/work/somewhere-else']))
  assert.deepEqual(purged.purged, [])
  assert.ok(purged.purgeCandidates.includes(lib.id))
  assert.ok(state.getLibrary(lib.id), 'age produces a review candidate, never an automatic library deletion')
})

test('deleting an un-archived library is refused', () => {
  const lib = state.createLibrary({ name: 'cycle-nodelete', cwd: '/work/cycle-nodelete' })
  const result = state.deleteLibrary(lib.id)
  assert.equal(result.ok, false)
  assert.match(result.error, /archive the library before deleting/)
  assert.ok(state.getLibrary(lib.id))
})

test('auto curation is not due yet', async () => {
  state.updateSettings({ autoCurateEveryHours: 6 })
  state.setCycleState({ lastCurateAt: new Date().toISOString() })
  const out = await cycle.runCurationPass(fakeCtx({ live: ['cycle-curate'] }))
  assert.equal(out.skipped, 'not-due')
})
test('a thin turn shortly after a consolidation waits for real evidence', async () => {
  state.updateSettings({ sleepConsolidation: true, sleepAfterIdleMinutes: 3 })
  state.ensureSession('cycle-cooldown', { cwd: path.join(home, 'p-cooldown'), agentPreset: 'rp' })
  // 刚整理过（20 分钟前），5 分钟前只补了一句很短的话：再 fork 一次要把整段转录
  // 重新种进去，纯粹浪费 token。评分门槛会把它压到饥饿阈值之后。
  state.setSessionBinding('cycle-cooldown', { lastTurnAt: new Date(Date.now() - 5 * 60_000).toISOString() })
  state.setLastSleepAt('cycle-cooldown', new Date(Date.now() - 20 * 60_000).toISOString())
  const ctx = fakeCtx({ live: ['cycle-cooldown'] })
  const out = await cycle.runSleepPass(ctx)
  assert.equal(out.ran, 0)
  assert.equal(ctx.created.length, 0, 'a thin follow-up must not buy another full-transcript fork')
  // 收尾：把它标记为已睡，避免候选泄漏到后续用例。
  state.setLastSleepAt('cycle-cooldown', new Date().toISOString())
})

test('a session that just injected memory is left alone by the idle sweep', async () => {
  state.updateSettings({ sleepConsolidation: true, sleepAfterIdleMinutes: 3 })
  state.ensureSession('cycle-recall', { cwd: path.join(home, 'p-recall'), agentPreset: 'rp' })
  state.setSessionBinding('cycle-recall', {
    // 空闲已过饥饿阈值，按评分本会 fork；但 5 分钟前刚注入了记忆，抑制优先。
    lastTurnAt: new Date(Date.now() - 20 * 60_000).toISOString(),
    lastInjectedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
  })
  const ctx = fakeCtx({ live: ['cycle-recall'] })
  const out = await cycle.runSleepPass(ctx)
  assert.equal(out.ran, 0)
  assert.equal(ctx.created.length, 0, 'a session with fresh memory context does not need a fork')
  state.setLastSleepAt('cycle-recall', new Date().toISOString())
})

// H5: a missing file is not the host saying the conversation was deleted.
// captureSessionSnapshot marks a failed read retryable on purpose ("读失败，可重试"),
// but the bare word ENOENT in isGoneSessionError used to turn that into sessionGone —
// and the sweep skips a marked session until some later human message clears it.
test('a transcript that cannot be read is retried, not marked as a deleted conversation', async () => {
  state.updateSettings({ sleepConsolidation: true, sleepAfterIdleMinutes: 5 })
  state.ensureSession('cycle-enoent', { cwd: path.join(home, 'p-enoent'), agentPreset: 'rp' })
  // 6 minutes: still idle under the 5-minute threshold, but the sweep takes the two
  // newest candidates and this file shares one state directory across its tests.
  touchAgo('cycle-enoent', 6)
  const logs = []
  const ctx = {
    get: (name) => {
      if (name === 'sessionQuery') {
        return {
          readSession: async () => {
            const error = new Error("ENOENT: no such file or directory, open 'D:/home/sessions/cycle-enoent/log.jsonl'")
            error.code = 'ENOENT'
            throw error
          },
        }
      }
      if (name === 'agents') {
        return { get: () => ({}), create: async () => { throw new Error('a session that cannot be read must not be forked') } }
      }
      return undefined
    },
  }
  await cycle.runSleepPass(ctx, { log: (message) => logs.push(message), limit: 10 })
  const binding = state.getSessionBinding('cycle-enoent')
  assert.ok(!binding.sessionGone, 'a transient read failure is not the host reporting a deletion')
  assert.equal(binding.sleepAttempts, 1, 'it backs off like any other failure')
  assert.ok(Date.parse(binding.sleepRetryAt) > Date.now(), 'it is retried later')
  assert.match(binding.lastSleepError, /ENOENT/)
  assert.ok(logs.some((message) => /consolidation skipped for cycle-enoent/.test(message)), 'stated once: ' + logs.join(' | '))
  assert.equal(state.getLastSleepAt('cycle-enoent'), null, 'nothing was consolidated, so nothing is marked asleep')
})

test('only the host saying the conversation is gone counts as deleted', () => {
  assert.equal(cycle.isGoneSessionError('session "abc" not found'), true)
  assert.equal(cycle.isGoneSessionError('no such session: abc'), true)
  assert.equal(cycle.isGoneSessionError('this session does not exist any more'), true)
  assert.equal(cycle.isGoneSessionError("ENOENT: no such file or directory, open 'D:/x/log.jsonl'"), false)
  assert.equal(cycle.isGoneSessionError('EACCES: permission denied, open D:/x'), false)
})
// ---------------------------------------------------------------- 归档 vs 在用

// 未注册的工作区路径不应影响绑定会话继续使用库；这里将该时序压成三轮 sweep。

test('a library bound to a live conversation is never archived for an unregistered scope', () => {
  const cwd = path.join(home, 'im-in-use')
  state.ensureSession('cycle-im', { cwd })
  const binding = state.getSessionBinding('cycle-im')
  const libId = binding.libraryId
  assert.ok(libId, 'the session created a library')

  const first = cycle.runLibraryHousekeeping(registryCtx(['/work/unrelated']))
  assert.ok(!first.archived.includes(libId), 'an in-use library must not be archived')
  assert.ok(first.skippedInUse.includes(libId), 'the sweep must report why it skipped')
  assert.ok(state.listLibraries().some((lib) => lib.id === libId), 'it stays in the active list')

  // 连续三轮（≈15 分钟的真实节奏）都不能翻车。
  const second = cycle.runLibraryHousekeeping(registryCtx(['/work/unrelated']))
  const third = cycle.runLibraryHousekeeping(registryCtx(['/work/unrelated']))
  for (const pass of [second, third]) assert.ok(!pass.archived.includes(libId))
  const lib = state.getLibrary(libId)
  assert.equal(lib.archived, undefined, 'never archived')
  assert.equal(lib.archivedAt, undefined)
})

test('an unbound library with an unregistered scope still archives (the cleanup keeps working)', () => {
  const lib = state.createLibrary({ name: 'cycle-unused', cwd: '/work/cycle-unused' })
  const pass = cycle.runLibraryHousekeeping(registryCtx(['/work/unrelated']))
  assert.ok(pass.archived.includes(lib.id), 'nobody uses it, so the old behaviour stands')
  assert.equal(state.getLibrary(lib.id).archivedBy, 'sweep', 'the sweep records that it did the archiving')
})

test('a library the old sweep archived while in use comes back instead of staying hidden', () => {
  const cwd = path.join(home, 'im-misarchived')
  state.ensureSession('cycle-im-revive', { cwd })
  const libId = state.getSessionBinding('cycle-im-revive').libraryId
  // 复现旧版：扫描把在用的库归档，且当时还没有 archivedBy 字段。
  state.archiveLibrary(libId, { by: 'sweep' })
  assert.ok(state.listArchivedLibraries().some((lib) => lib.id === libId))

  const pass = cycle.runLibraryHousekeeping(registryCtx(['/work/unrelated']))
  assert.ok(pass.revived.includes(libId), 'an in-use archive is a bug and must self-heal')
  assert.ok(state.listLibraries().some((lib) => lib.id === libId))
  assert.ok(!pass.archived.includes(libId), 'and it must not be archived again in the same pass')
})

test('a user-archived library is respected even while a conversation still points at it', () => {
  const cwd = path.join(home, 'im-user-archived')
  state.ensureSession('cycle-user-archive', { cwd })
  const libId = state.getSessionBinding('cycle-user-archive').libraryId
  state.archiveLibrary(libId) // 默认 by: 'user'
  const pass = cycle.runLibraryHousekeeping(registryCtx(['/work/unrelated']))
  assert.ok(!pass.revived.includes(libId), 'the sweep must not undo a deliberate archive')
  assert.ok(state.listArchivedLibraries().some((lib) => lib.id === libId))
})

test('purging never proposes an archived library that is still in use', () => {
  const cwd = path.join(home, 'im-purge')
  state.ensureSession('cycle-purge', { cwd })
  const libId = state.getSessionBinding('cycle-purge').libraryId
  state.archiveLibrary(libId)
  const st = state.loadState()
  st.libraries[libId].archivedAt = new Date(Date.now() - 40 * 86_400_000).toISOString()
  state.saveState(st)
  state.updateSettings({ purgeArchivedAfterDays: 30 })
  const pass = cycle.runLibraryHousekeeping(registryCtx(['/work/unrelated']))
  assert.ok(!pass.purgeCandidates.includes(libId), 'age alone must not queue a live library for deletion')
})

test('deleting a library the sweep archived while still in use is refused', () => {
  const cwd = path.join(home, 'im-delete')
  state.ensureSession('cycle-delete', { cwd })
  const libId = state.getSessionBinding('cycle-delete').libraryId
  // 危险类：旧版扫描归档的库（archivedBy='sweep'）仍在被会话使用，一次误点就会删掉全部记忆。
  state.archiveLibrary(libId, { by: 'sweep' })
  const refused = state.deleteLibrary(libId)
  assert.equal(refused.ok, false)
  assert.match(refused.error, /still uses it|live conversations/)
  assert.ok(state.getLibrary(libId), 'the refusal leaves the data alone')

  // 解绑之后不再是「在用」，同一个调用就放行——这正是正常删除流程。
  state.deleteSessionBinding('cycle-delete')
  const allowed = state.deleteLibrary(libId)
  assert.equal(allowed.ok, true, allowed.error || '')
  assert.equal(state.getLibrary(libId), null)
})

test('a user-archived library can still be deleted while a conversation points at it', () => {
  const cwd = path.join(home, 'im-user-delete')
  state.ensureSession('cycle-user-delete', { cwd })
  const libId = state.getSessionBinding('cycle-user-delete').libraryId
  state.archiveLibrary(libId) // by: 'user'
  const result = state.deleteLibrary(libId)
  assert.equal(result.ok, true, result.error || 'the user asked for this; the bindings go with it')
  assert.equal(state.getLibrary(libId), null)
})

test('a session arriving at an archived library revives it through the fast path', () => {
  const cwd = path.join(home, 'im-fastpath')
  state.ensureSession('cycle-fastpath', { cwd })
  const libId = state.getSessionBinding('cycle-fastpath').libraryId
  state.archiveLibrary(libId, { by: 'sweep' })
  // 快路径 = 已绑定会话再来一轮。旧版只刷新 lastUsedAt，库永远停在归档。
  const again = state.ensureSession('cycle-fastpath', { cwd })
  assert.equal(again.libraryId, libId, 'the binding is unchanged')
  const lib = state.getLibrary(libId)
  assert.notEqual(lib.archived, true, 'an in-use library must not stay archived')
  assert.ok(lib.revivedAt)
})

test('a legacy archive with no recorded source is not revived just because an old binding exists', () => {
  // 旧归档库仍有历史绑定，但 lastUsed 已超出活跃窗口。
  // 旧数据分不清是用户归档还是老扫描误归档，所以只复活「还热」的；冷的不动。
  const lib = state.createLibrary({ name: 'legacy-cold', cwd: path.join(home, 'legacy-cold') })
  const st = state.loadState()
  st.libraries[lib.id].archived = true
  st.libraries[lib.id].archivedAt = new Date(Date.now() - 40 * 86_400_000).toISOString()
  st.libraries[lib.id].lastUsedAt = new Date(Date.now() - 30 * 86_400_000).toISOString()
  delete st.libraries[lib.id].archivedBy
  st.sessions['cycle-legacy'] = { libraryId: lib.id, scopeKey: path.join(home, 'legacy-cold') }
  state.saveState(st)

  const pass = cycle.runLibraryHousekeeping(registryCtx(['/work/unrelated']))
  assert.ok(!pass.revived.includes(lib.id), 'a cold legacy archive stays archived')
  assert.ok(state.listArchivedLibraries().some((row) => row.id === lib.id))
})

test('a warm legacy archive (no source recorded, used minutes ago) is revived', () => {
  const lib = state.createLibrary({ name: 'legacy-warm', cwd: path.join(home, 'legacy-warm') })
  const st = state.loadState()
  st.libraries[lib.id].archived = true
  st.libraries[lib.id].archivedAt = new Date(Date.now() - 60_000).toISOString()
  st.libraries[lib.id].lastUsedAt = new Date(Date.now() - 60_000).toISOString()
  delete st.libraries[lib.id].archivedBy
  st.sessions['cycle-warm'] = { libraryId: lib.id, scopeKey: path.join(home, 'legacy-warm') }
  state.saveState(st)

  const pass = cycle.runLibraryHousekeeping(registryCtx(['/work/unrelated']))
  assert.ok(pass.revived.includes(lib.id), 'a library still being written minutes ago must not stay hidden')
  assert.ok(state.listLibraries().some((row) => row.id === lib.id))
})

test('a cold legacy archive with an old binding can still be deleted', () => {
  // 归档已久的库仍有旧绑定，lastUsed 已超出活跃窗口。
  // 它不是扫描误归档（那类会被自愈），也不该因为“有旧绑定”变成永远删不掉。
  const lib = state.createLibrary({ name: 'legacy-deletable', cwd: path.join(home, 'legacy-deletable') })
  const st = state.loadState()
  st.libraries[lib.id].archived = true
  st.libraries[lib.id].archivedAt = new Date(Date.now() - 40 * 86_400_000).toISOString()
  st.libraries[lib.id].lastUsedAt = new Date(Date.now() - 30 * 86_400_000).toISOString()
  delete st.libraries[lib.id].archivedBy
  st.sessions['cycle-legacy-del'] = { libraryId: lib.id, scopeKey: path.join(home, 'legacy-deletable') }
  state.saveState(st)
  const result = state.deleteLibrary(lib.id)
  assert.equal(result.ok, true, result.error || '')
})
