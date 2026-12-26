import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import semver from 'semver'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const GATE = path.join(REPO, 'scripts', 'check-doc-drift.mjs')
const gate = await import(pathToFileURL(GATE).href)

test('host ranges admit retained prereleases with npm and host gate semantics and match the lock', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const lockPath = new URL('../package-lock.json', import.meta.url)
  const lock = fs.existsSync(lockPath) ? JSON.parse(fs.readFileSync(lockPath, 'utf8')) : null
  const ranges = [manifest.engines.dsh, ...Object.entries(manifest.peerDependencies)
    .filter(([name]) => name.startsWith('@deepseek-ai/dsh-')).map(([, range]) => range)]
  for (const range of ranges) {
    for (const version of manifest.dsh.compatibility.dshReleases) {
      assert.equal(semver.satisfies(version, range), true, `${version}: npm ${range}`)
      assert.equal(semver.satisfies(version, range, { includePrerelease: true }), true, `${version}: host ${range}`)
    }
    for (const version of ['0.2.0', '0.2.1', '0.2.1-rc.5']) {
      assert.equal(semver.satisfies(version, range, { includePrerelease: true }), false, `${version}: ${range}`)
    }
  }
  for (const version of ['0.3.0-alpha.1', '0.3.0-rc.1']) {
    assert.ok(manifest.dsh.compatibility.dshReleases.includes(version), `Missing verified DSH build ${version}`)
  }
  if (lock) {
    assert.equal(lock.version, manifest.version)
    assert.equal(lock.packages[''].version, manifest.version)
    assert.deepEqual(lock.packages[''].engines, manifest.engines)
    assert.deepEqual(lock.packages[''].peerDependencies, manifest.peerDependencies)
    assert.deepEqual(lock.packages[''].devDependencies, manifest.devDependencies)
  }
})

const tempRoots = []
after(() => {
  for (const root of tempRoots) fs.rmSync(root, { recursive: true, force: true })
  tempRoots.length = 0
})

function tempDir() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-drift-test-'))
  tempRoots.push(root)
  return root
}

function write(root, rel, body) {
  const abs = path.join(root, rel)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, body)
}

const MARKER = (value) => '<!-- rpc-method-count: ' + value + ' -->'

// Three real dispatch cases plus decoys: a nested switch case (depth 3), two
// commented-out case labels, and a case in a completely different switch.
const RPC_FIXTURE = "export async function dispatch(ctx, endpoint, payload = {}) {\n"
  + "  switch (endpoint) {\n"
  + "    case 'alpha': {\n"
  + "      // case 'commentedOut': not a dispatch method\n"
  + "      /* case 'blockCommented': not one either */\n"
  + "      switch (endpoint) {\n"
  + "        case 'nestedIgnored': return 1\n"
  + "        default: return 2\n"
  + "      }\n"
  + "    }\n"
  + "    case 'beta': return 3\n"
  + "    case 'gamma': return 4\n"
  + "    default: return null\n"
  + "  }\n"
  + "}\n"
  + "\n"
  + "function otherSwitch(kind) {\n"
  + "  switch (kind) {\n"
  + "    case 'notCounted': return 1\n"
  + "    default: return 0\n"
  + "  }\n"
  + "}\n"

function makeFixture(options = {}) {
  const root = tempDir()
  write(root, 'lib/rpc.js', RPC_FIXTURE)
  if (options.marker !== null) {
    const value = options.marker === undefined ? 3 : options.marker
    write(root, 'README.md', '# Fixture\n\n' + MARKER(value) + '\n')
  }
  write(root, 'tests/loader-register.mjs', "export const registered = true\n")
  write(root, 'tests/loader.mjs', "export const loaded = true\n")
  write(root, 'tests/stubs/dsh-llm.js', "export const llm = true\n")
  write(root, 'tests/stubs/dsh-session.js', "export const session = true\n")
  write(root, 'tests/stubs/dsh-tools.js', "export const tools = true\n")
  write(root, 'tests/sample.test.mjs', "import test from 'node:test'\ntest('fixture', () => {})\n")
  for (const [rel, body] of Object.entries(options.docs || {})) write(root, rel, body)
  return root
}

