// Platform-aware download sources for the managed engine bootstrap.
//
// Everything in this file is pure data + pure parsing so tests can exercise the
// fallback chain without touching the network. The installer in
// managed-runtime.js consumes the plan and does the I/O.
//
// Two policies exist on purpose:
//   pinned            install exactly UV_VERSION / MANAGED_PYTHON and verify the
//                     digests pinned in this file; mirrors that do not carry that
//                     exact release are skipped.
//   unpinned (default) a rolling mirror may serve its newest release unless
//                     disabled in settings or DSH_MEMU_ALLOW_UNPINNED. Verify
//                     against the mirror's own
//                     sha256.sum instead of a code-pinned digest.
//
// Domestic mirrors keep only the newest release tag, so a pinned version almost
// never exists there; unpinned is what makes GitHub-blocked machines install.
import fs from 'node:fs'

export const UV_VERSION = '0.13.6'
export const MANAGED_PYTHON = '3.12.14'
export const MANAGED_PYTHON_SERIES = '3.12'

export const UV_OFFICIAL_BASE = 'https://github.com/astral-sh/uv/releases/download'
export const PYTHON_OFFICIAL_BASE = 'https://github.com/astral-sh/python-build-standalone/releases/download'
// USTC keeps only the latest tag per project and exposes sha256.sum for it.
export const USTC_UV_BASE = 'https://mirrors.ustc.edu.cn/github-release/astral-sh/uv'
export const USTC_PYTHON_BASE = 'https://mirrors.ustc.edu.cn/github-release/astral-sh/python-build-standalone'

export const ENGINE_SOURCES = ['auto', 'mirror', 'official', 'custom']

// Pinned release digests, verified against astral-sh/uv release metadata on
// 2026-10-28. `null` means "no code-pinned digest": the artifact can still be
// installed from a mirror that publishes sha256.sum (unpinned mode), because a
// digest we never saw cannot be verified.
const ASSETS = {
  'win32-x64': ['uv-x86_64-pc-windows-msvc.zip', 'a2a8820d5eea32f08ef467ef3b7f66883a9b076d5737a2fc2fbb5f458d1bb50f'],
  'win32-arm64': ['uv-aarch64-pc-windows-msvc.zip', 'c2426c0c8e28b53d8c440e47a18d96ad4db51e159866c0e81435b196d7f0081c'],
  'linux-x64': ['uv-x86_64-unknown-linux-gnu.tar.gz', 'f29c3e94ffabd7e6f3ba521dba169a9b7ec12100bf3257087f0f24f6123f3645'],
  'linux-arm64': ['uv-aarch64-unknown-linux-gnu.tar.gz', '229e194255c7958d86d56e8790d969a6f74736592133f0dfd0076f754c642c1d'],
  'linux-x64-musl': ['uv-x86_64-unknown-linux-musl.tar.gz', null],
  'linux-arm64-musl': ['uv-aarch64-unknown-linux-musl.tar.gz', null],
  'darwin-x64': ['uv-x86_64-apple-darwin.tar.gz', '63ba17fdda55ad1a230d4b37fc6017ffa10c23688c83818bd3bfdf914c652a02'],
  'darwin-arm64': ['uv-aarch64-apple-darwin.tar.gz', '60fbd5c8a1ed681845eea28d9d622fcde03c51e91a43465b64a1e17db1ed3472'],
}

// python-build-standalone's own target triples, used to pick a mirror's newest
// install_only archive for the current machine.
const PYTHON_TRIPLES = {
  'win32-x64': 'x86_64-pc-windows-msvc',
  'win32-arm64': 'aarch64-pc-windows-msvc',
  'linux-x64': 'x86_64-unknown-linux-gnu',
  'linux-arm64': 'aarch64-unknown-linux-gnu',
  'linux-x64-musl': 'x86_64-unknown-linux-musl',
  'linux-arm64-musl': 'aarch64-unknown-linux-musl',
  'darwin-x64': 'x86_64-apple-darwin',
  'darwin-arm64': 'aarch64-apple-darwin',
}

const ARCH_LABEL = { x64: 'x86_64', arm64: 'aarch64' }

function reportHeader() {
  try {
    return typeof process.report?.getReport === 'function' ? process.report.getReport().header : null
  } catch {
    return null
  }
}

