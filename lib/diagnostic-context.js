import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { dataDir, redactSecrets } from './paths.js'
import { hostSurface } from './host-surface.js'
import { asarPackageAncestry } from './asar-metadata.js'

const PRIVATE_FIELD = /^(?:body|content|title|text|prompt|systemprompt|query|dialogue|dialog|transcript|conversation|messages|history|input|output|stdout|request|response|payload|state|profile|env|environment|headers)$/i
const SECRET_FIELD = /(?:apikey|accesstoken|refreshtoken|authorization|cookie|password|passwd|credential|secret|privatekey|^token$)/i
const REF_FIELD = /^(?:sessionId|libraryId|scopeKey|cwd)$/i
const hash = value => crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 16)
const fieldName = value => String(value).replace(/[-_\s]/g, '')
const withheld = value => `Exception text withheld (chars=${String(value).length}, sha256=${hash(value)}); inspect code and stack`
const safeCode = value => /^[A-Z][A-Z0-9_]{0,79}$/.test(String(value || '')) ? String(value) : 'MEMU_ERROR'

// Match signatures, never the whole foreign sentence. Even a genuine native
// exception can append a request, a model response or user-controlled SQL.
function exceptionMessage(raw) {
  if (raw === 'Memory token budget observation') return raw
  if (raw === 'SQLite failure' || raw === 'Node.js runtime failure') return raw
  if (/^Exception text withheld \(chars=\d+, sha256=[a-f0-9]{16}\); inspect code and stack$/.test(raw)) return raw
  const patterns = [
    [/\bsession header agentPreset must be a string\b/, () => 'session header agentPreset must be a string'],
    [/\bno worker handle after bounded create attempts\b/, () => 'no worker handle after bounded create attempts'],
    [/\bRT_[A-Z0-9_]+\b/, match => match[0]],
    [/\b(ENOENT|EACCES|EPERM|EBUSY|ETIMEDOUT|ECONNREFUSED|ECONNRESET|MODULE_NOT_FOUND)\b/, match => match[1]],
    [/\bSQLITE_[A-Z_]+\b/, () => 'SQLite failure'],
    [/\bERR_[A-Z_]+\b/, () => 'Node.js runtime failure'],
    [/\b(ModuleNotFoundError|ImportError|SyntaxError|TypeError|RangeError)\b/, match => match[1]],
    [/cannot find (module|package)\b/i, match => `Cannot find ${match[1].toLowerCase()}`],
    [/no module named\b/i, () => 'ModuleNotFoundError'],
    [/database (is locked|disk image is malformed)\b/i, match => `database ${match[1].toLowerCase()}`],
    [/failed to (load|start|read|write|open|spawn|connect)\s+(?:the\s+)?(runtime|python|engine|worker|module|package|database|manifest|metadata|index)\b/i, match => `failed to ${match[1].toLowerCase()} ${match[2].toLowerCase()}`],
    [/\b(worker|runtime|engine|vector|python)\s+(timeout|timed out|not installed|not ready|not active|exited|failed)\b/i, match => `${match[1].toLowerCase()} ${match[2].toLowerCase()}`],
    [/\b(invalid JSON|no such file|permission denied|unknown repair action)\b/i, match => match[1].toLowerCase()],
  ]
  for (const [pattern, format] of patterns) {
    const match = raw.match(pattern)
    if (match) return format(match)
  }
  return withheld(raw)
}

function stackFrames(stack) {
  return String(stack || '').split(/\r?\n/).flatMap(line => {
    // Drop the function display name as well as the first error/source line.
    const js = line.match(/^\s+at (?:.*? \()?((?:file:\/\/\/|[A-Za-z]:[\\/]|\/|node:|(?:file:\/\/)?<(?:data|user|plugin)>[\\/])[^\r\n()]+:\d+:\d+)\)?$/)
    if (js) return [`    at ${diagnosticText(js[1], 500)}`]
    const py = line.match(/^\s*File "([^"\r\n]+\.(?:py|pyc))", line (\d+)(?:, in [A-Za-z0-9_<>.]+)?$/)
    return py ? [`  File "${diagnosticText(py[1], 500)}", line ${py[2]}`] : []
  }).slice(0, 24).join('\n') || null
}

