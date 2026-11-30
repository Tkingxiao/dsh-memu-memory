import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { unzipSync } from 'fflate'
import { engineDir, ensureDir, writeJson } from './paths.js'
import {
  UV_VERSION, MANAGED_PYTHON, MANAGED_PYTHON_SERIES, PYTHON_OFFICIAL_BASE,
  resolveEngineSources, describeFetchError, parseSha256Sum, pickLatestUvVersion, pickLatestPythonBuild, runtimeGuidance, downloadGuidance,
} from './engine-sources.js'

export { UV_VERSION, MANAGED_PYTHON }

const MAX_RUNTIME_BYTES = 64 * 1024 * 1024
const DOWNLOAD_TIMEOUT_MS = 120_000
const LISTING_TIMEOUT_MS = 30_000
const VERSION_RE = /^\d+\.\d+\.\d+$/

export function verifyRuntimeArchive(data, digest) {
  if (crypto.createHash('sha256').update(data).digest('hex') !== digest) throw new Error('managed runtime checksum mismatch; refusing to execute')
}

function executableFingerprint(file) {
  try {
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || stat.isSymbolicLink()) return null
    const sha256 = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
    return { bytes: stat.size, sha256 }
  } catch {
    return null
  }
}

// Metadata is the only proof that the binary on disk is the one we verified:
// version, archive name, the archive digest we checked, and the executable's own
// fingerprint. A legacy or hand-edited file fails closed (rule: never execute an
// unverified runtime).
function verifiedRuntimeMetadata(file, runtime, { allowUnpinned = false } = {}) {
  try {
    const metadata = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!metadata || typeof metadata.version !== 'string' || !VERSION_RE.test(metadata.version)) return null
    if (metadata.archive !== runtime.asset) return null
    if (!/^[0-9a-f]{64}$/.test(String(metadata.archiveSha256 || ''))) return null
    if (!allowUnpinned && metadata.version !== UV_VERSION) return null
    if (runtime.sha256 && !allowUnpinned && metadata.archiveSha256 !== runtime.sha256) return null
    if (!Number.isInteger(metadata.executableBytes) || typeof metadata.executableSha256 !== 'string') return null
    return metadata
  } catch {
    return null
  }
}

async function fetchBytes(fetcher, url) {
  const response = await fetcher(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > MAX_RUNTIME_BYTES) throw new Error(`archive is too large (${declared} bytes)`)
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > MAX_RUNTIME_BYTES) throw new Error('download exceeds 64 MB')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

async function fetchText(fetcher, url) {
  const response = await fetcher(url, { signal: AbortSignal.timeout(LISTING_TIMEOUT_MS) })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return response.text()
}

function archiveDigest(source, version, runtime, fetcher, log) {
  if (runtime.sha256 && version === UV_VERSION) return Promise.resolve(runtime.sha256)
  // Rolling mirrors publish sha256.sum beside the release. Never install an
  // archive whose bytes we cannot check, even in the unpinned mode.
  return fetchText(fetcher, `${source.base}/${version}/sha256.sum`).then((text) => {
    const digest = parseSha256Sum(text).get(runtime.asset)
    if (!digest) throw new Error(`sha256.sum has no entry for ${runtime.asset}`)
    return digest
  }).catch((error) => {
    throw new Error(`no verifiable digest for this archive: ${describeFetchError(error)}`)
  })
}

async function versionsForSource(source, { allowUnpinned, fetcher, log }) {
  const versions = [UV_VERSION]
  if (!allowUnpinned || !source.latestOk) return versions
  try {
    const listing = await fetchText(fetcher, `${source.base}/`)
    const latest = pickLatestUvVersion(listing)
    if (!latest) {
      log(`${source.label}: no release directories in listing; using pinned ${UV_VERSION}`)
      return versions
    }
    if (latest !== UV_VERSION) versions.unshift(latest)
  } catch (error) {
    log(`${source.label}: version listing unavailable (${describeFetchError(error)}); using pinned ${UV_VERSION}`)
  }
  return versions
}

function extractUv({ bytes, runtime, bin }) {
  if (runtime.archiveKind === 'zip') {
    const files = unzipSync(bytes, { filter: (item) => item.name === 'uv.exe' && item.originalSize < 100 * 1024 * 1024 })
    if (!files['uv.exe']) throw new Error('managed runtime archive has no uv executable')
    return Buffer.from(files['uv.exe'])
  }
  const archive = path.join(bin, `download-${crypto.randomUUID()}.tar.gz`)
  fs.writeFileSync(archive, bytes, { mode: 0o600, flag: 'wx' })
  return archive
}

