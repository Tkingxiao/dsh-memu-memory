import { React } from './react.js'
import { h } from './constants.js'
import { libraryOptionLabel } from './session-scope.js'
import { notifyMemoryWrite } from './sync.js'
import { S, V } from './theme.js'
import { Bar, Button, Empty, GlyphStack, Section, Tag, domainText, enumText } from './ui-primitives.js'
import { clipText, draftOf, hitsTotal, splitExamples, splitList, strengthOf } from './lexicon/utils.js'

const LEXICON_KIND_LABELS = { slang: 'lexiconKindSlang', meme: 'lexiconKindMeme', trigger: 'lexiconKindTrigger', term: 'lexiconKindTerm' }
// 公开生命周期两档：页签文案带计数占位符，数字来自 RPC 的 statusCounts。
const LEXICON_TAB_LABELS = { active: 'lexiconTabActive', archived: 'lexiconTabArchived' }
// 全局词典的保留存储名，与服务端 lib/lexicon.js 的 GLOBAL_LEXICON_ID 同一个值：
// 私有库 id 恒为 `lib_<hex>`，所以它不可能撞上某本私有库。
const GLOBAL_LEXICON_ID = 'global'
// 「全部词典」聚合浏览的保留作用域名，与服务端 lib/lexicon.js 的 ALL_LEXICON_ID 同值：
// 合并全局词典与所有私有库供只读浏览；写操作按词条所属库路由。
const ALL_LEXICON_ID = 'all'
const EMPTY_LEXICON_DRAFT = { term: '', kind: 'term', meaning: '', usage: '', aliases: '', examples: '' }

