// Real installed Cordis and host peers; all memories are synthetic and disposable.
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createRequire, registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'

const args = process.argv.slice(2)
const option = (name, fallback) => args.includes(name) ? args[args.indexOf(name) + 1] : fallback
const installation = path.resolve(option('--installation', path.join(process.env.APPDATA || '', 'in.dsh-plug.dsh-launcher/versions/0.2.2-rc.5')))
const hostRequire = createRequire(await fs.realpath(path.join(installation, 'node_modules/@deepseek-ai/dsh/package.json')))
const fish = path.resolve(option('--fish', '../dsh-fish'))
const requireNativeRecall = args.includes('--require-native-recall')
registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context) } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('@deepseek-ai/')) throw error
    return next(pathToFileURL(hostRequire.resolve(specifier)).href, context)
  }
} })
const home = await fs.mkdtemp(path.join(os.tmpdir(), 'fish-memu-host-'))
process.env.DSH_MEMU_MEMORY_HOME = path.join(home, 'memu')
process.env.DSH_HOME = home
const root = path.join(home, 'fish')
const { Context } = await import(pathToFileURL(hostRequire.resolve('@deepseek-ai/cordis')).href)
const { registerIntegrationService } = await import('../lib/integration-service.js')
const state = await import('../lib/state.js')
const fromFish = file => import(pathToFileURL(path.join(fish, 'lib', file)).href)
const { appendEvent, paths, readEvents } = await fromFish('store.js')
const { loadConfig, updateConfig } = await fromFish('settings.js')
const { rememberHerSession, forgetHerSession } = await fromFish('restrict.js')
const provider = await fromFish('memory-provider.js')
const ctx = new Context()
const checked = []
const ingested = []
let fishFiber, memuFiber, service, owner, handle, descriptor, nativeOwnerAccepted = null
const settle = () => new Promise(resolve => setTimeout(resolve, 30))
const exec = { agent: { session: { header: { id: 'fish-desk' } } } }
const mountFish = () => ctx.plugin({ name: 'fish-memory-smoke', async apply(scope) {
  const off = await provider.registerMemoryProvider(scope, { root, log: console.warn })
  owner = off.owner
  scope.effect(() => off)
} })
const mountMemu = () => ctx.plugin({ name: 'memu-memory-smoke', apply(scope) {
  const off = registerIntegrationService(scope)
  service = scope.get('memoryIntegration', false)
  const register = service.registerConsumer
  service.registerConsumer = value => {
    descriptor = value
    handle = register(value)
    const ingest = handle.ingest
    handle.ingest = async input => {
      const result = await ingest(input)
      ingested.push(structuredClone(input))
      return result
    }
    return handle
  }
  scope.effect(() => off)
} })
try {
  state.updateSettings({ autoInstallEngine: false, sleepConsolidation: false })
  await appendEvent({ type: 'seed', text: 'A beginning.' }, { source: 'system' }, root)
  const historical = await appendEvent({ type: 'utterance', text: 'The amber sundial is beside the observatory window.' }, { source: 'system' }, root)
  await fs.writeFile(path.join(root, 'home.json'), JSON.stringify({ sessionId: 'fish-desk' }))
  rememberHerSession('fish-desk', paths(root).herDir)
  fishFiber = mountFish(); await fishFiber
  assert.equal(provider.memoryProviderStatus(root).detected, false)
  memuFiber = mountMemu(); await memuFiber; await settle()
  assert.equal(provider.memoryProviderStatus(root).detected, true)
  assert.equal(service.list().length, 1)
  checked.push('fish-before-memu', 'duplicate-discovery')
  const consumer = service.list()[0]
  const requested = await service.setConnection(consumer.id, { enabled: true, confirmed: true })
  assert.equal(requested.awaitingConfirmation, true)
  assert.equal((await loadConfig(root)).config.memory.backend, 'native')
  assert.equal(service.list()[0].libraryId, null)
  await owner.deny(requested.requestId)
  const repeatedRequest = await service.setConnection(consumer.id, { enabled: true })
  await owner.confirm(repeatedRequest.requestId)
  assert.equal((await loadConfig(root)).config.memory.backend, 'memu')
  assert.equal(service.list()[0].pending, null)
  assert.equal(service.list()[0].connected, true)
  const historicalResult = await provider.recallMemory(root, { query: 'amber sundial' }, exec)
  assert.ok(historicalResult?.found)
  const libraryId = service.list()[0].libraryId
  const historicalId = Object.entries(state.loadPrivateIndex(libraryId).entries).find(([, entry]) => entry.integrationOrigin?.eventId === historical.id)?.[0]
  assert.ok(historicalId)
  assert.ok(historicalResult.text.includes(historicalId))
  checked.push('request-does-not-migrate', 'denial-and-reapplication', 'owner-confirmation', 'historical-migration-with-actual-id')
  const nativeHuman = { id: 'native-owner-input', role: 'user', source: { kind: 'user', rpcId: 'native-owner-rpc', clientTimeZone: 'Asia/Shanghai' },
    content: [{ type: 'text', text: 'Where is the amber sundial?' }] }
  const untrusted = { ...nativeHuman, id: 'native-guest-input', source: { ...nativeHuman.source, guest: true } }
  await service.prepareStep({ ...exec, decision: { kind: 'enter', messages: [nativeHuman, untrusted] } })
  const evidence = state.getSessionBinding('fish-desk').integrationEvidence || {}
  nativeOwnerAccepted = descriptor.acceptHuman(nativeHuman, 'fish-desk')
  if (requireNativeRecall) assert.equal(nativeOwnerAccepted, true, 'fish must accept native owner input')
  assert.equal(Boolean(evidence[nativeHuman.id]), nativeOwnerAccepted)
  if (nativeOwnerAccepted) assert.equal(evidence[nativeHuman.id].context.channelId, 'owner:desk')
  assert.equal(evidence[untrusted.id], undefined)
  if (requireNativeRecall) {
    assert.ok(ingested.some(input => input.messages.some(message => message.id === nativeHuman.id)), 'fish beforeMemoryStep must call backend ingest for the native owner')
    assert.ok(!ingested.some(input => input.messages.some(message => message.id === untrusted.id)))
    checked.push('fish-before-memory-step-ingests-native-owner')
    const beforeShared = ingested.length
    const shared = { ...nativeHuman, id: 'shared-native-input' }
    await updateConfig({ privacy: { sharedSession: true } }, root)
    assert.equal(descriptor.acceptHuman(shared, 'fish-desk'), false)
    await service.prepareStep({ ...exec, decision: { kind: 'enter', messages: [shared] } })
    assert.equal(ingested.length, beforeShared, 'shared owner input must not reach backend ingest')
    assert.equal(state.getSessionBinding('fish-desk').integrationEvidence?.[shared.id], undefined)
    await updateConfig({ privacy: { sharedSession: false } }, root)
    checked.push('shared-native-input-has-no-ingest-or-evidence')
  }
  await service.prepareStep({ ...exec, decision: { kind: 'enter', messages: [nativeHuman] } })
  checked.push(nativeOwnerAccepted ? 'native-owner-evidence-without-guest-evidence' : 'consumer-declines-native-input-without-guest-evidence')
  await appendEvent({ type: 'utterance', text: 'The brass telescope is in the observatory cabinet.', sessionId: 'fish-desk' }, { source: 'system' }, root)
  const result = await provider.recallMemory(root, { query: 'brass telescope' }, exec)
  assert.ok(result?.found)
  assert.match(result.text, /mem-/)
  checked.push('event-projection')
  await memuFiber.dispose(); await settle()
  assert.equal(provider.memoryProviderStatus(root).connected, false)
  memuFiber = mountMemu(); await memuFiber; await settle()
  assert.equal(provider.memoryProviderStatus(root).connected, true)
  checked.push('provider-unload-and-reload')
  const actualActivate = handle.transfer.activate
  let failOnce = true
  handle.transfer.activate = async transactionId => {
    if (failOnce) { failOnce = false; throw new Error('synthetic activation interruption') }
    return actualActivate(transactionId)
  }
  const set = backend => owner.set({ backend, confirmed: true, approvedTools: [...service.manifest.tools] })
  await set('native')
  assert.equal(state.getLibrary(libraryId), null)
  const returned = await provider.recallMemory(root, { query: 'brass telescope' }, exec)
  assert.ok(returned?.found)
  await assert.rejects(set('memu'), /synthetic activation/)
  assert.equal(provider.memoryProviderStatus(root).paused, true)
  assert.equal(service.list()[0].connected, false)
  await assert.rejects(handle.write({ sessionId: 'fish-desk', content: 'Must not write during migration' }), /OFFLINE/)
  const journal = provider.memoryProviderStatus(root).transfer
  assert.equal(journal.phase, 'source-removed')
  await memuFiber.dispose(); await fishFiber.dispose(); await settle()
  memuFiber = mountMemu(); await memuFiber
  fishFiber = mountFish(); await fishFiber; await settle()
  assert.equal(service.list().length, 1)
  await set('memu')
  assert.equal(provider.memoryProviderStatus(root).transfer.id, journal.id)
  assert.equal(provider.memoryProviderStatus(root).connected, true)
  const restored = await provider.recallMemory(root, { query: 'amber sundial' }, exec)
  assert.ok(restored?.found && restored.text.includes(historicalId))
  checked.push('migration-back-to-native', 'pause-on-interruption', 'restart-and-retry-same-transaction', 'memu-before-fish')
  const beforeReturn = (await readEvents(root)).events
  const disconnect = await service.setConnection(service.list()[0].id, { enabled: false })
  assert.equal(service.list()[0].connected, true)
  await owner.confirm(disconnect.requestId)
  assert.equal(service.list()[0].pending, null)
  assert.equal(service.list()[0].connected, false)
  assert.deepEqual((await readEvents(root)).events, beforeReturn)
  checked.push('disconnect-request-and-confirm', 'append-only-growth-ledger', 'round-trip-memory-continuity')
  const report = { ok: true, installation, fish, requireNativeRecall, nativeOwnerAccepted, actualCordis: true, actualHostPeers: true, checked,
    limits: ['service-level integration; use the live-host smoke for HTTP and model requests', 'no real model calls',
      ...(!nativeOwnerAccepted ? ['fish consumer declines native owner input; automatic recall requires the fish-side fix'] : [])] }
  const reportFile = path.resolve(option('--report', 'logs/fish-memu-integration.json'))
  await fs.mkdir(path.dirname(reportFile), { recursive: true })
  await fs.writeFile(reportFile, JSON.stringify(report, null, 2))
  console.log(JSON.stringify(report))
} finally {
  await fishFiber?.dispose()
  await memuFiber?.dispose()
  forgetHerSession('fish-desk', paths(root).herDir)
  state.flushState()
  await fs.rm(home, { recursive: true, force: true })
}
