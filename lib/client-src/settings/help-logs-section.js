import { React } from '../react.js'
import { h } from '../constants.js'
import { S, V } from '../theme.js'
import { Button, Empty, GlyphFolder, GlyphGauge, GlyphGlobe, GlyphLayers, GlyphQuestion, GlyphSliders, GlyphStack, GlyphText, Section, Tag, logMessageClass, logRowClass, logRowState } from '../ui-primitives.js'

function settingsHelpPage({
  t, helpStep, setHelpStep, setPage, PAGE, helpReportText, setHelpReportText,
  copyText, call, setNotice, setError,
}) {
  const helpStepTargets = [
    { key: 'helpStep1', to: PAGE.libraries },
    { key: 'helpStep2', to: null }, // 绑定发生在会话侧，页面里只能给文案指引
    { key: 'helpStep3', to: PAGE.settings },
    { key: 'helpStep4', to: PAGE.memories },
    { key: 'helpStep5', to: PAGE.lexicon },
    { key: 'helpStep6', to: PAGE.connection },
    { key: 'helpStep7', to: PAGE.graph },
  ]
  const helpStepIndex = Math.max(0, helpStepTargets.findIndex(step => step.key === helpStep))
  const helpLesson = helpStepTargets[helpStepIndex]
  const helpTopics = ['helpScopes', 'helpTitleCards', 'helpArchiveDelete', 'helpVector', 'helpAutoLink', 'helpLabels', 'helpSidebar', 'helpFaq']
  const helpTopic = (key, content) => h('div', { key, 'data-help-topic': key }, content)
  const copyDiagnostics = async () => {
    setHelpReportText('')
    try {
      const report = await call('getDiagnosticReport', { limit: 100 })
      if (report?.redacted !== true || typeof report.text !== 'string' || !report.text) throw new Error(t('diagReportUnavailable'))
      const ok = await copyText(report.text)
      if (!ok) setHelpReportText(report.text)
      setNotice(ok ? t('copied') : t('copyFailed'))
    } catch (failure) { setError(String(failure?.message || failure)) }
  }
  // 教程状态与记忆设置分开；主题索引在页内滚动，不改独立页的 hash 路由。
  const helpPara = key => h('p', { style: { ...S.muted, margin: '0 0 6px', fontSize: 12.5, lineHeight: 1.7 } }, t(key))
  const helpBullets = keys => h('ul', {
    style: { margin: '0 0 6px', padding: '0 0 0 18px', fontSize: 12.5, lineHeight: 1.7 },
  }, keys.map(key => h('li', { key, style: { marginBottom: 3 } }, t(key))))
  const helpCell = { borderBottom: `1px solid ${V.borderSoft}`, padding: '6px 8px', textAlign: 'left', verticalAlign: 'top' }
  const helpTable = rows => h('table', {
    'data-help-table': 'labels',
    style: { width: '100%', borderCollapse: 'collapse', fontSize: 12, lineHeight: 1.6 },
  },
  h('thead', null, h('tr', null,
    h('th', { style: { ...helpCell, fontWeight: 600, whiteSpace: 'nowrap' } }, t('helpLabelColLabel')),
    h('th', { style: { ...helpCell, fontWeight: 600 } }, t('helpLabelColMeaning')))),
  h('tbody', null, rows.map(([label, meaning, rowKey]) => h('tr', { key: rowKey, 'data-help-row': rowKey },
    h('td', { style: { ...helpCell, overflowWrap: 'anywhere', fontFamily: 'var(--dshm-mono)' } }, label),
    h('td', { style: { ...helpCell, overflowWrap: 'anywhere' } }, meaning)))))
  const helpLabelRows = [
    [t('helpLabelSource'), t('helpLabelSourceMeaning'), 'helpLabelSource'],
    [t('helpLabelLayer'), t('helpLabelLayerMeaning'), 'helpLabelLayer'],
    [t('helpLabelOpenLoop'), t('helpLabelOpenLoopMeaning'), 'helpLabelOpenLoop'],
    [t('helpLabelMarginalized'), t('helpLabelMarginalizedMeaning'), 'helpLabelMarginalized'],
    [t('helpLabelDate'), t('helpLabelDateMeaning'), 'helpLabelDate'],
    [t('helpLabelAttachment'), t('helpLabelAttachmentMeaning'), 'helpLabelAttachment'],
    [t('helpLabelVector'), t('helpLabelVectorMeaning'), 'helpLabelVector'],
    [t('helpLabelReviewRisk'), t('helpLabelReviewRiskMeaning'), 'helpLabelReviewRisk'],
    [t('helpLabelLexicon'), t('helpLabelLexiconMeaning'), 'helpLabelLexicon'],
  ]
  return h(React.Fragment, null,
    h(Section, { title: t('helpQuickStart'), desc: t('helpTutorialDesc'), icon: GlyphLayers },
      h('div', { className: 'dshm-help-guide' },
        h('ol', { className: 'dshm-help-steps', 'aria-label': t('helpTutorialSteps') },
          helpStepTargets.map((step, index) => h('li', { key: step.key },
            h('button', { type: 'button', 'aria-current': step.key === helpLesson.key ? 'step' : undefined,
              'aria-controls': 'dshm-help-lesson', title: t(step.key + 'Title'), onClick: () => setHelpStep(step.key) },
            h('span', { className: 'dshm-help-number', 'aria-hidden': true }, String(index + 1)), t(step.key + 'Title'))))),
        h('article', { className: 'dshm-help-lesson', id: 'dshm-help-lesson', 'aria-live': 'polite', 'aria-atomic': true },
          h('div', { className: 'dshm-help-progress' }, `${t('helpTutorialProgress')} ${helpStepIndex + 1} / ${helpStepTargets.length}`),
          h('h3', null, t(helpLesson.key + 'Title')),
          h('p', { 'data-help-action': helpLesson.key }, t(helpLesson.key)),
          h('dl', null,
            h('dt', null, t('helpTutorialExpected')), h('dd', null, t(helpLesson.key + 'Expected')),
            h('dt', null, t('helpTutorialTrouble')), h('dd', null, t(helpLesson.key + 'Trouble'))),
          h('div', { className: 'dshm-help-actions' },
            helpLesson.to !== null ? h(Button, { primary: true, onClick: () => setPage(helpLesson.to) }, t('helpGoTo')) : null,
            h(Button, { onClick: () => setPage(PAGE.diagnostics) }, t('helpTutorialDiagnose'))),
          h('div', { className: 'dshm-help-actions' },
            h(Button, { disabled: helpStepIndex === 0, onClick: () => setHelpStep(helpStepTargets[Math.max(0, helpStepIndex - 1)].key) }, t('helpTutorialPrevious')),
            h(Button, { disabled: helpStepIndex === helpStepTargets.length - 1, onClick: () => setHelpStep(helpStepTargets[Math.min(helpStepTargets.length - 1, helpStepIndex + 1)].key) }, t('helpTutorialNext')))))),
    h(Section, { title: t('helpTutorialReference'), desc: t('helpTutorialReferenceHint'), icon: GlyphQuestion },
      h('nav', { className: 'dshm-help-topics', 'aria-label': t('helpTutorialReference') }, helpTopics.map(key =>
        h('button', { key, type: 'button', onClick: () => document.querySelector(`[data-help-topic="${key}"]`)?.scrollIntoView?.({ block: 'start', behavior: 'auto' }) }, t(key))))),
    helpTopic('helpScopes', h(Section, { title: t('helpScopes'), desc: t('helpScopesDesc'), icon: GlyphFolder },
      helpPara('helpScopesChain'),
      h('div', { style: S.row }, ['useLibrary', 'useGlobal', 'effectiveScope'].map(key => h(Tag, { key, tone: 'info' }, key))),
      helpPara('helpScopesPrivate'),
      helpPara('helpScopesGlobal'),
      helpPara('helpScopesWhere'),
      h('div', { style: { ...S.muted, margin: '8px 0 4px', fontWeight: 600 } }, t('helpScopesPitfallsTitle')),
      helpBullets(['helpScopesPitfall1', 'helpScopesPitfall2', 'helpScopesPitfall3']))),
    helpTopic('helpTitleCards', h(Section, { title: t('helpTitleCards'), icon: GlyphLayers },
      helpPara('helpTitleCardsBody'),
      helpPara('helpTitleCardsRecall'),
      helpPara('helpTitleCardsRule'))),
    helpTopic('helpArchiveDelete', h(Section, { title: t('helpArchiveDelete'), icon: GlyphStack },
      helpBullets(['helpArchiveDeleteArchive', 'helpArchiveDeleteDelete', 'helpArchiveDeleteLexicon',
        'helpArchiveDeleteAbsorb', 'helpArchiveDeleteSessionGone']))),
    helpTopic('helpVector', h(Section, { title: t('helpVector'), icon: GlyphGauge },
      helpPara('helpVectorSetup'),
      helpPara('helpVectorCount'),
      helpPara('helpVectorFallback'),
      helpPara('helpVectorRebuild'))),
    helpTopic('helpAutoLink', h(Section, { title: t('helpAutoLink'), icon: GlyphGlobe },
      helpPara('helpAutoLinkRule'),
      h('div', { style: S.row }, h(Tag, { tone: 'info' }, 'source=auto'), h(Tag, null, 'memu_private_link_suggest')),
      helpPara('helpAutoLinkHub'),
      helpPara('helpAutoLinkWorker'),
      helpPara('helpAutoLinkSafety'))),
    helpTopic('helpLabels', h(Section, { title: t('helpLabels'), desc: t('helpLabelsDesc'), icon: GlyphText },
      helpTable(helpLabelRows))),
    helpTopic('helpSidebar', h(Section, { title: t('helpSidebar'), desc: t('helpSidebarDesc'), icon: GlyphSliders },
      helpBullets(['helpSidebarAlerts', 'helpSidebarReview', 'helpSidebarRunLog',
        'helpSidebarReviewMode', 'helpSidebarFirstRun', 'helpSidebarFallback', 'helpSidebarScope']))),
    helpTopic('helpFaq', h(Section, { title: t('helpFaq'), icon: GlyphQuestion },
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map(n => h('details', { key: 'helpFaq' + n, style: { margin: '0 0 8px' } },
        h('summary', { style: { cursor: 'pointer', fontSize: 12.5, fontWeight: 600, lineHeight: 1.5 } }, t('helpFaq' + n)),
        h('div', { style: { ...S.muted, marginTop: 5, fontSize: 12, lineHeight: 1.7 } }, t('helpFaq' + n + 'A')))))),
    h(Section, { title: t('helpFeedback'), icon: GlyphGlobe },
      h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
        h(Button, {
          primary: true,
          title: t('helpOpenIssue'),
          onClick: () => { try { window.open('https://github.com/Tkingxiao/dsh-memu-memory/issues/new', '_blank') } catch {} },
        }, t('helpOpenIssue')),
        h(Button, { style: S.ghost, onClick: () => { void copyDiagnostics() } }, t('helpCopyDiagnostics')),
        h(Button, {
          style: S.ghost,
          title: t('helpDocs'),
          onClick: () => { try { window.open('https://github.com/Tkingxiao/dsh-memu-memory#readme', '_blank') } catch {} },
        }, t('helpDocs'))),
      helpReportText ? renderReportTextArea(t, helpReportText) : null))
}

