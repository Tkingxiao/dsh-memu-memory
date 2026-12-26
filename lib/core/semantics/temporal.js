// 相对日期 → 绝对日期。
//
// 相对日期不能靠模型心算。写入时按这一轮的逻辑时间（sceneTime）解析，
// 召回时也先把查询里的相对日期解析成绝对日期再拼检索词。这是个纯函数模块：
// 不做 IO、不读系统时钟（除非调用方不传 now），失败返回 null，绝不猜。

const DAY_MS = 86_400_000
const DEFAULT_TIME_ZONE = 'Asia/Shanghai'
const YEAR_MIN = 1900
const YEAR_MAX = 2999

const WEEKDAY_INDEX = new Map([
  ['一', 0], ['二', 1], ['三', 2], ['四', 3], ['五', 4], ['六', 5], ['日', 6], ['天', 6],
  ['1', 0], ['2', 1], ['3', 2], ['4', 3], ['5', 4], ['6', 5], ['7', 6],
])

const RELATIVE_DAY_TERMS = [
  ['大后天', 3], ['大前天', -3],
  ['后天', 2], ['前天', -2],
  ['明天', 1], ['昨天', -1], ['今天', 0],
  ['明日', 1], ['昨日', -1], ['今日', 0],
].sort((a, b) => b[0].length - a[0].length)

const EN_RELATIVE_DAYS = new Map([
  ['today', 0], ['tomorrow', 1], ['yesterday', -1],
  ['the day after tomorrow', 2], ['the day before yesterday', -2],
])

const formatterCache = new Map()

function pad2(value) {
  return String(value).padStart(2, '0')
}

function formatDate({ y, m, d }) {
  return `${String(y).padStart(4, '0')}-${pad2(m)}-${pad2(d)}`
}

function daysInMonth(y, m) {
  return new Date(Date.UTC(y, m, 0)).getUTCDate()
}

function validCalendar(y, m, d) {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false
  if (y < YEAR_MIN || y > YEAR_MAX || m < 1 || m > 12 || d < 1) return false
  return d <= daysInMonth(y, m)
}

function addDays({ y, m, d }, days) {
  const at = new Date(Date.UTC(y, m - 1, d) + Number(days) * DAY_MS)
  return { y: at.getUTCFullYear(), m: at.getUTCMonth() + 1, d: at.getUTCDate() }
}

function weekdayMondayIndex({ y, m, d }) {
  return (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7
}

function mondayOfWeek({ y, m, d }) {
  return addDays({ y, m, d }, -weekdayMondayIndex({ y, m, d }))
}

function addMonths({ y, m }, months) {
  const at = new Date(Date.UTC(y, m - 1 + Number(months), 1))
  return { y: at.getUTCFullYear(), m: at.getUTCMonth() + 1 }
}

function formatterFor(timeZone) {
  const key = String(timeZone || '')
  if (formatterCache.has(key)) return formatterCache.get(key)
  let formatter
  try {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: key || DEFAULT_TIME_ZONE,
      year: 'numeric', month: '2-digit', day: '2-digit',
    })
  } catch {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: DEFAULT_TIME_ZONE,
      year: 'numeric', month: '2-digit', day: '2-digit',
    })
  }
  formatterCache.set(key, formatter)
  return formatter
}

function instantOf(now) {
  if (now instanceof Date) return Number.isFinite(now.getTime()) ? now : new Date()
  if (typeof now === 'number') {
    const at = new Date(now)
    return Number.isFinite(at.getTime()) ? at : new Date()
  }
  if (typeof now === 'string' && now.trim()) {
    const at = new Date(now)
    if (Number.isFinite(at.getTime())) return at
  }
  return new Date()
}

function zonedCalendar(instant, timeZone) {
  const parts = formatterFor(timeZone).formatToParts(instant)
  const values = {}
  for (const part of parts) {
    if (part.type === 'year' || part.type === 'month' || part.type === 'day') values[part.type] = Number(part.value)
  }
  if (!validCalendar(values.year, values.month, values.day)) {
    return { y: instant.getUTCFullYear(), m: instant.getUTCMonth() + 1, d: instant.getUTCDate() }
  }
  return { y: values.year, m: values.month, d: values.day }
}

