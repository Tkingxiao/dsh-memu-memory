import { React } from './react.js'
import { h } from './constants.js'
import { S, V } from './theme.js'

// Tiny stroke glyphs for the settings rail. Inline SVG keeps the plugin
// dependency-free and inherits currentColor, so the theme drives it.
function glyph(paths) {
  return function Glyph({ size = 16 }) {
    return h('svg', {
      width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
      stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
      'aria-hidden': true,
    }, paths.map((d, i) => h('path', { key: i, d })))
  }
}
const GlyphGauge = glyph(['M4 18a8 8 0 1 1 16 0', 'M12 15l4-5'])
const GlyphSliders = glyph(['M4 8h16', 'M4 16h16', 'M9 5v6', 'M15 13v6'])
const GlyphFolder = glyph(['M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z'])
const GlyphStack = glyph(['M12 3l9 5-9 5-9-5 9-5z', 'M3 13l9 5 9-5', 'M3 17l9 5 9-5'])
const GlyphSearch = glyph(['M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z', 'M21 21l-4.3-4.3'])
const GlyphGlobe = glyph(['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', 'M3 12h18', 'M12 3a14 14 0 0 1 0 18', 'M12 3a14 14 0 0 0 0 18'])
const GlyphText = glyph(['M5 6h14', 'M5 11h14', 'M5 16h9'])
const GlyphLayers = glyph(['M12 3l9 5-9 5-9-5 9-5z', 'M3 13l9 5 9-5'])
const GlyphChart = glyph(['M4 19V5', 'M4 19h16', 'M8 15v-4', 'M12 15V8', 'M16 15v-6'])
const GlyphQuestion = glyph(['M9.1 9a3 3 0 0 1 5.8 1c0 2-3 2.4-3 4', 'M12 17.5h.01'])
const GlyphImage = glyph(['M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z', 'M8 7h.01', 'M21 15l-5-5L5 21'])
const GlyphChevron = glyph(['M6 9l6 6 6-6'])

// Thirty daily bars, written by hand: the bundle purity gate refuses absolute
// imports, and a chart this small does not need a library. Zero days still draw
// a faint 1px mark — a gap in the row reads as missing data, not as a quiet day.
function ActivityBars({ days, label, emptyLabel }) {
  // The viewBox is wider than tall so the chart fills a desktop card without
  // becoming a 300px-tall band: SVG scales with its width, and a 320-wide box
  // stretched to a 1100px card is exactly how the first version looked empty.
  const width = 720
  const height = 112
  const pad = 10
  const base = height - 18
  const slot = (width - pad * 2) / Math.max(1, days.length)
  const max = Math.max(0, ...days.map((day) => Number(day.injected) || 0))
  return h('svg', {
    className: 'dshm-chart',
    viewBox: `0 0 ${width} ${height}`,
    role: 'img',
    'aria-label': label,
  },
  h('line', { x1: pad, y1: base, x2: width - pad, y2: base, stroke: 'currentColor', strokeWidth: 1, opacity: 0.16 }),
  max === 0 && emptyLabel
    ? h('text', { x: width / 2, y: base - 16, textAnchor: 'middle', fontSize: 11, fill: 'currentColor', opacity: 0.7 }, emptyLabel)
    : null,
  days.map((day, i) => {
    const count = Number(day.injected) || 0
    const bar = max === 0 ? 0 : Math.round((count / max) * (base - pad))
    return h('rect', {
      key: day.date,
      x: pad + i * slot + slot * 0.16,
      y: base - Math.max(count > 0 ? 3 : 1, bar),
      width: Math.max(2, slot * 0.68),
      height: Math.max(count > 0 ? 3 : 1, bar),
      rx: 1.6,
      fill: 'var(--dsw-alias-brand-primary, #2563eb)',
      opacity: count > 0 ? 0.9 : 0.16,
    }, h('title', null, `${day.date} · ${count}`))
  }))
}

