function hostService(ctx, name) {
  try { return ctx?.get?.(name) || null } catch { return null }
}

export function getSessionQuery(ctx) {
  return hostService(ctx, 'sessionQuery')
}

export function getSessionPersistence(ctx) {
  return hostService(ctx, 'sessionPersistence')
}

export function sessionQueryCapabilities(query) {
  return Object.freeze({
    listSessions: typeof query?.listSessions === 'function',
    readSession: typeof query?.readSession === 'function',
    observeSession: typeof query?.observeSession === 'function',
    readTitleSnapshots: typeof query?.readTitleSnapshots === 'function',
  })
}

export async function listHostSessions(query) {
  if (typeof query?.listSessions !== 'function') return null
  return await query.listSessions()
}

export async function readHostSession(query, sessionId) {
  if (typeof query?.readSession !== 'function') return null
  return await query.readSession(sessionId)
}

export async function observeHostSession(query, sessionId, options = {}) {
  if (typeof query?.observeSession !== 'function') return null
  return await query.observeSession(sessionId, options)
}

export async function readHostSessionTitles(query, sessionIds) {
  if (typeof query?.readTitleSnapshots !== 'function') return null
  return await query.readTitleSnapshots(sessionIds)
}

/** Read the observation's fixed cut while its lease is still held. */
export async function readObservationEvents(observation) {
  let events
  if (typeof observation?.data?.readEvents === 'function') {
    const cursor = observation.cursor
    if (!Number.isSafeInteger(cursor) || cursor < -1) throw new Error('session observation has no valid cursor')
    events = await observation.data.readEvents(0, cursor + 1)
  } else {
    // Retained for supported hosts whose observations expose only events.
    events = observation?.events
  }
  if (!Array.isArray(events)) throw new Error('session observation returned no events array')
  return [...events]
}

export async function readHostSessionSnapshot(query, sessionId) {
  const capabilities = sessionQueryCapabilities(query)
  if (capabilities.readSession) {
    const snapshot = await readHostSession(query, sessionId)
    return {
      events: snapshot?.events || [],
      header: snapshot?.session || null,
      inheritedEventCount: snapshot?.inheritedEventCount ?? null,
    }
  }
  if (capabilities.observeSession) {
    const observation = await observeHostSession(query, sessionId, { projectionMode: 'none' })
    try {
      return {
        events: await readObservationEvents(observation),
        header: observation?.header || null,
        inheritedEventCount: observation?.inheritedEventCount ?? null,
      }
    } finally {
      try { observation?.[Symbol.dispose]?.() } catch {}
    }
  }
  throw new Error('sessionQuery has neither readSession nor observeSession')
}

export async function readHostSessionMetadata(query, sessionIds) {
  const out = new Map()
  try {
    const records = await listHostSessions(query)
    for (const record of records || []) {
      // `SessionRecord` carries only header + liveness; the title arrives from
      // readTitleSnapshots below, so keep the record and a mutable title slot.
      out.set(record.header?.id, { ...record, title: record.header?.title || '' })
    }
  } catch {}
  try {
    if (sessionQueryCapabilities(query).readTitleSnapshots) {
      // One result per requested id: `{ sessionId, status, value: { session, title? } }`.
      const titles = await readHostSessionTitles(query, sessionIds)
      for (const result of titles || []) {
        if (result?.status !== 'fulfilled' || !result.sessionId || !out.has(result.sessionId)) continue
        const title = result.value?.title?.title || result.value?.session?.title
        if (title) out.get(result.sessionId).title = title
      }
    }
  } catch {}
  return out
}
