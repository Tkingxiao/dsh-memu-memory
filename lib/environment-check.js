/**
 * 环境自检与修复入口（启动自检 + 设置页"诊断"里的手动入口共用）。
 *
 * 为什么要把这件事单独做成一个模块：2026-11-21 那次故障里，三个坏掉的东西
 * （向量 profile 摘要、runtimeDir 指向已删除目录、遗留 0 字节锁文件）全都只表现成
 * "召回降级"或"整理没跑"，插件自己既不检查也不报告，只能靠人去翻 node_modules 源码。
 * 这里把"插件跑得起来需要哪些前提"写成可枚举的检查项，每项都带 level / 证据 / 修复动作，
 * 让启动路径能自动修掉安全的部分、把危险的留给设置页按钮。
 *
 * 设计约束：
 * - 检查必须只读、快、绝不抛错：它跑在启动路径上，任何一项失败都只是"这一项不健康"。
 * - 修复必须显式确认（`confirmed === true`）才联网或改 profile；启动路径只自动跑
 *   SAFE_REPAIRS 里的动作（释放遗弃锁 / 重签摘要 / 重指 runtime 目录）。
 * - 修复过程本身失败也是诊断（recordRepair 负责落盘），不能静默。
 */
import fs from 'node:fs'
import path from 'node:path'
import { dataDir, scanMemoryLocks, releaseStaleLocks, readFailuresUnder } from './paths.js'
import { ensureEngine, ENGINE_VERSION, probeBuiltinSqlite } from './builtin-engine.js'
import { getSettings, getMemoryBackend, effectiveVectorRoute, backupDatabases, listLibraries, loadPrivateIndex, isInternalSessionBinding } from './state.js'
import { planAllRepairs, applyRepairGroups } from './entity-repair.js'
import {
  activeProfile, requestedProfile, resignVectorProfile, repointVectorRuntimeDir,
  runtimeDirCandidates, vectorActiveFile, VECTOR_ERROR_CODES,
  readVectorState, resolveVectorPath, resolveCatalogEntry, assertProfileVerified,
  manifestDigest, manifestDigestAccepted, manifestDrift,
} from './vector-profile.js'
import { hasEmbeddingRuntimePackages, installLocalVectorRuntime, downloadLocalVectorModel } from './local-vector-service.js'
import { embeddingWorkerManager } from './local-embedding-manager.js'
import { recordRepair, recordDiagnostic, recordErrorDiagnostic, listDiagnostics, diagnosticStats } from './diagnostics.js'
import { diagnosticText, diagnosticValue, diagnosticDetail, diagnosticGraphAdjacency, diagnosticError, diagnosticPolicy, diagnosticRuntime, diagnosticRef } from './diagnostic-context.js'
import { graphAdjacencyDiagnostics } from './graph-adjacency-index.js'

// 启动路径可以自己跑的修复：都不联网、都不改变制品身份，最坏情况只是白跑一次。
export const SAFE_REPAIRS = Object.freeze(['release-stale-locks', 'resign-vector-profile', 'repoint-runtime-dir'])

// 需要人点按钮（联网下载 / 重算全部向量 / 动引擎目录 / 改实体图）的修复。
export const MANUAL_REPAIRS = Object.freeze(['reinstall-runtime', 'reinstall-model', 'rebuild-vector-index', 'reinstall-engine', 'merge-entity-fragments'])

export const REPAIR_LABELS = Object.freeze({
  'release-stale-locks': '释放遗留锁文件',
  'resign-vector-profile': '重签向量 profile 摘要',
  'repoint-runtime-dir': '重指向量运行时目录',
  'reinstall-runtime': '重新安装向量运行时',
  'reinstall-model': '重新下载向量模型',
  'rebuild-vector-index': '重建向量索引',
  'reinstall-engine': '重新安装 MemU 引擎',
  'merge-entity-fragments': '合并可证明的实体名字碎片',
})

const MODEL_REQUIRED_FILES = ['config.json', 'tokenizer.json']
const metadataVersion = value => typeof value === 'string' && /^v?\d[0-9A-Za-z.+-]{0,79}$/.test(value) ? value : null
const finiteCount = value => Number.isFinite(value) && value >= 0 ? value : 0
const failure = (code, message) => diagnosticError(Object.assign(new Error(message), { code }))

function readSmallText(file, maxBytes = 128 * 1024) {
  const stat = fs.statSync(file)
  if (!stat.isFile() || stat.size > maxBytes) throw Object.assign(new Error('diagnostic metadata exceeds the read limit'), { code: 'MEMU_METADATA_READ_LIMIT' })
  return fs.readFileSync(file, 'utf8')
}

function installedEngineMetadata(venv) {
  let pythonVersion = null, distributionVersion = null, error = null
  try {
    const config = readSmallText(path.join(venv, 'pyvenv.cfg'))
    pythonVersion = metadataVersion(config.match(/^version\s*=\s*([^\r\n]+)$/mi)?.[1]?.trim())
  } catch (caught) { if (caught?.code !== 'ENOENT') error = diagnosticError(caught) }
  const sites = [path.join(venv, 'Lib', 'site-packages')]
  try {
    const entries = fs.readdirSync(path.join(venv, 'lib'), { withFileTypes: true })
    for (const entry of entries.filter(entry => entry.isDirectory() && /^python\d+\.\d+$/.test(entry.name)).slice(0, 4)) sites.push(path.join(venv, 'lib', entry.name, 'site-packages'))
  } catch (caught) { if (caught?.code !== 'ENOENT') error ||= diagnosticError(caught) }
  let distributions = 0
  for (const site of sites) {
    try {
      const entries = fs.readdirSync(site, { withFileTypes: true }).filter(entry => entry.isDirectory() && /^memu_cli-[A-Za-z0-9.+-]+\.dist-info$/i.test(entry.name)).slice(0, 8)
      for (const entry of entries) {
        const metadata = readSmallText(path.join(site, entry.name, 'METADATA'))
        if (!/^Name:\s*memu-cli\s*$/mi.test(metadata)) continue
        distributions++
        distributionVersion ||= metadataVersion(metadata.match(/^Version:\s*([^\r\n]+)$/mi)?.[1]?.trim())
      }
    } catch (caught) { if (caught?.code !== 'ENOENT') error ||= diagnosticError(caught) }
  }
  return { python: { version: pythonVersion, source: 'current venv/pyvenv.cfg' },
    distribution: { name: 'memu-cli', version: distributionVersion, entries: distributions, source: 'current venv site-packages/memu_cli-*.dist-info/METADATA' },
    execution: 'unknown', error }
}