// Linux has two libc worlds and uv ships separate binaries for them. glibc is
// the default everywhere except Alpine/musl containers; DSH_MEMU_LIBC exists so
// a mismatched probe can be overridden without patching the plugin.
export function detectLibc({ platform = process.platform, env = process.env, exists = fs.existsSync, header = reportHeader() } = {}) {
  if (platform !== 'linux') return 'gnu'
  const forced = String(env.DSH_MEMU_LIBC || '').trim().toLowerCase()
  if (forced === 'musl' || forced === 'gnu') return forced
  if (header?.glibcVersionRuntime) return 'gnu'
  try {
    if (exists('/etc/alpine-release')) return 'musl'
  } catch {}
  return 'gnu'
}

export function resolveRuntimePlatform({ platform = process.platform, arch = process.arch, libc = detectLibc({ platform }) } = {}) {
  const baseKey = `${platform}-${arch}`
  const key = platform === 'linux' && libc === 'musl' ? `${baseKey}-musl` : baseKey
  const asset = ASSETS[key] || null
  return {
    key,
    platform,
    arch,
    libc: platform === 'linux' ? libc : null,
    supported: Boolean(asset),
    asset: asset ? asset[0] : null,
    archiveKind: asset && asset[0].endsWith('.zip') ? 'zip' : 'tar.gz',
    sha256: asset ? asset[1] : null,
    pythonTriple: PYTHON_TRIPLES[key] || null,
  }
}

export function runtimeGuidance(platform) {
  const arch = ARCH_LABEL[platform.arch] || platform.arch
  const where = platform.key
  return [
    `no managed runtime is published for ${where} (${arch}).`,
    'Install Python 3.11+ with pip (or uv) yourself and point DSH_MEMU_PYTHON at it,',
    'or set DSH_MEMU_LIBC=musl/gnu when the libc probe guessed wrong.',
  ].join(' ')
}

// Transport failures are a different animal: the platform is supported and a
// Python may already exist, we simply could not reach any source.
export function downloadGuidance() {
  return [
    'No configured source could provide a usable runtime.',
    'If GitHub is unreachable from this machine, check that "Let mirrors serve their newest version" is enabled (on by default; DSH_MEMU_ALLOW_UNPINNED=1),',
    'or install Python 3.11+ with pip (apt install python3-pip) and point DSH_MEMU_PYTHON at it.',
  ].join(' ')
}

function trimUrl(value) {
  const base = typeof value === 'string' ? value.trim().replace(/\/+$/, '') : ''
  if (base) {
    try {
      const url = new URL(base)
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('invalid base')
    } catch { throw new Error('engine mirror must be an HTTP(S) base URL without credentials, query or fragment') }
  }
  return base
}

function readSource(value) {
  const source = String(value || '').trim().toLowerCase()
  return ENGINE_SOURCES.includes(source) ? source : 'auto'
}

function readFlag(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback === true
  const text = String(value).trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(text)) return true
  if (['0', 'false', 'no', 'off'].includes(text)) return false
  return fallback === true
}

function uvSource(id, label, base, kind, latestOk) {
  return { id, label, base, kind, latestOk }
}

function pythonSource(id, label, base, latestOk) {
  return { id, label, base, kind: base ? 'mirror' : 'official', latestOk }
}

// Builds the ordered source plan for one install. Order rules:
//   auto / mirror / custom -> custom (if any), USTC, GitHub
//   official               -> custom (if any), GitHub, USTC
// `latestOk` only says the source *could* serve a rolling newest release; the
// digest policy (allowUnpinned) still decides whether it is used.
export function resolveEngineSources({ settings = {}, env = process.env, platform = process.platform, arch = process.arch, libc } = {}) {
  const requested = readSource(env.DSH_MEMU_ENGINE_SOURCE || settings.engineSource)
  const allowUnpinned = readFlag(env.DSH_MEMU_ALLOW_UNPINNED, settings.engineAllowUnpinned !== false)
  const customUv = trimUrl(env.DSH_MEMU_UV_MIRROR || settings.engineUvMirror)
  const customPython = trimUrl(env.DSH_MEMU_CPYTHON_MIRROR || settings.enginePythonMirror)
  const runtime = resolveRuntimePlatform({ platform, arch, libc: libc || detectLibc({ platform, env }) })

  const uvCandidates = []
  const addUv = (source) => {
    if (!source || !source.base) return
    if (uvCandidates.some((item) => item.base === source.base)) return
    uvCandidates.push(source)
  }
  const customUvSource = customUv ? uvSource('custom', 'custom uv mirror', customUv, 'custom', true) : null
  const ustcUv = uvSource('ustc', 'USTC mirror', USTC_UV_BASE, 'mirror', true)
  const officialUv = uvSource('official', 'GitHub releases', UV_OFFICIAL_BASE, 'official', false)
  if (requested === 'official') {
    addUv(customUvSource)
    addUv(officialUv)
    addUv(ustcUv)
  } else {
    addUv(customUvSource)
    addUv(ustcUv)
    addUv(officialUv)
  }

  const pythonCandidates = []
  const addPython = (source) => {
    if (!source) return
    if (pythonCandidates.some((item) => item.base === source.base)) return
    pythonCandidates.push(source)
  }
  const customPythonSource = customPython ? pythonSource('custom', 'custom CPython mirror', customPython, true) : null
  const ustcPython = pythonSource('ustc', 'USTC mirror', USTC_PYTHON_BASE, true)
  const officialPython = pythonSource('official', 'python-build-standalone (GitHub)', null, false)
  if (requested === 'official') {
    addPython(customPythonSource)
    addPython(officialPython)
    addPython(ustcPython)
  } else {
    addPython(customPythonSource)
    addPython(ustcPython)
    addPython(officialPython)
  }

  return {
    requested,
    allowUnpinned,
    runtime,
    pinned: { uv: UV_VERSION, python: MANAGED_PYTHON, series: MANAGED_PYTHON_SERIES },
    uv: uvCandidates,
    python: pythonCandidates,
  }
}