async function installUvArchive({ bytes, runtime, executable, bin }) {
  const staged = extractUv({ bytes, runtime, bin })
  if (Buffer.isBuffer(staged)) {
    const temporary = `${executable}.tmp-${crypto.randomUUID()}`
    fs.writeFileSync(temporary, staged, { mode: 0o700, flag: 'wx' })
    fs.renameSync(temporary, executable)
    return
  }
  try {
    const { x } = await import('tar')
    await x({
      file: staged,
      cwd: bin,
      strip: 1,
      strict: true,
      filter: (name, entry) => entry.type === 'File' && /^uv-[a-z0-9_-]+\/uv$/.test(name) && entry.size < 100 * 1024 * 1024,
    })
    if (!fs.existsSync(executable)) throw new Error('managed runtime archive has no uv executable')
  } finally {
    fs.rmSync(staged, { force: true })
  }
}

async function ensureUv({ plan, log, fetcher, bins, target }) {
  // A verified runtime already on disk can be reused from either the pinned
  // directory or the rolling one, as long as its metadata passes the policy.
  for (const candidate of bins) {
    const fingerprint = executableFingerprint(candidate.executable)
    const metadata = verifiedRuntimeMetadata(candidate.metadataFile, plan.runtime, { allowUnpinned: plan.allowUnpinned })
    if (metadata && fingerprint && metadata.executableBytes === fingerprint.bytes && metadata.executableSha256 === fingerprint.sha256) {
      log(`reusing managed uv ${metadata.version} from ${candidate.bin}`)
      return { version: metadata.version, source: metadata.source || 'reused', executable: candidate.executable }
    }
  }

  const executable = target.executable
  const { bin } = target
  if (fs.existsSync(executable)) log('managed uv is missing trusted metadata or was modified; replacing it')
  try { fs.rmSync(executable, { force: true }) } catch {}
  try { fs.rmSync(target.metadataFile, { force: true }) } catch {}

  const failures = []
  for (const source of plan.uv) {
    const versions = await versionsForSource(source, { allowUnpinned: plan.allowUnpinned, fetcher, log })
    for (const version of versions) {
      try {
        try { fs.rmSync(executable, { force: true }) } catch {}
        log(`downloading uv ${version} from ${source.label}`)
        const url = `${source.base}/${version}/${plan.runtime.asset}`
        const bytes = await fetchBytes(fetcher, url)
        const digest = await archiveDigest(source, version, plan.runtime, fetcher, log)
        verifyRuntimeArchive(bytes, digest)
        await installUvArchive({ bytes, runtime: plan.runtime, executable, bin })
        if (process.platform !== 'win32') fs.chmodSync(executable, 0o700)
        const installed = executableFingerprint(executable)
        if (!installed) throw new Error('managed runtime executable is not a regular file')
        writeJson(target.metadataFile, {
          version,
          archive: plan.runtime.asset,
          archiveSha256: digest,
          executableBytes: installed.bytes,
          executableSha256: installed.sha256,
          source: source.id,
        })
        return { version, source: source.id, executable }
      } catch (error) {
        const message = describeFetchError(error)
        failures.push(`${source.label} ${version}: ${message}`)
        log(`uv source failed (${source.label} ${version}): ${message}`)
      }
    }
  }
  throw new Error([
    'managed uv download failed; every configured source was tried:',
    ...failures.map((line) => `  ${line}`),
    `  ${downloadGuidance()}`,
  ].join('\n'))
}

async function latestManagedPython(source, plan, fetcher, log) {
  if (!plan.allowUnpinned || !source.base || !source.latestOk) return null
  try {
    const listing = await fetchText(fetcher, `${source.base}/LatestRelease/`)
    const build = pickLatestPythonBuild(listing, { triple: plan.runtime.pythonTriple, series: MANAGED_PYTHON_SERIES })
    return build ? build.version : null
  } catch (error) {
    log(`${source.label}: CPython listing unavailable (${describeFetchError(error)}); staying on pinned ${MANAGED_PYTHON}`)
    return null
  }
}

