#!/usr/bin/env node
import process from 'node:process'
import { ENGINE_VERSION, ensureEngine, engineStatus } from '../lib/builtin-engine.js'
import { ensureJsonMigratedToSqlite } from '../lib/sqlite-store.js'
import { dataDir } from '../lib/paths.js'

const args = new Set(process.argv.slice(2))
const json = args.has('--json')

function log(line) {
  if (!json) console.log(line)
}

async function main() {
  if (!json) {
    console.log('dsh-memu-memory engine setup')
    console.log(`target: ${ENGINE_VERSION} (builtin node:sqlite + FTS5)`)
    console.log(`data:   ${dataDir()}`)
    console.log('')
  }

  const result = await ensureEngine({ log })
  const migration = result.ok ? ensureJsonMigratedToSqlite({ force: args.has('--force') || args.has('-f') }) : null
  if (json) {
    console.log(JSON.stringify({ ...result, migration }, null, 2))
  } else if (result.ok) {
    console.log('')
    console.log('dsh-memu-memory builtin engine is ready.')
    console.log(`runtime: ${result.current.python}`)
    console.log(`version: ${result.current.version} (SQLite ${result.current.sqliteVersion})`)
    console.log(`commands: ${(result.current.commands || []).join(', ')}`)
    if (migration?.ok) console.log(`migration: ${migration.migrated} file(s) synced to ${migration.path}`)
    console.log('next: optionally configure an embedding provider or local ONNX model in DSH settings -> MemU.')
  } else {
    console.error('')
    console.error('dsh-memu-memory builtin engine probe failed.')
    console.error(result.error || result.status)
    console.error(`log: ${engineStatus().log}`)
  }
  process.exit(result.ok ? 0 : 1)
}

main().catch((error) => {
  console.error(error?.stack || error)
  process.exit(1)
})