function initGit(root) {
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'pipe' })
  execFileSync('git', ['add', '-A'], { cwd: root, stdio: 'pipe' })
}

let gitAvailable = true
try {
  execFileSync('git', ['--version'], { stdio: 'pipe' })
} catch {
  gitAvailable = false
}

const detailText = (result) => (result.details || []).join('\n')

test('extractDispatchMethods counts only top-level cases of dispatch()', () => {
  assert.deepEqual(gate.extractDispatchMethods(RPC_FIXTURE), ['alpha', 'beta', 'gamma'])
})

test('route module scanner counts only exported handler methods at object depth', () => {
  const source = [
    'const routes = {',
    '  async alpha(ctx, payload) {',
    '    const nested = {',
    '    async ignored(ctx, payload) { return 1 },',
    '    }',
    '  },',
    '  async beta(ctx, payload) { return 2 },',
    '}',
  ].join('\n')
  assert.deepEqual(gate.extractRouteModuleMethods(source), ['alpha', 'beta'])
})

test('collectRpcMethods reads split route modules and rejects duplicate endpoints', () => {
  const root = tempDir()
  write(root, 'lib/application/routes/alpha-routes.js',
    'const routes = {\n  async first(ctx, payload) { return 1 },\n}\n')
  write(root, 'lib/application/routes/beta-routes.js',
    'const routes = {\n  async second(ctx, payload) { return 2 },\n}\n')
  assert.deepEqual(gate.collectRpcMethods(root), ['first', 'second'])
  write(root, 'lib/application/routes/beta-routes.js',
    'const routes = {\n  async first(ctx, payload) { return 2 },\n}\n')
  assert.throws(() => gate.collectRpcMethods(root), /duplicate RPC route first/)
})

test('doc discovery covers README*.md, AGENTS.md and docs/*.md only', () => {
  const root = makeFixture({ docs: { 'AGENTS.md': '# agents\n', 'docs/notes.md': '# notes\n', 'other.md': '# ignored\n' } })
  assert.deepEqual(gate.docFiles(root), ['AGENTS.md', 'README.md', 'docs/notes.md'])
})

test('missing rpc-method-count marker fails with expected value', () => {
  const root = makeFixture({ marker: null })
  write(root, 'README.md', '# Fixture\n\nNo marker here.\n')
  const result = gate.checkRpcMethodCount(root)
  assert.equal(result.status, 'fail')
  assert.match(result.summary, /no rpc-method-count marker/)
  assert.match(detailText(result), /marker: \(none\)/)
  assert.match(detailText(result), /expected: 3 methods/)
  assert.match(detailText(result), /README\.md/)
})

test('drifted rpc-method-count marker fails and names file, marker and expected', () => {
  const root = makeFixture({ marker: 4 })
  const result = gate.checkRpcMethodCount(root)
  assert.equal(result.status, 'fail')
  const text = detailText(result)
  assert.match(text, /README\.md: marker 4 != expected 3/)
  assert.match(text, /expected: 3 methods/)
})

test('conflicting markers fail even when one value matches', () => {
  const root = makeFixture({ marker: 3, docs: { 'docs/other.md': MARKER(4) + '\n' } })
  const result = gate.checkRpcMethodCount(root)
  assert.equal(result.status, 'fail')
  const text = detailText(result)
  assert.match(text, /README\.md: marker 3/)
  assert.match(text, /docs\/other\.md: marker 4 != expected 3/)
  assert.match(text, /markers disagree: 3, 4/)
})

test('matching marker passes', () => {
  const root = makeFixture({ marker: 3 })
  const result = gate.checkRpcMethodCount(root)
  assert.equal(result.status, 'ok')
  assert.match(result.summary, /3 RPC methods/)
})

test('agreeing markers in several docs pass', () => {
  const root = makeFixture({ marker: 3, docs: { 'docs/a.md': MARKER(3) + '\n', 'docs/b.md': MARKER(3) + '\n' } })
  assert.equal(gate.checkRpcMethodCount(root).status, 'ok')
})

