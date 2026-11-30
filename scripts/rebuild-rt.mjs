import { rebuildRt, closeRtIndexService } from '../lib/rt-index-service.js'
import { listLibrariesAll } from '../lib/state.js'

const args = process.argv.slice(2)
if (!args.includes('--all') && !args.includes('--library') && !args.includes('--global')) {
  console.error('Usage: node scripts/rebuild-rt.mjs --all | --library <id> | --global')
  process.exitCode = 1
} else {
  const ids = args.includes('--all') ? [...listLibrariesAll().map(item => item.id), null]
    : args.includes('--global') ? [null] : [args[args.indexOf('--library') + 1]]
  let failed = 0
  for (const id of ids) {
    try { if (!rebuildRt(id).ok) failed++ } catch { failed++ }
  }
  console.log(JSON.stringify({ libraries: ids.length, rebuilt: ids.length - failed, failed }))
  process.exitCode = failed ? 1 : 0
}
await closeRtIndexService()