function settingsLogsPage({
  t, logRows, logKind, setLogKind, logQueryInput, setLogQueryInput, logQuery, setLogQuery,
  logBusy, logStats, logNotice, setLogNotice, copyText, broadcastMemoryWrite, call, loadLogs,
  setBrowseLibId, setPage, browserPage, openBrowser,
}) {
  const downloadLogs = () => {
    try {
      const blob = new Blob([logRows.map(row => JSON.stringify(row)).join('\n')], { type: 'application/x-ndjson' })
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = `dsh-memu-activity-${new Date().toISOString().slice(0, 10)}.jsonl`
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (error) { setLogNotice(String(error?.message || error)) }
  }
  const LOG_KIND_LABELS = {
    recall: t('logKindRecall'), write: t('logKindWrite'), consolidate: t('logKindConsolidate'),
    curate: t('logKindCurate'), vector: t('logKindVector'), error: t('logKindError'), system: t('logKindSystem'), check: t('logKindCheck'),
    wake: t('logKindWake'),
  }
  return h(React.Fragment, null,
    h(Section, {
      title: t('pageLogs'),
      desc: t('descLogs'),
      right: h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
        h(Button, {
          style: S.ghost,
          onClick: async () => {
            const ok = await copyText(logRows.map(row => JSON.stringify(row)).join('\n'))
            setLogNotice(ok ? t('copied') : t('copyFailed'))
          },
        }, t('logCopyAll')),
        h(Button, { style: S.ghost, onClick: downloadLogs }, t('logDownload')),
        h(Button, {
          style: S.ghost,
          onClick: async () => {
            try {
              await call('clearActivityLog', { confirmed: true })
              // 跨面板即时生效：侧边栏的整理提醒不用等下一个 20s 轮询。
              broadcastMemoryWrite('logs-cleared')
              await loadLogs()
            } catch (error) { setLogNotice(String(error?.message || error)) }
          },
        }, t('logClear'))),
    },
    h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 10 } },
      h('select', {
        style: S.input,
        'aria-label': t('pageLogs'),
        value: logKind,
        onChange: (event) => setLogKind(event.target.value),
      },
      h('option', { value: '' }, t('logAllKinds')),
      ['recall', 'write', 'consolidate', 'curate', 'vector', 'error', 'check', 'wake'].map(kind => h('option', { key: kind, value: kind }, LOG_KIND_LABELS[kind]))),
      h('input', {
        style: S.input,
        value: logQueryInput,
        placeholder: t('logSearch'),
        'aria-label': t('logSearch'),
        onChange: (event) => setLogQueryInput(event.target.value),
        onKeyDown: (event) => { if (event.key === 'Enter') setLogQuery(logQueryInput) },
      }),
      h(Button, { onClick: () => { if (logQueryInput === logQuery) void loadLogs(); else setLogQuery(logQueryInput) }, disabled: logBusy }, t('logRefresh'))),
    logStats
      ? h('div', { style: S.muted }, `${logStats.total} / ${logStats.capped} · ${Math.max(1, Math.round((logStats.bytes || 0) / 1024))} KB`)
      : null,
    logNotice ? h('div', { style: { ...S.muted, marginTop: 6, color: V.accent } }, logNotice) : null,
    logRows.length === 0
      ? h(Empty, null, t('logEmpty'))
      : h('div', { style: S.list }, logRows.map(row => h('div', { key: row.id, style: S.item, className: logRowClass(row) },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center' } },
          h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', minWidth: 0, flexWrap: 'wrap' } },
            h(Tag, null, LOG_KIND_LABELS[row.kind] || row.kind),
            logRowState(row) === 'failed' ? h(Tag, { tone: 'danger', title: t('logStateFailedHint') }, t('logStateFailed')) : null,
            logRowState(row) === 'degraded' ? h(Tag, { tone: 'warn', title: t('logDegradedHint') }, t('logDegraded')) : null,
            h('span', { style: S.muted }, new Date(row.at).toLocaleString()),
            // 整理/提炼日志挂上会话标题与文件夹名，裸 id 只做回退：日志页要回答
            // "这是哪个对话、哪个库"，光靠 sessionId 后 10 位查不动。
            row.sessionTitle
              ? h('span', { style: { fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 260 }, title: row.sessionId || '' }, row.sessionTitle)
              : row.sessionId ? h('span', { style: S.muted }, row.sessionId.slice(-10)) : null,
            row.libraryName
              ? h(Tag, null, row.libraryName)
              : row.libraryId ? h('span', { style: S.muted }, row.libraryId) : null),
          h('div', { style: { display: 'flex', gap: 6, flexShrink: 0 } },
            row.libraryId ? h(Button, {
              style: S.ghost,
              // 纠错入口：从日志直接回到这条记忆所在的库，按 id 搜到它再改。
              onClick: () => { setBrowseLibId(row.libraryId); setPage(browserPage); void openBrowser(row.libraryId) },
            }, t('logLocate')) : null,
            h(Button, {
              style: S.ghost,
              onClick: async () => {
                const ok = await copyText(JSON.stringify(row, null, 2))
                setLogNotice(ok ? t('copied') : t('copyFailed'))
              },
            }, t('logCopyOne')))),
        h('div', { className: logMessageClass(row), style: { marginTop: 4, whiteSpace: 'pre-wrap' } }, row.message),
        Array.isArray(row.refs) && row.refs.length
          ? h('div', { style: { ...S.muted, marginTop: 4 } }, row.refs.join(' · '))
          : null,
        row.detail
          ? h('pre', { style: { ...S.muted, margin: '6px 0 0', fontSize: 11, whiteSpace: 'pre-wrap', wordBreak: 'break-all' } }, JSON.stringify(row.detail).slice(0, 600))
          : null)))))
}

function SettingsHelpLogsSection(props) {
  return props.mode === 'logs' ? settingsLogsPage(props) : settingsHelpPage(props)
}

const renderReportTextArea = (t, text) => h('div', { 'data-report-fallback': true },
  h('p', { className: 'dshm-diag-note' }, t('diagReportFallback')),
  h('textarea', { readOnly: true, rows: 5, 'aria-label': t('diagReportText'), value: text,
    onFocus: event => event.target.select(), style: { ...S.input, width: '100%', boxSizing: 'border-box', userSelect: 'text' } }))

export { SettingsHelpLogsSection, renderReportTextArea }
