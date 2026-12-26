import { contextVisible, effectiveEntryContext } from '../semantics/context.js'

/**
 * Pure visibility rule for one entry against an already-resolved conversation
 * binding. lib/memory.js keeps the visibleToSession wrapper that resolves
 * getSessionBinding(sessionId) when the caller did not pass a binding.
 */
export function visibleToSessionWith(binding, entry, sessionId) {
  if (!entry) return true
  // A session-less port caller has no identity with which to read a secret.
  if (!sessionId && entry.visibility === 'secret') return false
  return contextVisible(effectiveEntryContext(entry), binding?.memoryContext)
}
