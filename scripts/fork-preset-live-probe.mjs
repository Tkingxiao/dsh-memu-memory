// 真实宿主里验证「整理 fork 只挂父人格 + 记忆工具」的旁路探针（由
// scripts/check-fork-preset-live-host.mjs 复制进隔离 profile 并作为插件加载）。
//
// 父会话由 harness 走生产 `/api/session/create` + `/api/session/prompt` 建出来并跑完
// 一个真回合；本探针只等 harness 写下目标会话，然后触发一次真实整理，再从
// `session/event` 里读子会话实际发出的 request/header、system 段落与
// agent-preset/selected。断言只看名字/长度/原因码，不打印转录正文。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const memuRoot = path.resolve(here, '../dsh-memu-memory')
const mod = name => import(pathToFileURL(path.join(memuRoot, 'lib', name)).href)
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function messageText(event) {
  const content = event?.data?.message?.content
  if (!Array.isArray(content)) return ''
  return content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n')
}

function summarize(result) {
  if (!result || typeof result !== 'object') return result ?? null
  const out = {}
  for (const key of ['ok', 'skipped', 'settled', 'reasonCode', 'runner', 'presetDerived', 'personaRows', 'childId', 'error', 'timedOut', 'outcome', 'status', 'createdIds', 'counts']) {
    if (result[key] !== undefined) out[key] = result[key]
  }
  if (result.runnerFallback) out.runnerFallback = result.runnerFallback
  if (Array.isArray(result.guardExtras)) out.guardExtras = result.guardExtras
  return out
}

