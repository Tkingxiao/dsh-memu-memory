# Disposable retrieval index

JSON indexes remain the only source of truth. The `rt/` directory contains
rebuildable heads, inverted postings and raw UTF-8 body shards. It contains no
second serialized entry database. Deleting or corrupting derived data must
produce source results and an observable rebuild request on that same query.

## Controller And Source

```js
import { createRtIndex } from '../lib/rt-index/reader.js'

const controller = createRtIndex({
  directory, libraryId, // null identifies the global library
  namespace: 'memory',
  mode: 'shadow', // off | shadow | on; also DSH_MEMU_RT_INDEX; default shadow
  logger,
  onSignal: event => scheduleRebuild(event),
})
const source = { index, revision, count, fingerprint: revision }
```

`index.entries` contains the existing authoritative entries, with canonical IDs
as keys. `revision` is a nonempty data revision supplied by the caller, normally
`state.indexDataRevision(index)`. It is not calculated by hashing hot-query
bodies. `fingerprint` is optional and defaults to revision. An explicit integer
`count` avoids `Object.keys(entries)` in `sourceInfo`; otherwise only frozen
entry collections cache their count. Do not mutate an admitted source snapshot
without assigning a new revision.

The service uses `indexReadRevision(index)` separately in permission/view cache
keys because day, expiry and authorization changes can change eligibility
without changing the indexed data revision. The caller owns visibility, read
scope freshness and permission cache keys. Do not reuse another role's view.

`documentText(entry)` optionally replaces the default body/tags/attachment-caption
projection. Supply a different `documentVersion` when its semantics change.
Titles are passed separately to the shared `buildCorpus`. The ruler fingerprint
also covers the shared retrieval, tokenizer and curator-policy source files.

## Query Views

```js
const view = controller.createView(source, {
  isVisible: (entry, id) => eligible(entry, id),
  // Or visibleIds: prequalifiedIds. Both can be supplied to intersect them.
})
const result = view.score(tokens) // tokens may also be a query string
// { hits:[{id,score}], corpus:{size,avgdl,df:Map}, stats,
//   backend:'rt'|'source', mode, fallback, comparison }
const postings = view.queryPostings(tokens)
// { docs:Map<id,{id,len,tf:Map,order}>, totalLen,
//   corpus:{size,avgdl,df:Map}, visited, backend, mode, fallback, shadow }
```

Eligibility is evaluated once when a view is created, before N, document
frequency and average document length are calculated. No rich memory file
objects are built for the whole library. All selected documents contribute to
N and total length, including documents with no matching query term. Only query
terms occur in the returned `df` and per-document `tf` maps.

Default candidates are the union of **every matching query-term posting**.
Single-word and single-CJK-character candidates are preserved. `dfCap` and
`minShared` are explicit opt-ins to `view.candidates(tokens, options)` and
`candidatesFromPostings`; recall does not enable them. The original shared
`bm25` remains responsible for its own frequency gate, 64-term policy, formula
and repeated query term handling. Score/date ties retain source selection
order. Date boosts, evidence scoring and final recall ranking remain in memory
consumers.

Derived `score` may avoid allocating document/tf maps for a term that the shared
`bm25` frequency gate proves contributes zero. It still reads and validates every
query posting, counts authorized active df exactly, preserves the complete union
in `stats.candidates`, and returns df for gated terms too. A temporary bitset uses
one bit per eligible ID; it is not cached. `stats.materialized` reports the number
of document maps actually scored. Low-frequency posting spans remain single-pass.
If a raw posting count suggests gating but permissions or superseded segments
lower the true df enough to score, only that term is read a second time before
materialization. `stats.postingsVisited` includes those physical repeat visits.
The shared scorer still owns the frequency gate, 64-term policy, repetition and
all numeric contributions; the final call uses the original query token sequence.

This allocation optimization applies only to single-corpus derived `score`.
`queryPostings` and default `candidates` always return the complete posting union,
including every locally gated term. Cross-library consumers must retain these
postings until the joint corpus df is known. The no-snapshot source oracle is
unchanged and continues its document-at-a-time projection.

For cross-library BM25, combine the filtered `size`, **integer `totalLen`** and
per-term `df` from every eligible library, including small/unavailable derived
libraries through source views. Calculate `avgdl = totalLen / size` once. Score
query-posting documents using that one corpus and composite `[libraryId,id]`
identities. Do not fuse independently normalized per-library BM25 scores or
recover integer lengths by multiplying floating-point `avgdl * size`.

