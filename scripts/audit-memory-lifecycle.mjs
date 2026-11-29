#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { auditLifecycleEntries } from '../lib/lifecycle-audit.js'

export function parseAuditArgs(argv) {
  const options = { home: null, libraryId: null, now: Date.now(), timeZone: undefined, includeTitles: false, help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--titles') options.includeTitles = true
    else if (arg === '--home' || arg === '--library' || arg === '--now' || arg === '--time-zone') {
      const value = argv[++i]
      if (!value || value.startsWith('--')) throw new Error('missing value for ' + arg)
      if (arg === '--home') options.home = path.resolve(value)
      else if (arg === '--library') options.libraryId = value
      else if (arg === '--time-zone') options.timeZone = value
      else { options.now = Date.parse(value); if (!Number.isFinite(options.now)) throw new Error('invalid --now') }
    } else throw new Error('unknown argument: ' + arg + '; this command is read-only and has no --apply mode')
  }
  if (options.libraryId && !/^lib_[a-zA-Z0-9_-]+$/.test(options.libraryId)) throw new Error('invalid library id')
  if (!options.help && !options.home) throw new Error('--home is required; never infer a launcher profile')
  return options
}

export function runLifecycleAudit(options) {
  const root = path.join(options.home, 'index')
  const names = options.libraryId ? [options.libraryId + '.json'] : fs.readdirSync(root).filter(name => /^lib_[a-zA-Z0-9_-]+\.json$/.test(name)).sort()
  const libraries = []
  const failures = []
  for (const name of names) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(root, name), 'utf8').replace(/^\uFEFF/, ''))
      if (!raw || typeof raw !== 'object' || !raw.entries || typeof raw.entries !== 'object' || Array.isArray(raw.entries)) throw new Error('invalid index schema')
      libraries.push(auditLifecycleEntries(raw, { ...options, libraryId: name.slice(0, -5) }))
    } catch (error) { failures.push({ libraryId: name.slice(0, -5), error: typeof error?.code === 'string' ? error.code : 'INVALID_INDEX' }) }
  }
  return { schemaVersion: 1, dryRun: true, ok: failures.length === 0, libraries, failures }
}

export function main(argv = process.argv.slice(2)) {
  const options = parseAuditArgs(argv)
  if (options.help) {
    console.log('usage: node scripts/audit-memory-lifecycle.mjs --home <plugin-data-dir> [--library lib_id] [--now ISO] [--time-zone Asia/Shanghai] [--titles]')
    console.log('Read-only preview. No writes, backups, model calls or automatic deadline corrections. Titles are omitted by default.')
    return
  }
  const result = runLifecycleAudit(options)
  console.log(JSON.stringify(result, null, 2))
  if (!result.ok) process.exitCode = 1
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main() } catch (error) { console.error('lifecycle audit failed: ' + error.message); process.exitCode = 1 }
}
