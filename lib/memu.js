import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { dataDir, ensureDir, redactSecrets } from './paths.js'
import { ENGINE_VERSION, engineStatus, probeBuiltinSqlite } from './builtin-engine.js'
import { activeProfile, captureVectorGeneration, assertVectorGeneration, assertProfileVerified, assertMigrationProfile } from './vector-profile.js'
import { embeddingWorkerManager } from './local-embedding-manager.js'
import { modelIdForRole } from './local-embedding-protocol.js'
import { commitRecallFiles, retrieveRecallFiles, listRecallFiles, forgetRecallFile } from './sqlite-store.js'

// Some OpenAI-compatible embedding endpoints (e.g. DashScope/Qwen MaaS) reject
// more than 10 inputs per request; keep batches bounded at 10 by default.
const DEFAULT_REMOTE_EMBED_BATCH_SIZE = 10
// Keep each commit batch small so failure blast radius stays tiny.
export const COMMIT_FILES_PER_BATCH = 3
const SEGMENT_MAX_CHARS = 2000
const SEGMENT_MAX_COUNT = 16

const PROVIDER_ENV = Object.freeze({
  openai: 'OPENAI_API_KEY',
  jina: 'JINA_API_KEY',
  voyage: 'VOYAGE_API_KEY',
  doubao: 'DOUBAO_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  deepseek: 'DEEPSEEK_API_KEY',
})

export const PROVIDER_BASE_URL = Object.freeze({
  openai: 'https://api.openai.com/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  jina: 'https://api.jina.ai/v1',
  voyage: 'https://api.voyageai.com/v1',
  doubao: 'https://ark.cn-beijing.volces.com/api/v3',
  deepseek: 'https://api.deepseek.com/v1',
})

export const PROVIDER_DEFAULT_MODEL = Object.freeze({
  openai: 'text-embedding-3-small',
  openrouter: 'openai/text-embedding-3-small',
  jina: 'jina-embeddings-v3',
  voyage: 'voyage-3-lite',
  doubao: 'doubao-embedding-text-240715',
})

/** The embedding batch size; an explicit process env still wins for unusual APIs. */
export function configuredEmbedBatchSize(env = process.env) {
  const parsed = Number.parseInt(String(env?.MEMU_EMBED_BATCH_SIZE ?? ''), 10)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_REMOTE_EMBED_BATCH_SIZE
}

export function memoryCommitPayload(files) {
  return {
    recall_files: (files || []).map((file) => ({
      name: file.name,
      track: 'memory',
      description: String(file.description ?? '').slice(0, 180),
      content: String(file.content ?? ''),
    })),
    resource: [],
    user: {},
  }
}

export function commitBatches(payload, limit = COMMIT_FILES_PER_BATCH) {
  // Normalize plugin tracks ('habit', etc.) to 'memory' at the commit boundary.
  const rawFiles = Array.isArray(payload?.recall_files) ? payload.recall_files : null
  const files = rawFiles?.map((file) => file?.track && file.track !== 'memory' ? { ...file, track: 'memory' } : file) || null
  const size = Number.isSafeInteger(limit) && limit > 0 ? limit : COMMIT_FILES_PER_BATCH
  if (!files || files.length <= size) return files === rawFiles ? [payload] : [{ ...payload, recall_files: files }]
  const batches = []
  for (let index = 0; index < files.length; index += size) {
    batches.push({
      ...payload,
      recall_files: files.slice(index, index + size),
      ...(index === 0 ? {} : { resource: [], user: {} }),
    })
  }
  return batches
}

function mergeCommitResults(results) {
  const merged = {}
  for (const result of results) {
    if (!result || typeof result !== 'object' || Array.isArray(result)) continue
    for (const [key, value] of Object.entries(result)) {
      if (Array.isArray(value)) {
        merged[key] = [...(Array.isArray(merged[key]) ? merged[key] : []), ...value]
      } else if (typeof value === 'number') {
        merged[key] = (typeof merged[key] === 'number' ? merged[key] : 0) + value
      } else if (!(key in merged)) {
        merged[key] = value
      }
    }
  }
  return merged
}

export class MemuError extends Error {
  constructor(message, code = 'MEMU_ERROR', detail = null) {
    super(message)
    this.name = 'MemuError'
    this.code = code
    this.detail = detail
  }
}

// No resident Python process exists anymore; keep exports as clean no-ops for compatibility.
export function closeMemuResident() {
  return 0
}

export async function prewarmMemuResident() {
  return false
}

