import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-legacy-runtime-'))
process.env.DSH_MEMU_HOME = home
const { engineDir, downloadsDir } = await import('../lib/paths.js')
const cleanup = await import('../lib/legacy-runtime.js')

test.after(() => {
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

test('legacy runtime cleanup only targets old Python/uv dirs, requires fresh single-use confirmation and never touches live vector runtimes', () => {
  fs.mkdirSync(engineDir('0.9.0', 'venv'), { recursive: true })
  fs.writeFileSync(engineDir('0.9.0', 'venv', 'python.exe'), 'legacy')
  fs.mkdirSync(engineDir('runtime', 'uv'), { recursive: true })
  fs.writeFileSync(engineDir('runtime', 'uv', 'uv.exe'), 'legacy')
  fs.mkdirSync(engineDir('runtime', 'python', '3.12.14'), { recursive: true })
  fs.writeFileSync(engineDir('runtime', 'python', '3.12.14', 'python.exe'), 'legacy')
  // Non-engine directories under engine/ without venv or version names are kept.
  fs.mkdirSync(engineDir('keep-notes'), { recursive: true })
  fs.writeFileSync(engineDir('keep-notes', 'readme.txt'), 'keep')
  // downloads/runtime is still a live onnxruntime-node fallback root in vector-profile.js.
  fs.mkdirSync(path.join(downloadsDir(), 'runtime', 'g1', 'node_modules', 'onnxruntime-node'), { recursive: true })
  fs.writeFileSync(path.join(downloadsDir(), 'runtime', 'g1', 'node_modules', 'onnxruntime-node', 'package.json'), '{}')
  fs.mkdirSync(path.join(downloadsDir(), 'embeddings', 'runtime', 'g2'), { recursive: true })
  fs.mkdirSync(path.join(home, 'index'), { recursive: true })
  fs.writeFileSync(path.join(home, 'index', 'keep.json'), '{}')

  const status = cleanup.legacyRuntimeStatus()
  assert.equal(status.candidates.length, 3)
  assert.equal('dataDir' in status, false, 'RPC status must not expose the server data directory')
  assert.equal(status.candidates.some(item => String(item.label || item.kind).includes('downloads')), false)

  const first = cleanup.removeLegacyRuntime()
  assert.equal(first.confirmationRequired, true)
  assert.ok(first.token)
  assert.equal(fs.existsSync(engineDir('0.9.0')), true)

  assert.throws(() => cleanup.removeLegacyRuntime({ confirmed: true, token: 'wrong-token' }), /fresh second confirmation/)
  assert.equal(fs.existsSync(engineDir('0.9.0')), true)

  const fresh = cleanup.removeLegacyRuntime().token
  const second = cleanup.removeLegacyRuntime({ confirmed: true, token: fresh })
  assert.equal(second.ok, true)
  assert.equal(second.removed.length, 3)
  assert.equal(second.remaining.length, 0)
  assert.equal(second.totalBytes, 0)
  assert.equal(fs.existsSync(engineDir('0.9.0')), false)
  assert.equal(fs.existsSync(engineDir('runtime', 'uv')), false)
  assert.equal(fs.existsSync(engineDir('runtime', 'python')), false)

  // Single-use token cannot be replayed.
  assert.throws(() => cleanup.removeLegacyRuntime({ confirmed: true, token: fresh }), /fresh second confirmation/)

  // Live vector runtimes, unrelated engine/ entries and memory files are untouched.
  assert.equal(fs.existsSync(path.join(downloadsDir(), 'runtime', 'g1', 'node_modules', 'onnxruntime-node', 'package.json')), true)
  assert.equal(fs.existsSync(path.join(downloadsDir(), 'embeddings', 'runtime', 'g2')), true)
  assert.equal(fs.existsSync(engineDir('keep-notes', 'readme.txt')), true)
  assert.equal(fs.existsSync(path.join(home, 'index', 'keep.json')), true)
})

test('a missing second-confirmation token cannot remove candidates', () => {
  assert.throws(() => cleanup.removeLegacyRuntime({ confirmed: true, token: 'missing' }), /fresh second confirmation/)
})

test('a linked engine/runtime parent is never traversed or deleted', () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-outside-runtime-'))
  fs.mkdirSync(path.join(outside, 'uv'), { recursive: true })
  fs.writeFileSync(path.join(outside, 'uv', 'important.txt'), 'keep')
  fs.rmSync(engineDir('runtime'), { recursive: true, force: true })
  try {
    fs.symlinkSync(outside, engineDir('runtime'), process.platform === 'win32' ? 'junction' : 'dir')
  } catch {
    fs.rmSync(outside, { recursive: true, force: true })
    return
  }
  try {
    const status = cleanup.legacyRuntimeStatus({ force: true })
    assert.equal(status.candidates.some(item => item.kind === 'legacy-uv'), false)
    const preview = cleanup.removeLegacyRuntime()
    assert.equal(preview.candidates.some(item => item.kind === 'legacy-uv'), false)
    assert.equal(fs.existsSync(path.join(outside, 'uv', 'important.txt')), true)
  } finally {
    try { fs.unlinkSync(engineDir('runtime')) } catch {}
    fs.rmSync(outside, { recursive: true, force: true })
  }
})
