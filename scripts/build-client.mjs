import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SRC_DIR = path.join(ROOT, 'lib', 'client-src')
const TARGET = path.join(ROOT, 'lib', 'client.js')

// Stable emission order for independent branches (DFS visits dependencies first).
const PREFERRED_ORDER = [
  'constants.js',
  'sync.js',
  'i18n.js',
  'theme.js',
  'rpc.js',
  'ui-primitives.js',
  'legacy-runtime.js',
  'session-scope.js',
  'memory-browser.js',
  'graph.js',
  'graph/',
  'entity-review.js',
  'review/',
  'memory-wall.js',
  'wall/',
  'lexicon.js',
  'lexicon/',
  'settings-page.js',
  'settings/',
  'sidebar.js',
  'sidebar/',
  'new-session-gate.js',
  'entry.js',
]

const EXPORT_BLOCK_RE = /^[ \t]*export\s*\{([^}]+)\}[ \t]*;?[ \t]*\r?\n?/gm
const INLINE_EXPORT_RE = /^export (async function|function|const|let|class)\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm
const TOP_DECL_RE = /^(?:async function|function|const|let|class)\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm

const crlf = (text) => String(text).replace(/\r?\n/g, '\r\n')

function listModuleFiles(dir = SRC_DIR, prefix = '') {
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) out.push(...listModuleFiles(path.join(dir, entry.name), rel))
    else if (entry.name.endsWith('.js') && rel !== 'react.js') out.push(rel)
  }
  return out
}

function orderRank(rel) {
  for (let i = 0; i < PREFERRED_ORDER.length; i++) {
    const key = PREFERRED_ORDER[i]
    if (rel === key || (key.endsWith('/') && rel.startsWith(key))) return i
  }
  return PREFERRED_ORDER.length
}

function parseModule(rel, source) {
  const text = String(source).replace(/\r\n/g, '\n')
  const exports = new Set()
  const imports = []
  let body = text
  for (const match of body.matchAll(INLINE_EXPORT_RE)) exports.add(match[2])
  body = body.replace(INLINE_EXPORT_RE, '$1 $2')

  const cleaned = []
  for (const line of body.split('\n')) {
    const re = /^[ \t]*export\s*\{([^}]+)\}\s*from\s*['"](\.[^'"]+)['"][ \t]*;?[ \t]*$/.exec(line)
    if (re) {
      const from = path.posix.normalize(path.posix.join(path.posix.dirname(rel), re[2]))
      const names = re[1].split(',').map((name) => name.trim()).filter(Boolean)
      if (!names.length || names.some((name) => !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name))) {
        throw new Error(`${rel}: unsupported re-export names: ${re[1].trim()}`)
      }
      imports.push({ from, names })
      for (const name of names) exports.add(name)
      continue
    }
    const im = /^[ \t]*import\s*\{([^}]+)\}\s*from\s*['"](\.[^'"]+)['"][ \t]*;?[ \t]*$/.exec(line)
    if (im) {
      const from = path.posix.normalize(path.posix.join(path.posix.dirname(rel), im[2]))
      const names = im[1].split(',').map((name) => name.trim()).filter(Boolean)
      if (!names.length || names.some((name) => !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name))) {
        throw new Error(`${rel}: unsupported import names: ${im[1].trim()}`)
      }
      imports.push({ from, names })
      continue
    }
    if (/^[ \t]*import\b/.test(line)) {
      throw new Error(`${rel}: only named relative imports (import { a, b } from './x.js') are supported`)
    }
    cleaned.push(line)
  }
  body = cleaned.join('\n')

  for (const match of body.matchAll(EXPORT_BLOCK_RE)) {
    for (const name of match[1].split(',').map((item) => item.trim()).filter(Boolean)) {
      if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)) throw new Error(`${rel}: unsupported export name ${name}`)
      exports.add(name)
    }
  }
  body = body.replace(EXPORT_BLOCK_RE, '')
  if (/^[ \t]*export(?=[\s{])/m.test(body)) {
    throw new Error(`${rel}: use trailing export { ... } or export function/const declarations`)
  }
  body = body.replace(/^\n+/, '').replace(/\n+$/, '')

  const topLevel = new Set()
  for (const match of body.matchAll(TOP_DECL_RE)) topLevel.add(match[1])
  for (const name of exports) {
    const imported = imports.some((imp) => imp.names.includes(name))
    if (!topLevel.has(name) && !imported) throw new Error(`${rel}: exports '${name}' which is neither declared nor re-exported here`)
  }
  return { rel, body, imports, exports, topLevel }
}

