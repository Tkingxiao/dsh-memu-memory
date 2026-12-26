import test from 'node:test'
import assert from 'node:assert/strict'
import { createSettingsPageActions } from '../lib/client-src/settings/page-actions.js'

function fixture(call) {
  const events = []
  const storage = new Map()
  globalThis.localStorage = {
    getItem: key => storage.get(key) || null,
    setItem: (key, value) => storage.set(key, String(value)),
  }
  const actions = createSettingsPageActions({
    call,
    t: key => key,
    setError: value => events.push(['error', value]),
    setNotice: value => events.push(['notice', value]),
    setBusy: value => events.push(['busy', value]),
    refresh: async () => events.push(['refresh']),
    confirmAction: () => true,
    actionLabel: value => value,
    broadcastMemoryWrite: () => {},
    setPromptDomains: () => {}, setNewDomainId: () => {}, setPromptPage: () => {},
    promptPage: 'general', newDomainId: '', loadPrompts: async () => {},
    setExpandedFolders: () => {}, expandedFolders: new Set(), loadFolderSessions: async () => {},
    setResetArmed: () => {}, resetArmed: false, flushSettings: async () => {},
    refreshEngine: async () => {}, engine: { versions: [] }, setState: () => {},
    setLegacyRuntimeToken: value => events.push(['token', value]),
    setLegacyRuntime: value => events.push(['legacy', value]),
    setLegacyRuntimeModalOpen: value => events.push(['modal', value]),
    legacyRuntime: { available: true, candidates: [{ id: 'c1', kind: 'legacy-uv', bytes: 5 }], totalBytes: 5 },
    legacyRuntimeToken: 'tok',
    setBackups: () => {}, drafts: {}, setDrafts: () => {}, loadBackups: async () => {},
    state: {}, forkKeyDraft: '', setForkDiscoverBusy: () => {}, setForkDiscoverNote: () => {}, setForkDiscoverModels: () => {},
    setSetting: () => {}, setConfigNotice: () => {}, newLibName: '', setNewLibName: () => {},
    setFolders: () => {}, setFolderBusy: () => {}, setBrowseLibId: () => {}, browseLibId: '',
    browsePager: { reload: async () => {} }, setPage: () => {}, browserPage: 'browser',
    setDeleteArmed: () => {}, busy: false, setBrowseBusy: () => {}, browseBusy: false,
    newMem: {}, setNewMem: () => {}, notifyMemoryWrite: () => {}, sessionId: 's', reviewDrafts: {},
    loadReviews: async () => {}, setGlobalFiles: () => {}, setGlobalLoaded: () => {},
    setConfigDraft: () => {}, draft: {}, isLocalEmbed: false, memuConfig: {}, vectorSource: '',
    setConfigBusy: () => {}, setVectorOperation: () => {}, setVectorError: () => {},
    vectorCanSwitch: false, vectorTarget: '', vectorForceRebuild: false, vectorNeedsRebuild: false, chosenRuntimeSource: '',
    setIntegrationBusy: () => {}, setIntegrationConfirm: () => {}, integrationBusy: false, adoptState: () => {},
    failedPatch: null, setFailedPatch: () => {}, pendingSettings: { current: null },
  })
  return { actions, events, storage }
}

test('settings legacy-runtime deletion surfaces backend failure without closing or refreshing', async () => {
  const { actions, events } = fixture(async () => ({ ok: false, failed: [{ error: 'file is locked' }] }))
  await actions.deleteLegacyRuntime()
  assert.ok(events.some(row => row[0] === 'error' && /file is locked/.test(row[1])))
  assert.equal(events.some(row => row[0] === 'notice'), false)
  assert.equal(events.some(row => row[0] === 'refresh'), false)
  assert.equal(events.some(row => row[0] === 'modal' && row[1] === false), false)
})

test('settings legacy-runtime deletion refreshes and keeps recomputed remaining bytes', async () => {
  const remaining = [{ id: 'c2', kind: 'legacy-python', bytes: 3 }]
  const { actions, events } = fixture(async () => ({ ok: true, remaining, totalBytes: 3 }))
  await actions.deleteLegacyRuntime()
  assert.ok(events.some(row => row[0] === 'legacy'
    && row[1].available === true && row[1].totalBytes === 3 && row[1].candidates[0].id === 'c2'))
  assert.ok(events.some(row => row[0] === 'refresh'))
  assert.ok(events.some(row => row[0] === 'notice' && row[1] === 'legacyRuntimeDeleted'))
})

test('settings Keep persists the candidate signature', () => {
  const { actions, storage } = fixture(async () => ({}))
  actions.keepLegacyRuntime()
  assert.equal([...storage.keys()].some(key => key.startsWith('dsh-memu-memory:legacy-runtime-kept:')), true)
})
