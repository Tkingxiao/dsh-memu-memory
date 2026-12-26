import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { dataDir, ensureDir, stamp, withFileLock } from './paths.js'
import { getSettings, updateSettings } from './state.js'
import { commit, retrieve } from './memu.js'

export const MEMU_CONFIG_KEYS = [
  'MEMU_MEMORY_MODE',
  'MEMU_EMBED_PROVIDER',
  'MEMU_EMBED_MODEL',
  'MEMU_BASE_URL',
  'MEMU_API_KEY',
  'MEMU_SUMMARY_BASE_URL',
  'MEMU_SUMMARY_MODEL',
  'MEMU_SUMMARY_API_KEY',
]

export function memuConfigPath() {
  return process.env.MEMU_CONFIG || path.join(os.homedir(), '.memu', 'config.env')
}

function stripQuotes(value) {
  const v = String(value ?? '').trim()
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    return v.slice(1, -1)
  }
  return v
}

export function readMemuEnv() {
  const file = memuConfigPath()
  let text = ''
  try { text = fs.readFileSync(file, 'utf8') } catch { return {} }
  const out = {}
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line)
    if (!m) continue
    out[m[1]] = stripQuotes(m[2])
  }
  return out
}

function writeMemuEnv(values) {
  const file = memuConfigPath()
  ensureDir(path.dirname(file))
  const order = [...MEMU_CONFIG_KEYS]
  for (const key of Object.keys(values)) if (!order.includes(key)) order.push(key)
  const lines = [
    '# Managed by dsh-memu-memory. Other keys are preserved; comments are not.',
    `# updated: ${stamp()}`,
    ...order.filter((key) => values[key] !== undefined).map((key) => `${key}=${String(values[key]).replace(/\r?\n/g, ' ')}`),
    '',
  ]
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, lines.join('\n'), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
  try { fs.renameSync(tmp, file) } catch (error) {
    try { fs.rmSync(tmp, { force: true }) } catch {}
    throw error
  }
}

const PROVIDER_ENV = {
  openai: 'OPENAI_API_KEY',
  jina: 'JINA_API_KEY',
  voyage: 'VOYAGE_API_KEY',
  doubao: 'DOUBAO_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  deepseek: 'DEEPSEEK_API_KEY',
}

const DEFAULT_EMBED_BASE_URL = {
  openai: 'https://api.openai.com/v1',
  jina: 'https://api.jina.ai/v1',
  voyage: 'https://api.voyageai.com/v1',
  doubao: 'https://ark.cn-beijing.volces.com/api/v3',
  openrouter: 'https://openrouter.ai/api/v1',
  deepseek: 'https://api.deepseek.com/v1',
}

const CHAT_BASE_URL = {
  openai: 'https://api.openai.com/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  doubao: 'https://ark.cn-beijing.volces.com/api/v3',
  deepseek: 'https://api.deepseek.com/v1',
}

const CHAT_MODEL = {
  openai: 'gpt-4o-mini',
  openrouter: 'openai/gpt-4o-mini',
  deepseek: 'deepseek-chat',
}

// MemU only ships remote embedding backends (doubao/jina/openai/openrouter/voyage)
// and DSH has no embedding capability of its own, so "本地" cannot mean "the host
// does it". What it can honestly mean is an OpenAI-compatible embeddings server on
// this machine — Ollama's default port is the commonest case. The plugin prefills
// that and leaves the key empty; it does not claim to work offline.
export const LOCAL_EMBED_BASE_URL = 'http://127.0.0.1:11434/v1'
export const LOCAL_EMBED_MODEL = 'nomic-embed-text'

function originOfUrl(raw) {
  const value = String(raw ?? '').trim()
  if (!value) return ''
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
    return parsed.origin.toLowerCase()
  } catch {
    return ''
  }
}

function validateOptionalHttpUrl(raw, label) {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) return ''
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(`${label} must be a valid http:// or https:// URL`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${label} must use http:// or https://`)
  }
  return trimmed
}

export function getMemuConfig() {
  const cfgEnv = readMemuEnv()
  const env = { ...cfgEnv, ...process.env }
  const provider = String(env.MEMU_EMBED_PROVIDER || 'openai').trim().toLowerCase()
  const baseUrl = String(env.MEMU_BASE_URL || '')
  const defaultBase = DEFAULT_EMBED_BASE_URL[provider] || ''
  const sameOrigin = !baseUrl.trim() || (Boolean(defaultBase) && originOfUrl(baseUrl) !== '' && originOfUrl(baseUrl) === originOfUrl(defaultBase))
  const providerKeyName = PROVIDER_ENV[provider]
  const providerKey = providerKeyName ? (cfgEnv[providerKeyName] || (sameOrigin ? process.env[providerKeyName] : '')) : ''
  const hasKey = Boolean(env.MEMU_API_KEY || providerKey)
  return {
    path: memuConfigPath(),
    mode: String(env.MEMU_MEMORY_MODE || 'local'),
    provider,
    model: String(env.MEMU_EMBED_MODEL || ''),
    baseUrl,
    hasKey,
    providers: Object.keys(PROVIDER_ENV),
    // Source is a persisted route choice, not an inference from connection fields.
    // Toggling vector mode must never rewrite a saved remote endpoint or key.
    source: getSettings().vectorSource === 'api' ? 'api' : 'local',
    localBaseUrl: LOCAL_EMBED_BASE_URL,
    localModel: LOCAL_EMBED_MODEL,
  }
}

