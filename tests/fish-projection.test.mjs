import test from 'node:test'
import assert from 'node:assert/strict'
import { fishProjectionOrigins, shownInFishProjection } from '../lib/fish-projection.js'

const sessionId = 'fish-desk'
const eventId = 'ev_01ARZ3NDEKTSV4RRFFQ69G5FAV'
const original = 'The silver astrolabe is beside the north window.'
const integration = { consumerId: 'dsh-fish:owner', ownerId: 'owner' }
const entry = { content: original, context: { characterId: 'owner', channelId: 'owner:desk' },
  integrationOrigin: { ...integration, eventId, kind: 'heard' } }
const quote = `- 今天 14:01 · 书房 · 你：「${original}」`
const text = `${quote}\r\n  出处：事件 ${eventId}`
const snapshot = { projectionVersion: 1, sessionId, sections: [], context: [{ name: 'fish:handoff', text }] }

test('Fish projection v1 dedupes only the exact quoted event shown in the same session', () => {
  const projection = Object.freeze({ projectionVersion: 1, sessionId,
    sections: Object.freeze([{ name: 'fish:identity', text: 'Identity text is not an event citation.' }]),
    context: Object.freeze([{ name: 'fish:handoff', text: `## 上次停在这\n- 今天 · 书房 · 你：「${original}」；我：「我记下了。」\n  出处：原文 ar_01（事件 ${eventId}）` }]) })
  const origins = fishProjectionOrigins(projection, sessionId)
  assert.equal(shownInFishProjection(entry, origins, integration), true)
  const reply = { ...entry, content: '我记下了。', integrationOrigin: { ...entry.integrationOrigin, kind: 'utterance' } }
  assert.equal(shownInFishProjection(reply, origins, integration), true)
  assert.equal(shownInFishProjection({ ...entry, content: reply.content }, origins, integration), false)
  assert.equal(shownInFishProjection(entry, fishProjectionOrigins(snapshot, sessionId), integration), true)
  assert.equal(fishProjectionOrigins(projection, 'other-session').size, 0)
  for (const change of [{ eventId: 'ev_unrelated', refs: [eventId] }, { kind: 'utterance' }, { ownerId: 'other' }, { consumerId: 'other' }]) {
    assert.equal(shownInFishProjection({ ...entry, integrationOrigin: { ...entry.integrationOrigin, ...change } }, origins, integration), false)
  }
  for (const change of [{ content: `${original} It moved later.` }, { context: { characterId: 'owner', channelId: 'group:other' } }]) {
    assert.equal(shownInFishProjection({ ...entry, ...change }, origins, integration), false)
  }
})

test('unknown projection versions, missing sections, and unreferenced quotes are ignored', () => {
  for (const projection of [
    null, { ...snapshot, projectionVersion: 2 }, { ...snapshot, sections: undefined },
    { ...snapshot, sections: snapshot.context, context: [] },
    { ...snapshot, context: [null, { text }, { name: 'fish:cue', text }, { name: 'fish:handoff', text: 42 }] },
    ...[quote, text.replace('书房', '群聊'), text.replace('你：', '我：'), text.replace('出处：', '补充\n  出处：'),
      text.replace('事件 ', '相关事件 '), text.replace(eventId, 'ev_partial')].map(value => ({
      ...snapshot, context: [{ name: 'fish:handoff', text: value }],
    })),
  ]) assert.equal(fishProjectionOrigins(projection, sessionId).size, 0)
})