function maskNonCode(text) {
  let out = '', i = 0
  while (i < text.length) {
    const ch = text[i]
    if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') { out += ' '; i++ }
      continue
    }
    if (ch === '/' && text[i + 1] === '*') {
      out += '  '; i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        out += text[i] === '\n' ? '\n' : ' '; i++
      }
      out += '  '; i += 2
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch
      out += ' '; i++
      while (i < text.length) {
        if (text[i] === '\\') { out += '  '; i += 2; continue }
        if (q === '`' && text[i] === '$' && text[i + 1] === '{') {
          out += '${'; i += 2
          let d = 1
          while (i < text.length && d > 0) {
            if (text[i] === '{') d++
            else if (text[i] === '}') d--
            out += text[i]; i++
          }
          continue
        }
        if (text[i] === q) { out += ' '; i++; break }
        out += text[i] === '\n' ? '\n' : ' '; i++
      }
      continue
    }
    out += ch; i++
  }
  return out
}

export function buildClientBundle() {
  const files = listModuleFiles().sort((a, b) => orderRank(a) - orderRank(b) || a.localeCompare(b))
  if (!files.includes('entry.js')) throw new Error('lib/client-src/entry.js is required')

  const parsed = new Map(files.map((rel) => [rel, parseModule(rel, fs.readFileSync(path.join(SRC_DIR, rel), 'utf8'))]))
  parsed.set('react.js', {
    rel: 'react.js', body: '', imports: [], exports: new Set(['React']), topLevel: new Set(['React']),
  })

  const symbolOwner = new Map()
  for (const [rel, mod] of parsed) {
    for (const sym of mod.topLevel) {
      if (symbolOwner.has(sym) && sym !== 'React') {
        throw new Error(`duplicate top-level symbol ${sym} in ${rel} and ${symbolOwner.get(sym)}`)
      }
      symbolOwner.set(sym, rel)
    }
  }
  symbolOwner.set('React', 'react.js')

  for (const rel of files) {
    const mod = parsed.get(rel)
    const importedNames = new Set()
    for (const imp of mod.imports) {
      const target = parsed.get(imp.from)
      if (!target) throw new Error(`${rel}: imports unknown module ${imp.from}`)
      for (const name of imp.names) {
        if (!target.exports.has(name)) throw new Error(`${rel}: ${imp.from} does not export ${name}`)
        importedNames.add(name)
      }
    }
    const code = maskNonCode(mod.body)
    for (const m of code.matchAll(/(?<![.\w$])([A-Za-z_$][A-Za-z0-9_$]*)/g)) {
      const owner = symbolOwner.get(m[1])
      if (!owner || owner === rel) continue
      if (importedNames.has(m[1]) || mod.topLevel.has(m[1])) continue
      const rest = code.slice(m.index + m[1].length)
      if (/^\s*:/.test(rest)) continue
      const localShadow = new RegExp(`[,({\\s]${m[1].replace(/[$]/g, '\\$')}\\s*[=,):]`).test(code)
      if (!localShadow) {
        throw new Error(`${rel}: references '${m[1]}' from ${owner} without importing it`)
      }
    }
  }

  const ordered = []
  const state = new Map()
  const visit = (rel, stack) => {
    if (state.get(rel) === 2) return
    if (state.get(rel) === 1) throw new Error(`import cycle: ${[...stack, rel].join(' -> ')}`)
    state.set(rel, 1)
    const deps = [...new Set(parsed.get(rel).imports.map((imp) => imp.from))]
      .sort((a, b) => orderRank(a) - orderRank(b) || a.localeCompare(b))
    for (const dep of deps) {
      if (dep !== 'react.js') visit(dep, [...stack, rel])
    }
    state.set(rel, 2)
    if (rel !== 'react.js') ordered.push(rel)
  }
  for (const rel of files) visit(rel, [])

  const bodies = ordered.map((rel) => parsed.get(rel).body.split('\n').map((line) => (line ? '    ' + line : '')).join('\n'))
  const bundle = [
    'window.__ModuleLoader__.load({',
    "  id: 'dsh-memu-memory',",
    '  factory: (require) => {',
    "    const React = require('react')",
    '    const module = { exports: {} }',
    '    const exports = module.exports',
    '',
    ...bodies.flatMap((body) => [body, '']),
    '    exports.name = name',
    '    exports.mountStandalone = mountStandalone',
    '    exports.inject = inject',
    '    exports.apply = apply',
    '    return module.exports',
    '  },',
    '})',
    '',
  ].join('\n')
  return crlf(bundle)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const output = buildClientBundle()
  if (process.argv.includes('--check')) {
    if (!fs.existsSync(TARGET) || fs.readFileSync(TARGET, 'utf8') !== output) {
      console.error('lib/client.js does not match lib/client-src — run `npm run build:client`')
      process.exit(1)
    }
    console.log('client bundle ok')
  } else {
    fs.writeFileSync(TARGET, output, 'utf8')
    console.log('built lib/client.js (' + output.split('\r\n').length + ' lines)')
  }
}
