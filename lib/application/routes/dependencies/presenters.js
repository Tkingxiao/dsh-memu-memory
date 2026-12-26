import { ENGINE_VERSION, engineStatus, readInstallLogTail } from '../../../builtin-engine.js'

function promptMeta(states) {
  return states.map((s) => ({
    key: s.key,
    baseKey: s.baseKey,
    domain: s.domain,
    scope: s.scope,
    inheritedFrom: s.inheritedFrom,
    title: s.title,
    description: s.description,
    variables: s.variables,
    source: s.source,
    defaultUpdated: s.defaultUpdated === true,
    updatedAt: s.updatedAt,
  }))
}

function engineView() {
  const status = engineStatus()
  return {
    status: status.status,
    recommendedVersion: ENGINE_VERSION,
    installed: Boolean(status.current),
    currentVersion: status.current?.version || null,
    currentInstalledAt: status.current?.installedAt || null,
    currentMirror: status.current?.mirror || null,
    python: status.current?.python || null,
    commands: status.current?.commands || [],
    versions: status.versions || [],
    log: status.log,
    updateWarning: '只安装插件声明的推荐版本。直接升级到未经验证的最新版可能导致 CLI 变化、JSON 形状变化或检索失败。',
    state: {
      step: status.state?.step || null,
      error: status.state?.error || null,
      startedAt: status.state?.startedAt || null,
      finishedAt: status.state?.finishedAt || null,
      updatedAt: status.state?.updatedAt || null,
    },
    // Only read the log when it can matter; a ready engine would pay for a file
    // read on every settings load for nothing.
    logTail: status.status === 'installing' || status.status === 'error'
      ? readInstallLogTail(12)
      : [],
  }
}

export { engineView, promptMeta }
