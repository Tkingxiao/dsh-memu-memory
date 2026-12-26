const CONTEXT_SCOPE_FIELDS = ['channelId', 'characterId', 'worldId', 'branchId']

function normalizeScopeContext(memoryContext, t) {
  const context = { ...memoryContext }
  for (const key of CONTEXT_SCOPE_FIELDS) {
    const value = String(memoryContext[key] || '')
    if (value.length > 128 || /[\u0000-\u001f]/.test(value)) throw new Error(t('contextInvalid'))
    context[key] = value.trim()
  }
  return context
}

export {
  CONTEXT_SCOPE_FIELDS,
  normalizeScopeContext,
}
