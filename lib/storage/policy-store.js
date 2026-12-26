import path from 'node:path'
import { buildDefaultSettings, validateSettingsPatch } from '../settings-schema.js'
import { integrationAuthorized } from '../integration-access.js'

// Both switches default to on: that is the behaviour every existing folder had
// before this setting existed. Turning the private switch off means "this folder
// keeps no private library", not "delete the one it has" — nothing is ever deleted
// by a switch.
export const DEFAULT_FOLDER_POLICY = { useLibrary: true, useGlobal: true }

export function normalizeCwd(cwd) {
  if (!cwd || typeof cwd !== 'string') return ''
  // The no-workspace placeholder is a key, not a path. Resolving it would produce
  // a machine-dependent scope like `d:/somewhere/__default__` and leak a junk
  // library into the list every time a session starts without a folder.
  if (cwd === '__default__') return '__default__'
  let resolved
  try { resolved = path.resolve(cwd) } catch { resolved = cwd }
  let text = resolved.replace(/\\/g, '/').replace(/\/+$/, '')
  if (process.platform === 'win32') text = text.toLowerCase()
  return text
}

export function policyFor(state, scopeKey) {
  return { ...DEFAULT_FOLDER_POLICY, ...(state.workspacePolicies?.[scopeKey] || {}) }
}

export function messageChannelOf(source) {
  const channel = source?.kind === 'user' ? source.channel
    : /^channel[-:]/.test(source?.kind || '') ? source.kind.slice(8) : null
  return typeof channel === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(channel.trim())
    ? channel.trim().toLowerCase() : null
}

export function detectDomain({ agentPreset, cwd, messageChannel } = {}) {
  const text = `${agentPreset || ''} ${cwd || ''}`.toLowerCase()
  if (/(roleplay|role-play|character|persona|rp[-_ ]|沉浸|角色扮演)/.test(text)) return 'rp'
  if (messageChannel) return 'general'
  if (cwd) return 'coding'
  return 'general'
}

export function createPolicyStore({
  loadState,
  updateState,
  stamp,
  defaultSettings = buildDefaultSettings(),
} = {}) {
  if (typeof loadState !== 'function' || typeof updateState !== 'function' || typeof stamp !== 'function') {
    throw new TypeError('policy store requires loadState, updateState and stamp')
  }

  function getSettings() {
    return loadState().settings
  }

  function updateSettings(patch) {
    const clean = validateSettingsPatch(patch)
    return updateState((state) => {
      state.settings = { ...state.settings, ...clean }
      return state
    }).settings
  }

  function getPromptDomains() {
    const raw = loadState().settings?.promptDomains
    const list = Array.isArray(raw) ? raw : defaultSettings.promptDomains
    const seen = new Set()
    const out = []
    for (const value of list) {
      const id = String(value || '').trim().toLowerCase()
      if (!/^[a-z0-9][a-z0-9_-]{0,23}$/.test(id) || id === 'general' || seen.has(id)) continue
      seen.add(id)
      out.push(id)
    }
    return out
  }

  function addPromptDomain(id) {
    const value = String(id || '').trim().toLowerCase()
    if (!/^[a-z0-9][a-z0-9_-]{0,23}$/.test(value)) throw new Error('domain id must be 1-24 chars: a-z, 0-9, - or _')
    if (value === 'general') throw new Error('"general" is the built-in 通用 page')
    const list = getPromptDomains()
    if (list.includes(value)) return list
    return updateSettings({ promptDomains: [...list, value] }).promptDomains
  }

  function removePromptDomain(id) {
    const value = String(id || '').trim().toLowerCase()
    const list = getPromptDomains()
    if (!list.includes(value)) return list
    return updateSettings({ promptDomains: list.filter((item) => item !== value) }).promptDomains
  }

  function getWorkspacePolicy(scopeKey) {
    const key = normalizeCwd(scopeKey) || '__default__'
    return { scopeKey: key, ...policyFor(loadState(), key) }
  }

  function listWorkspacePolicies() {
    const state = loadState()
    return Object.entries(state.workspacePolicies || {})
      .map(([scopeKey, policy]) => ({ scopeKey, ...DEFAULT_FOLDER_POLICY, ...policy }))
  }

  function setWorkspacePolicy(scopeKey, patch = {}) {
    const key = normalizeCwd(scopeKey) || '__default__'
    const state = updateState((draft) => {
      draft.workspacePolicies = draft.workspacePolicies || {}
      const next = { ...DEFAULT_FOLDER_POLICY, ...(draft.workspacePolicies[key] || {}) }
      for (const field of ['useLibrary', 'useGlobal']) {
        if (typeof patch[field] === 'boolean') next[field] = patch[field]
      }
      draft.workspacePolicies[key] = { ...next, updatedAt: stamp() }
      const library = Object.entries(draft.libraries)
        .find(([, lib]) => lib.scopeKey === key && lib.archived !== true)
      // Existing conversations are deliberately NOT edited: their switches record
      // what the user chose for that chat, and the folder policy above already
      // clamps them at read time. The only repair worth doing is pointing a
      // conversation at its folder's library once one exists again.
      if (patch.useLibrary === true) {
        for (const binding of Object.values(draft.sessions || {})) {
          const inFolder = binding.scopeKey === key
            || (binding.libraryId && draft.libraries[binding.libraryId]?.scopeKey === key)
          if (inFolder && binding.useLibrary !== false && !binding.libraryId && library) binding.libraryId = library[0]
        }
      }
      return draft
    })
    return { scopeKey: key, ...policyFor(state, key) }
  }

  function effectiveScope(binding, policy = null) {
    if (binding?.memoryIntegration) {
      const enabled = integrationAuthorized(binding) && binding.useLibrary !== false
      return { folder: { useLibrary: true, useGlobal: false }, useLibrary: enabled, useGlobal: false,
        libraryBlocked: !enabled, globalBlocked: true, enabled }
    }
    const folder = policy || (binding?.scopeKey ? getWorkspacePolicy(binding.scopeKey) : { ...DEFAULT_FOLDER_POLICY })
    const wantsLibrary = binding ? binding.useLibrary !== false : folder.useLibrary !== false
    const wantsGlobal = binding ? binding.useGlobal !== false : folder.useGlobal !== false
    return {
      folder,
      useLibrary: folder.useLibrary !== false && wantsLibrary,
      useGlobal: folder.useGlobal !== false && wantsGlobal,
      libraryBlocked: folder.useLibrary === false,
      globalBlocked: folder.useGlobal === false,
      enabled: (folder.useLibrary !== false && wantsLibrary) || (folder.useGlobal !== false && wantsGlobal),
    }
  }

  return {
    getSettings,
    updateSettings,
    getPromptDomains,
    addPromptDomain,
    removePromptDomain,
    getWorkspacePolicy,
    listWorkspacePolicies,
    setWorkspacePolicy,
    effectiveScope,
  }
}