test('no .git means test tracking is skipped, not failed', () => {
  const root = makeFixture()
  const result = gate.checkTestTracking(root)
  assert.equal(result.status, 'skipped')
  assert.match(result.summary, /not applicable/)
  assert.match(result.summary, /npm package install directory/)
  assert.notEqual(result.status, 'fail')
})

test('temp git repo with all tests staged passes test tracking', (t) => {
  if (!gitAvailable) return t.skip('git not available')
  const root = makeFixture()
  initGit(root)
  const result = gate.checkTestTracking(root)
  assert.equal(result.status, 'ok')
  assert.match(result.summary, /3 test \.mjs file\(s\) tracked and staged/)
})

test('untracked test file on disk in a git repo fails test tracking', (t) => {
  if (!gitAvailable) return t.skip('git not available')
  const root = makeFixture()
  initGit(root)
  write(root, 'tests/leaked.test.mjs', "import test from 'node:test'\ntest('leak', () => {})\n")
  const result = gate.checkTestTracking(root)
  assert.equal(result.status, 'fail')
  const text = detailText(result)
  assert.match(text, /untracked\/unstaged: tests\/leaked\.test\.mjs/)
  assert.doesNotMatch(text, /tests\/sample\.test\.mjs/)
  assert.match(result.summary, /1 of 4 test \.mjs file\(s\) are not tracked or staged/)
})

test('loader and stub completeness passes when every required file is non-empty', () => {
  const root = makeFixture()
  const result = gate.checkLoaderStubs(root)
  assert.equal(result.status, 'ok')
  assert.match(result.summary, /5 required loader\/stub file\(s\) present/)
})

test('missing stub fails and is named', () => {
  const root = makeFixture()
  fs.rmSync(path.join(root, 'tests/stubs/dsh-tools.js'))
  const result = gate.checkLoaderStubs(root)
  assert.equal(result.status, 'fail')
  assert.match(detailText(result), /tests\/stubs\/dsh-tools\.js: missing/)
})

test('empty loader fails and reports zero bytes', () => {
  const root = makeFixture()
  write(root, 'tests/loader.mjs', '')
  const result = gate.checkLoaderStubs(root)
  assert.equal(result.status, 'fail')
  assert.match(detailText(result), /tests\/loader\.mjs: empty/)
})

test('suite without any *.test.mjs fails loader/stub completeness', () => {
  const root = makeFixture()
  fs.rmSync(path.join(root, 'tests/sample.test.mjs'))
  const result = gate.checkLoaderStubs(root)
  assert.equal(result.status, 'fail')
  assert.match(detailText(result), /tests\/: no \*\.test\.mjs file/)
})

test('runChecks returns the four gates in order', () => {
  const root = makeFixture()
  assert.deepEqual(gate.runChecks(root).map((entry) => entry.label),
    ['rpc-method-count', 'test-tracking', 'loader-stubs', 'host-versions'])
})

// ---- Gate 4: the cross-version host ledger ----

const LEDGER_SURFACES = [
  '| `rpcGuard` | RPC 入口守卫 | 存在性 | `lib/rpc.js:requestRejectionOf` | warn | requestRejection |',
  '| `schedule` | 定时器 | edit | `lib/salient-wake.js:scheduleFlavor` | skip | global |',
  '| `activation` | startActivation | rootOf | `lib/curator.js:activationUsesFlatSpec` | 换形 | nested |',
  '| `coldLog` | 会话冷读 | 模块候选 | `lib/consolidation-snapshot.js:COLD_LOG_MODULES` | 活视图 | session-query |',
].join('\n')

function ledgerRow(build, overrides = {}) {
  const row = { commit: '66491b05e3', verdict: '源码', grade: 'exact', date: '2026-11-26', ...overrides }
  return `| \`${build}\` | \`${row.commit}\` | ${row.verdict} | ${row.grade} | ${row.date} |`
    + ' `rpcGuard=requestRejection;schedule=global;activation=nested;coldLog=session-query` | 桌面壳 |'
}

