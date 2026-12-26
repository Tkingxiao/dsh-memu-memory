import { EVIDENCE_MAX_COUNT, EVIDENCE_QUOTE_MAX_CHARS } from './constants.js'

export function lexiconError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

export function clip(text, max) {
  const s = String(text ?? '')
  return s.length > max ? s.slice(0, max) : s
}

export function sensitiveLexiconEntry(entry) {
  return entry.sensitivity === 'sensitive' || (entry.kind === 'trigger' && !entry.sensitivity)
}

/**
 * 词条词面的统一规范化：NFKC → 大小写折叠 → 去空白/标点/符号。
 * 与 lib/text-similarity.js clean()（memory.js 矛盾检测的既有预处理）同风格，
 * 只多一步 NFKC：全角/半角和兼容字符必须折叠成同一个词面，否则唯一性约束会被
 * 「糖刀」和「糖刀」（全角感叹号）绕开。
 */
export function normalizeLexeme(text) {
  return String(text ?? '').normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

// The index folds separators for search. Smart injection must still distinguish
// "AI" from "email", and must never assemble a term from separate messages.
export function smartLexemeQuery(value) {
  let text = ''
  const insideWord = new Set()
  let word = false
  for (const char of String(value ?? '').normalize('NFKC').toLowerCase()) {
    if (/[\s\p{P}\p{S}]/u.test(char)) {
      if (/[\r\n。!?;]/u.test(char) && text && !text.endsWith('\n')) text += '\n'
      word = false
      continue
    }
    const next = /[\p{Script=Latin}\p{N}\p{M}]/u.test(char)
    if (word && next) insideWord.add(text.length)
    text += char
    word = next
  }
  text = text.trimEnd()
  return { text, includes(surface) {
    for (let at = text.indexOf(surface); at !== -1; at = text.indexOf(surface, at + 1)) {
      if (!insideWord.has(at) && !insideWord.has(at + surface.length)) return true
    }
    return false
  } }
}

export function normalizeEvidence(evidence) {
  if (evidence === undefined || evidence === null) return []
  if (!Array.isArray(evidence)) throw lexiconError('LEXICON_INVALID_EVIDENCE', 'evidence must be an array of { kind, id, quote }')
  return evidence
    .filter(item => item && typeof item === 'object')
    .map(item => ({
      kind: clip(typeof item.kind === 'string' ? item.kind : 'message', 40),
      id: clip(typeof item.id === 'string' ? item.id : '', 160),
      quote: clip(typeof item.quote === 'string' ? item.quote : '', EVIDENCE_QUOTE_MAX_CHARS),
    }))
    .filter(item => item.quote.trim() || item.id)
    .slice(0, EVIDENCE_MAX_COUNT)
}

export function normalizeStringList(value, { maxCount, maxChars, label }) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw lexiconError(`LEXICON_INVALID_${label}`, `${label} must be an array of strings`)
  return value
    .map(item => clip(String(item ?? ''), maxChars))
    .map(item => item.trim())
    .filter(Boolean)
    .slice(0, maxCount)
}
