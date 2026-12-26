import test from 'node:test'
import assert from 'node:assert/strict'
import { createGlobalCurationRunner } from '../lib/application/global-curation-runner.js'

function curatorOutput() {
  return {
    sessions: [{ id: 's1', domain: 'coding', reason: 'selected' }],
    memories: [{ op: 'create', title: 't', content: 'c', domain: 'coding' }],
    domain_summary: { coding: 'summary' },
    skipped: [],
  }
}

function contextFor({ subagents, sessionQuery = { marker: true } } = {}) {
  const parent = { id: 'parent', session: { header: { cwd: 'D:/project' } } }
  return {
    parent,
    sessionQuery,
    get(name) {
      if (name === 'agents') return { get: (id) => (id === 'parent' ? parent : undefined) }
      if (name === 'subagents') return subagents
      if (name === 'sessionQuery') return sessionQuery
      return undefined
    },
  }
}

function makeHarness(overrides = {}) {
  const jobs = new Map()
  const calls = {
    committed: [],
    records: [],
    settled: [],
    dispose: 0,
    pruned: 0,
    starts: [],
    prompts: [],
  }
  let tick = Date.UTC(2026, 11, 24, 0, 0, 0)
  let jobSeq = 0
  const dependencies = {
    jobs,
    pruneTerminalJobs: () => { calls.pruned += 1 },
    getCurationJob: (id) => {
      const job = jobs.get(id)
      if (!job) return null
      return {
        id: job.id,
        status: job.status,
        step: job.step,
        logs: job.logs.slice(-80),
        createdAt: job.createdAt,
        endedAt: job.endedAt || null,
        error: job.error || null,
        result: job.result || null,
      }
    },
    getSessionQuery: (ctx) => ctx.sessionQuery ?? ctx.get?.('sessionQuery'),
    prepareSources: async ({ ids }) => ({
      meta: new Map(ids.map((id) => [id, { header: { id, createdAt: '2026-12-24T08:00:00.000Z' } }])),
      sessions: ids.filter((id) => id !== 'gone').map((id) => ({ id, transcript: `transcript:${id}` })),
    }),
    loadGlobalIndex: () => ({ entries: { existing: { id: 'existing' } } }),
    packCuratorIndexContext: ({ index, sessionText }) => {
      calls.prompts.push({ index, sessionText })
      return { entries: [{ id: 'existing' }], omitted: 1 }
    },
    packCuratorClusterContext: () => ({ clusters: [{ id: 'cluster' }], truncated: true }),
    buildCandidateClusters: () => [{ id: 'raw-cluster' }],
    loadPrompt: (name, { input }) => {
      calls.promptName = name
      calls.promptInput = input
      return { text: 'curator prompt' }
    },
    getSettings: () => ({ curatorModel: 'default/model' }),
    agentOptionsFor: (model) => {
      calls.model = model
      return { provider: 'provider', model: 'model' }
    },
    activationUsesFlatSpec: (subagents) => typeof subagents?.rootOf === 'function',
    getSessionBinding: () => undefined,
    globalCurationAllowed: () => true,
    effectiveScope: () => ({ useGlobal: true }),
    commitCuratorOutput: async (output, options) => {
      calls.committed.push({ output, options })
      return { created: 2, merged: 1, superseded: 1, linked: 3, skipped: [] }
    },
    buildEvidenceCorpus: (sessions) => {
      calls.corpus = sessions
      return { kind: 'corpus', sessions }
    },
    record: (entry) => calls.records.push(entry),
    now: () => (tick += 1000),
    makeJobId: () => `job-${++jobSeq}`,
    ...overrides,
  }
  return { runner: createGlobalCurationRunner(dependencies), jobs, calls }
}

function completedActivation(output = curatorOutput(), calls) {
  return {
    result: Promise.resolve({
      stopReason: 'completed',
      output: [{ type: 'text', text: `prefix ${JSON.stringify(output)} suffix` }],
    }),
    dispose: async () => { if (calls) calls.dispose += 1 },
  }
}

