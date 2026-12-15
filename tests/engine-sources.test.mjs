import test from 'node:test'
import assert from 'node:assert/strict'
import {
  resolveEngineSources, resolveRuntimePlatform, detectLibc, describeSources,
  parseSha256Sum, pickLatestUvVersion, pickLatestPythonBuild, compareVersions, describeFetchError,
  UV_VERSION, MANAGED_PYTHON, USTC_UV_BASE, UV_OFFICIAL_BASE,
} from '../lib/engine-sources.js'

test('platform resolution covers windows, macOS and both linux libcs', () => {
  const win = resolveRuntimePlatform({ platform: 'win32', arch: 'x64', libc: 'gnu' })
  assert.equal(win.key, 'win32-x64')
  assert.equal(win.archiveKind, 'zip')
  assert.match(win.asset, /windows-msvc/)
  assert.ok(win.sha256)

  const mac = resolveRuntimePlatform({ platform: 'darwin', arch: 'arm64', libc: 'gnu' })
  assert.equal(mac.asset, 'uv-aarch64-apple-darwin.tar.gz')
  assert.equal(mac.archiveKind, 'tar.gz')
  assert.equal(resolveRuntimePlatform({ platform: 'darwin', arch: 'x64' }).asset, 'uv-x86_64-apple-darwin.tar.gz')

  const glibc = resolveRuntimePlatform({ platform: 'linux', arch: 'x64', libc: 'gnu' })
  assert.equal(glibc.key, 'linux-x64')
  assert.equal(glibc.asset, 'uv-x86_64-unknown-linux-gnu.tar.gz')
  assert.equal(resolveRuntimePlatform({ platform: 'linux', arch: 'arm64', libc: 'gnu' }).asset, 'uv-aarch64-unknown-linux-gnu.tar.gz')

  // musl ships a different binary; the gnuc one would not even start on Alpine.
  const musl = resolveRuntimePlatform({ platform: 'linux', arch: 'arm64', libc: 'musl' })
  assert.equal(musl.key, 'linux-arm64-musl')
  assert.equal(musl.asset, 'uv-aarch64-unknown-linux-musl.tar.gz')
  assert.equal(musl.sha256, null, 'no digest was ever verified for musl, so it must stay unpinned')
  assert.equal(musl.pythonTriple, 'aarch64-unknown-linux-musl')

  const unsupported = resolveRuntimePlatform({ platform: 'linux', arch: 'riscv64', libc: 'gnu' })
  assert.equal(unsupported.supported, false)
  assert.equal(unsupported.asset, null)
  const ios = resolveRuntimePlatform({ platform: 'ios', arch: 'arm64' })
  assert.equal(ios.supported, false, 'iOS has no managed runtime asset and must use an explicit external Python')
  assert.equal(ios.pythonTriple, null)
})

test('libc detection prefers an explicit override and falls back to Alpine markers', () => {
  assert.equal(detectLibc({ platform: 'linux', env: { DSH_MEMU_LIBC: 'musl' }, header: { glibcVersionRuntime: '2.39' } }), 'musl')
  assert.equal(detectLibc({ platform: 'linux', env: { DSH_MEMU_LIBC: 'gnu' }, header: null, exists: () => true }), 'gnu')
  assert.equal(detectLibc({ platform: 'linux', env: {}, header: { glibcVersionRuntime: '2.39' }, exists: () => true }), 'gnu')
  assert.equal(detectLibc({ platform: 'linux', env: {}, header: null, exists: (file) => file === '/etc/alpine-release' }), 'musl')
  assert.equal(detectLibc({ platform: 'win32', env: {} }), 'gnu')
  assert.equal(resolveEngineSources({ platform: 'linux', arch: 'x64', env: { DSH_MEMU_LIBC: 'musl' } }).runtime.key, 'linux-x64-musl')
})

