import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-tool-schema-'))
process.env.DSH_MEMU_HOME = home
test.after(async () => {
  const state = await import('../lib/state.js')
  state.flushState()
  fs.rmSync(home, { recursive: true, force: true })
})

import { defineTool } from './stubs/dsh-tools.js'

const SHIPPED_TOOL_NAMES = [
  'memu_private_link', 'memu_private_link_suggest', 'memu_private_entity_merge_suggest', 'memu_private_entity_merge_decide',
  'memu_private_remember', 'memu_private_remember_batch',
  'memu_private_recall', 'memu_private_list', 'memu_private_update', 'memu_private_feedback',
  'memu_private_archive', 'memu_private_unpin', 'memu_lexicon_search', 'memu_lexicon_propose',
  'memu_global_recall', 'memu_global_list', 'memu_status',
]

// The stub compiles tool schemas with the host's value-schema DSL rules. These
// cases pin the two shapes that the real host refused in production — the reason
// all ten memu tools were missing from the tool surface while every test passed:
// the old stub was `return spec`, so nothing was ever compiled.

const good = (parameters) => ({
  name: 'probe',
  description: 'probe',
  parameters,
  output: { schema: { type: 'string' } },
  timeoutMs: 1000,
  execute: async () => 'ok',
})

test('an object node without an explicit additionalProperties is refused', () => {
  assert.throws(
    () => defineTool(good({
      entity: { type: 'object', properties: { name: { type: 'string' } } },
    })),
    /parameters\.entity\.additionalProperties must be explicitly true or false/,
  )
})

test('array-form required inside array items is refused', () => {
  assert.throws(
    () => defineTool(good({
      attachments: {
        type: 'array',
        items: { type: 'object', properties: { sha256: { type: 'string' } }, required: ['sha256'], additionalProperties: true },
      },
    })),
    /parameters\.attachments\.items\.required is not supported by the value schema DSL/,
  )
})

test('nested required must be the literal true', () => {
  assert.throws(
    () => defineTool(good({
      attachments: {
        type: 'array',
        items: { type: 'object', additionalProperties: true, properties: { sha256: { type: 'string', required: false } } },
      },
    })),
    /required must be true when present/,
  )
  const tool = defineTool(good({
    attachments: {
      type: 'array',
      items: { type: 'object', additionalProperties: true, properties: { sha256: { type: 'string', required: true } } },
    },
  }))
  assert.equal(tool.name, 'probe')
})

test('a non-positive timeout is refused', () => {
  assert.throws(() => defineTool({ ...good({}), timeoutMs: 0 }), /timeoutMs/)
})

test('the shipped tool surface compiles under the host rules', async () => {
  const { registerTools } = await import('../lib/tools.js')
  const registered = []
  const dispose = registerTools({
    tools: { register: (tool) => { registered.push(tool.name); return () => {} } },
    logger: { warn: (message) => { throw new Error(`unexpected registration warning: ${message}`) } },
  })
  try {
    assert.equal(registered.length, 17, `registered ${registered.join(', ')}`)
    assert.deepEqual([...registered].sort(), [...SHIPPED_TOOL_NAMES].sort(), 'the exact tool surface compiles, with no missing or duplicate tool')
  } finally { dispose() }
})

test('recall schemas retain required query, supported enums and integer paging; all 17 outputs stay string', async () => {
  const { registerTools } = await import('../lib/tools.js')
  const tools = []
  const dispose = registerTools({ tools: { register: (tool) => { tools.push(tool); return () => {} } }, logger: { warn() {} } })
  try {
    assert.equal(tools.length, 17)
    assert.deepEqual(tools.map(tool => tool.name).sort(), [...SHIPPED_TOOL_NAMES].sort())
    for (const tool of tools) {
      assert.equal(tool.host, 'independent', `${tool.name} stays available under remote host selections`)
      assert.equal(tool.environment, 'independent', `${tool.name} stays available under legacy environment selections`)
      assert.deepEqual(tool.output.schema, { type: 'string' })
      assert.deepEqual(tool.output.render({}, 'receipt'), [{ type: 'text', text: 'receipt' }])
    }
    for (const name of ['memu_private_recall', 'memu_global_recall']) {
      const tool = tools.find((item) => item.name === name)
      const p = tool.parameters
      assert.equal(p.query.type, 'string')
      // query is optional in the schema because action="timeline" needs no query;
      // the search path still rejects a missing query at runtime.
      assert.equal(p.query.required, undefined)
      assert.match(p.query.description, /Required unless action is timeline/)
      assert.equal(p.from.type, 'string')
      assert.equal(p.to.type, 'string')
      assert.equal(p.topic.type, 'string')
      assert.equal(p.limit.type, 'integer')
      assert.equal(p.cursor.type, 'string')
      assert.equal(p.includeEvidence.type, 'boolean')
      assert.deepEqual(p.view.enum, ['auto', 'snippet', 'full'])
      assert.equal(p.view.default, 'auto')
      assert.equal(p.offset.type, 'integer')
      assert.equal(p.limitChars.type, 'integer')
      assert.equal(p.revision.type, 'string')
      assert.equal(p.topK.type, 'integer')
      assert.match(p.topK.description, /1\.\.20/)
      assert.match(p.offset.description, /code points/)
      assert.match(p.revision.description, /MEMORY_CHANGED/)
      assert.equal(Object.hasOwn(p, 'libraryId'), name === 'memu_private_recall')
      if (p.libraryId) assert.equal(p.libraryId.type, 'string')
      for (const property of Object.values(p)) {
        assert.equal(Object.hasOwn(property, 'minimum'), false)
        assert.equal(Object.hasOwn(property, 'maximum'), false)
      }
    }
  } finally { dispose() }
})

test('feedback schema requires id, supported verdict and reason, with only an optional revision', async () => {
  const { registerTools } = await import('../lib/tools.js')
  const tools = []
  const warnings = []
  const dispose = registerTools({ tools: { register: tool => { tools.push(tool); return () => {} } },
    logger: { warn: message => warnings.push(String(message)) } })
  try {
    assert.deepEqual(warnings, [])
    const tool = tools.find(item => item.name === 'memu_private_feedback')
    assert.ok(tool, 'feedback must register under the host DSL')
    const p = tool.parameters
    assert.deepEqual(Object.keys(p).sort(), ['id', 'reason', 'revision', 'verdict'])
    for (const name of ['id', 'verdict', 'reason']) {
      assert.equal(p[name].type, 'string', name)
      assert.equal(p[name].required, true, name)
    }
    assert.deepEqual(p.verdict.enum, ['confirm', 'deny', 'irrelevant'])
    assert.equal(p.revision.type, 'string')
    assert.equal(Object.hasOwn(p.revision, 'required'), false)
    assert.equal(Object.hasOwn(p, 'libraryId'), false, 'feedback cannot widen its write library')
    assert.equal(Object.hasOwn(p, 'scope'), false, 'feedback cannot request a global write')
    assert.equal(tool.isConcurrencySafe(), false)
    assert.deepEqual(tool.output.schema, { type: 'string' })
  } finally { dispose() }
})

test('host DSL rejects numeric bounds: recall ranges must stay in execute validation', () => {
  for (const bound of ['minimum', 'maximum']) {
    assert.throws(() => defineTool(good({ offset: { type: 'integer', [bound]: 0 } })), /not supported by the value schema DSL/)
  }
})
