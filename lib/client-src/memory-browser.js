import { React } from './react.js'
import { h } from './constants.js'
import { S } from './theme.js'
import { Bar, Button, CommaListInput, DISCLOSURE_LABELS, LAYER_LABELS, MemoryAttachments, OWNER_LABELS, SOURCE_LABELS, STATUS_LABELS, Tag, VISIBILITY_LABELS, emotionMetaText, emotionTagText, enumText } from './ui-primitives.js'

function useMemoryPages({ call, method, payload, rowsKey, enabled = true, refreshKey = '', firstLimit = 60, nextLimit = 300, onFailure = null }) {
  const key = JSON.stringify([method, payload, enabled, refreshKey, firstLimit])
  const [view, setView] = React.useState({ key: '', data: { [rowsKey]: [], total: 0 }, loading: false, error: '' })
  const runtime = React.useRef(null)
  const options = React.useRef(null)
  const callRef = React.useRef(call)
  callRef.current = call
  if (runtime.current?.key !== key) runtime.current = null
  options.current = { payload, onFailure }
  const read = React.useCallback(async (reset = false) => {
    if (!enabled) return
    let page = runtime.current
    if (reset) {
      page = { key, offset: 0, revision: null, rows: [], total: null, busy: false, restarts: 0, stopped: false }
      runtime.current = page
    }
    if (!page || page.key !== key || page.busy || page.stopped || page.total !== null && page.offset >= page.total) return
    page.busy = true
    const current = () => runtime.current === page && page.key === key
    setView(previous => ({ ...previous, key, loading: true, error: '', ...(reset ? { data: { [rowsKey]: [], total: 0 } } : {}) }))
    try {
      for (;;) {
        try {
          const value = await callRef.current(method, { ...options.current.payload, limit: page.offset ? nextLimit : firstLimit,
            offset: page.offset, ...(page.revision ? { snapshotRevision: page.revision } : {}) })
          if (!current()) return
          const batch = Array.isArray(value?.[rowsKey]) ? value[rowsKey] : []
          const total = Number.isFinite(value?.total) ? value.total : page.offset + batch.length
          const ids = new Set(page.rows.map(row => JSON.stringify([row.libraryId || null, row.id])))
          const overlap = batch.some(row => {
            const id = JSON.stringify([row.libraryId || null, row.id])
            if (ids.has(id)) return true
            ids.add(id)
            return false
          })
          if (overlap || page.offset && (!page.revision || value?.snapshotRevision !== page.revision || total !== page.total)
            || value?.offset !== undefined && value.offset !== page.offset
            || batch.length > (page.offset ? nextLimit : firstLimit) || page.offset + batch.length > total
            || !batch.length && page.offset < total || total > page.offset + batch.length && !value?.snapshotRevision) {
            throw new Error('MEMORY_CHANGED: inconsistent memory page')
          }
          page.rows = page.rows.concat(batch)
          page.offset += batch.length
          page.total = total
          page.revision = value?.snapshotRevision || null
          setView({ key, data: { ...value, [rowsKey]: page.rows, total }, loading: false, error: '' })
          return
        } catch (failure) {
          if (!current()) return
          if (failure?.code === 'MEMORY_CHANGED' || /MEMORY_CHANGED/.test(String(failure?.message || failure))) {
            // A duplicate is evidence of a broken snapshot, never a reason to drop a row.
            page.rows = []; page.offset = 0; page.total = null; page.revision = null
            setView({ key, data: { [rowsKey]: [], total: 0 }, loading: true, error: '' })
            if (++page.restarts <= 2) continue
            page.stopped = true
            throw new Error('MEMORY_CHANGED')
          }
          throw failure
        }
      }
    } catch (failure) {
      if (!current()) return
      page.stopped = true
      if (options.current.onFailure?.(failure)) return
      setView(previous => ({ ...previous, loading: false, error: String(failure?.message || failure) }))
    } finally { if (current()) page.busy = false }
  }, [key, enabled, method, rowsKey, firstLimit, nextLimit])
  React.useEffect(() => {
    void read(true)
    return () => { runtime.current = null }
  }, [read])
  const data = view.key === key ? view.data : { [rowsKey]: [], total: 0 }
  return { data, pageKey: key, generation: runtime.current?.restarts || 0,
    loading: enabled && (view.key !== key || view.loading), error: view.key === key ? view.error : '',
    hasMore: !view.error && (data[rowsKey]?.length || 0) < data.total,
    more: read, reload: () => read(true) }
}

