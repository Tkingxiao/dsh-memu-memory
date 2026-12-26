import { React } from './react.js'
import { h } from './constants.js'
import { openWebUiPage, useCurrentSession, useRpc, useSessionList } from './rpc.js'
import { ContextScope } from './session-scope.js'
import { SettingsPage } from './settings-page.js'
import { memoryWriteListeners, sidebarMarker, useMemoryBeat } from './sync.js'
import { S, V } from './theme.js'
import { Button, Empty, Field, Section, Tag, Toggle, domainText, logRowState, sessionLabel } from './ui-primitives.js'
import { ConsolidationAlerts } from './sidebar/alerts.js'
import { renderEntityReviewReminder } from './sidebar/reminder.js'
import { renderGlobalItem, renderPrivateItem, renderRunRow, renderSessionChoice } from './sidebar/rows.js'

// better-sidebar renders tabs of its own, outside the host's slot system. It
// hands every tab body the authoritative `scope` of the conversation that tab
// belongs to (`TabComponentProps.scope.sessionId`); the live store only says
// which conversation is *on screen*. Using the latter meant a panel could
// paint one conversation's switches while writing another's — the user turned
// private memory off, the panel answered "on" after the next refresh, and the
// conversation kept injecting. Prefer the tab's own scope; the live store
// stays a fallback for hosts that pass none.
function BetterSidebarMemoryTab({ ctx, t, ...props }) {
  const live = useCurrentSession(ctx)
  const scoped = props?.scope?.sessionId || props?.sessionId || null
  return h(MemoryTab, { ctx, t, sessionId: scoped || live })
}

