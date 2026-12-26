import { SETTINGS_PAGES } from '../constants.js'
import { GlyphChart, GlyphFolder, GlyphGauge, GlyphGlobe, GlyphLayers, GlyphQuestion, GlyphSearch, GlyphSliders, GlyphStack, GlyphText } from '../ui-primitives.js'

const SETTINGS_PAGE_INDEX = Object.freeze({
  overview: 0,
  connection: 1,
  settings: 2,
  folders: 3,
  libraries: 4,
  browser: 5,
  global: 6,
  prompts: 7,
  stats: 8,
  memories: 9,
  graph: 10,
  logs: 11,
  lexicon: 12,
  help: 13,
  diagnostics: 14,
})

function settingsPageFromHash(standalone, hash) {
  if (!standalone) return SETTINGS_PAGE_INDEX.overview
  const name = String(hash || '').replace(/^#\/settings\//, '')
  return SETTINGS_PAGES.includes(name) ? SETTINGS_PAGES.indexOf(name) : SETTINGS_PAGE_INDEX.memories
}

function settingsEngineVersions(engine) {
  if ((engine.versions || []).length > 0) return engine.versions
  if (!engine.currentVersion) return []
  return [{
    version: engine.currentVersion,
    installed: true,
    current: true,
    recommended: engine.currentVersion === engine.recommendedVersion,
    installedAt: engine.currentInstalledAt || engine.state?.finishedAt || null,
    mirror: engine.currentMirror || null,
  }]
}

function settingsEngineStatus(t, engine) {
  if (engine.status === 'ready') return t('engineReady')
  if (engine.status === 'installing') return t('engineInstalling')
  if (engine.status === 'error') return t('engineError')
  return t('engineIdle')
}

function createSettingsPageDefs(t) {
  const pageDefs = [
    { label: t('pageOverview'), overline: 'ENGINE', desc: t('descOverview'), icon: GlyphGauge },
    { label: t('pageConnection'), overline: 'CONNECTION', desc: t('descConnection'), icon: GlyphGlobe },
    { label: t('pageSettings'), overline: 'BEHAVIOUR', desc: t('descSettings'), icon: GlyphSliders },
    { label: t('pageFolders'), overline: 'SCOPE', desc: t('descFolders'), icon: GlyphFolder },
    { label: t('pageLibraries'), overline: 'LIBRARIES', desc: t('descLibraries'), icon: GlyphStack },
    { label: t('pageBrowser'), overline: 'BROWSE', desc: t('descBrowser'), icon: GlyphSearch },
    { label: t('pageGlobal'), overline: 'GLOBAL', desc: t('descGlobal'), icon: GlyphGlobe },
    { label: t('pagePrompts'), overline: 'PROMPTS', desc: t('descPrompts'), icon: GlyphText },
    { label: t('pageStats'), overline: 'STATS', desc: t('descStats'), icon: GlyphChart },
  ]
  pageDefs.push({ label: t('pageMemories'), overline: 'MEMU', desc: t('descMemories'), icon: GlyphLayers })
  pageDefs.push({ label: t('pageGraph'), overline: 'GRAPH', desc: t('descGraph'), icon: GlyphChart })
  pageDefs.push({ label: t('pageLogs'), overline: 'ACTIVITY', desc: t('descLogs'), icon: GlyphText })
  pageDefs.push({ label: t('pageLexicon'), overline: 'LEXICON', desc: t('descLexicon'), icon: GlyphStack })
  pageDefs.push({ label: t('pageHelp'), overline: 'GUIDE', desc: t('descHelp'), icon: GlyphQuestion })
  pageDefs.push({ label: t('pageDiagnostics'), overline: 'DIAGNOSTICS', desc: t('descDiagnostics'), icon: GlyphGauge })
  return pageDefs
}

function deriveSettingsPageView({ state, versionInfo, runtimeSource, busy, vectorOperation, configDraft, t }) {
  const engine = state.engine || {}
  const engineVersions = settingsEngineVersions(engine)
  const settings = state.settings || {}
  const memoryBackend = settings.memoryBackend === 'api' ? 'api' : 'agent'
  const latestVersions = (versionInfo?.versions || []).slice(0, 3)
  const memuConfig = state.memuConfig || { providers: [] }
  const localVector = state.localVector || { catalog: [], installations: {}, vector: {} }
  const vector = localVector.vector || {}
  const vectorMigrationRunning = ['preparing', 'prepared'].includes(vector.pending?.status)
  const vectorBusy = busy || Boolean(vectorOperation)
    || ['downloading', 'verifying', 'installing'].includes(localVector.runtime?.status)
    || Object.values(localVector.installations || {}).some(item => ['downloading', 'verifying'].includes(item.status))
    || vectorMigrationRunning
  const requestedModel = vector.requested?.catalogId
  const activeModel = vector.active?.catalogId
  const vectorTarget = requestedModel || activeModel || ''
  const requestedInstall = localVector.installations?.[vectorTarget] || {}
  const vectorCanSwitch = localVector.runtime?.ready === true
    && requestedInstall.installed === true && requestedInstall.fingerprintMatches !== false
  const requestedDiffers = Boolean(requestedModel && (
    requestedModel !== activeModel
    || (vector.requested?.fingerprint && vector.active?.fingerprint
      && vector.requested.fingerprint !== vector.active.fingerprint)
  ))
  const vectorNeedsRebuild = Boolean(vectorCanSwitch && !vector.pending && (
    requestedDiffers
    || Number(vector.pendingWrites) > 0
    || (Array.isArray(vector.missingLibraries) && vector.missingLibraries.length > 0)
  ))
  const vectorForceRebuild = Boolean(activeModel && !requestedDiffers)
  const runtimeState = localVector.runtime || {}
  const runtimeSources = Array.isArray(runtimeState.sources) ? runtimeState.sources : []
  const chosenRuntimeSource = runtimeSource || runtimeState.downloadSource || runtimeSources[0]?.id || ''
  const vectorSource = settings.vectorSource || memuConfig.source || 'local'
  const isLocalEmbed = vectorSource === 'local'
  const draft = configDraft || {
    provider: memuConfig.provider || 'openai',
    model: memuConfig.model || '',
    baseUrl: memuConfig.baseUrl || '',
    apiKey: '',
  }
  return {
    engine, engineVersions, settings, memoryBackend, latestVersions, memuConfig, localVector,
    vectorBusy, vectorCanSwitch, vectorTarget, vectorForceRebuild, vectorNeedsRebuild,
    runtimeState, runtimeSources, chosenRuntimeSource,
    vectorSource, isLocalEmbed, draft, engineStatusText: settingsEngineStatus(t, engine),
  }
}

async function settingsCopyText(value) {
  const text = String(value ?? '')
  try { await navigator.clipboard.writeText(text); return true } catch {}
  let area
  try {
    area = document.createElement('textarea')
    area.value = text
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    return document.execCommand('copy')
  } catch { return false } finally { area?.remove() }
}

export { SETTINGS_PAGE_INDEX, settingsPageFromHash, createSettingsPageDefs, deriveSettingsPageView, settingsCopyText }
