import fs from 'node:fs'
import path from 'node:path'
import { registerHooks, createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const installation = process.env.DSH_FISH_SMOKE_INSTALLATION
if (!installation) throw new Error('DSH_FISH_SMOKE_INSTALLATION is required')
const anchors = [path.join(installation, 'node_modules/@deepseek-ai/dsh/package.json'), new URL('../package.json', import.meta.url)]
  .map(file => createRequire(fs.realpathSync(file)))
const resolving = new Set()
registerHooks({ resolve(specifier, context, next) {
  try { return next(specifier, context) } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || specifier.startsWith('.') || specifier.includes(':') || resolving.has(specifier)) throw error
    resolving.add(specifier)
    try {
      for (const anchor of anchors) {
        try { return next(pathToFileURL(anchor.resolve(specifier)).href, context) } catch {}
      }
      throw error
    } finally { resolving.delete(specifier) }
  }
} })