function MemoryTab({ ctx, t, sessionId }) {
  const call = useRpc(ctx)
  const sessionsState = useSessionList(ctx)
  const [state, setState] = React.useState(null)
  const [privateFiles, setPrivateFiles] = React.useState([])
  const [globalFiles, setGlobalFiles] = React.useState([])
  const [sessions, setSessions] = React.useState([])
  const [selected, setSelected] = React.useState([])
  const [job, setJob] = React.useState(null)
  const [error, setError] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [notice, setNotice] = React.useState('')
  const [tabPage, setTabPage] = React.useState(0)
  const hasConfigPage = !!state?.sidebarSettings
  // pages 从 4 变 3 时把 tabPage 钳回有效范围，避免停留空内容且无高亮。
  React.useEffect(() => { setTabPage(p => Math.min(p, hasConfigPage ? 3 : 2)) }, [hasConfigPage])
  // Distinguishes "not fetched yet" from "fetched, genuinely empty": showing
  // an empty state while the first request is in flight is what made a
  // full library look like it had nothing for a few seconds.
  // Which conversation the fetched data belongs to. A boolean let the previous
  // chat's memories show under the new chat until its own fetch landed.
  const [loadedFor, setLoadedFor] = React.useState(null)
  const loaded = loadedFor === sessionId
  // 首查失败要落成一个**可重试**的状态，而不是退回骨架屏：骨架屏唯一的定时通道
  // （useMemoryBeat）在首查成功前根本不轮询，失败就再也没人叫醒它。
  const [loadFailed, setLoadFailed] = React.useState(false)
  // 首帧还没拿到这一屏的数据时什么都不许断言：`loaded` 只看「哪条会话的数据」，
  // 还要看数据在不在——切会话后首查失败时旧代码会拿上一条会话的 payload 画画。
  const screenReady = loaded && state !== null
  const [sessionsLoaded, setSessionsLoaded] = React.useState(false)
  // Which snapshot the painted data belongs to, so the shared beat can tell
  // "nothing changed" from "refetch".
  const markerRef = React.useRef(null)
  // 宿主 call 不保序、会话切换不卸载面板：用单调代次只让最后一次 refresh 落地，
  // finally 也不再把旧 sessionId 写回 loadedFor。
  const refreshRequest = React.useRef(0)
  const currentSession = React.useRef(sessionId)
  currentSession.current = sessionId
  const [entityReviewReminder, setEntityReviewReminder] = React.useState(null)
  const [snoozedEntityReviewKey, setSnoozedEntityReviewKey] = React.useState('')
  const entityReviewRequest = React.useRef(0)
  const loadEntityReviewReminder = React.useCallback(async (libraryId) => {
    const request = ++entityReviewRequest.current
    if (!libraryId) { setEntityReviewReminder(null); return }
    try {
      const result = await call('listEntityMergeReviews', { libraryId, sessionId, limit: 1, reviewState: 'human' })
      if (request !== entityReviewRequest.current || currentSession.current !== sessionId) return
      const rows = (Array.isArray(result?.items) ? result.items : []).filter(item =>
        item && item.pending !== false && (!item.status || item.status === 'pending' || item.status === 'pending_review'))
      const total = Number.isSafeInteger(result?.total) && result.total >= 0 ? result.total : null
      const first = rows[0]
      const signature = JSON.stringify([libraryId, total, result?.totalExact === true,
        first?.sourceId || first?.source?.id || first?.sourceEntity?.id || '',
        first?.targetId || first?.target?.id || first?.targetEntity?.id || '', first?.reviewToken || ''])
      setEntityReviewReminder({ libraryId, signature, pending: rows.length > 0 || total > 0 })
    } catch {
      if (request === entityReviewRequest.current && currentSession.current === sessionId) setEntityReviewReminder(null)
    }
  }, [call, sessionId])
  const loadEntityReviewReminderRef = React.useRef(loadEntityReviewReminder)
  loadEntityReviewReminderRef.current = loadEntityReviewReminder

  const refresh = React.useCallback(async () => {
    if (!sessionId || currentSession.current !== sessionId) return
    const requestId = ++refreshRequest.current
    // One round trip for the whole first screen. Previews are capped
    // server-side, so opening a 500-entry library no longer ships every body.
    try {
      const st = await call('getSidebarState', { sessionId, limit: 60 })
      let files = st.private?.items || []
      // Older servers painted a bound-library-only preview. Ask `listPrivate`
      // for the cross-library list only in that case; a current server says
      // crossLibrary:true and already returned the same rows in one trip.
      if (st.private && st.private.crossLibrary !== true) {
        const privateList = await call('listPrivate', { sessionId, limit: 60, previewChars: 160 }).catch(() => null)
        if (privateList?.files) files = privateList.files
      }
      if (requestId !== refreshRequest.current || currentSession.current !== sessionId) return
      setState({
        ...st,
        pinnedCount: st.private?.pinned ?? 0,
        privateCount: files.length,
        globalCount: st.global?.active ?? 0,
      })
      setPrivateFiles(files)
      setGlobalFiles(st.global?.items || [])
      markerRef.current = sidebarMarker(st)
      const privateEnabled = st.effective?.useLibrary
        ?? (st.binding?.useLibrary !== false && st.folder?.useLibrary !== false)
      void loadEntityReviewReminderRef.current?.(privateEnabled ? st.binding?.libraryId || '' : '')
      setError('')
      setLoadFailed(false)
    } catch (e) {
      if (requestId !== refreshRequest.current || currentSession.current !== sessionId) return
      // 失败不是「这条对话没有记忆」：清掉上一条会话留下的 payload（否则开关会
      // 拿上一条会话的现值），并落成可重试的错误卡而不是骨架屏。
      setState(null)
      setPrivateFiles([])
      setGlobalFiles([])
      setLoadFailed(true)
      setError(String(e?.message || e))
      return false
    } finally {
      // 失败也是一次「问过了」：落定 loadedFor 让面板离开骨架屏，改画可重试的
      // 错误卡（否则首查失败会永久停在 loading——骨架屏没有任何定时通道能救）。
      if (requestId === refreshRequest.current && currentSession.current === sessionId) setLoadedFor(sessionId)
    }
  }, [call, sessionId])

  const loadSidebarSessions = React.useCallback(async () => {
    setSessionsLoaded(true)
    try {
      const res = await call('listSessions', { limit: 80 })
      setSessions(res?.sessions || [])
    } catch (e) { setError(String(e?.message || e)) }
  }, [call])

  // The conversation picker belongs to the Global tab only, so its (slow)
  // session listing is deferred until that tab is actually opened.
  React.useEffect(() => {
    // Below, a render without a session returns before `pages` is built; an
    // effect scheduled by that render still runs, and reading `pages` from it
    // is a temporal-dead-zone error ("Cannot access 'pages' before
    // initialization") shown inside the sidebar. No session, no panel — leave.
    if (!sessionId) return
    if (pages[tabPage]?.key !== 'global' || sessionsLoaded || !loaded) return
    void loadSidebarSessions()
  }, [sessionId, tabPage, sessionsLoaded, loaded, loadSidebarSessions])

  React.useEffect(() => { void refresh() }, [refresh])
  // Slow path: writes we cannot hear about — the model calling
  // memu_private_remember mid-turn, a curator job, a second window. The shared
  // beat polls the cheap marker and refetches only when it moved; a hidden
  // panel sends nothing and refetches once on return.
  useMemoryBeat({ call, markerRef, onBeat: refresh })
  React.useEffect(() => {
    if (job?.status !== 'running') return undefined
    const id = setInterval(async () => {
      try {
        const next = await call('jobStatus', { jobId: job.id })
        if (next) setJob(next)
        if (next && next.status !== 'running') await refresh()
      } catch {}
    }, 2000)
    return () => clearInterval(id)
  }, [job?.status, job?.id, call, refresh])
  // Old conversations were bound before folders existed, so their library still
  // says Default/__default__. Opening the sidebar is the moment we finally know
  // the cwd; repair the label in place once, without creating a new library.
  const repairedDefault = React.useRef(new Set())
  React.useEffect(() => {
    const binding = state?.binding
    const cwd = sessionsState.byId?.[sessionId]?.cwd
    const scopeKey = binding?.scopeKey
    if (!screenReady || repairedDefault.current.has(sessionId) || !binding?.libraryId || scopeKey !== '__default__' || !cwd) return
    repairedDefault.current.add(sessionId)
    void call('initSession', { sessionId, cwd, createLibrary: false })
      .then(() => refresh())
      .catch((e) => setError(String(e?.message || e)))
  }, [screenReady, state?.binding?.scopeKey, sessionsState.byId, sessionId, call, refresh])

  // 整理记录：点击后显示在按钮下方，替代原来那行"已在后台子会话里整理"的提示。
  // 数据来自活动日志（getActivityLog），所以整理进行中能看到"已开始"，结束后能看到
  // 完成/超时/失败和写入的记录，刷新页面也不会丢。
  // Hook 必须在该组件的每个渲染路径上都执行：`if (!sessionId) return ...` 在其后，
  // 所以这三个 hook 只能放在那行提前 return 之前（否则就是 React #310）。
  const [runLog, setRunLog] = React.useState([])
  const runLogSeq = React.useRef(0)
  const loadRunLog = React.useCallback(async () => {
    if (!sessionId) return
    const seq = ++runLogSeq.current
    try {
      const data = await call('getActivityLog', { sessionId, limit: 12 })
      if (seq === runLogSeq.current) setRunLog(Array.isArray(data?.events) ? data.events : [])
    } catch {}
  }, [call, sessionId])
  React.useEffect(() => {
    runLogSeq.current += 1
    setRunLog([])
    void loadRunLog()
    return () => { runLogSeq.current += 1 }
  }, [loadRunLog])
  React.useEffect(() => {
    if (!busy || !sessionId) return undefined
    const timer = setInterval(() => { void loadRunLog() }, 1500)
    return () => clearInterval(timer)
  }, [busy, sessionId, loadRunLog])

  // 整理提醒（跨会话）：挂载即拉一次，之后单一慢轮询；busy 时提高频率但
  // 绝不叠加第二个定时器（约定 §7.4）。不依赖 sessionId —— 没选中对话也要显示。
  const [feed, setFeed] = React.useState(null)
  const loadFeed = React.useCallback(async () => {
    try { setFeed(await call('getConsolidationFeed', { limit: 6 })) } catch {}
  }, [call])
  React.useEffect(() => {
    void loadFeed()
    // unref：浏览器里没有这个方法（可选调用跳过），Node 测试环境里别让轮询拖住进程退出。
    const timer = setInterval(() => { void loadFeed() }, busy ? 4000 : 20000)
    try { timer.unref?.() } catch {}
    return () => clearInterval(timer)
  }, [busy, loadFeed])
  // Instant path: another pane wrote a memory — or the WebUI cleared the
  // activity log (kind: 'logs-cleared'): the consolidation feed must empty
  // the same instant instead of waiting for the next 20s poll.
  React.useEffect(() => {
    const onWrite = () => { void refresh(); void loadFeed() }
    memoryWriteListeners.add(onWrite)
    return () => { memoryWriteListeners.delete(onWrite) }
  }, [refresh, loadFeed])
  const jumpToLibrary = React.useCallback((row) => {
    // 对应记忆界面 = 这条记忆所在的库；没带 libraryId（全局/旧事件）就落到总览。
    openWebUiPage(row?.libraryId ? 'browser' : 'memories', { libraryId: row?.libraryId || null })
  }, [])
  const clearFailures = React.useCallback(async () => {
    // 只删 consolidate 且 ok=false 的行；成功流水与其余日志不动。结果直接回填 feed。
    try {
      const result = await call('clearConsolidationFailures')
      if (result?.cleared) setNotice(t('consolidateCleared').replace('{n}', String(result.cleared)))
      if (result?.feed) setFeed(result.feed)
    } catch (e) { setError(String(e?.message || e)) }
  }, [call, t])
  const alertBlock = h(ConsolidationAlerts, { feed, t, onJump: jumpToLibrary, onClear: clearFailures })

  // （保持单行提前 return：tests/hook-order.test.mjs 以这一行锚定 hook 顺序守卫。）
  // 没有当前对话（独立 WebUI / 手机端原生界面接管时的常态）：明确说"记忆默认
  // 关闭"，而不是永久骨架屏，也不去猜一个对话把全部记忆铺出来。
  if (!sessionId) return h('div', { style: S.tab },
    h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8, padding: '16px 14px' } },
      h('div', { style: { ...S.muted, fontWeight: 600 } }, t('noConversation')),
      h('div', { style: { ...S.muted, lineHeight: 1.55 } }, t('noConversationHint'))))
  const binding = state?.binding
  const summary = sessionsState.byId?.[sessionId]
  const scopeKey = String(binding?.scopeKey || '')
  // Never fall back to scopeKey='__default__': that placeholder is the very
  // string the user should not see. Prefer the live conversation's cwd.
  const scopeLeaf = scopeKey && scopeKey !== '__default__' ? scopeKey : ''
  // The folder name is the scope; a full path is noise in a narrow panel.
  const folderLeaf = String(summary?.cwd || scopeLeaf).split(/[\\/]/).filter(Boolean).pop()
  const bindingLabel = summary ? sessionLabel(summary) : t('currentConversation')
  const effective = state?.effective || null
  const folderPolicy = state?.folder || null

  const init = async () => {
    setBusy(true)
    try {
      await call('initSession', { sessionId, cwd: summary?.cwd })
      await refresh()
    } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
  }
  const setScope = async (key, value) => {
    setBusy(true)
    try {
      const res = await call('setSessionScope', { sessionId, [key]: value })
      if (currentSession.current !== sessionId) return
      const refreshed = await refresh()
      if (refreshed === false || currentSession.current !== sessionId) return
      // The server clamps against the folder policy; say so rather than
      // letting the checkbox appear to bounce back on its own.
      const clamped = Array.isArray(res?.clamped) && res.clamped.some((item) => item.field === key)
      const effective = res?.effective
      // Read the answer back. A write that lands on another conversation (or
      // is refused) used to look like a switch with no effect: it snapped back
      // after the next refresh and the conversation kept injecting. Silence is
      // the worst outcome here, so say it and leave a log line to find later.
      if (!clamped && effective && typeof effective[key] === 'boolean' && effective[key] !== value) {
        const detail = `${key}=${value} → effective.${key}=${effective[key]} · session=${String(sessionId).slice(-12)}`
        setError(`${t('scopeNotApplied')}（${detail}）`)
        void call('logClientEvent', { sessionId, kind: 'error', message: t('scopeNotApplied'), detail }).catch(() => {})
      } else {
        setError('')
        setNotice(clamped ? t('clampedNotice') : '')
      }
    } catch (e) {
      if (currentSession.current === sessionId) setError(String(e?.message || e))
    } finally { setBusy(false) }
  }
  const setDomain = async (domain) => {
    setBusy(true)
    try {
      await call('setDomain', { sessionId, domain })
      await refresh()
    } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
  }
  const organize = async () => {
    setBusy(true)
    setNotice('')
    try {
      const result = await call('generatePrivate', { sessionId })
      // 失败不再走顶部提示：活动日志里有完整原因和 fork id，面板就在下面。
      if (result?.ok !== true && result?.error) setError(result.error)
    } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false); void loadRunLog() }
  }
  const startCuration = async () => {
    if (selected.length === 0) return
    setBusy(true)
    try {
      const created = await call('generateGlobal', { sessionId, sessionIds: selected })
      setJob(created)
      setSelected([])
      await refresh()
    } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
  }
  const archive = async (id, rowLibraryId = null) => {
    try {
      // 跨库共享行带自己的 libraryId：用管理面单库调用（不带会话凭据避免跨库绑定拦截），避免在绑定库按同前缀误归档。
      await call('archiveMemory', rowLibraryId ? { libraryId: rowLibraryId, id } : { sessionId, id })
      await refresh()
    } catch (e) { setError(String(e?.message || e)) }
  }

  // 侧栏的「整理记录」只放正常流水：失败已经由上方「整理提醒」负责（跨会话、可清除、
  // 可跳转），在这里再重复一遍只会让 5 行里挤满红字。红色与「失败/降级」标签只在
  // WebUI › 全部日志 里出现——那里才是按时间翻全部事件的地方。
  const sidebarRuns = runLog.filter((row) => logRowState(row) !== 'failed')

  const reminder = screenReady && binding?.libraryId && entityReviewReminder?.libraryId === binding.libraryId
    && entityReviewReminder.pending && snoozedEntityReviewKey !== entityReviewReminder.signature
  const entityReviewReminderBlock = reminder
    ? renderEntityReviewReminder(t, binding.libraryId,
      () => openWebUiPage('memories', { libraryId: binding.libraryId }),
      () => setSnoozedEntityReviewKey(entityReviewReminder.signature))
    : null

  // 加载完成前不能由 null binding 判定未绑定，避免短暂显示错误的初始化提示。
  // 加载失败时显示可重试错误；成功后再根据绑定状态渲染。
  const bindingBlock = loaded && loadFailed
    ? h(Section, { title: t('currentConversation') },
      h('div', { style: { ...S.muted, marginBottom: 8, color: V.danger } }, error || t('scopeNotApplied')),
      h(Button, { onClick: refresh, primary: true }, t('settingsRetry')))
    : !screenReady
    ? h(Section, { title: t('currentConversation') }, h(Empty, null, t('loading')))
    : !binding
    ? h(Section, { title: t('noBinding') },
      h(Button, { onClick: init, disabled: busy || !summary?.cwd, primary: true }, t('initMemory')),
      // A library is a folder, so an unset workspace is a real blocker, not a
      // detail to discover by clicking.
      !summary?.cwd ? h('div', { style: { ...S.muted, marginTop: 8 } }, t('needsWorkspaceFirst')) : null)
    : h(React.Fragment, null,
      h('div', { style: S.section },
      // Both layers off in the folder: say so, instead of showing two dead
      // checkboxes the user cannot explain.
      effective && !effective.enabled
        ? h('div', { style: { ...S.muted, marginBottom: 8, color: V.danger } },
          t(folderPolicy?.useLibrary === false && folderPolicy?.useGlobal === false ? 'folderNoMemory' : 'conversationNoMemory'))
        : null,
      h('div', { style: S.row },
        h(Tag, null, domainText(t, state?.domain || 'general')),
        h(Tag, null, `pinned ${state?.pinnedCount ?? 0}`)),
      h('div', { className: 'dshm-sidebar-switches' },
      h('div', { className: 'dshm-session-switch' },
        h('span', null, t('usePrivate')),
        h(Toggle, {
          checked: effective ? effective.useLibrary : binding.useLibrary !== false,
          // The folder is the ceiling: a blocked switch is shown disabled with
          // the reason, not silently switched off.
          disabled: busy || (folderPolicy && folderPolicy.useLibrary === false),
          label: t('usePrivate'),
          title: folderPolicy && folderPolicy.useLibrary === false ? t('folderSwitchOff') : t('usePrivate'),
          onChange: (value) => setScope('useLibrary', value),
        })),
      h('div', { className: 'dshm-session-switch' },
        h('span', null, t('useGlobal')),
        h(Toggle, {
          checked: effective ? effective.useGlobal : binding.useGlobal !== false,
          disabled: busy || (folderPolicy && folderPolicy.useGlobal === false),
          label: t('useGlobal'),
          title: folderPolicy && folderPolicy.useGlobal === false ? t('folderSwitchOff') : t('useGlobal'),
          onChange: (value) => setScope('useGlobal', value),
        }))),
      h(Field, { label: t('domain'), controlOnly: true }, h('select', { style: S.input, 'aria-label': t('domain'), value: state?.domain || 'general', onChange: (e) => setDomain(e.target.value) },
        ['general', ...(state?.domains || []), state?.domain].filter((d, i, list) => d && list.indexOf(d) === i)
          .map((d) => h('option', { key: d, value: d }, domainText(t, d))))),
      h('div', { style: { display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' } },
        h(Button, { onClick: organize, disabled: busy, primary: true }, t('organize'))),
      entityReviewReminderBlock,
      // 整理提醒在记忆设置卡之下、整理记录之上：跨会话的失败提醒离整理入口最近，
      // 但不再压住页头。数据不按当前对话过滤，展开后失败/成功两列各看最新 6 条。
      alertBlock,
      h('div', { style: { marginTop: 12 } },
        h('button', {
          type: 'button',
          title: t('runLogOpen'),
          onClick: () => { openWebUiPage('logs') },
          style: {
            display: 'flex', alignItems: 'center', gap: 6, width: '100%',
            marginBottom: 4, padding: 0, border: 0, background: 'transparent',
            color: 'inherit', font: 'inherit', textAlign: 'left', cursor: 'pointer',
          },
        },
        h('span', { style: { ...S.muted, fontWeight: 600 } }, t('runLogTitle')),
        h('span', { style: { marginLeft: 'auto', fontSize: 11, fontWeight: 600, color: V.accent } }, t('runLogOpen') + ' ↗')),
        sidebarRuns.length === 0
          ? h('div', { style: S.muted }, t('runLogEmpty'))
          : h('div', { style: S.list }, sidebarRuns.slice(0, 5).map((row) => renderRunRow(row, t))))),
    // 作用域放在控制卡之后：它是一组低频字段，先让用户看到记忆开关和整理入口。
    h(ContextScope, { key: JSON.stringify([sessionId, binding?.memoryContext]), binding, sessionId, call, t, onChanged: refresh })
  )

  const privateBlock = h(Section, { title: `${t('privateMemory')} (${screenReady ? privateFiles.length : '…'})` },
    !screenReady
      ? h(Empty, null, t('loading'))
      : privateFiles.length === 0
        ? h(Empty, null, t('noPrivate'))
        : h('div', { style: S.list }, privateFiles.map((f) => renderPrivateItem(f, t, state?.binding?.libraryId, archive))))

  const globalBlock = h(React.Fragment, null,
    h(Section, { title: `${t('globalMemory')} (${screenReady ? globalFiles.length : '…'})` },
      !screenReady
        ? h(Empty, null, t('loading'))
        : globalFiles.length === 0
          ? h('div', { style: S.muted }, t('noGlobal'))
          : h('div', { style: S.list }, globalFiles.map((f) => renderGlobalItem(f, t)))),
    h(Section, {
      title: t('curation'),
      right: h(Button, { onClick: startCuration, disabled: busy || selected.length === 0, primary: true }, `${t('startCuration')} (${selected.length})`),
    },
    !sessionsLoaded
      ? h('div', { style: S.muted }, t('loading'))
      : sessions.filter((s) => s.origin !== 'subagent').map((s) => renderSessionChoice(
        s, t, selected.includes(s.id), (id, checked) => setSelected((previous) =>
          checked ? [...previous, id] : previous.filter((selectedId) => selectedId !== id)))),
    job ? h('div', { style: { ...S.muted, marginTop: 8 } },
      `${job.status}${job.step ? ` · ${job.step}` : ''}`,
      job.error ? h('div', { style: { color: V.danger } }, job.error) : null) : null))

  const pages = [
    { key: 'binding', label: t('pageBinding'), node: bindingBlock },
    { key: 'private', label: t('pagePrivate'), node: privateBlock },
    { key: 'global', label: t('pageGlobal'), node: globalBlock },
    // The whole settings surface, embedded: the same component, so there is no
    // second set of rules to drift.
    ...(hasConfigPage ? [{ key: 'config', label: t('pageConfig'), node: h(SettingsPage, { ctx, t, embedded: true }) }] : []),
  ]
  const tabIndex = Math.min(tabPage, pages.length - 1)

  return h('div', { className: 'dshm-tab', style: S.tab },
    h('div', { className: 'dshm-tab-top', style: S.topBar },
      // Two layers, folder then conversation. The full path is deliberately
      // absent: the folder name is the scope, and a path is noise here.
      h('div', { style: S.topBarRow },
        h('div', { style: { minWidth: 0, overflow: 'hidden' } },
          h('div', { style: S.muted }, t('layerFolder')),
          h('strong', { style: { fontSize: 13, display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, folderLeaf || t('unnamedLibrary')),
          h('div', { style: { ...S.muted, marginTop: 6 } }, t('layerConversation')),
          h('div', { style: { fontSize: 12.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, bindingLabel)),
        h('div', { style: { display: 'flex', gap: 6, flexShrink: 0, alignItems: 'flex-start' } },
          // Straight to the standalone page: same data and RPC, but with room
          // for the full settings surface.
          h(Button, {
            onClick: () => { openWebUiPage() },
            style: S.ghost,
            title: t('openWebUiHint'),
          }, t('openMemu')),
          h(Button, { onClick: refresh, style: S.ghost }, t('refresh')))),
      h('div', { className: 'dshm-nav-list is-row', role: 'tablist' },
        pages.map((p, i) => h('button', {
          key: p.key,
          type: 'button',
          role: 'tab',
          'aria-selected': tabIndex === i,
          className: `dshm-nav-item${tabIndex === i ? ' on' : ''}`,
          onClick: () => setTabPage(i),
        }, p.label)))),
    error ? h('div', { style: { ...S.muted, padding: '8px 12px 0', color: V.danger } }, error) : null,
    notice ? h('div', { style: { ...S.muted, padding: '8px 12px 0' } }, notice) : null,
    h('div', { className: 'dshm-tab-body', style: S.tabBody }, pages[tabIndex]?.node || null))
}

export {
  BetterSidebarMemoryTab,
  ConsolidationAlerts,
  MemoryTab,
}
