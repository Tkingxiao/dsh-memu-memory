import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-short-'))
process.env.DSH_MEMU_HOME = home

const state = await import('../lib/state.js')
const memory = await import('../lib/memory.js')
const inject = await import('../lib/inject.js')
const { displayedIds } = await import('./displayed-refs.mjs')
const privateMod = await import('../lib/private.js')

test.after(() => {
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

function execFor(sessionId, cwd) {
  return { agent: { session: { header: { id: sessionId, cwd, agentPreset: 'coding' } } } }
}

function rewindDeadline(libraryId, id, ms = 60_000) {
  const index = state.loadPrivateIndex(libraryId)
  index.entries[id].expiresAt = new Date(Date.now() - ms).toISOString()
  state.savePrivateIndex(libraryId, index)
}

test('short_term writes carry a deadline, and the sweep expires them instead of deleting', async () => {
  const cwd = path.join(home, 'proj-ttl')
  const sessionId = 'short-ttl'
  const binding = state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  const exec = execFor(sessionId, cwd)

  const { id, entry } = await memory.privateRemember({
    exec,
    content: 'Staging token rotation is due Friday.',
    title: 'staging token rotation',
    layer: 'short_term',
  })
  assert.equal(entry.layer, 'short_term')
  const hours = (Date.parse(entry.expiresAt) - Date.now()) / 3_600_000
  assert.ok(hours > 71 && hours <= 72, `expected a ~72h deadline, got ${hours}`)

  rewindDeadline(binding.libraryId, id)
  const sweep = memory.expireShortTerm()
  assert.ok(sweep.expired.some((row) => row.id === id), 'the sweep must pick up the past-due entry')

  const after = state.loadPrivateIndex(binding.libraryId).entries[id]
  assert.equal(after.status, 'expired')
  assert.ok(after.content.includes('Staging token rotation'), 'the body survives — promotion is still possible from the archive view')
})

test('an expired short_term entry leaves the anchor and the recall path', async () => {
  const cwd = path.join(home, 'proj-gone')
  const sessionId = 'short-gone'
  const binding = state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  const exec = execFor(sessionId, cwd)

  const { id } = await memory.privateRemember({
    exec,
    content: 'The migration checklist lives in docs/migrate.md.',
    title: 'migration checklist',
    layer: 'short_term',
  })
  const before = inject.buildAnchor(binding, { ...state.getSettings(), anchorTokens: 700 })
  assert.ok(before.pointerIds.includes(id))
  const recalled = await memory.privateRecall({ exec, query: 'migration checklist', topK: 5 })
  assert.ok(recalled.files.some((file) => file.name === id))

  // Expired by the clock alone, before any sweep has run: the deadline itself has
  // to be authoritative, otherwise a dead draft rides along for up to five minutes.
  rewindDeadline(binding.libraryId, id, 1_000)
  const after = inject.buildAnchor(binding, { ...state.getSettings(), anchorTokens: 700 })
  assert.equal(after.pointerIds.includes(id), false)
  assert.equal(after.text.includes(id), false)
  const recalledAgain = await memory.privateRecall({ exec, query: 'migration checklist', topK: 5 })
  assert.equal(recalledAgain.files.some((file) => file.name === id), false)
})

test('a current human question can surface a recently expired title with a short ID, never its body', async () => {
  const sessionId = 'short-question', cwd = path.join(home, sessionId)
  const { libraryId } = state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  const exec = execFor(sessionId, cwd)
  const { id } = await memory.privateRemember({ exec, layer: 'short_term', title: 'Glacier migration', content: 'BODY-ONLY-OLD-DRAFT' })
  rewindDeadline(libraryId, id)
  memory.expireShortTerm()
  const user = { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'What happened with Glacier migration?' }] }
  const out = await inject.injectForStep({ ...exec, decision: { kind: 'enter', messages: [user] }, turn: 1, step: 1 })
  const text = out.messages.filter(m => m.source?.kind === 'plugin:dsh-memu-memory').flatMap(m => m.content.map(b => b.text)).join('\n')
  assert.match(text, /expired="true"[\s\S]*\[M1\].*Glacier migration/)
  assert.deepEqual(displayedIds(sessionId, out.messages), [id])
  assert.ok(!text.includes(id) && !text.includes('BODY-ONLY-OLD-DRAFT'))
  assert.equal(state.loadPrivateIndex(libraryId).entries[id].status, 'expired')
})

test('the anchor shows short_term as a pointer card, never as body text', async () => {
  const cwd = path.join(home, 'proj-card')
  const sessionId = 'short-card'
  const binding = state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  const exec = execFor(sessionId, cwd)

  const { id } = await memory.privateRemember({
    exec,
    content: 'BODY-MARKER: the whole argument about the pricing page, in detail.',
    title: 'pricing thread',
    layer: 'short_term',
  })
  const anchor = inject.buildAnchor(binding, { ...state.getSettings(), anchorTokens: 700 })
  assert.ok(anchor.text.includes('[recent · short_term]'))
  assert.ok(anchor.text.includes(`[${id}]`))
  assert.ok(anchor.text.includes('pricing thread'))
  assert.ok(anchor.text.includes('小时后过期'))
  assert.equal(anchor.text.includes('BODY-MARKER'), false, 'switching conversations must not inject the previous conversation')
  // A pointer is not content, so it must not be marked as already injected: that
  // would suppress the first real recall of a memory the model was only told about.
  assert.equal(anchor.ids.includes(id), false)
})

