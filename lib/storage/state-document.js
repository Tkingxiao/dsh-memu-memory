import { buildDefaultSettings, REMOVED_LEGACY_SETTING_KEYS } from '../settings-schema.js'

export function defaultState() {
  return {
    version: 1,
    memoryCostDefaults: 1,
    settings: buildDefaultSettings(),
    libraries: {},
    sessions: {},
    // Only the last allocated number survives binding cleanup.
    shortMemoryHighWater: {},
    // Per-folder memory switches. Keyed by the normalized scope key (the same key
    // a library uses), so a folder keeps its choice even before it has a library.
    workspacePolicies: {},
  }
}

export function stripFishProjectionEvidence(raw) {
  let changed = false
  for (const binding of Object.values(raw?.sessions || {})) {
    for (const proof of Object.values(binding?.integrationEvidence || {})) {
      if (proof?.context?.projection === undefined) continue
      delete proof.context.projection
      changed = true
    }
  }
  return changed
}

// Legacy versions persisted a complete settings object, including untouched
// defaults. Map only known legacy profiles once. Explicit route, runner, opt-outs
// and stricter thresholds survive. Merge under the same lock as normal writes.
function costSettings(raw, defaultSettings) {
  const settings = { ...raw.settings }
  if (!(raw.memoryCostDefaults >= 1)) {
    const legacy = {
      privateTopK: [5, 10], globalTopK: [5], turnTokens: [800], relevanceThreshold: [0.4], dedupeTurns: [16],
      sleepAfterIdleMinutes: [2, 3], activeMemoryStarvationMinutes: [15], activeMemoryCooldownMinutes: [0],
      consolidationReasoningEffort: ['medium', 'inherit'],
    }
    for (const [key, values] of Object.entries(legacy)) {
      if (values.includes(settings[key])) settings[key] = defaultSettings[key]
    }
  }
  return settings
}

export function mergeState(raw, defaultSettings = buildDefaultSettings()) {
  const base = defaultState()
  if (!raw || typeof raw !== 'object') return base
  const rawSettings = costSettings(raw, defaultSettings)
  for (const key of REMOVED_LEGACY_SETTING_KEYS) delete rawSettings[key]
  const legacyVectorSource = rawSettings.vectorSource === 'api' || rawSettings.vectorSource === 'local'
    ? rawSettings.vectorSource
    : (rawSettings.memoryMode === 'cloud' ? 'api' : 'local')
  return {
    ...base,
    ...raw,
    memoryCostDefaults: raw.memoryCostDefaults >= 1 ? raw.memoryCostDefaults : 1,
    settings: { ...base.settings, ...rawSettings, vectorSource: legacyVectorSource },
    libraries: raw.libraries && typeof raw.libraries === 'object' ? raw.libraries : {},
    sessions: raw.sessions && typeof raw.sessions === 'object' ? raw.sessions : {},
    workspacePolicies: raw.workspacePolicies && typeof raw.workspacePolicies === 'object' ? raw.workspacePolicies : {},
  }
}