function readDiagnosticJson(file, maxBytes = 16 * 1024 * 1024) {
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile() || stat.size > maxBytes) throw Object.assign(new Error('diagnostic metadata exceeds the read limit'), { code: 'MEMU_METADATA_READ_LIMIT' })
    const value = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw Object.assign(new Error('invalid JSON metadata object'), { code: 'MEMU_METADATA_INVALID' })
    return { status: 'observed', value }
  } catch (error) {
    if (error?.code === 'ENOENT') return { status: 'absent', value: null }
    return { status: 'error', value: null, error: diagnosticError(error) }
  }
}

/** Builtin node:sqlite + FTS5 status; still surfaces corrupt legacy engine metadata if present. */
export function readEngineDiagnosticState() {
  const currentRead = readDiagnosticJson(path.join(dataDir(), 'engine', 'current.json'), 256 * 1024)
  const stateRead = readDiagnosticJson(path.join(dataDir(), 'engine', 'state.json'), 256 * 1024)
  const current = currentRead.value
  const state = stateRead.value
  const validLegacy = Boolean(current && typeof current.python === 'string' && path.isAbsolute(current.python) && typeof current.venv === 'string' && path.isAbsolute(current.venv))
  const legacyCorrupt = currentRead.error || stateRead.error || (current && !validLegacy ? diagnosticError(Object.assign(new Error('invalid engine metadata'), { code: 'ENGINE_METADATA_INVALID' })) : null)
  const probe = probeBuiltinSqlite()
  if (legacyCorrupt) {
    return {
      status: 'error',
      version: metadataVersion(current?.version),
      source: 'builtin node:sqlite + legacy engine metadata check',
      recommendedVersion: ENGINE_VERSION,
      current: validLegacy ? { version: metadataVersion(current.version), python: diagnosticText(current.python), executableExists: false } : null,
      installed: validLegacy ? installedEngineMetadata(current.venv) : null,
      install: { status: 'error', step: null, error: legacyCorrupt },
      error: legacyCorrupt,
    }
  }
  return {
    status: probe.ok ? 'ready' : 'error',
    version: ENGINE_VERSION,
    source: 'builtin node:sqlite + FTS5 (no Python venv required)',
    recommendedVersion: ENGINE_VERSION,
    current: probe.ok ? { version: ENGINE_VERSION, python: diagnosticText(process.execPath), executableExists: true, sqliteVersion: probe.sqliteVersion, fts5: probe.fts5 } : null,
    installed: probe.ok ? { python: { version: process.versions.node, source: 'process.versions.node' }, distribution: { name: ENGINE_VERSION, version: probe.sqliteVersion, entries: 1, source: 'node:sqlite' }, execution: 'builtin', error: null } : null,
    install: { status: probe.ok ? 'ready' : 'error', step: probe.ok ? 'ready' : 'probe-failed', error: probe.ok ? null : failure('ENGINE_MISSING', probe.error || 'node:sqlite probe failed') },
    error: probe.ok ? null : failure('ENGINE_MISSING', probe.error || 'node:sqlite probe failed'),
  }
}

function item(id, level, title, extra = {}) {
  const policy = diagnosticPolicy(extra.code || '', id.startsWith('vector') ? 'vector' : id === 'engine' ? 'engine' : 'plugin')
  return { id, level, ok: level === 'ok' || level === 'skipped', title: diagnosticText(title), detail: '', hint: '', repair: null, auto: false, manual: false,
    ...extra, ...(extra.detail ? { detail: diagnosticText(extra.detail) } : {}), ...(extra.hint ? { hint: diagnosticText(extra.hint) } : {}),
    layer: policy.layer, retry: policy.retry, action: extra.hint ? diagnosticText(extra.hint) : policy.action,
  }
}

/** dataDir 可写：连自检结果都落不了盘的时候，别的检查也没有意义。 */
function checkDataDir(items) {
  try {
    const dir = dataDir()
    // A diagnostic read must not create a home or a transient file inside it.
    let parent = dir
    while (!fs.existsSync(parent) && path.dirname(parent) !== parent) parent = path.dirname(parent)
    fs.accessSync(parent, fs.constants.R_OK | fs.constants.W_OK)
    items.push(item('data-dir', 'ok', '数据目录权限可读可写（未执行写探针）', { detail: diagnosticText(dir) }))
    return true
  } catch (error) {
    const shaped = diagnosticError(error)
    items.push(item('data-dir', 'error', '数据目录不可写', {
      code: 'STATE_DATA_ACCESS_FAILED', detail: shaped.message, error: shaped,
      hint: '检查磁盘权限/剩余空间；$DSH_HOME 指到只读位置时插件无法保存任何记忆。',
    }))
    recordErrorDiagnostic(error, { code: 'STATE_DATA_ACCESS_FAILED', source: 'environment-check', operation: 'data-dir', alert: false })
    return false
  }
}

/** 遗留锁：0 字节 / 进程已死 / 事务超龄，都算遗弃（判据在 paths.js 的 inspectLock）。 */
function checkLocks(items) {
  let scanned = []
  try { scanned = scanMemoryLocks({ root: dataDir() }) } catch (error) {
    const shaped = diagnosticError(error)
    items.push(item('locks', 'warn', '无法扫描锁文件', { code: 'STATE_LOCK_SCAN_FAILED', detail: shaped.message, error: shaped }))
    recordErrorDiagnostic(error, { code: 'STATE_LOCK_SCAN_FAILED', source: 'environment-check', operation: 'locks', alert: false })
    return
  }
  const stale = scanned.filter(lock => lock.stale)
  const held = scanned.filter(lock => !lock.stale)
  if (stale.length) {
    const sample = stale[0]
    items.push(item('locks', 'warn', `${stale.length} 个遗弃锁文件挡住了写入路径`, {
      detail: `${sample.rel}（原因 ${sample.reason || 'unknown'}${sample.owner == null ? '' : `，pid ${sample.owner}`}${sample.ageMs == null ? '' : `，已 ${Math.round(sample.ageMs / 1000)}s`}）`,
      hint: '持有它的进程已经不在，或内容是空的；释放后整理任务与写入才会恢复。',
      repair: 'release-stale-locks',
      auto: true,
      files: stale.map(lock => lock.rel),
    }))
  } else if (held.length) {
    items.push(item('locks', 'ok', `${held.length} 个锁正被占用（有活进程持有）`, { detail: held.map(lock => lock.rel).join('、') }))
  } else {
    items.push(item('locks', 'ok', '没有遗留锁文件'))
  }
}

