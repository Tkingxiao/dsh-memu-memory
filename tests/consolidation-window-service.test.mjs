import test from 'node:test'
import assert from 'node:assert/strict'
import * as windowService from '../lib/application/consolidation-window-service.js'

const {
  CONSOLIDATION_BACKLOG_EVENTS,
  CONSOLIDATION_BACKLOG_TURNS,
  CONSOLIDATION_MIN_HUMAN_TURNS,
  CONSOLIDATION_WINDOW_EVENTS,
  WORKER_WINDOW_EXTEND_EVENTS,
  alignWindowToTurn,
  assessConsolidationValue,
  planConsolidationWindow,
  prepareConsolidationCandidates,
  selectConsolidationImageWindow,
  selectConsolidationWindow,
  selectTailTurnWindow,
  selectWorkerWindow,
  unconsolidatedEvents,
} = windowService

function human(seq, text) {
  return {
    seq,
    type: 'user/message',
    data: { source: { kind: 'user' }, content: [{ type: 'text', text }] },
  }
}

function imageHuman(seq) {
  return {
    seq,
    type: 'user/message',
    data: {
      source: { kind: 'user' },
      content: [{ type: 'image', attachment: { attachmentId: `image-${seq}` } }],
    },
  }
}

test('private.js keeps the legacy consolidation window exports', async () => {
  const legacy = await import('../lib/private.js')
  assert.equal(legacy.CONSOLIDATION_BACKLOG_EVENTS, CONSOLIDATION_BACKLOG_EVENTS)
  assert.equal(legacy.CONSOLIDATION_BACKLOG_TURNS, CONSOLIDATION_BACKLOG_TURNS)
  assert.equal(legacy.CONSOLIDATION_MIN_HUMAN_TURNS, CONSOLIDATION_MIN_HUMAN_TURNS)
  assert.equal(legacy.CONSOLIDATION_WINDOW_EVENTS, CONSOLIDATION_WINDOW_EVENTS)
  assert.equal(legacy.WORKER_WINDOW_EXTEND_EVENTS, WORKER_WINDOW_EXTEND_EVENTS)
  for (const name of [
    'alignWindowToTurn',
    'assessConsolidationValue',
    'selectConsolidationImageWindow',
    'selectConsolidationWindow',
    'selectTailTurnWindow',
    'selectWorkerWindow',
    'unconsolidatedEvents',
  ]) {
    assert.equal(legacy[name], windowService[name], name + ' must keep one implementation')
  }
})

test('candidate preparation separates automatic increments from manual and entity-review tails', () => {
  const events = [
    human(0, '很久以前的一条重要决定，已经整理过了，不应重新阅读。'),
    human(1, '新的偏好'),
    human(2, '继续运行这个任务'),
  ]

  const automatic = prepareConsolidationCandidates({ binding: { lastSleepSeq: 0 }, events })
  assert.equal(automatic.source, 'fresh')
  assert.deepEqual(automatic.fresh.map((event) => event.seq), [1, 2])
  assert.deepEqual(automatic.candidateEvents.map((event) => event.seq), [1, 2])

  const settled = prepareConsolidationCandidates({ binding: { lastSleepSeq: 2 }, events })
  assert.equal(settled.source, 'fresh')
  assert.deepEqual(settled.candidateEvents, [])

  const manual = prepareConsolidationCandidates({ binding: { lastSleepSeq: 2 }, events, force: true })
  assert.equal(manual.source, 'tail')
  assert.deepEqual(manual.candidateEvents.map((event) => event.seq), [0, 1, 2])

  const review = prepareConsolidationCandidates({
    binding: { lastSleepSeq: 0 },
    events,
    entityReviewOnly: true,
  })
  assert.equal(review.source, 'tail')
  assert.deepEqual(review.candidateEvents.map((event) => event.seq), [0, 1, 2])
  assert.deepEqual(review.fresh.map((event) => event.seq), [1, 2])
  assert.equal(assessConsolidationValue(review.candidateEvents).worth, true)
  assert.equal(unconsolidatedEvents({ lastSleepSeq: 0 }, events).length, 2)
})

test('window planning preserves retry, worker, and image-boundary behavior', () => {
  const events = Array.from({ length: 520 }, (_, seq) => ({ seq, type: 'todo/write' }))
  events[499] = { seq: 499, type: 'turn/start' }
  events[510] = { seq: 510, type: 'turn/end' }

  const fork = planConsolidationWindow(events)
  assert.equal(fork.events.length, 499)
  assert.equal(fork.throughSeq, 498)
  assert.equal(fork.remaining, 21)

  const retry = planConsolidationWindow(events, { sleepAttempt: 1 })
  assert.equal(retry.events.length, 250)
  assert.equal(retry.throughSeq, 249)

  const worker = planConsolidationWindow(events, { workerMode: true })
  assert.equal(worker.throughSeq, 510)
  assert.equal(worker.remaining, 9)

  const images = Array.from({ length: 9 }, (_, seq) => imageHuman(seq))
  const bounded = planConsolidationWindow(images)
  assert.equal(bounded.events.length, 8)
  assert.equal(bounded.mediaSplit, true)
  assert.equal(bounded.remaining, 1)

  const review = planConsolidationWindow(images, { entityReviewOnly: true })
  assert.equal(review.events.length, 9)
  assert.equal(review.mediaSplit, undefined)
})

test('window helpers remain individually usable by existing callers', () => {
  const events = Array.from({ length: CONSOLIDATION_WINDOW_EVENTS + 20 }, (_, seq) => ({
    seq,
    type: 'todo/write',
  }))
  assert.equal(selectConsolidationWindow(events).throughSeq, CONSOLIDATION_WINDOW_EVENTS - 1)
  assert.equal(selectWorkerWindow(events).throughSeq, CONSOLIDATION_WINDOW_EVENTS - 1)
  assert.equal(selectTailTurnWindow(events).events.length, 0)

  const aligned = alignWindowToTurn({
    events: [
      { seq: 0, type: 'turn/start' },
      { seq: 1, type: 'turn/end' },
      { seq: 2, type: 'turn/start' },
      { seq: 3, type: 'step/start' },
    ],
    fromSeq: 0,
    throughSeq: 3,
    remaining: 0,
  })
  assert.equal(aligned.throughSeq, 1)
  assert.equal(aligned.remaining, 2)

  const images = [
    ...Array.from({ length: 9 }, (_, seq) => imageHuman(seq)),
    human(9, 'plain text'),
  ]
  const bounded = selectConsolidationImageWindow({
    events: images,
    fromSeq: 0,
    throughSeq: 9,
    remaining: 0,
  })
  assert.equal(bounded.events.length, 8)
  assert.equal(bounded.mediaSplit, true)
})
