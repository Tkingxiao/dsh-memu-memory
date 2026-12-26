// Build a hard RP golden fixture from the public memory-recall-bank rp-1000 set.
// Deterministic: reads the bank JSONL, selects hard/negative queries and maps
// both memories and queries into the plugin's T4-style eval fixture shape.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const option = (name, fallback) => args.includes(name) ? args[args.indexOf(name) + 1] : fallback
const bankDir = path.resolve(option('--bank', path.resolve(ROOT, '..', 'memory-recall-bank-1.0.0', 'datasets', 'rp-1000')))
const outPath = path.resolve(option('--out', path.join(ROOT, 'tests', 'fixtures', 'rp-memory-hard.json')))
const worldsArg = option('--worlds', '')
const selectedWorlds = worldsArg ? new Set(worldsArg.split(',').map(item => item.trim()).filter(Boolean)) : null
const readJsonl = file => fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))

const allMemories = readJsonl(path.join(bankDir, 'memories.jsonl'))
const allQueries = readJsonl(path.join(bankDir, 'exam-inputs.jsonl'))
const memories = selectedWorlds ? allMemories.filter(memory => selectedWorlds.has(memory.world)) : allMemories
const queries = selectedWorlds ? allQueries.filter(query => selectedWorlds.has(query.world)) : allQueries

const isHard = query => query.difficulty === 'hard'
  || query.retrieval_mode === 'negative'
  || !Array.isArray(query.gold_memory_ids) || query.gold_memory_ids.length === 0
const selectedQueries = queries.filter(isHard)
const selectedIds = new Set(selectedQueries.flatMap(query => [
  ...(query.gold_memory_ids || []),
  ...(query.must_not_retrieve || []),
  ...(query.distractor_memory_ids || []),
]))

function pluginEntry(memory) {
  const observedAt = memory.observed_at || null
  return {
    id: memory.id,
    title: memory.title || '',
    content: memory.content || '',
    tags: Array.isArray(memory.tags) ? memory.tags.slice() : [],
    layer: memory.layer || 'long_term',
    owner: memory.owner || 'about_user',
    source: memory.source || 'user_said',
    context: memory.context || {},
    visibility: memory.visibility || 'shared',
    disclosure: memory.disclosure || 'can_tell',
    status: 'active',
    strength: 1,
    fact_key: memory.key || null,
    conflicts_with: memory.conflicts_with || null,
    supersedes: memory.supersedes || null,
    valid_from: memory.valid_from || null,
    valid_to: memory.valid_to || null,
    salient_date: memory.salient_date || null,
    absolute_date: null,
    openLoop: memory.open_loop === true,
    observedAt,
    createdAt: observedAt,
    updatedAt: observedAt,
    ...(memory.emotion && typeof memory.emotion === 'object' ? {
      arousal: Number(memory.emotion.arousal) || 0,
      peak: memory.emotion.peak === true,
      moodValence: Number(memory.emotion.valence) || 0,
    } : {}),
  }
}

// Keep every memory in the corpus so cross-world / cross-context isolation is
// actually exercised (context filtering must reject other worlds' distractors).
const corpus = memories.map(pluginEntry)
const mappedQueries = selectedQueries.map(query => ({
  id: query.id,
  query: query.question,
  expectedIds: Array.isArray(query.gold_memory_ids) ? query.gold_memory_ids.slice() : [],
  forbiddenStaleIds: Array.isArray(query.must_not_retrieve) ? query.must_not_retrieve.slice() : [],
  category: query.dimension || 'general',
  difficulty: query.difficulty || 'unknown',
  retrieval_mode: query.retrieval_mode || 'positive',
  context: query.context || {},
  now: query.now || null,
  shouldAbstain: !Array.isArray(query.gold_memory_ids) || query.gold_memory_ids.length === 0,
  purpose: 'explicit',
}))

const fixture = {
  version: 1,
  description: 'Hard RP golden fixture generated from memory-recall-bank rp-1000 (hard + negative/zero-gold queries, full corpus for context isolation).',
  source: {
    bank: 'memory-recall-bank-1.0.0',
    dataset: 'rp-1000',
    memories: memories.length,
    selectedQueries: mappedQueries.length,
    selectedMemoryRefs: selectedIds.size,
  },
  corpus,
  queries: mappedQueries,
}
fs.mkdirSync(path.dirname(outPath), { recursive: true })
fs.writeFileSync(outPath, JSON.stringify(fixture, null, 2).replace(/\n/g, '\r\n') + '\r\n', 'utf8')
console.log(`wrote ${path.relative(ROOT, outPath)}: ${corpus.length} memories, ${mappedQueries.length} hard queries`)