function checkEngine(items) {
  let backend
  try { backend = getMemoryBackend() } catch (error) {
    recordErrorDiagnostic(error, { code: 'STATE_SETTINGS_READ_FAILED', source: 'environment-check', operation: 'engine-backend', alert: false })
    items.push(item('settings', 'error', '无法读取当前引擎路由', { code: 'STATE_SETTINGS_READ_FAILED', error: diagnosticError(error) }))
    backend = null
  }
  if (backend === 'agent') { items.push(item('engine', 'skipped', '本地 agent 模式不依赖 MemU 引擎')); return }
  const status = readEngineDiagnosticState()
  const layer = reportEngine(status, backend === 'api' ? 'managed-local' : 'unknown')
  if (status?.status === 'ready' && layer.status !== 'error') {
    items.push(item('engine', 'ok', `内置引擎就绪（${status.version || ENGINE_VERSION}）`, { detail: status.current?.sqliteVersion ? `node:sqlite ${status.current.sqliteVersion} + FTS5` : (status.current?.python || '') }))
    return
  }
  items.push(item('engine', 'error', `内置引擎不可用（${status?.status || 'unknown'}）`, {
    code: layer.code, error: layer.error, detail: layer.error?.message || '',
    hint: '需要 Node.js >= 22 并内置 node:sqlite 与 FTS5；或检查遗留 engine/current.json 元数据是否损坏。',
    repair: 'reinstall-engine',
    auto: false,
    manual: true,
  }))
}

function getSettingsSafe() {
  try { return getSettings() || {} } catch (error) {
    recordErrorDiagnostic(error, { code: 'STATE_SETTINGS_READ_FAILED', source: 'environment-check', operation: 'engine-backend', alert: false })
    return {}
  }
}

function vectorEnabled() {
  // The per-check guard reports real settings failures; false means disabled.
  return getMemoryBackend() === 'api' && getSettings().vectorSource === 'local'
}

/**
 * 向量 profile：指纹 / 摘要 / 落盘目录三件事一起看。
 * 摘要只"元数据漂移"时 profile 仍然可用（assertProfileVerified 已放宽），这里只在真的
 * 校验失败时报，避免自检本身制造噪音。
 */
function checkVectorProfile(items) {
  if (!vectorEnabled()) { items.push(item('vector-profile', 'skipped', '未启用本地向量召回')); return null }
  let profile = null
  try {
    profile = activeProfile()
  } catch (error) {
    const code = String(error?.code || '')
    if (code === VECTOR_ERROR_CODES.PROFILE_PENDING || code === VECTOR_ERROR_CODES.NOT_ACTIVE || code === VECTOR_ERROR_CODES.PROFILE_MISSING) {
      items.push(item('vector-profile', 'skipped', '还没有激活的向量代际（首次使用/未建库属正常）', { detail: code }))
      return null
    }
    const resignable = code === VECTOR_ERROR_CODES.PROFILE_MANIFEST_CHANGED || code === VECTOR_ERROR_CODES.PROFILE_UNKNOWN
    const shaped = diagnosticError(error)
    items.push(item('vector-profile', code ? 'error' : 'warn', `向量 profile 校验失败（${code || 'unknown'}）`, {
      code: shaped.code, detail: shaped.message, error: shaped,
      hint: resignable
        ? '制品清单只是元数据变了（镜像源、文案），重签摘要即可，已算好的向量不用重算。'
        : '制品身份变了或索引文件损坏，需要重建向量代际（会重算全部条目）。',
      repair: resignable ? 'resign-vector-profile' : 'rebuild-vector-index',
      auto: resignable,
      manual: true,
      changedFields: Array.isArray(error?.changedFields) ? error.changedFields : undefined,
    }))
    recordErrorDiagnostic(error, { source: 'environment-check', operation: 'vector-profile', alert: false })
    return null
  }
  if (!profile) { items.push(item('vector-profile', 'ok', '没有向量 profile')); return null }
  items.push(item('vector-profile', 'ok', `向量 profile 校验通过（${profile.catalogId}，generation ${profile.generation ?? '?'}）`, {
    detail: path.basename(String(vectorActiveFile())),
  }))

  // 运行时目录：profile 记的路径必须真的装着 onnxruntime-node。
  const runtimeDir = profile.runtimeDir || ''
  if (!hasEmbeddingRuntimePackages(runtimeDir)) {
    const candidates = (() => { try { return runtimeDirCandidates() } catch { return [] } })()
    items.push(item('vector-runtime', candidates.length ? 'warn' : 'error', candidates.length
      ? '向量运行时目录失效（本机已有可用目录）'
      : '向量运行时没有安装', {
      detail: runtimeDir ? `${runtimeDir} 里没有 onnxruntime-node` : 'profile 没有记录 runtimeDir',
      hint: candidates.length
        ? `把它重指到已有的运行时目录（${path.basename(candidates[0].dir)}）即可，不需要重新下载。`
        : '需要联网下载 pin 住的运行时制品（约 40MB）。',
      repair: candidates.length ? 'repoint-runtime-dir' : 'reinstall-runtime',
      auto: candidates.length > 0,
      manual: true,
    }))
  }
  const modelDir = profile.modelDir || ''
  const missing = MODEL_REQUIRED_FILES.filter(name => {
    try { return !fs.statSync(path.join(modelDir, name)).isFile() } catch { return true }
  })
  if (missing.length) {
    items.push(item('vector-model', 'error', '向量模型文件缺失', {
      detail: modelDir ? `${modelDir} 缺 ${missing.join('、')}` : 'profile 没有记录 modelDir',
      hint: '模型目录被清理或下载中断时需要重新下载；已算好的向量会失效。',
      repair: 'reinstall-model',
      manual: true,
    }))
  }
  return profile
}

function checkWorker(items) {
  let status = null
  try { status = embeddingWorkerManager().status() } catch (error) {
    const shaped = diagnosticError(error)
    items.push(item('vector-worker', 'warn', '无法读取嵌入 worker 状态', { code: 'LOCAL_VECTOR_STATUS_FAILED', detail: shaped.message, error: shaped }))
    recordErrorDiagnostic(error, { code: 'LOCAL_VECTOR_STATUS_FAILED', source: 'environment-check', operation: 'worker-status', alert: false })
  }
  if (!status) return
  if (status.tripped) {
    items.push(item('vector-worker', 'warn', '嵌入 worker 反复崩溃已被熔断', {
      detail: '本次会话内不再尝试拉起，召回退化为词法。',
      hint: '看完诊断里的 stderr 尾巴，修好原因后重启 DSH 即可恢复。',
    }))
    return
  }
  if (status.running) items.push(item('vector-worker', 'ok', '嵌入 worker 在运行'))
}

