import { SETTINGS_ROUTE_DEPENDENCIES } from './dependencies/settings.js'

const { engineStatus, ensureEngine, switchEngineVersion, pruneEngineVersions, removeEngineVersion, engineVersionSizes, getSessionBinding, backupDatabases, listBackups, restoreBackup, deleteBackup, getPromptDomains, addPromptDomain, removePromptDomain, closeMemuResident, prewarmMemuResident, privateRecall, globalRecall, domainOf, getPromptStates, savePromptOverride, resetPrompt, resetAllPrompts, getMemuConfig, saveMemuConfig, setEmbeddingSource, testMemuConfig, getLocalVectorState, downloadLocalVectorModel, installLocalVectorRuntime, selectLocalVectorModel, switchLocalVectorProfile, rollbackLocalVectorProfile, abortLocalVectorMigration, testLocalVector, listEvents, logStats, clearEvents, listDiagnostics, diagnosticStats, diagnosticAlerts, acknowledgeDiagnostics, clearDiagnostics, diagnosticsDirectory, diagnosticRuntime, runEnvironmentCheck, repairEnvironment, collectDiagnosticReport, SAFE_REPAIRS, MANUAL_REPAIRS, REPAIR_LABELS, legacyRuntimeStatus, removeLegacyRuntime, execFor, requireSessionId, promptMeta, engineView, decorateLogRows, consolidationFeed } = SETTINGS_ROUTE_DEPENDENCIES

