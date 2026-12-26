// Single source of truth for plugin settings: defaults, validation, tiers,
// RPC writability, reset membership, and removed legacy keys.
//
// Consumers:
//   - lib/state.js exports buildDefaultSettings() and policy-store validates patches
//   - lib/application/routes/session-routes.js consumes SETTINGS_ALLOWED_KEYS and
//     SETTINGS_RESETTABLE_KEYS
//   - tests/settings-coverage.test.mjs enforces zero drift between schema, defaults
//     and route allowlists

const VALID_SCOPE_DEFAULTS = ['off', 'auto', 'global', 'both']

function testScopeDefault() {
  const value = String(process.env.DSH_MEMU_TEST_DEFAULT_SCOPE || '').trim()
  return VALID_SCOPE_DEFAULTS.includes(value) ? value : 'off'
}

export const REMOVED_LEGACY_SETTING_KEYS = Object.freeze([
  'rtIndexMode',
  'outboundGuardModelReview',
  'outboundGuardPublicFailClosed',
  'quickSignalsEnabled',
  'quickSignalsDailyCap',
  'quickSignalsMinIntervalSec',
  'quickSignalsModel',
  'allowWorkerAssertion',
  'autoInstallEngine',
  'pipIndexes',
  'engineSource',
  'engineUvMirror',
  'enginePythonMirror',
  'engineAllowUnpinned',
])

function validateNullableModel(errorMessage) {
  return (value) => {
    if (value !== null && (typeof value !== 'string' || value.length > 200)) {
      throw new Error(errorMessage)
    }
    return value
  }
}

function validateToolNameList(key, errorMessage) {
  return (value) => {
    if (!Array.isArray(value) || value.length > 20 || value.some((item) => typeof item !== 'string')) {
      throw new Error(`invalid setting ${key}`)
    }
    if (value.some((item) => !/^[A-Za-z0-9_.:/-]{1,160}$/.test(item))) {
      throw new Error(errorMessage)
    }
    return value.slice()
  }
}

function validateReviewNumber(key) {
  return (value) => {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
      throw new Error(`setting ${key} must be a number >= 1`)
    }
    return value
  }
}

