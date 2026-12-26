import { React } from '../react.js'
import { h } from '../constants.js'
import { S } from '../theme.js'
import { libraryOptionLabel } from '../session-scope.js'
import { ActivityBars, Button, Empty, GlyphChart, GlyphGauge, GlyphLayers, GlyphSearch, HitScatter, Section, Tag } from '../ui-primitives.js'

function SettingsStatsSection({
  t, state, statsLibId, setStatsLibId, statsBusy, setStatsBusy, loadStatsFor, statsData, call, notifyMemoryWrite, setError,
}) {
  const archiveStale = async (id) => {
    if (!statsLibId) return
    setStatsBusy(true)
    try {
      await call('archiveMemory', { libraryId: statsLibId, id })
      notifyMemoryWrite('memory', statsLibId)
      await loadStatsFor(statsLibId)
    } catch (e) { setError(String(e?.message || e)) } finally { setStatsBusy(false) }
  }

  const statCell = (key, label, value, hint) => h('div', { key, className: 'dshm-stat' },
    h('div', { className: 'dshm-stat-v' }, String(value)),
    h('div', { className: 'dshm-stat-k' }, label),
    hint ? h('div', { className: 'dshm-stat-note' }, hint) : null)

  // Empty libraries must render zeros, not NaN or a blank chart: every number
  // below comes from the server's zero-filled series, and Math.max(...[]) is -Infinity.
  const statsShown = statsData && (statsData.libraryId === statsLibId) ? statsData : null
  return h(React.Fragment, null,
    h(Section, {
      title: t('statsScope'),
      icon: GlyphChart,
      right: h(Button, {
        onClick: () => { if (statsLibId) void loadStatsFor(statsLibId) },
        disabled: statsBusy || !statsLibId,
        style: S.ghost,
      }, t('refresh')),
    },
    h('div', { className: 'dshm-field dshm-field-wide', style: S.row },
      h('span', { className: 'dshm-field-label', style: S.label }, t('currentLibrary')),
      h('select', {
        style: { ...S.input, flex: 1 },
        value: statsLibId,
        title: (state.libraries || []).find((lib) => lib.id === statsLibId)?.scopeKey || t('currentLibrary'),
        onChange: (e) => setStatsLibId(e.target.value),
      }, (state.libraries || []).map((l) => h('option', { key: l.id, value: l.id }, libraryOptionLabel(l, state.libraries || []))))),
    !statsLibId
      ? h(Empty, null, t('statsNoLibrary'))
      : !statsShown
        ? h(Empty, null, statsBusy ? t('loading') : t('statsNoLibrary'))
        : statsShown.available === false
          ? h(Empty, null, t('statsUnavailable'))
          : h(React.Fragment, null,
            h('div', { className: 'dshm-muted', style: { marginTop: 8 } },
              t('statsWindow').split('{days}').join(String(statsShown.windowDays ?? 30))),
            h('div', { className: 'dshm-stats-row' },
              statCell('written', t('statsWritten'), statsShown.totals?.written ?? 0),
              statCell('injected', t('statsInjected'), statsShown.totals?.injected ?? 0),
              statCell('recalled', t('statsRecalled'), statsShown.totals?.recalled ?? 0),
              statCell('archived', t('statsArchived'), statsShown.totals?.archived ?? 0)))),

    h(Section, { title: t('statsActivity'), desc: t('statsActivityHint'), icon: GlyphChart },
      statsShown && statsShown.available !== false
        ? h(ActivityBars, { days: statsShown.days, label: t('statsActivity'), emptyLabel: t('statsActivityEmpty') })
        : h(Empty, null, t('statsUnavailable'))),

    h(Section, { title: t('statsDistribution'), desc: t('statsDistributionHint'), icon: GlyphSearch },
      statsShown && statsShown.available !== false && (Array.isArray(statsShown.distribution) && statsShown.distribution.length > 0)
        ? (statsShown.distribution.some((point) => point.injectCount > 0)
          ? h(React.Fragment, null,
            h(HitScatter, { points: statsShown.distribution, label: t('statsDistribution') }),
            h('div', { className: 'dshm-muted', style: { marginTop: 6 } },
              t('statsShown').split('{shown}').join(String(statsShown.distribution.length))
                .split('{total}').join(String(statsShown.distributionTotal))))
          : h(Empty, null, t('statsScatterIdle')))
        : h(Empty, null, t('statsDistributionEmpty'))),

    h(Section, { title: t('statsHealth'), icon: GlyphLayers },
      statsShown && statsShown.available !== false
        ? h(React.Fragment, null,
          h('div', { className: 'dshm-stats-row' },
            statCell('active', t('statsActive'), statsShown.health?.active ?? 0),
            statCell('marginalized', t('marginalizedTag'), statsShown.health?.marginalized ?? 0),
            statCell('archived', t('stArchived'), statsShown.health?.archived ?? 0),
            statCell('pending', t('stPendingReview'), statsShown.health?.pendingReview ?? 0),
            statCell('strength', t('statsAvgStrength'), statsShown.health?.avgStrength ?? 0)),
          h('div', { className: 'dshm-subhead' }, t('statsStale')),
          (!Array.isArray(statsShown.stale) || statsShown.stale.length === 0)
            ? h(Empty, null, t('statsStaleEmpty'))
            : h('div', { style: S.list }, (statsShown.stale || []).map((row) => h('div', {
              key: row.id,
              style: { ...S.item, display: 'flex', alignItems: 'center', gap: 10 },
            },
            h('div', { style: { minWidth: 0, flex: 1 } },
              h('div', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, row.title || row.id),
              h('div', { style: S.muted },
                row.daysSinceTouch === 0
                  ? t('statsStaleToday')
                  : t('statsStaleDays').split('{days}').join(String(row.daysSinceTouch)))),
            h(Button, { onClick: () => void archiveStale(row.id), disabled: statsBusy, style: S.ghost }, t('archive'))))))
        : h(Empty, null, t('statsUnavailable'))),

    h(Section, { title: t('statsRatio'), desc: t('statsRatioHint'), icon: GlyphGauge },
      statsShown && statsShown.available !== false
        ? h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' } },
          h('div', { className: 'dshm-stat-v', style: { fontSize: 26 } },
            `${statsShown.ratio?.written ?? 0} : ${statsShown.ratio?.injected ?? 0}`),
          (statsShown.ratio?.written ?? 0) > (statsShown.ratio?.injected ?? 0)
            ? h(Tag, { tone: 'warn' }, t('statsRatioBusy'))
            : null,
          h('span', { style: S.muted },
            t('statsWindow').split('{days}').join(String(statsShown.ratio?.windowDays ?? statsShown.windowDays ?? 30))))
        : h(Empty, null, t('statsUnavailable'))))
}

export { SettingsStatsSection }
