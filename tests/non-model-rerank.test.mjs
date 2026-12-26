import test from 'node:test'
import assert from 'node:assert/strict'
import {
  extractQueryAnchors,
  buildRerankContext,
  rerankCandidates,
  normalizeText,
} from '../lib/non-model-rerank.js'

function file(id, { title = '', content = '', tags = [], updatedAt = '', createdAt = '' } = {}, score = 1) {
  return { name: id, score, entry: { title, content, tags, updatedAt, createdAt } }
}

test('extractQueryAnchors keeps exact symbols, entities, dates and caps at 6', () => {
  const anchors = extractQueryAnchors('v2.6.1 的 ERR_TIMEOUT 和 @小明 在 2026-05-01 的 myConfigKey 端口 7890', {
    entities: ['小明'], dates: ['2026-05-01'],
  })
  assert.ok(anchors.includes('v2.6.1'))
  assert.ok(anchors.includes('ERR_TIMEOUT'))
  assert.ok(anchors.includes('小明'))
  assert.ok(anchors.includes('2026-05-01'))
  assert.ok(anchors.length <= 6)
  assert.ok(!anchors.some(anchor => anchor === 'v2' || anchor === '6' || anchor === '1'))
})

test('extractQueryAnchors ignores empty queries and plain words', () => {
  assert.deepEqual(extractQueryAnchors(''), [])
  assert.deepEqual(extractQueryAnchors('今天天气不错'), [])
})

test('buildRerankContext detects negation, temporal cue and explicit dates', () => {
  const ctx = buildRerankContext({
    query: '现在不要开启自动更新',
    decomposed: { entities: ['自动更新'], dates: [] },
    tokens: ['自动更新'],
  })
  assert.equal(ctx.queryNegated, true)
  assert.equal(ctx.temporalCue, 'latest')
  assert.deepEqual(ctx.queryDates, [])
  assert.ok(ctx.anchors.includes('自动更新'))
  const historical = buildRerankContext({ query: '以前用的配置是什么', decomposed: { entities: [], dates: [] } })
  assert.equal(historical.temporalCue, 'historical')
})

test('exact symbol hit outranks a non-matching candidate and never boosts non-matches above 1', () => {
  const query = 'v2.6.1 怎么配置'
  const ctx = buildRerankContext({ query, decomposed: { entities: [], dates: [] }, tokens: ['v2', '2', '6', '1', '配置'] })
  const hit = file('hit', { title: '升级 v2.6.1 配置' })
  const miss = file('miss', { title: '普通配置说明' })
  const { items, debug } = rerankCandidates([miss, hit], ctx, { debug: true })
  assert.equal(items[0].name, 'hit')
  const missDebug = debug.top.find(row => row.id === 'miss')
  assert.ok(missDebug.factor <= 1, 'no anchor match must not be boosted')
  const hitDebug = debug.top.find(row => row.id === 'hit')
  assert.ok(hitDebug.factor > 1)
})

test('negation-aware rerank boosts negated candidates and downweights affirmative ones', () => {
  const query = '不要开启自动更新'
  const ctx = buildRerankContext({ query, decomposed: { entities: ['自动更新'], dates: [] }, tokens: [] })
  const negated = file('negated', { title: '禁止自动更新', content: '自动更新会破坏稳定性' })
  const affirmative = file('affirmative', { title: '允许自动更新', content: '自动更新已开启' })
  const { debug } = rerankCandidates([affirmative, negated], ctx, { debug: true })
  const negRow = debug.top.find(row => row.id === 'negated')
  const affRow = debug.top.find(row => row.id === 'affirmative')
  assert.ok(negRow.factors.negation > 1)
  assert.ok(affRow.factors.negation < 1)
})

