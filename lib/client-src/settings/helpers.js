import { h } from '../constants.js'
import { S } from '../theme.js'
import { Section } from '../ui-primitives.js'

function settingsGroup(title, desc, ...rows) {
  return h(Section, { title, desc }, h('div', { className: 'dshm-settings-grid' }, rows))
}

function settingsVectorAmount(bytes) {
  const value = Number(bytes) || 0
  if (value >= 1048576) return `${(value / 1048576).toFixed(value >= 10485760 ? 0 : 1)} MB`
  if (value >= 1024) return `${Math.max(1, Math.round(value / 1024))} KB`
  return `${value} B`
}
function settingsVectorSpeed(bytesPerSecond) {
  const value = Number(bytesPerSecond) || 0
  if (value <= 0) return ''
  return `${(value / 1048576).toFixed(value >= 1048576 ? 1 : 2)} MB/s`
}
function settingsProgressSpeed(key, bytes, provided, speedMap) {
  const fromBackend = Number(provided) || 0
  if (!key) return fromBackend
  const now = Date.now()
  const previous = speedMap.get(key)
  let sampled = 0
  if (previous && now > previous.at && bytes >= previous.bytes) {
    const elapsed = (now - previous.at) / 1000
    if (elapsed >= 0.5) sampled = (bytes - previous.bytes) / elapsed
  }
  speedMap.set(key, { bytes, at: now })
  return fromBackend > 0 ? fromBackend : sampled
}

function settingsVectorProgress(progress, migration = false, key = '', t, speedMap) {
  if (!progress) return null
  const total = Number(migration ? progress.total : progress.totalBytes) || 0
  const done = Number(migration ? progress.completed : progress.bytes) || 0
  const label = t(migration ? 'managedVectorRebuilding' : 'managedVectorProgress')
  const current = migration ? progress.current?.itemId : progress.current
  const percent = !migration && total > 0 ? Math.min(100, Math.floor(done / total * 100)) : null
  const speed = migration ? 0 : settingsProgressSpeed(key, done, progress.speedBps, speedMap)
  const amount = migration
    ? `${done} / ${total}`
    : `${percent == null ? '' : percent + '% · '}${settingsVectorAmount(done)} / ${total > 0 ? settingsVectorAmount(total) : '?'}${speed > 0 ? ' · ' + settingsVectorSpeed(speed) : ''}`
  return h('div', { className: 'dshm-vector-progress' },
    h('div', { role: 'status', 'aria-live': 'polite' }, `${label}: ${amount}${migration ? ` · ${t('managedVectorGeneration')} ${progress.generation} · ${progress.stage}` : ''}`),
    h('progress', { max: total || 1, value: total > 0 ? Math.min(done, total) : undefined, 'aria-label': label }),
    current ? h('div', { style: S.muted }, `${t('managedVectorCurrent')}: ${current}`) : null)
}

export { settingsGroup, settingsVectorAmount, settingsVectorProgress }
