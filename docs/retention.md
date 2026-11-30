# Retention pass

`runRetentionPass(ctx, { now, log })` is called by the cycle sweep. It is housekeeping for caches and metadata only; it never deletes memory entries or library content.

## Safety gates

- `retentionDryRun` defaults to `true` and is the global apply gate.
- Bound turn-log cleanup, settled maintenance metadata cleanup, and vector/RT artifact pruning can be inspected in dry-run mode.
- Orphan turn-log deletion additionally requires `retentionOrphanTurnLogsEnabled: true` and a positive `retentionOrphanTurnLogDays`; default is disabled with a 90-day retention.
- Orphan planning and each unlink require a reliable current session registry. A quarantined or unreadable `state.json` is reported in `errors` and never treated as an empty binding catalog, including a failure after preview.
- Session-binding deletion additionally requires `retentionSessionBindingsEnabled: true`, a positive retention period, an old `lastTurnAt`, no live host Agent, and no unexpired consolidation lease. The binding and liveness check are repeated during apply under the state write lock.
- Vector artifact cleanup delegates to `pruneVectorArtifacts({ apply: false })` in dry-run mode; it preserves active/pending paths and the keep-generations policy from the existing vector-profile module.
- The same `retentionVectorPruneEnabled` switch and `retentionVectorDays` period also control memory and lexicon RT artifacts through `result.rtIndex`. The vector generation count policy remains specific to vector artifacts.
- Maintenance-ledger cleanup removes only aged `settled` metadata with a reliable `settledAt`, without `applyIntent` or an unexpired lease. It never touches memory entries.

## Settlement dates and library lifecycle

The retention clock is a strictly validated UTC ISO `settledAt`, not `createdAt`, `lastCheckedAt`, or a historical review date. Invalid calendar dates, missing legacy dates and future settlement dates are retained. A new settlement starts a full retention period; reopening clears its clock, while rescanning an already settled row neither renews it nor invents a missing date. Rows exactly on the retention cutoff remain until a later pass.

Expired settled metadata may be removed for both existing and deleted libraries. Classification uses the current `state.listLibrariesAll()` registry; archived libraries still exist. `ledger.libraries` contains historical fairness clocks and is never used as a live registry. The result keeps the existing `candidates` and `removed` arrays and adds `orphanedCandidates`, `orphanedCandidateCount`, `orphanedRemoved` and `orphanedRemovedCount` for deleted-library metadata. These are subsets of the corresponding totals, not extra removals.

Apply rereads the ledger and library registry under the maintenance lock. A changed item revision or library classification is skipped and reported in `revalidated`, even if its `settledAt` has stayed the same. Registry read failures abort this step rather than treating the registry as empty. `runRetentionPass` reports the step error and continues the other independent steps. No new nested state write lock is introduced.

## RT artifact lifecycle

`pruneRtArtifacts()` recognizes only checksum-verified `memory` and `lexicon` manifests whose `namespace`, document version, `libraryId`, identity and published references agree. Under the same `current.json` publication lock used by RT writers, it rereads the current library registry (including archived libraries) and checks the namespace's canonical truth path. An unregistered library is an orphan only when that truth path is also absent. Global memory RT is never an orphan. Missing or corrupt pointers, unknown identities, unreadable registries and linked or nonordinary artifact trees cannot authorize deletion. Truth files are never cleanup targets.

Old unreferenced generations/segments are eligible in both preview and apply. An orphan's published generation, referenced segments and pointer become eligible together only after every known artifact and the pointer are strictly older than the cutoff; a newer unused artifact keeps the ownership pointer for a later pass. Apply removes known artifacts and then the pointer while holding the publication lock. It releases that lock before attempting nonrecursive removal of empty `segments` and identity directories. Unknown files and newly acquired locks keep their directories intact.

The `lexicon` namespace uses separate truth at `lexicon/<libraryId>.json` and the string `global` for its global library; memory uses `index/<libraryId>.json` and null for global. Old unreferenced lexicon generations/segments can retire under the same age policy while current references remain. Global lexicon is never orphaned, even without a canonical global file. An unregistered lexicon with a remaining or linked truth path is retained; missing memory truth alone never proves lexicon orphanhood. Tests in `tests/rt-index-retention.test.mjs` verify active/archived/global libraries, dry-run/apply parity, actual recall, truth preservation and dangling truth links. Automatic cleanup still defaults to dry-run and never deletes memory entries or lexicon terms.

## Maintenance journal

