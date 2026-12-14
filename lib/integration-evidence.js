import crypto from 'node:crypto'
import { getSessionBinding, setSessionBinding } from './state.js'
import { contextVisible, normalizeMemoryContext } from './context.js'

const textOf = content => typeof content === 'string' ? content : (content || []).filter(block => block?.type === 'text').map(block => block.text).join('\n')
const fingerprint = content => crypto.createHash('sha256').update(textOf(content)).digest('hex')

export function rememberIntegrationEvidence(sessionId, messages) {
  const binding = getSessionBinding(sessionId)
  if (!binding?.memoryIntegration) return
  const evidence = { ...(binding.integrationEvidence || {}) }
  // A consumer's step context can include its entire prompt. Persist only the
  // visibility fields understood by the memory store, including for bridge input.
  for (const message of messages) if (message.id && !evidence[message.id]) {
    evidence[message.id] = { fingerprint: fingerprint(message.content), context: normalizeMemoryContext(message.context || binding.memoryContext) }
  }
  // Old proofs expire conservatively: unproved plugin messages never become humans.
  const rows = Object.entries(evidence).slice(-8192)
  setSessionBinding(sessionId, { integrationEvidence: Object.fromEntries(rows) })
}

export function integrationEvents(sessionId, events) {
  const binding = getSessionBinding(sessionId)
  if (!binding?.memoryIntegration) return events
  let allowedTurn = false
  return events.map(event => {
    if (event?.type !== 'user/message') {
      if (allowedTurn) return event
      if (event?.type === 'assistant/message') return { ...event, data: { ...event.data, message: { ...event.data?.message, content: [] } } }
      if (event?.type === 'tool/call') return { ...event, data: { ...event.data, arguments: {} } }
      if (event?.type === 'tool/result') return { ...event, data: { ...event.data, message: { ...event.data?.message, content: [] } } }
      return event
    }
    const data = event.data
    if (!data?.id) { allowedTurn = false; return event }
    const proof = binding.integrationEvidence?.[data.id]
    if (!proof || proof.fingerprint !== fingerprint(data.content) || !contextVisible(proof.context, binding.memoryContext)) {
      allowedTurn = false
      if (data.source?.kind !== 'user') return event
      return { ...event, data: { ...data, producer: null, source: { ...data.source, kind: 'plugin:integration-context' } } }
    }
    allowedTurn = true
    return { ...event, data: { ...data, source: { ...data.source, kind: 'user' }, producer: 'host.user' } }
  })
}