`createQueryView(source, visibility)` is the pure source oracle, with the same
API and no filesystem access. Its source fallback tokenizes one document at a
time; it does not cache a whole source corpus. A snapshot may be passed as
`{snapshot,...visibility}` for low-level derived queries. Such low-level views
and snapshots are caller-owned and require explicit validation and bounded
lifetimes.

Every controller view query (`score`, `queryPostings`, `candidates`, heads) checks
the current pointer, manifest and high-resolution artifact stamps. There is no
TTL window for detecting missing directories, same-size writes or corruption.
SHA-256 checks stream all artifacts at **cold admission only**. Query term reads
also check their stamps after reading. A cached view can be refreshed using
`view.validate(freshSource)`; a revision mismatch never continues using the old
snapshot. Source fallback applies during that call and emits a signal.

Reuse the same source wrapper for repeated calls on the same index. Refreshing
with a different index object updates entry references and rebuilds the derived
view even when its semantic revision is unchanged; this costs O(selected IDs),
without rerunning a predicate for unchanged source metadata. It ensures score
tie-breaks, heads and fallback use the current authoritative entries. The upper
service stabilizes source wrappers with a WeakMap keyed by index identity.

`controller.validate(source)` returns `{ok,generation,revision}` or `{ok:false,code}`.
`controller.open(source)` returns `{ok,snapshot,validate}` and reuses the bounded
snapshot cache. It does not recompute the visibility selection. It deliberately
returns a strong caller-owned snapshot reference. Never retain arbitrary many
such objects in application caches.

## Storage And Bounds

Format version **2** contains immutable segments:

- `heads.bin`: 16-byte header plus one 64-byte little-endian record per document.
- `metadata.json`: canonical IDs and interned domain/layer/status/visibility.
- `postings.bin`: header and sorted `(uint32 slot,uint16 tf,padding)` records.
- `terms.bin`: sorted JSON-line term/offset/count rows; no full dictionary Map.
- `terms.json`: one sparse anchor per 128 terms, with checked byte/posting bounds.
- `removed.json`: incremental tombstones; no memory bodies or second fact store.
- `bodies/NNNNNNNN.bin`: raw UTF-8 content, byte offsets from heads.

Default body shards are 16MiB, with streaming writes and individual-document
range reads; this does not allocate a 16MiB read buffer. Explicit `shardBytes`
still overrides the default. Existing v2 segments with 1MiB shards remain fully
readable. Their artifact count changes only after rebuilding, not on a read.

Postings are written in 64KiB buffers. A query reads its term dictionary block
and corresponding posting spans, at most 64KiB per posting buffer. Snapshots
retain heads, metadata, sparse anchors and active document references, **not**
entire posting files or full vocabulary maps. Process-wide caches have 96MiB
estimated snapshot capacity and an additional 8MiB estimated term-block
capacity; both have entry caps and non-sliding 60-second TTL. Cache byte counts
are estimates, not RSS measurements. Oversized snapshots are refused, which is
observable in `rtIndexCacheStats().oversized`; arbitrary document sizes are not
promised to fit.

Before cold allocation, a conservative heads/JSON/active-reference working-set
estimate above 128MiB produces `RT_READ_LIMIT` and source fallback. This protects
cold admission separately from the 96MiB resident-cache limit; it is still an
estimate rather than an exact V8/RSS measurement.

Full builds split into bounded segments, normally at 96MiB estimated working
data or 8192 documents. `maxBuildBytes` defaults to 192MiB and is an estimate /
single-document safety guard, not a hard V8 heap reservation. `segmentDocs`
can lower the batch document cap. At most 128 segments, 7 incremental segments,
256MiB per artifact and 16MiB per document are accepted. Unsupported bounds
produce a rebuild/fallback signal rather than silently truncated data. `tf`
overflow above uint16 is rejected, never saturated.

Controller views hold only WeakRefs to cached derived snapshots. Eviction can
release them even if the upper service caches its permission view. Source
entries and predicates never enter the process-wide derived caches. Term blocks
have a separate bounded LRU and no source references. Reads close descriptors
in `finally`; no persistent handles or body cache are retained.

