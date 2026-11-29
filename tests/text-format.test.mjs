import test from 'node:test'
import assert from 'node:assert/strict'
import { inspectTextFormat } from '../scripts/check-text-format.mjs'

test('CRLF text and single-line UTF-8 content satisfy the repository format', () => {
  assert.equal(inspectTextFormat(Buffer.from('first\r\nsecond\r\n')).valid, true)
  assert.equal(inspectTextFormat(Buffer.from('单行文本')).valid, true)
})

test('LF and mixed line endings fail without changing source bytes', () => {
  const input = Buffer.from('first\r\nsecond\nthird\r')
  const before = Buffer.from(input)
  const result = inspectTextFormat(input)
  assert.equal(result.valid, false)
  assert.equal(result.lf, 1)
  assert.equal(result.loneCr, 1)
  assert.equal(inspectTextFormat(Buffer.from([10, 10])).lf, 2)
  assert.deepEqual(input, before)
})

test('binary resources are excluded and malformed UTF-8 text is rejected', () => {
  assert.equal(inspectTextFormat(Buffer.from([0, 255, 13, 10])).binary, true)
  assert.equal(inspectTextFormat(Buffer.from([255, 254, 65])).valid, false)
})
