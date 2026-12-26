import { memoryPool } from '../memory-browser.js'
import { emotionMetaText, emotionTagText } from '../ui-primitives.js'

function wallPoolOf(item) {
  return memoryPool(item)
}

function wallInScope(item, scope) {
  return scope === 'global' ? item.libraryId === null : item.libraryId !== null
}

function wallItemKey(item) {
  return (item.libraryId || 'global') + ':' + item.id
}

function wallLayerMatch(item, value) {
  return value === 'all' || (value === 'anchor' ? item.layer === 'must_remember' && wallPoolOf(item) === 'active' : item.layer === value)
}

function filterWallItems(items, scope, pool, layer) {
  const scoped = items.filter(item => wallInScope(item, scope))
  const rows = scoped.filter(item => wallPoolOf(item) === pool)
  const visible = rows.filter(item => wallLayerMatch(item, layer))
  return { scoped, rows, visible }
}

function wallDraftOf(file) {
  return {
    title: file.title || '',
    content: file.content || '',
    tags: (Array.isArray(file.tags) ? file.tags : []).join(', '),
    openLoop: file.openLoop === true,
    disclosure: file.disclosure || 'can_tell',
    confidence: typeof file.confidence === 'number' ? String(file.confidence) : '',
    // The date is the field most likely to be wrong (a day, a year, a one-off
    // versus a recurring anniversary), so the panel must be able to correct it.
    salientDate: file.salientDate || '',
  }
}

function wallAffectText(shown, t) {
  if (!shown) return ''
  const tag = emotionTagText(shown.emotion)
  return [tag ? `${t('moodTag')} ${tag}` : '', emotionMetaText(shown, t)]
    .filter(Boolean).join(' · ')
}

export {
  filterWallItems,
  wallAffectText,
  wallDraftOf,
  wallInScope,
  wallItemKey,
  wallLayerMatch,
  wallPoolOf,
}