export function localEmbeddingEnv({ baseUrl, token, model, rolesRequired, db, role } = {}) {
  const env = {
    MEMU_MEMORY_MODE: 'local',
    MEMU_EMBED_PROVIDER: 'openai',
    MEMU_TELEMETRY: '0',
    DO_NOT_TRACK: '1',
    MEMU_EVENTS_BASE_URL: '',
  }
  if (typeof baseUrl === 'string' && baseUrl.trim()) env.MEMU_BASE_URL = baseUrl.trim()
  if (typeof token === 'string' && token.trim()) env.MEMU_API_KEY = token.trim()
  const modelId = rolesRequired === true && typeof model === 'string' && model.trim()
    ? modelIdForRole(model, role === 'query' ? 'query' : 'document')
    : model
  if (typeof modelId === 'string' && modelId.trim()) env.MEMU_EMBED_MODEL = modelId.trim()
  if (typeof db === 'string' && db.trim()) env.MEMU_DB = db.trim()
  return env
}

export function parseJson(text) {
  const raw = String(text || '').trim()
  if (!raw) return null
  try { return JSON.parse(raw) } catch {}
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try { return JSON.parse(raw.slice(start, end + 1)) } catch {}
  }
  return null
}

function stripQuotes(value) {
  const v = String(value ?? '').trim()
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    return v.slice(1, -1)
  }
  return v
}

function readConfigEnv() {
  const file = process.env.MEMU_CONFIG || path.join(os.homedir(), '.memu', 'config.env')
  let text = ''
  try { text = fs.readFileSync(file, 'utf8') } catch { return {} }
  const out = {}
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line)
    if (match) out[match[1]] = stripQuotes(match[2])
  }
  return out
}

function secretList(extraKey) {
  const env = process.env
  const values = Object.entries(env)
    .filter(([key]) => /(?:API_KEY|TOKEN|SECRET)$/.test(key))
    .map(([, value]) => value)
  if (extraKey) values.push(extraKey)
  return values.filter(Boolean)
}

function guardGeneration({ db, vectorProfile, route }) {
  const effectiveRoute = route || (vectorProfile ? 'managed-local' : 'remote-api')
  const useManagedLocal = effectiveRoute === 'managed-local'
  const migration = vectorProfile ? assertMigrationProfile({ profile: vectorProfile, db }) : null
  const generation = useManagedLocal && !vectorProfile && activeProfile() ? captureVectorGeneration() : null
  if (generation && db && ![generation.global, ...Object.values(generation.libraries)].includes(db)) {
    throw new MemuError('database does not belong to the captured vector generation', 'VECTOR_DB_MISMATCH')
  }
  return { route: effectiveRoute, migration, generation }
}

function assertGuards(guards) {
  if (guards?.generation) assertVectorGeneration(guards.generation)
  if (guards?.migration) assertMigrationProfile(guards.migration)
}

async function resolveEmbeddingEndpoint({ provider, embedModel, baseUrl, apiKey, vectorProfile, route, role }) {
  const profile = route === 'managed-local' ? (vectorProfile || activeProfile()) : null
  if (route === 'managed-local') {
    if (!profile) throw new MemuError('managed local vector profile is not active', 'VECTOR_NOT_READY')
    assertProfileVerified(profile)
    const endpoint = await embeddingWorkerManager().acquire(profile)
    const model = endpoint.rolesRequired === true
      ? modelIdForRole(endpoint.model, role === 'query' ? 'query' : 'document')
      : endpoint.model
    return {
      baseUrl: String(endpoint.baseUrl || '').replace(/\/+$/, ''),
      apiKey: String(endpoint.token || ''),
      model: String(model || '').trim(),
      batchSize: configuredEmbedBatchSize(),
    }
  }

  const cfgEnv = readConfigEnv()
  const merged = { ...cfgEnv, ...process.env }
  const resolvedProvider = String(provider || merged.MEMU_EMBED_PROVIDER || 'openai').trim().toLowerCase()
  const explicitCustomBase = String(baseUrl || cfgEnv.MEMU_BASE_URL || process.env.MEMU_BASE_URL || '').trim()
  if (resolvedProvider === 'deepseek' && !explicitCustomBase) {
    throw new MemuError(
      'deepseek official API has no /embeddings endpoint; configure an OpenAI-compatible MEMU_BASE_URL and MEMU_EMBED_MODEL or switch embedding provider',
      'MEMU_CONFIG_INCOMPLETE',
    )
  }
  const defaultProviderBase = PROVIDER_BASE_URL[resolvedProvider] || ''
  const resolvedBaseUrl = String(explicitCustomBase || defaultProviderBase).trim().replace(/\/+$/, '')
  const resolvedModel = String(embedModel || merged.MEMU_EMBED_MODEL || PROVIDER_DEFAULT_MODEL[resolvedProvider] || '').trim()
  let sameProviderOrigin = false
  if (resolvedBaseUrl && defaultProviderBase) {
    try {
      sameProviderOrigin = new URL(resolvedBaseUrl).origin.toLowerCase() === new URL(defaultProviderBase).origin.toLowerCase()
    } catch {}
  }
  const providerKeyName = PROVIDER_ENV[resolvedProvider]
  // Never leak ambient host process.env provider keys (e.g. OPENAI_API_KEY) to an
  // arbitrary custom baseUrl on a different origin; only explicit apiKey/MEMU_API_KEY
  // or a provider key targeting its own official origin may be attached.
  const providerFallbackKey = providerKeyName
    ? (cfgEnv[providerKeyName] || (sameProviderOrigin ? process.env[providerKeyName] : '') || '')
    : ''
  const resolvedApiKey = String(apiKey || cfgEnv.MEMU_API_KEY || process.env.MEMU_API_KEY || providerFallbackKey || '').trim()
  if (!resolvedBaseUrl || !resolvedModel) {
    throw new MemuError('embedding configuration incomplete: MEMU_BASE_URL and MEMU_EMBED_MODEL are required', 'MEMU_CONFIG_INCOMPLETE')
  }
  return {
    baseUrl: resolvedBaseUrl,
    apiKey: resolvedApiKey,
    model: resolvedModel,
    batchSize: configuredEmbedBatchSize(merged),
  }
}