export function getSummaryConfig({ withKey = false } = {}) {
  const env = { ...readMemuEnv(), ...process.env }
  const provider = String(env.MEMU_EMBED_PROVIDER || 'openai')
  const apiKey = String(env.MEMU_SUMMARY_API_KEY || env.MEMU_API_KEY || env[PROVIDER_ENV[provider]] || '')
  const baseUrl = String(env.MEMU_SUMMARY_BASE_URL || CHAT_BASE_URL[provider] || '').replace(/\/+$/, '')
  const model = String(env.MEMU_SUMMARY_MODEL || CHAT_MODEL[provider] || '')
  const view = {
    provider,
    baseUrl,
    model,
    hasKey: Boolean(apiKey),
    ready: Boolean(baseUrl && model && apiKey),
  }
  return withKey ? { ...view, apiKey } : view
}

// Switch only the vector route. Connection fields belong to the selected profile and
// must survive a route toggle; callers may explicitly edit them through saveMemuConfig.
export function setEmbeddingSource(source) {
  const normalized = source === 'remote' ? 'api' : source
  if (normalized !== 'local' && normalized !== 'api') throw new Error('source must be local or api')
  updateSettings({ vectorSource: normalized })
  return getMemuConfig()
}

export function saveMemuConfig({ provider, model, baseUrl, apiKey, clearKey, summaryModel, summaryBaseUrl, summaryApiKey, clearSummaryKey } = {}) {
  return withFileLock(memuConfigPath(), () => {
  const env = readMemuEnv()
  // Honour the storage-mode setting instead of pinning local, otherwise saving the
  // embedding config would silently undo a cloud-mode switch.
  env.MEMU_MEMORY_MODE = getSettings().memoryMode === 'cloud' ? 'cloud' : 'local'
  const previousProvider = String(env.MEMU_EMBED_PROVIDER || 'openai').trim().toLowerCase()
  const previousBaseUrl = String(env.MEMU_BASE_URL || '').trim()
  const previousSummaryBaseUrl = String(env.MEMU_SUMMARY_BASE_URL || '').trim()

  const nextProvider = provider !== undefined && String(provider).trim()
    ? String(provider).trim().toLowerCase()
    : previousProvider
  const nextBaseUrl = baseUrl !== undefined
    ? validateOptionalHttpUrl(baseUrl, 'baseUrl')
    : previousBaseUrl
  const nextSummaryBaseUrl = summaryBaseUrl !== undefined
    ? validateOptionalHttpUrl(summaryBaseUrl, 'summaryBaseUrl')
    : previousSummaryBaseUrl

  if (provider !== undefined && String(provider).trim()) env.MEMU_EMBED_PROVIDER = String(provider).trim()
  if (model !== undefined) env.MEMU_EMBED_MODEL = String(model).trim()
  if (baseUrl !== undefined) env.MEMU_BASE_URL = nextBaseUrl
  const providedNewKey = apiKey !== undefined && Boolean(String(apiKey).trim())
  if (providedNewKey) env.MEMU_API_KEY = String(apiKey).trim()
  if (clearKey === true) delete env.MEMU_API_KEY
  // Whenever the effective embedding origin changes (including from/to the empty
  // default provider URL) and no new apiKey was supplied, wipe the stored MEMU_API_KEY
  // so credentials never carry across origins.
  if ((baseUrl !== undefined || provider !== undefined) && !providedNewKey && clearKey !== true && env.MEMU_API_KEY) {
    const prevEffectiveOrigin = originOfUrl(previousBaseUrl || DEFAULT_EMBED_BASE_URL[previousProvider] || '')
    const nextEffectiveOrigin = originOfUrl(nextBaseUrl || DEFAULT_EMBED_BASE_URL[nextProvider] || '')
    if (!nextEffectiveOrigin || prevEffectiveOrigin !== nextEffectiveOrigin) {
      delete env.MEMU_API_KEY
    }
  }
  if (summaryModel !== undefined) env.MEMU_SUMMARY_MODEL = String(summaryModel).trim()
  if (summaryBaseUrl !== undefined) env.MEMU_SUMMARY_BASE_URL = nextSummaryBaseUrl
  const providedNewSummaryKey = summaryApiKey !== undefined && Boolean(String(summaryApiKey).trim())
  if (providedNewSummaryKey) env.MEMU_SUMMARY_API_KEY = String(summaryApiKey).trim()
  if (clearSummaryKey === true) delete env.MEMU_SUMMARY_API_KEY
  if ((summaryBaseUrl !== undefined || provider !== undefined) && !providedNewSummaryKey && clearSummaryKey !== true && env.MEMU_SUMMARY_API_KEY) {
    const prevSummaryOrigin = originOfUrl(previousSummaryBaseUrl || CHAT_BASE_URL[previousProvider] || '')
    const nextSummaryOrigin = originOfUrl(nextSummaryBaseUrl || CHAT_BASE_URL[nextProvider] || '')
    if (!nextSummaryOrigin || prevSummaryOrigin !== nextSummaryOrigin) {
      delete env.MEMU_SUMMARY_API_KEY
    }
  }
  writeMemuEnv(env)
  return getMemuConfig()
  })
}

export async function testMemuConfig() {
  const db = path.join(dataDir(), 'tmp', `embed-test-${process.pid}-${Date.now()}.sqlite3`)
  ensureDir(path.dirname(db))
  try {
    await commit({
      payload: {
        recall_files: [{
          name: 'embedding-test',
          track: 'memory',
          description: 'embedding test',
          content: 'dsh-memu-memory embedding test',
        }],
        resource: [],
        user: {},
      },
      db,
      timeoutMs: 90_000,
    })
    const result = await retrieve({ query: 'embedding test', db, timeoutMs: 60_000 })
    const files = Array.isArray(result?.files) ? result.files : []
    return {
      ok: true,
      files: files.length,
      provider: getMemuConfig().provider,
    }
  } finally {
    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.rmSync(db + suffix, { force: true }) } catch {}
    }
  }
}
