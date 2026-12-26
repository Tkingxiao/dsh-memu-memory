// 设置面单一真源全覆盖守卫（M2 收敛）：防止 settings-schema.js / DEFAULT_SETTINGS / 路由层 allowlist 漂移。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_SETTINGS } from '../lib/state.js'
import {
  SETTINGS_SCHEMA,
  SETTINGS_ENUMS,
  SETTINGS_ALLOWED_KEYS,
  SETTINGS_RESETTABLE_KEYS,
  CORE_SETTING_KEYS,
  ADVANCED_SETTING_KEYS,
  REMOVED_LEGACY_SETTING_KEYS,
} from '../lib/settings-schema.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const routeDependencies = fs.readFileSync(path.join(HERE, '..', 'lib', 'application', 'routes', 'dependencies', 'session.js'), 'utf8')
const sessionRoutes = fs.readFileSync(path.join(HERE, '..', 'lib', 'application', 'routes', 'session-routes.js'), 'utf8')

// 有意不走通用 setSettings 的枚举键（专用 RPC 路径，自带校验）：
//   vectorSource → setEmbeddingSource（memu-config.js，切源有副作用需专门处理，
//   源值校验在专用函数内：local|api，'remote'→'api' 归一化）。
const SET_WHITELIST_EXCEPTIONS = new Set(['vectorSource', 'memoryMode'])

test('SETTINGS_SCHEMA 与 DEFAULT_SETTINGS 严格 1:1 一致且移除废开关 allowWorkerAssertion', () => {
  const schemaKeys = Object.keys(SETTINGS_SCHEMA).sort()
  const defaultKeys = Object.keys(DEFAULT_SETTINGS).sort()
  assert.deepEqual(defaultKeys, schemaKeys)
  assert.equal(schemaKeys.length, 109)
  assert.equal(Object.hasOwn(SETTINGS_SCHEMA, 'allowWorkerAssertion'), false)
  assert.ok(REMOVED_LEGACY_SETTING_KEYS.includes('allowWorkerAssertion'))
})

test('core / advanced 分层互斥且完整覆盖全部设置键', () => {
  const coreSet = new Set(CORE_SETTING_KEYS)
  const advSet = new Set(ADVANCED_SETTING_KEYS)
  for (const key of CORE_SETTING_KEYS) {
    assert.equal(advSet.has(key), false, `${key} cannot be both core and advanced`)
  }
  assert.equal(coreSet.size + advSet.size, Object.keys(SETTINGS_SCHEMA).length)
  assert.deepEqual([...coreSet, ...advSet].sort(), Object.keys(SETTINGS_SCHEMA).sort())
})

test('enums 表的每个键都在 SETTINGS_ALLOWED_KEYS 里且默认值合法', () => {
  const enumKeys = Object.keys(SETTINGS_ENUMS)
  assert.ok(enumKeys.length >= 10)
  const missing = enumKeys.filter((k) => !SETTINGS_ALLOWED_KEYS.has(k) && !SET_WHITELIST_EXCEPTIONS.has(k))
  assert.deepEqual(missing, [], `以下枚举键缺出 SETTINGS_ALLOWED_KEYS：${missing.join(', ')}`)
  const problems = []
  for (const [key, values] of Object.entries(SETTINGS_ENUMS)) {
    const def = DEFAULT_SETTINGS[key]
    if (!values.includes(def)) problems.push(`${key}: 默认 '${def}' 不在枚举 [${values.join(', ')}] 里`)
  }
  assert.deepEqual(problems, [], `默认值越界：\n${problems.join('\n')}`)
})

test('SETTINGS_RESETTABLE_KEYS 每个键都有 DEFAULT_SETTINGS 默认值，且包含回归锚点', () => {
  const missing = SETTINGS_RESETTABLE_KEYS.filter((k) => !(k in DEFAULT_SETTINGS))
  assert.deepEqual(missing, [], `以下 reset 键缺默认值：${missing.join(', ')}`)
  const resetSet = new Set(SETTINGS_RESETTABLE_KEYS)
  for (const key of ['consolidationRunner', 'consolidationTurnLog', 'consolidationTurnLogTools']) {
    assert.ok(resetSet.has(key), `${key} 缺出 SETTINGS_RESETTABLE_KEYS`)
    assert.ok(SETTINGS_ALLOWED_KEYS.has(key), `${key} 缺出 SETTINGS_ALLOWED_KEYS`)
  }
})

test('session routes 的 setSettings 与 resetSettings 直接消费 settings-schema 单一真源', () => {
  assert.match(routeDependencies, /import\s*\{[^}]*\bSETTINGS_ALLOWED_KEYS\b[^}]*\}\s*from\s*'\.\.\/\.\.\/\.\.\/settings-schema\.js'/)
  assert.match(routeDependencies, /import\s*\{[^}]*\bSETTINGS_RESETTABLE_KEYS\b[^}]*\}\s*from\s*'\.\.\/\.\.\/\.\.\/settings-schema\.js'/)
  const resetStart = sessionRoutes.indexOf('async resetSettings(')
  const setStart = sessionRoutes.indexOf('async setSettings(')
  assert.ok(resetStart > 0 && setStart > resetStart)
  const resetBlock = sessionRoutes.slice(resetStart, setStart)
  const setBlock = sessionRoutes.slice(setStart, sessionRoutes.indexOf('async applyRpProfile(', setStart))
  assert.match(resetBlock, /\bSETTINGS_RESETTABLE_KEYS\b/)
  assert.match(setBlock, /\bSETTINGS_ALLOWED_KEYS\b/)
  assert.doesNotMatch(setBlock, /new Set\(\[/)
})
