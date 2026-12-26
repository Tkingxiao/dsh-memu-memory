import { React } from '../react.js'
import { h } from '../constants.js'
import { S, V } from '../theme.js'
import { Button, CommaListInput, Field, INJECT_LABELS, InboundToolsInput, Section, Toggle, enumText } from '../ui-primitives.js'
import { settingsGroup } from './helpers.js'

function SettingsSettingsSection({
  t, settings, forkCatalog, forkCatalogState, forkKeyDraft, setForkKeyDraft,
  forkDiscoverBusy, forkDiscoverNote, forkDiscoverModels, discoverConsolidationModels,
  setSetting, resetSettingsNow, busy, resetArmed, state, integrationBusy, setIntegrationConfirm,
  applyRpProfileNow, actionLabel,
}) {
  // —— 整理 fork 的模型选择（三模式）行 ——————————————————————————————
  // 行随 consolidationModelMode 条件渲染：inherit 只露模式选择；host 露宿主目录的
  // provider/model 两行（目录拿不到就降级成 provider/model 手填，同样写
  // consolidationModel，用户不被卡死）；custom 露接入点四件套（这台宿主确认挂不了
  // custom 时整组降级为一行说明）。curatorModel 是全局提炼的模型，与这里的私有
  // 整理模型是两条路，恒常显示。
  const consolidationMode = settings.consolidationModelMode || 'inherit'
  const consolidationModelValue = String(settings.consolidationModel || '')
  const consolidationSlash = consolidationModelValue.indexOf('/')
  const consolidationProvider = consolidationSlash > 0 ? consolidationModelValue.slice(0, consolidationSlash) : ''
  const consolidationModelId = consolidationSlash > 0 ? consolidationModelValue.slice(consolidationSlash + 1) : ''
  const forkProviders = Array.isArray(forkCatalog?.providers) ? forkCatalog.providers : []
  const forkCatalogReady = forkCatalogState === 'loaded' && forkProviders.length > 0
  const forkProviderIds = forkCatalogReady ? forkProviders.map((p) => String(p?.id || '')).filter(Boolean) : []
  const forkModelEntries = forkCatalogReady ? (forkProviders.find((p) => p?.id === consolidationProvider)?.models || []) : []
  const forkOptionLabel = (item) => (item?.name && item.name !== item.id ? `${item.name} (${item.id})` : String(item?.id || ''))
  // 下拉要能显示当前值：已有 consolidationModel 但不在目录里（宿主 route 下线）时
  // 把当前值补成一个选项，显示与状态不脱节。
  const providerChoices = []
  if (!consolidationProvider) providerChoices.push({ id: '', label: t('consolidationProviderPick') })
  if (consolidationProvider && !forkProviderIds.includes(consolidationProvider)) providerChoices.push({ id: consolidationProvider, label: consolidationProvider })
  for (const id of forkProviderIds) providerChoices.push({ id, label: forkOptionLabel(forkProviders.find((p) => p?.id === id)) })
  const modelChoices = []
  if (!consolidationModelId) modelChoices.push({ id: '', label: t('consolidationModelPick') })
  if (consolidationModelId && !forkModelEntries.some((m) => m?.id === consolidationModelId)) modelChoices.push({ id: consolidationModelId, label: consolidationModelId })
  for (const m of forkModelEntries) modelChoices.push({ id: m.id, label: forkOptionLabel(m) })
  const consolidationModelRows = []
  if (consolidationMode === 'host') {
    if (forkCatalogReady) {
      consolidationModelRows.push(
        h(Field, { key: 'field-model-row-1',  label: t('consolidationHostProvider') },
          h('select', { style: S.input, value: consolidationProvider, onChange: (e) => {
            const provider = e.target.value
            if (!provider) { setSetting('consolidationModel', null); return }
            // 换 provider 顺手选它的第一个模型，避免留下 "<provider>/" 这种
            // 解析不过的中间态；该 provider 没目录时才留半截让用户接着选。
            const first = forkProviders.find((p) => p?.id === provider)?.models?.[0]?.id || ''
            setSetting('consolidationModel', first ? `${provider}/${first}` : `${provider}/`)
          } },
            providerChoices.map((choice) => h('option', { key: choice.id, value: choice.id }, choice.label)))),
        h(Field, { key: 'field-model-row-2',  label: t('consolidationHostModel') },
          h('select', { style: S.input, value: consolidationModelId, onChange: (e) => {
            if (!e.target.value || !consolidationProvider) return
            setSetting('consolidationModel', `${consolidationProvider}/${e.target.value}`)
          } },
            modelChoices.map((choice) => h('option', { key: choice.id, value: choice.id }, choice.label)))),
        h('div', { className: 'dshm-settings-note', style: { ...S.muted, marginTop: 6, lineHeight: 1.55 } }, t('consolidationHostHint')))
    } else {
      consolidationModelRows.push(
        h(Field, { key: 'field-model-row-3',  label: t('consolidationHostModel') },
          h('input', { type: 'text', style: S.input, placeholder: 'provider/model', value: consolidationModelValue,
            onChange: (e) => setSetting('consolidationModel', e.target.value || null) })),
        h('div', { className: 'dshm-settings-note', style: { ...S.muted, marginTop: 6, lineHeight: 1.55 } },
          forkCatalogState === 'loading' ? t('consolidationCatalogLoading') : t('consolidationCatalogDegraded')))
    }
  }
  if (consolidationMode === 'custom') {
    if (forkCatalog && forkCatalog.customAvailable === false) {
      consolidationModelRows.push(h('div', { className: 'dshm-settings-note', style: { ...S.muted, marginTop: 6, lineHeight: 1.55 } }, t('consolidationCustomUnavailable')))
    } else {
      const customModelId = String(settings.consolidationCustomModel || '')
      // key 永不回显明文：占位只给「已配置」+ 服务端打码尾 4 位；草稿有输入才写
      // setSetting（留空/删光 = 保留原值，因为后端对空串的语义是清空）。
      const keyConfigured = settings.hasConsolidationCustomApiKey === true || Boolean(String(settings.consolidationCustomApiKey || ''))
      const keyTail = String(settings.consolidationCustomApiKeyTail || '')
      const keyPlaceholder = keyConfigured
        ? t('consolidationKeyKeep') + (keyTail && keyTail !== '****' ? ` ····${keyTail}` : '')
        : t('consolidationKeyEmpty')
      const discovered = Array.isArray(forkDiscoverModels) ? forkDiscoverModels : []
      const customModelChoices = []
      if (!customModelId) customModelChoices.push({ id: '', label: t('consolidationModelPick') })
      if (customModelId && !discovered.some((m) => m?.id === customModelId)) customModelChoices.push({ id: customModelId, label: customModelId })
      for (const m of discovered) customModelChoices.push({ id: m.id, label: forkOptionLabel(m) })
      consolidationModelRows.push(
        h(Field, { key: 'field-model-row-4',  label: t('baseUrl') },
          h('input', { type: 'text', style: S.input, placeholder: 'http://127.0.0.1:8899', value: settings.consolidationCustomBaseURL || '',
            onChange: (e) => setSetting('consolidationCustomBaseURL', e.target.value) })),
        h(Field, { key: 'field-model-row-5',  label: t('apiKey') },
          h('input', { type: 'password', style: S.input, autoComplete: 'new-password', placeholder: keyPlaceholder, value: forkKeyDraft,
            onChange: (e) => { const next = e.target.value; setForkKeyDraft(next); if (next) setSetting('consolidationCustomApiKey', next) } })),
        h(Field, { key: 'field-model-row-6',  label: t('consolidationCustomModel') },
          discovered.length
            ? h('select', { style: S.input, value: customModelId, onChange: (e) => { if (e.target.value) setSetting('consolidationCustomModel', e.target.value) } },
                customModelChoices.map((choice) => h('option', { key: choice.id, value: choice.id }, choice.label)))
            : h('input', { type: 'text', style: S.input, placeholder: 'GLM-5.3-Flash', value: customModelId,
                onChange: (e) => setSetting('consolidationCustomModel', e.target.value) })),
        h(Field, { key: 'field-model-row-7',  label: t('consolidationCustomApiLabel'), controlOnly: true },
          h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', minWidth: 0 } },
            h('select', { style: S.input, value: settings.consolidationCustomApi || 'openai-completions', onChange: (e) => setSetting('consolidationCustomApi', e.target.value) },
              ['openai-completions', 'openai-responses', 'anthropic-messages'].map((v) => h('option', { key: v, value: v }, v))),
            forkCatalog?.discoveryAvailable === true
              ? h(Button, { onClick: discoverConsolidationModels, disabled: forkDiscoverBusy, title: t('consolidationDiscover') },
                forkDiscoverBusy ? t('loading') : t('consolidationDiscover'))
              : null,
            forkDiscoverNote ? h('span', { style: S.muted, role: 'status' }, forkDiscoverNote) : null)),
        h('div', { className: 'dshm-settings-note', style: { ...S.muted, marginTop: 6, lineHeight: 1.55 } }, t('consolidationCustomHint')))
    }
  }

  // —— 后台复核的模型选择 ——————————————————————————————————————————
  // 与整理 fork 的三模式分开：复核只有"跟随主宿主"(空串) 与"指名一个宿主 route"
  // 两种。目录拿不到时降级成 provider/model 手填，不把设置页卡死。
  const reviewModelValue = String(settings.reviewModel || '')
  const reviewSlash = reviewModelValue.indexOf('/')
  const reviewProvider = reviewSlash > 0 ? reviewModelValue.slice(0, reviewSlash) : ''
  const reviewModelId = reviewSlash > 0 ? reviewModelValue.slice(reviewSlash + 1) : ''
  const reviewModelEntries = forkCatalogReady ? (forkProviders.find((p) => p?.id === reviewProvider)?.models || []) : []
  const reviewProviderChoices = [{ id: '', label: t('reviewModelInherit') }]
  if (reviewProvider && !forkProviderIds.includes(reviewProvider)) reviewProviderChoices.push({ id: reviewProvider, label: reviewProvider })
  for (const id of forkProviderIds) reviewProviderChoices.push({ id, label: forkOptionLabel(forkProviders.find((p) => p?.id === id)) })
  const reviewModelChoices = []
  if (reviewModelId && !reviewModelEntries.some((m) => m?.id === reviewModelId)) reviewModelChoices.push({ id: reviewModelId, label: reviewModelId })
  for (const m of reviewModelEntries) reviewModelChoices.push({ id: m.id, label: forkOptionLabel(m) })
  const reviewModelRows = []
  if (forkCatalogReady) {
    reviewModelRows.push(
      h(Field, { key: 'field-model-row-8',  label: t('reviewModel') },
        h('select', { style: S.input, value: reviewProvider, onChange: (e) => {
          const provider = e.target.value
          if (!provider) { setSetting('reviewModel', ''); return }
          const first = forkProviders.find((p) => p?.id === provider)?.models?.[0]?.id || ''
          setSetting('reviewModel', first ? `${provider}/${first}` : `${provider}/`)
        } },
          reviewProviderChoices.map((choice) => h('option', { key: choice.id, value: choice.id }, choice.label)))),
      reviewProvider
        ? h(Field, { key: 'field-model-row-9',  label: t('consolidationHostModel') },
            h('select', { style: S.input, value: reviewModelId, onChange: (e) => {
              if (!e.target.value || !reviewProvider) return
              setSetting('reviewModel', `${reviewProvider}/${e.target.value}`)
            } },
              reviewModelChoices.map((choice) => h('option', { key: choice.id, value: choice.id }, choice.label))))
        : null)
  } else {
    reviewModelRows.push(
      h(Field, { key: 'field-model-row-10',  label: t('reviewModel') },
        h('input', { type: 'text', style: S.input, placeholder: 'provider/model', value: reviewModelValue,
          onChange: (e) => setSetting('reviewModel', e.target.value) })),
      forkCatalogState === 'loading'
        ? h('div', { className: 'dshm-settings-note', style: { ...S.muted, marginTop: 6, lineHeight: 1.55 } }, t('consolidationCatalogLoading'))
        : null)
  }

  // 页首精简头部：标题 + 一句话说明 + 恢复默认。保存机制保持原样：设置项即时保存
  //（250ms trailing debounce + pagehide flush），页首不放「保存」按钮——改动落盘
  // 由 debounce 兜底；「恢复默认」仍是两段确认后调 resetSettings RPC。
  return h(React.Fragment, null, h(Section, {
    title: t('settingsTuning'),
    right: h('div', { style: { display: 'flex', gap: 6, flexShrink: 0 } },
      h(Button, { onClick: resetSettingsNow, disabled: busy, style: S.ghost, title: resetArmed ? t('settingsResetConfirm') : t('settingsReset') }, resetArmed ? t('settingsResetConfirm') : t('settingsReset'))),
  },
    h('div', { className: 'dshm-settings-note', style: { ...S.muted, lineHeight: 1.55 } }, t('settingsHeaderNote'))),
  settingsGroup(t('settingsGroupRecall'), t('settingsGroupRecallDesc'),
    h(Field, { label: t('autoInject') },
      h('select', { style: S.input, value: settings.autoInject || 'smart', onChange: (e) => setSetting('autoInject', e.target.value) },
        ['smart', 'anchor-only', 'per-turn', 'off'].map((v) => h('option', { key: v, value: v }, enumText(t, INJECT_LABELS, v))))),
    // 下面这些 ?? 回落值必须与 lib/state.js 的 DEFAULT_SETTINGS 一致：浏览器 bundle 不能
    // import 服务端模块，这里是客户端唯一的一份副本。它只在首次 getState 回来之前显示，
    // 但用户恰好在这段窗口里点「保存」就会把回落值持久化，等于悄悄改掉默认值。
    // 一致性由 tests/ui-defaults.test.mjs 守着。
    h(Field, { label: t('privateTopK') }, h('input', { type: 'number', style: S.input, value: settings.privateTopK ?? 3, onChange: (e) => setSetting('privateTopK', Number(e.target.value)) })),
    h(Field, { label: t('globalTopK') }, h('input', { type: 'number', style: S.input, value: settings.globalTopK ?? 2, onChange: (e) => setSetting('globalTopK', Number(e.target.value)) })),
    // Keep the explanation beside the switch, not on its own grid row: the
    // short text stays visible and the full four-line detail lives in the
    // tooltip, so the numeric fields start immediately after this row.
    h(Field, { label: t('domainIsolation') },
      h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0, flexWrap: 'wrap' } },
        h(Toggle, { checked: settings.domainIsolation !== false, label: t('domainIsolation'), onChange: value => setSetting('domainIsolation', value) }),
        h('span', {
          title: t('domainIsolationHint'),
          style: { ...S.muted, fontSize: 11, lineHeight: 1.35, whiteSpace: 'nowrap' },
        }, t('domainIsolationShort')))),
    h(Field, { label: t('crossLibraryRecall') },
      h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0, flexWrap: 'wrap' } },
        h(Toggle, { checked: settings.crossLibraryRecall === true, label: t('crossLibraryRecall'), onChange: value => setSetting('crossLibraryRecall', value) }),
        h('span', {
          title: t('crossLibraryRecallHint'),
          style: { ...S.muted, fontSize: 11, lineHeight: 1.35, whiteSpace: 'nowrap' },
        }, t('crossLibraryRecallShort')))),
    h(Field, { label: t('anchorTokens') }, h('input', { type: 'number', style: S.input, value: settings.anchorTokens ?? 800, onChange: (e) => setSetting('anchorTokens', Number(e.target.value)) })),
    h(Field, { label: t('turnTokens') }, h('input', { type: 'number', style: S.input, value: settings.turnTokens ?? 300, onChange: (e) => setSetting('turnTokens', Number(e.target.value)) })),
    h(Field, { label: t('injectionTotalTokens') }, h('input', { type: 'number', style: S.input, value: settings.injectionTotalTokens ?? 2200, onChange: (e) => setSetting('injectionTotalTokens', Number(e.target.value)) })),
    h(Field, { label: t('dedupeTurns') }, h('input', { type: 'number', style: S.input, value: settings.dedupeTurns ?? 32, onChange: (e) => setSetting('dedupeTurns', Number(e.target.value)) })),
    h(Field, { label: t('globalEveryNTurns') }, h('input', { type: 'number', style: S.input, value: settings.globalEveryNTurns ?? 6, onChange: (e) => setSetting('globalEveryNTurns', Number(e.target.value)) })),
    h(Field, { label: t('minUserChars') }, h('input', { type: 'number', style: S.input, value: settings.minUserChars ?? 6, onChange: (e) => setSetting('minUserChars', Number(e.target.value)) })),
    h(Field, { label: t('relevanceThreshold') }, h('input', { type: 'number', step: '0.05', min: 0, max: 1, style: S.input, value: settings.relevanceThreshold ?? 0.65, onChange: (e) => setSetting('relevanceThreshold', Number(e.target.value)) })),
    h(Field, { label: t('randomCueChance') }, h('input', { type: 'number', step: '0.01', min: 0, max: 1, style: S.input, value: settings.randomCueChance ?? 0.02, onChange: (e) => setSetting('randomCueChance', Number(e.target.value)) })),
    h(Field, { label: t('freshnessHint') }, h(Toggle, { checked: settings.freshnessHint !== false, label: t('freshnessHint'), onChange: value => setSetting('freshnessHint', value) })),
    h(Field, { label: t('freshnessDays') }, h('input', { type: 'number', min: 1, max: 3650, style: S.input, value: settings.freshnessDays ?? 30, onChange: (e) => setSetting('freshnessDays', Number(e.target.value)) })),
    h('div', { className: 'dshm-settings-note', style: { ...S.muted, marginTop: 6, lineHeight: 1.55 } }, t('freshnessHintHint')),
    h(Field, { label: t('habitsInjection') }, h(Toggle, { checked: settings.habitsInjection !== false, label: t('habitsInjection'), onChange: value => setSetting('habitsInjection', value) }))),
  settingsGroup(t('settingsGroupCuration'), t('settingsGroupCurationDesc'),
    h(Field, { label: t('sleepConsolidation') }, h(Toggle, { checked: settings.sleepConsolidation === true, label: t('sleepConsolidation'), onChange: value => setSetting('sleepConsolidation', value) })),
    h(Field, { label: t('sleepAfterIdleMinutes') }, h('input', { type: 'number', min: 1, style: S.input, value: settings.sleepAfterIdleMinutes ?? 45, onChange: (e) => setSetting('sleepAfterIdleMinutes', Number(e.target.value)) })),
    h(Field, { label: t('autoCurateEveryHours') }, h('input', { type: 'number', min: 0, style: S.input, value: settings.autoCurateEveryHours ?? 0, onChange: (e) => setSetting('autoCurateEveryHours', Number(e.target.value)) })),
    h(Field, { label: t('autoCurateSessionLimit') }, h('input', { type: 'number', min: 1, max: 10, style: S.input, value: settings.autoCurateSessionLimit ?? 8, onChange: (e) => setSetting('autoCurateSessionLimit', Number(e.target.value)) })),
    h(Field, { label: t('autoLinkMode') },
      h('select', { style: S.input, value: settings.autoLinkMode || 'suggest', onChange: (e) => setSetting('autoLinkMode', e.target.value) },
        h('option', { value: 'suggest' }, t('autoLinkSuggest')),
        h('option', { value: 'deterministic' }, t('autoLinkDeterministic')),
        h('option', { value: 'off' }, t('autoLinkOff')))),
    h('div', { className: 'dshm-settings-note', style: { ...S.muted, marginTop: 6, lineHeight: 1.55 } }, t('autoLinkHint')),
    h(Field, { label: t('autoReviewAnchors') }, h(Toggle, { checked: settings.autoReviewAnchors !== false, label: t('autoReviewAnchors'), onChange: value => setSetting('autoReviewAnchors', value) })),
    // 复核节奏：默认 12 小时一批 8 条，两项都可自定义且不设上限。输入框清空时
    // 不写 0（后端只收 ≥1），保留上一个有效值，避免一次误删就报设置校验错。
    h(Field, { label: t('reviewIntervalHours') }, h('input', { type: 'number', min: 1, style: S.input, value: settings.reviewIntervalHours ?? 12, onChange: (e) => { const value = Number(e.target.value); if (Number.isFinite(value) && value >= 1) setSetting('reviewIntervalHours', value) } })),
    h(Field, { label: t('reviewBatchSize') }, h('input', { type: 'number', min: 1, style: S.input, value: settings.reviewBatchSize ?? 8, onChange: (e) => { const value = Number(e.target.value); if (Number.isFinite(value) && value >= 1) setSetting('reviewBatchSize', value) } })),
    h('div', { className: 'dshm-settings-note', style: { ...S.muted, marginTop: 6, lineHeight: 1.55 } }, t('reviewScheduleHint')),
    ...reviewModelRows,
    h('div', { className: 'dshm-settings-note', style: { ...S.muted, marginTop: 6, lineHeight: 1.55 } }, t('reviewModelHint')),
    // 升级后的一次性碎片自愈。默认开，但只合"可证明"的那一类；相似候选永远等人工确认。
    h(Field, { label: t('autoRepairEntityFragments') }, h(Toggle, { checked: settings.autoRepairEntityFragments !== false, label: t('autoRepairEntityFragments'), onChange: value => setSetting('autoRepairEntityFragments', value) })),
    h('div', { className: 'dshm-settings-note', style: { ...S.muted, marginTop: 6, lineHeight: 1.55 } }, t('autoRepairEntityFragmentsHint')),
    h(Field, { label: h('span', { style: { color: V.danger } }, t('consolidationRunner'), h('span', { style: { marginLeft: 6, fontWeight: 600 } }, t('consolidationRunnerExperimental'))) },
      h('select', { style: S.input, value: settings.consolidationRunner || 'fork', onChange: (e) => setSetting('consolidationRunner', e.target.value) },
        h('option', { value: 'fork' }, t('consolidationRunnerFork')),
        h('option', { value: 'worker' }, t('consolidationRunnerWorker')))),
    h('div', { className: 'dshm-settings-note', style: { ...S.muted, marginTop: 6, lineHeight: 1.55 } }, t('consolidationRunnerHint')),
    h(Field, { label: t('consolidationTurnLog') }, h('select', { className: 'dshm-setting-input', 'aria-label': t('consolidationTurnLog'), value: settings.consolidationTurnLog || 'on',
      onChange: e => setSetting('consolidationTurnLog', e.target.value) },
      h('option', { value: 'on' }, t('turnLogOn')), h('option', { value: 'off' }, t('turnLogOff')))),
    h(Field, { label: t('consolidationTurnLogTools') }, h('select', { className: 'dshm-setting-input', 'aria-label': t('consolidationTurnLogTools'), value: settings.consolidationTurnLogTools || 'none',
      onChange: e => setSetting('consolidationTurnLogTools', e.target.value) },
      h('option', { value: 'none' }, t('turnLogNone')), h('option', { value: 'errors' }, t('turnLogErrors')), h('option', { value: 'summary' }, t('turnLogSummary')))),
    h(Field, { label: t('consolidationModelMode') },
      h('select', { style: S.input, value: consolidationMode, onChange: (e) => setSetting('consolidationModelMode', e.target.value) },
        h('option', { value: 'inherit' }, t('consolidationModeInherit')),
        h('option', { value: 'host' }, t('consolidationModeHost')),
        h('option', { value: 'custom' }, t('consolidationModeCustom')))),
    h(Field, { label: t('consolidationReasoningEffort') },
      h('select', { style: S.input, value: settings.consolidationReasoningEffort || 'low', onChange: (e) => setSetting('consolidationReasoningEffort', e.target.value) },
        h('option', { value: 'inherit' }, t('consolidationReasoningInherit')),
        h('option', { value: 'off' }, t('consolidationReasoningOff')),
        h('option', { value: 'low' }, t('consolidationReasoningLow')),
        h('option', { value: 'medium' }, t('consolidationReasoningMedium')),
        h('option', { value: 'high' }, t('consolidationReasoningHigh')))),
    h('div', { className: 'dshm-settings-note', style: { ...S.muted, marginTop: 6, lineHeight: 1.55 } }, t('consolidationReasoningHint')),
    ...consolidationModelRows,
    h(Field, { label: t('curatorModel') }, h('input', { type: 'text', style: S.input, placeholder: 'provider/model', value: settings.curatorModel || '', onChange: (e) => setSetting('curatorModel', e.target.value || null) })),
    h('div', { className: 'dshm-settings-note', style: { ...S.muted, marginTop: 6, lineHeight: 1.55 } }, t('curatorModelHint')),
    h(Field, { label: t('salientWake') },
      h('select', { style: S.input, value: settings.salientWake || 'off', onChange: (e) => setSetting('salientWake', e.target.value) },
        h('option', { value: 'off' }, t('salientWakeOff')),
        h('option', { value: 'schedule' }, t('salientWakeSchedule')))),
    h(Field, { label: t('salientWakeHour') }, h('input', { type: 'time', style: S.input, value: settings.salientWakeHour || '09:00', onChange: (e) => setSetting('salientWakeHour', e.target.value) })),
    h(Field, { label: t('salientWakeTimeZone') }, h('input', { type: 'text', style: S.input, placeholder: 'Asia/Shanghai', value: settings.salientWakeTimeZone || '', onChange: (e) => setSetting('salientWakeTimeZone', e.target.value) })),
    h('div', { className: 'dshm-settings-note', style: { ...S.muted, marginTop: 6, lineHeight: 1.55 } }, t('salientWakeHint'))),
  settingsGroup(t('settingsGroupSession'), t('settingsGroupSessionDesc'),
    h(Field, { label: t('newSessionPrompt') }, h(Toggle, { checked: settings.newSessionPromptDismissed !== true, label: t('newSessionPrompt'), onChange: value => setSetting('newSessionPromptDismissed', !value) })),
    h(Field, { label: t('newSessionDefault') }, h('select', { className: 'dshm-setting-input', 'aria-label': t('newSessionDefault'), value: settings.newSessionDefault || 'off',
      onChange: e => setSetting('newSessionDefault', e.target.value) },
      h('option', { value: 'off' }, t('sessionDefaultOff')), h('option', { value: 'auto' }, t('sessionDefaultAuto')),
      h('option', { value: 'global' }, t('sessionDefaultGlobal')), h('option', { value: 'both' }, t('sessionDefaultBoth')))),
    h(Field, { label: t('sidebarSettings') }, h(Toggle, { checked: settings.sidebarSettings === true, label: t('sidebarSettings'), onChange: value => setSetting('sidebarSettings', value) }))),
  settingsGroup(t('settingsGroupIntegration'), t('settingsGroupIntegrationDesc'),
    ...(state.integrations || []).map(integration => h(Field, { key: integration.id, label: integration.label, controlOnly: true },
      h('div', { className: 'dshm-library-actions' },
        h('span', null, integration.label),
        h('span', { role: 'status' }, integration.pending ? t('memoryConsumerAwaiting') : integration.paused ? t('memoryConsumerPaused') : integration.connected ? t('memoryConsumerConnected') : integration.compatible ? t('memoryConsumerDetected') : t('memoryConsumerIncompatible')),
        h(Button, { disabled: integrationBusy || !integration.compatible, onClick: async () => {
          setIntegrationConfirm({ ...integration, enabled: integration.paused ? integration.transfer?.to === 'memu' : !integration.connected })
        } }, t(integration.paused ? 'memoryConsumerRetry' : integration.connected ? 'memoryConsumerDisconnect' : 'memoryConsumerConnect'))),
      integration.transfer?.phase === 'complete' ? h('p', { className: 'dshm-hint' }, integration.transfer.backup) : null,
      integration.lastError ? h('p', { className: 'dshm-error', role: 'alert' }, integration.lastError) : null)),
    h(Field, { label: t('inboundToolNames') }, h(InboundToolsInput, {
      names: settings.inboundToolNames || [], onChange: values => setSetting('inboundToolNames', values),
    }))),
  settingsGroup(t('settingsGroupRecallEnhance'), t('settingsGroupRecallEnhanceDesc'),
    h(Field, { label: t('rerankMode') },
      h('select', { style: S.input, value: settings.rerankMode || 'bounded', onChange: (e) => setSetting('rerankMode', e.target.value) },
        h('option', { value: 'off' }, t('rerankModeOff')),
        h('option', { value: 'bounded' }, t('rerankModeBounded')),
        h('option', { value: 'precision' }, t('rerankModePrecision')))),
    h(Field, { label: t('explicitConfidenceGate') }, h(Toggle, { checked: settings.explicitConfidenceGate !== false, label: t('explicitConfidenceGate'), onChange: value => setSetting('explicitConfidenceGate', value) })),
    h('div', { className: 'dshm-settings-note', style: { ...S.muted, marginTop: 6, lineHeight: 1.55 } }, t('recallEnhanceHint')),
    h(Field, { label: t('rpProfile'), controlOnly: true },
      h(Button, { onClick: applyRpProfileNow, disabled: busy, style: S.ghost, title: t('rpProfileHint') },
        actionLabel('rp-profile', t('rpProfileApply'))))),
    settingsGroup(t('settingsGroupRecallEnhance'), t('settingsGroupRecallEnhanceDesc'),
      h(Field, { label: t('confidenceThreshold') }, h('input', { type: 'number', step: '0.01', min: 0, max: 1, style: S.input, value: settings.confidenceThreshold ?? 0.40, onChange: (e) => setSetting('confidenceThreshold', Number(e.target.value)) })),
      h(Field, { label: t('adaptiveVectorPolicy') }, h(Toggle, { checked: settings.adaptiveVectorPolicy !== false, label: t('adaptiveVectorPolicy'), onChange: value => setSetting('adaptiveVectorPolicy', value) })),
      h(Field, { label: t('vectorQueryTimeoutMs') }, h('input', { type: 'number', min: 100, max: 15000, style: S.input, value: settings.vectorQueryTimeoutMs ?? 1200, onChange: (e) => setSetting('vectorQueryTimeoutMs', Number(e.target.value)) })),
      h(Field, { label: t('automaticVectorTimeoutMs') }, h('input', { type: 'number', min: 100, max: 15000, style: S.input, value: settings.automaticVectorTimeoutMs ?? 400, onChange: (e) => setSetting('automaticVectorTimeoutMs', Number(e.target.value)) })),
      h(Field, { label: t('vectorCandidateK') }, h('input', { type: 'number', min: 5, max: 50, style: S.input, value: settings.vectorCandidateK ?? 24, onChange: (e) => setSetting('vectorCandidateK', Number(e.target.value)) })),
      h(Field, { label: t('rerankCandidateK') }, h('input', { type: 'number', min: 5, max: 80, style: S.input, value: settings.rerankCandidateK ?? 40, onChange: (e) => setSetting('rerankCandidateK', Number(e.target.value)) })),
      h(Field, { label: t('queryEmbedCacheSize') }, h('input', { type: 'number', min: 0, max: 1024, style: S.input, value: settings.queryEmbedCacheSize ?? 128, onChange: (e) => setSetting('queryEmbedCacheSize', Number(e.target.value)) })),
      h(Field, { label: t('explicitOneHopExpansion') }, h(Toggle, { checked: settings.explicitOneHopExpansion === true, label: t('explicitOneHopExpansion'), onChange: value => setSetting('explicitOneHopExpansion', value) }))),
    settingsGroup(t('midTurnRecall'), t('midTurnHint'),
      h(Field, { label: t('midTurnRecall') }, h(Toggle, { checked: settings.midTurnRecall !== false, label: t('midTurnRecall'), onChange: value => setSetting('midTurnRecall', value) })),
      h(Field, { label: t('midTurnMinSteps') }, h('input', { className: 'dshm-setting-input', type: 'number', min: 1, max: 64, value: settings.midTurnMinSteps ?? 4, onChange: e => setSetting('midTurnMinSteps', Number(e.target.value)) })),
      h(Field, { label: t('midTurnMinUnits') }, h('input', { className: 'dshm-setting-input', type: 'number', min: 1, max: 200, value: settings.midTurnMinUnits ?? 3, onChange: e => setSetting('midTurnMinUnits', Number(e.target.value)) })),
      h(Field, { label: t('midTurnMinChars') }, h('input', { className: 'dshm-setting-input', type: 'number', min: 0, max: 200000, value: settings.midTurnMinChars ?? 6000, onChange: e => setSetting('midTurnMinChars', Number(e.target.value)) })),
      h(Field, { label: t('midTurnMaxPerTurn') }, h('input', { className: 'dshm-setting-input', type: 'number', min: 1, max: 10, value: settings.midTurnMaxPerTurn ?? 2, onChange: e => setSetting('midTurnMaxPerTurn', Number(e.target.value)) })),
      h(Field, { label: t('midTurnCooldownMs') }, h('input', { className: 'dshm-setting-input', type: 'number', min: 0, max: 600000, value: settings.midTurnCooldownMs ?? 60000, onChange: e => setSetting('midTurnCooldownMs', Number(e.target.value)) })),
      h(Field, { label: t('midTurnTokens') }, h('input', { className: 'dshm-setting-input', type: 'number', min: 120, max: 2000, value: settings.midTurnTokens ?? 400, onChange: e => setSetting('midTurnTokens', Number(e.target.value)) })),
      h(Field, { label: t('midTurnFullUnits') }, h('input', { className: 'dshm-setting-input', type: 'number', min: 1, max: 200, value: settings.midTurnFullUnits ?? 6, onChange: e => setSetting('midTurnFullUnits', Number(e.target.value)) })),
      h(Field, { label: t('midTurnFullChars') }, h('input', { className: 'dshm-setting-input', type: 'number', min: 0, max: 200000, value: settings.midTurnFullChars ?? 15000, onChange: e => setSetting('midTurnFullChars', Number(e.target.value)) }))),
    settingsGroup(t('settingsGroupLifecycle'), t('settingsGroupLifecycleDesc'),
      h(Field, { label: t('mustRememberCap') }, h('input', { type: 'number', style: S.input, value: settings.mustRememberCap ?? 12, onChange: (e) => setSetting('mustRememberCap', Number(e.target.value)) })),
      h(Field, { label: t('shortTermTtlHours') }, h('input', { type: 'number', min: 0, style: S.input, value: settings.shortTermTtlHours ?? 72, onChange: (e) => setSetting('shortTermTtlHours', Number(e.target.value)) })),
      h(Field, { label: t('expiredDraftRetentionDays') }, h('input', { className: 'dshm-setting-input', type: 'number', min: 1, max: 36500, value: settings.expiredDraftRetentionDays ?? 30, onChange: e => setSetting('expiredDraftRetentionDays', Number(e.target.value)) })),
      h(Field, { label: t('openLoopRemindDays') }, h('input', { type: 'number', min: 1, max: 365, style: S.input, value: settings.openLoopRemindDays ?? 7, onChange: (e) => setSetting('openLoopRemindDays', Number(e.target.value)) })),
      h(Field, { label: t('overdueCommitmentRemindDays'), hint: t('overdueCommitmentRemindHint') }, h('input', { type: 'number', min: 1, max: 365, style: S.input, value: settings.overdueCommitmentRemindDays ?? 3, onChange: (e) => setSetting('overdueCommitmentRemindDays', Number(e.target.value)) })),
      h(Field, { label: t('expiredShortTermRecallDays'), hint: t('expiredShortTermRecallHint') }, h('input', { type: 'number', min: 0, max: 30, style: S.input, value: settings.expiredShortTermRecallDays ?? 3, onChange: (e) => setSetting('expiredShortTermRecallDays', Number(e.target.value)) })),
      h(Field, { label: t('purgeArchivedAfterDays') }, h('input', { type: 'number', min: 0, style: S.input, value: settings.purgeArchivedAfterDays ?? 0, onChange: (e) => setSetting('purgeArchivedAfterDays', Number(e.target.value)) }))),
    settingsGroup(t('settingsGroupRetention'), t('settingsGroupRetentionDesc'),
      h(Field, { label: t('retentionDryRun') }, h(Toggle, { checked: settings.retentionDryRun !== false, label: t('retentionDryRun'), onChange: value => setSetting('retentionDryRun', value) })),
      h('div', { className: 'dshm-settings-note', style: { ...S.muted, marginTop: 6, lineHeight: 1.55 } }, t('retentionHint')),
      h(Field, { label: t('retentionBoundTurnLogsEnabled') }, h(Toggle, { checked: settings.retentionBoundTurnLogsEnabled !== false, label: t('retentionBoundTurnLogsEnabled'), onChange: value => setSetting('retentionBoundTurnLogsEnabled', value) })),
      h(Field, { label: t('retentionBoundTurnLogDays') }, h('input', { type: 'number', min: 1, max: 36500, style: S.input, value: settings.retentionBoundTurnLogDays ?? 30, onChange: e => setSetting('retentionBoundTurnLogDays', Number(e.target.value)) })),
      h(Field, { label: t('retentionOrphanTurnLogsEnabled') }, h(Toggle, { checked: settings.retentionOrphanTurnLogsEnabled === true, label: t('retentionOrphanTurnLogsEnabled'), onChange: value => setSetting('retentionOrphanTurnLogsEnabled', value) })),
      h(Field, { label: t('retentionOrphanTurnLogDays') }, h('input', { type: 'number', min: 1, max: 36500, style: S.input, value: settings.retentionOrphanTurnLogDays ?? 90, onChange: e => setSetting('retentionOrphanTurnLogDays', Number(e.target.value)) })),
      h(Field, { label: t('retentionMaintenanceLedgerEnabled') }, h(Toggle, { checked: settings.retentionMaintenanceLedgerEnabled !== false, label: t('retentionMaintenanceLedgerEnabled'), onChange: value => setSetting('retentionMaintenanceLedgerEnabled', value) })),
      h(Field, { label: t('retentionMaintenanceLedgerDays') }, h('input', { type: 'number', min: 1, max: 36500, style: S.input, value: settings.retentionMaintenanceLedgerDays ?? 180, onChange: e => setSetting('retentionMaintenanceLedgerDays', Number(e.target.value)) })),
      h(Field, { label: t('retentionSessionBindingsEnabled') }, h(Toggle, { checked: settings.retentionSessionBindingsEnabled === true, label: t('retentionSessionBindingsEnabled'), onChange: value => setSetting('retentionSessionBindingsEnabled', value) })),
      h(Field, { label: t('retentionSessionBindingDays') }, h('input', { type: 'number', min: 1, max: 36500, style: S.input, value: settings.retentionSessionBindingDays ?? 180, onChange: e => setSetting('retentionSessionBindingDays', Number(e.target.value)) })),
      h(Field, { label: t('retentionVectorPruneEnabled') }, h(Toggle, { checked: settings.retentionVectorPruneEnabled !== false, label: t('retentionVectorPruneEnabled'), onChange: value => setSetting('retentionVectorPruneEnabled', value) })),
      h(Field, { label: t('retentionVectorKeepGenerations') }, h('input', { type: 'number', min: 1, max: 100, style: S.input, value: settings.retentionVectorKeepGenerations ?? 2, onChange: e => setSetting('retentionVectorKeepGenerations', Number(e.target.value)) })),
      h(Field, { label: t('retentionVectorDays') }, h('input', { type: 'number', min: 1, max: 36500, style: S.input, value: settings.retentionVectorDays ?? 7, onChange: e => setSetting('retentionVectorDays', Number(e.target.value)) }))),
    settingsGroup(t('settingsGroupEnhance'), t('settingsGroupEnhanceDesc'),
      h(Field, { label: t('evidenceEnabled') }, h(Toggle, { checked: settings.evidenceEnabled !== false, label: t('evidenceEnabled'), onChange: value => setSetting('evidenceEnabled', value) })),
      h(Field, { label: t('evidenceRetentionDays') }, h('input', { type: 'number', min: 0, max: 36500, style: S.input, value: settings.evidenceRetentionDays ?? 180, onChange: e => setSetting('evidenceRetentionDays', Number(e.target.value)) })),
      h(Field, { label: t('evidenceMaxTextChars') }, h('input', { type: 'number', min: 64, max: 200000, style: S.input, value: settings.evidenceMaxTextChars ?? 12000, onChange: e => setSetting('evidenceMaxTextChars', Number(e.target.value)) })),
      h(Field, { label: t('evidenceMaxSegmentMB') }, h('input', { type: 'number', min: 1, max: 1024, style: S.input, value: settings.evidenceMaxSegmentMB ?? 32, onChange: e => setSetting('evidenceMaxSegmentMB', Number(e.target.value)) })),
      h(Field, { label: t('workingSetEnabled') }, h(Toggle, { checked: settings.workingSetEnabled !== false, label: t('workingSetEnabled'), onChange: value => setSetting('workingSetEnabled', value) })),
      h(Field, { label: t('workingSetTokens') }, h('input', { type: 'number', min: 40, max: 2000, style: S.input, value: settings.workingSetTokens ?? 350, onChange: e => setSetting('workingSetTokens', Number(e.target.value)) })),
      h(Field, { label: t('socialLedgerEnabled') }, h(Toggle, { checked: settings.socialLedgerEnabled !== false, label: t('socialLedgerEnabled'), onChange: value => setSetting('socialLedgerEnabled', value) })),
      h(Field, { label: t('socialLedgerRetentionDays') }, h('input', { type: 'number', min: 1, max: 3650, style: S.input, value: settings.socialLedgerRetentionDays ?? 90, onChange: e => setSetting('socialLedgerRetentionDays', Number(e.target.value)) })),
      h(Field, { label: t('outboundGuardEnabled') }, h(Toggle, { checked: settings.outboundGuardEnabled !== false, label: t('outboundGuardEnabled'), onChange: value => setSetting('outboundGuardEnabled', value) })),
      h(Field, { label: t('outboundGuardCodeGuard') }, h(Toggle, { checked: settings.outboundGuardCodeGuard !== false, label: t('outboundGuardCodeGuard'), onChange: value => setSetting('outboundGuardCodeGuard', value) })),
      h(Field, { label: t('outboundGuardThreshold') }, h('input', { type: 'number', min: 0.2, max: 1, step: 0.01, style: S.input, value: settings.outboundGuardThreshold ?? 0.72, onChange: e => setSetting('outboundGuardThreshold', Number(e.target.value)) })),
      h(Field, { label: t('outboundGuardTools') }, h(CommaListInput, {
        style: S.input,
        placeholder: 'qq_send, send_message',
        values: settings.outboundGuardTools || [],
        maxItems: 20,
        validateItem: (item) => /^[A-Za-z0-9_.:/-]{1,160}$/.test(item),
        onChange: (next) => setSetting('outboundGuardTools', next),
      })),
      h(Field, { label: t('outboundGuardEvidence') }, h(Toggle, { checked: settings.outboundGuardEvidence === true, label: t('outboundGuardEvidence'), onChange: value => setSetting('outboundGuardEvidence', value) })),
      h(Field, { label: t('retentionSoftFade') }, h(Toggle, { checked: settings.retentionSoftFade === true, label: t('retentionSoftFade'), onChange: value => setSetting('retentionSoftFade', value) })),
      h(Field, { label: t('continuityEnabled') }, h(Toggle, { checked: settings.continuityEnabled !== false, label: t('continuityEnabled'), onChange: value => setSetting('continuityEnabled', value) })),
      h(Field, { label: t('referBackEnabled') }, h(Toggle, { checked: settings.referBackEnabled === true, label: t('referBackEnabled'), onChange: value => setSetting('referBackEnabled', value) }))),
    settingsGroup(t('activeMemoryPolicy'), t('activeMemoryPolicyHint'),
      ...[['activeMemoryMinScore', 0.8, 0, 10, 0.05], ['activeMemoryStarvationMinutes', 180, 1, 1440, 1],
        ['activeMemoryCooldownMinutes', 60, 0, 10080, 1], ['activeMemoryRecallCooldownMinutes', 15, 0, 10080, 1]]
        .map(([key, fallback, min, max, step]) => h(Field, { key, label: t(key) }, h('input', {
          type: 'number', min, max, step, 'aria-label': t(key), style: S.input, value: settings[key] ?? fallback,
          onChange: event => setSetting(key, Number(event.target.value)),
        })))),
    settingsGroup(t('policyReadonly'), t('policyReadonlyHint'),
      ...['unpinBudgetPerSession', 'unpinCooldownMinutes'].map(key => h(Field, { key, label: t(key) },
        h('output', { 'aria-label': t(key) }, settings[key] == null ? '—' : String(settings[key]))))))
}

export { SettingsSettingsSection }