function MemoryPageMore({ pager, loaded, t }) {
  const sentinel = React.useRef(null)
  React.useEffect(() => {
    if (!pager.hasMore || pager.loading || !sentinel.current || typeof IntersectionObserver !== 'function') return undefined
    let triggered = false
    // A replaced snapshot can leave the browser anchored at its new end.
    // Require a fresh exit/entry after a restart; the More button stays usable.
    let enteredFromOutside = !pager.generation
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => !entry.isIntersecting)) enteredFromOutside = true
      if (!triggered && enteredFromOutside && entries.some(entry => entry.isIntersecting)) {
        triggered = true
        observer.disconnect()
        void pager.more()
      }
    }, { rootMargin: '0px' })
    observer.observe(sentinel.current)
    return () => { triggered = true; observer.disconnect() }
  }, [pager.more, pager.hasMore, pager.loading, pager.generation, loaded])
  if (pager.error) return h('div', { className: 'dshm-settings-note', role: 'alert' },
    pager.error.includes('MEMORY_CHANGED') ? t('memoryPageChanged') : pager.error,
    h(Button, { onClick: pager.reload, title: t('reload') }, t('reload')))
  if (!pager.hasMore && !pager.loading) return null
  // Never let browser scroll anchoring follow a reused end marker into a new page/snapshot.
  return h('div', { key: JSON.stringify([pager.pageKey, pager.generation, loaded]), ref: sentinel, className: 'dshm-settings-note', role: 'status' },
    h(Button, { onClick: () => { void pager.more() }, disabled: pager.loading, title: t('browseLoadMore') },
      (pager.loading ? t('loading') : t('browseLoadMore')) + ` (${loaded}/${pager.data.total})`))
}

const memoryPool = item => item.status === 'pending_review' ? 'review' : item.status === 'archived' ? 'archived'
  : ['suppressed', 'expired', 'superseded'].includes(item.status) || item.expiresAt && Date.parse(item.expiresAt) <= Date.now() ? 'inactive' : 'active'
const memoryPoolStatus = pool => pool === 'archived' ? 'archived' : pool === 'review' ? 'pending_review' : undefined

