// Host tool guard hook adapters.
//
// Modern hosts expose an async `tools/pre-execute` waterfall through `ctx.on`;
// older supported hosts expose the synchronous `ctx.tools.guard(handler)` fallback.
// Probe public shapes only; registration failures propagate so callers can log
// their own fail-open diagnostics.

export function hasPreExecuteGuard(ctx) {
  return Boolean(ctx && typeof ctx.on === 'function')
}

export function hasToolGuard(ctx) {
  return Boolean(ctx?.tools && typeof ctx.tools.guard === 'function')
}

/**
 * Register a `tools/pre-execute` waterfall handler.
 * Returns the host disposer when it exposes one, otherwise null.
 */
export function registerPreExecuteGuard(ctx, handler) {
  if (!hasPreExecuteGuard(ctx) || typeof handler !== 'function') return null
  const dispose = ctx.on('tools/pre-execute', handler)
  return typeof dispose === 'function' ? dispose : null
}

/**
 * Register a synchronous `tools.guard` handler.
 * Returns the host disposer when it exposes one, otherwise null.
 */
export function registerToolGuard(ctx, handler) {
  if (!hasToolGuard(ctx) || typeof handler !== 'function') return null
  const dispose = ctx.tools.guard(handler)
  return typeof dispose === 'function' ? dispose : null
}