test('promoting a short_term draft clears its deadline; must_remember stays out of update', async () => {
  const cwd = path.join(home, 'proj-promote')
  const sessionId = 'short-promote'
  const binding = state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  const exec = execFor(sessionId, cwd)

  const { id } = await memory.privateRemember({
    exec,
    content: 'He said the anniversary matters more than the launch date.',
    title: 'anniversary over launch',
    layer: 'short_term',
  })
  const promoted = await memory.privateUpdate({ exec, id, layer: 'long_term' })
  assert.equal(promoted.entry.layer, 'long_term')
  assert.equal(promoted.entry.expiresAt, undefined)
  assert.equal(promoted.entry.promotedFrom, 'short_term')
  assert.equal(promoted.entry.status, 'active')

  rewindDeadline(binding.libraryId, id, 1_000)
  const sweep = memory.expireShortTerm()
  assert.equal(sweep.expired.some((row) => row.id === id), false, 'a promoted entry is no longer on a clock')

  await assert.rejects(
    () => memory.privateUpdate({ exec, id, layer: 'must_remember' }),
    /pin_reason/,
  )
})

test('the idle pass is told which drafts are about to expire', async () => {
  const cwd = path.join(home, 'proj-brief')
  const sessionId = 'short-brief'
  const binding = state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  const exec = execFor(sessionId, cwd)

  const { id } = await memory.privateRemember({
    exec,
    content: 'We were still deciding whether to ship on Monday.',
    title: 'ship date undecided',
    layer: 'short_term',
  })
  const brief = privateMod.shortTermBrief(state.getSessionBinding(sessionId))
  assert.ok(brief.includes('[short_term · 快到期了]'))
  assert.ok(brief.includes(id))
  assert.ok(brief.includes('memu_private_update'))
  const prompt = privateMod.buildPrivateConsolidationPrompt(sessionId)
  assert.ok(prompt.includes(id), 'the consolidation prompt must carry the decision list')
})

test('with shortTermTtlHours=0 the layer is closed instead of silently permanent', async () => {
  const cwd = path.join(home, 'proj-off')
  const sessionId = 'short-off'
  state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  const exec = execFor(sessionId, cwd)
  state.updateSettings({ shortTermTtlHours: 0 })
  try {
    await assert.rejects(
      () => memory.privateRemember({ exec, content: 'Temporary note.', layer: 'short_term' }),
      /disabled/,
    )
  } finally {
    state.updateSettings({ shortTermTtlHours: 72 })
  }
})

test('expiry cannot overwrite review or supersession and uses the supplied clock for audit stamps', () => {
  const binding = state.ensureSession('short-held', { cwd: path.join(home, 'proj-held'), agentPreset: 'coding' })
  const now = Date.parse('2026-11-06T12:00:00Z')
  state.updatePrivateIndex(binding.libraryId, index => {
    for (const status of ['active', 'fragment', 'pending_review', 'superseded', 'archived', 'suppressed']) {
      index.entries['held-' + status] = { layer: 'short_term', status, title: status, content: status, expiresAt: '2026-11-01T00:00:00Z' }
    }
  })
  const expired = new Set(memory.expireShortTerm({ now }).expired.filter(row => row.libraryId === binding.libraryId).map(row => row.id))
  assert.deepEqual([...expired].sort(), ['held-active', 'held-fragment'])
  const entries = state.loadPrivateIndex(binding.libraryId).entries
  for (const status of ['pending_review', 'superseded', 'archived', 'suppressed']) assert.equal(entries['held-' + status].status, status)
  assert.equal(entries['held-active'].expiredAt, new Date(now).toISOString())
  assert.equal(entries['held-active'].updatedAt, new Date(now).toISOString())
})

const DAY = 86_400_000
const deadline = Date.parse('2026-11-12T16:00:00Z')
const expiredDraft = {
  layer: 'short_term', status: 'expired', domain: 'coding', expiresAt: new Date(deadline).toISOString(),
  title: '迁移清单 migration checklist', content: '昨天的迁移清单保存在 docs/migrate.md，今天继续整理。',
}