// One point per memory: x = days since written, y = times injected. The cloud
// hugging the bottom-right is the archive shortlist — plenty of time, no use.
function HitScatter({ points, label }) {
  const width = 720
  const height = 200
  const pad = 16
  const maxAge = Math.max(1, ...points.map((p) => Number(p.ageDays) || 0))
  const maxInject = Math.max(1, ...points.map((p) => Number(p.injectCount) || 0))
  const x = (age) => pad + ((Number(age) || 0) / maxAge) * (width - pad * 2)
  const y = (count) => height - pad - ((Number(count) || 0) / maxInject) * (height - pad * 2)
  return h('svg', {
    className: 'dshm-chart',
    viewBox: `0 0 ${width} ${height}`,
    role: 'img',
    'aria-label': label,
  },
  h('line', { x1: pad, y1: height - pad, x2: width - pad, y2: height - pad, stroke: 'currentColor', strokeWidth: 1, opacity: 0.16 }),
  h('line', { x1: pad, y1: pad, x2: pad, y2: height - pad, stroke: 'currentColor', strokeWidth: 1, opacity: 0.16 }),
  // Bare numbers, no translated words: the axes are "days since written" and
  // "times injected", and both extremes are enough to read the cloud.
  h('text', { x: width - pad, y: height - 4, textAnchor: 'end', fontSize: 10, fill: 'currentColor', opacity: 0.55 }, `${maxAge}d`),
  h('text', { x: pad + 5, y: pad + 4, fontSize: 10, fill: 'currentColor', opacity: 0.55 }, String(maxInject)),
  h('text', { x: pad + 5, y: height - pad - 5, fontSize: 10, fill: 'currentColor', opacity: 0.55 }, '0'),
  points.map((point) => h('circle', {
    key: point.id,
    cx: Math.round(x(point.ageDays) * 10) / 10,
    cy: Math.round(y(point.injectCount) * 10) / 10,
    r: 3.4,
    fill: 'var(--dsw-alias-brand-primary, #2563eb)',
    opacity: Number(point.injectCount) > 0 ? 0.85 : 0.4,
  }, h('title', null, `${point.title || point.id} · ${point.ageDays ?? '?'}d · ${point.injectCount}`))))
}

function Section({ title, children, right, desc, icon: Icon, delay = 0 }) {
  return h('section', {
    className: 'dshm-card dshm-rise',
    style: { ...S.section, '--d': delay },
  },
  h('div', { className: 'dshm-card-head' },
    Icon ? h('div', { className: 'dshm-card-ico' }, h(Icon, { size: 16 })) : null,
    h('div', { style: { minWidth: 0, flex: 1 } },
      h('h2', { className: 'dshm-card-title', style: S.h2 }, title),
      desc ? h('div', { className: 'dshm-card-sub', style: S.secDesc }, desc) : null),
    right ? h('div', { className: 'dshm-card-actions' }, right) : null),
  h('div', { style: { marginTop: 12 } }, children))
}

function Empty({ children }) {
  return h('div', { style: S.empty }, children)
}

// 0..1 strength meter used by the memory browser's decay column.
function Bar({ value, title }) {
  const pct = Math.round(Math.max(0, Math.min(1, Number(value) || 0)) * 100)
  return h('div', { style: S.bar, title: title || `${pct}%` },
    h('div', { style: { ...S.barFill, width: `${pct}%` } }))
}

function Button({ children, onClick, disabled, primary, style, title, className = '', type = 'button', 'aria-pressed': ariaPressed }) {
  return h('button', {
    type,
    className: ['dshm-btn', className].filter(Boolean).join(' '),
    // Without this the prop never reaches the node, and every hover hint on
    // the surface silently stops working.
    title,
    'aria-pressed': ariaPressed,
    style: { ...S.btn, ...(primary ? S.primary : {}), ...(style || {}), opacity: disabled ? 0.5 : 1 },
    onClick,
    disabled,
  }, children)
}

