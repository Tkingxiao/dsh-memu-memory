import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { runChecks as runDocDriftChecks } from './check-doc-drift.mjs'

const root = path.resolve(import.meta.dirname, '..')
const failures = []

const check = (label, command, args) => {
  try {
    execFileSync(command, args, { cwd: root, stdio: 'pipe' })
    console.log(`ok   ${label}`)
  } catch (error) {
    failures.push(label)
    console.log(`FAIL ${label}`)
    console.log(String(error.stdout || error.stderr || error.message).trim().split('\n').slice(0, 12).map((l) => `     ${l}`).join('\n'))
  }
}

for (const dir of ['lib', 'scripts', 'tests']) {
  const abs = path.join(root, dir)
  // Packaged installations may omit development-only directories.
  if (!fs.existsSync(abs)) {
    console.log(`skip ${dir}/: directory not present in this install`)
    continue
  }
  for (const file of fs.readdirSync(abs, { recursive: true })) {
    if (!/\.(js|mjs)$/.test(file)) continue
    check(`${dir}/${file}`, process.execPath, ['--check', path.join(dir, file)])
  }
}

// Reserve room within the host instruction budget for injected context.
const budget = (rel, limit) => {
  const bytes = fs.statSync(path.join(root, rel)).size
  if (bytes > limit) failures.push(rel + ' budget')
  console.log(`${bytes > limit ? 'FAIL' : 'ok  '} ${rel} budget (${bytes} / ${limit} bytes)`)
}
budget('AGENTS.md', 60000)

check('text format', process.execPath, ['scripts/check-text-format.mjs'])
check('i18n', process.execPath, ['scripts/check-i18n.mjs'])
// The browser loads the generated graph bundle.
check('graph bundle', process.execPath, ['scripts/build-graph.mjs', '--check'])
// The browser loads the single-closure bundle assembled from lib/client-src.
check('client bundle', process.execPath, ['scripts/build-client.mjs', '--check'])
// Validate the package file whitelist before npm removes duplicate entries.
check('package.json', process.execPath, ['-e', 'const p=JSON.parse(require("fs").readFileSync("package.json","utf8"));if(!Array.isArray(p.files)||new Set(p.files).size!==p.files.length)throw new Error("package.json: files must be an array with no duplicates")'])

// Documentation, tracking and loader contracts distinguish failures from non-applicable checks.
for (const result of runDocDriftChecks(root)) {
  if (result.status === 'ok') {
    console.log(`ok   ${result.label}: ${result.summary}`)
    continue
  }
  if (result.status === 'skipped') {
    console.log(`skip ${result.label}: ${result.summary}`)
    for (const detail of result.details || []) console.log(`     ${detail}`)
    continue
  }
  failures.push(result.label)
  console.log(`FAIL ${result.label}: ${result.summary}`)
  for (const detail of result.details || []) console.log(`     ${detail}`)
}

if (failures.length > 0) {
  console.log(`\n${failures.length} check(s) failed: ${failures.join(', ')}`)
  process.exit(1)
}
console.log('\nall checks passed')
