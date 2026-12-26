#!/usr/bin/env node
// Read-only RP runtime self-check: reports evidence, curator/review activity,
// pending_review backlog and key isolation switches. Never writes or migrates data.
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
if (!process.env.DSH_MEMU_VERIFY_CHILD) {
  const child = spawnSync(process.execPath, [
    '--import', './tests/loader-register.mjs',
    fileURLToPath(import.meta.url),
    ...process.argv.slice(2),
  ], { cwd: ROOT, stdio: 'inherit', env: { ...process.env, DSH_MEMU_VERIFY_CHILD: '1' } })
  process.exit(typeof child.status === 'number' ? child.status : 1)
}

const state = await import('../lib/state.js')
const { listEvents, logStats } = await import('../lib/activity-log.js')
const { evidenceDir } = await import('../lib/paths.js')

function newestEvidenceTime(dir) {
  let newest = 0
  let count = 0
  const walk = (current) => {
    let entries = []
    try { entries = fs.readdirSync(current, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) { walk(full); continue }
      try {
        const stat = fs.statSync(full)
        count += 1
        if (stat.mtimeMs > newest) newest = stat.mtimeMs
      } catch {}
    }
  }
  walk(dir)
  return { count, newest: newest ? new Date(newest).toISOString() : null }
}

const settings = state.getSettings()
const events = listEvents({ limit: 500 })
const reviewEvents = events.filter(event => ['curator', 'review', 'consolidation', 'curate'].includes(event.kind)
  || /整理|复核|curat|review|consolidat/i.test(String(event.message || '')))
const failedEvents = events.filter(event => event.level === 'error' || event.ok === false)

const libraries = state.listLibrariesAll()
const pendingReview = []
for (const library of libraries) {
  try {
    const index = state.readPrivateIndex(library.id)
    for (const [id, entry] of Object.entries(index.entries || {})) {
      if (entry?.status === 'pending_review') pendingReview.push({ libraryId: library.id, id })
    }
  } catch {}
}

const evidence = newestEvidenceTime(evidenceDir())
const report = {
  readOnly: true,
  dataDir: path.dirname(path.dirname(path.join(evidenceDir(), 'x'))),
  settings: {
    evidenceEnabled: settings.evidenceEnabled === true,
    evidenceRetentionDays: settings.evidenceRetentionDays,
    domainIsolation: settings.domainIsolation === true,
    autoReviewAnchors: settings.autoReviewAnchors === true,
    reviewIntervalHours: settings.reviewIntervalHours,
    reviewBatchSize: settings.reviewBatchSize,
    curatorReviewMode: settings.curatorReviewMode,
    sleepConsolidation: settings.sleepConsolidation === true,
    autoLinkMode: settings.autoLinkMode,
    rerankMode: settings.rerankMode,
    explicitConfidenceGate: settings.explicitConfidenceGate !== false,
    confidenceThreshold: settings.confidenceThreshold,
    adaptiveVectorPolicy: settings.adaptiveVectorPolicy !== false,
  },
  evidence: {
    enabled: settings.evidenceEnabled === true,
    files: evidence.count,
    lastAt: evidence.newest,
  },
  curation: {
    recentEvents: reviewEvents.length,
    lastAt: reviewEvents[0]?.at || null,
    lastMessage: reviewEvents[0]?.message || null,
    failedEvents: failedEvents.length,
  },
  pendingReview: { count: pendingReview.length, items: pendingReview.slice(0, 20) },
  activity: logStats(),
}

if (process.argv.includes('--json')) {
  process.stdout.write(JSON.stringify(report, null, 2) + '\n')
} else {
  const lines = [
    `RP runtime check (read-only) · ${report.dataDir}`,
    `evidence: enabled=${report.evidence.enabled} files=${report.evidence.files} last=${report.evidence.lastAt || '—'}`,
    `curation/review: recent=${report.curation.recentEvents} last=${report.curation.lastAt || '—'} failed=${report.curation.failedEvents}`,
    `pending_review: ${report.pendingReview.count}`,
    `isolation: domainIsolation=${report.settings.domainIsolation} autoReviewAnchors=${report.settings.autoReviewAnchors} autoLinkMode=${report.settings.autoLinkMode}`,
    `recall: rerankMode=${report.settings.rerankMode} gate=${report.settings.explicitConfidenceGate} threshold=${report.settings.confidenceThreshold}`,
  ]
  process.stdout.write(lines.join('\n') + '\n')
}
