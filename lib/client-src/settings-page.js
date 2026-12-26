import { React } from './react.js'
import { SETTINGS_PAGES, h } from './constants.js'
import { EntityMergeReviewPanel } from './entity-review.js'
import { GraphStudioPanel } from './graph.js'
import { LegacyRuntimeModal } from './legacy-runtime.js'
import { LexiconPanel } from './lexicon.js'
import { BrowserMemoryCard, MemoryPageMore, memoryPool, memoryPoolStatus, useMemoryPages } from './memory-browser.js'
import { MemoryWallPanel } from './memory-wall.js'
import { openWebUiPage, useCurrentSession, useRpc } from './rpc.js'
import { SessionActionsPanel, libraryOptionLabel } from './session-scope.js'
import { broadcastMemoryWrite, memoryWriteListeners, notifyMemoryWrite, sidebarMarker, useMemoryBeat } from './sync.js'
import { NAV_GAP, NAV_ITEM_H, S, V } from './theme.js'
import { ActivityBars, Button, CheckRow, CommaListInput, Empty, Field, GlyphChart, GlyphFolder, GlyphGauge, GlyphGlobe, GlyphLayers, GlyphQuestion, GlyphSearch, GlyphSliders, GlyphStack, GlyphText, HitScatter, INJECT_LABELS, InboundToolsInput, LAYER_LABELS, Modal, STATUS_LABELS, Section, Tag, Toggle, domainText, enumText, logMessageClass, logRowClass, logRowState, sessionLabel, useDebouncedValue } from './ui-primitives.js'
import { SettingsConnectionSection } from './settings/connection-section.js'
import { SettingsBrowserSection } from './settings/browser-section.js'
import { SettingsEngineSection } from './settings/engine-section.js'
import { SettingsFoldersSection } from './settings/folders-section.js'
import { SettingsGlobalPromptsSection } from './settings/global-prompts-section.js'
import { SettingsHelpLogsSection, renderReportTextArea } from './settings/help-logs-section.js'
import { SettingsLibrariesSection } from './settings/libraries-section.js'
import { SettingsEntityMergeReviewPanelPage, SettingsGraphSection } from './settings/memory-sections.js'
import { createSettingsPageActions } from './settings/page-actions.js'
import { SETTINGS_PAGE_INDEX, createSettingsPageDefs, deriveSettingsPageView, settingsCopyText, settingsPageFromHash } from './settings/page-model.js'
import { settingsPageShell } from './settings/page-shell.js'
import { SettingsSettingsSection } from './settings/settings-section.js'
import { SettingsStatsSection } from './settings/stats-section.js'

