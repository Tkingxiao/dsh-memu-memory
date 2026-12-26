import { createHash } from 'node:crypto'

// Read a timestamped transcript as text. A bracketed label alone, an ID in
// prose or an arbitrary second line is not sufficient to discard anything.
export function transcriptBody(text) {
  if (!text.startsWith('[') || text.includes('```')) return text
  const lines = text.split(/\r?\n/)
  const header = /^\[[^\]\r\n]{1,64}[:：]([^\]\s]{1,64})\]\s*\d{1,2}:\d{2}(?::\d{2})?\s+.{1,512}?\([^()\s]{1,64}\)(?:\s*\[[^\]]*\]|\s*#-?\d+)*\s*[:：]\s*/u
  const first = header.exec(lines[0])
  if (!first) return text
  const routeId = first[1]
  const tail = lines.at(-1)
  if (lines.length > 1 && routeId.length >= 4 && /^[【\[]/.test(tail) && tail.includes(routeId) && !header.test(tail)) lines.pop()
  return lines.map(line => line.replace(header, '')).join('\n').trim()
}

// Only the retrieval/scoring view is reduced. A changing first line followed by
// the same long suffix across three distinct messages is weak retrieval evidence.
// Keep the original messages, quoted material and the consolidation snapshot intact.
const hash = text => createHash('sha256').update(text).digest('hex').slice(0, 24)
export function querySample(text) {
  if (text.length < 128 || text.length > 32000 || !text.includes('\n') || text.includes('```')) return null
  const lines = text.trim().split(/\r?\n/)
  return { id: hash(text), tail: lines.slice(1).slice(-24).map(line => hash(line.trim())) }
}

export function queryEvidence(text, samples = [], sample = querySample(text)) {
  if (!sample || !Array.isArray(samples)) return transcriptBody(text)
  let previous = samples.filter(row => row?.id !== sample.id && Array.isArray(row?.tail))
  const lines = text.trim().split(/\r?\n/)
  let matched = 0
  for (let n = 1; n <= sample.tail.length; n++) {
    previous = previous.filter(row => row.tail.at(-n) === sample.tail.at(-n))
    if (new Set(previous.map(row => row.id)).size < 2) break
    matched = n
  }
  if (!matched || lines.slice(-matched).join('\n').length < 120) return transcriptBody(text)
  return transcriptBody(lines.slice(0, -matched).join('\n').trim() || text)
}

const ACK_TOKENS = [
  'hello', 'thanksyou', 'thankyou', 'thanks', 'thank', 'okay', 'thx', '你好', '谢谢', '多谢', '感谢',
  '好的', '好吧', '好嘞', '收到', '明白', '明白了', '了解', '了解了', '可以', '没问题', '继续', '谢了',
  '谢', '好', '嗯', '哦', '啊', '行', 'hi', 'ok',
].sort((a, b) => b.length - a.length)

export function isAcknowledgement(text) {
  const value = String(text || '')
  if (value.length > 100) return false
  const compact = value.replace(/[\s!！。.,，、~～👍]/g, '').toLowerCase()
  if (!compact) return true
  // 线性 DP 替代可重叠分支的嵌套量词正则，杜绝连续「谢」引发的指数回溯。
  const reach = new Uint8Array(compact.length + 1)
  reach[0] = 1
  for (let i = 0; i < compact.length; i += 1) {
    if (!reach[i]) continue
    for (const token of ACK_TOKENS) {
      if (i + token.length <= compact.length && compact.startsWith(token, i)) reach[i + token.length] = 1
    }
  }
  return reach[compact.length] === 1
}

export function recallableText(query, settings, imageCount = 0) {
  if (imageCount) return true
  const text = String(query || '').trim()
  if (!text) return false
  if (settings.autoInject === 'per-turn') return text.length >= Math.min(2, Number(settings.minUserChars ?? 6))
  if (isAcknowledgement(text) || !/[\p{L}\p{N}]/u.test(text)) return false
  return text.length >= Number(settings.minUserChars ?? 6)
    || /记得|还记|上次|之前|上回|昨天|约定|答应|承诺|谁呀|是谁|[?？]$|\b(?:remember|recall)\b/i.test(text)
}