A derived view held through a WeakRef may itself be collected even while its
binary snapshot remains cached. The next call then reconstructs its selected-ID
map without rerunning the caller predicate. This is a remaining O(selected IDs)
allocation after collection, rather than a guarantee of allocation-free hot
requests. The nine-query scale loop does not force GC between query samples.

## Builds And Recovery

```js
controller.rebuild(source)
controller.afterCommit({
  source, previousRevision, previousFingerprint,
  changedIds, removedIds,
})
```

Builds are synchronous primitives: the upper service schedules worker builds.
Incremental input must be a complete, already-committed delta, serialized per
library. It retokenizes only changed entries, appends immutable segments and
shadows old slots by ID; removed entries receive tombstones. At the delta cap,
`RT_COMPACTION_REQUIRED` requests a full rebuild. There is no claim that JSON
truth-store serialization, diff discovery or a full memory write is O(1).

The service queues compaction in both `shadow` and `on` modes. A request made
during build backoff stays queued until eligible; successful manual rebuilds
remove redundant queued work for that library. `queuedRebuilds`, `startedBuilds`,
`skippedBuilds`, `builds`, `failedBuilds`, `lastRebuildAt` and `lastRebuildError`
separate scheduling from execution and results. These are process-local counters,
not a history of all builds. `RT_COMPACTION_REQUIRED` is an informational request;
actual build failures still retain failure signals. Integration tests exhaust the
delta segment cap, await background publication and verify actual recalled IDs.

Long construction runs outside the `current.json` lock. All new segments remain
in this build's private staging directories until publication. Under the shared
pointer lock, the builder rechecks the starting pointer/base revision, promotes
segments, publishes a fsynced generation manifest and atomically replaces the
pointer. A concurrent publication produces `RT_BUILD_STALE`; it is never
overwritten by the older build. Failed builds retain the previous pointer.
Cleanup removes only validated, randomly named staging paths owned by that
build. A failure after promotion can leave unreferenced immutable artifacts for
retention; builder never deletes production generations or source data.

`controller.invalidate(code)` / `quarantine(code)` perform **logical** quarantine,
evict this library's caches and reject its current generation until a new one
is published. They do not rename or delete disk directories. Failure signals:

```js
{ code, operation, fallback:true, rebuildRequired:true,
  action:'schedule-rebuild' }
```

The upper service must schedule rebuild/backoff and expose the failure in recall
diagnostics. Warnings and counters do not contain bodies, API keys or IDs.
`compareFinal(expectedHits,actualHits)` checks exact IDs, score equality and
order for final shadow results. Default shadow returns the oracle result.

The cross-library consumer additionally calls service `noteRtComparison` once
per joint shadow comparison, using only composite identity and lexical score.
This updates the service counters exposed by `getState.rtIndex`. Score/order
and evidence mismatches also propagate `RT_SHADOW_MISMATCH` through recall
errors and binding diagnostics; source files remain the returned result.
Evidence-only failures remain explicit errors even when lexical-score parity
alone is equal. Synthetic fault tests prove signaling, not a gold-corpus rate.

## Heads, Bodies And Retention

`getSortedHeads(source,{visibleIds/isVisible,sortBy,descending,offset,limit,fields})`
exists on the controller, and without `source` on a view. It returns lightweight
projected `heads`, `total` and `snapshotRevision`. Only the selected page is
decoded into projected head objects; sorting still costs O(N log N). It is not
an O(1) paging index. `view.orderOf(id)` provides the existing source tie order
without copying every selected ID on each query.

`readBody(source,id,{visibleIds:[id],isVisible})` checks authorization before IO,
reads that one UTF-8 body span and returns `{body,backend,fallback}`. Source
content wins after any missing/corrupt derived body.

`listArtifacts(options)` / `controller.listArtifacts()` are read-only inventories
of generations and segments. `referenced:false` means unreferenced by a valid
current manifest; unreadable metadata produces `referenced:null` for safe
retention. Manifests include checked `namespace` and `libraryId` alongside the
hash identity. Unknown older manifests cannot prove orphan ownership and must
be retained. The separate retention module owns deletion, rechecking inventory
and liveness under the `current.json` lock.

## Verification

Run targeted tests with complete logs:

