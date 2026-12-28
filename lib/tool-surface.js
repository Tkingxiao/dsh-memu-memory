// Fold overlapping conversation tools while retaining the original executors for workers.
export function compactToolDefinitions(definitions) {
  const specs = new Map(definitions.map(spec => [spec[0], spec]))
  const merged = new Set(['memu_private_list', 'memu_global_list', 'memu_private_remember_batch',
    'memu_private_archive', 'memu_private_unpin', 'memu_private_feedback'])
  const optional = spec => {
    const { required, ...rest } = spec
    return rest
  }
  const invoke = (name, args, exec) => {
    const spec = specs.get(name)
    if (!spec) throw new Error('memory action is unavailable')
    const unknown = Object.keys(args).filter(key => !Object.hasOwn(spec[2], key))
    if (unknown.length) throw new Error(`unsupported fields for ${name}: ${unknown.join(', ')}`)
    return spec[3](args, exec)
  }
  return definitions.filter(spec => !merged.has(spec[0])).map(spec => {
    const [name, description, parameters, execute, options] = spec
    if (name === 'memu_private_recall' || name === 'memu_global_recall') {
      const privateScope = name === 'memu_private_recall'
      const list = privateScope ? 'memu_private_list' : 'memu_global_list'
      const actions = ' action=list browses metadata without a query. action=timeline pages an ascending skeleton (from/to/topic/limit/cursor).'
        + (privateScope ? ' Use offset/limit for list pagination, includeEvidence for timeline previews, and action=evidence with an e- id in query to read one evidence row.' : '')
      return [name, description + actions, {
        ...parameters, query: optional(parameters.query),
        ...Object.fromEntries(Object.entries(specs.get(list)[2]).filter(([key]) => key !== 'offset')),
        action: { type: 'string', enum: privateScope ? ['search', 'list', 'timeline', 'evidence', 'attachment'] : ['search', 'list', 'timeline'], default: 'search',
          description: 'search: query required (natural text or exact id). list: browse metadata without query. timeline: ascending skeleton page. evidence (private only): query must be an e- evidence id. attachment (private only): query must be a memory id; return verified original filePath for sending, with optional sha256 selection.' },
      }, (args, exec) => {
        const { action = 'search', ...rest } = args
        if (action === 'list') return invoke(list, rest, exec)
        const allowed = privateScope ? ['search', 'timeline', 'evidence', 'attachment'] : ['search', 'timeline']
        if (!allowed.includes(action)) throw new Error('unsupported recall action')
        return invoke(name, { ...rest, action }, exec)
      }, options]
    }
    if (name === 'memu_private_remember') {
      const batch = specs.get('memu_private_remember_batch')
      const item = batch[2].items.items
      const attachments = parameters.attachments
      return [name, description + ' For several facts use items (1-8) with optional defaults in this same tool. Each image-bearing fact must include attachments: [{sha256}] from memory-media; mentioning a hash in prose does not attach the image.', {
        ...parameters, content: optional(parameters.content),
        defaults: { ...batch[2].defaults, properties: { ...batch[2].defaults.properties, attachments } },
        items: { ...batch[2].items, items: { ...item, properties: { ...item.properties, attachments } } },
      }, (args, exec) => {
        if (Object.hasOwn(args, 'items')) {
          if (!Array.isArray(args.items) || !args.items.length || args.items.length > 8) throw new Error('items must contain 1-8 facts')
          return invoke(batch[0], args, exec)
        }
        if (Object.hasOwn(args, 'defaults')) throw new Error('defaults requires items')
        return execute(args, exec)
      }, { ...options, timeoutMs: 300_000 }]
    }
    if (name === 'memu_private_update') {
      return [name, description + ' action=archive archives without deleting; use ids=[...] to archive several reviewed rows in one call (one failed row does not block the others). action=unpin needs reason (at least 20 characters, quota/cooldown apply); action=feedback needs verdict and reason. Archive/unpin only on explicit user request. Default action=update.', {
        ...parameters,
        id: optional(parameters.id),
        ids: { type: 'array', items: { type: 'string' }, description: 'Archive only: 1-64 memory ids; do not combine with id.' },
        action: { type: 'string', enum: ['update', 'archive', 'unpin', 'feedback'], default: 'update' },
        reason: { type: 'string', description: 'Required for unpin or feedback; cite actual evidence, never infer it from silence.' },
        verdict: { type: 'string', enum: ['confirm', 'deny', 'irrelevant'], description: 'feedback only.' },
        revision: { type: 'string', description: 'feedback only: optional content revision.' },
      }, (args, exec) => {
        const { action = 'update', ...rest } = args
        if (action !== 'archive' && rest.ids !== undefined) throw new Error('ids is supported only for archive')
        if (action === 'archive' && rest.id !== undefined && rest.ids !== undefined) throw new Error('send either id or ids, not both')
        if (action !== 'archive' && rest.id === undefined) throw new Error('id is required')
        if (action === 'archive' && rest.id === undefined && rest.ids === undefined) throw new Error('id or ids is required')
        const target = { update: name, archive: 'memu_private_archive', unpin: 'memu_private_unpin', feedback: 'memu_private_feedback' }[action]
        if (!target) throw new Error('unsupported update action')
        return invoke(target, rest, exec)
      }, options]
    }
    return spec
  })
}

// Translate saved guides as well as defaults, so existing overrides remain usable.
export function compactToolGuide(text) {
  const aliases = {
    memu_private_remember_batch: 'memu_private_remember(items=[...])',
    memu_private_list: 'memu_private_recall(action=list)',
    memu_global_list: 'memu_global_recall(action=list)',
    memu_private_archive: 'memu_private_update(action=archive)',
    memu_private_unpin: 'memu_private_update(action=unpin)',
    memu_private_feedback: 'memu_private_update(action=feedback)',
  }
  return String(text || '').replace(/\bmemu_(?:private_remember_batch|private_list|global_list|private_archive|private_unpin|private_feedback)\b/g,
    name => aliases[name])
}
