// RP recommended tuning profile. Pure data: only safe, user-facing keys from
// DEFAULT_SETTINGS; never touches model/path/secret settings. Not auto-applied.
export const RP_TUNING_PROFILE = Object.freeze({
  privateTopK: 4,
  globalTopK: 2,
  anchorTokens: 800,
  turnTokens: 360,
  injectionTotalTokens: 2200,
  relevanceThreshold: 0.65,
  dedupeTurns: 32,
  freshnessHint: true,
  freshnessDays: 30,
  mustRememberCap: 12,
  shortTermTtlHours: 72,
  autoInject: 'smart',
  domainIsolation: true,
  autoReviewAnchors: true,
  evidenceEnabled: true,
  sleepConsolidation: true,
  curatorReviewMode: 'auto',
  autoLinkMode: 'suggest',
})

export const RP_TUNING_GUARDRAILS = Object.freeze({
  privateTopK: '4–6；超过 6 会明显增加 prompt 噪声与 token',
  turnTokens: '300–400；injectionTotalTokens 不要为扩召回无限拉高',
  relevanceThreshold: '保持 0.65；显式召回会沿用 0.4 特例，不要先手动降到 0.4',
  dedupeTurns: '保持 32；降低会增加重复注入',
  domainIsolation: '必须保持 true；角色/世界线/分支隔离依赖它',
})
