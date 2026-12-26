import { React } from '../react.js'
import { h } from '../constants.js'
import { S, V } from '../theme.js'
import { Button, Empty, Section, Tag } from '../ui-primitives.js'
import { settingsGroup, settingsVectorAmount } from './helpers.js'

function SettingsEngineSection({
  t, engine, busy, setupEngine, refresh, engineStatusText, switchEngine, actionLabel,
  engineSizes, engineVersions, versionInfo, versionBusy, loadVersions, latestVersions,
  backups, backupsLoaded, loadBackups, pruneVersions, restoreBackup, deleteBackupNow,
  legacyRuntime, openLegacyRuntimeModal, removeVersion,
}) {
  const renderEngineVersion = (v) => h('div', { key: v.version, style: S.item },
    h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center' } },
      h('div', { style: S.row },
        h('strong', null, v.version),
        v.current ? h(Tag, null, t('engineCurrentTag')) : null,
        v.recommended ? h(Tag, null, t('engineRecommendedTag')) : null,
        v.installed ? null : h(Tag, null, t('engineNotInstalledRow')),
        // "installed" ≠ "usable": a legacy engine directory can remain after its
        // interpreter vanished. Only a probe says it can actually run.
        v.installed && v.usable === true ? h(Tag, null, t('engineUsableTag')) : null,
        v.installed && v.usable === false ? h(Tag, { style: { borderColor: V.danger, color: V.danger } }, v.probeError || t('engineBrokenTag')) : null,
        v.installed && v.usable === null ? h(Tag, null, t('engineUnprobedTag')) : null),
      h('div', { style: { display: 'flex', gap: 6, flexShrink: 0 } },
        v.current || !v.installed || v.legacy ? null : h(Button, {
          onClick: () => switchEngine(v.version),
          disabled: busy,
          primary: true,
        }, actionLabel('switch:' + v.version, t('engineSwitchTo'))),
        !v.installed || v.current ? null : h(Button, {
          onClick: () => removeVersion(v.version),
          disabled: busy,
          style: S.ghost,
        }, actionLabel('version:' + v.version, t('engineRemoveVersion'))))),
    h('div', { style: S.muted }, [
      v.installedAt ? `${t('engineInstalledAt')}: ${String(v.installedAt).slice(0, 19).replace('T', ' ')}` : null,
      v.mirror ? `${t('engineSourceLabel')}: ${v.mirror}` : null,
      typeof (engineSizes[v.version] ?? v.sizeBytes) === 'number'
        ? `${Math.round((engineSizes[v.version] ?? v.sizeBytes) / 1024 / 1024)} MB`
        : null,
      v.probeAt ? `${t('engineProbedAt')}: ${String(v.probeAt).slice(0, 19).replace('T', ' ')}` : null,
    ].filter(Boolean).join(' · ') || '—'))

  const ENGINE_STEP_ORDER = ['resolving-python', 'creating-venv', 'installing-deps', 'verifying', 'backing-up', 'ready']
  const ENGINE_STEP_LABELS = {
    'resolving-python': 'stepResolvingPython',
    'creating-venv': 'stepCreatingVenv',
    'installing-deps': 'stepInstallingDeps',
    verifying: 'stepVerifying',
    'backing-up': 'stepBackingUp',
    ready: 'stepReady',
    failed: 'stepFailed',
  }
  const engineStepBase = String(engine.state?.step || '').split(':')[0]
  const engineStepIndex = ENGINE_STEP_ORDER.indexOf(engineStepBase)
  const engineProgress = engine.status === 'ready'
    ? 100
    : engine.status === 'installing'
      ? (engineStepIndex >= 0 ? Math.round(((engineStepIndex + 1) / ENGINE_STEP_ORDER.length) * 100) : 5)
      : 0
  const engineStepLabel = ENGINE_STEP_LABELS[engineStepBase] ? t(ENGINE_STEP_LABELS[engineStepBase]) : engineStepBase
  const engineElapsed = engine.state?.startedAt
    ? Math.max(0, Math.round((Date.now() - Date.parse(engine.state.startedAt)) / 1000))
    : null
  let installProgress = null
  if (engine.status === 'installing' || engine.status === 'error') {
    const logLines = (engine.logTail || []).slice(-6).join('\n')
    const statusText = engine.status === 'error'
      ? t('engineError')
      : `${engineProgress}%${engineElapsed == null ? '' : ` · ${t('installElapsed')} ${engineElapsed}s`}`
    installProgress = h('div', { style: { ...S.item, margin: '10px 0', padding: 12 } },
      h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center' } },
        h('strong', { style: { fontSize: 12.5 } }, `${t('installStep')}: ${engineStepLabel || '…'}`),
        h('span', { style: S.muted }, statusText)),
      h('div', { style: { ...S.bar, marginTop: 8 } },
        h('div', { style: { ...S.barFill, width: `${Math.max(4, engineProgress)}%` } })),
      logLines
        ? h('div', { style: { marginTop: 10 } },
          h('div', { style: { ...S.muted, marginBottom: 4 } }, t('installLog')),
          h('pre', {
            style: {
              margin: 0, padding: 8, borderRadius: V.radiusSm, background: V.surfaceRaised,
              color: V.textDim, fontSize: 11, lineHeight: 1.45, maxHeight: 120,
              overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-all',
            },
          }, logLines))
        : null)
  }

  const legacyRuntimeBlock = legacyRuntime?.available
    ? h('div', { className: 'dshm-settings-note', role: 'status', style: { marginTop: 10 } },
      h('strong', null, t('legacyRuntimeAvailable')),
      h('div', { style: { marginTop: 4 } }, t('legacyRuntimeHint')),
      h('div', { style: { ...S.muted, marginTop: 5 } },
        `${legacyRuntime.candidates?.length || 0} · ${settingsVectorAmount(legacyRuntime.totalBytes || 0)}`),
      h('div', { className: 'dshm-cta-row', style: { marginTop: 8 } },
        h(Button, { onClick: openLegacyRuntimeModal, disabled: busy, style: S.ghost }, t('legacyRuntimeOpen'))))
    : null

  return h(React.Fragment, null,
    h(Section, {
      title: t('engine'),
      desc: t('descOverview'),
      right: h('div', { style: { display: 'flex', gap: 8 } },
        h(Button, {
          onClick: setupEngine, disabled: busy || engine.status === 'installing', primary: true,
        }, engine.installed ? t('engineRepair') : t('engineInstall')),
        h(Button, { onClick: refresh, style: S.ghost }, t('refresh'))),
    },
    h('div', { style: S.row },
      h(Tag, null, engineStatusText),
      h('span', { style: S.muted }, engine.installed ? t('engineIsInstalled') : t('engineNotInstalled')),
      h('span', { style: S.muted }, `${t('current')}: ${engine.currentVersion || '—'}`),
      h('span', { style: S.muted }, `${t('recommended')}: ${engine.recommendedVersion || '?'}`)),
    installProgress,
    engine.state?.error ? h('div', { style: { color: V.danger, fontSize: 12 } }, engine.state.error) : null,
    h('div', { style: { ...S.muted, marginTop: 8, lineHeight: 1.5 } }, engine.updateWarning || t('warning')),
    legacyRuntimeBlock),

    settingsGroup(t('settingsGroupEngine'), t('settingsGroupEngineDesc'),
      h('p', { className: 'dshm-settings-note' }, t('builtinEngineHint'))),

    h(Section, { title: t('engineVersionHistory'), desc: t('engineVersionHint') },
      engineVersions.length === 0
        ? h(Empty, null, t('engineNoVersions'))
        : h('div', { style: S.list }, engineVersions.map(renderEngineVersion))),

    h(Section, {
      title: t('engineLatestVersions'),
      desc: t('engineLatestHint'),
      right: h(Button, {
        onClick: () => loadVersions(true), disabled: versionBusy, style: S.ghost,
      }, versionBusy ? t('engineQuerying') : t('engineQueryVersions')),
    },
    !versionInfo
      ? h('div', { style: S.muted }, t('engineQuerying'))
      : versionInfo.ok === false
        ? h('div', { style: { ...S.muted, color: V.danger } },
          `${t('engineQueryFailed')}${versionInfo.errors?.length ? ` · ${versionInfo.errors[0]}` : ''}`)
        : latestVersions.length === 0
          ? h('div', { style: S.muted }, t('engineQueryFailed'))
          : h('div', { style: S.list }, latestVersions.map((version) => h('div', {
            key: version, style: S.item,
          },
          h('div', { style: S.row },
            h('strong', null, version),
            version === versionInfo.latest ? h(Tag, null, t('engineLatestTag')) : null,
            version === engine.currentVersion ? h(Tag, null, t('engineCurrentTag')) : null),
          h('div', { style: S.muted }, `${versionInfo.source || 'PyPI'} · ${String(versionInfo.fetchedAt || '').slice(0, 19).replace('T', ' ')}`))))),

    h(Section, {
      title: t('backups'),
      desc: t('descBackups'),
      right: h('div', { style: { display: 'flex', gap: 8 } },
        h(Button, { onClick: () => { void loadBackups() }, disabled: busy, style: S.ghost }, t('refresh')),
        h(Button, { onClick: pruneVersions, disabled: busy, style: S.ghost }, t('enginePrune'))),
    },
    !backupsLoaded
      ? h('div', { style: S.muted }, t('loading'))
      : backups.length === 0
        ? h(Empty, null, t('noBackups'))
        : h('div', { style: S.list }, backups.slice(0, 20).map((b) => h('div', { key: b.name, style: S.item },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center' } },
            h('div', null,
              h('strong', null, String(b.createdAt).slice(0, 19).replace('T', ' ')),
              h('div', { style: S.muted },
                [b.engine?.version ? `engine ${b.engine.version}` : null,
                  typeof b.files === 'number' ? `${b.files} files` : null,
                  typeof b.bytes === 'number' ? `${Math.round(b.bytes / 1024)} KB` : null,
                  b.hasManifest ? null : t('backupNoManifest')].filter(Boolean).join(' · '))),
            h('div', { style: { display: 'flex', gap: 6, flexShrink: 0 } },
              h(Button, { onClick: () => restoreBackup(b.name), disabled: busy, style: S.ghost }, actionLabel('restore:' + b.name, t('backupRestore'))),
              h(Button, {
                onClick: () => deleteBackupNow(b.name),
                disabled: busy,
                style: { ...S.ghost, color: V.danger },
              }, actionLabel('backup:' + b.name, t('backupDelete'))))))))),

  )
}

export { SettingsEngineSection }
