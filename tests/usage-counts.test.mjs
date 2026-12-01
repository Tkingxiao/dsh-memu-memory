import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-usage-counts-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home
const state = await import('../lib/state.js')
const lexicon = await import('../lib/lexicon.js')
const { registerTools } = await import('../lib/tools.js')
state.updateSettings({ domainIsolation: false, memoryBackend: 'agent', crossLibraryRecall: true, relevanceThreshold: 0 })
const binding = state.ensureSession('usage', { cwd: path.join(home, 'usage'), agentPreset: 'coding' })
state.setSessionBinding('usage', { domainOverride: 'coding' })
const exec = { agent: { session: { header: { id: 'usage' } } } }
const tools = new Map()
registerTools({ tools: { register: tool => { tools.set(tool.name, tool); return () => {} } } }, { compact: true })
const call = (name, args) => tools.get(name).execute(args, exec)
test.after(() => { state.flushState(); fs.rmSync(home, { recursive: true, force: true }) })

test('private and global exact reads count initial pages, not continuations, lists or rejected reads', async () => {
  const entry = { title: 'usage counter evidence', content: 'abcdef', status: 'active', layer: 'long_term', domain: 'coding' }
  state.savePrivateIndex(binding.libraryId, { entries: { 'mem-usage': entry } })
  state.saveGlobalIndex({ entries: { 'gmem-usage': entry } })
  for (const [scope, id, read] of [
    ['private', 'mem-usage', () => state.loadPrivateIndex(binding.libraryId).entries['mem-usage']],
    ['global', 'gmem-usage', () => state.loadGlobalIndex().entries['gmem-usage']],
  ]) {
    const name = `memu_${scope}_recall`
    await call(name, { action: 'list' })
    assert.equal(read().accessCount || 0, 0)
    const first = await call(name, { query: id, limitChars: 3 })
    assert.match(first, /body:\nabc/)
    assert.equal(read().accessCount, 1)
    const revision = /^revision=([a-f0-9]{64})$/m.exec(first)[1]
    await call(name, { query: id, offset: 3, revision })
    assert.equal(read().accessCount, 1)
    assert.match(await call(name, { query: id, offset: 99, revision }), /OUT_OF_RANGE/)
    assert.equal(read().accessCount, 1)
    await call(name, { query: 'usage counter evidence', topK: 1 })
    assert.equal(read().accessCount, 2, 'successful natural recall follows the same rule')
    assert.equal(read().content, entry.content)
  }
})

test('explicit memory recall and lexicon tools count only returned, visible terms in their owning dictionaries', async () => {
  const term = lexicon.upsertLexiconTerm({ libraryId: binding.libraryId, term: '红灯核验', meaning: '发布前完成检查', source: 'user' }).term
  const other = state.ensureSession('usage-other', { cwd: path.join(home, 'other'), agentPreset: 'coding' })
  lexicon.upsertLexiconTerm({ libraryId: other.libraryId, term: '红灯核验', meaning: '同词面低优先级来源不计数', source: 'user' })
  const hidden = lexicon.upsertLexiconTerm({ libraryId: other.libraryId, term: '隐域核验', meaning: '不向 coding 开放', source: 'user', domain: 'rp' }).term
  const read = (libraryId, id) => JSON.parse(fs.readFileSync(path.join(home, 'lexicon', `${libraryId}.json`))).terms[id]
  await call('memu_private_recall', { query: '红灯核验' })
  assert.equal(read(binding.libraryId, term.termId).hitCounts.query, 1)
  await call('memu_lexicon_search', { query: '红灯核验' })
  assert.equal(read(binding.libraryId, term.termId).hitCounts.query, 2)
  const otherTerms = Object.values(JSON.parse(fs.readFileSync(path.join(home, 'lexicon', `${other.libraryId}.json`))).terms)
  assert.equal(otherTerms.find(row => row.term === '红灯核验').hitCounts.query, 0)
  const result = await call('memu_lexicon_search', { query: '隐域核验' })
  assert.doesNotMatch(result, /不向 coding 开放/)
  assert.equal(read(other.libraryId, hidden.termId).hitCounts.query, 0)
})
