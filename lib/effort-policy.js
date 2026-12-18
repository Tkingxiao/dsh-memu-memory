// A (provider, model, effort) combination that the model refused is remembered
// across restarts. Both private consolidation and the read-only maintenance
// review read this table: a refusal is a configuration incompatibility, not a
// transcript or provider outage. The cache is lazy and writes merge under a
// file lock; a failed read never becomes an empty overwrite.
import path from 'node:path'
import { dataDir, readJsonStrict, warn, withFileLock, writeJson } from './paths.js'

// 'off' is the last resort for a non-off configuration: a model that supports
// only "off" must not leave the review queue permanently stuck. An explicit
// "off" remains terminal (see chooseEffort), so it never turns reasoning on.
export const EFFORT_FALLBACKS = Object.freeze(['low', 'medium', 'high', 'max', 'minimal', 'off'])

const effortRefusalCaches = new Map()

function effortRefusalCache() {
  const file = path.resolve(dataDir(), 'effort-refusals.json')
  if (!effortRefusalCaches.has(file)) {
    effortRefusalCaches.set(file, { file, keys: new Set(), loaded: false, dirty: false })
  }
  return effortRefusalCaches.get(file)
}

function readEffortRefusals(file) {
  const result = readJsonStrict(file)
  if (result.missing) return []
  if (!result.ok) throw result.error || new Error('cannot read effort refusals')
  const raw = result.value
  if (raw?.version !== 1 || !Array.isArray(raw.keys) || !raw.keys.every(key => typeof key === 'string')) {
    throw new Error('invalid effort refusals schema')
  }
  return raw.keys
}

function syncEffortRefusals(cache) {
  try {
    if (cache.dirty) {
      withFileLock(cache.file, () => {
        // Re-read inside the lock: another process may have written keys this
        // cache has not seen. A malformed file is an error, never an empty table.
        const keys = new Set([...readEffortRefusals(cache.file), ...cache.keys])
        writeJson(cache.file, { version: 1, keys: [...keys] })
        cache.keys = keys
        cache.loaded = true
        cache.dirty = false
      })
    } else if (!cache.loaded) {
      cache.keys = new Set(readEffortRefusals(cache.file))
      cache.loaded = true
    }
  } catch (error) {
    warn('consolidation effort refusals: ' + String(error?.message || error))
  }
}

/** Recognise the host/provider wording that names the rejected effort. */
export function effortRefusalOf(failure) {
  const m = /provider "([^"]+)" model "([^"]+)" does not support reasoning effort "([^"]+)"/.exec(String(failure || ''))
  return m ? { provider: m[1], model: m[2], effort: m[3], key: [m[1], m[2], m[3]].join('|') } : null
}

export function markEffortRefused(key) {
  const cache = effortRefusalCache()
  const k = String(key)
  if (!cache.keys.has(k)) {
    cache.keys.add(k)
    cache.dirty = true
  }
  syncEffortRefusals(cache)
}

export function isEffortRefused(key) {
  const cache = effortRefusalCache()
  syncEffortRefusals(cache)
  return cache.keys.has(String(key))
}

export function effortRefusalKey(options, effort) {
  return [options?.provider, options?.model, effort].join('|')
}

// Mirror compatibleEffortOptions(), but answer for one concrete effort so the
// caller can step to the next supported rung instead of dropping the effort.
export function effortSupported(options, info, effort) {
  if (!info) return true
  if ((info.provider && info.provider !== options?.provider) || (info.id && info.id !== options?.model)) return true
  const efforts = info.reasoning?.efforts
  if (Array.isArray(efforts)) return efforts.some(row => (row?.id ?? row) === effort)
  return !(info.reasoning === false
    || (info.provider === options?.provider && info.id === options?.model && info.reasoning == null))
}

/**
 * Choose the configured/inherited effort first, then walk the ladder. Values
 * refused for this exact provider/model or explicitly unsupported by model
 * information are skipped. `null` means "do not send an effort".
 */
export function chooseEffort({ options, preferred, info }) {
  if (!preferred) return null
  // 'off' is a user intent to disable reasoning, not a rung to step to or from.
  // If the model does not declare it (or refused it), omit the option instead of
  // silently turning reasoning back on with 'low'.
  if (preferred === 'off') {
    if (!effortSupported(options, info, 'off')) return null
    if (isEffortRefused(effortRefusalKey(options, 'off'))) return null
    return 'off'
  }
  const candidates = []
  for (const value of [preferred, ...EFFORT_FALLBACKS]) {
    if (typeof value === 'string' && value && !candidates.includes(value)) candidates.push(value)
  }
  for (const effort of candidates) {
    if (!effortSupported(options, info, effort)) continue
    if (isEffortRefused(effortRefusalKey(options, effort))) continue
    return effort
  }
  return null
}
