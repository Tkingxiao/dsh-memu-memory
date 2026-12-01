import test from 'node:test'
import assert from 'node:assert/strict'

const { selectMediaOccurrences, isHumanMessageEvent } = await import('../lib/media.js')

const scope = { sessionId: 's1', libraryId: 'lib_x', incarnation: 'created:1', contextKey: JSON.stringify({}) }
const occurrence = (extra = {}) => ({
  occurrenceId: 'occ-1', sha256: 'a'.repeat(64), captionBy: 'context', caption: '图里的报错',
  messageKey: 'k-1', sourceMessageId: 'msg-1', producer: 'host.user', context: {},
  mediaScope: { ...scope }, ...extra,
})

test('an image from the previous human message stays attachable for one more turn', () => {
  const pending = [occurrence()]
  // 本批没有这条消息：默认只认本批，图片当场作废（旧行为）。
  assert.deepEqual(selectMediaOccurrences(pending, [], scope, []), [])
  // 传入上一条人类消息 id 后可以继续被引用，窗口只有一条消息。
  assert.equal(selectMediaOccurrences(pending, [], scope, [], { previousMessageIds: ['msg-1'] }).length, 1)
  assert.equal(selectMediaOccurrences(pending, [], scope, [], { previousMessageIds: ['msg-2'] }).length, 0)
  // 带逐条 context 覆盖的条目不在放宽范围内：拿不到上一条消息的逐条 context，不能猜。
  const scoped = [occurrence({ context: { characterId: 'hero' } })]
  assert.deepEqual(selectMediaOccurrences(scoped, [], scope, [], { previousMessageIds: ['msg-1'] }), [])
})

test('channel/inbound human messages count as human input, plugin notices do not', () => {
  assert.equal(isHumanMessageEvent({ type: 'user/message', data: { source: { kind: 'user' } } }), true)
  assert.equal(isHumanMessageEvent({ type: 'user/message', data: { producer: 'host.user', source: { kind: 'plugin:dsh-channel' } } }), true)
  assert.equal(isHumanMessageEvent({ type: 'user/message', data: { source: { kind: 'plugin:dsh-memu-memory' } } }), false)
  assert.equal(isHumanMessageEvent({ type: 'tool/result', data: { producer: 'host.user' } }), false)
})
