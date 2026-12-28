// 种子兼容检查 — 验证本插件的整理 fork 种子能被目标宿主的 Session 校验接受。
//
//   node scripts/check-seed-compat.mjs --host-cli <宿主 apps/cli/lib/bin.js 路径>
//   node scripts/check-seed-compat.mjs --session-pkg <@deepseek-ai/dsh-session/lib/index.js 路径>
//
// DSH 0.2.2-rc.1 的 assertAssistantSettlementShape 要求 assistant/message 的
// data.stream 是数组，整理种子需保留空数组。本脚本将 compactSeedEvents 的产物
// 交给目标宿主的 Session 实现，独立检查种子结构兼容性；完整整理仍需另行验证。
//
// 退出码：0 = 种子被宿主接受；1 = 被拒或环境问题（错误里说明是哪一环）。

import { pathToFileURL } from 'node:url'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { registerHooks } from 'node:module'

// 插件 lib 的导入链里有宿主 peer（@deepseek-ai/*），脱离宿主运行时需要测试桩。
// 但桩必须**按导入方作用域**生效：被检查的宿主真包自己也 import @deepseek-ai/dsh-llm，
// 无条件映射会替换宿主包之间的依赖，导致导出接口不匹配。
// 因此只有 parentURL 落在本仓库 lib/ 内的导入才映射到桩；宿主包相互导入走真解析。
const STUBS = {
  '@deepseek-ai/dsh-tools': 'dsh-tools.js',
  '@deepseek-ai/dsh-llm': 'dsh-llm.js',
  '@deepseek-ai/dsh-session': 'dsh-session.js',
  '@deepseek-ai/dsh-llm-pi-ai': 'dsh-llm-pi-ai.js',
}
registerHooks({
  resolve(specifier, context, next) {
    const parent = String(context.parentURL || '')
    const stub = STUBS[specifier]
    if (stub && parent.startsWith(new URL('../lib/', import.meta.url).href)) {
      return { url: new URL('../tests/stubs/' + stub, import.meta.url).href, shortCircuit: true }
    }
    return next(specifier, context)
  },
})

function parseArgs(argv) {
  const out = {}
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--host-cli') out.hostCli = argv[++i]
    if (argv[i] === '--session-pkg') out.sessionPkg = argv[++i]
  }
  return out
}

const args = parseArgs(process.argv)
if (!args.hostCli && !args.sessionPkg) {
  console.error('用法: node scripts/check-seed-compat.mjs --host-cli <宿主 apps/cli/lib/bin.js>')
  console.error('也可传 --session-pkg <@deepseek-ai/dsh-session/lib/index.js> 以复用已安装宿主目录。')
  process.exit(1)
}
const resolverAnchor = path.resolve(args.hostCli || args.sessionPkg)
if (!fs.existsSync(resolverAnchor)) {
  console.error('宿主 resolver anchor 不存在: ' + resolverAnchor)
  process.exit(1)
}

// pnpm 把依赖放在 .pnpm 真实目录，符号链接锚点解析不到同伴包。先 realpath 再建
// createRequire，才能从真实安装树解析 session/store。旧宿主（如 0.2.2-rc.5）先走
// Session.create，store/data/cordis 到需要时再按真实锚点解析。
const realAnchor = fs.realpathSync(resolverAnchor)
const anchorRequire = createRequire(pathToFileURL(realAnchor).href)
let sessionPkg
try {
  sessionPkg = args.sessionPkg ? path.resolve(args.sessionPkg) : anchorRequire.resolve('@deepseek-ai/dsh-session')
} catch (error) {
  console.error('无法从宿主 resolver anchor 解析 session 包:', error?.message || error)
  process.exit(1)
}
if (!fs.existsSync(sessionPkg)) {
  console.error('宿主 session 入口不存在: ' + sessionPkg)
  process.exit(1)
}
console.log(`宿主 resolver anchor: ${realAnchor}`)
console.log(`宿主 dsh-session 入口: ${sessionPkg}`)

// compactSeedEvents 会写 consolidation.json 之外还可能触达插件状态面：隔离到临时目录，
// 与 npm run replay 同一手法。检查本身是纯内存的，这只是防御；退出时只清理本次目录。
const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-seed-compat-'))
process.env.DSH_MEMU_MEMORY_HOME = process.env.DSH_MEMU_HOME = tempHome
process.on('exit', () => {
  try { fs.rmSync(tempHome, { recursive: true, force: true }) } catch {}
})

const hostSession = await import(pathToFileURL(sessionPkg).href)
const { buildForkSeed } = hostSession
const { compactSeedEvents } = await import(new URL('../lib/private.js', import.meta.url).href)