function fieldHasButton(children) {
  for (const child of Array.isArray(children) ? children : [children]) {
    if (!child || typeof child !== 'object') continue
    if (child.type === Button || child.type === Toggle || child.type === 'button') return true
    if (child.props && fieldHasButton(child.props.children)) return true
  }
  return false
}

function Field({ label, children, hint, controlOnly = false }) {
  // 类名只服务于窄屏样式：宽屏行内布局仍由 S.row 的内联样式决定，
  // 窄屏时 CSS 才能把「标签 + 控件」翻成上下两行（内联样式无法被覆盖）。
  // 含按钮/开关的行不用 <label> 包裹：否则点击整行标签都会触发控件，
  // 把按钮的点击热区放大到整行。
  const tag = controlOnly || fieldHasButton(children) ? 'div' : 'label'
  return h(tag, { className: 'dshm-field', style: S.row },
    h('span', { className: 'dshm-field-label', style: S.label }, label),
    children,
    hint ? h('span', { style: S.muted }, hint) : null)
}

// A session-level switch sitting in a tight row. Field is wrong here: its
// label reserves a 132px column, so side-by-side Fields push each control
// away from its own text and it reads as the neighbour's switch. Keep the
// switch and the words in one pill so the pairing cannot be misread.
function CheckRow({ label, checked, disabled, title, onChange }) {
  return h('span', {
    title: title || '',
    style: {
      display: 'inline-flex', alignItems: 'center', gap: 7,
      padding: '3px 10px 3px 6px', borderRadius: 999,
      border: `1px solid ${V.borderSoft}`,
      fontSize: 12, color: V.textDim, whiteSpace: 'nowrap',
      opacity: disabled ? 0.55 : 1,
    },
  },
  h(Toggle, { checked: checked === true, disabled: disabled === true, label, title, onChange }),
  h('span', null, label))
}

// Accessible switch used by the folder list. Native checkbox input is avoided
// because the settings pane's dark theme makes an unstyled checkbox vanish.
function Toggle({ checked, onChange, disabled, label, title }) {
  return h('button', {
    type: 'button',
    role: 'switch',
    'aria-checked': checked === true,
    'aria-label': label,
    title: title || label,
    className: 'dshm-toggle',
    disabled,
    onClick: () => onChange(!checked),
    style: {
      width: 42, height: 24, padding: 0, position: 'relative', flexShrink: 0,
      borderRadius: 999, border: `1px solid ${checked ? V.accent : V.borderSoft}`,
      background: checked ? V.accent : 'transparent',
      cursor: disabled ? 'default' : 'pointer',
      opacity: disabled ? 0.55 : 1,
      transition: 'background .15s ease, border-color .15s ease',
    },
  }, h('span', {
    style: {
      position: 'absolute', top: 2, left: checked ? 20 : 2,
      width: 18, height: 18, borderRadius: '50%',
      background: checked ? 'var(--dsw-alias-brand-text, #fff)' : V.textDim,
      transition: 'left .15s ease',
    },
  }))
}