```powershell
node --import ./tests/loader-register.mjs --test tests/rt-index.test.mjs tests/rt-index-cross-library.test.mjs tests/rt-index-integration.test.mjs tests/rt-index-retention.test.mjs > logs/rt-index-targeted.log 2>&1
$env:DSH_MEMU_RT_SCALE_COUNT='100000'
node --expose-gc --import ./tests/loader-register.mjs --test tests/rt-index-scale.test.mjs > logs/rt-index-scale-100k.log 2>&1
# Optional extra profiling queries, separate from the unchanged nine hot samples:
$env:DSH_MEMU_RT_PROFILE='1'
node --expose-gc --max-old-space-size=768 --import ./tests/loader-register.mjs --test tests/rt-index-scale.test.mjs > logs/rt-index-profile-100k.log 2>&1
```

The scale test is opt-in and uses independent temporary data, seed 1444,
40-600-character random content with 60-95% CJK. It measures construction, cold
admission, cached rare-word queries, a frequent single-character posting union,
source-oracle time, authorized-view creation/first-query time, cache estimates
and process memory. Source-oracle and first-view times are single observations,
not P95 values. It asserts exact source/derived scores and filtered corpus
statistics, records start/end implementation hashes, and checks that hot
queries never rehash all artifacts or reread complete postings. This is a
foundation measurement, not end-to-end memory recall, host latency, retrieval
quality evidence, a general 100k guarantee or an overall memory bound.

### Measured 100k Evidence, 2026-11-30

`logs/rt-index-scale-100k-r4.log` completed with 1 test / 1 pass / 0 fail / 0 skip,
exit 0, Node v24.15.0 on Windows, `--max-old-space-size=768 --expose-gc`.
The source fixture uses flat strings, with the same random content distribution
and seed; it does not retain a large rope-string allocation from fixture setup.
Timing occurred in a shared development environment, not an isolated host.

| Measurement | Observed |
|---|---:|
| Documents / visible documents | 100000 / 66666 |
| Immutable base segments | 20 |
| Build | 57489.88ms |
| Total artifact bytes / postings bytes | 506875189 / 335728832 |
| First query with cold admission | 1338.21ms |
| Cached rare-word P50 / P95, 9 samples | 56.44ms / 63.41ms |
| Frequent single-character union, 66666 candidates | 235.40ms |
| Snapshot cache estimate / term-block estimate | 38845494 / 443928 bytes |
| Oversized cache refusals | 0 |
| Total posting bytes for first + 9 cached rare queries | 80 |
| Whole-artifact hashes during those cached queries | 0 |
| Source fixture RSS before build / whole-process peak RSS | 304214016 / 596316160 bytes |
| Heap used before build / after build + explicit GC | 100089056 / 98674072 bytes |

The earlier r1 log records successful 50-segment construction with a 391.77ms
rare-query P95; r2 records buffered dictionary writes and fewer repeated stats,
with 164.43ms P95. R3 increased the bounded batch estimate to 96MiB to reduce
validation fanout and recorded 77.93ms P95. R4 includes the cold-admission
working-set guard and recorded 63.41ms P95. These are successive measurements,
not comparable isolated microbenchmark trials; R4 does not prove the guard
itself improved query latency.

**The pre-packing checkpoint did not meet 50ms.** Validation still stats every
referenced artifact on every call, and a high-frequency query must enumerate its
entire posting union. No validation TTL, default df-cap or two-term pruning was
introduced to hide those costs. A source fallback/default-shadow query still
tokenizes all eligible source documents. Full service/final memory recall,
cross-library 100k latency, larger vocabularies, shadow parity on a representative
gold corpus and host behavior remain separate central acceptance work. Cache
estimates and the observed heap recovery do not prove a universal derived-RSS
limit or the end-to-end write target.

### Hot-Path Profiling

`logs/rt-index-profile-100k-baseline-r1.log` uses the same 100000 documents, seed
1444 and nine uninstrumented hot samples as above. Source entries, visibility,
query terms and the frequent 66666-candidate union are unchanged. Additional
profiling queries use synchronous-fs timing and V8 CPU sampling, and do not
replace any of the original nine samples.

