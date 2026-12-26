import { React } from './react.js'
import { h } from './constants.js'
import { MemoryPageMore, memoryPoolStatus, useMemoryPages } from './memory-browser.js'
import { libraryOptionLabel } from './session-scope.js'
import { notifyMemoryWrite } from './sync.js'
import { S, V } from './theme.js'
import { Button, DISCLOSURE_LABELS, Empty, GlyphImage, INERT_ATTR, LAYER_LABELS, MemoryAttachments, SOURCE_LABELS, STATUS_LABELS, Tag, Toggle, domainText, enumText, useDebouncedValue } from './ui-primitives.js'
import { filterWallItems, wallAffectText, wallDraftOf, wallInScope, wallItemKey, wallLayerMatch, wallPoolOf } from './wall/utils.js'

function WallCover({ item }) {
  const [failed, setFailed] = React.useState(false)
  const cover = (item.attachments || []).find(entry => entry.url && !entry.hidden && !entry.missing)
  if (!cover || failed) return null
  return h('span', { className: 'dshm-wall-cover' },
    h('img', { src: cover.url, alt: '', loading: 'lazy', onError: () => setFailed(true) }),
    item.attachmentCount > 1 ? h('span', { className: 'dshm-wall-cover-count dshm-media-badge' }, h(GlyphImage, { size: 12 }), item.attachmentCount) : null)
}

