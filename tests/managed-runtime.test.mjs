import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { c as tarCreate } from 'tar'
import { USTC_UV_BASE, USTC_PYTHON_BASE, PYTHON_OFFICIAL_BASE } from '../lib/engine-sources.js'
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-runtime-'))
process.env.DSH_MEMU_HOME = home
const { ensureManagedPython, verifyRuntimeArchive, UV_VERSION, MANAGED_PYTHON } = await import('../lib/managed-runtime.js')
test.after(() => fs.rmSync(home, { recursive: true, force: true }))
test('runtime downloads cannot execute unless their pinned SHA256 matches', () => {
  const data = Buffer.from('not a trusted runtime')
  assert.throws(() => verifyRuntimeArchive(data, '0'.repeat(64)), /checksum mismatch/)
  assert.doesNotThrow(() => verifyRuntimeArchive(data, crypto.createHash('sha256').update(data).digest('hex')))
})
test('managed Python discovery is pinned and all write directories stay inside engine', async () => {
  const binary = path.join(home, 'engine', 'runtime', `uv-${UV_VERSION}`, process.platform === 'win32' ? 'uv.exe' : 'uv')
  fs.mkdirSync(path.dirname(binary), { recursive: true })
  fs.writeFileSync(binary, 'fixture; never executed')
  const assets = {
    'win32-x64': ['uv-x86_64-pc-windows-msvc.zip', 'a2a8820d5eea32f08ef467ef3b7f66883a9b076d5737a2fc2fbb5f458d1bb50f'],
    'win32-arm64': ['uv-aarch64-pc-windows-msvc.zip', 'c2426c0c8e28b53d8c440e47a18d96ad4db51e159866c0e81435b196d7f0081c'],
    'linux-x64': ['uv-x86_64-unknown-linux-gnu.tar.gz', 'f29c3e94ffabd7e6f3ba521dba169a9b7ec12100bf3257087f0f24f6123f3645'],
    'linux-arm64': ['uv-aarch64-unknown-linux-gnu.tar.gz', '229e194255c7958d86d56e8790d969a6f74736592133f0dfd0076f754c642c1d'],
    'darwin-x64': ['uv-x86_64-apple-darwin.tar.gz', '63ba17fdda55ad1a230d4b37fc6017ffa10c23688c83818bd3bfdf914c652a02'],
    'darwin-arm64': ['uv-aarch64-apple-darwin.tar.gz', '60fbd5c8a1ed681845eea28d9d622fcde03c51e91a43465b64a1e17db1ed3472'],
  }
  const asset = assets[process.platform + '-' + process.arch]
  const fingerprint = crypto.createHash('sha256').update(fs.readFileSync(binary)).digest('hex')
  fs.writeFileSync(path.join(path.dirname(binary), 'verified.json'), JSON.stringify({ version: UV_VERSION, archive: asset[0], archiveSha256: asset[1], executableBytes: fs.statSync(binary).size, executableSha256: fingerprint }))
  const python = path.join(home, 'engine', 'runtime', 'python', 'python.exe')
  fs.mkdirSync(path.dirname(python), { recursive: true })
  fs.writeFileSync(python, 'fixture')
  const calls = []
  const result = await ensureManagedPython({
    settings: { engineAllowUnpinned: false }, env: {},
    run: async (cmd, args, options) => {
      calls.push({ cmd, args, options })
      return { code: 0, stdout: args[0] === '--version' ? `uv ${UV_VERSION}\n` : args[1] === 'find' ? python + '\n' : '' }
    },
    fetcher: async () => { throw new Error('must reuse the managed runtime') },
  })
  assert.equal(result.version.raw, MANAGED_PYTHON)
  assert.equal(result.hasPip, false)
  for (const call of calls) for (const key of ['UV_PYTHON_INSTALL_DIR', 'UV_CACHE_DIR', 'UV_PYTHON_BIN_DIR']) assert.ok(call.options.env[key].startsWith(path.join(home, 'engine')))
  assert.ok(calls.some(call => call.options.env.UV_PYTHON_PREFERENCE === 'only-managed' && call.args.includes('--no-python-downloads')))
})
test('tampered or legacy uv metadata is never executed', async () => {
  const previousHome = process.env.DSH_MEMU_HOME
  const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-runtime-tamper-'))
  process.env.DSH_MEMU_HOME = isolated
  try {
    const binary = path.join(isolated, 'engine', 'runtime', `uv-${UV_VERSION}`, process.platform === 'win32' ? 'uv.exe' : 'uv')
    fs.mkdirSync(path.dirname(binary), { recursive: true })
    fs.writeFileSync(binary, 'trusted fixture')
    fs.writeFileSync(path.join(path.dirname(binary), 'verified.json'), JSON.stringify({ version: UV_VERSION, archive: 'legacy', sha256: '0'.repeat(64) }))
    let executed = false
    await assert.rejects(ensureManagedPython({
      settings: { engineAllowUnpinned: false }, env: {},
      run: async () => { executed = true; return { code: 0, stdout: `uv ${UV_VERSION}` } },
      fetcher: async () => { throw new Error('replacement required') },
    }), /replacement required/)
    assert.equal(executed, false)
  } finally {
    process.env.DSH_MEMU_HOME = previousHome
    fs.rmSync(isolated, { recursive: true, force: true })
  }
})

