import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-commit-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home

const { commit, commitBatches, configuredEmbedBatchSize } = await import('../lib/memu.js')

test.after(() => {
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

function files(count) {
  return Array.from({ length: count }, (_, index) => ({
    name: `mem-${index}`, track: 'memory', description: `title-${index}`, content: `content-${index}`,
  }))
}

test('commit splits recall_files into bounded batches and merges array and number results', async () => {
  const calls = []
  const run = async (argv, options) => {
    const payload = JSON.parse(fs.readFileSync(argv[1], 'utf8'))
    calls.push({ argv, options, payload })
    return {
      stdout: JSON.stringify({
        recall_files: payload.recall_files.map(file => ({ name: file.name })),
        resources: [],
        count: payload.recall_files.length,
      }),
      stderr: '',
      code: 0,
    }
  }
  const result = await commit({ payload: { recall_files: files(7), resource: [], user: {} }, route: 'remote-api', run })
  assert.equal(calls.length, 3)
  assert.deepEqual(calls.map(call => call.payload.recall_files.length), [3, 3, 1])
  assert.equal(result.recall_files.length, 7)
  assert.equal(result.resources.length, 0)
  assert.equal(result.count, 7)
  assert.equal(commitBatches({ recall_files: files(4) }).length, 2)
  assert.equal(commitBatches({ recall_files: files(2) }).length, 1)
})

test('a single batch keeps the existing non-JSON warning result', async () => {
  const run = async () => ({ stdout: 'not json', stderr: '', code: 0 })
  const result = await commit({ payload: { recall_files: files(1), resource: [], user: {} }, route: 'remote-api', run })
  assert.match(result.parseWarning, /non-JSON/)
})

test('configured embedding batch size defaults to 10 and honors a positive process override', () => {
  assert.equal(configuredEmbedBatchSize({}), 10)
  assert.equal(configuredEmbedBatchSize({ MEMU_EMBED_BATCH_SIZE: '4' }), 4)
  assert.equal(configuredEmbedBatchSize({ MEMU_EMBED_BATCH_SIZE: 'not-a-number' }), 10)
})