// 词典页（§2.4）：公开生命周期只有 active / archived，卡片流对齐记忆墙的
// 交互约定（筛选/分页都在 RPC 侧完成，每页 50 条，客户端不缓存全量），但没有审核
// ——模型写入直接生效，用户只做编辑 / 归档 / 恢复 / 删除。归档与恢复可逆、一击
// 生效；删除是管理面独有的永久动作，两段确认。带 sourceMemoryId 的词条可跳回
// 记忆墙对应条目（wallFocus 接力棒，见 SettingsPage）。
// 作用域选择器与记忆墙节点图同一个做法：「全局词典」是选择器里的第一项，不是一个
// 私有库，所以没有库时这一页照样可用（全局词典由用户手写，不依赖任何库）。
function LexiconPanel({ call, libraries, t, onFocusMemory, sessionId }) {
  const [libraryId, setLibraryId] = React.useState('')
  const [data, setData] = React.useState(null)
  const [status, setStatus] = React.useState('active')
  const [kind, setKind] = React.useState('')
  const [domain, setDomain] = React.useState('')
  const [queryInput, setQueryInput] = React.useState('')
  const [query, setQuery] = React.useState('')
  const [page, setPage] = React.useState(1)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const [editingId, setEditingId] = React.useState('')
  const [editDraft, setEditDraft] = React.useState(null)
  // 编辑抽屉的头部要显示词条标题/类型/来源书：翻页后卡片可能不在当前页，
  // 所以打开时把整条存下来，不依赖 items 里还找得到它。
  const [editingTerm, setEditingTerm] = React.useState(null)
  const [creating, setCreating] = React.useState(false)
  const [newDraft, setNewDraft] = React.useState(EMPTY_LEXICON_DRAFT)
  const [multi, setMulti] = React.useState(false)
  const [selectedIds, setSelectedIds] = React.useState(() => new Set())
  const [deleteArmed, setDeleteArmed] = React.useState('')
  const [armedBulk, setArmedBulk] = React.useState('')
  // 宿主拒绝多库聚合读（403）时禁用「全部词典」选项，与记忆墙 multiBlocked 同一退路。
  const [allBlocked, setAllBlocked] = React.useState(false)

  // 宿主可能把面板与别的块并排渲染；读取状态时保持类型收窄，坏形状按空值处理，
  // 不在渲染期抛错（设置页任何一块抛错整页都会变空白）。
  const safeNewDraft = newDraft && typeof newDraft === 'object' ? newDraft : EMPTY_LEXICON_DRAFT
  const safeQueryInput = typeof queryInput === 'string' ? queryInput : ''
  const chosenIds = () => selectedIds instanceof Set ? selectedIds : new Set()

  const activeLib = libraryId || libraries[0]?.id || GLOBAL_LEXICON_ID
  const isGlobalLib = activeLib === GLOBAL_LEXICON_ID
  const isAllLib = activeLib === ALL_LEXICON_ID
  // 聚合视图里每张卡片来自不同的书：编辑/归档/删除必须路由回词条所属的那一本，
  // 不能拿 activeLib（'all' 是保留作用域名，不是存储）去写。
  const bookOf = (e) => (isAllLib ? (e?.libraryId || GLOBAL_LEXICON_ID) : activeLib)
  // 页面可以选择任意库，全部读写统一走管理面 capability，不能携带当前会话的单库凭据。
  // 词条来自哪一本：全局词典用保留名，私有库用库名（回退到服务端给的 name / id）。
  // 卡片标签与编辑抽屉头部共用。
  const bookLabelOf = (e) => (e?.libraryId === GLOBAL_LEXICON_ID
    ? t('lexiconGlobalScope')
    : (libraries.find((lib) => lib.id === e?.libraryId)?.name || e?.libraryName || e?.libraryId || ''))
  const emptyView = { items: [], total: 0, page: 1, pages: 1, counts: {}, statusCounts: { active: 0, archived: 0 } }
  const loadSeq = React.useRef(0)
  const loadKey = JSON.stringify([activeLib, page, status, kind, query, domain, sessionId])
  // load 的依赖里不放 libraries/t：它们可能每次渲染都是新引用（`|| []`、bind），
  // 进了依赖会让 load 每渲染重建 → effect 重跑 → 再渲染，形成循环。用 ref 读最新值。
  const loadProps = React.useRef({ libraries, t, key: loadKey })
  loadProps.current = { libraries, t, key: loadKey }
  const load = React.useCallback(async () => {
    if (loadProps.current.key !== loadKey) return
    if (!activeLib) { setData(emptyView); return }
    const seq = ++loadSeq.current
    const current = () => seq === loadSeq.current && loadProps.current.key === loadKey
    setBusy(true)
    try {
      // 只取当前页、当前页签：状态页签、kind、搜索、分页全在 RPC 侧收窄，
      // 客户端不缓存任何全量词条列表。翻页/新建后并发的旧请求用代次抑制。
      // 「全部词典」是跨库聚合管理视图：与记忆墙 browseWall 同模型，不带 sessionId
      // （会话凭据表达不了多库授权），由宿主 capability 把关。
      const res = await call('lexiconList', {
        libraryId: activeLib, page, pageSize: 50,
        status, kind: kind || undefined, q: query || undefined, domain: domain || undefined,
      })
      if (!current()) return
      setData(res || emptyView)
      setError('')
      if (isAllLib && Array.isArray(res?.errors) && res.errors.length > 0) {
        setNotice(loadProps.current.t('lexiconAllPartial').split('{books}').join(res.errors.map((x) => x.libraryId).join(', ')))
      }
    } catch (e) {
      if (!current()) return
      const message = String(e?.message || e)
      if (isAllLib && /forbidden|403/i.test(message)) {
        const books = loadProps.current.libraries
        setAllBlocked(true)
        setLibraryId(books[0]?.id || GLOBAL_LEXICON_ID)
        setPage(1)
        return
      }
      setError(message)
    } finally {
      if (current()) setBusy(false)
    }
  }, [call, activeLib, page, status, kind, query, domain, sessionId])
  React.useEffect(() => { void load(); return () => { loadSeq.current++ } }, [load])
  React.useEffect(() => {
    if (!error && !notice) return undefined
    const timer = setTimeout(() => { setError(''); setNotice('') }, 2600)
    return () => clearTimeout(timer)
  }, [error, notice])
  // 编辑抽屉与记忆详情抽屉同一交互：Escape 关闭（backdrop 点击也能关）。
  React.useEffect(() => {
    if (!editingId) return undefined
    const onKey = (event) => { if (event.key === 'Escape') { setEditingId(''); setEditDraft(null); setEditingTerm(null) } }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [editingId])
  // 两段确认要能自行退场：armed 不会一直挂着；切页签/筛选/动作也会显式清掉。
  React.useEffect(() => {
    if (!deleteArmed && !armedBulk) return undefined
    const timer = setTimeout(() => { setDeleteArmed(''); setArmedBulk('') }, 2500)
    return () => clearTimeout(timer)
  }, [deleteArmed, armedBulk])
  React.useEffect(() => { setArmedBulk('') }, [selectedIds])

  const resetSelection = () => { setSelectedIds(new Set()); setDeleteArmed(''); setArmedBulk('') }
  const resetTransient = () => { setEditingId(''); setEditDraft(null); setCreating(false); setMulti(false); resetSelection() }
  const changeLibrary = (value) => { setLibraryId(value); setDomain(''); setPage(1); resetTransient() }
  const changeStatus = (value) => {
    if (value === status) return
    setStatus(value); setPage(1); setEditingId(''); setEditDraft(null); resetSelection()
  }
  const changeFilter = (setter) => (value) => { setter(value); setPage(1); setEditingId(''); setEditDraft(null); resetSelection() }
  const applySearch = () => { setQuery(safeQueryInput.trim()); setPage(1); setEditingId(''); setEditDraft(null); resetSelection() }
  const closeEdit = () => { setEditingId(''); setEditDraft(null); setEditingTerm(null) }
  const toggleEdit = (e) => {
    if (editingId === e.id) { closeEdit(); return }
    setCreating(false)
    setEditingId(e.id)
    setEditingTerm(e)
    setEditDraft(draftOf(e))
  }
  const act = async (fn) => {
    setBusy(true)
    try { await fn() } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
  }
  const saveEdit = () => {
    const current = editingId
    const draft = editDraft
    if (!current || !draft) return
    const patch = {
      meaning: draft.meaning,
      usage: draft.usage,
      aliases: splitList(draft.aliases, 20),
      examples: splitExamples(draft.examples),
      sensitivity: draft.sensitivity,
    }
    const strength = strengthOf(draft.strength)
    if (strength !== undefined) patch.strength = strength
    const row = (Array.isArray(data?.items) ? data.items : []).find((x) => x.id === current)
    // 固定用抽屉打开时的词条所属库：聚合页翻页/换筛选后当前页找不到该词时不能回退成 global。
    const book = bookOf(editingTerm || row)
    return act(async () => {
      await call('lexiconUpdate', { libraryId: book, termId: current, patch })
      setEditingId(''); setEditDraft(null); setEditingTerm(null); setDeleteArmed(''); setArmedBulk('')
      notifyMemoryWrite('lexicon', book)
      setNotice(t('lexiconSaveDone'))
      setError('')
      await load()
    })
  }
  // 归档 / 恢复（§2.4）：可逆的一击动作，不走审核、不产生 revision。
  const setLifecycle = (e, action) => {
    setDeleteArmed(''); setArmedBulk('')
    const book = bookOf(e)
    return act(async () => {
      await call(action === 'archive' ? 'lexiconArchive' : 'lexiconRestore', { libraryId: book, termId: e.id })
      notifyMemoryWrite('lexicon', book)
      setNotice(action === 'archive' ? t('lexiconArchiveDone') : t('lexiconRestoreDone'))
      setError('')
      await load()
    })
  }
  // 删除是永久动作，只走管理面：两段确认由卡片按钮负责，这里只发 RPC。
  const deleteTerm = (e) => {
    setDeleteArmed(''); setArmedBulk('')
    const book = bookOf(e)
    return act(async () => {
      await call('lexiconDelete', { libraryId: book, termId: e.id })
      notifyMemoryWrite('lexicon', book)
      setNotice(t('lexiconDeleted').split('{n}').join('1'))
      setError('')
      await load()
    })
  }
  const submitNew = () => {
    const draft = safeNewDraft
    if (!String(draft.term || '').trim() || !String(draft.meaning || '').trim()) return
    return act(async () => {
      await call('lexiconAdd', {
        libraryId: activeLib,
        term: draft.term, kind: draft.kind, meaning: draft.meaning, usage: draft.usage,
        aliases: splitList(draft.aliases, 20), examples: splitExamples(draft.examples),
      })
      setCreating(false)
      setNewDraft({ ...EMPTY_LEXICON_DRAFT, kind: draft.kind })
      notifyMemoryWrite('lexicon', activeLib)
      setNotice(t('lexiconAddDone'))
      setError('')
      // 新词条总是 active：留在归档页签会看不见刚写入的词，切回使用中。
      setStatus('active')
      setPage(1)
      await load()
    })
  }
  const exitMulti = () => { setMulti(false); resetSelection() }
  const bulkApply = (action) => {
    const wanted = action === 'archive' ? 'active' : action === 'restore' ? 'archived' : null
    const rows = (Array.isArray(data?.items) ? data.items : []).filter((e) => chosenIds().has(e.id) && (!wanted || (e.status || 'active') === wanted))
    if (!rows.length) return
    // 与记忆墙的 bulkApply 同一约定：部分成功不能说成全部成功——成功数进 notice，
    // 失败明细进 error（带 done/total 前缀），两列分开读。
    return act(async () => {
      let done = 0
      const failures = []
      for (const row of rows) {
        try {
          const book = bookOf(row)
          if (action === 'delete') await call('lexiconDelete', { libraryId: book, termId: row.id })
          else await call(action === 'archive' ? 'lexiconArchive' : 'lexiconRestore', { libraryId: book, termId: row.id })
          done += 1
        } catch (failure) { failures.push(`${row.term || row.id}: ${String(failure?.message || failure)}`) }
      }
      setArmedBulk(''); setDeleteArmed(''); setSelectedIds(new Set())
      if (done > 0) {
        notifyMemoryWrite('lexicon', activeLib)
        await load()
        setNotice(action === 'delete'
          ? t('lexiconDeleted').split('{n}').join(String(done))
          : action === 'archive'
            ? t('lexiconArchivedCount').split('{n}').join(String(done))
            : t('lexiconRestoredCount').split('{n}').join(String(done)))
      }
      if (failures.length > 0) setError(`${done}/${rows.length} · ` + failures.slice(0, 3).join('；'))
    })
  }
  const toggleSelect = (id) => setSelectedIds((prev) => {
    const next = prev instanceof Set ? new Set(prev) : new Set()
    if (next.has(id)) next.delete(id); else next.add(id)
    return next
  })

  const items = Array.isArray(data?.items) ? data.items : []
  const counts = data?.counts && typeof data.counts === 'object' ? data.counts : {}
  const statusCounts = data?.statusCounts && typeof data.statusCounts === 'object' ? data.statusCounts : { active: 0, archived: 0 }
  // The old row reused the generic nav pills (2px gap, 30px high) and sat directly
  // above the count tags, so the two rows read as one cramped button cluster. Keep
  // the state switch as its own segmented control and give the counts their own
  // line; the kind counts are real filter chips, not decoration.
  const statusTabs = h('div', {
    role: 'tablist',
    'aria-label': t('lexiconStatus'),
    style: {
      display: 'inline-flex', flexWrap: 'wrap', alignItems: 'stretch', gap: 4,
      padding: 4, margin: '2px 0 12px', maxWidth: '100%', boxSizing: 'border-box',
      border: `1px solid ${V.borderSoft}`, borderRadius: V.radius, background: V.surface,
    },
  }, Object.entries(LEXICON_TAB_LABELS).map(([value, key]) => {
    const selected = status === value
    return h('button', {
      key: value, type: 'button', role: 'tab', 'aria-selected': selected,
      className: 'dshm-nav-item',
      style: {
        height: 36, minHeight: 36, padding: '0 16px', border: 0, borderRadius: V.radiusSm,
        background: selected ? V.accentSoft : 'transparent',
        color: selected ? V.accent : V.textDim,
        fontWeight: selected ? 650 : 500, fontSize: 12.5, lineHeight: 1.2,
        cursor: 'pointer', whiteSpace: 'nowrap',
        transition: 'background .18s ease, color .18s ease, box-shadow .18s ease',
      },
      onClick: () => changeStatus(value),
    }, t(key).split('{n}').join(String(statusCounts[value] ?? 0)))
  }))
  const countsRow = h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, margin: '0 0 14px' } },
    h('span', { style: { ...S.muted, marginRight: 2 } }, t('lexiconTotal').split('{total}').join(String(data?.total ?? 0))),
    Object.entries(LEXICON_KIND_LABELS).map(([value, key]) => {
      const selected = kind === value
      const n = Number(counts[value]) || 0
      return h('button', {
        key: value, type: 'button',
        'aria-pressed': selected,
        title: `${t(key)} · ${n}`,
        style: {
          display: 'inline-flex', alignItems: 'center', gap: 6,
          minHeight: 30, padding: '0 11px', borderRadius: 999,
          border: `1px solid ${selected ? V.accent : V.borderSoft}`,
          background: selected ? V.accentSoft : V.surfaceRaised,
          color: selected ? V.accent : V.textDim,
          cursor: 'pointer', fontSize: 11.5, lineHeight: 1, whiteSpace: 'nowrap',
          transition: 'background .18s ease, border-color .18s ease, color .18s ease',
        },
        onClick: () => changeFilter(setKind)(selected ? '' : value),
      }, t(key), h('b', { style: { fontWeight: 650, color: selected ? V.accent : V.text } }, String(n)))
    }))
  const filterRow = h('div', { className: 'dshm-graph-tools', style: { flexWrap: 'wrap', marginTop: 0 } },
    h('select', { value: domain, title: t('wallDomainHint'), 'aria-label': t('wallFilterDomain'),
      onChange: event => changeFilter(setDomain)(event.target.value) },
    h('option', { value: '' }, t('wallDomainAll')),
    [...new Set([...(Array.isArray(data?.domains) ? data.domains : []), domain].filter(Boolean))].sort()
      .map(value => h('option', { key: value, value },
        domainText(t, value) + ` (${Number(data?.domainCounts?.[value]) || 0})`))),
    h('input', {
      type: 'search', style: S.input, value: safeQueryInput, placeholder: t('lexiconSearch'),
      'aria-label': t('lexiconSearch'),
      onChange: (e) => setQueryInput(e.target.value),
      onKeyDown: (e) => { if (e.key === 'Enter') applySearch() },
    }),
    h(Button, { style: S.ghost, onClick: applySearch, disabled: busy }, t('logRefresh')),
    // 聚合视图没有唯一写入目标：新建按钮只在具体某一本（全局/私有库）时出现。
    isAllLib ? null : h(Button, { style: S.ghost, onClick: () => { setCreating((v) => !v); setEditingId(''); setEditDraft(null); setDeleteArmed(''); setArmedBulk('') } }, t('lexiconNew')),
    activeLib ? h(Button, { style: S.ghost, onClick: () => (multi ? exitMulti() : setMulti(true)), disabled: busy }, t('multiSelect')) : null)
  const newForm = creating
    ? h('div', { style: { ...S.item, display: 'block' } },
      h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
        h('input', { style: { ...S.input, flex: '1 1 160px' }, value: safeNewDraft.term, placeholder: t('lexiconTerm'), 'aria-label': t('lexiconTerm'), onChange: (e) => setNewDraft({ ...safeNewDraft, term: e.target.value }) }),
        h('select', { style: S.input, value: safeNewDraft.kind, 'aria-label': t('lexiconKind'), onChange: (e) => setNewDraft({ ...safeNewDraft, kind: e.target.value }) },
          Object.entries(LEXICON_KIND_LABELS).map(([value, key]) => h('option', { key: value, value }, t(key))))),
      h('textarea', { style: { ...S.textarea, minHeight: 54, marginTop: 8 }, value: safeNewDraft.meaning, placeholder: t('lexiconMeaning'), 'aria-label': t('lexiconMeaning'), onChange: (e) => setNewDraft({ ...safeNewDraft, meaning: e.target.value }) }),
      h('input', { style: { ...S.input, marginTop: 8 }, value: safeNewDraft.usage, placeholder: t('lexiconUsage'), 'aria-label': t('lexiconUsage'), onChange: (e) => setNewDraft({ ...safeNewDraft, usage: e.target.value }) }),
      h('input', { style: { ...S.input, marginTop: 8 }, value: safeNewDraft.aliases, placeholder: t('lexiconAliases'), 'aria-label': t('lexiconAliases'), onChange: (e) => setNewDraft({ ...safeNewDraft, aliases: e.target.value }) }),
      h('textarea', { style: { ...S.textarea, minHeight: 54, marginTop: 8 }, value: safeNewDraft.examples, placeholder: t('lexiconExamples'), 'aria-label': t('lexiconExamples'), onChange: (e) => setNewDraft({ ...safeNewDraft, examples: e.target.value }) }),
      h('div', { style: { display: 'flex', gap: 8, marginTop: 8 } },
        h(Button, { primary: true, disabled: busy || !String(safeNewDraft.term || '').trim() || !String(safeNewDraft.meaning || '').trim(), onClick: () => void submitNew() }, t('lexiconCreate')),
        h(Button, { style: S.ghost, disabled: busy, onClick: () => setCreating(false) }, t('cancelDelete'))))
    : null
  // 编辑抽屉（2026-11-15）：照记忆详情卡的做法在右侧栏展开，取代卡片内向下展开——
  // 内联表单只有卡片宽、释义/例句挤在一起看不全。抽屉给足纵向空间，字段逐行排布，
  // 头部显示词条标题/类型/来源书，底部保存/取消。背景与记忆抽屉同款（不透明）。
  const editDrawer = editingId && editingTerm && editDraft && typeof editDraft === 'object'
    ? h('div', {
      className: 'dshm-drawer-backdrop',
      onClick: (event) => { if (event.target === event.currentTarget) closeEdit() },
    },
    h('aside', {
      className: 'dshm-drawer',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': t('lexiconEdit'),
    },
    h('div', { className: 'dshm-drawer-head' },
      h('div', { style: { minWidth: 0, flex: 1 } },
        h('div', { className: 'dshm-overline' }, bookLabelOf(editingTerm) || t('lexiconScope')),
        h('h3', { className: 'dshm-drawer-title' }, editingTerm.term || editingTerm.id),
        h('div', { className: 'dshm-drawer-meta' },
          h(Tag, null, enumText(t, LEXICON_KIND_LABELS, editingTerm.kind)),
          h(Tag, { title: t('wallDomainHint') }, domainText(t, editingTerm.domain || (bookOf(editingTerm) === GLOBAL_LEXICON_ID ? 'unknown' : 'general'))),
          editingTerm.sensitivity === 'sensitive' ? h(Tag, { tone: 'warn' }, t('lexiconSensitive')) : null)),
      h('button', { type: 'button', className: 'dshm-x', 'aria-label': t('close'), onClick: closeEdit }, '×')),
    h('div', { className: 'dshm-drawer-form' },
      h('label', { className: 'dshm-drawer-field' },
        h('span', { className: 'dshm-drawer-label' }, t('lexiconMeaning')),
        h('textarea', { style: { ...S.textarea, minHeight: 120 }, value: editDraft.meaning, 'aria-label': t('lexiconMeaning'), onChange: (event) => setEditDraft({ ...editDraft, meaning: event.target.value }) })),
      h('label', { className: 'dshm-drawer-field' },
        h('span', { className: 'dshm-drawer-label' }, t('lexiconUsage')),
        h('input', { style: S.input, value: editDraft.usage, 'aria-label': t('lexiconUsage'), onChange: (event) => setEditDraft({ ...editDraft, usage: event.target.value }) })),
      h('label', { className: 'dshm-drawer-field' },
        h('span', { className: 'dshm-drawer-label' }, t('lexiconAliases')),
        h('input', { style: S.input, value: editDraft.aliases, placeholder: 'alias1, alias2', 'aria-label': t('lexiconAliases'), onChange: (event) => setEditDraft({ ...editDraft, aliases: event.target.value }) })),
      h('label', { className: 'dshm-drawer-field' },
        h('span', { className: 'dshm-drawer-label' }, t('lexiconExamples')),
        h('textarea', { style: { ...S.textarea, minHeight: 96 }, value: editDraft.examples, 'aria-label': t('lexiconExamples'), onChange: (event) => setEditDraft({ ...editDraft, examples: event.target.value }) })),
      h('div', { className: 'dshm-drawer-inline' },
        h('label', { className: 'dshm-drawer-field' },
          h('span', { className: 'dshm-drawer-label' }, t('lexiconSensitivity')),
          h('select', { style: S.input, value: editDraft.sensitivity, 'aria-label': t('lexiconSensitivity'), onChange: (event) => setEditDraft({ ...editDraft, sensitivity: event.target.value }) },
            h('option', { value: 'normal' }, t('lexiconNormal')),
            h('option', { value: 'sensitive' }, t('lexiconSensitive')))),
        h('label', { className: 'dshm-drawer-field is-narrow' },
          h('span', { className: 'dshm-drawer-label' }, t('lexiconStrength')),
          h('input', { style: S.input, type: 'number', min: 0, max: 1, step: 0.05, value: editDraft.strength, 'aria-label': t('lexiconStrength'), onChange: (event) => setEditDraft({ ...editDraft, strength: event.target.value }) })))),
    h('div', { className: 'dshm-drawer-actions' },
      h(Button, { primary: true, disabled: busy, onClick: () => void saveEdit() }, t('save')),
      h(Button, { style: S.ghost, disabled: busy, onClick: closeEdit }, t('cancelDelete')))))
    : null
  // 卡片流（§2.4）：term 是标题，meaning 是正文（≤120 字），usage/aliases 是次要行；
  // 命中三计数与 strength 同记忆墙一样不抢标题的位置。
  const renderCard = (e) => {
    const aliases = Array.isArray(e.aliases) ? e.aliases : []
    const armed = deleteArmed === e.id
    const selection = chosenIds()
    const hits = e.hitCounts && typeof e.hitCounts === 'object' ? e.hitCounts : {}
    const hitsTitle = t('lexiconHitsDetail')
      .split('{candidate}').join(String(Number(hits.candidate) || 0))
      .split('{injection}').join(String(Number(hits.injection) || 0))
      .split('{query}').join(String(Number(hits.query) || 0))
    // 聚合视图里标注词条来自哪一本（编辑抽屉头部也用同一个 helper）。
    const bookLabel = bookLabelOf(e)
    return h('div', {
      key: e.id,
      style: { ...S.item, display: 'flex', flexDirection: 'column', gap: 7, minHeight: 150, ...(multi && selection.has(e.id) ? { outline: '2px solid ' + V.accent, outlineOffset: -2 } : {}) },
    },
    h('div', { style: { display: 'flex', gap: 7, alignItems: 'center', flexWrap: 'wrap' } },
      multi ? h('input', { type: 'checkbox', checked: selection.has(e.id), 'aria-label': e.term || e.id, onChange: () => toggleSelect(e.id), style: { margin: 0, accentColor: V.accent, flexShrink: 0 } }) : null,
      h('strong', { style: { fontSize: 15, fontWeight: 650, lineHeight: 1.3, overflowWrap: 'anywhere', flex: '1 1 120px' } }, e.term || e.id),
      h(Tag, null, enumText(t, LEXICON_KIND_LABELS, e.kind)),
      !domain ? h(Tag, { title: t('wallDomainHint') }, domainText(t, e.domain || (bookOf(e) === GLOBAL_LEXICON_ID ? 'unknown' : 'general'))) : null,
      isAllLib && bookLabel ? h(Tag, null, bookLabel) : null,
      e.sensitivity === 'sensitive' ? h(Tag, { tone: 'warn' }, t('lexiconSensitive')) : null),
    h('p', { style: { margin: 0, fontSize: 12.5, lineHeight: 1.55, overflowWrap: 'anywhere', display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden' } },
      clipText(e.meaning, 120) || '—'),
    e.usage ? h('div', { style: { ...S.muted, overflowWrap: 'anywhere' } }, `${t('lexiconCardUsage')} · ${clipText(e.usage, 80)}`) : null,
    aliases.length ? h('div', { style: { ...S.muted, overflowWrap: 'anywhere' } }, `${t('lexiconCardAliases')} · ${aliases.slice(0, 4).join(', ')}`) : null,
    h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginTop: 'auto' } },
      h('span', { style: S.muted, title: hitsTitle }, `⌁ ${hitsTotal(e)}`),
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flex: '1 1 90px', minWidth: 70 } },
        h(Bar, { value: e.strength ?? 0, title: `${t('lexiconStrength')} ${Math.round((Number(e.strength) || 0) * 100)}%` })),
      e.sourceMemoryId ? h(Button, {
        style: { ...S.ghost, padding: '1px 7px', flexShrink: 0 },
        title: t('lexiconSourceMemory'),
        onClick: () => onFocusMemory?.({ id: e.sourceMemoryId, libraryId: isAllLib ? (e.libraryId === GLOBAL_LEXICON_ID ? null : e.libraryId) : (isGlobalLib ? null : activeLib), title: e.term || e.id, at: Date.now() }),
      }, t('lexiconSourceMemory')) : null),
    h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' } },
      h(Button, { style: { ...S.ghost, padding: '2px 9px' }, disabled: busy, onClick: () => { setDeleteArmed(''); setArmedBulk(''); toggleEdit(e) } }, t('lexiconEdit')),
      // 归档 / 恢复是一击可逆动作；删除才要两段确认。
      h(Button, { style: { ...S.ghost, padding: '2px 9px' }, disabled: busy, onClick: () => void setLifecycle(e, status === 'archived' ? 'restore' : 'archive') },
        status === 'archived' ? t('lexiconRestore') : t('lexiconArchive')),
      armed
        ? h(React.Fragment, null,
          h(Button, { style: { ...S.ghost, color: V.danger, borderColor: V.danger, padding: '2px 9px' }, disabled: busy, onClick: () => void deleteTerm(e) }, t('confirmDelete')),
          h(Button, { style: { ...S.ghost, padding: '2px 9px' }, disabled: busy, onClick: () => setDeleteArmed('') }, t('cancelDelete')))
        : h(Button, { style: { ...S.ghost, color: V.danger, padding: '2px 9px' }, disabled: busy, title: t('lexiconDeleteHint'), onClick: () => { setArmedBulk(''); setDeleteArmed(e.id) } }, t('lexiconDelete'))))
  }
  const selectedRows = items.filter((e) => chosenIds().has(e.id))
  const multiBar = multi
    ? (() => {
      const action = status === 'archived' ? 'restore' : 'archive'
      const actionLabel = action === 'archive' ? t('lexiconArchive') : t('lexiconRestore')
      const actionCount = selectedRows.filter((e) => (e.status || 'active') === (action === 'archive' ? 'active' : 'archived')).length
      const bulkButton = (value, label, count, danger) => {
        const targetKey = JSON.stringify([value, selectedRows.map(e => [bookOf(e), e.id, e.status])])
        const armed = armedBulk === targetKey
        return h(Button, {
          style: { ...S.ghost, ...(danger ? { color: V.danger } : {}), ...(armed ? { borderColor: danger ? V.danger : V.accent } : {}) },
          disabled: busy || count === 0,
          title: value === 'delete' ? t('lexiconDeleteHint') : undefined,
          onClick: () => {
            setDeleteArmed('')
            if (!armed) { setArmedBulk(targetKey); return }
            setArmedBulk('')
            void bulkApply(value)
          },
        }, (armed ? (value === 'delete' ? t('confirmDelete') : t('confirmAction')) : label) + ` (${count})`)
      }
      return h('div', { className: 'dshm-graph-tools', role: 'toolbar', 'aria-label': t('multiSelect') },
        h('span', { style: S.muted }, t('wallSelected').replace('{n}', String(selectedRows.length))),
        h(Button, { style: S.ghost, disabled: selectedRows.length === items.length, onClick: () => setSelectedIds(new Set(items.map((e) => e.id))) }, t('wallSelectAll')),
        h(Button, { style: S.ghost, disabled: selectedRows.length === 0, onClick: () => resetSelection() }, t('wallClearSelection')),
        // 批量归档/恢复/删除都是两段确认：第一次点只是 arm 当前动作。
        bulkButton(action, actionLabel, actionCount, false),
        bulkButton('delete', t('lexiconDelete'), selectedRows.length, true),
        armedBulk ? h(Button, { style: S.ghost, disabled: busy, onClick: () => setArmedBulk('') }, t('cancelDelete')) : null,
        h(Button, { style: S.ghost, onClick: exitMulti }, t('wallMultiExit')))
    })()
    : null
  const pager = h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginTop: 10 } },
    h(Button, { style: S.ghost, disabled: busy || Boolean(editingId) || (data?.page || 1) <= 1, onClick: () => setPage(Math.max(1, (data?.page || 1) - 1)) }, t('lexiconPrev')),
    h('span', { style: S.muted }, t('lexiconPageOf').split('{page}').join(String(data?.page || 1)).split('{pages}').join(String(data?.pages || 1))),
    h(Button, { style: S.ghost, disabled: busy || Boolean(editingId) || (data?.page || 1) >= (data?.pages || 1), onClick: () => setPage((data?.page || 1) + 1) }, t('lexiconNext')),
    busy ? h('span', { style: S.muted }, t('loading')) : null)

  return h(React.Fragment, null,
    h(Section, {
      title: t('lexiconScope'),
      desc: t('descLexicon'),
      icon: GlyphStack,
      right: h(Button, { style: S.ghost, onClick: () => { setPage(1); resetTransient(); return load() }, disabled: busy }, t('refresh')),
    },
    h('div', { className: 'dshm-field dshm-field-wide', style: S.row },
      h('span', { className: 'dshm-field-label', style: S.label }, t('currentLibrary')),
      h('select', {
        // value 用 activeLib 而不是 libraryId：没选过也要显示真正在看的这一本
        // （没有私有库时就是全局词典），否则选择器和数据会各说各话。
        style: { ...S.input, flex: 1 }, value: activeLib,
        title: isAllLib ? t('lexiconAllScope') : isGlobalLib ? t('lexiconGlobalScope') : (libraries.find((lib) => lib.id === activeLib)?.scopeKey || t('currentLibrary')),
        onChange: (e) => changeLibrary(e.target.value),
      },
      // 「全部词典」是跨库聚合视图，与全局词典一样不是私有库；宿主拒绝多库读时禁用。
      h('option', { value: ALL_LEXICON_ID, disabled: allBlocked }, t('lexiconAllScope')),
      h('option', { value: GLOBAL_LEXICON_ID }, t('lexiconGlobalScope')),
      libraries.map((lib) => h('option', { key: lib.id, value: lib.id }, libraryOptionLabel(lib, libraries))))),
    // 口径说明（样式与记忆设置页的开关说明同一款）：浏览只看一本，注入与模型检索
    // 按召回作用域合并——不解释清楚，用户会以为「跨库了却没看见别的库的词」。
    h('div', { className: 'dshm-settings-note', style: { ...S.muted, marginTop: 6, lineHeight: 1.55 } },
      isAllLib ? t('lexiconAllHint') : isGlobalLib ? t('lexiconGlobalHint') : t('lexiconBrowseScopeHint')),
    libraries.length === 0 ? h('div', { style: { ...S.muted, marginTop: 4 } }, t('lexiconNoLibrary')) : null,
    h(React.Fragment, null, statusTabs, countsRow, filterRow, multiBar, newForm,
        error && typeof error === 'string' ? h('div', { className: 'dshm-error', role: 'alert' }, error) : null,
        notice && typeof notice === 'string' ? h('div', { style: { ...S.muted, marginTop: 6, color: V.accent } }, notice) : null,
        items.length === 0
          ? h(Empty, null, query || kind || domain ? t('lexiconNoMatch')
            : status === 'archived' ? t('lexiconArchivedEmpty') : t('lexiconEmpty'))
          : h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(280px, 100%), 1fr))', gap: 10, marginTop: 10 } }, items.map(renderCard)),
        pager)),
    editDrawer)
}


export {
  LEXICON_KIND_LABELS,
  LEXICON_TAB_LABELS,
  GLOBAL_LEXICON_ID,
  ALL_LEXICON_ID,
  EMPTY_LEXICON_DRAFT,
  LexiconPanel,
}