function candidate(index, sourceText, calendar, precision, dateSource, priority) {
  if (!validCalendar(calendar.y, calendar.m, calendar.d)) return null
  return {
    absoluteDate: precision === 'day' ? formatDate(calendar) : null,
    datePrefix: precision === 'year' ? String(calendar.y) : `${calendar.y}-${pad2(calendar.m)}`,
    precision,
    sourceText: String(sourceText || '').trim(),
    dateSource,
    index: Number(index) || 0,
    priority,
    calendar,
  }
}

function matchesOf(re, text, build) {
  const out = []
  re.lastIndex = 0
  let match
  while ((match = re.exec(text)) !== null) {
    const item = build(match)
    if (item) out.push(item)
    if (match[0].length === 0) re.lastIndex += 1
  }
  return out
}

function explicitCandidates(text, today) {
  // 只认完整年月日；不带年份的 MM-DD 是周年日，不是某一天。中文年月日允许口语助词「的」。
  const re = /(?<![\d])(\d{4})\s*(?:[-/]\s*(\d{1,2})\s*[-/]\s*(\d{1,2})|年\s*(?:的\s*)?(\d{1,2})\s*月\s*(?:的\s*)?(\d{1,2})\s*[日号]?)(?![\d])/g
  return matchesOf(re, text, (match) => candidate(
    match.index,
    match[0],
    { y: Number(match[1]), m: Number(match[2] || match[4]), d: Number(match[3] || match[5]) },
    'day',
    'explicit',
    0,
  ))
}

function relativeDayCandidates(text, today) {
  const out = []
  for (const [term, offset] of RELATIVE_DAY_TERMS) {
    let from = 0
    while (from < text.length) {
      const at = text.indexOf(term, from)
      if (at < 0) break
      const prevChar = at > 0 ? text[at - 1] : ''
      // 「目前天」「以前天」「雨后天」「以后天」是非时间搭配，不当「前天/后天」。
      if ((term === '前天' && (prevChar === '目' || prevChar === '以'))
        || (term === '后天' && (prevChar === '雨' || prevChar === '以'))) { from = at + term.length; continue }
      const longerBefore = at > 0 && RELATIVE_DAY_TERMS.some(([other]) => other.length > term.length
        && text.slice(Math.max(0, at - (other.length - term.length)), at + term.length) === other)
      const longerAt = RELATIVE_DAY_TERMS.some(([other]) => other.length > term.length
        && text.slice(at, at + other.length) === other)
      if (!longerBefore && !longerAt) {
        const item = candidate(at, term, addDays(today, offset), 'day', 'relative', 10)
        if (item) out.push(item)
      }
      from = at + term.length
    }
  }
  const en = /(?<![a-z])(the day after tomorrow|the day before yesterday|today|tomorrow|yesterday)(?![a-z])/gi
  for (const match of matchesOf(en, text, (item) => item)) {
    const offset = EN_RELATIVE_DAYS.get(match[0].toLowerCase())
    if (offset === undefined) continue
    const item = candidate(match.index, match[0], addDays(today, offset), 'day', 'relative', 10)
    if (item) out.push(item)
  }
  return out
}

function weekCandidates(text, today) {
  const re = /(上上|上|下个|下|这个|这|本)\s*(?:周|星期|礼拜)\s*([一二三四五六日天1-7])/g
  return matchesOf(re, text, (match) => {
    const prefix = match[1]
    const weekday = WEEKDAY_INDEX.get(match[2])
    if (weekday === undefined) return null
    let weeks = 0
    if (prefix === '下' || prefix === '下个') weeks = 1
    else if (prefix === '上') weeks = -1
    else if (prefix === '上上') weeks = -2
    const monday = mondayOfWeek(today)
    return candidate(match.index, match[0], addDays(monday, weeks * 7 + weekday), 'day', 'relative', 20)
  })
}

