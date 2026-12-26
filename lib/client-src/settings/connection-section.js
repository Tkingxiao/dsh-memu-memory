import { React } from '../react.js'
import { h } from '../constants.js'
import { S, V } from '../theme.js'
import { Button, Field, Section, Tag } from '../ui-primitives.js'
import { settingsVectorProgress } from './helpers.js'

function SettingsConnectionSection({
  t, memoryBackend, configBusy, setBackend, vectorSource, busy, setEmbedSource, isLocalEmbed,
  memuConfig, draft, setConfig, configNotice, saveConfig, testConfig, clearKey,
  vectorOperation, localVector, vectorBusy, vectorCanSwitch, vectorTarget, vectorNeedsRebuild,
  managedVectorSwitch, managedVectorAutoRebuild, managedVectorRollback,
  actionLabel, vectorError, runtimeState, runtimeSources, chosenRuntimeSource, setRuntimeSource,
  setActionArmed, managedVectorRuntimeInstall, controlRuntime, vectorProvider, setVectorProvider,
  managedVectorDownload, managedVectorSelect, progressSpeedRef,
}) {
  const vector = localVector.vector || {}
  const autoRebuildKey = vectorNeedsRebuild
    ? [
      vectorTarget,
      vector.requested?.fingerprint || '',
      vector.active?.fingerprint || '',
      Number(vector.pendingWrites) || 0,
      ...(Array.isArray(vector.missingLibraries) ? vector.missingLibraries : []),
    ].join(':')
    : ''
  const autoRebuildKeyRef = React.useRef('')
  React.useEffect(() => {
    if (memoryBackend !== 'api' || !isLocalEmbed || !autoRebuildKey || !vectorNeedsRebuild || !vectorCanSwitch || vectorBusy) return
    if (autoRebuildKeyRef.current === autoRebuildKey) return
    autoRebuildKeyRef.current = autoRebuildKey
    void managedVectorAutoRebuild()
  }, [memoryBackend, isLocalEmbed, autoRebuildKey, vectorNeedsRebuild, vectorCanSwitch, vectorBusy, managedVectorAutoRebuild])
  const renderVectorProgress = (progress, migration = false, key = '') =>
    settingsVectorProgress(progress, migration, key, t, progressSpeedRef.current)
  return h(React.Fragment, null,
    h(Section, {
      title: t('memoryBackend'),
      desc: memoryBackend === 'api' ? t('backendApiHint') : t('backendAgentHint'),
    },
    h('div', { style: { ...S.row, marginTop: 4 } },
      h('div', { className: 'dshm-nav-list is-row', role: 'tablist' },
        [['agent', t('backendAgent')], ['api', t('backendApi')]].map(([value, label]) => h('button', {
          key: value,
          type: 'button',
          role: 'tab',
          'aria-selected': memoryBackend === value,
          disabled: configBusy,
          className: `dshm-nav-item${memoryBackend === value ? ' on' : ''}`,
          onClick: () => setBackend(value),
        }, label)))),
    memoryBackend === 'api' ? h(Field, { label: t('vectorSource') },
      h('div', { className: 'dshm-nav-list is-row', role: 'tablist', 'aria-label': t('vectorSource') },
        [['local', t('vectorSourceLocal')], ['api', t('vectorSourceApi')]].map(([value, label]) => h('button', {
          key: value, type: 'button', role: 'tab', title: label, 'aria-selected': vectorSource === value,
          disabled: configBusy || busy, className: `dshm-nav-item${vectorSource === value ? ' on' : ''}`, onClick: () => setEmbedSource(value),
        }, label))), h('div', { style: S.muted }, t('vectorSourceHint'))) : null,
    memoryBackend === 'api' && !isLocalEmbed
      ? h(React.Fragment, null,
        h('div', { style: S.muted }, `${t('configPath')}: ${memuConfig.path || '—'}`),
        h(Field, { label: t('provider') },
          h('select', { style: S.input, value: draft.provider, onChange: (e) => setConfig('provider', e.target.value) },
            (memuConfig.providers || ['openai', 'jina', 'voyage', 'doubao', 'openrouter']).map((p) => h('option', { key: p, value: p }, p)))),
        h(Field, { label: t('model') }, h('input', { style: S.input, value: draft.model, placeholder: 'default', onChange: (e) => setConfig('model', e.target.value) })),
        h(Field, { label: t('baseUrl') }, h('input', { style: S.input, value: draft.baseUrl, placeholder: 'default', onChange: (e) => setConfig('baseUrl', e.target.value) })),
        h(Field, { label: t('apiKey') }, h('input', {
          type: 'password',
          style: S.input,
          value: draft.apiKey,
          placeholder: memuConfig.hasKey ? t('keyConfigured') : t('keyMissing'),
          onChange: (e) => setConfig('apiKey', e.target.value),
        })),
        h('div', { style: { ...S.muted, marginTop: 12, lineHeight: 1.55 } }, t('summaryHint')))
      : null,
    configNotice ? h('div', { style: { ...S.muted, marginTop: 6 } }, configNotice) : null,
    memoryBackend === 'api' && !isLocalEmbed
      ? h('div', { className: 'dshm-cta-row' },
        h(Button, { onClick: saveConfig, disabled: configBusy, primary: true, className: 'dshm-primary-lg' }, t('saveConfig')),
        h(Button, { onClick: testConfig, disabled: configBusy }, t('testConfig')),
        h(Button, { onClick: clearKey, disabled: configBusy, style: S.ghost }, t('clearKey')))
      : null),
    memoryBackend === 'api' && isLocalEmbed ? h(Section, {
      title: t('managedVector'),
      desc: t('managedVectorHint'),
      right: h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' } },
        vectorOperation ? h('span', { role: 'status', 'aria-live': 'polite' }, h(Tag, { tone: 'info' }, `${t('managedVectorStatus')}: ${t(vectorOperation)}`)) : null,
        localVector.vector?.active ? h(Tag, { tone: 'info' }, `${t('managedVectorActive')}: ${localVector.vector.active.catalogId}${localVector.vector.active.generation ? ' · g' + localVector.vector.active.generation : ''}`) : null,
        localVector.vector?.requested ? h(Tag, { tone: 'warn' }, `${t('managedVectorRequested')}: ${localVector.vector.requested.catalogId || ''}`) : null,
        h(Tag, localVector.vector?.active ? { tone: 'info' } : null,
          `${t('vectorRouteLabel')}: ${localVector.vector?.active ? (vectorSource === 'api' ? t('vectorRouteRemote') : t('vectorRouteLocal')) : t('vectorRouteLexical')}`)),
    },
      // 全页只有一个显眼的主操作。条件不满足时保持可见但禁用，并把原因写在旁边：
      // 把按钮藏起来，用户只会看到“什么都没发生”。
      h('div', { className: 'dshm-cta-row' },
        h(Button, {
          onClick: managedVectorSwitch,
          disabled: vectorBusy || !vectorCanSwitch || !vectorTarget,
          primary: true,
          className: 'dshm-primary-lg',
          title: t(vectorCanSwitch ? 'managedVectorSwitch' : 'managedVectorSwitchBlocked'),
        }, actionLabel('switch', t('managedVectorSwitch'))),
        localVector.vector?.active
          ? h(Button, { onClick: managedVectorRollback, disabled: vectorBusy, title: t('managedVectorRollback'), style: S.ghost }, actionLabel('rollback', t('managedVectorRollback')))
          : null,
        h('span', { style: { ...S.muted, color: vectorCanSwitch ? V.textDim : V.warn } },
          t(vectorCanSwitch ? 'managedVectorPrerequisites' : 'managedVectorSwitchBlocked'))),
      // 重建进度单独成块。三种终态分开渲染：committed 是“已切换”，failed 是失败，
      // preparing/syncing 才是进行中。之前把 active.lastMigration 也当进度，成功之后
      // 还会一直显示“重建中 8/8”，让人无法判断到底切没切。
      (() => {
        const activeVector = localVector.vector?.active || null
        const pending = localVector.vector?.pending
        if (!pending) {
          const last = activeVector?.lastMigration || null
          if (!activeVector) return null
          return h('div', { className: 'dshm-step dshm-rebuild' },
            h('div', { className: 'dshm-step-head' },
              h('span', { className: 'dshm-step-title' }, t('vectorRebuildTitle')),
              h(Tag, { tone: 'info' }, t('vectorStageCommitted')),
              activeVector.generation ? h(Tag, null, `${t('managedVectorGeneration')} ${activeVector.generation}`) : null,
              activeVector.fingerprint ? h('span', { style: S.muted }, String(activeVector.fingerprint).slice(0, 8)) : null),
            last ? h('div', { style: { fontSize: 12.5 } }, `${t('vectorSwitchWrote')} ${last.committed || 0}${last.total ? ' / ' + last.total : ''}`) : null,
            (() => {
              const counts = localVector.vector?.indexed
              const total = counts ? Object.values(counts).reduce((sum, ids) => sum + (Array.isArray(ids) ? ids.length : 0), 0) : null
              return total === null ? null : h('div', { style: S.muted }, `${t('vectorIndexedNow')} ${total} ${t('vectorIndexedUnit')}`)
            })(),
            h('div', { style: S.muted }, t('vectorSwitchDoneHint')))
        }
        const progress = pending.report?.progress || null
        const status = String(pending.status || '')
        const failedItems = Array.isArray(pending.error?.failedItems) ? pending.error.failedItems : []
        const total = Number(progress?.total) || 0
        const done = Number(progress?.completed) || 0
        const committed = Number(progress?.committed) || 0
        const generation = progress?.generation ?? pending.generation
        const fingerprint = progress?.fingerprint ?? pending.fingerprint
        const head = (label, tone) => h('div', { className: 'dshm-step-head' },
          h('span', { className: 'dshm-step-title' }, t('vectorRebuildTitle')),
          label ? h(Tag, tone ? { tone } : null, label) : null,
          generation ? h(Tag, null, `${t('managedVectorGeneration')} ${generation}`) : null,
          fingerprint ? h('span', { style: S.muted }, String(fingerprint).slice(0, 8)) : null)
        if (status === 'committed') {
          return h('div', { className: 'dshm-step dshm-rebuild' },
            head(t('vectorStageCommitted'), 'info'),
            h('div', { style: { fontSize: 12.5 } }, `${t('managedVectorCommitted')} ${done}${total ? ' / ' + total : ''}`),
            h('div', { style: S.muted }, t('vectorSwitchDoneHint')))
        }
        if (status === 'aborted') {
          return h('div', { className: 'dshm-step dshm-rebuild' },
            head(t('managedVectorAborted'), 'warn'),
            h('div', { style: S.muted }, t('vectorAbortedHint')))
        }
        if (status === 'failed') {
          return h('div', { className: 'dshm-step dshm-rebuild' },
            head(t('vectorStageFailed'), 'warn'),
            total ? h('div', { style: S.muted }, `${t('managedVectorCommitted')} ${committed} / ${total}`) : null,
            failedItems.length
              ? h('div', { style: { ...S.muted, color: V.danger, display: 'flex', flexDirection: 'column', gap: 2 } },
                failedItems.slice(0, 6).map(item => h('div', { key: String(item.itemId || item.libraryId) + item.code },
                  `${item.itemId || item.libraryId || '?'} · ${item.code} · ${item.message || ''}`)))
              : null)
        }
        return h('div', { className: 'dshm-step dshm-rebuild' },
          head(progress ? t('vectorStageSyncing') : null, 'info'),
          renderVectorProgress(progress, true),
          h('div', { className: 'dshm-rebuild-meta' },
            committed ? h('span', null, `${t('managedVectorCommitted')} ${committed}`) : null,
            progress?.skipped ? h('span', null, `${t('managedVectorSkipped')} ${progress.skipped}`) : null,
            progress?.failed ? h('span', { style: { color: V.danger } }, `${t('managedVectorFailedCount')} ${progress.failed}`) : null,
            progress?.current?.itemId ? h('span', { style: S.muted }, String(progress.current.itemId)) : null),
          failedItems.length
            ? h('div', { style: { ...S.muted, color: V.danger, display: 'flex', flexDirection: 'column', gap: 2 } },
              failedItems.slice(0, 6).map(item => h('div', { key: String(item.itemId || item.libraryId) + item.code },
                `${item.itemId || item.libraryId || '?'} · ${item.code} · ${item.message || ''}`)))
            : null)
      })(),
      (() => {
        const failure = vectorError || localVector.vector?.pending?.error?.message || ''
        if (!failure) return null
        return h('div', { role: 'alert', style: { ...S.muted, color: V.danger, marginTop: 4 } },
          h('strong', null, `${t('managedVectorFailure')}: `), failure)
      })(),
      // 步骤 1：运行环境
      (() => {
        const runtime = runtimeState
        const busyRuntime = ['downloading', 'verifying', 'installing'].includes(runtime.status)
        const downloading = runtime.status === 'downloading'
        const paused = runtime.status === 'paused'
        const stopped = runtime.status === 'stopped'
        const ready = runtime.ready === true
        const label = ready
          ? (runtime.source === 'env' ? t('managedVectorRuntimeConfigured') : t('managedVectorRuntimeInstalled'))
          : runtime.status === 'unsupported' ? t('managedVectorRuntimeUnsupported')
            : runtime.status === 'failed' ? t('managedVectorRuntimeFailed')
              : paused ? t('managedVectorPaused')
                : stopped ? t('managedVectorStopped')
                  : busyRuntime ? t('managedVectorRuntimeInstalling') : t('managedVectorRuntimeMissing')
        const announce = busyRuntime || paused || stopped || Boolean(runtime.error?.message)
        return h('div', { className: 'dshm-step', ...(announce ? { role: 'status', 'aria-live': 'polite' } : {}) },
          h('div', { className: 'dshm-step-head' },
            h('span', { className: 'dshm-step-title' }, '1 · ' + t('managedVectorRuntimeTitle')),
            h(Tag, ready ? { tone: 'info' } : { tone: 'warn' }, label)),
          ready
            ? h('div', { style: S.muted }, runtime.version ? `v${runtime.version}` : t('managedVectorReady'))
            : h('div', { style: S.muted }, t('managedVectorRuntimeHint')),
          !ready && runtime.status !== 'unsupported' && runtimeSources.length > 1
            ? h(React.Fragment, null,
              h('div', { className: 'dshm-nav-list is-row', role: 'tablist', 'aria-label': t('managedVectorRuntimeSource') },
                runtimeSources.map(item => h('button', {
                  key: item.id,
                  type: 'button',
                  role: 'tab',
                  title: t('managedVectorRuntimeSourceHint'),
                  'aria-selected': chosenRuntimeSource === item.id,
                  disabled: vectorBusy,
                  className: `dshm-nav-item${chosenRuntimeSource === item.id ? ' on' : ''}`,
                  onClick: () => { setRuntimeSource(item.id); setActionArmed('') },
                }, item.label))),
              h('div', { style: { ...S.muted, marginTop: 4, lineHeight: 1.5 } }, t('managedVectorRuntimeSourceHint')))
            : null,
          downloading
            ? h('div', { className: 'dshm-step-actions' },
              h(Button, { onClick: () => controlRuntime('pause'), style: S.ghost, title: t('managedVectorPause') }, t('managedVectorPause')),
              h(Button, { onClick: () => controlRuntime('stop'), style: S.ghost, title: t('managedVectorStop') }, t('managedVectorStop')))
            : !ready && runtime.status !== 'unsupported'
              ? h('div', { className: 'dshm-step-actions' },
                h(Button, {
                  onClick: managedVectorRuntimeInstall,
                  disabled: vectorBusy,
                  primary: true,
                  title: paused || stopped ? t('managedVectorResume') : t('managedVectorRuntimeInstall'),
                }, actionLabel('runtime', paused || stopped ? t('managedVectorResume') : t('managedVectorRuntimeInstall'))))
              : null,
          runtime.error?.message ? h('div', { style: { ...S.muted, color: V.danger } }, runtime.error.message) : null,
          renderVectorProgress(runtime.progress, false, 'runtime'))
      })(),
      // 步骤 2：模型
      h('div', { className: 'dshm-step' },
        h('div', { className: 'dshm-step-head' },
          h('span', { className: 'dshm-step-title' }, '2 · ' + t('managedVectorModelsTitle')),
          h(Tag, null, String((localVector.catalog || []).length))),
        (localVector.catalog || []).length === 0
          ? h('div', { style: S.muted }, t('managedVectorNoCatalog'))
          : h('div', { className: 'dshm-model-grid' }, (localVector.catalog || []).map(entry => {
            const install = localVector.installations?.[entry.id] || {}
            const isActive = localVector.vector?.active?.catalogId === entry.id
            const isRequested = localVector.vector?.requested?.catalogId === entry.id
            const canSelect = install.installed === true && install.fingerprintMatches !== false
            const pendingArtifact = entry.availability === 'pending' || (entry.pendingReasons || []).length > 0
            const providers = entry.providers || []
            const chosenSource = providers.some(item => item.id === vectorProvider[entry.id])
              ? vectorProvider[entry.id] : providers[0]?.id || ''
            const working = ['downloading', 'verifying'].includes(install.status)
            const retry = ['failed', 'degraded', 'cancelled'].includes(install.status)
            const statusKey = install.installed ? 'managedVectorInstalled'
              : pendingArtifact ? 'managedVectorPending'
                : ({ absent: 'managedVectorNotDownloaded', downloading: 'managedVectorDownloading',
                    verifying: 'managedVectorVerifying', failed: 'managedVectorDownloadFailed',
                    degraded: 'managedVectorNeedsDownload', cancelled: 'managedVectorDownloadCancelled' })[install.status]
                  || (entry.availability === 'available' ? 'managedVectorNotDownloaded' : 'managedVectorUnavailable')
            const downloadLabel = working ? t(statusKey) : t(retry ? 'managedVectorDownloadRetry' : 'managedVectorDownload')
            const bytes = Number(entry.totalBytes)
            const sizeText = bytes > 0
              ? (bytes >= 1048576 ? `${(bytes / 1048576).toFixed(bytes >= 10485760 ? 0 : 1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`)
              : t('managedVectorSizePending')
            return h('div', { key: entry.id, className: 'dshm-model' },
              h('div', null,
                h('div', { className: 'dshm-step-title' }, entry.displayName || entry.id),
                h('div', { className: 'dshm-model-meta' },
                  h(Tag, null, `${entry.dimension || '?'}d`),
                  (entry.languages || []).length ? h(Tag, null, (entry.languages || []).join(' · ')) : null,
                  h(Tag, null, sizeText),
                  h(Tag, install.installed || working ? { tone: 'info' } : pendingArtifact || retry ? { tone: 'warn' } : null, t(statusKey)),
                  isActive ? h(Tag, { tone: 'info' }, t('managedVectorActive')) : null,
                  isRequested ? h(Tag, { tone: 'warn' }, t('managedVectorRequested')) : null)),
              h('div', { className: 'dshm-model-footer' },
                h('div', { className: 'dshm-model-sources' },
                  h('span', { className: 'dshm-model-source-label' }, t('managedVectorSource')),
                  providers.length > 1
                    ? h('div', { className: 'dshm-nav-list is-row', role: 'tablist', 'aria-label': `${t('managedVectorSource')} · ${entry.displayName || entry.id}` },
                      providers.map(item => h('button', {
                        key: item.id, type: 'button', role: 'tab', title: t('managedVectorSourceHint'),
                        'aria-selected': chosenSource === item.id,
                        disabled: vectorBusy || install.installed,
                        className: `dshm-nav-item${chosenSource === item.id ? ' on' : ''}`,
                        onClick: () => { setVectorProvider(current => ({ ...current, [entry.id]: item.id })); setActionArmed('') },
                      }, item.label)))
                    : h('span', { title: t('managedVectorSourceHint') }, providers[0]?.label || t('managedVectorNoSource'))),
                h('div', { className: 'dshm-step-actions' },
                  !install.installed && entry.availability === 'available' && !pendingArtifact
                    ? h(Button, { onClick: () => managedVectorDownload(entry.id, chosenSource),
                      disabled: vectorBusy || working || !providers.length,
                      title: providers.length ? downloadLabel : t('managedVectorNoSource') },
                      working ? downloadLabel : actionLabel(`download:${entry.id}`, downloadLabel))
                    : null,
                  canSelect && !isActive
                    ? h(Button, { onClick: () => managedVectorSelect(entry.id), disabled: vectorBusy || isRequested,
                      title: t(isRequested ? 'managedVectorSelected' : 'managedVectorSelect') },
                      t(isRequested ? 'managedVectorSelected' : 'managedVectorSelect'))
                    : null)),
              install.error?.message || (entry.pendingReasons || []).length
                ? h('div', { className: 'dshm-model-error', role: 'status' }, install.error?.message || (entry.pendingReasons || []).join('；'))
                : null,
              renderVectorProgress(install.progress, false, 'model:' + entry.id))
          })))
    ) : null,

  )
}

export { SettingsConnectionSection }