export const diagnosticRef = value => value == null ? null : /^ref:[a-f0-9]{16}$/.test(String(value)) ? String(value) : `ref:${hash(value)}`

const TECHNICAL_VALUES = new Set(['ok', 'ready', 'failed', 'error', 'warn', 'info', 'observed', 'unknown', 'absent', 'missing', 'pending', 'running', 'booting', 'closed', 'idle', 'installing', 'verified', 'active', 'inactive', 'degraded', 'skipped', 'not-built', 'download', 'extract', 'verify', 'install', 'load', 'start', 'stop', 'spawn', 'connect', 'read', 'write', 'pip', 'lexical', 'managed-local', 'remote-api', 'api', 'local', 'agent', 'fork', 'worker', 'off', 'shadow', 'on', 'admit', 'requestRejection'])
const TECHNICAL_FIELDS = new Set(['action', 'repair', 'code', 'name', 'version', 'build', 'pluginBuild', 'source', 'operation', 'stage', 'status', 'step', 'phase', 'route', 'mode', 'kind', 'type', 'message', 'reason', 'error', 'lastError', 'stack', 'causes', 'messageRef', 'sessionRef', 'libraryRef', 'sessionId', 'libraryId', 'scopeKey', 'cwd', 'expected', 'actual', 'changedFields', 'catalogId', 'fingerprint', 'file', 'path', 'lockPath', 'modelDir', 'runtimeDir', 'stderr', 'stderrTail', 'owner', 'ageMs', 'at', 'lastAt', 'detail', 'context', 'versions', 'host', 'plugin', 'node', 'runtime', 'model', 'stage', 'retry', 'retryable', 'afterMs', 'errno', 'syscall', 'signal', 'exitCode', 'statusCode', 'partial', 'deferred', 'totalEntitiesExact'])
const TECHNICAL_IDS = new Set(['onnxruntime-node', 'memu-cli', 'dsh-memu-memory', '@deepseek-ai/dsh', 'runtime', 'sources', 'dimension', 'pooling', 'prefixes', 'files', 'model', 'tokenizer', 'fingerprint', 'embed', 'recall', 'consolidation', 'inbound', 'engine-backend', 'worker-status', 'engine-metadata', 'vector-profile', 'state-metadata', 'environment-check', 'warn-sink', 'embedding-worker', 'vector-bootstrap', 'engine-bootstrap', 'startup-check', 'entity-repair', 'repair', 'pre-step', 'guide', 'rollback', 'listener', 'final-flush', 'prompts', 'startup', 'dispatch', 'register', 'accounting', 'write', 'start', 'read', 'export', 'import', 'injection-turn', 'session-event', 'state-flush', 'prompt-sync', 'turn-log-recorder', 'startup-summary', 'inject', 'index', 'rpc', 'rpc.dispatch', 'rpc.register', 'paths.withFileLock'])
const COUNTER_FIELDS = new Set(['schemaVersion', 'turn', 'limit', 'estimated', 'remaining', 'messageCount', 'totalEntities', 'scanned', 'entityLimit', 'failedLibraries', 'skippedLibraries', 'failures', 'carried', 'expired', 'maxWindows'])
for (const stage of ['create', 'restrict', 'observe', 'followup', 'wait', 'parse']) {
  TECHNICAL_VALUES.add(stage)
  TECHNICAL_IDS.add(stage)
}
TECHNICAL_IDS.add('maintenance-review')
TECHNICAL_IDS.add('rebuild')

const ENTITY_MERGE_REASONS = new Set(['containment', 'edit-distance', 'name-core'])
const ENTITY_KINDS = new Set(['person', 'place', 'thing', 'org'])
const ENTITY_MERGE_DETAIL_VERSION = 1
const ENTITY_MERGE_NAME_LIMIT = 160
const ENTITY_MERGE_CANDIDATE_LIMIT = 20

function safeEntityName(value) {
  if (typeof value !== 'string') return null
  const raw = value.slice(0, ENTITY_MERGE_NAME_LIMIT * 4)
  const text = diagnosticText(raw, ENTITY_MERGE_NAME_LIMIT)
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
  return text || null
}

