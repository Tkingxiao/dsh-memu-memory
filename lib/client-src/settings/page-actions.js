import { h } from '../constants.js'
import { S } from '../theme.js'
import { Button } from '../ui-primitives.js'
import { rememberLegacyRuntimeKept } from '../legacy-runtime.js'

function createSettingsPageActions({
  call, t, setError, setNotice, setBusy, confirmAction, actionLabel, refresh, broadcastMemoryWrite,
  setPromptDomains, setNewDomainId, setPromptPage, promptPage, newDomainId, loadPrompts,
  setExpandedFolders, expandedFolders, loadFolderSessions,
  setResetArmed, resetArmed, flushSettings,
  refreshEngine, engine, setState,
  setLegacyRuntimeToken, setLegacyRuntime, setLegacyRuntimeModalOpen,
  legacyRuntime, legacyRuntimeToken,
  setBackups, drafts, setDrafts, loadBackups,
  state, forkKeyDraft, setForkDiscoverBusy, setForkDiscoverNote, setForkDiscoverModels,
  setSetting, setConfigNotice,
  newLibName, setNewLibName, setFolders, setFolderBusy,
  setBrowseLibId, browseLibId, browsePager, setPage, browserPage, setDeleteArmed,
  busy, setBrowseBusy, browseBusy, newMem, setNewMem, notifyMemoryWrite,
  sessionId, reviewDrafts, loadReviews,
  setGlobalFiles, setGlobalLoaded,
  setConfigDraft, draft, isLocalEmbed, memuConfig, vectorSource,
  setConfigBusy, setVectorOperation, setVectorError,
  vectorCanSwitch, vectorTarget, vectorForceRebuild, vectorNeedsRebuild, chosenRuntimeSource,
  setIntegrationBusy, setIntegrationConfirm, integrationBusy, adoptState,
  failedPatch, setFailedPatch, pendingSettings,
}) {
  const addDomainPage = async () => {
    const value = String(newDomainId || '').trim().toLowerCase()
    if (!value) return
    setBusy(true)
    setError('')
    try {
      const res = await call('addPromptDomain', { domain: value })
      setPromptDomains(res?.domains || [])
      setNewDomainId('')
      setPromptPage(value)
      await loadPrompts()
    } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
  }
  const removeDomainPage = async (domain) => {
    if (!confirmAction('domain:' + domain)) return
    setBusy(true)
    try {
      const res = await call('removePromptDomain', { domain })
      setPromptDomains(res?.domains || [])
      if (promptPage === domain) setPromptPage('general')
      await loadPrompts()
    } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
  }

  const toggleFolder = (folder) => {
    const key = folder.scopeKey
    const willExpand = !expandedFolders.has(key)
    setExpandedFolders((prev) => {
      const next = new Set(prev)
      if (willExpand) next.add(key)
      else next.delete(key)
      return next
    })
    if (willExpand) void loadFolderSessions(key)
  }

  const setSessionSwitch = async (s, field, value) => {
    setBusy(true)
    try {
      await call('setSessionScope', { sessionId: s.sessionId, [field]: value })
      const scopeKey = s.effective?.folder?.scopeKey
      if (scopeKey) await loadFolderSessions(scopeKey)
    } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
  }

  const resetSettingsNow = async () => {
    if (!resetArmed) { setResetArmed(true); return }
    setResetArmed(false)
    await flushSettings()
    setBusy(true)
    setError('')
    try {
      await call('resetSettings', {})
      broadcastMemoryWrite('settings')
      await refresh()
    } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
  }
  const applyRpProfileNow = async () => {
    if (!confirmAction('rp-profile')) return
    await flushSettings()
    setBusy(true)
    setError('')
    try {
      await call('applyRpProfile', {})
      broadcastMemoryWrite('settings')
      await refresh()
      setNotice(t('rpProfileApplied'))
    } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
  }
  const setupEngine = async () => {
    setBusy(true)
    setError('')
    try {
      const res = await call('setup', { force: true })
      if (res?.engine) setState((prev) => (prev ? { ...prev, engine: res.engine } : prev))
      else await refreshEngine()
    } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
  }
  const switchEngine = async (version) => {
    const target = (engine.versions || []).find((v) => v.version === version)
    if (!target || !target.installed) {
      setError(t('engineSwitchBlocked').split('{action}').join(engine.installed ? t('engineRepair') : t('engineInstall')))
      return
    }
    if (target.current) return
    if (!confirmAction('switch:' + version)) return
    setBusy(true)
    setError('')
    try {
      await call('switchEngine', { version })
      await refresh()
    } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
  }
  const removeVersion = async (version) => {
    if (!confirmAction('version:' + version)) return
    setBusy(true)
    setError('')
    try {
      const res = await call('removeEngineVersion', { version })
      if (res?.ok === false) setError(res.error || 'remove failed')
      await refresh()
    } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
  }
  const pruneVersions = async () => {
    setBusy(true)
    setError('')
    try {
      const res = await call('pruneEngineVersions', { keep: 3 })
      setNotice(t('enginePruneDone')
        .split('{removed}').join(String((res?.removed || []).length))
        .split('{kept}').join(String((res?.kept || []).length)))
      await refresh()
    } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
  }
  const reviewLegacyRuntime = async () => {
    setBusy(true)
    setError('')
    try {
      const result = await call('removeLegacyRuntime', {})
      setLegacyRuntimeToken(result?.token || '')
      const candidates = Array.isArray(result?.candidates) ? result.candidates : legacyRuntime?.candidates || []
      setLegacyRuntime({
        ...(legacyRuntime || {}),
        ...(result || {}),
        candidates,
        available: result?.available === true || result?.confirmationRequired === true || candidates.length > 0,
      })
      setLegacyRuntimeModalOpen(true)
    } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
  }
  const deleteLegacyRuntime = async () => {
    if (!legacyRuntimeToken) return
    setBusy(true)
    setError('')
    try {
      const result = await call('removeLegacyRuntime', { confirmed: true, token: legacyRuntimeToken })
      if (result?.ok === false) {
        throw new Error((result.failed || []).map(item => item.error).filter(Boolean).join('; ') || t('legacyRuntimeDelete'))
      }
      const remaining = Array.isArray(result?.remaining) ? result.remaining : []
      setLegacyRuntime({
        available: remaining.length > 0,
        candidates: remaining,
        totalBytes: Number(result?.totalBytes) || 0,
      })
      setLegacyRuntimeToken('')
      setLegacyRuntimeModalOpen(false)
      await refresh()
      setNotice(t('legacyRuntimeDeleted'))
    } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
  }
  const keepLegacyRuntime = () => {
    rememberLegacyRuntimeKept(legacyRuntime)
    setLegacyRuntimeToken('')
    setLegacyRuntimeModalOpen(false)
    setNotice(t('legacyRuntimeKept'))
  }
  const openLegacyRuntimeModal = () => {
    setLegacyRuntimeToken('')
    setError('')
    setLegacyRuntimeModalOpen(true)
  }
  const restoreBackup = async (name) => {
    if (!confirmAction('restore:' + name)) return
    setBusy(true)
    setError('')
    try {
      await call('restoreBackup', { name })
      setNotice(t('backupRestored'))
      await refresh()
      await loadBackups()
    } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
  }
  const deleteBackupNow = async (name) => {
    if (!confirmAction('backup:' + name)) return
    setBusy(true)
    setError('')
    try {
      const res = await call('deleteBackup', { name })
      setBackups(res?.backups || [])
    } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
  }
  const savePrompt = async (key) => {
    setBusy(true)
    try {
      await call('savePrompt', { key, text: drafts[key] || '' })
      await loadPrompts()
    } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
  }
  const resetPrompt = async (key) => {
    setBusy(true)
    try {
      await call('resetPrompt', { key })
      setDrafts((prev) => { const next = { ...prev }; delete next[key]; return next })
      await loadPrompts()
    } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
  }
  const resetAllPrompts = async () => {
    setBusy(true)
    try {
      await call('resetAllPrompts', {})
      setDrafts({})
      await loadPrompts()
    } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
  }

  const discoverConsolidationModels = async () => {
    setForkDiscoverBusy(true)
    setForkDiscoverNote('')
    try {
      const res = await call('discoverForkModels', {
        baseURL: state?.settings?.consolidationCustomBaseURL || '',
        api: state?.settings?.consolidationCustomApi || 'openai-completions',
        apiKey: forkKeyDraft,
        useStoredKey: !forkKeyDraft,
      })
      if (res?.ok === true) {
        const models = Array.isArray(res.models) ? res.models : []
        setForkDiscoverModels(models)
        setForkDiscoverNote(t('consolidationDiscoverDone').replace('{n}', String(models.length)))
      } else {
        setForkDiscoverNote(res?.reason ? `${t('consolidationDiscoverFailed')} · ${res.reason}` : t('consolidationDiscoverFailed'))
      }
    } catch (e) {
      setForkDiscoverNote(`${t('consolidationDiscoverFailed')} · ${String(e?.message || e)}`)
    } finally {
      setForkDiscoverBusy(false)
    }
  }
  const setBackend = (backend) => {
    setSetting('memoryBackend', backend)
    setConfigNotice('')
  }
  const createLibrary = async () => {
    const name = newLibName.trim()
    if (!name) return
    setBusy(true)
    try {
      await call('createLibrary', { name })
      setNewLibName('')
      await refresh()
    } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
  }
  const setFolderPolicy = async (folder, key, value) => {
    setFolderBusy(folder.scopeKey)
    setError('')
    try {
      const res = await call('setFolderPolicy', { scopeKey: folder.scopeKey, [key]: value })
      if (Array.isArray(res?.folders)) setFolders(res.folders)
      broadcastMemoryWrite('folders', folder.scopeKey)
      await refresh()
    } catch (e) { setError(`${t('folderSaveFailed')}: ${String(e?.message || e)}`) } finally { setFolderBusy('') }
  }
  const archiveLibrary = async (libraryId) => {
    setBusy(true)
    try {
      await call('archiveLibrary', { libraryId })
      if (browseLibId === libraryId) setBrowseLibId('')
      await refresh()
    } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
  }
  const restoreLibraryNow = async (libraryId) => {
    setBusy(true)
    try {
      await call('restoreLibrary', { libraryId })
      await refresh()
    } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
  }
  const deleteLibraryNow = async (lib) => {
    if (!confirmAction('library:' + lib.id)) return
    setBusy(true)
    try {
      await call('deleteLibrary', { libraryId: lib.id })
      if (browseLibId === lib.id) setBrowseLibId('')
      await refresh()
    } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
  }
  const openBrowser = async (libraryId) => {
    const id = libraryId || browseLibId
    if (!id) return
    setDeleteArmed('')
    if (id !== browseLibId) { setBrowseLibId(id); return }
    await browsePager.reload()
  }
  const openBrowserFromLibrary = (libraryId) => {
    setPage(browserPage)
    void openBrowser(libraryId)
  }
  const consolidateLibrary = async (libraryId) => {
    if (!libraryId || !confirmAction('consolidate:' + libraryId)) return
    setBusy(true)
    try {
      const res = await call('listSessions', { limit: 200 })
      const targets = (res?.sessions || []).filter(row => row.libraryId === libraryId)
      if (!targets.length) { setError(t('consolidateNone')); return }
      let started = 0, running = 0, failed = 0
      for (const row of targets.slice(0, 5)) {
        try {
          const one = await call('generatePrivate', { sessionId: row.id })
          if (one?.toolsPaused) {
            failed++
            if (one.error) setError(one.error)
            break
          }
          if (one?.ok === true) started++
          else if (one?.running) running++
          else failed++
        } catch { failed++ }
      }
      const rest = Math.max(0, targets.length - started - running - failed)
      setNotice(t('consolidateStarted')
        .replace('{started}', String(started))
        .replace('{running}', String(running))
        .replace('{failed}', String(failed))
        .replace('{rest}', rest > 0 ? t('consolidateRest').replace('{n}', String(rest)) : ''))
    } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
  }
  const consolidateButton = (libraryId, style = S.ghost) => h(Button, {
    style, disabled: busy || !libraryId, title: t('consolidateHint'),
    onClick: () => { void consolidateLibrary(libraryId) },
  }, actionLabel('consolidate:' + libraryId, t('consolidateNow')))

  const addMemory = async () => {
    if (!browseLibId || !newMem.content.trim()) return
    setBrowseBusy(true)
    try {
      const payload = { libraryId: browseLibId, content: newMem.content, title: newMem.title, layer: newMem.layer }
      const dated = String(newMem.salientDate || '').trim()
      if (dated) payload.salientDate = dated
      if (payload.layer === 'must_remember') {
        payload.pinReason = 'user_explicit_note'
        payload.pinSource = 'user_explicit'
      }
      const created = await call('addMemory', payload)
      if (created?.deduped === true) {
        setError(t('dedupedNotice').replace('{id}', created.existingId || '?'))
        return
      }
      notifyMemoryWrite('memory', browseLibId)
      setNotice(t('memorySaved'))
      setNewMem({ title: '', content: '', layer: 'long_term', salientDate: '' })
      await openBrowser(browseLibId)
    } catch (e) { setError(String(e?.message || e)) } finally { setBrowseBusy(false) }
  }
  const saveMemory = async (id, patch) => {
    if (!patch || Object.keys(patch).length === 0) return
    setBrowseBusy(true)
    try {
      await call('updateMemory', { libraryId: browseLibId, id, patch })
      notifyMemoryWrite('memory', browseLibId)
      setNotice(t('memorySaved'))
      await openBrowser(browseLibId)
    } catch (e) { setError(String(e?.message || e)) } finally { setBrowseBusy(false) }
  }
  const archiveMemory = async (id) => {
    setBrowseBusy(true)
    try {
      await call('archiveMemory', { libraryId: browseLibId, id })
      notifyMemoryWrite('memory', browseLibId)
      setNotice(t('memoryArchived'))
      await openBrowser(browseLibId)
    } catch (e) { setError(String(e?.message || e)) } finally { setBrowseBusy(false) }
  }
  const restoreMemory = async (id) => {
    setBrowseBusy(true)
    try {
      await call('updateMemory', { libraryId: browseLibId, id, patch: { status: 'active' } })
      notifyMemoryWrite('memory', browseLibId)
      setNotice(t('memoryRestored'))
      await openBrowser(browseLibId)
    } catch (e) { setError(String(e?.message || e)) } finally { setBrowseBusy(false) }
  }
  const deleteMemoryForever = async (id) => {
    setBrowseBusy(true)
    setError('')
    try {
      await call('deleteMemory', { libraryId: browseLibId, id, confirmed: true })
      notifyMemoryWrite('memory', browseLibId)
      setNotice(t('memoryDeleted'))
      setDeleteArmed('')
      await openBrowser(browseLibId)
    } catch (e) { setError(String(e?.message || e)) } finally { setBrowseBusy(false) }
  }
  const resolveReview = async (item, action) => {
    setBusy(true)
    try {
      await call('resolveReview', {
        id: item.id,
        action,
        resolution: reviewDrafts[item.id]?.resolution || 'replace',
        reason: reviewDrafts[item.id]?.reason || '',
        ...(item.libraryId ? { libraryId: item.libraryId } : { sessionId: sessionId || undefined }),
      })
      notifyMemoryWrite('review', item.libraryId || null)
      await loadReviews()
      await refresh()
      if (item.libraryId && browseLibId === item.libraryId) await openBrowser(item.libraryId)
    } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
  }
  const cardActions = {
    save: saveMemory,
    archive: archiveMemory,
    resolve: (id, kind) => resolveReview({ id, libraryId: browseLibId }, kind),
    loadFull: async (file) => {
      const res = await call('getMemory', { libraryId: file.libraryId || browseLibId, id: file.id })
      return res?.entry?.content ?? ''
    },
  }

  const undoAbsorb = async (id) => {
    if (!confirmAction('undo-absorb:' + id)) return
    setBusy(true)
    try {
      await call('resolveReview', { id, action: 'undo-absorb', sessionId: sessionId || undefined })
      setNotice(t('absorbUndone'))
      const res = await call('listGlobal', {})
      setGlobalFiles((res.files || []))
      setGlobalLoaded(true)
      await loadReviews()
    } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
  }
  const removeGlobalLink = async (link) => {
    const linkId = String(link?.id || '')
    if (!linkId || !confirmAction('unlink:' + linkId)) return
    setBusy(true)
    try {
      await call('resolveReview', { linkId, action: 'unlink', sessionId: sessionId || undefined })
      setNotice(t('linkRemoved'))
      const res = await call('listGlobal', {})
      setGlobalFiles(res.files || [])
      setGlobalLoaded(true)
      await loadReviews()
    } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
  }
  const refreshGlobalList = async () => {
    const res = await call('listGlobal', {})
    setGlobalFiles(res.files || [])
    setGlobalLoaded(true)
  }
  const setGlobalStatus = async (id, status) => {
    setBusy(true)
    try {
      if (status === 'archived') await call('archiveMemory', { scope: 'global', id, sessionId: sessionId || undefined })
      else await call('updateMemory', { scope: 'global', id, patch: { status: 'active' }, sessionId: sessionId || undefined })
      setNotice(status === 'archived' ? t('memoryArchived') : t('memoryRestored'))
      notifyMemoryWrite('memory', null)
      await refreshGlobalList()
    } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
  }
  const deleteGlobalEntry = async (id) => {
    if (!confirmAction('global-delete:' + id)) return
    setBusy(true)
    try {
      await call('deleteMemory', { scope: 'global', id, confirmed: true, sessionId: sessionId || undefined })
      setNotice(t('memoryDeleted'))
      notifyMemoryWrite('memory', null)
      await refreshGlobalList()
    } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
  }
  const exportLibraryNow = async ({ libraryId = browseLibId, includeAttachments = false } = {}) => {
    if (!libraryId) return
    setBrowseBusy(true)
    try {
      const data = await call('exportLibrary', { libraryId, includeAttachments, delivery: includeAttachments ? 'download' : undefined })
      if (data.downloadUrl) {
        const link = document.createElement('a')
        link.href = data.downloadUrl; link.download = data.filename; link.click()
      } else {
        const blob = data.base64
          ? new Blob([Uint8Array.from(atob(data.base64), char => char.charCodeAt(0))], { type: 'application/zip' })
          : new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
        const url = URL.createObjectURL(blob)

        const a = document.createElement('a')
        a.href = url
        a.download = data.filename || `dsh-memu-memory-${libraryId}.json`
        a.style.display = 'none'
        document.body.appendChild(a)
        a.click()
        setTimeout(() => { try { a.remove(); URL.revokeObjectURL(url) } catch {} }, 30000)
      }
      setNotice(t('exportStarted').replace('{file}', data.filename || ''))
    } catch (e) { setError(String(e?.message || e)) } finally { setBrowseBusy(false) }
  }
  const importLibraryNow = ({ libraryId = browseLibId } = {}) => {
    if (!libraryId) return
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = 'application/json,.json,application/zip,.zip'
    input.onchange = async () => {
      const file = input.files && input.files[0]
      if (!file) return
      setBrowseBusy(true)
      setNotice('')
      setError('')
      try {
        const payload = { libraryId }
        let res
        if (file.name.toLowerCase().endsWith('.zip')) {
          const response = await fetch('/dsh-memu-memory/import/' + encodeURIComponent(libraryId) + '.zip', {
            method: 'POST', credentials: 'same-origin', body: file, headers: { 'content-type': 'application/zip' },
          })
          const result = await response.json()
          if (!result.ok) throw new Error(result.error?.message || 'Archive import failed')
          res = result.value
        } else {
          payload.memories = await file.text()
          res = await call('importMemories', payload)
        }
        const c = res.counts || {}
        const skipped = (c.duplicate || 0) + (c.invalid || 0) + (c.dead || 0) + (c.expired || 0)
        const adjusted = c.downgraded || 0
        setNotice(`${t('importDone')}: +${res.imported || 0} / −${skipped}${adjusted ? ` · ${t('importAdjusted')}: ${adjusted}` : ''}`)
        if (res.engineWarning) setError(`${t('importEngineWarning')}: ${res.engineWarning}`)
        notifyMemoryWrite('import', libraryId)
        await openBrowser(libraryId)
        await refresh()
      } catch (e) { setError(String(e?.message || e)) } finally { setBrowseBusy(false) }
    }
    input.click()
  }

  const setConfig = (key, value) => setConfigDraft((prev) => ({
    ...(prev || draft), [key]: value,
  }))
  const saveConfig = async () => {
    setConfigBusy(true)
    setConfigNotice('')
    try {
      await call('saveMemuConfig', {
        provider: draft.provider,
        model: draft.model,
        baseUrl: draft.baseUrl,
        apiKey: draft.apiKey,
      })
      setConfigDraft((prev) => ({ ...(prev || draft), apiKey: '' }))
      setConfigNotice(t('configSaved'))
      await refresh()
    } catch (e) { setError(String(e?.message || e)) } finally { setConfigBusy(false) }
  }
  const testConfig = async () => {
    setConfigBusy(true)
    setConfigNotice('')
    try {
      if (isLocalEmbed) {
        const localRes = await call('testLocalVector', {})
        setConfigNotice(`${t('testOk')}${localRes?.dimension ? ` (${localRes.dimension}d)` : ''}`)
      } else {
        const result = await call('testMemuConfig', {})
        setConfigNotice(`${t('testOk')} (${result.files} file${result.files === 1 ? '' : 's'})`)
      }
    } catch (e) {
      const message = String(e?.message || e)
      const targetBase = String(draft.baseUrl || memuConfig.baseUrl || '').trim()
      const isLoopbackRemote = !isLocalEmbed && /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(targetBase)
      if (isLoopbackRemote && /Connection error|ECONNREFUSED|fetch failed|timed out/i.test(message)) {
        setConfigNotice(t('testConnectionHint')
          .split('{url}').join(targetBase || memuConfig.localBaseUrl || '')
          .split('{model}').join(draft.model || memuConfig.model || memuConfig.localModel || ''))
      } else {
        setError(message)
      }
    } finally { setConfigBusy(false) }
  }
  const clearKey = async () => {
    setConfigBusy(true)
    setConfigNotice('')
    try {
      await call('saveMemuConfig', { clearKey: true })
      await refresh()
    } catch (e) { setError(String(e?.message || e)) } finally { setConfigBusy(false) }
  }
  const setEmbedSource = async (source) => {
    if (source === vectorSource) return
    setConfigBusy(true)
    setConfigNotice('')
    try {
      await call('setEmbeddingSource', { source })
      setConfigDraft(null)
      setConfigNotice(t('embedSourceSwitched'))
      await refresh()
    } catch (e) { setError(String(e?.message || e)) } finally { setConfigBusy(false) }
  }
  const managedVectorAction = async (endpoint, payload = {}) => {
    const labels = {
      downloadLocalVectorModel: 'managedVectorDownload',
      selectLocalVectorModel: 'managedVectorSelect',
      switchLocalVectorProfile: 'managedVectorSwitch',
      rollbackLocalVectorProfile: 'managedVectorRollback',
      installLocalVectorRuntime: 'managedVectorRuntimeInstall',
    }
    setBusy(true)
    setVectorOperation(labels[endpoint] || endpoint)
    setError('')
    setNotice('')
    setVectorError('')
    try {
      const result = await call(endpoint, payload)
      if (endpoint === 'installLocalVectorRuntime' && result?.paused) {
        setNotice(`${t('managedVectorStatus')}: ${t('managedVectorPaused')}`)
      } else if (endpoint === 'installLocalVectorRuntime' && result?.stopped) {
        setNotice(`${t('managedVectorStatus')}: ${t('managedVectorStopped')}`)
      } else {
        setNotice(`${t('managedVectorStatus')}: ${t(labels[endpoint] || 'managedVectorStatus')}`)
      }
    } catch (e) {
      const message = String(e?.message || e)
      setVectorError(message)
      setError(message)
    } finally {
      await refresh()
      setBusy(false)
      setVectorOperation('')
    }
  }
  const managedVectorDownload = async (id, provider) => {
    if (!confirmAction(`download:${id}`)) return
    await managedVectorAction('downloadLocalVectorModel', { id, confirmed: true, ...(provider ? { provider } : {}) })
  }
  const managedVectorSelect = async (id) => managedVectorAction('selectLocalVectorModel', { id })
  const managedVectorSwitch = async () => {
    if (!vectorCanSwitch) { setVectorError(t('managedVectorSwitchBlocked')); return }
    if (!confirmAction('switch')) return
    await managedVectorAction('switchLocalVectorProfile', {
      confirmed: true, id: vectorTarget, force: vectorForceRebuild,
    })
  }
  const managedVectorAutoRebuild = async () => {
    if (!vectorNeedsRebuild || !vectorCanSwitch || !vectorTarget) return
    await managedVectorAction('switchLocalVectorProfile', {
      confirmed: true, id: vectorTarget, force: vectorForceRebuild,
    })
  }
  const managedVectorRollback = async () => {
    if (!confirmAction('rollback')) return
    await managedVectorAction('rollbackLocalVectorProfile', { confirmed: true })
  }
  const managedVectorRuntimeInstall = async () => {
    if (!confirmAction('runtime')) return
    await managedVectorAction('installLocalVectorRuntime', {
      confirmed: true,
      ...(chosenRuntimeSource ? { source: chosenRuntimeSource } : {}),
    })
  }
  const controlRuntime = async (action) => {
    try {
      await call('installLocalVectorRuntime', { action })
      await refresh()
    } catch (e) {
      setVectorError(String(e?.message || e))
      setError(String(e?.message || e))
    }
  }

  const confirmIntegration = async (integration) => {
    setIntegrationBusy(true)
    try {
      const result = await call('setMemoryIntegration', { id: integration.id, enabled: integration.enabled, confirmed: true })
      notifyMemoryWrite('integration')
      adoptState(await call('getSettingsState', {}))
      setIntegrationConfirm(null)
      if (result?.awaitingConfirmation) setError(t('memoryConsumerAwaitingHint'))
    } catch (error) {
      setError(String(error?.message || error))
      adoptState(await call('getSettingsState', {}))
    } finally { setIntegrationBusy(false) }
  }
  const retryFailedPatch = () => {
    if (!failedPatch) return
    pendingSettings.current = { ...failedPatch, ...pendingSettings.current }
    setFailedPatch(null)
    void flushSettings()
  }
  const discardFailedPatch = () => setFailedPatch(null)

  return {
    addDomainPage, removeDomainPage, toggleFolder, setSessionSwitch,
    resetSettingsNow, applyRpProfileNow, setupEngine, switchEngine, removeVersion, pruneVersions,
    reviewLegacyRuntime, deleteLegacyRuntime, keepLegacyRuntime, openLegacyRuntimeModal,
    restoreBackup, deleteBackupNow, savePrompt, resetPrompt, resetAllPrompts,
    discoverConsolidationModels, setBackend, createLibrary, setFolderPolicy,
    archiveLibrary, restoreLibraryNow, deleteLibraryNow, openBrowser, openBrowserFromLibrary,
    consolidateButton, addMemory, archiveMemory, restoreMemory, deleteMemoryForever,
    resolveReview, undoAbsorb, removeGlobalLink, setGlobalStatus, deleteGlobalEntry,
    exportLibraryNow, importLibraryNow,
    setConfig, saveConfig, testConfig, clearKey, setEmbedSource,
    managedVectorDownload, managedVectorSelect, managedVectorSwitch, managedVectorAutoRebuild, managedVectorRollback,
    managedVectorRuntimeInstall, controlRuntime, confirmIntegration,
    retryFailedPatch, discardFailedPatch, cardActions,
  }
}

export { createSettingsPageActions }
