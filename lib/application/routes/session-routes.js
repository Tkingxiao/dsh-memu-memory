import { SESSION_ROUTE_DEPENDENCIES } from './dependencies/session.js'

const { ENGINE_VERSION, engineStatus, fetchAvailableVersions, DEFAULT_SETTINGS, getSettings, updateSettings, loadState, listLibraries, getLibrary, createLibrary, getSessionBinding, setSessionBinding, ensureSession, ensureLibraryForCwd, deleteSessionBinding, releaseInjected, markReinjectPending, loadPrivateIndex, loadGlobalIndex, readPrivateIndex, readGlobalIndex, normalizeCwd, getWorkspacePolicy, setWorkspacePolicy, storageHealth, effectiveScope, getPromptDomains, memoryRevision, memoryStamp, noteMemoryBeat, privateList, domainOf, decayStrength, appliesToDomain, domainIsolationEnabled, entryInDomainScope, describeDomainScope, visibleToSession, isMemoryEligible, normalizeMemoryContext, listHostModelOptions, discoverForkModels, redactConsolidationSettings, listRecentCurationJobs, hostSurface, workspaceDirectories, maybeMigrateLibraries, getPromptStates, recallCacheStats, graphAdjacencyDiagnostics, diagnosticGraphAdjacency, getMemuConfig, getSummaryConfig, getLocalVectorState, refreshPrivateAutoLinks, record, warn, pageIndexSources, integrationViews, setIntegrationConnection, assertLibraryAccess, RP_TUNING_PROFILE, SETTINGS_ALLOWED_KEYS, SETTINGS_RESETTABLE_KEYS, legacyRuntimeStatus, bindingView, execFor, requireSessionId, promptMeta, engineView, libraryView, archivedLibraryView, folderView, readSessionTitles, sessionCatalog, recentSessions } = SESSION_ROUTE_DEPENDENCIES