function safeEntityRef(value) {
  return typeof value === 'string' && (/^ent[-_][a-z0-9_-]{1,150}$/i.test(value) || /^ref:[a-f0-9]{16}$/.test(value))
    ? diagnosticRef(value) : null
}

/**
 * Names are intentionally retained here: this is the one diagnostic payload
 * that is meant to let a person identify a graph candidate. The caller must
 * obtain the pair through the graph visibility API before using this projection.
 * The write-capable reviewToken is never exported; signature is only its stable
 * diagnostic reference.
 */
export function diagnosticEntityMergeCandidate(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const source = value.source && typeof value.source === 'object' ? value.source : value
  const target = value.target && typeof value.target === 'object' ? value.target : value
  const sourceName = safeEntityName(source.name ?? value.sourceName)
  const targetName = safeEntityName(target.name ?? value.targetName)
  const sourceKind = ENTITY_KINDS.has(source.kind) ? source.kind : null
  const targetKind = ENTITY_KINDS.has(target.kind) ? target.kind : null
  const kind = sourceKind && sourceKind === targetKind && (!value.kind || value.kind === sourceKind) ? sourceKind : null
  const reason = ENTITY_MERGE_REASONS.has(value.reason) ? value.reason : null
  const rawSignature = value.signature ?? value.reviewToken
  const signature = /^ref:[a-f0-9]{16}$/.test(String(rawSignature || ''))
    ? String(rawSignature) : /^[a-f0-9]{64}$/i.test(String(rawSignature || '')) ? diagnosticRef(rawSignature) : null
  if (!sourceName || !targetName || !kind || !reason || !signature) return null
  return {
    source: { name: sourceName, kind: sourceKind || kind, ref: safeEntityRef(source.id ?? source.ref ?? value.sourceId) },
    target: { name: targetName, kind: targetKind || kind, ref: safeEntityRef(target.id ?? target.ref ?? value.targetId) },
    kind, reason, signature,
    pending: value.pending !== false,
  }
}

function nonNegativeCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

function safeCursor(value) {
  return typeof value === 'string' && value.length <= 180 && /^m1\.[a-f0-9]{64}\.\d{1,9}\.\d{1,9}$/.test(value) ? value : null
}

/** Fixed schema for the graph candidate part of ENTITY_FRAGMENT_SUSPECTED. */

function evidenceString(value, key) {
  if (/^\[value withheld; chars=\d+, sha256=[a-f0-9]{16}\]$/.test(value)) return value
  if (/^(?:message|reason|error|lastError)$/i.test(key)) return exceptionMessage(value)
  if (/^(?:sessionRef|libraryRef|messageRef)$/i.test(key)) return diagnosticRef(value)
  if (/^(?:stage|status|step|phase|route|mode|kind|type)$/i.test(key) && TECHNICAL_VALUES.has(value)) return value
  if (/^(?:code)$/i.test(key)) return safeCode(value)
  if (/^(?:version|build|pluginBuild|host|plugin|node|expected|actual)$/i.test(key) && /^(?:v?\d+(?:\.\d+){1,3}(?:[-+.][A-Za-z0-9.-]+)?|[a-f0-9]{16,64})$/.test(value)) return value
  if (/^(?:action|repair)$/i.test(key) && /^(?:release-stale-locks|resign-vector-profile|repoint-runtime-dir|reinstall-runtime|reinstall-model|rebuild-vector-index|reinstall-engine|merge-entity-fragments)$/.test(value)) return value
  if (/^(?:source|operation|catalogId|name|changedFields)$/i.test(key) && TECHNICAL_IDS.has(value)) return value
  if (/^(?:at|lastAt)$/i.test(key) && /^\d{4}-\d\d-\d\dT[0-9:.+-]+Z?$/.test(value)) return value.slice(0, 40)
  if (/fingerprint/i.test(key) && /^[a-f0-9]{16,64}$/.test(value)) return value
  // File paths, arbitrary labels and unknown string fields can be user data.
  return `[value withheld; chars=${value.length}, sha256=${hash(value)}]`
}