// 0.2.x 宿主形状的合成事件：正文使用探针文本，宿主结构校验只检查
// 形状（id / source / turn / step / stream），不看内容。assistant 必须带 message.id
//（缺了会报 "lacks an identified message"，那是事件形状问题，不是插件种子问题）。
const T = 1793700000000
const events = [
  {
    type: 'user/message', seq: 0, time: T,
    data: { content: [{ type: 'text', text: '探针：请记住这件事。' }], source: { kind: 'user' }, role: 'user', id: 'probe-user-1' },
    surfaceOp: 'append',
  },
  {
    type: 'assistant/message', seq: 1, time: T,
    data: {
      message: {
        id: 'probe-asst-1', role: 'assistant',
        // source 必须是完整的 model 来源形状（provider/model 缺一不可——宿主校验
        // "message must have model source"），replayState 会被 compactSeedEvents 摘除。
        content: [{ type: 'text', text: '探针回复，正文不重要。' }],
        source: { kind: 'model', provider: 'probe', model: 'probe-model' },
      },
      turn: 0, step: 0,
      usage: {},
      stream: [{ type: 'text', text: '探针回复，正文不重要。' }],
    },
    surfaceOp: 'append',
  },
]

let hostVersion = 'unknown'
try {
  hostVersion = anchorRequire('@deepseek-ai/dsh-session/package.json')?.version || 'unknown'
} catch {}

const compacted = compactSeedEvents(events)
const streamShape = compacted.find(e => e.type === 'assistant/message')?.data?.stream
console.log(`宿主 dsh-session: ${hostVersion}`)
console.log(`compactSeedEvents 产出的 assistant data.stream: ${Array.isArray(streamShape) ? `数组（${streamShape.length} 项）` : JSON.stringify(streamShape)}`)

try {
  const seed = buildForkSeed(compacted, compacted.length - 1)
  const header = { version: 4, id: 'dsh-memu-seed-compat', createdAt: T, cwd: process.cwd(), isSeeded: true }
  if (typeof hostSession.Session?.create === 'function') {
    console.log('宿主内置 Session.create 可用，直接用它校验种子（无需独立 session-store）')
    hostSession.Session.create(header.id, seed, header, compacted.length)
  } else {
    // Session/Store 自 0.2.3-alpha.4 起拆成独立包：此时才按真实锚点解析 store，再沿
    // store 的 peer scope 解析 data/cordis。更旧的宿主走上面的 Session.create。
    let sessionStorePkg
    let sessionDataPkg
    let cordisPkg
    try {
      sessionStorePkg = anchorRequire.resolve('@deepseek-ai/dsh-session-store')
      const storeRequire = createRequire(pathToFileURL(sessionStorePkg).href)
      sessionDataPkg = storeRequire.resolve('@deepseek-ai/dsh-session-data')
      cordisPkg = storeRequire.resolve('@deepseek-ai/cordis')
    } catch (error) {
      console.error('无法从宿主安装树解析 session-store/session-data/cordis:', error?.message || error)
      process.exit(1)
    }
    console.log(`宿主 dsh-session-store: ${sessionStorePkg}`)
    console.log(`store peer @deepseek-ai/dsh-session-data: ${sessionDataPkg}`)
    console.log(`store peer @deepseek-ai/cordis: ${cordisPkg}`)
    const { Session } = await import(pathToFileURL(sessionStorePkg).href)
    const { ArraySessionData, SessionDataService } = await import(pathToFileURL(sessionDataPkg).href)
    const { Context } = await import(pathToFileURL(cordisPkg).href)
    const context = new Context()
    const service = new SessionDataService(context)
    const data = new ArraySessionData(hostSession.checkSessionLog(header.id, header, seed, compacted.length, 'snapshot'), service)
    try {
      const session = Session.fromData(data, { mode: 'create' })
      if (typeof data.getStates !== 'function') throw new Error('SessionData exposes no getStates() service read')
      const state = data.getStates()
      if (!state || typeof state !== 'object' || !state.states || !state.meta) {
        throw new Error('SessionData.getStates() returned an invalid state snapshot')
      }
      const returned = await session.readEvents()
      if (!Array.isArray(returned)) throw new Error('Session.readEvents() did not return an event array')
      const userEvent = returned.find(event => event?.type === 'user/message' && event?.data?.id === 'probe-user-1')
      const assistantEvent = returned.find(event => event?.type === 'assistant/message' && event?.data?.message?.id === 'probe-asst-1')
      if (!userEvent || !assistantEvent) throw new Error('Session.readEvents() did not return both seeded probe messages')
      const marker = returned.at(-1)
      if (marker?.type !== 'session/end-seed' || marker?.data?.inherited !== true) {
        throw new Error('Session.readEvents() did not end with the inherited seed marker')
      }
      console.log(`SessionData.getStates(): PASS (${Object.keys(state.states).length} registered states)`)
      console.log(`Session.readEvents(): PASS (${returned.length} events; inherited marker at seq ${marker.seq})`)
    } finally {
      await data.close()
      await context.fiber.dispose()
      console.log('Cordis Context fiber.dispose(): PASS')
    }
  }
  console.log('结果: PASS —— 整理 fork 种子被该宿主接受。')
  process.exit(0)
} catch (error) {
  console.error('结果: FAIL —— 宿主种子兼容检查未完成:', error?.message || error)
  console.error('排查方向: 宿主种子校验（assertAssistantSettlementShape 一类）与 lib/private.js compactSeedEvents 的事件形状假设出现漂移。')
  process.exit(1)
}
