import { isAcknowledgement } from '../human-text.js'
import { eventSeq, safePrefix } from '../consolidation-snapshot.js'
import {
  CONSOLIDATION_IMAGE_LIMIT,
  consolidationImageError,
  imageTurn,
  isHumanMessageEvent,
} from '../media.js'

export const CONSOLIDATION_BACKLOG_EVENTS = 200
export const CONSOLIDATION_BACKLOG_TURNS = 10
export const CONSOLIDATION_MIN_HUMAN_TURNS = 3
export const CONSOLIDATION_WINDOW_EVENTS = 500
export const WORKER_WINDOW_EXTEND_EVENTS = 20_000

export function unconsolidatedEvents(binding, events) {
  const since = Number(binding?.lastSleepSeq)
  if (!Number.isFinite(since) || since < 0) return Array.isArray(events) ? events : []
  return (events || []).filter((event) => Number(event?.seq) > since)
}

export function assessConsolidationValue(events) {
  let humanTurns = 0
  let humanChars = 0
  let substantive = false
  let humanImages = 0
  let toolCalls = 0
  for (const event of events || []) {
    if (event?.type === 'user/message') {
      if (!isHumanMessageEvent(event)) continue
      const { text, imageCount: images } = imageTurn(event.data)
      if (!text && !images) continue
      humanTurns += 1
      humanChars += text.length
      humanImages += images
      if (text && !isAcknowledgement(text)) substantive = true
      continue
    }
    if (event?.type === 'assistant/message') {
      const blocks = event.data?.message?.content
      if (Array.isArray(blocks)) toolCalls += blocks.filter((block) => block?.type === 'tool-call').length
      continue
    }
    if (event?.type === 'tool/call') toolCalls += 1
  }
  const facts = { humanTurns, humanChars, toolCalls }
  if (humanTurns === 0) return { worth: false, reason: 'no-human-turn', ...facts }
  if (humanImages === 0 && toolCalls === 0 && !substantive) {
    return { worth: false, reason: 'small-talk', ...facts }
  }
  return { worth: true, reason: 'substantive', ...facts }
}

/**
 * Pick the unprocessed transcript increment without touching leases or ledgers.
 * A manual recheck and entity review may inspect a bounded tail even when the
 * normal sleep cursor has no fresh events.
 */
export function prepareConsolidationCandidates({
  binding = null,
  events = [],
  force = false,
  entityReviewOnly = false,
} = {}) {
  const transcript = Array.isArray(events) ? events : []
  const fresh = unconsolidatedEvents(binding, transcript)
  const useTail = entityReviewOnly || (force && fresh.length === 0)
  return {
    fresh,
    candidateEvents: useTail ? selectTailTurnWindow(transcript).events : fresh,
    source: useTail ? 'tail' : 'fresh',
  }
}

/** First `limit` events, trimmed back to a complete turn so a fork never sees half a step. */
export function selectConsolidationWindow(events, limit = CONSOLIDATION_WINDOW_EVENTS) {
  const list = (Array.isArray(events) ? events : []).filter(event => eventSeq(event) !== null)
  if (list.length === 0) return { events: [], fromSeq: null, throughSeq: null, remaining: 0 }
  if (list.length <= limit) return { events: list, fromSeq: eventSeq(list[0]), throughSeq: eventSeq(list[list.length - 1]), remaining: 0 }
  const cutSeq = eventSeq(list[Math.max(0, limit - 1)])
  const sliced = list.filter(event => eventSeq(event) <= cutSeq)
  const safe = safePrefix(sliced, { requireClosedTurn: false })
  const window = safe.ok && safe.events.length > 0 ? safe.events : sliced
  const throughSeq = eventSeq(window[window.length - 1])
  return {
    events: window,
    fromSeq: eventSeq(window[0]),
    throughSeq,
    remaining: list.filter(event => eventSeq(event) > throughSeq).length,
  }
}

/** Bound pixels before fixing the credited snapshot. Never cut inside a message. */
export function selectConsolidationImageWindow(window, limit = CONSOLIDATION_IMAGE_LIMIT) {
  const seen = new Set()
  for (let i = 0; i < window.events.length; i++) {
    const event = window.events[i]
    if (!isHumanMessageEvent(event)) continue
    for (const block of imageTurn(event.data).images) seen.add(block.attachment.attachmentId)
    if (seen.size <= limit) continue
    const prefix = safePrefix(window.events.slice(0, i), { requireClosedTurn: false })
    if (!prefix.ok) throw consolidationImageError('limit', `one message exceeds the ${limit}-image window; the range stays pending`)
    return { ...window, events: prefix.events, throughSeq: prefix.throughSeq, mediaSplit: true,
      remaining: window.remaining + window.events.length - prefix.events.length }
  }
  return window
}

