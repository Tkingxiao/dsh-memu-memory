import { createHash } from 'node:crypto'
import { loadState, updateState } from './state.js'
import { recordDiagnostic } from './diagnostics.js'
import { resolveConsolidationAgentOptions } from './fork-model.js'

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const HOUR = 3600_000
const PROXY_HINT = 'Antigravity 整理未调用工具，已暂停自动重试。请检查 dsh-agy-link 的反向 MCP 桥接（mcpBridge）和工具允许列表（mcpToolAllowlist），或在记忆维护中选择支持工具的整理模型。修复后可手动整理。'
const TOOL_HINT = '整理工具不可用，已暂停自动重试。请检查预设中的 memu_private_remember / memu_private_update 和模型工具支持，修复后可手动整理。'
const SURFACE_HINT = '宿主未能裁剪整理会话中的额外工具，已暂停自动整理。请检查子会话预设的工具配置，修复后可手动整理。'

// No endpoint, key, dialogue or provider name is stored in a pause record.
export function consolidationRoute(settings, inherited, entity = false) {
  const route = resolveConsolidationAgentOptions(settings, inherited).options
  const mode = settings.consolidationModelMode || 'inherit'
  const key = hash([mode, settings.consolidationRunner, route?.provider, route?.model,
    mode === 'custom' ? settings.consolidationCustomBaseURL : null])
  const proxy = /^(?:antigravity|dsh-agy-link)(?:[/:]|$)/i.test(route?.provider || '') || /^antigravity\//i.test(route?.model || '')
  return { key, proxy, entity, mode, runner: settings.consolidationRunner }
}

// Cheap sweep check. A cold inherited route is rechecked against its persisted
// header in private.js when new activity arrives.
export function sweepToolPause(ctx, binding, settings, now, entity = false) {
  const pause = binding[entity ? 'entityToolPause' : 'consolidationToolPause']
  if (!pause && !loadState().consolidationToolPauses) return false
  const config = entity ? { ...settings, consolidationModelMode: 'inherit' } : settings
  let parent
  if (config.consolidationModelMode === 'inherit') {
    try {
      const agent = ctx.get?.('agents')?.get?.(binding.sessionId)
      parent = agent?.session?.requestHeader?.()?.config || agent?.options
    } catch {}
    if (!parent && pause?.mode === 'inherit' && pause.turn === binding.lastTurnAt && pause.libraryId === binding.libraryId
        && pause.runner === settings.consolidationRunner) return pause.until > now
  }
  return Boolean(consolidationPause(binding, consolidationRoute(config, parent, entity), now))
}

export function consolidationPause(binding, route, now = Date.now()) {
  const global = route.proxy && loadState().consolidationToolPauses?.[route.key]
  if (global?.until > now) return global
  const pause = binding?.[route.entity ? 'entityToolPause' : 'consolidationToolPause']
  if (pause?.until > now && pause.key === route.key && pause.libraryId === binding.libraryId
      && (pause.reasonCode !== 'worker-tools-missing' || pause.turn === binding.lastTurnAt)) return pause
  return null
}

export function toolFailure(reasonCode, route, zeroCalls) {
  const proxy = route.proxy && zeroCalls && ['receipt-missing', 'receipt-unverified', 'tools-unavailable', 'receipt-invalid', 'receipt-malformed'].includes(reasonCode)
  if (proxy) return { code: 'CONSOLIDATION_PROXY_ZERO_TOOLS', error: PROXY_HINT }
  if (reasonCode === 'worker-tools-unfiltered') return { code: 'CONSOLIDATION_EXTRA_TOOLS', error: SURFACE_HINT }
  if (['worker-tools-missing', 'entity-review-tools-missing', 'tools-unavailable'].includes(reasonCode)) {
    return { code: 'CONSOLIDATION_TOOLS_UNAVAILABLE', error: TOOL_HINT }
  }
  return null
}

export function pauseConsolidation(binding, route, reasonCode, failure, now = Date.now(), jobId = null) {
  const field = route.entity ? 'entityToolPause' : 'consolidationToolPause'
  const pause = { key: route.key, mode: route.mode, runner: route.runner, libraryId: binding.libraryId, turn: binding.lastTurnAt,
    jobId, reasonCode, until: now + 24 * HOUR }
  updateState(state => {
    const current = state.sessions[binding.sessionId]
    if (current?.libraryId !== binding.libraryId) return
    current[field] = pause
    if (!route.entity) {
      current.lastSleepError = failure.error
      current.lastSleepErrorAt = new Date(now).toISOString()
      current.sleepRetryAt = null
    }
    if (failure.code === 'CONSOLIDATION_PROXY_ZERO_TOOLS' && reasonCode === 'tools-unavailable') {
      const live = Object.entries(state.consolidationToolPauses || {}).filter(([, row]) => row.until > now).slice(-31)
      state.consolidationToolPauses = Object.fromEntries([...live, [route.key, { reasonCode, until: now + 6 * HOUR }]])
    }
  })
  recordDiagnostic({ level: 'warn', scope: 'workers', code: failure.code, operation: 'consolidation', source: 'consolidation',
    message: failure.error, alert: true, retry: { retryable: false } })
}

export function clearConsolidationPause(sessionId, route, provedTools) {
  const field = route.entity ? 'entityToolPause' : 'consolidationToolPause'
  updateState(state => {
    const current = state.sessions[sessionId]
    if (current) delete current[field]
    if (provedTools && state.consolidationToolPauses) delete state.consolidationToolPauses[route.key]
  })
}
