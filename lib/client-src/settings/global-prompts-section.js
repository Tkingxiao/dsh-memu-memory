import { React } from '../react.js'
import { h } from '../constants.js'
import { S, V } from '../theme.js'
import { Button, Empty, Field, Section, STATUS_LABELS, Tag, domainText, enumText, sessionLabel } from '../ui-primitives.js'

function settingsGlobalPage({
  t, globalFiles, busy, undoAbsorb, setGlobalStatus, deleteGlobalEntry, removeGlobalLink,
  setWallFocus, setPage, memoriesPage, actionLabel, reviews, loadReviews, resolveReview,
  reviewDrafts, setReviewDrafts, startSelectedCuration, selected, sessions, curationParent,
  curationSelection, setCurationParent, setSelected, job, settings, setSetting,
}) {
  const renderGlobalItem = (f) => {
    // 集合记忆（spec §6.7 UI）：absorbedFrom → 「集合记忆 · N 条来源」Tag +
    // 「撤销合并」两段确认按钮（resolveReview action:'undo-absorb'）。links
    // 只读展示 + 「移除」（resolveReview action:'unlink'），不提供手动全局关联。
    // 生命周期与私有同权：归档/恢复单击，永久删除两段确认（仅已归档条目）。
    const absorbed = Array.isArray(f.absorbedFrom) ? f.absorbedFrom : []
    const links = Array.isArray(f.links) ? f.links : []
    const titleOf = (id) => (globalFiles.find((item) => item.id === id)?.title) || id
    return h('div', { key: f.id, style: S.item },
    h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 8 } },
      h('strong', null, f.title || f.id),
      h('div', { style: { display: 'flex', gap: 6, flexShrink: 0, flexWrap: 'wrap', justifyContent: 'flex-end' } },
        h(Tag, null, domainText(t, f.domain)),
        h(Tag, null, `conf ${f.confidence ?? '?'}`),
        f.status && f.status !== 'active' ? h(Tag, { tone: 'warn' }, enumText(t, STATUS_LABELS, f.status)) : null,
        links.length ? h(Tag, { tone: 'info' }, t('linkCountTag').replace('{n}', String(links.length))) : null,
        absorbed.length ? h(Tag, { tone: 'info' }, t('absorbSourcesTag').replace('{n}', String(absorbed.length))) : null,
        // 撤销合并：两段确认（点一次变为「确认此操作？」，再点才发请求）。
        absorbed.length
          ? h(Button, {
            style: S.ghost,
            title: t('absorbUndo'),
            disabled: busy,
            onClick: () => { void undoAbsorb(f.id) },
          }, actionLabel('undo-absorb:' + f.id, t('absorbUndo')))
          : null,
        f.status === 'archived'
          ? h(Button, { style: S.ghost, disabled: busy, onClick: () => { void setGlobalStatus(f.id, 'active') } }, t('restore'))
          : f.status !== 'pending_review'
            ? h(Button, { style: S.ghost, disabled: busy, onClick: () => { void setGlobalStatus(f.id, 'archived') } }, t('archive'))
            : null,
        f.status === 'archived'
          ? h(Button, {
            style: { ...S.ghost, color: V.danger },
            disabled: busy,
            title: t('browseArchivedHint'),
            onClick: () => { void deleteGlobalEntry(f.id) },
          }, actionLabel('global-delete:' + f.id, t('deleteForever')))
          : null,
        // 查看此记忆：切到 MemU 记忆页的全局块并直接打开对应条目的抽屉。
        h(Button, {
          style: S.ghost,
          title: t('viewMemory'),
          onClick: () => { setWallFocus({ id: f.id, libraryId: null, title: f.title || f.id, at: Date.now() }); setPage(memoriesPage) },
        }, t('viewMemory')))),
    h('div', { style: { ...S.muted, marginTop: 4, whiteSpace: 'pre-wrap' } },
      String(f.content || '').slice(0, 400)),
    links.length
      ? h('div', { style: { ...S.muted, marginTop: 4 } },
        links.slice(0, 8).map((link) => h('div', { key: link.id || (link.to + ':' + link.kind), style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
          h('span', null, `${link.kind || 'related'} · ${titleOf(link.to)}`),
          h(Button, {
            style: { ...S.ghost, padding: '1px 6px' },
            disabled: busy,
            onClick: () => { void removeGlobalLink(link) },
          }, actionLabel('unlink:' + (link.id || ''), t('relationRemove'))))),
        links.length > 8 ? h('div', null, `… +${links.length - 8}`) : null)
      : null
  )
  }

  const renderSessionChoice = (s) => h('label', {
    key: s.id,
    style: { ...S.item, display: 'flex', gap: 8, alignItems: 'flex-start' },
  },
    h('input', {
      type: 'checkbox',
      checked: selected.includes(s.id),
      onChange: (e) => { curationSelection.current = null; setSelected((prev) => e.target.checked ? [...prev, s.id] : prev.filter((id) => id !== s.id)) },
    }),
    h('div', { style: { minWidth: 0 } },
      h('div', null, sessionLabel(s), s.live ? h('span', { style: S.muted }, ' · live') : null),
      h('div', { style: S.muted }, `${s.cwd || '—'} · ${s.agentPreset || 'general'}`))
  )

  const renderReviewItem = (r) => {
    // 集合吸收提案（spec §6.7 UI）：pendingAbsorb → 「集合吸收 · N 条」Tag +
    // 来源标题列表（≤6，从 globalFiles 的 id→标题映射）；accept 恒为 replace
    // （合并稿不能与自己的来源并存，服务端对 coexist 直接抛错），所以隐藏
    // 复核方式选择器；保留 accept/reject，不做批量接受。
    const absorbSources = r.pendingAbsorb && Array.isArray(r.pendingAbsorb.sourceIds) ? r.pendingAbsorb.sourceIds : []
    const titleOf = (id) => {
      const file = (globalFiles || []).find((item) => item.id === id)
      return (file && (file.title || file.id)) || id
    }
    return h('div', { key: r.id, style: S.item },
    h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center' } },
      h('div', { style: { minWidth: 0 } },
        h('strong', null, r.title || r.id),
        h('div', { style: S.row },
          h(Tag, { tone: r.libraryId ? 'info' : undefined }, r.libraryId ? t('reviewScopePrivate') : (r.domain || 'unknown')),
          r.pendingAbsorb ? h(Tag, { tone: 'info' }, t('absorbTag').replace('{n}', String(absorbSources.length + 1))) : null,
          r.reviewReason ? h(Tag, null, `${t('reviewReason')}: ${r.reviewReason}`) : null,
          typeof r.confidence === 'number' ? h(Tag, null, `conf ${r.confidence}`) : null)),
      h('div', { style: { display: 'flex', gap: 6, flexShrink: 0 } },
        h(Button, { onClick: () => resolveReview(r, 'accept'), disabled: busy, primary: true }, t('accept')),
        h(Button, { onClick: () => resolveReview(r, 'reject'), disabled: busy, style: S.ghost }, t('reject')))),
    absorbSources.length
      ? h('div', { style: { ...S.muted, marginTop: 4, lineHeight: 1.6 } },
        absorbSources.slice(0, 6).map((id) => h('div', { key: id }, `· ${titleOf(id)}`)),
        absorbSources.length > 6 ? h('div', null, `… +${absorbSources.length - 6}`) : null)
      : null,
    h('div', { style: { ...S.muted, marginTop: 6, whiteSpace: 'pre-wrap' } }, String(r.content || '').slice(0, 800)),
    // 集合吸收的 accept 固定 replace：不渲染 coexist 选择器。
    !r.pendingAbsorb
      ? h('div', { className: 'dshm-graph-tools' },
        h('select', { title: t('reviewResolution'), value: reviewDrafts[r.id]?.resolution || 'replace',
          onChange: event => setReviewDrafts(previous => ({ ...previous, [r.id]: { ...previous[r.id], resolution: event.target.value } })) },
          h('option', { value: 'replace' }, t('reviewReplace')), h('option', { value: 'coexist' }, t('reviewCoexist'))),
        reviewDrafts[r.id]?.resolution === 'coexist' ? h('input', { placeholder: t('reviewConditions'), value: reviewDrafts[r.id]?.reason || '',
          onChange: event => setReviewDrafts(previous => ({ ...previous, [r.id]: { ...previous[r.id], reason: event.target.value } })) }) : null)
      : null,
    (r.evidence || []).length > 0
      ? h('div', { style: { ...S.muted, marginTop: 6, lineHeight: 1.6 } },
        r.evidence.map((e, i) => h('div', { key: `${r.id}-ev-${i}` }, `· ${e.sessionId}：${String(e.quote || '').slice(0, 160)}`)))
      : null)
  }

  return h(React.Fragment, null,
    h(Section, {
      title: `${t('reviews')} (${reviews.length})`,
      right: h(Button, { onClick: loadReviews, disabled: busy, style: S.ghost }, t('refresh')),
    },
      reviews.length === 0
        ? h(Empty, null, t('reviewsEmpty'))
        : h('div', { style: S.list }, reviews.map(renderReviewItem))),
    h(Section, { title: t('globalMemory'), desc: t('descGlobal') },
      globalFiles.length === 0
        ? h(Empty, null, t('noGlobal'))
        : h('div', { style: S.list }, globalFiles.map(renderGlobalItem))
    ),
    h(Section, {
      title: t('curation'),
      right: h(Button, {
        onClick: startSelectedCuration,
        disabled: busy || selected.length === 0 || !sessions.some((x) => x.id === curationParent && x.live),
        primary: true,
      }, `${t('startCuration')} (${selected.length})`),
    },
      !sessions.some((x) => x.live) ? h('div', { style: S.muted }, t('noLiveSession')) : null,
      h(Field, { label: t('curationExecutor') },
        h('select', { className: 'dshm-setting-input', value: sessions.some((x) => x.id === curationParent && x.live) ? curationParent : '',
          'aria-label': t('curationExecutor'), disabled: !sessions.some((x) => x.live),
          onChange: (e) => { curationSelection.current = null; setCurationParent(e.target.value) } },
          h('option', { value: '' }, t('curationExecutorPick')),
          sessions.filter((x) => x.live).map((s) => h('option', { key: s.id, value: s.id }, sessionLabel(s))))),
      h('p', { className: 'dshm-settings-note' }, t('curationExecutorHint')),
      h('div', { className: 'dshm-settings-note' }, t('curationSources')),
      h('div', { style: { ...S.list, maxHeight: 320, overflow: 'auto', marginTop: 8 } },
        sessions.filter((x) => x.origin !== 'subagent').map(renderSessionChoice)
      ),
      job ? h('div', { style: { ...S.muted, marginTop: 8 } },
        `${job.status}${job.step ? ` · ${job.step}` : ''}`,
        job.error ? h('div', { style: { color: V.danger } }, job.error) : null) : null
    ),
    // 审核模式使用设置页 globalBlock；侧栏对应块只读。
    h(Section, { title: t('curatorReview'), desc: t('descCuratorReview') },
      h(Field, { label: t('curatorReview') },
        h('select', {
          style: S.input,
          value: settings.curatorReviewMode || 'auto',
          onChange: (e) => setSetting('curatorReviewMode', e.target.value),
        },
        h('option', { value: 'auto' }, t('curatorReviewAuto')),
        h('option', { value: 'review-all' }, t('curatorReviewAll')))))
  )
}