export const SETTINGS_SCHEMA = Object.freeze({
  sidebarSettings: { default: false, type: 'boolean', tier: 'core', ui: true },
  inboundToolNames: {
    default: Object.freeze([]),
    type: 'array',
    tier: 'advanced',
    ui: true,
    validator: validateToolNameList('inboundToolNames', 'invalid inbound tool name'),
  },
  autoInject: {
    default: 'smart',
    type: 'enum',
    enum: Object.freeze(['smart', 'anchor-only', 'per-turn', 'off']),
    tier: 'core',
    ui: true,
  },
  autoLinkMode: {
    default: 'suggest',
    type: 'enum',
    enum: Object.freeze(['suggest', 'deterministic', 'off']),
    tier: 'core',
    ui: true,
  },
  autoReviewAnchors: { default: true, type: 'boolean', tier: 'advanced', ui: true },
  reviewIntervalHours: {
    default: 12,
    type: 'number',
    min: 1,
    clamp: false,
    tier: 'advanced',
    ui: true,
    validator: validateReviewNumber('reviewIntervalHours'),
  },
  reviewBatchSize: {
    default: 8,
    type: 'number',
    min: 1,
    clamp: false,
    tier: 'advanced',
    ui: true,
    validator: validateReviewNumber('reviewBatchSize'),
  },
  reviewModel: {
    default: '',
    type: 'string',
    tier: 'core',
    ui: true,
    validator: (value) => {
      if (typeof value !== 'string' || value.length > 200) throw new Error('invalid review model')
      return value.trim()
    },
  },
  privateTopK: { default: 3, type: 'number', min: 1, max: 20, clamp: true, tier: 'core', ui: true },
  globalTopK: { default: 2, type: 'number', min: 1, max: 20, clamp: true, tier: 'core', ui: true },
  crossLibraryRecall: { default: false, type: 'boolean', tier: 'core', ui: true },
  domainIsolation: { default: true, type: 'boolean', tier: 'core', ui: true },
  anchorTokens: { default: 800, type: 'number', min: 160, max: 8000, clamp: true, tier: 'core', ui: true },
  turnTokens: { default: 300, type: 'number', min: 80, max: 8000, clamp: true, tier: 'core', ui: true },
  injectionTotalTokens: { default: 2200, type: 'number', min: 160, max: 16000, clamp: true, tier: 'core', ui: true },
  relevanceThreshold: { default: 0.65, type: 'number', min: 0, max: 1, clamp: true, tier: 'core', ui: true },
  dedupeTurns: { default: 32, type: 'number', min: 0, max: 200, clamp: true, tier: 'advanced', ui: true },
  globalEveryNTurns: { default: 6, type: 'number', min: 0, max: 200, clamp: true, tier: 'advanced', ui: true },
  minUserChars: { default: 6, type: 'number', min: 0, max: 1000, clamp: true, tier: 'advanced', ui: true },
  freshnessHint: { default: true, type: 'boolean', tier: 'advanced', ui: true },
  freshnessDays: { default: 30, type: 'number', min: 1, max: 3650, clamp: true, tier: 'advanced', ui: true },
  mustRememberCap: { default: 12, type: 'number', min: 1, max: 100, clamp: true, tier: 'advanced', ui: true },
  shortTermTtlHours: { default: 72, type: 'number', min: 0, max: 8760, clamp: true, tier: 'advanced', ui: true },
  expiredShortTermRecallDays: { default: 3, type: 'number', min: 0, max: 30, clamp: true, tier: 'advanced', ui: true },
  expiredDraftRetentionDays: { default: 30, type: 'number', min: 1, max: 36500, clamp: true, tier: 'advanced', ui: true },
  promptDomains: {
    default: Object.freeze(['rp', 'coding', 'mixed']),
    type: 'array',
    tier: 'core',
    ui: false,
    rpcWritable: false,
    resettable: false,
    validator: (value) => {
      if (!Array.isArray(value) || value.length > 20 || value.some((item) => typeof item !== 'string')) {
        throw new Error('invalid setting promptDomains')
      }
      if (value.some((item) => !/^[a-z0-9][a-z0-9_-]{0,23}$/.test(item))) {
        throw new Error('invalid domain id')
      }
      return value.slice()
    },
  },
  unpinBudgetPerSession: {
    default: 2,
    type: 'number',
    min: 1,
    max: 20,
    clamp: true,
    tier: 'advanced',
    ui: true,
    rpcWritable: false,
    resettable: false,
  },
  unpinCooldownMinutes: {
    default: 3,
    type: 'number',
    min: 0,
    max: 1440,
    clamp: true,
    tier: 'advanced',
    ui: true,
    rpcWritable: false,
    resettable: false,
  },
  randomCueChance: { default: 0.02, type: 'number', min: 0, max: 1, clamp: true, tier: 'advanced', ui: true },
  newSessionPromptDismissed: { default: false, type: 'boolean', tier: 'core', ui: true },
  newSessionDefault: {
    default: 'off',
    defaultFactory: testScopeDefault,
    type: 'enum',
    enum: Object.freeze(['off', 'auto', 'global', 'both']),
    tier: 'core',
    ui: true,
  },
  curatorModel: {
    default: null,
    type: 'string',
    nullable: true,
    tier: 'advanced',
    ui: true,
    resettable: false,
    validator: validateNullableModel('invalid curator model'),
  },
  sleepConsolidation: { default: true, type: 'boolean', tier: 'core', ui: true },
  sleepAfterIdleMinutes: { default: 45, type: 'number', min: 1, max: 1440, clamp: true, tier: 'advanced', ui: true },
  activeMemoryMinScore: { default: 0.8, type: 'number', min: 0, max: 10, clamp: true, tier: 'advanced', ui: true },
  activeMemoryStarvationMinutes: { default: 180, type: 'number', min: 1, max: 1440, clamp: true, tier: 'advanced', ui: true },
  activeMemoryCooldownMinutes: { default: 60, type: 'number', min: 0, max: 10080, clamp: true, tier: 'advanced', ui: true },
  activeMemoryRecallCooldownMinutes: { default: 15, type: 'number', min: 0, max: 10080, clamp: true, tier: 'advanced', ui: true },
  curatorReviewMode: {
    default: 'auto',
    type: 'enum',
    enum: Object.freeze(['auto', 'review-all']),
    tier: 'advanced',
    ui: true,
  },
  autoCurateEveryHours: { default: 0, type: 'number', min: 0, max: 8760, clamp: true, tier: 'advanced', ui: true },
  autoCurateSessionLimit: { default: 8, type: 'number', min: 1, max: 10, clamp: true, tier: 'advanced', ui: true },
  memoryMode: {
    default: 'local',
    type: 'enum',
    enum: Object.freeze(['local', 'cloud']),
    tier: 'advanced',
    // Legacy storage key kept so mergeState can migrate old cloud profiles.
    // It is intentionally neither rendered nor writable through the RPC.
    ui: false,
    rpcWritable: false,
  },
  memoryBackend: {
    default: 'agent',
    type: 'enum',
    enum: Object.freeze(['agent', 'api']),
    tier: 'core',
    ui: true,
    resettable: false,
  },
  vectorSource: {
    default: 'local',
    type: 'enum',
    enum: Object.freeze(['local', 'api']),
    tier: 'core',
    ui: false,
    rpcWritable: false,
    resettable: false,
  },
  habitsInjection: { default: true, type: 'boolean', tier: 'advanced', ui: true },
  openLoopRemindDays: { default: 7, type: 'number', min: 1, max: 365, clamp: true, tier: 'advanced', ui: true },
  overdueCommitmentRemindDays: { default: 3, type: 'number', min: 1, max: 365, clamp: true, tier: 'advanced', ui: true },
  salientWake: {
    default: 'off',
    type: 'enum',
    enum: Object.freeze(['off', 'schedule']),
    tier: 'advanced',
    ui: true,
  },
  salientWakeHour: {
    default: '09:00',
    type: 'string',
    tier: 'advanced',
    ui: true,
    validator: (value) => {
      if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
        throw new Error('setting salientWakeHour must be HH:mm')
      }
      return value
    },
  },
  salientWakeTimeZone: {
    default: '',
    type: 'string',
    tier: 'advanced',
    ui: true,
    validator: (value) => {
      if (typeof value !== 'string' || value.length > 100) throw new Error('invalid salientWakeTimeZone')
      const zone = value.trim()
      if (zone) {
        try {
          new Intl.DateTimeFormat('en-US', { timeZone: zone })
        } catch {
          throw new Error(`invalid salientWakeTimeZone: ${zone}`)
        }
      }
      return zone
    },
  },
  consolidationModelMode: {
    default: 'inherit',
    type: 'enum',
    enum: Object.freeze(['inherit', 'host', 'custom']),
    tier: 'core',
    ui: true,
  },
  consolidationModel: {
    default: null,
    type: 'string',
    nullable: true,
    tier: 'core',
    ui: true,
    validator: validateNullableModel('invalid consolidation model'),
  },
  consolidationReasoningEffort: {
    default: 'low',
    type: 'enum',
    enum: Object.freeze(['inherit', 'off', 'low', 'medium', 'high']),
    tier: 'core',
    ui: true,
  },
  consolidationCustomBaseURL: {
    default: '',
    type: 'string',
    tier: 'advanced',
    ui: true,
    validator: (value) => {
      if (typeof value !== 'string') throw new Error('setting consolidationCustomBaseURL must be a string')
      const trimmed = value.trim()
      if (trimmed) {
        try {
          const url = new URL(trimmed)
          if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
            throw new Error('bad protocol')
          }
        } catch {
          throw new Error('consolidationCustomBaseURL must be an HTTP(S) URL without embedded credentials')
        }
      }
      return trimmed
    },
  },
  consolidationCustomApiKey: {
    default: '',
    type: 'string',
    secret: true,
    tier: 'advanced',
    ui: true,
    validator: (value) => {
      if (typeof value !== 'string' || value.length > 500) {
        throw new Error('invalid consolidation custom api key')
      }
      return value.trim()
    },
  },
  consolidationCustomModel: {
    default: '',
    type: 'string',
    tier: 'advanced',
    ui: true,
    validator: (value) => {
      if (typeof value !== 'string' || value.length > 200) {
        throw new Error('invalid consolidation custom model')
      }
      return value.trim()
    },
  },
  consolidationCustomApi: {
    default: 'openai-completions',
    type: 'enum',
    enum: Object.freeze(['openai-completions', 'openai-responses', 'anthropic-messages']),
    tier: 'advanced',
    ui: true,
  },
  consolidationTurnLog: {
    default: 'on',
    type: 'enum',
    enum: Object.freeze(['on', 'off']),
    tier: 'advanced',
    ui: true,
  },
  consolidationRunner: {
    default: 'fork',
    type: 'enum',
    enum: Object.freeze(['worker', 'fork']),
    tier: 'core',
    ui: true,
  },
  consolidationTurnLogTools: {
    default: 'none',
    type: 'enum',
    enum: Object.freeze(['none', 'errors', 'summary']),
    tier: 'advanced',
    ui: true,
  },
  retentionDryRun: { default: true, type: 'boolean', tier: 'advanced', ui: true },
  retentionBoundTurnLogsEnabled: { default: true, type: 'boolean', tier: 'advanced', ui: true },
  retentionBoundTurnLogDays: { default: 30, type: 'number', min: 1, max: 36500, clamp: true, tier: 'advanced', ui: true },
  retentionOrphanTurnLogsEnabled: { default: false, type: 'boolean', tier: 'advanced', ui: true },
  retentionOrphanTurnLogDays: { default: 90, type: 'number', min: 1, max: 36500, clamp: true, tier: 'advanced', ui: true },
  retentionMaintenanceLedgerEnabled: { default: true, type: 'boolean', tier: 'advanced', ui: true },
  retentionMaintenanceLedgerDays: { default: 180, type: 'number', min: 1, max: 36500, clamp: true, tier: 'advanced', ui: true },
  retentionSessionBindingsEnabled: { default: false, type: 'boolean', tier: 'advanced', ui: true },
  retentionSessionBindingDays: { default: 180, type: 'number', min: 1, max: 36500, clamp: true, tier: 'advanced', ui: true },
  retentionVectorPruneEnabled: { default: true, type: 'boolean', tier: 'advanced', ui: true },
  retentionVectorKeepGenerations: { default: 2, type: 'number', min: 1, max: 100, clamp: true, tier: 'advanced', ui: true },
  retentionVectorDays: { default: 7, type: 'number', min: 1, max: 36500, clamp: true, tier: 'advanced', ui: true },
  purgeArchivedAfterDays: { default: 0, type: 'number', min: 0, max: 36500, clamp: true, tier: 'advanced', ui: true },
  autoRepairEntityFragments: { default: true, type: 'boolean', tier: 'advanced', ui: true },
  midTurnRecall: { default: true, type: 'boolean', tier: 'core', ui: true },
  midTurnMinSteps: { default: 4, type: 'number', min: 1, max: 64, clamp: true, tier: 'advanced', ui: true },
  midTurnMinUnits: { default: 3, type: 'number', min: 1, max: 200, clamp: true, tier: 'advanced', ui: true },
  midTurnMinChars: { default: 6000, type: 'number', min: 0, max: 200000, clamp: true, tier: 'advanced', ui: true },
  midTurnMaxPerTurn: { default: 2, type: 'number', min: 1, max: 10, clamp: true, tier: 'advanced', ui: true },
  midTurnCooldownMs: { default: 60000, type: 'number', min: 0, max: 600000, clamp: true, tier: 'advanced', ui: true },
  midTurnTokens: { default: 400, type: 'number', min: 120, max: 2000, clamp: true, tier: 'advanced', ui: true },
  midTurnFullUnits: { default: 6, type: 'number', min: 1, max: 200, clamp: true, tier: 'advanced', ui: true },
  midTurnFullChars: { default: 15000, type: 'number', min: 0, max: 200000, clamp: true, tier: 'advanced', ui: true },
  rerankMode: {
    default: 'bounded',
    type: 'enum',
    enum: Object.freeze(['off', 'bounded', 'precision']),
    tier: 'advanced',
    ui: true,
  },
  explicitConfidenceGate: { default: true, type: 'boolean', tier: 'advanced', ui: true },
  confidenceThreshold: { default: 0.40, type: 'number', min: 0, max: 1, clamp: true, tier: 'advanced', ui: true },
  adaptiveVectorPolicy: { default: true, type: 'boolean', tier: 'advanced', ui: true },
  vectorQueryTimeoutMs: { default: 1200, type: 'number', min: 100, max: 15000, clamp: true, tier: 'advanced', ui: true },
  automaticVectorTimeoutMs: { default: 400, type: 'number', min: 100, max: 15000, clamp: true, tier: 'advanced', ui: true },
  vectorCandidateK: { default: 24, type: 'number', min: 5, max: 50, clamp: true, tier: 'advanced', ui: true },
  rerankCandidateK: { default: 40, type: 'number', min: 5, max: 80, clamp: true, tier: 'advanced', ui: true },
  queryEmbedCacheSize: { default: 128, type: 'number', min: 0, max: 1024, clamp: true, tier: 'advanced', ui: true },
  explicitOneHopExpansion: { default: false, type: 'boolean', tier: 'advanced', ui: true },
  evidenceEnabled: { default: true, type: 'boolean', tier: 'core', ui: true },
  evidenceRetentionDays: { default: 180, type: 'number', min: 0, max: 36500, clamp: true, tier: 'advanced', ui: true },
  evidenceMaxTextChars: { default: 12000, type: 'number', min: 64, max: 200000, clamp: true, tier: 'advanced', ui: true },
  evidenceMaxSegmentMB: { default: 32, type: 'number', min: 1, max: 1024, clamp: true, tier: 'advanced', ui: true },
  workingSetEnabled: { default: true, type: 'boolean', tier: 'core', ui: true },
  workingSetTokens: { default: 350, type: 'number', min: 40, max: 2000, clamp: true, tier: 'advanced', ui: true },
  socialLedgerEnabled: { default: true, type: 'boolean', tier: 'core', ui: true },
  socialLedgerRetentionDays: { default: 90, type: 'number', min: 1, max: 3650, clamp: true, tier: 'advanced', ui: true },
  outboundGuardEnabled: { default: true, type: 'boolean', tier: 'core', ui: true },
  outboundGuardCodeGuard: { default: true, type: 'boolean', tier: 'advanced', ui: true },
  outboundGuardThreshold: { default: 0.72, type: 'number', min: 0.2, max: 1, clamp: true, tier: 'advanced', ui: true },
  outboundGuardTools: {
    default: Object.freeze([]),
    type: 'array',
    tier: 'advanced',
    ui: true,
    validator: validateToolNameList('outboundGuardTools', 'invalid outbound guard tool name'),
  },
  outboundGuardEvidence: { default: false, type: 'boolean', tier: 'advanced', ui: true },
  retentionSoftFade: { default: false, type: 'boolean', tier: 'core', ui: true },
  continuityEnabled: { default: true, type: 'boolean', tier: 'core', ui: true },
  referBackEnabled: { default: false, type: 'boolean', tier: 'core', ui: true },
})