// The stored enums stay English (they are data, and they go into prompts and
// exports); only the display flips with the host language.
const LAYER_LABELS = { long_term: 'layerLongTerm', anchor: 'layerAnchor', must_remember: 'layerMustRemember', short_term: 'layerShortTerm' }
const STATUS_LABELS = { active: 'stActive', archived: 'stArchived', suppressed: 'stSuppressed', superseded: 'stSuperseded', pending_review: 'stPendingReview', expired: 'stExpired' }
const DISCLOSURE_LABELS = { can_tell: 'discCanTell', only_if_asked: 'discOnlyIfAsked', never_say: 'discNeverSay' }
const OWNER_LABELS = { me: 'ownerMe', us: 'ownerUs', about_user: 'ownerAboutUser', about_project: 'ownerAboutProject' }
const VISIBILITY_LABELS = { shared: 'visShared', secret: 'visSecret' }
// Provenance. `inferred` is the default and the least interesting value, but it is
// still shown in the browser: the whole failure mode this label exists for is a
// memory quietly claiming to be a quote.
const SOURCE_LABELS = { user_said: 'sourceUserSaid', inferred: 'sourceInferred', imagined: 'sourceImagined', told: 'sourceTold' }
const DOMAIN_LABELS = { general: 'dmGeneral', coding: 'dmCoding', rp: 'dmRp', mixed: 'dmMixed', universal: 'dmUniversal', personal: 'dmPersonal', other: 'dmOther', unknown: 'dmUnknown' }
// suggestEntityMerges 的三种理由；新增理由必须同时加键，否则界面只显示英文原词。
const MERGE_REASON_LABEL_KEYS = { containment: 'mergeReasonContainment', 'edit-distance': 'mergeReasonDistance', 'name-core': 'mergeReasonNameCore' }
const INJECT_LABELS = { smart: 'modeSmart', 'anchor-only': 'modeAnchor', 'per-turn': 'modePerTurn', off: 'modeOff' }

// Unknown values fall through verbatim: a newer host enum must stay readable
// even when this build has no label for it yet.
function enumText(t, map, value) {
  const key = map[value]
  return key ? t(key) : String(value ?? '')
}

function domainText(t, value) {
  const raw = String(value ?? 'unknown')
  if (raw.startsWith('project:')) return `${t('dmProjectPrefix')}${raw.slice('project:'.length)}`
  return enumText(t, DOMAIN_LABELS, raw)
}

// 情绪构成：四轴按固定顺序完整输出（喜/怒/哀/惧），不截断、不重排。
// 只显示 top-2 会让“喜0.6/哀0.4”看起来像只有两种情绪，而构成本来就是四维；
// 同理，阈值过滤会把小分量的轴吞掉，看不出“四轴各是多少”。
// 四轴固定且术语极短，就地映射，不为四个轴各加一个 i18n key。
const EMOTION_TAG_LABELS = { joy: '喜', anger: '怒', sorrow: '哀', fear: '惧' }
function emotionTagText(emotion) {
  if (!emotion || typeof emotion !== 'object') return ''
  const axes = Object.entries(EMOTION_TAG_LABELS)
    .map(([axis, label]) => ({ label, share: Number(emotion[axis]) || 0 }))
  if (!axes.some((item) => item.share > 0)) return ''
  return axes.map((item) => `${item.label}${item.share.toFixed(2)}`).join('/')
}

const EMOTION_SOURCE_LABELS = {
  model: 'emotionSourceModel',
  session: 'emotionSourceSession',
  content: 'emotionSourceContent',
  unknown: 'emotionSourceUnknown',
}
// Read-only affect metadata. Old entries have no arousal/dominance at all; do
// not infer them from valence, and do not show a lone source line.
function emotionMetaText(entry, t) {
  const arousal = typeof entry?.arousal === 'number' && Number.isFinite(entry.arousal) ? entry.arousal : null
  const dominance = typeof entry?.dominance === 'number' && Number.isFinite(entry.dominance) ? entry.dominance : null
  if (arousal === null && dominance === null) return ''
  const parts = []
  if (arousal !== null) parts.push(`${t('arousalLabel')} ${arousal.toFixed(1)}`)
  if (dominance !== null) parts.push(`${t('dominanceLabel')} ${dominance > 0 ? '+' : ''}${dominance.toFixed(1)}`)
  if (entry?.emotionSource) {
    parts.push(`${t('emotionSourceLabel')} ${t(EMOTION_SOURCE_LABELS[entry.emotionSource] || 'emotionSourceUnknown')}`)
  }
  return parts.join(' · ')
}

// Tags are labels, not decoration — except when the label is a warning. A memory
// marked "never say out loud" has to look different from one that can be said,
// otherwise the badge is just more grey text to skim past.
const TAG_TONES = {
  warn: { color: V.warn, background: 'color-mix(in srgb, currentColor 12%, transparent)' },
  danger: { color: V.danger, background: 'color-mix(in srgb, currentColor 12%, transparent)' },
  info: { color: V.accent, background: V.accentSoft },
}

