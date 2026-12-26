import { React } from '../react.js'
import { h } from '../constants.js'

// 关系图的库选择器里，全局记忆不是一个私有库；用一个不可能与库 id 冲突的
// 占位值走同一套选择控件，避免再加一排 scope 按钮。
const GLOBAL_GRAPH_ID = '__global__'
// Graph Studio 工作台：界面按 graph-studio/index.html 逐块复刻（顶栏 / 竖排工具 /
// 画布浮动控件 / 检视面板 / 管理表格 / 状态栏），尺寸按 WebUI 收敛、颜色走 DSH
// token 跟随宿主明暗。数据仍走插件 getGraph/listEntities，画布仍是 GraphCanvas +
// 自研引擎，所以节点连接、拖动即固定、弹簧链、簇作用域这些手感一个都没改。
const GS_NODE_COLORS = Object.freeze({
  memory: '#618fcd', must: '#d97768', short: '#8a93a6', entity: '#36a582',
  provisional: '#b9963f', global: '#8b7bd8', missing: '#92959c',
})
const gsKind = node => node.missing ? 'missing'
  : node.kind === 'global' ? 'global'
    : node.kind !== 'memory' ? (node.status === 'provisional' ? 'provisional' : 'entity') : 'memory'
const gsColor = node => GS_NODE_COLORS[gsKind(node)]
const gsCompactId = value => {
  const id = String(value ?? '')
  return id.length > 8 ? `${id.slice(0, 4)}…${id.slice(-3)}` : id
}

function GraphStudioMinimap({ active, t, notifyRef = null }) {
  const ref = React.useRef(null)
  React.useEffect(() => {
    if (!active || typeof document === 'undefined') return undefined
    const paint = () => {
      const target = ref.current
      if (!target?.getContext) return
      const source = document.querySelector('.dshm-gs-stage canvas.dshm-graph-canvas')
      const context = target.getContext('2d')
      if (!source || !context) return
      context.clearRect(0, 0, target.width, target.height)
      try { context.drawImage(source, 0, 0, target.width, target.height) } catch {}
    }
    // 只由主画布的 onPaint 驱动：空闲期主画布不重绘，缩略图就一帧不画。
    // 不额外轮询，避免空闲时由缩略图触发持续绘制。
    if (notifyRef) notifyRef.current = paint
    paint()
    return () => { if (notifyRef) notifyRef.current = null }
  }, [active])
  return h('div', { className: 'dshm-gs-minimap' },
    h('h4', null, t('gsMinimap')),
    h('canvas', { ref, width: 158, height: 104, 'aria-label': t('gsMinimap') }))
}

// 规则筛选读显示层 rule。老版本插件的自动边没有 evidence.rule（handoff: 旧
// suppression 键就是 'auto'），这里按 source==='auto' 兜底成 'auto' 桶——
// 这样新客户端配旧后端/旧数据也不会出现「一条规则都没有」；新写入带真实规则。
const GS_RULE_LABEL_KEYS = Object.freeze({
  'entity-mention': 'gsRuleMention', conflict: 'gsRuleConflict', supersede: 'gsRuleSupersede',
  'fact-key': 'gsRuleFactKey', 'worker-quote': 'gsRuleWorkerQuote', auto: 'gsRuleAuto',
})
const graphRuleOf = edge => edge.rule || (edge.source === 'auto' ? 'auto' : null)
const graphRuleText = (rule, t) => GS_RULE_LABEL_KEYS[rule] ? t(GS_RULE_LABEL_KEYS[rule]) : String(rule)

export {
  GLOBAL_GRAPH_ID,
  GS_NODE_COLORS,
  gsKind,
  gsColor,
  gsCompactId,
  GraphStudioMinimap,
  GS_RULE_LABEL_KEYS,
  graphRuleOf,
  graphRuleText,
}