test('grace recall follows the actual deadline, even if the expiry sweep ran several days late', () => {
  const sessionId = 'short-grace-window'
  const { libraryId } = state.ensureSession(sessionId, { cwd: path.join(home, sessionId), agentPreset: 'coding' })
  const id = 'mem-expiry-window'
  state.updatePrivateIndex(libraryId, index => { index.entries[id] = { ...expiredDraft, status: 'active' } })
  const recall = (now, options) => memory.recentExpiredShortTerm({ sessionId, now, query: '迁移清单在哪？', ...options })
  assert.equal(recall(deadline - 1), null)
  const hit = recall(deadline)
  assert.equal(hit.id, id)
  assert.equal(hit.ref.libraryId, libraryId)
  assert.equal(hit.ref.scope, 'private')
  assert.equal(hit.ref.id, id)
  assert.equal(hit.expiresAt, expiredDraft.expiresAt)
  assert.equal(recall(deadline, { excludedRefs: [hit.ref] }), null)
  assert.equal(recall(deadline, { excludedRefs: [{ ...hit.ref, libraryId: 'another' }] }).id, id)
  assert.equal(recall(deadline, { settings: { expiredShortTermRecallDays: 0 } }), null)
  assert.equal(recall(deadline + 3 * DAY - 1, { settings: {} }).id, id, 'legacy settings default to three days')
  memory.expireShortTerm({ now: deadline + 3 * DAY })
  assert.equal(recall(deadline + 3 * DAY), null, 'the sweep does not extend the window')
  const extended = recall(deadline + 3 * DAY, { settings: { expiredShortTermRecallDays: 4 } })
  assert.equal(extended.entry.status, 'expired')
  assert.equal(memory.isMemoryEligible(extended.entry), false)
  assert.equal(state.loadPrivateIndex(libraryId).entries[id].status, 'expired')
})

test('grace recall picks just one relevant topic and never releases protected or conflicting rows', () => {
  const sessionId = 'short-grace-scope'
  const binding = state.ensureSession(sessionId, { cwd: path.join(home, sessionId), agentPreset: 'coding' })
  const recall = (query, options) => memory.recentExpiredShortTerm({ sessionId, now: deadline + DAY, query, ...options })
  state.updatePrivateIndex(binding.libraryId, index => {
    for (const [id, patch] of Object.entries({
      missing: { expiresAt: undefined }, other: { layer: 'long_term' }, secret: { visibility: 'secret' },
      never: { disclosure: 'never_say' }, asked: { disclosure: 'only_if_asked' }, hidden: { context: { characterId: 'other' } },
      invalid: { valid_to: '2026-11-10' }, future: { valid_from: '2026-11-20' }, otherDomain: { domain: 'rp' },
      conflict: { conflicts_with: 'reverse' }, reverse: {}, muted: { marginalized: true },
      waiting: { status: 'pending_review' }, replaced: { status: 'superseded' }, suppressed: { status: 'suppressed' },
      archived: { status: 'archived' }, promised: { commitment: { status: 'open', action: '核对清单' } }, legacyOpen: { openLoop: true },
    })) index.entries[id] = { ...expiredDraft, ...patch }
  })
  assert.equal(recall('migration checklist'), null)
  state.updatePrivateIndex(binding.libraryId, index => {
    index.entries['mem-match'] = expiredDraft
    index.entries['mem-weaker'] = { ...expiredDraft, title: '日志', content: 'migration checklist' }
  })
  assert.equal(recall('Where was the MIGRATION checklist?').id, 'mem-match')
  assert.equal(recall('迁移清单').id, 'mem-match')
  assert.equal(recall('migration checklist', { binding: { ...binding, useLibrary: false } }), null)
  for (const query of ['昨天', '继续', '今天怎么样', '迁', 'check', 'deployment rollback']) assert.equal(recall(query), null)
  state.setSessionBinding(sessionId, { memoryContext: { characterId: 'new-character' } })
  assert.equal(recall('migration checklist', { binding }), null, 'a snapshot from before a context change cannot release a draft')
  state.setSessionBinding(sessionId, { useLibrary: false })
  assert.equal(recall('migration checklist'), null)
})

test('an open commitment outlives expired draft retention and closes in place before archival', async () => {
  const sessionId = 'short-grace-close'
  const cwd = path.join(home, sessionId)
  const { libraryId } = state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  const id = 'mem-protected'
  const now = deadline + 31 * DAY
  state.updatePrivateIndex(libraryId, index => {
    index.entries[id] = { ...expiredDraft, commitment: { status: 'open', action: '核对清单', due_at: '2026-11-15' } }
    index.entries['mem-legacy'] = { ...index.entries[id], expiredAt: expiredDraft.expiresAt, expiresAt: undefined }
  })
  const sweep = () => memory.archiveExpiredDrafts({ now }).archived.filter(item => item.libraryId === libraryId)
  assert.deepEqual(sweep(), [])
  const result = await memory.privateUpdate({ exec: execFor(sessionId, cwd), id, commitment: { status: 'done', evidence_seq: 9 } })
  assert.equal(result.entry.status, 'expired')
  assert.equal(result.entry.commitment.status, 'done')
  assert.deepEqual(sweep(), [{ libraryId, id }])
  const after = state.loadPrivateIndex(libraryId).entries[id]
  assert.equal(after.status, 'archived')
  assert.equal(after.commitment.evidence_seq, 9)
  assert.equal(after.content, expiredDraft.content)
})
