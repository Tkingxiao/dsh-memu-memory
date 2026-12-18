// The host's answer when a conversation has been deleted: `session "<id>" not
// found`. It is not transient — retrying it is how a dead session used to be woken
// up once an hour forever.
//
// `ENOENT` is deliberately not part of this list. A missing file is what a failed
// *read* looks like, and captureSessionSnapshot marks every read failure retryable on
// purpose (`consolidation-snapshot.js` failed(): "读失败，可重试" → retryable: true).
// Matching the bare word here turned one unreadable transcript into `sessionGone`,
// and the sweep then skips that conversation (`if (binding.sessionGone) continue`)
// until `lib/inbound.js` clears the mark on some later human message — so a
// quiet-but-alive conversation silently stopped being consolidated.
export function isGoneSessionError(message) {
  return /session[^"]*".*" not found|no such session|session .*does not exist/i.test(String(message || ''))
}