function makeHostFixture(options = {}) {
  const root = tempDir()
  write(root, 'lib/rpc.js', 'export function requestRejectionOf(connection, req) { return undefined }\n')
  write(root, 'lib/salient-wake.js', 'export function scheduleFlavor(schedule) { return schedule ? \'global\' : null }\n')
  write(root, 'lib/curator.js', 'export function activationUsesFlatSpec(subagents) { return Boolean(subagents) }\n')
  write(root, 'lib/consolidation-snapshot.js', 'const COLD_LOG_MODULES = []\nexport const reconcile = 1\n')
  if (options.package !== null) {
    write(root, 'package.json', JSON.stringify(options.package
      ?? { dsh: { compatibility: { dshReleases: ['0.2.2-rc.1'] } } }))
  }
  const rows = options.rows ?? [ledgerRow('0.2.2-rc.1')]
  const surfaces = options.surfaces ?? LEDGER_SURFACES
  write(root, 'docs/host-versions.md', '# 台账\n\n## 13.1 核对台账\n\n'
    + '| 宿主构建 | commit | 核对方式 | 判定 | 日期 | 结构指纹 | 未覆盖面 |\n|---|---|---|---|---|---|---|\n'
    + rows.join('\n') + '\n\n## 13.2 宿主面事实矩阵\n\n| 面ID | 宿主表面 | 探测判据 | 落点 | 降级 | 形状 |\n|---|---|---|---|---|---|\n'
    + surfaces + '\n')
  for (const [rel, body] of Object.entries(options.docs || {})) write(root, rel, body)
  return root
}

const hostCheck = (root) => gate.checkHostVersions(root)

test('the seed checker resolves session-data and cordis from the CLI-resolved store peer scope', () => {
  const root = tempDir()
  write(root, 'package.json', '{"type":"module"}')
  const cliEntry = path.join(root, 'apps', 'cli', 'lib', 'bin.js')
  write(root, 'apps/cli/lib/bin.js', '// CLI package-resolution anchor\n')
  const sessionName = '@deepseek-ai/dsh-session'
  const storeName = '@deepseek-ai/dsh-session-store'
  const dataName = '@deepseek-ai/dsh-session-data'
  const cordisName = '@deepseek-ai/cordis'
  const sessionRoot = path.join(root, 'node_modules', ...sessionName.split('/'))
  const storeRoot = path.join(root, 'node_modules', ...storeName.split('/'))
  const storePeerRoot = path.join(storeRoot, 'node_modules', '@deepseek-ai')
  const storeRequireOnly = (name) => {
    const entry = name === dataName ? path.join(storePeerRoot, 'dsh-session-data', 'index.js')
      : name === cordisName ? path.join(storePeerRoot, 'cordis', 'index.js')
        : name === storeName ? path.join(storeRoot, 'index.js') : null
    assert.ok(entry)
    return entry
  }

  write(root, `node_modules/${sessionName}/package.json`, JSON.stringify({
    name: sessionName, version: '0.3.0-alpha.1', type: 'module',
    exports: { '.': './index.js', './package.json': './package.json' },
  }))
  write(root, `node_modules/${sessionName}/index.js`, `
    export function buildForkSeed(events, lastSeq) { return { events, lastSeq } }
    export function checkSessionLog(_id, header, seed, inheritedEventCount) {
      return { header, events: seed.events, inheritedEventCount }
    }
  `)
  write(root, `node_modules/${storeName}/package.json`, JSON.stringify({ name: storeName, type: 'module', exports: './index.js' }))
  write(root, `node_modules/${storeName}/index.js`, `
    export class Session {
      static fromData(data, options) {
        if (options.mode !== 'create') throw new Error('wrong Session mode')
        data.append({ type: 'session/end-seed', seq: data.events.length, data: { inherited: true } })
        return { readEvents: () => data.readEvents() }
      }
    }
  `)
  write(root, `node_modules/${storeName}/node_modules/${dataName}/package.json`, JSON.stringify({ name: dataName, type: 'module', exports: './index.js' }))
  write(root, `node_modules/${storeName}/node_modules/${dataName}/index.js`, `
    export class SessionDataService {
      constructor(ctx) { if (!ctx) throw new Error('service needs Context'); this.ctx = ctx }
      getStates(data) { if (data.service !== this) throw new Error('data is not bound to creator service'); return { asOfSeq: data.events.length - 1, states: {}, meta: {} } }
    }
    export class ArraySessionData {
      constructor(log, service) { this.events = log.events; this.service = service }
      append(event) { this.events.push(event) }
      readEvents() { return Promise.resolve([...this.events]) }
      getStates() { return this.service.getStates(this) }
      close() { return Promise.resolve() }
    }
  `)
  write(root, `node_modules/${storeName}/node_modules/${cordisName}/package.json`, JSON.stringify({ name: cordisName, type: 'module', exports: './index.js' }))
  write(root, `node_modules/${storeName}/node_modules/${cordisName}/index.js`, 'export class Context { constructor() { this.fiber = { dispose: async () => { console.log("context-scope-disposed") } } } }\n')
  assert.equal(fs.existsSync(path.join(sessionRoot, 'node_modules', '@deepseek-ai', 'dsh-session-data')), false,
    'fixture must reproduce dsh-session lacking the peer link')
  assert.equal(fs.existsSync(storeRequireOnly(dataName)), true)
  assert.equal(fs.existsSync(storeRequireOnly(storeName)), true)
  const result = spawnSync(process.execPath, [path.join(REPO, 'scripts/check-seed-compat.mjs'), '--host-cli', cliEntry], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /store peer @deepseek-ai\/dsh-session-data: .*dsh-session-store.*node_modules/)
  assert.match(result.stdout, /SessionData\.getStates\(\): PASS/)
  assert.match(result.stdout, /Session\.readEvents\(\): PASS \(\d+ events; inherited marker at seq \d+\)/)
  assert.match(result.stdout, /Cordis Context fiber\.dispose\(\): PASS/)
  assert.match(result.stdout, /context-scope-disposed/)
  assert.match(result.stdout, /PASS/)
})

