import { resolveShortMemoryRef } from '../lib/short-refs.js'
import { getSessionBinding } from '../lib/state.js'

// Assert what the host actually received. A reserved number, a guide example
// or an ID quoted by the human is not evidence that a card was displayed.
export function displayedRefs(sessionId, messagesOrText) {
  const text = typeof messagesOrText === 'string' ? messagesOrText : messagesOrText
    .filter(message => message.source?.kind === 'plugin:dsh-memu-memory')
    .flatMap(message => typeof message.content === 'string' ? [message.content]
      : (message.content || []).filter(block => block.type === 'text').map(block => block.text))
    .filter(block => !/^<memory-guide[\s>]/.test(block)).join('\n')
  const refs = []
  for (const [, label] of text.matchAll(/\[(M[1-9]\d*|g?mem[-_][a-z0-9_-]+)\]/gi)) {
    if (/^M\d/i.test(label)) {
      try { refs.push(resolveShortMemoryRef(sessionId, label, 'private')) }
      catch (error) {
        if (error.code !== 'MEMORY_NOT_FOUND') throw error
        refs.push(resolveShortMemoryRef(sessionId, label, 'global'))
      }
    } else {
      const scope = /^gmem/i.test(label) ? 'global' : 'private'
      refs.push({ scope, libraryId: scope === 'global' ? null : getSessionBinding(sessionId)?.libraryId, id: label })
    }
  }
  return refs
}

export function displayedIds(sessionId, messagesOrText) {
  return displayedRefs(sessionId, messagesOrText).map(ref => ref.id)
}
