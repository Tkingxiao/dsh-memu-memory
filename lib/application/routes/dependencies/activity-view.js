import { getLibrary } from '../../../state.js'
import { getSessionQuery } from '../../../host/index.js'
import { listEvents } from '../../../activity-log.js'
import { readSessionTitles } from './session-view.js'

// 日志行原本只有 sessionId/libraryId 裸 id：日志页和侧边栏提醒要回答"这是哪个对话、
// 哪个文件夹"，得在服务端把标题与库名拼上。标题走宿主 readTitleSnapshots（批量一次），
// 查不到的行保留 null，客户端回退到短 id。
async function decorateLogRows(ctx, rows) {
  const ids = [...new Set(rows.map(row => row?.sessionId).filter(Boolean))]
  const titles = await readSessionTitles(getSessionQuery(ctx), ids)
  return rows.map(row => ({
    ...row,
    sessionTitle: row?.sessionId ? (titles.get(row.sessionId) || null) : null,
    libraryName: row?.libraryId ? (getLibrary(row.libraryId)?.name || null) : null,
  }))
}

// 侧边栏"整理提醒"的数据源：跨会话（不按当前对话过滤），失败/成功两列分开，
// 每列只取最新 limit 条。失败的行带会话标题与库名，客户端用它挂跳转按钮。
function consolidationMeasurementView(measurement) {
  if (measurement?.schemaVersion !== 2) return null
  const number = value => Number.isFinite(value) && value >= 0 ? value : null
  const values = (source, keys) => Object.fromEntries(keys.map(key => [key, number(source?.[key])]))
  const usage = values(measurement.usage, ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens', 'reasoningTokens', 'requests'])
  usage.source = measurement.usage?.source === 'assistant/message.data.usage' ? measurement.usage.source : 'unavailable'
  usage.totalInputTokens = ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens'].every(key => usage[key] !== null)
    ? usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens : null
  return {
    schemaVersion: 2,
    measurementVersion: number(measurement.measurementVersion),
    packet: measurement.packet ? { ...values(measurement.packet, ['inputChars', 'estimatedTokens']),
      kind: ['fork', 'handoff', 'increment', 'wrapup'].includes(measurement.packet.kind) ? measurement.packet.kind : null } : null,
    dispatched: values(measurement.dispatched, ['inputChars', 'estimatedTokens', 'followups', 'wrapupChars']),
    observed: values(measurement.observed, ['outputTextChars', 'toolArgumentsChars', 'toolResultsChars', 'reasoningChars', 'estimatedTokens']),
    usage,
    serializationErrors: number(measurement.serializationErrors),
    logicalToolCalls: number(measurement.logicalToolCalls),
  }
}

async function consolidationFeed(ctx, payload = {}) {
  const perColumn = Math.max(1, Math.min(20, Number(payload?.limit) || 6))
  const rows = await decorateLogRows(ctx, listEvents({ kind: 'consolidate', limit: 80 }))
  const slim = ({ detail, ...row }) => ({
    ...row,
    reasonCode: detail?.reasonCode || detail?.code || null,
    timedOut: detail?.timedOut === true,
    count: detail?.count ?? null,
    force: detail?.force === true,
    runner: ['fork', 'worker'].includes(detail?.runner) ? detail.runner : null,
    measurement: consolidationMeasurementView(detail?.measurement),
  })
  return {
    failures: rows.filter(row => row.ok === false).slice(0, perColumn).map(slim),
    successes: rows.filter(row => row.ok !== false).slice(0, perColumn).map(slim),
  }
}

export { consolidationFeed, consolidationMeasurementView, decorateLogRows }