export function apply(ctx, config) {
  const report = value => fs.writeFileSync(config.report, JSON.stringify(value, null, 2))
  const fail = error => report({ ok: false, error: String(error?.stack || error) })
  const watchdog = setTimeout(() => fail(new Error('fork preset live probe timed out')), 240000)
  ctx.inject(['agents', 'agentPresets', 'sessionQuery'], scope => {
    scope.effect(() => {
      queueMicrotask(async () => {
        try {
          const presets = scope.get('agentPresets')
          const state = await mod('state.js')
          const privateMod = await mod('private.js')
          const { CONSOLIDATION_TOOLS, HOST_PROGRAM_ENTRIES } = await mod('consolidation-worker.js')
          const checks = []
          const note = (name, detail) => { checks.push({ name, detail }) }

          // 监听先挂上：子会话的请求事件要连请求表一起记下来。
          const captured = { headers: [], system: [], selections: [], agents: [] }
          ctx.on('session/event', (session, event) => {
            const id = session?.header?.id || session?.id
            const tools = Array.isArray(event?.data?.header?.tools) ? event.data.header.tools.map(tool => tool.name).filter(Boolean) : null
            if (event.type === 'request/header' && tools) captured.headers.push({ sessionId: id, tools })
            else if (event.type === 'system/message') captured.system.push({ sessionId: id, text: messageText(event) })
            else if (event.type === 'agent-preset/selected') captured.selections.push({ sessionId: id, agentPreset: event.data?.agentPreset ?? null })
          })
          // 创建来源只在运行时发布，不能从子会话日志补读。
          ctx.on('agent/created', ({ agent, source }) => { captured.agents.push({ id: agent.id, source }) })

          // 等 harness 通过生产 RPC 把父会话与它的回合准备好。
          const target = await (async () => {
            for (let i = 0; i < 1200; i += 1) {
              if (fs.existsSync(config.target)) return JSON.parse(fs.readFileSync(config.target, 'utf8'))
              await sleep(100)
            }
            throw new Error('the harness never named a target session')
          })()
          if (!target.sessionId) throw new Error('target session id missing')
          note('target-session', { sessionId: target.sessionId })
          const preset = (await presets.list()).find(row => row.id === config.preset)
          if (!preset) throw new Error('host preset "' + config.preset + '" is missing from the roster')
          note('host-preset-available', { preset: config.preset })

          state.updateSettings({
            autoInstallEngine: false, sleepConsolidation: false, memoryBackend: 'agent',
            consolidationRunner: 'fork', consolidationModelMode: 'inherit', consolidationReasoningEffort: 'inherit',
          })
          const binding = state.ensureSession(target.sessionId, { cwd: target.cwd, agentPreset: config.preset })
          state.setSessionBinding(target.sessionId, {
            useLibrary: true,
            libraryId: binding.libraryId,
            memoryContext: { channelId: 'fork-preset-room', characterId: 'fork-preset', speakerId: 'fork-preset' },
          })
          state.flushState()

          const rosterBefore = (await presets.list()).map(row => row.id)
          const result = await privateMod.requestPrivateConsolidation(scope, target.sessionId, { force: true, maxWaitMs: 90000 })
          const rosterAfter = (await presets.list()).map(row => row.id)

          const parentTools = Array.isArray(target.parentTools) ? target.parentTools : []
          if (!parentTools.length) throw new Error('the harness recorded no parent request tools')
          if (!parentTools.some(name => name.startsWith('memu_'))) {
            throw new Error('the real parent request carries no memory tools; saw ' + parentTools.join(','))
          }
          if (parentTools.every(name => name.startsWith('memu_'))) {
            throw new Error('the parent request looks pre-filtered; this host cannot show the difference')
          }
          note('parent-turn-and-tools', { tools: parentTools.length, memory: parentTools.filter(name => name.startsWith('memu_')).length })

          const forkHeader = captured.headers.find(header => header.sessionId === result.childId)
          if (!forkHeader) throw new Error('the consolidation fork never issued a model request; result ' + JSON.stringify(summarize(result)))
          const allowed = new Set([...CONSOLIDATION_TOOLS, ...HOST_PROGRAM_ENTRIES])
          const unexpected = forkHeader.tools.filter(name => !allowed.has(name))
          if (unexpected.length) throw new Error('the fork request still exposes work tools: ' + unexpected.join(','))
          const hostEntries = forkHeader.tools.filter(name => HOST_PROGRAM_ENTRIES.includes(name))
          const missingMemory = ['memu_private_remember', 'memu_private_update'].filter(name => !forkHeader.tools.includes(name))
          if (missingMemory.length) throw new Error('the fork request lost its write tools: ' + missingMemory.join(','))
          note('fork-tool-surface', { tools: forkHeader.tools, hostEntries })

          // 真实写入对账：父回合/工具面/预设都通过时，整理仍可能没落库（receipt-unverified）。
          // 内层只要求本次整理 settled+ok；tool/call→tool/result 与父库唯一读回在外层持久日志核对一次。
          if (result.ok !== true || result.settled !== true) {
            throw new Error('the consolidation did not settle a verified write: ' + JSON.stringify(summarize(result)))
          }
          note('consolidation-settled-ok', summarize(result))

          const created = captured.agents.find(row => row.id === result.childId)
          if (!created) throw new Error('the fork never published agent/created for ' + result.childId)
          if (created.source !== 'startup') throw new Error('the consolidation fork agent/created source was ' + created.source + ', expected startup')
          note('fork-agent-startup', { source: created.source })

          const parentEvents = (await scope.get('sessionQuery')?.readSession?.(target.sessionId))?.events || []
          const parentSystemText = parentEvents.filter(event => event?.type === 'system/message').map(messageText).join('\n')
          let systemText = captured.system.filter(row => row.sessionId === result.childId).map(row => row.text).join('\n')
          if (!systemText) {
            const forkEvents = (await scope.get('sessionQuery')?.readSession?.(result.childId))?.events || []
            systemText = forkEvents.filter(event => event?.type === 'system/message').map(messageText).join('\n')
          }
          const parentLead = parentSystemText.trim().split('\n')[0].trim().slice(0, 80)
          if (!/You are a coding agent powered by/.test(systemText) && !(parentLead && systemText.includes(parentLead))) {
            throw new Error('the fork system prompt lost the parent persona; length ' + systemText.length + ' head=' + JSON.stringify(systemText.slice(0, 120)) + ' parentHead=' + JSON.stringify(parentLead))
          }
          note('fork-persona-preserved', { systemChars: systemText.length, matchedParentLead: Boolean(parentLead && systemText.includes(parentLead)), head: systemText.trim().split('\n')[0].slice(0, 80) })

          const selection = captured.selections.filter(row => row.sessionId === result.childId).at(-1)
          if (!selection || !String(selection.agentPreset).startsWith('memu-fork-')) {
            throw new Error('the fork never recorded a derived preset selection; saw ' + JSON.stringify(captured.selections))
          }
          note('fork-preset-selected', { agentPreset: selection.agentPreset })

          const leaked = rosterAfter.filter(id => String(id).startsWith('memu-fork-'))
          if (leaked.length) throw new Error('a derived preset stayed in the roster: ' + leaked.join(','))
          note('preset-roster-clean', { before: rosterBefore.length, after: rosterAfter.length })

          // 父会话自己的工具面不能被这次整理改动：读它此刻的请求头再比一次。
          const liveParent = scope.get('agents').get?.(target.sessionId)
          const liveTools = (liveParent?.session?.requestHeader?.()?.tools || []).map(tool => tool.name).filter(Boolean)
          const unchanged = liveTools.length === parentTools.length && liveTools.every(name => parentTools.includes(name))
          if (!unchanged) throw new Error('the parent tool surface changed: ' + liveTools.join(','))
          note('parent-surface-unchanged', { tools: liveTools.length })

          if (result.runner === 'worker' || result.runnerFallback) {
            throw new Error('this host fell back to the isolated worker instead of keeping the derived fork: ' + JSON.stringify(summarize(result)))
          }
          note('fork-kept', summarize(result))

          state.flushState()
          clearTimeout(watchdog)
          report({ ok: true, hostPreset: config.preset, checks, detail: { result: summarize(result), forkTools: forkHeader.tools, parentTools, childId: result.childId, libraryId: binding.libraryId } })
        } catch (error) {
          clearTimeout(watchdog)
          fail(error)
        }
      })
    })
  })
}