function SettingsPage({ ctx, t, embedded, standalone = false }) {
  const PAGE = SETTINGS_PAGE_INDEX
  const call = useRpc(ctx)
  const sessionId = useCurrentSession(ctx)
  const [state, setState] = React.useState(null)
  const [prompts, setPrompts] = React.useState([])
  const [promptsLoaded, setPromptsLoaded] = React.useState(false)
  const [drafts, setDrafts] = React.useState({})
  const [sessions, setSessions] = React.useState([])
  const [globalFiles, setGlobalFiles] = React.useState([])
  const [globalLoaded, setGlobalLoaded] = React.useState(false)
  const [selected, setSelected] = React.useState([])
  const [curationParent, setCurationParent] = React.useState('')
  const [job, setJob] = React.useState(null)
  const [error, setError] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [vectorOperation, setVectorOperation] = React.useState('')
  const [integrationConfirm, setIntegrationConfirm] = React.useState(null)
  const [integrationBusy, setIntegrationBusy] = React.useState(false)
  const [vectorError, setVectorError] = React.useState('')
  // 每张卡片各自记下载来源；没选过就用目录的默认顺序（第一个已固定的 provider）。
  const [vectorProvider, setVectorProvider] = React.useState({})
  const [runtimeSource, setRuntimeSource] = React.useState('')
  // Polling gives us bytes every 2.5s; this turns consecutive samples into a
  // client-side MB/s fallback when the backend has not produced one yet.
  const progressSpeedRef = React.useRef(new Map())
  // 全局记忆页"查看此记忆"的接力棒：带着 id 切到 MemU 记忆页，墙直接开对应抽屉。
  const [wallFocus, setWallFocus] = React.useState(null)
  // 关系图谱是沉浸式页面：默认解除 980px 宽度锁，用户还能收起左导航腾满宽度。
  const [graphNavHidden, setGraphNavHidden] = React.useState(false)
  // Success messages need their own slot: reusing `error` would paint a good
  // outcome in red and make the next real failure easy to miss.
  const [notice, setNotice] = React.useState('')
  const [configDraft, setConfigDraft] = React.useState(null)
  const [configBusy, setConfigBusy] = React.useState(false)
  const [configNotice, setConfigNotice] = React.useState('')
  const [page, setPage] = React.useState(() => settingsPageFromHash(standalone, standalone ? window.location.hash : ''))
  // 窄屏导航是横向滚动的标签条：切页后把当前标签滚进可视区，
  // 否则点了右侧的页再回来时高亮项停在屏外，看起来像没选中。
  const navListRef = React.useRef(null)
  React.useEffect(() => {
    const list = navListRef.current
    if (!list || list.scrollWidth <= list.clientWidth + 2) return
    const item = list.querySelector('.dshm-nav-item.on')
    if (!item) return
    const left = item.offsetLeft - (list.clientWidth - item.offsetWidth) / 2
    try { list.scrollTo({ left: Math.max(0, left), behavior: 'smooth' }) } catch { list.scrollLeft = Math.max(0, left) }
  }, [page, Boolean(state)])
  const curationKey = JSON.stringify([curationParent, selected, page])
  const curationSelection = React.useRef(null)
  if (curationSelection.current?.key !== curationKey) curationSelection.current = { key: curationKey }
  const curationOwner = curationSelection.current
  const curationPending = React.useRef(false)
  React.useEffect(() => () => { curationSelection.current = null }, [])
  const pendingSettings = React.useRef({})
  // 保存失败的 patch 单独存放：绝不放回 pending（否则 adoptState 每次心跳把
  // 失败值盖到服务端返回值上，永远回滚不了），并驱动一个不自动消失的标记。
  const [failedPatch, setFailedPatch] = React.useState(null)
  // Hook order is a contract: every hook below must run on every render,
  // including the loading branch (`if (!state) return ...` further down).
  // Putting these next to the other state declarations is what keeps the
  // count stable — a hook after that early return is React error #310.
  const [logKind, setLogKind] = React.useState('')
  const [logQueryInput, setLogQueryInput] = React.useState('')
  const [logQuery, setLogQuery] = React.useState('')
  const [logRows, setLogRows] = React.useState([])
  const [logStats, setLogStats] = React.useState(null)
  const [logBusy, setLogBusy] = React.useState(false)
  const [logNotice, setLogNotice] = React.useState('')
  const logLoadSeq = React.useRef(0)
  const loadLogs = React.useCallback(async () => {
    const seq = ++logLoadSeq.current
    setLogBusy(true)
    try {
      const data = await call('getActivityLog', { limit: 300, kind: logKind || undefined, q: logQuery || undefined })
      if (seq !== logLoadSeq.current) return
      setLogRows(Array.isArray(data?.events) ? data.events : [])
      setLogStats(data?.stats || null)
      setLogNotice('')
    } catch (error) { if (seq === logLoadSeq.current) setLogNotice(String(error?.message || error)) } finally { if (seq === logLoadSeq.current) setLogBusy(false) }
  }, [call, logKind, logQuery])
  React.useEffect(() => { if (page === PAGE.logs) void loadLogs() }, [page, loadLogs])
  // ------------------------------------------------ 诊断（2026-11-21）
  // 与活动日志完全分开的一套状态：活动日志讲"记忆发生了什么"，诊断讲"插件自己哪里
  // 坏了"。故障取证需要 stderr 尾巴、目录和修复动作，塞进日志只会把日志淹掉。
  const [diagRows, setDiagRows] = React.useState([])
  const [diagStats, setDiagStats] = React.useState(null)
  const [diagEnv, setDiagEnv] = React.useState(null)
  const [diagReport, setDiagReport] = React.useState(null)
  const [reportFallback, setReportFallback] = React.useState(false)
  const [helpReportText, setHelpReportText] = React.useState('')
  // The page already fetched a bounded, server-redacted snapshot. Invoke
  // native sharing directly in the click gesture, before any asynchronous RPC.
  const reportReady = diagReport?.redacted === true && typeof diagReport.text === 'string' && diagReport.text.length > 0
  const reportName = `dsh-memu-memory-diagnostics-${String(diagReport?.generatedAt || '').replace(/[^0-9T]/g, '') || 'report'}.json`
  const shareFile = React.useMemo(() => {
    if (!reportReady || typeof navigator === 'undefined' || typeof navigator.share !== 'function' || typeof File !== 'function') return null
    try {
      const file = new File([diagReport.text], reportName, { type: 'application/json' })
      return navigator.canShare?.({ files: [file] }) ? file : null
    } catch { return null }
  }, [diagReport, reportReady, reportName])
  const [diagBusy, setDiagBusy] = React.useState(false)
  const [diagNotice, setDiagNotice] = React.useState('')
  const [diagLevel, setDiagLevel] = React.useState('')
  const [diagQueryInput, setDiagQueryInput] = React.useState('')
  const appliedDiagFilter = React.useRef({ level: '', q: '' })
  const [helpStep, setHelpStep] = React.useState('helpStep1')
  const diagRequest = React.useRef(0)
  // 启动提醒：只在主页弹一次；确认后写进服务端的 acknowledged.json，之后的"新"按
  // 累积次数判断，所以同一问题不会每次开机都弹。
  const [startupAlerts, setStartupAlerts] = React.useState([])
  // The report and environment are independent of the record filters. Replacing
  // their results must not trigger another check or overwrite a repair receipt.
  const loadDiagnostics = React.useCallback(async ({ recordsOnly = false, withCheck = true } = {}) => {
    const request = ++diagRequest.current
    const { level, q } = appliedDiagFilter.current
    setDiagBusy(true)
    try {
      const pending = [call('getDiagnostics', { limit: 100, level: level || undefined, q: q || undefined })]
      if (!recordsOnly) {
        pending.push(call('getDiagnosticReport', { limit: 100 }))
        if (withCheck) pending.push(call('runEnvironmentCheck', {}))
      }
      const results = await Promise.allSettled(pending)
      if (request !== diagRequest.current) return
      const data = results[0].value
      setDiagRows(Array.isArray(data?.items) ? data.items : [])
      setDiagStats(data?.stats || null)
      if (!recordsOnly) {
        setDiagReport(results[1].value?.redacted === true ? results[1].value : null)
        setReportFallback(false)
        if (withCheck) setDiagEnv(results[2].value || null)
      }
      setDiagNotice(results.filter(result => result.status === 'rejected').map(result => String(result.reason?.message || result.reason)).join('; '))
    } catch (error) { if (request === diagRequest.current) setDiagNotice(String(error?.message || error)) }
    finally { if (request === diagRequest.current) setDiagBusy(false) }
  }, [call])
  const filterDiagnostics = (level, q) => {
    if (diagBusy) return
    setDiagLevel(level)
    appliedDiagFilter.current = { level, q }
    void loadDiagnostics({ recordsOnly: true })
  }
  React.useEffect(() => {
    if (page !== PAGE.diagnostics) return undefined
    void loadDiagnostics()
    return () => { diagRequest.current++ }
  }, [loadDiagnostics, page])
  const runRepair = React.useCallback(async (actions) => {
    if (!Array.isArray(actions) || !actions.length) return
    setDiagBusy(true)
    try {
      const outcome = await call('repairEnvironment', { actions, confirmed: true })
      const failed = (outcome?.results || []).filter(result => !result.ok)
      const message = failed.length
        ? `${t('diagRepairFailedMsg')}: ${failed.map(result => `${result.action} ${result.detail}`).join('; ')}`
        : t('diagRepairDone')
      setDiagEnv(outcome?.after || null)
      await loadDiagnostics({ withCheck: !outcome?.after })
      setDiagNotice(message)
    } catch (error) { setDiagNotice(String(error?.message || error)) } finally { setDiagBusy(false) }
  }, [call, loadDiagnostics, t])
  React.useEffect(() => {
    let alive = true
    void (async () => {
      try {
        const data = await call('getDiagnosticAlerts', {})
        if (alive) setStartupAlerts(Array.isArray(data?.alerts) ? data.alerts : [])
      } catch {}
    })()
    return () => { alive = false }
  }, [call])
  const dismissAlerts = async (openDiagnostics) => {
    const keys = startupAlerts.map(alert => alert.key).filter(Boolean)
    setStartupAlerts([])
    try { await call('acknowledgeDiagnostics', { keys }) } catch {}
    if (openDiagnostics) setPage(PAGE.diagnostics)
  }
  const settingsTimer = React.useRef(null)
  const saveChain = React.useRef(Promise.resolve())
  const [resetArmed, setResetArmed] = React.useState(false)
  const [actionArmed, setActionArmed] = React.useState('')
  const confirmAction = key => {
    if (actionArmed !== key) { setActionArmed(key); return false }
    setActionArmed('')
    return true
  }
  const actionLabel = (key, label) => actionArmed === key ? t('confirmAction') : label
  React.useEffect(() => {
    if (!error && !notice && !configNotice) return undefined
    const timer = setTimeout(() => { setError(''); setNotice(''); setConfigNotice('') }, 2600)
    return () => clearTimeout(timer)
  }, [error, notice, configNotice])
  const [folders, setFolders] = React.useState([])
  const [foldersLoaded, setFoldersLoaded] = React.useState(false)
  const [folderBusy, setFolderBusy] = React.useState('')
  const [expandedFolders, setExpandedFolders] = React.useState(() => new Set())
  const [folderSessions, setFolderSessions] = React.useState({})
  const [newLibName, setNewLibName] = React.useState('')
  const [entryLibraryId] = React.useState(() => standalone ? new URLSearchParams(window.location.search).get('libraryId') || '' : '')
  const [browseLibId, setBrowseLibId] = React.useState(entryLibraryId)
  const reviewsRequest = React.useRef(0)
  const statsRequest = React.useRef(0)
  const [browseBusy, setBrowseBusy] = React.useState(false)
  // 'active' | 'archived'. Archiving used to be a one-way door in the UI: the entry
  // stayed in the same list with a different tag, so the mess you were trying to
  // tidy up never actually left. Two lists, and only the archived one offers delete.
  const [browseView, setBrowseView] = React.useState('active')
  const [browseQuery, setBrowseQuery] = React.useState('')
  const [browseDomain, setBrowseDomain] = React.useState('')
  const browseSearch = useDebouncedValue(browseQuery.trim())
  const browsePager = useMemoryPages({ call, method: 'browseLibrary', rowsKey: 'files', nextLimit: 120,
    enabled: page === PAGE.browser && !!browseLibId && browseQuery.trim() === browseSearch,
    payload: { libraryId: browseLibId, query: browseSearch || undefined,
      domain: browseDomain || undefined, status: memoryPoolStatus(browseView) },
    refreshKey: `${state?.revision ?? ''}:${state?.stamp ?? ''}` })
  const browseFiles = browsePager.data.files || []
  const browseSource = browsePager.data.source || ''
  // Permanent deletion is two clicks, and only for the row that was armed.
  const [deleteArmed, setDeleteArmed] = React.useState('')
  React.useEffect(() => {
    if (!actionArmed && !deleteArmed) return undefined
    const timer = setTimeout(() => { setActionArmed(''); setDeleteArmed('') }, 2500)
    return () => clearTimeout(timer)
  }, [actionArmed, deleteArmed])
  // A memory with a date is the common case for a real plan ("明天考试"), so the
  // create form asks for it up front instead of leaving the field to the RPC.
  const [newMem, setNewMem] = React.useState({ title: '', content: '', layer: 'long_term', salientDate: '' })
  const [reviews, setReviews] = React.useState([])
  const [reviewDrafts, setReviewDrafts] = React.useState({})
  const [versionInfo, setVersionInfo] = React.useState(null)
  const [versionBusy, setVersionBusy] = React.useState(false)
  const [backups, setBackups] = React.useState([])
  const [backupsLoaded, setBackupsLoaded] = React.useState(false)
  const [engineSizes, setEngineSizes] = React.useState({})
  const [legacyRuntime, setLegacyRuntime] = React.useState(null)
  const [legacyRuntimeToken, setLegacyRuntimeToken] = React.useState('')
  const [legacyRuntimeModalOpen, setLegacyRuntimeModalOpen] = React.useState(false)
  const [promptPage, setPromptPage] = React.useState('general')
  const [promptScope, setPromptScope] = React.useState('private')
  const [promptDomains, setPromptDomains] = React.useState([])
  const [newDomainId, setNewDomainId] = React.useState('')
  // Statistics page: one library at a time, fetched on demand (it reads the
  // whole index for the scatter, so it is not part of the first paint).
  const [statsLibId, setStatsLibId] = React.useState('')
  const [statsData, setStatsData] = React.useState(null)
  const [statsBusy, setStatsBusy] = React.useState(false)
  // Which snapshot the painted settings belong to (task E). Refetched only when
  // the marker moves, so a write made in another window lands within one beat.
  const markerRef = React.useRef(null)
  // 整理 fork 的宿主模型目录（listForkModelOptions）：切到 host/custom 时懒加载一次并
  // 缓存。失败只置 error 状态，相关行降级为手填输入——用户不被卡死。
  const [forkCatalog, setForkCatalog] = React.useState(null)
  const [forkCatalogState, setForkCatalogState] = React.useState('idle')
  // custom 模式的 key 草稿：密码框只养草稿，留空或删光都不覆盖已存的 key
  //（后端 updateSettings 对空串的语义是「清空」，所以 UI 只在有输入时才写）。
  const [forkKeyDraft, setForkKeyDraft] = React.useState('')
  const [forkDiscoverBusy, setForkDiscoverBusy] = React.useState(false)
  const [forkDiscoverNote, setForkDiscoverNote] = React.useState('')
  React.useEffect(() => {
    if (!forkDiscoverNote) return undefined
    const timer = setTimeout(() => setForkDiscoverNote(''), 2600)
    return () => clearTimeout(timer)
  }, [forkDiscoverNote])
  const [forkDiscoverModels, setForkDiscoverModels] = React.useState(null)
  const forkCatalogLoadingRef = React.useRef(false)

  const adoptState = (value) => {
    setState({ ...value, settings: { ...value?.settings, ...pendingSettings.current } })
    markerRef.current = sidebarMarker(value)
    setLegacyRuntime(value?.legacyRuntime || null)
    setBrowseLibId((prev) => prev || value?.libraries?.[0]?.id || '')
    if (value?.memuConfig) {
      setConfigDraft((prev) => prev || {
        provider: value.memuConfig.provider || 'openai',
        model: value.memuConfig.model || '',
        baseUrl: value.memuConfig.baseUrl || '',
        apiKey: '',
      })
    }
  }

  // The first paint only needs settings, libraries, and engine status. Loading
  // prompts, global files, sessions, reviews, and job history here is what made
  // opening MemU settings feel stuck: five RPCs, two of them full scans.
  const refreshSeqRef = React.useRef(0)
  const refresh = React.useCallback(async () => {
    const seq = ++refreshSeqRef.current
    try {
      const next = await call('getSettingsState', {})
      if (seq !== refreshSeqRef.current) return true
      adoptState(next)
      return true
    } catch (e) {
      setError(String(e?.message || e))
      return false
    }
  }, [call])
  const flushSettings = React.useCallback(() => {
    clearTimeout(settingsTimer.current)
    const patch = pendingSettings.current
    if (!Object.keys(patch).length) return saveChain.current
    pendingSettings.current = {}
    saveChain.current = saveChain.current.catch(() => {}).then(async () => {
      let error
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await call('setSettings', { patch })
          // 成功保存的键从失败暂存里剔除：残留 failedPatch 不会在之后「重试保存」时把旧非法值写回。
          setFailedPatch(prev => {
            if (!prev) return null
            const next = { ...prev }
            for (const key of Object.keys(patch)) delete next[key]
            return Object.keys(next).length ? next : null
          })
          broadcastMemoryWrite('settings')
          return
        } catch (failure) { error = failure }
      }
      setFailedPatch(prev => ({ ...(prev || {}), ...patch }))
      console.warn('dsh-memu-memory: settings save failed after retry')
      setError(String(error?.message || error))
      void refresh()
    })
    return saveChain.current
  }, [call, refresh])
  React.useEffect(() => {
    const flush = () => { void flushSettings() }
    window.addEventListener?.('pagehide', flush)
    return () => { window.removeEventListener?.('pagehide', flush); clearTimeout(settingsTimer.current); flush() }
  }, [flushSettings])
  // 宿主模型目录懒加载：切到 host/custom 时拉一次，缓存在组件状态里，之后不再重复
  // 拉取。目录不可用时降级为手动填写，保持设置页可用。
  const loadForkCatalog = React.useCallback(async () => {
    if (forkCatalogLoadingRef.current) return
    forkCatalogLoadingRef.current = true
    setForkCatalogState('loading')
    try {
      setForkCatalog(await call('listForkModelOptions', {}))
      setForkCatalogState('loaded')
    } catch {
      setForkCatalog(null)
      setForkCatalogState('error')
    } finally {
      forkCatalogLoadingRef.current = false
    }
  }, [call])
  React.useEffect(() => {
    if (!standalone) return undefined
    const sync = () => {
      const index = SETTINGS_PAGES.indexOf(String(window.location.hash || '').replace(/^#\/settings\//, ''))
      if (index >= 0) setPage(index)
    }
    window.addEventListener('hashchange', sync)
    return () => window.removeEventListener('hashchange', sync)
  }, [standalone])
  React.useEffect(() => {
    if (standalone) {
      window.history.replaceState(null, '', '#/settings/' + SETTINGS_PAGES[page])
      window.dispatchEvent?.(new Event('dsh-memu-memory:navigation'))
    }
  }, [standalone, page])
  React.useEffect(() => {
    if (!resetArmed) return undefined
    const timer = setTimeout(() => setResetArmed(false), 2500)
    return () => clearTimeout(timer)
  }, [resetArmed])

  const refreshEngine = React.useCallback(async () => {
    try {
      const engine = await call('getEngine', {})
      setState((prev) => (prev ? { ...prev, engine } : prev))
    } catch {}
  }, [call])

  const loadPrompts = React.useCallback(async () => {
    try {
      const res = await call('getPrompts', {})
      const list = res?.prompts || []
      setPrompts(list)
      setPromptDomains(res?.domains || [])
      setDrafts((prev) => {
        const next = { ...prev }
        for (const p of list) if (next[p.key] === undefined) next[p.key] = p.text
        return next
      })
      setPromptsLoaded(true)
    } catch (e) { setError(String(e?.message || e)) }
  }, [call])

  const loadSessions = React.useCallback(async () => {
    try {
      const res = await call('listSessions', { limit: 80 })
      setSessions(res?.sessions || [])
    } catch (e) { setError(String(e?.message || e)) }
  }, [call])

  const loadGlobal = React.useCallback(async () => {
    try {
      const res = await call('listGlobal', {})
      setGlobalFiles(res?.files || [])
      setGlobalLoaded(true)
    } catch (e) { setError(String(e?.message || e)) }
  }, [call])

  // Two queues: the global curator's and the currently browsed library's. They
  // are shown in one list because "something needs a human decision" is one job,
  // and each row says which library it came from.
  const loadReviews = React.useCallback(async () => {
    const requestId = ++reviewsRequest.current
    try {
      const [globalQueue, privateQueue] = await Promise.all([
        call('listReviews', sessionId ? { sessionId } : {}),
        browseLibId
          ? call('listReviews', { libraryId: browseLibId })
          : Promise.resolve({ items: [] }),
      ])
      if (requestId !== reviewsRequest.current) return
      setReviews([...(privateQueue?.items || []), ...(globalQueue?.items || [])])
    } catch (e) { if (requestId === reviewsRequest.current) setError(String(e?.message || e)) }
  }, [call, browseLibId, sessionId])
  React.useEffect(() => { setReviews([]) }, [sessionId])

  const loadFolders = React.useCallback(async () => {
    try {
      const res = await call('listFolders', {})
      setFolders(res?.folders || [])
      setFoldersLoaded(true)
    } catch (e) { setError(String(e?.message || e)) }
  }, [call])

  const loadStatsFor = React.useCallback(async (libraryId) => {
    const requestId = ++statsRequest.current
    if (!libraryId) { setStatsData(null); return }
    setStatsBusy(true)
    try {
      const next = await call('getStats', { libraryId, days: 30 })
      if (requestId === statsRequest.current) setStatsData(next && typeof next === 'object' ? { ...next, libraryId } : next)
    } catch (e) {
      if (requestId === statsRequest.current) {
        setError(String(e?.message || e))
        setStatsData(null)
      }
    } finally { if (requestId === statsRequest.current) setStatsBusy(false) }
  }, [call])

  const loadFolderSessions = React.useCallback(async (scopeKey) => {
    try {
      const res = await call('listFolderSessions', { scopeKey })
      setFolderSessions((prev) => ({ ...prev, [scopeKey]: res?.sessions || [] }))
    } catch (e) { setError(String(e?.message || e)) }
  }, [call])

  const loadVersions = React.useCallback(async (force = false) => {        setVersionBusy(true)
    try {
      setVersionInfo(await call('listVersions', { force }))
    } catch (e) {
      setVersionInfo({ ok: false, versions: [], errors: [String(e?.message || e)] })
    } finally { setVersionBusy(false) }
  }, [call])

  React.useEffect(() => { void refresh() }, [refresh])
  // Changes made in the standalone WebUI arrive on the shared channel; refetch
  // so a switch the user just flipped there is not shown as stale here.
  React.useEffect(() => {
    const onWrite = () => { void refresh() }
    memoryWriteListeners.add(onWrite)
    return () => { memoryWriteListeners.delete(onWrite) }
  }, [refresh])
  // Writes we cannot hear about over the channel — a tool call, a curator job,
  // another host process — land through the on-disk half of the marker.
  const vectorWorking = !!vectorOperation || ['downloading', 'verifying', 'installing'].includes(state?.localVector?.runtime?.status || '') || Object.values(state?.localVector?.installations || {}).some(item => ['downloading', 'verifying'].includes(item.status)) || ['preparing', 'prepared', 'syncing', 'switching'].includes(state?.localVector?.vector?.pending?.status)
  useMemoryBeat({ call, markerRef, onBeat: refresh, force: vectorWorking })
  // 引擎体积与可安装版本只在总览页的引擎卡消费：首屏（记忆墙）不为它们
  // 多发两个 RPC——宿主桥接可能串行处理请求，慢一个就拖住整页首帧。
  // 体积要遍历旧版引擎目录，打开总览页后再问；安装完成后版本号变化会重问。
  React.useEffect(() => {
    if (page !== PAGE.overview) return undefined
    let alive = true
    void (async () => {
      try {
        const res = await call('getEngineSizes', {})
        if (alive && res?.sizes) setEngineSizes(res.sizes)
      } catch {}
    })()
    return () => { alive = false }
  }, [call, page, state?.engine?.currentVersion])
  // Ask once on open, in the background: the page paints from cached state and
  // the version card fills in when the available-version query completes.
  React.useEffect(() => { if (page === PAGE.overview) void loadVersions(false) }, [page, loadVersions])
  React.useEffect(() => {
    if (state?.engine?.status !== 'installing') return undefined
    const id = setInterval(() => { void refreshEngine() }, 1200)
    return () => clearInterval(id)
  }, [state?.engine?.status, refreshEngine])
  React.useEffect(() => {
    if (page === PAGE.folders && !foldersLoaded) void loadFolders()
    else if (page === PAGE.prompts && !promptsLoaded) void loadPrompts()
    else if (page === PAGE.global) {
      if (!globalLoaded) void loadGlobal()
      void loadSessions()
      void loadReviews()
    }
  }, [page, foldersLoaded, promptsLoaded, globalLoaded, loadFolders, loadPrompts, loadGlobal, loadSessions, loadReviews])
  // host 需要 provider/model 枚举，custom 需要 customAvailable/discoveryAvailable
  // 能力位——三态不在 inherit 时目录才值得拉（一次，之后吃缓存）。设置页还要给
  // "复核模型"提供同一份目录，所以在设置页也拉一次（仍然只拉一次）。
  React.useEffect(() => {
    const mode = state?.settings?.consolidationModelMode || 'inherit'
    if (mode !== 'host' && mode !== 'custom' && page !== PAGE.settings) return
    if (forkCatalogState === 'idle') void loadForkCatalog()
  }, [page, state?.settings?.consolidationModelMode, forkCatalogState, loadForkCatalog])
  // Statistics are per library and read the whole index for the scatter, so they
  // load only when that page is open. Every settings refresh (a heartbeat heard a
  // write) re-reads them, which is what keeps the page honest.
  React.useEffect(() => {
    if (page !== PAGE.stats) return
    const target = statsLibId || state?.libraries?.[0]?.id || ''
    if (!target) return
    if (target !== statsLibId) { setStatsLibId(target); return }
    void loadStatsFor(target)
  }, [page, statsLibId, (state?.libraries || []).map((l) => l.id).join(','), loadStatsFor])
  React.useEffect(() => {
    if (job?.status !== 'running') return undefined
    const id = setInterval(async () => {
      try {
        const next = await call('jobStatus', { jobId: job.id })
        if (next) setJob(next)
        if (next && next.status !== 'running') {
          await refresh()
          await loadGlobal()
        }
      } catch {}
    }, 2000)
    return () => clearInterval(id)
  }, [job?.status, job?.id, call, refresh, loadGlobal])
  // Cross-window sync. Another window, or the sidebar itself, can flip a session's
  // scopes while this panel sits open, and a stale list reads as "my change did
  // nothing". Poll only the folders that are actually expanded; a global timer
  // would re-read every folder on the machine forever.
  const expandedKey = Array.from(expandedFolders).sort().join('|')
  React.useEffect(() => {
    if (page !== PAGE.folders || !expandedKey) return undefined
    const keys = expandedKey.split('|')
    let alive = true
    const id = setInterval(() => {
      if (!alive) return
      // Sequential on purpose: one folder at a time keeps a slow disk from
      // turning five folders into a burst of parallel scans.
      void (async () => {
        for (const key of keys) {
          if (!alive) return
          await loadFolderSessions(key)
        }
      })()
    }, 5000)
    return () => { alive = false; clearInterval(id) }
  }, [page, expandedKey, loadFolderSessions])

  // Defaults live on the server (state.js DEFAULT_SETTINGS): the page asks for
  // them rather than carrying a second copy that would drift from the code.
  const loadBackups = React.useCallback(async () => {
    try {
      const res = await call('listBackups', {})
      setBackups(res?.backups || [])
    } catch (e) { setError(String(e?.message || e)) }
  }, [call])
  // Declared after loadBackups: an effect that depends on it must live below
  // its declaration, or the first render hits the temporal dead zone.
  React.useEffect(() => {
    // Backups are only shown on the overview page; load them once, lazily.
    if (page !== 0 || backupsLoaded) return
    setBackupsLoaded(true)
    void loadBackups()
  }, [page, backupsLoaded, loadBackups])
  const startSelectedCuration = async () => {
    if (curationSelection.current !== curationOwner || curationPending.current) return
    const parent = sessions.find((s) => s.id === curationParent && s.live)?.id
    if (!parent) { setError(t('curationExecutorPick')); return }
    const sessionIds = [...selected]
    if (sessionIds.length === 0) return
    curationPending.current = true
    setBusy(true)
    try {
      const created = await call('generateGlobal', { sessionId: parent, sessionIds })
      if (curationSelection.current !== curationOwner) return
      setJob(created)
      setSelected([])
      await refresh()
    } catch (e) {
      if (curationSelection.current === curationOwner) setError(String(e?.message || e))
    } finally { curationPending.current = false; setBusy(false) }
  }
  const setSetting = (key, value) => {
    setState((prev) => prev ? { ...prev, settings: { ...prev.settings, [key]: value } } : prev)
    setFailedPatch(prev => {
      if (!prev || !(key in prev)) return prev
      const next = { ...prev }; delete next[key]
      return Object.keys(next).length ? next : null
    })
    pendingSettings.current = { ...pendingSettings.current, [key]: value }
    clearTimeout(settingsTimer.current)
    settingsTimer.current = setTimeout(() => { void flushSettings() }, 250)
  }
  // 卡片回调必须引用稳定，否则 React.memo 在每次父渲染时都会失效。动作实现
  // ref 保存当前渲染闭包中的 call / browseLibId，向组件提供稳定的转发器。
  const cardActionsRef = React.useRef({})
  const cardSave = React.useCallback((id, patch) => cardActionsRef.current.save(id, patch), [])
  const cardArchive = React.useCallback((id) => cardActionsRef.current.archive(id), [])
  const cardResolve = React.useCallback((id, kind) => cardActionsRef.current.resolve(id, kind), [])
  const cardLoadFull = React.useCallback((file) => cardActionsRef.current.loadFull(file), [])

  if (!state) return h('div', { style: S.page }, error || t('loading'))

  const {
    engine, engineVersions, settings, memoryBackend, latestVersions, memuConfig, localVector,
    vectorBusy, vectorCanSwitch, vectorTarget, vectorForceRebuild, vectorNeedsRebuild,
    runtimeState, runtimeSources, chosenRuntimeSource,
    vectorSource, isLocalEmbed, draft, engineStatusText,
  } = deriveSettingsPageView({ state, versionInfo, runtimeSource, busy, vectorOperation, configDraft, t })
  const settingsActions = createSettingsPageActions({
    call, t, setError, setNotice, setBusy, confirmAction, actionLabel, refresh, broadcastMemoryWrite,
    setPromptDomains, setNewDomainId, setPromptPage, promptPage, newDomainId, loadPrompts,
    setExpandedFolders, expandedFolders, loadFolderSessions, setResetArmed, resetArmed, flushSettings,
    refreshEngine, engine, setState, setLegacyRuntimeToken, setLegacyRuntime, setLegacyRuntimeModalOpen,
    legacyRuntime, legacyRuntimeToken, setBackups, drafts, setDrafts, loadBackups, state, forkKeyDraft,
    setForkDiscoverBusy, setForkDiscoverNote, setForkDiscoverModels, setSetting, setConfigNotice,
    newLibName, setNewLibName, setFolders, setFolderBusy, setBrowseLibId, browseLibId, browsePager,
    setPage, browserPage: PAGE.browser, setDeleteArmed, busy, setBrowseBusy, browseBusy, newMem, setNewMem,
    notifyMemoryWrite, sessionId, reviewDrafts, loadReviews, setGlobalFiles, setGlobalLoaded,
    setConfigDraft, draft, isLocalEmbed, memuConfig, vectorSource, setConfigBusy, setVectorOperation,
    setVectorError, vectorCanSwitch, vectorTarget, vectorForceRebuild, vectorNeedsRebuild,
    chosenRuntimeSource, setIntegrationBusy, setIntegrationConfirm,
    integrationBusy, adoptState, failedPatch, setFailedPatch, pendingSettings,
  })
  const {
    addDomainPage, removeDomainPage, toggleFolder, setSessionSwitch, resetSettingsNow, applyRpProfileNow,
    setupEngine, switchEngine, pruneVersions, removeVersion, reviewLegacyRuntime, deleteLegacyRuntime, keepLegacyRuntime,
    openLegacyRuntimeModal, restoreBackup, deleteBackupNow, savePrompt, resetPrompt, resetAllPrompts,
    discoverConsolidationModels, setBackend, createLibrary, setFolderPolicy, archiveLibrary,
    restoreLibraryNow, deleteLibraryNow, openBrowser, openBrowserFromLibrary, consolidateButton,
    addMemory, restoreMemory, deleteMemoryForever, resolveReview, undoAbsorb, removeGlobalLink,
    setGlobalStatus, deleteGlobalEntry, exportLibraryNow, importLibraryNow, setConfig, saveConfig,
    testConfig, clearKey, setEmbedSource, managedVectorDownload, managedVectorSelect, managedVectorSwitch,
    managedVectorAutoRebuild,
    managedVectorRollback, managedVectorRuntimeInstall, controlRuntime, retryFailedPatch,
    discardFailedPatch,
  } = settingsActions
  cardActionsRef.current = settingsActions.cardActions


  const legacyRuntimeModal = legacyRuntimeModalOpen
    ? h(LegacyRuntimeModal, {
      status: legacyRuntime, token: legacyRuntimeToken, busy, error, t,
      onKeep: keepLegacyRuntime,
      onClose: keepLegacyRuntime,
      onReview: reviewLegacyRuntime,
      onDelete: deleteLegacyRuntime,
    })
    : null

  const engineBlock = h(SettingsEngineSection, {
    t, engine, busy, setupEngine, refresh, engineStatusText, switchEngine, actionLabel,
    engineSizes, engineVersions, versionInfo, versionBusy, loadVersions, latestVersions,
    backups, backupsLoaded, loadBackups, pruneVersions, restoreBackup, deleteBackupNow,
    legacyRuntime, openLegacyRuntimeModal, removeVersion,
  })

  const connectionBlock = h(SettingsConnectionSection, {
    t, memoryBackend, configBusy, setBackend, vectorSource, busy, setEmbedSource, isLocalEmbed,
    memuConfig, draft, setConfig, configNotice, saveConfig, testConfig, clearKey,
    vectorOperation, localVector, vectorBusy, vectorCanSwitch, vectorTarget, vectorNeedsRebuild,
    managedVectorSwitch, managedVectorAutoRebuild, managedVectorRollback,
    actionLabel, vectorError, runtimeState, runtimeSources, chosenRuntimeSource, setRuntimeSource,
    setActionArmed, managedVectorRuntimeInstall, controlRuntime, vectorProvider, setVectorProvider,
    managedVectorDownload, managedVectorSelect, progressSpeedRef,
  })

  const settingsBlock = h(SettingsSettingsSection, {
    t, settings, forkCatalog, forkCatalogState, forkKeyDraft, setForkKeyDraft,
    forkDiscoverBusy, forkDiscoverNote, forkDiscoverModels, discoverConsolidationModels,
    setSetting, resetSettingsNow, busy, resetArmed, state, integrationBusy, setIntegrationConfirm,
    applyRpProfileNow, actionLabel,
  })

  const librariesBlock = h(SettingsLibrariesSection, {
    mode: 'libraries',
    t, call, standalone, currentPage: page, librariesPage: PAGE.libraries, state, busy,
    newLibName, setNewLibName, createLibrary, refresh, consolidateButton,
    openBrowserFromLibrary, archiveLibrary, restoreLibraryNow, deleteLibraryNow, actionLabel,
  })

  const globalBlock = h(SettingsGlobalPromptsSection, {
    mode: 'global',
    t, globalFiles, busy, undoAbsorb, setGlobalStatus, deleteGlobalEntry, removeGlobalLink,
    setWallFocus, setPage, memoriesPage: PAGE.memories, actionLabel,
    reviews, loadReviews, resolveReview, reviewDrafts, setReviewDrafts,
    startSelectedCuration, selected, sessions, curationParent, curationSelection, setCurationParent,
    setSelected, job, settings, setSetting,
  })

  const promptsBlock = h(SettingsGlobalPromptsSection, {
    mode: 'prompts',
    t, prompts, promptScope, setPromptScope, promptPage, setPromptPage, promptDomains,
    newDomainId, setNewDomainId, addDomainPage, removeDomainPage, busy, actionLabel,
    actionArmed, drafts, setDrafts, savePrompt, resetPrompt, resetAllPrompts,
  })

  const browserBlock = h(SettingsBrowserSection, {
    t, state, busy, browseLibId, setBrowseLibId, browseQuery, setBrowseQuery, browseDomain,
    setBrowseDomain, browseView, setBrowseView, browsePager, browseFiles, browseSource,
    newMem, setNewMem, addMemory, consolidateButton, importLibraryNow, exportLibraryNow,
    openBrowser, browseBusy, deleteArmed, setDeleteArmed, restoreMemory, deleteMemoryForever,
    cardSave, cardArchive, cardResolve, cardLoadFull, standalone, setPage,
    browserPage: PAGE.browser, graphPage: PAGE.graph, openWebUiPage,
  })

  const foldersBlock = h(SettingsFoldersSection, {
    t, folders, foldersLoaded, folderBusy, expandedFolders, folderSessions,
    loadFolders, setFolderPolicy, toggleFolder, setSessionSwitch, busy,
  })

  const statsBlock = h(SettingsStatsSection, {
    t, state, statsLibId, setStatsLibId, statsBusy, setStatsBusy, loadStatsFor, statsData,
    call, notifyMemoryWrite, setError,
  })

  const copyText = settingsCopyText
  const pageDefs = createSettingsPageDefs(t)
  const memoriesBlock = h(SettingsEntityMergeReviewPanelPage, {
    t, state, call, entryLibraryId, browseLibId, localVector, wallFocus, setNotice,
    setBrowseLibId, setPage, browserPage: PAGE.browser, globalPage: PAGE.global,
    openBrowser, librariesPage: PAGE.libraries, helpPage: PAGE.help,
  })
  const graphBlock = h(SettingsGraphSection, {
    t, standalone, call, state, browseLibId, graphNavHidden, setGraphNavHidden,
    openGraphStudioLabel: t('openGraphStudio'),
  })
  // 词典页：sourceMemoryId →「来源记忆 ↗」复用全局记忆页的 wallFocus 接力棒，
  // 跳到 MemU 记忆页并直接打开对应条目的抽屉。
  const lexiconBlock = h(LexiconPanel, {
    call,
    libraries: state.libraries || [],
    t,
    sessionId,
    onFocusMemory: (term) => {
      setWallFocus({ id: term.id, libraryId: term.libraryId || null, title: term.title || term.id, at: Date.now() })
      setPage(PAGE.memories)
    },
  })

  // 帮助页：快速开始、功能说明、常见问题与反馈入口。
  // 页面跳转复用 setPage；诊断统一取服务端脱敏报告，不在浏览器拼接配置或库名。
  const helpBlock = h(SettingsHelpLogsSection, {
    mode: 'help',
    t, helpStep, setHelpStep, setPage, PAGE, helpReportText, setHelpReportText,
    copyText, call, setNotice, setError,
  })

  const logsBlock = h(SettingsHelpLogsSection, {
    mode: 'logs',
    t, logRows, logKind, setLogKind, logQueryInput, setLogQueryInput, logQuery, setLogQuery,
    logBusy, logStats, logNotice, setLogNotice, copyText, broadcastMemoryWrite, call, loadLogs,
    setBrowseLibId, setPage, browserPage: PAGE.browser, openBrowser,
  })
  // 诊断页。三块拼起来：环境自检（前提项，逐项带修复按钮）、启动提醒（主页也复用
  // 同一份数据）、诊断记录（插件内部错误，不进 WebUI 常规日志）。
  // 这里的 JSX 一律拆成独立变量再组装——嵌套 h() 写到七八层时括号没法数，之前就
  // 在这里写崩过一次语法。
  const diagLevelLabel = (level) => (level === 'error' ? t('diagLevelError')
    : level === 'warn' ? t('diagLevelWarn')
      : level === 'info' ? t('diagLevelInfo') : String(level || ''))
  const diagTone = (level) => (level === 'error' ? 'danger' : level === 'warn' ? 'warn' : undefined)
  const diagMuted = { ...S.muted, marginTop: 4, whiteSpace: 'pre-wrap', wordBreak: 'break-all' }
  const diagLayerNames = { host: t('diagLayerHost'), plugin: t('diagLayerPlugin'), engine: t('diagLayerEngine'), vector: t('diagLayerVector'), state: t('diagLayerState'), rpc: t('diagLayerRpc'), workers: t('diagLayerWorkers') }
  const diagStatusNames = { observed: t('diagStatusObserved'), unknown: t('diagStatusUnknown'), skipped: t('diagStatusSkipped'), 'not-built': t('diagStatusNotBuilt'), absent: t('diagStatusAbsent'), error: t('diagStatusError'), degraded: t('diagStatusDegraded') }
  const diagTechnical = (label, value) => value == null || typeof value === 'object' && !Object.keys(value).length ? null : h('details', { className: 'dshm-diag-details' },
    h('summary', null, label), h('pre', null, typeof value === 'string' ? value : JSON.stringify(value, null, 2)))
  const diagEventDetails = entry => Object.fromEntries(Object.entries(entry).filter(([key]) => key !== 'lastAtMs'))
  const downloadDiagnosticReport = () => {
    if (!reportReady) return
    setReportFallback(true) // A WebView can silently swallow a successful click.
    try {
      const link = document.createElement('a')
      if (!('download' in link)) return
      const url = URL.createObjectURL(new Blob([diagReport.text], { type: 'application/json;charset=utf-8' }))
      try {
        link.href = url
        link.download = reportName
        document.body.appendChild(link)
        link.click()
      } finally { link.remove(); setTimeout(() => URL.revokeObjectURL(url), 30000) }
    } catch { setDiagNotice(t('diagReportFallback')) }
  }
  const shareDiagnosticReport = async () => {
    if (!shareFile || !reportReady) return
    try { await navigator.share({ files: [shareFile] }) }
    catch (error) { if (error?.name !== 'AbortError') setReportFallback(true) }
  }
  const diagButtons = h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
    h(Button, { onClick: () => { void loadDiagnostics() }, disabled: diagBusy }, t('diagRefresh')),
    (diagEnv?.autoRepairs || []).length > 0
      ? h(Button, {
        style: S.ghost,
        disabled: diagBusy,
        onClick: () => { void runRepair(diagEnv.autoRepairs) },
      }, t('diagRepairAll'))
      : null,
    h(Button, { style: S.ghost, disabled: diagBusy || !reportReady, onClick: async () => {
      if (!reportReady) return
      const ok = await copyText(diagReport.text)
      if (!ok) setReportFallback(true)
      setDiagNotice(ok ? t('copied') : t('copyFailed'))
    } }, t('diagCopyAll')),
    shareFile ? h(Button, { onClick: shareDiagnosticReport, disabled: diagBusy }, t('diagReportShare')) : null,
    h(Button, { onClick: downloadDiagnosticReport, disabled: diagBusy || !reportReady }, t('diagReportDownload')),
    h(Button, {
      style: S.ghost,
      onClick: async () => {
        if (!confirmAction('clear-diagnostics')) return
        try {
          await call('clearDiagnostics', { confirmed: true })
          await loadDiagnostics()
        } catch (error) { setDiagNotice(String(error?.message || error)) }
      },
    }, actionLabel('clear-diagnostics', t('diagClear'))))
  const diagRuntime = diagReport?.runtime
  const diagFact = (label, value) => h('div', { key: label }, h('dt', null, label), h('dd', null, value || t('diagStatusUnknown')))
  const diagRuntimeSection = h(Section, { title: t('diagReportTitle'), desc: t('diagReportDesc'), right: diagButtons },
    diagNotice ? h('div', { className: 'dshm-diag-note', role: 'status' }, diagNotice) : null,
    h('p', { className: 'dshm-diag-note' }, t('diagReportPrivacy')),
    reportReady && reportFallback ? renderReportTextArea(t, diagReport.text) : null,
    diagRuntime ? h('dl', { className: 'dshm-diag-facts' },
      diagFact(t('diagReportHost'), diagRuntime.host?.version),
      diagFact(t('diagReportPlugin'), diagRuntime.plugin?.version),
      diagFact(t('diagReportNode'), [diagRuntime.node?.version, diagRuntime.node?.modules].filter(Boolean).join(' / ')),
      diagFact(t('diagReportOs'), [diagRuntime.os?.platform, diagRuntime.os?.arch, diagRuntime.os?.release].filter(Boolean).join(' ')),
      diagFact(t('diagReportSource'), diagRuntime.host?.source),
      diagFact(t('diagReportTime'), diagReport.generatedAt)) : h(Empty, null, diagBusy ? t('diagCheckRunning') : t('diagReportUnavailable')),
    Object.entries(diagReport?.components || {}).map(([key, layer]) => h('article', { key, className: 'dshm-diag-layer', 'data-diag-layer': key },
      h('div', { className: 'dshm-diag-head' },
        h('h3', null, diagLayerNames[key] || key),
        h(Tag, { tone: layer.status === 'error' ? 'danger' : layer.status === 'degraded' ? 'warn' : undefined }, diagStatusNames[layer.status] || layer.status)),
      layer.code ? h('p', { className: 'dshm-diag-code' }, layer.code) : null,
      layer.error?.message ? h('p', null, layer.error.message) : null,
      layer.action ? h('p', null, `${t('diagHint')}: ${layer.action}`) : null,
      diagTechnical(t('diagReportDetails'), { source: layer.source, evidence: layer.evidence, error: layer.error, retry: layer.retry }))),
    diagTechnical(t('diagReportLimitations'), diagReport?.health?.limitations))
  const diagEnvRow = (entry) => h('div', { key: entry.id, style: S.item },
    h('div', { className: 'dshm-diag-head' },
      h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', minWidth: 0 } },
        h(Tag, { tone: diagTone(entry.level) }, diagLevelLabel(entry.level)),
        h('span', null, entry.title),
        entry.manual && entry.repair ? h(Tag, null, t('diagManual')) : null),
      entry.repair
        ? h(Button, { style: S.ghost, disabled: diagBusy, onClick: () => { if (confirmAction('repair:' + entry.repair)) void runRepair([entry.repair]) } }, actionLabel('repair:' + entry.repair, t('diagRepair')))
        : null),
    entry.detail ? h('div', { style: diagMuted }, entry.detail) : null,
    entry.repair ? h('div', { style: diagMuted }, `${t('diagAction')}: ${entry.repair}`) : null,
    entry.hint ? h('div', { style: diagMuted }, `${t('diagHint')}: ${entry.hint}`) : null)
  const diagEnvList = (diagEnv?.items || []).length
    ? h('div', { style: S.list }, (diagEnv?.items || []).map(diagEnvRow))
    : h(Empty, null, diagBusy ? t('diagCheckRunning') : t('diagNoCheck'))
  const diagEnvSection = h(Section, {
    title: t('diagEnvTitle'),
    desc: t('diagEnvDesc'),
  },
  // 展示已探测到的宿主接口形状，供核对 docs/host-versions.md §13.6。
  state?.hostSurface ? h('div', {
    style: { ...S.muted, marginBottom: 8, fontFamily: 'monospace', fontSize: 12, overflowWrap: 'anywhere' },
    title: t('diagHostSurfaceHint'),
  }, `${t('diagHostSurface')} ${Object.entries(state.hostSurface).map(([key, value]) => `${key}=${value}`).join(' ')}`) : null,
  diagEnvList)
  const diagEventRow = (entry) => h('div', { key: entry.id, style: S.item },
    h('div', { className: 'dshm-diag-head' },
      h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', minWidth: 0 } },
        h(Tag, { tone: diagTone(entry.level) }, diagLevelLabel(entry.level)),
        h(Tag, null, entry.scope),
        h('span', { className: 'dshm-diag-code' }, entry.code),
        Number(entry.count) > 1 ? h('span', { style: S.muted }, `x${entry.count}`) : null,
        h('span', { style: S.muted }, new Date(entry.lastAt || entry.at).toLocaleString())),
      h(Button, {
        style: S.ghost,
        onClick: async () => {
          const ok = await copyText(JSON.stringify(diagEventDetails(entry), null, 2))
          setDiagNotice(ok ? t('copied') : t('copyFailed'))
        },
      }, t('logCopyOne'))),
    h('div', { style: { marginTop: 4, whiteSpace: 'pre-wrap' } }, entry.message),
    h('div', { className: 'dshm-diag-note' }, `${t(entry.level === 'info' ? 'diagReportComponent' : 'diagReportLayer')}: ${diagLayerNames[entry.layer] || entry.layer || entry.scope || '-'}${entry.operation ? ` · ${t('diagReportOperation')}: ${entry.operation}` : ''}`),
    entry.source ? h('div', { className: 'dshm-diag-code' }, `${t('diagReportSource')}: ${entry.source}`) : null,
    entry.correlationId ? h('div', { className: 'dshm-diag-code' }, `${t('diagReportCorrelation')}: ${entry.correlationId}`) : null,
    entry.hint ? h('div', { style: diagMuted }, `${t('diagHint')}: ${entry.hint}`) : null,
    entry.action ? h('div', { className: 'dshm-diag-note' }, `${t('diagHint')}: ${entry.action}`) : null,
    entry.retry && entry.level !== 'info' ? h('div', { className: 'dshm-diag-note' }, `${t('diagReportRetry')}: ${entry.retry.retryable ? t('diagReportRetryAllowed') : t('diagReportRetryManual')}${entry.retry.afterMs != null ? ` · ${t('diagReportRetryAfter')}: ${entry.retry.afterMs}` : ''}`) : null,
    entry.repair
      ? h('div', { style: { marginTop: 6 } },
        h(Button, { style: S.ghost, disabled: diagBusy, onClick: () => { if (confirmAction('repair:' + entry.repair)) void runRepair([entry.repair]) } }, actionLabel('repair:' + entry.repair, `${t('diagRepair')}: ${entry.repair}`)))
      : null,
    diagTechnical(t('diagReportCause'), entry.error),
    diagTechnical(t('diagReportContext'), entry.context),
    diagTechnical(t('diagReportDetails'), diagEventDetails(entry)))
  const diagFilters = h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 10 } },
    h('select', {
      style: S.input,
      'aria-label': t('diagEventsTitle'),
      value: diagLevel,
      disabled: diagBusy,
      onChange: (event) => filterDiagnostics(event.target.value, appliedDiagFilter.current.q),
    },
    h('option', { value: '' }, t('diagAllLevels')),
    h('option', { value: 'error' }, t('diagLevelError')),
    h('option', { value: 'warn' }, t('diagLevelWarn')),
    h('option', { value: 'info' }, t('diagLevelInfo'))),
    h('input', {
      style: S.input,
      value: diagQueryInput,
      placeholder: t('diagSearch'),
      'aria-label': t('diagSearch'),
      onChange: (event) => setDiagQueryInput(event.target.value),
      onKeyDown: (event) => { if (event.key === 'Enter') filterDiagnostics(diagLevel, diagQueryInput) },
    }),
    h(Button, { onClick: () => filterDiagnostics(diagLevel, diagQueryInput), disabled: diagBusy }, t('diagRefresh')),
    diagStats
      ? h('div', { style: S.muted }, `${diagStats.total} · error ${diagStats.counts?.error || 0} / warn ${diagStats.counts?.warn || 0}`)
      : null)
  const diagEventsSection = h(Section, { title: t('diagEventsTitle'), desc: t('diagEventsDesc') },
    diagFilters,
    diagRows.length === 0
      ? h(Empty, null, t('diagEmpty'))
      : h('div', { style: S.list }, diagRows.map(diagEventRow)))
  const diagnosticsBlock = h(React.Fragment, null, diagRuntimeSection, diagEnvSection, diagEventsSection)
  const pageBlocks = [engineBlock, connectionBlock, settingsBlock, foldersBlock, librariesBlock, browserBlock, globalBlock, promptsBlock, statsBlock, memoriesBlock, graphBlock, logsBlock, lexiconBlock, helpBlock, diagnosticsBlock]

  return settingsPageShell({
    t, embedded, standalone, page, setPage, pageDefs, pageBlocks, graphNavHidden, setGraphNavHidden,
    navListRef, engineStatusText, recommendedVersion: engine.recommendedVersion,
    legacyRuntimeModal, integrationConfirm, integrationBusy, setIntegrationConfirm,
    confirmIntegration: settingsActions.confirmIntegration, notice, error, failedPatch,
    retryFailedPatch, discardFailedPatch, startupAlerts, dismissAlerts,
  })
}

export {
  SettingsPage,
}
