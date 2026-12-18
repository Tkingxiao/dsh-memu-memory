import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// lib/rpc.js 的 setSettings 是 allowlist：没登记的 key 会被静默丢掉，设置页就成了死控件
// （写了、点了保存、什么也没发生）。resetSettings 另有一份 key 表，两处都得跟着新设置走。
// 工单 C/D/E 各加了设置项，这条测试就是盯这个失败模式的。

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-settings-plumbing-'))
process.env.DSH_MEMU_HOME = home

const rpc = await import('../lib/rpc.js')
const state = await import('../lib/state.js')

test.after(() => {
  state.flushState()
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

const SAMPLE = {
  autoReviewAnchors: false,
  expiredDraftRetentionDays: 7,
  openLoopRemindDays: 14,
  overdueCommitmentRemindDays: 4,
  expiredShortTermRecallDays: 0,
  freshnessHint: false,
  freshnessDays: 90,
  crossLibraryRecall: true,
  relevanceThreshold: 0.65,
  midTurnRecall: false,
  midTurnMinSteps: 9,
  midTurnMinUnits: 4,
  midTurnMinChars: 9000,
  midTurnMaxPerTurn: 3,
  midTurnCooldownMs: 90000,
  midTurnTokens: 650,
  midTurnFullUnits: 8,
  midTurnFullChars: 21000,
  salientWake: 'schedule',
  salientWakeHour: '20:30',
  salientWakeTimeZone: 'Asia/Shanghai',
  // 升级自愈的 kill switch：默认 true，这里必须能写成 false 才算「可关」不是空话。
  autoRepairEntityFragments: false,
  retentionDryRun: false,
  retentionBoundTurnLogsEnabled: false,
  retentionBoundTurnLogDays: 45,
  retentionOrphanTurnLogsEnabled: true,
  retentionOrphanTurnLogDays: 120,
  retentionMaintenanceLedgerEnabled: false,
  retentionMaintenanceLedgerDays: 240,
  retentionSessionBindingsEnabled: true,
  retentionSessionBindingDays: 365,
  retentionVectorPruneEnabled: false,
  retentionVectorKeepGenerations: 3,
  retentionVectorDays: 14,
  evidenceEnabled: false,
  evidenceRetentionDays: 30,
  evidenceMaxTextChars: 4000,
  evidenceMaxSegmentMB: 8,
  workingSetEnabled: false,
  workingSetTokens: 180,
  socialLedgerEnabled: false,
  socialLedgerRetentionDays: 30,
  outboundGuardEnabled: false,
  outboundGuardCodeGuard: false,
  outboundGuardModelReview: 'public-only',
  outboundGuardThreshold: 0.8,
  outboundGuardPublicFailClosed: false,
  outboundGuardTools: ['custom_send'],
  outboundGuardEvidence: true,
  retentionSoftFade: true,
  quickSignalsEnabled: true,
  quickSignalsDailyCap: 50,
  quickSignalsMinIntervalSec: 10,
  quickSignalsModel: 'provider/model',
  continuityEnabled: false,
  referBackEnabled: true,
}

test('each new setting is writable through setSettings', async () => {
  for (const [key, value] of Object.entries(SAMPLE)) {
    const saved = await rpc.dispatch({}, 'setSettings', { patch: { [key]: value } })
    if (Array.isArray(value)) assert.deepEqual(saved[key], value, key + ' must survive the setSettings allowlist')
    else assert.equal(saved[key], value, key + ' must survive the setSettings allowlist')
  }
})

test('the numeric settings clamp to their documented domain instead of vanishing', async () => {
  const low = await rpc.dispatch({}, 'setSettings', { patch: { openLoopRemindDays: 0, overdueCommitmentRemindDays: 0, expiredShortTermRecallDays: 90 } })
  assert.equal(low.openLoopRemindDays, 1)
  assert.equal(low.overdueCommitmentRemindDays, 1)
  assert.equal(low.expiredShortTermRecallDays, 30)
  const high = await rpc.dispatch({}, 'setSettings', { patch: { freshnessDays: 999999 } })
  assert.equal(high.freshnessDays, 3650)
})

test('resetSettings restores the new defaults, not last release\u2019s tuning', async () => {
  await rpc.dispatch({}, 'setSettings', { patch: SAMPLE })
  const reset = await rpc.dispatch({}, 'resetSettings', {})
  for (const key of Object.keys(SAMPLE)) {
    assert.deepEqual(reset[key], state.DEFAULT_SETTINGS[key], key + ' must be in the reset key list')
  }
})

test('invalid wake configuration is rejected loudly rather than stored', async () => {
  await assert.rejects(
    rpc.dispatch({}, 'setSettings', { patch: { salientWake: 'always' } }),
    /invalid setting salientWake/,
  )
  await assert.rejects(
    rpc.dispatch({}, 'setSettings', { patch: { salientWakeHour: '9:00' } }),
    /salientWakeHour must be HH:mm/,
  )
  await assert.rejects(
    rpc.dispatch({}, 'setSettings', { patch: { salientWakeTimeZone: 'Not/A Zone' } }),
    /invalid salientWakeTimeZone/,
  )
  // 留空是合法配置：跟随系统时区。
  const empty = await rpc.dispatch({}, 'setSettings', { patch: { salientWakeTimeZone: '' } })
  assert.equal(empty.salientWakeTimeZone, '')
})

test('the client settings page exposes a control for every new setting', () => {
  const source = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'lib', 'client.js'), 'utf8')
  for (const key of Object.keys(SAMPLE)) {
    assert.match(source, new RegExp("setSetting\\('" + key + "'"), key + ' has no settings control')
  }
  assert.match(source, /settingsGroupRetention/)
  assert.match(source, /retentionDryRun: '保留清理仅预览/)
  assert.match(source, /retentionDryRun: 'Retention cleanup is preview-only/)
})