test('host-versions: a complete ledger passes', () => {
  const result = hostCheck(makeHostFixture())
  assert.equal(result.status, 'ok', JSON.stringify(result.details))
})

test('host-versions: newer minor builds require ledger evidence and cannot branch running code', () => {
  const root = makeHostFixture({ docs: { 'docs/host-adaptation.md': 'Target `0.3.0-alpha.1`.' } })
  assert.ok(hostCheck(root).details.some(line => line.includes('0.3.0-alpha.1') && line.includes('no row')))
  const declared = makeHostFixture({ rows: [ledgerRow('0.3.0-alpha.1')], package: { dsh: { compatibility: { dshReleases: ['0.3.0-alpha.1'] } } } })
  assert.equal(hostCheck(declared).status, 'ok')
  write(declared, 'lib/versiongate.js', "export const host = '0.3.0-alpha.1'\n")
  assert.ok(hostCheck(declared).details.some(line => line.includes('running code')))
})

test('host-versions: a build named in another doc without a ledger row fails', () => {
  const root = makeHostFixture({ docs: { 'docs/host-adaptation.md': '升到 `0.2.3-alpha.9` 后守卫变了。\n' } })
  const result = hostCheck(root)
  assert.equal(result.status, 'fail')
  assert.ok(result.details.some((line) => line.includes('0.2.3-alpha.9') && line.includes('no row')), result.details.join('\n'))
})

test('host-versions: fenced code does not count as a build claim', () => {
  const root = makeHostFixture({ docs: { 'docs/host-adaptation.md': '```bash\ngit tag dsh-v0.2.9-rc.7\n```\n' } })
  assert.equal(hostCheck(root).status, 'ok')
})

test('host-versions: a renamed probe symbol fails until the ledger is updated', () => {
  const root = makeHostFixture({ surfaces: LEDGER_SURFACES.replace('scheduleFlavor', 'flavourOfSchedule') })
  const result = hostCheck(root)
  assert.equal(result.status, 'fail')
  assert.ok(result.details.some((line) => line.includes('schedule') && line.includes('not found')), result.details.join('\n'))
})

