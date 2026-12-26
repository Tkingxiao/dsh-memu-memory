import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-engine-safety-'))
process.env.DSH_MEMU_HOME = home
const { engineDir } = await import('../lib/paths.js')
const engine = await import('../lib/builtin-engine.js')

test.after(() => {
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

test('engine/runtime is not a legacy version and ordinary files cannot be removed as versions', () => {
  fs.mkdirSync(engineDir('runtime', 'uv'), { recursive: true })
  fs.writeFileSync(engineDir('runtime', 'uv', 'uv.exe'), 'legacy')
  fs.mkdirSync(engineDir('keep-notes'), { recursive: true })
  fs.writeFileSync(engineDir('keep-notes', 'readme.txt'), 'keep')
  fs.writeFileSync(engineDir('current.json'), '{}')
  assert.equal(engine.listEngineVersions().some(row => row.version === 'runtime'), false)
  assert.equal('runtime' in engine.engineVersionSizes(), false)
  const file = engine.removeEngineVersion('current.json')
  assert.equal(file.ok, false)
  assert.equal(fs.existsSync(engineDir('current.json')), true)
  assert.equal(engine.removeEngineVersion('keep-notes').ok, false)
  assert.equal(fs.existsSync(engineDir('keep-notes', 'readme.txt')), true)
  assert.equal(engine.removeEngineVersion('runtime').ok, false)
  assert.equal(fs.existsSync(engineDir('runtime', 'uv', 'uv.exe')), true)
})

test('engine version removal rejects symlinked directories and leaves the target intact', () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-engine-outside-'))
  fs.writeFileSync(path.join(outside, 'important.txt'), 'keep')
  fs.mkdirSync(engineDir(), { recursive: true })
  let linked = false
  try {
    fs.symlinkSync(outside, engineDir('9.9.9'), process.platform === 'win32' ? 'junction' : 'dir')
    linked = true
  } catch {}
  try {
    if (!linked) return
    assert.equal(engine.listEngineVersions().some(row => row.version === '9.9.9'), false)
    assert.equal(engine.removeEngineVersion('9.9.9').ok, false)
    assert.equal(fs.existsSync(path.join(outside, 'important.txt')), true)
  } finally {
    if (linked) { try { fs.unlinkSync(engineDir('9.9.9')) } catch {} }
    fs.rmSync(outside, { recursive: true, force: true })
  }
})

test('a real legacy version can still be listed and removed', () => {
  fs.mkdirSync(engineDir('0.9.0', 'venv'), { recursive: true })
  fs.writeFileSync(engineDir('0.9.0', 'venv', 'python.exe'), 'legacy')
  assert.equal(engine.listEngineVersions().some(row => row.version === '0.9.0'), true)
  assert.deepEqual(engine.removeEngineVersion('0.9.0'), { ok: true, removed: '0.9.0' })
  assert.equal(fs.existsSync(engineDir('0.9.0')), false)
})

test('forced setup does not quarantine metadata through a linked engine directory', async () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-engine-metadata-'))
  fs.writeFileSync(path.join(outside, 'state.json'), '{invalid-json')
  fs.rmSync(engineDir(), { recursive: true, force: true })
  let linked = false
  try {
    fs.symlinkSync(outside, engineDir(), process.platform === 'win32' ? 'junction' : 'dir')
    linked = true
  } catch {}
  try {
    if (!linked) return
    await engine.ensureEngine({ force: true })
    assert.equal(fs.existsSync(path.join(outside, 'state.json')), true)
    assert.equal(fs.readdirSync(outside).some(name => name.includes('.repaired-')), false)
  } finally {
    if (linked) { try { fs.unlinkSync(engineDir()) } catch {} }
    fs.rmSync(outside, { recursive: true, force: true })
  }
})
