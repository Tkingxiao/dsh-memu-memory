import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { GRAPH_ROUTE_DEPENDENCIES } from '../lib/application/routes/dependencies/graph.js'
import { LEXICON_ROUTE_DEPENDENCIES } from '../lib/application/routes/dependencies/lexicon.js'
import { LIBRARY_ROUTE_DEPENDENCIES } from '../lib/application/routes/dependencies/library.js'
import { MAINTENANCE_ROUTE_DEPENDENCIES } from '../lib/application/routes/dependencies/maintenance.js'
import { MEMORY_ROUTE_DEPENDENCIES } from '../lib/application/routes/dependencies/memory.js'
import { REVIEW_ROUTE_DEPENDENCIES } from '../lib/application/routes/dependencies/review.js'
import { SESSION_ROUTE_DEPENDENCIES } from '../lib/application/routes/dependencies/session.js'
import { SETTINGS_ROUTE_DEPENDENCIES } from '../lib/application/routes/dependencies/settings.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROUTES_DIR = path.join(HERE, '..', 'lib', 'application', 'routes')
const DOMAINS = [
  ['graph', 'graph-routes.js', 'GRAPH_ROUTE_DEPENDENCIES', GRAPH_ROUTE_DEPENDENCIES],
  ['lexicon', 'lexicon-routes.js', 'LEXICON_ROUTE_DEPENDENCIES', LEXICON_ROUTE_DEPENDENCIES],
  ['library', 'library-routes.js', 'LIBRARY_ROUTE_DEPENDENCIES', LIBRARY_ROUTE_DEPENDENCIES],
  ['maintenance', 'maintenance-routes.js', 'MAINTENANCE_ROUTE_DEPENDENCIES', MAINTENANCE_ROUTE_DEPENDENCIES],
  ['memory', 'memory-routes.js', 'MEMORY_ROUTE_DEPENDENCIES', MEMORY_ROUTE_DEPENDENCIES],
  ['review', 'review-routes.js', 'REVIEW_ROUTE_DEPENDENCIES', REVIEW_ROUTE_DEPENDENCIES],
  ['session', 'session-routes.js', 'SESSION_ROUTE_DEPENDENCIES', SESSION_ROUTE_DEPENDENCIES],
  ['settings', 'settings-routes.js', 'SETTINGS_ROUTE_DEPENDENCIES', SETTINGS_ROUTE_DEPENDENCIES],
]

test('each RPC domain consumes only its own frozen dependency object', () => {
  for (const [domain, routeFile, symbol, dependencies] of DOMAINS) {
    const source = fs.readFileSync(path.join(ROUTES_DIR, routeFile), 'utf8')
    assert.match(source, new RegExp(`import \\{ ${symbol} \\} from '\\.\\/dependencies\\/${domain}\\.js'`))
    assert.doesNotMatch(source, /RPC_ROUTE_DEPENDENCIES/)
    assert.equal(Object.isFrozen(dependencies), true, `${domain} dependencies must be frozen`)

    const match = source.match(new RegExp(`const \\{([^}]+)\\} = ${symbol}`))
    assert.ok(match, `${routeFile} must destructure its domain dependencies`)
    const destructured = match[1].split(',').map((name) => name.trim()).filter(Boolean).sort()
    assert.deepEqual(destructured, Object.keys(dependencies).sort(),
      `${domain} dependency object must exactly match ${routeFile}`)
  }
})

test('route and dependency modules keep file and process IO outside the routing layer', () => {
  const files = [
    path.join(ROUTES_DIR, 'index.js'),
    path.join(ROUTES_DIR, 'dependencies.js'),
    ...fs.readdirSync(ROUTES_DIR).filter((name) => name.endsWith('-routes.js')).map((name) => path.join(ROUTES_DIR, name)),
    ...fs.readdirSync(path.join(ROUTES_DIR, 'dependencies')).map((name) => path.join(ROUTES_DIR, 'dependencies', name)),
  ]
  const prohibited = [
    /(?:from\s+|import\s*\(\s*)['"](?:node:)?(?:fs|fs\/promises|child_process)['"]/,
    /\bwriteJson\b/,
    /\b(?:writeFile|writeFileSync|appendFile|appendFileSync)\b/,
  ]
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8')
    for (const pattern of prohibited) {
      assert.doesNotMatch(source, pattern, `${path.relative(ROUTES_DIR, file)} crosses the routing IO boundary`)
    }
  }
})

test('legacy route dependencies barrel is compatibility-only', () => {
  const source = fs.readFileSync(path.join(ROUTES_DIR, 'dependencies.js'), 'utf8')
  assert.match(source, /export \{ rejectLibraryRoute, rpcErrorMessage \} from '\.\/dependencies\/shared\.js'/)
  assert.doesNotMatch(source, /RPC_ROUTE_DEPENDENCIES|Object\.freeze\(/)
  assert.equal(DOMAINS.every(([, , , dependencies]) => Object.keys(dependencies).length < 100), true)
})