`maintenance.json` remains a complete version-1 checkpoint (`version`, `items`, `libraries` and any unknown root metadata). An optional `_journal` anchor adds a random generation, the canonical SHA-256 of that checkpoint, the exact previous journal token, and an anchor checksum. Old JSON images without an anchor are accepted. The memory fact indexes and their source-of-truth contract are unchanged.

Current mutations append only changed item/library/root values to `maintenance.journal.jsonl`, under the same `maintenance.json.lock` used by reads, checkpoints, retention and restore. Each newline-terminated record contains its generation, base hash, physical baseline-file identity, consecutive sequence, parent hash, patch and SHA-256 checksum. Writes use a verified explicit append offset, loop over short writes and require file `fsync` before returning. On Windows this uses a read/write handle so an uncommitted suffix can be truncated safely. Mutation callbacks must be synchronous and cannot nest another write, restore or checkpoint. A no-op appends nothing; an exception cannot persist the callback's partial edits.

Maintenance uses a dedicated same-path lock: elapsed age never evicts a verified live PID, and writes verify the owner's unique token. A displaced owner refuses its stale append and cannot remove a replacement owner's lock. Empty/invalid lock payloads become recoverable after a grace period, while a verified dead PID can be reclaimed immediately.

`loadMaintenanceLedger()` validates the snapshot and every committed record before replay. It returns a complete logical version-1 image without `_journal`, so existing before-effect and after-effect crash-image recovery remains supported. `applyIntent` is durable before a memory effect and is not dropped by checkpoint, retention or replay; live leases and unknown metadata also survive. Incremental disk writes do not imply O(1) CPU or reads: loading/replay and mutation diffing still scan the checkpoint and bounded journal.

### Commit and checkpoint recovery

- A newline is the record commit marker. Only the final suffix lacking a newline is uncommitted, even if that suffix happens to be valid JSON. Readers warn and leave it intact; the next successful append truncates only that suffix. Complete malformed/blank/invalid-UTF-8 lines, bad patches, checksum/sequence/parent failures and mismatched anchors block reads, mutations, backups and checkpoints. Errors use `DSH_MEMU_MAINTENANCE_JOURNAL_INVALID` or `DSH_MEMU_MAINTENANCE_JOURNAL_IO`, with a warning; the committed bytes remain available for recovery.
- Checkpoint runs at 128 records or 1 MiB, whichever is reached first (one larger patch may cross the byte limit). It uses atomic `writeJson` with file `fsync`, then atomically rotates to a synced empty journal. Directory `fsync` is best effort where unsupported. The initial journal is created before publishing the first anchored snapshot. A subsequently missing journal, a missing baseline with an existing journal (even an empty one), or an existing JSON `null` is never treated as an empty queue. Existing `readFailure` quarantine/write protection is preserved.
- Failure before snapshot rename leaves the previous snapshot and committed journal usable. Failure after rename but before rotation is recognized only by the new anchor's exact previous generation/base/sequence/head token; those covered records are not reapplied. Other journal generations are refused. If automatic checkpoint fails after a durable append, the commit remains successful with a warning; the next mutation must checkpoint before appending more.
- Physical baseline identity additionally detects raw replacement of an anchored JSON file followed by reuse of a matching-generation journal. Copying a checkpoint over the live file is not a restore operation. Use managed restore or `restoreMaintenanceSnapshot()` so a fresh generation is published. Hash chains detect damaged or reordered records that remain in the file; they are not a substitute for backups against removal of an entire valid trailing suffix or deletion of both store files.

### Backup, restore and compatibility

`state.backupDatabases()` supplies the synchronous checkpoint hook to `backup.createBackup()`. `writeStores()` also provides the same hook by default for direct callers. While holding `maintenance.json.lock`, backup checkpoints and copies the complete `maintenance.json` into staging. The existing inventory checksum covers it; no live journal is included. This makes each new managed backup self-contained and avoids a snapshot/journal copy race. A corrupt or unreadable live store aborts publication instead of making an incomplete backup.

Restore validates the entire inventory and maintenance anchor before replacing live files, then creates the existing protected safety backup. Under the maintenance lock it writes the requested queue with a fresh generation and rotates the live journal. The lock is released before copying the remaining stores to keep maintenance contention bounded. Old journal records cannot reappear after restore, even when the restored backup has the same data/hash as an earlier checkpoint. A backup predating maintenance snapshots preserves and checkpoints the current queue rather than clearing it. A later copy failure still reports the safety backup, whose full checkpoint can restore the prior pending intents and leases. Restore is recoverable, not an atomic transaction across all stores; stop concurrent writers for a manual transfer. If a damaged live ledger prevents a reliable safety backup, managed restore refuses as well; preserve/repair the damaged bytes before retrying rather than silently bypassing `readFailure`.

