// A salient date is one of two different things, and conflating them lost data:
//   'MM-DD'     an anniversary — the same day comes back every year (a birthday).
//   'YYYY-MM-DD' a dated memory — one specific day ("the driving test is on
//               YYYY-MM-DD"). Dropping the year turns a one-time date into an annual
//               anniversary.
// Anything unparseable is rejected rather than guessed, because a wrong date is
// worse than none — but silently dropping a date the caller did supply looked
// like success while throwing away the only part it cared about, so callers now
// get an error instead (see privateRemember / privateUpdate).
const SALIENT_SHORT = /^(\d{1,2})-(\d{1,2})$/
const SALIENT_FULL = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s].*)?$/

function pad2(n) {
  return String(n).padStart(2, '0')
}

// Day 0 of the following month is the last day of this one; UTC so a DST change
// cannot move the answer.
function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

export function normalizeSalientDate(value) {
  if (typeof value !== 'string' || !value.trim()) return null
  const text = value.trim()
  const short = SALIENT_SHORT.exec(text)
  if (short) {
    const month = Number(short[1])
    const day = Number(short[2])
    // A leap-year reference admits 02-29 without admitting impossible month-days.
    if (!(month >= 1 && month <= 12) || !(day >= 1 && day <= daysInMonth(2000, month))) return null
    return `${pad2(month)}-${pad2(day)}`
  }
  // Parse a calendar date as text, never through Date.parse: date-only parsing can
  // shift across local/UTC boundaries or silently roll impossible dates into another
  // month.
  const full = SALIENT_FULL.exec(text)
  if (!full) return null
  const year = Number(full[1])
  const month = Number(full[2])
  const day = Number(full[3])
  if (!(month >= 1 && month <= 12)) return null
  if (!(day >= 1 && day <= daysInMonth(year, month))) return null
  // The year is kept: a dated memory is checked against the calendar once.
  return `${String(year).padStart(4, '0')}-${pad2(month)}-${pad2(day)}`
}

export function isDatedSalientDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
}

// "明天要去考驾照" is one appointment, not something that recurs every year. An
// extractor that resolves 明天 to 10-29 and hands back MM-DD turns the appointment
// into a yearly anniversary that resurfaces every 29 October forever — the memory
// says "tomorrow" and the schedule says "every year". The write side settles it:
// when the text names a relative day and the MM-DD matches that day, store the
// fully dated form, which injects as a due date instead of an anniversary.
const RELATIVE_DAY_OFFSETS = [
  [/the\s+day\s+after\s+tomorrow/i, 2], [/后天/, 2], [/次日/, 1],
  [/tomorrow/i, 1], [/明天|明日/, 1], [/tonight/i, 0], [/today/i, 0], [/今天|今晚/, 0],
]

/**
 * 从标题/正文里取唯一的显式日期，作为"模型忘了填 salient_date"的兜底。
 * 只接受全篇唯一的 YYYY-MM-DD；出现多个候选就不猜（宁可为空，也不把日志里的日期
 * 误装成纪念日）。相对日期不在这里解析，交给 reconcileSalientDate。
 */
export function deriveSalientDateFromText(title, content) {
  const dates = new Set()
  for (const text of [title, content]) {
    for (const match of String(text || '').matchAll(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/g)) {
      const normalized = normalizeSalientDate(`${match[1]}-${match[2]}-${match[3]}`)
      if (normalized && isDatedSalientDate(normalized)) dates.add(normalized)
    }
  }
  return dates.size === 1 ? [...dates][0] : null
}

export function reconcileSalientDate(value, text, now = new Date()) {
  if (!SALIENT_SHORT.test(String(value || ''))) return value
  const body = String(text || '')
  if (!body) return value
  const short = String(value)
  // An explicit full date in the same memory wins: it is the anchor the text itself
  // committed to, and it settles the year without guessing.
  for (const match of body.matchAll(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/g)) {
    if (`${pad2(match[2])}-${pad2(match[3])}` === short) return `${match[1]}-${pad2(match[2])}-${pad2(match[3])}`
  }
  const offset = RELATIVE_DAY_OFFSETS.find(([pattern]) => pattern.test(body))?.[1]
  if (offset === undefined) return value
  // Only convert when the stated month-day is the day the relative word points at.
  // A mismatch means the date came from somewhere else and must not be rewritten.
  const target = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset)
  if (`${pad2(target.getMonth() + 1)}-${pad2(target.getDate())}` !== short) return value
  return `${target.getFullYear()}-${pad2(target.getMonth() + 1)}-${pad2(target.getDate())}`
}

// How many days ahead today is from a dated memory (0 = due today, negative =
// already past). An anniversary has no distance: it is true every year.
export function salientDaysAhead(salientDate, now = new Date()) {
  const value = normalizeSalientDate(salientDate)
  if (!isDatedSalientDate(value)) return null
  const parts = value.split('-').map(Number)
  const due = Date.UTC(parts[0], parts[1] - 1, parts[2])
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())
  if (!Number.isFinite(today)) return null
  return Math.round((due - today) / 86_400_000)
}

// One day of warning: a dated memory is useful the day before ("it is tomorrow")
// and useful on the day itself. A window rather than a single match because the
// conversation that needs the reminder may not be happening on the exact date.
export const SALIENT_DUE_LEAD_DAYS = 1

// The single place that decides whether a salient date surfaces on `now`. Both
// the injector and any future surface must ask this, so a one-off can never be
// read as an anniversary by one path and as an appointment by another.
export function salientDateFires(salientDate, now = new Date()) {
  const value = normalizeSalientDate(salientDate)
  if (!value) return false
  if (!isDatedSalientDate(value)) {
    // 02-29 has no substitute in common years; anniversaries have no lead day.
    return value === `${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`
  }
  const ahead = salientDaysAhead(value, now)
  return ahead !== null && ahead >= 0 && ahead <= SALIENT_DUE_LEAD_DAYS
}