function monthDayCandidates(text, today) {
  const re = /(下个?月|下月份?|上个?月|上月份?|本月|这个月份?)\s*(?:的\s*)?(\d{1,2})\s*[号日]/g
  return matchesOf(re, text, (match) => {
    const day = Number(match[2])
    const month = addMonths(today, match[1].startsWith('下') ? 1 : match[1].startsWith('上') ? -1 : 0)
    if (day < 1 || day > daysInMonth(month.y, month.m)) return null
    return candidate(match.index, match[0], { y: month.y, m: month.m, d: day }, 'day', 'relative', 30)
  })
}

function monthBoundaryCandidates(text, today) {
  const out = []
  // 显式「去年5月初/明年3月底/5月初」整段覆盖年月，优先于裸「月」后缀与 periodCandidates。
  for (const match of text.matchAll(/(今年|明年|后年|去年|前年)?\s*(\d{1,2})\s*月\s*(初|底|末)/g)) {
    const year = match[1] ? today.y + YEAR_OFFSETS[match[1]] : today.y
    const m = Number(match[2])
    if (m < 1 || m > 12) continue
    const d = match[3] === '初' ? 1 : daysInMonth(year, m)
    const item = candidate(match.index, match[0], { y: year, m, d }, 'month', 'relative', 28)
    if (item) out.push(item)
  }
  const re = /(下个?月|下月份?|上个?月|上月份?|本月|这个月份?)\s*(?:的\s*)?(初|底|末)/g
  for (const item of matchesOf(re, text, (match) => {
    const prefix = match[1]
    const month = addMonths(today, prefix.startsWith('下') ? 1 : prefix.startsWith('上') ? -1 : 0)
    const d = match[2] === '初' ? 1 : daysInMonth(month.y, month.m)
    return candidate(match.index, match[0], { y: month.y, m: month.m, d }, 'month', 'relative', 40)
  })) out.push(item)
  // 独立成词（空白/句首/标点之后的裸「月初/月底」）仍指当月；「每个月底」「5月初」因前缀是字/数字而不命中。
  for (const item of matchesOf(/(?<![\u3400-\u9fff\w])(月初|月底|月末)/g, text, (match) => {
    const d = match[1] === '月初' ? 1 : daysInMonth(today.y, today.m)
    return candidate(match.index, match[0], { y: today.y, m: today.m, d }, 'month', 'relative', 45)
  })) out.push(item)
  return out
}

const YEAR_OFFSETS = { 今年: 0, 明年: 1, 后年: 2, 去年: -1, 前年: -2 }

function yearBoundaryCandidates(text, today) {
  const named = matchesOf(/(今年|明年|后年|去年|前年)\s*(?:的\s*)?(初|底|末)/g, text, match => candidate(
    match.index, match[0], { y: today.y + YEAR_OFFSETS[match[1]], m: 1, d: 1 }, 'year', 'relative', 50,
  ))
  const bare = matchesOf(/(?<![\u3400-\u9fff\w])(年初|年底|年末)/g, text, match => candidate(
    match.index, match[0], { y: today.y, m: 1, d: 1 }, 'year', 'relative', 55,
  ))
  return [...named, ...bare]
}

function periodCandidates(text, today) {
  const out = []
  for (const match of text.matchAll(/(今年|明年|后年|去年|前年)(?:\s*的?\s*(\d{1,2})月(?:\s*的?\s*(\d{1,2})\s*[日号])?)?/g)) {
    const y = today.y + YEAR_OFFSETS[match[1]]
    const m = Number(match[2] || 1), d = Number(match[3] || 1)
    const precision = match[3] ? 'day' : match[2] ? 'month' : 'year'
    const item = candidate(match.index, match[0], { y, m, d }, precision, 'relative', match[3] ? 25 : 60)
    if (item) out.push(item)
  }
  for (const match of text.matchAll(/(上个?月|上月份?|下个?月|下月份?|本月|这个月份?)(?!\s*(?:的\s*)?\d)/g)) {
    const month = addMonths(today, match[1].startsWith('下') ? 1 : match[1].startsWith('上') ? -1 : 0)
    const item = candidate(match.index, match[0], { ...month, d: 1 }, 'month', 'relative', 60)
    if (item) out.push(item)
  }
  for (const match of text.matchAll(/(\d{4})年(?:\s*的?\s*(\d{1,2})月)?/g)) {
    if (/^\s*(?:的\s*)?\d/.test(text.slice(match.index + match[0].length))) continue
    const item = candidate(match.index, match[0], { y: Number(match[1]), m: Number(match[2] || 1), d: 1 }, match[2] ? 'month' : 'year', 'explicit', 5)
    if (item) out.push(item)
  }
  return out
}

