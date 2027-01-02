<p align="center">
  <img src="assets/icon-256.png" width="88" height="88" alt="dsh-memu-memory">
</p>

<h1 align="center">dsh-memu-memory</h1>

<p align="center">
  A local-first memory plugin for <b>DeepSeek Harness</b> — shared by folder, bound to a chat,
  written by the agent, curated in the background, and honest about what it does not know.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-memu-memory"><img alt="npm version" src="https://img.shields.io/npm/v/dsh-memu-memory?color=4d6bfe"></a>
  <a href="https://www.npmjs.com/package/dsh-memu-memory"><img alt="npm monthly downloads" src="https://img.shields.io/npm/dm/dsh-memu-memory?color=4d6bfe"></a>
  <a href="LICENSE"><img alt="License: MITNC-1.0" src="https://img.shields.io/badge/license-MITNC--1.0-4d6bfe"></a>
  <a href="package.json"><img alt="DSH: 0.2.2 series and later" src="https://img.shields.io/badge/DSH-%E2%89%A50.2.2--0-4d6bfe"></a>
  <a href="package.json"><img alt="Node: >=22.13.0" src="https://img.shields.io/badge/Node-%E2%89%A522.13.0-4d6bfe"></a>
</p>

<p align="center">
  English | <a href="README.zh.md">中文</a>
</p>

---