function settingsPromptsPage({
  t, prompts, promptScope, setPromptScope, promptPage, setPromptPage, promptDomains, newDomainId,
  setNewDomainId, addDomainPage, removeDomainPage, busy, actionLabel, actionArmed, drafts, setDrafts,
  savePrompt, resetPrompt, resetAllPrompts,
}) {
  const renderPromptItem = (p) => h('div', { key: p.key, style: S.item },
    h('div', { className: 'dshm-prompt-head' },
      h('div', { className: 'dshm-prompt-meta' },
        h('strong', null, p.title || p.key),
        h('div', { style: S.muted }, p.description || ''),
        h('div', { style: S.row },
          h(Tag, null, p.domain ? domainText(t, p.domain) : t('promptGroupGeneral')),
          h(Tag, null, p.source === 'user' ? t('promptCustom') : t('promptDefault')),
          p.inheritedFrom ? h(Tag, null, t('promptInherited')) : null,
          p.defaultUpdated ? h(Tag, null, t('promptUpdated')) : null,
          h('span', { style: S.muted }, `${t('variables')}: ${(p.variables || []).join(', ') || '—'}`))),
      h('div', { className: 'dshm-prompt-actions' },
        h(Button, { onClick: () => savePrompt(p.key), disabled: busy }, t('promptSave')),
        h(Button, { onClick: () => resetPrompt(p.key), disabled: busy }, t('promptReset')))),
    h('textarea', {
      style: { ...S.textarea, marginTop: 8 },
      value: drafts[p.key] ?? p.text ?? '',
      onChange: (e) => setDrafts((prev) => ({ ...prev, [p.key]: e.target.value })),
    }))

  const promptScopeTabs = h('div', { className: 'dshm-nav-list is-row', role: 'tablist', style: { marginBottom: 10 } },
    [['private', t('promptScopePrivate')], ['global', t('promptScopeGlobal')]].map(([value, label]) => h('button', {
      key: value,
      type: 'button',
      role: 'tab',
      'aria-selected': promptScope === value,
      className: `dshm-nav-item${promptScope === value ? ' on' : ''}`,
      onClick: () => setPromptScope(value),
    }, label)))

  const scopedPrompts = prompts.filter((p) => (p.scope || 'private') === promptScope)
  // Pages are a list you pick from, not three hardcoded segments. A page only
  // appears when the current scope actually has prompts for it, so 全局 shows
  // just 通用 (the curator is not domain-layered).
  const pageIds = ['general', ...promptDomains.filter((d) => scopedPrompts.some((p) => p.domain === d))]
  const activePage = pageIds.includes(promptPage) ? promptPage : 'general'
  const pagePrompts = scopedPrompts.filter((p) => (activePage === 'general' ? !p.domain : p.domain === activePage))
  const pageLabel = (id) => (id === 'general' ? t('promptGroupGeneral') : domainText(t, id))

  // One row per type page: the page itself is a tab, the remove control sits
  // outside it. A nested role="button" inside a <button> is not reachable by
  // keyboard and is invalid markup, so the two are siblings.
  const promptPageList = h('div', { className: 'dshm-nav-list dshm-prompt-pages', role: 'tablist' },
    pageIds.map((id) => {
      const removable = id !== 'general' && promptScope === 'private'
      return h('div', {
        key: id,
        style: { display: 'flex', alignItems: 'center', gap: 2 },
      },
      h('button', {
        type: 'button',
        role: 'tab',
        'aria-selected': activePage === id,
        className: `dshm-nav-item${activePage === id ? ' on' : ''}`,
        style: { flex: '1 1 auto', minWidth: 0 },
        onClick: () => setPromptPage(id),
      }, pageLabel(id)),
      removable
        ? h('button', {
          type: 'button',
          className: 'dshm-x',
          title: actionLabel('domain:' + id, t('promptDomainRemove')),
          'aria-label': `${t('promptDomainRemove')} ${pageLabel(id)}`,
          onClick: () => void removeDomainPage(id),
        }, actionArmed === 'domain:' + id ? '?' : '×')
        : null)
    }))

  const promptPageBody = h('div', { className: 'dshm-prompt-body' },
    pagePrompts.length === 0
      ? h(Empty, null, t('promptPageEmpty'))
      : h('div', { style: { ...S.list, gap: 14 } }, pagePrompts.map(renderPromptItem)))

  return h(Section, { title: t('prompts'), desc: t('descPrompts'), right: h(Button, { onClick: resetAllPrompts, disabled: busy, style: S.ghost }, t('promptResetAll')) },
    promptScopeTabs,
    h('div', { className: 'dshm-prompt-layout' },
      h('div', { className: 'dshm-prompt-pages-wrap' },
        promptPageList,
        promptScope === 'private'
          ? h('div', { className: 'dshm-prompt-new' },
            h('input', {
              style: { ...S.input, minWidth: 0, width: 88, padding: '4px 7px', fontSize: 12 },
              placeholder: t('promptDomainNew'),
              value: newDomainId,
              onChange: (e) => setNewDomainId(e.target.value),
              onKeyDown: (e) => { if (e.key === 'Enter') void addDomainPage() },
            }),
            h(Button, { onClick: addDomainPage, disabled: busy || !newDomainId.trim(), style: S.ghost }, '+'))
          : null),
      promptPageBody))
}

function SettingsGlobalPromptsSection(props) {
  return props.mode === 'prompts' ? settingsPromptsPage(props) : settingsGlobalPage(props)
}

export { SettingsGlobalPromptsSection }