/** No environment/config dump: only secret values are consulted for redaction. */
export function diagnosticText(value, limit = 2000) {
  let text = redactSecrets(String(value ?? ''))
  const secrets = Object.entries(process.env).filter(([key, val]) => SECRET_FIELD.test(fieldName(key)) && typeof val === 'string' && val.length >= 4)
  for (const [, secret] of secrets) text = text.split(secret).join('[REDACTED]')
  text = text
    .replace(/\b(Bearer|Basic)\s+[^\s,;"']+/gi, '$1 [REDACTED]')
    .replace(/((?:api[-_]?key|access[-_]?token|refresh[-_]?token|authorization|cookie|password|passwd|secret|credential|token)\s*["']?\s*[:=]\s*["']?)[^\s"',;&}\]]+/gi, '$1[REDACTED]')
    .replace(/([?&])[^=&#\s]+=[^&#\s]*/g, '$1[REDACTED_QUERY]')
    .replace(/(?:<\s*(?:memory|conversation|dialogue|prompt)[^>]*>)[\s\S]*/gi, '[REDACTED_CONTENT]')
    .replace(/(["']?(?:body|content|prompt|query|dialogue|transcript|messages|stdout)["']?\s*[:=]\s*)[\s\S]*/gi, '$1[REDACTED_CONTENT]')
  const roots = [[dataDir(), '<data>'], [os.homedir(), '<user>']].filter(([root]) => root && root.length > 3).sort((a, b) => b[0].length - a[0].length)
  for (const [root, label] of roots) {
    const escaped = root.replace(/\\/g, '/').replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\//g, '[\\\\/]')
    text = text.replace(new RegExp(escaped, process.platform === 'win32' ? 'gi' : 'g'), label)
  }
  return text.slice(0, limit)
}

export function diagnosticValue(value, { maxDepth = 6 } = {}) {
  const seen = new WeakSet()
  const visit = (item, depth, key = '') => {
    const name = fieldName(key)
    if (SECRET_FIELD.test(name) || PRIVATE_FIELD.test(name)) return '[REDACTED]'
    if (REF_FIELD.test(key)) return diagnosticRef(item)
    if (depth > maxDepth) return '[depth]'
    if (item == null || typeof item === 'boolean') return item ?? null
    if (typeof item === 'number') return Number.isFinite(item) ? item : null
    if (typeof item === 'string' && /^stderr(?:Tail)?$/i.test(key)) {
      const lines = item.split(/\r?\n/).slice(-40)
      const technical = lines.map(line => /^(?:[A-Z][A-Z0-9_]*_API_KEY|API_KEY)\s*=/.test(line) ? line.replace(/=.*/, '=[REDACTED]') : exceptionMessage(line))
        .filter(line => !line.startsWith('Exception text withheld'))
      return technical.length ? [...new Set(technical)].join('\n').slice(0, 2000) : `[process output withheld; chars=${item.length}, sha256=${hash(item)}]`
    }
    if (typeof item === 'string' && /stack/i.test(key)) return stackFrames(item)
    if (typeof item === 'string') return evidenceString(item, key)
    if (typeof item !== 'object') return null
    if (seen.has(item)) return '[circular]'
    seen.add(item)
    if (item instanceof Error || (typeof item.message === 'string' && ('stack' in item || 'causes' in item))) return diagnosticError(item)
    if (Array.isArray(item)) return item.slice(0, 40).map(child => visit(child, depth + 1, key))
    const out = {}
    for (const field of Object.keys(item).slice(0, 64)) {
      if (['__proto__', 'constructor', 'prototype'].includes(field)) continue
      const safeField = TECHNICAL_FIELDS.has(field) || COUNTER_FIELDS.has(field) || /^field:[a-f0-9]{16}$/.test(field) || PRIVATE_FIELD.test(fieldName(field)) || SECRET_FIELD.test(fieldName(field)) ? field : `field:${hash(field)}`
      try { out[safeField] = visit(item[field], depth + 1, field) } catch { out[safeField] = '[unreadable]' }
    }
    return out
  }
  try { return visit(value, 0) } catch { return null }
}

/** Reconstruct only fixed counters from older token events that omitted context. */
export function diagnosticContext(code, value, detail) {
  const safe = diagnosticValue(value)
  const context = safe && typeof safe === 'object' && !Array.isArray(safe) ? safe : {}
  if (code === 'MEMU_TOKEN_BUDGET' && detail?.schemaVersion === 1) {
    if (detail.sessionId != null) context.sessionRef = diagnosticRef(detail.sessionId)
    for (const key of ['turn', 'limit', 'estimated', 'remaining']) {
      const count = nonNegativeCount(detail[key])
      if (count !== null) context[key] = count
    }
    const messageCount = nonNegativeCount(detail.messages)
    if (messageCount !== null) context.messageCount = messageCount
  }
  return Object.keys(context).length ? context : null
}

/** Token schema v1 contains counters and fixed labels, never message payloads. */
export function diagnosticDetail(code, value) {
  if (code === 'ENTITY_FRAGMENT_SUSPECTED' && value && typeof value === 'object' && !Array.isArray(value)) {
    const count = item => nonNegativeCount(item)
    return {
      ...(count(value.similar) !== null ? { similar: count(value.similar) } : {}),
      ...(count(value.libraries) !== null ? { libraries: count(value.libraries) } : {}),
    }
  }
  if (code !== 'MEMU_TOKEN_BUDGET' || value?.schemaVersion !== 1) return diagnosticValue(value)
  const count = item => Number.isSafeInteger(item) && item >= 0 ? item : null
  const exact = (item, expected) => item === expected ? expected : null
  const counters = (object, fields) => Object.fromEntries(fields.map(key => [key, count(object?.[key])]))
  const attribution = item => exact(item, 'whole-request')
  const unverified = item => exact(item, 'unverified')
  const usage = value.requestUsage?.last
  const reason = 'public usage is whole-request; no memory-block attribution or public tokenizer verified'
  try {
    return {
      schemaVersion: 1,
      ...(value.sessionId != null ? { sessionId: diagnosticRef(value.sessionId) } : {}),
      ...counters(value, ['turn', 'limit', 'estimated', 'remaining', 'messages', 'admittedEstimated', 'reservedEstimated']),
      estimator: exact(value.estimator, 'budget.estTokens'), memoryActual: null,
      calibration: unverified(value.calibration), calibrationFactor: null,
      reason: exact(value.reason, reason),
      ratioBuckets: Object.fromEntries(['latin', 'mixed', 'cjk'].map(bucket => [bucket, {
        ...counters(value.ratioBuckets?.[bucket], ['messages', 'estimated']),
        actual: null, status: unverified(value.ratioBuckets?.[bucket]?.status),
      }])),
      requestUsage: {
        requests: count(value.requestUsage?.requests), attribution: attribution(value.requestUsage?.attribution),
        last: usage && typeof usage === 'object' ? {
          ...counters(usage, ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens', 'reasoningTokens', 'totalTokens', 'promptTokens']),
          source: exact(usage.source, 'session/event.assistant/message.data.usage'), attribution: attribution(usage.attribution),
        } : null,
      },
    }
  } catch { return null }
}

/** Only process counters and fixed codes; never adjacency keys or graph data. */
export function diagnosticGraphAdjacency(value) {
  const counters = (object, fields) => Object.fromEntries(fields.map(key => [key,
    Number.isSafeInteger(object?.[key]) && object[key] >= 0 ? object[key] : null]))
  return {
    ...counters(value, ['loads', 'hits', 'fallbacks', 'published', 'publishFailures', 'evictedIdentities']),
    lastError: /^GRAPH_ADJACENCY_(?:MISSING|STALE|CORRUPT|UNSAFE|IO|CAPACITY)$/.test(value?.lastError) ? value.lastError : null,
    cache: { ...counters(value?.cache, ['size', 'bytes', 'maxBytes', 'maxEntries', 'ttlMs', 'hits', 'misses', 'evictions', 'expirations', 'oversized']),
      byteAccounting: value?.cache?.byteAccounting === 'estimate' ? 'estimate' : null },
    limits: counters(value?.limits, ['maxBytes', 'maxEntries', 'ttlMs', 'maxDiskBytes', 'maxIdentities', 'maxIndexBytes', 'maxNodesBytes', 'maxNodes', 'maxEdges', 'slots']),
  }
}

/** Foreign exception text may quote user input. Retain technical evidence only. */
export function diagnosticError(error) {
  const seen = new Set()
  const shape = current => {
    const raw = String(current?.message || current || 'unknown failure')
    const code = safeCode(current?.code || String(current?.name || 'MEMU_ERROR').toUpperCase())
    const name = /^(?:Error|[A-Za-z][A-Za-z0-9]{0,60}(?:Error|Exception))$/.test(current?.name) ? current.name : 'Error'
    const facts = {}
    for (const key of ['errno', 'exitCode', 'status', 'statusCode']) if (Number.isFinite(current?.[key])) facts[key] = current[key]
    if (/^(?:open|read|write|stat|access|rename|mkdir|spawn|connect|listen|unlink|scandir)$/.test(current?.syscall)) facts.syscall = current.syscall
    if (/^SIG[A-Z0-9]{1,12}$/.test(current?.signal)) facts.signal = current.signal
    const messageLength = Number.isSafeInteger(current?.messageLength) && current.messageLength >= 0 ? current.messageLength : raw.length
    return { name, code, message: exceptionMessage(raw), messageLength, stack: stackFrames(current?.stack),
      messageRef: /^ref:[a-f0-9]{16}$/.test(current?.messageRef) ? current.messageRef : diagnosticRef(raw), ...facts }
  }
  try {
    const result = { ...shape(error), causes: [] }
    let current = error
    for (let i = 0; i < 4; i++) {
      if (!current || typeof current !== 'object' || seen.has(current)) break
      seen.add(current)
      current = current.cause || current.detail?.error
      if (!current || seen.has(current)) break
      result.causes.push(shape(current))
    }
    // Persisted structured errors use an array instead of native Error.cause.
    for (const cause of Array.isArray(error?.causes) ? error.causes : []) {
      if (result.causes.length >= 4) break
      if (!cause || seen.has(cause)) continue
      seen.add(cause)
      result.causes.push(shape(cause))
    }
    return result
  } catch { return { name: 'Error', code: 'MEMU_ERROR', message: 'Exception could not be inspected safely', stack: null, causes: [] } }
}

function publicPackage(file) {
  const stat = fs.statSync(file)
  if (!stat.isFile() || stat.size > 256 * 1024) throw new Error('invalid package metadata')
  const value = JSON.parse(fs.readFileSync(file, 'utf8'))
  return { name: String(value.name || ''), version: typeof value.version === 'string' ? value.version : null }
}

function rpcImplementationBuild() {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(fileURLToPath(new URL('./rpc.js', import.meta.url)))).digest('hex').slice(0, 16)
  } catch {
    return null
  }
}

/** Only the running entry's package ancestry is evidence of host identity. */
export function detectDiagnosticHost({ entrypoint = process.argv[1] } = {}) {
  const hostPackages = new Set(['@deepseek-ai/dsh', '@deepseek-ai/dsh-desktop-host'])
  if (entrypoint) {
    try {
      for (const meta of asarPackageAncestry(entrypoint)) {
        if (hostPackages.has(meta.name)) return { version: meta.version, package: meta.name, source: 'running-entry/asar/package.json', evidence: diagnosticText(meta.file), status: meta.version ? 'observed' : 'unknown' }
      }
    } catch { /* Missing or malformed archive metadata is not identity evidence. */ }
    try {
      let directory = path.dirname(fs.realpathSync(entrypoint))
      for (let i = 0; i < 12; i++) {
        const file = path.join(directory, 'package.json')
        try {
          const meta = publicPackage(file)
          if (hostPackages.has(meta.name)) return { version: meta.version, package: meta.name, source: 'running-entry/package.json', evidence: diagnosticText(file), status: meta.version ? 'observed' : 'unknown' }
        } catch {}
        const parent = path.dirname(directory)
        if (parent === directory) break
        directory = parent
      }
    } catch {}
  }
  return { version: null, package: null, source: 'unavailable', evidence: 'The running entry could not be associated with DSH CLI or desktop-host package metadata, including ASAR ancestry; installed copies and folder names are not runtime evidence.', status: 'unknown' }
}

let identity = null
export function diagnosticRuntime() {
  if (!identity) {
    let plugin = { name: 'dsh-memu-memory', version: null, build: rpcImplementationBuild(), source: 'unavailable' }
    try { plugin = { ...publicPackage(fileURLToPath(new URL('../package.json', import.meta.url))), build: rpcImplementationBuild(), source: 'plugin/package.json' } } catch {}
    identity = {
      host: detectDiagnosticHost(), plugin,
      node: { version: process.version, modules: process.versions.modules, napi: process.versions.napi },
      os: { platform: process.platform, arch: process.arch, release: os.release() },
    }
  }
  // This projection contains only package/process metadata and registered probe
  // labels; applying the foreign-payload redactor would erase useful identities.
  return { ...identity, host: { ...identity.host, capabilities: hostSurface() } }
}

export function diagnosticPolicy(code, scope = 'plugin', level = 'error') {
  const text = String(code || '').toUpperCase()
  const layer = /^(?:LOCAL_VECTOR|VECTOR_)/.test(text) ? 'vector'
    : /^(?:MEMU_(?:ENGINE|COMMAND|SPAWN|RESIDENT)|ENGINE_)/.test(text) ? 'engine'
      : /^(?:RT_|WORKER_|CONSOLIDATION_)/.test(text) ? 'workers'
        : /(?:STORE|LOCK|JOURNAL|STORAGE|INDEX_READ|STATE_)/.test(text) ? 'state'
          : /^(?:RPC_|HOST_)/.test(text) ? text.startsWith('RPC_') ? 'rpc' : 'host'
            : ['engine', 'vector', 'host', 'rpc', 'workers', 'state'].includes(scope) ? scope : 'plugin'
  if (level === 'info' || text === 'MEMU_TOKEN_BUDGET') return {
    layer, retry: { retryable: false, afterMs: null },
    action: text === 'MEMU_TOKEN_BUDGET'
      ? 'Informational token budget observation. Estimated memory tokens are not actual usage; actual memory-block attribution is unverified. No repair or retry is required.'
      : 'Informational diagnostic event. No failure or retry is implied.',
  }
  const retryable = /(?:BUSY|TIMEOUT|TIMEDOUT|ECONN|WORKER_EXITED|BUILD_STALE|SOURCE_CHANGED|ARTIFACT_CHANGED)/.test(text)
  const action = text === 'CONSOLIDATION_PROXY_ZERO_TOOLS' ? 'Antigravity 整理未调用工具。请检查 dsh-agy-link 的 mcpBridge 或改用原生支持工具的整理模型，然后手动整理。'
    : text === 'CONSOLIDATION_TOOLS_UNAVAILABLE' ? '请检查预设是否提供 memu_private_remember / memu_private_update，修复后手动整理。'
    : text === 'CONSOLIDATION_EXTRA_TOOLS' ? '整理子会话中仍有额外工具，请检查宿主预设与工具限制。'
    : text === 'CONSOLIDATION_GUARDED_TOOLS' ? '整理可继续。若要减少工具说明占用，请检查给子会话注册这些工具的预设或插件。'
    : layer === 'engine' ? 'Inspect the engine metadata and executable; reinstall only after confirming the failure.'
    : layer === 'vector' ? 'Inspect the active profile, runtime/model files and embedding worker; use the matching confirmed repair.'
      : layer === 'state' ? 'Preserve the affected data; inspect read protection, disk permissions and locks before retrying.'
        : layer === 'host' || layer === 'rpc' ? 'Compare the observed host capabilities and admission/registration evidence; preserve the request correlation id.'
          : layer === 'workers' ? 'Inspect worker lifecycle and source fallback; retry after backoff or rebuild the disposable index.'
            : 'Use the operation, cause codes and stack call sites to locate the plugin failure.'
  return { layer, retry: { retryable, afterMs: retryable ? 30000 : null }, action }
}