/**
 * 检查实体名称碎片及可用修复动作。
 *
 * 启动时的一次性修复只处理**可证明**的那一类（窗口重建 + 正文里出现过完整名）。剩下的是
 * "只是相似"：编辑距离 ≤2 或名字核重合——`顾清欢` 与 `顾清悦` 就是被编辑距离撞到一起的。
 * 这类绝不自动写：只在这里报数，按钮标"需确认"（MANUAL_REPAIRS），由人核对。
 */
function checkEntityFragments(items) {
  let plan = null
  try {
    plan = planAllRepairs({ loadPrivateIndex, listLibraries })
  } catch (error) {
    const shaped = diagnosticError(error)
    items.push(item('entity-fragments', 'warn', '实体碎片检查没跑成', {
      code: 'STATE_ENTITY_SCAN_FAILED', detail: shaped.message, error: shaped,
      hint: '检查是只读的；跑不成通常是某个库的实体档案读不出来。可以先跑 scripts/entity-dedupe.mjs 看细节。',
    }))
    recordErrorDiagnostic(error, { code: 'STATE_ENTITY_SCAN_FAILED', source: 'environment-check', operation: 'entity-fragments', alert: false })
    return
  }
  const similar = plan.similar
  const attested = plan.attested
  if (plan.failures.length) {
    for (const failure of plan.failures) {
      const failureError = Object.assign(new Error(String(failure.error)), failure.code ? { code: failure.code } : {})
      const shaped = diagnosticError(failureError)
      const libraryRef = diagnosticRef(failure.libraryId)
      const hint = '修好该库的档案后重新检查即可，其它库不受影响。'
      items.push(item('entity-fragments', 'warn', `某个库的碎片检查失败：${libraryRef}`, {
        code: 'STATE_ENTITY_SCAN_FAILED', detail: String(failure.error), error: shaped, hint,
      }))
      recordErrorDiagnostic(failureError, {
        code: 'STATE_ENTITY_SCAN_FAILED', source: 'environment-check', operation: 'entity-fragments',
        message: `实体碎片检查失败：${libraryRef}`, hint,
        context: { libraryId: failure.libraryId }, alert: false,
      })
    }
  }
  if (plan.partial || plan.deferred) {
    const incomplete = plan.plans.filter(entry => entry.partial || entry.deferred)
    const integrationOnly = plan.failures.length === 0 && incomplete.length > 0
      && incomplete.every(entry => entry.deferred && entry.reason === 'integration-not-ready')
    if (integrationOnly && !similar && !attested) {
      items.push(item('entity-fragments', 'ok', '实体碎片检查已顺延：集成托管库尚未激活或处于迁移冻结态', {
        detail: '待消费端完成连接授权/解除迁移冻结后会自动重新检查，本次不记失败。',
      }))
      return
    }
    if (!integrationOnly) {
      items.push(item('entity-fragments', 'warn', '实体碎片规划未完成，不能判定为干净', {
        code: 'ENTITY_REPAIR_DEFERRED', partial: true, deferred: true,
        totalEntities: plan.totalEntities, totalEntitiesExact: plan.totalEntitiesExact,
        scanned: plan.scanned, entityLimit: plan.entityLimit,
        detail: `已进入规划 ${plan.scanned} 个实体，已知实体总数 ${plan.totalEntities}；单库同步规划上限 ${plan.entityLimit}。未执行合并。`,
        hint: '请到「图管理」按批核对候选；大库或证据不完整时不会自动合并，未扫描不代表没有碎片。',
      }))
      return
    }
  }
  if (!similar && !attested) {
    const skipped = Array.isArray(plan.skipped) ? plan.skipped : []
    items.push(item('entity-fragments', 'ok', skipped.length
      ? `没有待确认的实体碎片候选（已跳过 ${skipped.length} 个关闭私有记忆的库）`
      : '没有待确认的实体碎片候选', skipped.length
      ? { detail: skipped.map(entry => `${diagnosticRef(entry.libraryId)}（${entry.reason}）`).join('、') }
      : {}))
    return
  }
  if (!similar) {
    items.push(item('entity-fragments', 'warn', `发现 ${attested} 组可证明的名字碎片，等启动自愈或手动合并`, {
      detail: '这些片段的每一次出现都在更长的名字里面，且那个长名字在正文里出现过。',
      hint: '升级到本版本后的第一次启动会自动合并（先备份）；不想等可以点下面的修复。',
      repair: 'merge-entity-fragments', manual: true,
    }))
    return
  }
  items.push(item('entity-fragments', 'warn', `发现 ${similar} 组实体只是名字相似，未自动合并`, {
    detail: attested ? `另有 ${attested} 组可证明的碎片。` : '相似不等于同一人：可能是两个不同的称呼。',
    hint: '请到关系图谱逐个核对候选再合并；批量按钮只处理可证明的那一类，不会按编辑距离替你决定谁是谁。',
    repair: 'merge-entity-fragments', manual: true,
  }))
}

/**
 * 跑一遍自检。
 * @param {{deep?: boolean}} options deep=true 时追加引擎元数据核对，不启动 Python。
 */
export function runEnvironmentCheck({ deep = false } = {}) {
  const items = []
  const writable = checkDataDir(items)
  if (writable) {
    const checked = (id, check) => {
      try { return check(items) } catch (error) {
        const shaped = diagnosticError(error)
        items.push(item(id, 'error', '环境检查失败', { code: 'MEMU_ENVIRONMENT_CHECK_FAILED', detail: shaped.message, error: shaped }))
        recordErrorDiagnostic(error, { code: 'MEMU_ENVIRONMENT_CHECK_FAILED', source: 'environment-check', operation: id, alert: false })
        return null
      }
    }
    checked('locks', checkLocks)
    checked('engine', checkEngine)
    const profile = checked('vector-profile', checkVectorProfile)
    checked('vector-worker', checkWorker)
    checked('entity-fragments', checkEntityFragments)
    if (deep && profile) {
      try {
        const status = readEngineDiagnosticState()
        items.push(item('engine-metadata', status.error ? 'warn' : 'ok', '引擎元数据已核对（未启动 Python）', { detail: status.error?.message || status.version || 'unknown' }))
      } catch (error) {
        items.push(item('engine-metadata', 'warn', '引擎元数据核对失败', { detail: diagnosticError(error).message }))
        recordErrorDiagnostic(error, { code: 'ENGINE_METADATA_READ_FAILED', source: 'environment-check', operation: 'engine-metadata', alert: false })
      }
    }
  }
  const counts = { ok: 0, warn: 0, error: 0, skipped: 0 }
  for (const entry of items) counts[entry.level] = (counts[entry.level] || 0) + 1
  const failed = items.filter(entry => entry.level === 'error' || entry.level === 'warn')
  const repairs = []
  for (const entry of failed) if (entry.repair && !repairs.includes(entry.repair)) repairs.push(entry.repair)
  return {
    checkedAt: new Date().toISOString(),
    ok: counts.error === 0,
    attention: failed.length > 0,
    items,
    counts,
    repairs,
    autoRepairs: failed.filter(entry => entry.repair && entry.auto).map(entry => entry.repair),
    manualRepairs: failed.filter(entry => entry.repair && entry.manual).map(entry => entry.repair),
    runtime: diagnosticRuntime(),
  }
}