function Tag({ children, tone, title, style }) {
  const base = tone && TAG_TONES[tone] ? { ...S.tag, ...TAG_TONES[tone] } : S.tag
  // style 由调用方收紧（如提醒行里允许药丸截断），只在基础样式之上叠加。
  return h('span', { style: style ? { ...base, ...style } : base, title }, children)
}

// 活动日志行的三档状态。失败 = ok=false 或 level=error；level=warn 而 ok 不为 false
// 是「降级」（向量未激活、自动关联跳过），不能跟失败同色——真失败会被降级噪声淹没。
// 只看 level==='error' 会漏：整理超时记的是 warn + ok=false（application/consolidation-execution-service.js 的超时路径）。
function logRowState(row) {
  if (!row || typeof row !== 'object') return null
  if (row.ok === false || row.level === 'error') return 'failed'
  if (row.level === 'warn') return 'degraded'
  return null
}
function logRowClass(row) {
  const state = logRowState(row)
  return state ? `dshm-logrow is-${state}` : 'dshm-logrow'
}
function logMessageClass(row) {
  return logRowState(row) === 'failed' ? 'dshm-logmsg' : undefined
}

// The host lists untitled sessions (renamed title events are async), so fall
// back to a short id rather than the full `session-…` string in the picker.
function sessionLabel(s) {
  return s.title || `…${String(s.id || '').slice(-8)}`
}

function Modal({ title, children, onClose, footer, className = '' }) {
  // Dialog semantics are what let a theme plugin recognise this as a prompt: its
  // card fill is pinned opaque for `[role=dialog][aria-modal=true]`, while page
  // ground (--dsw-alias-bg-base) is left translucent by design. `aria-label`
  // rather than `aria-labelledby`, which that exemption excludes on purpose to
  // tell prompts apart from the settings panel.
  // 类名只服务于窄屏：宽屏尺寸仍由内联样式给定，手机端由 UI_CSS 里的
  // @media (max-width:560px) 覆盖成底部抽屉（内联样式无法被媒体查询改写）。
  return h('div', { className: 'dshm-modal-overlay', style: S.overlay, onClick: (e) => { if (e.target === e.currentTarget) onClose?.() } },
    h('div', { className: ['dshm-modal', className].filter(Boolean).join(' '), style: S.modal, role: 'dialog', 'aria-modal': 'true', 'aria-label': typeof title === 'string' ? title : undefined },
      h('h3', { className: 'dshm-modal-title', style: { margin: '0 0 10px', fontSize: 16 } }, title),
      children,
      h('div', { className: 'dshm-modal-footer', style: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 } }, footer || null)))
}

const REACT_MAJOR = Number.parseInt(String(React?.version || '18').split('.')[0], 10) || 18
const INERT_ATTR = REACT_MAJOR >= 19 ? true : ''

function CommaListInput({ values = [], onChange, placeholder = '', style, className, maxItems = 20, dedupe = true, validateItem = null }) {
  const normalized = Array.isArray(values) ? values : []
  const [text, setText] = React.useState(() => normalized.join(', '))
  const focused = React.useRef(false)
  const key = JSON.stringify(normalized)
  React.useEffect(() => {
    if (!focused.current) setText(normalized.join(', '))
  }, [key])
  return h('input', {
    ...(className ? { className } : {}),
    ...(style ? { style } : {}),
    type: 'text',
    value: text,
    ...(placeholder ? { placeholder } : {}),
    onFocus: () => { focused.current = true },
    onBlur: () => {
      focused.current = false
      setText(normalized.join(', '))
    },
    onChange: (event) => {
      const raw = event?.target?.value ?? ''
      setText(raw)
      const parsed = String(raw).split(',').map((item) => item.trim()).filter(Boolean)
      const next = dedupe ? [...new Set(parsed)] : parsed
      if (next.length <= maxItems && (!validateItem || next.every(validateItem))) {
        onChange(next)
      }
    },
  })
}

