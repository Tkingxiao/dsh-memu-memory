export const ARCHIVE_REVIVE_FRESH_MS = 14 * 86_400_000

function ownGet(object, key) {
  return object && key != null && Object.hasOwn(object, key) ? object[key] : undefined
}

function basenameOfPath(value) {
  return String(value || '').split(/[\\/]/).filter(Boolean).pop() || ''
}

export function createLibraryService(dependencies = {}) {
  const {
    loadState,
    saveState,
    normalizeCwd,
    libraryIdForScope,
    shortHash,
    isSafeId,
    stamp,
    now = () => Date.now(),
    pathExists,
    ensureLibraryDirectory,
    removeActiveLibrary,
    discardIndexObservation,
    removeLibraryFiles,
    removeLibraryFromSqlite,
  } = dependencies

  const required = {
    loadState,
    saveState,
    normalizeCwd,
    libraryIdForScope,
    shortHash,
    isSafeId,
    stamp,
    pathExists,
    ensureLibraryDirectory,
    removeActiveLibrary,
    discardIndexObservation,
    removeLibraryFiles,
    removeLibraryFromSqlite,
  }
  for (const [name, value] of Object.entries(required)) {
    if (typeof value !== 'function') throw new TypeError(`createLibraryService requires ${name}`)
  }
  if (typeof now !== 'function') throw new TypeError('createLibraryService requires now')

  function listLibraries() {
    const state = loadState()
    return Object.entries(state.libraries)
      .filter(([, lib]) => lib.archived !== true)
      .map(([id, lib]) => ({ id, ...lib }))
      .sort((a, b) => String(b.lastUsedAt || '').localeCompare(String(a.lastUsedAt || '')))
  }

  function listLibrariesAll() {
    const state = loadState()
    return Object.entries(state.libraries).map(([id, lib]) => ({ id, ...lib }))
  }

  function listArchivedLibraries() {
    const state = loadState()
    return Object.entries(state.libraries)
      .filter(([, lib]) => lib.archived === true)
      .map(([id, lib]) => ({ id, ...lib }))
      // Oldest archived first: the ones nobody revived are the deletion candidates.
      .sort((a, b) => String(a.archivedAt || '').localeCompare(String(b.archivedAt || '')))
  }

  // A library's scope folder is gone from disk. `__default__` has no folder to check,
  // so it never counts as missing.
  function libraryScopeMissing(lib) {
    const key = lib?.scopeKey
    if (!key || key === '__default__') return false
    try {
      return !pathExists(key)
    } catch {
      return false
    }
  }

  function getLibrary(id) {
    if (!id || !isSafeId(id)) return null
    const lib = ownGet(loadState().libraries, id)
    return lib ? { id, ...lib } : null
  }

  function uniqueLibraryId(state, scopeKey) {
    let id = libraryIdForScope(scopeKey)
    if (state.libraries[id] && state.libraries[id].scopeKey !== scopeKey) {
      id = `${id}-${shortHash(scopeKey)}`
    }
    return id
  }

  function createLibrary({ name, scopeKey, cwd } = {}) {
    const key = normalizeCwd(scopeKey || cwd || name || '__default__')
    const state = loadState()
    const id = uniqueLibraryId(state, key)
    if (state.libraries[id]) return { id, ...state.libraries[id] }
    state.libraries[id] = {
      name: String(name || basenameOfPath(key) || 'Default').slice(0, 80),
      scopeKey: key,
      createdAt: stamp(),
      lastUsedAt: stamp(),
    }
    saveState(state)
    ensureLibraryDirectory()
    return { id, ...state.libraries[id] }
  }

  function ensureLibraryForCwd(cwd) {
    const scopeKey = normalizeCwd(cwd) || '__default__'
    const state = loadState()
    const found = Object.entries(state.libraries).find(([, lib]) => !lib.memoryIntegration && lib.scopeKey === scopeKey)
    if (found) {
      found[1].lastUsedAt = stamp()
      // The folder came back: re-binding it revives the library instead of silently
      // writing new memories into an archived one.
      if (found[1].archived) {
        found[1].archived = false
        found[1].archivedAt = null
        found[1].revivedAt = stamp()
      }
      saveState(state)
      return { id: found[0], ...found[1] }
    }
    return createLibrary({ scopeKey, name: scopeKey === '__default__' ? 'Default' : basenameOfPath(scopeKey) })
  }

  function renameLibrary(id, name) {
    const state = loadState()
    if (!isSafeId(id) || !ownGet(state.libraries, id)) return null
    state.libraries[id].name = String(name || '').trim().slice(0, 80) || state.libraries[id].name
    saveState(state)
    return { id, ...state.libraries[id] }
  }

  // A pre-folder build could bind a conversation before its cwd was known, leaving
  // one shared "Default" bucket for every workspace. The conversation is the only
  // place that still knows the real folder, so when it is opened with a cwd we
  // promote that bucket in place: same id, so its memories and index stay attached,
  // but the name and scope become the folder a human expects to see.
  function adoptDefaultLibrary(libraryId, cwd) {
    const key = normalizeCwd(cwd)
    if (!key || key === '__default__') return null
    const state = loadState()
    const lib = state.libraries[libraryId]
    if (!lib || normalizeCwd(lib.scopeKey || '') !== '__default__') return null
    const existing = Object.entries(state.libraries)
      .find(([id, other]) => id !== libraryId && other.scopeKey === key && other.archived !== true)
    if (existing) {
      for (const binding of Object.values(state.sessions || {})) {
        if (binding.libraryId === libraryId) {
          binding.libraryId = existing[0]
          binding.scopeKey = key
        }
      }
      // Keep the old bucket recoverable but out of the way when nothing points at it
      // any more. It is never deleted: a mis-detected cwd must not destroy memories.
      const stillBound = Object.values(state.sessions || {}).some((b) => b.libraryId === libraryId)
      if (!stillBound) {
        lib.archived = true
        lib.archivedAt = stamp()
        lib.adoptedInto = existing[0]
      }
      saveState(state)
      return { id: existing[0], ...existing[1], adopted: true, reused: true }
    }
    lib.scopeKey = key
    lib.name = key.split(/[\\/]/).filter(Boolean).pop() || lib.name || 'Default'
    lib.updatedAt = stamp()
    for (const binding of Object.values(state.sessions || {})) {
      if (binding.libraryId === libraryId) binding.scopeKey = key
    }
    saveState(state)
    return { id: libraryId, ...lib, adopted: true }
  }

  /**
   * Returns libraries used by a live session: any binding with `sessionGone !== true`
   * counts as active. Archive scans cannot rely only on workspaceRegistry because
   * libraries scoped to IM plugins or profiles may not be registered there.
   *
   * Use binding state rather than an age window: elapsed time cannot reliably
   * distinguish an idle library from one that was just opened. Passing state lets the
   * sweep read it once and calculate the result once.
   */
  function inUseLibraryIds(state = null) {
    const snapshot = state || loadState()
    const ids = new Set()
    for (const binding of Object.values(snapshot.sessions || {})) {
      if (!binding || binding.sessionGone === true) continue
      const libraryId = binding.libraryId
      if (!libraryId || !snapshot.libraries?.[libraryId]) continue
      ids.add(libraryId)
    }
    return ids
  }

  /**
   * 「归档了但其实还在用」——扫描误归档的判据，同时也是删除守卫的判据。
   *
   * 用户主动归档（`archivedBy === 'user'`）永远不算；扫描归档的（`'sweep'`）永远算；
   * 旧数据按 lastUsedAt 的新鲜度判。两处共用同一个函数，避免"扫描复活、删除又放行"这种
   * 两套口径各说各话。
   */
  function archivedWhileInUse(lib, { inUse = false, now: at = now() } = {}) {
    if (!inUse || !lib) return false
    if (lib.archivedBy === 'user') return false
    if (lib.archivedBy === 'sweep') return true
    const lastUsed = Date.parse(lib.lastUsedAt || '') || 0
    return lastUsed > 0 && at - lastUsed <= ARCHIVE_REVIVE_FRESH_MS
  }

  /** `by` 记录是谁归档的：用户的主动归档不该被扫描悄悄复活。 */
  function archiveLibrary(id, { by = 'user' } = {}) {
    const state = loadState()
    if (!isSafeId(id) || !ownGet(state.libraries, id)) return false
    state.libraries[id].archived = true
    state.libraries[id].archivedAt = stamp()
    state.libraries[id].archivedBy = by
    saveState(state)
    return true
  }

  // Registry presence is the signal for both directions: the sweep only calls this for
  // a scope that just came back into the workspace list. Checking the disk here would
  // contradict the archive rule (removing a workspace keeps its folder on disk, and a
  // folder can be absent for reasons that have nothing to do with DSH).
  function restoreLibrary(id) {
    const state = loadState()
    const lib = isSafeId(id) ? ownGet(state.libraries, id) : null
    if (!lib) return { ok: false, error: 'library not found' }
    lib.archived = false
    lib.archivedAt = null
    lib.archivedBy = null
    lib.revivedAt = stamp()
    lib.lastUsedAt = stamp()
    saveState(state)
    return { ok: true, id, library: { id, ...lib } }
  }

  // Hard delete: the sqlite store and its sidecar index leave with the state entry.
  // Only ever called on an already-archived library, so the caller had to confirm twice.
  // `force` exists for the one legitimate case the state cannot see: the caller already
  // unbound every session and knows it. Without it, a library that a live conversation
  // still points at cannot be deleted — the sweep used to be able to put an in-use
  // library into the only state `deleteLibrary` accepts.
  function deleteLibrary(id, { force = false } = {}) {
    if (!isSafeId(id)) throw new Error('invalid library id')
    const state = loadState()
    const lib = ownGet(state.libraries, id)
    if (!lib) return { ok: false, error: 'library not found' }
    if (lib.archived !== true) return { ok: false, error: 'archive the library before deleting it' }
    // 只拦「危险归档 + 仍在用」：扫描误归档的那一类才有一键删掉全部记忆的风险。
    // 用户主动归档仍有绑定会话时照旧允许（删除会连同绑定一起清掉，这是既有语义）；
    // 冷数据的旧归档同理放行，否则本机 rp / 另一个工作区库 这类库会变成"永远删不掉"。
    if (!force && archivedWhileInUse(lib, { inUse: inUseLibraryIds(state).has(id) })) {
      return { ok: false, error: 'this library was archived while a conversation still uses it; unbind or delete those sessions first (force overrides)' }
    }
    const activeVectorDb = removeActiveLibrary(id)
    delete state.libraries[id]
    for (const [sessionId, binding] of Object.entries(state.sessions || {})) {
      if (binding?.libraryId === id) delete state.sessions[sessionId]
    }
    saveState(state)
    discardIndexObservation(id)
    const removed = removeLibraryFiles(id, { activeVectorDb })
    try { removeLibraryFromSqlite(id) } catch {}
    return { ok: true, id, removed }
  }

  return Object.freeze({
    listLibraries,
    listLibrariesAll,
    listArchivedLibraries,
    libraryScopeMissing,
    deleteLibrary,
    getLibrary,
    uniqueLibraryId,
    createLibrary,
    ensureLibraryForCwd,
    renameLibrary,
    adoptDefaultLibrary,
    inUseLibraryIds,
    archivedWhileInUse,
    archiveLibrary,
    restoreLibrary,
  })
}
