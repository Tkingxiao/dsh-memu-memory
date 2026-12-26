import {
  buildGlobalCurationActivationSpecs,
  normalizeGlobalCurationSessionIds,
  validateGlobalCurationSessionIds,
} from './global-curation-service.js'

function textOf(blocks) {
  if (!Array.isArray(blocks)) return ''
  return blocks
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('')
    .trim()
}

function truncate(text, max) {
  const value = String(text || '')
  return value.length > max ? `${value.slice(0, max)}\u2026` : value
}

function parseJsonObject(text) {
  const raw = String(text || '').trim()
  try { return JSON.parse(raw) } catch {}
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try { return JSON.parse(raw.slice(start, end + 1)) } catch {}
  }
  return null
}

function defaultAgentOptionsFor(model) {
  const value = String(model || '').trim()
  if (!value) return undefined
  const slash = value.indexOf('/')
  if (slash <= 0 || slash === value.length - 1) return undefined
  return { provider: value.slice(0, slash), model: value.slice(slash + 1) }
}

export function createGlobalCurationRunner(dependencies = {}) {
  const {
    jobs,
    pruneTerminalJobs,
    getCurationJob,
    getSessionQuery,
    prepareSources,
    loadGlobalIndex,
    packCuratorIndexContext,
    packCuratorClusterContext,
    buildCandidateClusters,
    loadPrompt,
    getSettings,
    agentOptionsFor = defaultAgentOptionsFor,
    activationUsesFlatSpec,
    getSessionBinding,
    globalCurationAllowed,
    effectiveScope,
    commitCuratorOutput,
    buildEvidenceCorpus,
    record,
    now = () => Date.now(),
    makeJobId = (ms) => `curate-${ms.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
  } = dependencies

  const required = {
    pruneTerminalJobs,
    getCurationJob,
    getSessionQuery,
    prepareSources,
    loadGlobalIndex,
    packCuratorIndexContext,
    packCuratorClusterContext,
    buildCandidateClusters,
    loadPrompt,
    getSettings,
    activationUsesFlatSpec,
    getSessionBinding,
    globalCurationAllowed,
    effectiveScope,
    commitCuratorOutput,
    buildEvidenceCorpus,
    record,
  }
  if (!jobs || typeof jobs.set !== 'function' || typeof jobs.get !== 'function') {
    throw new TypeError('createGlobalCurationRunner requires jobs map')
  }
  for (const [name, value] of Object.entries(required)) {
    if (typeof value !== 'function') throw new TypeError(`createGlobalCurationRunner requires ${name}`)
  }

  function startGlobalCuration(ctx, { sessionIds, parentSessionId, model, onSettled } = {}) {
    const ids = normalizeGlobalCurationSessionIds(sessionIds)
    const startedAt = now()
    const jobId = makeJobId(startedAt)
    const abort = new AbortController()
    const job = {
      id: jobId,
      status: 'running',
      step: 'queued',
      logs: [],
      createdAt: new Date(startedAt).toISOString(),
      endedAt: null,
      error: null,
      result: null,
      abort,
    }
    jobs.set(jobId, job)
    pruneTerminalJobs()
    const log = (line) => {
      job.logs.push(`[${new Date(now()).toISOString()}] ${line}`)
      if (job.logs.length > 200) job.logs.splice(0, job.logs.length - 200)
    }
    const notify = (outcome) => {
      try { onSettled?.(outcome) } catch (error) { log(`curation callback failed: ${error?.message || error}`) }
    }

    void (async () => {
      try {
        validateGlobalCurationSessionIds(ids)
        const sessionQuery = getSessionQuery(ctx)
        if (!sessionQuery) throw new Error('sessionQuery is unavailable')
        const agents = ctx.get?.('agents')
        const parent = agents?.get?.(parentSessionId)
        if (!parent) throw new Error('the current conversation is not live; open a live conversation and retry')
        const subagents = ctx.get?.('subagents')
        if (!subagents?.startActivation) throw new Error('subagents service is unavailable')

        job.step = 'reading sessions'
        log(`reading ${ids.length} session(s)`)
        const { meta, sessions } = await prepareSources({
          ids,
          sessionQuery,
          signal: abort.signal,
          log,
        })

        const globalIndex = loadGlobalIndex()
        const sessionText = sessions.map((session) => session.transcript).join('\n')
        const packedIndex = packCuratorIndexContext({ index: globalIndex, sessionText })
        const packedClusters = packCuratorClusterContext(buildCandidateClusters(globalIndex))
        const input = JSON.stringify({
          sessions,
          existing_global_index: packedIndex.entries,
          index_truncated: packedIndex.omitted > 0,
          candidate_clusters: packedClusters.clusters,
          clusters_truncated: packedClusters.truncated,
        })
        const prompt = loadPrompt('global-curator', { input }).text
        job.step = 'curator running'
        log('starting non-main curator subagent')
        const curatorModel = model || getSettings().curatorModel
        const agentOptions = agentOptionsFor(curatorModel)
        const flat = activationUsesFlatSpec(subagents)
        const specs = buildGlobalCurationActivationSpecs({
          parent,
          cwd: parent.session?.header?.cwd,
          prompt: [{ type: 'text', text: prompt }],
          agentOptions,
          signal: abort.signal,
          flat,
        })
        let activation
        try {
          activation = await subagents.startActivation(specs.primary)
        } catch (error) {
          if (!(error instanceof TypeError) || abort.signal.aborted) throw error
          log(`activation shape mismatch (${flat ? 'flat' : 'nested'} rejected by TypeError); retrying with ${flat ? 'nested' : 'flat'} shape`)
          activation = await subagents.startActivation(specs.fallback)
        }
        let result
        try {
          result = await activation.result
        } finally {
          try { await activation.dispose() } catch {}
        }
        if (result?.stopReason !== 'completed') {
          throw new Error(`curator stopped: ${result?.stopReason || 'unknown'}`)
        }
        const text = textOf(result.output)
        const output = parseJsonObject(text)
        if (!output || !Array.isArray(output.memories)) {
          throw new Error(`curator did not return valid JSON: ${truncate(text, 800)}`)
        }
        job.step = 'committing'
        if (sessions.some((session) => {
          const currentBinding = getSessionBinding(session.id)
          return !globalCurationAllowed(currentBinding) || (currentBinding && effectiveScope(currentBinding).useGlobal !== true)
        })) throw new Error('global curation source authorization changed')
        const committed = await commitCuratorOutput(output, {
          job,
          sessionCorpus: buildEvidenceCorpus(sessions.map((session) => ({ id: session.id, transcript: session.transcript }))),
        })
        job.status = 'completed'
        job.endedAt = new Date(now()).toISOString()
        const coveredSet = new Set(sessions.map((session) => session.id))
        const lastTurnOf = (id) => getSessionBinding(id)?.lastTurnAt || meta.get(id)?.header?.lastTurnAt || meta.get(id)?.header?.createdAt || null
        const uncoveredTimes = ids.filter((id) => !coveredSet.has(id)).map((id) => Date.parse(lastTurnOf(id) || '')).filter((ms) => Number.isFinite(ms))
        const coveredTimes = [...coveredSet].map((id) => Date.parse(lastTurnOf(id) || '')).filter((ms) => Number.isFinite(ms))
        const coveredLastTurnAt = uncoveredTimes.length
          ? new Date(Math.min(...uncoveredTimes) - 1).toISOString()
          : (coveredTimes.length ? new Date(Math.max(...coveredTimes)).toISOString() : null)
        job.result = {
          sessions: output.sessions || [],
          domainSummary: output.domain_summary || {},
          curatedSessionIds: sessions.map((session) => session.id),
          coveredLastTurnAt,
          created: committed.created,
          merged: committed.merged,
          superseded: committed.superseded,
          linked: committed.linked || 0,
          skipped: committed.skipped,
        }
        log(`done: ${committed.created} created, ${committed.merged} merged, ${committed.superseded} superseded, ${committed.linked || 0} linked`)
        notify({ ok: true, job })
      } catch (error) {
        const aborted = abort.signal.aborted || /cancelled by user/.test(String(error?.message || ''))
        job.status = aborted ? 'cancelled' : 'error'
        job.error = String(error?.message || error)
        job.endedAt = new Date(now()).toISOString()
        log(`${job.status}: ${job.error}`)
        if (!aborted) {
          record({
            kind: 'curate',
            scope: 'global',
            ok: false,
            level: 'error',
            message: '全局提炼失败：' + job.error,
            detail: { jobId, model: model || getSettings().curatorModel, sessions: ids.length, step: job.step || null },
          })
        }
        notify({ ok: false, aborted, error: job.error, job })
      }
    })()

    return getCurationJob(jobId)
  }

  return Object.freeze({ startGlobalCuration })
}