function diagnosticLayer(status, source, evidence, code = null, error = null) {
  const policy = diagnosticPolicy(code || '', source)
  return { status, source, evidence, code, error, retry: policy.retry, action: policy.action }
}

function reportEngine(engine, route) {
  const required = route === 'lexical' ? false : ['managed-local', 'remote-api'].includes(route) ? true : null
  const integrityError = engine.error || engine.installed?.error
  const missing = ['absent', 'missing'].includes(engine.status)
  const error = integrityError || (required && missing ? failure('ENGINE_MISSING', 'builtin node:sqlite engine unavailable') : null)
  const status = error ? 'error' : engine.status === 'ready' ? 'observed' : required === false ? 'skipped' : 'unknown'
  const evidence = { ...engine, route, required, affectsCurrentRoute: error ? required : false,
    note: required === false ? 'The current lexical route does not use MemU; missing or failed optional installs do not affect it. Metadata corruption remains visible separately.'
      : required === true ? 'The current route uses the builtin node:sqlite + FTS5 engine directly (no Python venv required).'
        : 'The route could not be observed; builtin node:sqlite metadata is reported directly.',
  }
  return diagnosticLayer(status, 'engine', evidence, error?.code || null, error)
}

const PERSISTED_FAILURE_WINDOW_MS = 24 * 60 * 60_000

// 只有仍在重试窗口内（或没有时间戳的旧记录）的失败才参与当前健康判断；
// 很早以前留下的 lastSleepError 已经不会自动重试，不该永久把 workers 钉成 degraded。
function persistedFailureActive(binding, field, nowMs) {
  if (!binding?.[field]) return false
  if (field === 'lastSleepError') {
    const retryAt = Date.parse(binding.sleepRetryAt || '') || 0
    const frozenUntil = Date.parse(binding.sleepFrozenUntil || '') || 0
    if (frozenUntil > nowMs || retryAt > nowMs) return true
    const at = Date.parse(binding.lastSleepErrorAt || '') || 0
    if (at) return nowMs - at <= PERSISTED_FAILURE_WINDOW_MS
    if (retryAt) return nowMs - retryAt <= PERSISTED_FAILURE_WINDOW_MS
    return true
  }
  const at = Date.parse(binding[field + 'At'] || '') || 0
  return !at || nowMs - at <= PERSISTED_FAILURE_WINDOW_MS
}

function reportState(nowMs = Date.now()) {
  const snapshot = readDiagnosticJson(path.join(dataDir(), 'state.json'))
  if (snapshot.status !== 'observed') return { snapshot, evidence: { sessions: null, libraries: null, recentFailures: [] } }
  const state = snapshot.value
  if (['sessions', 'libraries', 'settings'].some(key => state[key] !== undefined && (!state[key] || typeof state[key] !== 'object' || Array.isArray(state[key])))) {
    return { snapshot: { status: 'error', error: diagnosticError(Object.assign(new Error('invalid JSON state shape'), { code: 'STATE_INVALID' })) }, evidence: { sessions: null, libraries: null, recentFailures: [] } }
  }
  const recentFailures = []
  let workerEpochs = 0
  let recallFailures = 0
  let consolidationFailures = 0, inboundFailures = 0, pausedConsolidations = 0
  for (const [sessionId, binding] of Object.entries(state.sessions || {})) {
    if (!binding || typeof binding !== 'object') continue
    // A deleted conversation or an orphaned internal worker cannot recover by
    // retrying; its stale last error must not pin the workers health forever.
    if (binding.sessionGone === true || isInternalSessionBinding(binding, sessionId)) continue
    if (binding.workerEpoch) workerEpochs++
    if (persistedFailureActive(binding, 'lastRecallError', nowMs)) recallFailures++
    if (persistedFailureActive(binding, 'lastSleepError', nowMs)) consolidationFailures++
    if (persistedFailureActive(binding, 'lastInboundError', nowMs)) inboundFailures++
    if (binding.consolidationToolPause?.until > Date.now()) pausedConsolidations++
    for (const [field, operation] of [['lastRecallError', 'recall'], ['lastSleepError', 'consolidation'], ['lastInboundError', 'inbound']]) {
      if (!binding[field]) continue
      // A stored string has no original call site. Never fabricate an export stack.
      const shaped = diagnosticError(typeof binding[field] === 'object' ? binding[field] : { message: String(binding[field]) })
      recentFailures.push({ sessionRef: diagnosticRef(sessionId), operation, at: typeof binding[field + 'At'] === 'string' ? diagnosticText(binding[field + 'At'], 80) : null, error: shaped })
    }
  }
  const settings = state.settings || {}
  const route = effectiveVectorRoute(settings)
  return { snapshot, evidence: { sessions: Object.keys(state.sessions || {}).length, libraries: Object.keys(state.libraries || {}).length,
    workerEpochs, recallFailures, consolidationFailures, inboundFailures, pausedConsolidations, route, consolidationRunner: ['worker', 'fork'].includes(settings.consolidationRunner) ? settings.consolidationRunner : 'fork',
    recentFailures: recentFailures.slice(-30),
  } }
}

