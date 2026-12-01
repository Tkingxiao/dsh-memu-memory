import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// 引擎下载源：state.js 的校验 + rpc.js 的 allowlist/reset 名单。两者任一漏键，
// 设置页保存都会被静默丢弃——这正是这条用例要钉住的回归面。

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-engine-sources-'))
process.env.DSH_MEMU_HOME = home

const state = await import('../lib/state.js')
const rpc = await import('../lib/rpc.js')

test.after(() => {
  try { state.flushState() } catch {}
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

test('rolling mirrors default on for fresh and older settings while a saved opt-out survives reload', () => {
  assert.equal(state.DEFAULT_SETTINGS.engineAllowUnpinned, true)
  assert.equal(state.getSettings().engineAllowUnpinned, true)
  fs.writeFileSync(path.join(home, 'state.json'), JSON.stringify({ version: 1, settings: { engineSource: 'auto' } }))
  state.clearCaches()
  assert.equal(state.getSettings().engineAllowUnpinned, true, 'older settings without the key inherit the new default')
  state.updateSettings({ engineAllowUnpinned: false })
  state.flushState()
  state.clearCaches()
  assert.equal(state.getSettings().engineAllowUnpinned, false, 'an explicit saved false remains pinned-only')
})

test('updateSettings validates and normalizes the engine source keys', () => {
  const saved = state.updateSettings({
    engineSource: 'official',
    engineUvMirror: 'https://mirror.example/astral-sh/uv/',
    enginePythonMirror: 'https://mirror.example/astral-sh/python-build-standalone',
    engineAllowUnpinned: true,
  })
  assert.equal(saved.engineSource, 'official')
  assert.equal(saved.engineUvMirror, 'https://mirror.example/astral-sh/uv', 'trailing slashes are trimmed to keep <base>/<tag>/<file> stable')
  assert.equal(saved.enginePythonMirror, 'https://mirror.example/astral-sh/python-build-standalone')
  assert.equal(saved.engineAllowUnpinned, true)

  // 空串是「没有自定义镜像」，不是错误。
  assert.equal(state.updateSettings({ engineUvMirror: '' }).engineUvMirror, '')

  for (const [patch, pattern] of [
    [{ engineSource: 'latest' }, /invalid setting engineSource/],
    [{ engineAllowUnpinned: 'yes' }, /must be boolean/],
    [{ engineUvMirror: 'not a url' }, /must be an HTTP\(S\) base URL/],
    [{ engineUvMirror: 'ftp://mirror.example/uv' }, /must be an HTTP\(S\) base URL/],
    [{ engineUvMirror: 'https://user:pass@mirror.example/uv' }, /without embedded credentials/],
    [{ engineUvMirror: 'https://mirror.example/uv?token=hidden' }, /query or fragment/],
    [{ enginePythonMirror: 'https://mirror.example/python#release' }, /query or fragment/],
    [{ enginePythonMirror: 42 }, /must be a string/],
  ]) {
    assert.throws(() => state.updateSettings(patch), pattern, JSON.stringify(patch))
  }

  state.updateSettings({ engineSource: 'auto', engineUvMirror: '', enginePythonMirror: '', engineAllowUnpinned: false })
})

test('setSettings carries the engine source keys and resetSettings restores their defaults', async () => {
  const saved = await rpc.dispatch({}, 'setSettings', {
    patch: { engineSource: 'custom', engineUvMirror: 'https://mirror.example/uv', engineAllowUnpinned: true },
  })
  assert.equal(saved.engineSource, 'custom', 'allowlisted, otherwise the settings page would silently drop it')
  assert.equal(saved.engineUvMirror, 'https://mirror.example/uv')
  assert.equal(saved.engineAllowUnpinned, true)

  // 未登记的键仍然按既有语义静默丢弃，不会把任意字段写进 state.json。
  const dropped = await rpc.dispatch({}, 'setSettings', { patch: { engineSourceIs: 'custom' } })
  assert.equal(dropped.engineSourceIs, undefined)

  const reset = await rpc.dispatch({}, 'resetSettings', {})
  assert.equal(reset.engineSource, 'auto')
  assert.equal(reset.engineUvMirror, '')
  assert.equal(reset.enginePythonMirror, '')
  assert.equal(reset.engineAllowUnpinned, true)
})
