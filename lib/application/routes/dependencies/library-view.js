import {
  getWorkspacePolicy,
  libraryScopeMissing,
  listArchivedLibraries,
  listLibraries,
  listWorkspacePolicies,
  loadPrivateIndex,
  loadState,
  normalizeCwd,
  summarizeIndex,
} from '../../../state.js'
import { isMemoryEligible } from '../../../memory.js'
import { workspaceMainDirectory } from '../../../host/index.js'

function libraryStats(lib, state = loadState()) {
  const index = loadPrivateIndex(lib.id)
  const entries = Object.values(index.entries || {})
  const active = entries.filter(e => isMemoryEligible(e))
  const pinned = active.filter((e) => e.layer === 'must_remember').length
  const folderPolicy = getWorkspacePolicy(lib.scopeKey)
  // Old auto-created libraries still carry the placeholder name. Their folder is
  // the real identity, so the list and every library picker show the leaf name.
  const storedName = String(lib.name || '').trim()
  const placeholder = !storedName || storedName === 'Default' || storedName === '__default__'
  const scopeLeaf = String(lib.scopeKey || '').split(/[\\/]/).filter(Boolean).pop() || ''
  return {
    ...lib,
    name: placeholder && lib.scopeKey !== '__default__' ? (scopeLeaf || storedName || 'Default') : storedName,
    privateCount: active.length,
    pinnedCount: pinned,
    cleanupDue: lib.archived === true && Number(state.settings?.purgeArchivedAfterDays) > 0 && Date.now() - Date.parse(lib.archivedAt || '') >= Number(state.settings.purgeArchivedAfterDays) * 86_400_000,
    boundSessions: Object.entries(state.sessions || {}).filter(([, b]) => b.libraryId === lib.id).length,
    // Surfaced so the UI can say why a library was auto-archived, and so a folder
    // that comes back is visibly different from one that is really gone.
    scopeMissing: libraryScopeMissing(lib),
    // Entity review aggregation is a host-level read. The flag lets old and new
    // clients avoid issuing one request per folder whose private-memory ceiling
    // is disabled, without weakening the normal session/library authorization.
    folderPrivateEnabled: folderPolicy?.useLibrary !== false,
  }
}

function libraryView() {
  // One state read for the whole list: with many libraries the per-item read
  // dominated settings load time.
  const state = loadState()
  return listLibraries().map((lib) => libraryStats(lib, state))
}

function archivedLibraryView() {
  const state = loadState()
  return listArchivedLibraries().map((lib) => libraryStats(lib, state))
}

// The settings page lists folders, not libraries: a folder can exist in DSH before
// the user has ever agreed to keep memory for it, and its two switches must be
// visible either way. Registry order wins (it matches the sidebar); libraries whose
// folder left DSH are appended so their policy stays reachable.
function folderView(ctx) {
  const state = loadState()
  const policies = new Map(listWorkspacePolicies().map((p) => [p.scopeKey, p]))
  const byScope = new Map()
  for (const [id, lib] of Object.entries(state.libraries || {})) {
    if (lib.archived === true) continue
    if (!byScope.has(lib.scopeKey)) byScope.set(lib.scopeKey, { id, ...lib })
  }
  let registry = null
  let workspaces = []
  try {
    registry = ctx.get?.('workspaceRegistry')
    if (registry && typeof registry.list === 'function') workspaces = registry.list() || []
  } catch {}
  const items = []
  const seen = new Set()
  const push = ({ id = null, path = '', title = '', registered = false }) => {
    const scopeKey = normalizeCwd(path) || '__default__'
    if (seen.has(scopeKey)) return
    seen.add(scopeKey)
    const library = byScope.get(scopeKey) || null
    const policy = policies.get(scopeKey) || {}
    items.push({
      id,
      path,
      title: title || path.split(/[\\/]/).filter(Boolean).pop() || path || scopeKey,
      scopeKey,
      registered,
      libraryId: library?.id || null,
      privateCount: library ? summarizeIndex(loadPrivateIndex(library.id)).active : 0,
      useLibrary: policy.useLibrary !== false,
      useGlobal: policy.useGlobal !== false,
    })
  }
  for (const ws of workspaces) {
    push({ id: ws?.id || null, path: workspaceMainDirectory(registry, ws), title: ws?.title || ws?.name || '', registered: true })
  }
  for (const lib of byScope.values()) {
    if (seen.has(lib.scopeKey)) continue
    push({ path: lib.scopeKey === '__default__' ? '' : lib.scopeKey, title: lib.name, registered: false })
  }
  return { folders: items, hasRegistry: workspaces.length > 0 }
}

export { archivedLibraryView, folderView, libraryStats, libraryView }