function reportVector(route) {
  try {
    const manifestRead = readDiagnosticJson(vectorActiveFile())
    if (manifestRead.status === 'error') return diagnosticLayer('error', 'vector', { route }, manifestRead.error?.name === 'SyntaxError' ? 'VECTOR_ACTIVE_CORRUPT' : 'VECTOR_ACTIVE_UNREADABLE', manifestRead.error)
    const state = readVectorState().state
    if (!state?.active) return diagnosticLayer(route === 'managed-local' ? 'not-built' : 'skipped', 'vector', { route, active: false, pending: Boolean(state?.pending), reason: 'No active database is a normal local-only downgrade, not an error.' })
    const active = state.active
    const profile = active.profile
    let verificationError = null
    let metadataDrift = []
    try {
      const catalog = resolveCatalogEntry(profile?.catalogId)
      if (!catalog) throw Object.assign(new Error('unknown vector profile'), { code: 'VECTOR_PROFILE_UNKNOWN' })
      if (!manifestDigestAccepted(profile.manifestDigest, catalog)) {
        const drift = manifestDrift(profile.manifest, catalog)
        if (!drift.fields.length || drift.identityChanged.length) throw Object.assign(new Error('vector profile manifest changed'), { code: 'VECTOR_PROFILE_MANIFEST_CHANGED' })
        metadataDrift = drift.metadataOnly
      }
      // Verify the exact captured profile, avoiding activeProfile's second read
      // and its metadata-drift warning (which could write diagnostic events).
      assertProfileVerified({ ...profile, manifestDigest: manifestDigest(catalog) })
    } catch (error) { verificationError = diagnosticError(error) }
    const runtimeDir = profile?.runtimeDir
    const runtimePackage = runtimeDir ? readDiagnosticJson(path.join(runtimeDir, 'node_modules', 'onnxruntime-node', 'package.json'), 256 * 1024) : { status: 'absent' }
    const modelMissingFiles = MODEL_REQUIRED_FILES.filter(name => {
      try { return !fs.statSync(path.join(profile?.modelDir || '', name)).isFile() } catch { return true }
    })
    const graphFile = profile?.files?.find(file => file.role === 'graph')
    if (graphFile && (!profile.modelDir || !fs.existsSync(path.join(profile.modelDir, graphFile.path)))) modelMissingFiles.push('graph')
    const databases = [active.databases?.global, ...Object.values(active.databases?.libraries || {})].filter(Boolean)
    let missingDatabases = 0
    for (const db of databases) if (!fs.existsSync(resolveVectorPath(db.path))) missingDatabases++
    const evidence = {
      route, active: true, generation: active.generation, catalogId: resolveCatalogEntry(profile?.catalogId)?.id || null,
      fingerprint: /^[a-f0-9]{64}$/.test(active.fingerprint) ? active.fingerprint : null, dimension: Number(profile?.dimension) || null,
      profileVerification: verificationError ? 'failed' : 'observed', manifestMetadataDrift: metadataDrift,
      runtime: { package: 'onnxruntime-node', version: runtimePackage.value?.name === 'onnxruntime-node' ? metadataVersion(runtimePackage.value.version) : null,
        source: 'active-profile/runtimeDir/node_modules/onnxruntime-node/package.json', installed: Boolean(runtimeDir && hasEmbeddingRuntimePackages(runtimeDir)) },
      model: { source: 'active-profile/modelDir file presence (no weights read)', missingFiles: modelMissingFiles },
      databases: { declared: databases.length, missing: missingDatabases }, pending: Boolean(state.pending),
    }
    const code = verificationError?.code || runtimePackage.error?.code || (!evidence.runtime.installed || runtimePackage.value?.name !== 'onnxruntime-node' ? 'LOCAL_VECTOR_RUNTIME_MISSING' : modelMissingFiles.length ? 'LOCAL_VECTOR_MODEL_MISSING' : missingDatabases ? 'VECTOR_DATABASE_MISSING' : null)
    // Unmapped libraries are a normal downgrade. A *declared* database that has
    // disappeared is artifact loss, not the normal no-database membership case.
    return diagnosticLayer(code ? 'error' : 'observed', 'vector', evidence, code, verificationError || runtimePackage.error || (code ? failure(code, 'local vector artifacts missing') : null))
  } catch (error) {
    const shaped = diagnosticError(error)
    return diagnosticLayer('error', 'vector', { route }, shaped.code, shaped)
  }
}

/**
 * 红点口径：只有「当前插件版本 + 最近 7 天」的告警才算需要处理。
 * 旧版本留下的历史条目与永不清零的累计计数器，都不该让升级后的会话一直红着。
 */
export function attentionErrorsOf(rows, { now = Date.now(), pluginVersion = null, pluginBuild = null, windowMs = 7 * 24 * 60 * 60_000 } = {}) {
  const nowMs = Number(now)
  const currentBuild = typeof pluginBuild === 'string' && pluginBuild.trim() ? pluginBuild.trim() : null
  return (Array.isArray(rows) ? rows : []).filter(row => {
    const at = Date.parse(row?.lastAt || row?.at || '')
    if (!Number.isFinite(at) || nowMs - at > windowMs || nowMs - at < -5 * 60_000) return false
    const rowVersion = row?.versions?.plugin
    if (!rowVersion || !pluginVersion) return true
    if (rowVersion !== pluginVersion) return false
    if (!currentBuild) return true
    return row?.versions?.pluginBuild === currentBuild
  })
}

/**
 * RPC 健康只接受可归因到当前运行版本的近期失败。升级前留下的失败仍留在诊断列表，
 * 但没有版本或来自其他版本的记录不能证明新版本的入口守卫正在失败。
 */
export function rpcHealthFailuresOf(rows, { now = Date.now(), pluginVersion = null, pluginBuild = null, windowMs = 24 * 60 * 60_000 } = {}) {
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  const span = Number.isFinite(Number(windowMs)) && Number(windowMs) >= 0 ? Number(windowMs) : 24 * 60 * 60_000
  const currentVersion = typeof pluginVersion === 'string' && pluginVersion.trim() ? pluginVersion.trim() : null
  const currentBuild = typeof pluginBuild === 'string' && pluginBuild.trim() ? pluginBuild.trim() : null
  const result = {
    recentFailures: 0,
    historicalFailures: 0,
    expiredFailures: 0,
    otherVersionFailures: 0,
    unattributedFailures: 0,
    currentVersion,
    currentBuild,
    windowHours: span / 3_600_000,
  }
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row?.layer !== 'rpc') continue
    const at = Date.parse(row.lastAt || row.at || '')
    const inWindow = Number.isFinite(at) && nowMs - at <= span && nowMs - at >= -5 * 60_000
    const rowVersion = typeof row?.versions?.plugin === 'string' && row.versions.plugin.trim() ? row.versions.plugin.trim() : null
    const rowBuild = typeof row?.versions?.pluginBuild === 'string' && row.versions.pluginBuild.trim() ? row.versions.pluginBuild.trim() : null
    if (inWindow && currentVersion && currentBuild && rowVersion === currentVersion && rowBuild === currentBuild) {
      result.recentFailures++
      continue
    }
    result.historicalFailures++
    if (!inWindow) result.expiredFailures++
    else if (!currentVersion || !rowVersion) result.unattributedFailures++
    else if (rowVersion !== currentVersion) result.otherVersionFailures++
    else result.unattributedFailures++
  }
  return result
}

