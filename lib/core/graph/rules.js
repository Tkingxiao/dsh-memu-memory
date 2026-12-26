import { createHash } from 'node:crypto'
import { compareText, isNameCorePair, withinEditDistance } from './name-match.js'

export const MERGE_REASON_ORDER = { containment: 0, 'edit-distance': 1, 'name-core': 2 }
export const MERGE_REJECTION_LIMIT = 1000
export const MERGE_SCAN_PAIR_LIMIT = 4096

export function entityMergePair(a, b) {
  if (a.kind !== b.kind || a.key === b.key) return null
  const aIsLonger = a.key.length > b.key.length || (a.key.length === b.key.length && a.id < b.id)
  const longer = aIsLonger ? a : b
  const shorter = aIsLonger ? b : a
  let reason = null
  if (shorter.key.length >= 2 && longer.key.includes(shorter.key)) reason = 'containment'
  else if (shorter.key.length >= 3 && longer.key.length - shorter.key.length <= 2
    && withinEditDistance(shorter.key, longer.key, 2)) reason = 'edit-distance'
  else if (isNameCorePair(shorter.key, longer.key)) reason = 'name-core'
  return reason ? { sourceId: shorter.id, targetId: longer.id, reason, sourceKey: shorter.key, targetKey: longer.key } : null
}

export function mergeReviewIdentity(a, b) {
  const rows = [a, b].sort((x, y) => compareText(x.id, y.id))
  return {
    key: JSON.stringify(rows.map(row => row.id)),
    signature: createHash('sha256').update(JSON.stringify(rows.map(row => [row.id, row.kind, row.key]))).digest('hex'),
  }
}