test('mirror environment URLs reject credentials and malformed bases without echoing secrets', () => {
  for (const value of ['file:///tmp/uv', 'https://user:secret@example.test/uv', 'https://example.test/uv?token=secret']) {
    assert.throws(() => resolveEngineSources({ env: { DSH_MEMU_UV_MIRROR: value } }), error =>
      /HTTP\(S\) base/.test(error.message) && !error.message.includes('secret'))
  }
})

test('source order follows the preference, with custom URLs first and deduped', () => {
  const auto = resolveEngineSources({ settings: {}, env: {}, platform: 'win32', arch: 'x64', libc: 'gnu' })
  assert.deepEqual(auto.uv.map((s) => s.id), ['ustc', 'official'])
  assert.deepEqual(auto.python.map((s) => s.id), ['ustc', 'official'])
  assert.equal(auto.allowUnpinned, true)
  assert.match(describeSources(auto), /^pinned\+newest-allowed; uv: USTC mirror/)

  const official = resolveEngineSources({ settings: { engineSource: 'official' }, env: {}, platform: 'win32', arch: 'x64', libc: 'gnu' })
  assert.deepEqual(official.uv.map((s) => s.id), ['official', 'ustc'])

  const custom = resolveEngineSources({
    settings: { engineUvMirror: 'https://mirror.example/astral-sh/uv/' },
    env: {},
    platform: 'win32', arch: 'x64', libc: 'gnu',
  })
  assert.equal(custom.uv[0].id, 'custom')
  assert.equal(custom.uv[0].base, 'https://mirror.example/astral-sh/uv', 'trailing slash is trimmed')
  assert.deepEqual(custom.uv.map((s) => s.id), ['custom', 'ustc', 'official'])

  const duplicate = resolveEngineSources({
    settings: { engineUvMirror: `${USTC_UV_BASE}/` },
    env: {},
    platform: 'linux', arch: 'x64', libc: 'gnu',
  })
  assert.deepEqual(duplicate.uv.map((s) => s.id), ['custom', 'official'], 'the same base is never queried twice')

  const envWins = resolveEngineSources({
    settings: { engineSource: 'official' },
    env: { DSH_MEMU_ENGINE_SOURCE: 'custom', DSH_MEMU_UV_MIRROR: 'https://mirror.example/u' },
    platform: 'win32', arch: 'x64', libc: 'gnu',
  })
  assert.deepEqual(envWins.uv.map((s) => s.id), ['custom', 'ustc', 'official'])
})

test('rolling mirrors default on, with explicit settings and environment opt-outs', () => {
  const off = resolveEngineSources({ settings: { engineAllowUnpinned: false }, env: {}, platform: 'win32', arch: 'x64', libc: 'gnu' })
  assert.equal(off.allowUnpinned, false)
  assert.equal(off.pinned.uv, UV_VERSION)
  assert.equal(off.pinned.python, MANAGED_PYTHON)
  assert.match(describeSources(off), /^pinned; uv: USTC mirror/)

  assert.equal(resolveEngineSources({ env: {}, platform: 'win32', arch: 'x64', libc: 'gnu' }).allowUnpinned, true)
  assert.equal(resolveEngineSources({ settings: { engineAllowUnpinned: true }, env: {}, platform: 'win32', arch: 'x64', libc: 'gnu' }).allowUnpinned, true)
  assert.equal(resolveEngineSources({ settings: { engineAllowUnpinned: false }, env: { DSH_MEMU_ALLOW_UNPINNED: '1' }, platform: 'win32', arch: 'x64', libc: 'gnu' }).allowUnpinned, true)
  assert.equal(resolveEngineSources({ settings: {}, env: { DSH_MEMU_ALLOW_UNPINNED: '1' }, platform: 'win32', arch: 'x64', libc: 'gnu' }).allowUnpinned, true)
  assert.equal(resolveEngineSources({ settings: { engineAllowUnpinned: true }, env: { DSH_MEMU_ALLOW_UNPINNED: '0' }, platform: 'win32', arch: 'x64', libc: 'gnu' }).allowUnpinned, false)
  assert.equal(resolveEngineSources({ settings: {}, env: { DSH_MEMU_ALLOW_UNPINNED: '0' }, platform: 'win32', arch: 'x64', libc: 'gnu' }).allowUnpinned, false)
  assert.equal(resolveEngineSources({ settings: {}, env: { DSH_MEMU_ALLOW_UNPINNED: 'yes' }, platform: 'win32', arch: 'x64', libc: 'gnu' }).allowUnpinned, true)
})