/** Copyable support report: bounded metadata/counters only, no repair and no provider calls. */
export function collectDiagnosticReport({ limit = 100, now = Date.now() } = {}) {
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  const generatedAt = new Date(nowMs).toISOString()
  const runtime = diagnosticRuntime()
  const state = reportState(nowMs)
  const engine = readEngineDiagnosticState()
  const vector = reportVector(state.evidence.route || 'unknown')
  const listing = listDiagnostics({ limit: Math.max(1, Math.min(100, Number(limit) || 100)) })
  const exportedItems = listing.items.map(entry => ({ id: entry.id, at: entry.at, lastAt: entry.lastAt, level: entry.level, scope: entry.scope, code: entry.code,
    message: diagnosticError({ message: entry.message, code: entry.code }).message, detail: diagnosticDetail(entry.code, entry.detail), context: diagnosticValue(entry.context),
    hint: entry.hint, repair: entry.repair, manual: entry.manual, alert: entry.alert, count: entry.count, source: entry.source, layer: entry.layer,
    operation: entry.operation, correlationId: entry.correlationId, error: entry.error ? diagnosticError(entry.error) : null, retry: entry.retry, action: entry.action, versions: entry.versions }))
  const recentErrors = exportedItems.filter(entry => entry.level !== 'info')
  const stats = diagnosticStats()
  const protections = readFailuresUnder(dataDir()).slice(0, 30).map(row => ({ file: diagnosticText(row.file), code: diagnosticText(row.code || '', 80), kind: diagnosticText(row.kind || '', 60) }))
  let worker, graphAdjacency
  try { worker = embeddingWorkerManager().status() } catch (error) { worker = { error: diagnosticError(error) } }
  try { graphAdjacency = diagnosticGraphAdjacency(graphAdjacencyDiagnostics()) } catch (error) { graphAdjacency = { error: diagnosticError(error) } }
  const embedding = { running: finiteCount(worker.running), booting: finiteCount(worker.booting), closed: worker.closed === true, tripped: finiteCount(worker.tripped), error: worker.error || null }
  const RPC_RECENT_WINDOW_MS = 24 * 60 * 60 * 1000
  const rpcAllFailures = recentErrors.filter(row => row.layer === 'rpc')
  const rpcHealth = rpcHealthFailuresOf(rpcAllFailures, { now: nowMs, pluginVersion: runtime.plugin.version, pluginBuild: runtime.plugin.build, windowMs: RPC_RECENT_WINDOW_MS })
  const layers = {
    host: diagnosticLayer(runtime.host.status, 'host', runtime.host),
    plugin: diagnosticLayer(stats.persistence.status === 'failed' ? 'degraded' : 'observed', 'plugin', { ...runtime.plugin, diagnosticPersistence: stats.persistence }),
    engine: reportEngine(engine, state.evidence.route || 'unknown'),
    vector,
    state: diagnosticLayer(state.snapshot.status === 'error' || protections.length ? 'error' : state.snapshot.status, 'state', { ...state.evidence, readProtections: protections }, state.snapshot.error?.code || null, state.snapshot.error || null),
    rpc: diagnosticLayer(rpcHealth.recentFailures ? 'degraded' : runtime.host.capabilities.rpcGuard === 'unknown' ? 'unknown' : 'observed', 'rpc', { guard: runtime.host.capabilities.rpcGuard, ...rpcHealth,
      note: 'Capability observation is not an end-to-end RPC health test; only failures attributed to the running plugin version and implementation build inside the window degrade health. Other-version, unattributed and expired failures stay in diagnostics as history.' }),
    workers: diagnosticLayer(worker.error || graphAdjacency.error || worker.tripped || state.evidence.consolidationFailures ? 'degraded' : worker.running ? 'observed' : 'unknown', 'workers', { embedding, graphAdjacency,
      consolidation: { persistedEpochs: state.evidence.workerEpochs ?? null, recentFailures: state.evidence.consolidationFailures ?? null, inboundFailures: state.evidence.inboundFailures ?? null, pausedSessions: state.evidence.pausedConsolidations ?? null, processHealth: 'unknown' },
      residentPython: { status: 'unknown', reason: 'No read-only process-health API; installed metadata does not prove the resident is running.' },
    }),
  }
  const items = Object.entries(layers).map(([id, layer]) => ({ id, level: layer.status === 'error' ? 'error' : layer.status === 'degraded' ? 'warn' : layer.status === 'observed' ? 'ok' : 'skipped',
    title: id, ok: ['observed', 'skipped', 'not-built'].includes(layer.status), detail: layer.code || layer.status, hint: layer.action, repair: null }))
  const counts = { ok: 0, warn: 0, error: 0, skipped: 0 }
  for (const entry of items) counts[entry.level]++
  const environment = { checkedAt: generatedAt, ok: counts.error === 0, attention: counts.error + counts.warn > 0, items, counts, repairs: [], autoRepairs: [], manualRepairs: [] }
  const summary = { ...counts, recentErrors: recentErrors.length, diagnostics: stats.total,
    limitations: ['Host version is observational only; compatibility uses capabilities, never version comparisons.', 'Metadata/file presence does not prove Python, model execution, remote providers or end-to-end RPC health.',
      'Only registered diagnostic signals and persisted binding failures are visible; unknown worker states are not reported as healthy.', 'No config/profile secrets, memory text, original dialogue, process argv or environment values are exported.'] }
  const unverified = Object.keys(layers).filter(key => ['unknown', 'absent', 'installing'].includes(layers[key].status))
  // 红点只应由「当前插件版本 + 最近 7 天」的告警点亮：旧版本留下的历史条目（升级前
  // 的 1.5.x/1.6.0 报错）与永不清零的累计计数器，会让修好之后的会话永远显示"需要注意"。
  // 只看 error：warn 级内部日志（warn-sink 的同一句反复）不该让全局红点常亮，
  // 它们仍然完整保留在诊断页里；layer 级的 degraded 已经由上面的 counts 体现。
  const attentionErrors = attentionErrorsOf(recentErrors, { now: nowMs, pluginVersion: runtime.plugin.version, pluginBuild: runtime.plugin.build })
    .filter(row => row.level === 'error')
  const health = { ok: counts.error === 0, attention: counts.error + counts.warn > 0 || attentionErrors.length > 0,
    status: counts.error ? 'error' : counts.warn ? 'degraded' : unverified.length ? 'unknown' : 'observed',
    coverage: { observed: counts.ok, total: items.length, unverified }, counts, limitations: summary.limitations }
  const diagnostics = { items: exportedItems, counts: listing.counts, total: stats.total, returned: listing.total, capped: listing.capped }
  const report = { schemaVersion: 1, schema: 'dsh-memu-memory/diagnostic-report@1', generatedAt, redacted: true, runtime, health, components: layers, environment, diagnostics, layers, recentErrors, summary }
  return { ...report, text: JSON.stringify(report, null, 2) }
}