test('host-versions: a row must state how it was verified', () => {
  const root = makeHostFixture({ rows: [ledgerRow('0.2.2-rc.1', { verdict: '大概可以' })] })
  const result = hostCheck(root)
  assert.equal(result.status, 'fail')
  assert.ok(result.details.some((line) => line.includes('核对方式')), result.details.join('\n'))
})

test('host-versions: commit and date columns are checked', () => {
  const root = makeHostFixture({ rows: [ledgerRow('0.2.2-rc.1', { commit: 'HEAD', date: '11-26' })] })
  const result = hostCheck(root)
  assert.equal(result.status, 'fail')
  assert.ok(result.details.some((line) => line.includes('short sha')))
  assert.ok(result.details.some((line) => line.includes('ISO')))
})

test('host-versions: a fingerprint key must be a registered surface', () => {
  const root = makeHostFixture()
  const docFile = path.join(root, 'docs', 'host-versions.md')
  fs.writeFileSync(docFile, fs.readFileSync(docFile, 'utf8')
    .replace('coldLog=session-query', 'cron=session-query'))
  const result = hostCheck(root)
  assert.equal(result.status, 'fail')
  assert.ok(result.details.some((line) => line.includes('cron') && line.includes('not a surface')), result.details.join('\n'))
})

test('host-versions: a host version in running code fails, in a comment it does not', () => {
  const root = makeHostFixture()
  write(root, 'lib/versiongate.js', '// 0.2.3-alpha.1 起守卫换了形状\nexport const probed = true\n')
  assert.equal(hostCheck(root).status, 'ok')
  write(root, 'lib/versiongate.js', 'export const isAlpha = () => host === \'0.2.3-alpha.1\'\n')
  const result = hostCheck(root)
  assert.equal(result.status, 'fail')
  assert.ok(result.details.some((line) => line.includes('versiongate.js') && line.includes('running code')), result.details.join('\n'))
})

test('host-versions: dshReleases must agree with the verified rows', () => {
  const root = makeHostFixture({ rows: [ledgerRow('0.2.2-rc.1'), ledgerRow('0.2.2-rc.2')] })
  const result = hostCheck(root)
  assert.equal(result.status, 'fail')
  assert.ok(result.details.some((line) => line.includes('dshReleases')), result.details.join('\n'))
  const agreed = makeHostFixture({
    rows: [ledgerRow('0.2.2-rc.1'), ledgerRow('0.2.2-rc.2')],
    package: { dsh: { compatibility: { dshReleases: ['0.2.2-rc.1', '0.2.2-rc.2'] } } },
  })
  assert.equal(hostCheck(agreed).status, 'ok')
})

test('host-versions: an install directory without docs/ is skipped, not failed', () => {
  const root = tempDir()
  write(root, 'lib/rpc.js', 'export const shipped = true\n')
  const result = hostCheck(root)
  assert.equal(result.status, 'skipped', JSON.stringify(result))
})

test('host-versions: the shipped ledger itself passes the gate', () => {
  assert.equal(hostCheck(REPO).status, 'ok', JSON.stringify(hostCheck(REPO).details))
})

test('CLI exits 1 and prints FAIL/skip when a gate fails', () => {
  const root = makeFixture({ marker: null })
  const result = spawnSync(process.execPath, [GATE, '--root', root], { encoding: 'utf8' })
  assert.equal(result.status, 1)
  assert.match(result.stdout, /FAIL rpc-method-count/)
  assert.match(result.stdout, /skip test-tracking/)
  assert.match(result.stdout, /1 doc-drift check\(s\) failed: rpc-method-count/)
})

test('CLI exits 0 when all gates pass', () => {
  const root = makeFixture()
  const result = spawnSync(process.execPath, [GATE, '--root', root], { encoding: 'utf8' })
  assert.equal(result.status, 0)
  assert.match(result.stdout, /all doc-drift checks passed/)
})