test('temporal cue only applies without explicit query dates and favors newer or older entries', () => {
  const older = file('older', { title: '旧设置', updatedAt: '2025-01-01T00:00:00Z' })
  const newer = file('newer', { title: '新设置', updatedAt: '2026-01-01T00:00:00Z' })
  const latestCtx = buildRerankContext({ query: '现在最新的设置是什么', decomposed: { entities: [], dates: [] } })
  const latest = rerankCandidates([older, newer], latestCtx, { debug: true })
  assert.equal(latest.items[0].name, 'newer')
  assert.ok(latest.debug.top.find(row => row.id === 'newer').factors.temporal > 1)
  const historicalCtx = buildRerankContext({ query: '以前的设置是什么', decomposed: { entities: [], dates: [] } })
  const historical = rerankCandidates([older, newer], historicalCtx, { debug: true })
  assert.equal(historical.items[0].name, 'older')
  const datedCtx = buildRerankContext({ query: '现在 2026-01-01 的设置', decomposed: { entities: [], dates: ['2026-01-01'] } })
  const dated = rerankCandidates([older, newer], datedCtx, { debug: true })
  assert.equal(dated.debug.top.find(row => row.id === 'newer').factors.temporal, 1)
})

test('metadata coverage boosts title/tag/fact-key matches over longer body-only hits', () => {
  const query = 'alias里关于称呼的事'
  const ctx = buildRerankContext({ query, decomposed: { entities: [], dates: [] }, tokens: ['alias', '称呼'] })
  const summary = file('summary', { title: 'alias·称呼汇总', content: '汇总条目', tags: ['alias', '称呼'], fact_key: 'consol.alias.称呼' })
  const body = file('body', { title: '速记', content: '这里记了一条关于称呼的速记，正文很长很长。', tags: ['速记'] })
  const { items, debug } = rerankCandidates([body, summary], ctx, { debug: true })
  assert.equal(items[0].name, 'summary')
  assert.ok(debug.top.find(row => row.id === 'summary').factors.metadataCoverage > 1)
  assert.equal(debug.top.find(row => row.id === 'body').factors.metadataCoverage, 1)
})

test('factors stay bounded in bounded and precision modes', () => {
  const query = '不要开启 v2.6.1 自动更新'
  for (const mode of ['bounded', 'precision']) {
    const ctx = buildRerankContext({ query, decomposed: { entities: ['自动更新'], dates: [] }, tokens: ['自动更新'], mode })
    const candidates = [
      file('a', { title: '禁止 v2.6.1 自动更新', content: '自动更新 自动更新', updatedAt: '2026-01-01T00:00:00Z' }),
      file('b', { title: '允许自动更新', updatedAt: '2025-01-01T00:00:00Z' }),
      file('c', { title: '无关条目' }),
    ]
    const { debug } = rerankCandidates(candidates, ctx, { debug: true })
    const [min, max] = mode === 'precision' ? [0.65, 1.60] : [0.80, 1.30]
    for (const row of debug.top) {
      assert.ok(row.factor >= min && row.factor <= max, `${mode} factor out of bounds: ${row.factor}`)
    }
  }
})

test('rerank is deterministic on ties and fail-open on malformed items', () => {
  const ctx = buildRerankContext({ query: '设置', decomposed: { entities: [], dates: [] }, tokens: ['设置'] })
  const a = file('a', { title: '设置' })
  const b = file('b', { title: '设置' })
  const first = rerankCandidates([a, b], ctx, { debug: true }).items.map(item => item.name)
  const second = rerankCandidates([a, b], ctx, { debug: true }).items.map(item => item.name)
  assert.deepEqual(first, second)
  assert.deepEqual(first, ['a', 'b'])
  const bad = { name: 'bad', score: 2, get entry() { throw new Error('boom') } }
  const result = rerankCandidates([bad], ctx, { debug: true })
  assert.equal(result.items.length, 1)
  assert.equal(result.items[0], bad)
  assert.match(result.debug.error, /boom/)
})

test('empty query and empty candidates return unchanged', () => {
  const empty = rerankCandidates([], buildRerankContext({ query: '' }))
  assert.deepEqual(empty.items, [])
  const list = [file('a', { title: 'x' })]
  const result = rerankCandidates(list, buildRerankContext({ query: '' }), { debug: true })
  assert.equal(result.items.length, 1)
  assert.equal(result.items[0].score, list[0].score)
  assert.equal(normalizeText('ＡＢＣ'), 'abc')
})
