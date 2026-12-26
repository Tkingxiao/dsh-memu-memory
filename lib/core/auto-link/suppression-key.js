/** Canonical key for one edge. A legacy auto edge without a rule keeps its own key. */
export function suppressionKey(edge) {
  const rule = String(edge?.rule || edge?.evidence?.rule || 'auto')
  return `${String(edge?.from || '')}|${String(edge?.to || '')}|${String(edge?.kind || '')}|${rule}`
}

export function tripleKey(edge) {
  return `${String(edge?.from || '')}|${String(edge?.to || '')}|${String(edge?.kind || '')}`
}

/**
 * A user's removal is a negative label on the (from, to, kind) fact, not on the
 * rule string that happened to be current. Legacy auto edges carry no rule, so a
 * later deterministic edge with `entity-mention` must still be blocked. The
 * wildcard key (`...|*`) is what makes "deleted never comes back" true across a
 * rule upgrade; `...|auto` keeps older suppression files working.
 */
export function isSuppressed(suppression, edge) {
  if (!suppression || suppression.size === 0) return false
  return suppression.has(suppressionKey(edge))
    || suppression.has(`${tripleKey(edge)}|*`)
    || suppression.has(`${tripleKey(edge)}|auto`)
}