The baseline contained 216 artifacts and recorded rare-query P95 78.01ms.
Across nine extra profiling queries, 2016 `lstat` calls consumed 580.33ms
(224 calls / 64.48ms per query). CPU sampling also identifies native `lstat`
as the dominant query work; manifest parsing and BM25 were small by comparison.
The first bounded optimization therefore changes only default body-shard
packing from 1MiB to 16MiB. Every pointer/manifest/artifact validation remains,
with no validation TTL or reduced candidate set. Reader and scoring code do
not change for this optimization. Baseline source scan took 23691.80ms including
view creation; an authorized view's first call over an admitted snapshot took
287.22ms including creation. These are foundation timings, not service timings.

`logs/rt-index-profile-100k-shards-r2.log` then completed 1 test / 1 pass / 0 fail /
0 skip, exit 0, with only the builder default changed. Artifact count dropped
from 216 to 140, while total artifact bytes (506875189), posting bytes (335728832),
segment count (20), source data and every candidate remained unchanged. Nine
additional profiling queries made 1332 `lstat` calls in 394.47ms: 148 calls /
43.83ms per query. The original nine uninstrumented hot samples recorded
40.87ms P50 / 44.17ms P95. This run crosses 50ms only for that stable-hot rare
query, not for full recall or every query class.

The same run's source scan was 13547.58ms including source-view creation; the
authorized view's first call was 227.67ms (87.00ms creation + 140.68ms query over
an admitted snapshot). Cold admission plus first query took 1309.79ms, excluding
the initial permission-view creation. The frequent union still contained 66666
candidates and took 147.31ms. Build took 78606.26ms. Source-path and build-time
variation is reported as observed, not attributed to a reader/scorer change:
neither was modified. Exact source/derived scores and filtered corpus statistics
matched. Stable-hot samples do not include rebuilding a WeakRef view after GC.

An independent repeat, `logs/rt-index-profile-100k-shards-r3.log`, also completed
1 test / 1 pass / 0 fail / 0 skip, exit 0. All four runtime source fingerprints
match r2, and each run checks that they remain unchanged through measurement.
The original nine stable-hot samples are logged individually in r3; their range
was 41.05-46.89ms. No samples or candidates were removed.

| Foundation phase | Pre-packing r1 | 16MiB r2 | Independent 16MiB r3 |
|---|---:|---:|---:|
| Source view creation + one source scan | 23691.80ms | 13547.58ms | 13371.00ms |
| Authorized view creation, admitted snapshot | 92.03ms | 87.00ms | 88.76ms |
| First query on that authorized view | 195.18ms | 140.68ms | 145.02ms |
| Authorized first total | 287.22ms | 227.67ms | 233.78ms |
| Stable-hot rare P50 / P95, nine samples | 67.17 / 78.01ms | 40.87 / 44.17ms | 42.75 / 46.89ms |
| Frequent union, all 66666 candidates | 185.72ms | 147.31ms | 180.14ms |
| Cold admission + first query, view creation excluded | 1582.34ms | 1309.79ms | 1517.20ms |
| Artifact count / per-query lstat count | 216 / 224 | 140 / 148 | 140 / 148 |

Both optimized stable-hot rare-query runs measured below 50ms. This is not an
end-to-end service/recall guarantee: first permission views, GC reconstruction,
source fallback, cold admission and frequent unions remain slower. Nine-sample
P95 here is the largest of the nine measurements, not a long production trace.
The profiling sampler and fs timers run only in nine additional queries, outside
the nine uninstrumented latency samples. R3's diagnostic lstat time was 468.00ms
across those extra queries; instrumented timing is reported separately, not
substituted for the latency measurements. Rebuild existing 1MiB generations to
obtain the lower file count; no read-time migration or source mutation occurs.

### Score-Only Frequency-Gate Profiling

Set `DSH_MEMU_RT_GATE_PROFILE=1` in addition to the scale-count flag to measure
nine uninstrumented scores for `['海']` and `['海','needle1','needle1']` on the same
fixed 100000-document fixture. The original nine rare-query measurements and the
full 66666-candidate `queryPostings(['海'])` measurement remain. If profiling is
also enabled, each query class receives nine additional instrumented calls. A
separate streaming source-postings scan plus the shared scorer checks exact
scores, eligible corpus statistics and the complete frequent ID union. This
extra oracle scan is outside the reported single source-query timing.

`logs/rt-index-gate-100k-baseline-r1.log` recorded frequent-score P95 156.68ms and
mixed-score P95 189.29ms. In nine extra single-term profiling calls, posting-query
CPU self samples totalled 666.29ms, GC 68.78ms and BM25 33.53ms, with 440.20ms in
1674 `lstat` calls. These diagnostics identify full candidate document/tf-map
construction as avoidable work in addition to the mandatory artifact checks.