test('a discovered interpreter outside the plugin directory is refused', async () => {
  await assert.rejects(ensureManagedPython({
    settings: { engineAllowUnpinned: false }, env: {},
    run: async (_cmd, args) => ({ code: 0, stdout: args[0] === '--version' ? `uv ${UV_VERSION}` : 'C:/outside/python.exe' }),
  }), /escaped/)
})

test('Python fallback survives thrown mirror failures and explicitly replaces inherited mirror configuration', async () => {
  const attempts = []
  const python = path.join(home, 'engine', 'runtime', 'python', 'python.exe')
  const previous = process.env.UV_PYTHON_INSTALL_MIRROR
  process.env.UV_PYTHON_INSTALL_MIRROR = 'https://broken.inherited.example'
  try {
    const result = await ensureManagedPython({ settings: { engineAllowUnpinned: false }, env: {},
      run: async (_cmd, args, options) => {
        if (args[0] === '--version') return { code: 0, stdout: `uv ${UV_VERSION}` }
        const mirror = options.env.UV_PYTHON_INSTALL_MIRROR
        if (args[1] === 'install') { attempts.push(mirror); if (mirror === USTC_PYTHON_BASE) throw new Error('mirror timed out') }
        return { code: 0, stdout: args[1] === 'find' ? python : '' }
      }, fetcher: async () => { throw new Error('reuse verified uv') } })
    assert.equal(result.cmd, python)
    assert.deepEqual(attempts, [USTC_PYTHON_BASE, PYTHON_OFFICIAL_BASE])
  } finally {
    if (previous === undefined) delete process.env.UV_PYTHON_INSTALL_MIRROR
    else process.env.UV_PYTHON_INSTALL_MIRROR = previous
  }
})

test('a dead network names every source and keeps the transport cause', async () => {
  const previousHome = process.env.DSH_MEMU_HOME
  const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-runtime-offline-'))
  process.env.DSH_MEMU_HOME = isolated
  try {
    const failure = new TypeError('fetch failed')
    failure.cause = Object.assign(new Error('connect ECONNRESET 20.27.177.113:443'), { code: 'ECONNRESET' })
    await assert.rejects(ensureManagedPython({
      run: async () => ({ code: 0, stdout: '' }),
      fetcher: async () => { throw failure },
      settings: {},
      env: {},
    }), (error) => {
      assert.match(error.message, /USTC mirror 0\.13\.6/)
      assert.match(error.message, /GitHub releases 0\.13\.6/)
      assert.match(error.message, /ECONNRESET/)
      assert.match(error.message, /DSH_MEMU_PYTHON/)
      return true
    })
  } finally {
    process.env.DSH_MEMU_HOME = previousHome
    fs.rmSync(isolated, { recursive: true, force: true })
  }
})