const SCHEMA_ENTRIES = Object.entries(SETTINGS_SCHEMA)

export const SETTINGS_ALLOWED_KEYS = Object.freeze(new Set(
  SCHEMA_ENTRIES.filter(([, meta]) => meta.rpcWritable !== false).map(([key]) => key),
))

export const SETTINGS_RESETTABLE_KEYS = Object.freeze(
  SCHEMA_ENTRIES.filter(([, meta]) => meta.resettable !== false).map(([key]) => key),
)

export const SETTINGS_ENUMS = Object.freeze(Object.fromEntries(
  SCHEMA_ENTRIES.filter(([, meta]) => Array.isArray(meta.enum)).map(([key, meta]) => [key, meta.enum]),
))

export const CORE_SETTING_KEYS = Object.freeze(
  SCHEMA_ENTRIES.filter(([, meta]) => meta.tier === 'core').map(([key]) => key),
)

export const ADVANCED_SETTING_KEYS = Object.freeze(
  SCHEMA_ENTRIES.filter(([, meta]) => meta.tier === 'advanced').map(([key]) => key),
)

export function buildDefaultSettings() {
  const out = {}
  for (const [key, meta] of SCHEMA_ENTRIES) {
    if (typeof meta.defaultFactory === 'function') out[key] = meta.defaultFactory()
    else if (Array.isArray(meta.default)) out[key] = meta.default.slice()
    else out[key] = meta.default
  }
  return out
}

export function validateSettingsPatch(patch) {
  const clean = {}
  for (const [key, value] of Object.entries(patch || {})) {
    if (!Object.hasOwn(SETTINGS_SCHEMA, key)) continue
    const meta = SETTINGS_SCHEMA[key]
    if (typeof meta.validator === 'function') {
      clean[key] = meta.validator(value)
    } else if (meta.type === 'enum') {
      if (!meta.enum.includes(value)) throw new Error(`invalid setting ${key}`)
      clean[key] = value
    } else if (meta.type === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new Error(`setting ${key} must be a finite number`)
      }
      clean[key] = meta.clamp === false ? value : Math.max(meta.min, Math.min(meta.max, value))
    } else if (meta.type === 'boolean') {
      if (typeof value !== 'boolean') throw new Error(`setting ${key} must be boolean`)
      clean[key] = value
    }
  }
  return clean
}