The score-only optimization leaves artifacts, full union queries and the source
oracle unchanged. In `logs/rt-index-gate-100k-optimized-r2.log`, frequent and mixed
P95 were 83.02ms and 85.45ms. Their union counts remained 66666 and their physical
posting visits remained 100000 / 100001; only 0 / 1 document maps were materialized.
The single-term profile's posting CPU samples fell to 281.18ms; it still performed
1674 `lstat` calls, this time taking 366.66ms. Filesystem timing also improved, so
the entire wall-time reduction must not be attributed to allocation changes.
The full frequent union itself still took 128.06ms in that run and remains an
independent, unchanged cross-library building block.

Both r1 and r2 completed 1 test / 1 pass / 0 fail / 0 skip, exit 0. Each used the
same source seed, 100000 documents, 66666 visible documents, 20 segments, 140
artifacts, 506875189 artifact bytes and 335728832 posting bytes. R1's rare hot P95
was 44.29ms; r2's was 35.89ms. These are nine-sample foundation observations,
not service guarantees, and frequent scores still exceed 50ms.

The independent `logs/rt-index-gate-100k-optimized-r3.log` also passed 1 / 1 with
0 failures / 0 skips, exit 0. Its runtime fingerprints match r2; both runs check
their start/end fingerprints. R3 rare samples ranged 31.53-40.92ms, so its strict
nine-sample P95 is 40.92ms, not an average across runs. Frequent-score P95 rose to
111.86ms and mixed-score P95 to 96.21ms; all samples remain in the logs. Candidate
counts, posting visits and 0 / 1 materialized maps match r2 exactly.

| Foundation phase | Baseline r1 | Optimized r2 | Independent r3 |
|---|---:|---:|---:|
| Source view creation + one source scan | 11849.67ms | 10858.60ms | 10163.67ms |
| Authorized view creation, admitted snapshot | 123.52ms | 66.92ms | 82.98ms |
| First query on that authorized view | 208.89ms | 131.06ms | 158.01ms |
| Authorized first total | 332.41ms | 197.98ms | 240.99ms |
| Stable-hot rare P95, nine samples each | 44.29ms | 35.89ms | 40.92ms |
| Frequent score P95, nine samples each | 156.68ms | 83.02ms | 111.86ms |
| Mixed score P95, nine samples each | 189.29ms | 85.45ms | 96.21ms |
| Full frequent posting union, one observation | 146.01ms | 128.06ms | 130.87ms |

The full frequent union still has 66666 documents. Artifact bytes, fixture and
sample counts match all three runs; no candidate cap, segmentation or tokenizer
changes were used. Source/build/first-view variation is not attributed to the
score optimization. R3 cold admission plus first query was 1146.56ms, excluding
initial permission-view creation. Process peak RSS was 635248640 bytes across
build, source scans and profiling; it is not a derived-layer memory bound. The
review found no new retained document maps, source references, caches or open
descriptors: bitsets and span arrays are query-local and range reads keep their
existing `finally`-close path. This structural review is not a universal leak
proof. Full service latency, frequent queries below 50ms, GC view reconstruction
and representative gold/shadow parity remain separate unproven requirements.

The final nine-file regression command (rt-index, cross-library, integration,
retention, scale with its normal opt-in skip, managed-memory, memory-fields,
observed-evidence and index-pagination) passed in
`logs/rt-index-gate-final-regression-r4.log`: 194 tests / 193 pass / 0 fail /
1 skip, exit 0. The earlier r2 regression log is retained: six files failed to
load while the shared graph module imported a not-yet-created
`graph-adjacency-index.js`; r4 reran the same command after that file appeared,
without changing P2 source. Independent foundation validation passed 102 tests /
101 pass / 0 fail / 1 skip in `logs/rt-index-gate-final-foundation-r3.log`.
Syntax, UTF-8/CRLF, scoped diff checks and the three-run workload/fingerprint
comparison are recorded in `logs/rt-index-gate-final-syntax-format.log`,
`logs/rt-index-gate-final-diff-check.log` and
`logs/rt-index-gate-evidence-check.log`. Full npm/acceptance/check and host
validation remain centrally coordinated; this is a scoped P2 close-out.
