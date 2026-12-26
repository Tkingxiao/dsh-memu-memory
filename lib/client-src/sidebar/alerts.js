import { React } from '../react.js'
import { h } from '../constants.js'
import { S, V } from '../theme.js'
import { Button, Tag } from '../ui-primitives.js'

// 整理提醒：跨会话（不按当前对话过滤），放在记忆设置卡之下、整理记录之上。
// 默认收起只显示最新一条（有失败优先失败），点头部展开成失败/成功两列（各最新 6 条）。
// 失败列带"清除失败记录"：只删 consolidate 且 ok=false 的日志行，成功流水不动。
function ConsolidationAlerts({ feed, t, onJump, onClear }) {
  const [open, setOpen] = React.useState(false)
  if (!feed) return null
  const failures = Array.isArray(feed.failures) ? feed.failures : []
  const successes = Array.isArray(feed.successes) ? feed.successes : []
  if (failures.length === 0 && successes.length === 0) return null
  const shortId = (id) => String(id || '').slice(-8)
  const label = (row) => row.sessionTitle || shortId(row.sessionId)
  const when = (row) => {
    try { return new Date(row.at).toLocaleString([], { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) } catch { return row.at }
  }
  const rowEl = (row, tone) => h('div', { key: row.id, className: 'dshm-consolidation-row' },
    h('div', { className: 'dshm-consolidation-identity' },
      h(Tag, { tone: tone === 'fail' ? 'warn' : undefined }, tone === 'fail' ? t('consolidateFailed') : t('consolidateDone')),
      h('span', { className: 'dshm-consolidation-label', title: label(row) }, label(row))),
    h('div', { className: 'dshm-consolidation-meta' },
      h('span', { className: 'dshm-consolidation-time' }, when(row)),
      tone === 'fail' ? h(Button, {
        style: S.ghost,
        title: t('consolidateJumpHint'),
        onClick: () => onJump(row),
      }, '↗') : null),
    tone === 'fail' && row.message
      ? h('div', { className: 'dshm-consolidation-message', title: row.message }, row.message)
      : null)
  const column = (title, rows, tone) => h('div', { className: 'dshm-consolidation-column' },
    h('div', { className: 'dshm-consolidation-column-head' },
      h('span', { className: tone === 'fail' ? 'dshm-consolidation-failed' : undefined }, title),
      tone === 'fail' && failures.length > 0 ? h(Button, {
        style: S.ghost,
        title: t('consolidateClearHint'),
        onClick: onClear,
      }, t('consolidateClear')) : null),
    rows.length === 0
      ? h('div', { style: S.muted }, '—')
      : h('div', { className: 'dshm-consolidation-rows' }, rows.map(row => rowEl(row, tone))))
  const latest = failures.length > 0 ? failures[0] : successes[0]
  const latestTone = failures.length > 0 ? 'fail' : 'ok'
  const head = h('button', {
    type: 'button',
    'aria-expanded': open,
    title: open ? t('consolidateCollapse') : t('consolidateExpand'),
    onClick: () => setOpen(v => !v),
    className: 'dshm-consolidation-head',
  },
  h('span', { className: 'dshm-consolidation-title' }, t('consolidateFeedTitle')),
  failures.length > 0 ? h(Tag, { tone: 'warn' }, t('consolidateFailedCount').replace('{n}', String(failures.length))) : null,
  h('span', { className: 'dshm-consolidation-toggle' }, open ? t('consolidateCollapse') : t('consolidateExpand')))
  return h('div', { className: 'dshm-consolidation', role: 'status' },
    head,
    open
      ? h('div', { className: 'dshm-consolidation-columns' },
        column(t('consolidateFailedCol'), failures, 'fail'),
        column(t('consolidateOkCol'), successes, 'ok'))
      : h('div', { className: 'dshm-consolidation-latest' }, rowEl(latest, latestTone)))
}

export {
  ConsolidationAlerts,
}
