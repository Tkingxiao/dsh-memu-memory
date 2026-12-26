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
  const text = String(message || '')
  // 只认紧贴引号的 session "<id>" not found，且引号内不能是文件名（含 .jsonl/.json 扩展名），
  // 防 "manifest \"s1.jsonl\" not found" 把安静会话误判成已删除而永久停整理。
  if (/session\s+"([^"]+)"\s+not found/i.test(text)) {
    const id = text.match(/session\s+"([^"]+)"\s+not found/i)[1]
    if (!/\.[A-Za-z0-9]{1,8}$/.test(id)) return true
  }
  if (/no such session|this session does not exist/i.test(text)) return true
  const m2 = /session\s+("([^"]+)"|(\S+))\s+does not exist/i.exec(text)
  if (m2) {
    const id = m2[2] || m2[3]
    if (!/\.[A-Za-z0-9]{1,8}$/.test(id)) return true
  }
  return false
}