export function describeSources(plan) {
  const annotate = (source) => `${source.label}${plan.allowUnpinned && source.latestOk ? ' (may serve newest)' : ''}`
  const uv = (plan.uv || []).map(annotate).join(' -> ')
  const python = (plan.python || []).map(annotate).join(' -> ')
  return `${plan.allowUnpinned ? 'pinned+newest-allowed' : 'pinned'}; uv: ${uv}; cpython: ${python}; platform: ${plan.runtime.key}`
}

export function parseSha256Sum(text) {
  const out = new Map()
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line.trim())
    if (match) out.set(match[2].trim(), match[1].toLowerCase())
  }
  return out
}

export function compareVersions(a, b) {
  const left = String(a || '').split('.').map((part) => Number(part.replace(/[^0-9].*$/, '')) || 0)
  const right = String(b || '').split('.').map((part) => Number(part.replace(/[^0-9].*$/, '')) || 0)
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const diff = (left[i] || 0) - (right[i] || 0)
    if (diff) return diff
  }
  return 0
}

// The mirror's directory listing is a plain HTML index: one href per version.
export function pickLatestUvVersion(text) {
  const versions = []
  for (const match of String(text || '').matchAll(/href="[^"]*?\/(\d+\.\d+\.\d+)\/?"/g)) versions.push(match[1])
  versions.sort(compareVersions)
  return versions.length ? versions[versions.length - 1] : null
}

// Finds the newest install_only CPython archive for one series/triple. The
// listing may be the project root or a LatestRelease directory; both expose
// hrefs like `.../20261124/cpython-3.12.16%2B20261124-x86_64-...-install_only.tar.gz`.
export function pickLatestPythonBuild(text, { triple = null, series = MANAGED_PYTHON_SERIES } = {}) {
  // Directory indexes wrap entries in href="..."; plain listings (and tests) may
  // paste the path bare. Strip the markup and match the archive names directly.
  const hrefs = [...String(text || '').replace(/href="/g, ' ').replace(/"/g, ' ').matchAll(/(\S+\.tar\.gz)/g)].map((match) => decodeURIComponent(match[1]))
  const pattern = new RegExp('^cpython-(\\d+\\.\\d+\\.\\d+)\\+(\\d+)-(.+)-install_only\\.tar\\.gz$')
  const found = []
  for (const href of hrefs) {
    const name = href.split('/').pop() || ''
    const match = pattern.exec(name)
    if (!match) continue
    const version = match[1]
    const build = match[2]
    const archTriple = match[3]
    if (triple && archTriple !== triple) continue
    if (!String(version).startsWith(`${series}.`)) continue
    found.push({ version, build, triple: archTriple, filename: name })
  }
  found.sort((a, b) => compareVersions(b.version, a.version) || Number(b.build) - Number(a.build))
  return found[0] || null
}

// Node's fetch reports every transport failure as `TypeError: fetch failed` and
// keeps the real reason (ECONNRESET, ENOTFOUND, certificate errors) in `cause`.
// The installer used to print only error.message, which turned every network
// failure into the same opaque line.
export function describeFetchError(error) {
  if (!error) return 'unknown error'
  const base = String(error.message || error)
  const cause = error.cause
  if (!cause) return base
  const code = cause.code || cause.errno || ''
  const message = typeof cause.message === 'string' ? cause.message : ''
  if (code && message) return `${base} (${code}: ${message})`
  if (code) return `${base} (${code})`
  if (message) return `${base}: ${message}`
  return base
}
