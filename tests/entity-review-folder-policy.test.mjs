import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-folder-review-'))
process.env.DSH_MEMU_HOME = home
const state = await import('../lib/state.js')
const { dispatch } = await import('../lib/rpc.js')

test.after(() => {
  try { state.flushState() } catch {}
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

test('folder-disabled entity review reads return a soft empty page and mark the library view', async () => {
  const library = state.createLibrary({ name: 'disabled-folder', cwd: path.join(home, 'folder') })
  state.setWorkspacePolicy(library.scopeKey, { useLibrary: false })

  const page = await dispatch({}, 'listEntityMergeReviews', { libraryId: library.id })
  assert.deepEqual(page, {
    items: [],
    rejectedItems: [],
    total: 0,
    totalExact: true,
    scanComplete: true,
    nextCursor: null,
    disabledByFolderPolicy: true,
  })

  const settings = await dispatch({}, 'getSettingsState', {})
  assert.equal(settings.libraries.find(item => item.id === library.id)?.folderPrivateEnabled, false)
})

test('session-bound entity review still uses the strict private-memory gate', async () => {
  const library = state.createLibrary({ name: 'disabled-session-folder', cwd: path.join(home, 'session-folder') })
  state.setWorkspacePolicy(library.scopeKey, { useLibrary: false })
  state.setSessionBinding('folder-review-session', {
    libraryId: library.id,
    scopeKey: library.scopeKey,
    useLibrary: true,
    useGlobal: false,
  })
  await assert.rejects(
    dispatch({}, 'listEntityMergeReviews', { libraryId: library.id, sessionId: 'folder-review-session' }),
    /private memory is disabled|library access|disabled/i,
  )
})