> **[MemU Memory MCP](https://github.com/Tkingxiao/memu-memory-mcp)** is the standalone edition for MCP clients that support stdio. It runs without DSH, stores memories in its own data directory, and includes a local WebUI. [Quick start](https://github.com/Tkingxiao/memu-memory-mcp#quick-start)

`dsh-memu-memory` is built for long-form RP and companion chats. It gives a DSH conversation a memory that behaves like memory instead of a log: three retention layers that fade, a first-turn anchor, ordinary first-step recall and controlled mid-turn supplements, provenance that cannot be quietly upgraded from "I inferred it" to "they said it", contradictions that either wait for a decision or — when explicitly versioned — stay side by side with a conflict card instead of being silently merged, near-identical facts collapse to one entry and one recall seat, and an optional relationship graph with evidence. Speakers, characters, worlds and story branches form hard boundaries, and what a character is allowed to know stays separate from what actually happened.

It is **local-first by default**. Storage and lexical search run on Node's built-in `node:sqlite` + FTS5 alongside human-readable JSON source-of-truth indexes — no Python, no external binary, no embedding service, and no API key required. Switching to the `api` backend adds optional vector retrieval using either managed local ONNX embeddings (`vectorSource="local"`) or any OpenAI-compatible HTTP `/embeddings` endpoint (`vectorSource="api"`).

> **Update in 1.6.6:** Scheduled task notifications no longer count as user messages or trigger automatic recall and guide delivery, and scheduled date reminders respect disclosure rules. Global timelines, boundary follow-ups and the settings recall tester follow explicit-read rules. New memories no longer inherit expired conversation moods, and background consolidation, external projections and coding notes without an explicit owner no longer borrow the conversation mood; Chinese negation and word boundaries are refined too.

> **Version:** 1.6.6. See [`docs/`](docs/) for the manual and [`AGENTS.md`](AGENTS.md) for the contributor index. Back up `~/.dsh/dsh-memu-memory` before upgrades; see [Compatibility & limits](#compatibility--limits) for storage and integration boundaries.

## Screenshots

All screenshots are the real WebUI on isolated example data, not anyone's memories.

<table>
  <tr>
    <td align="center"><img src="assets/screenshots/webui-memory.jpg" width="470" alt="Memory wall"><br/><em>MemU WebUI · cross-library memory wall</em></td>
    <td align="center"><img src="assets/screenshots/drawer.jpg" width="470" alt="In-place memory drawer"><br/><em>Edit, archive or restore without leaving the wall</em></td>
  </tr>
  <tr>
    <td align="center"><img src="assets/screenshots/relations.jpg" width="470" alt="Relationship graph studio"><br/><em>Full-screen relationship graph · canvas and inspector</em></td>
    <td align="center"><img src="assets/screenshots/settings.jpg" width="470" alt="Settings"><br/><em>Injection, budgets, retention and automation</em></td>
  </tr>
  <tr>
    <td align="center"><img src="assets/screenshots/stats.jpg" width="470" alt="Statistics"><br/><em>Daily activity, hit distribution and archive candidates</em></td>
    <td align="center"><img src="assets/screenshots/webui-dark.jpg" width="470" alt="Dark theme"><br/><em>Dark theme · the same surfaces and motion</em></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><img src="assets/screenshots/libraries.jpg" width="470" alt="Conversation memory settings"><br/><em>Conversation binding and compact scope switches</em></td>
  </tr>
</table>

## What it remembers

- **Short references stay with the conversation.** Memory cards use `[M1]`, `[M2]` and so on. The same memory keeps its number across turns, compaction and restarts. Pass `M1` to a memory tool in that conversation. Changing scope invalidates the old numbers. Full IDs still work, and other libraries remain read-only.
- **Memory times include minutes.** Injected title cards, private/global recall (including exact reads) and lists show `updated=YYYY-MM-DD HH:mm` in Beijing time without a timezone suffix, alongside relative age. Old entries fall back to their creation time; records with only a date keep that precision. Event dates and recurring anniversaries keep their own meaning.
- **Three layers, one timeline.** `short_term` drafts expire after 72 hours by default; `long_term` is the body of ordinary memory; `must_remember` needs a reason and a source, decays over 365 days with a 0.35 strength floor, and can be *marginalized* but never auto-deleted to make room.
- **Entity names receive separate automatic review.** `autoReviewAnchors` defaults to on and follows idle consolidation; each pass reviews at most eight names in one library using a tool-free model. Confirmation requires two distinct visible memories, exact supporting quotes, a complete name, a matching type and confidence of at least 0.9. Statistics alone never confirm a name. Dismissed or uncertain items remain available for manual confirmation and reopen when their evidence changes. `autoLinkMode=off` pauses this review.
- **A full-page review workspace follows Manage.** The graph's Review tab separates name confirmations, new suggestions, merge candidates and processing history. Select multiple rows to cancel, confirm, correct types or merge existing entities into a selected master; inspect evidence and edit names and aliases beside the list. Saving a suggestion preserves a draft without confirming it. Cancelled items can be restored from history; batches report partial failures and never delete memory text.
  Review lists show 100 items initially and append on scroll. Background updates preserve the list and scroll position; Save draft and Confirm entity are separate actions beside a bordered evidence viewer. Automatic name review is enabled by default and follows idle consolidation settings.
  Management uses one library selector. Type and status filters cover the full authorized selection before paging 60 rows at a time; the footer no longer duplicates the overview action.
  Node queries reuse models scoped by permissions and source revision. Management searches no longer load the hidden canvas in parallel; source changes invalidate the model.
- **Revisiting an expired draft.** For `expiredShortTermRecallDays` after expiry (default 3, set to 0 to disable), a related user message can bring back one matching title from the current library, marked expired. Its body stays out of recall. A separate reminder can still show the action of an open commitment.
- **Lifecycle checks are observable.** Expired drafts are archived after `expiredDraftRetentionDays` (default 30) without deleting text. An open commitment protects its draft from this automatic archive until the commitment closes. A daily activity record includes checks with zero changes. Sweeps run every five minutes while the host is open; there is no separate midnight decay job. Ordinary long-term strength has a 14-day base half-life and does not automatically archive a memory.
- **Large libraries avoid whole-index copying on pure reads.** Frozen internal views and bounded caches reduce repeated recall work; callers still receive isolated results. Lists and the wall page against a revision-checked snapshot. The graph assembles authorized pages into its classic circular layout; graph management keeps bounded pages. A unified built-in `node:sqlite` + FTS5 mirror (`memu-unified.sqlite3`) accelerates candidate pre-filtering and state/lexicon snapshots while keeping JSON files as the authoritative truth; cache limits and measured boundaries are documented in [scale performance](docs/scale-performance.md).
- **Quicker sidebar and lifecycle actions.** The sidebar previews 60 entries by default while retaining full authorized counts. The MemU memory wall initially loads 100 entries and fetches later pages on demand. Private archive actions, including status-only edits from the wall, avoid embedding work and copy only the target entry while preparing the locked write. Permanent deletion still creates a fresh safety backup; retention reuses verified checksums only while backup file identities and change times remain unchanged. Full JSON writes, new backup copies and vector deletion still take time; see [measurements and limits](docs/scale-performance.md).
- **Recall is a moment, not a dump.** The first turn after a session starts (or after compaction) gets an anchor block with budgets for pinned, core and global memory. Ordinary turns get at most one first-step recall; real inbound human-message batches and controlled long-tool-turn supplements may add recall. Mid-turn supplements default to at most two per turn and share the host-turn total budget with guide, first-step and inbound messages. Reservations stay charged only after host admission and are released if not admitted. Deduplication and a token budget are enforced in code, not left to the prompt. Anchor and recall entries are **title cards**: title, id and semantic tags only. The body stays in the drawer and behind `memu_private_recall` / `memu_global_recall`, so the same budget exposes far more memories without pasting text the model never asked for.
- **Invisible memories cannot crowd out visible ones.** Private lexical recall builds its scoring corpus after applying conversation context, speaker and disclosure rules, including the lexical branch of mixed recall. Explicit reads retain their disclosure permissions.
- **A private lexicon writes itself.** The consolidation worker extracts stable, evidenced slang, memes and project terms with one term per entry. Ordinary entries become active immediately (no human review queue), while sensitive triggers and sensitive edits stay user-only. Smart mode injects at most one literal term or alias per turn. Explicit searches and per-turn mode retain definition matches with up to two entries. Automatic output excludes secret entries and sensitive definitions. A **global lexicon** sits beside the per-library ones: every eligible conversation reads it, only you write it. Same-domain cross-library rules apply to anchors, recall and search; the management page exposes domain filtering and source-aware editing. See [lexicon recall](docs/lexicon-recall.md).
- **Private links come from assertions, not statistics.** `autoLinkMode` defaults to *candidates only*: a local zero-token pass ranks names into a review queue and writes nothing. Once you confirm an entity, its names and aliases are matched against memory text (`entity-mention`); `conflicts_with` / `supersedes` / the same `fact_key` add field-evidence edges. Lexical similarity, shared tokens and vectors never create an edge. Confirming, renaming, merging or deleting an entity maintains its edges immediately, and a removed auto edge is suppressed so it cannot come back. Links are metadata, shown with an “Auto” badge in the graph; they never rewrite a body, write a vector or delete anything. Existing libraries migrate with `node scripts/rebuild-auto-links.mjs` (dry-run first, `--apply` takes a backup). New names proposed by a model must appear as complete quoted, introduced or delimited names in the source memory; a substring or the link note alone is insufficient. Existing names and aliases remain reusable, and rejected links leave no new entity.
- **A date is either an anniversary or one day.** `MM-DD` recurs every year (a birthday); `YYYY-MM-DD` fires the day before and the day itself, then is spent. Relative wording (今天 / 明天 / 下周X / 月底) is resolved against the turn's scene time and stored as an absolute date; a memory that says "tomorrow" is stored as the dated form, so an appointment does not come back every year.
- **Memory fades unevenly.** Recency, access count, peak and end effects, primacy, habituation and flashbulb accuracy feed one strength score. Mood is described by four components (joy / anger / sorrow / fear, summing to 1) plus arousal (intensity) and dominance (sense of control); a compound mood such as jealousy is a named mix of the four, not a new axis. Mood metadata can influence ranking, but is never added to injected text or the memory body. New memories do not inherit an expired mood. Consolidation, external event projections and coding notes with no explicit owner do not inherit the conversation mood, even when it is fresh. Gating is the OR of three independent conditions — the dominant share is >= 0.35, |arousal - 0.35| >= 0.1, or |dominance| >= 0.25; when none holds, the mood, arousal and dominance multipliers are all 1. Older entries without emotion keep the valence path. Existing memories are not relabeled. A vivid memory can be more confident than it is accurate, and the UI says so.
- **Provenance is a fact, not a style.** Every entry carries `source` / `source_kind` (`user_said` / `assistant_said` / `told` / `imagined` / `inferred` / `tool`), `speaker_id`, `confidence`, `accuracy`, and disclosure rules. A vague recollection cannot impersonate a quote, and the assistant's own promises or plans cannot be filed as something the user said.
- **Contradictions do not get silently merged.** An ordinary contradiction still lands as `pending_review`: it is not injected, not recalled, and appears in a review queue until someone accepts or rejects it. When the writer explicitly marks two statements as versions of one fact (`conflicts_with`), both stay active, are recalled together and surface as a conflict card; an explicit `supersedes` retires the old row without deleting its text.
- **Restricted portable reads.** Session-less adapters using `dsh-memu-memory/port` only see eligible, shared entries without channel, character, world, branch or `knownBy` restrictions. Lists and recalls enforce the same boundary; raw engine records and inaccessible relationship placeholders are omitted. Raw indexes and destructive lifecycle operations remain on the internal management surface. The WebUI keeps its existing ability to manage secret, archived and review entries. See [the port contract](docs/mcp-porting.md).
- **Standalone memory entry.** `dsh-memu-memory/port-memory` provides the same restricted memory operations without loading optional DSH tool peers. Duplicate writes preserve their pending-review outcome; hidden duplicate ids remain undisclosed. Tool declarations and schema conversion remain available from `/port`.
- **Domains and roles both constrain memory.** Domain isolation is on by default, including exact body reads, anchors, compaction replay, date reminders and consolidation context. Same-domain recall can share across folders; Coding stays within its project, and Mixed can read RP and Coding in one direction. Different roles within a domain still need distinct `characterId` values under the sidebar's message and role scope fields; `channelId` / `worldId` / `branchId` and `knownBy` further narrow access. Untagged legacy memories remain shared until you classify them. Turning domain isolation off restores library-based scope. See [scope semantics](docs/memory-semantics.md#815-域隔离默认与跨库召回关闭域隔离时的备选).
- **Secrets stay excluded from automatic output.** `secret` memories remain available to explicit reads within the allowed domain and context. The old `visibility: 'session'` level is normalized to `shared` with `context` preserved; `node scripts/migrate-visibility.mjs` rewrites stored legacy values only with `--apply` and a backup.
- **People and stories are structured.** Group chat uses stable `speakerId` / `channelId`, not display names. RP uses `characterId` / `worldId` / `branchId`. Relationships are edges with a note and confidence, entities can be renamed without rewriting memory bodies, and the current relationship state (familiarity, trust, warmth, boundaries, promises) is a snapshot that keeps its history and evidence.
- **Images use the conversation model's multimodal input.** Forks and persistent workers receive verified image pixels and SHA-256 references together, without a separate caption API. Image-only messages are valid evidence. Windows deliver at most eight images within 3 MB; later messages remain pending. A historical image without a local receipt becomes an explicit placeholder with no pixels or attachment reference so its text can still consolidate; a receipted image that is unreadable, rejected, or over limit remains pending and never counts as completed work. Memories only describe content the model actually observed.
- **Missing attachments are reversible evidence.** When all referenced blobs are missing, recall strength and displayed accuracy receive the same modest discount. Restoring the blobs removes that derived discount; the fact record is never rewritten to pretend the attachment was observed.
- **Feedback keeps its scope.** `memu_private_feedback` records evidence-grounded confirmation, denial or irrelevance for the currently bound private library. Denial may marginalize an entry, but never deletes it or rewrites its fact. A duplicate update rejected by deduplication is retained as a reviewable draft. See [memory semantics](docs/memory-semantics.md).
- **Housekeeping happens in the background.** Consolidation runs in a seeded fork sub-session, never as an editable turn in your chat. Failed runs back off instead of reporting success. Unsupported reasoning-effort combinations are remembered across restarts and omitted on the next fork/new worker, including inherited settings; a new provider/model/effort combination may still fail once before it is learned.

### Lifecycle maintenance and media delivery

An independent maintenance queue can review existing open commitments, unfinished threads and ended validity windows even without a new conversation turn. It obeys private scope and disclosure boundaries, rotates work fairly, records insufficient evidence, and uses a tool-free reviewer followed by revision-checked application. Deadline passage alone never proves an unfulfilled promise. Assistant-only completion claims require confirmation. `memu_status` reports the bound library's queue counts; background model review follows `sleepConsolidation`.

Reviews prefer recently active eligible conversations and inherit the live request's model route, falling back to a readable conversation in the same authorized library when an old session is unavailable. If a consolidation cursor exceeds the current transcript, recovery requires an exact match to a completed ledger snapshot; without that proof, the plugin reports `cursor-ahead-of-snapshot` and leaves the cursor unchanged.

`open_loop` no longer invents a commitment or borrows an event date as a deadline. Update patches keep omitted fields; `clear_commitment_due` and `clear_commitment` provide explicit clearing through the host's single-type tool schema. Media bytes remain SHA-deduplicated, while each message occurrence keeps its identity: duplicate display rows merge within a block, new messages can resend the same image, and only displayed occurrences are consumed after host admission.

A full inbound journal preserves its pending evidence while current native human messages can still recall directly, including during tool turns. External producers retain the bounded queue and must retry when it is full. Hidden or ineligible image memories do not generate thumbnail URLs, and a sidebar with private memory disabled does not poll private entity reviews.

Implementation notes: see [`docs/memory-semantics.md`](docs/memory-semantics.md) §8.19 and [`docs/troubleshooting.md`](docs/troubleshooting.md).

### Background consolidation

Before starting a consolidation fork, the plugin scores new evidence using human turns (`H`), content volume (`C`) and effective tool work (`U`): `score = 0.35*min(H/3,2) + 0.45*min(C/4000,2) + 0.20*min(U/20,2)`, with a default threshold of 0.8. Each successful tool result contributes at most 2,000 characters to `C`.

Smart mode skips acknowledgements and accepts explicit memory questions and images without a channel plugin. Private and global recall default to three and two results, a relative cutoff of 0.65 and 32 turns of deduplication. Updates migrate matching legacy values once, including custom choices that equal those values. Disabled switches, configured routes and runner choices are retained.

The default idle check starts after 45 minutes. Consolidation pauses for 60 minutes after completion and idle checks pause for 15 minutes after a recall. After 180 idle minutes, a substantive pending increment may wake below the score threshold even in a long conversation: the cost guard uses the actual consolidation window, so settled history cannot leave a small tail pending forever. A backlog of at least 200 events or 10 human messages also triggers consolidation without waiting for the score. Recent consolidation or recall suppresses redundant idle work. Worker notices are excluded from recall-admission checks, and duplicate listeners share token-observation deduplication for unchanged metrics within 60 seconds.

When a live session falls behind its stored history, consolidation checks that both views belong to the requested session. A rejected log can be checked again immediately. Repeated checks of an unchanged session share a 60-second cache within the same storage service. If the host marks events as synthesized to close an interrupted turn, those events do not advance consolidation.

### Raw evidence layer (1.6.0)

Admitted native user messages, assistant text and tool-result text are also kept in an append-only
per-library evidence store under `evidence/<libraryId>/`. Records are idempotent per host event,
rotated by month/size, hash-covered by a manifest, included in backups, and still filtered by the
existing channel / character / world / branch / `knownBy` boundaries when read. The plugin-injected
memory blocks and synthetic context messages are never recorded as evidence. This layer is a
side-channel only: `index/<libraryId>.json` remains the source of truth, and disabling
`evidenceEnabled` stops new writes without touching existing memories. Configuration, retention and
compatibility notes are in [memory enhancements](docs/memory-enhancements.md).

On top of the evidence layer, 1.6.0 adds a deterministic working set of recent admitted dialogue
(restored from the tail only after compaction/reinjection, privacy-filtered and budgeted inside the existing injection ceiling), a per-library presence/disclosure
ledger, a zero-model pre-speak disclosure guard on recognized outbound tools (near-verbatim
restricted-content check, audience-known exception, a guaranteed synchronous `tools.guard` surface
alongside a deduplicated `pre-execute` waterfall, and graceful degradation only when both are
absent), a continuity header and opt-in refer-backs, timeline skeleton recall with evidence
expansion, write-time evidence/taint verification, bounded attention weighting with opt-in soft
fade, and derived-summary staleness with version fallback. All new settings are live-reloadable and resettable;
evidence and ledger stores are sidecars and never replace the memory index.

## One WebUI

The sidebar has exactly **one** entry: **MemU WebUI**. The memory wall and all settings live in the same navigation, with deep links such as `#/settings/memories`, `#/settings/folders` and `#/settings/stats`. The interface follows the browser locale (Chinese or English).

Memory settings keep **Session & interface**, **Integration** and **Internal policy (read-only)** in separate, full-width sections. Editable controls save automatically; policy values remain read-only.

**Private / global groups with multi-select.** The "Memories" page splits into **Private** and **Global** blocks (private first, default). The private block supports **multi-select**: bulk archive, restore and permanent delete (two-step confirm) — one failed row never eats the rest. Every row on the Global memory page has a "View" action that jumps straight to that entry on the wall.

**In-place work.** Clicking a memory card opens a right-side drawer with the full text and the fields that decide how it behaves — title, content, tags, disclosure, confidence, open loop — plus save, archive, restore and "open in the browser" for heavier work. Archived memories can be deleted in the same drawer; the first click only arms it and the second confirms. Global memories keep their curator-written content read-only in the drawer, but archive, restore and two-step permanent delete work there just like private ones, and link to their own page. Filters and scroll position stay where they were. Cards that carry images use the first usable attachment as a cover, and the drawer opens the full gallery; `secret` and `never_say` entries never receive a pixel URL, so they show a label instead.

Image captions retain message content and image descriptions while removing QQ sender envelopes and routing hints. Existing captions receive the same cleanup when displayed, without rewriting stored originals. The gallery uses an image icon and count, animates expansion and collapse, and keeps thumbnails mounted after the first opening. Drawer dismissal also animates, respects reduced motion, and ignores late responses after closing or switching memories.

**One page for the graph.** **Relations** is its own full-screen page in the WebUI (`#/settings/graph`): the canvas on the left, the inspector on the right, and a **Manage** tab using the same domain and search filters. **All libraries** combines private libraries with separate identities for same-id nodes; edits use each node's owning library, and creating a node requires choosing a library. With no private libraries, it falls back to a read-only global index. The canvas keeps its flower layout and round nodes. Outer arcs start at the actual flower edge and size their lanes by node radius and cluster count, filling inward rings without a wide empty band. It assembles every authorized page, retaining links across page boundaries; zoom and pan keep the complete graph. Fit and minimum zoom adapt to the graph's extent. Loading and browser memory therefore grow with the selected graph; the aggregate API and bounded management pages remain available. Off-screen fixed positions use a bounded cache scoped to the authorized view. The editable **Domain** filter accepts built-in or custom domains (for example `coding` or `project:travel`), matches the full normalized name, and shows all domains when empty. Missing memory domains count as `general`; a filtered entity appears when linked to a matching memory. Source and rule filters narrow displayed edges. PNG export is available in graph view; the paginated management list does not offer an image of the hidden canvas. Settings → Relations opens this page, and graph browsing retains the existing library and session authorization boundaries.

The graph runs on a **self-written continuous force engine** with no bundled third-party runtime. Within the same view scope, background refreshes preserve node positions and the camera; after cooling it stops scheduling frames. Dragging a node leads its entire connected flower through damped elastic motion, with downstream lag and bounded link extension. Connected branches are no longer cut off at 384 nodes or 8192 edges; unrelated components wake only on actual collision. A settled held drag sleeps and resumes on the next pointer move; reduced-motion settings do not run a persistent physics loop. Releasing keeps the grabbed node at its drop while branches catch up. A later drag can pull earlier soft anchors; explicit right-click locks remain fixed. Dense graphs or conflicting pinned positions can leave unresolved overlap, and complete connected components can cost more to simulate. See [measured behavior and limits](docs/graph-scale.md). Repulsion, link distance and centering are adjustable, labels avoid collisions, and the minimap repaints only after the canvas does. At minimum zoom, nodes necessarily merge on screen; spread clusters with repulsion/link distance. The graph page supports adding, editing and deleting nodes, filtering recorded edges, and reviewing **entity merge candidates**. Similar spellings are only candidates: model decisions require visible evidence, and manual merge or exclusion requires two clicks. The layout itself never infers or writes relationships; merging redirects links and folds aliases without deleting memory.

**Automatic entity reviews.** Idle maintenance uses the configured consolidation model, reasoning effort and executor in batches of up to four. Reviews keep the owning conversation’s visibility rules. Inherit uses the conversation model. Host and custom use the selected route. No manual submission is needed. Clear evidence permits merge or exclusion; uncertain or high-risk identity decisions become persistent `hold` items. The Memories page defaults to **All libraries** and labels each pair with its library; only held decisions appear in sidebar reminders. Unchanged held evidence is not repeatedly submitted, while new evidence reopens the review. Automatic review follows the idle consolidation switch and never advances the normal transcript checkpoint. Conversations sharing a library share retry delays. If three consecutive attempts leave the same pair without a saved decision, automatic review pauses for that pair until the evidence changes. Manual review remains available. Manual merge or exclusion still requires two clicks and a fresh review token. Exclusion is reversible; merging redirects links and folds aliases without deleting memory.

**Runtime alerts track recovery.** Historical `LOCAL_VECTOR_RUNTIME_ABSENT` alerts are settled automatically after a real local embedding health check succeeds. File presence alone is not treated as success, diagnostic history is preserved, and new failures can alert again.

Node management has its own **All libraries** target and labels each row's owning library. It pages 60 rows at a time; the footer shows the management target, loaded rows and filtered total, without presenting the canvas edge counts as management totals. Adding a node still requires a concrete library. Memory rows show lifecycle state, including archived and suppressed, while entity rows show entity review state. Candidate scans return at most 20 pairs after at most 4096 comparisons, with a continuation for larger scans. A candidate `total` is exact only when `totalExact` is true; otherwise the discovered count is a lower bound. Classic canvas pages use up to 3000 nodes from the first request and reuse bounded derived models across libraries; a complete canvas still grows with the selected data. See the [cross-library measurements](docs/graph-scale.md).

| Page | What it is for |
|---|---|
| Memories | Private/global grouped wall, source/status/library/preview, in-place drawer, multi-select bulk ops, node graph tab |
| Engine & connection | Built-in `node:sqlite` + FTS5 status, embedding endpoint, backups and restore, and preview-plus-confirmation cleanup of legacy MemU/Python runtime directories; local ONNX runtime download shows MB/s, offers npmjs / npmmirror, and supports pause, stop and resume |
| Memory settings | Injection mode, token budgets, topK, same-domain cross-library recall, relevance threshold, retention, open-loop cadence, freshness hint, date wake-up, automation |
| Folders | Folder-level private/global ceiling, expandable conversations and their own switches |
| Libraries | Conversation and library binding in grouped rows, compact scope switches, domain/context settings; create, rename, archive, restore and explicitly delete libraries |
| Memory browser | Full-text editing, attachments, review queue, graph and bounded canvas, JSON/ZIP import/export |
| Global memory | Domain-scoped global memories, evidence, review queue and the separate curator; every row can jump to the wall |
| Prompts | General / RP / Coding / Mixed variants, overrides and per-key reset; unanswered conversations use preset/folder detection; the first-run prompt lets you choose the domain |
| Stats | Daily activity, hit distribution, health, never-recalled shortlist, 7-day write/read ratio |

Settings save as you change them (250 ms debounce), with about 2.5 s cross-window sync and a heartbeat for writes made by tools or another window. The WebUI opens in a new tab; when a popup is blocked it falls back to an in-app overlay without unloading the host SPA. The desktop interface supports light, dark and reduced-motion modes. Sidebar consolidation alerts keep conversation titles visible, with timestamps and jump buttons on a separate line.

The new-conversation popup also accepts channel, character, world and branch IDs alongside the domain and library choice. These boundaries are saved for that conversation, with the same meaning as the sidebar scope fields; they do not become remembered defaults or relabel old memories. Sidebar private/global switches respond only to the switch itself, including keyboard activation.

Download the redacted JSON in Diagnostics, use the system share sheet on devices with file sharing, or copy the selectable text if downloads are blocked.

Diagnostics retain only the latest 100 records in memory and on disk, with no rotated history. Repeats within 60 seconds update their count, position and latest detail. Complete technical details include the event identity, timestamps, source, operation, versions, context and captured error causes/call sites; copying the support report preserves its privacy filters. Token budget events are informational, with readable counters and no failure/retry advice. Actual memory-only token usage remains unverified.

Background consolidation can start after worker retirement or lost bindings without reusing historical session IDs. Conversations without a preset also work with string-only host headers. Maintenance review failures report their stage and retain filtered technical errors and original call sites; legacy strings without a stack are explicitly left without one. Token observations update one record while repeated within 24 hours, preserving room for faults. SQLite synchronization reconciles external JSON edits under file locks and uses the built-in SQLite Backup API for online WAL snapshots. Runtime identity also recognizes the running desktop-host package and bounded ASAR package metadata, without guessing a version from installed copies.

### Injection token budgets

`anchorTokens` and `turnTokens` bound anchor and recall content independently (defaults of 800 and 300 respectively). `injectionTotalTokens` caps all new memory plugin messages in the same host turn (default 2200), including guide, first-step, inbound and mid-turn additions; recall and `midTurnTokens` remain independent sub-limits within that total. The small headroom above the general guide keeps the guide and the minimum anchor from competing for the last few tokens. Title cards spend far fewer tokens per entry than full text, so the same budget exposes more memories. Actual memory-block tokens remain unverified: whole-request usage is observed separately and never treated as memory-only calibration; see [token budget and measurement boundaries](docs/token-budget.md).

### Time-sensitive memory (1.2.3)

- **Stale recall says so.** When recalled entries carry a time signal (a one-off date already in the past, wording like "latest / current / price / version", or an entry older than `freshnessDays`), one conditional line is appended after the recall block telling the model to verify with a search tool *if the conversation has one*. It never claims a tool exists, and it is dropped rather than pushing recall over budget.
- **Overdue commitments.** An open commitment with an explicit deadline can appear as soon as it is overdue, even after a reminder earlier that day. It can repeat every `overdueCommitmentRemindDays` (default 3 days), with a minimum interval of 7 days from day 15 and 14 days from day 31. Ordinary dated `open_loop` items keep their separate `openLoopRemindDays` setting (default 7). Undated threads are raised once. Closure requires explicit user evidence.
- **Optional wake-up call.** `salientWake` is experimental and off by default. When enabled, it schedules reminders for dates that the conversation can mention unprompted, respecting domain, project and character scope. The host must be running to start a turn with the date and title. This turn skips ordinary recall and anniversary blocks. Existing reminders keep the titles captured when scheduled. Turning the feature off stops new reminders; pause or delete pending ones in the host’s schedule view.

### RP recall enhancements

Non-model rerank (`rerankMode`: `off` / `bounded` default / `precision`), explicit-recall low-confidence abstention (`explicitConfidenceGate`, default on; `confidenceThreshold` default 0.40) and intent-adaptive vector policy (`adaptiveVectorPolicy`, default on) work without vectors and are fully available on the lexical backend. `bounded` factors stay within `[0.80, 1.30]`; `precision` is for explicit/technical calibration and is never the default for RP auto-injection. Auto-injection only records confidence and never clears files; explicit recall reports insufficient evidence and keeps the scene lexicon. The query embedding cache is in-memory only (hashed keys, no raw query text, no disk), disabled with `queryEmbedCacheSize=0`. The settings page offers a confirm-gated "Apply RP profile" button that only writes safe tuning keys. See [memory semantics §8.24](docs/memory-semantics.md).

### Domain Prompts

Resident guidance, writing policies and consolidation prompts follow the current session domain. Local tools and remote JSON consolidation share the domain body, with separate supported output contracts. Before a domain is chosen, RP-marked presets/folders select RP; channel messages (including `dsh-channel` QQ messages) select General despite their working directory; other folders select Coding, and no folder selects General. The prompt initially selects RP for ordinary sessions and the detected domain for channel sessions; only confirmation makes that an explicit choice. Coding, Mixed and custom pages remain available. “Later” postpones the question until you leave and return; transient checks retry with backoff rather than counting as an answer. The initial session list establishes a historical baseline: existing populated conversations are never prompted or silently rebound, whether memory is enabled, disabled or unconfigured. Blank conversations observed during this mount retain their unanswered prompt after their first message. Conversations added after the baseline, including ones another plugin immediately populates, can receive the setup prompt or apply the remembered scope. Existing explicit domain/scope choices are preserved; folder policy remains the ceiling, and a conversation opt-out is shown separately from a disabled folder.

| Domain | Memory focus |
|---|---|
| Coding | Requirements, acceptance criteria, interfaces, call chains, invariants, root causes, tradeoffs, verification and handoff points. Neutral engineering notes, not character psychology. Preserve necessary minimal code and exact semantics without copying whole files or truncating critical conditions. |
| RP | Evidenced moments, character reactions, names and habits, commitments, boundaries and repair. Let memory shape present choices without repetitive callbacks, invented facts or automatic intimacy. |
| Mixed | The prompt separates technical, character and OOC material per item; it does not automatically change the session domain. Tags aid retrieval, not access control or character knowledge. |
| General | Neutral facts, preferences, decisions with reasons, promises and constraints; no default roleplay. |

Updated defaults never overwrite custom text. The default-update notice remains until that prompt is saved or reset. Compare, merge or restore individual prompts in **Prompts**; there is no need to clear memories. Regression tests cover routing and output contracts, not a guarantee of naturalness or long-term memory quality, which still requires real-conversation evaluation.

## Installation

### Requirements

| | |
|---|---|
| DSH | Supports the 0.2.2 series and later, including the listed alpha and RC builds (`0.3.0-rc.3`, `0.4.0-rc.1` and `0.4.1-alpha.2` verified). See [the host ledger](docs/host-versions.md). |
| Node.js | Requires `>=22.13.0` (built-in `node:sqlite` + FTS5 and bundled `tar`), plus any newer requirement of your DSH host. |
| OS | Windows, macOS or Linux, wherever DSH's web host runs |
| Optional vectors | No Python required. Built-in `node:sqlite` + FTS5 is always available; optional vector search uses managed local ONNX embeddings or an OpenAI-compatible HTTP `/embeddings` endpoint. |

### Method 1 — npm (recommended)

```sh
dsh plugin --profile web add dsh-memu-memory
dsh web
```

Restart the host after installing or updating. The plugin appears as **Settings → MemU**, and the right sidebar gets the **MemU WebUI** button.

> Replace `web` with your profile name if you use another one. Older DSH CLIs accept the shorter form `dsh plugin add dsh-memu-memory` without the profile flag.

### Method 2 — npx (no global install)

```sh
npx @deepseek-ai/dsh plugin --profile web add dsh-memu-memory
npx @deepseek-ai/dsh web
```

### Method 3 — from a local checkout (development)

Most JavaScript in `lib/` runs directly. The repository has **one build step: the graph-engine bundle**; after changing `lib/webui/graph-view.js` or its engine modules, run `npm run build:graph`. Clone it, link the checkout into your DSH profile, and add the bundle.

```sh
git clone <this repository> dsh-memu-memory
cd dsh-memu-memory
npm ci --legacy-peer-deps
```

In the profile's `package.json`:

```json
{
  "dependencies": {
    "dsh-memu-memory": "link:/absolute/path/to/dsh-memu-memory"
  },
  "dsh": {
    "profile": {
      "bundles": ["dsh-memu-memory"]
    }
  }
}
```

Then restart DSH to load the symlinked checkout. Rebuild graph source changes before restarting: a restart alone does not regenerate `graph-view.bundle.js`.

### Optional — built-in storage check & vector retrieval

The default `agent` backend runs out of the box with zero external setup. You can verify the built-in `node:sqlite` + FTS5 storage layer and run an idempotent JSON-to-SQLite sync from **Settings → MemU → Engine & connection**, or from a terminal:

```sh
npx --package dsh-memu-memory dsh-memu-memory-setup
```

What it does:

- probes Node's built-in `node:sqlite` and FTS5 tokenizer support without Python, `pip`, or `uv`;
- ensures `~/.dsh/dsh-memu-memory/memu-unified.sqlite3` is initialized and synchronized with existing JSON indexes, lexicons, and `state.json`;
- detects legacy `engine/<version>/venv`, `engine/runtime/uv` and `engine/runtime/python` directories. After upgrade, the DSH main interface offers cleanup, but removes them only after two explicit confirmations. Closing the prompt or choosing to keep them deletes nothing and never touches the active ONNX vector runtime or model directory.

The default `memoryBackend="agent"` uses lexical recall and does not call an embedding service. To enable vector retrieval, choose `memoryBackend="api"`, then select `vectorSource="local"` for managed local ONNX embeddings (downloaded on demand with SHA-256 verification) or `vectorSource="api"` for any OpenAI-compatible HTTP `/embeddings` endpoint (including localhost services). Both vector sources store `Float32Array` embeddings directly in per-library SQLite databases (`libraries/*.sqlite3`) and fuse cosine similarity with FTS5 lexical scores.

`memoryMode` (`local` / `cloud`) is retained as a storage-compatibility setting (`config.env`), not the embedding switch or source selector. Private-consolidation model selection is configured independently of the vector route: `consolidationModelMode` chooses inherit, a host model, or a local OpenAI-compatible endpoint, and every write still goes through the same memory write path. Recall uses neither LLM reranking nor an LLM fallback. Exact memory ids still use the direct path.

Managed local ONNX model download, progress reporting and profile-switch/migration flows enforce checksum and validation gates; a candidate or `pending` artifact is not advertised as ready until its artifact and validation gates pass.

Every model card shows its download source, including fixed ModelScope sources. Download and verification states disable duplicate operations; failures expose a retry action, and an already selected model is marked as selected. Changing a source resets download confirmation. Model cards keep source and action rows aligned and allow long labels to wrap.

## First run

1. Install, then restart DSH.
2. Open **MemU WebUI** from the sidebar (or Settings → MemU).
3. New conversations ask once whether this chat should use memory: private only, global only, both, or none. **Remember my choice** skips the question later. The card you pick **sets both switches at once**, so the sidebar shows the card you chose; the advanced "existing / new library" pick only changes which library the private layer reads, never the two switches.
4. If you want a folder-wide ceiling, set it under **文件夹** — a folder can forbid private or global memory, and the chat switches will respect that ceiling.
5. Talk. The agent writes private memories itself. The **MemU 记忆** wall is where you review, edit, archive, link and export them.

Folder policy is a **ceiling, not an initial value**: turning a folder switch off immediately clamps every conversation in it, and turning it back on restores each conversation's own choice. A folder with both switches off does not prompt, does not create a library and does not inject anything.

## Model tools

The conversation surface contains 11 tools. Listing, batch writes, archive, unpin and feedback are actions on the existing tools; workers and explicit compatibility integrations retain the original aliases.

| Tool | Purpose |
|---|---|
| `memu_private_remember` | Write one fact or 1–8 `items` with optional shared `defaults`, including verified image references |
| `memu_private_recall` | Search snippets and up to 2 lexicon rows; read versioned exact-id pages; `action=list` browses metadata, `action=attachment` resolves linked originals directly to verified local `filePath` values |
| `memu_private_update` | Edit, or choose `action=archive`, `unpin` or `feedback`; archive accepts `ids` (1–64) for one explicitly authorised batch, with per-row failures reported |
| `memu_private_link` | Link memories/entities with evidence, or update a relationship snapshot; also adjudicates uncertain `memu_private_link_suggest` candidates; cannot delete edges |
| `memu_private_link_suggest` | Refresh deterministic edges (confirmed-entity mentions and field evidence) for ids written this consolidation and return only uncertain candidate pairs |
| `memu_private_entity_merge_suggest` | Read a bounded batch of similar-entity candidates with visible linked-memory summaries and relationship evidence; names are discovery signals only |
| `memu_private_entity_merge_decide` | Merge, reject or hold one exact candidate using its current review token and visible evidence; weak confidence becomes hold |
| `memu_lexicon_search` | Search active terms in the allowed private and global dictionaries; domain isolation includes same-domain dictionaries even without ordinary memories, while the legacy mode uses the cross-library switch |
| `memu_lexicon_propose` | Add or update a lexicon term in the bound library (never the global lexicon); ordinary entries become active immediately, sensitive triggers remain user-only |
| `memu_global_recall` | Search by domain for snippets or read versioned pages by exact ID. `action=list` browses metadata. `action=timeline` lists titles eligible for exact reads in chronological order |
| `memu_status` | Storage health, sync heartbeat, recall state and image-turn status |

The main agent has **no global write tool**. Global memories are produced only by the separate curator.

Useful image facts carry `attachments: [{sha256}]` through fork and worker consolidation. Resending an original uses its memory id, not a recursive search of host folders. Successful explicit recall, initial exact reads and original retrieval increment usage; continuation pages, lists, denied reads and missing originals do not. Lexicon query hits count only terms actually returned from their owning dictionary.

Archived memories and their edges are absent from the graph; isolated active nodes remain visible without an empty-edge notice. Confirmed permanent deletion removes the live body and unshared original images immediately, with no new seven-day body stash. Archived and other still-referenced images are retained. Existing safety backups and older undo copies retain their own lifecycle and are not retroactively erased.

## Privacy, permissions & data

**What is stored.** Everything lives under `~/.dsh/dsh-memu-memory/` (or `$DSH_MEMU_MEMORY_HOME`; the legacy `$DSH_MEMU_HOME` and `~/.dsh/dsh-memu` are still honoured when no new `state.json` exists):

```text
~/.dsh/dsh-memu-memory/
├─ state.json                 settings, folder policies, session bindings
├─ index/<libraryId>.json     private memory bodies (source of truth)
├─ index/global.json          global memories
├─ index/*.stats.json         per-day counters (90-day roll)
├─ index/*.media.json         attachment metadata and reference counts
├─ index/*.entities.json      entities and relationship snapshots
├─ memu-unified.sqlite3       built-in node:sqlite + FTS5 unified mirror
├─ attachments/<libId>/<sha256>.<ext>
├─ libraries/*.sqlite3        optional SQLite FTS5 + Float32 vector layer
├─ downloads/embeddings/      optional local ONNX runtime and embedding models
├─ prompts/                   user prompt overrides
├─ backups/                   explicit backups and pre-switch snapshots
└─ logs/                      setup and diagnostic logs
```

- **Text and images are not encrypted at rest.** The directory is inside your home directory. If that is not acceptable, do not store secrets in memories and protect the disk with OS-level encryption.
- **Images are opt-in privacy data.** Only host-approved attachments are captured. `secret` entries never serve their attachments over the HTTP route; `never_say` captions are not echoed. Consolidation sends image pixels through the configured fork/worker model route and may incur that model's normal charges. There is no separate vision endpoint.
- **Network.** No telemetry. Outbound traffic covers optional local ONNX model/runtime downloads, configured embedding or remote summary endpoints, and host model requests for conversation and consolidation, including images. Local storage and lexical retrieval make no network or model requests of their own.
- **Shell and filesystem.** Built-in `node:sqlite` runs in-process without modifying system Python, installing global packages, or changing `PATH`. All memory writes are confined to the data directory; config and JSON writes use temp-file + rename.
- **Backups use online SQLite snapshots.** Non-empty SQLite files are snapshotted via the built-in `node:sqlite` Backup API (with WAL-safe lock timeout) and verified with `PRAGMA quick_check`. Windows short-path aliases of the configured data root are supported; redirected backup directories remain excluded. Diagnostic reports preserve redacted file and line references across repeated reads.
- **Deletion.** Archiving moves a memory out of retrieval; permanent deletion is a separate, guarded action for already-archived entries. Deleting a conversation only unbinds it; it never deletes the library. Library deletion asks for confirmation and is backed up first.

## External messages in a long tool turn

Native first-step input and inbound delivery share admission receipts. Once its memory message reaches history, delayed human-message notifications cannot trigger the same recall again, including across turns or restarts. Unproven native backlog stays queued until the exact human input returns or the host admits it; failed proposals remain retryable. Deferred image references retain their own pending ownership.

Activity details distinguish pending human admission from recall failures. Lifecycle-review blocks include their actual reason and next review/retry time; an overdue commitment is a review candidate, not proof of completion or failure. See [troubleshooting](docs/troubleshooting.md#353-逾期约定长期挂着同块图片引用重复或预算省略后失踪).

A host turn may remain open while a third-party tool waits for messages.
New human input can trigger one bounded recall at the next model step without
ending that turn or making another model call. Native user messages work directly.
Unmarked tool logs, sleep completions, failed calls and empty polls do not trigger it.
The plugin does not depend on a particular waiting implementation.

Transport plugins can put this exact object in their own `ToolResult.meta.memoryInbound`:

```js
const batch = {
  type: 'dsh-memu-memory/inbound-batch',
  version: 1,
  producer: 'my-message-transport',
  batchId: 'delivery-42',
  messages: [{
    id: 'remote-message-18',
    role: 'user',
    context: { channelId: 'room-1', speakerId: 'person-7' },
    content: [{ type: 'text', text: 'Where is the deployment script we discussed?' }],
  }],
}
// A normal ToolResult: keep the original model-facing content and other metadata.
return { content: originalContent, meta: { ...originalMeta, memoryInbound: batch } }
```

The channel/character/world/branch must match the conversation's configured memory
scope; omit unavailable identities rather than guessing them. Images must use
`{ type: 'image', attachment: hostAdmittedRef }`, never filesystem paths, URLs or bytes.
If metadata is unavailable, return the complete protocol as JSON text and list
the exact tool name under **External message tool allowlist**. JSON embedded in logs
or code fences is not accepted, nor is JSON from an unapproved tool.

An in-process integration may instead import
`ingestInboundBatch` from `dsh-memu-memory/integration` and call
`ingestInboundBatch({ sessionId, batch, ctx, session })`. It registers work only:
the producer still delivers the actual incoming content to the model. It does not
wake the agent, append a fake user turn or write fact memories.

Deduplication uses producer + channel + speaker + message id; changing a delivery id
does not replay an already processed message. Memory cadence advances by human-message
batches even when the host turn number stays fixed. Pending input is capped at 32
messages / eight images / 96 KB, with at most 4000 characters per external text block;
overflow is explicitly refused, never silently discarded. Split oversized batches.
Recall failure preserves the queue with a 30-second retry delay; cancellation does not consume it.
Only the admitted batch is confirmed, so messages arriving during recall remain pending.
Running agents (including waiting tools) and pending batches are not sleep-consolidated;
the idle window starts from real message activity or the agent's return to idle.
`memu_status` reports `inbound` queue/clock/result and `inbound_error` when degraded.

## Compatibility & limits

- **External compaction:** [Coordination v1](docs/compaction-coordination.md) distinguishes an existing binding from enabled memory (`memoryActive`) and private consolidation eligibility (`consolidationEligible`). For bound, non-internal sessions, only an explicit `consolidationEligible === false` removes the normal cursor limit. Keep the lease and notification flow even when memory is off or global-only.
- **Host:** MemU uses public DSH extension points. Conversations expose 11 `memu_*` tools, with 17 definitions available in compatibility mode. Memories stay with the session when you switch execution hosts. React 18/19, the old memory URL and stored data migrations remain supported. Dated wake requires the full host scheduling service.
- **dsh-fish:** When the consumer supplies Fish read-only projection v1 during first-step preparation, MemU skips an exact event-backed quote already shown in that same turn. Related events with their own source IDs remain eligible; the projection is transient and never stored as memory evidence. The existing connection, tool-approval and transfer confirmations remain Fish-owned.
- **Verification:** Dual-stack host compatibility is verified across DSH `0.3.0-rc.3`, `0.4.0-rc.1` and `0.4.1-alpha.2` via capability probing (`lib/host-compat.js`), covering bundle loading and dump-config, the shared settings `MemU 记忆` section, the standalone WebUI (React 18 and React 19), authenticated RPC, PTC sub-call taint tracking, and headless mock-model turns (tool table, one guide delivery, memory anchor, consolidation seed checks, and evidence writes). `0.4.1-alpha.2` additionally passed a real-model write/read-back and cross-turn recall gray run. See [the host ledger](docs/host-versions.md).
- **Recall quality:** the default backend is lexical. Semantic recall depends on the optional embedding route and the model you choose; the plugin cannot improve a model it does not own. LongMemEval, long-running group-chat A/B and "human-likeness" scores have **not** been run — test counts are not a quality score. A clear lexical topic match can outweigh rank-flattened competitors; recognised transcript headers, repeated footers and response-style scaffolding is excluded from that dominance evidence, but arbitrary templates and languages are not semantically understood.
- **No cloud sync, no accounts, no cross-device sync.** This is a local plugin with no server-side identity.
- **Image boundaries:** the selected conversation/consolidation model must support image input. Missing receipt evidence, unavailable pixels, admission failure, or a single message exceeding eight distinct images leaves the range pending with diagnostics. The plugin never substitutes a fabricated caption for unseen pixels.
- **Poisoned v4 sessions:** historical `format v4 message requires a producer-owned source kind` rows can be diagnosed but not rewritten; the plugin never edits private session files.
- **Agent presets:** injection, guide delivery and the final tool list are separate integration checks. The plugin attaches injection listeners to the current agent context and supplies a conditional first-step `<memory-guide rules="…">` message. Tool availability depends on the preset declaration and host scope, so verify the actual request tool list in the target host. The plugin uses public extension points and does not edit preset files.
- **Reused session ids in IM channels, and domain switches:** `dsh-channel` and similar surfaces reuse a deterministic id (`qq-dm-<uid>`) across restarts, and the host can re-create a same-id session with an empty transcript. The plugin compares the host session identity (`session.createdAt`; when the host does not expose it, a turn number back at 1 plus the first message id) against the stamp kept on the binding, and on a new incarnation it clears the previous incarnation's `guideRulesKey` / `anchorPushed` so the rules and the anchor are delivered again (1.4.1+). Before this, such a conversation could run its whole life without a `<memory-guide>` message. **Switching the memory domain** re-delivers too: the rules message, the anchor, today's anniversaries, open loops and the time-of-day line are all domain-filtered, so a domain change resets them and they are delivered again for the new domain. Guide delivery is also decoupled from recall: a recall exception no longer swallows the rules message.
- **Lifecycle maintenance:** expired short-term drafts leave ordinary recall and can be archived after their retention period once any open commitment is resolved; the body is retained. Open commitments and ended validity windows can enter independent maintenance review. Automatic closure requires explicit user-source evidence and revision checks; a passed deadline alone does not establish whether a promise was kept.
- **Background-work robustness:** global curation marks a deleted conversation `sessionGone` and skips it instead of failing the whole batch; automatic curation advances its schedule only after a job succeeds; maintenance review shares the consolidation effort-refusal table and steps down a rejected effort; reviewer output tolerates code fences and surrounding prose, and malformed JSON gets one format-correction retry within the same time budget; remote embedding requests are split to at most 10 inputs per request. Diagnostic health ignores stale failures from deleted conversations, orphaned internal workers and older plugin versions or implementations; RPC health counts only failures from the current implementation in the last 24 hours while keeping older records visible. Anchor review retires a binding the host reports missing instead of retrying it hourly. `tar` 8.0.5 and built-in `node:sqlite` require Node ≥22.13.0.
- **Coding consolidation detail:** the fork seed keeps every coding turn that touched a tool (up to 120 turns, default 60), 2,200 chars of a tool result and 1,000 chars of call arguments; the worker path's turn-log keeps 600-char tool lines and 400-char arguments (default 160/120), and the turn-log-off fallback compaction keeps 1,400/700 (default 400/300). RP/general keep their original caps, and the 500-event window, 12k per-message text and 4,000-char per-record limits still bound everything.
- **Consolidation worker.** An idle or manual pass works from a *fixed snapshot*: it takes the public `sessionQuery.observeSession()` lease (falling back to `readSession()` when the host offers no lease), cuts at the last complete `turn/end`, and drops unpaired tool calls and half steps — a live transcript whose last turn is still open is **deferred**, never consolidated. A job is settled only by a structured completion receipt that is cross-checked against the library index (an id the library does not contain is not a success, and a rewrite of an existing id counts as an update, not a new memory). Checked / pending / in-flight ranges and a lease are persisted separately in `consolidation.json`, so a crash, a timeout or a failed turn leaves the range pending instead of looking consolidated. **Limits:** the worker still runs inside the parent preset's own system prompt — it receives an explicit "you are a background consolidation worker, not this character" brief, which reduces but does not remove persona carry-over, because the host has no public API to replace that prompt; and when the conversation's tool surface carries no `memu_private_remember` / `memu_private_update` (or exposes memory only through PTC), consolidation reports `unavailable` (`worker-tools-missing` / `worker-tools-ptc-only`) rather than forking a worker that could not write. The parent's library, scope, domain and memory context are re-checked before dispatch, on every worker tool call, and again before any result is credited.
- **Consolidation coverage is conservative lexical evidence.** A matching date or a couple of shared terms does not prove a candidate was written. The local check also requires text coverage, retained characters/words and values, and matching clause polarity; uncertain candidates stay in carry. It can retain a paraphrase that was already saved, and it does not claim semantic equivalence.
- **"Tomorrow" is resolved at write time.** A relative day (今天 / 明天 / 后天 / today / tomorrow) together with a month-day settles into one dated memory; a memory that only says "sometime next month" keeps no date rather than inventing one. A date that was already written as `MM-DD` is not rewritten — the fix applies to new writes.
- **Not in scope:** source backfill for old entries and automatic repair of already-written v4 corruption.

## Development & verification

```sh
npm ci --legacy-peer-deps
npm run build:graph                       # rebuild shipped offline assets after graph source changes
npm test                                  # full suite; real optional-vector-runtime cases skip unless configured
npm run check                             # syntax + i18n key alignment + package.json
node scripts/acceptance-local.mjs         # 59 automated acceptance checks
node scripts/migrate-visibility.mjs       # report (add --apply to rewrite) libraries that still store the removed session level
node --import ./tests/loader-register.mjs scripts/preview.mjs --port 7789
node scripts/make-readme-shots.mjs        # re-record the desktop screenshots against that preview
```

The preview serves the real WebUI against isolated example data at `http://127.0.0.1:7789/dsh-memu-memory/ui#/settings/memories`.

With the preview running, use `npm run test:graph-browser -- http://127.0.0.1:7789/dsh-memu-memory/ui#/settings/memories` in another terminal to check 200 nodes, dragging, refresh stability, themes and load retries. Run `npx playwright install chromium` once, or set `GRAPH_BROWSER_CHANNEL=msedge` on Windows to use installed Edge. Stress data is intercepted only in the test browser and never written to memory. No CDN is needed at runtime; the bundle carries no third-party runtime code, which `lib/webui/graph-LICENSE.txt` records.

Run the automated acceptance checks with `node scripts/acceptance-local.mjs`. Optional embedding-runtime tests require their documented environment settings; protocol checks do not establish model quality.

## Documentation

- Release notes: [`CHANGELOG.md`](CHANGELOG.md)

[`AGENTS.md`](AGENTS.md) is the index for anyone changing this repo — which file answers
which question. The detail lives in [`docs/`](docs/): failure modes, the change process,
the host facts, and the UI, memory and environment rules.

## License

[MIT + NO CLAUDE (MITNC-1.0)](LICENSE) © dsh-memu-memory contributors.

You may use, modify, distribute and sell this software, provided the copyright notice and permission notice are included and the terms are passed on. No rights of any kind are granted to Anthropic, PBC, its affiliates, or the models, crawlers and automated systems they operate (including Claude and Claude Code) for crawling, training, fine-tuning, evaluation, distillation or synthetic-data generation. The software is provided **as is**, without warranty of any kind.

---

If this plugin is useful to you, open an issue with the host version and a minimal reproduction — memory bugs are easiest to fix when the transcript and the storage state are both available.