function offsetDayCandidates(text, today) {
  const out = []
  const after = /(?<!\d)(\d{1,4})\s*天\s*(?:之|以)?后/g
  for (const match of text.matchAll(after)) {
    const days = Number(match[1])
    if (!Number.isFinite(days)) continue
    const item = candidate(match.index, match[0], addDays(today, days), 'day', 'relative', 12)
    if (item) out.push(item)
  }
  const before = /(?<!\d)(\d{1,4})\s*天\s*(?:之|以)?前/g
  for (const match of text.matchAll(before)) {
    const days = Number(match[1])
    if (!Number.isFinite(days)) continue
    const item = candidate(match.index, match[0], addDays(today, -days), 'day', 'relative', 12)
    if (item) out.push(item)
  }
  return out
}

function allCandidates(text, { now, timeZone } = {}) {
  const normalized = String(text ?? '').normalize('NFKC')
  if (!normalized.trim()) return []
  const today = zonedCalendar(instantOf(now), timeZone)
  const found = [
    ...explicitCandidates(normalized, today),
    ...relativeDayCandidates(normalized, today),
    ...weekCandidates(normalized, today),
    ...monthDayCandidates(normalized, today),
    ...monthBoundaryCandidates(normalized, today),
    ...yearBoundaryCandidates(normalized, today),
    ...periodCandidates(normalized, today),
    ...offsetDayCandidates(normalized, today),
  ]
  // 同一位置同一句只留最具体的一条（显式日期 > 相对日 > 周 > 月日 > 月底 > 年）。
  const best = new Map()
  for (const item of found) {
    const key = `${item.index}:${item.sourceText}`
    const current = best.get(key)
    if (!current || item.priority < current.priority) best.set(key, item)
  }
  const selected = []
  for (const item of [...best.values()].sort((a, b) => a.priority - b.priority || b.sourceText.length - a.sourceText.length)) {
    if (!selected.some(other => item.index < other.index + other.sourceText.length && other.index < item.index + item.sourceText.length)) selected.push(item)
  }
  return selected.sort((a, b) => a.index - b.index || a.priority - b.priority)
}

/**
 * 解析文本里最可信的一个日期表达。
 * @returns {{absoluteDate: string|null, datePrefix?: string, precision: 'day'|'month'|'year', sourceText: string,
 *   dateSource: 'explicit'|'relative', index: number}|null}
 */
export function parseTemporalExpression(text, { now = new Date(), timeZone = DEFAULT_TIME_ZONE } = {}) {
  const found = allCandidates(text, { now, timeZone })
  if (found.length === 0) return null
  const ordered = found.slice().sort((a, b) => a.priority - b.priority || a.index - b.index)
  const chosen = ordered[0]
  return {
    absoluteDate: chosen.absoluteDate,
    ...(chosen.precision === 'day' ? {} : { datePrefix: chosen.datePrefix }),
    precision: chosen.precision,
    sourceText: chosen.sourceText,
    dateSource: chosen.dateSource,
    index: chosen.index,
  }
}

/** 文本里所有可解析的日期表达，按出现顺序。 */
export function extractTemporalExpressions(text, options = {}) {
  return allCandidates(text, options).map((item) => ({
    absoluteDate: item.absoluteDate,
    ...(item.precision === 'day' ? {} : { datePrefix: item.datePrefix }),
    precision: item.precision,
    sourceText: item.sourceText,
    dateSource: item.dateSource,
    index: item.index,
  }))
}

