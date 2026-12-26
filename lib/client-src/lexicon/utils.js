function hitsTotal(entry) {
  const counts = entry.hitCounts && typeof entry.hitCounts === 'object' ? entry.hitCounts : {}
  return (Number(counts.candidate) || 0) + (Number(counts.injection) || 0) + (Number(counts.query) || 0)
}

function clipText(value, max) {
  const text = String(value ?? '')
  return text.length > max ? text.slice(0, max) + '…' : text
}

function draftOf(entry) {
  return {
    meaning: entry.meaning || '',
    usage: entry.usage || '',
    aliases: (Array.isArray(entry.aliases) ? entry.aliases : []).join(', '),
    examples: (Array.isArray(entry.examples) ? entry.examples : []).join('\n'),
    sensitivity: entry.sensitivity || 'normal',
    strength: typeof entry.strength === 'number' ? String(entry.strength) : '',
  }
}

function splitList(value, limit) {
  return String(value || '').split(',').map((item) => item.trim()).filter(Boolean).slice(0, limit)
}

function splitExamples(value) {
  return String(value || '').split('\n').map((item) => item.trim()).filter(Boolean).slice(0, 8)
}

function strengthOf(value) {
  if (String(value ?? '').trim() === '') return undefined
  const number = Number(value)
  return Number.isFinite(number) ? Math.max(0, Math.min(1, number)) : undefined
}

export {
  clipText,
  draftOf,
  hitsTotal,
  splitExamples,
  splitList,
  strengthOf,
}