const routes = {
  async setMemoryIntegration(ctx, payload) {
    return setIntegrationConnection(payload.id, { enabled: payload.enabled, confirmed: payload.confirmed === true })
  },
  async getState(ctx, payload) {
    const sessionId = payload?.sessionId || null
          const binding = sessionId ? getSessionBinding(sessionId) : null
          const privateIndex = binding?.libraryId ? loadPrivateIndex(binding.libraryId) : { entries: {} }
          const globalIndex = loadGlobalIndex()
          const privateEntries = Object.values(privateIndex.entries || {})
          const globalEntries = Object.values(globalIndex.entries || {})
          return {
            engine: engineView(),
            legacyRuntime: legacyRuntimeStatus(),
            memuConfig: getMemuConfig(),
            summaryConfig: getSummaryConfig(),
            settings: redactConsolidationSettings(getSettings()),
            libraries: libraryView(),
            archivedLibraries: archivedLibraryView(),
            binding: bindingView(binding),
            domain: binding ? domainOf(binding) : 'general',
            folder: binding?.scopeKey ? getWorkspacePolicy(binding.scopeKey) : null,
            effective: binding ? effectiveScope(binding) : null,
            privateCount: privateEntries.filter((e) => e.status !== 'archived' && e.status !== 'suppressed').length,
            pinnedCount: privateEntries.filter((e) => e.layer === 'must_remember' && e.status !== 'archived').length,
            globalCount: globalEntries.filter((e) => (e.status || 'active') === 'active').length,
            jobs: listRecentCurationJobs(10),
            recallCache: recallCacheStats(),
            graphAdjacency: diagnosticGraphAdjacency(graphAdjacencyDiagnostics()),
            // docs/host-versions.md §13.6：宿主接口形状的诊断信息，不参与运行分支判断。
            hostSurface: hostSurface(ctx),
          }
  },
  async diagnoseSession(ctx, payload) {
    // Read-only by design: it must not bind, create a library, or repair
          // anything. Poisoned v4 rows already on disk cannot be fixed from here.
          const sessionId = String(payload?.sessionId || '')
          if (!sessionId) throw new Error('diagnoseSession requires a sessionId')
          const binding = getSessionBinding(sessionId)
          const privateIndex = binding?.libraryId ? loadPrivateIndex(binding.libraryId) : { entries: {} }
          const entries = Object.values(privateIndex.entries || {})
          const health = storageHealth()
          const policy = binding?.scopeKey ? getWorkspacePolicy(binding.scopeKey) : null
          const effective = {
            useLibrary: policy ? policy.useLibrary && binding?.useLibrary !== false : binding?.useLibrary !== false,
            useGlobal: policy ? policy.useGlobal && binding?.useGlobal !== false : binding?.useGlobal !== false,
          }
          return {
            sessionId,
            bound: Boolean(binding),
            libraryId: binding?.libraryId || null,
            libraryName: binding?.libraryId ? getLibrary(binding.libraryId)?.name || null : null,
            domain: binding ? domainOf(binding) : 'general',
            scopeKey: binding?.scopeKey || null,
            folderPolicy: policy,
            sessionSwitches: { useLibrary: binding?.useLibrary !== false, useGlobal: binding?.useGlobal !== false },
            effective,
            counts: {
              active: entries.filter((e) => e.status !== 'archived' && e.status !== 'suppressed').length,
              pinned: entries.filter((e) => e.layer === 'must_remember' && e.status !== 'archived').length,
              marginalized: entries.filter((e) => e.marginalized === true).length,
              openLoop: entries.filter((e) => e.openLoop === true && e.status !== 'archived').length,
              archived: entries.filter((e) => e.status === 'archived').length,
            },
            injection: {
              lastTurnAt: binding?.lastTurnAt || null,
              injectedIds: (binding?.injectedIds || []).length,
              injectedAt: Object.keys(binding?.injectedAt || {}).length,
              reinjectPending: binding?.reinjectPending === true,
              lastRecallError: binding?.lastRecallError || null,
              lastRecallErrorAt: binding?.lastRecallErrorAt || null,
            },
            storage: health,
            prompts: promptMeta(getPromptStates()),
          }
  },
  async getSidebarState(ctx, payload) {
    // The sidebar's first screen in one round trip. It used to be four calls
          // (state + both full-text lists + sessions) and shipped every memory body;
          // previews are capped here and the browser page fetches full text on demand.
          const sessionId = payload?.sessionId || null
          // Heartbeat for every open pane. A pane paints a snapshot and has no way to
          // hear about a write made by a tool call, a curator job, or another window,
          // so it polls this marker and refetches only when it moves. The marker is
          // plugin-wide, not per conversation: the settings page and the standalone
          // WebUI poll it too and neither owns a session. The answer stays tiny — one
          // counter plus one file fingerprint, no entries and no index parsed.
          // `stamp` is the cross-process half: the counter only moves in the process
          // that did the write, the fingerprint moves on disk for everyone.
          if (payload?.revisionOnly === true) {
            noteMemoryBeat()
            return { revision: memoryRevision(), stamp: memoryStamp() }
          }
          if (!sessionId) throw new Error('getSidebarState requires a sessionId')
          // An older version could still be on disk (the user upgraded without restarting).
          // Reads are already correct — `loadPrivateIndex` normalizes the removed `session`
          // level — but opening the sidebar is a good moment to persist the conversion so the
          // files stop disagreeing with what is displayed. Throttled, no-op when clean.
          maybeMigrateLibraries()
          const binding = getSessionBinding(sessionId)
          const folder = binding?.scopeKey ? getWorkspacePolicy(binding.scopeKey) : null
          const effective = binding ? effectiveScope(binding, folder) : null
          const globalIndex = effective?.useGlobal ? readGlobalIndex() : { entries: {} }
          const previewChars = Math.max(40, Math.min(400, Number(payload?.previewChars) || 160))
          const previewLimit = Math.max(1, Math.min(300, Number(payload?.limit) || 60))

          // 域隔离开启后，记忆墙的单库预览也必须过同一道闸，否则侧栏会显示召回永远拿不到
          // 的条目（用户读到的是半套同步）。
          const domainIsolated = domainIsolationEnabled()
          const preview = (index, { domainFiltered = false, libraryId = null } = {}) => {
            const page = pageIndexSources({ sources: [{ scope: domainFiltered ? 'global' : 'private', libraryId, index }], limit: previewLimit,
              viewKey: JSON.stringify(['sidebar', sessionId, binding?.libraryId, binding?.memoryContext, binding?.scopeKey, domainOf(binding), domainFiltered, domainIsolated]),
              filter: e => isMemoryEligible(e) && (domainFiltered || visibleToSession(e, sessionId, binding))
                && (!domainFiltered || !binding || appliesToDomain(e, binding))
                && (!binding || !domainIsolated || entryInDomainScope(e, { domain: domainOf(binding), binding, libraryId })),
            })
            return {
              ...page.summary,
              shown: page.rows.length,
              items: page.rows.map(({ id, entry: e }) => ({
                id,
                title: e.title || '',
                layer: e.layer || 'long_term',
                status: e.status || 'active',
                domain: e.domain || null,
                openLoop: e.openLoop === true,
                marginalized: e.marginalized === true,
                source: e.source || 'inferred',
                marginalReason: e.marginalReason || null,
                unpinnedBy: e.unpinnedBy || null,
                confidence: e.confidence,
                createdAt: e.createdAt || null,
                updatedAt: e.updatedAt || null,
                decay: decayStrength(e),
                preview: String(e.content || '').slice(0, previewChars),
              })),
            }
          }

          // The sidebar preview must follow the same cross-library scope as recall.
          // `privateList` owns that rule (explicit library browsing stays single);
          // the old local `preview(privateIndex)` only read the bound library.
          let privatePreview = null
          if (binding?.libraryId && effective?.useLibrary) {
            try {
              const listed = await privateList({ exec: execFor(sessionId), preferIndex: true, limit: previewLimit })
              const names = new Map()
              const rows = (listed.files || []).map((file) => {
                const entry = file.entry || {}
                const ownerId = file.libraryId || listed.libraryId
                if (!names.has(ownerId)) names.set(ownerId, file.libraryName || getLibrary(ownerId)?.name || null)
                return {
                  id: file.name,
                  libraryId: ownerId,
                  libraryName: names.get(ownerId),
                  title: entry.title || '',
                  layer: entry.layer || 'long_term',
                  status: entry.status || 'active',
                  domain: entry.domain || null,
                  openLoop: entry.openLoop === true,
                  marginalized: entry.marginalized === true,
                  source: entry.source || 'inferred',
                  marginalReason: entry.marginalReason || null,
                  unpinnedBy: entry.unpinnedBy || null,
                  confidence: entry.confidence,
                  createdAt: entry.createdAt || null,
                  updatedAt: entry.updatedAt || null,
                  decay: decayStrength(entry),
                  preview: String(entry.content || '').slice(0, previewChars),
                }
              })
              privatePreview = {
                ...listed.summary,
                crossLibrary: true,
                shown: rows.length,
                items: rows,
              }
            } catch (error) {
              warn(`sidebar private preview fell back to the bound library: ${error?.code || 'LIST_FAILED'}`)
              privatePreview = preview(readPrivateIndex(binding.libraryId), { libraryId: binding.libraryId })
            }
          }
          return {
            binding: bindingView(binding),
            domain: binding ? domainOf(binding) : 'general',
            // 域隔离的可见提示（当前口径 / 同域库 / 无域旧记忆条数），侧栏直接渲染。
            domainScope: binding ? describeDomainScope(binding) : null,
            folder,
            effective,
            // So the reader can tell whether a polled heartbeat is already painted.
            revision: memoryRevision(),
            stamp: memoryStamp(),
            // Only what the first screen paints. The conversation list and the
            // curation-job scan are what made opening the sidebar take seconds; the
            // list is fetched by `listSessions` when the Global tab is opened.
            private: privatePreview,
            global: preview(globalIndex, { domainFiltered: true }),
            domains: getPromptDomains(),
            sidebarSettings: getSettings().sidebarSettings === true,
            lastRecallError: binding?.lastRecallError || null,
          }
  },
  async listFolderSessions(ctx, payload) {
    const scopeKey = normalizeCwd(payload?.scopeKey) || '__default__'
          const state = loadState()
          const catalog = await sessionCatalog(ctx)
          let archived = new Set()
          let members = null
          try {
            const registry = ctx.get?.('workspaceRegistry')
            archived = new Set((registry?.archivedSessionIds || []).map(String))
            const matched = (registry?.list?.() || []).filter((w) =>
              workspaceDirectories(registry, w).some((dir) => normalizeCwd(dir) === scopeKey))
            if (matched.length > 0) {
              const union = new Set()
              for (const w of matched) {
                for (const id of w?.sessionIds || []) union.add(String(id))
              }
              members = union
            }
          } catch {}
          const rows = Object.entries(state.sessions || {})
            .map(([sessionId, binding]) => {
              if (binding.consolidationFork) return null
              const inFolder = binding.scopeKey === scopeKey
                || (binding.libraryId && state.libraries?.[binding.libraryId]?.scopeKey === scopeKey)
              if (!inFolder) return null
              // The host's workspace membership is the display authority: a session
              // removed from the folder is gone from the list even though its log and
              // its memory library still exist. No host catalog means the sidebar is
              // running against an older host; keep old behaviour rather than hide all.
              if (catalog && (!catalog.byId.has(sessionId)
                || archived.has(String(sessionId))
                || (members && !members.has(String(sessionId))))) return null
              const effective = effectiveScope(binding, getWorkspacePolicy(scopeKey))
              return {
                sessionId,
                title: binding.title || binding.label || null,
                libraryId: binding.libraryId || null,
                domain: domainOf(binding),
                useLibrary: binding.useLibrary !== false,
                useGlobal: binding.useGlobal !== false,
                effective,
                lastTurnAt: binding.lastTurnAt || null,
              }
            })
            .filter(Boolean)
            .sort((a, b) => String(b.lastTurnAt || '').localeCompare(String(a.lastTurnAt || '')))
          if (catalog && rows.length > 0) {
            const titles = await readSessionTitles(catalog.sessionQuery, rows.map((r) => r.sessionId))
            for (const row of rows) {
              const title = titles.get(row.sessionId)
              if (title) row.title = title
            }
          }
          return { scopeKey, sessions: rows }
  },
  async getSettingsState(ctx, payload) {
    // Settings never shows a conversation's own counts or the curation job list,
          // so it skips both indexes, the job directory scan, and the binding lookup.
          return {
            integrations: integrationViews(),
            engine: engineView(),
            legacyRuntime: legacyRuntimeStatus(),
            memuConfig: getMemuConfig(),
            summaryConfig: getSummaryConfig(),
            localVector: getLocalVectorState(),
            settings: redactConsolidationSettings(getSettings()),
            libraries: libraryView(),
            archivedLibraries: archivedLibraryView(),
            // Seeds the settings pane's heartbeat with the paint it just made, so the
            // next beat can tell "this is still what I show" from "someone wrote".
            revision: memoryRevision(),
            stamp: memoryStamp(),
          }
  },
  async listVersions(ctx, payload) {
    const result = await fetchAvailableVersions({ force: payload?.force === true })
          return {
            ...result,
            installed: engineStatus().current?.version || null,
            recommendedVersion: ENGINE_VERSION,
          }
  },
  async getSessionPromptState(ctx, payload) {
    // Reusing `getState` here meant every conversation click paid for both memory
          // indexes and the full archive scan.
          const sessionId = payload?.sessionId || null
          const cwd = String(payload?.cwd || '').trim()
          const scopeKey = normalizeCwd(cwd) || '__default__'
          const folder = getWorkspacePolicy(scopeKey)
          const binding = sessionId ? getSessionBinding(sessionId) : null
          return {
            binding: bindingView(binding),
            settings: {
              newSessionPromptDismissed: getSettings().newSessionPromptDismissed === true,
              newSessionDefault: getSettings().newSessionDefault || 'off',
            },
            libraries: listLibraries().map(({ id, name, scopeKey: key }) => ({ id, name, scopeKey: key })),
            // Memory domains accepted by setDomain. Prompt page types are a different
            // concept (getPromptDomains), so this stays a fixed list.
            domains: ['rp', 'coding', 'general', 'mixed'],
            // A folder with both layers off never prompts: there is nothing to ask.
            folder,
            shouldPrompt: folder.useLibrary !== false || folder.useGlobal !== false,
          }
  },
  async listFolders(ctx, payload) {
    return folderView(ctx)
  },
  async setFolderPolicy(ctx, payload) {
    {
          const scopeKey = normalizeCwd(payload?.scopeKey) || '__default__'
          const patch = {}
          for (const key of ['useLibrary', 'useGlobal']) {
            if (typeof payload?.[key] === 'boolean') patch[key] = payload[key]
          }
          // Turning the private switch on should make the folder usable immediately,
          // even if it never had a library. Also backfill conversations in this folder
          // that already opted into private memory but were left without a library
          // (they were created while the folder switch was off). Turning it off leaves
          // the existing library and bindings alone.
          if (patch.useLibrary === true) {
            const library = ensureLibraryForCwd(scopeKey)
            for (const [sessionId, binding] of Object.entries(loadState().sessions || {})) {
              if (binding.libraryId || binding.useLibrary === false || normalizeCwd(binding.scopeKey) !== scopeKey) continue
              setSessionBinding(sessionId, { libraryId: library.id, useLibrary: true })
            }
          }
          const policy = setWorkspacePolicy(scopeKey, patch)
          return { policy, folders: folderView(ctx).folders }
        }
        // "Restore defaults" is server-owned on purpose: the UI must not keep its own
        // copy of the numbers, or the two drift and a reset writes last release's
        // tuning. Only the knobs this page shows are reset — backend, credentials,
        // prompt pages and per-folder policies are user setup, not tuning.
  },
  async resetSettings(ctx, payload) {
    const patch = {}
          for (const key of SETTINGS_RESETTABLE_KEYS) patch[key] = DEFAULT_SETTINGS[key]
          return redactConsolidationSettings(updateSettings(patch))
  },
  async setSettings(ctx, payload) {
    const patch = payload?.patch && typeof payload.patch === 'object' ? payload.patch : {}
          const clean = {}
          for (const [k, v] of Object.entries(patch)) if (SETTINGS_ALLOWED_KEYS.has(k)) clean[k] = v
          const beforeMode = getSettings().autoLinkMode
          const saved = redactConsolidationSettings(updateSettings(clean))
          // 切换到确定性写边时补一次全量重算：off/suggest 期间确认过的实体状态已是
          // confirmed，日常按 ids 的增量不会碰它们，否则提及边会永久缺失。
          if (clean.autoLinkMode === 'deterministic' && beforeMode !== 'deterministic') {
            try {
              for (const lib of listLibraries()) {
                await refreshPrivateAutoLinks({ libraryId: lib.id, full: true })
              }
            } catch (error) {
              try { warn('auto-link rebuild after mode switch skipped: ' + (error?.message || error)) } catch {}
            }
          }
          return saved
  },
  async applyRpProfile(ctx, payload) {
    // 显式应用 RP 推荐配置：只写安全键，不触碰模型/路径/密钥，不自动调用。
          return redactConsolidationSettings(updateSettings({ ...RP_TUNING_PROFILE }))
  },
  async listForkModelOptions(ctx, payload) {
    // 整理 fork 模型选择器的数据源：宿主已激活 route 的 provider/model 目录 +
          // custom/discovery 能力位。llm service 缺席返回空目录，设置页照常渲染。
          return await listHostModelOptions(ctx)
  },
  async discoverForkModels(ctx, payload) {
    // UI「拉取模型列表」：把草稿端点转给宿主模型发现（dsh-llm-pi-ai）。apiKey 是
          // 一次性草稿凭据（或 useStoredKey 复用已保存的 custom key），只进发现请求，
          // 不进日志、不进回包；结果/错误都是结构化的，UI 直接渲染。
          return await discoverForkModels(ctx, {
            baseURL: payload?.baseURL,
            api: payload?.api,
            apiKey: payload?.apiKey,
            useStoredKey: payload?.useStoredKey === true,
          }, getSettings())
  },
  async setSessionScope(ctx, payload) {
    const sessionId = requireSessionId(payload)
          const patch = {}
          for (const key of ['useLibrary', 'useGlobal']) {
            if (typeof payload?.[key] === 'boolean') patch[key] = payload[key]
          }
          const before = getSessionBinding(sessionId)
          if (!before) throw new Error('session is not bound to a memory library')
          // The folder policy is the ceiling: a conversation may narrow its own
          // switches but never widen them past the folder. Report the clamp so the UI
          // can say why a toggle snapped back.
          const scope = effectiveScope(before, getWorkspacePolicy(before.scopeKey))
          const clamped = []
          if (patch.useLibrary === true && scope.libraryBlocked) {
            delete patch.useLibrary
            clamped.push({ field: 'useLibrary', reason: 'folder' })
          }
          if (patch.useGlobal === true && scope.globalBlocked) {
            delete patch.useGlobal
            clamped.push({ field: 'useGlobal', reason: 'folder' })
          }
          // Turning private memory on must also create/adopt the folder library. The
          // old path only flipped the switch, leaving libraryId null forever when the
          // conversation had been created while private memory was off.
          if (patch.useLibrary === true && before.scopeKey) {
            const current = before.libraryId ? getLibrary(before.libraryId) : null
            if (!current || current.archived === true) {
              const ensured = ensureLibraryForCwd(before.scopeKey)
              patch.libraryId = ensured.id
            }
          }
          // 「询问未作答先压到关闭」不是用户作答：不能留下 chosen 凭据，否则下一次
          // 弹窗会把 scopeChosen 当成已答，覆盖设置里的「不再询问默认范围」。
          if (Object.keys(patch).length && payload?.source !== 'default-off') patch.scopeSource = 'chosen'
          const binding = setSessionBinding(sessionId, patch)
          return { binding: bindingView(binding), effective: effectiveScope(binding), clamped }
  },
  async setMemoryContext(ctx, payload) {
    const sessionId = requireSessionId(payload)
          if (!getSessionBinding(sessionId)) throw new Error('no bound session')
          if (getSessionBinding(sessionId).memoryIntegration) throw new Error('disconnect the memory integration before changing its managed context')
          const context = normalizeMemoryContext(payload?.context)
          const sceneTime = payload?.sceneTime || null
          if (sceneTime && !Number.isFinite(Date.parse(sceneTime))) throw new Error('sceneTime must be an explicit ISO date/time')
          releaseInjected(sessionId)
          markReinjectPending(sessionId)
          return bindingView(setSessionBinding(sessionId, { memoryContext: context, sceneTime }))
  },
  async initSession(ctx, payload) {
    const sessionId = requireSessionId(payload)
          const cwd = String(payload?.cwd || '').trim()
          // A library is a folder. Without one there is nothing to bind, and creating
          // the placeholder bucket would pollute the library list with a fake workspace.
          if (!cwd || cwd === '__default__') throw new Error('this conversation has no workspace folder yet; pick a folder first')
          const binding = ensureSession(sessionId, {
            cwd,
            agentPreset: payload?.agentPreset,
            libraryId: payload?.libraryId ? String(payload.libraryId) : null,
            // The prompt's "no memory" answer must not create a library as a side
            // effect; only an explicit create/auto choice passes createLibrary.
            createLibrary: payload?.createLibrary !== false,
          })
          return { binding: bindingView(binding), libraries: libraryView() }
  },
  async setDomain(ctx, payload) {
    const sessionId = requireSessionId(payload)
          if (getSessionBinding(sessionId)?.memoryIntegration) throw new Error('disconnect the memory integration before changing its managed policy')
          const domain = payload?.domain
          const allowed = ['rp', 'coding', 'general', 'mixed']
          if (domain !== null && !allowed.includes(domain) && !String(domain || '').startsWith('project:')) {
            throw new Error('invalid domain')
          }
          // 显式答案（弹窗确认或侧栏选择器）留下 chosen 凭据：gate 见到它就不再问
          // （issue #2 缺陷 2 的另一半——隐式绑定与显式绑定从此可区分）。
          return bindingView(setSessionBinding(sessionId, { domainOverride: domain, domainSource: 'chosen' }))
  },
  async logClientEvent(ctx, payload) {
    // WebUI 客户端侧的错误上报（issue #2）：弹窗未渲染时组件 state 里的错误
          // 谁也看不见，落进活动日志才可发现。本路由永不抛错——日志失败不能雪上加霜。
          const message = String(payload?.message || 'client event').slice(0, 400)
          return { entry: record({
            kind: payload?.kind === 'error' ? 'error' : 'system',
            level: 'warn',
            sessionId: typeof payload?.sessionId === 'string' && payload.sessionId.trim() ? payload.sessionId.trim() : null,
            message,
            detail: payload?.detail == null ? null : String(payload.detail).slice(0, 2000),
          }) }
  },
  async setLibrary(ctx, payload) {
    const sessionId = requireSessionId(payload)
          const libraryId = String(payload?.libraryId || '')
          if (!getLibrary(libraryId)) throw new Error('library not found')
          assertLibraryAccess(getLibrary(libraryId), getSessionBinding(sessionId))
          if (getSessionBinding(sessionId)?.memoryIntegration) throw new Error('disconnect the memory integration before changing its managed library')
          releaseInjected(sessionId)
          markReinjectPending(sessionId)
          return bindingView(setSessionBinding(sessionId, { libraryId }))
  },
  async unbindSession(ctx, payload) {
    const sessionId = requireSessionId(payload)
          if (getSessionBinding(sessionId)?.memoryIntegration) throw new Error('disconnect the memory integration first')
          deleteSessionBinding(sessionId)
          return { ok: true }
  },
  async listSessions(ctx, payload) {
    const sessions = await recentSessions(ctx, payload?.limit)
          // 手动整理按钮需要「这个库绑了哪些对话」。绑定表里本来就有 libraryId
          // （boundSessions 计数用的就是它），这里只补一个只读字段：不新增端点、
          // 不动鉴权，整理仍然走会话维度的 generatePrivate（与侧边栏同一通道）。
          const bindings = loadState().sessions || {}
          return { sessions: sessions.map(row => ({ ...row, libraryId: bindings[row.id]?.libraryId || null })) }
  },
}

export const sessionRoutes = Object.freeze(routes)
