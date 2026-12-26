import { React } from './react.js'
import { h } from './constants.js'
import { useRpc } from './rpc.js'
import { S, V } from './theme.js'
import { Button, Modal } from './ui-primitives.js'

const LEGACY_RUNTIME_KEEP_STORAGE = 'dsh-memu-memory:legacy-runtime-kept:'

function formatRuntimeBytes(bytes) {
  const value = Number(bytes) || 0
  if (value >= 1048576) return `${(value / 1048576).toFixed(value >= 10485760 ? 0 : 1)} MB`
  if (value >= 1024) return `${Math.max(1, Math.round(value / 1024))} KB`
  return `${value} B`
}

function legacyRuntimeItemLabel(item, t) {
  if (item?.kind === 'legacy-engine') {
    return t('legacyRuntimeKindEngine').replace('{version}', String(item.version || ''))
  }
  if (item?.kind === 'legacy-uv') return t('legacyRuntimeKindUv')
  if (item?.kind === 'legacy-python') return t('legacyRuntimeKindPython')
  return String(item?.label || item?.kind || '')
}

function legacyRuntimeSignature(status) {
  return (Array.isArray(status?.candidates) ? status.candidates : [])
    .map(item => String(item?.id || '')).filter(Boolean).sort().join(',')
}

function legacyRuntimeWasKept(status) {
  try {
    const signature = legacyRuntimeSignature(status)
    return Boolean(signature) && globalThis.localStorage?.getItem(LEGACY_RUNTIME_KEEP_STORAGE + signature) === '1'
  } catch {
    return false
  }
}

function rememberLegacyRuntimeKept(status) {
  try {
    const signature = legacyRuntimeSignature(status)
    if (signature) globalThis.localStorage?.setItem(LEGACY_RUNTIME_KEEP_STORAGE + signature, '1')
  } catch {}
}

function LegacyRuntimeModal({ status, token, busy, error, onKeep, onReview, onDelete, onClose, t }) {
  if (!status?.available) return null
  return h(Modal, {
    title: t('legacyRuntimeModalTitle'),
    className: 'dshm-legacy-runtime-modal',
    onClose: () => { if (!busy) onClose() },
    footer: [
      h(Button, { key: 'keep', onClick: onKeep, disabled: busy }, t('legacyRuntimeKeep')),
      token
        ? h(Button, { key: 'confirm', onClick: onDelete, disabled: busy, style: { ...S.ghost, color: V.danger, borderColor: V.danger } }, t('legacyRuntimeDelete'))
        : h(Button, { key: 'preview', onClick: onReview, disabled: busy, style: { ...S.ghost, color: V.accent, borderColor: V.accent } }, t('legacyRuntimeReview')),
    ],
  },
  h('div', { style: { lineHeight: 1.6 } }, t('legacyRuntimeHint')),
  h('div', { style: { ...S.muted, marginTop: 6 } },
    `${status.candidates?.length || 0} · ${formatRuntimeBytes(status.totalBytes || 0)}`),
  token
    ? h('div', { style: { marginTop: 10 } },
      h('div', { style: { color: V.warn, fontSize: 13 } },
        t('legacyRuntimeConfirmHint').replace('{count}', String(status.candidates?.length || 0))),
      h('ul', { style: { margin: '6px 0 0', paddingLeft: 18, ...S.muted } },
        (status.candidates || []).map(item => h('li', { key: item.id }, `${legacyRuntimeItemLabel(item, t)} · ${formatRuntimeBytes(item.bytes)}`))))
    : null,
  error ? h('div', { style: { color: V.danger, fontSize: 12, marginTop: 8 } }, error) : null)
}

// Mounted on the DSH main shell (not inside WebUI), so an upgraded install
// tells the user about leftover uv / Python runtimes without requiring a
// trip to the settings page. Keep is remembered per candidate set in this
// browser profile; a newly appearing legacy directory prompts again.
function LegacyRuntimeGate({ ctx, t, onOpenChange }) {
  const call = useRpc(ctx)
  const [status, setStatus] = React.useState(null)
  const [token, setToken] = React.useState('')
  const [open, setOpen] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')

  React.useEffect(() => {
    onOpenChange?.(open)
  }, [open, onOpenChange])

  React.useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const next = await call('getLegacyRuntimeCleanup', {})
        if (cancelled) return
        setStatus(next)
        if (next?.available && !legacyRuntimeWasKept(next)) setOpen(true)
      } catch (e) {
        if (!cancelled) setError(String(e?.message || e))
      }
    })()
    return () => { cancelled = true }
  }, [call])

  const keep = () => {
    rememberLegacyRuntimeKept(status)
    setToken('')
    setOpen(false)
  }
  const close = () => {
    setToken('')
    setError('')
    setOpen(false)
  }
  const review = async () => {
    setBusy(true)
    setError('')
    try {
      const result = await call('removeLegacyRuntime', {})
      const candidates = Array.isArray(result?.candidates) ? result.candidates : status?.candidates || []
      if (!result?.token || candidates.length === 0) {
        setStatus({ ...(status || {}), available: false, candidates: [] })
        setOpen(false)
        return
      }
      setStatus({ ...(status || {}), ...result, available: true, candidates })
      setToken(result.token)
    } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
  }
  const remove = async () => {
    if (!token) return
    setBusy(true)
    setError('')
    try {
      const result = await call('removeLegacyRuntime', { confirmed: true, token })
      if (result?.ok === false) {
        throw new Error((result.failed || []).map(item => item.error).filter(Boolean).join('; ') || t('legacyRuntimeDelete'))
      }
      const remaining = Array.isArray(result?.remaining) ? result.remaining : []
      setStatus({
        ...(status || {}),
        available: remaining.length > 0,
        candidates: remaining,
        totalBytes: Number(result?.totalBytes) || 0,
      })
      setToken('')
      setOpen(false)
    } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
  }

  if (!open) return null
  return h(LegacyRuntimeModal, {
    status, token, busy, error, t,
    onKeep: keep,
    onClose: close,
    onReview: review,
    onDelete: remove,
  })
}

export {
  LEGACY_RUNTIME_KEEP_STORAGE,
  formatRuntimeBytes,
  legacyRuntimeItemLabel,
  legacyRuntimeSignature,
  legacyRuntimeWasKept,
  rememberLegacyRuntimeKept,
  LegacyRuntimeModal,
  LegacyRuntimeGate,
}