/** Align worker windows to completed turns without moving a settled tail backward. */
export function alignWindowToTurn(window) {
  const events = Array.isArray(window?.events) ? window.events : []
  let lastEnd = null
  for (const event of events) {
    if (event?.type !== 'turn/end') continue
    const seq = eventSeq(event)
    if (seq !== null && (lastEnd === null || seq > lastEnd)) lastEnd = seq
  }
  if (lastEnd === null || lastEnd === window.throughSeq) return window
  const trailing = events.filter((event) => {
    const seq = eventSeq(event)
    return seq !== null && seq > lastEnd
  })
  if (!trailing.some((event) => event?.type === 'turn/start')) return window
  const aligned = events.filter((event) => {
    const seq = eventSeq(event)
    return seq !== null && seq <= lastEnd
  })
  if (aligned.length === 0) return window
  return {
    events: aligned,
    fromSeq: window.fromSeq,
    throughSeq: lastEnd,
    remaining: (Number(window.remaining) || 0) + (events.length - aligned.length),
  }
}

/** Select a worker window and extend it through the current turn's end. */
export function selectWorkerWindow(events, limit = CONSOLIDATION_WINDOW_EVENTS, maxExtend = WORKER_WINDOW_EXTEND_EVENTS) {
  const list = (Array.isArray(events) ? events : []).filter((event) => eventSeq(event) !== null)
  const initial = selectConsolidationWindow(list, limit)
  if (!initial.events || initial.events.length === 0) return initial
  const lastEndIndex = (() => {
    for (let i = initial.events.length - 1; i >= 0; i -= 1) {
      if (initial.events[i]?.type === 'turn/end') return i
    }
    return -1
  })()
  const openAfter = lastEndIndex < 0
    || initial.events.slice(lastEndIndex + 1).some((event) => event?.type === 'turn/start')
  if (!openAfter) return alignWindowToTurn(initial)
  const extraBudget = Math.max(0, Number(maxExtend) || 0)
  if (extraBudget === 0) return alignWindowToTurn(initial)
  const nextEnd = list
    .filter((event) => eventSeq(event) > initial.throughSeq)
    .slice(0, extraBudget)
    .find((event) => event?.type === 'turn/end')
  if (!nextEnd) return alignWindowToTurn(initial)
  const through = eventSeq(nextEnd)
  const extended = list.filter((event) => {
    const seq = eventSeq(event)
    return seq >= initial.fromSeq && seq <= through
  })
  const safe = safePrefix(extended, { requireClosedTurn: false })
  const chosen = safe.ok && safe.events.length > 0 ? safe.events : extended
  const chosenThrough = eventSeq(chosen[chosen.length - 1])
  return {
    events: chosen,
    fromSeq: eventSeq(chosen[0]),
    throughSeq: chosenThrough,
    remaining: list.filter((event) => eventSeq(event) > chosenThrough).length,
  }
}

/** Last complete turn window, for a manual re-check when the cursor is already at the end. */
export function selectTailTurnWindow(events, limit = CONSOLIDATION_WINDOW_EVENTS) {
  const list = (Array.isArray(events) ? events : []).filter(event => eventSeq(event) !== null)
  const slice = list.slice(-limit)
  if (slice.length === 0) return { events: [], fromSeq: null, throughSeq: null, remaining: 0 }
  let start = slice.findIndex(event => event.type === 'turn/start')
  if (start < 0) start = slice.findIndex(event => event.type === 'user/message')
  if (start < 0) return { events: [], fromSeq: null, throughSeq: null, remaining: 0 }
  for (let i = start - 1; i >= 0; i -= 1) {
    if (slice[i].type === 'user/message' && slice[i].data?.source?.kind === 'user') { start = i; break }
    if (slice[i].type === 'turn/end' || slice[i].type === 'turn/start') break
  }
  const window = slice.slice(start)
  const safe = safePrefix(window, { requireClosedTurn: false })
  const chosen = safe.ok && safe.events.length > 0 ? safe.events : window
  return { events: chosen, fromSeq: eventSeq(chosen[0]), throughSeq: eventSeq(chosen[chosen.length - 1]), remaining: 0 }
}

/**
 * Build the exact transcript window handed to the runner. Retrying a failed
 * snapshot halves the event budget; worker selection may extend to a turn end,
 * and image-bearing non-review windows are trimmed before the snapshot is fixed.
 */
export function planConsolidationWindow(candidateEvents, {
  workerMode = false,
  entityReviewOnly = false,
  sleepAttempt = 0,
} = {}) {
  const windowLimit = Number(sleepAttempt) > 0
    ? Math.floor(CONSOLIDATION_WINDOW_EVENTS / 2)
    : CONSOLIDATION_WINDOW_EVENTS
  const selected = workerMode
    ? selectWorkerWindow(candidateEvents, windowLimit)
    : selectConsolidationWindow(candidateEvents, windowLimit)
  if (entityReviewOnly || selected.events.length === 0) return selected
  return selectConsolidationImageWindow(selected)
}
