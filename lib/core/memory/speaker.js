export function defaultSpeakerFor(kind) {
  if (kind === 'user_said') return 'user'
  if (kind === 'assistant_said') return 'assistant'
  if (kind === 'tool') return 'tool'
  return 'unknown'
}

// Local, derived authority for the conflict card order. It is not a truth score:
// a direct quote outranks a reconstruction, a tool/relay sits between, and an
// imagined memory is last. The card still says "未确认哪版为准".
export function factAuthorityOf(kind) {
  if (kind === 'user_said') return 3
  if (kind === 'tool' || kind === 'told') return 2
  if (kind === 'inferred') return 1
  if (kind === 'imagined') return 0
  return 1
}

/** Old entries have no speaker_id/source_kind; derive the closest honest answer. */
export function speakerOfEntry(entry) {
  if (!entry || typeof entry !== 'object') return 'unknown'
  if (typeof entry.speaker_id === 'string' && entry.speaker_id.trim()) return entry.speaker_id.trim()
  return defaultSpeakerFor(entry.source_kind || entry.source)
}

/**
 * When a query asks who said something, use that speaker as a recall direction.
 * Exclude only entries known to have a different speaker; retain legacy entries
 * without speaker metadata so they do not disappear from recall.
 */
export function detectSpeakerQuery(query) {
  const text = String(query || '')
  if (/(?:我(?:之前|先前)?(?:说过|说了|提过|讲过|问过|答应的?))/u.test(text)) return 'user'
  if (/(?:你(?:之前|先前)?(?:说过|说了|提过|讲过|答应过|答应的?|承诺过))/u.test(text)) return 'assistant'
  if (/(?:[他她](?:们)?(?:之前|先前)?(?:说过|说了|提过|讲到|讲了))/u.test(text)) return 'third'
  return null
}

export function speakerMatchesFilter(entry, filter) {
  if (!filter) return true
  const speaker = speakerOfEntry(entry)
  if (speaker === 'unknown') return true
  if (filter === 'user') return speaker === 'user'
  if (filter === 'assistant') return speaker === 'assistant'
  if (filter === 'third') return speaker !== 'user' && speaker !== 'assistant' && speaker !== 'tool'
  return true
}

// `fact_key` normalizes the identity of a versioned fact. Preserve an explicit key;
// otherwise derive one from owner and title. It groups versions without changing
// the existing conflict rules.
export function normalizeFactKey(value) {
  if (value === undefined || value === null) return null
  const text = String(value).normalize('NFKC').trim().toLowerCase()
  if (!text) return null
  const cleaned = text.replace(/\s+/g, '_').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 200)
  return cleaned || null
}

export function deriveFactKey({ owner = 'me', title = '', content = '' } = {}) {
  const source = String(title || content || '').normalize('NFKC').toLowerCase()
  const cleaned = source.replace(/[\s\p{P}\p{S}]+/gu, '').slice(0, 160)
  if (!cleaned) return null
  return `${String(owner || 'me').toLowerCase()}:${cleaned}`
}