// 每张可编辑记忆卡在内部维护 draft，并使用 memo，
// 避免单张卡输入时重渲染整个列表。
const BrowserMemoryCard = React.memo(function BrowserMemoryCard({ file: f, t, busy, browseBusy, onSave, onArchive, onResolve, onLoadFull }) {
  const [draft, setDraft] = React.useState({})
  // 列表只带截断后的正文。第一次聚焦正文输入框时补拉全文，否则用户改一个字
  // 保存就会把尾部写丢。拉取期间输入框只读，避免在截断版上先打字。
  const [fullContent, setFullContent] = React.useState(null)
  const [loadingFull, setLoadingFull] = React.useState(false)
  const [fullLoadFailed, setFullLoadFailed] = React.useState(false)
  // 保存后版本刷新或外部窗口更新时清掉旧 draft/fullContent，避免下次保存写回旧文本。
  React.useEffect(() => {
    setDraft({})
    setFullContent(null)
    setFullLoadFailed(false)
  }, [f.id, f.updatedAt])
  const fullReady = !f.truncated || fullContent !== null
  const set = (key, value) => setDraft((prev) => ({ ...prev, [key]: value }))
  const ensureFull = async () => {
    if (!f.truncated || fullContent !== null || loadingFull) return
    setLoadingFull(true)
    setFullLoadFailed(false)
    try {
      const text = await onLoadFull(f)
      if (typeof text === 'string') { setFullContent(text); setFullLoadFailed(false) }
      else setFullLoadFailed(true)
    } catch (error) {
      setFullLoadFailed(true)
      try { console.warn('dsh-memu-memory: full body load failed', f.id, error?.message || error) } catch {}
    } finally { setLoadingFull(false) }
  }
  // 有构成就讲构成；没有就回到旧的单值标签，老条目照旧可读。
  const moodText = emotionTagText(f.emotion)
    || (typeof f.moodValence === 'number' && f.moodValence !== 0 ? f.moodValence.toFixed(2) : '')
  return h('div', { style: S.item },
    h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center' } },
      h('div', { style: S.row },
        h(Tag, null, enumText(t, LAYER_LABELS, f.layer || 'long_term')),
        f.marginalized ? h(Tag, null, t('marginalizedTag')) : null,
        f.openLoop ? h(Tag, null, t('openLoopTag')) : null,
        // What the memory is allowed to do with itself. Hiding these in the data
        // meant the only way to notice a misfiled "never say out loud" was to
        // open the JSON.
        f.disclosure && f.disclosure !== 'can_tell'
          ? h(Tag, { tone: f.disclosure === 'never_say' ? 'warn' : 'info' }, enumText(t, DISCLOSURE_LABELS, f.disclosure))
          : null,
        f.visibility === 'secret' ? h(Tag, { tone: 'warn' }, enumText(t, VISIBILITY_LABELS, 'secret')) : null,
        // Provenance, always shown here: the browser is where you audit a memory,
        // so "where did this come from" is not an optional detail. A quote and an
        // inference read identically once injected — this tag is the difference.
        h(Tag, { tone: f.source === 'imagined' ? 'warn' : (f.source === 'user_said' ? 'info' : undefined) },
          enumText(t, SOURCE_LABELS, f.source || 'inferred')),
        f.owner === 'about_user' ? h(Tag, { tone: 'info' }, enumText(t, OWNER_LABELS, 'about_user')) : null,
        // Keep the year: a deadline sliced from offset 5 reads "10-29 14:30", which
    // is indistinguishable from a stale entry once the year turns over.
    f.expiresAt ? h(Tag, null, `${t('shortTermExpires')} ${String(f.expiresAt).slice(0, 16).replace('T', ' ')}`) : null,
        f.peak ? h(Tag, null, t('peakTag')) : null,
        // A dated memory is an appointment, not an anniversary; the tag has to
        // say which, because only one of them means "this happens every year".
        f.salientDate
          ? h(Tag, null, `${/^\d{4}-\d{2}-\d{2}$/.test(f.salientDate) ? t('dueDateTag') : t('anniversaryTag')} ${f.salientDate}`)
          : null,
        // 四轴构成放在 Tag 里；激活/掌控/来源直接可见，不再只藏在悬停提示里。
        moodText ? h(Tag, null, `${t('moodTag')} ${moodText}`) : null,
        emotionMetaText(f, t) ? h('span', { style: S.muted }, emotionMetaText(f, t)) : null,
        typeof f.accuracy === 'number' && typeof f.confidence === 'number' && f.accuracy <= 0.6 && f.accuracy < f.confidence - 0.1
  ? h(Tag, { tone: 'warn' }, `${t('accuracyTag')} ${f.accuracy}`) : null,
        h(Tag, null, enumText(t, STATUS_LABELS, f.status || 'active'))),
      h('div', { style: { display: 'flex', gap: 6, flexShrink: 0 } },
        // 待复核条目在这里就能拍板，不必绕去全局页的复核队列；
        // resolution 沿用复核草稿（缺省 replace），与全局队列同一 RPC。
        f.status === 'pending_review'
          ? h(Button, { onClick: () => onResolve(f.id, 'accept'), disabled: busy || browseBusy, primary: true }, t('accept'))
          : null,
        f.status === 'pending_review'
          ? h(Button, { onClick: () => onResolve(f.id, 'reject'), disabled: busy || browseBusy, style: S.ghost }, t('reject'))
          : null,
        fullLoadFailed && !fullReady ? h(Button, { onClick: () => { void ensureFull() }, disabled: loadingFull || busy, style: S.ghost }, t('reload')) : null,
        h(Button, { onClick: () => onSave(f.id, { ...draft, ...(fullReady ? {} : { content: undefined }) }), disabled: busy || browseBusy || !fullReady }, t('save')),
        h(Button, { onClick: () => onArchive(f.id), disabled: busy || browseBusy, style: S.ghost }, t('archive')))),
    h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, margin: '8px 0 4px' } },
      h('span', { style: { ...S.muted, minWidth: 72 } }, t('decay')),
      h(Bar, { value: f.decay, title: `${Math.round((Number(f.decay) || 0) * 100)}%` }),
      h('span', { style: S.muted }, f.lastAccessAt
        ? `${t('accessed')}: ${String(f.lastAccessAt).slice(0, 10)}`
        : t('neverAccessed'))),
    h(MemoryAttachments, { items: f.attachments, t }),
    h('input', {
      style: { ...S.input, width: '100%', marginTop: 8 },
      value: draft.title ?? f.title ?? '', placeholder: t('name'),
      onChange: (e) => set('title', e.target.value),
    }),
    h('textarea', {
      style: { ...S.textarea, marginTop: 6, minHeight: 90 },
      value: draft.content ?? fullContent ?? f.content ?? '',
      readOnly: loadingFull || !fullReady,
      title: loadingFull ? t('browseLoadingFull') : undefined,
      onFocus: () => { void ensureFull() },
      onChange: (e) => set('content', e.target.value),
    }),
    h(CommaListInput, {
      style: { ...S.input, width: '100%', marginTop: 6 },
      values: draft.tags ?? f.tags ?? [],
      placeholder: 'tag1, tag2',
      maxItems: 20,
      onChange: (next) => set('tags', next),
    }),
    h('div', { className: 'dshm-inline-form dshm-inline-grid', style: { display: 'flex', gap: 6, marginTop: 6, flexWrap: 'wrap' } },
      h('select', {
        style: { ...S.input, flex: '1 1 120px', minWidth: 0 },
        title: t('disclosureLabel'),
        value: draft.disclosure ?? f.disclosure ?? 'can_tell',
        onChange: (e) => set('disclosure', e.target.value),
      }, ['can_tell', 'only_if_asked', 'never_say'].map((v) => h('option', { key: v, value: v }, enumText(t, DISCLOSURE_LABELS, v)))),
      h('select', {
        style: { ...S.input, flex: '1 1 110px', minWidth: 0 },
        title: t('ownerLabel'),
        value: draft.owner ?? f.owner ?? 'me',
        onChange: (e) => set('owner', e.target.value),
      }, ['me', 'us', 'about_user', 'about_project'].map((v) => h('option', { key: v, value: v }, enumText(t, OWNER_LABELS, v)))),
      h('select', {
        style: { ...S.input, flex: '1 1 110px', minWidth: 0 },
        title: t('visibilityLabel'),
        value: draft.visibility ?? f.visibility ?? 'shared',
        onChange: (e) => set('visibility', e.target.value),
      }, ['shared', 'secret'].map((v) => h('option', { key: v, value: v }, enumText(t, VISIBILITY_LABELS, v)))),
      h('select', {
        style: { ...S.input, flex: '1 1 110px', minWidth: 0 },
        title: t('sourceLabel'),
        value: draft.source ?? f.source ?? 'inferred',
        onChange: (e) => set('source', e.target.value),
      }, ['user_said', 'inferred', 'imagined', 'told'].map((v) => h('option', { key: v, value: v }, enumText(t, SOURCE_LABELS, v))))))
})


export {
  useMemoryPages,
  MemoryPageMore,
  memoryPool,
  memoryPoolStatus,
  BrowserMemoryCard,
}
