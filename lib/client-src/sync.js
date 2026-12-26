import { React } from './react.js'

// A write made in one pane was invisible in the other: the sidebar fetched
// its snapshot once and then kept painting stale rows while the memory
// browser added or archived entries. Both panes live in this one bundle, so a
// module-level tick is enough to make the sidebar refetch immediately. Writes
// we cannot hear about that way (a tool call mid-turn, a second window) arrive
// through the revision heartbeat in the sidebar instead.
const memoryWriteListeners = new Set()
// Identity of a painted snapshot. The counter alone is not enough: a write served
// by another module instance (a tool call mid-turn, a curator job, a second
// window) moves the on-disk stamp but not the counter, which is precisely why the
// panel used to sit stale until someone pressed Refresh by hand. Comparing the
// pair makes the heartbeat hear writes from anywhere.
function sidebarMarker(res) {
  const rev = typeof res?.revision === "number" ? String(res.revision) : ""
  const stamp = typeof res?.stamp === "string" ? res.stamp : ""
  return rev + "|" + stamp
}
// One heartbeat for every surface that paints memory or settings. Each pane
// polls the two-field marker above and refetches only when it moves; hidden
// panes send nothing, and returning to the window refetches once. Three open
// panes therefore cost about one cheap RPC per second — the beat must never
// grow a payload (AGENTS §7.4).
const BEAT_MS = 2500
function useMemoryBeat({ call, markerRef, onBeat, force = false, intervalMs = BEAT_MS }) {
  React.useEffect(() => {
    const id = setInterval(async () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return
      try {
        if (force) { await onBeat(); return }
        const res = await call("getSidebarState", { revisionOnly: true })
        // null means nothing has been painted yet; the mount fetch owns that case.
        if (markerRef.current === null) return
        const next = sidebarMarker(res)
        if (next === markerRef.current) return
        const previous = markerRef.current
        const result = await onBeat()
        if (result !== false && markerRef.current === previous) markerRef.current = next
      } catch {}
    }, intervalMs)
    // Never hold the host process open for a poll (matters in tests too).
    if (id && typeof id.unref === "function") id.unref()
    return () => clearInterval(id)
  }, [call, markerRef, onBeat, force, intervalMs])
  React.useEffect(() => {
    if (typeof document === "undefined" || typeof document.addEventListener !== "function") return undefined
    const onVisible = () => {
      if (document.visibilityState === "hidden") return
      void onBeat()
    }
    document.addEventListener("visibilitychange", onVisible)
    return () => document.removeEventListener("visibilitychange", onVisible)
  }, [onBeat])
}
// The standalone WebUI is another document (a tab or the in-app overlay), so it
// needs the same tick over a channel. A channel never receives its own posts,
// which is what keeps this from bouncing back: the inbound path runs the local
// listeners without re-announcing. Metadata only — the receiver always refetches
// from the server, the message never carries rows.
let syncChannel = null
function runWriteListeners() {
  for (const listener of memoryWriteListeners) {
    try {
      listener()
    } catch {}
  }
}
function broadcastMemoryWrite(kind, libraryId) {
  try {
    syncChannel?.postMessage({
      type: "memory-write",
      kind: kind || "memory",
      libraryId: libraryId || null,
      at: new Date().toISOString(),
    })
  } catch {}
}
function notifyMemoryWrite(kind, libraryId) {
  runWriteListeners()
  broadcastMemoryWrite(kind, libraryId)
}

try {
  if (typeof BroadcastChannel === "function") {
    const channel = new BroadcastChannel("dsh-memu-memory")
    channel.onmessage = (event) => {
      if (event && event.data && event.data.type === "memory-write") runWriteListeners()
    }
    syncChannel = channel
    channel.unref?.()
  }
} catch {}


export {
  memoryWriteListeners,
  sidebarMarker,
  BEAT_MS,
  useMemoryBeat,
  syncChannel,
  runWriteListeners,
  broadcastMemoryWrite,
  notifyMemoryWrite,
}
