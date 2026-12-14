// Narrow bridge from Fish's versioned, read-only turn projection to MemU's
// presentation dedupe. It recognizes only a quoted Fish handoff row with its
// adjacent event citation; prompt prose and unreferenced claims are ignored.
const CITATION = /^\s*出处：(?:事件 (ev_[0-9A-HJKMNP-TV-Z]{26})|原文 ar_[\w.-]+（事件 (ev_[0-9A-HJKMNP-TV-Z]{26})）)\s*$/
const DESK_QUOTE = /^- [^·]+ · 书房 · 你：「([^」]+)」(?:；我：「([^」]+)」)?$/

export function fishProjectionOrigins(projection, sessionId) {
  if (!sessionId || projection?.projectionVersion !== 1 || projection.sessionId !== sessionId
    || !Array.isArray(projection.sections) || !Array.isArray(projection.context)) return new Map()
  const origins = new Map()
  for (const item of projection.context) {
    if (item?.name !== 'fish:handoff' || typeof item.text !== 'string') continue
    const lines = item.text.split(/\r?\n/)
    for (let index = 1; index < lines.length; index += 1) {
      const source = lines[index].match(CITATION)
      if (!source) continue
      const quoted = lines[index - 1].match(DESK_QUOTE)
      if (!quoted) continue
      const eventId = source[1] || source[2]
      // A single citation covers the exchange. Match only the speaker whose
      // words the cited event actually records, never a substring of a reply.
      const texts = origins.get(eventId) || { heard: new Set(), utterance: new Set() }
      texts.heard.add(quoted[1])
      if (quoted[2]) texts.utterance.add(quoted[2])
      origins.set(eventId, texts)
    }
  }
  return origins
}

export function shownInFishProjection(entry, origins, integration) {
  const origin = entry?.integrationOrigin
  if (origin?.kind !== 'heard' && origin?.kind !== 'utterance') return false
  return Boolean(origin.ownerId === integration.ownerId
    && origin.consumerId === integration.consumerId && entry.context?.channelId === 'owner:desk'
    && entry.context.characterId === integration.ownerId && origins.get(origin.eventId)?.[origin.kind].has(entry.content))
}