const routes = {
  async setup(ctx, payload) {
    const status = engineStatus()
          if (status.status !== 'installing') {
            // Compatibility hook for legacy resident engines; built-in
            // node:sqlite has no interpreter or venv to stop.
            closeMemuResident()
            void ensureEngine({ force: payload?.force === true, beforeSwitch: backupDatabases }).catch(() => {})
          }
          return { started: true, engine: engineView() }
  },
  async switchEngine(ctx, payload) {
    const version = String(payload?.version || '')
          if (!version) throw new Error('version is required')
          // Compatibility no-op for legacy resident engines. Built-in
          // node:sqlite has no resident process to stop before switching.
          closeMemuResident()
          const result = await switchEngineVersion(version, {
            beforeSwitch: backupDatabases,
            force: payload?.force === true,
            log: (message) => { try { ctx.logger?.info?.(`dsh-memu-memory engine: ${message}`) } catch {} },
          })
          if (!result.ok) throw new Error(result.error || 'switch failed')
          return { current: result.current?.version || version, unchanged: result.unchanged === true, engine: engineView() }
  },
  async pruneEngineVersions(ctx, payload) {
    const result = pruneEngineVersions({ keep: Number(payload?.keep) || 3 })
          return { ...result, engine: engineView() }
  },
  async removeEngineVersion(ctx, payload) {
    const result = removeEngineVersion(String(payload?.version || ''))
          return { ...result, engine: engineView() }
  },
  async getLegacyRuntimeCleanup(ctx, payload) {
    return legacyRuntimeStatus()
  },
  async removeLegacyRuntime(ctx, payload) {
    return removeLegacyRuntime({ confirmed: payload?.confirmed === true, token: payload?.token })
  },
  async listBackups(ctx, payload) {
    return { backups: listBackups() }
  },
  async deleteBackup(ctx, payload) {
    const result = deleteBackup(String(payload?.name || ''))
          return { ...result, backups: listBackups() }
  },
  async restoreBackup(ctx, payload) {
    const result = await restoreBackup(String(payload?.name || ''), {
            // Take a fresh backup of the live data before anything is replaced, so a
            // mistaken restore is itself reversible.
            beforeRestore: () => backupDatabases(),
          })
          return { ...result, engine: engineView() }
  },
  async testRetrieval(ctx, payload) {
    const sessionId = requireSessionId(payload)
          const query = String(payload?.query || 'test memory').trim() || 'test memory'
          const exec = execFor(sessionId)
          const scope = payload?.scope === 'global' ? 'global' : 'private'
          const result = scope === 'global'
            ? await globalRecall({ exec, query, topK: 5 })
            : await privateRecall({ exec, query, topK: 5 })
          return {
            scope,
            domain: result.domain || domainOf(getSessionBinding(sessionId)),
            files: (result.files || []).map((f) => ({
              id: f.name, title: f.entry?.title || f.description || '',
              content: String(f.content || '').slice(0, 500),
            })),
          }
  },
  async getPrompts(ctx, payload) {
    // The page list is data, so it comes back with the prompts instead of being
          // duplicated in the client.
          return { prompts: getPromptStates(), domains: getPromptDomains() }
  },
  async addPromptDomain(ctx, payload) {
    const domains = addPromptDomain(String(payload?.domain || ''))
          return { domains, prompts: promptMeta(getPromptStates()) }
  },
  async removePromptDomain(ctx, payload) {
    const domains = removePromptDomain(String(payload?.domain || ''))
          return { domains, prompts: promptMeta(getPromptStates()) }
  },
  async getMemuConfig(ctx, payload) {
    return getMemuConfig()
  },
  async setEmbeddingSource(ctx, payload) {
    const config = setEmbeddingSource(String(payload?.source || ''))
          // Compatibility hook for legacy resident engines (now a no-op).
          // Local embedding workers are acquired lazily by recall/bootstrap.
          if (config?.source === 'local') void prewarmMemuResident()
          return config
  },
  async saveMemuConfig(ctx, payload) {
    return saveMemuConfig({
            provider: payload?.provider,
            model: payload?.model,
            baseUrl: payload?.baseUrl,
            apiKey: payload?.apiKey,
            clearKey: payload?.clearKey === true,
            summaryModel: payload?.summaryModel,
            summaryBaseUrl: payload?.summaryBaseUrl,
            summaryApiKey: payload?.summaryApiKey,
            clearSummaryKey: payload?.clearSummaryKey === true,
          })
  },
  async testMemuConfig(ctx, payload) {
    return testMemuConfig()
  },
  async getLocalVectorState(ctx, payload) {
    return getLocalVectorState()
  },
  async downloadLocalVectorModel(ctx, payload) {
    return await downloadLocalVectorModel(String(payload?.id || ''), {
            confirmed: payload?.confirmed === true,
            ...(payload?.provider ? { provider: String(payload.provider) } : {}),
          })
  },
  async selectLocalVectorModel(ctx, payload) {
    return selectLocalVectorModel(String(payload?.id || ''))
  },
  async installLocalVectorRuntime(ctx, payload) {
    return await installLocalVectorRuntime({
            modelId: payload?.id || null,
            confirmed: payload?.confirmed === true,
            source: payload?.source || null,
            action: payload?.action || 'start',
          })
  },
  async switchLocalVectorProfile(ctx, payload) {
    if (payload?.confirmed !== true) throw new Error('switching the local vector profile requires explicit confirmation')
          return await switchLocalVectorProfile({ id: payload?.id, force: payload?.force === true })
  },
  async rollbackLocalVectorProfile(ctx, payload) {
    if (payload?.confirmed !== true) throw new Error('rolling back the local vector profile requires explicit confirmation')
          return await rollbackLocalVectorProfile()
  },
  async abortLocalVectorMigration(ctx, payload) {
    return abortLocalVectorMigration()
  },
  async testLocalVector(ctx, payload) {
    return await testLocalVector()
  },
  async savePrompt(ctx, payload) {
    const key = String(payload?.key || '')
          const text = String(payload?.text ?? '')
          return { prompt: savePromptOverride(key, text), prompts: promptMeta(getPromptStates()) }
  },
  async resetPrompt(ctx, payload) {
    const key = String(payload?.key || '')
          return { prompt: resetPrompt(key), prompts: promptMeta(getPromptStates()) }
  },
  async resetAllPrompts(ctx, payload) {
    return { prompts: resetAllPrompts().map((s) => ({ ...s })) }
  },
  async getEngineSizes(ctx, payload) {
          // Deliberately separate from getState: engineVersionSizes() walks legacy
          // engine directories, and the settings page must paint before it finishes.
          return { sizes: engineVersionSizes() }
  },
  async getEngine(ctx, payload) {
    return engineView()
  },
  async getActivityLog(ctx, payload) {
    return {
            events: await decorateLogRows(ctx, listEvents({
              limit: payload?.limit,
              kind: payload?.kind,
              level: payload?.level,
              scope: payload?.scope,
              sessionId: payload?.sessionId,
              since: payload?.since,
              q: payload?.q,
            })),
            stats: logStats(),
          }
  },
  async getConsolidationFeed(ctx, payload) {
    return await consolidationFeed(ctx, payload)
  },
  async clearConsolidationFailures(ctx, payload) {
    // 侧边栏失败提醒的"清除"：只删 consolidate 且 ok=false 的行。返回删除条数和
          // 清除后的新 feed，客户端直接回填，不用二次拉取。
          const cleared = clearEvents({ kind: 'consolidate', ok: false })
          return { cleared: cleared.removed, feed: await consolidationFeed(ctx, payload) }
  },
  async clearActivityLog(ctx, payload) {
    // Bulk diagnostic evidence removal is destructive; the adjacent delete /
          // archive paths require an explicit confirmation and this one used to be a
          // single accidental click away.
          if (payload?.confirmed !== true) throw new Error('clearing the activity log requires explicit confirmation')
          return clearEvents()
        // ---------------------------------------------------------------- 诊断（2026-11-21）
        // 这一组只服务 WebUI 的"诊断"页：插件内部故障（向量 profile、嵌入 worker、遗留锁、
        // 引擎环境）的取证面。与活动日志刻意分开——活动日志说的是"记忆发生了什么"，
        // 这里说的是"插件自己哪里坏了、怎么修"。
  },
  async getDiagnostics(ctx, payload) {
    return {
            ...listDiagnostics({ limit: payload?.limit, level: payload?.level, scope: payload?.scope, q: payload?.q, since: payload?.since }),
            stats: diagnosticStats(),
            dir: diagnosticsDirectory(),
            runtime: diagnosticRuntime(),
          }
  },
  async getDiagnosticReport(ctx, payload) {
    return collectDiagnosticReport({ limit: payload?.limit })
  },
  async getDiagnosticAlerts(ctx, payload) {
    return diagnosticAlerts()
  },
  async acknowledgeDiagnostics(ctx, payload) {
    return acknowledgeDiagnostics({ keys: payload?.keys, codes: payload?.codes })
  },
  async clearDiagnostics(ctx, payload) {
    if (payload?.confirmed !== true) throw new Error('clearing diagnostics requires explicit confirmation')
          return clearDiagnostics()
  },
  async runEnvironmentCheck(ctx, payload) {
    return runEnvironmentCheck({ deep: payload?.deep === true })
  },
  async repairEnvironment(ctx, payload) {
    if (payload?.confirmed !== true) throw new Error('repairing the environment requires explicit confirmation')
          const actions = (Array.isArray(payload?.actions) ? payload.actions : []).map(String).filter(Boolean)
          return await repairEnvironment({ actions, confirmed: true })
  },
  async getRepairOptions(ctx, payload) {
    return { safe: [...SAFE_REPAIRS], manual: [...MANUAL_REPAIRS], labels: { ...REPAIR_LABELS } }
  },
}

export const settingsRoutes = Object.freeze(routes)