function embeddingsUrl(baseUrl) {
  const trimmed = String(baseUrl || '').replace(/\/+$/, '')
  return trimmed.endsWith('/embeddings') ? trimmed : `${trimmed}/embeddings`
}

async function fetchEmbeddings(texts, endpoint, { timeoutMs = 60_000 } = {}) {
  if (!texts.length) return []
  const url = embeddingsUrl(endpoint.baseUrl)
  const batchSize = Math.max(1, endpoint.batchSize || DEFAULT_REMOTE_EMBED_BATCH_SIZE)
  const secrets = secretList(endpoint.apiKey)
  const vectors = []
  for (let start = 0; start < texts.length; start += batchSize) {
    const chunk = texts.slice(start, start + batchSize)
    const headers = { 'content-type': 'application/json' }
    if (endpoint.apiKey) headers.authorization = `Bearer ${endpoint.apiKey}`
    let response
    try {
      response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: endpoint.model, input: chunk }),
        signal: AbortSignal.timeout(Math.max(1000, Number(timeoutMs) || 60_000)),
      })
    } catch (error) {
      throw new MemuError(
        `embedding request failed: ${redactSecrets(error?.message || error, secrets)}`,
        'MEMU_EMBED_FAILED',
      )
    }
    if (!response.ok) {
      const body = await response.text().catch(() => '')
      throw new MemuError(
        `embedding endpoint returned HTTP ${response.status}: ${redactSecrets(body.slice(0, 400), secrets)}`,
        'MEMU_EMBED_FAILED',
        { status: response.status },
      )
    }
    let payload
    try {
      payload = await response.json()
    } catch (error) {
      throw new MemuError(
        `embedding endpoint returned invalid JSON: ${redactSecrets(error?.message || error, secrets)}`,
        'MEMU_EMBED_FAILED',
      )
    }
    const items = Array.isArray(payload?.data) ? payload.data.slice() : null
    if (!items || items.length !== chunk.length) {
      throw new MemuError(
        `embedding endpoint returned unexpected item count (${items?.length ?? 'missing'} vs ${chunk.length})`,
        'MEMU_EMBED_FAILED',
      )
    }
    if (items.every((item) => Number.isInteger(item?.index))) {
      items.sort((a, b) => a.index - b.index)
    }
    for (const item of items) {
      const embedding = item?.embedding
      if (!Array.isArray(embedding) || embedding.length === 0 || !embedding.every((v) => typeof v === 'number' && Number.isFinite(v))) {
        throw new MemuError('embedding endpoint returned an invalid vector', 'MEMU_EMBED_FAILED')
      }
      vectors.push(embedding)
    }
  }
  return vectors
}

function splitContentSegments(content) {
  const text = String(content || '')
  if (text.length <= SEGMENT_MAX_CHARS) return [text]
  const segments = []
  for (let offset = 0; offset < text.length && segments.length < SEGMENT_MAX_COUNT; offset += SEGMENT_MAX_CHARS) {
    segments.push(text.slice(offset, offset + SEGMENT_MAX_CHARS))
  }
  return segments
}

export async function retrieve({ query, db, provider, embedModel, baseUrl, apiKey, vectorProfile, route, topK = 24, allowedNames = null, timeoutMs = 60_000 }) {
  if (!query || !String(query).trim()) {
    throw new MemuError('retrieve requires a non-empty query', 'MEMU_BAD_ARGUMENT')
  }
  const guards = guardGeneration({ db, vectorProfile, route })
  if (!db || !fs.existsSync(db)) {
    return { files: [], segments: [], resources: [], mode: 'sqlite-fts5' }
  }
  const endpoint = await resolveEmbeddingEndpoint({ provider, embedModel, baseUrl, apiKey, vectorProfile, route: guards.route, role: 'query' })
  assertGuards(guards)
  const [queryVector] = await fetchEmbeddings([String(query)], endpoint, { timeoutMs })
  assertGuards(guards)
  return retrieveRecallFiles(db, { query: String(query), queryVector, topK, allowedNames })
}