async function ensureManagedPythonVersion({ plan, uvVersion, run, log, fetcher, executable, uvEnv }) {
  const failures = []
  // A rolling uv (newest mirror release) only knows the Python builds published
  // around its own release. Pairing it with an older pinned CPython is how you
  // get "unknown Python version": let the mirror pick, then fall back to pinned.
  const followMirror = plan.allowUnpinned && uvVersion !== UV_VERSION
  for (const source of plan.python) {
    const versions = [MANAGED_PYTHON]
    if (followMirror) {
      const latest = await latestManagedPython(source, plan, fetcher, log)
      if (latest && latest !== MANAGED_PYTHON) versions.unshift(latest)
    }
    for (const version of versions) {
      // The process runner inherits the host environment. Set the official base
      // explicitly so fallback cannot keep using a failing inherited mirror.
      const env = { ...uvEnv, UV_PYTHON_INSTALL_MIRROR: source.base || PYTHON_OFFICIAL_BASE }
      log(`installing managed Python ${version} via ${source.label}`)
      try {
        const installed = await run(executable, ['python', 'install', version, '--no-progress'], { env, timeoutMs: 300_000 })
        if (installed.code !== 0) {
          const detail = (installed.stderr || installed.stdout || '').trim().split(/\r?\n/).slice(-3).join(' | ')
          failures.push(`${source.label} ${version}: ${detail || `exit ${installed.code}`}`)
          continue
        }
        const found = await run(executable, ['python', 'find', '--no-python-downloads', version], { env, timeoutMs: 20_000 })
        const python = path.resolve(String(found.stdout || '').trim())
        const inside = python.startsWith(path.resolve(env.UV_PYTHON_INSTALL_DIR) + path.sep) && fs.existsSync(python)
        if (found.code !== 0 || !inside) {
          failures.push(`${source.label} ${version}: managed Python escaped its engine directory`)
          continue
        }
        return { python, version }
      } catch (error) {
        const message = describeFetchError(error)
        failures.push(`${source.label} ${version}: ${message}`)
        log(`Python source failed (${source.label} ${version}): ${message}`)
      }
    }
  }
  throw new Error([
    'managed Python installation failed; every configured source was tried:',
    ...failures.map((line) => `  ${line}`),
    `  ${downloadGuidance()}`,
  ].join('\n'))
}

export async function ensureManagedPython({ run, log = () => {}, fetcher = fetch, settings = {}, env = process.env } = {}) {
  const plan = resolveEngineSources({ settings, env, platform: process.platform, arch: process.arch })
  if (!plan.runtime.supported) throw new Error(runtimeGuidance(plan.runtime))

  const root = ensureDir(engineDir('runtime'))
  const exeName = process.platform === 'win32' ? 'uv.exe' : 'uv'
  const pinnedDir = path.join(root, `uv-${UV_VERSION}`)
  const rollingDir = path.join(root, 'uv')
  const targetDir = plan.allowUnpinned ? rollingDir : pinnedDir
  ensureDir(targetDir)
  const layout = (dir) => ({ bin: dir, executable: path.join(dir, exeName), metadataFile: path.join(dir, 'verified.json') })
  const target = layout(targetDir)
  // Unpinned mode must not reuse the pinned uv: pairing 0.13.6 with a rolling
  // mirror's CPython is exactly the "unknown Python version" dead end.
  const bins = plan.allowUnpinned ? [target] : [target, layout(rollingDir)]
  const uvEnv = {
    UV_PYTHON_INSTALL_DIR: ensureDir(path.join(root, 'python')),
    UV_CACHE_DIR: ensureDir(path.join(root, 'cache')),
    UV_PYTHON_BIN_DIR: ensureDir(path.join(root, 'bin')),
    UV_NO_PROGRESS: '1', UV_PYTHON_PREFERENCE: 'only-managed', UV_NO_MODIFY_PATH: '1', UV_NO_CONFIG: '1',
  }

  const uv = await ensureUv({ plan, log, fetcher, bins, target })
  const executable = uv.executable

  const version = await run(executable, ['--version'], { env: uvEnv, timeoutMs: 20_000 })
  const reported = String(version.stdout || '').trim()
  if (version.code !== 0 || !new RegExp(`^uv\\s+${uv.version.replace(/\./g, '\\.')}(\\s|$)`).test(reported)) {
    throw new Error(`managed uv version mismatch: expected uv ${uv.version}, got ${reported || `exit ${version.code}`}`)
  }

  const managed = await ensureManagedPythonVersion({ plan, uvVersion: uv.version, run, log, fetcher, executable, uvEnv })
  log(`managed runtime ready: uv ${uv.version} (${uv.source}), Python ${managed.version}`)
  return {
    kind: 'python',
    cmd: managed.python,
    prefix: [],
    version: {
      major: 3,
      minor: Number(String(managed.version).split('.')[1]) || 12,
      raw: managed.version,
    },
    hasPip: false,
    uvPath: executable,
    uvEnv,
    source: `managed-uv:${uv.source}`,
  }
}
