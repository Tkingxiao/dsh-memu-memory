const SIDEBAR_RUN_KIND_LABELS = {
  recall: 'logKindRecall', write: 'logKindWrite', consolidate: 'logKindConsolidate',
  curate: 'logKindCurate', vector: 'logKindVector', error: 'logKindError', system: 'logKindSystem',
  check: 'logKindCheck', wake: 'logKindWake',
}

const SIDEBAR_SOURCE_LABELS = {
  user_said: 'sourceUserSaid',
  imagined: 'sourceImagined',
}

function runKindLabel(t, kind) {
  const key = SIDEBAR_RUN_KIND_LABELS[kind]
  return key ? t(key) : kind
}

export {
  SIDEBAR_SOURCE_LABELS,
  runKindLabel,
}