function MemoryWallPanel({ call, libraries, revision, stamp, onOpen, t, indexed = null, focus = null, onNotice = null, initialLibraryId = '' }) {
  // 成功提示走宿主面板的 notice 通道（spec §6.2）：失败仍走本面板的 error 通道，
  // 同一动作只走一条。onNotice 缺省时静默（面板也可能在无 notice 通道的宿主里用）。
  const notice = (message) => { if (typeof onNotice === 'function' && message) onNotice(message) }
  const [libraryId, setLibraryId] = React.useState(initialLibraryId || '')
  const [multiBlocked, setMultiBlocked] = React.useState(false)
  const [pool, setPool] = React.useState('active')
  const [layer, setLayer] = React.useState('all')
  // 域筛选交给服务端：记忆墙首批 100 条、续页 300 条，客户端筛完再看计数会骗人。
  const [wallDomain, setWallDomain] = React.useState('')
  const [query, setQuery] = React.useState('')
  const wallQuery = useDebouncedValue(query.trim())
  const [error, setError] = React.useState('')
  const [version, setVersion] = React.useState(0)
  // 组分类：私有 / 全局两块，默认私有、私有靠前。全局条目内容只读（curator 写），
  // 但生命周期（归档/恢复/删除）与私有同权，多选两块都生效。
  const [scope, setScope] = React.useState('private')
  const [multi, setMulti] = React.useState(false)
  const [selectedIds, setSelectedIds] = React.useState(() => new Set())
  const [wallBusy, setWallBusy] = React.useState(false)
  const [deleteArmedMulti, setDeleteArmedMulti] = React.useState(false)
  const firstLibraryId = libraries?.[0]?.id || ''
  const pager = useMemoryPages({ call, method: 'browseWall', rowsKey: 'items', firstLimit: 100,
    enabled: query.trim() === wallQuery,
    payload: { libraryId: libraryId || null, domain: wallDomain || undefined, query: wallQuery || undefined,
      status: memoryPoolStatus(pool) }, refreshKey: `${revision ?? ''}:${stamp ?? ''}:${version}`,
    onFailure: failure => {
      if (!libraryId && firstLibraryId && /forbidden|403/i.test(String(failure?.message || failure))) {
        setMultiBlocked(true); setLibraryId(firstLibraryId)
        return true
      }
      return false
    } })
  const data = pager.data
  // 二次确认不能无限期挂着：照 LexiconPanel / SettingsPage 的口径 2.5s 自动复原，
  // 切池/层级/查询时立即失效，避免回来一次点击就批量删除。
  React.useEffect(() => {
    if (!deleteArmedMulti) return undefined
    const timer = setTimeout(() => setDeleteArmedMulti(false), 2500)
    return () => clearTimeout(timer)
  }, [deleteArmedMulti])
  React.useEffect(() => { setDeleteArmedMulti(false) }, [pool, layer, query, selectedIds])
  // Opens in place instead of jumping to the browser: one card, one request, and
  // the wall stays where the reader left it. `null` means the drawer is closed.
  const [detail, setDetail] = React.useState(null)
  const [detailClosing, setDetailClosing] = React.useState(false)
  const detailRequest = React.useRef(0)
  const detailCloseTimer = React.useRef(null)
  const [deleteArmed, setDeleteArmed] = React.useState(false)
  React.useEffect(() => {
    if (!deleteArmed) return undefined
    const timer = setTimeout(() => setDeleteArmed(false), 2500)
    return () => clearTimeout(timer)
  }, [deleteArmed])
  const reload = () => setVersion(value => value + 1)
  const finishDetailClose = () => {
    if (detailCloseTimer.current === null) return
    clearTimeout(detailCloseTimer.current)
    detailCloseTimer.current = null
    setDetail(null)
    setDetailClosing(false)
    setDeleteArmed(false)
  }
  const closeDetail = () => {
    if (detailCloseTimer.current !== null) return
    detailRequest.current++
    setDeleteArmed(false)
    setDetailClosing(true)
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    detailCloseTimer.current = setTimeout(finishDetailClose, reduced ? 0 : 240)
  }
  React.useEffect(() => () => {
    detailRequest.current++
    clearTimeout(detailCloseTimer.current)
  }, [])
  // 全局记忆页"查看此记忆"的落点：带着 id 进来，定位到对应块并直接开抽屉。
  React.useEffect(() => {
    if (!focus?.id) return
    setMulti(false)
    setSelectedIds(new Set())
    setScope(focus.libraryId ? 'private' : 'global')
    void openDetail({ id: focus.id, libraryId: focus.libraryId || null, title: focus.title || focus.id })
  }, [focus])
  React.useEffect(() => {
    if (!detail) return undefined
    const onKey = (event) => { if (event.key === 'Escape') closeDetail() }
    const previous = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
      document.body.style.overflow = previous
    }
  }, [Boolean(detail)])

  const items = Array.isArray(data?.items) ? data.items : []
  const { scoped, rows, visible } = filterWallItems(items, scope, pool, layer)
  const selectedRows = candidates => candidates.filter(item => selectedIds.has(wallItemKey(item)))

  const patchDraft = (patch) => setDetail(prev => prev && prev.draft
    ? { ...prev, draft: { ...prev.draft, ...patch } }
    : prev)
  const openDetail = async (item) => {
    const request = ++detailRequest.current
    clearTimeout(detailCloseTimer.current)
    detailCloseTimer.current = null
    setDetailClosing(false)
    setDeleteArmed(false)
    setDetail({ request, item, file: null, draft: null, busy: true, error: '', readonly: !item.libraryId })
    try {
      if (item.libraryId) {
        const res = await call('getMemory', { libraryId: item.libraryId, id: item.id })
        if (request !== detailRequest.current) return
        const file = { id: res.id, libraryId: res.libraryId, ...res.entry, attachments: res.attachments || [] }
        setDetail({ request, item, file, draft: wallDraftOf(file), busy: false, error: '', readonly: false })
        return
      }
      const res = await call('listGlobal', {})
      if (request !== detailRequest.current) return
      const file = (res.files || []).find(entry => entry.id === item.id) || null
      setDetail({ request, item, file, draft: null, busy: false, error: file ? '' : t('memoryMissing'), readonly: true })
    } catch (failure) {
      if (request === detailRequest.current) setDetail(prev => prev ? { ...prev, busy: false, error: String(failure?.message || failure) } : prev)
    }
  }
  const refreshDetail = async (current) => {
    const res = await call('getMemory', { libraryId: current.item.libraryId, id: current.item.id })
    const file = { id: res.id, libraryId: res.libraryId, ...res.entry, attachments: res.attachments || [] }
    if (current.request === detailRequest.current) setDetail({ ...current, file, draft: wallDraftOf(file), busy: false, error: '' })
    reload()
  }
  // 全局条目没有 getMemory 路由：刷新重拉 listGlobal（管理面不过滤状态，
  // 归档后仍读得到），内容保持只读。
  const refreshGlobalDetail = async (current) => {
    const res = await call('listGlobal', {})
    const file = (res.files || []).find(entry => entry.id === current.item.id) || null
    if (current.request === detailRequest.current) setDetail({ ...current, file, draft: null, busy: false, error: file ? '' : t('memoryMissing'), readonly: true })
    reload()
  }
  const saveDetail = async () => {
    const current = detail
    if (!current?.file || current.readonly || !current.draft) return
    setDetail({ ...current, busy: true, error: '' })
    try {
      const draft = current.draft
      const patch = {
        title: draft.title,
        content: draft.content,
        tags: draft.tags.split(',').map(value => value.trim()).filter(Boolean),
        openLoop: draft.openLoop,
        disclosure: draft.disclosure,
        // Empty string is the "clear the date" sentinel the RPC understands.
        salientDate: String(draft.salientDate || '').trim(),
      }
      const confidence = draft.confidence === '' ? NaN : Number(draft.confidence)
      if (Number.isFinite(confidence)) patch.confidence = Math.max(0, Math.min(1, confidence))
      await call('updateMemory', { libraryId: current.item.libraryId, id: current.item.id, patch })
      await refreshDetail(current)
      notice(t('memorySaved'))
    } catch (failure) {
      if (current.request === detailRequest.current) setDetail(prev => prev ? { ...prev, busy: false, error: String(failure?.message || failure) } : prev)
    }
  }
  const setDetailStatus = async (status) => {
    const current = detail
    if (!current?.file) return
    setDetail({ ...current, busy: true, error: '' })
    try {
      if (current.item.libraryId) {
        await call('updateMemory', { libraryId: current.item.libraryId, id: current.item.id, patch: { status } })
        await refreshDetail(current)
      } else {
        if (status === 'archived') await call('archiveMemory', { scope: 'global', id: current.item.id })
        else await call('updateMemory', { scope: 'global', id: current.item.id, patch: { status: 'active' } })
        await refreshGlobalDetail(current)
      }
      // 归档/恢复/保存是三个不同结果，同一条通知通道但各说各话。
      notice(status === 'archived' ? t('memoryArchived') : status === 'active' ? t('memoryRestored') : t('memorySaved'))
    } catch (failure) {
      if (current.request === detailRequest.current) setDetail(prev => prev ? { ...prev, busy: false, error: String(failure?.message || failure) } : prev)
    }
  }
  const deleteDetail = async () => {
    const current = detail
    if (!current?.file || current.file.status !== 'archived') return
    setDetail({ ...current, busy: true, error: '' })
    try {
      await call('deleteMemory', {
        ...(current.item.libraryId ? { libraryId: current.item.libraryId } : { scope: 'global' }),
        id: current.item.id, confirmed: true,
      })
      if (current.request === detailRequest.current) closeDetail()
      setDeleteArmed(false)
      notifyMemoryWrite('memory', current.item.libraryId || null)
      notice(t('memoryDeleted'))
      reload()
    } catch (failure) {
      if (current.request === detailRequest.current) setDetail(prev => prev ? { ...prev, busy: false, error: String(failure?.message || failure) } : prev)
    }
  }
  // 待复核记忆在抽屉里直接拍板（私有与全局都支持）：与墙内其它写操作同一
  // 管理面授权模型，不带 sessionId；全局条目不带 libraryId 走全局复核路由。
  const resolveDetailReview = async (action) => {
    const current = detail
    if (!current?.item || current.item.status !== 'pending_review') return
    setDetail({ ...current, busy: true, error: '' })
    try {
      await call('resolveReview', {
        id: current.item.id, action,
        ...(current.item.libraryId ? { libraryId: current.item.libraryId } : {}),
      })
      if (current.request === detailRequest.current) closeDetail()
      notifyMemoryWrite('review', current.item.libraryId || null)
      notice(action === 'accept' ? t('reviewAccepted') : t('reviewRejected'))
      reload()
    } catch (failure) {
      if (current.request === detailRequest.current) setDetail(prev => prev ? { ...prev, busy: false, error: String(failure?.message || failure) } : prev)
    }
  }

  // —— 多选批量操作（私有与全局同权；全局走显式 scope:'global' 管理面路由）——
  // 逐条走既有 RPC（updateMemory patch.status / archiveMemory / deleteMemory），
  // 循环里失败的条目记下来一次性报错：部分成功不能说成全部成功，也不该让一条失败吞掉其余的成果。
  const exitMulti = () => { setMulti(false); setSelectedIds(new Set()); setDeleteArmedMulti(false) }
  const bulkApply = async (action) => {
    const targets = selectedRows(visible).filter(item => action === 'archive'
      ? ['active', 'inactive'].includes(wallPoolOf(item))
      : action === 'restore' || action === 'delete' ? item.status === 'archived' : false)
    if (targets.length === 0) return
    setWallBusy(true); setError('')
    let done = 0
    const failures = []
    for (const item of targets) {
      try {
        const global = !item.libraryId
        const target = global ? { scope: 'global' } : { libraryId: item.libraryId }
        if (action === 'delete') await call('deleteMemory', { ...target, id: item.id, confirmed: true })
        else if (global && action === 'archive') await call('archiveMemory', { ...target, id: item.id })
        else await call('updateMemory', { ...target, id: item.id, patch: { status: action === 'archive' ? 'archived' : 'active' } })
        done += 1
      } catch (failure) { failures.push(`${item.title || item.id}: ${String(failure?.message || failure)}`) }
    }
    setWallBusy(false)
    setDeleteArmedMulti(false)
    setSelectedIds(new Set())
    if (done > 0) { notifyMemoryWrite('memory', scope === 'global' ? null : (libraryId || null)); reload() }
    // 部分成功不说成全部成功：有失败只走 error（带 done/total 前缀），全成功才报 notice。
    if (failures.length > 0) setError(`${done}/${targets.length} · ` + failures.slice(0, 3).join('；'))
    else if (done > 0) notice(t('bulkDone').replace('{n}', String(done)))
  }

  const shown = detail ? { ...detail.item, ...(detail.file || {}) } : null
  // 详情抽屉与卡片共用同一份情绪行：四轴构成 + 激活/掌控/来源，缺哪段就少哪段。
  const affectText = wallAffectText(shown, t)
  const detailForm = detail && detail.file && !detail.readonly
    ? h('div', { className: 'dshm-drawer-form' },
      h('input', {
        style: S.input, value: detail.draft.title, placeholder: t('memoryTitle'),
        'aria-label': t('memoryTitle'), onChange: (event) => patchDraft({ title: event.target.value }),
      }),
      h('textarea', {
        style: { ...S.textarea, minHeight: 170 }, value: detail.draft.content,
        'aria-label': t('memoryContent'), onChange: (event) => patchDraft({ content: event.target.value }),
      }),
      h('input', {
        style: S.input, value: detail.draft.tags, placeholder: 'tag1, tag2',
        'aria-label': t('tagsLabel'), onChange: (event) => patchDraft({ tags: event.target.value }),
      }),
      h('label', { className: 'dshm-drawer-field' },
        h('span', { className: 'dshm-drawer-label' }, t('salientDateLabel')),
        h('input', {
          style: S.input, value: detail.draft.salientDate || '', placeholder: t('salientDatePlaceholder'),
          onChange: (event) => patchDraft({ salientDate: event.target.value }),
        })),
      h('div', { className: 'dshm-drawer-inline' },
        h('label', { className: 'dshm-drawer-field' },
          h('span', { className: 'dshm-drawer-label' }, t('disclosureLabel')),
          h('select', {
            style: S.input,
            value: detail.draft.disclosure,
            onChange: (event) => patchDraft({ disclosure: event.target.value }),
          }, ['can_tell', 'only_if_asked', 'never_say'].map(value => h('option', { key: value, value }, enumText(t, DISCLOSURE_LABELS, value))))),
        h('label', { className: 'dshm-drawer-field is-narrow' },
          h('span', { className: 'dshm-drawer-label' }, t('confidenceLabel')),
          h('input', {
            style: S.input, type: 'number', min: 0, max: 1, step: 0.05,
            value: detail.draft.confidence,
            onChange: (event) => patchDraft({ confidence: event.target.value }),
          })),
        h('div', { className: 'dshm-drawer-switch' },
          h(Toggle, {
            checked: detail.draft.openLoop === true,
            label: t('openLoopTag'),
            onChange: (value) => patchDraft({ openLoop: value }),
          }),
          h('span', null, t('openLoopTag')))),
      h('div', { className: 'dshm-drawer-note' },
        t('decay') + ' ' + Math.round((Number(shown.decay) || 0) * 100) + '% · ' +
        (shown.updatedAt ? String(shown.updatedAt).slice(0, 16).replace('T', ' ') : '')),
      affectText ? h('div', { className: 'dshm-drawer-note' }, affectText) : null)
    : detail && detail.file && detail.readonly
      ? (() => {
        // 全局条目内容只读（spec §6.7 UI）：详情抽屉里只读展示 links / absorbedFrom，
        // 不提供编辑、不提供手动全局关联；生命周期按钮（归档/恢复/删除）与私有同权。
        // links 移除按钮在全局页（F1 接入）。
        const absorbed = Array.isArray(detail.file.absorbedFrom) ? detail.file.absorbedFrom : []
        const links = Array.isArray(detail.file.links) ? detail.file.links : []
        return h(React.Fragment, null,
          h('p', { className: 'dshm-drawer-copy' }, detail.file.content || shown.preview),
          absorbed.length || links.length
            ? h('div', { className: 'dshm-drawer-note', style: { lineHeight: 1.7 } },
              absorbed.length
                ? h('div', null, h('strong', null, t('absorbSourcesTag').replace('{n}', String(absorbed.length))),
                  h('div', { style: { marginTop: 2 } }, absorbed.slice(0, 8).join('、'),
                    absorbed.length > 8 ? `… +${absorbed.length - 8}` : ''))
                : null,
              links.length
                ? h('div', { style: absorbed.length ? { marginTop: 6 } : null },
                  h('strong', null, `${t('absorbLinksLabel')} · ${links.length}`),
                  h('div', { style: { marginTop: 2 } }, links.slice(0, 8).map((link, index) =>
                    h('div', { key: `${link.id || index}` }, `· ${link.kind || 'related'} → ${link.to || '?'}`)),
                  links.length > 8 ? h('div', null, `… +${links.length - 8}`) : null))
                : null)
            : null,
          h('p', { className: 'dshm-drawer-note' }, t('globalReadOnly')))
      })()
      : detail && detail.busy
        ? h(Empty, null, t('loading'))
        : null

  const detailView = detail
    ? h('div', {
      className: 'dshm-drawer-backdrop' + (detailClosing ? ' is-closing' : ''),
      onClick: (event) => { if (event.target === event.currentTarget) closeDetail() },
      onAnimationEnd: (event) => { if (event.target === event.currentTarget && event.animationName === 'dshm-fade-out') finishDetailClose() },
    },
    h('aside', {
      className: 'dshm-drawer',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': shown.title || shown.id,
      inert: detailClosing ? INERT_ATTR : undefined,
    },
    h('div', { className: 'dshm-drawer-head' },
      h('div', { style: { minWidth: 0, flex: 1 } },
        h('div', { className: 'dshm-overline' },
          (shown.libraryId ? shown.libraryName : t('globalMemory')) + ' · ' + enumText(t, LAYER_LABELS, shown.layer)),
        h('h3', { className: 'dshm-drawer-title' }, shown.title || shown.id),
        h('div', { className: 'dshm-drawer-meta' },
          h(Tag, { tone: shown.source === 'imagined' ? 'warn' : (shown.source === 'user_said' ? 'info' : undefined) },
            enumText(t, SOURCE_LABELS, shown.source)),
          h(Tag, null, enumText(t, STATUS_LABELS, shown.status)),
          // 「这条记忆来自哪个域」是用户判断它为什么会出现在这里的第一线索；
          // 私有条目取 browseWall 的归一值，全局条目取 listGlobal 的 stamp 或 unknown。
          h(Tag, { title: t('wallDomainHint') }, domainText(t, shown.domain || detail.item?.domain || 'general')),
          // 这条记忆有没有进向量库，直接写在条目上（remember 提交成功后落盘）。
          shown.vector
            ? h(Tag, { tone: 'info' }, `${t('vectorIndexedTag')}${shown.vector.model ? ' · ' + shown.vector.model : ''}${shown.vector.generation ? ' · g' + shown.vector.generation : ''}`)
            : (() => {
              // 迁移写库不碰索引，老条目没有 entry.vector；用账本判断它是否已入当前代际。
              const bucketKey = detail.item.libraryId || 'global'
              const ids = indexed && Array.isArray(indexed[bucketKey]) ? indexed[bucketKey] : null
              return ids && ids.includes(detail.item.id) ? h(Tag, { tone: 'info' }, t('vectorIndexedMigrated')) : null
            })(),
          shown.openLoop ? h(Tag, null, t('openLoopTag')) : null,
          shown.marginalized ? h(Tag, null, t('marginalizedTag')) : null)),
      h('button', { type: 'button', className: 'dshm-x', 'aria-label': t('close'), onClick: closeDetail }, '×')),
    detail.error ? h('div', { className: 'dshm-error', role: 'alert' }, detail.error) : null,
    detailForm,
    detail.file && !detail.readonly ? h(MemoryAttachments, { items: detail.file.attachments, t, initialOpen: true }) : null,
    h('div', { className: 'dshm-drawer-actions' },
      shown.status === 'pending_review'
        ? h(Button, { primary: true, disabled: detail.busy, onClick: () => { void resolveDetailReview('accept') } }, t('accept'))
        : null,
      shown.status === 'pending_review'
        ? h(Button, { style: S.ghost, disabled: detail.busy, onClick: () => { void resolveDetailReview('reject') } }, t('reject'))
        : null,
      !detail.readonly
        ? h(Button, { primary: true, disabled: detail.busy, onClick: () => { void saveDetail() } }, t('save'))
        : null,
      detail.file && !(detail.readonly && detail.file.status === 'pending_review')
        ? h(Button, {
          style: S.ghost,
          disabled: detail.busy,
          onClick: () => { void setDetailStatus(detail.file.status === 'archived' ? 'active' : 'archived') },
        }, detail.file.status === 'archived' ? t('restore') : t('archive'))
        : null,
      detail.file?.status === 'suppressed'
        ? h(Button, { style: S.ghost, disabled: detail.busy, onClick: () => { void setDetailStatus('active') } }, t('restore'))
        : null,
      detail.file?.status === 'archived'
        ? deleteArmed
          ? h(React.Fragment, null,
            h(Button, {
              style: { ...S.ghost, color: V.danger, borderColor: V.danger },
              disabled: detail.busy,
              onClick: () => { void deleteDetail() },
            }, t('confirmDelete')),
            h(Button, { style: S.ghost, disabled: detail.busy, onClick: () => setDeleteArmed(false) }, t('cancelDelete')))
          : h(Button, {
            style: { ...S.ghost, color: V.danger },
            disabled: detail.busy,
            title: t('browseArchivedHint'),
            onClick: () => setDeleteArmed(true),
          }, t('deleteForever'))
        : null,
      h(Button, {
        style: S.ghost,
        onClick: () => { const item = detail.item; closeDetail(); onOpen(item) },
      }, t('openInBrowser')),
      h(Button, { style: S.ghost, onClick: closeDetail }, t('close')))))
    : null

  // Category filters used to reuse the compact nav pills (2px gap, 30px high) and
  // stacked directly on top of each other. Give every group its own segmented
  // control, a label and breathing room so the state/layer filters are distinct.
  const wallTabGroup = (items, current, onSelect, { label = '', className = '', marginTop = 0, extra = null } = {}) => h('div', {
    className: `dshm-seg-group ${className}`.trim(),
    style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', margin: `${marginTop}px 0 0` },
  },
    label ? h('span', { style: { ...S.muted, fontSize: 11.5, minWidth: 30 } }, label) : null,
    h('div', {
      role: 'tablist',
      'aria-label': label || undefined,
      className: 'dshm-seg',
      style: {
        display: 'inline-flex', flexWrap: 'wrap', alignItems: 'stretch', gap: 4,
        padding: 4, maxWidth: '100%', boxSizing: 'border-box',
        border: `1px solid ${V.borderSoft}`, borderRadius: V.radius, background: V.surface,
      },
    }, items.map(([value, text]) => {
      const selected = current === value
      return h('button', {
        key: value, type: 'button', role: 'tab', 'aria-selected': selected,
        className: 'dshm-nav-item',
        style: {
          height: 34, minHeight: 34, padding: '0 14px', border: 0, borderRadius: V.radiusSm,
          background: selected ? V.accentSoft : 'transparent',
          color: selected ? V.accent : V.textDim,
          fontWeight: selected ? 650 : 500, fontSize: 12.5, lineHeight: 1.2,
          cursor: 'pointer', whiteSpace: 'nowrap',
          transition: 'background .18s ease, color .18s ease',
        },
        onClick: () => onSelect(value),
      }, text)
    })),
    extra)

  const counted = count => t('memoryLoaded') + ' ' + count
  const scopeItems = [['private', 'wallScopePrivate'], ['global', 'wallScopeGlobal']]
    .map(([value, key]) => [value, t(key) + ' (' + counted(items.filter(item => wallInScope(item, value)).length) + ')'])
  const poolItems = [['active', 'browseActiveTab'], ['archived', 'browseArchivedTab'], ['review', 'poolReview'], ['inactive', 'poolInactive']]
    .map(([value, key]) => [value, t(key) + ' (' + counted(scoped.filter(item => wallPoolOf(item) === value).length) + ')'])
  const layerItems = ['all', 'must_remember', 'long_term', 'short_term', 'anchor']
    .map(value => [value, (value === 'all' ? t('wallAllLayers') : enumText(t, LAYER_LABELS, value)) + ' (' + counted(rows.filter(item => wallLayerMatch(item, value)).length) + ')'])
  const selectedLibrary = libraries.find((lib) => lib.id === libraryId) || null
  const librarySelect = scope === 'private' && libraries.length
    ? h('select', {
      value: libraryId,
      title: selectedLibrary?.scopeKey || t('currentLibrary'),
      'aria-label': t('currentLibrary'),
      style: { ...S.input, flex: '0 1 220px', minWidth: 150, maxWidth: 260 },
      onChange: (event) => {
        const value = event.target.value
        setLibraryId(value)
        if (value) setMultiBlocked(false)
      },
    },
    h('option', { value: '', disabled: multiBlocked }, t('allLibraries')),
    libraries.map((lib) => h('option', { key: lib.id, value: lib.id }, libraryOptionLabel(lib, libraries))))
    : null
  // 域候选来自服务端的完整并集（不受当前筛选影响），所以选了某个域之后仍能换。
  const domainOptions = [...new Set([...(Array.isArray(data?.domains) ? data.domains : []), wallDomain].filter(Boolean))].sort()
  const domainSelect = h('select', {
    value: wallDomain,
    title: t('wallDomainHint'),
    'aria-label': t('wallFilterDomain'),
    style: { ...S.input, flex: '0 1 150px', minWidth: 130, maxWidth: 220 },
    onChange: (event) => setWallDomain(event.target.value),
  },
  h('option', { value: '' }, t('wallDomainAll')),
  domainOptions.map(value => h('option', { key: value, value }, domainText(t, value))))
  const hasOptionControls = true
  const multiToggle = h(Button, {
    'aria-pressed': multi,
    style: multi ? { ...S.ghost, color: V.accent, borderColor: V.accent } : S.ghost,
    onClick: () => { if (multi) exitMulti(); else setMulti(true) },
  }, multi ? t('wallMultiExit') : t('multiSelect'))
  const multiActions = multi ? (() => {
    const chosen = selectedRows(visible)
    const archiveN = chosen.filter(item => ['active', 'inactive'].includes(wallPoolOf(item))).length
    const restoreN = chosen.filter(item => item.status === 'archived').length
    const deleteN = restoreN
    const deleteTargets = JSON.stringify(chosen.filter(item => item.status === 'archived').map(wallItemKey))
    return h(React.Fragment, null,
      h('span', { style: S.muted }, t('wallSelected').replace('{n}', String(chosen.length))),
      h(Button, { style: S.ghost, disabled: chosen.length === visible.length, onClick: () => setSelectedIds(new Set(visible.map(wallItemKey))) }, t('wallSelectAll')),
      h(Button, { style: S.ghost, disabled: chosen.length === 0, onClick: () => setSelectedIds(new Set()) }, t('wallClearSelection')),
      h(Button, { style: S.ghost, disabled: wallBusy || archiveN === 0, onClick: () => { void bulkApply('archive') } }, t('archive') + ` (${archiveN})`),
      h(Button, { style: S.ghost, disabled: wallBusy || restoreN === 0, onClick: () => { void bulkApply('restore') } }, t('restore') + ` (${restoreN})`),
      deleteArmedMulti === deleteTargets
        ? h(React.Fragment, null,
          h(Button, { style: { ...S.ghost, color: V.danger, borderColor: V.danger }, disabled: wallBusy || deleteN === 0, onClick: () => { void bulkApply('delete') } }, t('confirmDelete') + ` (${deleteN})`),
          h(Button, { style: S.ghost, disabled: wallBusy, onClick: () => setDeleteArmedMulti(false) }, t('cancelDelete')))
        : h(Button, { style: { ...S.ghost, color: V.danger }, disabled: wallBusy || deleteN === 0, title: t('browseArchivedHint'), onClick: () => setDeleteArmedMulti(deleteTargets) }, t('deleteForever') + ` (${deleteN})`))
  })() : null

  return h('div', { className: 'dshm-wall' },
    error || data.errors?.length ? h('p', { className: 'dshm-error', role: 'alert' }, error || t('wallReadError')) : null,
    h(React.Fragment, null,
      // 组分类：私有 / 全局（默认私有、私有靠前）。计数按各自的块算，切换即重置多选。
        // The library selector belongs to the scope row, not the search row: it
        // narrows the same private block the two tabs switch between.
        wallTabGroup(scopeItems, scope, (value) => { setScope(value); exitMulti() }, { label: t('wallFilterScope'), marginTop: 10, extra: librarySelect }),
        h('div', { className: 'dshm-graph-tools', style: { marginTop: 10, marginBottom: 0 } },
          h('input', {
            type: 'search',
            style: { ...S.input, width: '100%', flex: '1 1 100%' },
            value: query, placeholder: t('searchMemories'), 'aria-label': t('searchMemories'),
            onChange: event => setQuery(event.target.value),
          })),
        hasOptionControls ? h('div', {
          className: 'dshm-graph-tools',
          role: multi ? 'toolbar' : undefined,
          'aria-label': multi ? t('multiSelect') : undefined,
          style: { marginTop: 8, marginBottom: 0 },
        },
          // 多选对私有与全局同权：全局走 scope:'global' 管理面路由。
          multiToggle,
          multiActions,
          multiBlocked && scope === 'private' ? h('span', { style: S.muted, role: 'status' }, t('wallAllBlocked')) : null,
          data?.total > items.length ? h('span', { style: S.muted }, t('wallLimit') + ` (${items.length}/${data.total})`) : null) : null,
        wallTabGroup(poolItems, pool, setPool, { label: t('wallFilterStatus'), marginTop: 12 }),
        wallTabGroup(layerItems, layer, setLayer, { label: t('wallFilterLayer'), marginTop: 10, extra: domainSelect }),
        visible.length ? h('div', { className: 'dshm-wall-grid' }, visible.map(item =>
          h('button', {
            key: wallItemKey(item), type: 'button', className: 'dshm-wall-item' + (multi && selectedIds.has(wallItemKey(item)) ? ' is-selected' : ''),
            style: multi && selectedIds.has(wallItemKey(item)) ? { outline: '2px solid ' + V.accent, outlineOffset: -2 } : undefined,
            onClick: () => {
              // 多选模式下点卡片 = 勾选/取消勾选；正常模式打开抽屉。
              if (multi) {
                setSelectedIds(prev => { const next = new Set(prev); if (next.has(wallItemKey(item))) next.delete(wallItemKey(item)); else next.add(wallItemKey(item)); return next })
                return
              }
              void openDetail(item)
            },
          },
            multi ? h(Tag, { tone: selectedIds.has(wallItemKey(item)) ? 'info' : null }, selectedIds.has(wallItemKey(item)) ? '✓' : '□') : null,
            h(WallCover, { item }),
            h('div', { className: 'dshm-wall-meta' }, h('span', null, item.libraryId ? item.libraryName : t('globalMemory')), h('span', null, enumText(t, LAYER_LABELS, item.layer))),
            h('strong', null, item.title || item.id),
            h('p', null, item.preview),
            h('div', { className: 'dshm-wall-tags' },
              h(Tag, null, enumText(t, SOURCE_LABELS, item.source)),
              // 域筛选关着时才在卡面出域；筛完每张卡同一个域，再写一遍只是噪音。
              !wallDomain ? h(Tag, { title: t('wallDomainHint') }, domainText(t, item.domain || 'general')) : null,
              item.status !== 'active' ? h(Tag, { tone: 'warn' }, enumText(t, STATUS_LABELS, item.status)) : null,
              item.openLoop ? h(Tag, null, t('openLoopTag')) : null,
              item.attachmentCount ? h(Tag, { title: t('attachmentsLabel') }, h('span', { className: 'dshm-media-badge' }, h(GlyphImage, { size: 12 }), item.attachmentCount)) : null),
            h('meter', { min: 0, max: 1, value: item.decay, 'aria-label': t('decay') }))))
          : h(Empty, null, pager.loading ? t('loading') : t('noMemoriesView')),
        h(MemoryPageMore, { pager, loaded: items.length, t })),
    detailView)
}

export {
  WallCover,
  MemoryWallPanel,
}
