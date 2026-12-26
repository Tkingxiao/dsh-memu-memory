import { h } from '../constants.js'
import { S, V } from '../theme.js'
import { Button, CheckRow, Empty, Section, Tag, Toggle, domainText } from '../ui-primitives.js'

function settingsFolderSessionRow(session, { t, folders, busy, setSessionSwitch }) {
  const folder = folders.find((item) => item.scopeKey === session.effective?.folder?.scopeKey) || null
  const blockedPrivate = folder && folder.useLibrary === false
  const blockedGlobal = folder && folder.useGlobal === false
  return h('div', { key: session.sessionId, className: 'dshm-folder-session', style: { ...S.item, display: 'flex', justifyContent: 'space-between', gap: 10, alignItems: 'center' } },
    h('div', { className: 'dshm-folder-main', style: { minWidth: 0 } },
      h('div', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, session.title || t('untitledSession')),
      h('div', { style: S.row },
        h(Tag, null, domainText(t, session.domain)),
        session.lastTurnAt ? h('span', { style: S.muted }, new Date(session.lastTurnAt).toLocaleDateString()) : null)),
    h('div', { className: 'dshm-folder-switches', style: { display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 } },
      h(CheckRow, {
        label: t('folderPrivate'),
        checked: session.effective?.useLibrary ?? session.useLibrary,
        disabled: busy || blockedPrivate,
        title: blockedPrivate ? t('folderSwitchOff') : t('folderPrivateHint'),
        onChange: (value) => setSessionSwitch(session, 'useLibrary', value),
      }),
      h(CheckRow, {
        label: t('folderGlobal'),
        checked: session.effective?.useGlobal ?? session.useGlobal,
        disabled: busy || blockedGlobal,
        title: blockedGlobal ? t('folderSwitchOff') : t('folderGlobalHint'),
        onChange: (value) => setSessionSwitch(session, 'useGlobal', value),
      })))
}

function settingsFolderRow(folder, {
  t, folderBusy, expandedFolders, folderSessions, folders,
  setFolderPolicy, toggleFolder, busy, setSessionSwitch,
}) {
  const disabled = folderBusy === folder.scopeKey
  const switchRow = (key, labelKey, hintKey) => h('div', {
    className: 'dshm-folder-switch',
    style: { display: 'flex', alignItems: 'center', gap: 7 },
    title: t(hintKey),
  },
    h(Toggle, {
      checked: folder[key] !== false,
      disabled,
      label: `${folder.title} · ${t(labelKey)}`,
      onChange: (value) => setFolderPolicy(folder, key, value),
    }),
    h('span', { style: { ...S.muted, whiteSpace: 'nowrap' } }, t(labelKey)))
  const expanded = expandedFolders.has(folder.scopeKey)
  const rows = folderSessions[folder.scopeKey]
  return h('div', { key: folder.scopeKey },
    h('div', {
      title: folder.path || folder.title,
      className: 'dshm-folder-row',
      style: { ...S.item, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 },
    },
    h('div', { className: 'dshm-folder-main', style: { display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 } },
      h('button', {
        type: 'button',
        'aria-expanded': expanded,
        title: t('folderExpand'),
        style: { ...S.ghost, border: 0, background: 'transparent', cursor: 'pointer', padding: '0 2px', color: 'inherit', fontSize: 12 },
        onClick: () => toggleFolder(folder),
      }, expanded ? '▾' : '▸'),
      h('strong', {
        style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      }, folder.title),
      folder.registered ? null : h(Tag, null, t('folderMissing'))),
    h('div', { className: 'dshm-folder-switches', style: { display: 'flex', alignItems: 'center', gap: 16, flexShrink: 0 } },
      switchRow('useLibrary', 'folderPrivate', 'folderPrivateHint'),
      switchRow('useGlobal', 'folderGlobal', 'folderGlobalHint'))),
    expanded
      ? h('div', { style: { ...S.list, margin: '6px 0 10px 12px', paddingLeft: 10, borderLeft: `2px solid ${V.border}` } },
        !rows ? h('div', { style: S.muted }, t('loading'))
          : rows.length === 0
            ? h('div', { style: S.muted }, t('folderNoSessions'))
            : rows.map((session) => settingsFolderSessionRow(session, { t, folders, busy, setSessionSwitch })))
      : null)
}

function SettingsFoldersSection({
  t, folders, foldersLoaded, folderBusy, expandedFolders, folderSessions,
  loadFolders, setFolderPolicy, toggleFolder, setSessionSwitch, busy,
}) {
  const folderContext = { t, folderBusy, expandedFolders, folderSessions, folders, setFolderPolicy, toggleFolder, busy, setSessionSwitch }
  return h(Section, {
    title: t('pageFolders'),
    desc: t('descFolders'),
    right: h(Button, {
      onClick: () => { void loadFolders() },
      disabled: busy,
      style: S.ghost,
    }, t('refresh')),
  },
    !foldersLoaded
      ? h(Empty, null, t('loading'))
      : folders.length === 0
        ? h(Empty, null, t('folderEmpty'))
        : h('div', { style: S.list }, folders.map((folder) => settingsFolderRow(folder, folderContext))))
}

export { SettingsFoldersSection }