export async function listFiles({ db, vectorProfile } = {}) {
  if (vectorProfile) assertMigrationProfile({ profile: vectorProfile, db })
  return listRecallFiles(db)
}

export async function commit({ payload, db, provider, embedModel, baseUrl, apiKey, vectorProfile, route, timeoutMs = 180_000, run = null }) {
  const batches = commitBatches(payload)
  if (typeof run === 'function') {
    const tmpDir = ensureDir(path.join(dataDir(), 'tmp'))
    const results = []
    const raws = []
    for (const [index, batch] of batches.entries()) {
      const file = path.join(tmpDir, `commit-${crypto.randomUUID()}.json`)
      try {
        fs.writeFileSync(file, JSON.stringify(batch), { encoding: 'utf8', mode: 0o600 })
        const res = await run(['commit', file, '--json'], { db, provider, embedModel, baseUrl, apiKey, vectorProfile, route, timeoutMs, role: 'document' })
        const data = parseJson(res.stdout)
        if (data === null) {
          throw new MemuError(`memu commit batch ${index + 1}/${batches.length} returned non-JSON`, 'MEMU_COMMIT_NON_JSON', {
            batch: index + 1, batches: batches.length, committedBatches: results.length,
          })
        }
        if (typeof data !== 'object' || Array.isArray(data) || data.ok === false || data.error) {
          throw new MemuError(`memu commit batch ${index + 1}/${batches.length} failed`, 'MEMU_COMMIT_FAILED', {
            batch: index + 1, batches: batches.length, committedBatches: results.length,
            error: data?.error || 'commit result not acknowledged',
          })
        }
        results.push(data)
        raws.push(res.stdout.trim())
      } finally {
        try { fs.rmSync(file, { force: true }) } catch {}
      }
    }
    if (batches.length === 1) return results[0]
    return { ...mergeCommitResults(results), batches: results, raw: raws }
  }

  const guards = guardGeneration({ db, vectorProfile, route })
  const targetDb = db || path.join(dataDir(), 'global.sqlite3')
  const endpoint = await resolveEmbeddingEndpoint({ provider, embedModel, baseUrl, apiKey, vectorProfile, route: guards.route, role: 'document' })
  assertGuards(guards)

  const results = []
  for (const batch of batches) {
    const files = Array.isArray(batch?.recall_files) ? batch.recall_files : []
    if (!files.length) {
      results.push({ ok: true, committed: 0, count: 0, recall_files: [], resources: [] })
      continue
    }
    const embedInputs = []
    const fileInputIndex = []
    const segmentMeta = []
    for (const file of files) {
      const desc = String(file?.description ?? '').trim()
      const content = String(file?.content ?? '')
      const fullText = [desc, content].filter(Boolean).join('\n').trim() || String(file?.name || 'memory')
      fileInputIndex.push(embedInputs.length)
      embedInputs.push(fullText)
      const segments = splitContentSegments(content)
      if (segments.length > 1) {
        const indices = []
        for (const seg of segments) {
          indices.push(embedInputs.length)
          embedInputs.push(seg)
        }
        segmentMeta.push({ segments, indices })
      } else {
        segmentMeta.push({ segments, indices: [fileInputIndex[fileInputIndex.length - 1]] })
      }
    }
    const allVectors = await fetchEmbeddings(embedInputs, endpoint, { timeoutMs })
    assertGuards(guards)
    const vectors = fileInputIndex.map((idx) => allVectors[idx])
    const segmentVectors = segmentMeta.map(({ segments, indices }) =>
      segments.map((segContent, s) => ({ content: segContent, vector: allVectors[indices[s]] })),
    )
    results.push(commitRecallFiles(targetDb, { files, vectors, segmentVectors }))
  }
  if (results.length === 1) return results[0]
  return { ...mergeCommitResults(results), batches: results }
}

export async function forget({ db, name } = {}) {
  if (!db) throw new MemuError('forget requires a db path', 'MEMU_BAD_ARGUMENT')
  if (!name) throw new MemuError('forget requires a memory name', 'MEMU_BAD_ARGUMENT')
  return forgetRecallFile(db, String(name))
}

export async function probe() {
  const checked = probeBuiltinSqlite()
  return {
    ok: checked.ok,
    version: ENGINE_VERSION,
    sqliteVersion: checked.sqliteVersion,
    fts5: checked.fts5,
    current: engineStatus().current,
  }
}
