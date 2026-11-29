import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { auditLifecycleEntries } from '../lib/lifecycle-audit.js'
import { parseAuditArgs, runLifecycleAudit } from '../scripts/audit-memory-lifecycle.mjs'
const now = Date.parse('2026-11-29T07:00:00Z')

test('historical audit classifies suspicions without modifying claims or exposing bodies', () => {
  const index = { entries: {
    a: { title: 'synthetic task', content: 'private body sentinel', status: 'active', layer: 'long_term', absolute_date: '2026-11-15', commitment: { action: 'synthetic task', due_at: '2026-11-15', status: 'open' } },
    b: { title: 'review', content: 'hidden', layer: 'short_term', status: 'pending_review', expiresAt: '2026-11-01T00:00:00Z' },
    c: { title: 'window', status: 'active', valid_to: '2026-11-20', openLoop: true },
  } }
  const before = JSON.stringify(index)
  const result = auditLifecycleEntries(index, { libraryId: 'lib_a', now, timeZone: 'Asia/Shanghai' })
  assert.equal(JSON.stringify(index), before)
  assert.equal(result.dryRun, true)
  assert.ok(result.findings.find(item => item.id === 'a').reasons.includes('suspected-event-date-deadline'))
  assert.ok(result.findings.find(item => item.id === 'b').reasons.includes('expired-draft-with-protected-status'))
  assert.ok(result.findings.find(item => item.id === 'c').reasons.includes('validity-ended'))
  assert.equal(JSON.stringify(result).includes('private body sentinel'), false)
  assert.equal(JSON.stringify(result).includes('synthetic task'), false)
  assert.ok(result.findings.every(item => item.action === 'review-only'))
})

test('ISO due times are not mistaken for a matching absent event date', () => {
  const result = auditLifecycleEntries({ entries: { iso: { title: 'task', commitment: { action: 'task', status: 'open', due_at: '2026-11-15T18:30:00Z' } } } }, { now })
  assert.equal(result.findings[0].reasons.includes('suspected-event-date-deadline'), false)
})

test('audit CLI requires explicit home, rejects writes and path traversal', () => {
  assert.throws(() => parseAuditArgs([]), /home is required/)
  assert.throws(() => parseAuditArgs(['--home', '.', '--apply']), /read-only/)
  assert.throws(() => parseAuditArgs(['--home', '.', '--library', '../escape']), /invalid library/)
  assert.throws(() => parseAuditArgs(['--home', '.', '--now', 'no-date']), /invalid --now/)
})

test('CLI preview leaves fixture bytes unchanged and reports partial corruption', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memu-lifecycle-audit-'))
  try {
    fs.mkdirSync(path.join(home, 'index'))
    const file = path.join(home, 'index', 'lib_fixture.json')
    const input = JSON.stringify({ entries: { a: { status: 'active', openLoop: true } } })
    fs.writeFileSync(file, input)
    fs.writeFileSync(path.join(home, 'index', 'lib_broken.json'), '{bad')
    const report = runLifecycleAudit({ home, now })
    assert.equal(report.ok, false)
    assert.equal(report.failures.length, 1)
    assert.equal(report.failures[0].error, 'INVALID_INDEX')
    assert.equal(report.libraries.length, 1)
    assert.equal(fs.readFileSync(file, 'utf8'), input)
    assert.deepEqual(fs.readdirSync(home), ['index'])
  } finally { fs.rmSync(home, { recursive: true, force: true }) }
})