/** 查询侧：文本里所有绝对日期，去重后按出现顺序。 */
export function resolveQueryDates(text, options = {}) {
  const dates = []
  for (const item of extractTemporalExpressions(text, options)) {
    const key = item.absoluteDate || item.datePrefix
    if (key && !dates.includes(key)) dates.push(key)
  }
  return dates
}

/** 有相对时间词、但可能解析不出来（例如只说“下周”）。 */
export function hasTemporalHint(text) {
  const value = String(text ?? '').normalize('NFKC')
  return /大后天|大前天|后天|前天|明天|昨天|今天|今日|明日|昨日|(?:上上|上|下个|下|这个|这|本)\s*(?:周|星期|礼拜)|上个?月|下个?月|本月|这个月|月初|月底|月末|今年|明年|后年|去年|前年|年初|年底|年末|\d{4}\s*[-/年]\s*\d|\d{4}年|\d\s*天\s*(?:之|以)?[前后]|(?<![a-z])(today|tomorrow|yesterday)(?![a-z])/i.test(value)
}

/** 严格 YYYY-MM-DD；非法日期返回 null（不猜）。 */
export function parseAbsoluteDate(value) {
  const text = String(value ?? '').trim()
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
  if (!match) return null
  const y = Number(match[1])
  const m = Number(match[2])
  const d = Number(match[3])
  if (!validCalendar(y, m, d)) return null
  return formatDate({ y, m, d })
}

/** 某个瞬间在指定时区里的本地日期（YYYY-MM-DD）。 */
export function localDateKeyInZone(value = new Date(), timeZone = DEFAULT_TIME_ZONE) {
  return formatDate(zonedCalendar(instantOf(value), timeZone))
}

/**
 * 某个日历日（YYYY-MM-DD）在指定时区的本地 00:00:00.000 对应毫秒时间戳。
 * 通过 Intl 反复校正 UTC 猜测，兼容任意 IANA 时区与夏令时。非法日期/时区返回 null。
 */
export function localDayStartMs(dayKey, timeZone = DEFAULT_TIME_ZONE) {
  const day = parseAbsoluteDate(dayKey)
  if (!day) return null
  const [y, m, d] = day.split('-').map(Number)
  const desired = Date.UTC(y, m - 1, d, 0, 0, 0, 0)
  try {
    // 日历日随时钟单调递增，二分查找第一个属于该日的毫秒瞬间；午夜因 DST 跳不存在时自动落在当天最早有效时刻（如 01:00）。
    let lo = desired - 36 * 3_600_000
    let hi = desired + 36 * 3_600_000
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2)
      if (localDateKeyInZone(new Date(mid), timeZone || DEFAULT_TIME_ZONE) >= day) hi = mid
      else lo = mid
    }
    return localDateKeyInZone(new Date(hi), timeZone || DEFAULT_TIME_ZONE) === day ? hi : null
  } catch {
    return null
  }
}

/**
 * 宿主本地的日历日（YYYY-MM-DD）。
 *
 * 为状态、统计与提醒等调用方提供统一的宿主本地日历日格式。
 *
 * 与 localDateKeyInZone 的分工是**有意的**，不是重复实现：那个按指定时区算，用于
 * 解析记忆文本里的相对日期（默认 Asia/Shanghai，见 DEFAULT_TIME_ZONE）；这个按宿主
 * 时区算，用于「今天 / 连续多少天 / 统计桶」这类必须跟着用户本地时钟走的口径。两者
 * 在 UTC+8 上一致，在其它时区可能相差一天；调用方应按所需日期语义选择。
 */
export function localCalendarDay(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value)
  const at = Number.isFinite(date.getTime()) ? date : new Date()
  return `${at.getFullYear()}-${pad2(at.getMonth() + 1)}-${pad2(at.getDate())}`
}

export { DEFAULT_TIME_ZONE, DAY_MS }