let mediaGallerySequence = 0
function MemoryAttachments({ items, t, initialOpen = false }) {
  const [open, setOpen] = React.useState(initialOpen)
  const [mounted, setMounted] = React.useState(initialOpen)
  const [failed, setFailed] = React.useState({})
  const regionId = React.useRef(null)
  if (!regionId.current) regionId.current = 'dshm-media-' + (++mediaGallerySequence)
  if (!items?.length) return null
  return h('div', { className: 'dshm-media' + (open ? ' is-open' : '') },
    h('button', { type: 'button', className: 'dshm-media-toggle', 'aria-expanded': open,
      'aria-controls': regionId.current, title: t(open ? 'collapseImages' : 'expandImages'),
      onClick: () => { setMounted(true); setOpen(value => !value) } },
    h(GlyphImage), h('span', null, t('attachmentsLabel')),
    h('span', { className: 'dshm-media-count' }, items.length),
    h('span', { className: 'dshm-media-chevron' }, h(GlyphChevron, { size: 14 }))),
    h('div', { id: regionId.current, className: 'dshm-media-region', 'aria-hidden': !open, inert: open ? undefined : INERT_ATTR },
      h('div', { className: 'dshm-media-clip' },
        mounted ? h('div', { className: 'dshm-media-grid' }, items.map(item => h('figure', { key: item.sha256 },
          h('div', { className: 'dshm-media-frame' },
            item.url && !item.hidden && !item.missing && !failed[item.sha256]
              ? h('img', { src: item.url, loading: 'lazy', alt: item.caption || '', onError: () => setFailed(previous => ({ ...previous, [item.sha256]: true })) })
              : h('span', null, item.hidden ? t('visSecret') : t('attachmentMissing'))),
          item.hidden ? null : h('figcaption', null, item.caption || t('attachmentsLabel'))))) : null)))
}

function useDebouncedValue(value) {
  const [settled, setSettled] = React.useState(value)
  React.useEffect(() => {
    const timer = setTimeout(() => setSettled(value), 250)
    return () => clearTimeout(timer)
  }, [value])
  return settled
}

// One snapshot per query. Continuations never run until requested by the reader.
function InboundToolsInput({ names, onChange }) {
  return h(CommaListInput, {
    className: 'dshm-inbound-tools',
    values: names || [],
    maxItems: 20,
    validateItem: (value) => /^[A-Za-z0-9_.:/-]{1,160}$/.test(value),
    onChange,
  })
}


export {
  glyph,
  GlyphGauge,
  GlyphSliders,
  GlyphFolder,
  GlyphStack,
  GlyphSearch,
  GlyphGlobe,
  GlyphText,
  GlyphLayers,
  GlyphChart,
  GlyphQuestion,
  GlyphImage,
  GlyphChevron,
  ActivityBars,
  HitScatter,
  Section,
  Empty,
  Bar,
  Button,
  fieldHasButton,
  Field,
  CheckRow,
  Toggle,
  LAYER_LABELS,
  STATUS_LABELS,
  SOURCE_LABELS,
  DISCLOSURE_LABELS,
  OWNER_LABELS,
  VISIBILITY_LABELS,
  DOMAIN_LABELS,
  MERGE_REASON_LABEL_KEYS,
  INJECT_LABELS,
  enumText,
  domainText,
  EMOTION_TAG_LABELS,
  emotionTagText,
  EMOTION_SOURCE_LABELS,
  emotionMetaText,
  TAG_TONES,
  Tag,
  logRowState,
  logRowClass,
  logMessageClass,
  sessionLabel,
  Modal,
  REACT_MAJOR,
  INERT_ATTR,
  CommaListInput,
  mediaGallerySequence,
  MemoryAttachments,
  useDebouncedValue,
  InboundToolsInput,
}