// The Linux/macOS branch extracts a tar.gz; the Windows branch unzips a zip. On a
// Windows host the former was never exercised, so this test switches the platform
// to linux and serves a constructed tarball from a fake rolling mirror.
test('linux gnu tarballs install through rolling mirrors by default without reaching GitHub', async () => {
  const previousHome = process.env.DSH_MEMU_HOME
  const previousPlatform = process.platform
  const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-runtime-linux-'))
  const tarWork = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-runtime-tar-'))
  process.env.DSH_MEMU_HOME = isolated
  try {
    fs.mkdirSync(path.join(tarWork, 'uv-x86_64-unknown-linux-gnu'), { recursive: true })
    fs.writeFileSync(path.join(tarWork, 'uv-x86_64-unknown-linux-gnu', 'uv'), '#!/bin/sh\necho uv\n', { mode: 0o755 })
    const archivePath = path.join(tarWork, 'uv.tar.gz')
    await tarCreate({ gzip: true, file: archivePath, cwd: tarWork }, ['uv-x86_64-unknown-linux-gnu'])
    const bytes = fs.readFileSync(archivePath)
    const digest = crypto.createHash('sha256').update(bytes).digest('hex')

    const pythonPath = path.join(isolated, 'engine', 'runtime', 'python', 'cpython-3.12.16-x86_64-unknown-linux-gnu', 'bin', 'python3')
    fs.mkdirSync(path.dirname(pythonPath), { recursive: true })
    fs.writeFileSync(pythonPath, '')

    const textResponse = (text) => ({ ok: true, headers: { get: () => null }, text: async () => text })
    const bytesResponse = (data) => ({
      ok: true,
      headers: { get: () => String(data.length) },
      body: (async function* () { yield data })(),
      text: async () => data.toString(),
    })
    const requested = []
    const fetcher = async (url) => {
      requested.push(url)
      if (url === `${USTC_UV_BASE}/`) return textResponse('<a href="/github-release/astral-sh/uv/0.13.10/">0.13.10</a>')
      if (url === `${USTC_UV_BASE}/0.13.10/sha256.sum`) return textResponse(`${digest} *uv-x86_64-unknown-linux-gnu.tar.gz`)
      if (url === `${USTC_UV_BASE}/0.13.10/uv-x86_64-unknown-linux-gnu.tar.gz`) return bytesResponse(bytes)
      if (url === `${USTC_PYTHON_BASE}/LatestRelease/`) {
        return textResponse('/x/20261124/cpython-3.12.16%2B20261124-x86_64-unknown-linux-gnu-install_only.tar.gz')
      }
      throw new Error(`unexpected URL: ${url}`)
    }
    const run = async (_cmd, args) => {
      if (args[0] === '--version') return { code: 0, stdout: 'uv 0.13.10 (e3e7c1eac 2026-11-24 x86_64-unknown-linux-gnu)\n' }
      if (args[0] === 'python' && args[1] === 'install') return { code: 0, stdout: '' }
      if (args[0] === 'python' && args[1] === 'find') return { code: 0, stdout: `${pythonPath}\n` }
      return { code: 0, stdout: '' }
    }

    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
    const result = await ensureManagedPython({ run, fetcher, settings: {}, env: {} })
    assert.equal(result.source, 'managed-uv:ustc')
    assert.equal(result.version.raw, '3.12.16', 'the rolling uv pairs with the mirror newest CPython')
    const executable = path.join(isolated, 'engine', 'runtime', 'uv', 'uv')
    assert.ok(fs.existsSync(executable), 'unpinned installs land in the rolling directory')
    const metadata = JSON.parse(fs.readFileSync(path.join(isolated, 'engine', 'runtime', 'uv', 'verified.json'), 'utf8'))
    assert.equal(metadata.version, '0.13.10')
    assert.equal(metadata.archiveSha256, digest)
    assert.ok(requested.includes(`${USTC_UV_BASE}/0.13.10/sha256.sum`))
    assert.ok(requested.every(url => !url.includes('github.com') && !url.includes(`/${UV_VERSION}/`)), 'the default succeeds even when the pinned archive and GitHub are unavailable')
  } finally {
    Object.defineProperty(process, 'platform', { value: previousPlatform, configurable: true })
    process.env.DSH_MEMU_HOME = previousHome
    fs.rmSync(isolated, { recursive: true, force: true })
    fs.rmSync(tarWork, { recursive: true, force: true })
  }
})