async function runRepairAction(action) {
  switch (action) {
    case 'release-stale-locks': {
      const result = releaseStaleLocks({ root: dataDir() })
      return { detail: `释放 ${result.released.length} 个，保留 ${result.kept.length} 个`, data: result }
    }
    case 'resign-vector-profile': {
      const result = resignVectorProfile({})
      if (!result.changed) return { detail: `无需重签（${result.reason}）`, data: result }
      return { detail: `重签 ${result.slots.map(slot => slot.slot).join('/')}：${(result.slots[0]?.changedFields || []).join('、') || 'metadata'}`, data: result }
    }
    case 'repoint-runtime-dir': {
      const result = repointVectorRuntimeDir({})
      if (!result.changed) return { detail: `无需重指（${result.reason}）`, data: result }
      return { detail: `重指到 ${path.basename(result.next)}`, data: result }
    }
    case 'reinstall-runtime': {
      const result = await installLocalVectorRuntime({ action: 'start', confirmed: true })
      return { detail: `运行时安装 ${result?.status || 'done'}`, data: result }
    }
    case 'reinstall-model': {
      const state = (() => { try { return activeProfile() } catch { return null } })() || (() => { try { return requestedProfile() } catch { return null } })()
      if (!state?.catalogId) throw new Error('没有可重新下载的模型（profile 缺失）')
      const result = await downloadLocalVectorModel(state.catalogId, { confirmed: true })
      return { detail: `模型下载 ${result?.status || 'done'}`, data: result }
    }
    case 'rebuild-vector-index': {
      const { maybeAutoRebuildVectorGeneration } = await import('./local-vector-service.js')
      const result = await maybeAutoRebuildVectorGeneration()
      return { detail: `重建 ${result?.rebuilt ? '已排队' : '未触发'}`, data: result ?? null }
    }
    case 'reinstall-engine': {
      const result = await ensureEngine({ force: true, beforeSwitch: backupDatabases })
      return { detail: `引擎 ${result?.status || 'done'}`, data: result }
    }
    case 'merge-entity-fragments': {
      // 只合"可证明"的那一类；相似候选留给关系图谱里逐个确认。备份在任何写之前。
      const plan = planAllRepairs({ loadPrivateIndex, listLibraries })
      if (plan.partial || plan.deferred) return { partial: true, deferred: true,
        detail: `实体碎片规划未完成，已进入规划 ${plan.scanned} 个、已知总数 ${plan.totalEntities} 个，单库上限 ${plan.entityLimit}；未执行合并，请到「图管理」按批核对。`,
        data: plan }
      if (!plan.attested) return { detail: `没有可证明的碎片可合并（相似候选 ${plan.similar} 组需要人工核对）`, data: plan }
      await backupDatabases({ label: 'entity-repair' })
      let merged = 0
      let created = 0
      const failures = []
      for (const entry of plan.plans) {
        if (!entry.groups.length) continue
        const applied = applyRepairGroups(entry.libraryId, entry.groups)
        merged += applied.merged
        created += applied.created
        for (const failure of applied.failures) failures.push(`${entry.libraryId}/${failure.group}: ${failure.error}`)
      }
      return {
        partial: failures.length > 0, deferred: failures.length > 0,
        detail: `合并 ${merged} 组（新建完整名 ${created} 个），相似候选 ${plan.similar} 组未动${failures.length ? '，失败 ' + failures.length + ' 组' : ''}`,
        data: { merged, created, similar: plan.similar, failures, totalEntities: plan.totalEntities,
          totalEntitiesExact: plan.totalEntitiesExact, scanned: plan.scanned, entityLimit: plan.entityLimit },
      }
    }
    case 'repair-maintenance-journal': {
      // 只在显式点击时执行：锚点与数据对不上同样可能是篡改，读路径必须继续 fail-closed。
      const { repairMaintenanceStore } = await import('./maintenance-ledger.js')
      const repaired = repairMaintenanceStore()
      if (!repaired) throw new Error('维护日志仍无法修复：确认没有其他实例占用该库后重试；原件已另存为 *.repaired-* / *.superseded-*')
      return { detail: '已隔离旧 journal 并按当前数据重新锚定（原件另存为 *.repaired-* / *.superseded-*）', data: { repaired: true } }
    }
    default:
      throw new Error('unknown repair action: ' + action)
  }
}

/**
 * 执行修复。`confirmed === true` 是硬门槛：这些动作会联网、改 profile 或重算向量。
 * 每一步的结果都写进诊断（成功也算），失败时连同错误一起，方便下次直接看见"修过但没好"。
 */
export async function repairEnvironment({ actions = [], confirmed = false } = {}) {
  if (confirmed !== true) throw new Error('repairEnvironment requires confirmed === true')
  const requested = Array.isArray(actions) && actions.length ? actions : []
  if (!requested.length) return { ok: true, results: [], skipped: 'no-action' }
  const results = []
  for (const action of requested) {
    const startedAt = new Date().toISOString()
    try {
      const result = await runRepairAction(action)
      if (action === 'merge-entity-fragments' && result.partial) {
        const progress = { partial: true, deferred: true, totalEntities: result.data.totalEntities,
          totalEntitiesExact: result.data.totalEntitiesExact, scanned: result.data.scanned, entityLimit: result.data.entityLimit }
        recordDiagnostic({ level: 'warn', scope: 'graph', code: 'ENTITY_REPAIR_DEFERRED',
          message: result.detail, detail: progress, source: 'repair', operation: action, alert: false,
          hint: '请到「图管理」逐个核对候选；本次修复未完成，不会因部分规划而自动合并。' })
        results.push({ action, ok: false, code: 'ENTITY_REPAIR_DEFERRED', detail: result.detail, ...progress, startedAt })
        continue
      }
      recordRepair({ action, ok: true, detail: result.detail, message: `repair ${action}: ${result.detail}` })
      results.push({ action, ok: true, detail: result.detail, startedAt })
    } catch (error) {
      const detail = diagnosticError(error).message
      recordRepair({ action, ok: false, detail, message: `repair ${action} failed: ${detail}`, error })
      results.push({ action, ok: false, detail, code: String(error?.code || ''), startedAt })
    }
  }
  const after = runEnvironmentCheck()
  return { ok: results.every(result => result.ok), results, after }
}

/** 启动路径用：只跑安全修复，跑完复检一次并返回结论。 */
export async function autoRepairEnvironment({ actions = null } = {}) {
  const before = runEnvironmentCheck()
  const candidates = (Array.isArray(actions) && actions.length ? actions : before.autoRepairs)
    .filter(action => SAFE_REPAIRS.includes(action))
  if (!candidates.length) return { changed: false, before, after: before, results: [] }
  const outcome = await repairEnvironment({ actions: [...new Set(candidates)], confirmed: true })
  return { changed: true, before, after: outcome.after, results: outcome.results }
}