async function waitJob(jobs, id) {
  for (let i = 0; i < 200; i += 1) {
    const job = jobs.get(id)
    if (job && job.status !== 'running') return job
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('curation job did not settle')
}

test('factory requires explicit runner dependencies and shared jobs', () => {
  assert.throws(() => createGlobalCurationRunner(), /requires jobs map/)
  assert.throws(() => createGlobalCurationRunner({ jobs: new Map() }), /requires pruneTerminalJobs/)
})

test('flat activation completes, commits with session corpus, and settles job state', async () => {
  const specs = []
  const subagents = {
    rootOf: () => ({}),
    startActivation: async (spec) => {
      specs.push(spec)
      return completedActivation(curatorOutput(), harness.calls)
    },
  }
  const ctx = contextFor({ subagents })
  const harness = makeHarness({
    getSessionBinding: (id) => id === 's1'
      ? { id: 's1', lastTurnAt: '2026-12-24T09:00:00.000Z' }
      : { id, lastTurnAt: '2026-12-24T10:00:00.000Z' },
  })
  const queued = harness.runner.startGlobalCuration(ctx, {
    sessionIds: ['s1', 's2', 's1', ''],
    parentSessionId: 'parent',
    model: 'custom/model',
    onSettled: (outcome) => harness.calls.settled.push(outcome),
  })
  assert.equal(queued.status, 'running')
  assert.equal(queued.id, 'job-1')
  const job = await waitJob(harness.jobs, queued.id)
  assert.equal(job.status, 'completed')
  assert.equal(harness.calls.pruned, 1)
  assert.equal(specs.length, 1)
  assert.equal(specs[0].parent, ctx.parent)
  assert.equal('request' in specs[0], false)
  assert.equal(specs[0].request, undefined)
  assert.deepEqual(specs[0].prompt, [{ type: 'text', text: 'curator prompt' }])
  assert.equal(specs[0].signal.aborted, false)
  assert.equal(specs[0].cwd, 'D:/project')
  assert.deepEqual(specs[0].agentOptions, { provider: 'provider', model: 'model' })
  assert.equal(harness.calls.model, 'custom/model')
  assert.equal(harness.calls.promptName, 'global-curator')
  assert.deepEqual(JSON.parse(harness.calls.promptInput), {
    sessions: [
      { id: 's1', transcript: 'transcript:s1' },
      { id: 's2', transcript: 'transcript:s2' },
    ],
    existing_global_index: [{ id: 'existing' }],
    index_truncated: true,
    candidate_clusters: [{ id: 'cluster' }],
    clusters_truncated: true,
  })
  assert.equal(harness.calls.committed.length, 1)
  assert.equal(harness.calls.committed[0].options.job, job)
  assert.deepEqual(harness.calls.corpus, [
    { id: 's1', transcript: 'transcript:s1' },
    { id: 's2', transcript: 'transcript:s2' },
  ])
  assert.equal(job.result.created, 2)
  assert.equal(job.result.merged, 1)
  assert.equal(job.result.superseded, 1)
  assert.equal(job.result.linked, 3)
  assert.deepEqual(job.result.curatedSessionIds, ['s1', 's2'])
  assert.equal(job.result.coveredLastTurnAt, '2026-12-24T10:00:00.000Z')
  assert.equal(harness.calls.settled.length, 1)
  assert.equal(harness.calls.settled[0].ok, true)
  assert.equal(harness.calls.settled[0].job, job)
  assert.equal(harness.calls.records.length, 0)
  assert.equal(harness.calls.dispose, 1)
})

test('probed flat rejection retries once with nested spec and succeeds', async () => {
  const specs = []
  const subagents = {
    rootOf: () => ({}),
    startActivation: async (spec) => {
      specs.push(spec)
      if (specs.length === 1) throw new TypeError("Cannot read properties of undefined (reading 'id')")
      return completedActivation()
    },
  }
  const ctx = contextFor({ subagents })
  const harness = makeHarness()
  const queued = harness.runner.startGlobalCuration(ctx, { sessionIds: ['s1'], parentSessionId: 'parent' })
  const job = await waitJob(harness.jobs, queued.id)
  assert.equal(job.status, 'completed', job.error || '')
  assert.equal(specs.length, 2)
  assert.equal('request' in specs[0], false)
  assert.equal(specs[1].request.parent, ctx.parent)
  assert.match(job.logs.join('\n'), /retrying with nested shape/)
})

test('unprobed nested rejection retries once with flat spec and succeeds', async () => {
  const specs = []
  const subagents = {
    startActivation: async (spec) => {
      specs.push(spec)
      if (specs.length === 1) throw new TypeError("Cannot read properties of undefined (reading 'maxDepth')")
      return completedActivation()
    },
  }
  const ctx = contextFor({ subagents })
  const harness = makeHarness()
  const queued = harness.runner.startGlobalCuration(ctx, { sessionIds: ['s1'], parentSessionId: 'parent' })
  const job = await waitJob(harness.jobs, queued.id)
  assert.equal(job.status, 'completed', job.error || '')
  assert.equal(specs.length, 2)
  assert.equal(specs[0].request.parent, ctx.parent)
  assert.equal('request' in specs[1], false)
  assert.equal(specs[1].parent, ctx.parent)
})

test('non-TypeError failure is not retried and records an activity failure', async () => {
  let starts = 0
  const subagents = {
    rootOf: () => ({}),
    startActivation: async () => {
      starts += 1
      throw new Error('provider spawn is not registered')
    },
  }
  const ctx = contextFor({ subagents })
  const harness = makeHarness()
  const queued = harness.runner.startGlobalCuration(ctx, {
    sessionIds: ['s1'],
    parentSessionId: 'parent',
    onSettled: (outcome) => harness.calls.settled.push(outcome),
  })
  const job = await waitJob(harness.jobs, queued.id)
  assert.equal(starts, 1)
  assert.equal(job.status, 'error')
  assert.match(job.error, /provider spawn is not registered/)
  assert.equal(harness.calls.records.length, 1)
  assert.equal(harness.calls.records[0].kind, 'curate')
  assert.equal(harness.calls.records[0].scope, 'global')
  assert.equal(harness.calls.records[0].ok, false)
  assert.match(harness.calls.records[0].message, /provider spawn is not registered/)
  assert.equal(harness.calls.settled[0].ok, false)
  assert.equal(harness.calls.settled[0].aborted, false)
})

test('cancellation aborts, disposes once, and does not record an activity failure', async () => {
  let disposeCalls = 0
  let started
  const subagents = {
    rootOf: () => ({}),
    startActivation: async (spec) => {
      started = spec.signal
      return {
        result: new Promise((_resolve, reject) => {
          spec.signal.addEventListener('abort', () => reject(new Error('cancelled by user')), { once: true })
        }),
        dispose: async () => { disposeCalls += 1 },
      }
    },
  }
  const ctx = contextFor({ subagents })
  const harness = makeHarness()
  const queued = harness.runner.startGlobalCuration(ctx, {
    sessionIds: ['s1'],
    parentSessionId: 'parent',
    onSettled: (outcome) => harness.calls.settled.push(outcome),
  })
  for (let i = 0; i < 100 && !started; i += 1) await new Promise((resolve) => setTimeout(resolve, 5))
  assert.ok(started, 'activation should receive the abort signal')
  harness.jobs.get(queued.id).abort.abort(new Error('cancelled by user'))
  const job = await waitJob(harness.jobs, queued.id)
  assert.equal(job.status, 'cancelled')
  assert.equal(disposeCalls, 1)
  assert.equal(harness.calls.records.length, 0)
  assert.equal(harness.calls.settled[0].ok, false)
  assert.equal(harness.calls.settled[0].aborted, true)
})

test('commit failure marks the job failed instead of completed', async () => {
  const subagents = {
    rootOf: () => ({}),
    startActivation: async () => completedActivation(),
  }
  const ctx = contextFor({ subagents })
  const harness = makeHarness({
    commitCuratorOutput: async () => { throw new Error('commit exploded') },
  })
  const queued = harness.runner.startGlobalCuration(ctx, { sessionIds: ['s1'], parentSessionId: 'parent' })
  const job = await waitJob(harness.jobs, queued.id)
  assert.equal(job.status, 'error')
  assert.match(job.error, /commit exploded/)
  assert.equal(job.result, null)
  assert.equal(harness.calls.records.length, 1)
  assert.match(harness.calls.records[0].message, /commit exploded/)
})

test('concurrent jobs keep isolated state and callbacks', async () => {
  let calls = 0
  const subagents = {
    rootOf: () => ({}),
    startActivation: async () => {
      calls += 1
      if (calls === 1) throw new Error('first run failed')
      return {
        result: new Promise((resolve) => setTimeout(() => resolve({
          stopReason: 'completed',
          output: [{ type: 'text', text: JSON.stringify(curatorOutput()) }],
        }), 20)),
        dispose: async () => {},
      }
    },
  }
  const ctx = contextFor({ subagents })
  const settled = []
  const harness = makeHarness()
  const first = harness.runner.startGlobalCuration(ctx, {
    sessionIds: ['s1'],
    parentSessionId: 'parent',
    onSettled: (outcome) => settled.push(['first', outcome]),
  })
  const second = harness.runner.startGlobalCuration(ctx, {
    sessionIds: ['s1'],
    parentSessionId: 'parent',
    onSettled: (outcome) => settled.push(['second', outcome]),
  })
  assert.notEqual(first.id, second.id)
  assert.equal(harness.jobs.size, 2)
  const [firstJob, secondJob] = await Promise.all([
    waitJob(harness.jobs, first.id),
    waitJob(harness.jobs, second.id),
  ])
  assert.equal(firstJob.status, 'error')
  assert.equal(secondJob.status, 'completed')
  assert.equal(firstJob.result, null)
  assert.equal(secondJob.result.created, 2)
  assert.deepEqual(settled.map(([name, outcome]) => [name, outcome.ok]), [['first', false], ['second', true]])
})