test('sha256.sum parser keeps only well-formed digests', () => {
  const text = [
    'c74718c9167796fbb82956637e4b162303b3e10d275c3056276c6143dab713fa *source.tar.gz',
    '297b3881fe1adfb922becc2c1613202abb41dc83ea5ff43d472aa087ca1f8683  uv-x86_64-pc-windows-msvc.zip',
    'not-a-digest *broken.zip',
  ].join('\n')
  const parsed = parseSha256Sum(text)
  assert.equal(parsed.size, 2)
  assert.equal(parsed.get('uv-x86_64-pc-windows-msvc.zip'), '297b3881fe1adfb922becc2c1613202abb41dc83ea5ff43d472aa087ca1f8683')
})

test('rolling mirror listings resolve to the highest uv release', () => {
  const listing = '<a href="/github-release/astral-sh/uv/0.13.9/">0.13.9</a><a href="/github-release/astral-sh/uv/0.13.10/">0.13.10</a><a href="/github-release/astral-sh/uv/LatestRelease/">latest</a>'
  assert.equal(pickLatestUvVersion(listing), '0.13.10')
  assert.equal(pickLatestUvVersion(''), null)
  assert.ok(compareVersions('0.13.10', '0.13.9') > 0)
})

test('CPython listings resolve the newest install_only build for this triple', () => {
  const listing = [
    '/github-release/astral-sh/python-build-standalone/20261124/cpython-3.12.14%2B20261124-x86_64-pc-windows-msvc-install_only.tar.gz',
    '/github-release/astral-sh/python-build-standalone/20261124/cpython-3.12.16%2B20261124-x86_64-pc-windows-msvc-install_only.tar.gz',
    '/github-release/astral-sh/python-build-standalone/20261124/cpython-3.12.16%2B20261124-aarch64-apple-darwin-install_only.tar.gz',
    '/github-release/astral-sh/python-build-standalone/20261124/cpython-3.11.18%2B20261124-x86_64-pc-windows-msvc-install_only.tar.gz',
  ].join('\n')
  const build = pickLatestPythonBuild(listing, { triple: 'x86_64-pc-windows-msvc', series: '3.12' })
  assert.equal(build.version, '3.12.16')
  assert.equal(build.build, '20261124')
  assert.equal(pickLatestPythonBuild(listing, { triple: 'aarch64-unknown-linux-gnu', series: '3.12' }), null)
})

test('network failures keep their real cause instead of the bare fetch failed', () => {
  const error = new TypeError('fetch failed')
  error.cause = Object.assign(new Error('connect ECONNRESET 20.27.177.113:443'), { code: 'ECONNRESET' })
  assert.equal(describeFetchError(error), 'fetch failed (ECONNRESET: connect ECONNRESET 20.27.177.113:443)')

  const timeout = new TypeError('fetch failed')
  timeout.cause = Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' })
  assert.match(describeFetchError(timeout), /UND_ERR_CONNECT_TIMEOUT/)

  assert.equal(describeFetchError(new Error('pip install failed')), 'pip install failed')
  assert.equal(describeFetchError(null), 'unknown error')
})

test('the official base still points at the GitHub release layout', () => {
  assert.equal(UV_OFFICIAL_BASE, 'https://github.com/astral-sh/uv/releases/download')
  assert.equal(USTC_UV_BASE, 'https://mirrors.ustc.edu.cn/github-release/astral-sh/uv')
})