Backup lock reentrancy belongs to one asynchronous operation, tracked with `AsyncLocalStorage`. A restore can await its own safety-backup hook, but unrelated same-process create/delete/prune calls receive `DSH_MEMU_STORE_BUSY` until it completes. An empty lock left by a crash before the PID write is recoverable after the grace period instead of blocking backups permanently.

The new lock direction is `backup -> maintenance(file)`. No maintenance operation acquires the backup lock, no index commit hook is added, and no state write lock is acquired under the maintenance lock. `state.js` integration is confined to `backupDatabases()`.

For compatibility, an explicitly supplied complete legacy JSON image without `_journal` is treated as an import, never as a baseline for replaying a newer journal. A warning is emitted; before the next checkpoint/write, the verified superseded journal is durably preserved as `maintenance.journal.jsonl.superseded-<uuid>`. It is not automatically deleted. This supports the existing logical crash-image consumers without silently erasing their recovery evidence. Damaged journals are still refused before an import can proceed.

Old readers can read the version-1 checkpoint, but it may lag the journal. Before raw export, stop writers and call `checkpointMaintenanceLedger()` under the same lock, then copy the complete checkpoint. For an older full-image writer, export the complete logical image returned by `loadMaintenanceLedger()` (without `_journal`) after checkpointing; keep the now-empty journal. Do not pass an anchored image to an old writer: if it edits data while preserving the old anchor, the next upgrade will correctly refuse that stale checksum. Do not run old and new writers concurrently. Managed backup/restore is the supported transfer path; copying only a live, uncheckpointed `maintenance.json` is not a complete backup. Tests in `tests/maintenance-settlement.test.mjs` cover incremental persistence, process restart/concurrency, torn tails, committed corruption, checkpoint failures, stale replay, legacy downgrade/upgrade, backup hooks and safety-backup rollback; the original prepared-effect recovery tests also remain in `tests/maintenance.test.mjs`.

## Date boundary contract

Salient date checks used by passive injection and scheduled wake share `normalizeSalientDate`, `salientDaysAhead` and `salientDateFires`. A short `MM-DD` must be a real month-day: `02-29` is allowed, but `02-30` and `04-31` are rejected. An anniversary fires only on its own calendar day, with no lead day; a leap-day anniversary fires only on an actual February 29, never on February 28 or March 1 in a common year. `salientDaysAhead` remains `null` for anniversaries because they have no specific due year.

A one-off `YYYY-MM-DD` keeps its actual year and the existing day-before/day-of reminder window. Invalid one-off dates remain invalid in both the firing and distance functions, so `2027-02-29` cannot roll over into March. Month/year prose preserves month/year precision without manufacturing an exact day; relative year boundaries such as `明年年底` resolve against the scene year. Tests cover the 2100 common-year and 2400 leap-year rules as well as agreement between injection and scheduled delivery.

## Schedule list capability

Salient wake reconciliation reads the full task catalog before creating or deleting anything. It uses the public `catalog()` method when present; otherwise it pages the global list with `{ limit, offset }`, validating page offsets, totals, IDs, and page progress. The reference API verified from the DSH 0.2.3-alpha.2 source mirror exposes this shape; that source mirror is not proof of the running installation. An older host that ignores or rejects offset is diagnosed and the pass stops before side effects.

## Turn-log durability

Turn-log append and atomic rewrite create/use files with mode `0600`, fsync file content before close/rename, and best-effort fsync the containing directory after atomic replacement. Directory fsync may be unsupported on a filesystem/platform; file fsync remains mandatory.

## Configuration

The state settings are surfaced through `updateSettings`, the settings RPC allowlists and reset action, and the bilingual settings UI. Retention durations must be positive; `retentionVectorKeepGenerations` must be 1–100. No background setting enables orphan cleanup or session binding deletion by itself.

## Limits and operational notes

The settings affect the periodic cycle pass, not a manual one-shot command. Dry-run candidates are diagnostics, not proof that a concurrent binding cannot appear after an orphan check; orphan cleanup should therefore stay opt-in and use generous retention. The DSH API reference came from a source checkout at 0.2.3-alpha.2 and must be checked against the actual runtime when host pagination behavior changes.
