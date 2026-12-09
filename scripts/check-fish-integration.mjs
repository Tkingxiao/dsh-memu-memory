// Optional sibling-repository smoke; all memory and fish data are disposable.
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createRequire, registerHooks } from 'node:module'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const args = process.argv.slice(2)
const option = (name, fallback) => args.includes(name) ? args[args.indexOf(name) + 1] : fallback
const harness = path.resolve(option('--harness', '../../deepseek-harness'))
const fish = path.resolve(option('--fish', '../dsh-fish'))
if (!args.includes('--child')) {
  const hostRequire = createRequire(path.join(harness, 'package.json'))
  const child = spawnSync(process.execPath, ['--import', new URL('../tests/loader-register.mjs', import.meta.url).href,
    '--import', pathToFileURL(hostRequire.resolve('tsx/esm')).href, fileURLToPath(import.meta.url), ...args, '--child'],
  { stdio: 'inherit', windowsHide: true })
  if (child.error) throw child.error
  process.exit(child.status ?? 1)
}
if (args.includes('--store-fallback')) {
  const parentURL = pathToFileURL(path.join(harness, 'node_modules/.pnpm/node_modules/_memory_probe.mjs')).href
  registerHooks({ resolve(specifier, context, next) {
    try { return next(specifier, context) } catch (error) {
      if (error.code !== 'ERR_MODULE_NOT_FOUND' || specifier.startsWith('.') || specifier.includes(':')) throw error
      return next(specifier, { ...context, parentURL })
    }
  } })
}
const home = await fs.mkdtemp(path.join(os.tmpdir(), 'fish-memu-host-'))
process.env.DSH_MEMU_MEMORY_HOME = path.join(home, 'memu')
process.env.DSH_HOME = home
const root = path.join(home, 'fish')
const { Context } = await import(pathToFileURL(path.join(harness, 'vendor/cordis/src/index.ts')).href)
const { registerIntegrationService } = await import('../lib/integration-service.js')
const state = await import('../lib/state.js')
const fromFish = file => import(pathToFileURL(path.join(fish, 'lib', file)).href)
const { appendEvent, paths } = await fromFish('store.js')
const { loadConfig } = await fromFish('settings.js')
const { rememberHerSession } = await fromFish('restrict.js')
const provider = await fromFish('memory-provider.js')
const ctx = new Context()
let fishFiber, memuFiber, service
const settle = () => new Promise(resolve => setTimeout(resolve, 30))
try {
  await appendEvent({ type: 'seed', text: 'A beginning.' }, { source: 'system' }, root)
  await fs.writeFile(path.join(root, 'home.json'), JSON.stringify({ sessionId: 'fish-desk' }))
  rememberHerSession('fish-desk', paths(root).herDir)
  fishFiber = ctx.plugin({ name: 'fish-memory-smoke', async apply(scope) {
    const off = await provider.registerMemoryProvider(scope, { root, log: console.warn })
    scope.effect(() => off)
  } })
  await fishFiber
  assert.equal(provider.memoryProviderStatus(root).detected, false)
  const mountMemu = () => ctx.plugin({ name: 'memu-memory-smoke', apply(scope) {
    const off = registerIntegrationService(scope)
    service = scope.get('memoryIntegration')
    scope.effect(() => off)
  } })
  memuFiber = mountMemu()
  await memuFiber; await settle()
  assert.equal(provider.memoryProviderStatus(root).detected, true)
  const consumer = service.list()[0]
  assert.ok(consumer?.compatible)
  await service.setConnection(consumer.id, { enabled: true, confirmed: true })
  assert.equal((await loadConfig(root)).config.memory.backend, 'memu')
  await appendEvent({ type: 'utterance', text: 'The brass telescope is in the observatory cabinet.', sessionId: 'fish-desk' }, { source: 'system' }, root)
  const result = await provider.recallMemory(root, { query: 'brass telescope' }, { agent: { session: { header: { id: 'fish-desk' } } } })
  assert.ok(result.found)
  assert.match(result.text, /mem-/)
  await memuFiber.dispose(); await settle()
  assert.equal(provider.memoryProviderStatus(root).connected, false)
  memuFiber = mountMemu()
  await memuFiber; await settle()
  assert.equal(provider.memoryProviderStatus(root).connected, true)
  const libraryId = service.list()[0].libraryId
  await provider.setMemoryProvider(root, { backend: 'native', confirmed: true })
  assert.equal(service.list()[0].connected, false)
  assert.equal((await loadConfig(root)).config.memory.backend, 'native')
  assert.equal(state.getLibrary(libraryId), null)
  const returned = await provider.recallMemory(root, { query: 'brass telescope' }, { agent: { session: { header: { id: 'fish-desk' } } } })
  assert.equal(returned.found, true)
  assert.match(returned.text, /mem-/)
  await provider.setMemoryProvider(root, { backend: 'memu', confirmed: true })
  const repeated = await provider.recallMemory(root, { query: 'brass telescope' }, { agent: { session: { header: { id: 'fish-desk' } } } })
  assert.equal(repeated.found, true)
  assert.match(repeated.text, /mem-/)
  await fishFiber.dispose(); await settle()
  fishFiber = ctx.plugin({ name: 'fish-memory-smoke-reverse-order', async apply(scope) {
    const off = await provider.registerMemoryProvider(scope, { root, log: console.warn })
    scope.effect(() => off)
  } })
  await fishFiber; await settle()
  assert.equal(provider.memoryProviderStatus(root).connected, true)
  const resumed = await provider.recallMemory(root, { query: 'brass telescope' }, { agent: { session: { header: { id: 'fish-desk' } } } })
  assert.equal(resumed.found, true)
  console.log(JSON.stringify({ ok: true, actualCordis: true, capabilities: consumer.capabilities,
    checked: ['fish-before-memu', 'memu-before-fish', 'connect-from-memu', 'event-projection', 'actual-memory-id', 'provider-unload', 'provider-reload', 'consumer-reload', 'disconnect-from-fish', 'round-trip-migration'],
    limits: ['optional DSH peers use test stubs', 'no model calls', 'no Electron runtime'] }))
} finally {
  await fishFiber?.dispose()
  await memuFiber?.dispose()
  state.flushState()
  await fs.rm(home, { recursive: true, force: true })
}
