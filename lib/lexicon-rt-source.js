import crypto from 'node:crypto'

export const LEXICON_DOCUMENT_VERSION = 'lexicon-term-alias-meaning-usage-examples-v1'

// Wrapping avoids interpreting an unrelated legacy entry.title as lexicon text.
export function lexiconDocumentText(document) {
  const entry = document.lexicon
  const title = [entry.term, ...(entry.aliases || [])].join(' ')
  const body = [entry.meaning, entry.usage, ...(entry.examples || [])].filter(Boolean).join('\n')
  return `${title} ${body}`
}

/** Called with a newly admitted canonical snapshot, never per warm query. */
export function createLexiconRtSource(data) {
  const entries = Object.create(null)
  const digest = crypto.createHash('sha256').update(LEXICON_DOCUMENT_VERSION)
  for (const [id, entry] of Object.entries(data.terms)) {
    const document = { lexicon: entry }
    entries[id] = document
    // Counters, context and visibility are not document text. Fresh caller-side
    // eligibility is reapplied even when this semantic revision stays unchanged.
    digest.update(JSON.stringify([id, lexiconDocumentText(document)])).update('\n')
  }
  return { index: { entries }, revision: digest.digest('hex'), count: Object.keys(entries).length }
}
