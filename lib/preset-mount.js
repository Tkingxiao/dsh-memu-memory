import { warn } from './paths.js'

// Host session headers require a string; keep null for internal preset selection.
export function agentPresetForHeader(presetId) {
  return typeof presetId === 'string' ? presetId : ''
}

/**
 * 给整理 fork / 持久 worker 挂上父会话的人格预设。
 *
 * 为什么需要这一步：`meta.agentPreset` **只写进会话 header**，`agent-loop` 里没有任何
 * composition does not read it; mount the preset through the child-context setup callback
 * 才会真的装上去的。宿主自己的 subagent 正是这么做的，而且它同时做三件事：
 * `meta` 写 header、`setup` 里 `applyChildComposition` 挂载、再往子会话日志追加一条
 * `agent-preset/selected`（`dsh-subagent/lib/index.js` 的 `applyChildComposition` 与
 * `child.session.append("agent-preset/selected", …)`），以保证「模型可见 ⟺ 已记录」。
 *
 * 只写 header 的后果不是「用了错的预设」，而是「header 说了假话、实际跑的是根组合」——
 * 整理出来的记忆自然不带那个人格的口吻，而且日志与模型所见对不上。
 *
 * 失败一律 fail-open（硬规则 10）：用户可能刚把预设改坏或删掉，那不该让整理永远失败。
 * If mounting fails, use the ambient composition and retain an observable diagnostic.
 */
export function resolveConsolidationPreset(ctx, { sessionId = null, presetId = null } = {}) {
  const live = mountedPresetOf(presetsOf(ctx), ctx, sessionId)
  return live.found ? live : { found: true, presetId: presetId ?? null, source: 'snapshot' }
}

const RETRACTED_CHILD_PROMPT_SECTIONS = new Set(['behavior:progress-updates'])

function installChildPromptRetraction(childCtx) {
  if (typeof childCtx?.on !== 'function') return
  try {
    childCtx.on('system-prompt/assemble', async (assembly, _context, next) => {
      const res = typeof next === 'function' ? await next() : assembly
      if (!res || !Array.isArray(res.sections)) return res
      let changed = false
      const sections = res.sections.map((section) => {
        if (!section || typeof section !== 'object') return section
        if (!RETRACTED_CHILD_PROMPT_SECTIONS.has(String(section.name || '')) || section.text === '') return section
        changed = true
        return { ...section, text: '' }
      })
      return changed ? { ...res, sections } : res
    })
  } catch {}
}

export function presetSetupFor(ctx, { sessionId = null, presetId = null, selection = null, onResolved = null, log = null } = {}) {
  return async (childCtx, child) => {
    installChildPromptRetraction(childCtx)
    const selected = selection || resolveConsolidationPreset(ctx, { sessionId, presetId })
    const target = selected.presetId
    // AgentSetup 的返回值会被宿主当作可选的 publication commit，
    // 随后执行 setupCommit?.commit()。诊断报告不能从这里返回，
    // 否则普通对象会被误当成 commit 并触发 TypeError。
    const report = (confirmed, status) => {
      try { onResolved?.({ ...selected, confirmed, status }) } catch {}
    }
    if (target === null || target === '') {
      report(true, 'none')
      return
    }
    const presets = presetsOf(childCtx) || presetsOf(ctx)
    if (!presets || typeof presets.mount !== 'function') {
      const message = `consolidation preset "${target}" could not be mounted; the host exposes no preset mount service`
      try { log?.(message) } catch {}
      try { warn(message) } catch {}
      report(false, 'unavailable')
      return
    }
    try {
      await presets.mount(childCtx, target)
    } catch (error) {
      const message = `consolidation preset "${target}" could not be mounted; this run uses the ambient composition: ${error?.message || error}`
      try { log?.(message) } catch {}
      try { warn(message) } catch {}
      report(false, 'failed')
      return
    }
    // 挂成功了才记事件：日志要么与模型所见一致，要么干脆不写。
    try { await child?.session?.append?.('agent-preset/selected', { agentPreset: target }) } catch (error) {
      try { warn(`consolidation preset selection was not recorded in the fork log: ${error?.message || error}`) } catch {}
    }
    report(true, 'mounted')
  }
}

function presetsOf(scope) {
  try { return scope?.get?.('agentPresets') || scope?.agentPresets || null } catch { return null }
}

/**
 * 父会话当前挂着的预设 id；显式 null 与服务不可得分开。
 * 该公开 API 不提供定义 revision，不能据此检测同 id 的定义变化。
 */
function mountedPresetOf(presets, ctx, sessionId) {
  const unknown = { found: false, presetId: null, source: 'unknown' }
  if (!sessionId || typeof presets?.composedPreset !== 'function') return unknown
  try {
    const agents = ctx?.get?.('agents') || null
    const parent = agents?.get?.(sessionId) || null
    if (!parent?.ctx) return unknown
    const presetId = presets.composedPreset(parent.ctx)
    // null is an explicit ambient composition; undefined means this API cannot tell.
    if (presetId === null || typeof presetId === 'string') return { found: true, presetId, source: 'live' }
    return unknown
  } catch {
    return unknown
  }
}
