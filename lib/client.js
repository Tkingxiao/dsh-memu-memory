window.__ModuleLoader__.load({
  id: 'dsh-memu-memory',
  factory: (require) => {
    const React = require('react')
    const module = { exports: {} }
    const exports = module.exports

    const NS = 'dsh-memu-memory'
    const SETTINGS_PAGES = ['engine', 'connection', 'settings', 'folders', 'libraries', 'browser', 'global', 'prompts', 'stats', 'memories', 'graph', 'logs', 'lexicon', 'help', 'diagnostics']
    const EMPTY_SESSIONS = Object.freeze({ byId: Object.freeze({}), ids: Object.freeze([]) })
    const TAB_ID = `${NS}:memory`
    const TAB_KIND = 'dsh-memu-memory'
    const h = React.createElement

    // A write made in one pane was invisible in the other: the sidebar fetched
    // its snapshot once and then kept painting stale rows while the memory
    // browser added or archived entries. Both panes live in this one bundle, so a
    // module-level tick is enough to make the sidebar refetch immediately. Writes
    // we cannot hear about that way (a tool call mid-turn, a second window) arrive
    // through the revision heartbeat in the sidebar instead.
    const memoryWriteListeners = new Set()
    // Identity of a painted snapshot. The counter alone is not enough: a write served
    // by another module instance (a tool call mid-turn, a curator job, a second
    // window) moves the on-disk stamp but not the counter, which is precisely why the
    // panel used to sit stale until someone pressed Refresh by hand. Comparing the
    // pair makes the heartbeat hear writes from anywhere.
    function sidebarMarker(res) {
      const rev = typeof res?.revision === "number" ? String(res.revision) : ""
      const stamp = typeof res?.stamp === "string" ? res.stamp : ""
      return rev + "|" + stamp
    }
    // One heartbeat for every surface that paints memory or settings. Each pane
    // polls the two-field marker above and refetches only when it moves; hidden
    // panes send nothing, and returning to the window refetches once. Three open
    // panes therefore cost about one cheap RPC per second — the beat must never
    // grow a payload (AGENTS §7.4).
    const BEAT_MS = 2500
    function useMemoryBeat({ call, markerRef, onBeat, force = false, intervalMs = BEAT_MS }) {
      React.useEffect(() => {
        const id = setInterval(async () => {
          if (typeof document !== "undefined" && document.visibilityState === "hidden") return
          try {
            if (force) { await onBeat(); return }
            const res = await call("getSidebarState", { revisionOnly: true })
            // null means nothing has been painted yet; the mount fetch owns that case.
            if (markerRef.current === null) return
            const next = sidebarMarker(res)
            if (next === markerRef.current) return
            const previous = markerRef.current
            const result = await onBeat()
            if (result !== false && markerRef.current === previous) markerRef.current = next
          } catch {}
        }, intervalMs)
        // Never hold the host process open for a poll (matters in tests too).
        if (id && typeof id.unref === "function") id.unref()
        return () => clearInterval(id)
      }, [call, markerRef, onBeat, force, intervalMs])
      React.useEffect(() => {
        if (typeof document === "undefined" || typeof document.addEventListener !== "function") return undefined
        const onVisible = () => {
          if (document.visibilityState === "hidden") return
          void onBeat()
        }
        document.addEventListener("visibilitychange", onVisible)
        return () => document.removeEventListener("visibilitychange", onVisible)
      }, [onBeat])
    }
    // The standalone WebUI is another document (a tab or the in-app overlay), so it
    // needs the same tick over a channel. A channel never receives its own posts,
    // which is what keeps this from bouncing back: the inbound path runs the local
    // listeners without re-announcing. Metadata only — the receiver always refetches
    // from the server, the message never carries rows.
    let syncChannel = null
    function runWriteListeners() {
      for (const listener of memoryWriteListeners) {
        try {
          listener()
        } catch {}
      }
    }
    function broadcastMemoryWrite(kind, libraryId) {
      try {
        syncChannel?.postMessage({
          type: "memory-write",
          kind: kind || "memory",
          libraryId: libraryId || null,
          at: new Date().toISOString(),
        })
      } catch {}
    }
    function notifyMemoryWrite(kind, libraryId) {
      runWriteListeners()
      broadcastMemoryWrite(kind, libraryId)
    }

    try {
      if (typeof BroadcastChannel === "function") {
        const channel = new BroadcastChannel("dsh-memu-memory")
        channel.onmessage = (event) => {
          if (event && event.data && event.data.type === "memory-write") runWriteListeners()
        }
        syncChannel = channel
        channel.unref?.()
      }
    } catch {}

    const zh = {
      settingsUnsaved: '有未保存的设置更改',
      settingsRetry: '重试保存',
      settingsDiscard: '丢弃更改',
      inboundToolNames: '外部消息工具白名单',
      reviewResolution: '复核方式',
      reviewReplace: '替代旧事实',
      reviewCoexist: '按条件并存',
      reviewConditions: '说明不同适用条件（至少 8 字）',
      pageMemories: 'MemU 记忆',
      descMemories: '跨库记忆、来源与状态',
      pageGraph: '关系图谱',
      descGraph: '力导向节点图：拖动落位、右键固定、弹簧链跟随',
      graphCenter: '向心力',
      graphPinned: '已固定',
      graphUnpinAll: '解除全部固定',
      graphRelayout: '重新布局',
      graphPinHint: '左键拖动节点 · 右键锁定 / 解除 · Shift 拖整簇',
      graphScopeHint: '拖动只影响所连的簇，其他簇保持不动',
      gsManage: '管理',
      gsSearch: '搜索节点 / 证据…',
      gsRules: '规则筛选',
      gsExport: '导出 PNG',
      gsLegend: '图例',
      gsForce: '力导向参数',
      gsReset: '恢复默认',
      gsCollapse: '折叠 / 展开检视面板',
      gsGrid: '显示网格',
      gsMinimap: '显示缩略图',
      gsHelp: '快捷键',
      gsFocusNode: '聚焦选中节点',
      gsInspector: '检视面板',
      gsInspectorHint: '面板独立滚动 · 不把整页撑成长列表',
      gsNodes: '节点',
      gsEdges: '边',
      gsVisible: '可见',
      gsAutoEdges: '自动边',
      gsPending: '待确认',
      gsRender: '渲染',
      gsEmpty: '当前筛选下没有可显示的边',
      gsAllLibraries: '全部记忆库',
      gsDomain: '按域筛选',
      gsDomainHint: '输入完整域名；留空显示全部域',
      gsDomainAll: '全部域（可输入）',
      gsLoadPartial: '部分记忆库加载失败：',
      gsGlobalEmpty: '全部记忆库还没有关联；先在 MemU 记忆里建立关系',
      gsLocate: '图中定位',
      gsNoSelection: '未选中节点',
      gsLocalData: '插件数据',
      gsThemeHint: '跟随宿主主题',
      gsTitle: '标题',
      gsKind: '类型',
      gsStatus: '状态',
      gsLayer: '层级',
      gsConfirmed: '已确认',
      gsNoRules: '当前没有带规则（evidence.rule）的边',
      gsRuleAuto: '旧版自动',
      gsRuleMention: '提及',
      gsRuleConflict: '冲突',
      gsRuleSupersede: '取代',
      gsRuleFactKey: '同键',
      gsRuleWorkerQuote: '引文',
      gsAddNode: '新增节点',
      gsEditNode: '编辑节点',
      gsNodeMemory: '记忆',
      gsNodeEntity: '实体',
      gsRemoveNode: '删除节点',
      gsRemoveNodeHint: '永久删除选中节点：记忆先归档再删除，实体连同其关联边一起删除',
      gsNodeCreated: '已创建「{name}」',
      gsNodeDeleted: '节点已删除',
      gsAddLibrary: '目标记忆库',
      gsDegree: '关联',
      gsStrength: '强度',
      gsAction: '操作',
      gsAllKinds: '全部类型',
      gsAllStatus: '全部状态',
      gsSort: '排序方式',
      gsNoMatch: '没有匹配的节点',
      gsIncludeOrphans: '包含未关联实体',
      gsManagerScope: '管理目标库',
      gsManagerChoose: '请选择管理目标库',
      gsManagerPage: '已加载 {n} / 筛选共 {total} · 本页排序',
      gsManagerPrevious: '上一页',
      gsManagerNext: '下一页',
      gsManagerBack: '返回管理列表',
      gsManagerFocus: '定点管理 · 库 {library} · ID {id}',
      gsManagerChanged: '管理数据持续变化，请刷新后重试',
      gsManagerUnavailable: '此 ID 在当前会话或域范围内不可见；权限允许时请切换管理范围',
      gsShortcuts: '＋/− 缩放 · F 适应 · / 搜索 · 左键拖动 · 右键锁定/解除 · Shift 整簇 · 双击聚焦',
      gsLegendMemory: '长期记忆',
      gsLegendMust: '永久记忆',
      gsLegendEntity: '已确认实体',
      gsLegendPending: '待确认实体',
      gsLegendGlobal: '全局记忆',
      gsLegendMissing: '已删除',
      gsLegendAuto: '自动边 · 实线',
      gsLegendManual: '手动边 · 虚线',
      gsHideNav: '收起左侧导航',
      gsShowNav: '显示左侧导航',
      gsBranch: '连接分支',
      gsBranchHint: '查看所选节点的邻域、边类型与图中定位',
      gsResize: '拖动调整面板宽度',
      gsTier1: '一级邻域',
      gsTier2: '二级邻域',
      gsViewBranch: '查看分支',
      pageLogs: '日志',
      descLogs: '召回、写入、整理与向量的活动记录，可筛选、复制、下载',
      pageDiagnostics: '诊断',
      descDiagnostics: '插件内部的故障与修复记录（含 stderr、目录、修复动作），与活动日志分开存放',
      diagEnvTitle: '环境自检',
      diagReportTitle: '运行环境与故障定位',
      diagReportDesc: '只读技术快照：区分宿主、插件、引擎、向量、存储与后台任务；未知状态不会当成正常。',
      diagReportUnavailable: '尚未取得完整脱敏诊断报告，请重新检查后重试。',
      diagReportPrivacy: '报告只导出脱敏技术元数据、计数和错误调用位置，不复制设置、API key、记忆正文或原始对话。',
      diagReportTime: '采集时间',
      diagReportHost: 'DSH 版本',
      diagReportPlugin: '插件版本',
      diagReportNode: 'Node.js / ABI',
      diagReportOs: '操作系统',
      diagReportSource: '证据来源',
      diagReportDetails: '展开完整技术细节',
      diagReportDownload: '下载脱敏报告',
      diagReportShare: '分享或保存文件',
      diagReportFallback: '如果没有弹出保存窗口，可复制报告，或长按下方文本全选并保存为 JSON。',
      diagReportText: '脱敏报告全文',
      diagReportLayer: '故障层',
      diagReportComponent: '所属组件',
      diagReportOperation: '操作',
      diagReportCorrelation: '请求关联号',
      diagReportRetry: '重试策略',
      diagReportRetryAllowed: '可在退避后重试',
      diagReportRetryManual: '先核对原因再重试',
      diagReportRetryAfter: '建议等待（毫秒）',
      diagReportCause: '原因与调用位置',
      diagReportContext: '技术上下文',
      diagReportLimitations: '此快照能证明什么',
      diagLayerHost: 'DSH 宿主',
      diagLayerPlugin: '插件程序',
      diagLayerEngine: 'MemU 引擎',
      diagLayerVector: '向量模型与索引',
      diagLayerState: '状态与持久化',
      diagLayerRpc: 'RPC 与入口守卫',
      diagLayerWorkers: '后台任务与运行时',
      diagStatusObserved: '已观测',
      diagStatusUnknown: '未知 / 未实测',
      diagStatusSkipped: '未启用 / 已跳过',
      diagStatusNotBuilt: '尚未建库',
      diagStatusAbsent: '文件不存在',
      diagStatusError: '故障',
      diagStatusDegraded: '已降级',
      diagHostSurface: '宿主形状：',
      diagHostSurfaceHint: '这些值来自本插件的宿主能力探测，用于核对 docs/host-versions.md 的台账行；插件不据此分支，也不读宿主版本号。',
      diagEnvDesc: '启动时与打开本页时各检查一次：数据目录、遗留锁、引擎、向量档案、运行时、模型文件',
      diagEventsTitle: '诊断记录',
      diagEventsDesc: '仅保留最近 100 条故障、修复和信息观测；60 秒内重复记录合并次数并更新细节，不进 WebUI 常规日志',
      diagRefresh: '重新检查',
      diagRepair: '修复',
      diagRepairAll: '并做安全修复',
      diagCopyAll: '复制全部',
      diagClear: '清空诊断',
      diagSearch: '搜索 code / message',
      diagAllLevels: '全部等级',
      diagLevelError: '错误',
      diagLevelWarn: '告警',
      diagLevelInfo: '信息',
      diagEmpty: '没有诊断记录。',
      diagNoCheck: '还没有自检结果，点「重新检查」。',
      diagCheckRunning: '检查中…',
      diagRepairDone: '修复已完成，已重新检查。',
      diagRepairFailedMsg: '修复失败',
      diagManual: '需手动确认',
      diagAction: '修复动作',
      diagHint: '怎么处理',
      diagAlertTitle: '插件自身有故障',
      diagAlertDesc: '这些问题来自 dsh-memu-memory 内部（不是你的记忆内容），修好后不再提示',
      diagAlertOpen: '去诊断',
      diagAlertLater: '稍后',
      logSearch: '搜索 id / 标题 / 错误',
      logRefresh: '刷新',
      logCopyAll: '复制全部',
      logDownload: '下载',
      logCopyOne: '复制',
      logLocate: '定位记忆',
      logEmpty: '没有匹配的日志。',
      logAllKinds: '全部类型',
      logKindRecall: '召回',
      logKindWrite: '写入',
      logKindConsolidate: '整理',
      logKindCurate: '提炼',
      logKindVector: '向量',
      logKindError: '错误',
      logKindSystem: '系统',
      logKindCheck: '主动检查',
      logKindWake: '日期唤醒',
      logClear: '清空日志',
      runLogTitle: '整理记录',
      runLogEmpty: '还没有整理记录。',
      runLogOpen: '全部日志',
      logStateFailed: '失败',
      logStateFailedHint: '这一条是失败或超时：原因见正文。整理超时会自动退避重试，超时前已写入的记忆会保留。',
      logDegraded: '降级',
      logDegradedHint: '没有失败，但走了退路（例如向量未激活、自动关联跳过）。',
      dedupedNotice: '未写入：库里已有几乎相同的记忆 [{id}]。要补充内容请在原条目上编辑合并；确属两次独立观测时才需要 allow_duplicate 重写。',
      consolidateFeedTitle: '整理提醒',
      consolidateFailedCol: '失败',
      consolidateOkCol: '成功',
      consolidateFailed: '失败',
      consolidateDone: '完成',
      consolidateFailedCount: '失败 {n}',
      consolidateJumpHint: '在记忆工作室中打开这条记忆所在的库',
      consolidateExpand: '展开',
      consolidateCollapse: '收起',
      consolidateClear: '清除失败记录',
      consolidateClearHint: '只删除失败的整理日志；成功记录与其它日志不动',
      consolidateCleared: '已清除 {n} 条失败记录',
      allLibraries: '全部记忆库',
      wallAllBlocked: '当前宿主只允许单库读取，已显示第一个记忆库',
      linkCountTag: '关联 {n}',
      linkRemoved: '关联已移除',
      searchMemories: '搜索标题、内容或标签',
      poolReview: '待复核',
      poolInactive: '已失效',
      wallReadError: '部分记忆库读取失败',
      wallLimit: '已加载，触底继续读取',
      memoryLoaded: '已加载',
      memoryPageChanged: 'MEMORY_CHANGED：记忆持续变化，已停止翻页，请刷新重试',
      gsOverview: '总览',
      gsReview: '图谱处理',
      gsReviewWorkspace: '待审管理',
      gsReviewEntities: '名称确认',
      gsReviewTerms: '候选提名',
      gsReviewMerges: '合并核对',
      gsReviewHistory: '处理记录',
      gsReviewTools: '关系维护',
      anchorEvidence: '查看记忆依据',
      anchorDismiss: '忽略此提名',
      anchorHold: '等待更多证据',
      anchorRestore: '重新审核',
      anchorDecisionDone: '审核结果已保存',
      anchorStateHold: '待补证',
      anchorStateDismiss: '已忽略',
      anchorEvidenceEmpty: '当前范围没有可用的记忆依据。',
      anchorSignalEvidence: '表面证据',
      anchorSignalStatistics: '统计提名',
      anchorDocumentCount: '{n} 条记忆',
      anchorAutoEnabled: '自动复核已启用',
      anchorAutoPaused: '自动复核已暂停',
      reviewSelectAll: '全选当前结果',
      reviewSelected: '已选 {n} 项',
      reviewCancel: '取消待审',
      reviewBatchConfirm: '确认选中',
      reviewBatchMerge: '合并选中',
      reviewBatchKind: '统一类型',
      reviewApplyKind: '应用类型',
      reviewEdit: '修改待审内容',
      reviewTarget: '保留的主节点',
      reviewName: '名称',
      reviewAliases: '别名（逗号分隔）',
      reviewChoose: '选择一项查看证据和修改内容',
      reviewResult: '已处理 {n} 项，失败 {failed} 项',
      reviewSearch: '搜索待审名称…',
      reviewSource: '来源',
      reviewShowing: '已显示 {shown} / {total} 项',
      reviewSaveDraft: '保存草稿',
      reviewConfirmEntity: '确认实体',
      reviewEvidenceTitle: '记忆依据',
      reviewRefreshEvidence: '刷新记忆依据',
      reviewKindPerson: '人物',
      reviewKindPlace: '地点',
      reviewKindThing: '事物',
      reviewKindOrg: '组织',
      reviewBatchHint: '合并只适用于同库、同类型的已有实体；候选词先确认后成为实体。',
      gsReviewLibrary: '处理记忆库',
      gsReviewScope: '以下候选和操作属于所选记忆库，不随画布的域或节点筛选缩小范围。',
      gsReviewLimit: '相似实体每批最多显示 {limit} 对；未检查完时只显示已发现数量。每对需单独确认，名字相近不会自动融合。',
      gsReviewUnavailable: '部分候选读取失败，待处理数不完整',
      gsReviewUnchecked: '待检查',
      gsReviewPartialCount: '≥{n} · 数量不完整',
      gsReviewDiscovered: '本批显示 {shown} 对；累计发现至少 {total} 对，非全库精确总数',
      gsReviewScanProgress: '已检查 {scanned} / {space} 对实体组合',
      gsReviewScanIncomplete: '尚未检查完，可继续扫描下一批候选',
      gsReviewScanComplete: '本轮已检查至末尾。前批未处理候选可从头检查。',
      gsReviewContinue: '继续扫描',
      gsReviewRestart: '从头检查',
      gsReviewScanReset: '候选扫描已失效，已从头重新检查',
      gsReviewGroups: '相似实体组',
      gsReviewShowing: '已显示 {shown} / {total} 对',
      gsRejectMerge: '不是同一实体',
      gsRestoreMerge: '恢复候选',
      gsRejectedMerges: '已排除的相似候选',
      gsRejectedMergeHint: '排除只记住本库对这两个实体的判断，保留两个实体与记忆；改名、删除或合并后判断失效，可在此恢复候选。',
      gsMergeRejected: '已排除此实体对；两个实体与记忆均已保留',
      gsMergeRestored: '已恢复候选，尚未合并',
      gsReviewPending: '待处理',
      gsConfirmAction: '确认执行？',
      gsLinkSource: '来源记忆 ID',
      gsLinkTarget: '目标记忆或实体 ID',
      gsLinkConfidence: '关联置信度',
      gsLinkHint: '先展开簇选择节点，或填写同库 ID。依据需为 8–500 字，person 关联的目标必须是人物实体。',
      gsLinkDone: '关联已保存',
      gsUnlinkHint: '移除自动关联还会记录抑制标记，阻止整理时重新生成；手工关联只移除连线。',
      gsUnlinkDone: '已移除 {n} 条关联',
      gsSuppressionHint: '“删除全部自动边”作用于整库并保留手工边。“解除删除标记”会清除整库抑制记录，确定性模式下可能重新生成自动边。',
      gsSuppressMemory: '排除自动召回',
      gsSuppressMemoryHint: '将此记忆标为已压制，保留正文；可在记忆墙“已失效”池找到并恢复。',
      gsMergeSource: '并入的实体 ID',
      gsMergeTarget: '保留的实体 ID',
      gsReviewRefresh: '重新读取候选',
      gsReviewEmpty: '当前没有待处理候选',
      gsReviewMore: '显示更多候选',
      gsSuppressedDone: '已排除自动召回，正文已保留',
      gsClusters: '簇',
      gsExpandCluster: '展开簇',
      wallScopePrivate: '私有',
      wallScopeGlobal: '全局',
      wallFilterScope: '范围',
      wallFilterStatus: '状态',
      wallFilterLayer: '层级',
      wallFilterDomain: '域',
      wallDomainAll: '全部域',
      wallDomainHint: '这条记忆属于哪个域。没有标记的旧私有条目按「通用」显示，全局条目按「未知」显示。',
      wallAllLayers: '全部层级',
      multiSelect: '多选',
      wallSelected: '已选 {n} 条',
      wallSelectAll: '全选本页',
      wallClearSelection: '清空选择',
      wallMultiExit: '退出多选',
      viewMemory: '查看此记忆',
      entityMergeHint: '写法相近的实体只是建议，不会自动合并。合并后来源实体的记忆链接改指主节点，别名并入，来源实体消失；记忆本身不删除。',
      entityMergeAction: '合并',
      entityMergeConfirm: '确认合并',
      entityReviewTitle: '实体待处理',
      entityReviewDesc: '未审候选会自动交给后台整理模型处理；这里只需核对模型无法安全裁决的身份问题。',
      entityReviewModel: '等待 AI 自动处理',
      entityReviewHuman: '需要人工复核',
      entityReviewAutoHint: '后台按整理模型和思考强度设置分批处理，沿用所属会话的可见范围；失败自动退避重试，无需逐条提交。关闭空闲整理时暂停自动处理。',
      entityReviewAllEmpty: '所选记忆库没有待处理的实体候选。',
      entityReviewLibrary: '候选所属记忆库',
      entityReviewLoading: '正在读取待处理候选…',
      entityReviewError: '无法读取实体候选',
      entityReviewEmpty: '当前记忆库没有待处理的实体候选。',
      entityReviewFolderDisabled: '该库所属文件夹已关闭私有记忆，不参与实体候选复核。',
      entityReviewCountExact: '显示 {shown} / 共 {total} 个待处理候选',
      entityReviewCountApprox: '当前显示 {shown} 个；候选总数不精确（扫描可能未完成）',
      entityReviewPair: '候选实体',
      entityReviewSource: '实体 A',
      entityReviewTarget: '实体 B',
      entityReviewType: '类型',
      entityReviewReason: '匹配原因',
      entityReviewEvidence: '可见记忆证据',
      entityReviewNoEvidence: '服务端未返回可见的记忆摘要。',
      entityReviewExclude: '不是同一实体 / 排除',
      entityReviewExcludeConfirm: '确认排除？',
      entityReviewMergeDone: '实体已合并。',
      entityReviewExcludeDone: '已排除此候选，两个实体及其记忆均保留。',
      entityReviewMissingToken: '候选缺少有效复核凭据，请刷新后重试。',
      entityReviewMore: '继续加载候选',
      entityReviewSidebarTitle: '有实体候选待你裁决',
      entityReviewSidebarDesc: 'AI 已先处理证据充分的候选；仍未能安全确定的项目需要你核对。',
      entityReviewSidebarOpen: '查看候选',
      entityReviewSidebarLater: '稍后',
      entityMergeDone: '已把「{from}」并入「{to}」：{links} 条记忆链接改指，别名共 {aliases} 个',
      entityMergeDropped: '（{n} 个别名超出上限，未并入）',
      entityMergeConflict: '（{n} 条关系快照与主节点侧冲突，保留主节点侧）',
      mergeReasonContainment: '名称包含',
      mergeReasonDistance: '写法相近',
      mergeReasonNameCore: '同一名字的不同写法',
      openMemu: '打开 MemU WebUI',
      openGraphStudio: '打开关系图谱',
      openGraphStudioHint: '在 WebUI 中打开完整关系图谱（浏览器拦下新标签页时在应用内打开）',
      saved: '已保存',
      copied: '已复制',
      copyFailed: '复制失败，请手动选择文本',
      confirmAction: '确认此操作？',
      relationState: '关系当前状态',
      familiarity: '熟悉度（未知可留空）',
      trust: '信任（未知可留空）',
      warmth: '温度（未知可留空）',
      boundaries: '边界（每行一条）',
      callbacks: '共同记号（每行一条）',
      openPromises: '未兑现的约定（每行一条）',
      relationEvidence: '依据记忆',
      relationHistory: '历史版本',
      contextScope: '消息与角色作用域',
      contextScopeHint: '新记忆继承这里的作用域；不同角色请填不同的角色 ID。留空不隔离，未标记作用域的旧记忆仍共享；修改不会重标或删除旧记忆。',
      contextSave: '保存作用域',
      contextNotApplied: '作用域未保存成功：读回的值与填写的不一致，请刷新后重试。',
      contextRefreshFailed: '作用域已写入，但列表刷新失败，请刷新后核对。',
      contextInvalid: '作用域 ID 最多 128 个字符，不能包含换行或控制字符。',
      channelId: '群组 / 频道 ID',
      characterId: '当前角色 ID',
      worldId: '世界线 ID',
      branchId: '剧情分支 ID',
      exportZip: '导出 ZIP（含图片）',
      exportStarted: '已开始导出：{file}',
      memorySaved: '记忆已保存',
      memoryArchived: '记忆已归档',
      memoryRestored: '记忆已恢复',
      memoryDeleted: '记忆已删除',
      bulkDone: '批量操作完成：{n} 条',
      curatorReview: '全局记忆审核',
      descCuratorReview: '控制全局提炼的写入方式：自动模式只暂扣冲突、缺证据与高风险改写；全部待审把每个内容改动都送进复核队列。',
      curatorReviewAuto: '自动（默认）',
      curatorReviewAll: '全部待审',
      archiveTooLarge: '附件包超过单次导入上限（16 MB），请拆分',
      openSettings: '打开设置页',
      sidebarSettings: '在侧边栏保留完整设置',
      attachmentMissing: '附件缺失',
      attachmentsLabel: '图片',
      expandImages: '展开图片',
      collapseImages: '收起图片',
      relations: '关系',
      adjacency: '邻接列表',
      graphView: '关系图',
      viewMemories: '记忆',
      viewRelations: '节点图',
      close: '关闭',
      openInBrowser: '在记忆浏览中打开',
      globalReadOnly: '全局记忆的内容由整理器书写，这里只读；归档、恢复与删除用下方按钮，与私有记忆同权。',
      confidenceLabel: '置信度',
      tagsLabel: '标签',
      memoryMissing: '这条记忆已经不在了。',
      focusMemory: '聚焦条目',
      relationKind: '关系类型',
      relationNote: '关系依据（至少 8 字）',
      relationTarget: '关联目标',
      relationCreate: '建立关联',
      relationRemove: '移除关联',
      relationConfirm: '确认移除？',
      entityName: '实体名称',
      entityAliases: '别名（逗号分隔）',
      entityKind: '实体类型',
      graphEmpty: '还没有关联',
      graphAutoLink: '自动',
      edgeFilterAll: '全部来源',
      edgeFilterAuto: '仅自动',
      edgeFilterManual: '仅手动',
      purgeAutoLinks: '删除全部自动边',
      purgeAutoDone: '已删除 {n} 条自动边',
      clearSuppression: '解除删除标记',
      clearSuppressionDone: '已解除 {n} 条删除标记',
      graphFit: '适应全图',
      graphZoomIn: '放大',
      graphZoomOut: '缩小',
      graphOptions: '图谱设置',
      graphRepulsion: '节点斥力',
      graphDistance: '连线距离',
      graphLabels: '显示标签',
      graphMotion: '动态布局',
      graphLoadError: '图谱加载失败，请重试',
      graphGlobalScope: '全局记忆',
      nav: 'MemU 记忆',
      guideDesc: '记忆库、注入与全局记忆',
      engine: 'MemU 引擎',
      engineReady: '已就绪',
      engineInstalling: '安装中',
      engineError: '安装失败',
      engineIdle: '未安装',
      recommended: '推荐版本',
      current: '当前版本',
      refresh: '刷新',
      warning: '更新到未经验证的最新版可能导致 CLI 变化或记忆功能损坏。只安装插件声明的推荐版本。',
      memorySettings: '记忆设置',
      settingsTuning: '保存与恢复',
      settingsHeaderNote: '改动即时保存（约 0.25 秒后写盘）；「恢复默认」需两次点击确认。',
      settingsGroupRecall: '召回与注入',
      settingsGroupRecallEnhance: '召回增强（RP）',
      settingsGroupRecallEnhanceDesc: '非模型重排、显式低置信拒答与向量自适应策略；默认开启、可回退，不依赖向量。',
      rerankMode: '非模型重排',
      rerankModeOff: '关闭（回到基线）',
      rerankModeBounded: '有界（默认，适合 RP）',
      rerankModePrecision: '精确（仅显式/技术检索）',
      explicitConfidenceGate: '显式召回低置信拒答',
      confidenceThreshold: '置信度阈值（0–1）',
      adaptiveVectorPolicy: '按意图自适应向量策略',
      vectorQueryTimeoutMs: '显式召回向量超时（毫秒）',
      automaticVectorTimeoutMs: '自动注入向量超时（毫秒）',
      vectorCandidateK: '向量候选上限',
      rerankCandidateK: '显式精排候选上限',
      queryEmbedCacheSize: '查询 embedding 缓存条数（0=关闭）',
      explicitOneHopExpansion: '显式召回一跳图扩展（默认关闭）',
      recallEnhanceHint: '调参护栏：privateTopK 建议 4–6；turnTokens 300–400；relevanceThreshold 保持 0.65；dedupeTurns 保持 32；域隔离必须保持开启。',
      rpProfile: 'RP 推荐配置',
      rpProfileApply: '应用 RP 推荐配置',
      rpProfileHint: '只写安全调参键（topK、token 预算、域隔离、整理与复核开关），不触碰模型、路径与密钥；点击后需再次确认。',
      rpProfileApplied: '已应用 RP 推荐配置',
      settingsGroupRecallDesc: '每轮注入什么、注入多少：注入模式、记忆组数、token 预算与已接纳内容去重。',
      settingsGroupLifecycle: '记忆生命周期',
      settingsGroupLifecycleDesc: '永久上限、短期保留、未了之事复提与归档清理节奏。',
      settingsGroupCuration: '整理与唤醒',
      settingsGroupCurationDesc: '空闲整理与全局自动提炼的节奏，以及日期到点唤醒。',
      settingsGroupRetention: '保留与清理',
      settingsGroupRetentionDesc: '安全清理缓存与维护元数据；默认只预览。',
      settingsGroupEnhance: '记忆能力增强',
      settingsGroupEnhanceDesc: '证据层、当前工作集、会话语用、发送前守护、软淡化与即时信号标注。',
      evidenceEnabled: '原话证据层',
      evidenceRetentionDays: '证据保留天数（0=不清理）',
      evidenceMaxTextChars: '单条证据最大字符',
      evidenceMaxSegmentMB: '证据单段最大 MB',
      workingSetEnabled: '当前会话工作集',
      workingSetTokens: '工作集预算（token）',
      socialLedgerEnabled: '在场/告知账本',
      socialLedgerRetentionDays: '账本保留天数',
      outboundGuardEnabled: '发送前披露守护',
      outboundGuardCodeGuard: '代码近逐字检查',
      outboundGuardThreshold: '近逐字阈值（0.2–1）',
      outboundGuardTools: '额外外发工具名（逗号分隔）',
      outboundGuardEvidence: '同时检查带受限标记的证据原文',
      retentionSoftFade: '短期到期软淡化（保留正文）',
      continuityEnabled: '连续性头',
      referBackEnabled: '已注入条目指回',
      settingsGroupEngine: '引擎与后端',
      settingsGroupEngineDesc: 'MemU 存储模式、自动安装与下载源。',
      settingsGroupSession: '会话与界面',
      settingsGroupSessionDesc: '新会话提示、默认记忆范围与侧边栏设置入口。',
      settingsGroupIntegration: '集成',
      memoryConsumer: '日常记忆接管',
      memoryConsumerConnect: '使用 MemU 记忆',
      memoryConsumerDisconnect: '迁回原插件并断开',
      memoryConsumerConfirm: '连接 MemU？',
      memoryConsumerDetails: '连接后，MemU 负责保存、整理和召回日常记忆。断开时，日常记忆会迁回原插件。每次迁移前都会保存并验证备份，确认目标端数据完整后才会删除源端的日常记忆。',
      memoryConsumerReturn: '迁回原插件并断开？',
      memoryConsumerRetry: '重试迁移',
      memoryConsumerPaused: '记忆迁移未完成',
      memoryConsumerConnected: '已连接',
      memoryConsumerDetected: '已识别',
      memoryConsumerAwaiting: '等待原插件确认',
      memoryConsumerAwaitingHint: '请求已提交，请到原插件的设置页确认。',
      memoryConsumerIncompatible: '缺少所需能力',
      settingsGroupIntegrationDesc: '对外暴露的消息工具白名单。',
      autoInject: '注入模式',
      privateTopK: '私有记忆组数上限',
      globalTopK: '全局记忆组数上限',
      domainScopeIsolatedShared: '按域隔离（{domain}）：同域跨文件夹共享，可读库 {libs}',
      domainScopeIsolatedAlone: '按域隔离：暂无其它同域库',
      domainScopeLibrary: '按文件夹隔离（当前库）',
      domainScopeUniversal: '本库 {n} 条无域旧记忆对所有域可见',
      domainIsolation: '按域隔离',
      domainIsolationShort: '同域跨文件夹共享，异域不召回',
      domainIsolationHint: '开启后隔离单位是「域」，不是文件夹：同域的记忆跨会话、跨文件夹共享；不同域即使在同一文件夹里也读不到。mixed 域看得见 rp 与 coding，反过来不行。没有 domain 的旧记忆按通用条目处理（所有域可见，升级不会重标它们）。编码域还会按项目收窄：没打 project:<名字> 标签的记忆只在本文件夹内可见。关闭后回到「一个文件夹=一个库」，跨文件夹读取交给下面的跨库召回开关。',
      crossLibraryRecall: '跨库召回（仅同领域）',
      crossLibraryRecallHint: '开启后，这些读取会合并其它「同领域」私有库：自动召回、memu_private_recall、memu_private_list、侧栏私有列表，以及词典的锚点摘要、本回合匹配与 memu_lexicon_search。\n显式浏览某个库时，仍只显示该库。\n写入不受影响，仍只写当前库；全局词典只有你能写。\n跨库读取改变隔离边界，默认关闭。\n「按域隔离」开启时这条开关不再生效——那时同域共享是默认口径。',
      crossLibraryRecallShort: '同领域私有库合并读取',
      mustRememberCap: '永久记忆软上限',
      shortTermTtlHours: '短期记忆保留（小时，0=关闭）',
      anchorTokens: '锚点 token',
      turnTokens: '召回 token',
      injectionTotalTokens: '注入总 token',
      dedupeTurns: '去重轮数',
      globalEveryNTurns: '全局每 N 轮',
      minUserChars: '最短用户消息',
      midTurnRecall: '长工具回合中途补充召回',
      midTurnHint: '中途召回仍服从同回合总 token 预算；下列阈值仅控制补充时机，不会每一步注入。',
      midTurnMinSteps: '中途召回最少工具步数',
      midTurnMinUnits: '中途召回最少上下文单元',
      midTurnMinChars: '中途召回最少字符数',
      midTurnMaxPerTurn: '每回合最多中途召回次数',
      midTurnCooldownMs: '中途召回冷却（毫秒）',
      midTurnTokens: '中途召回 token 上限',
      midTurnFullUnits: '完整补充召回单元阈值',
      midTurnFullChars: '完整补充召回字符阈值',
      consolidationTurnLog: '增量回合日志',
      consolidationTurnLogTools: '回合日志工具明细',
      turnLogOff: '关闭',
      turnLogOn: '开启',
      turnLogNone: '不记录工具行',
      turnLogErrors: '只记录工具错误',
      turnLogSummary: '记录工具摘要',
      newSessionDefault: '不再询问时的新会话默认范围',
      sessionDefaultOff: '关闭记忆',
      sessionDefaultAuto: '仅文件夹记忆',
      sessionDefaultGlobal: '仅全局记忆',
      sessionDefaultBoth: '文件夹与全局记忆',
      sessionActions: '指定会话的记忆设置',
      sessionActionsHint: '独立 WebUI 没有当前会话。先选择目标会话，再修改绑定、域、上下文或发起整理；文件夹权限仍是上限。',
      sessionActionsPick: '选择目标会话',
      sessionActionsLibrary: '绑定到记忆库',
      sessionActionsBind: '确认绑定目标库',
      sessionActionsBound: '会话绑定已更新',
      sessionActionsOrganizing: '整理请求已提交；进度与结果请查看日志',
      policyReadonly: '内部策略（只读）',
      policyReadonlyHint: '以下当前值由服务端返回；当前设置 RPC 尚未开放修改，界面仅供核对。',
      activeMemoryPolicy: '自动整理频率',
      activeMemoryPolicyHint: '空闲后按新增对话和工具结果评分。分数不足时等新内容或更长的空闲时间。冷却从上次完成整理或注入记忆时算起。',
      activeMemoryMinScore: '整理所需的最低分',
      activeMemoryStarvationMinutes: '低分时等多久再收尾（空闲分钟）',
      activeMemoryCooldownMinutes: '整理后暂停（分钟）',
      activeMemoryRecallCooldownMinutes: '召回后暂停空闲整理（分钟）',
      unpinBudgetPerSession: '每会话解除永久记忆额度',
      unpinCooldownMinutes: '解除永久记忆冷却（分钟）',
      randomCueChance: '随机侧事件概率',
      openLoopRemindDays: '未了之事复提间隔（天）',
      overdueCommitmentRemindDays: '逾期约定复提间隔（天）',
      expiredShortTermRecallDays: '短期记忆过期回顾期（天）',
      overdueCommitmentRemindHint: '首次逾期即可提醒。逾期第 15 天起，复提间隔至少 7 天，第 31 天起至少 14 天。',
      expiredShortTermRecallHint: '仅在用户提到相关话题时回顾一条过期标题。默认 3 天，设为 0 关闭。',
      freshnessHint: '时效提示',
      freshnessDays: '写够多久算过时（天）',
      freshnessHintHint: '召回里有条目带时间敏感信号时，在块尾提示模型先核实再回答「现在怎样」。',
      salientWake: '日期到点唤醒',
      salientWakeOff: '关闭（只被动注入）',
      salientWakeSchedule: '到点唤醒会话',
      salientWakeHour: '唤醒时间（HH:mm）',
      salientWakeTimeZone: '唤醒时区（留空跟随系统）',
      salientWakeHint: '实验特性，默认关闭：唤醒会替会话开一整轮，由宿主定时任务投递。\n只有宿主进程活着才会触发；任务在宿主的定时任务界面可见、可手动删除。\n还没做过真机验收，建议先在测试库里试开。',
      retentionDryRun: '保留清理仅预览（dry-run）',
      retentionBoundTurnLogsEnabled: '检查已绑定会话的旧回合日志',
      retentionBoundTurnLogDays: '已绑定回合日志保留期（天）',
      retentionOrphanTurnLogsEnabled: '允许清理孤儿回合日志（额外显式启用）',
      retentionOrphanTurnLogDays: '孤儿回合日志保留期（天）',
      retentionMaintenanceLedgerEnabled: '清理已结案维护台账元数据',
      retentionMaintenanceLedgerDays: '维护台账保留期（天）',
      retentionSessionBindingsEnabled: '允许清理过期会话绑定（额外启用）',
      retentionSessionBindingDays: '会话绑定保留期（天）',
      retentionVectorPruneEnabled: '清理旧向量代际文件',
      retentionVectorKeepGenerations: '保留最近向量代际数',
      retentionVectorDays: '旧向量文件最短保留期（天）',
      retentionHint: '记忆不会被此功能删除。默认只预览；关闭预览后仍需分别启用孤儿日志和会话绑定清理。向量清理也默认只预览。',
      sleepConsolidation: '空闲后整理记忆',
      sleepAfterIdleMinutes: '空闲多久后整理（分钟）',
      autoCurateEveryHours: '全局自动提炼间隔（小时，0=关闭）',
      autoCurateSessionLimit: '每次最多纳入的对话数',
      consolidationModelMode: '整理模型',
      consolidationReasoningEffort: '整理思考强度',
      consolidationReasoningInherit: '跟随当前会话',
      consolidationReasoningOff: '关闭',
      consolidationReasoningLow: '低',
      consolidationReasoningMedium: '中',
      consolidationReasoningHigh: '高',
      consolidationReasoningHint: '只影响后台整理 worker。抽测中 medium 的整理成本最低，通过数不低于 off/high；off 在该路由下仍会产生推理。',
      consolidationRunner: '整理执行器',
      consolidationRunnerFork: '每窗新 fork（默认）',
      consolidationRunnerWorker: '持久 worker（省上下文）',
      consolidationRunnerHint: 'fork 每窗新建一次整理会话，上下文最干净；worker 跨窗复用同一会话，按模型最多复用 16 窗，空闲超过 90 分钟或更换整理模型后换新。实际节省取决于缓存命中。切换从下一窗生效，无需重启。',
      consolidationRunnerExperimental: '实验功能',
      consolidationModeInherit: '继承当前会话',
      consolidationModeHost: '指定宿主模型',
      consolidationModeCustom: '自定义接入点',
      consolidationHostProvider: '宿主 Provider',
      consolidationHostModel: '宿主模型',
      consolidationProviderPick: '选择 provider',
      consolidationModelPick: '选择模型',
      consolidationCatalogLoading: '正在读取宿主模型目录…',
      consolidationCatalogDegraded: '拿不到宿主模型目录（或目录为空），直接按 provider/model 手填。',
      consolidationHostHint: '这里列出的是宿主已配置的 provider/route，整理 fork 直接指名它，不新建连接。',
      consolidationKeyKeep: '已配置，留空保持不变',
      consolidationKeyEmpty: '选填；本地网关可以没有 key',
      consolidationCustomModel: '模型 ID',
      consolidationCustomApiLabel: '线协议',
      consolidationDiscover: '拉取模型列表',
      consolidationDiscoverDone: '拉到 {n} 个模型',
      consolidationDiscoverFailed: '拉取失败',
      consolidationCustomHint: '每次整理前自动注册这个接入点（无需重启），失败自动降级回继承并在日志里说明；API key 只存本地，不进日志。',
      consolidationCustomUnavailable: '这台宿主缺少挂载自定义接入点的能力（llm.registerAdapter 或 PiAiAdapter 不在），改用「指定宿主模型」或「继承当前会话」。',
      curatorModel: '全局整理模型',
      curatorModelHint: '全局记忆提炼用的模型，格式 provider/model，留空跟随当前会话；与上面的私有整理模型是两条路。',
      memoryMode: 'MemU 存储模式',
      memoryModeHint: '内置 node:sqlite 引擎始终将数据保存在本机；此项同步写入 ~/.memu/config.env 的 MEMU_MEMORY_MODE 供外部兼容读取。',
      builtinEngineHint: '当前使用内置 node:sqlite + FTS5 引擎，旧版 Python/uv 引擎只作为可清理的遗留文件保留。',
      memoryBackend: '记忆后端',
      backendAgent: '本地（会话 Agent）',
      backendApi: '启用向量库',
      backendAgentHint: '由当前对话的 Agent 在本地 JSON/索引路径中总结与写入；不启用 MemU、worker 或 embedding。',
      backendApiHint: '启用向量库后，选择本地受管模型或 API embedding；MemU 仍在本地存储与检索。',
      vectorSource: 'Embedding 来源',
      vectorSourceLocal: '本地',
      vectorSourceApi: 'API',
      vectorSourceHint: '本地使用已校验的 loopback embedding worker；API 使用下方 MemU embedding 服务配置。',
      managedVectorStatus: '状态',
      managedVectorDownloading: '下载中',
      managedVectorVerifying: '校验中',
      managedVectorFailed: '失败',
      managedVectorProgress: '下载进度',
      managedVectorCurrent: '当前文件',
      managedVectorRetry: '重试',
      managedVectorRebuilding: '重建中',
      managedVectorGeneration: '代际',
      managedVectorNoCatalog: '模型目录暂不可用，请稍后刷新。',
      engineLatestVersions: '最新版本',
      engineLatestHint: '从 PyPI 主动查询；插件只安装声明的推荐版本，不会自动追最新。',
      engineQueryVersions: '查询最新版本',
      engineQuerying: '查询中…',
      engineQueryFailed: '查询失败，可稍后重试',
      engineLatestTag: '最新',
      habitsInjection: '生活质感（时段感受）',
      decay: '残留强度',
      accessed: '上次想起',
      neverAccessed: '还没被想起过',
      peakTag: '高峰',
      anniversaryTag: '纪念日',
      dueDateTag: '日期',
      salientDateLabel: '日期（MM-DD 每年复现，YYYY-MM-DD 一次性）',
      salientDatePlaceholder: '例如 10-29 或 2026-10-29，留空则不设日期',
      moodTag: '情绪',
      arousalLabel: '激活',
      dominanceLabel: '掌控',
      emotionSourceLabel: '来源',
      emotionSourceModel: '模型标注',
      emotionSourceSession: '会话心情',
      emotionSourceContent: '正文识别',
      emotionSourceUnknown: '未知',
      reviews: '待复核',
      reviewsEmpty: '没有等待复核的记忆。',
      reviewScopePrivate: '私有库',
      // 集合吸收（absorb）复核与撤销。
      absorbTag: '集合吸收 · {n} 条',
      absorbSourcesTag: '集合记忆 · {n} 条来源',
      absorbUndo: '撤销合并',
      absorbUndone: '已撤销合并，来源记忆已恢复',
      absorbSourcesLabel: '吸收来源',
      absorbLinksLabel: '关联记忆',
      accuracyTag: '细节未必准',
      accept: '接受',
      reject: '丢弃',
      reviewAccepted: '复核已通过，记忆转为活跃。',
      reviewRejected: '复核未通过，记忆已归档（可在已归档里恢复）。',
      reviewReason: '原因',
      noMemoriesView: '这个记忆库还是空的。可以先在对话里让 agent 记点什么，或用上面的表单手写一条。',
      browseActiveTab: '活跃',
      browseArchivedTab: '已归档',
      browseArchivedEmpty: '这个库目前没有已归档的记忆。归档只是把记忆移出注入与召回、正文还在——清理就在这一页做。',
      browseArchivedHint: '删除是永久的：正文会从索引和引擎里一起拿走，之后既不能召回也不能恢复。所以先点一下「删除」，再点「确认删除」。',
      deleteForever: '删除',
      confirmDelete: '确认删除',
      cancelDelete: '取消',
      descOverview: 'MemU / Python 引擎的安装、修复、版本与备份。',
      descConnection: '选择词法或向量召回；本地向量需先分别下载运行时与模型，再切换重建。',
      descSettings: '注入频率、召回条数、衰减与自动化。',
      descLibraries: '同文件夹的对话自动共用一个记忆库；删除对话不会删除记忆。',
      descBrowser: '按库浏览、手写、修改、归档与导出记忆。',
      descGlobal: '跨对话共享的全局记忆，由非主 agent 的 curator 提炼。',
      descPrompts: '记忆相关的提示词可编辑、可恢复默认，并随插件版本更新。',
      pageFolders: '文件夹',
      descFolders: '每个工作区文件夹两个开关：私有记忆决定这个文件夹里的对话是否共用本地记忆库；全局记忆决定是否注入跨对话共享的长期记忆。关闭开关不会删除已有记忆。',
      folderPrivate: '私有记忆',
      folderGlobal: '全局记忆',
      folderNoLibrary: '尚无私有库',
      folderMissing: '已不在 DSH 工作区',
      folderEmpty: '还没有工作区文件夹。先在 DSH 里添加一个文件夹，这里就会出现它的记忆开关。',
      folderPrivateHint: '让这个文件夹里的对话共用一个私有记忆库',
      folderGlobalHint: '让这个文件夹里的对话读取全局记忆',
      folderSaveFailed: '保存失败',
      installStep: '当前步骤',
      installElapsed: '已用时',
      installLog: '安装日志',
      stepResolvingPython: '解析 Python',
      stepCreatingVenv: '创建虚拟环境',
      stepInstallingDeps: '安装依赖',
      stepVerifying: '校验 CLI',
      stepBackingUp: '备份记忆',
      stepReady: '完成',
      stepFailed: '失败',
      newSessionPrompt: '新会话弹窗',
      embedding: 'MemU Embedding',
      embedSource: '向量服务位置',
      embedSourceLocal: '本地',
      embedSourceRemote: '远程',
      embedSourceLocalHint: '本机的 OpenAI 兼容向量服务（例如 Ollama：{url}，模型 {model}）。DSH 自身没有 embedding 能力，所以“本地”要求你自己先把该服务跑起来；不需要厂商 API key。',
      managedVector: '受管本地向量模型',
      managedVectorHint: '下载固定制品到插件数据目录；运行时和模型都校验通过后，选择模型会自动重建，旧向量空间保留到新空间切换完成。',
      managedVectorDownload: '下载并校验',
      managedVectorNotDownloaded: '未下载',
      managedVectorDownloadFailed: '下载失败',
      managedVectorDownloadRetry: '重试下载',
      managedVectorDownloadCancelled: '下载已取消',
      managedVectorNeedsDownload: '需重新下载',
      managedVectorSelected: '已选待切换',
      managedVectorNoSource: '暂无可用下载源',
      managedVectorSelect: '选择待切换',
      managedVectorSwitch: '切换并重建',
      managedVectorRollback: '回滚上一空间',
      managedVectorTest: '测试当前模型',
      managedVectorActive: '当前生效',
      managedVectorRequested: '待切换',
      managedVectorInstalled: '已安装',
      managedVectorPending: '待核验',
      managedVectorUnavailable: '不可用',
      managedVectorSizePending: '大小待核验',
      managedVectorFailure: '操作失败',
      managedVectorRuntimeHint: '没有检测到已核实的本地运行时。点「下载运行时」把目录里 pin 住的制品装进插件数据目录：不需要手动设置 DSH_MEMU_EMBED_RUNTIME_DIR，也不需要另起 Ollama。',
      managedVectorRuntimeMissing: '运行时未安装',
      managedVectorRuntimeInstalling: '运行时安装中',
      managedVectorRuntimeInstalled: '运行时已就绪（受管）',
      managedVectorRuntimeConfigured: '运行时已就绪（环境变量）',
      managedVectorRuntimeFailed: '运行时安装失败',
      managedVectorRuntimeUnsupported: '此平台没有已核实的运行时制品',
      managedVectorRuntimeInstall: '下载运行时',
      managedVectorRuntimeSource: '运行时下载源',
      managedVectorRuntimeSourceHint: '下载中请先停止再切换源；已下载的字节会保留，并从新源续传。每个制品仍要过目录里 pin 住的 sha256。',
      managedVectorPause: '暂停',
      managedVectorStop: '停止',
      managedVectorResume: '继续下载',
      managedVectorPaused: '已暂停',
      managedVectorStopped: '已停止',
      managedVectorSpeed: '速度',
      managedVectorRuntimeTitle: '运行环境',
      managedVectorModelsTitle: '模型',
      managedVectorSource: '下载来源',
      managedVectorSourceHint: '模型文件的下载渠道；每个来源均校验文件完整性。',
      managedVectorReady: '已就绪',
      vectorRebuildTitle: '重建进度',
      vectorStagePreparing: '准备中',
      vectorStagePrepared: '已准备',
      vectorStageSyncing: '写入向量',
      vectorStageSwitching: '切换中',
      vectorStageFailed: '失败',
      vectorStageCommitted: '已切换',
      managedVectorCommitted: '已写入',
      managedVectorSkipped: '跳过',
      managedVectorFailedCount: '失败',
      vectorSwitchDoneHint: '新记忆会自动写入这个向量空间；召回已切到向量路径。',
      vectorAbortedHint: '重建已停止，当前向量空间未改变；再次点击可续建。',
      managedVectorAborted: '已停止',
      vectorRouteLabel: '召回路由',
      vectorRouteLocal: '本地向量',
      vectorRouteRemote: '远程向量',
      vectorRouteLexical: '词法',
      vectorIndexedTag: '已入向量库',
      vectorIndexedMigrated: '已入向量库（迁移）',
      vectorIndexedNow: '当前已入向量库',
      vectorIndexedUnit: '条',
      vectorSwitchWrote: '切换时写入',
      managedVectorConfirmDownload: '确认下载并校验模型制品？运行时需另行下载。',
      managedVectorPrerequisites: '使用顺序：确认内置引擎 → 下载运行时 → 下载并选择已核验模型；选择后自动重建。重建期间保持词法召回，按钮用于失败重试或手动强制重建；不需要 Ollama 或手动环境变量。',
      managedVectorSwitchBlocked: '切换前请先下载已核验的运行时，并下载、选择模型。',
      managedVectorConfirmSwitch: '确认切换？这会在新空间重建向量并短暂冻结写入。',
      managedVectorConfirmRollback: '确认回滚到上一向量空间？',
      managedVectorRetention: '备份最多保留 3 份，较旧的完整备份会自动清理。',
      embedSourceRemoteHint: '用你自己填写的 provider / Base URL / API Key 调第三方向量服务。',
      embedKeyNotNeeded: '本地向量服务无需 API Key',
      embedKeyRemoteHint: '只有远程向量服务需要填写 API Key',
      testConnectionHint: '连不上向量服务 {url}。请先启动本机服务（例如 ollama serve），并确认模型 {model} 已拉取；这与 API Key 无关。',
      embedSourceSwitched: '已切换向量位置',
      provider: 'Provider',
      model: 'Embedding 模型',
      baseUrl: 'Base URL',
      apiKey: 'API Key',
      keyConfigured: '已配置，留空不修改',
      keyMissing: '未配置',
      saveConfig: '保存配置',
      testConfig: '测试',
      clearKey: '清除密钥',
      summaryHint: '整理模型请在下方“整理模型”设置中选择继承宿主、宿主模型或自定义 OpenAI 兼容接入点。',
      summaryModel: '总结模型',
      summaryBaseUrl: '总结 Base URL',
      summaryApiKey: '总结 API Key',
      testOk: '测试通过',
      configPath: '配置文件',
      configSaved: '已保存',
      pageOverview: 'MemU 引擎',
      pageConnection: '连接与向量',
      pageSettings: '记忆设置',
      pageLibraries: '记忆库',
      pageGlobal: '全局记忆',
      pagePrompts: '提示词',
      pageStats: '统计',
      descStats: '这个库最近在长还是在睡、哪几条从没被想起、写得多还是用得多。',
      statsWindow: '近 {days} 天',
      statsScope: '统计范围',
      statsWritten: '写入',
      statsInjected: '注入',
      statsRecalled: '召回',
      statsArchived: '归档',
      statsActivity: '活跃度',
      statsActivityHint: '每天有多少条记忆真正进入上下文。空着的那天不是出错，只是没有记忆被写、也没有被想起。',
      statsActivityEmpty: '近 30 天没有记忆进入上下文',
      statsDistribution: '命中分布',
      statsDistributionHint: '一个点一条记忆：越靠右写得越早，越靠上被注入得越多。长期躺在右下角的那批，就是该归档的。',
      statsDistributionEmpty: '还没有可画的记忆。',
      statsScatterIdle: '还没有记忆被注入过。等它们被召回一次，这里才有分布。',
      statsHealth: '库健康度',
      statsActive: '活跃',
      statsAvgStrength: '平均残留强度',
      statsStale: '最久没被想起',
      statsStaleEmpty: '每条都还在被想起。',
      statsStaleDays: '{days} 天没动静',
      statsStaleToday: '今天还动过',
      statsRatio: '写读比',
      statsRatioHint: '近 7 天写入与注入的条数。长期大于 1 说明写得比用得多，该收紧提示词了。',
      statsRatioBusy: '写得比用得多',
      statsUnavailable: '统计文件读不出来（原文件已保留），这个库暂时没有数据。记忆本身不受影响。',
      statsNoLibrary: '还没有记忆库；统计从第一条记忆开始。',
      statsShown: '显示 {shown} / {total} 条',
      pageConfig: '设置',
      openWebUi: 'WebUI',
      openWebUiHint: '打开完整 WebUI：记忆、引擎、设置、文件夹、提示词（浏览器拦下新标签页时在应用内打开）',
      pageBinding: '当前对话',
      pagePrivate: '私有记忆',
      pageBrowser: '记忆浏览',
      browser: '记忆浏览',
      reload: '读取',
      browse: '浏览',
      export: '导出 JSON',
      importJson: '导入 JSON',
      importHint: '选择导出的 JSON 或图片 ZIP。按正文去重；已归档与失效条目跳过；老版本里限定在某段对话的条目会按「共享」导入，并在报告里单独列出（要收窄请补 context 字段）。',
      importDone: '导入完成（新增 / 跳过）',
      importAdjusted: '已按新语义调整',
      importEngineWarning: '记忆已写入索引，但引擎提交失败，语义检索暂时看不到它们',
      newMemory: '新建记忆',
      memoryTitle: '标题（可留空）',
      memoryContent: '记忆内容',
      add: '写入',
      browserIndexOnly: '显示本地索引，正文以此为准。',
      browseSearch: '搜索本库',
      browseSearchPlaceholder: '按标题、正文、ID 或标签过滤当前记忆库…',
      browseSearchClear: '清空',
      browseLoadMore: '显示更多',
      browseLoadingFull: '正在加载完整正文…',
      // Enum display labels. Stored values stay English; only these flip with locale.
      layerLongTerm: '长期记忆',
      layerAnchor: '锚点记忆',
      layerMustRemember: '永久记忆',
      stActive: '使用中',
      stArchived: '已归档',
      stSuppressed: '已压制',
      stSuperseded: '已被取代',
      stPendingReview: '待复核',
      dmGeneral: '通用',
      dmCoding: '编程',
      dmRp: '角色扮演',
      dmMixed: '混合',
      dmUniversal: '跨领域通用',
      dmPersonal: '个人',
      dmOther: '其他',
      dmUnknown: '未知',
      dmProjectPrefix: '项目：',
      modeSmart: '智能（每回合最多一次）',
      modeAnchor: '只放锚点',
      modePerTurn: '每回合都检索',
      modeOff: '关闭',
      marginalizedTag: '边缘化',
      openLoopTag: '未了之事',
      layerShortTerm: '短期',
      stExpired: '已过期',
      discCanTell: '可以说',
      discOnlyIfAsked: '问才说',
      discNeverSay: '别说出口',
      ownerMe: '我',
      ownerUs: '我们',
      ownerAboutUser: '关于他',
      ownerAboutProject: '关于项目',
      visShared: '共享',
      visSecret: '秘密',
      sourceUserSaid: '对方的话',
      sourceInferred: '我推断',
      sourceImagined: '我编的',
      sourceTold: '转述',
      disclosureLabel: '说出口径',
      sourceLabel: '来源',
      ownerLabel: '归属',
      visibilityLabel: '可见范围',
      relevanceThreshold: '检索相关度下限（相对最高分，0=不限）',
      shortTermExpires: '过期',
      engineNotInstalled: '未安装',
      engineIsInstalled: '已安装并就绪',
      engineVersionHistory: '历史版本',
      engineCurrentTag: '使用中',
      engineRecommendedTag: '推荐',
      engineNotInstalledRow: '本机没有该版本的运行环境',
      engineSwitchTo: '切换到此版本',
      engineSwitchConfirm: '切换到 {version}？\n\n切换前会自动备份记忆数据。若该版本自检不通过则不会切换。',
      engineSwitchBlocked: '只有已经装好的版本才能切换。推荐版本请用「{action}」按钮安装。',
      engineRepair: '修复',
      engineInstall: '安装',
      engineSourceLabel: '安装源',
      engineInstalledAt: '安装时间',
      archivedLibraries: '归档记忆库',
      noArchived: '没有归档的记忆库。',
      archivedHint: '文件夹从 DSH 移除或在本机消失后，记忆库会自动归档；记忆不会被删除，需要你手动删除，或设置自动删除天数。',
      restore: '恢复',
      deleteLibrary: '彻底删除',
      deleteLibraryConfirm: '彻底删除记忆库 {name}？这会删掉它的 MemU 数据库和索引，无法恢复。',
      scopeMissing: '文件夹不存在',
      purgeArchivedAfterDays: '归档清理候选阈值（天，0=不提示）',
      engineVersionHint: '插件升级后旧版本仍留在本机，可以切回去。切换前自动备份，切换前会先自检。',
      engineNoVersions: '还没有装过任何版本，点「安装」装上推荐版本。',
      engineUsableTag: '可用',
      engineBrokenTag: '自检失败',
      engineUnprobedTag: '未自检',
      engineProbedAt: '自检时间',
      engineRemoveVersion: '删除',
      engineRemoveConfirm: '删除版本 {version}？只删除本机引擎目录，记忆数据不动。',
      enginePrune: '清理旧版本',
      enginePruneDone: '已清理 {removed} 个旧版本，保留 {kept} 个。',
      legacyRuntimeAvailable: '检测到旧版 uv / MemU 运行时文件',
      legacyRuntimeHint: '当前使用内置 node:sqlite。删除只会移除列出的旧版引擎文件，不会删除记忆库、索引或当前启用的向量运行时。',
      legacyRuntimeKindEngine: '旧 MemU Python 引擎 {version}',
      legacyRuntimeKindUv: '旧版 uv 二进制运行时',
      legacyRuntimeKindPython: '旧版托管 CPython 运行时',
      legacyRuntimeKeep: '保留',
      legacyRuntimeReview: '删除',
      legacyRuntimeOpen: '查看/清理旧版运行时',
      legacyRuntimeModalTitle: '清理旧版 uv / 运行时文件？',
      legacyRuntimeConfirmHint: '确认再次删除以下 {count} 项旧运行时文件？删除后不可撤销。',
      legacyRuntimeDelete: '再次确认删除这些旧文件',
      legacyRuntimeDeleted: '旧版运行时文件已删除',
      legacyRuntimeKept: '已保留旧版运行时文件',
      backups: '备份',
      descBackups: '切换引擎和恢复备份前都会自动备份。备份含 state.json、index/*.json、manifest 与引擎信息，带 sha256 校验。',
      noBackups: '还没有备份。',
      backupNoManifest: '旧格式备份（无校验）',
      backupRestore: '恢复',
      backupDelete: '删除',
      backupDeleteConfirm: '删除备份 {name}？这个备份目录会被永久删除，不能撤销。',
      backupRestoreConfirm: '用备份 {name} 覆盖当前数据？当前数据会先自动备份一次。',
      backupRestored: '已恢复，数据已重载。',
      organizedRemote: '已由远程模型整理，写入 {count} 条记忆',
      organizedAgent: '已在后台子会话里整理，你的对话不会多出一轮',
      save: '保存',
      settingsReset: '恢复默认',
      settingsResetConfirm: '确认恢复默认？',
      libraries: '记忆库',
      noLibraries: '暂无记忆库。',
      newLibrary: '新建记忆库',
      name: '名称',
      create: '创建',
      scope: '文件夹',
      privateCount: '私有记忆',
      pinned: '永久记忆',
      bound: '绑定对话',
      consolidateNow: '手动整理',
      consolidateHint: '为本库绑定的对话发起整理（与侧边栏同一通道，每次最多 5 个，正在整理的会跳过）。整理会产生模型调用成本。',
      consolidateNone: '该库没有可整理的绑定对话',
      consolidateStarted: '已发起整理 {started} 个对话（正在整理 {running}，失败 {failed}）{rest}',
      consolidateRest: '，剩余 {n} 个未处理',
      globalMemory: '全局记忆',
      prompts: '提示词',
      promptCustom: '自定义',
      promptDefault: '默认',
      promptUpdated: '默认版本已更新',
      promptSave: '保存',
      promptReset: '恢复默认',
      promptResetAll: '全部恢复默认',
      promptGroupGeneral: '通用',
      promptGroupRp: 'RP（角色扮演）',
      promptGroupCoding: 'Coding（编码）',
      promptGroupGeneralHint: '所有会话都会用；变体缺失时回落到这里',
      promptGroupVariantHint: '只在该领域的会话生效',
      promptInherited: '沿用通用稿',
      promptScopePrivate: '私有记忆',
      promptDomainNew: '新类型名',
      promptDomainRemove: '删除这个类型页',
      promptDomainRemoveConfirm: '删除类型页 {name}？已写的这一页内容文件不会自动删除，但会从列表里消失。',
      promptPageEmpty: '这个类型页下没有提示词。只有分层提示词（指南、策略、整理）会按类型分开。',
      promptScopeGlobal: '全局记忆',
      variables: '变量',
      curation: '提炼全局记忆',
      startCuration: '开始提炼',
      curationExecutor: '执行者会话',
      curationExecutorPick: '请选择执行者会话',
      curationExecutorHint: '执行者仅提供 curator 的运行上下文；下方勾选的来源会话才是提炼材料。',
      curationSources: '来源会话（可多选）',
      noLiveSession: '没有活跃对话可作为 curator 的父会话。',
      privateMemory: '私有记忆',
      currentLibrary: '当前记忆库',
      domain: '领域',
      domainPromptHint: '决定这次对话的提示词与记忆过滤；写代码请选 Coding，角色扮演选 RP。',
      usePrivate: '使用私有记忆',
      useGlobal: '使用全局记忆',
      organize: '整理这次对话',
      initMemory: '初始化记忆库',
      noBinding: '这个对话还没有绑定记忆库。',
      noConversation: '未选择对话',
      noConversationHint: '记忆默认关闭。选中一个对话后（或在对话里手动打开私有/共享记忆）才会加载并注入；这里不会把全部记忆默认铺开。',
      unnamedLibrary: '未命名记忆库',
      needsWorkspaceFirst: '这个对话还没有选工作区文件夹。记忆库就是文件夹，请先在上方选择文件夹再初始化。',
      layerFolder: '文件夹',
      layerConversation: '当前对话',
      currentConversation: '当前对话',
      folderNoMemory: '这个文件夹没有启用记忆。到 设置 → 文件夹 里打开私人或全局记忆后，这里才会生效。',
      conversationNoMemory: '这个对话已关闭记忆。可以在下方打开私人或全局记忆。',
      folderExpand: '展开这个文件夹下的对话',
      folderNoSessions: '这个文件夹下还没有记忆对话。',
      untitledSession: '未命名对话',
      folderSwitchOff: '这个文件夹已关闭该项记忆；先到 设置 → 文件夹 打开。',
      clampedNotice: '文件夹没有启用这一层记忆，开关无法打开。',
      noPrivate: '暂无私有记忆。',
      noGlobal: '暂无全局记忆。',
      archive: '归档',
      memoryPromptTitle: '这次对话要使用记忆吗？',
      memoryPromptBody: '记忆保存在 ~/.dsh/dsh-memu-memory/，删除对话不会删除记忆。',
      chooseLibrary: '选择已有记忆库',
      createLibrary: '新建记忆库',
      folderLibrary: '用文件夹自带的记忆库',
      memOffTitle: '不用记忆',
      memOffDesc: '这段对话什么都不记。已有记忆仍留在磁盘上，之后可以在侧边栏改。',
      memPrivateTitle: '只用私有记忆',
      memGlobalTitle: '只用全局记忆',
      memGlobalDesc: '不建私有记忆库，只用跨对话记住的偏好、工具和工作方式。',
      memPrivateDesc: '记住这段对话，并和这个文件夹下的其它对话共用同一个记忆库。',
      memBothTitle: '私有 + 全局',
      memBothDesc: '再加上跨对话记忆：你的偏好、工具链、工作方式。与私有记忆冲突时，以私有记忆为准。',
      memBlockedByFolder: '这个文件夹已关闭记忆——先到 设置 → 文件夹 打开。',
      scopeNotApplied: '记忆开关没写进当前对话（写入后读回的仍是旧值）',
      advanced: '高级：换一个记忆库',
      rememberChoice: '记住我的选择，下次新对话直接用',
      confirm: '确定',
      later: '稍后',
      // —— 词典页 ——
      pageLexicon: '词典',
      descLexicon: '每个记忆库一本词典，另加一本全局词典：黑话、梗、触发词与术语的释义、归档与命中统计。',
      lexiconScope: '词条管理',
      lexiconNoLibrary: '还没有记忆库；词典随私有记忆库创建，全局词典现在就能用。',
      lexiconGlobalScope: '全局词典',
      lexiconAllScope: '全部词典',
      lexiconAllHint: '这里把全局词典和所有私有库的词条合并展示，每张卡片标注它来自哪一本；编辑、归档、删除仍作用在词条所属的那本词典上。要新建词条请先切到具体的一本（全局词典或某个私有库）——聚合视图没有唯一的写入目标。注入与模型检索不受此视图影响，仍按召回作用域合并。',
      lexiconAllPartial: '部分词典不可读，已跳过：{books}',
      lexiconGlobalHint: '全局词典与全局记忆同构：每个会话都读得到它（锚点摘要、本回合匹配、memu_lexicon_search），但只有你能写——模型与整理链路只写各自的私有记忆库。没写领域的词条不分领域都可见。',
      lexiconBrowseScopeHint: '这里选的是「正在看哪一本」：只列该库（或全局词典）自己的词条；选「全部词典」则合并所有书。注入与模型检索按召回作用域合并——当前库 + 全局词典，开了「跨库召回」再加上同领域的其它库（见记忆设置页）。',
      lexiconTotal: '共 {total} 条',
      lexiconTerm: '词条',
      lexiconKind: '类型',
      lexiconAllKinds: '全部类型',
      lexiconKindSlang: '黑话',
      lexiconKindMeme: '梗',
      lexiconKindTrigger: '触发词',
      lexiconKindTerm: '术语',
      lexiconMeaning: '释义',
      lexiconUsage: '用法',
      lexiconAliases: '别名（逗号分隔）',
      lexiconExamples: '例句（每行一条）',
      lexiconSensitivity: '敏感度',
      lexiconSensitivityAll: '全部敏感度',
      lexiconNormal: '普通',
      lexiconSensitive: '敏感',
      lexiconStatus: '状态',
      lexiconAllStatus: '全部状态',
      lexiconStPending: '待审',
      lexiconStRejected: '已驳回',
      lexiconPending: '待审',
      lexiconApprove: '通过',
      lexiconReject: '驳回',
      lexiconHits: '命中次数',
      lexiconStrength: '强度',
      lexiconSourceMemory: '来源记忆 ↗',
      lexiconSearch: '搜索词条 / 释义 / 别名',
      lexiconNew: '新建词条',
      lexiconCreate: '写入词典',
      lexiconEdit: '编辑词条',
      lexiconSaveDone: '词条已保存。',
      lexiconReviewDone: '审核完成。',
      lexiconAddDone: '词条已写入。',
      lexiconDelete: '删除词条',
      lexiconDeleteHint: '删除是永久的：先点一下「删除词条」，再点「确认删除」。',
      lexiconDeleted: '已删除 {n} 条词条。',
      lexiconPrev: '上一页',
      lexiconNext: '下一页',
      lexiconPageOf: '第 {page} / {pages} 页',
      lexiconEmpty: '这个词库还没有词条。',
      lexiconNoMatch: '没有匹配的词条。',
      lexiconTabActive: '使用中 ({n})',
      lexiconTabArchived: '已归档 ({n})',
      lexiconArchivedEmpty: '没有已归档的词条。',
      lexiconArchive: '归档',
      lexiconRestore: '恢复',
      lexiconArchiveDone: '词条已归档，可随时恢复。',
      lexiconRestoreDone: '词条已恢复。',
      lexiconArchivedCount: '已归档 {n} 条词条。',
      lexiconRestoredCount: '已恢复 {n} 条词条。',
      lexiconCardUsage: '用法',
      lexiconCardAliases: '别名',
      loading: '加载中…',
      // ── 词典提案态、实体可见性与帮助页 ──
      lexiconProposal: '提案',
      lexiconPendingEmpty: '没有待审的词条提案。',
      lexiconHitsDetail: '命中明细：候选 {candidate} · 注入 {injection} · 查询 {query}',
      orphanPruneHint: '这些实体当前没有记忆或关系引用。启动时的孤立节点清理可能移除它们；需要保留时，请先建立连接。',
      // —— 自动关联：待确认实体 ——
      anchorReviewTitle: '待确认实体',
      anchorReviewHint: '后台按记忆证据自动复核名称；证据充分才确认并补挂提及。已复核项折叠保留，证据变化后重新检查。',
      anchorReviewed: '已复核 / 待补证',
      anchorNominations: '候选名称（待自动复核）',
      autoReviewAnchors: '自动复核实体名称',
      reviewIntervalHours: '复核间隔（小时）',
      reviewBatchSize: '每批复核条目数',
      reviewModel: '复核模型',
      reviewModelInherit: '跟随主宿主',
      reviewScheduleHint: '承诺/未结案事项与实体名称的复核共用这组节流：攒够一批条目，或距上次复核已过间隔，才发起一次只读复核。默认 12 小时一批 8 条，两项都可自定义，不设上限。',
      reviewModelHint: '留空即跟随主宿主（当前会话的 provider/model）。复核是只读的：只判断证据够不够，不改记忆正文。',
      expiredDraftRetentionDays: '过期草稿保留天数',
      anchorConfirm: '确认',
      anchorExistingEntity: '已有实体',
      anchorNoCandidates: '没有新的候选。',
      anchorConfirmedDone: '已确认 {n} 个实体，提及边已补挂。',
      anchorStats: 'df {df} · 凝聚 {cohesion} · 边界 {freedom}',
      autoLinkMode: '自动关联',
      autoLinkSuggest: '只出候选（推荐）',
      autoLinkDeterministic: '确定性写边',
      autoLinkOff: '关闭',
      autoLinkHint: '“只出候选”不按统计写边，人工确认或自动复核通过后会补挂提及；“确定性写边”还维护 conflicts_with / supersedes / 同 fact_key 的字段证据。词面相似度与向量永远不建边。',
      autoRepairEntityFragments: '升级后自动合并名字碎片',
      autoRepairEntityFragmentsHint: '旧版本把中文名的滑窗片段当成了独立人物（两个节点其实是同一个人）。本版本首次启动会扫一遍并在**写入前备份**，但只合并可证明的那一类：片段能首尾重叠重建成一个在正文里出现过的完整名，或短名在正文里从未独立于长名出现。只是名字相近（编辑距离、共同字）的候选一律不自动合并；在「MemU 记忆」页的「实体待处理」查看未能由 AI 安全裁决的候选，结合记忆证据逐对核对；关系图谱仍保留原有管理入口。关闭此项 = 连可证明的也不动。',
      firstRunTitle: '先建一个记忆库',
      firstRunDesc: '还没有任何记忆库。新建一个私有库后，会话里的记忆才有地方落。',
      firstRunGoLibraries: '去新建库',
      firstRunGuide: '查看快速上手',
      pageHelp: '帮助',
      descHelp: '按步骤完成第一次记忆验证，再学习向量、关系管理与排错',
      helpQuickStart: '快速开始',
      helpTutorialDesc: '每一步都有操作、成功标志和排错入口；切换步骤不会修改记忆或设置。',
      helpTutorialSteps: '上手步骤',
      helpTutorialProgress: '步骤',
      helpTutorialExpected: '怎样确认成功',
      helpTutorialTrouble: '没有看到预期结果',
      helpTutorialPrevious: '上一步',
      helpTutorialNext: '下一步',
      helpTutorialDiagnose: '检查诊断',
      helpTutorialReference: '按主题查阅',
      helpTutorialReferenceHint: '从当前问题进入；完整说明和标注表在下方。',
      helpStep1Title: '创建记忆库',
      helpStep1Expected: '「记忆库」列表出现新库。已有库可以直接复用，不必为每段对话新建。',
      helpStep1Trouble: '创建失败先检查目录写权限与诊断。先确认目标库，不要用删除再新建来处理读取错误。',
      helpStep2Title: '绑定当前会话',
      helpStep2Expected: '会话侧栏显示目标库，私有记忆开关开启；频道、角色、世界线、分支与这段对话一致。',
      helpStep2Trouble: '独立 WebUI 不一定代表当前对话。回到 DSH 会话的记忆侧栏完成绑定；文件夹策略关闭的作用域无法由会话重新开启。',
      helpStep3Title: '开启并验证注入',
      helpStep3Expected: '设置显示选中的模式。下一条真实人类消息之后，出现可折叠的记忆规则或标题卡；空库没有召回卡是正常的。',
      helpStep3Trouble: '检查是否选了 off、文件夹/会话开关、domain 与上下文是否匹配；工具回执或心跳不会触发新一轮注入。',
      helpStep4Title: '写入、搜索与纠正',
      helpStep4Expected: '用一条不含隐私的测试事实写入已绑定私有库。在记忆页搜索到它，打开全文；纠正后重搜能看到新内容。',
      helpStep4Trouble: '写入和召回是两条链路。先确认库、域与状态，再看日志中的写入/召回；待复核、secret 或其他上下文内容不会自动注入。',
      helpStep5Title: '维护词典与黑话',
      helpStep5Expected: '词条在正确的库和 domain 中显示为使用中。用自然语句提及它后，检查是否召回；归档后应停止自动注入。',
      helpStep5Trouble: '关键词与语义召回都服从来源、域、上下文与敏感含义限制；sensitive 只能由用户修改，不要用扩大权限来绕过过滤。',
      helpStep6Title: '启用真实向量',
      helpStep6: '在「连接与向量」下载并校验运行时、模型，激活向量档案，再重建索引。用不同措辞询问已保存的事实，检查召回路线与实际命中。',
      helpStep6Expected: '运行时和模型就绪，存在 active 向量代际，已入向量数量增长；日志中的向量检索确实返回目标条目。',
      helpStep6Trouble: '安装完成不等于向量激活。区分引擎、embedding 运行时、模型、代际与重建错误；仅显示关键词回退不能证明向量验证通过。',
      helpStep7Title: '整理关系与候选',
      helpStep7: '打开关系图谱查看完整圆环，使用缩放或搜索定位节点。左键拖动可调整位置；右键固定或解除固定。在管理入口建立或移除连接，逐组核对相似实体候选。',
      helpStep7Expected: '连接显示正确的两端与关系类型；合并前核对来源与影响范围。名字相似只是候选，确认后才融合；排除/归档的结果可重新检查。',
      helpStep7Trouble: '缩到最小时屏幕上的点可能挤在一起，进入簇后再检查。看不到候选时检查库和域筛选；不要把名字相近当作同一实体的证据。',
      helpGoTo: '前往 →',
      helpStep1: '新建一个私有库：在「记忆库」页新建。成功时列表里出现当前项目的库，文件夹页也能看到它。',
      helpStep2: '在会话里绑定库：在对话中让助手调用 memu_bind（或发送 /memu 绑定），或在新会话卡里选定作用域。成功后侧栏会话卡显示已绑定这个库。',
      helpStep3: '选择注入模式：在设置的「注入模式」里选 smart（按需）/ anchor-only（只锚点）/ per-turn（每轮）/ off（关闭）。成功时状态卡显示已选模式，下一轮按它注入。',
      helpStep4: '在记忆页确认与修正：MemU 记忆页列出召回与写入的条目。点开抽屉看全文、改错字、归档不需要的内容；成功时改动立即生效。',
      helpStep5: '在词典页维护黑话：AI 写入的词条会自动 active 并参与注入；你可以编辑、归档/恢复、彻底删除，sensitive trigger 只能由你添加或修改。成功时词条出现在「使用中」，归档的进入「已归档」可恢复。',
      helpScopes: '私有与全局怎么判断',
      helpScopesDesc: '先看文件夹上限，再看本会话开关，最后得到生效作用域。',
      helpScopesChain: '判断顺序：工作区 → 文件夹策略（useLibrary / useGlobal 上限）→ 会话绑定（实际开关）→ effectiveScope。文件夹是天花板，会话只能在天花板以内生效。',
      helpScopesPrivate: '私有 = 本文件夹内所有会话共享同一个库：换对话仍读同一份，写入对所有会话可见，可编辑、归档与恢复。',
      helpScopesGlobal: '全局 = curator 在后台跨会话整理写入，按 domain 与 applies_to 过滤；界面上只读，只能复核、撤销合并或移除链接，不能手改正文。',
      helpScopesWhere: '在哪里改：文件夹页设上限；侧栏会话卡设本对话开关；全局页只审阅。',
      helpScopesPitfallsTitle: '常见误区',
      helpScopesPitfall1: '文件夹关掉全局后，会话无法再打开它——上限优先，开关会显示为禁用。',
      helpScopesPitfall2: '只开全局、不开私有的对话没有私有库，私有记忆工具会明确报错而不是凭空建库。',
      helpScopesPitfall3: '条目带上下文（频道/角色/世界线/分支/knownBy）时，不匹配的会话看不到它；这是过滤，不是丢失。',
      helpTitleCards: '标题卡与召回',
      helpTitleCardsBody: '锚点与本回合召回只显示标题卡：标题、标签和 id，正文不注入；全文仍在记忆页抽屉与召回工具里。',
      helpTitleCardsRecall: '标题是目录：关键词搜索返回短片段，方括号内的精确 id 默认读取正文页。长正文用 next 提示里的 offset 与 revision 继续；跨库读取保留 libraryId。',
      helpTitleCardsRule: '标题写作：8–40 字，写具体的人/物/事件或结论（如「项目代号来自沿海灯塔」），不要空标题或「关于XX的事」；细节放进 content。',
      helpArchiveDelete: '归档、删除与撤回',
      helpArchiveDeleteArchive: '归档 = 软删除：随时可恢复，关系与链接保留，不级联；条目移到「已归档」页签，不再注入。',
      helpArchiveDeleteDelete: '彻底删除：界面只对已归档条目开放，需两段确认，永久且不可撤销；会级联清掉指向它的入边，并清理因此孤立的实体。',
      helpArchiveDeleteLexicon: '词典同口径：归档可恢复，删除永久；模型没有删除或复核路径，sensitive 词条只有用户能改。',
      helpArchiveDeleteAbsorb: '合并（absorb）：合并稿成为新 active，目标标记 superseded，来源归档；在全局页对合并稿点「撤销合并」可整体撤回，全局链接也可逐条移除。',
      helpArchiveDeleteSessionGone: '删除的对话不会触发整理失败：扫描会标记 sessionGone 并跳过，不反复重试。',
      helpVector: '向量库',
      helpVectorSetup: 'memoryBackend=api + vectorSource=local 表示：MemU 负责存储与检索，本地受管 embedding 模型提供向量。到「连接与向量」选本地来源，并在同页的受管向量区下载运行时与模型；选择已核验的模型后会自动重建。',
      helpVectorCount: '「当前已入向量库 N 条」统计的是当前 active 代际里已有向量的条数；条目上的「已入向量库 · gN」是该条写入时的代际标签。',
      helpVectorFallback: '向量未激活（只有 requested 或重建失败）时，召回自动回退词法检索：仍然可用，只是语义匹配更弱。',
      helpVectorRebuild: '选择另一个已核验模型、发现待补向量或缺失库时会自动重建：新代际建成前旧代际保持只读，成功后的新记忆写入新代际；失败不会改当前代际，按钮可重试或强制重建当前模型。',
      helpAutoLink: '私有自动关联与实体枢纽',
      helpAutoLinkRule: '先看「自动关联」设置：只出候选不写边；确定性写边只接受已确认实体的提及与可证明的字段证据。词面相似度或向量相近本身都不能建立关系。',
      helpAutoLinkHub: '实体枢纽把多条记忆关联到同一个明确的人或物。先核对名称、别名与来源；名字近似的两个实体仍可能是不同对象，不能只看编辑距离就融合。',
      helpAutoLinkWorker: '拿不准的候选交给本次整理 worker（memu_private_link_suggest）带证据裁决；不会另起一次完整整理，也不重读转录；没有候选就不连。',
      helpAutoLinkSafety: '自动关联只改图元数据：不改正文、不写向量、不删除。关系图显示「自动」标记和移除（×）；实体删除仍按既有规则。',
      helpLabels: '标注速查表',
      helpLabelsDesc: '记忆与关系图上会出现的标记。',
      helpLabelColLabel: '标注',
      helpLabelColMeaning: '含义',
      helpLabelSource: 'source',
      helpLabelSourceMeaning: '来源：inferred 推断 / user_said 用户原话（可引用）/ told 转述 / imagined 想象。imagined 不能当事实。',
      helpLabelLayer: 'layer',
      helpLabelLayerMeaning: '层级：must_remember 必记 / long_term 长期 / short_term 短期指针（只给指针，不含正文）。',
      helpLabelOpenLoop: 'open_loop',
      helpLabelOpenLoopMeaning: '未闭环：还有承诺或悬念没交代。',
      helpLabelMarginalized: 'marginalized',
      helpLabelMarginalizedMeaning: '已边缘化：移出主记忆但未删除，仍可检索。',
      helpLabelDate: 'date / anniversary',
      helpLabelDateMeaning: '日期：date 是一次性某天；anniversary 每年重复（生日/纪念日）。',
      helpLabelAttachment: '附件N',
      helpLabelAttachmentMeaning: '标题卡上的附件计数，不展开 caption；正文与图片在抽屉或工具里。',
      helpLabelVector: '已入向量库 · gN',
      helpLabelVectorMeaning: '该条已写入第 N 代向量空间；「当前已入向量库 N 条」统计 active 代际。',
      helpLabelReviewRisk: 'reviewRisk',
      helpLabelReviewRiskMeaning: '全局条目的复核风险分（0–2）；越高越可能进「待复核」，它不是置信度。',
      helpLabelLexicon: 'lexicon kind / sensitive / hitCount · 自动',
      helpLabelLexiconMeaning: '词典：kind 是词条类型；sensitive 仅用户可管；hitCount 是命中次数。关系图「自动」= 算法建立的链接。',
      helpSidebar: '侧边栏地图',
      helpSidebarDesc: '侧栏几个提醒与开关的位置。',
      helpSidebarAlerts: '「整理提醒」跨会话汇总整理结果：失败行需要处理，点 ↗ 打开该条记忆所在的库；「清除失败记录」只删失败日志，成功记录与其他日志不动。',
      helpSidebarReview: '「待复核」= pending_review：内容还没通过复核，所以不注入；侧栏统计只显示数量，审阅入口在「全局记忆」页的待复核队列（私有条目也在这里带「私有库」标签）。',
      helpSidebarRunLog: '「整理记录」列最近几次整理的状态、时间与消息；「整理提醒」展开后分失败/成功两列。',
      helpSidebarReviewMode: '审核模式开关在全局记忆页：「auto」只暂扣冲突、缺证据与高风险改写，「review-all」把所有内容操作送进复核。',
      helpSidebarFirstRun: '首次安装卡只在没有任何记忆库时出现；建好第一个库后自动消失，没有关闭按钮，也不写本地存储。',
      helpSidebarFallback: 'WebUI 若不允许「全部库」读取（宿主返回 403），记忆墙会退回第一个可访问的库并明确提示，不会整页空白；多库选项会禁用。',
      helpSidebarScope: '本对话的作用域卡在侧栏「记忆」页：顶部两层显示文件夹与会话，控制卡里是私有/全局开关，下方折叠卡可设频道/角色/世界线/分支。',
      helpFaq: '常见问题',
      helpFaq1: '为什么没有召回？',
      helpFaq1A: '按顺序检查：会话是否绑定库（memu_bind / /memu 绑定）；注入模式是否 off；文件夹或会话的私有/全局开关是否关掉；条目是否还在 active 且未被上下文（频道/角色/世界线/分支/knownBy）或 domain 过滤。本地向量未激活不会让召回消失，只会回退到词法。',
      helpFaq2: '私有库和全局记忆有什么区别？',
      helpFaq2A: '私有库由本文件夹所有会话共享，写入即可编辑、归档、恢复；全局由 curator 在后台跨会话整理写入，按 domain/applies_to 过滤，界面里只读，只能复核、撤销合并或移除链接。',
      helpFaq3: '为什么有些记忆不会被注入？',
      helpFaq3A: '常见原因：pending_review（等内容复核）、archived/suppressed/expired/superseded、visibility=secret（自动注入会跳过）、上下文或 domain 不匹配。词典条目没有 pending 复核：写入即 active，归档的才不注入。',
      helpFaq4: '为什么锚点只有标题？怎么拿到正文？',
      helpFaq4A: '锚点与本回合召回是目录：只给标题、标签和 id。用 memu_private_recall / memu_global_recall 按关键词取片段，按精确 id 读正文页；默认每页 2000 个码点，续页携带 offset 与 revision，正文更新会提示重新读取。也可在记忆页抽屉里直接读。',
      helpFaq5: '整理合并（absorb）之后，原来的条目去哪了？怎么撤销？',
      helpFaq5A: '合并不会删除任何东西：合并稿成为新的 active 条目，被吸收的来源归档、被取代的目标标记 superseded。在全局记忆页找到合并稿，点「撤销合并」即可整体恢复原状；全局链接也可以逐条移除。',
      helpFaq6: '词典为什么自动生效？怎么归档？为什么某条不注入？',
      helpFaq6A: '词典写入即 active，没有待审队列；归档会立即停止注入且可恢复，彻底删除只在管理面提供、不可撤销。词条不注入时检查是否已归档、上下文/可见性是否匹配。sensitive trigger 只有用户能改。',
      helpFaq7: '自动关联和实体枢纽怎么撤销？',
      helpFaq7A: '关系图里带「自动」的边是算法建立的：点旁边的 × 两段确认后即可移除。移除只改图元数据，不改正文、不写向量、不删记忆。实体删除沿用既有规则：被引用时默认拒绝，确认后才连同入边一起移除。',
      helpFaq8: '自动备份和导出 JSON/ZIP 有什么区别？',
      helpFaq8A: '自动备份是整机快照：插件状态、全局/私有索引、词典、提示词、附件引用与 MemU 数据库，外加逐文件校验和的 manifest；切换引擎/恢复前会自动做一份。导出 JSON/ZIP 是单库导出，ZIP 额外带图片附件；两种导出都能再导入回来。',
      helpFaq9: '删除的对话还会被整理吗？',
      helpFaq9A: '不会。会话被删除后，空闲整理扫描会把它标记为 sessionGone 并跳过，只记一条 check 级日志，不反复重试，也不影响其他会话的整理。',
      helpFaq10: '本地向量模型未激活怎么办？',
      helpFaq10A: '没有 active 向量代际时会回退词法检索，仍可用但语义更弱。「当前已入向量库 N 条」指 active 代际里的条数；切换模型或修复失败后要重建，旧代际在重建期间只读，失败不会动当前代际，可再点一次续建。',
      helpFaq11: '对话里为什么会主动提「那个日子已经过了」或「这条可能过时了」？',
      helpFaq11A: '三种情况都来自记忆本身，不是模型即兴：① 带 `YYYY-MM-DD` 的未了之事过期后，会按「未了之事复提间隔」（默认 7 天）重新提一次，同一天不重复，也没日期的承诺仍是提过一次就安静；② 召回里有时效信号的条目（日期已过、标题带「最新/价格/版本」这类词、或写得够久）会让注入块尾多一行提示，让模型在会话有搜索工具时先核实——它不声称工具一定存在；③「日期到点唤醒」是**实验特性**且默认关闭，打开后宿主会在日子当天用定时任务让会话开一轮，那种回合不跑常规召回，所以只带着那条日期说话。三者都只是提示：不自动写记忆、不自动关闭约定，也不自动删除任何东西。',
      helpFeedback: '反馈',
      helpOpenIssue: '提交 Issue',
      helpCopyDiagnostics: '复制诊断信息',
      helpDocs: '打开文档',
    }

    const en = {
      settingsUnsaved: 'Unsaved settings changes',
      settingsRetry: 'Retry save',
      settingsDiscard: 'Discard changes',
      inboundToolNames: 'External message tool allowlist',
      reviewResolution: 'Resolution',
      reviewReplace: 'Replace the old fact',
      reviewCoexist: 'Coexist under distinct conditions',
      reviewConditions: 'Explain distinct conditions (at least 8 characters)',
      pageMemories: 'MemU Memory',
      descMemories: 'Memories, provenance and status across libraries',
      pageGraph: 'Relationship graph',
      descGraph: 'Force graph: drag to reposition, right-click to pin, spring-chain follow',
      graphCenter: 'Center force',
      graphPinned: 'Pinned',
      graphUnpinAll: 'Unpin all',
      graphRelayout: 'Re-layout',
      graphPinHint: 'Left-drag a node · right-click locks / unlocks · Shift drags the cluster',
      graphScopeHint: 'Dragging only moves the connected cluster',
      gsManage: 'Manage',
      gsSearch: 'Search nodes / evidence…',
      gsRules: 'Rule filter',
      gsExport: 'Export PNG',
      gsLegend: 'Legend',
      gsForce: 'Force parameters',
      gsReset: 'Reset',
      gsCollapse: 'Toggle inspector',
      gsGrid: 'Show grid',
      gsMinimap: 'Show minimap',
      gsHelp: 'Shortcuts',
      gsFocusNode: 'Focus selected',
      gsInspector: 'Inspector',
      gsInspectorHint: 'Scrolls on its own · the page never becomes one long list',
      gsNodes: 'Nodes',
      gsEdges: 'Edges',
      gsVisible: 'Visible',
      gsAutoEdges: 'Auto edges',
      gsPending: 'Pending',
      gsRender: 'Render',
      gsEmpty: 'No edges match the current filter',
      gsAllLibraries: 'All libraries',
      gsDomain: 'Filter by domain',
      gsDomainHint: 'Enter an exact domain; leave blank for all domains',
      gsDomainAll: 'All domains (type to filter)',
      gsLoadPartial: 'Some libraries could not be loaded: ',
      gsGlobalEmpty: 'No links across all libraries yet; create relations in MemU memory first',
      gsLocate: 'Locate',
      gsNoSelection: 'No node selected',
      gsLocalData: 'Plugin data',
      gsThemeHint: 'Follows host theme',
      gsTitle: 'Title',
      gsKind: 'Kind',
      gsStatus: 'Status',
      gsLayer: 'Layer',
      gsConfirmed: 'Confirmed',
      gsNoRules: 'No edges carry evidence.rule yet',
      gsRuleAuto: 'Legacy auto',
      gsRuleMention: 'Mention',
      gsRuleConflict: 'Conflict',
      gsRuleSupersede: 'Superseded',
      gsRuleFactKey: 'Fact key',
      gsRuleWorkerQuote: 'Worker quote',
      gsAddNode: 'Add node',
      gsEditNode: 'Edit node',
      gsNodeMemory: 'Memory',
      gsNodeEntity: 'Entity',
      gsRemoveNode: 'Delete node',
      gsRemoveNodeHint: 'Permanently delete the selected node: memories are archived then deleted, entities are removed with their links',
      gsNodeCreated: 'Created "{name}"',
      gsNodeDeleted: 'Node deleted',
      gsAddLibrary: 'Target library',
      gsDegree: 'Links',
      gsStrength: 'Strength',
      gsAction: 'Action',
      gsAllKinds: 'All kinds',
      gsAllStatus: 'All statuses',
      gsSort: 'Sort by',
      gsNoMatch: 'No matching nodes',
      gsIncludeOrphans: 'Include unlinked entities',
      gsManagerScope: 'Management library',
      gsManagerChoose: 'Choose a management library',
      gsManagerPage: 'Loaded {n} / filtered total {total} · page sorting',
      gsManagerPrevious: 'Previous page',
      gsManagerNext: 'Next page',
      gsManagerBack: 'Back to management list',
      gsManagerFocus: 'Focused management · library {library} · ID {id}',
      gsManagerChanged: 'Management data keeps changing; refresh and try again',
      gsManagerUnavailable: 'This ID is not visible in the current session or domain; change scope only where authorized',
      gsShortcuts: '+/- zoom · F fit · / search · left-drag moves · right-click locks/unlocks · Shift cluster · double-click focus',
      gsLegendMemory: 'Long-term memory',
      gsLegendMust: 'Must remember',
      gsLegendEntity: 'Confirmed entity',
      gsLegendPending: 'Provisional entity',
      gsLegendGlobal: 'Global memory',
      gsLegendMissing: 'Deleted',
      gsLegendAuto: 'Auto edge · solid',
      gsLegendManual: 'Manual edge · dashed',
      gsHideNav: 'Hide left nav',
      gsShowNav: 'Show left nav',
      gsBranch: 'Connected branch',
      gsBranchHint: 'Inspect neighbourhood, edge kinds and locate on canvas',
      gsResize: 'Drag to resize the panel',
      gsTier1: 'Direct neighbours',
      gsTier2: 'Second-degree neighbours',
      gsViewBranch: 'View branch',
      pageLogs: 'Logs',
      descLogs: 'Recall, writes, consolidation and vector activity; filter, copy or download',
      pageDiagnostics: 'Diagnostics',
      descDiagnostics: 'Internal faults and repairs (stderr, paths, repair actions), kept apart from the activity log',
      diagEnvTitle: 'Environment check',
      diagReportTitle: 'Runtime and failure evidence',
      diagReportDesc: 'Read-only technical snapshot of the host, plugin, engine, vectors, storage and workers. Unknown states are not reported as healthy.',
      diagReportUnavailable: 'A complete redacted diagnostic report is not available. Run the check and retry.',
      diagReportPrivacy: 'Exports redacted technical metadata, counters and error call sites; settings, API keys, memory bodies and original conversations are excluded.',
      diagReportTime: 'Collected at',
      diagReportHost: 'DSH version',
      diagReportPlugin: 'Plugin version',
      diagReportNode: 'Node.js / ABI',
      diagReportOs: 'Operating system',
      diagReportSource: 'Evidence source',
      diagReportDetails: 'Expand complete technical details',
      diagReportDownload: 'Download redacted report',
      diagReportShare: 'Share or save file',
      diagReportFallback: 'No save dialog? Copy the report or select the text below and save it as JSON.',
      diagReportText: 'Redacted report text',
      diagReportLayer: 'Failure layer',
      diagReportComponent: 'Component',
      diagReportOperation: 'Operation',
      diagReportCorrelation: 'Request correlation',
      diagReportRetry: 'Retry policy',
      diagReportRetryAllowed: 'Retry after backoff',
      diagReportRetryManual: 'Inspect the cause before retrying',
      diagReportRetryAfter: 'Suggested delay (ms)',
      diagReportCause: 'Causes and call sites',
      diagReportContext: 'Technical context',
      diagReportLimitations: 'Evidence limits',
      diagLayerHost: 'DSH host',
      diagLayerPlugin: 'Plugin',
      diagLayerEngine: 'MemU engine',
      diagLayerVector: 'Vector model and index',
      diagLayerState: 'State and persistence',
      diagLayerRpc: 'RPC and admission',
      diagLayerWorkers: 'Workers and runtime',
      diagStatusObserved: 'Observed',
      diagStatusUnknown: 'Unknown / untested',
      diagStatusSkipped: 'Disabled / skipped',
      diagStatusNotBuilt: 'Not built yet',
      diagStatusAbsent: 'File absent',
      diagStatusError: 'Failure',
      diagStatusDegraded: 'Degraded',
      diagHostSurface: 'Host shapes:',
      diagHostSurfaceHint: 'These values come from this plugin\u2019s host capability probes and let you verify a row of the docs/host-versions.md ledger. The plugin never branches on them and never reads a host version.',
      diagEnvDesc: 'Runs at startup and when this page opens: data dir, stale locks, engine, vector profile, runtime, model files',
      diagEventsTitle: 'Diagnostic records',
      diagEventsDesc: 'Keeps only the latest 100 failures, repairs and observations. Repeats within 60 seconds update the count and details, separate from the regular WebUI log.',
      diagRefresh: 'Re-check',
      diagRepair: 'Repair',
      diagRepairAll: 'Run safe repairs',
      diagCopyAll: 'Copy all',
      diagClear: 'Clear diagnostics',
      diagSearch: 'Search code / message',
      diagAllLevels: 'All levels',
      diagLevelError: 'Error',
      diagLevelWarn: 'Warning',
      diagLevelInfo: 'Info',
      diagEmpty: 'No diagnostic records.',
      diagNoCheck: 'No check yet — press "Re-check".',
      diagCheckRunning: 'Checking…',
      diagRepairDone: 'Repair finished, re-checked.',
      diagRepairFailedMsg: 'Repair failed',
      diagManual: 'Needs confirmation',
      diagAction: 'Repair action',
      diagHint: 'What to do',
      diagAlertTitle: 'The plugin itself has a fault',
      diagAlertDesc: 'These come from inside dsh-memu-memory (not from your memories); the prompt stops once fixed',
      diagAlertOpen: 'Open diagnostics',
      diagAlertLater: 'Later',
      logSearch: 'Search id / title / error',
      logRefresh: 'Refresh',
      logCopyAll: 'Copy all',
      logDownload: 'Download',
      logCopyOne: 'Copy',
      logLocate: 'Open memory',
      logEmpty: 'No matching log entries.',
      logAllKinds: 'All kinds',
      logKindRecall: 'Recall',
      logKindWrite: 'Write',
      logKindConsolidate: 'Consolidate',
      logKindCurate: 'Curate',
      logKindVector: 'Vector',
      logKindError: 'Error',
      logKindSystem: 'System',
      logKindCheck: 'Check',
      logKindWake: 'Date wake',
      logClear: 'Clear log',
      runLogTitle: 'Runs',
      runLogEmpty: 'No runs recorded yet.',
      runLogOpen: 'All logs',
      logStateFailed: 'Failed',
      logStateFailedHint: 'This row failed or timed out; the reason is in the message. Timed-out consolidation retries itself with backoff, and memories written before the timeout are kept.',
      logDegraded: 'Degraded',
      logDegradedHint: 'Not a failure — a fallback path was taken (e.g. no active vector generation, auto-link skipped).',
      dedupedNotice: 'Not written: the library already holds a near-identical memory [{id}]. Edit and merge into that entry instead; pass allow_duplicate only for two genuinely independent observations.',
      consolidateFeedTitle: 'Consolidation alerts',
      consolidateFailedCol: 'Failed',
      consolidateOkCol: 'Succeeded',
      consolidateFailed: 'Fail',
      consolidateDone: 'Done',
      consolidateFailedCount: '{n} failed',
      consolidateJumpHint: 'Open the library holding this memory in the memory studio',
      consolidateExpand: 'Expand',
      consolidateCollapse: 'Collapse',
      consolidateClear: 'Clear failures',
      consolidateClearHint: 'Deletes only failed consolidation logs; successes and other logs stay',
      consolidateCleared: 'Cleared {n} failure logs',
      allLibraries: 'All libraries',
      wallAllBlocked: 'This host only allows one library per read; showing the first library',
      linkCountTag: 'Links {n}',
      linkRemoved: 'Link removed',
      searchMemories: 'Search titles, content or tags',
      poolReview: 'Review',
      poolInactive: 'Inactive',
      wallReadError: 'Some libraries could not be read',
      wallLimit: 'Loaded; scroll to the bottom for more',
      memoryLoaded: 'Loaded',
      memoryPageChanged: 'MEMORY_CHANGED: memories keep changing; refresh to resume paging',
      gsOverview: 'Overview',
      gsReview: 'Graph Actions',
      gsReviewWorkspace: 'Review',
      gsReviewEntities: 'Confirm Names',
      gsReviewTerms: 'Suggestions',
      gsReviewMerges: 'Merge Review',
      gsReviewHistory: 'History',
      gsReviewTools: 'Link Tools',
      anchorEvidence: 'View memory evidence',
      anchorDismiss: 'Dismiss suggestion',
      anchorHold: 'Wait for evidence',
      anchorRestore: 'Review again',
      anchorDecisionDone: 'Review decision saved',
      anchorStateHold: 'Awaiting evidence',
      anchorStateDismiss: 'Dismissed',
      anchorEvidenceEmpty: 'No eligible memory evidence in the current scope.',
      anchorSignalEvidence: 'Surface evidence',
      anchorSignalStatistics: 'Statistics only',
      anchorDocumentCount: '{n} memories',
      anchorAutoEnabled: 'Automatic review enabled',
      anchorAutoPaused: 'Automatic review paused',
      reviewSelectAll: 'Select current results',
      reviewSelected: '{n} selected',
      reviewCancel: 'Cancel review',
      reviewBatchConfirm: 'Confirm selected',
      reviewBatchMerge: 'Merge selected',
      reviewBatchKind: 'Set type',
      reviewApplyKind: 'Apply type',
      reviewEdit: 'Edit review item',
      reviewTarget: 'Keep this entity',
      reviewName: 'Name',
      reviewAliases: 'Aliases, comma separated',
      reviewChoose: 'Select an item to inspect evidence and edit',
      reviewResult: '{n} processed, {failed} failed',
      reviewSearch: 'Search review names…',
      reviewSource: 'Source',
      reviewShowing: 'Showing {shown} / {total} items',
      reviewSaveDraft: 'Save draft',
      reviewConfirmEntity: 'Confirm entity',
      reviewEvidenceTitle: 'Memory evidence',
      reviewRefreshEvidence: 'Refresh memory evidence',
      reviewKindPerson: 'Person',
      reviewKindPlace: 'Place',
      reviewKindThing: 'Thing',
      reviewKindOrg: 'Organization',
      reviewBatchHint: 'Merge existing entities of the same type within one library. Confirm suggestions to create entities first.',
      gsReviewLibrary: 'Action library',
      gsReviewScope: 'Candidates and actions below belong to the selected library, independently of canvas domain and node filters.',
      gsReviewLimit: 'At most {limit} similar pairs are shown per batch. Until scanning finishes, only discovered counts are shown. Confirm each pair separately; similar names are never merged automatically.',
      gsReviewUnavailable: 'Some candidates could not be read; pending counts are incomplete',
      gsReviewUnchecked: 'Not checked',
      gsReviewPartialCount: '≥{n} · incomplete',
      gsReviewDiscovered: 'Showing {shown} pairs in this batch; at least {total} discovered so far, not an exact library total',
      gsReviewScanProgress: 'Checked {scanned} / {space} entity pairs',
      gsReviewScanIncomplete: 'The scan is incomplete. Continue to check the next batch.',
      gsReviewScanComplete: 'This scan reached the end. Check from the start to revisit unresolved pairs in earlier batches.',
      gsReviewContinue: 'Continue scan',
      gsReviewRestart: 'Check from start',
      gsReviewScanReset: 'The candidate scan expired and has restarted from the beginning',
      gsReviewGroups: 'Similar entity groups',
      gsReviewShowing: 'Showing {shown} / {total} pairs',
      gsRejectMerge: 'Not the same entity',
      gsRestoreMerge: 'Restore candidate',
      gsRejectedMerges: 'Excluded similar pairs',
      gsRejectedMergeHint: 'Exclusion remembers this library’s decision about this pair and keeps both entities and their memories. Renaming, deleting or merging invalidates the decision; restore a candidate here.',
      gsMergeRejected: 'Pair excluded; both entities and their memories are retained',
      gsMergeRestored: 'Candidate restored; no merge was performed',
      gsReviewPending: 'Needs review',
      gsConfirmAction: 'Confirm action?',
      gsLinkSource: 'Source memory ID',
      gsLinkTarget: 'Target memory or entity ID',
      gsLinkConfidence: 'Link confidence',
      gsLinkHint: 'Expand a cluster and select a node, or enter IDs from this library. Evidence must contain 8–500 characters. Person links must target a person entity.',
      gsLinkDone: 'Link saved',
      gsUnlinkHint: 'Removing an auto edge also records a suppression marker so consolidation cannot recreate it. Manual edges are simply removed.',
      gsUnlinkDone: 'Removed {n} link(s)',
      gsSuppressionHint: 'Remove all auto edges applies to the whole library and keeps manual edges. Clearing deletion markers resets library-wide suppression and may rebuild auto edges in deterministic mode.',
      gsSuppressMemory: 'Exclude from automatic recall',
      gsSuppressMemoryHint: 'Mark this memory suppressed while keeping its body. Find it in the memory wall inactive pool to restore it.',
      gsMergeSource: 'Entity ID to merge from',
      gsMergeTarget: 'Entity ID to keep',
      gsReviewRefresh: 'Reload candidates',
      gsReviewEmpty: 'No candidates need review',
      gsReviewMore: 'Show more candidates',
      gsSuppressedDone: 'Excluded from automatic recall; the memory is retained',
      gsClusters: 'Clusters',
      gsExpandCluster: 'Expand cluster',
      wallScopePrivate: 'Private',
      wallScopeGlobal: 'Global',
      wallFilterScope: 'Scope',
      wallFilterStatus: 'Status',
      wallFilterLayer: 'Layer',
      wallFilterDomain: 'Domain',
      wallDomainAll: 'All domains',
      wallDomainHint: 'Which domain this memory belongs to. Older private entries with no stamp show as General, global ones as Unknown.',
      wallAllLayers: 'All layers',
      multiSelect: 'Multi-select',
      wallSelected: '{n} selected',
      wallSelectAll: 'Select page',
      wallClearSelection: 'Clear selection',
      wallMultiExit: 'Exit select',
      viewMemory: 'View',
      entityMergeHint: 'Similar spellings are only suggestions and are never merged automatically. Merging redirects the source entity memory links to the main node, folds its aliases in, and drops the source entity; memories themselves are never deleted.',
      entityMergeAction: 'Merge',
      entityMergeConfirm: 'Confirm merge',
      entityReviewTitle: 'Entity reviews',
      entityReviewDesc: 'Unreviewed candidates go automatically to the configured consolidation model. Only identity questions the model cannot safely resolve need your review.',
      entityReviewModel: 'Awaiting automatic AI review',
      entityReviewHuman: 'Needs human review',
      entityReviewAutoHint: 'The background worker uses the consolidation model and reasoning settings with each conversation’s visibility, in batches with retry backoff. No manual submission is needed. Disabling idle consolidation pauses automatic review.',
      entityReviewAllEmpty: 'No pending entity candidates in the selected libraries.',
      entityReviewLibrary: 'Candidate library',
      entityReviewLoading: 'Loading pending candidates…',
      entityReviewError: 'Could not load entity candidates',
      entityReviewEmpty: 'No pending entity candidates in this library.',
      entityReviewFolderDisabled: 'Private memory is disabled for this folder, so entity reviews are skipped.',
      entityReviewCountExact: 'Showing {shown} of {total} pending candidates',
      entityReviewCountApprox: 'Showing {shown}; the total is not exact (the scan may be incomplete)',
      entityReviewPair: 'Candidate entities',
      entityReviewSource: 'Entity A',
      entityReviewTarget: 'Entity B',
      entityReviewType: 'Type',
      entityReviewReason: 'Match reason',
      entityReviewEvidence: 'Visible memory evidence',
      entityReviewNoEvidence: 'The server returned no visible memory summaries.',
      entityReviewExclude: 'Not the same entity / exclude',
      entityReviewExcludeConfirm: 'Confirm exclusion?',
      entityReviewMergeDone: 'Entities merged.',
      entityReviewExcludeDone: 'Candidate excluded; both entities and their memories are retained.',
      entityReviewMissingToken: 'The candidate has no valid review token. Refresh and try again.',
      entityReviewMore: 'Load more candidates',
      entityReviewSidebarTitle: 'Entity candidates need review',
      entityReviewSidebarDesc: 'AI handles candidates with sufficient evidence first; please check the remaining uncertain pairs.',
      entityReviewSidebarOpen: 'Review candidates',
      entityReviewSidebarLater: 'Later',
      entityMergeDone: 'Merged "{from}" into "{to}": {links} memory links redirected, {aliases} aliases in total',
      entityMergeDropped: '({n} aliases over the cap were not folded in)',
      entityMergeConflict: '({n} relationship snapshots clashed with the target side and were dropped)',
      mergeReasonContainment: 'Name contained',
      mergeReasonDistance: 'Similar spelling',
      mergeReasonNameCore: 'Same name, different form',
      openMemu: 'Open MemU WebUI',
      openGraphStudio: 'Open relationship graph',
      openGraphStudioHint: 'Open the full relationship graph in the WebUI (opens in-app when the browser blocks a new tab)',
      saved: 'Saved',
      copied: 'Copied',
      copyFailed: 'Copy failed; select the text manually',
      confirmAction: 'Confirm this action?',
      relationState: 'Current relationship',
      familiarity: 'Familiarity (blank = unknown)',
      trust: 'Trust (blank = unknown)',
      warmth: 'Warmth (blank = unknown)',
      boundaries: 'Boundaries (one per line)',
      callbacks: 'Callbacks (one per line)',
      openPromises: 'Open promises (one per line)',
      relationEvidence: 'Evidence memory',
      relationHistory: 'History',
      contextScope: 'Message and character scope',
      contextScopeHint: 'New memories inherit this scope; use different character IDs for different roles. Blank fields add no boundary. Older unscoped memories remain shared and are not relabeled or deleted.',
      contextSave: 'Save scope',
      contextNotApplied: 'The saved scope does not match the form. Refresh and try again.',
      contextRefreshFailed: 'The scope was written, but the list could not refresh. Refresh to verify it.',
      contextInvalid: 'Scope IDs must be at most 128 characters, without line breaks or control characters.',
      channelId: 'Group / channel ID',
      characterId: 'Current character ID',
      worldId: 'World ID',
      branchId: 'Story branch ID',
      exportZip: 'Export ZIP (with images)',
      exportStarted: 'Export started: {file}',
      memorySaved: 'Memory saved',
      memoryArchived: 'Memory archived',
      memoryRestored: 'Memory restored',
      memoryDeleted: 'Memory deleted',
      bulkDone: 'Bulk action finished: {n}',
      curatorReview: 'Curation review mode',
      descCuratorReview: 'How global curation writes: auto holds conflicts, missing evidence and risky rewrites for review; review-everything sends each content change to the review queue.',
      curatorReviewAuto: 'Auto (default)',
      curatorReviewAll: 'Review everything',
      archiveTooLarge: 'Attachment archive exceeds 16 MB; split it before importing',
      openSettings: 'Open settings',
      sidebarSettings: 'Keep full settings in the sidebar',
      attachmentMissing: 'Attachment missing',
      attachmentsLabel: 'Images',
      expandImages: 'Expand images',
      collapseImages: 'Collapse images',
      relations: 'Relations',
      adjacency: 'Adjacency',
      graphView: 'Graph',
      viewMemories: 'Memories',
      viewRelations: 'Node graph',
      close: 'Close',
      openInBrowser: 'Open in the browser',
      globalReadOnly: 'Global memory content is curator-written and read-only here; archive, restore and delete below carry the same rights as private memories.',
      confidenceLabel: 'Confidence',
      tagsLabel: 'Tags',
      memoryMissing: 'This memory no longer exists.',
      focusMemory: 'Focus',
      relationKind: 'Relation kind',
      relationNote: 'Evidence (at least 8 characters)',
      relationTarget: 'Target',
      relationCreate: 'Link',
      relationRemove: 'Remove link',
      relationConfirm: 'Confirm removal?',
      entityName: 'Entity name',
      entityAliases: 'Aliases (comma separated)',
      entityKind: 'Entity kind',
      graphEmpty: 'No connections yet',
      graphAutoLink: 'Auto',
      edgeFilterAll: 'All sources',
      edgeFilterAuto: 'Auto only',
      edgeFilterManual: 'Manual only',
      purgeAutoLinks: 'Remove all auto edges',
      purgeAutoDone: 'Removed {n} auto edge(s)',
      clearSuppression: 'Clear deletion markers',
      clearSuppressionDone: 'Cleared {n} deletion marker(s)',
      graphFit: 'Fit graph',
      graphZoomIn: 'Zoom in',
      graphZoomOut: 'Zoom out',
      graphOptions: 'Graph settings',
      graphRepulsion: 'Repulsion',
      graphDistance: 'Link distance',
      graphLabels: 'Show labels',
      graphMotion: 'Live layout',
      graphLoadError: 'Graph failed to load. Retry',
      graphGlobalScope: 'Global memory',
      nav: 'MemU memory',
      guideDesc: 'Memory libraries, injection, and global memory',
      engine: 'MemU engine',
      engineReady: 'Ready',
      engineInstalling: 'Installing',
      engineError: 'Failed',
      engineIdle: 'Not installed',
      recommended: 'Recommended',
      current: 'Current',
      refresh: 'Refresh',
      warning: 'Unverified latest releases can change the CLI or break memory. Only the recommended version declared by the plugin is installed.',
      memorySettings: 'Memory settings',
      settingsTuning: 'Saving & reset',
      settingsHeaderNote: 'Edits save themselves about 0.25s after each change; Reset defaults asks for a second click.',
      settingsGroupRecall: 'Recall & injection',
      settingsGroupRecallEnhance: 'Recall enhancement (RP)',
      settingsGroupRecallEnhanceDesc: 'Non-model rerank, explicit low-confidence abstention and adaptive vector policy. On by default, reversible, no vector dependency.',
      rerankMode: 'Non-model rerank',
      rerankModeOff: 'Off (baseline)',
      rerankModeBounded: 'Bounded (default, RP-safe)',
      rerankModePrecision: 'Precision (explicit/technical only)',
      explicitConfidenceGate: 'Abstain on low confidence (explicit recall)',
      confidenceThreshold: 'Confidence threshold (0–1)',
      adaptiveVectorPolicy: 'Adaptive vector policy by intent',
      vectorQueryTimeoutMs: 'Explicit recall vector timeout (ms)',
      automaticVectorTimeoutMs: 'Automatic injection vector timeout (ms)',
      vectorCandidateK: 'Vector candidate limit',
      rerankCandidateK: 'Explicit rerank candidate limit',
      queryEmbedCacheSize: 'Query embedding cache size (0=off)',
      explicitOneHopExpansion: 'Explicit recall one-hop graph expansion (off by default)',
      recallEnhanceHint: 'Guardrails: privateTopK 4–6; turnTokens 300–400; keep relevanceThreshold at 0.65; keep dedupeTurns at 32; keep domain isolation on.',
      rpProfile: 'RP recommended profile',
      rpProfileApply: 'Apply RP profile',
      rpProfileHint: 'Writes only safe tuning keys (topK, token budgets, domain isolation, curation/review switches); never touches models, paths or keys. Click again to confirm.',
      rpProfileApplied: 'RP profile applied',
      settingsGroupRecallDesc: 'What each turn injects and how much: memory group limits, token budgets, and admitted-content dedupe.',
      settingsGroupLifecycle: 'Memory lifecycle',
      settingsGroupLifecycleDesc: 'Permanent cap, short-term retention, open-loop reminders and archive cleanup.',
      settingsGroupCuration: 'Curation & wake',
      settingsGroupCurationDesc: 'Idle consolidation and global auto-curation cadence, plus salient-date wake.',
      settingsGroupRetention: 'Retention & cleanup',
      settingsGroupRetentionDesc: 'Safely clean caches and maintenance metadata; preview only by default.',
      settingsGroupEnhance: 'Memory enhancements',
      settingsGroupEnhanceDesc: 'Evidence layer, working set, social pragmatics, pre-speak guard, soft fade and quick signal annotations.',
      evidenceEnabled: 'Raw evidence layer',
      evidenceRetentionDays: 'Evidence retention days (0=never prune)',
      evidenceMaxTextChars: 'Max evidence text chars',
      evidenceMaxSegmentMB: 'Evidence segment size (MB)',
      workingSetEnabled: 'Current-conversation working set',
      workingSetTokens: 'Working-set budget (tokens)',
      socialLedgerEnabled: 'Presence / disclosure ledger',
      socialLedgerRetentionDays: 'Ledger retention days',
      outboundGuardEnabled: 'Pre-speak disclosure guard',
      outboundGuardCodeGuard: 'Code near-verbatim check',
      outboundGuardThreshold: 'Near-verbatim threshold (0.2-1)',
      outboundGuardTools: 'Extra outbound tool names (comma-separated)',
      outboundGuardEvidence: 'Also check explicitly restricted evidence records',
      retentionSoftFade: 'Soft-fade expired short-term entries (keep body)',
      continuityEnabled: 'Continuity header',
      referBackEnabled: 'Refer-back previously injected entries',
      settingsGroupEngine: 'Engine & backend',
      settingsGroupEngineDesc: 'MemU storage mode, auto-install, and download sources.',
      settingsGroupSession: 'Session & interface',
      settingsGroupSessionDesc: 'New-session prompt, default memory scope and sidebar settings entry.',
      settingsGroupIntegration: 'Integration',
      memoryConsumer: 'Daily memory backend',
      memoryConsumerConnect: 'Use MemU memory',
      memoryConsumerDisconnect: 'Move memory back and disconnect',
      memoryConsumerConfirm: 'Connect MemU?',
      memoryConsumerDetails: 'MemU stores, consolidates and recalls daily memories while connected. Disconnecting moves them back to the original plugin. Each transfer starts with a verified backup and removes the source copy only after verifying the destination.',
      memoryConsumerReturn: 'Move memory back and disconnect?',
      memoryConsumerRetry: 'Retry migration',
      memoryConsumerPaused: 'Memory migration incomplete',
      memoryConsumerConnected: 'Connected',
      memoryConsumerDetected: 'Detected',
      memoryConsumerAwaiting: 'Awaiting confirmation in the original plugin',
      memoryConsumerAwaitingHint: 'Request sent. Confirm it in the original plugin’s settings.',
      memoryConsumerIncompatible: 'Required capabilities unavailable',
      settingsGroupIntegrationDesc: 'External message tool allowlist.',
      autoInject: 'Injection mode',
      privateTopK: 'Private memory group limit',
      globalTopK: 'Global memory group limit',
      domainScopeIsolatedShared: 'Isolated by domain ({domain}): shared across folders; readable libraries {libs}',
      domainScopeIsolatedAlone: 'Isolated by domain: no other same-domain library yet',
      domainScopeLibrary: 'Isolated by folder (current library)',
      domainScopeUniversal: '{n} legacy entries without a domain are visible to every domain',
      domainIsolation: 'Isolate by domain',
      domainIsolationShort: 'Same domain shares across folders; other domains never recall',
      domainIsolationHint: 'When on, the isolation unit is the domain, not the folder: memories of the same domain are shared across conversations and folders, while memories of another domain are not recalled even inside the same folder. A mixed conversation sees rp and coding, but not the other way round. Entries without a domain stay universal (visible everywhere; the upgrade never relabels them). The coding domain is narrowed further by project: entries without a project:<name> tag stay inside their own folder. Turn this off to return to "one folder, one library", with cross-folder reads governed by the cross-library switch below.',
      crossLibraryRecall: 'Cross-library recall (same domain)',
      crossLibraryRecallHint: 'When on, these reads merge other same-domain private libraries: automatic recall, memu_private_recall, memu_private_list, the sidebar private list, plus the lexicon anchor summaries, this-turn matching and memu_lexicon_search.\nExplicitly browsing a library still shows that library only.\nWrites are unaffected and still go to the current library; the global lexicon stays yours alone to write.\nReading across libraries changes the isolation boundary, so this is off by default.\nWith "Isolate by domain" on this switch no longer applies: same-domain sharing is already the default.',
      crossLibraryRecallShort: 'Merge same-domain reads',
      mustRememberCap: 'Permanent memory cap',
      shortTermTtlHours: 'Short-term TTL in hours (0=off)',
      anchorTokens: 'Anchor tokens',
      turnTokens: 'Recall tokens',
      injectionTotalTokens: 'Injection total tokens',
      dedupeTurns: 'Dedupe turns',
      globalEveryNTurns: 'Global every N turns',
      minUserChars: 'Min user chars',
      midTurnRecall: 'Supplement recall during long tool turns',
      midTurnHint: 'Supplemental recall shares the turn token ceiling. These thresholds control when it can run; they do not inject on every step.',
      midTurnMinSteps: 'Minimum tool steps for supplemental recall',
      midTurnMinUnits: 'Minimum context units for supplemental recall',
      midTurnMinChars: 'Minimum characters for supplemental recall',
      midTurnMaxPerTurn: 'Maximum supplemental recalls per turn',
      midTurnCooldownMs: 'Supplemental recall cooldown (ms)',
      midTurnTokens: 'Supplemental recall token ceiling',
      midTurnFullUnits: 'Context units for full supplemental recall',
      midTurnFullChars: 'Characters for full supplemental recall',
      consolidationTurnLog: 'Incremental turn log',
      consolidationTurnLogTools: 'Tool detail in turn logs',
      turnLogOff: 'Off',
      turnLogOn: 'On',
      turnLogNone: 'No tool rows',
      turnLogErrors: 'Tool errors only',
      turnLogSummary: 'Tool summaries',
      newSessionDefault: 'Default scope when new-session prompts are dismissed',
      sessionDefaultOff: 'Memory off',
      sessionDefaultAuto: 'Folder memory only',
      sessionDefaultGlobal: 'Global memory only',
      sessionDefaultBoth: 'Folder and global memory',
      sessionActions: 'Memory settings for a selected conversation',
      sessionActionsHint: 'The standalone WebUI has no current conversation. Select a target before changing its library, domain or context, or starting consolidation. Folder permissions still apply.',
      sessionActionsPick: 'Select target conversation',
      sessionActionsLibrary: 'Bind to library',
      sessionActionsBind: 'Bind selected library',
      sessionActionsBound: 'Conversation binding updated',
      sessionActionsOrganizing: 'Consolidation requested; inspect logs for progress and outcome',
      policyReadonly: 'Internal policy (read-only)',
      policyReadonlyHint: 'These current values come from the server. The settings RPC does not yet allow changes; they are shown for inspection.',
      activeMemoryPolicy: 'Automatic consolidation timing',
      activeMemoryPolicyHint: 'After idle time, MemU scores new conversation and tool results. A low score waits for more evidence or a longer idle period. Cooldowns start when consolidation finishes or memory is injected.',
      activeMemoryMinScore: 'Minimum consolidation score',
      activeMemoryStarvationMinutes: 'Idle minutes before reviewing a low score',
      activeMemoryCooldownMinutes: 'Pause after consolidation (minutes)',
      activeMemoryRecallCooldownMinutes: 'Pause idle consolidation after recall (minutes)',
      unpinBudgetPerSession: 'Unpin quota per conversation',
      unpinCooldownMinutes: 'Unpin cooldown (minutes)',
      randomCueChance: 'Random cue chance',
      openLoopRemindDays: 'Re-remind open loops every N days',
      overdueCommitmentRemindDays: 'Repeat overdue commitments every N days',
      expiredShortTermRecallDays: 'Recall grace period after short-term expiry (days)',
      overdueCommitmentRemindHint: 'Remind once when overdue. Allow at least 7 days between reminders from day 15 and at least 14 days from day 31.',
      expiredShortTermRecallHint: 'Show one expired title only when the user mentions a related topic. Defaults to 3 days. Set to 0 to disable.',
      freshnessHint: 'Freshness hint',
      freshnessDays: 'Age treated as stale (days)',
      freshnessHintHint: 'When recalled entries carry time-sensitive signals, add one line telling the model to verify before answering about the present.',
      salientWake: 'Wake on salient dates',
      salientWakeOff: 'Off (passive injection only)',
      salientWakeSchedule: 'Wake the conversation',
      salientWakeHour: 'Wake time (HH:mm)',
      salientWakeTimeZone: 'Wake time zone (empty = system)',
      salientWakeHint: 'Experimental and off by default: a wake opens a full turn for the conversation, delivered by the host scheduler.\nIt only fires while the host process is alive; tasks stay visible (and deletable) in the host schedule UI.\nNot yet verified on a real install — try it on a test library first.',
      retentionDryRun: 'Retention cleanup is preview-only (dry-run)',
      retentionBoundTurnLogsEnabled: 'Check aged turn logs for bound sessions',
      retentionBoundTurnLogDays: 'Bound turn-log retention (days)',
      retentionOrphanTurnLogsEnabled: 'Allow orphan turn-log cleanup (explicit opt-in)',
      retentionOrphanTurnLogDays: 'Orphan turn-log retention (days)',
      retentionMaintenanceLedgerEnabled: 'Prune settled maintenance metadata',
      retentionMaintenanceLedgerDays: 'Maintenance-ledger retention (days)',
      retentionSessionBindingsEnabled: 'Allow stale session-binding cleanup (explicit opt-in)',
      retentionSessionBindingDays: 'Session-binding retention (days)',
      retentionVectorPruneEnabled: 'Prune old vector generations',
      retentionVectorKeepGenerations: 'Vector generations to keep',
      retentionVectorDays: 'Minimum old-vector retention (days)',
      retentionHint: 'This never deletes memories. Preview is the default; orphan logs and session bindings also require separate opt-in. Vector pruning defaults to preview.',
      sleepConsolidation: 'Consolidate after idle',
      sleepAfterIdleMinutes: 'Idle minutes before consolidating',
      autoCurateEveryHours: 'Auto global curation every N hours (0=off)',
      autoCurateSessionLimit: 'Max conversations per auto run',
      consolidationModelMode: 'Consolidation model',
      consolidationReasoningEffort: 'Consolidation reasoning effort',
      consolidationReasoningInherit: 'Inherit the conversation',
      consolidationReasoningOff: 'Off',
      consolidationReasoningLow: 'Low',
      consolidationReasoningMedium: 'Medium',
      consolidationReasoningHigh: 'High',
      consolidationReasoningHint: 'Only affects the background consolidation worker. In the sampled run, medium had the lowest consolidation cost and no fewer passes than off/high; off still produced reasoning on this route.',
      consolidationRunner: 'Consolidation runner',
      consolidationRunnerFork: 'Fresh fork per window (default)',
      consolidationRunnerWorker: 'Persistent worker (less context)',
      consolidationRunnerHint: 'fork starts a new consolidation session every window (cleanest context); worker reuses one session across windows for up to 16 windows, rotating after 90 idle minutes or a model change. Savings depend on cache hits. Applies from the next window; no restart needed.',
      consolidationRunnerExperimental: 'Experimental',
      consolidationModeInherit: 'Inherit the conversation',
      consolidationModeHost: 'Pick a host model',
      consolidationModeCustom: 'Custom endpoint',
      consolidationHostProvider: 'Host provider',
      consolidationHostModel: 'Host model',
      consolidationProviderPick: 'Pick a provider',
      consolidationModelPick: 'Pick a model',
      consolidationCatalogLoading: 'Loading the host model catalog…',
      consolidationCatalogDegraded: 'Host catalog unavailable (or empty) — type provider/model directly.',
      consolidationHostHint: 'These are the providers/routes the host already configured; the consolidation fork names one of them directly, no new connection.',
      consolidationKeyKeep: 'Configured; leave blank to keep',
      consolidationKeyEmpty: 'Optional; local gateways may run without a key',
      consolidationCustomModel: 'Model ID',
      consolidationCustomApiLabel: 'Wire protocol',
      consolidationDiscover: 'Fetch model list',
      consolidationDiscoverDone: 'Found {n} models',
      consolidationDiscoverFailed: 'Fetch failed',
      consolidationCustomHint: 'The endpoint is re-registered before every consolidation (no restart needed); on failure the fork falls back to inherit with a log line. The API key stays on this machine and never enters logs.',
      consolidationCustomUnavailable: 'This host cannot mount a custom endpoint (llm.registerAdapter or PiAiAdapter missing); use "Pick a host model" or "Inherit the conversation".',
      curatorModel: 'Global curator model',
      curatorModelHint: 'Model for global memory curation, format provider/model; empty follows the current conversation — a separate path from the private consolidation model above.',
      memoryMode: 'MemU storage mode',
      memoryModeHint: 'The built-in node:sqlite engine always stores memory locally; this setting syncs MEMU_MEMORY_MODE in ~/.memu/config.env for external compatibility.',
      builtinEngineHint: 'The built-in node:sqlite + FTS5 engine is active. Legacy Python/uv engine files can be reviewed and removed separately.',
      memoryBackend: 'Memory backend',
      backendAgent: 'Local (session agent)',
      backendApi: 'Enable vector store',
      backendAgentHint: 'The session agent summarizes and writes through the local JSON/index path; no MemU, worker, or embedding is enabled.',
      backendApiHint: 'Enable the vector store, then choose a managed local model or API embedding; MemU storage and retrieval remain local.',
      vectorSource: 'Embedding source',
      vectorSourceLocal: 'Local',
      vectorSourceApi: 'API',
      vectorSourceHint: 'Local uses the verified loopback embedding worker; API uses the MemU embedding service configured below.',
      managedVectorStatus: 'Status',
      managedVectorDownloading: 'Downloading',
      managedVectorVerifying: 'Verifying',
      managedVectorFailed: 'Failed',
      managedVectorProgress: 'Download progress',
      managedVectorCurrent: 'Current file',
      managedVectorRetry: 'Retry',
      managedVectorRebuilding: 'Rebuilding',
      managedVectorGeneration: 'Generation',
      managedVectorNoCatalog: 'The model catalog is temporarily unavailable. Refresh and try again.',
      engineLatestVersions: 'Latest versions',
      engineLatestHint: 'Queried from PyPI. The plugin still installs only its declared recommended version.',
      engineQueryVersions: 'Check latest',
      engineQuerying: 'Checking…',
      engineQueryFailed: 'Check failed; retry later',
      engineLatestTag: 'latest',
      habitsInjection: 'Domestic texture (sense of the hour)',
      decay: 'Remaining strength',
      accessed: 'Last recalled',
      neverAccessed: 'Never recalled yet',
      peakTag: 'peak',
      anniversaryTag: 'anniversary',
      dueDateTag: 'date',
      salientDateLabel: 'Date (MM-DD recurs yearly, YYYY-MM-DD is one-off)',
      salientDatePlaceholder: 'e.g. 10-29 or 2026-10-29; empty for no date',
      moodTag: 'mood',
      arousalLabel: 'arousal',
      dominanceLabel: 'dominance',
      emotionSourceLabel: 'source',
      emotionSourceModel: 'model',
      emotionSourceSession: 'session',
      emotionSourceContent: 'content',
      emotionSourceUnknown: 'unknown',
      reviews: 'Awaiting review',
      reviewsEmpty: 'No memories are waiting for review.',
      reviewScopePrivate: 'private library',
      // Set-absorb (absorb) review and undo.
      absorbTag: 'Set absorb · {n} entries',
      absorbSourcesTag: 'Merged memory · {n} sources',
      absorbUndo: 'Undo merge',
      absorbUndone: 'Merge undone; source memories restored',
      absorbSourcesLabel: 'Absorbed sources',
      absorbLinksLabel: 'Linked memories',
      accuracyTag: 'details may be off',
      accept: 'Accept',
      reject: 'Discard',
      reviewAccepted: 'Review accepted; the memory is now active.',
      reviewRejected: 'Review rejected; the memory was archived (restore it from Archived).',
      reviewReason: 'Reason',
      noMemoriesView: 'This library is empty. Let the agent note something in a conversation, or write one above.',
      browseActiveTab: 'Active',
      browseArchivedTab: 'Archived',
      browseArchivedEmpty: 'No archived memories in this library. Archiving takes a memory out of injection and recall but keeps the body — this is where it gets cleaned up.',
      browseArchivedHint: 'Deleting is permanent: the body leaves the index and the engine together, and cannot be recalled or restored afterwards. The first click only arms it; the second one deletes.',
      deleteForever: 'Delete',
      confirmDelete: 'Delete for good',
      cancelDelete: 'Cancel',
      descOverview: 'MemU / Python engine installation, repair, versions, and backups.',
      descConnection: 'Choose lexical or vector recall. Local vectors require separate runtime and model downloads before switching and rebuilding.',
      descSettings: 'Injection cadence, recall depth, decay, and automation.',
      descLibraries: 'Conversations in the same folder share one library; deleting a conversation never deletes memory.',
      descBrowser: 'Browse, write, edit, archive, and export memories per library.',
      descGlobal: 'Cross-conversation memory distilled by a non-main curator agent.',
      descPrompts: 'Memory prompts are editable, restorable, and update with the plugin version.',
      pageFolders: 'Folders',
      descFolders: 'Two switches per workspace folder: Private memory decides whether conversations in this folder share one local library; Global memory decides whether cross-conversation memory is injected. Turning either off never deletes existing memories.',
      folderPrivate: 'Private',
      folderGlobal: 'Global',
      folderNoLibrary: 'No private library yet',
      folderMissing: 'No longer a DSH workspace',
      folderEmpty: 'No workspace folders yet. Add one in DSH and its memory switches will appear here.',
      folderPrivateHint: 'Let conversations in this folder share one private library',
      folderGlobalHint: 'Let conversations in this folder read global memory',
      folderSaveFailed: 'Save failed',
      installStep: 'Current step',
      installElapsed: 'Elapsed',
      installLog: 'Install log',
      stepResolvingPython: 'Resolving Python',
      stepCreatingVenv: 'Creating venv',
      stepInstallingDeps: 'Installing dependencies',
      stepVerifying: 'Verifying CLI',
      stepBackingUp: 'Backing up memory',
      stepReady: 'Done',
      stepFailed: 'Failed',
      newSessionPrompt: 'New-session prompt',
      embedding: 'MemU Embedding',
      embedSource: 'Embedding endpoint',
      embedSourceLocal: 'Local',
      embedSourceRemote: 'Remote',
      embedSourceLocalHint: 'An OpenAI-compatible embedding server on this machine (for example Ollama: {url}, model {model}). DSH has no embedding capability of its own, so "local" still requires you to run that service; no vendor API key is needed.',
      managedVector: 'Managed local vector model',
      managedVectorHint: 'Download pinned artifacts into plugin data. Once the runtime and model verify, selecting the model rebuilds automatically; the old vector space remains until the new one is switched in.',
      managedVectorDownload: 'Download and verify',
      managedVectorNotDownloaded: 'Not downloaded',
      managedVectorDownloadFailed: 'Download failed',
      managedVectorDownloadRetry: 'Retry download',
      managedVectorDownloadCancelled: 'Download cancelled',
      managedVectorNeedsDownload: 'Download again',
      managedVectorSelected: 'Selected for switching',
      managedVectorNoSource: 'No download source available',
      managedVectorSelect: 'Select pending',
      managedVectorSwitch: 'Switch and rebuild',
      managedVectorRollback: 'Rollback previous space',
      managedVectorTest: 'Test active model',
      managedVectorActive: 'Active',
      managedVectorRequested: 'Pending switch',
      managedVectorInstalled: 'Installed',
      managedVectorPending: 'Pending verification',
      managedVectorUnavailable: 'Unavailable',
      managedVectorSizePending: 'Size pending verification',
      managedVectorFailure: 'Operation failed',
      managedVectorRuntimeHint: 'No verified local runtime was found. Download runtime fetches the pinned artifacts from the catalog into plugin data; no DSH_MEMU_EMBED_RUNTIME_DIR and no Ollama needed.',
      managedVectorRuntimeMissing: 'Runtime not installed',
      managedVectorRuntimeInstalling: 'Installing runtime',
      managedVectorRuntimeInstalled: 'Runtime ready (managed)',
      managedVectorRuntimeConfigured: 'Runtime ready (environment variable)',
      managedVectorRuntimeFailed: 'Runtime install failed',
      managedVectorRuntimeUnsupported: 'No verified runtime artifacts for this platform',
      managedVectorRuntimeInstall: 'Download runtime',
      managedVectorRuntimeSource: 'Runtime download source',
      managedVectorRuntimeSourceHint: 'Stop the download before switching source; downloaded bytes are kept and resumed from the new source. Every artifact still has to match the pinned sha256.',
      managedVectorPause: 'Pause',
      managedVectorStop: 'Stop',
      managedVectorResume: 'Resume download',
      managedVectorPaused: 'Paused',
      managedVectorStopped: 'Stopped',
      managedVectorSpeed: 'Speed',
      managedVectorRuntimeTitle: 'Runtime',
      managedVectorSource: 'Download source',
      managedVectorSourceHint: 'Where model files are downloaded. Files from every source are checked for integrity.',
      managedVectorModelsTitle: 'Models',
      managedVectorReady: 'Ready',
      vectorRebuildTitle: 'Rebuild progress',
      vectorStagePreparing: 'Preparing',
      vectorStagePrepared: 'Prepared',
      vectorStageSyncing: 'Writing vectors',
      vectorStageSwitching: 'Switching',
      vectorStageFailed: 'Failed',
      vectorStageCommitted: 'Switched',
      managedVectorCommitted: 'Written',
      managedVectorSkipped: 'Skipped',
      managedVectorFailedCount: 'Failed',
      vectorSwitchDoneHint: 'New memories are written into this vector space; recall now uses it.',
      vectorAbortedHint: 'The rebuild stopped; the active space is unchanged. Retry to resume.',
      managedVectorAborted: 'Stopped',
      vectorRouteLabel: 'Recall route',
      vectorRouteLocal: 'Local vectors',
      vectorRouteRemote: 'Remote vectors',
      vectorRouteLexical: 'Lexical',
      vectorIndexedTag: 'In vector store',
      vectorIndexedMigrated: 'In vector store (from rebuild)',
      vectorIndexedNow: 'Currently indexed',
      vectorIndexedUnit: 'items',
      vectorSwitchWrote: 'Written during switch',
      managedVectorConfirmDownload: 'Download and verify this model artifact? Download the runtime separately.',
      managedVectorPrerequisites: 'Use the built-in engine → download the runtime → download and select a verified model. Selection rebuilds automatically. Recall stays lexical during the rebuild; the button retries a failure or forces a rebuild. No Ollama or manual environment variable is needed.',
      managedVectorSwitchBlocked: 'Download a verified runtime, then download and select a model before switching.',
      managedVectorConfirmSwitch: 'Switch now? This rebuilds a new vector space and briefly freezes writes.',
      managedVectorConfirmRollback: 'Roll back to the previous vector space?',
      managedVectorRetention: 'At most 3 complete backups are kept; older complete backups are cleaned up automatically.',
      embedSourceRemoteHint: 'Call a third-party embedding service with the provider / Base URL / API Key you enter.',
      embedKeyNotNeeded: 'No API key needed for a local embedding server',
      embedKeyRemoteHint: 'Only remote embedding services require an API key',
      testConnectionHint: 'Cannot reach the embedding server at {url}. Start it first (for example: ollama serve) and pull {model}; this is unrelated to the API key.',
      embedSourceSwitched: 'Embedding endpoint switched',
      provider: 'Provider',
      model: 'Embedding model',
      baseUrl: 'Base URL',
      apiKey: 'API Key',
      keyConfigured: 'Configured; leave blank to keep',
      keyMissing: 'Not configured',
      saveConfig: 'Save config',
      testConfig: 'Test',
      clearKey: 'Clear key',
      summaryHint: 'Choose the consolidation model below by inheriting the host model or configuring a custom OpenAI-compatible endpoint.',
      summaryModel: 'Summary model',
      summaryBaseUrl: 'Summary base URL',
      summaryApiKey: 'Summary API key',
      testOk: 'Test passed',
      configPath: 'Config file',
      configSaved: 'Saved',
      pageOverview: 'MemU engine',
      pageConnection: 'Connection & vectors',
      pageSettings: 'Memory settings',
      pageLibraries: 'Libraries',
      pageGlobal: 'Global memory',
      pagePrompts: 'Prompts',
      pageStats: 'Stats',
      descStats: 'Whether this library is growing or sleeping, which memories were never recalled, and whether you write more than you use.',
      statsWindow: 'Last {days} days',
      statsScope: 'Scope',
      statsWritten: 'Written',
      statsInjected: 'Injected',
      statsRecalled: 'Recalled',
      statsArchived: 'Archived',
      statsActivity: 'Activity',
      statsActivityHint: 'How many memories reached the context each day. A blank day is not an error — nothing was written and nothing came up.',
      statsActivityEmpty: 'No memory reached the context in this window.',
      statsDistribution: 'Hit distribution',
      statsDistributionHint: 'One dot per memory: further right means older, further up means injected more often. The cloud in the bottom-right is the archive shortlist.',
      statsDistributionEmpty: 'Nothing to plot yet.',
      statsScatterIdle: 'No memory has been injected yet. Once recall surfaces one, the distribution appears here.',
      statsHealth: 'Library health',
      statsActive: 'Live',
      statsAvgStrength: 'Mean remaining strength',
      statsStale: 'Longest not thought of',
      statsStaleEmpty: 'Every memory is still being recalled.',
      statsStaleDays: '{days} days untouched',
      statsStaleToday: 'Touched today',
      statsRatio: 'Write/read ratio',
      statsRatioHint: 'Written against injected over the last 7 days. A ratio above 1 for long means writing more than you use — time to tighten the prompts.',
      statsRatioBusy: 'Writing more than reading',
      statsUnavailable: 'The statistics file could not be read (the original is kept), so this library has no numbers right now. Memories are unaffected.',
      statsNoLibrary: 'No library yet; statistics start with the first memory.',
      statsShown: 'Showing {shown} / {total}',
      pageConfig: 'Settings',
      openWebUi: 'WebUI',
      openWebUiHint: 'Open the full WebUI — memories, engine, settings, folders and prompts (opens in-app when the browser blocks a new tab)',
      pageBinding: 'This chat',
      pagePrivate: 'Private',
      pageBrowser: 'Memory browser',
      browser: 'Memory browser',
      reload: 'Load',
      browse: 'Browse',
      export: 'Export JSON',
      importJson: 'Import JSON',
      importHint: 'Import exported JSON or an image ZIP. Duplicate and inactive entries are skipped; entries an older export scoped to one conversation are imported as shared and listed separately in the report (add context fields to narrow them).',
      importDone: 'Imported (added / skipped)',
      importAdjusted: 'adjusted to the current semantics',
      importEngineWarning: 'Memories are in the index, but the engine commit failed, so semantic recall cannot see them yet',
      newMemory: 'New memory',
      memoryTitle: 'Title (optional)',
      memoryContent: 'Memory content',
      add: 'Write',
      browserIndexOnly: 'Showing the local index, the authoritative copy.',
      browseSearch: 'Search this library',
      browseSearchPlaceholder: 'Filter the current library by title, body, id or tags…',
      browseSearchClear: 'Clear',
      browseLoadMore: 'Show more',
      browseLoadingFull: 'Loading full text…',
      layerLongTerm: 'Long-term',
      layerAnchor: 'Anchor',
      layerMustRemember: 'Permanent',
      stActive: 'Active',
      stArchived: 'Archived',
      stSuppressed: 'Suppressed',
      stSuperseded: 'Superseded',
      stPendingReview: 'Needs review',
      dmGeneral: 'General',
      dmCoding: 'Coding',
      dmRp: 'Roleplay',
      dmMixed: 'Mixed',
      dmUniversal: 'Universal',
      dmPersonal: 'Personal',
      dmOther: 'Other',
      dmUnknown: 'Unknown',
      dmProjectPrefix: 'Project: ',
      modeSmart: 'Smart (max once per turn)',
      modeAnchor: 'Anchor only',
      modePerTurn: 'Recall every turn',
      modeOff: 'Off',
      marginalizedTag: 'marginalized',
      openLoopTag: 'open loop',
      layerShortTerm: 'Short-term',
      stExpired: 'expired',
      discCanTell: 'may say',
      discOnlyIfAsked: 'only if asked',
      discNeverSay: 'never out loud',
      ownerMe: 'me',
      ownerUs: 'us',
      ownerAboutUser: 'about them',
      ownerAboutProject: 'about project',
      visShared: 'shared',
      visSecret: 'secret',
      sourceUserSaid: 'their words',
      sourceInferred: 'inferred',
      sourceImagined: 'made up',
      sourceTold: 'relayed',
      disclosureLabel: 'Disclosure',
      sourceLabel: 'Source',
      ownerLabel: 'Owner',
      visibilityLabel: 'Visibility',
      relevanceThreshold: 'Min relevance (relative to top hit, 0 = off)',
      shortTermExpires: 'expires',
      engineIsInstalled: 'Installed and ready',
      engineNotInstalled: 'Not installed',
      engineVersionHistory: 'Installed versions',
      engineCurrentTag: 'In use',
      engineRecommendedTag: 'Recommended',
      engineNotInstalledRow: 'No runtime for this version on this machine',
      engineSwitchTo: 'Switch to this version',
      engineSwitchConfirm: 'Switch to {version}?\n\nMemory data is backed up first. The switch is aborted if that version fails its self-check.',
      engineSwitchBlocked: 'Only an already-installed version can be switched to. Use "{action}" to install the recommended version.',
      engineRepair: 'Repair',
      engineInstall: 'Install',
      engineSourceLabel: 'Index',
      engineInstalledAt: 'Installed',
      archivedLibraries: 'Archived libraries',
      noArchived: 'No archived libraries.',
      archivedHint: 'A library is archived when its folder leaves DSH or disappears from this machine. Memory is never deleted automatically — delete it by hand, or set an auto-delete age.',
      restore: 'Restore',
      deleteLibrary: 'Delete forever',
      deleteLibraryConfirm: 'Permanently delete {name}? This removes its MemU database and index and cannot be undone.',
      scopeMissing: 'Folder missing',
      purgeArchivedAfterDays: 'Archive cleanup review after days (0=off)',
      engineVersionHint: 'Older engines stay on this machine after a plugin upgrade, so you can roll back. A switch backs up first and self-checks the target.',
      engineNoVersions: 'Nothing installed yet — use Install to get the recommended version.',
      engineUsableTag: 'usable',
      engineBrokenTag: 'probe failed',
      engineUnprobedTag: 'not probed',
      engineProbedAt: 'probed',
      engineRemoveVersion: 'Remove',
      engineRemoveConfirm: 'Remove version {version}? Only the local engine directory is deleted; memory data is untouched.',
      enginePrune: 'Prune old versions',
      enginePruneDone: 'Removed {removed} old version(s), kept {kept}.',
      legacyRuntimeAvailable: 'Legacy uv / MemU runtime files were found',
      legacyRuntimeHint: 'The built-in node:sqlite engine is active. Deleting only removes the listed legacy engine files. Memory libraries, indexes and the active vector runtime are kept.',
      legacyRuntimeKindEngine: 'Legacy MemU Python engine {version}',
      legacyRuntimeKindUv: 'Legacy uv binary runtime',
      legacyRuntimeKindPython: 'Legacy managed CPython runtime',
      legacyRuntimeKeep: 'Keep',
      legacyRuntimeReview: 'Delete',
      legacyRuntimeOpen: 'Review / clean legacy runtime',
      legacyRuntimeModalTitle: 'Remove legacy uv / runtime files?',
      legacyRuntimeConfirmHint: 'Confirm deleting these {count} legacy runtime items again? This cannot be undone.',
      legacyRuntimeDelete: 'Confirm deletion again',
      legacyRuntimeDeleted: 'Legacy runtime files deleted',
      legacyRuntimeKept: 'Legacy runtime files kept',
      backups: 'Backups',
      descBackups: 'A backup is taken automatically before an engine switch and before a restore. It contains state.json, index/*.json, the prompt manifest and engine info, with sha256 checksums.',
      noBackups: 'No backups yet.',
      backupNoManifest: 'legacy backup (no checksums)',
      backupRestore: 'Restore',
      backupDelete: 'Delete',
      backupDeleteConfirm: 'Delete backup {name}? The directory is removed permanently and cannot be undone.',
      backupRestoreConfirm: 'Overwrite current data with backup {name}? Current data is backed up first.',
      backupRestored: 'Restored; data reloaded.',
      organizedRemote: 'Remote model consolidated and wrote {count} memories',
      organizedAgent: 'Consolidating in a background fork; your own chat gets no extra turn',
      save: 'Save',
      settingsReset: 'Reset defaults',
      settingsResetConfirm: 'Confirm reset?',
      libraries: 'Libraries',
      noLibraries: 'No memory libraries yet.',
      newLibrary: 'New library',
      name: 'Name',
      create: 'Create',
      scope: 'Folder',
      privateCount: 'Private',
      pinned: 'Permanent',
      bound: 'Sessions',
      consolidateNow: 'Consolidate now',
      consolidateHint: 'Start consolidation for conversations bound to this library (same channel as the sidebar; up to 5 per click, ones already running are skipped). Consolidation costs model calls.',
      consolidateNone: 'No bound conversations to consolidate in this library',
      consolidateStarted: 'Started {started} conversations ({running} already running, {failed} failed){rest}',
      consolidateRest: ' — {n} remaining',
      globalMemory: 'Global memory',
      prompts: 'Prompts',
      promptCustom: 'Custom',
      promptDefault: 'Default',
      promptUpdated: 'Default changed',
      promptSave: 'Save',
      promptReset: 'Reset',
      promptResetAll: 'Reset all',
      promptGroupGeneral: 'General',
      promptGroupRp: 'RP (roleplay)',
      promptGroupCoding: 'Coding',
      promptGroupGeneralHint: 'Used by every conversation; variants fall back here',
      promptGroupVariantHint: 'Only used by conversations in this domain',
      promptInherited: 'follows general',
      promptScopePrivate: 'Private memory',
      promptDomainNew: 'New type',
      promptDomainRemove: 'Delete this type page',
      promptDomainRemoveConfirm: 'Delete type page {name}? Files already written for it stay on disk but it leaves the list.',
      promptPageEmpty: 'No prompts in this type page. Only the layered prompts (guide, policy, consolidation) are split by type.',
      promptScopeGlobal: 'Global memory',
      variables: 'Variables',
      curation: 'Extract global memory',
      startCuration: 'Start',
      curationExecutor: 'Executor conversation',
      curationExecutorPick: 'Choose an executor conversation',
      curationExecutorHint: 'The executor only supplies the curator runtime context. Checked source conversations below supply the material.',
      curationSources: 'Source conversations (select one or more)',
      noLiveSession: 'No live conversation available as the curator parent.',
      privateMemory: 'Private memory',
      currentLibrary: 'Current library',
      domain: 'Domain',
      domainPromptHint: 'Chooses this conversation\'s prompt variant and memory filter. Pick Coding for engineering work, RP for roleplay.',
      usePrivate: 'Use private memory',
      useGlobal: 'Use global memory',
      organize: 'Organize this conversation',
      initMemory: 'Initialize memory',
      noBinding: 'This conversation is not bound to a memory library.',
      noConversation: 'No conversation selected',
      noConversationHint: 'Memory is off by default. Pick a conversation (or turn private/shared memory on inside it) to load and inject anything; this panel never spreads every memory open by default.',
      unnamedLibrary: 'Unnamed library',
      needsWorkspaceFirst: 'This conversation has no workspace folder yet. A library is a folder — pick one above before initializing.',
      layerFolder: 'Folder',
      layerConversation: 'Conversation',
      currentConversation: 'This conversation',
      folderNoMemory: 'Memory is off for this folder. Turn on private or global memory in Settings → Folders to use it here.',
      conversationNoMemory: 'Memory is off for this conversation. Turn on private or global memory below.',
      folderExpand: 'Show the conversations in this folder',
      folderNoSessions: 'No memory conversations in this folder yet.',
      untitledSession: 'Untitled conversation',
      folderSwitchOff: 'This folder has this layer switched off. Enable it in Settings → Folders first.',
      clampedNotice: 'The folder has this memory layer off, so the switch cannot be turned on.',
      noPrivate: 'No private memories.',
      noGlobal: 'No global memories.',
      archive: 'Archive',
      memoryPromptTitle: 'Use memory for this conversation?',
      memoryPromptBody: 'Memory is stored in ~/.dsh/dsh-memu-memory/. Deleting the conversation does not delete memory.',
      chooseLibrary: 'Choose an existing library',
      createLibrary: 'Create a new library',
      folderLibrary: "Use this folder's library",
      memOffTitle: 'No memory',
      memOffDesc: 'This conversation keeps nothing. Existing memories stay on disk and the setting can be changed later in the sidebar.',
      memPrivateTitle: 'Private memory only',
      memGlobalTitle: 'Global memory only',
      memGlobalDesc: 'No private library for this conversation; only the cross-conversation layer (preferences, tooling, working style).',
      memPrivateDesc: 'Remembers this conversation, and shares the memory library of this folder with other chats in it.',
      memBothTitle: 'Private + global',
      memBothDesc: 'Adds cross-conversation memory for your preferences, tooling and working style. Private memory still wins on conflict.',
      memBlockedByFolder: 'This folder has memory switched off — enable it in Settings → Folders first.',
      scopeNotApplied: 'The memory switch did not reach this conversation (the read-back still shows the old value)',
      advanced: 'Advanced: use a different library',
      rememberChoice: 'Remember this choice for new conversations',
      confirm: 'Confirm',
      later: 'Later',
      // —— Lexicon page ——
      pageLexicon: 'Lexicon',
      descLexicon: 'One lexicon per memory library plus a global one: slang, memes, triggers and terms with meanings, archive and hit counts.',
      lexiconScope: 'Terms',
      lexiconNoLibrary: 'No memory libraries yet; a lexicon comes with each private library. The global lexicon is already usable.',
      lexiconGlobalScope: 'Global lexicon',
      lexiconAllScope: 'All dictionaries',
      lexiconAllHint: 'This merges the global lexicon and every private library into one list; each card tags the book it comes from. Edit, archive and delete still act on the term\'s own book. To add a term, switch to a specific book first (the global lexicon or a private library) — the aggregate view has no single write target. Injection and the model search are unaffected by this view and still merge by recall scope.',
      lexiconAllPartial: 'Some dictionaries are unreadable and were skipped: {books}',
      lexiconGlobalHint: 'The global lexicon mirrors global memory: every conversation reads it (anchor summary, this-turn match, memu_lexicon_search), but only you write it — the model and consolidation only ever write their own private library. Terms without a domain are visible in every domain.',
      lexiconBrowseScopeHint: 'This picker answers "which book am I reading": it lists only that library (or the global lexicon); pick "All dictionaries" to merge every book. Injection and the model search merge by recall scope — bound library + global lexicon, plus same-domain libraries when cross-library recall is on (see Memory settings).',
      lexiconTotal: '{total} terms',
      lexiconTerm: 'Term',
      lexiconKind: 'Kind',
      lexiconAllKinds: 'All kinds',
      lexiconKindSlang: 'Slang',
      lexiconKindMeme: 'Meme',
      lexiconKindTrigger: 'Trigger',
      lexiconKindTerm: 'Term',
      lexiconMeaning: 'Meaning',
      lexiconUsage: 'Usage',
      lexiconAliases: 'Aliases (comma separated)',
      lexiconExamples: 'Examples (one per line)',
      lexiconSensitivity: 'Sensitivity',
      lexiconSensitivityAll: 'All sensitivities',
      lexiconNormal: 'Normal',
      lexiconSensitive: 'Sensitive',
      lexiconStatus: 'Status',
      lexiconAllStatus: 'All statuses',
      lexiconStPending: 'Pending',
      lexiconStRejected: 'Rejected',
      lexiconPending: 'Pending',
      lexiconApprove: 'Approve',
      lexiconReject: 'Reject',
      lexiconHits: 'Hits',
      lexiconStrength: 'Strength',
      lexiconSourceMemory: 'Source memory ↗',
      lexiconSearch: 'Search terms / meanings / aliases',
      lexiconNew: 'New term',
      lexiconCreate: 'Add to lexicon',
      lexiconEdit: 'Edit term',
      lexiconSaveDone: 'Term saved.',
      lexiconReviewDone: 'Review recorded.',
      lexiconAddDone: 'Term added.',
      lexiconDelete: 'Delete terms',
      lexiconDeleteHint: 'Deletion is permanent: click "Delete terms" once, then confirm.',
      lexiconDeleted: 'Deleted {n} terms.',
      lexiconPrev: 'Previous',
      lexiconNext: 'Next',
      lexiconPageOf: 'Page {page} / {pages}',
      lexiconEmpty: 'This lexicon has no terms yet.',
      lexiconNoMatch: 'No matching terms.',
      lexiconTabActive: 'In use ({n})',
      lexiconTabArchived: 'Archived ({n})',
      lexiconArchivedEmpty: 'No archived terms.',
      lexiconArchive: 'Archive',
      lexiconRestore: 'Restore',
      lexiconArchiveDone: 'Term archived — you can restore it anytime.',
      lexiconRestoreDone: 'Term restored.',
      lexiconArchivedCount: 'Archived {n} term(s).',
      lexiconRestoredCount: 'Restored {n} term(s).',
      lexiconCardUsage: 'Usage',
      lexiconCardAliases: 'Aliases',
      loading: 'Loading…',
      // ── Package C/D/E keys (lexicon proposals + entity visibility + help page) ──
      lexiconProposal: 'Proposal',
      lexiconPendingEmpty: 'No pending term proposals.',
      lexiconHitsDetail: 'Hit detail: {candidate} candidates · {injection} injections · {query} queries',
      orphanPruneHint: 'These entities currently have no memory or relationship references. Startup cleanup may remove them; create a connection first if you want to keep them.',
      // —— Auto-link: entities awaiting confirmation ——
      anchorReviewTitle: 'Entities to confirm',
      anchorReviewHint: 'Background review confirms names from memory evidence and connects mentions. Reviewed items remain collapsed and reopen when evidence changes.',
      anchorReviewed: 'Reviewed / awaiting evidence',
      anchorNominations: 'Name suggestions awaiting review',
      autoReviewAnchors: 'Review entity names automatically',
      reviewIntervalHours: 'Review interval (hours)',
      reviewBatchSize: 'Items per review batch',
      reviewModel: 'Review model',
      reviewModelInherit: 'Follow the host conversation',
      reviewScheduleHint: 'Commitment and entity-name reviews share this throttle: one read-only review runs only after a full batch has accumulated or the interval has passed. Defaults are 12 hours and 8 items; both are configurable with no upper cap.',
      reviewModelHint: 'Leave empty to follow the host conversation (its provider/model). Review is read-only: it only judges whether evidence is sufficient and never rewrites memory.',
      expiredDraftRetentionDays: 'Expired draft retention days',
      anchorConfirm: 'Confirm',
      anchorExistingEntity: 'Existing entity',
      anchorNoCandidates: 'No new candidates.',
      anchorConfirmedDone: 'Confirmed {n} entit(ies); mention edges are attached.',
      anchorStats: 'df {df} · cohesion {cohesion} · boundary {freedom}',
      autoLinkMode: 'Auto-linking',
      autoLinkSuggest: 'Candidates only (recommended)',
      autoLinkDeterministic: 'Deterministic edges',
      autoLinkOff: 'Off',
      autoLinkHint: '"Candidates only" never writes from statistics; manual confirmation or verified review connects mentions. "Deterministic edges" also maintains field evidence from conflicts_with / supersedes / the same fact_key. Lexical similarity and vectors never create an edge.',
      autoRepairEntityFragments: 'Auto-merge name fragments after upgrade',
      autoRepairEntityFragmentsHint: 'Older versions turned sliding windows of a Chinese name into separate entities, so one person ended up as two nodes. On the first start after an upgrade the plugin scans once and backs up before writing, but merges only the provable class: fragments that overlap head-to-tail into a longer name which actually appears in a memory body, or a short name that never appears outside a longer one anywhere in the library. Merely similar names (edit distance, a shared character) are never merged automatically. Review candidates AI could not safely resolve in MemU memories under Entity reviews, using the memory evidence for each pair; the existing relationship graph management remains available. Off means even the provable class waits for you.',
      firstRunTitle: 'Create a memory library first',
      firstRunDesc: 'There are no libraries yet. Memories from your conversations need one to land in.',
      firstRunGoLibraries: 'Create a library',
      firstRunGuide: 'Quick start guide',
      pageHelp: 'Help',
      descHelp: 'Verify your first memory, then learn vectors, graph management and troubleshooting',
      helpQuickStart: 'Quick start',
      helpTutorialDesc: 'Follow each action, check its result, and use the troubleshooting link when needed. Browsing steps does not change data or settings.',
      helpTutorialSteps: 'Tutorial steps',
      helpTutorialProgress: 'Step',
      helpTutorialExpected: 'Check the result',
      helpTutorialTrouble: 'When the result is missing',
      helpTutorialPrevious: 'Previous step',
      helpTutorialNext: 'Next step',
      helpTutorialDiagnose: 'Open diagnostics',
      helpTutorialReference: 'Browse by task',
      helpTutorialReferenceHint: 'Start with your current task. Detailed explanations and the label reference follow below.',
      helpStep1Title: 'Create a library',
      helpStep1Expected: 'The new library appears under Libraries. Reuse an existing library when appropriate; each conversation does not need a new one.',
      helpStep1Trouble: 'Check directory permissions and diagnostics if creation fails. Confirm the target library before changing data; deleting and recreating it does not repair a read failure.',
      helpStep2Title: 'Bind the conversation',
      helpStep2Expected: 'The conversation sidebar names the target library with private memory enabled. Its channel, character, world and branch match the conversation.',
      helpStep2Trouble: 'A standalone WebUI may have no current conversation. Bind from the DSH conversation sidebar; conversation switches cannot override a disabled folder scope.',
      helpStep3Title: 'Enable and verify injection',
      helpStep3Expected: 'The selected mode appears in Settings. After the next real human message, collapsible memory rules or title cards appear. An empty library may have no recall cards.',
      helpStep3Trouble: 'Check off mode, folder and conversation switches, domain and context. Tool responses and heartbeats do not start another injection.',
      helpStep4Title: 'Write, find and correct',
      helpStep4Expected: 'Save a harmless test fact in the bound private library. Find it on the memory page and open the full text; after correcting it, search again to verify the change.',
      helpStep4Trouble: 'Writing and recall are separate paths. Check the library, domain and status, then the write and recall log entries. Pending, secret and unrelated-context content is excluded from automatic injection.',
      helpStep5Title: 'Maintain the lexicon',
      helpStep5Expected: 'The term is in use in the intended library and domain. Mention it naturally and check recall; archiving it should stop automatic injection.',
      helpStep5Trouble: 'Both literal and concept recall obey source, domain, context and sensitive-meaning restrictions. Only users may edit sensitive terms; broader permissions are not a workaround.',
      helpStep6Title: 'Activate real vectors',
      helpStep6: 'In Connection & vectors, download and verify the runtime and model, activate the profile, then rebuild. Ask about a saved fact using different wording and inspect the retrieval route and actual hit.',
      helpStep6Expected: 'The runtime and model are ready, an active generation exists, and the indexed count increases. Vector retrieval in the log returns the intended entry.',
      helpStep6Trouble: 'Installation alone does not activate vectors. Distinguish engine, embedding runtime, model, generation and rebuild errors. Keyword fallback is not evidence that vectors worked.',
      helpStep7Title: 'Manage graph relationships',
      helpStep7: 'Open the graph to see the complete circular layout, then zoom or search for a node. Left-drag to reposition; right-click to pin or unpin. Manage connections and review similar-entity candidates individually.',
      helpStep7Expected: 'Connections have the correct endpoints and relationship type. Review evidence and impact before merging. Similar names remain candidates until confirmed; inspect exclusion and archive results.',
      helpStep7Trouble: 'Zoomed-out screen points can be crowded; inspect a cluster before judging overlap. Check library and domain filters when candidates are missing. Similar names alone do not establish identity.',
      helpGoTo: 'Go →',
      helpStep1: 'Create a private library: create one on the Libraries page. Success looks like the project library in the list, and the folders page showing it too.',
      helpStep2: 'Bind the library in the conversation: ask the assistant to call memu_bind (or send the /memu bind command), or pick the scope in the new-session card. Success looks like the sidebar session card naming this library.',
      helpStep3: 'Pick an injection mode: in Settings → Injection mode choose smart (on demand), anchor-only (anchor only), per-turn (every turn) or off. Success looks like the status card showing the chosen mode and the next turn following it.',
      helpStep4: 'Confirm and correct on the memory page: the MemU memory page lists recalled and written entries. Open the drawer for the full text, fix mistakes, archive what you do not need; changes take effect immediately.',
      helpStep5: 'Maintain slang on the lexicon page: entries the AI writes become active automatically and join injection; you can edit, archive/restore and permanently delete, and sensitive triggers are user-only. Success looks like the term under "In use", with archived ones restorable under "Archived".',
      helpScopes: 'Private vs global',
      helpScopesDesc: 'The folder sets the ceiling, the conversation sets the switches.',
      helpScopesChain: 'Decision order: workspace → folder policy (useLibrary / useGlobal ceilings) → session binding (actual switches) → effectiveScope. The folder is a ceiling; a conversation can only work within it.',
      helpScopesPrivate: 'Private = every conversation in this folder shares one library: another chat in the same folder reads the same entries, writes are visible to all of them, and entries stay editable, archivable and restorable.',
      helpScopesGlobal: 'Global = the curator consolidates across conversations in the background and writes it, filtered by domain and applies_to; in the UI it is read-only — review, undo a merge or remove a link, never hand-edit the body.',
      helpScopesWhere: 'Where to change it: the folders page sets the ceilings; the sidebar session card sets this conversation; the global page only reviews.',
      helpScopesPitfallsTitle: 'Common pitfalls',
      helpScopesPitfall1: 'With global off in the folder, a conversation cannot turn it back on — the ceiling wins and the switch is shown disabled.',
      helpScopesPitfall2: 'A conversation with global only has no private library; private-memory tools say so instead of creating one silently.',
      helpScopesPitfall3: 'Entries carrying context (channel / character / world / branch / knownBy) stay hidden from conversations that do not match; that is filtering, not loss.',
      helpTitleCards: 'Title cards and recall',
      helpTitleCardsBody: 'The anchor and per-turn recall show title cards only: title, tags and id; bodies are not injected. The full text still lives in the memory drawer and the recall tools.',
      helpTitleCardsRecall: 'Titles are an index: keyword searches return snippets; exact bracketed ids read body pages by default. Continue with the next offset and revision; preserve libraryId for cross-library reads.',
      helpTitleCardsRule: 'Title rule: 8–40 characters naming the concrete person/object/event or conclusion ("The project codename comes from a coastal lighthouse"); no empty titles or "about X" labels; details belong in content.',
      helpArchiveDelete: 'Archive, delete and undo',
      helpArchiveDeleteArchive: 'Archive = soft delete: restorable at any time, links and relationships kept, no cascade; the entry moves to the "Archived" tab and stops being injected.',
      helpArchiveDeleteDelete: 'Permanent delete: the UI offers it only for archived entries, with a two-step confirmation. It is final and also removes inbound links to the entry and prunes entities left orphaned by it.',
      helpArchiveDeleteLexicon: 'The lexicon follows the same rules: archive is restorable, delete is permanent; the model has no delete or review path, and sensitive terms stay user-managed.',
      helpArchiveDeleteAbsorb: 'Absorb: the merged entry becomes active, the target is marked superseded and the sources are archived. On the global page press "Undo merge" on the merged entry to roll it all back; global links can also be removed one by one.',
      helpArchiveDeleteSessionGone: 'A deleted conversation never fails consolidation: the sweep marks it sessionGone and skips it instead of retrying forever.',
      helpVector: 'Vector store',
      helpVectorSetup: 'memoryBackend=api with vectorSource=local means MemU keeps storing and retrieving locally while a managed embedding model supplies the vectors. Pick the local source on "Connection & vectors", then download the runtime and model in the managed-vector area. Selecting the verified model starts the rebuild automatically.',
      helpVectorCount: '"Currently indexed N items" counts entries that already have vectors in the active generation; "In vector store · gN" on an entry is the generation tag it was written into.',
      helpVectorFallback: 'With no active generation (only requested, or a failed rebuild) recall falls back to lexical search: still usable, weaker semantics.',
      helpVectorRebuild: 'Selecting a different verified model, finding missing vectors, or losing a library triggers a rebuild automatically: the old generation stays read-only until the new one commits, and new memories then go to the new generation. A failed rebuild leaves the active generation unchanged; the button retries or forces the current model.',
      helpAutoLink: 'Private auto-links and entity hubs',
      helpAutoLinkRule: 'Check Auto-link mode first: suggestions do not write edges. Deterministic mode accepts confirmed entity mentions and provable field evidence only. Lexical or vector similarity alone never establishes a relationship.',
      helpAutoLinkHub: 'An entity hub connects memories to a particular person or object. Review names, aliases and evidence first. Two similarly named entities can represent different objects; edit distance alone does not justify merging them.',
      helpAutoLinkWorker: 'Uncertain candidates go to the current consolidation worker (memu_private_link_suggest), which adjudicates with evidence; it never starts another full consolidation or rereads the transcript, and no candidates means no links.',
      helpAutoLinkSafety: 'Auto-links only add graph metadata: no body changes, no vectors, no deletion. The graph shows an "Auto" badge and a remove (×); entity deletion still follows the existing rules.',
      helpLabels: 'Label cheat sheet',
      helpLabelsDesc: 'Badges you will see on memories and in the relationship graph.',
      helpLabelColLabel: 'Label',
      helpLabelColMeaning: 'Meaning',
      helpLabelSource: 'source',
      helpLabelSourceMeaning: 'Provenance: inferred / user_said (quotable) / told / imagined. imagined must never be treated as fact.',
      helpLabelLayer: 'layer',
      helpLabelLayerMeaning: 'Layer: must_remember / long_term / short_term pointer (a pointer only, no body).',
      helpLabelOpenLoop: 'open_loop',
      helpLabelOpenLoopMeaning: 'Open loop: a promise or suspense line is still unresolved.',
      helpLabelMarginalized: 'marginalized',
      helpLabelMarginalizedMeaning: 'Marginalized: pulled out of primary memory but not deleted; still searchable.',
      helpLabelDate: 'date / anniversary',
      helpLabelDateMeaning: 'Date: date is one specific day; anniversary repeats every year (birthday / memorial).',
      helpLabelAttachment: '附件N',
      helpLabelAttachmentMeaning: 'Attachment count on a title card; captions are not expanded there — body and images live in the drawer or tools.',
      helpLabelVector: 'In vector store · gN',
      helpLabelVectorMeaning: 'The entry is in generation N of the vector space; "Currently indexed N items" counts the active generation.',
      helpLabelReviewRisk: 'reviewRisk',
      helpLabelReviewRiskMeaning: 'Review risk score (0–2) for global entries; higher means more likely held for review. It is not confidence.',
      helpLabelLexicon: 'lexicon kind / sensitive / hitCount · Auto',
      helpLabelLexiconMeaning: 'Lexicon: kind is the term type; sensitive is user-managed; hitCount is how often it hit. Graph "Auto" = an algorithm-created link.',
      helpSidebar: 'Sidebar map',
      helpSidebarDesc: 'Where the reminders and switches live in the sidebar.',
      helpSidebarAlerts: 'Consolidation alerts aggregate results across conversations: failed rows need attention, ↗ opens the library holding that memory, and "Clear failures" deletes only failed logs — successes and other logs stay.',
      helpSidebarReview: '"Needs review" = pending_review: nobody has approved the content yet, so it is not injected. The sidebar only shows the count; the review queue is on the global page (private items are tagged "private library" there).',
      helpSidebarRunLog: '"Runs" lists recent consolidation status, time and message; expanding the alerts card splits failures and successes into two columns.',
      helpSidebarReviewMode: 'The review-mode switch is on the global memory page: "auto" holds only conflicts, missing evidence and risky rewrites; "review-all" sends every content operation to review.',
      helpSidebarFirstRun: 'The first-install card appears only while there are no libraries; it disappears once the first one exists. There is no dismiss button and no local storage.',
      helpSidebarFallback: 'If the host forbids all-library browsing (403), the memory wall falls back to the first accessible library and says so instead of going blank; the multi-library option is disabled.',
      helpSidebarScope: 'The conversation scope card is on the sidebar Memory page: the top shows folder and conversation, the control card holds the private/global switches, and the collapsed card below sets channel / character / world / branch.',
      helpFaq: 'FAQ',
      helpFaq1: 'Why is nothing being recalled?',
      helpFaq1A: 'Check in order: is the conversation bound to a library (memu_bind / the /memu bind command); is the injection mode off; are the folder or conversation private/global switches off; is the entry still active and not filtered by context (channel/character/world/branch/knownBy) or domain. A missing local vector generation does not empty recall — it only falls back to lexical search.',
      helpFaq2: 'How do private libraries differ from global memory?',
      helpFaq2A: 'A private library is shared by every conversation in the folder: writes are editable, archivable and restorable. Global memory is written by the curator across conversations, filtered by domain/applies_to, and read-only in the UI — review, undo a merge or remove a link, never hand-edit.',
      helpFaq3: 'Why are some memories not injected?',
      helpFaq3A: 'Common reasons: pending_review (waiting for approval), archived/suppressed/expired/superseded, visibility=secret (automatic injection skips it), or a context/domain mismatch. Lexicon terms have no pending review anymore: they are active on write and only archived terms stop being injected.',
      helpFaq4: 'Why does the anchor show only titles, and how do I get the body?',
      helpFaq4A: 'Anchor and per-turn recall are an index: title, tags and id only. Search keywords for snippets or read exact ids for body pages, 2000 Unicode code points per page by default. Continue with offset and revision; changed bodies require a restart. The memory-page drawer also shows the full text.',
      helpFaq5: 'Where did the original entries go after an absorb, and how do I undo it?',
      helpFaq5A: 'Absorbing deletes nothing: the merged entry becomes active, the target is marked superseded and the sources are archived. Find the merged entry on the global memory page and press "Undo merge" to restore everything; global links can be removed individually.',
      helpFaq6: 'The lexicon writes automatically — how do I archive, and why is a term not injected?',
      helpFaq6A: 'Lexicon terms go active immediately: there is no pending queue. Archiving stops injection at once and is restorable; permanent deletion exists only in the admin UI and cannot be undone. If a term is not injected, check whether it is archived or its context/visibility does not match. Sensitive triggers are user-only.',
      helpFaq7: 'How do I undo an auto-link or entity hub?',
      helpFaq7A: 'Edges with the "Auto" badge in the relationship graph were created by the algorithm: press × and confirm to remove one. Removal only touches graph metadata — no body, no vector, no deletion. Entity deletion follows the existing rules: refused while referenced, and force also removes the inbound links.',
      helpFaq8: 'Automatic backups vs JSON/ZIP export?',
      helpFaq8A: 'An automatic backup is a whole-install snapshot: plugin state, global/private indexes, lexicon, prompts, attachment references and the MemU databases, plus a manifest with per-file checksums; one is taken before engine switches/restores. JSON/ZIP export is per-library, and ZIP also carries image attachments; both exports can be imported back.',
      helpFaq9: 'Are deleted conversations still consolidated?',
      helpFaq9A: 'No. Once a conversation is deleted, the idle sweep marks it sessionGone and skips it, records a check-level log instead of an error, and does not retry forever or affect other conversations.',
      helpFaq10: 'The vector model is inactive — what happens?',
      helpFaq10A: 'Recall falls back to lexical search: still usable, weaker semantically. "Currently indexed N items" counts the active generation. Switching models or repairing a failure requires a rebuild; the old generation stays read-only during it, a failed rebuild leaves the active generation unchanged, and pressing again resumes.',
      helpFaq11: 'Why does the conversation bring up "that date already passed" or "this may be out of date"?',
      helpFaq11A: 'All three cases come from the memories themselves, not the model improvising: (1) an open loop whose `YYYY-MM-DD` has passed is raised again on the "re-remind every N days" cadence (default 7), never twice on one day, while undated promises stay quiet after their first mention; (2) recalled entries with time-sensitive signals (a past date, wording like "latest / price / version", or enough age) append one line to the recall block telling the model to verify first if the conversation has a search tool — it never claims the tool exists; (3) date wake-up is an experimental switch and off by default: with it enabled the host scheduler opens a turn on the day itself, and that turn runs no normal recall, so it only carries that date. All three are hints: nothing is written automatically, no commitment is closed automatically, nothing is deleted.',
      helpFeedback: 'Feedback',
      helpOpenIssue: 'Open an issue',
      helpCopyDiagnostics: 'Copy diagnostics',
      helpDocs: 'Documentation',
    }

    // One token table for both surfaces. Every colour goes through a DSH alias so
    // the panel follows the host theme instead of hard-coding a light palette that
    // turns unreadable in dark mode.
    const V = {
      border: 'var(--dsw-alias-border-l1, #dfe1e6)',
      borderSoft: 'var(--dsw-alias-border-l1, rgba(127,127,127,.18))',
      surface: 'var(--dsw-alias-bg-layer-1, rgba(127,127,127,.04))',
      surfaceRaised: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,.08))',
      accent: 'var(--dsw-alias-brand-primary, #2563eb)',
      accentSoft: 'color-mix(in srgb, var(--dsw-alias-brand-primary, #2563eb) 10%, transparent)',
      text: 'var(--dsw-alias-label-primary, inherit)',
      textDim: 'var(--dsw-alias-label-secondary, rgba(127,127,127,.72))',
      danger: 'var(--dsw-alias-state-error-primary, #c0392b)',
      warn: 'var(--dsw-alias-state-warn-label, #b7791f)',
      radius: 12,
      radiusSm: 8,
    }

    const S = {
      page: { padding: '22px 26px', display: 'flex', flexDirection: 'column', gap: 18, maxWidth: 1040, color: V.text, fontFamily: 'inherit' },
      section: { border: `1px solid ${V.borderSoft}`, borderRadius: 16, padding: 18, background: V.surface },
      h2: { fontSize: 13.5, margin: 0, fontWeight: 600, lineHeight: 1.3 },
      h3: { fontSize: 13, margin: '0 0 8px', fontWeight: 650 },
      secHead: { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 11 },
      secDesc: { fontSize: 11.5, color: V.textDim, margin: '3px 0 0', lineHeight: 1.5, maxWidth: '60ch' },
      row: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', margin: '7px 0' },
      label: { fontSize: 12, color: V.textDim, minWidth: 132 },
      input: { height: 32, padding: '0 10px', borderRadius: 9, border: `1px solid ${V.borderSoft}`, background: V.surfaceRaised, color: V.text, minWidth: 120, fontSize: 12.5, outline: 'none' },
      textarea: { width: '100%', minHeight: 150, padding: 10, borderRadius: V.radiusSm, border: `1px solid ${V.border}`, background: 'var(--dsw-alias-bg-base, transparent)', color: V.text, fontFamily: 'inherit', fontSize: 12.5, lineHeight: 1.6, outline: 'none', boxSizing: 'border-box' },
      btn: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 7, height: 32, padding: '0 14px', borderRadius: 10, border: `1px solid ${V.borderSoft}`, background: 'transparent', color: V.text, cursor: 'pointer', fontSize: 12.5, fontWeight: 550, lineHeight: 1.2, whiteSpace: 'nowrap', flexShrink: 0, transition: 'background .18s ease, border-color .18s ease, transform .18s ease, box-shadow .18s ease' },
      // The on-accent text has to come from the theme too: a light brand colour
      // (yellow, mint) makes hardcoded white disappear.
      primary: { background: V.accent, color: 'var(--dsw-alias-label-primary-inverted, #fff)', border: '1px solid transparent', fontWeight: 600 },
      ghost: { border: `1px solid ${V.borderSoft}`, color: V.textDim },
      muted: { fontSize: 12, color: V.textDim },
      list: { display: 'flex', flexDirection: 'column', gap: 8 },
      item: { border: `1px solid ${V.borderSoft}`, borderRadius: 12, padding: 12, background: V.surfaceRaised },
      tag: { fontSize: 11, padding: '3px 9px', borderRadius: 999, background: V.surfaceRaised, color: V.textDim, whiteSpace: 'nowrap' },
      empty: { padding: '26px 12px', lineHeight: '20px', textAlign: 'center', color: V.textDim, fontSize: 12.5, border: `1.5px dashed ${V.borderSoft}`, borderRadius: 14 },
      bar: { height: 5, borderRadius: 999, background: V.surfaceRaised, overflow: 'hidden', minWidth: 64, flex: 1 },
      barFill: { height: '100%', borderRadius: 999, background: V.accent, transition: 'width .2s ease' },
      overlay: { position: 'fixed', inset: 0, background: 'rgba(0,0,0,.42)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 10000, backdropFilter: 'blur(2px)' },
      modal: { width: 480, maxWidth: 'calc(100vw - 32px)', maxHeight: 'calc(100vh - 48px)', overflow: 'auto', background: V.surfaceRaised, color: 'var(--dsw-alias-label-primary, #111)', borderRadius: 14, padding: 22, boxShadow: '0 18px 48px rgba(0,0,0,.28)' },
      tab: { height: '100%', display: 'flex', flexDirection: 'column', gap: 0, color: V.text, overflow: 'hidden', containerType: 'inline-size', minWidth: 0 },
      // Top tab bar for the narrow right-hand panel: full-bleed tabs with an
      // underline for the active one, then an independently scrolling body.
      topBar: { flexShrink: 0, padding: '10px 12px 0', borderBottom: `1px solid ${V.border}`, background: V.surface },
      topBarRow: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 8 },
      tabBody: { flex: 1, minHeight: 0, overflow: 'auto', display: 'flex', flexDirection: 'column', gap: 12, padding: 12 },
      // Settings page header: top tabs with the engine verdict pinned at the end,
      // wrapping instead of clipping when the settings pane is narrow.
      tabsHead: { display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', borderBottom: `1px solid ${V.border}`, marginBottom: 4 },
      body: { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 16, paddingTop: 16 },
      footer: { marginTop: 'auto', paddingTop: 12, borderTop: `1px solid ${V.border}` },
    }

    // One scoped stylesheet for the settings page. Class names carry the `dshm-`
    // prefix so they cannot leak into the host, and colours ride the DSH aliases
    // with fallbacks so light and dark both work.
    const NAV_ITEM_H = 38
    const NAV_GAP = 4
    const UI_CSS = `
    .dshm-root{letter-spacing:0!important}
    .dshm-root *{letter-spacing:0!important;min-width:0}
    .dshm-root .dshm-page .dshm-card{border-radius:16px}
    .dshm-card-head,.dshm-card-actions{flex-wrap:wrap}
    .dshm-card-head>div:not([class]){flex:1 1 180px!important;min-width:120px}
    .dshm-card-actions{max-width:100%}
    .dshm-card-actions>div{flex-wrap:wrap;max-width:100%}
    .dshm-card-head{display:flex;flex-wrap:wrap}
    .dshm-root .dshm-btn{white-space:normal;overflow-wrap:anywhere;border-radius:4px!important}
    .dshm-wall-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(260px,100%),1fr));gap:12px;margin-top:18px}
    .dshm-wall-item{display:flex;flex-direction:column;gap:10px;min-height:220px;width:100%;padding:16px;border:1px solid var(--dsw-alias-border-l1,#ccc);border-radius:6px;background:var(--dsw-alias-bg-layer-1,transparent);color:inherit;text-align:left;cursor:pointer;font:inherit}
    .dshm-wall-item:hover{border-color:var(--dsw-alias-brand-primary,#167b69)}
    .dshm-wall-item>strong{font-size:15px;overflow-wrap:anywhere}
    .dshm-wall-item>p{margin:0;color:var(--dsw-alias-label-secondary,#777);display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
    .dshm-wall-meta{display:flex;justify-content:space-between;gap:8px;font-size:12px;color:var(--dsw-alias-label-secondary,#777)}
    .dshm-wall-meta>span{overflow-wrap:anywhere}
    .dshm-wall-tags{display:flex;flex-wrap:wrap;gap:5px;margin-top:auto}
    .dshm-wall-item>meter{width:100%;height:5px;accent-color:var(--dsw-alias-brand-primary,#167b69)}
    .dshm-wall-cover{position:relative;display:block;margin:-16px -16px 0;overflow:hidden;border-radius:5px 5px 0 0;background:var(--dsw-alias-bg-layer-2,#eef);aspect-ratio:16/9}
    .dshm-wall-cover img{display:block;width:100%;height:100%;object-fit:cover;transition:transform .4s ease}
    .dshm-wall-item:hover .dshm-wall-cover img{transform:scale(1.04)}
    .dshm-wall-cover-count{position:absolute;right:8px;bottom:8px;padding:1px 7px;border-radius:999px;font-size:11px;line-height:1.6;background:rgba(8,12,20,.6);color:#fff}
    .dshm-inbound-tools{font:inherit;color:inherit;background:var(--dsw-alias-bg-layer-1,transparent);border:1px solid var(--dsw-alias-border-l1,#777);border-radius:4px;padding:7px;min-width:0;max-width:100%;flex:1}
    .dshm-setting-input{height:32px;padding:0 10px;border-radius:9px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.10));background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.07));color:var(--dsw-alias-label-primary,inherit);min-width:0;max-width:100%;font:inherit;font-size:12.5px;outline:none}
    /* In-place detail drawer. The wall opens one card here instead of jumping to the
       browser: the list keeps its filters, scroll position and context. */
    .dshm-wall-views{margin:2px 0 4px}
    .dshm-wall-graph{margin-top:4px}
    .dshm-drawer-backdrop{position:fixed;inset:0;z-index:80;display:flex;justify-content:flex-end;background:rgba(10,14,22,.38);animation:dshm-fade-in .2s ease both}
    .dshm-drawer-backdrop.is-closing{pointer-events:none;animation:dshm-fade-out .2s ease both}
    .dshm-drawer-backdrop.is-closing>.dshm-drawer{animation:dshm-drawer-out .2s cubic-bezier(.4,0,1,1) both}
    .dshm-drawer{width:min(480px,100%);height:100%;overflow-y:auto;display:flex;flex-direction:column;gap:10px;padding:22px;background-color:#fff;background:linear-gradient(var(--dsw-alias-bg-layer-1,transparent),var(--dsw-alias-bg-layer-1,transparent)),light-dark(#ffffff,#1b1d23);color:var(--dsw-alias-label-primary,inherit);border-left:1px solid var(--dsw-alias-border-l1,#ddd);box-shadow:-24px 0 60px -34px rgba(0,0,0,.45);animation:dshm-drawer-in .3s cubic-bezier(.22,1,.36,1) backwards}
    .dshm-drawer-head{display:flex;align-items:flex-start;gap:10px}
    .dshm-drawer-title{margin:4px 0 6px;font-size:17px;font-weight:650;line-height:1.3;overflow-wrap:anywhere}
    .dshm-drawer-meta{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
    .dshm-drawer-form{display:flex;flex-direction:column;gap:8px;margin-top:4px}
    /* 2026-11-16：纵向表单里的字段不再 flex-grow 拉伸——之前每个 field 被拉满剩余高度，抽屉下半全是空白 */
    .dshm-drawer-form .dshm-drawer-field{flex:0 0 auto}
    .dshm-drawer-form>.dshm-drawer-inline{flex:0 0 auto}
    .dshm-drawer-form>.dshm-drawer-note{flex:0 0 auto}
    /* 行内横排（说出口径/置信度/开关一行）保持横向伸展与窄列宽度 */
    .dshm-drawer-form .dshm-drawer-inline .dshm-drawer-field{flex:1 1 160px}
    .dshm-drawer-form .dshm-drawer-inline .dshm-drawer-field.is-narrow{flex:0 0 130px}
    .dshm-drawer-inline{display:flex;flex-wrap:wrap;gap:8px 14px;align-items:flex-end}
    .dshm-drawer-switch{display:inline-flex;align-items:center;gap:7px;font-size:12px;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8))}
    .dshm-drawer-copy{margin:4px 0;white-space:pre-wrap;line-height:1.7;font-size:13px}
    .dshm-drawer-note{margin-top:4px;font-size:11.5px;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8))}
    .dshm-drawer-actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:auto;padding-top:14px;border-top:1px solid var(--dsw-alias-border-l1,#ddd)}
    .dshm-drawer-field{display:flex;flex-direction:column;gap:5px;min-width:0;flex:1 1 160px}
    .dshm-drawer-field.is-narrow{flex:0 0 130px}
    .dshm-drawer-label{font-size:11.5px;font-weight:600;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8))}
    .dshm-drawer-field input,.dshm-drawer-field select{width:100%;box-sizing:border-box}
    @keyframes dshm-drawer-in{from{transform:translateX(28px);opacity:0}to{transform:none;opacity:1}}
    @keyframes dshm-drawer-out{from{transform:none;opacity:1}to{transform:translateX(28px);opacity:0}}
    @keyframes dshm-fade-out{from{opacity:1}to{opacity:0}}
    .dshm-root .dshm-brand-tile{background:transparent;box-shadow:none}
    .dshm-brand-tile img{display:block;object-fit:contain}
    .dshm-graph-tools{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:12px 0}
    .dshm-graph-tools input,.dshm-graph-tools select{min-width:0;max-width:100%;padding:7px;border:1px solid var(--dsw-alias-border-l2,#505158);border-radius:4px;background:var(--dsw-alias-bg-layer-1,#242529);color:inherit;font:inherit}
    .dshm-graph-tools input{flex:1 1 160px}
    .dshm-root select{height:32px;max-width:100%;padding:0 30px 0 10px!important;border:1px solid var(--dsw-alias-border-l1,#dfe1e6);border-radius:9px;background-color:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.08));color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:12.5px;line-height:1.2;text-overflow:ellipsis;cursor:pointer;appearance:none;-webkit-appearance:none;background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='10' height='6' viewBox='0 0 10 6'%3E%3Cpath d='M1 1l4 4 4-4' fill='none' stroke='%23808a99' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E")!important;background-repeat:no-repeat!important;background-position:right 9px center!important;background-size:10px 6px!important}
    .dshm-root select:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#2563eb);outline-offset:2px}
    .dshm-graph-list{display:grid;gap:8px;margin:12px 0}
    .dshm-graph-edge{display:flex;align-items:center;gap:8px;border-bottom:1px solid var(--dsw-alias-border-l1,#43444a);padding:10px 0;min-width:0}
    .dshm-graph-edge>div{flex:1;min-width:0;overflow-wrap:anywhere}
    .dshm-graph-edge small{display:block;opacity:.7;margin-top:5px}
    .dshm-graph-viewport{position:relative;min-width:0;border:1px solid var(--dsw-alias-border-l1,#43444a);border-radius:4px;overflow:hidden;background:var(--dsw-alias-bg-layer-1,#fff)}
    .dshm-graph-canvas{display:block;box-sizing:border-box;width:100%;height:480px;max-height:65vh;min-height:300px;touch-action:none;cursor:grab;outline-offset:-3px}
    .dshm-graph-toolbar{display:flex;align-items:center;gap:4px;min-height:40px;padding:4px 8px;border-bottom:1px solid var(--dsw-alias-border-l1,#43444a)}
    .dshm-graph-icon{display:inline-flex;align-items:center;justify-content:center;flex:none;width:30px;height:30px;padding:0;border:0;border-radius:4px;background:transparent;color:inherit;font:inherit;font-size:19px;cursor:pointer}
    .dshm-graph-icon:hover,.dshm-graph-icon[aria-expanded=true]{background:var(--dsw-alias-bg-layer-2,#eceef5)}
    .dshm-graph-scale{min-width:48px;text-align:center;font-size:11px;font-variant-numeric:tabular-nums;opacity:.65}
    .dshm-graph-toolbar>.dshm-graph-icon:last-child{margin-left:auto}
    .dshm-graph-options{display:flex;flex-wrap:wrap;align-items:center;gap:12px 20px;padding:12px;border-bottom:1px solid var(--dsw-alias-border-l1,#43444a);font-size:12px}
    .dshm-graph-options label{display:flex;align-items:center;gap:8px;min-width:0}
    .dshm-graph-options input[type=range]{width:110px;max-width:35vw;accent-color:var(--dsw-alias-brand-primary,#3b5bdb)}
    .dshm-graph-tooltip{position:absolute;z-index:2;max-width:min(260px,calc(100% - 12px));padding:7px 9px;border:1px solid var(--dsw-alias-border-l1,#ccc);border-radius:4px;background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;box-shadow:0 2px 8px #0002;font-size:12px;overflow-wrap:anywhere;pointer-events:none}
    .dshm-graph-error{position:absolute;inset:50% 10px auto;text-align:center}
    .dshm-graph-stage{display:grid;grid-template-columns:minmax(0,1.15fr) minmax(300px,.85fr);gap:16px;align-items:start;margin:12px 0}
    .dshm-graph-stage .dshm-graph-list{margin:0}
    .dshm-graph-node{max-width:100%;padding:3px 9px;border:1px solid var(--dsw-alias-border-l1,#ccc);border-radius:999px;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.08));color:inherit;font:inherit;font-size:12.5px;cursor:pointer;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;transition:border-color .18s ease,color .18s ease,background .18s ease}
    .dshm-graph-node:hover{border-color:var(--dsw-alias-brand-primary,#2563eb);color:var(--dsw-alias-brand-primary,#2563eb)}
    .dshm-graph-unlink{flex:none;min-width:24px;height:24px;padding:0 6px;border:0;border-radius:7px;background:none;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8));font:inherit;font-size:14px;line-height:1;cursor:pointer;transition:background .18s ease,color .18s ease}
    .dshm-graph-unlink:hover{background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#b43e45) 10%,transparent);color:var(--dsw-alias-state-error-primary,#b43e45)}
    .dshm-graph-unlink.is-armed{width:auto;padding:0 8px;font-size:11.5px;color:var(--dsw-alias-state-error-primary,#b43e45);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#b43e45) 12%,transparent)}
    @media (max-width:1100px){.dshm-graph-stage{grid-template-columns:minmax(0,1fr)}}
    .dshm-graph-missing{opacity:.5}
    /* Graph Studio 工作台：按 graph-studio/index.html 的界面逐块复刻，尺寸按 WebUI 收敛，
       颜色全部走 --dsw-alias-* token，自动跟随宿主明暗。画布本身仍由 graph-view.js 绘制。 */
    .dshm-gs{--gs-panel:var(--dsw-alias-bg-layer-1,#fff);--gs-panel-2:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.07));--gs-border:var(--dsw-alias-border-l1,rgba(127,127,127,.20));--gs-border-soft:var(--dsw-alias-border-l2,rgba(127,127,127,.10));--gs-text:var(--dsw-alias-label-primary,#1a1e2b);--gs-dim:var(--dsw-alias-label-secondary,rgba(127,127,127,.9));--gs-faint:var(--dsw-alias-label-secondary,rgba(127,127,127,.65));--gs-accent:var(--dsw-alias-brand-primary,#3b5bdb);--gs-on-accent:var(--dsw-alias-brand-text,#fff);--gs-accent-soft:color-mix(in srgb,var(--gs-accent) 12%,transparent);--gs-radius:12px;--gs-radius-sm:8px;--gs-shadow:0 12px 32px rgba(20,30,60,.16);--gs-shadow-sm:0 3px 12px rgba(20,30,60,.12);
      display:grid;grid-template-columns:46px minmax(0,1fr) 344px;grid-template-rows:auto minmax(0,1fr) 28px;
      height:clamp(520px,calc(100vh - 210px),860px);min-height:420px;position:relative;overflow:hidden;
      border:1px solid var(--gs-border);border-radius:var(--gs-radius);background:var(--dsw-alias-bg-base,transparent);
      color:var(--gs-text);font-size:12px;line-height:1.5}
    .dshm-gs *{box-sizing:border-box;min-width:0}
    .dshm-gs button,.dshm-gs input,.dshm-gs select{font:inherit;color:inherit}
    .dshm-gs button{cursor:pointer}
    .dshm-gs.is-collapsed{grid-template-columns:46px minmax(0,1fr) 0}
    .dshm-gs.is-collapsed .dshm-gs-inspector{display:none}
    .dshm-gs.is-manage{grid-template-columns:0 minmax(0,1fr) 0}
    .dshm-gs.is-manage .dshm-gs-rail,.dshm-gs.is-manage .dshm-gs-stage,.dshm-gs.is-manage .dshm-gs-inspector,.dshm-gs.is-manage .dshm-gs-popwrap,.dshm-gs.is-manage .dshm-gs-themechip,.dshm-gs.is-manage .dshm-gs-icon{display:none!important}
    .dshm-gs.is-manage .dshm-gs-manager{display:flex}
    .dshm-gs.is-review{grid-template-columns:0 minmax(0,1fr) 0}
    .dshm-gs.is-review .dshm-gs-rail,.dshm-gs.is-review .dshm-gs-stage,.dshm-gs.is-review .dshm-gs-inspector,.dshm-gs.is-review .dshm-gs-manager,.dshm-gs.is-review .dshm-gs-domain,.dshm-gs.is-review .dshm-gs-search,.dshm-gs.is-review .dshm-gs-popwrap,.dshm-gs.is-review .dshm-gs-icon{display:none!important}
    .dshm-gs-review-page{display:none;grid-column:2/-1;grid-row:2;min-height:0;min-width:0;background:var(--gs-panel);overflow:hidden}
    .dshm-gs.is-review .dshm-gs-review-page{display:flex}
    .dshm-gs-c-memory{background:#618fcd}.dshm-gs-c-must{background:#d97768}.dshm-gs-c-short{background:#8a93a6}
    .dshm-gs-c-entity{background:#36a582}.dshm-gs-c-provisional{background:#b9963f}.dshm-gs-c-global{background:#8b7bd8}.dshm-gs-c-missing{background:#92959c}
    /* topbar */
    .dshm-gs-topbar{grid-column:1/-1;grid-row:1;display:flex;flex-wrap:wrap;align-items:center;gap:9px;padding:8px 12px;min-height:50px;border-bottom:1px solid var(--gs-border);background:var(--gs-panel);z-index:20;min-width:0}
    .dshm-gs-brand{display:flex;align-items:center;gap:9px;flex-shrink:0}
    .dshm-gs-mark{width:28px;height:28px;border-radius:8px;display:grid;place-items:center;background:linear-gradient(140deg,var(--gs-accent),color-mix(in srgb,var(--gs-accent) 55%,#8b7bd8));color:var(--gs-on-accent);font-weight:750;font-size:14px;box-shadow:var(--gs-shadow-sm)}
    .dshm-gs-brand-txt strong{display:block;font-size:12.5px;font-weight:680;line-height:1.15;white-space:nowrap}
    .dshm-gs-brand-txt small{display:block;color:var(--gs-faint);font-size:9.5px;letter-spacing:.1em;text-transform:uppercase}
    .dshm-gs-divider{width:1px;height:20px;background:var(--gs-border);flex-shrink:0}
    .dshm-gs-seg{display:inline-flex;padding:2px;gap:2px;border:1px solid var(--gs-border);border-radius:999px;background:var(--gs-panel-2);flex-shrink:0}
    .dshm-gs-seg button{border:0;background:transparent;color:var(--gs-dim);font-size:11px;padding:3px 10px;border-radius:999px;white-space:nowrap;transition:.18s}
    .dshm-gs-seg button[aria-pressed=true]{background:var(--gs-accent);color:var(--gs-on-accent);font-weight:600}
    .dshm-gs-field{height:29px;padding:0 9px;border:1px solid var(--gs-border);background:var(--gs-panel-2);border-radius:var(--gs-radius-sm);outline:none;font-size:11.5px;max-width:100%}
    .dshm-gs-field:focus{border-color:var(--gs-accent);box-shadow:0 0 0 3px var(--gs-accent-soft)}
    .dshm-gs-domain{flex:0 1 160px;min-width:100px}
    .dshm-gs-domain .dshm-gs-field{width:100%}
    .dshm-gs-search{position:relative;flex:1 1 140px;max-width:220px;min-width:90px}
    /* standalone.css 会给外壳输入框统一 padding/height；工作台的紧凑控件必须用更高
       特异性拉回自己的尺寸，否则搜索图标会压住文字、顶栏控件高度也不齐。 */
    .dshm-gs-search .dshm-gs-field{width:100%;padding-left:28px!important}
    .dshm-gs-search-icon{position:absolute;left:9px;top:0;bottom:0;display:flex;align-items:center;font-size:14px;line-height:1;color:var(--gs-faint);pointer-events:none}
    html[data-standalone] .dshm-root .dshm-gs .dshm-gs-topbar input.dshm-gs-field,
    html[data-standalone] .dshm-root .dshm-gs .dshm-gs-topbar select.dshm-gs-field,
    html[data-standalone] .dshm-root .dshm-gs .dshm-gs-mgr-head select.dshm-gs-field{height:29px!important;padding:0 9px!important;border-radius:var(--gs-radius-sm)!important;font-size:11.5px!important;background:var(--gs-panel-2)!important;border-color:var(--gs-border)!important}
    html[data-standalone] .dshm-root .dshm-gs .dshm-gs-search input.dshm-gs-field{padding:0 9px 0 28px!important}
    html[data-standalone] .dshm-root .dshm-gs .dshm-gs-forcepop input[type=range]{height:auto!important;padding:0!important;border:0!important;background:transparent!important}
    .dshm-gs-spacer{flex:1 1 auto}
    .dshm-gs-btn{height:29px;padding:0 11px;border:1px solid var(--gs-border);border-radius:var(--gs-radius-sm);background:var(--gs-panel-2);font-size:11.5px;white-space:nowrap;display:inline-flex;align-items:center;gap:6px;transition:.18s}
    .dshm-gs-btn:hover{border-color:var(--gs-accent);color:var(--gs-accent)}
    .dshm-gs-btn.primary{background:var(--gs-accent);border-color:transparent;color:var(--gs-on-accent);font-weight:600}
    .dshm-gs-btn.icon{width:29px;padding:0;justify-content:center;font-size:14px}
    .dshm-gs-btn:disabled{opacity:.45;cursor:not-allowed}
    .dshm-gs-count{font-size:10px;color:var(--gs-dim);font-variant-numeric:tabular-nums}
    .dshm-gs-popwrap,.dshm-gs-legendwrap{position:relative;flex-shrink:0}
    .dshm-gs-pop,.dshm-gs-legendpop{position:absolute;top:38px;right:0;width:230px;padding:11px;border:1px solid var(--gs-border);border-radius:var(--gs-radius);background:var(--gs-panel);box-shadow:var(--gs-shadow);z-index:60}
    .dshm-gs-pop{left:0;right:auto;width:min(230px,calc(100vw - 24px));max-height:calc(100vh - 24px);overflow:auto}
    .dshm-gs-pop.is-right{left:auto;right:0}
    .dshm-gs-pop h4,.dshm-gs-legendpop h4{margin:0 0 8px;font-size:10.5px;letter-spacing:.07em;text-transform:uppercase;color:var(--gs-faint);font-weight:650}
    .dshm-gs-pop label{display:flex;align-items:center;gap:8px;padding:4px 2px;font-size:11.5px;color:var(--gs-dim);cursor:pointer}
    .dshm-gs-pop input{accent-color:var(--gs-accent)}
    .dshm-gs-themechip{display:inline-flex;align-items:center;gap:6px;height:27px;padding:0 10px;border:1px solid var(--gs-border);border-radius:999px;background:var(--gs-panel-2);font-size:11px;color:var(--gs-dim);white-space:nowrap}
    .dshm-gs-dot{width:8px;height:8px;border-radius:50%;background:var(--gs-accent)}
    /* rail */
    .dshm-gs-rail{grid-column:1;grid-row:2;display:flex;flex-direction:column;align-items:center;gap:6px;padding:10px 0;border-right:1px solid var(--gs-border);background:var(--gs-panel-2);z-index:10}
    .dshm-gs-rail button{width:30px;height:30px;border:1px solid transparent;border-radius:var(--gs-radius-sm);background:transparent;color:var(--gs-dim);display:grid;place-items:center;font-size:14px;transition:.18s}
    .dshm-gs-rail button:hover{background:var(--gs-accent-soft);color:var(--gs-accent);border-color:var(--gs-border)}
    .dshm-gs-rail button[aria-pressed=true]{background:var(--gs-accent-soft);color:var(--gs-accent);border-color:var(--gs-accent)}
    .dshm-gs-rail-sep{width:20px;height:1px;background:var(--gs-border);margin:2px 0}
    .dshm-gs-rail-grow{flex:1}
    /* stage */
    .dshm-gs-stage{grid-column:2;grid-row:2;position:relative;min-width:0;min-height:0;overflow:hidden;background:var(--gs-panel)}
    .dshm-gs-stage .dshm-graph-viewport{position:absolute;inset:0;border:0;border-radius:0;background:transparent}
    .dshm-gs-stage .dshm-graph-canvas{width:100%;height:100%;max-height:none;min-height:0}
    .dshm-gs-canvas-tools{position:absolute;left:12px;bottom:12px;display:flex;align-items:flex-end;gap:8px;z-index:8}
    .dshm-gs-zoombar{display:flex;align-items:center;gap:2px;padding:3px;border:1px solid var(--gs-border);background:var(--gs-panel);border-radius:10px;box-shadow:var(--gs-shadow-sm);opacity:.72}
    .dshm-gs-canvas-tools:hover .dshm-gs-zoombar,.dshm-gs-zoombar:focus-within{opacity:1}
    .dshm-gs-zoombar button{width:24px;height:24px;border:0;background:transparent;color:var(--gs-dim);border-radius:7px;font-size:13px;display:grid;place-items:center}
    .dshm-gs-zoombar button:hover{background:var(--gs-accent-soft);color:var(--gs-accent)}
    .dshm-gs-zoomval{min-width:40px;text-align:center;font-size:10.5px;color:var(--gs-dim);font-variant-numeric:tabular-nums}
    .dshm-gs-legendbtn{border:1px solid var(--gs-border);background:var(--gs-panel);color:var(--gs-dim);font-size:11px;padding:5px 9px;border-radius:9px;box-shadow:var(--gs-shadow-sm);opacity:.72}
    .dshm-gs-legendbtn:hover,.dshm-gs-canvas-tools:hover .dshm-gs-legendbtn{opacity:1;color:var(--gs-accent)}
    .dshm-gs-legendpop{bottom:calc(100% + 8px);left:0;top:auto;right:auto;width:210px;padding:10px 12px}
    .dshm-gs-legend-row{display:flex;align-items:center;gap:8px;font-size:11px;color:var(--gs-dim);padding:2px 0}
    .dshm-gs-swatch{width:9px;height:9px;border-radius:50%;flex-shrink:0;display:inline-block}
    .dshm-gs-line{width:16px;height:0;border-top:2px solid var(--gs-accent);flex-shrink:0}
    .dshm-gs-line.dashed{border-top-style:dashed;border-color:var(--gs-faint)}
    .dshm-gs-minimap{position:absolute;right:12px;bottom:12px;padding:7px;border:1px solid var(--gs-border);background:var(--gs-panel);border-radius:var(--gs-radius);box-shadow:var(--gs-shadow-sm);z-index:6}
    .dshm-gs-minimap h4{margin:0 0 5px;font-size:9.5px;letter-spacing:.08em;text-transform:uppercase;color:var(--gs-faint)}
    .dshm-gs-minimap canvas{display:block;width:158px;height:104px;border-radius:6px}
    .dshm-gs-rail-slot{position:relative;display:flex;flex:none}
    .dshm-gs-forcepop{position:absolute;left:calc(100% + 8px);top:-6px;width:226px;padding:11px;border:1px solid var(--gs-border);border-radius:var(--gs-radius);background:var(--gs-panel);box-shadow:var(--gs-shadow);z-index:40}
    .dshm-gs-forcepop h4{margin:0 0 6px;font-size:11px;font-weight:650}
    .dshm-gs-forcepop label{display:grid;grid-template-columns:56px 1fr 36px;align-items:center;gap:7px;padding:5px 0;font-size:11px;color:var(--gs-dim)}
    .dshm-gs-forcepop input[type=range]{width:100%;accent-color:var(--gs-accent);margin:0}
    .dshm-gs-forcepop output{font-size:10px;text-align:right;color:var(--gs-dim);font-variant-numeric:tabular-nums}
    .dshm-gs-forcepop-toggles{display:flex;flex-wrap:wrap;gap:6px 14px;margin-top:6px;padding-top:8px;border-top:1px solid var(--gs-border-soft)}
    .dshm-gs-mini{height:26px;padding:0 10px;font-size:11.5px;border-radius:7px;border:1px solid var(--gs-border);background:var(--gs-panel);white-space:nowrap;margin-top:8px}
    .dshm-gs-mini:hover{border-color:var(--gs-accent);color:var(--gs-accent)}
    .dshm-gs-forcepop .dshm-gs-mini{margin-top:9px}
    .dshm-gs-toast{position:absolute;left:50%;bottom:22px;transform:translate(-50%,10px);z-index:40;padding:8px 14px;border-radius:999px;background:var(--gs-text);color:var(--gs-panel);font-size:11.5px;box-shadow:var(--gs-shadow);opacity:0;transition:.25s;pointer-events:none;max-width:80%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .dshm-gs-toast.show{opacity:1;transform:translate(-50%,0)}
    .dshm-gs-empty{position:absolute;inset:0;display:grid;place-items:center;color:var(--gs-dim);font-size:12px;pointer-events:none}
    /* inspector */
    .dshm-gs-inspector{grid-column:3;grid-row:2;display:flex;flex-direction:column;min-height:0;border-left:1px solid var(--gs-border);background:var(--gs-panel);z-index:10}
    .dshm-gs-ins-head{flex-shrink:0;padding:12px 14px 9px;border-bottom:1px solid var(--gs-border-soft)}
    .dshm-gs-ins-title{display:flex;align-items:center;justify-content:space-between;gap:8px}
    .dshm-gs-ins-title h2{margin:0;font-size:12.5px;font-weight:680}
    .dshm-gs-ins-head p{margin:3px 0 0;font-size:10.5px;color:var(--gs-dim)}
    .dshm-gs-ins-body{flex:1;min-height:0;overflow-y:auto;padding:12px 14px 20px;display:flex;flex-direction:column;gap:12px}
    .dshm-gs-actions{min-width:0;font-size:11.5px;line-height:1.55}
    .dshm-gs-actions>summary{font-size:12px;font-weight:650;color:var(--gs-text)}
    .dshm-gs-actions p{overflow-wrap:anywhere;margin:7px 0;color:var(--gs-dim)}
    .dshm-gs-action-fields{display:grid;gap:7px;margin:9px 0}
    .dshm-gs-action-fields label{display:grid;gap:3px;min-width:0;color:var(--gs-dim)}
    .dshm-gs-action-fields .dshm-gs-field{width:100%;min-width:0;box-sizing:border-box}
    .dshm-gs-action-fields textarea{min-height:65px;padding:7px;resize:vertical;font:inherit}
    .dshm-gs-action-row{display:flex;gap:7px;align-items:center;flex-wrap:wrap;margin:7px 0}
    .dshm-gs-action-row>span:first-child{flex:1 1 150px;min-width:0;overflow-wrap:anywhere}
    .dshm-gs-merge-pair>span:first-child{flex-basis:100%}
    .dshm-gs-action-result{color:var(--gs-accent);overflow-wrap:anywhere}
    .dshm-gs-actions{flex-shrink:0}
    .dshm-gs-actions>details>summary{cursor:pointer;font-weight:600;overflow-wrap:anywhere}
    .dshm-gs-actions h3{margin:0;font-size:12.5px}
    .dshm-gs-sec{border:1px solid var(--gs-border-soft);border-radius:var(--gs-radius);padding:11px;background:var(--gs-panel-2)}
    .dshm-gs-sec-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:9px}
    .dshm-gs-sec-head h3{margin:0;font-size:10.5px;letter-spacing:.06em;text-transform:uppercase;color:var(--gs-faint);font-weight:680}
    .dshm-gs-hero{display:flex;gap:10px;align-items:flex-start}
    .dshm-gs-glyph{width:34px;height:34px;border-radius:10px;display:grid;place-items:center;color:#fff;font-size:15px;flex-shrink:0;font-weight:700}
    .dshm-gs-hero-t h3{margin:1px 0 5px;font-size:13px;font-weight:670;line-height:1.35;overflow-wrap:anywhere}
    .dshm-gs-tags{display:flex;flex-wrap:wrap;gap:5px}
    .dshm-gs-tag{display:inline-flex;align-items:center;font-size:10px;padding:2px 8px;border-radius:999px;background:var(--gs-accent-soft);color:var(--gs-accent);white-space:nowrap;font-weight:600}
    .dshm-gs-tag.neutral{background:var(--gs-panel);border:1px solid var(--gs-border);color:var(--gs-dim);font-weight:500}
    .dshm-gs-tag.auto{background:var(--gs-accent-soft);color:var(--gs-accent)}
    .dshm-gs-tag.manual{background:transparent;border:1px dashed var(--gs-border);color:var(--gs-dim)}
    .dshm-gs-tag.warn{background:color-mix(in srgb,#b9963f 16%,transparent);color:#b9963f}
    .dshm-gs-kv{display:grid;grid-template-columns:auto 1fr;gap:5px 12px;margin:11px 0 0;font-size:11px}
    .dshm-gs-kv dt{color:var(--gs-dim)}
    .dshm-gs-kv dd{margin:0;text-align:right;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
    .dshm-gs-edge-list{display:flex;flex-direction:column;gap:7px}
    .dshm-gs-edge{border:1px solid var(--gs-border-soft);border-radius:var(--gs-radius-sm);padding:8px 9px;background:var(--gs-panel);cursor:pointer;transition:.18s}
    .dshm-gs-edge:hover{border-color:var(--gs-accent);transform:translateY(-1px)}
    .dshm-gs-edge-top{display:flex;align-items:center;justify-content:space-between;gap:6px}
    .dshm-gs-edge-arrow{font-size:11.5px;font-weight:600;overflow-wrap:anywhere;line-height:1.45}
    .dshm-gs-conf{font-size:10px;color:var(--gs-dim);font-variant-numeric:tabular-nums}
    .dshm-gs-why{margin:5px 0 0;font-size:10.5px;color:var(--gs-dim);line-height:1.5}
    .dshm-gs-meta{display:flex;flex-wrap:wrap;gap:5px;margin-top:7px;align-items:center}
    .dshm-gs-stats{display:grid;grid-template-columns:repeat(2,1fr);gap:8px}
    .dshm-gs-stat{border:1px solid var(--gs-border-soft);border-radius:var(--gs-radius-sm);padding:9px 10px;background:var(--gs-panel)}
    .dshm-gs-stat b{display:block;font-size:17px;font-weight:680;line-height:1.2;font-variant-numeric:tabular-nums}
    .dshm-gs-stat span{font-size:10.5px;color:var(--gs-dim)}
    .dshm-gs-hintbox{font-size:11px;color:var(--gs-dim);line-height:1.65;padding:10px;border:1px dashed var(--gs-border);border-radius:var(--gs-radius-sm);background:var(--gs-panel-2)}
    .dshm-gs-fold>summary{cursor:pointer;font-size:11px;color:var(--gs-dim);list-style:none}
    .dshm-gs-fold>summary::-webkit-details-marker{display:none}
    .dshm-gs-fold>summary::before{content:'▸';font-size:10px;margin-right:6px}
    .dshm-gs-fold[open]>summary::before{content:'▾'}
    /* manager */
    .dshm-gs-manager{grid-column:2/-1;grid-row:2;display:none;flex-direction:column;min-width:0;min-height:0;background:var(--gs-panel);z-index:12}
    .dshm-gs-mgr-head{flex-shrink:0;display:flex;align-items:center;gap:8px;padding:9px 12px;border-bottom:1px solid var(--gs-border);background:var(--gs-panel-2);flex-wrap:wrap}
    .dshm-gs-mgr-head>.dshm-gs-field{max-width:100%;min-width:0}
    .dshm-gs-mgr-head>label{flex-shrink:0}
    .dshm-gs-mgr-sort{display:inline-flex;align-items:center;gap:5px;color:var(--gs-faint);font-size:11px;flex-shrink:0}
    .dshm-gs-mgr-sort .dshm-gs-field{max-width:100%;min-width:0}
    .dshm-gs-mgr-focus{padding:8px 12px;overflow-wrap:anywhere;color:var(--gs-dim);font-size:11px;line-height:1.5}
    .dshm-gs-mgr-add{display:grid;grid-template-columns:170px auto minmax(220px,1fr) 150px max-content;gap:8px;padding:10px 12px;border-bottom:1px solid var(--gs-border);background:var(--gs-panel-2);align-items:center}
    .dshm-gs-mgr-add .dshm-gs-field,.dshm-gs-mgr-add .dshm-gs-btn{height:32px;min-width:0}
    .dshm-gs-mgr-add .dshm-gs-seg{height:32px;align-items:center}
    .dshm-gs-mgr-add .dshm-gs-seg button{height:26px}
    .dshm-gs-mgr-add textarea.dshm-gs-field{grid-column:3 / 5;height:66px;padding:7px 9px;line-height:1.45;font-family:inherit;resize:vertical}
    .dshm-gs-add-actions{display:flex;gap:8px;align-items:center;justify-content:flex-end}
    .dshm-gs-mgr-add .dshm-gs-seg button:disabled{opacity:1;cursor:default}
    .dshm-gs-mgr-add .dshm-gs-field:disabled{opacity:.75;cursor:default}
    .dshm-gs-btn:disabled{opacity:.5;cursor:not-allowed}
    .dshm-gs-btn.is-danger{color:var(--dsw-alias-state-error-primary,#c0392b);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#c0392b) 55%,transparent)}
    .dshm-gs-mgr-scroll{flex:1;min-height:0;overflow:auto}
    .dshm-gs-mgr-thead,.dshm-gs-mgr-row{display:grid;grid-template-columns:26px 92px minmax(140px,1fr) 88px 88px 92px 58px 70px 156px;align-items:center;gap:8px;padding:0 14px;min-width:900px}
    .dshm-gs-mgr-ops{display:flex;gap:4px;flex-wrap:nowrap}
    .dshm-gs-mgr-thead{position:sticky;top:0;z-index:2;height:36px;background:var(--gs-panel-2);border-bottom:1px solid var(--gs-border);font-size:11px;letter-spacing:.05em;text-transform:uppercase;color:var(--gs-faint);font-weight:650}
    /* 表头必须与数据行同一种列内对齐，否则看起来整列错位 */
    .dshm-gs-mgr-thead>span{text-align:left}
    .dshm-gs-mgr-thead>span.num{text-align:right}
    .dshm-gs-mgr-row>span{text-align:left}
    .dshm-gs-mgr-row{height:42px;border-bottom:1px solid var(--gs-border-soft);font-size:12.5px;cursor:pointer}
    .dshm-gs-mgr-row:hover{background:var(--gs-accent-soft)}
    .dshm-gs-mgr-row.sel{background:var(--gs-accent-soft);box-shadow:inset 2px 0 0 var(--gs-accent)}
    .dshm-gs-mgr-id{font-family:ui-monospace,monospace;font-size:11px;color:var(--gs-dim);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .dshm-gs-mgr-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .dshm-gs-mgr-library{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;color:var(--dsw-alias-label-secondary,#777);margin-top:3px}
    .dshm-gs-mgr-row .num{text-align:right;font-variant-numeric:tabular-nums;color:var(--gs-dim)}
    .dshm-gs-mgr-row .dshm-gs-mini{margin:0}
    .dshm-gs-mgr-empty{padding:28px 16px;text-align:center;color:var(--gs-dim)}
    .dshm-gs-mgr-foot{flex-shrink:0;display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:8px 12px;border-top:1px solid var(--gs-border);background:var(--gs-panel-2);font-size:11px;color:var(--gs-dim)}
    .dshm-gs-mgr-foot>span:first-child{max-width:100%;overflow-wrap:anywhere}
    .dshm-gs-mgr-foot>button{flex-shrink:0}
    @media (max-width:620px){
      .dshm-gs-mgr-add{grid-template-columns:minmax(0,1fr) minmax(0,1fr)}
      .dshm-gs-mgr-add textarea.dshm-gs-field{grid-column:1/-1}
      .dshm-gs-mgr-head>.dshm-gs-count{flex:1 0 100%;line-height:1.5}
    }
    /* status */
    .dshm-gs-status{grid-column:1/-1;grid-row:3;display:flex;align-items:center;gap:12px;padding:0 12px;border-top:1px solid var(--gs-border);background:var(--gs-panel);font-size:10px;color:var(--gs-dim);font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden}
    .dshm-gs-status b{color:var(--gs-text);font-weight:650}
    .dshm-gs-status-sep{width:1px;height:11px;background:var(--gs-border)}
    .dshm-gs-status-right{margin-left:auto;overflow:hidden;text-overflow:ellipsis}
    .dshm-gs-live{display:inline-flex;align-items:center;gap:5px}
    .dshm-gs-live i{width:6px;height:6px;border-radius:50%;background:#36a582;box-shadow:0 0 0 3px color-mix(in srgb,#36a582 20%,transparent)}
    @media (max-width:1100px){
      .dshm-gs{grid-template-columns:46px minmax(0,1fr) 0}
      .dshm-gs-inspector{position:absolute;grid-column:2;grid-row:2;top:0;right:0;bottom:0;width:340px;max-width:100%;box-shadow:var(--gs-shadow);z-index:25}
      .dshm-gs.is-collapsed .dshm-gs-inspector{display:none}
      .dshm-gs-search{max-width:160px}
      .dshm-gs-brand-txt small,.dshm-gs-themechip{display:none}
    }
    @media (max-width:760px){
      .dshm-gs,.dshm-gs.is-collapsed,.dshm-gs.is-manage{grid-template-columns:minmax(0,1fr);grid-template-rows:auto 38px minmax(0,1fr) 28px}
      .dshm-gs-topbar{grid-column:1;grid-row:1;flex-wrap:wrap;align-content:center;gap:6px}
      .dshm-gs-domain{order:20;flex:1 0 100%;min-width:0}
      .dshm-gs-rail{grid-column:1;grid-row:2;flex-direction:row;justify-content:flex-start;padding:4px 8px;gap:4px;overflow-x:auto;border-right:0;border-bottom:1px solid var(--gs-border)}
      .dshm-gs-rail-sep{width:1px;height:20px;margin:0 2px}
      .dshm-gs-rail-grow{display:none}
      .dshm-gs-stage,.dshm-gs-manager{grid-column:1;grid-row:3}
      .dshm-gs-status{grid-column:1;grid-row:4}
      .dshm-gs-inspector{grid-column:1;grid-row:3;top:0;width:min(300px,92vw)}
      .dshm-gs-status{overflow-x:auto;white-space:nowrap;gap:10px}
      .dshm-gs-status>span,.dshm-gs-status>button{flex-shrink:0}
      .dshm-gs-status-right{display:none}
      .dshm-gs-search{order:21;flex:1 0 100%;min-width:0;max-width:none}
      .dshm-gs-divider,.dshm-gs-popwrap{display:none}
      .dshm-gs-mgr-thead,.dshm-gs-mgr-row{grid-template-columns:20px 58px minmax(90px,1fr) 70px 64px 130px;min-width:500px}
      .dshm-gs-mgr-thead span:nth-child(6),.dshm-gs-mgr-row>span:nth-child(6),.dshm-gs-mgr-thead span:nth-child(7),.dshm-gs-mgr-row>span:nth-child(7),.dshm-gs-mgr-thead span:nth-child(8),.dshm-gs-mgr-row>span:nth-child(8){display:none}
    }
    /* 管理视图的可调「连接分支」侧栏 */
    .dshm-gs-mgr-body{flex:1;min-height:0;display:flex;position:relative}
    .dshm-gs-mgr-body .dshm-gs-mgr-scroll{flex:1;min-width:0}
    .dshm-gs-br-resizer{width:5px;flex:0 0 5px;cursor:col-resize;background:var(--gs-border);border:0;padding:0}
    .dshm-gs-br-resizer:hover{background:var(--gs-accent)}
    .dshm-gs-branch{width:var(--gs-br-w,360px);flex:0 0 var(--gs-br-w,360px);background:var(--gs-panel);overflow:hidden;display:flex;flex-direction:column;border-left:1px solid var(--gs-border)}
    .dshm-gs-br-head{flex-shrink:0;padding:11px 13px 9px;border-bottom:1px solid var(--gs-border-soft)}
    .dshm-gs-br-head h3{margin:0 0 2px;font-size:12px;font-weight:680}
    .dshm-gs-br-head p{margin:0;font-size:10.5px;color:var(--gs-faint);line-height:1.5}
    .dshm-gs-br-body{flex:1;min-height:0;overflow-y:auto}
    .dshm-gs-br-hero{display:flex;gap:9px;align-items:flex-start;padding:11px 13px;border-bottom:1px solid var(--gs-border-soft)}
    .dshm-gs-br-hero .dshm-gs-glyph{width:28px;height:28px;font-size:13px;flex-shrink:0}
    .dshm-gs-br-hero .dshm-gs-hero-t{min-width:0;flex:1}
    .dshm-gs-br-hero .dshm-gs-hero-t b{display:block;font-size:12px;line-height:1.4;overflow-wrap:anywhere}
    .dshm-gs-br-hero .dshm-gs-hero-t span{display:block;margin-top:3px;font-size:10px;color:var(--gs-dim)}
    .dshm-gs-br-sec{padding:9px 13px}
    .dshm-gs-br-sec h4{margin:0 0 7px;font-size:10px;letter-spacing:.06em;text-transform:uppercase;color:var(--gs-faint)}
    .dshm-gs-br-item{display:flex;align-items:flex-start;gap:8px;padding:6px 0;border-bottom:1px solid var(--gs-border-soft)}
    .dshm-gs-br-dot{width:8px;height:8px;border-radius:50%;flex-shrink:0;margin-top:4px}
    .dshm-gs-br-col{min-width:0;flex:1}
    .dshm-gs-br-nm{font-size:11.5px;line-height:1.45;overflow-wrap:anywhere;cursor:pointer}
    .dshm-gs-br-nm:hover{color:var(--gs-accent);text-decoration:underline}
    .dshm-gs-br-meta{font-size:10px;color:var(--gs-faint);line-height:1.45;overflow-wrap:anywhere}
    .dshm-gs-br-item .dshm-gs-mini{flex-shrink:0;margin-top:0}
    .dshm-gs-br-empty{padding:26px 16px;text-align:center;color:var(--gs-dim);font-size:11.5px}
    .dshm-gs-review-tabs{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0;margin:14px 0;border-top:1px solid var(--gs-border);border-bottom:1px solid var(--gs-border)}
    .dshm-gs-review-tabs button{display:flex;justify-content:space-between;align-items:center;gap:5px;min-height:38px;padding:8px;border:0;border-bottom:2px solid transparent;background:none;text-align:left;line-height:1.4;color:var(--gs-dim)}
    .dshm-gs-review-tabs button[aria-selected=true]{color:var(--gs-accent);border-bottom-color:var(--gs-accent);background:var(--gs-accent-soft)}
    .dshm-gs-review-tabs button span{font-variant-numeric:tabular-nums;font-size:11px}
    .dshm-gs-actions.is-workspace{font-size:12px;letter-spacing:0}
    .dshm-gs-actions.is-workspace h3{font-size:14px;margin-bottom:10px}
    .dshm-gs-actions.is-workspace>details{border-top:1px solid var(--gs-border-soft);padding-top:10px;margin-top:12px}
    .dshm-gs-actions.is-workspace .dshm-gs-action-row{padding:10px 0;margin:0;border-bottom:1px solid var(--gs-border-soft);gap:7px}
    .dshm-gs-actions.is-workspace .dshm-gs-action-row>span:first-child{flex-basis:calc(100% - 80px);font-weight:600}
    .dshm-gs-actions.is-workspace .dshm-gs-action-row>small{flex-basis:100%;color:var(--gs-dim)}
    .dshm-gs-actions.is-workspace .dshm-gs-action-row>.dshm-btn{min-height:30px;font-size:11px}
    .dshm-gs-review-evidence{flex:1 0 100%;min-width:0;padding:0;border:1px solid var(--gs-border);border-radius:6px;background:var(--gs-panel);overflow:hidden;overflow-wrap:anywhere}
    .dshm-review-evidence-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:10px 12px;border-bottom:1px solid var(--gs-border-soft);background:var(--gs-panel-2)}
    .dshm-review-evidence-head h4{margin:0;font-size:12px}
    .dshm-review-evidence-items{max-height:360px;overflow:auto;padding:0 12px;overscroll-behavior:contain}
    .dshm-review-evidence-items p{white-space:pre-wrap;line-height:1.65}
    .dshm-gs-review-evidence>.dshm-gs-action-row{display:flex;flex-wrap:wrap;padding:10px 12px!important;border-top:1px solid var(--gs-border-soft)!important}
    .dshm-review-detail-actions{position:sticky;bottom:-18px;display:flex;flex-wrap:wrap;gap:8px;margin:14px -18px -18px;padding:12px 18px;border-top:1px solid var(--gs-border);background:var(--gs-panel)}
    .dshm-review-detail .dshm-gs-action-fields{gap:10px}
    .dshm-review-list{overflow-anchor:none}
    .dshm-review-more{display:flex;justify-content:center;min-height:42px;padding:6px}
    .dshm-entity-review-status{display:flex;align-items:center;gap:12px;min-height:30px;line-height:20px;font-size:12px;color:var(--dsw-alias-label-secondary,#6b7280)}
    .dshm-entity-review-content{min-height:68px}
    .dshm-gs-review-evidence article{padding:7px 0;border-bottom:1px solid var(--gs-border-soft)}
    .dshm-gs-review-evidence article strong{display:block;font-size:12px;line-height:1.5}
    .dshm-gs-review-evidence article small{color:var(--gs-dim)}
    .dshm-gs-review-evidence .dshm-gs-action-row{border:0}
    .dshm-gs-actions.is-workspace .dshm-gs-sec{padding:8px 0;border:0;border-bottom:1px solid var(--gs-border);border-radius:0;background:none}
    .dshm-gs-review-evidence>summary{cursor:pointer;font-weight:600}
    .dshm-review-workspace{display:flex;flex-direction:column;flex:1;min-height:0;min-width:0;overflow:hidden}
    .dshm-review-head{display:flex;align-items:center;flex-wrap:wrap;gap:12px;padding:14px 18px;border-bottom:1px solid var(--gs-border);flex-shrink:0}
    .dshm-review-head h2{margin:0;font-size:16px;font-weight:650}
    .dshm-review-head>.dshm-gs-action-fields{display:flex;align-items:center;gap:8px;margin:0}
    .dshm-review-head>.dshm-gs-action-fields{white-space:nowrap;flex-shrink:0}
    .dshm-review-head>.dshm-gs-action-fields select{max-width:260px}
    .dshm-review-head>input{flex:1;min-width:160px;max-width:340px}
    .dshm-review-workspace>.dshm-gs-review-tabs{display:flex;flex-wrap:wrap;gap:16px;margin:0;padding:0 18px;border-top:0;flex-shrink:0}
    .dshm-review-workspace>.dshm-gs-review-tabs button{min-height:44px;gap:12px;padding:10px 4px}
    .dshm-review-batch{display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-height:55px;padding:10px 18px;background:var(--gs-panel-2);border-bottom:1px solid var(--gs-border);flex-shrink:0}
    .dshm-review-batch label{display:flex;align-items:center;gap:6px;margin-right:6px}
    .dshm-review-batch select{max-width:190px}
    .dshm-review-batch select[aria-label]{min-width:90px}
    .dshm-gs.is-review .dshm-gs-topbar>.is-graph-control{display:none}
    .dshm-gs.is-manage .dshm-gs-topbar>.is-graph-control,.dshm-gs.is-manage .dshm-gs-topbar>.dshm-gs-popwrap{display:none}
    .dshm-review-notice{white-space:pre-wrap;padding:8px 18px;max-height:100px;overflow:auto;border-bottom:1px solid var(--gs-border)}
    .dshm-review-body{display:grid;grid-template-columns:minmax(0,1fr) minmax(280px,36%);flex:1;min-height:0;overflow:hidden}
    .dshm-review-list{min-width:0;overflow:auto}
    .dshm-review-table-head,.dshm-review-row{display:grid;grid-template-columns:28px minmax(170px,1fr) 80px 120px;gap:12px;align-items:center;padding:10px 18px;min-width:460px;border-bottom:1px solid var(--gs-border-soft)}
    .dshm-review-table-head{position:sticky;top:0;z-index:2;background:var(--gs-panel);color:var(--gs-dim);font-size:11px}
    .dshm-review-row{min-height:52px}
    .dshm-review-row:hover,.dshm-review-row.is-selected{background:var(--gs-accent-soft)}
    .dshm-review-row>span{font-size:11px;color:var(--gs-dim);overflow-wrap:anywhere}
    .dshm-review-name{border:0;padding:0;background:none;text-align:left;font-weight:600;line-height:1.5;overflow-wrap:anywhere}
    .dshm-review-detail{min-width:0;overflow:auto;padding:18px;border-left:1px solid var(--gs-border);background:var(--gs-panel)}
    .dshm-review-detail h3{font-size:15px;line-height:1.5;overflow-wrap:anywhere}
    .dshm-review-detail>.dshm-btn{margin:8px 6px 8px 0}
    .dshm-review-detail .dshm-gs-review-evidence{margin:10px 0}
    .dshm-review-foot{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;padding:10px 18px;border-top:1px solid var(--gs-border);color:var(--gs-dim);font-size:11px;flex-shrink:0}
    .dshm-review-empty{padding:28px 18px;color:var(--gs-dim)}
    @media (max-width:760px){.dshm-gs.is-review{grid-template-columns:minmax(0,1fr);grid-template-rows:auto minmax(0,1fr) 28px}.dshm-gs.is-review .dshm-gs-review-page{grid-column:1;grid-row:2}.dshm-gs.is-review .dshm-gs-status{grid-row:3}.dshm-review-head{padding:12px;gap:8px}.dshm-review-head>.dshm-gs-action-fields{flex-basis:100%}.dshm-review-head>.dshm-gs-action-fields select{max-width:100%}.dshm-review-body{grid-template-columns:minmax(0,1fr);overflow:auto}.dshm-review-detail{border-left:0;border-top:1px solid var(--gs-border);overflow:visible}.dshm-review-list{max-height:40vh;min-height:100px}.dshm-review-batch{padding:8px 12px}.dshm-review-workspace>.dshm-gs-review-tabs{gap:6px;padding:0 10px}.dshm-review-workspace>.dshm-gs-review-tabs button{gap:6px;font-size:11px}}
    @media (max-width:760px){.dshm-gs-branch,.dshm-gs-br-resizer{display:none}}
    /* 关系图谱是沉浸式页面：解除 980px/1180px 宽度锁，可一键收起 WebUI 左导航腾满宽度 */
    .dshm-root.is-graph-wide{padding:0}
    .dshm-root.is-graph-wide .dshm-head{display:none}
    .dshm-root.is-graph-wide .dshm-page{gap:0;min-height:0}
    .dshm-root.is-graph-wide .dshm-gs{border:1px solid var(--gs-border);border-radius:var(--gs-radius);height:calc(100dvh - 96px);min-height:560px;box-shadow:var(--gs-shadow-sm)}
    /* 贴在左导航右边缘的收起小块；收起后导航缩成 20px 窄条，把手本身始终可见 */
    .dshm-root.is-graph-wide .dshm-nav-handle{position:absolute;right:0;top:50%;transform:translateY(-50%);width:20px;height:56px;display:grid;place-items:center;border:1px solid var(--gs-border);border-right:0;border-radius:8px 0 0 8px;background:var(--gs-panel);color:var(--gs-dim);font-size:15px;z-index:30;box-shadow:var(--gs-shadow-sm)}
    .dshm-root.is-graph-wide .dshm-nav-handle:hover{color:var(--gs-accent);border-color:var(--gs-accent)}
    /* 收起/展开要有过渡；窄条状态下隐藏外壳的“记忆工作室”竖排小字 */
    .dshm-root.is-graph-wide .dshm-nav{transition:width .22s ease,min-width .22s ease,padding .22s ease}
    .dshm-root.is-graph-wide .dshm-shell{transition:grid-template-columns .22s ease}
    html[data-standalone] .stage{transition:padding-left .22s ease,padding-right .22s ease}
    /* 关系图谱独占一屏：内容区只留 8px 呼吸，隐藏外壳 footer，工作台整体上移并加高 */
    html[data-standalone]:has(.dshm-root.is-graph-wide) .stage{padding-top:8px;padding-bottom:8px}
    html[data-standalone]:has(.dshm-root.is-graph-wide) .foot{display:none}
    .dshm-root.is-graph-navless .dshm-nav::before{display:none}
    /* 宿主内嵌：左导航是 grid 的一列，收起后只剩窄条 */
    .dshm-root.is-graph-wide .dshm-shell{display:grid;max-width:none;gap:0;grid-template-columns:158px minmax(0,1fr);align-items:stretch;width:100%}
    .dshm-root.is-graph-navless .dshm-shell{grid-template-columns:20px minmax(0,1fr)}
    .dshm-root.is-graph-navless .dshm-nav{display:flex;width:20px;min-width:20px;padding:0;overflow:visible}
    .dshm-root.is-graph-navless .dshm-nav>*:not(.dshm-nav-handle){display:none}
    .dshm-root.is-graph-navless .dshm-nav-handle{border-right:1px solid var(--gs-border);border-radius:0}
    /* 独立 WebUI：外壳本来是 block + 固定左栏，只需解除内容列上限 */
    html[data-standalone] .dshm-root.is-graph-wide .dshm-shell{display:block;max-width:none}
    html[data-standalone] .dshm-root.is-graph-wide .dshm-page{max-width:none;margin:0}
    html[data-standalone] .dshm-root.is-graph-navless .dshm-nav{width:20px;min-width:20px;padding:0;overflow:visible}
    html[data-standalone]:has(.dshm-root.is-graph-navless) .stage{padding-left:28px;padding-right:16px}
    .dshm-root.is-graph-wide[data-dshm-surface="sidebar"] .dshm-shell{display:flex;flex-direction:column;height:100%;min-height:0;max-width:none}
    .dshm-root.is-graph-wide[data-dshm-surface="sidebar"] .dshm-page{flex:1;min-height:0;overflow:hidden}
    .dshm-root.is-graph-wide[data-dshm-surface="sidebar"] .dshm-gs{height:100%;min-height:0}
    /* The sidebar's context-scope form: a collapsed card instead of four bare
       inputs and a browser-default button. */
    .dshm-scope{width:100%;margin:0 0 10px;border:1px solid var(--dsw-alias-border-l1,#ddd);border-radius:12px;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.05));overflow:hidden;flex-shrink:0}
    .dshm-scope>summary{display:flex;align-items:center;gap:7px;padding:9px 12px;list-style:none;cursor:pointer;font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8));transition:color .18s ease}
    .dshm-scope>summary::-webkit-details-marker{display:none}
    .dshm-scope>summary::before{content:"";width:6px;height:6px;border-right:1.5px solid currentColor;border-bottom:1.5px solid currentColor;transform:rotate(-45deg);transition:transform .2s ease;margin-right:1px}
    .dshm-scope[open]>summary::before{transform:rotate(45deg)}
    .dshm-scope>summary:hover{color:var(--dsw-alias-label-primary,inherit)}
    .dshm-scope>summary:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#2563eb);outline-offset:-2px}
    .dshm-scope-form{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;padding:0 12px 12px}
    .dshm-prompt-scope{min-width:0;margin:12px 0 0;padding:12px 0 0;border:0;border-top:1px solid var(--dsw-alias-border-l1,#ddd)}
    .dshm-prompt-scope>legend{padding:0;font-size:12px;font-weight:600}
    .dshm-prompt-scope>.dshm-scope-form{padding:0}
    .dshm-sidebar-switches{display:grid;gap:10px;margin:10px 0}
    .dshm-scope-field{display:flex;flex-direction:column;gap:4px;min-width:0;font-size:11px;line-height:1.35;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8))}
    .dshm-scope-field>span{display:block;min-height:15px}
    .dshm-tab-body>*{flex-shrink:0}
    .dshm-scope-field input{height:32px;min-width:0;padding:0 10px;border:1px solid var(--dsw-alias-border-l1,#ddd);border-radius:9px;background:var(--dsw-alias-bg-layer-1,transparent);color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:12.5px;outline:none;transition:border-color .18s ease,box-shadow .18s ease}
    .dshm-scope-field input:focus{border-color:var(--dsw-alias-brand-primary,#2563eb);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 16%,transparent)}
    .dshm-scope-actions{grid-column:1/-1;display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:2px}
    .dshm-scope-hint{grid-column:1/-1;margin:0;font-size:11px;line-height:1.5;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8))}
    .dshm-scope-note{font-size:11.5px;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8))}

    .dshm-session-form{container-type:inline-size;display:grid;gap:16px;min-width:0}
    .dshm-session-row{display:flex;align-items:end;gap:10px;min-width:0}
    .dshm-session-row>.dshm-scope-field{flex:1}
    .dshm-session-row>.dshm-btn{flex:0 0 auto;align-self:end;white-space:normal;max-width:100%}
    .dshm-session-options{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:12px 20px;align-items:center}
    .dshm-session-switch{display:flex;align-items:center;justify-content:flex-start;gap:10px;min-width:0;font-size:12px}
    .dshm-session-options>.dshm-scope-field{grid-column:1/-1}
    .dshm-session-form>.dshm-scope{margin:0}
    .dshm-session-footer{display:flex;justify-content:flex-end}
    .dshm-library-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;min-width:0}
    .dshm-library-identity{flex:1 1 180px;min-width:0;overflow-wrap:anywhere}
    .dshm-library-actions{display:flex;flex-wrap:wrap;gap:6px;min-width:0;max-width:100%}
    .dshm-library-scope{overflow-wrap:anywhere}
    .dshm-entity-review-toolbar{display:flex;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:12px}
    .dshm-entity-review-toolbar>select{flex:1;min-width:0;max-width:100%}
    .dshm-entity-review-list{display:grid;gap:12px;min-width:0}
    .dshm-entity-review-card{display:grid;gap:10px;min-width:0;padding:12px;border:1px solid var(--dsw-alias-border-l1,#ddd);border-radius:8px;overflow-wrap:anywhere}
    .dshm-entity-review-head,.dshm-entity-review-actions{display:flex;align-items:center;flex-wrap:wrap;gap:8px;min-width:0}
    .dshm-entity-review-pair{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,250px),1fr));gap:12px}
    .dshm-entity-review-auto{margin-top:14px;border-top:1px solid var(--dsw-alias-border-l1,#ddd);padding-top:12px;min-width:0}
    .dshm-entity-review-auto>summary{cursor:pointer;font-size:12px;font-weight:600;line-height:1.5}
    .dshm-entity-review-auto .dshm-entity-review-list{margin-top:12px}
    @container (max-width:520px){.dshm-session-row{flex-wrap:wrap}.dshm-session-row>.dshm-scope-field{flex-basis:100%}.dshm-session-row>.dshm-btn{margin-left:auto}.dshm-session-options{grid-template-columns:minmax(0,1fr)}}
    .dshm-help-guide{display:grid;grid-template-columns:minmax(150px,1fr) minmax(0,2.4fr);gap:18px;align-items:start}
    .dshm-help-steps{list-style:none;margin:0;padding:0;display:grid;gap:5px}
    .dshm-help-steps button{display:flex;align-items:center;gap:8px;width:100%;min-height:38px;padding:8px;text-align:left;white-space:normal;overflow-wrap:anywhere;line-height:1.5;border:1px solid transparent;border-radius:6px;background:transparent;color:inherit;font-size:12px;cursor:pointer}
    .dshm-help-steps button[aria-current="step"]{border-color:var(--dsw-alias-brand-primary,#2563eb);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 9%,transparent)}
    .dshm-help-steps button:focus-visible,.dshm-help-topics button:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#2563eb);outline-offset:2px}
    .dshm-help-number{display:grid;place-items:center;flex:0 0 22px;height:22px;border:1px solid var(--dsw-alias-border-l2,#888);border-radius:50%;font-size:11px}
    .dshm-help-lesson{min-width:0;border-left:1px solid var(--dsw-alias-border-l1,#ddd);padding-left:18px}
    .dshm-help-lesson h3{font-size:15px;line-height:1.5;margin:5px 0 10px}
    .dshm-help-lesson p,.dshm-help-lesson dd{font-size:12.5px;line-height:1.75;overflow-wrap:anywhere;white-space:pre-wrap}
    .dshm-help-lesson p{margin:0 0 12px}
    .dshm-help-lesson dl{margin:0}
    .dshm-help-lesson dt{font-size:12px;font-weight:650;margin:12px 0 3px}
    .dshm-help-lesson dd{margin:0 0 8px;color:var(--dsw-alias-label-secondary,#777)}
    .dshm-help-progress{font-size:11px;color:var(--dsw-alias-label-secondary,#777)}
    .dshm-help-actions,.dshm-help-topics{display:flex;flex-wrap:wrap;gap:8px;margin-top:12px}
    .dshm-help-topics button{min-height:32px;border:1px solid var(--dsw-alias-border-l1,#ddd);border-radius:5px;background:transparent;color:inherit;font:inherit;font-size:12px;padding:5px 9px;cursor:pointer}
    .dshm-help-copy-note{font-size:12px;line-height:1.65;color:var(--dsw-alias-label-secondary,#777)}
    .dshm-diag-facts{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(220px,100%),1fr));gap:12px 18px;margin:0 0 16px}
    .dshm-diag-facts>div{min-width:0}
    .dshm-diag-facts dt{font-size:11px;color:var(--dsw-alias-label-secondary,#777);margin:0 0 3px}
    .dshm-diag-facts dd{font-size:12.5px;line-height:1.6;overflow-wrap:anywhere;white-space:pre-wrap;margin:0}
    .dshm-diag-head,.dshm-diag-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
    .dshm-diag-head{justify-content:space-between}
    .dshm-diag-layer{border-top:1px solid var(--dsw-alias-border-l1,#ddd);padding:12px 0;min-width:0}
    .dshm-diag-layer h3{font-size:12.5px;margin:0;overflow-wrap:anywhere}
    .dshm-diag-layer p,.dshm-diag-note{font-size:12px;line-height:1.65;overflow-wrap:anywhere;color:var(--dsw-alias-label-secondary,#777);margin:6px 0}
    .dshm-diag-details{margin-top:8px;min-width:0;font-size:12px}
    .dshm-diag-details summary{cursor:pointer;line-height:1.6;overflow-wrap:anywhere}
    .dshm-diag-details pre{margin:8px 0 0;font-family:var(--dshm-mono);font-size:11px;line-height:1.6;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word;max-height:420px;overflow:auto}
    .dshm-diag-code{font-family:var(--dshm-mono);font-size:11px;overflow-wrap:anywhere;min-width:0}
    @container (max-width:620px){.dshm-help-guide{grid-template-columns:minmax(0,1fr)}.dshm-help-steps{grid-template-columns:repeat(2,minmax(0,1fr))}.dshm-help-lesson{border-left:0;border-top:1px solid var(--dsw-alias-border-l1,#ddd);padding:14px 0 0}}
    .dshm-media{margin:10px 0;min-width:0;flex:0 0 auto;border-top:1px solid var(--dsw-alias-border-l1,#ddd)}
    .dshm-media-toggle{display:flex;align-items:center;gap:7px;width:100%;min-height:36px;padding:7px 0;border:0;background:transparent;color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:12px;font-weight:600;text-align:left;cursor:pointer}
    .dshm-media-toggle:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#635bff);outline-offset:2px;border-radius:4px}
    .dshm-media-toggle:hover{color:var(--dsw-alias-brand-text,inherit)}
    .dshm-media-count{font-size:11px;color:var(--dsw-alias-label-secondary,inherit)}
    .dshm-media-chevron{display:flex;margin-left:auto;transition:transform .22s ease}
    .dshm-media.is-open .dshm-media-chevron{transform:rotate(180deg)}
    .dshm-media-region{display:grid;grid-template-rows:0fr;opacity:0;visibility:hidden;transition:grid-template-rows .24s cubic-bezier(.22,1,.36,1),opacity .18s ease,visibility 0s .24s}
    .dshm-media.is-open .dshm-media-region{grid-template-rows:1fr;opacity:1;visibility:visible;transition-delay:0s}
    .dshm-media-clip{min-height:0;overflow:hidden}
    .dshm-media-grid{display:flex;flex-wrap:wrap;gap:10px;padding:4px 0 10px}
    .dshm-media-grid figure{margin:0;width:240px;max-width:100%;min-width:0;overflow:hidden;border:1px solid var(--dsw-alias-border-l1,#ddd);border-radius:6px}
    .dshm-media-frame{display:grid;place-items:center;aspect-ratio:4/3;overflow:hidden;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.06));font-size:12px;color:var(--dsw-alias-label-secondary,inherit)}
    .dshm-media-grid img{display:block;width:100%;height:100%;min-height:0;object-fit:contain}
    .dshm-media-grid figcaption{padding:7px 9px;border-top:1px solid var(--dsw-alias-border-l1,#ddd);font-size:12px;line-height:1.55;overflow-wrap:anywhere;color:var(--dsw-alias-label-secondary,inherit)}
    .dshm-media-badge{display:inline-flex;align-items:center;gap:4px;vertical-align:middle}
    .dshm-relation-field{display:grid;gap:5px;margin:10px 0}
    .dshm-relation-field textarea{font:inherit;color:inherit;background:transparent;border:1px solid var(--dsw-alias-border-l2,#777);border-radius:4px;padding:8px;resize:vertical;max-width:100%}
    /* Layout and type scale follow the plugin's reference surface (dsh-any-background):
       a 158px rail with a brand tile and a brand-tinted sliding indicator, a page
       header with an overline, 16px cards, and container queries rather than a
       hardcoded breakpoint. Every colour is a host token so a custom theme carries. */
    .dshm-root{position:relative;box-sizing:border-box;color:var(--dsw-alias-label-primary,inherit);padding:22px 26px;width:100%;min-width:0;container-type:inline-size;font-family:inherit;animation:dshm-fade-in .35s ease both;--dshm-mono:ui-monospace,"Cascadia Mono","SF Mono",Consolas,monospace}
    .dshm-root *,.dshm-root *::before,.dshm-root *::after{box-sizing:border-box}
    .dshm-root button{font-family:inherit}

    .dshm-shell{display:grid;grid-template-columns:158px minmax(0,1fr);gap:26px;align-items:start;width:100%;max-width:980px;margin:0 auto}
    .dshm-nav{position:sticky;top:0;display:flex;flex-direction:column;gap:18px;min-width:0}
    .dshm-brand{display:flex;align-items:center;gap:10px;padding:2px 6px}
    /* 图标自己带底色。这里再铺一层 brand-primary，在拿不到宿主的品牌色或图标 404 时
       就会留下一块纯色方块（浅色主题下是黑块），所以底与阴影都交给图片本身。 */
    .dshm-brand-tile{width:30px;height:30px;flex:none;border-radius:9px;display:grid;place-items:center;color:var(--dsw-alias-brand-text,var(--dsw-alias-label-primary-inverted,#fff));background:transparent;box-shadow:none}
    .dshm-brand-name{font-size:13px;font-weight:650;letter-spacing:.01em;line-height:1.25;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .dshm-brand-tag{font-size:9px;letter-spacing:.16em;font-weight:600;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8));text-transform:uppercase}
    .dshm-nav-list{position:relative;display:flex;flex-direction:column;gap:var(--dshm-nav-gap,4px)}
    .dshm-nav-ind{position:absolute;left:0;right:0;top:0;height:var(--dshm-nav-h,38px);border-radius:11px;border:1px solid color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 25%,transparent);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 13%,transparent);transition:transform .38s cubic-bezier(.22,1,.36,1);pointer-events:none}
    .dshm-nav-item{position:relative;z-index:1;display:flex;align-items:center;gap:10px;height:var(--dshm-nav-h,38px);padding:0 12px;border:0;background:none;border-radius:11px;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8));font-size:13px;cursor:pointer;text-align:left;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;transition:color .22s ease}
    .dshm-nav-item:hover{color:var(--dsw-alias-label-primary,inherit)}
    .dshm-nav-item.on{color:var(--dsw-alias-brand-primary,#2563eb);font-weight:600}
    .dshm-nav-item svg{flex:none;transition:transform .3s cubic-bezier(.34,1.56,.64,1)}
    .dshm-nav-item:hover svg{transform:scale(1.14) rotate(-5deg)}
    .dshm-nav-item:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#2563eb);outline-offset:2px}
    /* One tab strip for every "pick one of these" control — the sidebar's page row,
       the embedded settings rail, the prompt scope, the browser's active/archived
       split, the memory backend. is-row is the compact form used inside a page; it
       is also what the narrow sidebar surface flips the rail into, so the two
       never drift again. */
    .dshm-nav-list.is-row{flex-direction:row;flex-wrap:wrap;gap:2px}
    .dshm-nav-list.is-row .dshm-nav-ind{display:none}
    .dshm-nav-list.is-row .dshm-nav-item{flex:none;height:30px;padding:0 10px;font-size:12px;gap:7px;border-radius:9px;transition:color .22s ease,background .2s ease,box-shadow .2s ease}
    .dshm-nav-list.is-row .dshm-nav-item svg{width:14px;height:14px}
    .dshm-nav-list.is-row .dshm-nav-item.on{background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.1))}
    .dshm-nav-item:disabled{opacity:.45;cursor:default}
    .dshm-nav-item:disabled:hover{color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8))}
    .dshm-x{flex:none;width:22px;height:22px;padding:0;border:0;border-radius:6px;background:none;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8));font:inherit;font-size:14px;line-height:1;opacity:.6;cursor:pointer;transition:opacity .18s ease,background .18s ease,color .18s ease}
    .dshm-x:hover{opacity:1;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.1));color:var(--dsw-alias-state-error-primary,#e5484d)}
    .dshm-x:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#2563eb);outline-offset:1px}

    /* 入场动画用 backwards 而非 both：both 会在动画结束后仍保留末帧的 transform
       （哪怕是单位矩阵），Chromium 据此给元素建立 containing block，把内部
       position:fixed 的抽屉遮罩困在页面列里——遮罩盖不住顶栏/侧栏、抽屉整体偏移。 */
    .dshm-page{min-width:0;display:flex;flex-direction:column;gap:13px;animation:dshm-page-in .26s cubic-bezier(.22,1,.36,1) backwards}
    .dshm-head{margin:2px 0 5px}
    .dshm-overline{font-size:10.5px;font-weight:700;letter-spacing:.18em;text-transform:uppercase;color:var(--dsw-alias-brand-primary,#2563eb);opacity:.9}
    .dshm-h1{margin:4px 0 0;font-size:21px;font-weight:700;letter-spacing:-.01em}
    .dshm-desc{margin:6px 0 0;font-size:12.5px;line-height:1.55;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8));max-width:56ch}

    /* Cards. The inline style object still carries the colours; these add the motion
       and hover that inline styles cannot express. */
    .dshm-card{transition:transform .28s ease,box-shadow .28s ease,border-color .28s ease}
    .dshm-card:hover{transform:translateY(-2px);box-shadow:0 10px 28px -12px rgba(0,0,0,.28)}
    .dshm-rise{animation:dshm-rise-in .34s cubic-bezier(.22,1,.36,1) backwards;animation-delay:calc(var(--d,0) * 38ms)}
    .dshm-card-head{display:flex;align-items:flex-start;gap:11px}
    .dshm-logrow.is-failed{border-left:2px solid var(--dsw-alias-state-error-primary,#c0392b);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#c0392b) 7%,transparent)}
    .dshm-logrow.is-failed .dshm-logmsg{color:var(--dsw-alias-state-error-primary,#c0392b)}
    .dshm-logrow.is-degraded{border-left:2px solid var(--dsw-alias-state-warn-label,#b7791f)}
    .dshm-card-ico{width:32px;height:32px;flex:none;border-radius:10px;display:grid;place-items:center;color:var(--dsw-alias-brand-primary,#2563eb);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 12%,transparent)}
    .dshm-card-title{font-size:13.5px;font-weight:600;line-height:1.3}
    .dshm-card-sub{margin-top:3px;font-size:11.5px;line-height:1.5;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8));max-width:60ch}
    /* 连接与向量：大选择卡 + 分步卡片 + 一个显眼的主操作。原来把切换按钮塞在标题栏里，
       三个小按钮和状态标签挤在一行，既不好点也看不出主次。 */
    .dshm-choice-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:10px;margin-top:10px}
    .dshm-choice{position:relative;display:flex;flex-direction:column;gap:5px;padding:14px 16px;border:1px solid var(--dsw-alias-border-l1,#dfe1e6);border-radius:14px;background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.04));color:inherit;font:inherit;text-align:left;cursor:pointer;transition:border-color .18s ease,box-shadow .18s ease,background .18s ease,transform .18s ease}
    .dshm-choice:hover:not(:disabled){transform:translateY(-1px);border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 42%,transparent)}
    .dshm-choice.on{border-color:var(--dsw-alias-brand-primary,#2563eb);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 8%,transparent);box-shadow:inset 0 0 0 1px var(--dsw-alias-brand-primary,#2563eb)}
    .dshm-choice:disabled{opacity:.6;cursor:not-allowed}
    .dshm-choice-top{display:flex;align-items:center;gap:8px}
    .dshm-choice-title{font-size:13.5px;font-weight:650;line-height:1.35}
    .dshm-choice-hint{font-size:11.5px;line-height:1.5;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8))}
    .dshm-choice-mark{width:18px;height:18px;flex:none;border-radius:50%;display:grid;place-items:center;font-size:11px;font-weight:700;color:var(--dsw-alias-label-primary-inverted,#fff);background:var(--dsw-alias-brand-primary,#2563eb)}
    .dshm-step{border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.16));border-radius:14px;padding:14px 16px;background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.04));display:flex;flex-direction:column;gap:8px}
    .dshm-step-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
    .dshm-step-title{font-size:12.5px;font-weight:650;line-height:1.35}
    .dshm-step-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
    .dshm-model-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,280px),1fr));gap:10px}
    .dshm-model{min-width:0;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.16));border-radius:8px;padding:14px 16px;background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.04));display:flex;flex-direction:column;gap:10px;overflow-wrap:anywhere}
    .dshm-model-meta{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:5px}
    .dshm-model-footer{display:flex;flex-direction:column;gap:8px;margin-top:auto}
    .dshm-model-sources{display:flex;align-items:center;flex-wrap:wrap;gap:8px;min-height:34px;font-size:12px}
    .dshm-model-source-label{color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8));font-size:11.5px}
    .dshm-model-sources .dshm-nav-list{min-width:0;flex-wrap:wrap}
    .dshm-model-sources .dshm-nav-item{white-space:normal;overflow-wrap:anywhere}
    .dshm-model-error{font-size:12px;color:var(--dsw-alias-label-error,#c0392b)}
    .dshm-model .dshm-step-actions{min-height:34px}
    .dshm-model .dshm-btn{max-width:100%;white-space:normal;overflow-wrap:anywhere}
    .dshm-primary-lg{min-height:38px;padding:0 20px;font-size:13px;border-radius:11px}
    .dshm-cta-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:10px}
    .dshm-rebuild{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 28%,transparent)}
    .dshm-rebuild-bar{height:10px;border-radius:999px;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.14));overflow:hidden}
    .dshm-rebuild-bar>span{display:block;height:100%;border-radius:999px;background:var(--dsw-alias-brand-primary,#2563eb);transition:width .32s ease}
    .dshm-rebuild-meta{display:flex;align-items:center;gap:12px;flex-wrap:wrap;font-size:11.5px;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8))}
    .dshm-rebuild .dshm-vector-progress{display:flex;flex-direction:column;gap:6px}
    .dshm-rebuild progress{width:100%;height:12px;border-radius:999px;appearance:none;-webkit-appearance:none;border:0;overflow:hidden;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.14))}
    .dshm-rebuild progress::-webkit-progress-bar{background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.14));border-radius:999px}
    .dshm-rebuild progress::-webkit-progress-value{background:var(--dsw-alias-brand-primary,#2563eb);border-radius:999px;transition:width .3s ease}
    .dshm-rebuild progress::-moz-progress-bar{background:var(--dsw-alias-brand-primary,#2563eb);border-radius:999px}
    .dshm-card-actions{margin-left:auto;display:flex;gap:8px;flex:none;align-items:center}

    .dshm-root input:not([type=checkbox]):not([type=radio]):focus,.dshm-root textarea:focus,.dshm-root select:focus{border-color:var(--dsw-alias-brand-primary,#2563eb);box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 18%,transparent)}
    .dshm-consolidation{min-width:0;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.18));border-radius:16px;padding:10px 12px;margin-top:12px;background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.04))}
    .dshm-consolidation-head{display:flex;flex-wrap:wrap;gap:8px;align-items:center;width:100%;padding:0;border:0;background:transparent;cursor:pointer;text-align:left;color:inherit;font:inherit}
    .dshm-consolidation-title{min-width:0;font-size:12.5px;font-weight:600;overflow-wrap:anywhere}
    .dshm-consolidation-toggle{margin-left:auto;font-size:11px;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.72))}
    .dshm-consolidation-columns{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin-top:7px}
    .dshm-consolidation-column,.dshm-consolidation-row{min-width:0}
    .dshm-consolidation-column-head{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-bottom:6px;font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.72))}
    .dshm-consolidation-failed{color:var(--dsw-alias-state-error-primary,#c0392b)}
    .dshm-consolidation-rows{display:flex;flex-direction:column;gap:8px}
    .dshm-consolidation-identity{display:flex;gap:6px;align-items:center;min-width:0}
    .dshm-consolidation-identity>span:first-child{flex-shrink:0}
    .dshm-consolidation-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px}
    .dshm-consolidation-meta{display:flex;flex-wrap:wrap;gap:6px;align-items:center;justify-content:space-between;margin-top:3px}
    .dshm-consolidation-time{min-width:0;font-size:11px;overflow-wrap:anywhere;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.72))}
    .dshm-consolidation-message{font-size:11px;margin-top:3px;overflow-wrap:anywhere;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.72))}
    .dshm-consolidation-latest{margin-top:7px}
    .dshm-btn:hover:not(:disabled){transform:translateY(-1px);box-shadow:0 5px 14px -6px rgba(0,0,0,.32)}
    .dshm-btn:active:not(:disabled){transform:translateY(0) scale(.97);box-shadow:none}
    .dshm-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#2563eb);outline-offset:2px}
    .dshm-toggle{transition:background .28s ease,border-color .28s ease}
    .dshm-toggle-knob{transition:transform .28s cubic-bezier(.22,1,.36,1)}
    .dshm-error{color:var(--dsw-alias-state-error-primary,#c0392b);font-size:12px;line-height:1.6}
    .dshm-muted{font-size:12px;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8))}
    .dshm-subhead{margin:14px 0 6px;font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8));letter-spacing:.02em}
    .dshm-chart{display:block;width:100%;height:auto;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8))}
    .dshm-stats-row{display:grid;grid-template-columns:repeat(auto-fit,minmax(88px,1fr));gap:8px;margin:2px 0}
    .dshm-stat{padding:9px 11px;border:1px solid var(--dsw-alias-border-l2,rgba(127,127,127,.2));border-radius:12px;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.05))}
    .dshm-stat-v{font-size:20px;font-weight:650;line-height:1.15;font-variant-numeric:tabular-nums}
    .dshm-stat-k{margin-top:3px;font-size:11px;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8))}
    .dshm-stat-note{margin-top:2px;font-size:10.5px;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8))}
    .dshm-status{display:flex;align-items:center;gap:6px;font-size:12px;color:var(--dsw-alias-label-secondary,rgba(127,127,127,.8));flex-wrap:wrap;margin-bottom:2px}
    .dshm-prompt-layout{display:grid;grid-template-columns:minmax(140px,190px) minmax(0,1fr);gap:16px;align-items:start}
    .dshm-prompt-pages-wrap{display:flex;flex-direction:column;gap:8px;min-width:0}
    .dshm-prompt-pages{min-width:0}
    .dshm-prompt-new{display:flex;gap:4px;margin-top:4px}
    .dshm-prompt-body{min-width:0}
    .dshm-prompt-head{display:flex;justify-content:space-between;gap:8px;align-items:flex-start;flex-wrap:wrap}
    .dshm-prompt-meta{flex:1 1 240px;min-width:0;overflow-wrap:anywhere}
    .dshm-prompt-actions{display:flex;gap:6px;flex-shrink:0;margin-left:auto}
    /* 单一响应式通道：@container 同时覆盖宿主侧栏与独立页，不再与 @media 双轨重复。
       窄屏规则只作用于容器后代——容器自身不可自查询（原 .dshm-root 规则已删除）。 */
    @container (max-width:900px){
      .dshm-prompt-layout{grid-template-columns:minmax(0,1fr)}
      .dshm-prompt-pages{flex-direction:row;flex-wrap:wrap;gap:2px}
      .dshm-prompt-pages>div{flex:none}
      .dshm-prompt-new{max-width:240px}
      .dshm-graph-stage{grid-template-columns:minmax(0,1fr)}
    }
    @container (max-width:620px){
      .dshm-shell{grid-template-columns:minmax(0,1fr);gap:14px}  .dshm-nav{position:static;gap:10px}
      .dshm-brand{padding:0 2px}
      .dshm-nav-list{flex-direction:row;flex-wrap:wrap;gap:2px}
      .dshm-nav-ind{display:none}
      .dshm-nav-item{flex:none;height:32px;padding:0 10px;font-size:12px}
      .dshm-nav-item.on{background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.1))}
      .dshm-h1{font-size:18px}
    }
    @container (max-width:480px){
      .dshm-prompt-meta{flex-basis:100%}
      .dshm-prompt-actions{width:100%;justify-content:flex-end;margin-left:0}
      .dshm-page{gap:10px}
      .dshm-overline{font-size:10px}
      .dshm-h1{font-size:17px}
      .dshm-desc{font-size:12px}
    }

    /* Sidebar surface: the panel is narrow and scrolls. The rail carries is-row in its
       own markup here, so only the page scroll and the type scale differ. */
    [data-dshm-surface="sidebar"].dshm-root{padding:12px 12px 0;height:100%;min-height:0;overflow:hidden}
    [data-dshm-surface="sidebar"] .dshm-shell{display:flex;flex-direction:column;align-items:stretch;gap:11px;height:100%;min-height:0;max-width:none}
    [data-dshm-surface="sidebar"] .dshm-nav{position:static;gap:8px;flex:none}
    [data-dshm-surface="sidebar"] .dshm-brand{padding:0 2px}
    [data-dshm-surface="sidebar"] .dshm-brand-tile{width:24px;height:24px;border-radius:7px}
    [data-dshm-surface="sidebar"] .dshm-page{flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;padding-bottom:16px;scrollbar-width:thin;gap:10px}
    [data-dshm-surface="sidebar"] .dshm-h1{font-size:17px}
    [data-dshm-surface="sidebar"] .dshm-desc{font-size:12px}
    [data-dshm-surface="sidebar"] .dshm-card{padding:12px}

    @keyframes dshm-fade-in{from{opacity:0}to{opacity:1}}
    @keyframes dshm-page-in{from{opacity:0;transform:translateY(12px)}to{opacity:1;transform:none}}
    @keyframes dshm-rise-in{from{opacity:0;transform:translateY(10px)}to{opacity:1;transform:none}}
    @media (prefers-reduced-motion:reduce){
      .dshm-root *,.dshm-root *::before,.dshm-root *::after{animation-duration:.01ms!important;animation-delay:0ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important;transition-delay:0ms!important}
    }

    /* ── 窄屏（手机）层 ───────────────────────────────────────────────────────
       目标是「像原生 App」而不是「把桌面版压窄」：
       · 导航变成单行、可横向滑动的胶囊标签，当前页是实心高亮；
       · 所有可点控件抬到 44px 触控高度，开关扩大隐形热区；
       · 「标签 + 控件」在窄屏改为上下两行，控件占满整行；
       · 记忆详情抽屉改成底部弹出面板，操作按钮固定在面板底部。
       用容器查询同时覆盖三种宽度来源：宿主设置页（.dshm-root）、侧栏面板（.dshm-tab）、
       独立 WebUI（.dshm-root）。.dshm-root.dshm-root 是为了压过独立壳的 html[data-standalone] 规则。
       规则写在 UI_CSS 末尾，靠源码顺序压过前面的同名规则。 */
    @keyframes dshm-sheet-in{from{transform:translateY(46px);opacity:0}to{transform:none;opacity:1}}
    @keyframes dshm-sheet-out{from{transform:none;opacity:1}to{transform:translateY(30px);opacity:0}}
    @container (max-width:620px){
      /* 页面底色与内边距：侧栏面板几乎贴边，宿主设置页留出卡片呼吸 */
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab){padding:14px 14px 30px}
      [data-dshm-surface="sidebar"]:is(.dshm-root.dshm-root,.dshm-tab.dshm-tab){padding:10px 10px 0}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-shell{gap:12px}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-page{gap:12px;padding-bottom:8px;animation:dshm-fade-in .2s ease backwards}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-head{margin:2px 0 0}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-overline{font-size:10px;letter-spacing:.16em}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-h1{font-size:22px;letter-spacing:-.02em}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-desc{font-size:13px;line-height:1.6;margin-top:5px;max-width:none}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-status{gap:6px 10px;font-size:12px;margin-top:8px}

      /* 导航：品牌行让位给横向标签条；标签条吸顶，滚动内容从它下面穿过。
     这里刻意不做 backdrop-filter：共享 UI 不许给大面积常驻表面加实时模糊
     （见 tests/webui.test.mjs「no always-on compositor drivers」）。 */
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-nav{
    position:sticky;top:0;left:auto;right:auto;bottom:auto;width:auto;height:auto;
    z-index:26;margin:0;padding:6px 0 8px;gap:0;border:0;border-radius:0;
    /* 顶部标签条不铺底色：这里曾经用 --dsw-alias-bg-base 盖一层 96% 的底，浅色
       主题下就是一条明显比页面更白的横带（手机 WebUI 上尤其刺眼）。标签胶囊自身
       有底色，页面底色交给宿主，滚动的仍是下面独立的 .dshm-page。 */
    background:transparent;
    box-shadow:none;overflow:visible;
      }
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-nav::before{display:none}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-nav .dshm-brand{display:none}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-nav-list,
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-nav-list.is-row{
    flex-direction:row!important;flex-wrap:nowrap!important;align-items:center;
    gap:8px!important;padding:2px 0;overflow-x:auto;overflow-y:hidden;
    -webkit-overflow-scrolling:touch;scrollbar-width:none;
    scroll-snap-type:x proximity;scroll-padding:0 10px;
      }
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-nav-list::-webkit-scrollbar{display:none}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-nav-ind{display:none!important}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-nav-list .dshm-nav-item{
    flex:0 0 auto;height:40px;min-height:40px;padding:0 15px;border-radius:999px;
    gap:7px;font-size:13px;font-weight:550;scroll-snap-align:center;
    background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.08));
    border:1px solid transparent;
    color:var(--dsw-alias-label-secondary,#5f6577);
    -webkit-tap-highlight-color:transparent;touch-action:manipulation;
      }
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-nav-list .dshm-nav-item svg{width:15px;height:15px;opacity:.9}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-nav-list .dshm-nav-item:hover{transform:none}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-nav-list .dshm-nav-item.on{
    background:var(--dsw-alias-brand-primary,#2563eb);
    border-color:transparent;
    color:var(--dsw-alias-brand-text,#fff);
    font-weight:600;
    box-shadow:0 8px 18px -10px color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 72%,transparent);
      }
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-nav-list .dshm-nav-item.on svg{opacity:1}
      /* is-row 子标签（私有/全局、状态、层级…）与主标签同一套胶囊规格；
     独立壳有一条更具体的高亮规则，这里用更高的选择器把它拉平。 */
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-nav-list.is-row .dshm-nav-item{
    height:40px;min-height:40px;padding:0 14px;border-radius:999px;
    background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.08));
    border:1px solid transparent;color:var(--dsw-alias-label-secondary,#5f6577);
      }
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-nav-list.is-row .dshm-nav-item.on{
    background:var(--dsw-alias-brand-primary,#2563eb);
    border-color:transparent;
    color:var(--dsw-alias-brand-text,#fff);
    font-weight:600;
    box-shadow:0 8px 18px -10px color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 72%,transparent);
      }

      /* 触摸反馈：胶囊按下缩放，墙上卡片按下轻压，给手指一个即时回应 */
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-nav-list .dshm-nav-item,
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-seg>.dshm-nav-item{
    transition:background-color .22s ease,color .22s ease,box-shadow .22s ease,
      transform .16s cubic-bezier(.34,1.56,.64,1);
      }
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-nav-list .dshm-nav-item:active,
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-seg>.dshm-nav-item:active{transform:scale(.95)}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-wall-item:active{transform:scale(.985)}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-btn:active:not(:disabled){transform:scale(.96)}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-nav-list,:is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-seg{scroll-behavior:smooth}

      /* 卡片与分节 */
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-card{padding:16px!important;border-radius:18px!important}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-card-head{gap:10px}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-card-ico{width:34px;height:34px;border-radius:11px}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-card-title,:is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-card h2{font-size:15.5px!important;letter-spacing:-.01em}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-card-sub{margin-top:4px!important;font-size:12.5px!important;line-height:1.6!important}
      /* 卡片右侧的批量操作：多个动作才整行下移，单个动作（如「刷新」）留在标题右侧，
     避免一整行只放两个字。 */
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-card-actions{gap:8px}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-card-actions:has(>:nth-child(2)),
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-card-actions:has(>div>:nth-child(2)){
    flex-basis:100%;width:100%;margin-left:0!important;justify-content:flex-end;
      }
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-card-actions>div:has(>:nth-child(2)){width:100%;justify-content:flex-end}
      /* 三个以上的批量操作排成两列等宽按钮，比一排长短不一的按钮更好点 */
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-card-actions>div:has(>:nth-child(3)){
    display:grid!important;grid-template-columns:repeat(2,minmax(0,1fr));
      }
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-card-actions>div:has(>:nth-child(3))>.dshm-btn{width:100%}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-card-actions .dshm-btn{flex:0 1 auto;min-width:0}
      /* 字段里的说明文字原本是 nowrap，窄屏会顶出卡片 */
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-field span[style*="nowrap"]{white-space:normal!important;overflow-wrap:anywhere}

      /* 文件夹行与其中的双开关：标题独占一行，开关排成两列卡片式开关 */
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-folder-row,
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-folder-session{
    flex-direction:column;align-items:stretch!important;gap:10px!important;
      }
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-folder-main{width:100%}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-folder-main strong,
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-folder-main>div{
    white-space:normal!important;overflow:visible!important;text-overflow:clip!important;overflow-wrap:anywhere;
      }
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-folder-switches{
    display:grid!important;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px!important;width:100%;
      }
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-folder-switch{
    display:flex!important;align-items:center;gap:8px;min-height:44px;padding:4px 10px;
    border:1px solid var(--dsw-alias-border-l1,#dfe1e6);border-radius:12px;
    background:var(--dsw-alias-bg-layer-1,transparent);
      }
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-folder-switch>span{white-space:normal!important;font-size:12px}

      /* 触控尺寸：按钮 / 输入 / 下拉 / 关闭 */
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-btn{
    height:auto!important;min-height:42px;padding:9px 16px!important;
    border-radius:12px!important;font-size:13px!important;
    -webkit-tap-highlight-color:transparent;touch-action:manipulation;
      }
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) input:not([type="checkbox"]):not([type="radio"]),
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) select{
    height:44px!important;font-size:15px!important;border-radius:12px!important;
    -webkit-tap-highlight-color:transparent;
      }
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-setting-input{height:44px!important;font-size:15px!important;border-radius:12px!important}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) textarea{font-size:15px!important;border-radius:14px!important;padding:11px 12px!important}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) input[type="checkbox"],:is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) input[type="radio"]{width:20px;height:20px;flex:0 0 auto}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-x{width:40px;height:40px;font-size:22px;border-radius:12px;opacity:.8}
      /* 开关本体保持 42×24，用隐形伪元素把热区扩到 44px 以上 */
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-toggle{position:relative;touch-action:manipulation}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-toggle::after{content:"";position:absolute;inset:-11px -8px;border-radius:999px}

      /* 「标签 + 控件」：窄屏一律上下两行；开关行保持左右两端对齐（原生设置项样式） */
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-field{flex-direction:column;align-items:stretch!important;gap:8px;margin:12px 0}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-field>.dshm-field-label{min-width:0!important;font-size:12.5px;font-weight:600;line-height:1.4}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-field>input,:is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-field>select,
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-field>.dshm-setting-input,:is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-field>.dshm-nav-list{width:100%;max-width:none}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-field:has(>.dshm-toggle){
    flex-direction:row;align-items:center;justify-content:space-between;
    gap:14px;min-height:48px;margin:0;padding:4px 0;
      }
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-field:has(>.dshm-toggle)>.dshm-field-label{font-size:13px;font-weight:550}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-field:has(>.dshm-toggle)>.dshm-muted{display:none}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-settings-grid{grid-template-columns:minmax(0,1fr)!important;column-gap:0!important;row-gap:2px}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-settings-grid>label{margin:0;min-height:0}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-settings-grid input:not([type="checkbox"]):not([type="radio"]),
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-settings-grid select{max-width:none}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-settings-grid .dshm-inbound-tools{height:44px!important;border-radius:12px!important}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-settings-note{font-size:12px!important;line-height:1.6!important;margin-top:6px!important}

      /* 「日期 / 层级 / 写入」这类行内表单：竖排、主按钮整行 */
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-inline-form{flex-direction:column;align-items:stretch!important;gap:10px!important}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-inline-form>input,:is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-inline-form>select{width:100%!important;flex:1 1 auto!important}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-inline-form>.dshm-btn{width:100%}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-inline-form.dshm-inline-grid{display:grid!important;grid-template-columns:repeat(2,minmax(0,1fr))}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-inline-form.dshm-inline-grid>select{width:100%!important}

      /* 记忆墙筛选：标签 + 横向胶囊 + 整行下拉，和主标签同一套视觉语言 */
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-seg-group{
    flex-direction:column!important;align-items:stretch!important;gap:8px!important;margin-top:12px!important;
      }
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-seg-group>span{font-size:11.5px;font-weight:600}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-seg-group>select{
    flex:1 1 100%!important;width:100%!important;max-width:none!important;min-width:0!important;
      }
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-seg{
    display:flex!important;flex-wrap:nowrap!important;align-items:center;
    gap:8px!important;padding:0!important;width:100%;max-width:none!important;
    border:0!important;background:transparent!important;border-radius:0!important;
    overflow-x:auto;overflow-y:hidden;scrollbar-width:none;-webkit-overflow-scrolling:touch;
      }
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-seg::-webkit-scrollbar{display:none}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-seg>.dshm-nav-item{
    flex:0 0 auto;height:40px!important;min-height:40px!important;padding:0 14px!important;
    border:1px solid transparent!important;border-radius:999px!important;
    background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.08))!important;
    color:var(--dsw-alias-label-secondary,#5f6577)!important;
    font-size:13px!important;font-weight:550!important;line-height:1.2;
    -webkit-tap-highlight-color:transparent;touch-action:manipulation;
      }
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-seg>.dshm-nav-item[aria-selected="true"]{
    background:var(--dsw-alias-brand-primary,#2563eb)!important;
    color:var(--dsw-alias-brand-text,#fff)!important;font-weight:600!important;
    box-shadow:0 8px 18px -10px color-mix(in srgb,var(--dsw-alias-brand-primary,#2563eb) 72%,transparent);
      }

      /* 提示词页签：允许换行，别让单行滚动把后面的页签藏到屏外 */
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-prompt-pages{
    flex-wrap:wrap!important;overflow:visible!important;height:auto!important;
      }
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-prompt-pages>div{flex:0 0 auto;max-width:100%;gap:0!important}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-prompt-pages .dshm-x{width:32px;height:32px;font-size:18px;margin-left:-6px}

      /* 记忆墙：单列大卡 */
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-wall-grid{grid-template-columns:minmax(0,1fr)!important;gap:12px;margin-top:14px}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-wall-item{min-height:0!important;padding:16px!important;border-radius:18px!important}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-wall-item>strong{font-size:16px}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-wall-item>p{font-size:13px;line-height:1.6;-webkit-line-clamp:5}

      /* 列表条目：更宽松的留白，操作按钮不挤成一排小字 */
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-item{padding:14px;border-radius:14px}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-list{gap:10px}

      /* 记忆详情：右侧抽屉 → 底部弹出面板 */
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-drawer-backdrop{justify-content:center;align-items:flex-end}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-drawer{
    width:100%;height:auto;max-height:90dvh;
    padding:8px 18px 0;gap:12px;
    border:0;border-top:1px solid var(--dsw-alias-border-l1,#ddd);
    border-radius:22px 22px 0 0;
    box-shadow:0 -30px 70px -36px rgba(0,0,0,.55);
    animation:dshm-sheet-in .42s cubic-bezier(.18,.89,.32,1.06) backwards;
      }
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-drawer::before{
    content:"";display:block;flex:none;width:42px;height:4px;margin:2px auto 0;
    border-radius:999px;background:var(--dsw-alias-border-l2,rgba(127,127,127,.35));
      }
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-drawer-backdrop.is-closing>.dshm-drawer{animation:dshm-sheet-out .22s cubic-bezier(.4,0,1,1) both}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-drawer-title{font-size:19px}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-drawer-actions{
    position:sticky;bottom:0;z-index:2;margin:6px -18px 0;
    padding:12px 18px calc(14px + env(safe-area-inset-bottom,0px));
    background:var(--dsw-alias-bg-layer-1,#fff);
    border-top:1px solid var(--dsw-alias-border-l1,#ddd);
      }
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-drawer-actions>.dshm-btn{flex:1 1 40%;min-height:44px}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-drawer .dshm-media-grid figure{width:100%}

      /* 侧栏记忆面板：开关变成原生设置项那种整行大热区 */
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-tab-top{padding:10px 12px 0}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-tab-top>div:first-child{flex-wrap:wrap;gap:8px}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-tab-top>div:first-child>div:first-child{flex:1 1 100%}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-tab-top>div:first-child>div:last-child{width:100%;justify-content:flex-end}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-tab-body{padding:12px;gap:12px}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-sidebar-switches{
    display:flex;flex-direction:column;gap:0;margin:10px 0;
    border:1px solid var(--dsw-alias-border-l1,#ddd);border-radius:14px;
    overflow:hidden;background:var(--dsw-alias-bg-layer-1,transparent);
      }
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-sidebar-switches .dshm-session-switch{
    display:flex;align-items:center;justify-content:space-between;
    gap:12px;min-height:50px;padding:4px 12px;font-size:13px;
      }
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-sidebar-switches .dshm-session-switch+.dshm-session-switch{
    border-top:1px solid var(--dsw-alias-border-l1,#ddd);
      }
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-scope-form{grid-template-columns:minmax(0,1fr)}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-consolidation-columns{grid-template-columns:minmax(0,1fr)}

      /* 统计与媒体 */
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-stats-row{gap:10px}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-stat{padding:12px 14px;border-radius:14px}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-stat-v{font-size:24px}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-diag-facts{grid-template-columns:minmax(0,1fr);gap:12px}

      /* 关系图谱工作台：顶栏收成三行，控件抬到 38px，画布占满剩余高度 */
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs{height:calc(100dvh - 170px);min-height:460px;border-radius:16px}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-topbar{padding:8px 10px;gap:8px}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-brand{gap:8px}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-brand-txt{display:none}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-topbar>.dshm-gs-seg{
    order:1;flex:1 1 auto;min-width:0;height:38px;justify-content:stretch;
      }
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-topbar>.dshm-gs-seg button{flex:1 1 0;height:32px;font-size:12px;padding:0 6px}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-topbar>select.is-graph-control{
    order:2;flex:1 1 100%;max-width:none;height:38px;
    font-size:12.5px;border-radius:10px;
      }
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-domain{order:3;flex:1 1 calc(50% - 4px);min-width:0}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-search{order:4;flex:1 1 calc(50% - 4px);max-width:none;min-width:0}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-topbar .dshm-gs-field{height:38px!important;font-size:12.5px!important;border-radius:10px!important}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-topbar>.dshm-gs-seg.is-graph-control{order:5;flex:1 1 100%}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-popwrap{order:6;margin-left:auto}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-topbar>.dshm-gs-btn{order:7;height:38px}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-btn{height:38px;font-size:12px;border-radius:10px}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-btn.icon{width:38px}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-divider,:is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-themechip,:is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-spacer{display:none}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-canvas-tools{left:8px;bottom:8px;gap:6px}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-zoombar button{width:34px;height:34px;font-size:15px;border-radius:9px}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-legendbtn{min-height:34px;padding:0 12px;font-size:12px}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-rail button{width:38px;height:38px}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-mgr-thead,:is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-mgr-row{min-width:420px}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-mgr-add{padding:10px}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-mgr-foot{padding:10px 12px}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-inspector{width:100%}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-graph-canvas{height:56vh;min-height:280px}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-graph-tools{gap:8px}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-graph-tools>select{flex:1 1 100%!important;width:100%!important;max-width:none!important}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-graph-tools>input[type="search"]{flex:1 1 100%!important;width:100%!important}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-graph-tools>.dshm-nav-list{flex:1 1 100%}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-graph-tools>.dshm-graph-tools{width:100%}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-graph-tools>.dshm-btn{min-height:40px}
    }

    /* 更窄（小屏手机）：再让出一点空间，操作区只保留最必要的列 */
    @container (max-width:430px){
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab){padding:12px 12px 26px}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-h1{font-size:20px}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-card{padding:14px!important;border-radius:16px!important}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-nav-list .dshm-nav-item{height:38px;min-height:38px;padding:0 13px;font-size:12.5px}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-stats-row{grid-template-columns:repeat(2,minmax(0,1fr))}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-action-row>span:first-child,:is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-gs-actions.is-workspace .dshm-gs-action-row>span:first-child{flex-basis:100%}
      :is(.dshm-root.dshm-root,.dshm-tab.dshm-tab) .dshm-prompt-pages{grid-template-columns:minmax(0,1fr)}
    }

    /* 容器自身不能参与自己的容器查询：宿主设置页的根内边距只能借视口宽度收紧
       （手机上设置面板与视口同宽）。独立壳的根内边距本来就是 0，不受影响。 */
    @media (max-width:620px){
      .dshm-root[data-dshm-surface="dialog"]{padding:14px 14px 26px}
    }

    /* 新会话记忆询问（及同款 Modal）：手机窄屏改成底部抽屉，控件单列、按钮整行可点。
       它挂在独立 root 上（没有 .dshm-root 容器），所以只能走 @media，不能进 @container。
       手机端 web 面板可能被原生界面盖住，这个弹窗在小屏上仍必须读得清、点得到。 */
    @media (max-width:560px){
      .dshm-modal-overlay{align-items:flex-end!important;padding:0!important}
      .dshm-modal{width:100%!important;max-width:none!important;max-height:92vh!important;max-height:92dvh!important;border-radius:18px 18px 0 0!important;padding:16px 14px calc(12px + env(safe-area-inset-bottom,0px))!important}
      .dshm-modal-title{font-size:15px!important;margin:0 0 8px!important;line-height:1.35}
      .dshm-modal .dshm-modal-footer{position:sticky;bottom:0;margin-top:12px!important;padding-top:10px;background:inherit;flex-wrap:wrap}
      .dshm-modal .dshm-modal-footer>.dshm-btn{flex:1 1 0;min-height:42px;justify-content:center;font-size:14px}
      .dshm-modal .dshm-prompt-domain{width:100%!important;flex:1 1 auto!important;min-height:42px}
      .dshm-modal .dshm-prompt-card{padding:11px 12px 11px 32px!important;border-radius:12px!important;gap:2px}
      .dshm-modal .dshm-prompt-card>span:first-child{top:14px!important;left:10px!important}
      .dshm-modal .dshm-prompt-card>strong{font-size:13.5px}
      .dshm-modal .dshm-prompt-card>span:last-child{line-height:1.5}
      .dshm-modal .dshm-prompt-advanced{margin-top:12px}
      .dshm-modal .dshm-prompt-advanced summary{padding:6px 0;font-size:12.5px}
      .dshm-modal .dshm-prompt-remember{min-height:40px;align-items:center}
      .dshm-modal .dshm-prompt-scope{margin-top:10px!important;padding-top:10px!important}
      .dshm-modal .dshm-scope-form{grid-template-columns:minmax(0,1fr)!important;gap:8px!important}
      .dshm-modal .dshm-scope-field input{height:38px!important;font-size:13px!important}
      .dshm-modal select,.dshm-modal input[type=text],.dshm-modal input:not([type]){max-width:100%!important}
    }
    @media (max-width:560px) and (max-height:680px){
      .dshm-modal{max-height:96vh!important;max-height:96dvh!important}
      .dshm-modal .dshm-prompt-card>span:last-child{display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
    }
    `

    async function rpc(ctx, endpoint, payload = {}) {
      const res = await ctx.connection.rpc.call('/dsh-memu-memory', endpoint, payload)
      if (!res || res.ok !== true) throw Object.assign(new Error(res?.error?.message || `rpc ${endpoint} failed`), { code: res?.error?.code })
      return res.value
    }

    /**
     * Opens the standalone page.
     *
     * The environment decides how, because two of the three ways are commonly
     * blocked: `window.open` (popup blocker) and `<a target="_blank">` (host or
     * browser policy). Navigating *this* tab always works but unloads DSH, and
     * coming back rebuilds the app from scratch — that "forced refresh" is what
     * we had before. So the fallback is an in-app overlay instead.
     *
     * Note `window.open(..., 'noopener')` returns null even on success, which is
     * why the blocked check must not pass that flag.
     */
    function openWebUiPage(page = null, { libraryId = null } = {}) {
      // libraryId 走 query：SettingsPage 的 standalone 分支从 search 里取 browseLibId，
      // 跳进去就停在出错记忆所在的库；hash 只决定落到哪个页面。
      // 宿主主题随 URL 带过去，独立壳首帧就按当前深浅色绘制，避免 dark 下闪白。
      const params = new URLSearchParams()
      if (libraryId) params.set('libraryId', libraryId)
      let dark = false
      try { dark = document.body?.hasAttribute('data-ds-dark-theme') || document.documentElement?.dataset?.theme === 'dark' } catch {}
      params.set('theme', dark ? 'dark' : 'light')
      const query = '?' + params.toString()
      let url = '/dsh-memu-memory/ui' + query + '#/settings/' + (page || 'memories')
      try { url = new URL(url, window.location.href).toString() } catch {}
      let win = null
      try { win = window.open(url, '_blank') } catch { win = null }
      if (win) {
        // Keep the opener reference: the page's "返回 DSH" button closes this tab
        // and focuses the app. Same origin, so nothing crosses a trust boundary.
        try { win.focus() } catch {}
        return 'tab'
      }
      try {
        toggleWebUiOverlay(url)
        return 'overlay'
      } catch {
        return 'blocked'
      }
    }

    /** The same page in an iframe over the app: no new window, no unload. */
    function toggleWebUiOverlay(url) {
      const ATTR = 'data-dsh-memu-memory-webui'
      const existing = document.querySelector(`[${ATTR}]`)
      if (existing) {
        if (typeof existing.__close === 'function') existing.__close()
        else existing.remove()
        return
      }
      // The host's own scrollbar sits at the viewport edge, outside any fixed
      // overlay, and shows up as a dark strip on the right. Freeze the host while
      // the panel is open and restore both scroll containers on close.
      const html = document.documentElement || null
      const body = document.body || null
      const previous = {
        html: html?.style?.overflow ?? '',
        body: body?.style?.overflow ?? '',
      }
      if (html?.style) html.style.overflow = 'hidden'
      if (body?.style) body.style.overflow = 'hidden'

      const wrap = document.createElement('div')
      wrap.setAttribute(ATTR, '')
      wrap.style.cssText = [
        'position:fixed', 'inset:0', 'z-index:2147483000', 'display:flex',
        'align-items:center', 'justify-content:center', 'padding:24px',
        // No backdrop-filter on this full-viewport wrapper. Behind it sits the
        // whole host app; with a maximized window every repaint inside the
        // iframe made WebView2 re-blur that backdrop and the panel flickered or
        // lost tiles. A plain dim is cheap and looks the same at 55% black.
        'background:rgba(6,8,12,.6)',
      ].join(';')

      const frame = document.createElement('iframe')
      frame.src = url
      frame.title = 'MemU WebUI'
      // No max-width: the page should fill the overlay's content box. The old
      // 1600px cap left a dark band on wide windows.
      frame.style.cssText = [
        'width:100%', 'height:100%', 'border:0',
        // Opaque, theme-aware: a transparent frame let the host show through
        // while the embedded page painted, which read as flashing at fullscreen.
        'border-radius:16px', 'background:var(--dsw-alias-bg-base, #f4f5f9)',
        'box-shadow:0 30px 80px -30px rgba(0,0,0,.85)',
      ].join(';')

      const closeOverlay = () => {
        try { document.removeEventListener('keydown', onKey) } catch {}
        try { window.removeEventListener('message', onMessage) } catch {}
        try { wrap.remove() } catch {}
        if (html?.style) html.style.overflow = previous.html
        if (body?.style) body.style.overflow = previous.body
      }
      wrap.__close = closeOverlay
      const onKey = (event) => { if (event.key === 'Escape') closeOverlay() }
      // The close control lives inside the page (next to 刷新), because a floating
      // one sat outside the panel and did not read as part of it.
      const onMessage = (event) => {
        if (event.origin !== window.location.origin) return
        if (!event.data || event.data.type !== 'dsh-memu-memory-webui-close') return
        closeOverlay()
      }
      document.addEventListener('keydown', onKey)
      window.addEventListener('message', onMessage)
      // Clicking the dimmed margin outside the panel also closes it.
      wrap.addEventListener('click', (event) => { if (event.target === wrap) closeOverlay() })

      wrap.appendChild(frame)
      document.body.appendChild(wrap)
    }

    function useRpc(ctx) {
      return React.useCallback((endpoint, payload) => rpc(ctx, endpoint, payload), [ctx])
    }

    function useCurrentSession(ctx) {
      const source = React.useMemo(() => {
        // 精简/移动端宿主未注入 sidebarRight/uiSession 时，Cordis 代理裸属性访问会抛
        // cannot get property without inject：全部包进 try/catch 且只优先走 ctx.get。
        const probe = (name) => {
          try { return ctx.get?.(name) } catch { return null }
        }
        const sr = probe('sidebarRight')
        if (sr?.mounted?.getSnapshot) {
          return { subscribe: sr.mounted.subscribe.bind(sr.mounted), get: sr.mounted.getSnapshot.bind(sr.mounted) }
        }
        const ui = probe('uiSession')
        const cur = ui?.adapter?.current
        if (cur?.getSnapshot) {
          return { subscribe: typeof cur.subscribe === 'function' ? cur.subscribe.bind(cur) : function () { return function () {} }, get: function () { return cur.getSnapshot()?.key } }
        }
        return null
      }, [ctx])
      return React.useSyncExternalStore(
        source?.subscribe || (() => () => {}),
        source?.get || (() => undefined),
        source?.get || (() => undefined),
      )
    }

    function useSessionList(ctx) {
      const store = ctx.sessions?.list
      const subscribe = React.useMemo(() => (store?.subscribe ? store.subscribe.bind(store) : () => () => {}), [store])
      const getSnapshot = React.useMemo(() => (store?.getSnapshot ? store.getSnapshot.bind(store) : () => EMPTY_SESSIONS), [store])
      return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
    }

    // Tiny stroke glyphs for the settings rail. Inline SVG keeps the plugin
    // dependency-free and inherits currentColor, so the theme drives it.
    function glyph(paths) {
      return function Glyph({ size = 16 }) {
        return h('svg', {
          width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
          stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
          'aria-hidden': true,
        }, paths.map((d, i) => h('path', { key: i, d })))
      }
    }
    const GlyphGauge = glyph(['M4 18a8 8 0 1 1 16 0', 'M12 15l4-5'])
    const GlyphSliders = glyph(['M4 8h16', 'M4 16h16', 'M9 5v6', 'M15 13v6'])
    const GlyphFolder = glyph(['M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z'])
    const GlyphStack = glyph(['M12 3l9 5-9 5-9-5 9-5z', 'M3 13l9 5 9-5', 'M3 17l9 5 9-5'])
    const GlyphSearch = glyph(['M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z', 'M21 21l-4.3-4.3'])
    const GlyphGlobe = glyph(['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', 'M3 12h18', 'M12 3a14 14 0 0 1 0 18', 'M12 3a14 14 0 0 0 0 18'])
    const GlyphText = glyph(['M5 6h14', 'M5 11h14', 'M5 16h9'])
    const GlyphLayers = glyph(['M12 3l9 5-9 5-9-5 9-5z', 'M3 13l9 5 9-5'])
    const GlyphChart = glyph(['M4 19V5', 'M4 19h16', 'M8 15v-4', 'M12 15V8', 'M16 15v-6'])
    const GlyphQuestion = glyph(['M9.1 9a3 3 0 0 1 5.8 1c0 2-3 2.4-3 4', 'M12 17.5h.01'])
    const GlyphImage = glyph(['M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z', 'M8 7h.01', 'M21 15l-5-5L5 21'])
    const GlyphChevron = glyph(['M6 9l6 6 6-6'])

    // Thirty daily bars, written by hand: the bundle purity gate refuses absolute
    // imports, and a chart this small does not need a library. Zero days still draw
    // a faint 1px mark — a gap in the row reads as missing data, not as a quiet day.
    function ActivityBars({ days, label, emptyLabel }) {
      // The viewBox is wider than tall so the chart fills a desktop card without
      // becoming a 300px-tall band: SVG scales with its width, and a 320-wide box
      // stretched to a 1100px card is exactly how the first version looked empty.
      const width = 720
      const height = 112
      const pad = 10
      const base = height - 18
      const slot = (width - pad * 2) / Math.max(1, days.length)
      const max = Math.max(0, ...days.map((day) => Number(day.injected) || 0))
      return h('svg', {
        className: 'dshm-chart',
        viewBox: `0 0 ${width} ${height}`,
        role: 'img',
        'aria-label': label,
      },
      h('line', { x1: pad, y1: base, x2: width - pad, y2: base, stroke: 'currentColor', strokeWidth: 1, opacity: 0.16 }),
      max === 0 && emptyLabel
        ? h('text', { x: width / 2, y: base - 16, textAnchor: 'middle', fontSize: 11, fill: 'currentColor', opacity: 0.7 }, emptyLabel)
        : null,
      days.map((day, i) => {
        const count = Number(day.injected) || 0
        const bar = max === 0 ? 0 : Math.round((count / max) * (base - pad))
        return h('rect', {
          key: day.date,
          x: pad + i * slot + slot * 0.16,
          y: base - Math.max(count > 0 ? 3 : 1, bar),
          width: Math.max(2, slot * 0.68),
          height: Math.max(count > 0 ? 3 : 1, bar),
          rx: 1.6,
          fill: 'var(--dsw-alias-brand-primary, #2563eb)',
          opacity: count > 0 ? 0.9 : 0.16,
        }, h('title', null, `${day.date} · ${count}`))
      }))
    }

    // One point per memory: x = days since written, y = times injected. The cloud
    // hugging the bottom-right is the archive shortlist — plenty of time, no use.
    function HitScatter({ points, label }) {
      const width = 720
      const height = 200
      const pad = 16
      const maxAge = Math.max(1, ...points.map((p) => Number(p.ageDays) || 0))
      const maxInject = Math.max(1, ...points.map((p) => Number(p.injectCount) || 0))
      const x = (age) => pad + ((Number(age) || 0) / maxAge) * (width - pad * 2)
      const y = (count) => height - pad - ((Number(count) || 0) / maxInject) * (height - pad * 2)
      return h('svg', {
        className: 'dshm-chart',
        viewBox: `0 0 ${width} ${height}`,
        role: 'img',
        'aria-label': label,
      },
      h('line', { x1: pad, y1: height - pad, x2: width - pad, y2: height - pad, stroke: 'currentColor', strokeWidth: 1, opacity: 0.16 }),
      h('line', { x1: pad, y1: pad, x2: pad, y2: height - pad, stroke: 'currentColor', strokeWidth: 1, opacity: 0.16 }),
      // Bare numbers, no translated words: the axes are "days since written" and
      // "times injected", and both extremes are enough to read the cloud.
      h('text', { x: width - pad, y: height - 4, textAnchor: 'end', fontSize: 10, fill: 'currentColor', opacity: 0.55 }, `${maxAge}d`),
      h('text', { x: pad + 5, y: pad + 4, fontSize: 10, fill: 'currentColor', opacity: 0.55 }, String(maxInject)),
      h('text', { x: pad + 5, y: height - pad - 5, fontSize: 10, fill: 'currentColor', opacity: 0.55 }, '0'),
      points.map((point) => h('circle', {
        key: point.id,
        cx: Math.round(x(point.ageDays) * 10) / 10,
        cy: Math.round(y(point.injectCount) * 10) / 10,
        r: 3.4,
        fill: 'var(--dsw-alias-brand-primary, #2563eb)',
        opacity: Number(point.injectCount) > 0 ? 0.85 : 0.4,
      }, h('title', null, `${point.title || point.id} · ${point.ageDays ?? '?'}d · ${point.injectCount}`))))
    }

    function Section({ title, children, right, desc, icon: Icon, delay = 0 }) {
      return h('section', {
        className: 'dshm-card dshm-rise',
        style: { ...S.section, '--d': delay },
      },
      h('div', { className: 'dshm-card-head' },
        Icon ? h('div', { className: 'dshm-card-ico' }, h(Icon, { size: 16 })) : null,
        h('div', { style: { minWidth: 0, flex: 1 } },
          h('h2', { className: 'dshm-card-title', style: S.h2 }, title),
          desc ? h('div', { className: 'dshm-card-sub', style: S.secDesc }, desc) : null),
        right ? h('div', { className: 'dshm-card-actions' }, right) : null),
      h('div', { style: { marginTop: 12 } }, children))
    }

    function Empty({ children }) {
      return h('div', { style: S.empty }, children)
    }

    // 0..1 strength meter used by the memory browser's decay column.
    function Bar({ value, title }) {
      const pct = Math.round(Math.max(0, Math.min(1, Number(value) || 0)) * 100)
      return h('div', { style: S.bar, title: title || `${pct}%` },
        h('div', { style: { ...S.barFill, width: `${pct}%` } }))
    }

    function Button({ children, onClick, disabled, primary, style, title, className = '', type = 'button', 'aria-pressed': ariaPressed }) {
      return h('button', {
        type,
        className: ['dshm-btn', className].filter(Boolean).join(' '),
        // Without this the prop never reaches the node, and every hover hint on
        // the surface silently stops working.
        title,
        'aria-pressed': ariaPressed,
        style: { ...S.btn, ...(primary ? S.primary : {}), ...(style || {}), opacity: disabled ? 0.5 : 1 },
        onClick,
        disabled,
      }, children)
    }

    function fieldHasButton(children) {
      for (const child of Array.isArray(children) ? children : [children]) {
        if (!child || typeof child !== 'object') continue
        if (child.type === Button || child.type === Toggle || child.type === 'button') return true
        if (child.props && fieldHasButton(child.props.children)) return true
      }
      return false
    }

    function Field({ label, children, hint, controlOnly = false }) {
      // 类名只服务于窄屏样式：宽屏行内布局仍由 S.row 的内联样式决定，
      // 窄屏时 CSS 才能把「标签 + 控件」翻成上下两行（内联样式无法被覆盖）。
      // 含按钮/开关的行不用 <label> 包裹：否则点击整行标签都会触发控件，
      // 把按钮的点击热区放大到整行。
      const tag = controlOnly || fieldHasButton(children) ? 'div' : 'label'
      return h(tag, { className: 'dshm-field', style: S.row },
        h('span', { className: 'dshm-field-label', style: S.label }, label),
        children,
        hint ? h('span', { style: S.muted }, hint) : null)
    }

    // A session-level switch sitting in a tight row. Field is wrong here: its
    // label reserves a 132px column, so side-by-side Fields push each control
    // away from its own text and it reads as the neighbour's switch. Keep the
    // switch and the words in one pill so the pairing cannot be misread.
    function CheckRow({ label, checked, disabled, title, onChange }) {
      return h('span', {
        title: title || '',
        style: {
          display: 'inline-flex', alignItems: 'center', gap: 7,
          padding: '3px 10px 3px 6px', borderRadius: 999,
          border: `1px solid ${V.borderSoft}`,
          fontSize: 12, color: V.textDim, whiteSpace: 'nowrap',
          opacity: disabled ? 0.55 : 1,
        },
      },
      h(Toggle, { checked: checked === true, disabled: disabled === true, label, title, onChange }),
      h('span', null, label))
    }

    // Accessible switch used by the folder list. Native checkbox input is avoided
    // because the settings pane's dark theme makes an unstyled checkbox vanish.
    function Toggle({ checked, onChange, disabled, label, title }) {
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': checked === true,
        'aria-label': label,
        title: title || label,
        className: 'dshm-toggle',
        disabled,
        onClick: () => onChange(!checked),
        style: {
          width: 42, height: 24, padding: 0, position: 'relative', flexShrink: 0,
          borderRadius: 999, border: `1px solid ${checked ? V.accent : V.borderSoft}`,
          background: checked ? V.accent : 'transparent',
          cursor: disabled ? 'default' : 'pointer',
          opacity: disabled ? 0.55 : 1,
          transition: 'background .15s ease, border-color .15s ease',
        },
      }, h('span', {
        style: {
          position: 'absolute', top: 2, left: checked ? 20 : 2,
          width: 18, height: 18, borderRadius: '50%',
          background: checked ? 'var(--dsw-alias-brand-text, #fff)' : V.textDim,
          transition: 'left .15s ease',
        },
      }))
    }

    // The stored enums stay English (they are data, and they go into prompts and
    // exports); only the display flips with the host language.
    const LAYER_LABELS = { long_term: 'layerLongTerm', anchor: 'layerAnchor', must_remember: 'layerMustRemember', short_term: 'layerShortTerm' }
    const STATUS_LABELS = { active: 'stActive', archived: 'stArchived', suppressed: 'stSuppressed', superseded: 'stSuperseded', pending_review: 'stPendingReview', expired: 'stExpired' }
    const DISCLOSURE_LABELS = { can_tell: 'discCanTell', only_if_asked: 'discOnlyIfAsked', never_say: 'discNeverSay' }
    const OWNER_LABELS = { me: 'ownerMe', us: 'ownerUs', about_user: 'ownerAboutUser', about_project: 'ownerAboutProject' }
    const VISIBILITY_LABELS = { shared: 'visShared', secret: 'visSecret' }
    // Provenance. `inferred` is the default and the least interesting value, but it is
    // still shown in the browser: the whole failure mode this label exists for is a
    // memory quietly claiming to be a quote.
    const SOURCE_LABELS = { user_said: 'sourceUserSaid', inferred: 'sourceInferred', imagined: 'sourceImagined', told: 'sourceTold' }
    const DOMAIN_LABELS = { general: 'dmGeneral', coding: 'dmCoding', rp: 'dmRp', mixed: 'dmMixed', universal: 'dmUniversal', personal: 'dmPersonal', other: 'dmOther', unknown: 'dmUnknown' }
    // suggestEntityMerges 的三种理由；新增理由必须同时加键，否则界面只显示英文原词。
    const MERGE_REASON_LABEL_KEYS = { containment: 'mergeReasonContainment', 'edit-distance': 'mergeReasonDistance', 'name-core': 'mergeReasonNameCore' }
    const INJECT_LABELS = { smart: 'modeSmart', 'anchor-only': 'modeAnchor', 'per-turn': 'modePerTurn', off: 'modeOff' }

    // Unknown values fall through verbatim: a newer host enum must stay readable
    // even when this build has no label for it yet.
    function enumText(t, map, value) {
      const key = map[value]
      return key ? t(key) : String(value ?? '')
    }

    function domainText(t, value) {
      const raw = String(value ?? 'unknown')
      if (raw.startsWith('project:')) return `${t('dmProjectPrefix')}${raw.slice('project:'.length)}`
      return enumText(t, DOMAIN_LABELS, raw)
    }

    // 情绪构成：四轴按固定顺序完整输出（喜/怒/哀/惧），不截断、不重排。
    // 只显示 top-2 会让“喜0.6/哀0.4”看起来像只有两种情绪，而构成本来就是四维；
    // 同理，阈值过滤会把小分量的轴吞掉，看不出“四轴各是多少”。
    // 四轴固定且术语极短，就地映射，不为四个轴各加一个 i18n key。
    const EMOTION_TAG_LABELS = { joy: '喜', anger: '怒', sorrow: '哀', fear: '惧' }
    function emotionTagText(emotion) {
      if (!emotion || typeof emotion !== 'object') return ''
      const axes = Object.entries(EMOTION_TAG_LABELS)
        .map(([axis, label]) => ({ label, share: Number(emotion[axis]) || 0 }))
      if (!axes.some((item) => item.share > 0)) return ''
      return axes.map((item) => `${item.label}${item.share.toFixed(2)}`).join('/')
    }

    const EMOTION_SOURCE_LABELS = {
      model: 'emotionSourceModel',
      session: 'emotionSourceSession',
      content: 'emotionSourceContent',
      unknown: 'emotionSourceUnknown',
    }
    // Read-only affect metadata. Old entries have no arousal/dominance at all; do
    // not infer them from valence, and do not show a lone source line.
    function emotionMetaText(entry, t) {
      const arousal = typeof entry?.arousal === 'number' && Number.isFinite(entry.arousal) ? entry.arousal : null
      const dominance = typeof entry?.dominance === 'number' && Number.isFinite(entry.dominance) ? entry.dominance : null
      if (arousal === null && dominance === null) return ''
      const parts = []
      if (arousal !== null) parts.push(`${t('arousalLabel')} ${arousal.toFixed(1)}`)
      if (dominance !== null) parts.push(`${t('dominanceLabel')} ${dominance > 0 ? '+' : ''}${dominance.toFixed(1)}`)
      if (entry?.emotionSource) {
        parts.push(`${t('emotionSourceLabel')} ${t(EMOTION_SOURCE_LABELS[entry.emotionSource] || 'emotionSourceUnknown')}`)
      }
      return parts.join(' · ')
    }

    // Tags are labels, not decoration — except when the label is a warning. A memory
    // marked "never say out loud" has to look different from one that can be said,
    // otherwise the badge is just more grey text to skim past.
    const TAG_TONES = {
      warn: { color: V.warn, background: 'color-mix(in srgb, currentColor 12%, transparent)' },
      danger: { color: V.danger, background: 'color-mix(in srgb, currentColor 12%, transparent)' },
      info: { color: V.accent, background: V.accentSoft },
    }

    function Tag({ children, tone, title, style }) {
      const base = tone && TAG_TONES[tone] ? { ...S.tag, ...TAG_TONES[tone] } : S.tag
      // style 由调用方收紧（如提醒行里允许药丸截断），只在基础样式之上叠加。
      return h('span', { style: style ? { ...base, ...style } : base, title }, children)
    }

    // 活动日志行的三档状态。失败 = ok=false 或 level=error；level=warn 而 ok 不为 false
    // 是「降级」（向量未激活、自动关联跳过），不能跟失败同色——真失败会被降级噪声淹没。
    // 只看 level==='error' 会漏：整理超时记的是 warn + ok=false（application/consolidation-execution-service.js 的超时路径）。
    function logRowState(row) {
      if (!row || typeof row !== 'object') return null
      if (row.ok === false || row.level === 'error') return 'failed'
      if (row.level === 'warn') return 'degraded'
      return null
    }
    function logRowClass(row) {
      const state = logRowState(row)
      return state ? `dshm-logrow is-${state}` : 'dshm-logrow'
    }
    function logMessageClass(row) {
      return logRowState(row) === 'failed' ? 'dshm-logmsg' : undefined
    }

    // The host lists untitled sessions (renamed title events are async), so fall
    // back to a short id rather than the full `session-…` string in the picker.
    function sessionLabel(s) {
      return s.title || `…${String(s.id || '').slice(-8)}`
    }

    function Modal({ title, children, onClose, footer, className = '' }) {
      // Dialog semantics are what let a theme plugin recognise this as a prompt: its
      // card fill is pinned opaque for `[role=dialog][aria-modal=true]`, while page
      // ground (--dsw-alias-bg-base) is left translucent by design. `aria-label`
      // rather than `aria-labelledby`, which that exemption excludes on purpose to
      // tell prompts apart from the settings panel.
      // 类名只服务于窄屏：宽屏尺寸仍由内联样式给定，手机端由 UI_CSS 里的
      // @media (max-width:560px) 覆盖成底部抽屉（内联样式无法被媒体查询改写）。
      return h('div', { className: 'dshm-modal-overlay', style: S.overlay, onClick: (e) => { if (e.target === e.currentTarget) onClose?.() } },
        h('div', { className: ['dshm-modal', className].filter(Boolean).join(' '), style: S.modal, role: 'dialog', 'aria-modal': 'true', 'aria-label': typeof title === 'string' ? title : undefined },
          h('h3', { className: 'dshm-modal-title', style: { margin: '0 0 10px', fontSize: 16 } }, title),
          children,
          h('div', { className: 'dshm-modal-footer', style: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 } }, footer || null)))
    }

    const REACT_MAJOR = Number.parseInt(String(React?.version || '18').split('.')[0], 10) || 18
    const INERT_ATTR = REACT_MAJOR >= 19 ? true : ''

    function CommaListInput({ values = [], onChange, placeholder = '', style, className, maxItems = 20, dedupe = true, validateItem = null }) {
      const normalized = Array.isArray(values) ? values : []
      const [text, setText] = React.useState(() => normalized.join(', '))
      const focused = React.useRef(false)
      const key = JSON.stringify(normalized)
      React.useEffect(() => {
        if (!focused.current) setText(normalized.join(', '))
      }, [key])
      return h('input', {
        ...(className ? { className } : {}),
        ...(style ? { style } : {}),
        type: 'text',
        value: text,
        ...(placeholder ? { placeholder } : {}),
        onFocus: () => { focused.current = true },
        onBlur: () => {
          focused.current = false
          setText(normalized.join(', '))
        },
        onChange: (event) => {
          const raw = event?.target?.value ?? ''
          setText(raw)
          const parsed = String(raw).split(',').map((item) => item.trim()).filter(Boolean)
          const next = dedupe ? [...new Set(parsed)] : parsed
          if (next.length <= maxItems && (!validateItem || next.every(validateItem))) {
            onChange(next)
          }
        },
      })
    }

    let mediaGallerySequence = 0
    function MemoryAttachments({ items, t, initialOpen = false }) {
      const [open, setOpen] = React.useState(initialOpen)
      const [mounted, setMounted] = React.useState(initialOpen)
      const [failed, setFailed] = React.useState({})
      const regionId = React.useRef(null)
      if (!regionId.current) regionId.current = 'dshm-media-' + (++mediaGallerySequence)
      if (!items?.length) return null
      return h('div', { className: 'dshm-media' + (open ? ' is-open' : '') },
        h('button', { type: 'button', className: 'dshm-media-toggle', 'aria-expanded': open,
          'aria-controls': regionId.current, title: t(open ? 'collapseImages' : 'expandImages'),
          onClick: () => { setMounted(true); setOpen(value => !value) } },
        h(GlyphImage), h('span', null, t('attachmentsLabel')),
        h('span', { className: 'dshm-media-count' }, items.length),
        h('span', { className: 'dshm-media-chevron' }, h(GlyphChevron, { size: 14 }))),
        h('div', { id: regionId.current, className: 'dshm-media-region', 'aria-hidden': !open, inert: open ? undefined : INERT_ATTR },
          h('div', { className: 'dshm-media-clip' },
            mounted ? h('div', { className: 'dshm-media-grid' }, items.map(item => h('figure', { key: item.sha256 },
              h('div', { className: 'dshm-media-frame' },
                item.url && !item.hidden && !item.missing && !failed[item.sha256]
                  ? h('img', { src: item.url, loading: 'lazy', alt: item.caption || '', onError: () => setFailed(previous => ({ ...previous, [item.sha256]: true })) })
                  : h('span', null, item.hidden ? t('visSecret') : t('attachmentMissing'))),
              item.hidden ? null : h('figcaption', null, item.caption || t('attachmentsLabel'))))) : null)))
    }

    function useDebouncedValue(value) {
      const [settled, setSettled] = React.useState(value)
      React.useEffect(() => {
        const timer = setTimeout(() => setSettled(value), 250)
        return () => clearTimeout(timer)
      }, [value])
      return settled
    }

    // One snapshot per query. Continuations never run until requested by the reader.
    function InboundToolsInput({ names, onChange }) {
      return h(CommaListInput, {
        className: 'dshm-inbound-tools',
        values: names || [],
        maxItems: 20,
        validateItem: (value) => /^[A-Za-z0-9_.:/-]{1,160}$/.test(value),
        onChange,
      })
    }

    const LEGACY_RUNTIME_KEEP_STORAGE = 'dsh-memu-memory:legacy-runtime-kept:'

    function formatRuntimeBytes(bytes) {
      const value = Number(bytes) || 0
      if (value >= 1048576) return `${(value / 1048576).toFixed(value >= 10485760 ? 0 : 1)} MB`
      if (value >= 1024) return `${Math.max(1, Math.round(value / 1024))} KB`
      return `${value} B`
    }

    function legacyRuntimeItemLabel(item, t) {
      if (item?.kind === 'legacy-engine') {
        return t('legacyRuntimeKindEngine').replace('{version}', String(item.version || ''))
      }
      if (item?.kind === 'legacy-uv') return t('legacyRuntimeKindUv')
      if (item?.kind === 'legacy-python') return t('legacyRuntimeKindPython')
      return String(item?.label || item?.kind || '')
    }

    function legacyRuntimeSignature(status) {
      return (Array.isArray(status?.candidates) ? status.candidates : [])
        .map(item => String(item?.id || '')).filter(Boolean).sort().join(',')
    }

    function legacyRuntimeWasKept(status) {
      try {
        const signature = legacyRuntimeSignature(status)
        return Boolean(signature) && globalThis.localStorage?.getItem(LEGACY_RUNTIME_KEEP_STORAGE + signature) === '1'
      } catch {
        return false
      }
    }

    function rememberLegacyRuntimeKept(status) {
      try {
        const signature = legacyRuntimeSignature(status)
        if (signature) globalThis.localStorage?.setItem(LEGACY_RUNTIME_KEEP_STORAGE + signature, '1')
      } catch {}
    }

    function LegacyRuntimeModal({ status, token, busy, error, onKeep, onReview, onDelete, onClose, t }) {
      if (!status?.available) return null
      return h(Modal, {
        title: t('legacyRuntimeModalTitle'),
        className: 'dshm-legacy-runtime-modal',
        onClose: () => { if (!busy) onClose() },
        footer: [
          h(Button, { key: 'keep', onClick: onKeep, disabled: busy }, t('legacyRuntimeKeep')),
          token
            ? h(Button, { key: 'confirm', onClick: onDelete, disabled: busy, style: { ...S.ghost, color: V.danger, borderColor: V.danger } }, t('legacyRuntimeDelete'))
            : h(Button, { key: 'preview', onClick: onReview, disabled: busy, style: { ...S.ghost, color: V.accent, borderColor: V.accent } }, t('legacyRuntimeReview')),
        ],
      },
      h('div', { style: { lineHeight: 1.6 } }, t('legacyRuntimeHint')),
      h('div', { style: { ...S.muted, marginTop: 6 } },
        `${status.candidates?.length || 0} · ${formatRuntimeBytes(status.totalBytes || 0)}`),
      token
        ? h('div', { style: { marginTop: 10 } },
          h('div', { style: { color: V.warn, fontSize: 13 } },
            t('legacyRuntimeConfirmHint').replace('{count}', String(status.candidates?.length || 0))),
          h('ul', { style: { margin: '6px 0 0', paddingLeft: 18, ...S.muted } },
            (status.candidates || []).map(item => h('li', { key: item.id }, `${legacyRuntimeItemLabel(item, t)} · ${formatRuntimeBytes(item.bytes)}`))))
        : null,
      error ? h('div', { style: { color: V.danger, fontSize: 12, marginTop: 8 } }, error) : null)
    }

    // Mounted on the DSH main shell (not inside WebUI), so an upgraded install
    // tells the user about leftover uv / Python runtimes without requiring a
    // trip to the settings page. Keep is remembered per candidate set in this
    // browser profile; a newly appearing legacy directory prompts again.
    function LegacyRuntimeGate({ ctx, t, onOpenChange }) {
      const call = useRpc(ctx)
      const [status, setStatus] = React.useState(null)
      const [token, setToken] = React.useState('')
      const [open, setOpen] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')

      React.useEffect(() => {
        onOpenChange?.(open)
      }, [open, onOpenChange])

      React.useEffect(() => {
        let cancelled = false
        void (async () => {
          try {
            const next = await call('getLegacyRuntimeCleanup', {})
            if (cancelled) return
            setStatus(next)
            if (next?.available && !legacyRuntimeWasKept(next)) setOpen(true)
          } catch (e) {
            if (!cancelled) setError(String(e?.message || e))
          }
        })()
        return () => { cancelled = true }
      }, [call])

      const keep = () => {
        rememberLegacyRuntimeKept(status)
        setToken('')
        setOpen(false)
      }
      const close = () => {
        setToken('')
        setError('')
        setOpen(false)
      }
      const review = async () => {
        setBusy(true)
        setError('')
        try {
          const result = await call('removeLegacyRuntime', {})
          const candidates = Array.isArray(result?.candidates) ? result.candidates : status?.candidates || []
          if (!result?.token || candidates.length === 0) {
            setStatus({ ...(status || {}), available: false, candidates: [] })
            setOpen(false)
            return
          }
          setStatus({ ...(status || {}), ...result, available: true, candidates })
          setToken(result.token)
        } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
      }
      const remove = async () => {
        if (!token) return
        setBusy(true)
        setError('')
        try {
          const result = await call('removeLegacyRuntime', { confirmed: true, token })
          if (result?.ok === false) {
            throw new Error((result.failed || []).map(item => item.error).filter(Boolean).join('; ') || t('legacyRuntimeDelete'))
          }
          const remaining = Array.isArray(result?.remaining) ? result.remaining : []
          setStatus({
            ...(status || {}),
            available: remaining.length > 0,
            candidates: remaining,
            totalBytes: Number(result?.totalBytes) || 0,
          })
          setToken('')
          setOpen(false)
        } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
      }

      if (!open) return null
      return h(LegacyRuntimeModal, {
        status, token, busy, error, t,
        onKeep: keep,
        onClose: close,
        onReview: review,
        onDelete: remove,
      })
    }

    // Library selectors previously showed the whole absolute scope path, which made
    // every option a long, nearly identical line. Keep the folder leaf as context and
    // disambiguate same-looking names with a short id suffix only when needed.
    function libraryBaseLabel(lib) {
      const name = String(lib?.name || lib?.id || '')
      const leaf = String(lib?.scopeKey || '').split(/[\\/]/).filter(Boolean).pop() || ''
      return leaf && leaf.toLowerCase() !== name.toLowerCase() ? `${name} · ${leaf}` : name
    }
    function libraryOptionLabel(lib, libraries = []) {
      const base = libraryBaseLabel(lib)
      const duplicated = (Array.isArray(libraries) ? libraries : []).filter((item) => libraryBaseLabel(item) === base).length > 1
      return duplicated ? `${base} · ${String(lib?.id || '').slice(-4)}` : base
    }

    // 域隔离的一句话提示：口径 + 同域库 + 无域旧记忆。条数只说本库，跨库的由共享库列表体现。
    function domainScopeText(t, scope) {
      const parts = []
      if (scope.isolated) {
        parts.push(scope.sharedLibraries?.length
          ? t('domainScopeIsolatedShared').replace('{domain}', String(scope.domain || 'general')).replace('{libs}', scope.sharedLibraries.join('、'))
          : t('domainScopeIsolatedAlone'))
      } else {
        parts.push(t('domainScopeLibrary'))
      }
      if (scope.universalEntries) parts.push(t('domainScopeUniversal').replace('{n}', String(scope.universalEntries)))
      return parts.join(' · ')
    }

    function ContextScope({ binding, sessionId, call, t, onChanged }) {
      const [notice, setNotice] = React.useState('')
      const mounted = React.useRef(true)
      const pending = React.useRef(false)
      React.useEffect(() => {
        mounted.current = true
        return () => { mounted.current = false }
      }, [])
      React.useEffect(() => {
        if (!notice) return undefined
        const timer = setTimeout(() => setNotice(''), 2600)
        return () => clearTimeout(timer)
      }, [notice])
      if (!binding) return null
      return h('details', { className: 'dshm-scope' },
        h('summary', null, t('contextScope')),
        h('form', {
          className: 'dshm-scope-form',
          onSubmit: async event => {
            event.preventDefault()
            if (!mounted.current || pending.current) return
            const values = new FormData(event.currentTarget)
            const context = { ...binding.memoryContext }
            for (const key of ['channelId', 'characterId', 'worldId', 'branchId']) context[key] = String(values.get(key) || '').trim()
            pending.current = true
            setNotice('')
            try {
              const saved = await call('setMemoryContext', { sessionId, context, sceneTime: binding.sceneTime || null })
              if (['channelId', 'characterId', 'worldId', 'branchId'].some(key => (saved?.memoryContext?.[key] || '') !== context[key])) {
                throw new Error(t('contextNotApplied'))
              }
              notifyMemoryWrite('context', binding.libraryId)
              if (!mounted.current) return
              const refreshed = await onChanged?.()
              if (!mounted.current) return
              if (refreshed === false) throw new Error(t('contextRefreshFailed'))
              setNotice(t('saved'))
            } catch (error) {
              if (mounted.current) setNotice(String(error.message || error))
            } finally { pending.current = false }
          },
        },
        ['channelId', 'characterId', 'worldId', 'branchId'].map(key => h('label', { key, className: 'dshm-scope-field' },
          h('span', null, t(key)),
          h('input', {
            name: key,
            defaultValue: binding.memoryContext?.[key] || '',
            'aria-label': t(key),
            maxLength: 128,
          }))),
        h('p', { className: 'dshm-scope-hint' }, t('contextScopeHint')),
        h('div', { className: 'dshm-scope-actions' },
          h(Button, { type: 'submit', primary: true }, t('contextSave')),
          notice ? h('span', { className: 'dshm-scope-note', role: 'status' }, notice) : null)))
    }

    function SessionActionsPanel({ call, libraries, refreshKey, t }) {
      const [sessions, setSessions] = React.useState([])
      const [target, setTarget] = React.useState('')
      const [library, setLibrary] = React.useState('')
      const [view, setView] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [notice, setNotice] = React.useState('')
      const [reload, setReload] = React.useState(0)
      const ownerRef = React.useRef(null)
      if (ownerRef.current?.target !== target) {
        if (ownerRef.current) ownerRef.current.alive = false
        ownerRef.current = { target, alive: true, request: 0, busy: false }
      }
      const owner = ownerRef.current
      const current = () => ownerRef.current === owner && owner.alive
      const refresh = React.useCallback(async () => {
        if (!target || !current()) return null
        const request = ++owner.request
        const value = await call('getSidebarState', { sessionId: target })
        if (!current() || owner.request !== request) return null
        setView({ target, value })
        return value
      }, [call, target])
      React.useEffect(() => {
        owner.alive = true
        return () => { owner.alive = false; owner.request++ }
      }, [target])
      React.useEffect(() => {
        let alive = true
        void call('listSessions', { limit: 200 }).then(value => { if (alive) setSessions(value?.sessions || []) })
          .catch(error => { if (alive) setNotice(String(error?.message || error)) })
        return () => { alive = false }
      }, [call, reload])
      React.useEffect(() => {
        void refresh().catch(error => { if (current()) setNotice(String(error?.message || error)) })
      }, [refresh, refreshKey, reload])
      React.useEffect(() => {
        if (!notice) return undefined
        const timer = setTimeout(() => setNotice(''), 2600)
        return () => clearTimeout(timer)
      }, [notice])
      const data = view?.target === target ? view.value : null
      const row = sessions.find(item => item.id === target)
      const chosenLibrary = library || data?.binding?.libraryId || libraries[0]?.id || ''
      const act = async (method, payload, message, expected) => {
        if (!target || !current() || owner.busy) return
        owner.busy = true; setBusy(true)
        try {
          const result = await call(method, { sessionId: target, ...payload })
          if (method === 'generatePrivate' && result?.ok !== true && result?.error) throw new Error(String(result.error))
          notifyMemoryWrite(method === 'generatePrivate' ? 'memory' : 'context', data?.binding?.libraryId || chosenLibrary)
          if (!current()) return
          const next = await refresh()
          if (next && expected && !expected(next)) throw new Error(t('scopeNotApplied'))
          if (current()) setNotice(method === 'generatePrivate' ? t('sessionActionsOrganizing') : message)
        } catch (error) { if (current()) setNotice(String(error?.message || error)) }
        finally { owner.busy = false; if (current()) setBusy(false) }
      }
      return h(Section, { title: t('sessionActions'), desc: t('sessionActionsHint') },
        h('div', { className: 'dshm-session-form' },
        h('div', { className: 'dshm-session-row' },
          h('label', { className: 'dshm-scope-field' }, t('sessionActionsPick'),
            h('select', { className: 'dshm-setting-input', value: target, 'aria-label': t('sessionActionsPick'),
              onChange: event => { setTarget(event.target.value); setLibrary(''); setBusy(false); setNotice('') } },
            h('option', { value: '' }, t('sessionActionsPick')), sessions.map(item => h('option', { key: item.id, value: item.id }, sessionLabel(item))))),
          h(Button, { title: t('refresh'), onClick: () => setReload(value => value + 1) }, t('refresh'))),
        notice ? h('p', { className: 'dshm-scope-note', role: 'status' }, notice) : null,
        target && !data ? h(Empty, null, t('loading')) : null,
        data ? h(React.Fragment, null,
          h('div', { className: 'dshm-session-row' },
          h('label', { className: 'dshm-scope-field' }, t('sessionActionsLibrary'),
            h('select', { className: 'dshm-setting-input', value: chosenLibrary, 'aria-label': t('sessionActionsLibrary'), onChange: event => setLibrary(event.target.value) },
              libraries.map(item => h('option', { key: item.id, value: item.id }, libraryOptionLabel(item, libraries))))),
          h(Button, { title: data.binding || row?.cwd ? t('sessionActionsBind') : t('needsWorkspaceFirst'), disabled: busy || (!data.binding && !row?.cwd) || !chosenLibrary,
            onClick: () => void act(data.binding ? 'setLibrary' : 'initSession', { ...(!data.binding ? { cwd: row.cwd } : {}), libraryId: chosenLibrary }, t('sessionActionsBound'), next => next.binding?.libraryId === chosenLibrary) }, t('sessionActionsBind'))),
          !data.binding && !row?.cwd ? h('p', { className: 'dshm-scope-note' }, t('needsWorkspaceFirst')) : null,
          data.binding ? h(React.Fragment, null,
            h('div', { className: 'dshm-session-options' },
            ['useLibrary', 'useGlobal'].map(key => h('div', { key, className: 'dshm-session-switch' },
              h('span', null, t(key === 'useLibrary' ? 'usePrivate' : 'useGlobal')),
              h(Toggle, { label: t(key === 'useLibrary' ? 'usePrivate' : 'useGlobal'),
                checked: data.effective?.[key] ?? data.binding[key] !== false, disabled: busy || data.folder?.[key] === false,
                title: data.folder?.[key] === false ? t('folderSwitchOff') : undefined,
                onChange: value => void act('setSessionScope', { [key]: value }, t('saved'), next => next.effective?.[key] === value) }))),
            h('label', { className: 'dshm-scope-field' }, t('domain'),
              h('select', { className: 'dshm-setting-input', value: data.domain || 'general', 'aria-label': t('domain'), disabled: busy,
                onChange: event => { const domain = event.target.value; void act('setDomain', { domain }, t('saved'), next => next.domain === domain) } },
              [...new Set(['general', 'rp', 'coding', 'mixed', ...(data.domains || []), data.domain].filter(Boolean))]
                .map(domain => h('option', { key: domain, value: domain }, domainText(t, domain)))))),
            data.domainScope
              ? h('div', { className: 'dshm-settings-note', style: { ...S.muted, fontSize: 11, lineHeight: 1.45, marginTop: 4 } },
                domainScopeText(t, data.domainScope))
              : null,
            h(ContextScope, { key: JSON.stringify([target, data.binding.memoryContext]), binding: data.binding, sessionId: target, call, t, onChanged: refresh }),
            h('div', { className: 'dshm-session-footer' },
              h(Button, { title: t('organize'), disabled: busy, onClick: () => void act('generatePrivate', {}, t('saved')) }, t('organize')))) : null) : null))
    }

    function useMemoryPages({ call, method, payload, rowsKey, enabled = true, refreshKey = '', firstLimit = 60, nextLimit = 300, onFailure = null }) {
      const key = JSON.stringify([method, payload, enabled, refreshKey, firstLimit])
      const [view, setView] = React.useState({ key: '', data: { [rowsKey]: [], total: 0 }, loading: false, error: '' })
      const runtime = React.useRef(null)
      const options = React.useRef(null)
      const callRef = React.useRef(call)
      callRef.current = call
      if (runtime.current?.key !== key) runtime.current = null
      options.current = { payload, onFailure }
      const read = React.useCallback(async (reset = false) => {
        if (!enabled) return
        let page = runtime.current
        if (reset) {
          page = { key, offset: 0, revision: null, rows: [], total: null, busy: false, restarts: 0, stopped: false }
          runtime.current = page
        }
        if (!page || page.key !== key || page.busy || page.stopped || page.total !== null && page.offset >= page.total) return
        page.busy = true
        const current = () => runtime.current === page && page.key === key
        setView(previous => ({ ...previous, key, loading: true, error: '', ...(reset ? { data: { [rowsKey]: [], total: 0 } } : {}) }))
        try {
          for (;;) {
            try {
              const value = await callRef.current(method, { ...options.current.payload, limit: page.offset ? nextLimit : firstLimit,
                offset: page.offset, ...(page.revision ? { snapshotRevision: page.revision } : {}) })
              if (!current()) return
              const batch = Array.isArray(value?.[rowsKey]) ? value[rowsKey] : []
              const total = Number.isFinite(value?.total) ? value.total : page.offset + batch.length
              const ids = new Set(page.rows.map(row => JSON.stringify([row.libraryId || null, row.id])))
              const overlap = batch.some(row => {
                const id = JSON.stringify([row.libraryId || null, row.id])
                if (ids.has(id)) return true
                ids.add(id)
                return false
              })
              if (overlap || page.offset && (!page.revision || value?.snapshotRevision !== page.revision || total !== page.total)
                || value?.offset !== undefined && value.offset !== page.offset
                || batch.length > (page.offset ? nextLimit : firstLimit) || page.offset + batch.length > total
                || !batch.length && page.offset < total || total > page.offset + batch.length && !value?.snapshotRevision) {
                throw new Error('MEMORY_CHANGED: inconsistent memory page')
              }
              page.rows = page.rows.concat(batch)
              page.offset += batch.length
              page.total = total
              page.revision = value?.snapshotRevision || null
              setView({ key, data: { ...value, [rowsKey]: page.rows, total }, loading: false, error: '' })
              return
            } catch (failure) {
              if (!current()) return
              if (failure?.code === 'MEMORY_CHANGED' || /MEMORY_CHANGED/.test(String(failure?.message || failure))) {
                // A duplicate is evidence of a broken snapshot, never a reason to drop a row.
                page.rows = []; page.offset = 0; page.total = null; page.revision = null
                setView({ key, data: { [rowsKey]: [], total: 0 }, loading: true, error: '' })
                if (++page.restarts <= 2) continue
                page.stopped = true
                throw new Error('MEMORY_CHANGED')
              }
              throw failure
            }
          }
        } catch (failure) {
          if (!current()) return
          page.stopped = true
          if (options.current.onFailure?.(failure)) return
          setView(previous => ({ ...previous, loading: false, error: String(failure?.message || failure) }))
        } finally { if (current()) page.busy = false }
      }, [key, enabled, method, rowsKey, firstLimit, nextLimit])
      React.useEffect(() => {
        void read(true)
        return () => { runtime.current = null }
      }, [read])
      const data = view.key === key ? view.data : { [rowsKey]: [], total: 0 }
      return { data, pageKey: key, generation: runtime.current?.restarts || 0,
        loading: enabled && (view.key !== key || view.loading), error: view.key === key ? view.error : '',
        hasMore: !view.error && (data[rowsKey]?.length || 0) < data.total,
        more: read, reload: () => read(true) }
    }

    function MemoryPageMore({ pager, loaded, t }) {
      const sentinel = React.useRef(null)
      React.useEffect(() => {
        if (!pager.hasMore || pager.loading || !sentinel.current || typeof IntersectionObserver !== 'function') return undefined
        let triggered = false
        // A replaced snapshot can leave the browser anchored at its new end.
        // Require a fresh exit/entry after a restart; the More button stays usable.
        let enteredFromOutside = !pager.generation
        const observer = new IntersectionObserver(entries => {
          if (entries.some(entry => !entry.isIntersecting)) enteredFromOutside = true
          if (!triggered && enteredFromOutside && entries.some(entry => entry.isIntersecting)) {
            triggered = true
            observer.disconnect()
            void pager.more()
          }
        }, { rootMargin: '0px' })
        observer.observe(sentinel.current)
        return () => { triggered = true; observer.disconnect() }
      }, [pager.more, pager.hasMore, pager.loading, pager.generation, loaded])
      if (pager.error) return h('div', { className: 'dshm-settings-note', role: 'alert' },
        pager.error.includes('MEMORY_CHANGED') ? t('memoryPageChanged') : pager.error,
        h(Button, { onClick: pager.reload, title: t('reload') }, t('reload')))
      if (!pager.hasMore && !pager.loading) return null
      // Never let browser scroll anchoring follow a reused end marker into a new page/snapshot.
      return h('div', { key: JSON.stringify([pager.pageKey, pager.generation, loaded]), ref: sentinel, className: 'dshm-settings-note', role: 'status' },
        h(Button, { onClick: () => { void pager.more() }, disabled: pager.loading, title: t('browseLoadMore') },
          (pager.loading ? t('loading') : t('browseLoadMore')) + ` (${loaded}/${pager.data.total})`))
    }

    const memoryPool = item => item.status === 'pending_review' ? 'review' : item.status === 'archived' ? 'archived'
      : ['suppressed', 'expired', 'superseded'].includes(item.status) || item.expiresAt && Date.parse(item.expiresAt) <= Date.now() ? 'inactive' : 'active'
    const memoryPoolStatus = pool => pool === 'archived' ? 'archived' : pool === 'review' ? 'pending_review' : undefined

    // 每张可编辑记忆卡在内部维护 draft，并使用 memo，
    // 避免单张卡输入时重渲染整个列表。
    const BrowserMemoryCard = React.memo(function BrowserMemoryCard({ file: f, t, busy, browseBusy, onSave, onArchive, onResolve, onLoadFull }) {
      const [draft, setDraft] = React.useState({})
      // 列表只带截断后的正文。第一次聚焦正文输入框时补拉全文，否则用户改一个字
      // 保存就会把尾部写丢。拉取期间输入框只读，避免在截断版上先打字。
      const [fullContent, setFullContent] = React.useState(null)
      const [loadingFull, setLoadingFull] = React.useState(false)
      const [fullLoadFailed, setFullLoadFailed] = React.useState(false)
      // 保存后版本刷新或外部窗口更新时清掉旧 draft/fullContent，避免下次保存写回旧文本。
      React.useEffect(() => {
        setDraft({})
        setFullContent(null)
        setFullLoadFailed(false)
      }, [f.id, f.updatedAt])
      const fullReady = !f.truncated || fullContent !== null
      const set = (key, value) => setDraft((prev) => ({ ...prev, [key]: value }))
      const ensureFull = async () => {
        if (!f.truncated || fullContent !== null || loadingFull) return
        setLoadingFull(true)
        setFullLoadFailed(false)
        try {
          const text = await onLoadFull(f)
          if (typeof text === 'string') { setFullContent(text); setFullLoadFailed(false) }
          else setFullLoadFailed(true)
        } catch (error) {
          setFullLoadFailed(true)
          try { console.warn('dsh-memu-memory: full body load failed', f.id, error?.message || error) } catch {}
        } finally { setLoadingFull(false) }
      }
      // 有构成就讲构成；没有就回到旧的单值标签，老条目照旧可读。
      const moodText = emotionTagText(f.emotion)
        || (typeof f.moodValence === 'number' && f.moodValence !== 0 ? f.moodValence.toFixed(2) : '')
      return h('div', { style: S.item },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center' } },
          h('div', { style: S.row },
            h(Tag, null, enumText(t, LAYER_LABELS, f.layer || 'long_term')),
            f.marginalized ? h(Tag, null, t('marginalizedTag')) : null,
            f.openLoop ? h(Tag, null, t('openLoopTag')) : null,
            // What the memory is allowed to do with itself. Hiding these in the data
            // meant the only way to notice a misfiled "never say out loud" was to
            // open the JSON.
            f.disclosure && f.disclosure !== 'can_tell'
              ? h(Tag, { tone: f.disclosure === 'never_say' ? 'warn' : 'info' }, enumText(t, DISCLOSURE_LABELS, f.disclosure))
              : null,
            f.visibility === 'secret' ? h(Tag, { tone: 'warn' }, enumText(t, VISIBILITY_LABELS, 'secret')) : null,
            // Provenance, always shown here: the browser is where you audit a memory,
            // so "where did this come from" is not an optional detail. A quote and an
            // inference read identically once injected — this tag is the difference.
            h(Tag, { tone: f.source === 'imagined' ? 'warn' : (f.source === 'user_said' ? 'info' : undefined) },
              enumText(t, SOURCE_LABELS, f.source || 'inferred')),
            f.owner === 'about_user' ? h(Tag, { tone: 'info' }, enumText(t, OWNER_LABELS, 'about_user')) : null,
            // Keep the year: a deadline sliced from offset 5 reads "10-29 14:30", which
        // is indistinguishable from a stale entry once the year turns over.
        f.expiresAt ? h(Tag, null, `${t('shortTermExpires')} ${String(f.expiresAt).slice(0, 16).replace('T', ' ')}`) : null,
            f.peak ? h(Tag, null, t('peakTag')) : null,
            // A dated memory is an appointment, not an anniversary; the tag has to
            // say which, because only one of them means "this happens every year".
            f.salientDate
              ? h(Tag, null, `${/^\d{4}-\d{2}-\d{2}$/.test(f.salientDate) ? t('dueDateTag') : t('anniversaryTag')} ${f.salientDate}`)
              : null,
            // 四轴构成放在 Tag 里；激活/掌控/来源直接可见，不再只藏在悬停提示里。
            moodText ? h(Tag, null, `${t('moodTag')} ${moodText}`) : null,
            emotionMetaText(f, t) ? h('span', { style: S.muted }, emotionMetaText(f, t)) : null,
            typeof f.accuracy === 'number' && typeof f.confidence === 'number' && f.accuracy <= 0.6 && f.accuracy < f.confidence - 0.1
      ? h(Tag, { tone: 'warn' }, `${t('accuracyTag')} ${f.accuracy}`) : null,
            h(Tag, null, enumText(t, STATUS_LABELS, f.status || 'active'))),
          h('div', { style: { display: 'flex', gap: 6, flexShrink: 0 } },
            // 待复核条目在这里就能拍板，不必绕去全局页的复核队列；
            // resolution 沿用复核草稿（缺省 replace），与全局队列同一 RPC。
            f.status === 'pending_review'
              ? h(Button, { onClick: () => onResolve(f.id, 'accept'), disabled: busy || browseBusy, primary: true }, t('accept'))
              : null,
            f.status === 'pending_review'
              ? h(Button, { onClick: () => onResolve(f.id, 'reject'), disabled: busy || browseBusy, style: S.ghost }, t('reject'))
              : null,
            fullLoadFailed && !fullReady ? h(Button, { onClick: () => { void ensureFull() }, disabled: loadingFull || busy, style: S.ghost }, t('reload')) : null,
            h(Button, { onClick: () => onSave(f.id, { ...draft, ...(fullReady ? {} : { content: undefined }) }), disabled: busy || browseBusy || !fullReady }, t('save')),
            h(Button, { onClick: () => onArchive(f.id), disabled: busy || browseBusy, style: S.ghost }, t('archive')))),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, margin: '8px 0 4px' } },
          h('span', { style: { ...S.muted, minWidth: 72 } }, t('decay')),
          h(Bar, { value: f.decay, title: `${Math.round((Number(f.decay) || 0) * 100)}%` }),
          h('span', { style: S.muted }, f.lastAccessAt
            ? `${t('accessed')}: ${String(f.lastAccessAt).slice(0, 10)}`
            : t('neverAccessed'))),
        h(MemoryAttachments, { items: f.attachments, t }),
        h('input', {
          style: { ...S.input, width: '100%', marginTop: 8 },
          value: draft.title ?? f.title ?? '', placeholder: t('name'),
          onChange: (e) => set('title', e.target.value),
        }),
        h('textarea', {
          style: { ...S.textarea, marginTop: 6, minHeight: 90 },
          value: draft.content ?? fullContent ?? f.content ?? '',
          readOnly: loadingFull || !fullReady,
          title: loadingFull ? t('browseLoadingFull') : undefined,
          onFocus: () => { void ensureFull() },
          onChange: (e) => set('content', e.target.value),
        }),
        h(CommaListInput, {
          style: { ...S.input, width: '100%', marginTop: 6 },
          values: draft.tags ?? f.tags ?? [],
          placeholder: 'tag1, tag2',
          maxItems: 20,
          onChange: (next) => set('tags', next),
        }),
        h('div', { className: 'dshm-inline-form dshm-inline-grid', style: { display: 'flex', gap: 6, marginTop: 6, flexWrap: 'wrap' } },
          h('select', {
            style: { ...S.input, flex: '1 1 120px', minWidth: 0 },
            title: t('disclosureLabel'),
            value: draft.disclosure ?? f.disclosure ?? 'can_tell',
            onChange: (e) => set('disclosure', e.target.value),
          }, ['can_tell', 'only_if_asked', 'never_say'].map((v) => h('option', { key: v, value: v }, enumText(t, DISCLOSURE_LABELS, v)))),
          h('select', {
            style: { ...S.input, flex: '1 1 110px', minWidth: 0 },
            title: t('ownerLabel'),
            value: draft.owner ?? f.owner ?? 'me',
            onChange: (e) => set('owner', e.target.value),
          }, ['me', 'us', 'about_user', 'about_project'].map((v) => h('option', { key: v, value: v }, enumText(t, OWNER_LABELS, v)))),
          h('select', {
            style: { ...S.input, flex: '1 1 110px', minWidth: 0 },
            title: t('visibilityLabel'),
            value: draft.visibility ?? f.visibility ?? 'shared',
            onChange: (e) => set('visibility', e.target.value),
          }, ['shared', 'secret'].map((v) => h('option', { key: v, value: v }, enumText(t, VISIBILITY_LABELS, v)))),
          h('select', {
            style: { ...S.input, flex: '1 1 110px', minWidth: 0 },
            title: t('sourceLabel'),
            value: draft.source ?? f.source ?? 'inferred',
            onChange: (e) => set('source', e.target.value),
          }, ['user_said', 'inferred', 'imagined', 'told'].map((v) => h('option', { key: v, value: v }, enumText(t, SOURCE_LABELS, v))))))
    })

    function renderReviewEvidencePanel({ t, workspace, busy, active, args, reloadEvidence, action, reviewed }) {
      return h(React.Fragment, null,
        !workspace ? h(Button, { title: t('anchorEvidence'), disabled: busy || active?.loading, onClick: reloadEvidence }, t('anchorEvidence')) : null,
        active ? h('section', { className: 'dshm-gs-review-evidence', 'aria-label': t('reviewEvidenceTitle') },
          h('header', { className: 'dshm-review-evidence-head' }, h('h4', null, t('reviewEvidenceTitle'),
            Number.isSafeInteger(active.value?.total) ? ' · ' + active.value.total : ''),
            h('button', { type: 'button', className: 'dshm-gs-mini', title: t('reviewRefreshEvidence'), 'aria-label': t('reviewRefreshEvidence'),
              disabled: busy || active.loading, onClick: reloadEvidence }, '↻')),
          h('div', { className: 'dshm-review-evidence-items' },
            active.loading ? h('p', { role: 'status' }, t('loading')) : active.error ? h('p', { role: 'alert' }, active.error)
              : h(React.Fragment, null,
              active.value?.items?.length ? active.value.items.map(item => h('article', { key: item.id },
                h('strong', null, item.title || item.id), h('p', null, item.preview), h('small', null, item.source)))
                : h('p', null, t('anchorEvidenceEmpty')))),
          !active.loading && !active.error ? h('div', { className: 'dshm-gs-action-row' },
                (reviewed ? [['restore', 'anchorRestore']] : [['dismiss', 'anchorDismiss'], ['hold', 'anchorHold']]).map(([result, label]) =>
                  action(label, 'resolveAnchorReview', { ...args, result, reviewToken: active.value?.reviewToken, confirmed: true }, () => t('anchorDecisionDone'), !active.value?.reviewToken))) : null) : null)
    }

    function renderReviewWorkspaceList({ t, reviewRows, reading, limit, focused, picked, setPicked, setArmed, chooseRow,
      setLimit, kindText, identity, reviewTab, reviewQuery, reviewListRef, reviewMoreRef, value, busy, setScanCursor, scanKey, kinds }) {
      return h('div', { className: 'dshm-review-list', ref: reviewListRef, 'aria-busy': reading },
        h('div', { className: 'dshm-review-table-head' }, h('span', null, ''), h('span', null, t('reviewName')), h('span', null, t('gsKind')), h('span', null, t('reviewSource'))),
        !reviewRows.length && reading ? h('p', { className: 'dshm-review-empty' }, t('loading')) : reviewRows.length ? reviewRows.slice(0, limit).map(row =>
          h('div', { key: row.key, className: `dshm-review-row${focused?.key === row.key ? ' is-selected' : ''}` },
            h('input', { type: 'checkbox', 'aria-label': row.label, checked: picked.has(row.key), onChange: event => {
              const checked = event.target.checked; setPicked(previous => { const next = new Set(previous); if (checked) next.add(row.key); else next.delete(row.key); return next }); setArmed('')
            } }),
            h('button', { type: 'button', className: 'dshm-review-name', onClick: () => void chooseRow(row) }, row.label),
            h('span', null, kindText(row.kind || row.draft?.kind || kinds[row.term] || row.source?.kind)),
            h('span', null, row.reviewResult ? t(row.reviewResult === 'dismiss' ? 'anchorStateDismiss' : 'anchorStateHold')
              : row.sourceId ? t(MERGE_REASON_LABEL_KEYS[row.reason] || 'mergeReasonDistance')
                : row.id ? t('anchorExistingEntity') : t(row.nominationTier === 1 ? 'anchorSignalEvidence' : 'anchorSignalStatistics'))))
          : h('p', { className: 'dshm-review-empty' }, t('gsReviewEmpty')),
        reviewRows.length > limit ? h('div', { className: 'dshm-review-more', key: JSON.stringify([identity, reviewTab, reviewQuery, limit]), ref: reviewMoreRef },
          h(Button, { title: t('gsReviewMore'), onClick: () => setLimit(number => number + 100) }, t('gsReviewMore'))) : null,
        reviewTab === 'merges' && value?.nextCursor ? h(Button, { title: t('gsReviewContinue'), disabled: busy,
          onClick: () => { setPicked(new Set()); setScanCursor({ key: scanKey, cursor: value.nextCursor }) } }, t('gsReviewContinue')) : null)
    }

    function renderReviewMergeGroups({ showTab, t, groups, pairTruncated, workspace, value, pairs, pairTotal, busy, reading,
      setArmed, scanKey, setScanCursor, names, mergeAction, rejectAction, input, merge, setMerge }) {
      return showTab('merges') ? h('details', { open: true }, h('summary', null, t('gsReviewGroups'), ' ', String(groups.length), pairTruncated ? '+' : ''),
        !workspace ? h('p', null, t('entityMergeHint')) : null,
        !workspace ? h('p', null, t('gsReviewLimit').replace('{limit}', String(value?.mergeLimit || 20))) : null,
        h('p', null, t(value?.totalExact ? 'gsReviewShowing' : 'gsReviewDiscovered').replace('{shown}', String(pairs.length)).replace('{total}', String(pairTotal))),
        Number.isSafeInteger(value?.scannedPairs) && Number.isSafeInteger(value?.pairSpace)
          ? h('p', null, t('gsReviewScanProgress').replace('{scanned}', String(value.scannedPairs)).replace('{space}', String(value.pairSpace))) : null,
        value?.mergeReady && !value.totalExact ? h('p', null, t(value.scanComplete ? 'gsReviewScanComplete' : 'gsReviewScanIncomplete')) : null,
        value?.nextCursor ? h(Button, { title: t('gsReviewContinue'), disabled: busy || reading, onClick: () => {
          setArmed(''); setScanCursor({ key: scanKey, cursor: value.nextCursor })
        } }, t('gsReviewContinue')) : null,
        groups.map(group => h('div', { className: 'dshm-gs-sec', key: [...group.ids].sort().join(':') },
          h('strong', null, [...group.ids].map(id => names.get(id) || id).join(' · ')),
          group.pairs.map(pair => h('div', { className: 'dshm-gs-action-row dshm-gs-merge-pair', key: pair.sourceId + ':' + pair.targetId },
            h('span', { title: pair.sourceId + ' → ' + pair.targetId }, (names.get(pair.sourceId) || pair.sourceId) + ' → ' + (names.get(pair.targetId) || pair.targetId)),
            h(Tag, null, t(MERGE_REASON_LABEL_KEYS[pair.reason] || 'mergeReasonDistance')),
            pair.reviewState === 'human' ? h(Tag, { tone: 'warn' }, t('entityReviewHuman')) : null,
            pair.reviewReason ? h('p', null, pair.reviewReason) : null,
            workspace ? h('details', { className: 'dshm-gs-review-evidence' }, h('summary', null, t('anchorEvidence')),
              [pair.source, pair.target].filter(Boolean).map(entity => h('article', { key: entity.id },
                h('strong', null, entity.name + ' · ' + entity.kind),
                entity.memories?.length ? entity.memories.map(memory => h('p', { key: memory.id },
                  h('b', null, memory.title), ' · ', memory.preview)) : h('p', null, t('anchorEvidenceEmpty'))))) : null,
            mergeAction(pair), rejectAction(pair, true))))),
        !workspace ? h('div', { className: 'dshm-gs-action-fields' },
          input('gsMergeSource', merge.sourceId, sourceId => setMerge(old => ({ ...old, sourceId }))),
          input('gsMergeTarget', merge.targetId, targetId => setMerge(old => ({ ...old, targetId }))), mergeAction(merge)) : null) : null
    }

    function renderReviewRejectedHistory({ showTab, t, workspace, value, rejected, names, rejectAction }) {
      return showTab('history') ? h('details', { open: workspace }, h('summary', null, t('gsRejectedMerges'), ' ', value?.mergeReady ? String(value.rejectedTotal) : t('gsReviewUnchecked')),
        h('p', null, t('gsRejectedMergeHint')),
        h('p', null, t('gsReviewShowing').replace('{shown}', String(rejected.length)).replace('{total}', String(value?.rejectedTotal || 0))),
        rejected.map(pair => h('div', { className: 'dshm-gs-action-row', key: pair.sourceId + ':' + pair.targetId },
          h('span', { title: pair.sourceId + ' / ' + pair.targetId }, (names.get(pair.sourceId) || pair.sourceId) + ' / ' + (names.get(pair.targetId) || pair.targetId)),
          rejectAction(pair, false)))) : null
    }

    function renderReviewEntitiesSection({ showTab, t, workspace, value, provisional, limit, setLimit, evidencePanel, action }) {
      return showTab('entities') ? h('details', { open: true }, h('summary', null, t('anchorReviewTitle'), ' ', value?.anchorReady ? String(provisional.length) : t('gsReviewUnchecked')),
        !workspace ? h('p', null, t('anchorReviewHint')) : null,
        !provisional.length && value?.anchorReady ? h('p', null, t('gsReviewEmpty')) : null,
        provisional.slice(0, limit).map(entity => h('div', { className: 'dshm-gs-action-row', key: entity.id },
          h('span', { title: entity.id }, entity.name || entity.id), h(Tag, null, entity.kind), evidencePanel(entity),
          action('anchorConfirm', 'confirmEntities', { entityIds: [entity.id] }, result => t('anchorConfirmedDone').replace('{n}', String(result?.confirmed?.length ?? 0))))),
        provisional.length > limit
          ? h(Button, { title: t('gsReviewMore'), onClick: () => setLimit(number => number + 20) }, t('gsReviewMore')) : null) : null
    }

    function renderReviewTermsSection({ showTab, t, workspace, value, candidates, limit, setLimit, kinds, setKinds, evidencePanel, action }) {
      return showTab('terms') ? h('details', { open: workspace }, h('summary', null, t('anchorNominations') + ` (${candidates.length})`),
        !candidates.length && value?.anchorReady ? h('p', null, t('anchorNoCandidates')) : null,
        candidates.slice(0, limit).map(row => h('div', { className: 'dshm-gs-action-row', key: row.term },
          h('span', null, row.term),
          h(Tag, { tone: row.nominationTier === 1 ? 'info' : undefined }, t(row.nominationTier === 1 ? 'anchorSignalEvidence' : 'anchorSignalStatistics')),
          h('small', null, workspace ? t('anchorDocumentCount').replace('{n}', String(row.df))
            : t('anchorStats').replace('{df}', String(row.df)).replace('{cohesion}', String(row.cohesion)).replace('{freedom}', String(row.freedom))),
          h('select', { className: 'dshm-gs-field', 'aria-label': t('entityKind') + ': ' + row.term, value: kinds[row.term] || 'person',
            onChange: event => setKinds(old => ({ ...old, [row.term]: event.target.value })) },
          ['person', 'place', 'thing', 'org'].map(kind => h('option', { key: kind, value: kind }, kind))),
          evidencePanel(row),
          action('anchorConfirm', 'createEntity', { name: row.term, kind: kinds[row.term] || 'person' }, result =>
            result?.id ? t('gsNodeCreated').replace('{name}', result.name || row.term) : t('saved')))),
        candidates.length > limit
          ? h(Button, { title: t('gsReviewMore'), onClick: () => setLimit(number => number + 20) }, t('gsReviewMore')) : null) : null
    }

    function renderReviewReviewedSection({ showTab, t, workspace, reviewedEntities, reviewedTerms, kinds, setKinds, evidencePanel, action }) {
      return showTab('history') && (reviewedEntities.length || reviewedTerms.length) ? h('details', { open: workspace },
        h('summary', null, t('anchorReviewed') + ` (${reviewedEntities.length + reviewedTerms.length})`),
        reviewedEntities.map(entity => h('div', { className: 'dshm-gs-action-row', key: entity.id },
          h('span', null, entity.name), h(Tag, null, entity.kind), h(Tag, null, t(entity.reviewResult === 'dismiss' ? 'anchorStateDismiss' : 'anchorStateHold')), evidencePanel(entity, true),
          action('anchorConfirm', 'confirmEntities', { entityIds: [entity.id] }, result => t('anchorConfirmedDone').replace('{n}', String(result?.confirmed?.length ?? 0))))),
        reviewedTerms.map(row => h('div', { className: 'dshm-gs-action-row', key: row.term }, h('span', null, row.term),
          h('select', { className: 'dshm-gs-field', 'aria-label': t('entityKind') + ': ' + row.term, value: kinds[row.term] || 'person',
            onChange: event => setKinds(old => ({ ...old, [row.term]: event.target.value })) },
          ['person', 'place', 'thing', 'org'].map(kind => h('option', { key: kind, value: kind }, kind))),
          h(Tag, null, t(row.reviewResult === 'dismiss' ? 'anchorStateDismiss' : 'anchorStateHold')), evidencePanel(row, true),
          action('anchorConfirm', 'createEntity', { name: row.term, kind: kinds[row.term] || 'person' }, () => t('saved'))))) : null
    }

    function normalizeMergePairs(rows) {
      return (rows || []).map(row => row.source && row.target
        ? { ...row, sourceId: row.source.id, targetId: row.target.id } : row)
    }

    function buildReviewScanState({ identity, scanKey, cursor, previous, merges, anchors }) {
      const mergeReady = merges.status === 'fulfilled'
      const anchorReady = anchors.status === 'fulfilled'
      return {
        identity,
        key: scanKey,
        cursor,
        loading: false,
        mergeReady,
        merges: mergeReady ? normalizeMergePairs(merges.value?.items) : [],
        mergeTotal: mergeReady && Number.isSafeInteger(merges.value?.total) ? merges.value.total : null,
        totalExact: mergeReady && merges.value?.totalExact !== false && merges.value?.scanComplete !== false
          && Number.isSafeInteger(merges.value?.total),
        discoveredTotal: mergeReady ? (cursor ? previous?.discoveredTotal || 0 : 0)
          + (Number.isSafeInteger(merges.value?.discoveredTotal) ? merges.value.discoveredTotal : merges.value?.items?.length || 0) : null,
        scanComplete: mergeReady && merges.value?.scanComplete !== false,
        nextCursor: mergeReady ? merges.value?.nextCursor || null : null,
        scannedPairs: mergeReady ? merges.value?.scannedPairs : null,
        pairSpace: mergeReady ? merges.value?.pairSpace : null,
        mergeTruncated: mergeReady && merges.value?.truncated === true,
        mergeLimit: mergeReady && Number.isSafeInteger(merges.value?.limit) ? merges.value.limit : 20,
        rejected: mergeReady ? normalizeMergePairs(merges.value?.rejectedItems) : [],
        rejectedTotal: mergeReady && Number.isSafeInteger(merges.value?.rejectedTotal) ? merges.value.rejectedTotal : 0,
        anchor: anchorReady ? anchors.value : null,
        anchorReady,
        incomplete: merges.status === 'rejected' || anchors.status === 'rejected',
      }
    }

    function selectAnchorReviewCandidates(anchor) {
      const allProvisional = anchor?.entities?.provisional || []
      const provisional = allProvisional.filter(entity => !entity.reviewResult)
      const candidates = [...(anchor?.tiers?.tier1 || []).map(row => ({ ...row, nominationTier: 1 })),
        ...(anchor?.tiers?.tier2 || []).map(row => ({ ...row, nominationTier: 2 }))]
        .filter(row => !row.entityId && row.entityStatus !== 'confirmed' && row.entityStatus !== 'archived' && !row.reviewResult)
      const reviewedEntities = allProvisional.filter(entity => entity.reviewResult)
      const reviewedTerms = [...(anchor?.tiers?.tier1 || []), ...(anchor?.tiers?.tier2 || [])]
        .filter(row => !row.entityId && row.reviewResult)
      return { allProvisional, provisional, candidates, reviewedEntities, reviewedTerms }
    }

    function buildReviewNameMap({ nodes, libraryId, anchor, allProvisional, pairs, rejected }) {
      return new Map([
        ...nodes.filter(node => (!node.libraryId || node.libraryId === libraryId) && node.kind !== 'cluster')
          .map(node => [node.rawId || node.id, node.title || node.id]),
        ...(anchor?.entities?.confirmed || []).map(entity => [entity.id, entity.name]),
        ...allProvisional.map(entity => [entity.id, entity.name]),
        ...[...pairs, ...rejected].flatMap(pair => [pair.source, pair.target]
          .filter(Boolean).map(entity => [entity.id, entity.name])),
      ])
    }

    function groupReviewPairs(pairs) {
      const groups = []
      for (const pair of pairs) {
        const matching = groups.filter(group => group.ids.has(pair.sourceId) || group.ids.has(pair.targetId))
        const group = matching[0] || { ids: new Set(), pairs: [] }
        if (!matching.length) groups.push(group)
        for (const other of matching.slice(1)) {
          for (const id of other.ids) group.ids.add(id)
          group.pairs.push(...other.pairs)
          groups.splice(groups.indexOf(other), 1)
        }
        group.ids.add(pair.sourceId)
        group.ids.add(pair.targetId)
        group.pairs.push(pair)
      }
      return groups
    }

    function reviewKindText(t, kind) {
      return ({ person: t('reviewKindPerson'), place: t('reviewKindPlace'), thing: t('reviewKindThing'), org: t('reviewKindOrg') })[kind] || kind || '—'
    }

    function reviewRowKey(row) {
      return row.sourceId ? 'pair:' + row.sourceId + ':' + row.targetId : row.id ? 'entity:' + row.id : 'term:' + row.term
    }

    function buildReviewRows({ reviewTab, provisional, candidates, pairs, reviewedEntities, reviewedTerms, rejected, names, reviewQuery }) {
      const sourceRows = reviewTab === 'entities' ? provisional : reviewTab === 'terms' ? candidates
        : reviewTab === 'merges' ? pairs : [...reviewedEntities, ...reviewedTerms, ...rejected]
      return sourceRows
        .map(row => ({
          ...row,
          key: reviewRowKey(row),
          label: row.name || row.draft?.name || row.term || `${names.get(row.sourceId) || row.sourceId} → ${names.get(row.targetId) || row.targetId}`,
        }))
        .filter(row => !reviewQuery || row.label.toLocaleLowerCase().includes(reviewQuery.toLocaleLowerCase()))
    }

    function buildReviewVisibleCount({ reviewTab, provisional, candidates, pairs, reviewedEntities, reviewedTerms, rejected }) {
      return reviewTab === 'entities' ? provisional.length : reviewTab === 'terms' ? candidates.length
        : reviewTab === 'merges' ? pairs.length : reviewedEntities.length + reviewedTerms.length + rejected.length
    }

    function buildReviewPagination({ value, pairs, provisional, t }) {
      const pairTotal = value?.totalExact ? value.mergeTotal : value?.discoveredTotal ?? pairs.length
      const pairTruncated = value?.mergeTruncated || (value?.mergeTotal == null && pairs.length >= (value?.mergeLimit || 20))
      const countCapped = !value?.totalExact || !value?.anchorReady
      const pending = value?.mergeReady || value?.anchorReady ? provisional.length + pairTotal : null
      const pendingLabel = pending == null ? t('gsReviewUnchecked') : countCapped
        ? t('gsReviewPartialCount').replace('{n}', String(pending)) : String(pending)
      return { pairTotal, pairTruncated, countCapped, pending, pendingLabel }
    }

    function selectMergeTarget(mergeIds, mergeTarget) {
      return mergeIds.includes(mergeTarget) ? mergeTarget : mergeIds[0] || ''
    }

    function GraphActionsPanel({ call, libraryId, sessionId, nodes = [], edges = [], selected,
      refreshKey, t, open, libraryControl, onSummary, onChanged, workspace = false }) {
      const [review, setReview] = React.useState(null)
      const [retry, setRetry] = React.useState(0)
      const [scanCursor, setScanCursor] = React.useState({ key: '', cursor: null })
      const [armed, setArmed] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [notice, setNotice] = React.useState('')
      const [limit, setLimit] = React.useState(20)
      const reviewListRef = React.useRef(null)
      const reviewMoreRef = React.useRef(null)
      const [kinds, setKinds] = React.useState({})
      const [link, setLink] = React.useState({ fromId: '', toId: '', kind: 'relation', note: '', confidence: .7 })
      const [merge, setMerge] = React.useState({ sourceId: '', targetId: '' })
      const [reviewTab, setReviewTab] = React.useState('entities')
      const [evidence, setEvidence] = React.useState(null)
      const [picked, setPicked] = React.useState(() => new Set())
      const [reviewQuery, setReviewQuery] = React.useState('')
      const [focusedReview, setFocusedReview] = React.useState('')
      const [draftReview, setDraftReview] = React.useState(null)
      const [batchKind, setBatchKind] = React.useState('person')
      const [mergeTarget, setMergeTarget] = React.useState('')
      const detailRequest = React.useRef(0)
      const ownerRef = React.useRef(null)
      const identity = JSON.stringify([libraryId, sessionId])
      if (ownerRef.current?.identity !== identity) {
        if (ownerRef.current) ownerRef.current.alive = false
        ownerRef.current = { identity, alive: true, request: 0, busy: false }
      }
      const owner = ownerRef.current
      const current = () => owner.alive && ownerRef.current === owner
      const credentials = sessionId ? { sessionId } : {}
      React.useEffect(() => {
        detailRequest.current++; setPicked(new Set()); setFocusedReview(''); setDraftReview(null); setEvidence(null); setArmed('')
        setLimit(workspace ? 100 : 20)
        if (reviewListRef.current) reviewListRef.current.scrollTop = 0
      }, [identity, reviewTab])
      const scanKey = JSON.stringify([identity, refreshKey, retry])
      const cursor = scanCursor.key === scanKey ? scanCursor.cursor : null
      React.useEffect(() => {
        owner.alive = true
        return () => { owner.alive = false; owner.request++ }
      }, [identity])
      React.useEffect(() => {
        const request = ++owner.request
        if (!open || review?.key === scanKey && review.cursor === cursor && !review.loading) return undefined
        const previous = review?.identity === identity ? review : null
        setReview({ ...previous, identity, key: scanKey, cursor, loading: true })
        const mergeRead = call(workspace ? 'listEntityMergeReviews' : 'suggestEntityMerges', { libraryId, ...credentials, ...(cursor ? { cursor } : {}) })
        const anchorRead = cursor && previous?.anchorReady ? Promise.resolve(previous.anchor) : call('getAnchorCandidates', { libraryId, ...credentials })
        void anchorRead.then(anchor => {
          if (current() && owner.request === request) setReview(previous => ({ ...previous, anchor, anchorReady: true }))
        }, () => {})
        void Promise.allSettled([mergeRead, anchorRead]).then(([merges, anchors]) => {
          if (!current() || owner.request !== request) return
          if (merges.status === 'rejected' && cursor) {
            setArmed(''); setReview(null); setScanCursor({ key: scanKey, cursor: null })
            setNotice(t('gsReviewScanReset') + ': ' + String(merges.reason?.code || merges.reason?.message || merges.reason))
            return
          }
          setReview(buildReviewScanState({ identity, scanKey, cursor, previous, merges, anchors }))
        })
        return () => { if (owner.request === request) owner.request++ }
      }, [call, scanKey, cursor, open])
      React.useEffect(() => {
        if (!armed) return undefined
        const timer = setTimeout(() => setArmed(''), 2500)
        return () => clearTimeout(timer)
      }, [armed])
      React.useEffect(() => {
        if (!notice) return undefined
        const timer = setTimeout(() => setNotice(''), 9000)
        return () => clearTimeout(timer)
      }, [notice])
      const value = review?.identity === identity && (open || review.key === scanKey) ? review : null
      const reading = !!open && (!value || (!value.anchorReady && !value.mergeReady) || value.cursor !== cursor)
      const { allProvisional, provisional, candidates, reviewedEntities, reviewedTerms } = selectAnchorReviewCandidates(value?.anchor)
      const pairs = value?.merges || []
      const rejected = value?.rejected || []
      const visibleReviewCount = buildReviewVisibleCount({ reviewTab, provisional, candidates, pairs, reviewedEntities, reviewedTerms, rejected })
      React.useEffect(() => {
        if (!workspace || !open || visibleReviewCount <= limit || typeof IntersectionObserver === 'undefined' || !reviewMoreRef.current) return undefined
        let entered = false
        const observer = new IntersectionObserver(entries => {
          if (entered || !entries.some(entry => entry.isIntersecting)) return
          entered = true; setLimit(number => number + 100)
        }, { root: reviewListRef.current, rootMargin: '0px' })
        observer.observe(reviewMoreRef.current)
        return () => observer.disconnect()
      }, [workspace, open, identity, reviewTab, reviewQuery, visibleReviewCount, limit])
      const { pairTotal, pairTruncated, countCapped, pending, pendingLabel } = buildReviewPagination({ value, pairs, provisional, t })
      const names = buildReviewNameMap({ nodes, libraryId, anchor: value?.anchor, allProvisional, pairs, rejected })
      // Group only the server's suggested pairs; grouping never chooses or executes a merge.
      const groups = groupReviewPairs(pairs)
      const summaryKey = JSON.stringify([identity, pending, reading, countCapped, !!value?.incomplete])
      React.useEffect(() => {
        onSummary?.({ libraryId, pending, loading: reading, capped: countCapped, incomplete: !value || value.incomplete })
      }, [summaryKey])
      const actionKey = (method, payload) => JSON.stringify([identity, method, payload])
      const run = async (method, payload, receipt) => {
        if (!current() || owner.busy || reading) return
        const key = actionKey(method, payload)
        if (armed !== key) { setArmed(key); return }
        owner.busy = true; setBusy(true); setArmed('')
        try {
          const result = await call(method, { libraryId, ...credentials, ...payload })
          if (method === 'setEntityMergeRejection' && (result?.ok !== true || result.rejected !== payload.rejected)) throw new Error(t('scopeNotApplied'))
          notifyMemoryWrite(method === 'updateMemory' ? 'memory' : 'relation', libraryId)
          if (!current()) return
          setNotice(receipt(result)); setRetry(number => number + 1); onChanged?.()
        } catch (error) {
          if (current()) {
            const message = String(error?.message || error)
            const changed = error?.code === 'ENTITY_MERGE_CANDIDATE_CHANGED' || message.includes('ENTITY_MERGE_CANDIDATE_CHANGED')
            setNotice(changed && !message.includes('ENTITY_MERGE_CANDIDATE_CHANGED') ? 'ENTITY_MERGE_CANDIDATE_CHANGED: ' + message : message)
            if (method === 'setEntityMergeRejection' || method === 'mergeEntities' && changed) setRetry(number => number + 1)
          }
        } finally {
          owner.busy = false
          if (current()) setBusy(false)
        }
      }
      const action = (label, method, payload, receipt, disabled = false, title = label) => h(Button, {
        title: t(title), disabled: busy || reading || disabled, onClick: () => void run(method, payload, receipt),
      }, armed === actionKey(method, payload) ? t('gsConfirmAction') : t(label))
      const mergeAction = pair => action('entityMergeAction', 'mergeEntities', { targetId: pair.targetId, sourceIds: [pair.sourceId],
        ...(pair.reviewToken ? { reviewToken: pair.reviewToken } : {}) }, result => {
        let message = t('entityMergeDone').replace('{from}', names.get(pair.sourceId) || pair.sourceId)
          .replace('{to}', names.get(pair.targetId) || pair.targetId).replace('{links}', String(result?.remappedLinks ?? 0))
          .replace('{aliases}', String(result?.aliases?.length ?? 0))
        if (result?.droppedAliases?.length) message += ' ' + t('entityMergeDropped').replace('{n}', String(result.droppedAliases.length))
        if (result?.relationships?.conflicts?.length) message += ' ' + t('entityMergeConflict').replace('{n}', String(result.relationships.conflicts.length))
        return message
      }, !pair.sourceId || !pair.targetId || pair.sourceId === pair.targetId, 'entityMergeHint')
      const rejectAction = (pair, rejected) => action(rejected ? 'gsRejectMerge' : 'gsRestoreMerge', 'setEntityMergeRejection', {
        sourceId: pair.sourceId, targetId: pair.targetId, reviewToken: pair.reviewToken, rejected, confirmed: true,
      }, () => t(rejected ? 'gsMergeRejected' : 'gsMergeRestored'), !/^[a-f0-9]{64}$/i.test(pair.reviewToken || ''))
      const field = (label, element) => h('label', null, h('span', null, t(label)), element)
      const input = (label, inputValue, onChange, props = {}) => field(label,
        h('input', { className: 'dshm-gs-field', value: inputValue, 'aria-label': t(label), onChange: event => onChange(event.target.value), ...props }))
      const rawSelected = selected && (!selected.libraryId || selected.libraryId === libraryId) ? selected : null
      const visibleEdges = edges.filter(edge => !edge.libraryId || edge.libraryId === libraryId)
      const rawId = id => nodes.find(node => node.id === id)?.rawId || id
      const showTab = id => !workspace || reviewTab === id
      const evidenceKey = row => JSON.stringify([identity, row.id || null, row.term || null])
      const evidencePanel = (row, reviewed = false) => {
        const key = evidenceKey(row)
        const args = row.id ? { entityId: row.id } : { term: row.term }
        const active = evidence?.key === key ? evidence : null
        const reloadEvidence = () => {
            setEvidence({ key, loading: true })
            void call('getAnchorCandidates', { libraryId, ...credentials, evidenceFor: args }).then(value => {
              if (current()) setEvidence(previous => previous?.key === key ? { key, value } : previous)
            }).catch(error => { if (current()) setEvidence(previous => previous?.key === key ? { key, error: String(error.message || error) } : previous) })
        }
        return renderReviewEvidencePanel({ t, workspace, busy, active, args, reloadEvidence, action, reviewed })
      }
      if (!open) return null
      if (workspace) {
        const kindText = kind => reviewKindText(t, kind)
        const reviewRows = buildReviewRows({ reviewTab, provisional, candidates, pairs, reviewedEntities, reviewedTerms, rejected, names, reviewQuery })
        const selectedRows = reviewRows.filter(row => picked.has(row.key))
        const focused = reviewRows.find(row => row.key === focusedReview) || null
        const dirtyDraft = draftReview && JSON.stringify([draftReview.name, draftReview.aliases, draftReview.kind]) !== draftReview.saved
        const mergeIds = [...new Set(selectedRows.flatMap(row => row.id ? [row.id] : row.sourceId ? [row.sourceId, row.targetId] : []))]
        const targetId = selectMergeTarget(mergeIds, mergeTarget)
        const argsFor = row => row.id ? { entityId: row.id } : { term: row.term }
        const refreshReview = (reset = true) => {
          setArmed('')
          if (reset) { detailRequest.current++; setPicked(new Set()); setDraftReview(null); setEvidence(null) }
          setRetry(number => number + 1)
          if (reset) onChanged?.()
        }
        const batchAction = async (operation, rows = selectedRows) => {
          if (!current() || owner.busy || reading || !rows.length) return
          const key = JSON.stringify([identity, operation, rows.map(row => row.key), batchKind, targetId])
          if (armed !== key) { setArmed(key); return }
          owner.busy = true; setBusy(true); setArmed('')
          let processed = 0
          const failures = []
          try {
            if (operation === 'merge') {
              if (mergeIds.length < 2 || selectedRows.some(row => !row.id && !row.sourceId)) throw new Error(t('reviewBatchHint'))
              await call('mergeEntities', { libraryId, ...credentials, targetId, sourceIds: mergeIds.filter(id => id !== targetId),
                ...(rows.length === 1 && rows[0].sourceId ? { reviewToken: rows[0].reviewToken } : {}) })
              processed = rows.length
            } else {
              // Read revisions first, then apply; failures remain visible and are
              // never presented as an atomic all-or-nothing batch.
              const tasks = await Promise.all(rows.map(async row => {
                if (['cancel', 'hold', 'restore'].includes(operation) && !row.sourceId) {
                  const proof = await call('getAnchorCandidates', { libraryId, ...credentials, evidenceFor: argsFor(row) })
                  return { row, proof }
                }
                return { row }
              }))
              for (const { row, proof } of tasks) {
                if (!current()) break
                try {
                  if (row.sourceId) {
                    await call('setEntityMergeRejection', { libraryId, ...credentials, sourceId: row.sourceId, targetId: row.targetId,
                      reviewToken: row.reviewToken, rejected: operation !== 'restore', confirmed: true })
                  } else if (['cancel', 'hold', 'restore'].includes(operation)) {
                    await call('resolveAnchorReview', { libraryId, ...credentials, ...argsFor(row), reviewToken: proof.reviewToken,
                      result: operation === 'cancel' ? 'dismiss' : operation, confirmed: true })
                  } else if (operation === 'confirm') {
                    if (row.id) await call('confirmEntities', { libraryId, ...credentials, entityIds: [row.id] })
                    else {
                      const created = await call('createEntity', { libraryId, ...credentials, name: row.draft?.name || row.term,
                        kind: row.draft?.kind || kinds[row.term] || batchKind, aliases: row.draft?.aliases || [] })
                      if (created?.status === 'archived') throw new Error(t('stArchived') + ': ' + (created.name || row.term))
                      if (created?.id && created.status !== 'confirmed') await call('confirmEntities', { libraryId, ...credentials, entityIds: [created.id] })
                      if (row.draft?.name && row.draft.name !== row.term) {
                        const proof = await call('getAnchorCandidates', { libraryId, ...credentials, evidenceFor: { term: row.term } })
                        await call('resolveAnchorReview', { libraryId, ...credentials, term: row.term, result: 'dismiss', reviewToken: proof.reviewToken, confirmed: true })
                      }
                    }
                  } else if (operation === 'kind') {
                    if (row.id) {
                      const found = (await call('listEntities', { libraryId, ...credentials, entityId: row.id })).items[0]
                      await call('renameEntity', { libraryId, ...credentials, entityId: row.id, name: found.name,
                        aliases: found.aliases || [], kind: batchKind, expectedUpdatedAt: found.updatedAt })
                    } else {
                      const proof = await call('getAnchorCandidates', { libraryId, ...credentials, evidenceFor: { term: row.term } })
                      await call('resolveAnchorReview', { libraryId, ...credentials, term: row.term, result: 'edit', reviewToken: proof.reviewToken, confirmed: true,
                        draft: { name: row.draft?.name || row.term, aliases: row.draft?.aliases || [], kind: batchKind } })
                    }
                  }
                  processed++
                } catch (error) { failures.push(row.label + ': ' + String(error.message || error)) }
              }
            }
          } catch (error) { failures.push(String(error.message || error)) }
          finally {
            if (processed) notifyMemoryWrite('relation', libraryId)
            owner.busy = false
            if (current()) {
              setBusy(false); setPicked(new Set()); refreshReview(false)
              setNotice(t('reviewResult').replace('{n}', String(processed)).replace('{failed}', String(failures.length))
                + (failures.length ? '\n' + failures.join('\n') : ''))
            }
          }
        }
        const batchButton = (operation, label, disabled = false) => {
          const key = JSON.stringify([identity, operation, selectedRows.map(row => row.key), batchKind, targetId])
          return h(Button, { title: t(label), disabled: busy || reading || !selectedRows.length || disabled,
            onClick: () => void batchAction(operation) }, armed === key ? t('gsConfirmAction') : t(label))
        }
        const chooseRow = async row => {
          const request = ++detailRequest.current
          setFocusedReview(row.key); setDraftReview(null); setArmed('')
          if (row.sourceId) { setEvidence(null); return }
          const key = evidenceKey(row)
          setEvidence({ key, loading: true })
          try {
            const [proof, entity] = await Promise.all([
              call('getAnchorCandidates', { libraryId, ...credentials, evidenceFor: argsFor(row) }),
              row.id ? call('listEntities', { libraryId, ...credentials, entityId: row.id }) : Promise.resolve(null),
            ])
            if (!current() || detailRequest.current !== request) return
            setEvidence(previous => previous?.key === key ? { key, value: proof } : previous)
            const found = entity?.items?.[0]
            const name = found?.name || row.draft?.name || row.term
            const aliases = (found?.aliases || row.draft?.aliases || []).join(', ')
            const kind = found?.kind || row.draft?.kind || kinds[row.term] || batchKind
            setDraftReview({ key: row.key, name, aliases, kind, saved: JSON.stringify([name, aliases, kind]), expectedUpdatedAt: found?.updatedAt })
          } catch (error) { if (current()) setEvidence(previous => previous?.key === key ? { key, error: String(error.message || error) } : previous) }
        }
        const saveReview = async () => {
          if (!focused || !draftReview || owner.busy || draftReview.key !== focused.key) return
          owner.busy = true; setBusy(true)
          try {
            const savedDraft = { ...draftReview }
            if (focused.id) {
              const entity = await call('renameEntity', { libraryId, ...credentials, entityId: focused.id,
              name: draftReview.name, aliases: draftReview.aliases.split(',').map(value => value.trim()).filter(Boolean),
              kind: draftReview.kind, expectedUpdatedAt: draftReview.expectedUpdatedAt })
              savedDraft.expectedUpdatedAt = entity?.updatedAt
            } else {
              if (!draftReview.name.trim()) throw new Error(t('reviewName'))
              await call('resolveAnchorReview', { libraryId, ...credentials, term: focused.term, result: 'edit',
                reviewToken: evidence?.value?.reviewToken, confirmed: true, draft: { name: draftReview.name.trim(), kind: draftReview.kind,
                  aliases: draftReview.aliases.split(',').map(value => value.trim()).filter(Boolean) } })
            }
            notifyMemoryWrite('relation', libraryId)
            if (current()) {
              savedDraft.saved = JSON.stringify([savedDraft.name, savedDraft.aliases, savedDraft.kind])
              setDraftReview(savedDraft); setNotice(t('saved')); refreshReview(false)
              if (focused.id) {
                const key = evidenceKey(focused)
                const proof = await call('getAnchorCandidates', { libraryId, ...credentials, evidenceFor: argsFor(focused) })
                if (current()) setEvidence(previous => previous?.key === key ? { key, value: proof } : previous)
              }
            }
          } catch (error) { if (current()) setNotice(String(error.message || error)) }
          finally { owner.busy = false; if (current()) setBusy(false) }
        }
        return h('section', { className: 'dshm-review-workspace dshm-gs-actions is-workspace', 'aria-label': t('gsReviewWorkspace') },
          h('header', { className: 'dshm-review-head' }, h('h2', null, t('gsReviewWorkspace')), libraryControl,
            h('input', { className: 'dshm-gs-field', type: 'search', placeholder: t('reviewSearch'), 'aria-label': t('reviewSearch'),
              value: reviewQuery, onChange: event => setReviewQuery(event.target.value) }),
            h(Tag, { tone: value?.anchor?.automation?.enabled ? 'info' : 'warn' }, t(value?.anchor?.automation?.enabled ? 'anchorAutoEnabled' : 'anchorAutoPaused')),
            h(Button, { title: t('refresh'), disabled: busy || reading, onClick: () => refreshReview() }, t('refresh'))),
          h('nav', { className: 'dshm-gs-review-tabs', role: 'tablist', 'aria-label': t('gsReviewWorkspace') },
            [['entities', 'gsReviewEntities', provisional.length], ['terms', 'gsReviewTerms', candidates.length],
              ['merges', 'gsReviewMerges', pairTotal], ['history', 'gsReviewHistory', reviewedEntities.length + reviewedTerms.length + rejected.length]]
              .map(([id, label, count]) => h('button', { key: id, type: 'button', role: 'tab', 'aria-selected': String(reviewTab === id),
                onClick: () => { setReviewTab(id); setPicked(new Set()); setFocusedReview(''); setEvidence(null); setArmed('') } }, t(label), h('span', null, String(count))))),
          h('div', { className: 'dshm-review-batch' },
            h('label', null, h('input', { type: 'checkbox', checked: reviewRows.length > 0 && reviewRows.every(row => picked.has(row.key)),
              'aria-label': t('reviewSelectAll'), onChange: event => setPicked(event.target.checked ? new Set(reviewRows.map(row => row.key)) : new Set()) }), t('reviewSelectAll')),
            h('span', null, t('reviewSelected').replace('{n}', String(selectedRows.length))),
            reviewTab === 'history' ? batchButton('restore', 'anchorRestore') : batchButton('cancel', 'reviewCancel'),
            ['entities', 'terms'].includes(reviewTab) ? batchButton('confirm', 'reviewBatchConfirm', dirtyDraft && selectedRows.some(row => row.key === draftReview.key)) : null,
            ['entities', 'terms'].includes(reviewTab) ? h(React.Fragment, null,
              h('select', { className: 'dshm-gs-field', 'aria-label': t('reviewBatchKind'), value: batchKind, onChange: event => { setBatchKind(event.target.value); setArmed('') } },
                ['person', 'place', 'thing', 'org'].map(kind => h('option', { key: kind, value: kind }, kindText(kind)))), batchButton('kind', 'reviewApplyKind')) : null,
            ['entities', 'merges'].includes(reviewTab) ? h(React.Fragment, null,
              h('select', { className: 'dshm-gs-field', value: targetId, disabled: mergeIds.length < 2, title: t('reviewTarget'), 'aria-label': t('reviewTarget'), onChange: event => { setMergeTarget(event.target.value); setArmed('') } },
                !mergeIds.length ? h('option', { value: '' }, t('reviewTarget')) : null,
                mergeIds.map(id => h('option', { key: id, value: id }, names.get(id) || id))), batchButton('merge', 'reviewBatchMerge', mergeIds.length < 2)) : null),
          notice ? h('p', { className: 'dshm-review-notice', role: 'status' }, notice) : null,
          value?.incomplete ? h('p', { role: 'alert' }, t('gsReviewUnavailable')) : null,
          h('div', { className: 'dshm-review-body' },
            renderReviewWorkspaceList({ t, reviewRows, reading, limit, focused, picked, setPicked, setArmed, chooseRow, setLimit,
              kindText, identity, reviewTab, reviewQuery, reviewListRef, reviewMoreRef, value, busy, setScanCursor, scanKey, kinds }),
            h('aside', { className: 'dshm-review-detail' }, focused ? h(React.Fragment, null,
              h('h3', null, focused.label),
              focused.sourceId ? h(React.Fragment, null,
                focused.reviewReason ? h('p', null, focused.reviewReason) : null,
                [focused.source, focused.target].filter(Boolean).map(entity => h('article', { key: entity.id }, h('h4', null, entity.name),
                  (entity.memories || []).map(memory => h('p', { key: memory.id }, h('b', null, memory.title), ' · ', memory.preview)))),
                mergeAction(focused), rejectAction(focused, reviewTab !== 'history'))
                : h(React.Fragment, null,
                  draftReview?.key === focused.key ? h('div', { className: 'dshm-gs-action-fields' },
                    input('reviewName', draftReview.name, name => { setArmed(''); setDraftReview(previous => ({ ...previous, name })) }),
                    input('reviewAliases', draftReview.aliases, aliases => { setArmed(''); setDraftReview(previous => ({ ...previous, aliases })) }),
                    field('entityKind', h('select', { className: 'dshm-gs-field', 'aria-label': t('entityKind'), value: draftReview.kind,
                      onChange: event => { setArmed(''); setDraftReview(previous => ({ ...previous, kind: event.target.value })) } },
                    ['person', 'place', 'thing', 'org'].map(kind => h('option', { key: kind, value: kind }, kindText(kind)))))) : null,
                  evidencePanel(focused, reviewTab === 'history'),
                  h('div', { className: 'dshm-review-detail-actions' },
                    draftReview?.key === focused.key ? h(Button, { title: t('reviewSaveDraft'), disabled: busy || !dirtyDraft || !draftReview.name.trim(),
                      onClick: () => void saveReview() }, t('reviewSaveDraft')) : null,
                    reviewTab !== 'history' ? (focused.id ? action('reviewConfirmEntity', 'confirmEntities', { entityIds: [focused.id] }, () => t('saved'), dirtyDraft)
                      : h(Button, { primary: true, title: t(dirtyDraft ? 'reviewSaveDraft' : 'reviewConfirmEntity'), disabled: busy || reading || dirtyDraft || !draftReview,
                        onClick: () => void batchAction('confirm', [focused]) },
                        armed === JSON.stringify([identity, 'confirm', [focused.key], batchKind, targetId]) ? t('gsConfirmAction') : t('reviewConfirmEntity'))) : null)))
              : h('p', { className: 'dshm-review-empty' }, t('reviewChoose')))),
          h('footer', { className: 'dshm-review-foot' }, t('reviewShowing').replace('{shown}', String(Math.min(limit, reviewRows.length))).replace('{total}', String(reviewRows.length)),
            reviewTab === 'merges' && countCapped ? h('span', null, t('gsReviewDiscovered').replace('{shown}', String(pairs.length)).replace('{total}', String(pairTotal))) : null))
      }
      return h('section', { className: `dshm-gs-actions${workspace ? ' is-workspace' : ''}`, 'aria-label': t('gsReviewWorkspace') },
        !workspace ? h('h3', null, t('gsReviewWorkspace')) : null,
        libraryControl,
        !workspace ? h('p', null, t('gsReviewScope')) : null,
        h('div', { className: 'dshm-gs-action-row' },
          h('strong', null, t('gsReviewPending'), ' ', pendingLabel),
          workspace && value?.anchor?.automation ? h(Tag, { tone: value.anchor.automation.enabled ? 'info' : 'warn' },
            t(value.anchor.automation.enabled ? 'anchorAutoEnabled' : 'anchorAutoPaused')) : null,
          h(Button, { title: t('gsReviewRefresh'), disabled: busy || reading, onClick: () => { setArmed(''); setRetry(number => number + 1) } }, t('gsReviewRestart'))),
        value?.incomplete ? h('p', { role: 'alert' }, t('gsReviewUnavailable')) : null,
        notice ? h('p', { className: 'dshm-gs-action-result', role: 'status' }, notice) : null,
        workspace ? h('div', { className: 'dshm-gs-review-tabs', role: 'tablist', 'aria-label': t('gsReviewWorkspace') },
          [['entities', 'gsReviewEntities', provisional.length], ['terms', 'gsReviewTerms', candidates.length],
            ['merges', 'gsReviewMerges', pairTotal], ['history', 'gsReviewHistory', reviewedEntities.length + reviewedTerms.length + rejected.length],
            ['tools', 'gsReviewTools', null]].map(([id, label, count]) => h('button', { key: id, type: 'button', role: 'tab',
              'aria-selected': String(reviewTab === id), onClick: () => { setReviewTab(id); setEvidence(null); setArmed('') } },
            t(label), count == null ? null : h('span', null, String(count))))) : null,
        renderReviewMergeGroups({ showTab, t, groups, pairTruncated, workspace, value, pairs, pairTotal, busy, reading, setArmed,
          scanKey, setScanCursor, names, mergeAction, rejectAction, input, merge, setMerge }),
        renderReviewRejectedHistory({ showTab, t, workspace, value, rejected, names, rejectAction }),
        renderReviewEntitiesSection({ showTab, t, workspace, value, provisional, limit, setLimit, evidencePanel, action }),
        renderReviewTermsSection({ showTab, t, workspace, value, candidates, limit, setLimit, kinds, setKinds, evidencePanel, action }),
        renderReviewReviewedSection({ showTab, t, workspace, reviewedEntities, reviewedTerms, kinds, setKinds, evidencePanel, action }),
        showTab('tools') ? h('details', { open: workspace }, h('summary', null, t('relationCreate')),
          workspace ? h('div', { className: 'dshm-gs-action-fields' },
            input('gsMergeSource', merge.sourceId, sourceId => setMerge(old => ({ ...old, sourceId }))),
            input('gsMergeTarget', merge.targetId, targetId => setMerge(old => ({ ...old, targetId }))), mergeAction(merge)) : null,
          h('p', null, t('gsLinkHint')),
          h('div', { className: 'dshm-gs-action-fields' },
            input('gsLinkSource', link.fromId, fromId => setLink(old => ({ ...old, fromId }))),
            input('gsLinkTarget', link.toId, toId => setLink(old => ({ ...old, toId }))),
            field('relationKind', h('select', { className: 'dshm-gs-field', 'aria-label': t('relationKind'), value: link.kind,
              onChange: event => setLink(old => ({ ...old, kind: event.target.value })) },
            ['relation', 'commitment', 'event', 'person', 'conflict', 'supersede'].map(kind => h('option', { key: kind, value: kind }, kind)))),
            input('gsLinkConfidence', link.confidence, confidence => setLink(old => ({ ...old, confidence })), { type: 'number', min: 0, max: 1, step: .05 }),
            field('relationNote', h('textarea', { className: 'dshm-gs-field', 'aria-label': t('relationNote'), value: link.note, maxLength: 500,
              onChange: event => setLink(old => ({ ...old, note: event.target.value })) })),
            rawSelected?.kind === 'memory' ? h(Button, { title: t('focusMemory'), onClick: () => setLink(old => ({ ...old, fromId: rawSelected.rawId || rawSelected.id })) }, t('focusMemory')) : null,
            action('relationCreate', 'linkEntries', { ...link, fromId: link.fromId.trim(), toId: link.toId.trim(), confidence: Number(link.confidence) }, () => t('gsLinkDone'),
              !link.fromId.trim() || !link.toId.trim() || link.fromId.trim() === link.toId.trim() || link.note.replace(/\s/g, '').length < 8
              || link.note.length > 500 || link.confidence === '' || !Number.isFinite(Number(link.confidence)) || Number(link.confidence) < 0 || Number(link.confidence) > 1),
            h('p', null, t('gsUnlinkHint')),
            action('relationRemove', 'unlinkEntry', { fromId: link.fromId.trim(), toId: link.toId.trim(), kind: link.kind },
              result => t('gsUnlinkDone').replace('{n}', String(result?.removed ?? 0)), !link.fromId.trim() || !link.toId.trim()))) : null,
        showTab('tools') ? h('details', { open: workspace }, h('summary', null, t('relationRemove'), ' / ', t('gsSuppressMemory')),
          h('p', null, t('gsUnlinkHint')),
          visibleEdges.slice(0, 20).map(edge => h('div', { className: 'dshm-gs-action-row', key: JSON.stringify([edge.from, edge.to, edge.kind]) },
            h('span', null, `${names.get(rawId(edge.from)) || rawId(edge.from)} → ${names.get(rawId(edge.to)) || rawId(edge.to)} · ${edge.kind} · ${edge.source || 'manual'}`),
            action('relationRemove', 'unlinkEntry', { fromId: rawId(edge.from), toId: rawId(edge.to), kind: edge.kind }, result => t('gsUnlinkDone').replace('{n}', String(result?.removed ?? 0))))),
          rawSelected?.kind === 'memory' ? h('div', { className: 'dshm-gs-action-row' },
            h('p', null, t('gsSuppressMemoryHint')),
            action('gsSuppressMemory', 'updateMemory', { id: rawSelected.rawId || rawSelected.id, patch: { status: 'suppressed' } }, () => t('gsSuppressedDone'))) : null,
          h('p', null, t('gsSuppressionHint')),
          action('purgeAutoLinks', 'purgeAutoLinks', {}, result => t('purgeAutoDone').replace('{n}', String(result?.removed ?? 0))),
          action('clearSuppression', 'clearLinkSuppression', {}, result => t('clearSuppressionDone').replace('{n}', String(result?.cleared ?? 0)))) : null)
    }

    let graphModulePromise = null
    function loadGraphModule() {
      if (window.DshMemuGraph) return Promise.resolve(window.DshMemuGraph)
      if (!graphModulePromise) graphModulePromise = new Promise((resolve, reject) => {
        const script = document.createElement('script')
        script.src = '/dsh-memu-memory/ui-assets/graph-view.js'
        script.async = true
        const timer = setTimeout(() => fail(), 15000)
        const fail = () => {
          clearTimeout(timer); script.remove(); graphModulePromise = null
          reject(new Error('Graph module unavailable'))
        }
        script.onerror = fail
        script.onload = () => {
          clearTimeout(timer)
          if (!window.DshMemuGraph) { fail(); return }
          resolve(window.DshMemuGraph)
        }
        document.head.appendChild(script)
      })
      return graphModulePromise
    }

    // chrome=false 时外壳（rail / 参数弹层 / 状态栏）由 Graph Studio 工作台自己画，
    // 画布与引擎保持同一份实现：拖动、pin、弹簧链、簇作用域都不变。
    function GraphCanvas({ graph, focus, onFocus, t, chrome = true, options: controlledOptions = null,
      apiRef = null, onZoom = null, onPaint = null, onViewport = null }) {
      const ref = React.useRef(null)
      const tooltipRef = React.useRef(null)
      const viewRef = React.useRef(null)
      const latest = React.useRef({ graph, focus, onFocus, t })
      latest.current = { graph, focus, onFocus, t }
      const zoomNotify = React.useRef(onZoom)
      zoomNotify.current = onZoom
      const viewportNotify = React.useRef(onViewport)
      viewportNotify.current = onViewport
      const updating = React.useRef(false)
      const fittedKey = React.useRef(null)
      const cameraReturn = React.useRef(null)
      const cameraScene = React.useRef(null)
      const update = (view, value, selected) => {
        if (!view) return
        updating.current = true
        try {
          const previous = cameraScene.current
          if (previous?.scope !== value.cameraScope) cameraReturn.current = null
          if (value.searchActive && previous && !previous.search && previous.scope === value.cameraScope) {
            cameraReturn.current = { scope: value.cameraScope, viewport: view.viewport?.() }
          }
          const restore = !value.searchActive && previous?.search && cameraReturn.current?.scope === value.cameraScope
            ? cameraReturn.current.viewport : null
          view.update(value, selected)
          if (value.fitKey && fittedKey.current !== value.fitKey) {
            if (restore && typeof view.setViewport === 'function') view.setViewport(restore)
            else if (fittedKey.current !== null) view.fit()
            fittedKey.current = value.fitKey
          }
          cameraScene.current = { scope: value.cameraScope, search: value.searchActive === true }
        } finally { updating.current = false }
      }
      const [zoom, setZoom] = React.useState(1)
      const [settingsOpen, setSettingsOpen] = React.useState(false)
      const [options, setOptions] = React.useState({ repulsion: 120, distance: 100, center: 0, labels: true, motion: true })
      const effectiveOptions = controlledOptions || options
      const optionsRef = React.useRef(effectiveOptions)
      optionsRef.current = effectiveOptions
      const [loadError, setLoadError] = React.useState(false)
      const [attempt, setAttempt] = React.useState(0)
      React.useEffect(() => {
        const canvas = ref.current
        if (!canvas?.getContext) return undefined
        let disposed = false
        setLoadError(false)
        void loadGraphModule().then(module => {
          if (disposed) return
          const view = module.createGraphView(canvas, {
            onFocus: id => latest.current.onFocus(id),
            onZoom: value => { setZoom(value); zoomNotify.current?.(value) },
            onViewport: value => { if (!updating.current) viewportNotify.current?.(value) },
            // 主画布每重绘一次通知一次：缩略图由它直接驱动，不自己轮询。
            onPaint: () => { onPaint?.() },
            tooltip: tooltipRef.current,
            reducedMotion: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches,
            emptyLabel: latest.current.t('graphEmpty'),
          })
          viewRef.current = view
          // 只读句柄：浏览器验收与状态栏需要问「现在有几个节点被右键锁定」。
          canvas.__dshmGraphView = view
          view.configure(optionsRef.current)
          update(view, latest.current.graph, latest.current.focus)
        }).catch(() => { if (!disposed) setLoadError(true) })
        return () => {
          disposed = true
          viewRef.current?.dispose(); viewRef.current = null
          try { delete canvas.__dshmGraphView } catch {}
        }
      }, [attempt])
      React.useEffect(() => { update(viewRef.current, graph, focus) }, [graph, focus])
      React.useEffect(() => { viewRef.current?.configure(effectiveOptions) }, [effectiveOptions])
      React.useEffect(() => {
        if (!apiRef) return undefined
        apiRef.current = {
          zoom: factor => viewRef.current?.zoom(factor),
          fit: () => viewRef.current?.fit(),
          viewport: () => viewRef.current?.viewport?.(),
          unpinAll: () => viewRef.current?.unpinAll?.(),
          relayout: () => viewRef.current?.relayout?.(),
          exportPng: () => ref.current?.toDataURL?.('image/png') || '',
        }
        return () => { apiRef.current = null }
      }, [apiRef])
      const icon = (label, text, action, extra = {}) => h('button', {
        type: 'button', className: 'dshm-graph-icon', title: t(label), 'aria-label': t(label), onClick: action, ...extra,
      }, text)
      return h('div', { className: 'dshm-graph-viewport' },
        chrome ? h('div', { className: 'dshm-graph-toolbar' },
          icon('graphZoomOut', '-', () => viewRef.current?.zoom(.8)),
          h('output', { className: 'dshm-graph-scale', 'aria-label': t('graphView') }, Math.round(zoom * 100) + '%'),
          icon('graphZoomIn', '+', () => viewRef.current?.zoom(1.25)),
          icon('graphFit', '⛶', () => viewRef.current?.fit()),
          icon('graphUnpinAll', '⊙', () => viewRef.current?.unpinAll?.()),
          icon('graphRelayout', '↻', () => viewRef.current?.relayout?.()),
          icon('graphOptions', h(GlyphSliders), () => setSettingsOpen(value => !value), { 'aria-expanded': settingsOpen })) : null,
        chrome && settingsOpen ? h('div', { className: 'dshm-graph-options' },
          [['repulsion', 'graphRepulsion', 30, 350, 5], ['distance', 'graphDistance', 40, 220, 5],
            ['center', 'graphCenter', 0, 3, .05]].map(([key, label, min, max, step]) =>
            h('label', { key }, t(label), h('input', { type: 'range', min, max, step, value: options[key],
              'aria-label': t(label), title: t(label),
              onChange: event => setOptions(value => ({ ...value, [key]: Number(event.target.value) })) }))),
          [['labels', 'graphLabels'], ['motion', 'graphMotion']].map(([key, label]) =>
            h('div', { key, style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 } },
              h('span', null, t(label)),
              h(Toggle, { checked: options[key] === true, label: t(label),
                onChange: value => setOptions(current => ({ ...current, [key]: value })) }))),
          h('div', { className: 'dshm-graph-actions' },
            h(Button, { title: t('graphUnpinAll'), onClick: () => viewRef.current?.unpinAll?.() }, t('graphUnpinAll')),
            h(Button, { title: t('graphRelayout'), onClick: () => viewRef.current?.relayout?.() }, t('graphRelayout')))) : null,
        h('canvas', { ref, className: 'dshm-graph-canvas', role: 'img', tabIndex: 0, 'aria-label': t('graphView') }),
        h('div', { ref: tooltipRef, className: 'dshm-graph-tooltip', hidden: true, 'aria-hidden': true }),
        loadError ? h('div', { className: 'dshm-graph-error', role: 'alert' },
          h('button', { className: 'dshm-btn', type: 'button', onClick: () => setAttempt(value => value + 1) }, t('graphLoadError'))) : null)
    }

    function RelationshipPanel({ call, libraryId, entities, files, t }) {
      const [from, setFrom] = React.useState('')
      const [to, setTo] = React.useState('')
      const [snapshot, setSnapshot] = React.useState(null)
      const [message, setMessage] = React.useState('')
      React.useEffect(() => {
        setFrom(''); setTo(''); setSnapshot(null)
      }, [libraryId])
      React.useEffect(() => {
        if (!message) return undefined
        const timer = setTimeout(() => setMessage(''), 2600)
        return () => clearTimeout(timer)
      }, [message])
      React.useEffect(() => {
        let alive = true
        setSnapshot(null)
        if (from && to && from !== to) void call('getRelationship', { libraryId, fromId: from, toId: to })
          .then(value => { if (alive) setSnapshot(value.relationship || { state: {} }) })
          .catch(error => { if (alive) setMessage(String(error.message || error)) })
        return () => { alive = false }
      }, [call, libraryId, from, to])
      const options = entities.map(entity => h('option', { key: entity.id, value: entity.id }, entity.name))
      return h('details', null, h('summary', null, t('relationState')),
        h('div', { className: 'dshm-graph-tools' },
          h('select', { value: from, title: t('focusMemory'), onChange: event => setFrom(event.target.value) }, h('option', { value: '' }, '—'), options),
          ' → ', h('select', { value: to, title: t('relationTarget'), onChange: event => setTo(event.target.value) }, h('option', { value: '' }, '—'), options)),
        snapshot ? h('form', { key: from + to + (snapshot.revision || 0), onSubmit: async event => {
          event.preventDefault()
          const values = new FormData(event.currentTarget)
          const state = {}
          for (const key of ['familiarity', 'trust', 'warmth']) state[key] = values.get(key) === '' ? null : Number(values.get(key))
          for (const key of ['boundaries', 'callbacks', 'openPromises']) state[key] = String(values.get(key) || '').split('\n').map(value => value.trim()).filter(Boolean)
          try {
            const value = await call('updateRelationship', { libraryId, fromId: from, toId: to, state, evidenceIds: [values.get('evidence')], reason: values.get('reason') })
            setSnapshot(value.relationship); setMessage(t('saved')); notifyMemoryWrite('relation', libraryId)
          } catch (error) { setMessage(String(error.message || error)) }
        } },
          h('div', { className: 'dshm-graph-tools' }, ['familiarity', 'trust', 'warmth'].map(key => h('label', { key }, t(key),
            h('input', { type: 'number', name: key, min: 0, max: 1, step: .05, defaultValue: snapshot.state?.[key] ?? '' })))),
          ['boundaries', 'callbacks', 'openPromises'].map(key => h('label', { key, className: 'dshm-relation-field' }, t(key),
            h('textarea', { name: key, rows: 2, defaultValue: (snapshot.state?.[key] || []).join('\n') }))),
          h('div', { className: 'dshm-graph-tools' },
            h('select', { name: 'evidence', required: true, title: t('relationEvidence'), defaultValue: snapshot.evidenceIds?.[0] || '' },
              h('option', { value: '' }, t('relationEvidence')), files.map(file => h('option', { key: file.id, value: file.id }, file.title || file.id))),
            h('input', { name: 'reason', required: true, minLength: 8, placeholder: t('relationNote'), defaultValue: snapshot.reason || '' }),
            h('button', { type: 'submit', className: 'dshm-btn', style: S.btn }, t('save'))),
          snapshot.history?.length ? h('details', null, h('summary', null, t('relationHistory') + ' (' + snapshot.history.length + ')'),
            snapshot.history.slice(-10).reverse().map((item, index) => h('p', { key: index }, item.validFrom + ' → ' + item.validTo + ' · ' + item.reason))) : null) : null,
        message ? h('p', { role: 'status' }, message) : null)
    }

    function useGraphManagement({ call, active, libraryId, libraries, sessionId, domain, query, nodeKind, nodeStatus, includeOrphans, focusId, focusLibraryId, refreshKey, t }) {
      const [cursor, setCursor] = React.useState(null)
      const [retry, setRetry] = React.useState(0)
      const [page, setPage] = React.useState(null)
      const key = JSON.stringify([active, libraryId, libraries?.map(lib => lib.id), sessionId, domain, query, nodeKind, nodeStatus, includeOrphans, focusId, focusLibraryId, refreshKey, retry])
      const offset = cursor?.key === key ? cursor.offset : 0
      const requestKey = JSON.stringify([key, offset, cursor?.key === key ? cursor.revision : null])
      const request = React.useRef(null)
      if (request.current?.key !== requestKey) {
        if (request.current) request.current.alive = false
        request.current = { key: requestKey, alive: true }
      }
      const owner = request.current
      React.useEffect(() => {
        owner.alive = true
        if (!active || !libraryId) return () => { owner.alive = false }
        const current = () => owner.alive && request.current === owner
        setPage({ key: requestKey, loading: true })
        void (async () => {
          let start = offset, expected = cursor?.key === key ? cursor.revision : undefined
          const changed = () => Object.assign(new Error(t('gsManagerChanged')), { code: 'GRAPH_MANAGEMENT_CHANGED' })
          const read = async (id, position, limit, revision) => {
            const args = { overview: true, management: true, libraryId: id, ...(sessionId && libraryId !== 'all' ? { sessionId } : {}),
              domain: domain || undefined, ...(nodeKind ? { nodeKind } : {}), ...(nodeStatus ? { nodeStatus } : {}),
              includeOrphans, depth: 0, limit, offset: position }
            const value = await call('getGraph', { ...args, ...(focusId ? { focusId } : query ? { query } : {}) })
            if (!current()) return null
            if (revision !== undefined && value?.revision !== revision) throw changed()
            const nodes = value?.nodes, next = position + (nodes?.length || 0)
            if (value?.overview !== true || value.mode !== 'detail' || !Array.isArray(nodes) || nodes.length > limit
              || !Number.isSafeInteger(value.total) || value.total < next
              || nodes.some(node => typeof node.id !== 'string' || node.kind === 'cluster')
              || new Set(nodes.map(node => node.id)).size !== nodes.length
              || (value.nextOffset ?? null) !== (next < value.total ? next : null)
              || next < value.total && (!nodes.length || !value.revision)) throw changed()
            return value
          }
          for (let attempt = 0; current(); attempt++) {
            try {
              let value
              if (libraryId === 'all') {
                const books = (libraries || []).filter(lib => !focusId || lib.id === focusLibraryId)
                const snapshots = new Array(books.length)
                let index = 0
                // Only metadata and one display page: no full-library fan-out.
                await Promise.all(Array.from({ length: Math.min(4, books.length) }, async () => {
                  while (current() && index < books.length) {
                    const i = index++
                    snapshots[i] = await read(books[i].id, 0, 1)
                  }
                }))
                if (!current()) return
                const revision = JSON.stringify(books.map((lib, i) => [lib.id, snapshots[i].revision, snapshots[i].total]))
                if (expected !== undefined && revision !== expected) throw changed()
                const total = snapshots.reduce((sum, snapshot) => sum + snapshot.total, 0)
                if (start > total) throw changed()
                const nodes = [], edges = []
                let base = 0
                for (let i = 0; i < books.length && nodes.length < 60; i++) {
                  const snapshot = snapshots[i], id = books[i].id
                  if (start < base + snapshot.total) {
                    const offset = Math.max(0, start - base), limit = Math.min(60 - nodes.length, snapshot.total - offset)
                    const page = offset === 0 && limit <= snapshot.nodes.length ? snapshot : await read(id, offset, limit, snapshot.revision)
                    if (!current()) return
                    if (page.total !== snapshot.total) throw changed()
                    const key = raw => JSON.stringify([id, raw])
                    nodes.push(...page.nodes.map(node => ({ ...node, rawId: node.id, id: key(node.id), libraryId: id })))
                    edges.push(...(page.edges || []).map(edge => ({ ...edge, from: key(edge.from), to: key(edge.to), libraryId: id })))
                  }
                  base += snapshot.total
                }
                value = { nodes, edges, total, revision, nextOffset: start + nodes.length < total ? start + nodes.length : null }
              } else {
                value = await read(libraryId, start, 60, expected)
                if (!current()) return
                value = { ...value, nodes: value.nodes.map(node => ({ ...node, libraryId })) }
              }
              setPage({ ...value, key: requestKey, offset: start, loading: false })
              return
            } catch (failure) {
              if (!current()) return
              if (failure?.code === 'GRAPH_MANAGEMENT_CHANGED' && attempt < 2) { start = 0; expected = undefined; continue }
              setPage({ key: requestKey, nodes: [], edges: [], offset: 0, loading: false,
                error: (focusId ? t('gsManagerUnavailable') + ': ' : '') + String(failure?.message || failure) })
              return
            }
          }
        })()
        return () => { owner.alive = false }
      }, [call, requestKey])
      const loaded = page?.key === requestKey ? page : null
      return { ...(loaded || {}), nodes: loaded?.nodes || [], edges: loaded?.edges || [],
        loading: !!active && !!libraryId && (!loaded || loaded.loading),
        previous: () => loaded && setCursor({ key, offset: Math.max(0, loaded.offset - 60), revision: loaded.revision }),
        next: () => Number.isInteger(loaded?.nextOffset) && setCursor({ key, offset: loaded.nextOffset, revision: loaded.revision }),
        refresh: () => { setCursor(null); setRetry(value => value + 1) } }
    }

    // 关系图的库选择器里，全局记忆不是一个私有库；用一个不可能与库 id 冲突的
    // 占位值走同一套选择控件，避免再加一排 scope 按钮。
    const GLOBAL_GRAPH_ID = '__global__'
    // Graph Studio 工作台：界面按 graph-studio/index.html 逐块复刻（顶栏 / 竖排工具 /
    // 画布浮动控件 / 检视面板 / 管理表格 / 状态栏），尺寸按 WebUI 收敛、颜色走 DSH
    // token 跟随宿主明暗。数据仍走插件 getGraph/listEntities，画布仍是 GraphCanvas +
    // 自研引擎，所以节点连接、拖动即固定、弹簧链、簇作用域这些手感一个都没改。
    const GS_NODE_COLORS = Object.freeze({
      memory: '#618fcd', must: '#d97768', short: '#8a93a6', entity: '#36a582',
      provisional: '#b9963f', global: '#8b7bd8', missing: '#92959c',
    })
    const gsKind = node => node.missing ? 'missing'
      : node.kind === 'global' ? 'global'
        : node.kind !== 'memory' ? (node.status === 'provisional' ? 'provisional' : 'entity') : 'memory'
    const gsColor = node => GS_NODE_COLORS[gsKind(node)]
    const gsCompactId = value => {
      const id = String(value ?? '')
      return id.length > 8 ? `${id.slice(0, 4)}…${id.slice(-3)}` : id
    }

    function GraphStudioMinimap({ active, t, notifyRef = null }) {
      const ref = React.useRef(null)
      React.useEffect(() => {
        if (!active || typeof document === 'undefined') return undefined
        const paint = () => {
          const target = ref.current
          if (!target?.getContext) return
          const source = document.querySelector('.dshm-gs-stage canvas.dshm-graph-canvas')
          const context = target.getContext('2d')
          if (!source || !context) return
          context.clearRect(0, 0, target.width, target.height)
          try { context.drawImage(source, 0, 0, target.width, target.height) } catch {}
        }
        // 只由主画布的 onPaint 驱动：空闲期主画布不重绘，缩略图就一帧不画。
        // 不额外轮询，避免空闲时由缩略图触发持续绘制。
        if (notifyRef) notifyRef.current = paint
        paint()
        return () => { if (notifyRef) notifyRef.current = null }
      }, [active])
      return h('div', { className: 'dshm-gs-minimap' },
        h('h4', null, t('gsMinimap')),
        h('canvas', { ref, width: 158, height: 104, 'aria-label': t('gsMinimap') }))
    }

    // 规则筛选读显示层 rule。老版本插件的自动边没有 evidence.rule（handoff: 旧
    // suppression 键就是 'auto'），这里按 source==='auto' 兜底成 'auto' 桶——
    // 这样新客户端配旧后端/旧数据也不会出现「一条规则都没有」；新写入带真实规则。
    const GS_RULE_LABEL_KEYS = Object.freeze({
      'entity-mention': 'gsRuleMention', conflict: 'gsRuleConflict', supersede: 'gsRuleSupersede',
      'fact-key': 'gsRuleFactKey', 'worker-quote': 'gsRuleWorkerQuote', auto: 'gsRuleAuto',
    })
    const graphRuleOf = edge => edge.rule || (edge.source === 'auto' ? 'auto' : null)
    const graphRuleText = (rule, t) => GS_RULE_LABEL_KEYS[rule] ? t(GS_RULE_LABEL_KEYS[rule]) : String(rule)

    function buildGraphBranchModel({ branchNodes, branchEdges, branchId, degree }) {
      const branchNode = branchNodes.find(node => node.id === branchId) || null
      const tier1 = branchId ? branchEdges.filter(edge => edge.from === branchId || edge.to === branchId)
        .map(edge => ({ id: edge.from === branchId ? edge.to : edge.from, edge })) : []
      const tier1Ids = new Set(tier1.map(item => item.id))
      const tier2 = branchId ? branchEdges.filter(edge => tier1Ids.has(edge.from) || tier1Ids.has(edge.to))
        .map(edge => ({ id: tier1Ids.has(edge.from) ? edge.to : edge.from, edge }))
        .filter(item => item.id !== branchId && !tier1Ids.has(item.id)) : []
      return { branchNode, tier1, tier2, degree: degree.get(branchId) ?? 0 }
    }

    function renderGraphBranch({ t, branchNodes, branchEdges, branchId, view, titles, degree,
      locateManaged, setFocus, setView, setInspectorOpen }) {
      const { branchNode, tier1, tier2, degree: branchDegree } = buildGraphBranchModel({ branchNodes, branchEdges, branchId, degree })
      const branchRow = item => {
        const other = branchNodes.find(node => node.id === item.id) || { kind: 'memory' }
        return h('div', { key: `${item.id}:${item.edge.from}:${item.edge.to}`, className: 'dshm-gs-br-item' },
          h('i', { className: `dshm-gs-br-dot dshm-gs-c-${gsKind(other)}` }),
          h('div', { className: 'dshm-gs-br-col' },
            h('div', { className: 'dshm-gs-br-nm', onClick: () => { if (view === 'manage') locateManaged(other); else { setFocus(item.id); setView('graph') } } },
              other.title || titles.get(item.id) || item.id),
            h('div', { className: 'dshm-gs-br-meta' },
              `${item.edge.kind || 'link'} · ${item.edge.source === 'auto' ? t('graphAutoLink') : t('edgeFilterManual')}`)),
          h('button', { type: 'button', className: 'dshm-gs-mini', title: t('gsLocate'),
            onClick: () => { if (view === 'manage') locateManaged(other); else { setFocus(item.id); setView('graph'); setInspectorOpen(true) } } }, t('gsLocate')))
      }
      return h('aside', { className: 'dshm-gs-branch' },
        h('div', { className: 'dshm-gs-br-head' },
          h('h3', null, t('gsBranch')), h('p', null, t('gsBranchHint'))),
        h('div', { className: 'dshm-gs-br-body' },
          branchNode ? h(React.Fragment, null,
            h('div', { className: 'dshm-gs-br-hero' },
              h('div', { className: `dshm-gs-glyph dshm-gs-c-${gsKind(branchNode)}` }, '◆'),
              h('div', { className: 'dshm-gs-hero-t' },
                h('b', null, String(branchNode.title || branchNode.id)),
                h('span', null, `${t('gsDegree')} ${branchNode.degree ?? branchDegree}`))),
            h('div', { className: 'dshm-gs-br-sec' },
              h('h4', null, `${t('gsTier1')} (${tier1.length})`),
              tier1.slice(0, 30).map(branchRow)),
            tier2.length ? h('details', { className: 'dshm-gs-fold' },
              h('summary', null, `${t('gsTier2')} (${tier2.length})`),
              tier2.slice(0, 30).map(branchRow)) : null)
            : h('div', { className: 'dshm-gs-br-empty' }, t('gsNoSelection'))))
    }

    function renderGraphInspectorBody({ t, selected, degree, focusEdges, focus, titles, libraries, graphLibrary, showGlobal,
      call, entities, panelFiles, graphTotals, visibleEdges, autoCount, pendingCount, setFocus }) {
      return selected
        ? h(React.Fragment, null,
          h('div', { className: 'dshm-gs-sec' },
            h('div', { className: 'dshm-gs-hero' },
              h('div', { className: `dshm-gs-glyph dshm-gs-c-${gsKind(selected)}`, 'aria-hidden': 'true' },
                selected.kind === 'memory' ? '●' : '◆'),
              h('div', { className: 'dshm-gs-hero-t' },
                h('h3', null, String(selected.title || selected.id)),
                h('div', { className: 'dshm-gs-tags' },
                  h('span', { className: 'dshm-gs-tag' }, String(selected.kind || 'memory')),
                  selected.layer ? h('span', { className: 'dshm-gs-tag neutral' }, String(selected.layer)) : null,
                  // Memory nodes carry their domain from the server; entity nodes do not.
                  selected.domain ? h('span', { className: 'dshm-gs-tag neutral' }, domainText(t, selected.domain)) : null,
                  selected.status === 'provisional' ? h('span', { className: 'dshm-gs-tag warn' }, t('gsPending')) : null))),
            h('dl', { className: 'dshm-gs-kv' },
              h('dt', null, 'ID'), h('dd', null, String(selected.rawId || selected.id)),
              h('dt', null, t('gsDegree')), h('dd', null, String(degree.get(selected.id) || 0)),
              h('dt', null, t('gsStrength')), h('dd', null, Number(selected.strength || 0).toFixed(2)))),
          h('div', { className: 'dshm-gs-sec' },
            h('div', { className: 'dshm-gs-sec-head' }, h('h3', null, t('relations')),
              h('span', { className: 'dshm-gs-count' }, String(focusEdges.length))),
            h('div', { className: 'dshm-gs-edge-list' }, focusEdges.slice(0, 20).map(edge => {
              const other = edge.from === focus ? edge.to : edge.from
              return h('div', { key: `${edge.from}:${edge.to}:${edge.kind || ''}`, className: 'dshm-gs-edge',
                onClick: () => setFocus(other) },
              h('div', { className: 'dshm-gs-edge-top' },
                h('span', { className: 'dshm-gs-edge-arrow' },
                  `${titles.get(edge.from) || edge.from} → ${titles.get(edge.to) || edge.to}`),
                h('span', { className: 'dshm-gs-conf' }, Number(edge.confidence || 0).toFixed(2))),
              edge.note ? h('p', { className: 'dshm-gs-why' }, String(edge.note)) : null,
              edge.evidence ? h('p', { className: 'dshm-gs-why' },
                [edge.evidence.surface, edge.evidence.field, Number.isInteger(edge.evidence.offset) ? '@' + edge.evidence.offset : ''].filter(Boolean).join(' · ')) : null,
              h('div', { className: 'dshm-gs-meta' },
                h('span', { className: 'dshm-gs-tag neutral' }, String(edge.kind || 'relation')),
                h('span', { className: 'dshm-gs-tag neutral' }, libraryOptionLabel(libraries.find(lib => lib.id === (edge.libraryId || graphLibrary)) || { id: edge.libraryId || graphLibrary }, libraries)),
                h('span', { className: `dshm-gs-tag ${edge.source === 'auto' ? 'auto' : 'manual'}` },
                  edge.source === 'auto' ? t('graphAutoLink') : t('edgeFilterManual')),
                edge.rule ? h('span', { className: 'dshm-gs-tag neutral' }, graphRuleText(edge.rule, t)) : null))
            }))),
          showGlobal ? null : h('details', { className: 'dshm-gs-fold' },
            h('summary', null, t('relations')),
            h(RelationshipPanel, { key: graphLibrary, call, libraryId: graphLibrary, entities, files: panelFiles, t })))
        : h(React.Fragment, null,
          h('div', { className: 'dshm-gs-stats' },
            [[t('gsNodes'), graphTotals.nodes], [t('gsEdges'), graphTotals.edges],
              [t('gsVisible'), visibleEdges.length], [t('gsAutoEdges'), autoCount],
              [t('gsPending'), pendingCount]].map(([label, value]) =>
              h('div', { key: label, className: 'dshm-gs-stat' }, h('b', null, String(value)), h('span', null, label)))),
          h('div', { className: 'dshm-gs-hintbox' }, t('gsShortcuts')),
          h('div', { className: 'dshm-gs-hintbox' }, t('graphPinHint'), ' · ', t('graphScopeHint')))
    }

    function renderGraphInspector(props) {
      const { t, selected } = props
      return h('aside', { className: 'dshm-gs-inspector' },
        h('div', { className: 'dshm-gs-ins-head' },
          h('div', { className: 'dshm-gs-ins-title' },
            h('h2', null, t('gsInspector')),
            h('span', { className: 'dshm-gs-count' }, selected ? String(selected.title || selected.id) : t('gsNoSelection'))),
          h('p', null, t('gsInspectorHint'))),
        h('div', { className: 'dshm-gs-ins-body' },
          renderGraphInspectorBody(props)))
    }

    function renderGraphManager({ t, libraries, managementLibrary, setMgrLib, setMgrSelected, setMgrFocus, setMgrArmed, cancelEdit,
      mgrOrphans, setMgrOrphans, mgrKind, setMgrKind, mgrStatus, setMgrStatus, mgrSort, setMgrSort,
      writable, removeArmed, selectedManagerNode, mgrBusy, management, removeSelected, mgrDeleteRefused, mgrSelected,
      editBusy, editNode, addOpen, setAddOpen, addTargetLib, setAddLib, draft, setDraft, canAdd, addNode,
      editOpen, editDraft, editOwnerKey, editLayers, setEditDraft, canSave, saveEdit, branchWidth, startBranchResize,
      branchPanel, managedFocus, mgrFocus, manageRows, locateManaged, setView }) {
      return h('section', { className: 'dshm-gs-manager' },
        h('div', { className: 'dshm-gs-mgr-head' },
          h('select', { className: 'dshm-gs-field', value: managementLibrary, disabled: !libraries.length,
            title: t('gsManagerScope'), 'aria-label': t('gsManagerScope'), onChange: event => {
              setMgrLib(event.target.value); setMgrSelected(''); setMgrFocus(null); setMgrArmed(''); cancelEdit()
            } },
          h('option', { value: 'all' }, t('gsAllLibraries')),
          libraries
            .map(lib => h('option', { key: lib.id, value: lib.id }, libraryOptionLabel(lib, libraries)))),
          h('label', { className: 'dshm-gs-btn', title: t('gsIncludeOrphans') },
            h('input', { type: 'checkbox', checked: mgrOrphans, 'aria-label': t('gsIncludeOrphans'), onChange: event => {
              setMgrOrphans(event.target.checked); setMgrFocus(null); setMgrSelected(''); setMgrArmed('')
            } }), t('gsIncludeOrphans')),
          h('select', { className: 'dshm-gs-field', value: mgrKind, 'aria-label': t('gsAllKinds'),
            onChange: event => { setMgrKind(event.target.value); setMgrSelected(''); setMgrFocus(null); setMgrArmed(''); cancelEdit() } },
          h('option', { value: '' }, t('gsAllKinds')),
          ['memory', 'person', 'place', 'thing', 'org', 'global'].map(kind =>
            h('option', { key: kind, value: kind }, kind))),
          h('select', { className: 'dshm-gs-field', value: mgrStatus, 'aria-label': t('gsAllStatus'),
            onChange: event => { setMgrStatus(event.target.value); setMgrSelected(''); setMgrFocus(null); setMgrArmed(''); cancelEdit() } },
          h('option', { value: '' }, t('gsAllStatus')),
          [['confirmed', 'gsConfirmed'], ['provisional', 'gsPending']].map(([value, label]) =>
            h('option', { key: value, value }, t(label)))),
          h('label', { className: 'dshm-gs-mgr-sort' }, h('span', null, t('gsSort')),
            h('select', { className: 'dshm-gs-field', value: mgrSort, 'aria-label': t('gsSort'),
              onChange: event => setMgrSort(event.target.value) },
            [['degree', 'gsDegree'], ['strength', 'gsStrength'], ['title', 'gsTitle'], ['id', 'gsNodes']].map(([value, label]) =>
              h('option', { key: value, value }, t(label))))),
          writable ? h('button', { type: 'button', className: `dshm-gs-btn${removeArmed ? ' is-danger' : ''}`,
            title: t('gsRemoveNodeHint'), 'aria-label': t('gsRemoveNode'), disabled: !selectedManagerNode || mgrBusy || management.loading,
            onClick: () => { void removeSelected() } },
          removeArmed ? (mgrDeleteRefused === mgrSelected ? t('relationConfirm') + '!' : t('confirmDelete')) : t('gsRemoveNode')) : null,
          writable ? h('button', { type: 'button', className: 'dshm-gs-btn', title: t('gsEditNode'),
            'aria-label': t('gsEditNode'), disabled: !selectedManagerNode || mgrBusy || editBusy || management.loading,
            onClick: () => { void editNode() } }, t('gsEditNode')) : null,
          writable ? h('button', { type: 'button', className: 'dshm-gs-btn', title: t('gsAddNode'),
            disabled: !managementLibrary, 'aria-expanded': String(addOpen), onClick: () => { cancelEdit(); setAddOpen(value => !value) } }, t('gsAddNode')) : null),
        addOpen && writable ? h('div', { className: 'dshm-gs-mgr-add' },
          h('select', { className: 'dshm-gs-field', value: addTargetLib, title: t('gsAddLibrary'), 'aria-label': t('gsAddLibrary'),
            onChange: event => setAddLib(event.target.value), disabled: managementLibrary !== 'all' },
          libraries
            .map(lib => h('option', { key: lib.id, value: lib.id }, libraryOptionLabel(lib, libraries)))),
          h('div', { className: 'dshm-gs-seg', role: 'group', 'aria-label': t('gsAddNode') },
            h('button', { type: 'button', 'aria-pressed': String(draft.type === 'memory'),
              onClick: () => setDraft(value => ({ ...value, type: 'memory' })) }, t('gsNodeMemory')),
            h('button', { type: 'button', 'aria-pressed': String(draft.type === 'entity'),
              onClick: () => setDraft(value => ({ ...value, type: 'entity' })) }, t('gsNodeEntity'))),
          draft.type === 'memory'
            ? h('input', { className: 'dshm-gs-field', value: draft.title, placeholder: t('memoryTitle'), 'aria-label': t('memoryTitle'),
              onChange: event => setDraft(value => ({ ...value, title: event.target.value })) })
            : h('input', { className: 'dshm-gs-field', value: draft.name, placeholder: t('entityName'), 'aria-label': t('entityName'),
              onChange: event => setDraft(value => ({ ...value, name: event.target.value })) }),
          draft.type === 'memory'
            ? h('select', { className: 'dshm-gs-field', value: draft.layer, 'aria-label': t('gsLayer'),
              onChange: event => setDraft(value => ({ ...value, layer: event.target.value })) },
            ['long_term', 'short_term', 'must_remember'].map(layer => h('option', { key: layer, value: layer }, enumText(t, LAYER_LABELS, layer))))
            : h('select', { className: 'dshm-gs-field', value: draft.kind, 'aria-label': t('gsKind'),
              onChange: event => setDraft(value => ({ ...value, kind: event.target.value })) },
            ['person', 'place', 'thing', 'org'].map(kind => h('option', { key: kind, value: kind }, kind))),
          h('div', { className: 'dshm-gs-add-actions' },
            h('button', { type: 'button', className: 'dshm-gs-btn', disabled: !canAdd, onClick: () => { void addNode() } }, t('add')),
            h('button', { type: 'button', className: 'dshm-gs-btn', onClick: () => setAddOpen(false) }, t('cancelDelete'))),
          draft.type === 'memory'
            ? h('textarea', { className: 'dshm-gs-field', value: draft.content, placeholder: t('memoryContent'), 'aria-label': t('memoryContent'),
              onChange: event => setDraft(value => ({ ...value, content: event.target.value })) })
            : null) : null,
        editOpen && editDraft?.ownerKey === editOwnerKey ? h('div', { className: 'dshm-gs-mgr-add' },
          h('select', { className: 'dshm-gs-field', value: editDraft.libraryId, disabled: true, title: t('gsAddLibrary'), 'aria-label': t('gsAddLibrary') },
            h('option', { value: editDraft.libraryId },
              libraryOptionLabel(libraries.find(lib => lib.id === editDraft.libraryId) || { id: editDraft.libraryId }, libraries))),
          h('div', { className: 'dshm-gs-seg', role: 'group', 'aria-label': t('gsEditNode') },
            h('button', { type: 'button', 'aria-pressed': 'true', disabled: true },
              editDraft.kind === 'memory' ? t('gsNodeMemory') : t('gsNodeEntity'))),
          editDraft.kind === 'memory'
            ? h('input', { className: 'dshm-gs-field', value: editDraft.title, placeholder: t('memoryTitle'), 'aria-label': t('memoryTitle'),
              onChange: event => setEditDraft(value => ({ ...value, title: event.target.value })) })
            : h('input', { className: 'dshm-gs-field', value: editDraft.name, placeholder: t('entityName'), 'aria-label': t('entityName'),
              onChange: event => setEditDraft(value => ({ ...value, name: event.target.value })) }),
          editDraft.kind === 'memory'
            ? h('select', { className: 'dshm-gs-field', value: editDraft.layer, 'aria-label': t('gsLayer'),
              onChange: event => setEditDraft(value => ({ ...value, layer: event.target.value })) },
            editLayers.map(layer => h('option', { key: layer, value: layer }, enumText(t, LAYER_LABELS, layer))))
            : h('input', { className: 'dshm-gs-field', value: editDraft.aliases, placeholder: t('entityAliases'), 'aria-label': t('entityAliases'),
              onChange: event => setEditDraft(value => ({ ...value, aliases: event.target.value })) }),
          h('div', { className: 'dshm-gs-add-actions' },
            h('button', { type: 'button', className: 'dshm-gs-btn', disabled: !canSave, onClick: () => { void saveEdit() } }, t('save')),
            h('button', { type: 'button', className: 'dshm-gs-btn', onClick: cancelEdit }, t('cancelDelete'))),
          editDraft.kind === 'memory'
            ? h('textarea', { className: 'dshm-gs-field', value: editDraft.content, placeholder: t('memoryContent'), 'aria-label': t('memoryContent'),
              onChange: event => setEditDraft(value => ({ ...value, content: event.target.value })) })
            : null) : null,
        h('div', { className: 'dshm-gs-mgr-body', style: { '--gs-br-w': `${branchWidth}px` } },
          h('div', { className: 'dshm-gs-mgr-scroll' },
            mgrOrphans ? h('div', { className: 'dshm-gs-mgr-focus', role: 'note' }, t('orphanPruneHint')) : null,
            managedFocus ? h('div', { className: 'dshm-gs-mgr-focus', role: 'status' }, t('gsManagerFocus')
              .replace('{library}', mgrFocus.libraryId || managementLibrary).replace('{id}', managedFocus)) : null,
            h('div', { className: 'dshm-gs-mgr-thead' },
            h('span', null, ''), h('span', null, 'ID'), h('span', null, t('gsTitle')),
            h('span', null, t('gsKind')), h('span', null, t('gsStatus')), h('span', null, t('gsLayer')),
            h('span', { className: 'num' }, t('gsDegree')), h('span', { className: 'num' }, t('gsStrength')),
            h('span', null, t('gsAction'))),
          management.error ? h('div', { className: 'dshm-gs-mgr-empty', role: 'alert' }, management.error) : null,
          manageRows.length ? manageRows.map(node => h('div', {
            key: node.id, className: `dshm-gs-mgr-row${mgrSelected === node.id ? ' sel' : ''}`,
            onClick: () => { cancelEdit(); setMgrSelected(node.id) },
          },
          h('span', { className: 'dshm-gs-mgr-dot' }, h('i', { className: `dshm-gs-swatch dshm-gs-c-${gsKind(node)}` })),
          h('span', { className: 'dshm-gs-mgr-id', title: String(node.rawId || node.id) },
            gsCompactId(node.rawId || node.id)),
          h('span', { className: 'dshm-gs-mgr-title', title: String(node.title || node.rawId || node.id) },
            String(node.title || node.rawId || node.id),
            managementLibrary === 'all' ? h('small', { className: 'dshm-gs-mgr-library' },
              libraryOptionLabel(libraries.find(lib => lib.id === node.libraryId) || { id: node.libraryId }, libraries)) : null),
          h('span', null, String(node.kind || 'memory')),
          h('span', null, node.kind === 'memory' ? enumText(t, STATUS_LABELS, node.status || 'active')
            : node.status === 'provisional' ? t('gsPending')
              : node.status === 'confirmed' ? t('gsConfirmed') : node.status === 'archived' ? t('stArchived') : '—'),
          h('span', null, node.layer ? enumText(t, LAYER_LABELS, node.layer) : '—'),
          h('span', { className: 'num' }, String(node.degree || 0)),
          h('span', { className: 'num' }, Number(node.strength || 0).toFixed(2)),
          h('span', { className: 'dshm-gs-mgr-ops' },
            h('button', { type: 'button', className: 'dshm-gs-mini', title: t('gsViewBranch'),
              onClick: event => { event.stopPropagation(); setMgrSelected(node.id); setView('manage') } }, t('gsViewBranch')),
            h('button', { type: 'button', className: 'dshm-gs-mini', title: t('gsLocate'),
              onClick: event => { event.stopPropagation(); locateManaged(node) } }, t('gsLocate')))))
            : h('div', { className: 'dshm-gs-mgr-empty' }, t(!managementLibrary ? 'gsManagerChoose' : management.loading ? 'loading' : 'gsNoMatch'))),
          h('button', { type: 'button', className: 'dshm-gs-br-resizer', title: t('gsResize'),
            'aria-label': t('gsResize'), onPointerDown: startBranchResize }),
          branchPanel),
        h('div', { className: 'dshm-gs-mgr-foot' },
          h('span', null, selectedManagerNode?.rawId || mgrSelected || '—'),
          managedFocus ? h('button', { type: 'button', className: 'dshm-gs-btn', title: t('gsManagerBack'),
            onClick: () => { setMgrFocus(null); setMgrSelected(''); cancelEdit() } }, t('gsManagerBack')) : null,
          h('button', { type: 'button', className: 'dshm-gs-btn', title: t('refresh'), disabled: !managementLibrary || management.loading,
            onClick: () => { cancelEdit(); setMgrArmed(''); management.refresh() } }, t('refresh')),
          !managedFocus ? h('button', { type: 'button', className: 'dshm-gs-btn', title: t('gsManagerPrevious'),
            disabled: management.loading || !management.offset, onClick: () => { cancelEdit(); setMgrSelected(''); setMgrArmed(''); management.previous() } }, t('gsManagerPrevious')) : null,
          !managedFocus ? h('button', { type: 'button', className: 'dshm-gs-btn', title: t('gsManagerNext'),
            disabled: management.loading || !Number.isInteger(management.nextOffset),
            onClick: () => { cancelEdit(); setMgrSelected(''); setMgrArmed(''); management.next() } }, t('gsManagerNext')) : null,
          h('div', { className: 'dshm-gs-spacer' }),
          h('button', { type: 'button', className: 'dshm-gs-btn', disabled: !selectedManagerNode,
            onClick: () => locateManaged(selectedManagerNode) }, t('gsLocate')),
          h('button', { type: 'button', className: 'dshm-gs-btn primary', onClick: () => setView('graph') }, t('graphView'))))
    }

    function graphRailButton(t, label, text, action, pressed) {
      return h('button', {
        type: 'button', title: t(label), 'aria-label': t(label),
        'aria-pressed': pressed === undefined ? undefined : String(pressed), onClick: action,
      }, text)
    }

    function buildGraphLegendItems(t) {
      return [
        ['memory', t('gsLegendMemory')], ['must', t('gsLegendMust')],
        ['entity', t('gsLegendEntity')], ['provisional', t('gsLegendPending')],
        ['global', t('gsLegendGlobal')], ['missing', t('gsLegendMissing')],
      ]
    }

    function renderGraphForcePop({ t, forces, setForces, labels, setLabels, motion, setMotion, notify }) {
      return h('div', { className: 'dshm-gs-forcepop is-open' },
        h('h4', null, t('gsForce')),
        [['repulsion', 'graphRepulsion', 30, 350, 5], ['distance', 'graphDistance', 40, 220, 5],
          ['center', 'graphCenter', 0, 3, .05]].map(([key, label, min, max, step]) =>
          h('label', { key }, t(label),
            h('input', { type: 'range', min, max, step, value: forces[key], title: t(label), 'aria-label': t(label),
              onChange: event => setForces(value => ({ ...value, [key]: Number(event.target.value) })) }),
            h('output', null, Number(forces[key]).toFixed(2)))),
        h('div', { className: 'dshm-gs-forcepop-toggles' },
          h(Toggle, { checked: labels, label: t('graphLabels'), onChange: setLabels }),
          h(Toggle, { checked: motion, label: t('graphMotion'), onChange: setMotion })),
        h('button', { type: 'button', className: 'dshm-gs-mini', title: t('gsReset'),
          onClick: () => { setForces({ repulsion: 120, distance: 100, center: 0 }); notify(t('gsReset')) } }, t('gsReset')))
    }

    function renderGraphRail({ t, zoomBy, fit, labels, setLabels, grid, setGrid, minimap, setMinimap,
      apiRef, notify, forceOpen, setForceOpen, forcePop, focus }) {
      const railBtn = (label, text, action, pressed) => graphRailButton(t, label, text, action, pressed)
      return h('nav', { className: 'dshm-gs-rail', 'aria-label': t('graphView') },
        railBtn('graphZoomIn', '＋', () => zoomBy(1.25)),
        railBtn('graphZoomOut', '−', () => zoomBy(.8)),
        railBtn('graphFit', '⛶', fit),
        h('div', { className: 'dshm-gs-rail-sep' }),
        railBtn('graphLabels', 'Aa', () => setLabels(value => !value), labels),
        railBtn('gsGrid', '#', () => setGrid(value => !value), grid),
        railBtn('gsMinimap', '▭', () => setMinimap(value => !value), minimap),
        railBtn('graphRelayout', '↻', () => { apiRef.current?.relayout?.(); notify(t('graphRelayout')) }),
        h('div', { className: 'dshm-gs-rail-slot' },
          railBtn('graphOptions', '⚙', () => setForceOpen(value => !value), forceOpen),
          forceOpen ? forcePop : null),
        railBtn('graphUnpinAll', '⊘', () => { apiRef.current?.unpinAll?.(); notify(t('graphUnpinAll')) }),
        h('div', { className: 'dshm-gs-rail-sep' }),
        railBtn('gsFocusNode', '◎', () => { if (focus) notify(t('gsFocusNode')); else fit() }),
        h('div', { className: 'dshm-gs-rail-grow' }),
        railBtn('gsHelp', '?', () => notify(t('gsShortcuts'))))
    }

    function renderGraphCanvasTools({ t, zoom, zoomBy, fit, legendOpen, setLegendOpen, legendItems }) {
      return h('div', { className: 'dshm-gs-canvas-tools' },
        h('div', { className: 'dshm-gs-zoombar' },
          h('button', { type: 'button', title: t('graphZoomOut'), 'aria-label': t('graphZoomOut'), onClick: () => zoomBy(.8) }, '−'),
          h('output', { className: 'dshm-gs-zoomval' }, `${Math.round(zoom * 100)}%`),
          h('button', { type: 'button', title: t('graphZoomIn'), 'aria-label': t('graphZoomIn'), onClick: () => zoomBy(1.25) }, '＋'),
          h('button', { type: 'button', title: t('graphFit'), 'aria-label': t('graphFit'), onClick: fit }, '⛶')),
        h('div', { className: 'dshm-gs-legendwrap' },
          h('button', { type: 'button', className: 'dshm-gs-legendbtn', title: t('gsLegend'),
            'aria-expanded': String(legendOpen), onClick: () => setLegendOpen(value => !value) }, t('gsLegend')),
          legendOpen ? h('div', { className: 'dshm-gs-legendpop is-open' },
            h('h4', null, t('gsNodes')),
            legendItems.map(([kind, label]) => h('div', { key: kind, className: 'dshm-gs-legend-row' },
              h('i', { className: `dshm-gs-swatch dshm-gs-c-${kind}` }), label)),
            h('h4', null, t('gsEdges')),
            h('div', { className: 'dshm-gs-legend-row' }, h('i', { className: 'dshm-gs-line' }), t('gsLegendAuto')),
            h('div', { className: 'dshm-gs-legend-row' }, h('i', { className: 'dshm-gs-line dashed' }), t('gsLegendManual'))) : null))
    }

    function GraphStudioPanel({ call, libraries, revision, stamp, t, navHidden = false, onToggleNav = null, sessionId = null, initialLibraryId = '' }) {
      const [graphLib, setGraphLib] = React.useState(initialLibraryId)
      // 默认落在有数据的私有库：全局图常常是空的，一进页面就空白会让人以为图坏了。
      const firstPrivate = libraries[0]?.id || ''
      const graphLibrary = graphLib === GLOBAL_GRAPH_ID ? GLOBAL_GRAPH_ID
        : (graphLib && libraries.some(lib => lib.id === graphLib) ? graphLib : (firstPrivate || GLOBAL_GRAPH_ID))
      const showGlobal = graphLibrary === GLOBAL_GRAPH_ID
      const [graph, setGraph] = React.useState({ nodes: [], edges: [] })
      const [focus, setFocus] = React.useState('')
      const [graphBranch, setGraphBranch] = React.useState(null)
      const [graphCursor, setGraphCursor] = React.useState({ key: '', offset: 0 })
      const [graphViewport, setGraphViewport] = React.useState(null)
      const [error, setError] = React.useState('')
      const [view, setView] = React.useState('graph')
      const [query, setQuery] = React.useState('')
      const rawGraphQuery = query.trim().slice(0, 256)
      const graphQuery = useDebouncedValue(rawGraphQuery)
      const queryPending = rawGraphQuery !== graphQuery
      const [domain, setDomain] = React.useState('')
      const graphDomain = domain.normalize('NFKC').trim().toLowerCase()
      const [source, setSource] = React.useState('all')
      const [rulesOff, setRulesOff] = React.useState(() => new Set())
      const [ruleOpen, setRuleOpen] = React.useState(false)
      const [ruleRight, setRuleRight] = React.useState(false)
      const rulePopWrapRef = React.useRef(null)
      const [legendOpen, setLegendOpen] = React.useState(false)
      const [forceOpen, setForceOpen] = React.useState(false)
      const [minimap, setMinimap] = React.useState(false)
      const [grid, setGrid] = React.useState(true)
      const [labels, setLabels] = React.useState(true)
      const [motion, setMotion] = React.useState(true)
      React.useLayoutEffect(() => {
        if (!ruleOpen) return
        const reposition = () => {
          const wrap = rulePopWrapRef.current
          const panel = wrap?.closest?.('.dshm-gs')
          const wrapRect = wrap?.getBoundingClientRect?.()
          const panelRect = panel?.getBoundingClientRect?.()
          if (!wrapRect || !panelRect || !Number.isFinite(window.innerWidth)) return
          const width = Math.min(230, panelRect.width - 16)
          const leftBound = Math.max(8, panelRect.left + 8)
          const rightBound = Math.min(window.innerWidth - 8, panelRect.right - 8)
          const leftFits = wrapRect.left + width <= rightBound
          const rightFits = wrapRect.right - width >= leftBound
          const next = !leftFits && (rightFits || wrapRect.right - leftBound > rightBound - wrapRect.left)
          setRuleRight(current => current === next ? current : next)
        }
        reposition()
        window.addEventListener('resize', reposition)
        return () => window.removeEventListener('resize', reposition)
      }, [ruleOpen])
      const [forces, setForces] = React.useState({ repulsion: 120, distance: 100, center: 0 })
      // 窄屏下检视面板是覆盖层，会挡住画布；默认收起，画布优先。
      const [inspectorOpen, setInspectorOpen] = React.useState(() =>
        typeof window === 'undefined' || typeof window.matchMedia !== 'function'
          ? true : !window.matchMedia('(max-width: 1100px)').matches)
      const [zoom, setZoom] = React.useState(1)
      const [toast, setToast] = React.useState('')
      const [mgrKind, setMgrKind] = React.useState('')
      const [mgrStatus, setMgrStatus] = React.useState('')
      const [mgrSort, setMgrSort] = React.useState('degree')
      const [mgrSelected, setMgrSelected] = React.useState('')
      const [mgrLib, setMgrLib] = React.useState('')
      const [addLib, setAddLib] = React.useState('')
      const [mgrOrphans, setMgrOrphans] = React.useState(false)
      const [mgrFocus, setMgrFocus] = React.useState(null)
      const [branchWidth, setBranchWidth] = React.useState(420)
      // 管理视图的增删节点：新增走 addMemory / createEntity，删除两段确认。
      const [mgrBusy, setMgrBusy] = React.useState(false)
      const [mgrArmed, setMgrArmed] = React.useState('')
      const [mgrDeleteRefused, setMgrDeleteRefused] = React.useState('')
      const [reloadKey, setReloadKey] = React.useState(0)
      const [homeKey, setHomeKey] = React.useState(0)
      const [reviewOpen, setReviewOpen] = React.useState(false)
      const [reviewLib, setReviewLib] = React.useState('')
      const [reviewSummary, setReviewSummary] = React.useState(null)
      const [addOpen, setAddOpen] = React.useState(false)
      const [draft, setDraft] = React.useState({ type: 'memory', title: '', content: '', layer: 'long_term', name: '', kind: 'person' })
      // 编辑已有节点：记忆读 getMemory，实体按 ID 有界读取，保留完整别名。
      // 两者都与新增表单互斥，共用同一套网格样式。
      const [editBusy, setEditBusy] = React.useState(false)
      const [editOpen, setEditOpen] = React.useState(false)
      const [editDraft, setEditDraft] = React.useState(null)
      // 「全部记忆库」合并的是各私有库，新增必须选目标库；没有私有库时落到全局索引，只读。
      const mergedScope = showGlobal && libraries.length > 0
      const reviewLibrary = libraries.some(lib => lib.id === reviewLib) ? reviewLib
        : mergedScope ? firstPrivate : showGlobal ? '' : graphLibrary
      const writable = !showGlobal || mergedScope
      const managementLibrary = mgrLib === 'all' ? 'all' : libraries.some(lib => lib.id === mgrLib) ? mgrLib
        : mergedScope ? 'all' : showGlobal ? '' : graphLibrary
      const addTargetLib = managementLibrary === 'all' ? (libraries.some(lib => lib.id === addLib) ? addLib : firstPrivate) : managementLibrary
      const managementCredentials = id => sessionId && id === (initialLibraryId || firstPrivate) ? { sessionId } : {}
      const managerId = (id, libraryId) => managementLibrary === 'all' ? JSON.stringify([libraryId, id]) : id
      const canvasId = node => mergedScope ? JSON.stringify([node.libraryId, node.rawId || node.id]) : node.rawId || node.id
      const locateManaged = node => {
        if (!node) return
        if (!mergedScope && graphLibrary !== node.libraryId) setGraphLib(node.libraryId)
        navigateGraph(canvasId(node)); setView('graph'); setInspectorOpen(true)
      }
      const apiRef = React.useRef(null)
      const searchRef = React.useRef(null)
      // 缩略图的画笔登记处：主画布 onPaint 直接叫它，空闲期零定时器。
      const minimapPaint = React.useRef(null)
      const beat = `${revision ?? ''}:${stamp ?? ''}`
      const cameraScope = JSON.stringify([graphLibrary, graphDomain, graphBranch, homeKey, sessionId, libraries.map(lib => lib.id)])
      const navigationKey = JSON.stringify([cameraScope, graphQuery])
      const managementScope = JSON.stringify([graphLibrary, managementLibrary, sessionId, graphDomain])
      const managedFocus = mgrFocus?.scope === managementScope ? mgrFocus.id : ''
      const management = useGraphManagement({ call, active: view === 'manage' && !queryPending, libraryId: managementLibrary, libraries,
        sessionId: managementCredentials(managementLibrary).sessionId, domain: graphDomain, query: graphQuery,
        nodeKind: managedFocus ? '' : mgrKind, nodeStatus: managedFocus ? '' : mgrStatus,
        includeOrphans: mgrOrphans, focusId: managedFocus, focusLibraryId: mgrFocus?.libraryId,
        refreshKey: JSON.stringify([beat, reloadKey]), t })
      const managerNodes = management.nodes
      const selectedManagerNode = managerNodes.find(node => node.id === mgrSelected) || null
      const editOwnerKey = JSON.stringify([navigationKey, rawGraphQuery, managementScope, mgrOrphans, managedFocus, mgrSelected, view])
      const addOwner = React.useRef(null)
      const addOwnerKey = JSON.stringify([managementScope, addTargetLib, rawGraphQuery, mgrSelected, view, addOpen])
      if (addOwner.current?.key !== addOwnerKey) {
        if (addOwner.current) addOwner.current.alive = false
        addOwner.current = { key: addOwnerKey, alive: true }
      }
      const creationOwner = addOwner.current
      React.useEffect(() => { creationOwner.alive = true; setMgrBusy(false); return () => { creationOwner.alive = false } }, [addOwnerKey])
      const editRequest = React.useRef(null)
      if (editRequest.current?.key !== editOwnerKey) {
        if (editRequest.current) editRequest.current.alive = false
        editRequest.current = { key: editOwnerKey, alive: true, request: 0 }
      }
      const editOwner = editRequest.current
      const editCurrent = request => editRequest.current === editOwner && editOwner.alive && editOwner.request === request
      React.useEffect(() => {
        editOwner.alive = true
        setMgrBusy(false); setEditBusy(false); setEditOpen(false); setEditDraft(null)
        return () => { editOwner.alive = false; editOwner.request++ }
      }, [editOwnerKey])
      const viewportControl = React.useRef(null)
      const libraryLayout = React.useRef(null)
      if (viewportControl.current?.key !== navigationKey) {
        if (viewportControl.current) { clearTimeout(viewportControl.current.timer); viewportControl.current.alive = false }
        viewportControl.current = { key: navigationKey, epoch: 0, timer: null, signature: '', alive: true }
      }
      if (libraryLayout.current?.key !== cameraScope) libraryLayout.current = { key: cameraScope, transforms: {} }
      const viewportOwner = viewportControl.current
      const viewport = !graphQuery && graphViewport?.key === cameraScope ? graphViewport : null
      const nearViewport = viewport && viewport.zoom >= 1
      const graphKey = JSON.stringify([navigationKey, rawGraphQuery, beat, reloadKey, viewport])
      const graphOffset = graphCursor.key === graphKey ? graphCursor.offset : 0
      const graphRequestKey = JSON.stringify([graphKey, graphOffset])
      const graphRequest = React.useRef(graphRequestKey)
      graphRequest.current = graphRequestKey
      const viewportSource = React.useRef(null)
      viewportSource.current = { key: navigationKey, overview: !rawGraphQuery && !graphQuery && graph.overview === true
        && graph.mode !== 'classic' && graph.fitKey === navigationKey }
      const onGraphViewport = React.useCallback(value => {
        const owner = viewportControl.current, box = value?.bbox
        if (!owner?.alive || owner.key !== navigationKey || !viewportSource.current?.overview
          || viewportSource.current.key !== navigationKey || !(value?.zoom > 0)
          || !box || !['minX', 'minY', 'maxX', 'maxY'].every(name => Number.isFinite(box[name]))
          || box.minX >= box.maxX || box.minY >= box.maxY) return
        const signature = JSON.stringify([value.zoom, box])
        if (signature === owner.signature) return
        owner.signature = signature
        const epoch = ++owner.epoch
        clearTimeout(owner.timer)
        owner.timer = setTimeout(() => {
          if (viewportControl.current !== owner || !owner.alive || owner.epoch !== epoch) return
          setGraphViewport({ key: cameraScope, zoom: value.zoom, bbox: { ...box }, epoch })
        }, 250)
      }, [navigationKey, cameraScope])
      React.useEffect(() => {
        viewportOwner.alive = true
        return () => { viewportOwner.alive = false; clearTimeout(viewportOwner.timer) }
      }, [navigationKey])
      const notify = message => setToast(message)

      // 一切轮询仍走 SettingsPage 的心跳：revision/stamp 变动才重新取数。
      React.useEffect(() => {
        if (queryPending || view !== 'graph') return undefined
        // A heartbeat during the trailing window must not read the previous camera.
        if (viewportOwner.epoch && viewport?.epoch !== viewportOwner.epoch) return undefined
        let alive = true
        const epoch = viewportOwner.epoch
        const current = () => alive && viewportOwner.alive && viewportControl.current === viewportOwner
          && viewportOwner.epoch === epoch && graphRequest.current === graphRequestKey
        const load = async () => {
          try {
            const layout = libraryLayout.current
            const credentials = !mergedScope ? managementCredentials(graphLibrary) : {}
            const argsFor = (libraryId, limit) => {
              const shift = layout.transforms[libraryId]?.shiftX || 0
              return { overview: true, layout: 'classic', ...credentials, ...(libraryId ? { libraryId } : { scope: 'global' }),
                domain: graphDomain || undefined, depth: 2, limit, offset: graphOffset,
                ...(graphQuery ? { query: graphQuery } : viewport ? { zoom: viewport.zoom, bbox: { ...viewport.bbox,
                  minX: viewport.bbox.minX - shift, maxX: viewport.bbox.maxX - shift } }
                  : graphBranch ? { clusterId: graphBranch.clusterId } : {}) }
            }
            // Assemble the classic graph before painting so fit/zoom always see every node.
            const readLibrary = async (libraryId, limit = 3000) => {
              const nodes = new Map(), edges = new Map(), domains = new Set()
              let offset = graphOffset, metadata = {}, pageLimit = graphQuery || graphBranch || nearViewport ? limit : 3000
              while (current()) {
                const value = await call('getGraph', { ...argsFor(libraryId, pageLimit), offset })
                if (value?.overview && value.mode !== 'classic') return value
                if (metadata.revision !== undefined && metadata.revision !== value?.revision) throw new Error('Graph changed while loading; refresh to retry')
                metadata = value || {}
                for (const node of value?.nodes || []) nodes.set(node.id, node)
                for (const edge of value?.edges || []) edges.set(JSON.stringify([edge.from, edge.to, edge.kind]), edge)
                for (const valueDomain of value?.domains || []) domains.add(valueDomain)
                if (!Number.isInteger(value?.nextOffset)) break
                if (value.nextOffset <= offset) throw new Error('Invalid graph page offset')
                offset = value.nextOffset
                if (value.mode === 'classic') pageLimit = 3000
              }
              return { ...metadata, nextOffset: null, truncated: false, nodes: [...nodes.values()], edges: [...edges.values()], domains: [...domains] }
            }
            const publish = value => {
              if (!current()) return
              if (graphOffset && graph.pageKey === graphKey && graph.revision !== value.revision) {
                setGraphCursor({ key: '', offset: 0 })
                setGraph({ nodes: [], edges: [] })
                return
              }
              setGraph(previous => {
                if (!graphOffset || previous.pageKey !== graphKey) return { ...value, pageKey: graphKey, fitKey: navigationKey, cameraScope, searchActive: !!graphQuery }
                const nodes = new Map([...previous.nodes, ...value.nodes].map(node => [node.id, node]))
                const edges = new Map([...previous.edges, ...value.edges].map(edge => [JSON.stringify([edge.from, edge.to, edge.kind]), edge]))
                return { ...value, pageKey: graphKey, fitKey: navigationKey, cameraScope, searchActive: !!graphQuery, nodes: [...nodes.values()], edges: [...edges.values()] }
              })
            }
            if (showGlobal && libraries.length) {
              const allBooks = !graphQuery && graphBranch ? libraries.filter(lib => lib.id === graphBranch.libraryId) : libraries
              const books = allBooks.filter(lib => {
                const transform = layout.transforms[lib.id], bounds = transform?.bbox
                return !viewport || !bounds || bounds.maxX + transform.shiftX >= viewport.bbox.minX
                  && bounds.minX + transform.shiftX <= viewport.bbox.maxX && bounds.maxY >= viewport.bbox.minY && bounds.minY <= viewport.bbox.maxY
              }).slice(0, graphQuery || nearViewport ? 3000 : undefined)
              const limit = graphQuery || nearViewport ? Math.max(1, Math.floor(3000 / Math.max(1, books.length))) : graphBranch && !viewport ? 3000 : 200
              const results = await Promise.allSettled(books.map(lib => readLibrary(lib.id, limit)))
              if (!current()) return
              const nodes = new Map(), edges = new Map(), domains = new Set(), failures = []
              const totals = {}, revisions = [], nextOffsets = []
              let nextLibraryX = 0
              let overview = false, mode = 'clusters'
              for (let i = 0; i < results.length; i++) {
                const result = results[i], lib = books[i]
                if (result.status === 'rejected') { failures.push(lib.name || lib.id); continue }
                overview ||= result.value.overview === true
                mode = result.value.mode || mode
                revisions.push([lib.id, result.value.revision])
                if (Number.isInteger(result.value.nextOffset)) nextOffsets.push(result.value.nextOffset)
                const key = id => JSON.stringify([lib.id, id])
                // Each library has its own world origin; keep their prelaid-out graphs apart.
                const bounds = result.value.bbox
                const placed = result.value.overview && result.value.mode !== 'classic' && bounds && Number.isFinite(bounds.minX) && Number.isFinite(bounds.maxX)
                const shiftX = layout.transforms[lib.id]?.shiftX ?? (placed ? nextLibraryX - bounds.minX : 0)
                layout.transforms[lib.id] = { shiftX, bbox: bounds, totals: result.value.totals, revision: result.value.revision, domains: result.value.domains }
                if (placed) nextLibraryX = Math.max(nextLibraryX, shiftX + bounds.maxX + 200)
                for (const node of result.value.nodes) nodes.set(key(node.id), {
                  ...node, id: key(node.id), rawId: node.id, libraryId: lib.id,
                  ...(placed && Number.isFinite(node.x) ? { x: node.x + shiftX,
                    ...(node.bbox ? { bbox: { ...node.bbox, minX: node.bbox.minX + shiftX, maxX: node.bbox.maxX + shiftX } } : {}) } : {}),
                })
                for (const edge of result.value.edges) {
                  const from = key(edge.from), to = key(edge.to)
                  edges.set(JSON.stringify([from, to, edge.kind]), { ...edge, from, to, libraryId: lib.id })
                }
                for (const valueDomain of result.value.domains) domains.add(valueDomain)
              }
              for (const lib of allBooks) {
                for (const [name, count] of Object.entries(layout.transforms[lib.id]?.totals || {})) totals[name] = (totals[name] || 0) + count
                for (const valueDomain of layout.transforms[lib.id]?.domains || []) domains.add(valueDomain)
              }
              if (!current()) return
              if (!books.length) { overview = true; mode = graphQuery || nearViewport ? 'detail' : 'clusters' }
              publish({ nodes: [...nodes.values()], edges: [...edges.values()], domains: [...domains].sort(), overview, mode,
                totals: overview ? totals : undefined, revision: JSON.stringify(revisions),
                nextOffset: !nearViewport && nextOffsets.length ? Math.min(...nextOffsets) : null })
              setError(failures.length ? t('gsLoadPartial') + failures.join(', ') : '')
            } else {
              const value = await readLibrary(showGlobal ? null : graphLibrary)
              if (!current()) return
              publish(value && Array.isArray(value.nodes)
                ? { ...value, ...(nearViewport ? { nextOffset: null } : {}), nodes: value.nodes, edges: value.edges || [], domains: value.domains || [] } : { nodes: [], edges: [] })
              setError('')
            }
          } catch (failure) { if (current()) { setGraph({ nodes: [], edges: [] }); setError(String(failure?.message || failure)) } }
        }
        void load()
        return () => { alive = false }
      }, [call, graphKey, graphOffset, queryPending, view])
      // Overview must not be followed by an unbounded side read of every entity.
      const entities = React.useMemo(() => showGlobal ? [] : (graph.nodes || [])
        .filter(node => !['memory', 'global', 'cluster'].includes(node.kind) && !node.missing)
        .map(node => ({ ...node, name: node.title || node.id })), [graph, showGlobal])
      React.useEffect(() => {
        if (!toast) return undefined
        const timer = setTimeout(() => setToast(''), 2200)
        return () => clearTimeout(timer)
      }, [toast])
      // 破坏性操作 = 二次点击，2.5s 未确认自动复原（§7.3）。
      React.useEffect(() => {
        if (!mgrArmed) return undefined
        const timer = setTimeout(() => { setMgrArmed(''); setMgrDeleteRefused('') }, 2500)
        return () => clearTimeout(timer)
      }, [mgrArmed])
      React.useEffect(() => {
        if (typeof document === 'undefined' || !document.addEventListener) return undefined
        const onKey = event => {
          const tag = event.target?.tagName
          if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return
          if (event.key === '/') { event.preventDefault(); searchRef.current?.focus?.() }
          else if (event.key === 'f' || event.key === 'F') apiRef.current?.fit?.()
        }
        document.addEventListener('keydown', onKey)
        return () => document.removeEventListener('keydown', onKey)
      }, [])

      const nodes = graph.nodes || [], edges = graph.edges || []
      const nodeIds = React.useMemo(() => new Set(nodes.map(node => node.id)), [graph])
      const degree = React.useMemo(() => {
        const map = new Map()
        for (const edge of edges) {
          map.set(edge.from, (map.get(edge.from) || 0) + 1)
          map.set(edge.to, (map.get(edge.to) || 0) + 1)
        }
        return map
      }, [graph])
      const rules = React.useMemo(() => [...new Set(edges.map(graphRuleOf).filter(Boolean))].sort(), [graph])
      const disabledRuleCount = rules.filter(rule => rulesOff.has(rule)).length
      const q = query.trim().toLowerCase()
      const visibleEdges = React.useMemo(() => {
        const matched = new Set(q ? nodes.filter(node => String(node.title || node.id).toLowerCase().includes(q))
          .map(node => node.id) : [])
        return edges.filter(edge => {
          if (edge.from === edge.to || !nodeIds.has(edge.from) || !nodeIds.has(edge.to)) return false
          if (source === 'auto' && edge.source !== 'auto') return false
          if (source === 'manual' && edge.source === 'auto') return false
          const rule = graphRuleOf(edge)
          if (rule && rulesOff.has(rule)) return false
          if (q && !graph.searchActive && !matched.has(edge.from) && !matched.has(edge.to)) return false
          return true
        })
      }, [graph, q, source, rulesOff, nodeIds])
      const canvasGraph = React.useMemo(() => ({ ...graph, nodes, edges: visibleEdges }), [graph, visibleEdges])
      // Search membership comes from RPC; the canvas query only highlights loaded nodes.
      const canvasOptions = React.useMemo(() => ({ ...forces, labels, motion, grid, query: q }),
        [forces, labels, motion, grid, q])
      const titles = React.useMemo(() => new Map(nodes.map(node => [node.id, node.title || node.id])), [graph])
      const panelFiles = React.useMemo(() => nodes.map(node => ({ id: node.id, title: node.title || node.id })), [graph])
      const selected = nodes.find(node => node.id === focus) || null
      const navigateGraph = id => {
        const node = nodes.find(item => item.id === id)
        if (node?.kind === 'cluster') {
          setGraphBranch({ libraryId: node.libraryId || (showGlobal ? null : graphLibrary), clusterId: node.clusterId || node.rawId || node.id })
          setFocus(''); setMgrSelected('')
        } else setFocus(id || '')
      }
      const graphTotals = graph.totals || { nodes: nodes.length, edges: edges.length }
      const focusEdges = edges.filter(edge => edge.from === focus || edge.to === focus)
      const autoCount = edges.filter(edge => edge.source === 'auto').length
      const reviewCurrent = reviewSummary?.libraryId === reviewLibrary ? reviewSummary : null
      const pendingCount = reviewCurrent?.pending == null ? t('gsReviewUnchecked')
        : reviewCurrent.capped ? t('gsReviewPartialCount').replace('{n}', String(reviewCurrent.pending))
          : `${reviewCurrent.pending}${reviewCurrent.incomplete ? '?' : ''}`
      const reviewChanged = React.useCallback(() => setReloadKey(value => value + 1), [])
      const manageRows = React.useMemo(() => [...managerNodes].sort((a, b) => mgrSort === 'degree' ? (b.degree || 0) - (a.degree || 0)
        : mgrSort === 'strength' ? (Number(b.strength) || 0) - (Number(a.strength) || 0)
          : String(mgrSort === 'id' ? a.id : a.title || a.id).localeCompare(String(mgrSort === 'id' ? b.id : b.title || b.id))),
      [managerNodes, mgrSort])

      const segBtn = (label, value, current, action) => h('button', {
        type: 'button', 'aria-pressed': String(current === value), onClick: () => action(value),
      }, t(label))
      const toggleRule = rule => setRulesOff(current => {
        const next = new Set(current)
        if (next.has(rule)) next.delete(rule); else next.add(rule)
        return next
      })
      const exportPng = () => {
        if (view !== 'graph') return
        const url = apiRef.current?.exportPng?.()
        if (!url || typeof document === 'undefined') return
        const link = document.createElement('a')
        link.href = url; link.download = 'relationship-graph.png'
        document.body?.appendChild?.(link); link.click?.(); link.remove?.()
        notify(t('gsExport'))
      }
      const fit = () => {
        if (graphBranch) {
          setGraphBranch(null); setGraphCursor({ key: '', offset: 0 }); setFocus(''); setMgrSelected(''); setHomeKey(value => value + 1)
        } else apiRef.current?.fit?.()
      }
      const zoomBy = factor => apiRef.current?.zoom?.(factor)
      // 增删节点：记忆走 addMemory（事实级去重会返回 deduped），实体走 createEntity
      // （RPC 层强制 confirmed 并补提及边）。写入后立即重取图，不等心跳。
      const removeKey = mgrSelected ? JSON.stringify(['remove', managementScope, rawGraphQuery, mgrSelected, management.revision]) : ''
      const removeArmed = Boolean(removeKey) && mgrArmed === removeKey
      const canAdd = writable && Boolean(addTargetLib) && !mgrBusy
        && (draft.type === 'memory' ? Boolean(draft.content.trim()) : Boolean(draft.name.trim()))
      const canSave = Boolean(editDraft) && editDraft.ownerKey === editOwnerKey && !editBusy
        && (editDraft.kind === 'memory' ? Boolean(editDraft.content.trim()) : Boolean(editDraft.name.trim()))
      // updateMemory 只支持 short_term→long_term 升级与 must_remember 降级；
      // 提升到 must_remember 必须走带 pin 理由的写入口，这里不提供。
      const editLayers = !editDraft || editDraft.kind !== 'memory' ? []
        : editDraft.layer === 'must_remember' ? ['must_remember', 'long_term']
          : editDraft.layer === 'short_term' ? ['short_term', 'long_term'] : ['long_term']
      const addNode = async () => {
        if (!canAdd) return
        const owner = creationOwner, libraryId = addTargetLib, scope = managementScope
        const current = () => owner.alive && addOwner.current === owner
        setMgrBusy(true)
        try {
          if (draft.type === 'entity') {
            const name = draft.name.trim()
            const entity = await call('createEntity', { libraryId, ...managementCredentials(libraryId), name, kind: draft.kind })
            notifyMemoryWrite('relation', libraryId)
            if (!current()) return
            setMgrOrphans(true)
            setMgrFocus(entity?.id ? { scope, id: entity.id, libraryId } : null)
            setMgrSelected(entity?.id ? managerId(entity.id, libraryId) : '')
            setDraft(value => ({ ...value, name: '' }))
            notify(t('gsNodeCreated').replace('{name}', name))
          } else {
            const payload = { libraryId, ...managementCredentials(libraryId), content: draft.content.trim(), title: draft.title.trim() || undefined, layer: draft.layer }
            if (draft.layer === 'must_remember') { payload.pinReason = 'user_explicit_note'; payload.pinSource = 'user_explicit' }
            const created = await call('addMemory', payload)
            if (!current()) { if (!created?.deduped) notifyMemoryWrite('memory', libraryId); return }
            if (created?.deduped === true) {
              notify(t('dedupedNotice').replace('{id}', created.existingId || '?'))
              return
            }
            notifyMemoryWrite('memory', libraryId)
            setMgrFocus(created?.id ? { scope, id: created.id, libraryId } : null)
            setMgrSelected(created?.id ? managerId(created.id, libraryId) : '')
            setDraft(value => ({ ...value, title: '', content: '' }))
            notify(t('memorySaved'))
          }
          setAddOpen(false)
          setReloadKey(value => value + 1)
        } catch (failure) { if (current()) notify(String(failure?.message || failure)) } finally { if (current()) setMgrBusy(false) }
      }
      const removeSelected = async () => {
        const node = selectedManagerNode
        const libraryId = node?.libraryId
        if (!node || node.kind === 'cluster' || !libraryId || !writable || mgrBusy) return
        if (mgrArmed !== removeKey) { setMgrArmed(removeKey); return }
        const request = ++editOwner.request
        const credentials = managementCredentials(libraryId)
        setMgrBusy(true)
        try {
          if (node.kind === 'memory') {
            // 永久删除只接受已归档条目：先归档再删；两段确认已由按钮承担。
            await call('archiveMemory', { libraryId, ...credentials, id: node.rawId || node.id })
            // The archive is already committed even if the following delete is denied.
            notifyMemoryWrite('memory', libraryId)
            if (viewportControl.current === viewportOwner && viewportOwner.alive) setReloadKey(value => value + 1)
            await call('deleteMemory', { libraryId, ...credentials, id: node.rawId || node.id, confirmed: true })
            notifyMemoryWrite('memory', libraryId)
          } else {
            await call('deleteEntity', { libraryId, ...credentials, entityId: node.rawId || node.id, force: mgrDeleteRefused === node.id })
            notifyMemoryWrite('relation', libraryId)
          }
          if (!editCurrent(request)) return
          notify(t(node.kind === 'memory' ? 'memoryDeleted' : 'gsNodeDeleted'))
          setMgrArmed(''); setMgrDeleteRefused(''); setMgrSelected(''); setMgrFocus(null)
          setEditOpen(false); setEditDraft(null)
          if (focus === node.id) setFocus('')
          setReloadKey(value => value + 1)
        } catch (failure) {
          if (!editCurrent(request)) return
          const message = String(failure?.message || failure)
          // 实体仍被引用：保留 armed，再点一次升级为 force（连同引用一起删）。
          if (/referenced|引用/.test(message)) setMgrDeleteRefused(node.id)
          notify(message)
        } finally { if (editCurrent(request)) setMgrBusy(false) }
      }
      // 编辑已有节点：先读完整数据再开表单，避免拿节点摘要当正文保存。
      const cancelEdit = () => {
        editOwner.request++
        setEditBusy(false); setEditOpen(false); setEditDraft(null)
      }
      const editNode = async () => {
        const node = selectedManagerNode
        const libraryId = node?.libraryId
        if (!node || node.kind === 'cluster' || !libraryId || !writable || editBusy) return
        const request = ++editOwner.request
        setEditBusy(true)
        try {
          if (node.kind === 'memory') {
            const loaded = await call('getMemory', { libraryId, ...managementCredentials(libraryId), id: node.rawId || node.id })
            if (!editCurrent(request)) return
            const entry = loaded?.entry || {}
            setEditDraft({ id: node.rawId || node.id, kind: 'memory', libraryId, ownerKey: editOwnerKey,
              title: entry.title || '', content: entry.content || '', layer: entry.layer || 'long_term' })
          } else {
            const list = await call('listEntities', { libraryId, ...managementCredentials(libraryId), entityId: node.rawId || node.id })
            if (!editCurrent(request)) return
            if (list?.items?.length !== 1 || list.items[0].id !== (node.rawId || node.id)
              || list.items[0].aliases !== undefined && !Array.isArray(list.items[0].aliases)) throw new Error(t('gsManagerUnavailable'))
            const found = list.items[0]
            setEditDraft({ id: node.rawId || node.id, kind: 'entity', libraryId, ownerKey: editOwnerKey,
              name: found.name || node.title || '', aliases: (found.aliases || []).join(', ') })
          }
          setAddOpen(false)
          setEditOpen(true)
        } catch (failure) { if (editCurrent(request)) notify(String(failure?.message || failure)) }
        finally { if (editCurrent(request)) setEditBusy(false) }
      }
      const saveEdit = async () => {
        if (!canSave) return
        const request = ++editOwner.request
        setEditBusy(true)
        try {
          if (editDraft.kind === 'memory') {
            const patch = { content: editDraft.content, layer: editDraft.layer, title: String(editDraft.title ?? '') }
            await call('updateMemory', { libraryId: editDraft.libraryId, ...managementCredentials(editDraft.libraryId), id: editDraft.id, patch })
            notifyMemoryWrite('memory', editDraft.libraryId)
          } else {
            // renameEntity 的 aliases 是整体替换：必须带上当前列表，否则会被清空。
            const aliases = String(editDraft.aliases || '').split(',').map(value => value.trim()).filter(Boolean)
            await call('renameEntity', { libraryId: editDraft.libraryId, ...managementCredentials(editDraft.libraryId), entityId: editDraft.id,
              name: editDraft.name.trim(), aliases })
            notifyMemoryWrite('relation', editDraft.libraryId)
          }
          if (!editCurrent(request)) return
          notify(t('saved'))
          setEditOpen(false); setEditDraft(null)
          setReloadKey(value => value + 1)
        } catch (failure) { if (editCurrent(request)) notify(String(failure?.message || failure)) }
        finally { if (editCurrent(request)) setEditBusy(false) }
      }

      const topbar = h('header', { className: 'dshm-gs-topbar' },
        h('div', { className: 'dshm-gs-brand' },
          h('div', { className: 'dshm-gs-mark', 'aria-hidden': 'true' }, 'M'),
          h('div', { className: 'dshm-gs-brand-txt' },
            h('strong', null, t('pageGraph')), h('small', null, 'GRAPH STUDIO'))),
        h('div', { className: 'dshm-gs-divider' }),
        h('div', { className: 'dshm-gs-seg', role: 'group', 'aria-label': t('pageGraph') },
          segBtn('graphView', 'graph', view, setView), segBtn('gsManage', 'manage', view, setView),
          segBtn('gsReviewWorkspace', 'review', view, setView)),
        view === 'graph' ? h('select', {
          className: 'dshm-gs-field is-graph-control', value: graphLibrary,
          title: showGlobal ? t('gsAllLibraries') : (libraries.find(lib => lib.id === graphLibrary)?.scopeKey || t('currentLibrary')),
          'aria-label': t('currentLibrary'), onChange: event => {
            setGraphLib(event.target.value); setGraphBranch(null); setFocus(''); setMgrSelected(''); setGraph({ nodes: [], edges: [] })
          },
        },
        h('option', { value: GLOBAL_GRAPH_ID }, t('gsAllLibraries')),
        libraries.map(lib => h('option', { key: lib.id, value: lib.id }, libraryOptionLabel(lib, libraries)))) : null,
        h('label', { className: 'dshm-gs-domain', title: t('gsDomainHint') },
          h('input', { className: 'dshm-gs-field', type: 'search', value: domain, list: 'dshm-graph-domains',
            placeholder: t('gsDomainAll'), 'aria-label': t('gsDomain'),
            onChange: event => {
              const next = event.target.value
              setDomain(next)
              if (next.normalize('NFKC').trim().toLowerCase() !== graphDomain) {
                setGraphBranch(null); setFocus(''); setMgrSelected(''); setGraph({ nodes: [], edges: [] })
              }
            } }),
          h('datalist', { id: 'dshm-graph-domains' },
            [...new Set(['rp', 'coding', 'general', 'mixed', ...(graph.domains || [])])].sort()
              .map(value => h('option', { key: value, value })))),
        h('label', { className: 'dshm-gs-search' },
          h('span', { className: 'dshm-gs-search-icon', 'aria-hidden': 'true' }, '⌕'),
          h('input', { ref: searchRef, className: 'dshm-gs-field', type: 'search', value: query,
            placeholder: t('gsSearch'), 'aria-label': t('gsSearch'), maxLength: 256,
            onChange: event => { setMgrFocus(null); setQuery(event.target.value) } })),
        h('div', { className: 'dshm-gs-seg is-graph-control', role: 'group', 'aria-label': t('gsRules') },
          segBtn('edgeFilterAll', 'all', source, setSource),
          segBtn('edgeFilterAuto', 'auto', source, setSource),
          segBtn('edgeFilterManual', 'manual', source, setSource)),
        h('div', { className: 'dshm-gs-popwrap', ref: rulePopWrapRef },
          h('button', { type: 'button', className: 'dshm-gs-btn', title: t('gsRules'), 'aria-label': t('gsRules'),
            'aria-expanded': String(ruleOpen), onClick: () => setRuleOpen(value => !value) },
          t('gsRules'), h('span', { className: 'dshm-gs-count' }, `${rules.length - disabledRuleCount}/${rules.length}`)),
          ruleOpen ? h('div', { className: 'dshm-gs-pop is-open' + (ruleRight ? ' is-right' : '') }, h('h4', null, t('gsRules')),
            rules.length ? rules.map(rule => h('label', { key: rule },
              h('input', { type: 'checkbox', checked: !rulesOff.has(rule), onChange: () => toggleRule(rule) }), graphRuleText(rule, t)))
              : h('p', { className: 'dshm-gs-pop-empty' }, t('gsNoRules'))) : null),
        h('div', { className: 'dshm-gs-spacer' }),
        reviewLibrary ? h('button', { type: 'button', className: 'dshm-gs-btn is-graph-control', title: t('gsReviewScope'),
          'aria-label': t('gsReview'), 'aria-expanded': String(reviewOpen), onClick: () => {
            setReviewOpen(true); setView('review')
          } }, t('gsReview'), h('span', { className: 'dshm-gs-count' }, pendingCount)) : null,
        h('span', { className: 'dshm-gs-themechip', 'aria-pressed': 'true' },
          h('i', { className: 'dshm-gs-dot' }), t('gsLocalData')),
        h('button', { type: 'button', className: 'dshm-gs-btn is-graph-control', title: t('gsExport'), onClick: exportPng }, t('gsExport')),
        h('button', { type: 'button', className: 'dshm-gs-btn dshm-gs-icon', title: t('gsCollapse'),
          'aria-label': t('gsCollapse'), onClick: () => setInspectorOpen(value => !value) }, '⇥'))

      // 力参数弹层贴在 rail 的「图谱设置」按钮正右边，而不是画布右下角。
      const forcePop = renderGraphForcePop({ t, forces, setForces, labels, setLabels, motion, setMotion, notify })
      const rail = renderGraphRail({ t, zoomBy, fit, labels, setLabels, grid, setGrid, minimap, setMinimap,
        apiRef, notify, forceOpen, setForceOpen, forcePop, focus })
      const legendItems = buildGraphLegendItems(t)
      const canvasTools = renderGraphCanvasTools({ t, zoom, zoomBy, fit, legendOpen, setLegendOpen, legendItems })

      const stage = h('main', { className: 'dshm-gs-stage' },
        h(GraphCanvas, { graph: canvasGraph, focus, onFocus: navigateGraph, t, chrome: false,
          options: canvasOptions, apiRef, onZoom: setZoom, onViewport: onGraphViewport, onPaint: () => minimapPaint.current?.() }),
        canvasTools,
        minimap ? h(GraphStudioMinimap, { active: true, t, notifyRef: minimapPaint }) : null,
        h('div', { className: `dshm-gs-toast${toast ? ' show' : ''}`, role: 'status' }, toast),
        error ? h('div', { className: 'dshm-gs-toast show', role: 'alert' }, error) : null)

      const inspector = renderGraphInspector({ t, selected, degree, focusEdges, focus, titles, libraries, graphLibrary,
        showGlobal, call, entities, panelFiles, graphTotals, visibleEdges, autoCount, pendingCount, setFocus })

      // 管理视图的「连接分支」侧栏：可拖动分隔条调宽度，复刻 HTML 的 br-resizer。
      const startBranchResize = event => {
        event.preventDefault?.()
        const startX = event.clientX || 0, startWidth = branchWidth
        const onMove = moveEvent => setBranchWidth(Math.max(240, Math.min(620, startWidth + startX - (moveEvent.clientX || 0))))
        const onUp = () => {
          window.removeEventListener?.('pointermove', onMove)
          window.removeEventListener?.('pointerup', onUp)
        }
        window.addEventListener?.('pointermove', onMove)
        window.addEventListener?.('pointerup', onUp)
      }
      const branchId = mgrSelected || focus
      const branchNodes = view === 'manage' ? managerNodes : nodes
      const branchEdges = view === 'manage' ? management.edges : edges
      const branchPanel = renderGraphBranch({ t, branchNodes, branchEdges, branchId, view, titles, degree,
        locateManaged, setFocus, setView, setInspectorOpen })

      const manager = renderGraphManager({ t, libraries, managementLibrary, setMgrLib, setMgrSelected, setMgrFocus,
        setMgrArmed, cancelEdit, mgrOrphans, setMgrOrphans, mgrKind, setMgrKind, mgrStatus, setMgrStatus, mgrSort,
        setMgrSort, writable, removeArmed, selectedManagerNode, mgrBusy, management, removeSelected, mgrDeleteRefused,
        mgrSelected, editBusy, editNode, addOpen, setAddOpen, addTargetLib, setAddLib, draft, setDraft, canAdd, addNode,
        editOpen, editDraft, editOwnerKey, editLayers, setEditDraft, canSave, saveEdit, branchWidth, startBranchResize,
        branchPanel, managedFocus, mgrFocus, manageRows, locateManaged, setView })

      const reviewPage = h('section', { className: 'dshm-gs-review-page', 'aria-label': t('gsReviewWorkspace') },
        reviewLibrary ? h(GraphActionsPanel, {
          key: reviewLibrary, call, libraryId: reviewLibrary, sessionId: managementCredentials(reviewLibrary).sessionId,
          nodes: managerNodes, edges: focusEdges, selected: selectedManagerNode, refreshKey: beat,
          t, workspace: true, open: view === 'review', onSummary: setReviewSummary, onChanged: reviewChanged,
          libraryControl: h('label', { className: 'dshm-gs-action-fields' }, t('gsReviewLibrary'),
            h('select', { className: 'dshm-gs-field', value: reviewLibrary, 'aria-label': t('gsReviewLibrary'),
              onChange: event => setReviewLib(event.target.value) }, libraries.map(lib => h('option', { key: lib.id, value: lib.id }, libraryOptionLabel(lib, libraries)))))
        }) : h('p', null, t('anchorNoCandidates')))
      const status = view === 'review' ? h('footer', { className: 'dshm-gs-status' },
        h('span', null, libraryOptionLabel(libraries.find(lib => lib.id === reviewLibrary) || { id: reviewLibrary }, libraries)),
        h('span', null, t('gsReviewPending'), ' ', h('b', null, String(pendingCount))))
        : view === 'manage' ? h('footer', { className: 'dshm-gs-status' },
          h('span', null, managementLibrary === 'all' ? t('gsAllLibraries')
            : managementLibrary ? libraryOptionLabel(libraries.find(lib => lib.id === managementLibrary) || { id: managementLibrary }, libraries)
              : t('gsManagerChoose')),
          h('span', { className: 'dshm-gs-count' }, t('gsManagerPage').replace('{n}', String(managerNodes.length))
            .replace('{total}', String(management.total ?? '—'))))
        : h('footer', { className: 'dshm-gs-status' },
          graph.overview ? h('span', null, t(graph.mode === 'clusters' ? 'gsClusters' : 'memoryLoaded'), ' ', String(nodes.length)) : null,
          Number.isInteger(graph.nextOffset) ? h('button', { type: 'button', className: 'dshm-gs-btn', title: t('browseLoadMore'),
            onClick: () => setGraphCursor({ key: graphKey, offset: graph.nextOffset }) }, t('browseLoadMore')) : null,
          h('span', { className: 'dshm-gs-live' }, h('i'), t('gsLocalData')),
          h('span', { className: 'dshm-gs-status-sep' }),
          h('span', null, t('gsNodes'), ' ', h('b', null, String(graphTotals.nodes))),
          h('span', null, t('gsEdges'), ' ', h('b', null, String(graphTotals.edges))),
          h('span', null, t('gsVisible'), ' ', h('b', null, String(visibleEdges.length))),
          h('span', null, t('gsAutoEdges'), ' ', h('b', null, String(autoCount))),
          h('span', null, t('gsPending'), ' ', h('b', null, String(pendingCount))),
          h('span', { className: 'dshm-gs-status-right' }, t('gsRender'), ' ', h('b', null, '—'),
            ' · ', t('graphPinHint')))

      return h('div', { className: `dshm-gs${inspectorOpen ? '' : ' is-collapsed'}${view === 'manage' ? ' is-manage' : ''}${view === 'review' ? ' is-review' : ''}${minimap ? ' show-minimap' : ''}` },
        topbar, rail, stage, inspector, manager, reviewPage, status)
    }



    function entityOf(item, side) {
      const nested = side === 'source'
        ? item.source || item.sourceEntity || item.entities?.source
        : item.target || item.targetEntity || item.entities?.target
      const prefix = side === 'source' ? 'source' : 'target'
      return {
        id: nested?.id || item[`${prefix}Id`] || '',
        name: nested?.name || nested?.title || item[`${prefix}Name`] || item[`${prefix}Id`] || '',
        type: nested?.type || nested?.kind || item[`${prefix}Type`] || item[`${prefix}Kind`] || '',
        evidence: nested?.evidence || nested?.memories || item[`${prefix}Evidence`] || item[`${prefix}Memories`] || [],
      }
    }

    function entityReviewCandidateKey(identity, item) {
      const source = entityOf(item, 'source')
      const target = entityOf(item, 'target')
      return JSON.stringify([identity, item.libraryId, source.id, target.id, item.reviewToken || ''])
    }

    function renderEntityReviewEvidence(entity, t) {
      const rows = Array.isArray(entity.evidence) ? entity.evidence : entity.evidence ? [entity.evidence] : []
      if (!rows.length) return h('div', { style: { ...S.muted, overflowWrap: 'anywhere' } }, t('entityReviewNoEvidence'))
      return h('ul', { style: { margin: '5px 0 0', paddingLeft: 18, display: 'grid', gap: 5 } }, rows.slice(0, 5).map((entry, index) => {
        const title = typeof entry === 'string' ? '' : String(entry?.title || entry?.name || entry?.id || '')
        const summary = typeof entry === 'string' ? entry : String(entry?.summary || entry?.preview || entry?.content || entry?.text || '')
        const text = summary.length > 500 ? summary.slice(0, 500) + '…' : summary
        return h('li', { key: entry?.id || index, style: { fontSize: 12, lineHeight: 1.5, overflowWrap: 'anywhere' } },
          title ? h('strong', null, title, text ? ' · ' : '') : null, text || (title ? null : '—'))
      }))
    }

    function renderEntityReviewEntityCard(entity, label, t) {
      return h('section', {
        key: label,
        style: { minWidth: 0, padding: 10, border: `1px solid ${V.borderSoft}`, borderRadius: V.radiusSm, background: V.surfaceRaised },
      },
      h('div', { style: { display: 'flex', alignItems: 'flex-start', gap: 7, flexWrap: 'wrap' } },
        h('span', { style: { ...S.muted, flex: '0 0 auto' } }, t(label)),
        h('strong', { style: { minWidth: 0, flex: '1 1 130px', overflowWrap: 'anywhere' } }, entity.name || entity.id || '—'),
        entity.type ? h(Tag, null, `${t('entityReviewType')}: ${entity.type}`) : null),
      h('div', { style: { marginTop: 8 } },
        h('div', { style: { ...S.muted, fontWeight: 600 } }, t('entityReviewEvidence')),
        renderEntityReviewEvidence(entity, t)))
    }

    function renderEntityReviewCandidateCard({ item, identity, enabledLibraries, armed, busy, loading, runAction, t }) {
      const source = entityOf(item, 'source')
      const target = entityOf(item, 'target')
      const token = item.reviewToken || ''
      const base = JSON.stringify([identity, item.libraryId, source.id, target.id, token])
      const mergeKey = JSON.stringify([identity, item.libraryId, source.id, target.id, token, 'merge'])
      const excludeKey = JSON.stringify([identity, item.libraryId, source.id, target.id, token, 'exclude'])
      const reason = item.reason || item.matchReason || item.reasonCode || ''
      const reasonKey = MERGE_REASON_LABEL_KEYS[reason]
      const reasonDetail = item.reasonDetail || item.matchDetail || item.explanation || ''
      const valid = /^[a-f0-9]{64}$/i.test(token) && source.id && target.id && source.id !== target.id
      return h('article', { key: base, className: 'dshm-entity-review-card', 'data-library-id': item.libraryId },
        h('div', { className: 'dshm-entity-review-head' },
          h('strong', { style: { overflowWrap: 'anywhere' } }, t('entityReviewPair')),
          h(Tag, { tone: 'info' }, libraryOptionLabel(enabledLibraries.find(lib => lib.id === item.libraryId) || { id: item.libraryId }, enabledLibraries)),
          h(Tag, { tone: item.reviewState === 'human' ? 'warn' : undefined }, t(item.reviewState === 'human' ? 'entityReviewHuman' : 'entityReviewModel')),
          h(Tag, { tone: 'warn' }, reasonKey ? t(reasonKey) : String(reason || '—')),
          reasonDetail ? h('span', { style: { minWidth: 0, flex: '1 1 160px', fontSize: 12, overflowWrap: 'anywhere' } }, String(reasonDetail)) : null),
        item.reviewReason ? h('p', { className: 'dshm-settings-note' }, item.reviewReason) : null,
        h('div', { className: 'dshm-entity-review-pair' },
          renderEntityReviewEntityCard(source, 'entityReviewSource', t),
          renderEntityReviewEntityCard(target, 'entityReviewTarget', t)),
        h('div', { className: 'dshm-entity-review-actions' },
          h(Button, { primary: true, disabled: busy || loading || !valid, onClick: () => void runAction(item, 'merge') },
            armed === mergeKey ? t('entityMergeConfirm') : t('entityMergeAction')),
          h(Button, { style: S.ghost, disabled: busy || loading || !valid, onClick: () => void runAction(item, 'exclude') },
            armed === excludeKey ? t('entityReviewExcludeConfirm') : t('entityReviewExclude')),
          !valid ? h('span', { className: 'dshm-error', role: 'alert' }, t('entityReviewMissingToken')) : null))
    }

    function EntityMergeReviewPanel({ call, libraries = [], initialLibraryId = '', sessionId = null, t }) {
      const allLibraries = Array.isArray(libraries) ? libraries : []
      const enabledLibraries = allLibraries.filter(lib => lib?.folderPrivateEnabled !== false)
      const initiallyDisabled = Boolean(initialLibraryId && allLibraries.some(lib => lib.id === initialLibraryId && lib.folderPrivateEnabled === false))
      const [libraryId, setLibraryId] = React.useState(initiallyDisabled ? 'all' : (initialLibraryId || (enabledLibraries.length > 1 ? 'all' : enabledLibraries[0]?.id || 'all')))
      const [snapshot, setSnapshot] = React.useState(null)
      const [cursorState, setCursorState] = React.useState({ key: '', cursor: null })
      const [retry, setRetry] = React.useState(0)
      const [armed, setArmed] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const [notice, setNotice] = React.useState('')
      const requestRef = React.useRef(0)
      const reviewCache = React.useRef(new Map())
      const activeLibraryId = libraryId === 'all' || enabledLibraries.some(lib => lib.id === libraryId) ? libraryId : 'all'
      const books = activeLibraryId === 'all' ? enabledLibraries : enabledLibraries.filter(lib => lib.id === activeLibraryId)
      const aggregate = activeLibraryId === 'all'
      const identity = JSON.stringify([activeLibraryId, sessionId, books.map(lib => lib.id)])
      const identityRef = React.useRef(identity)
      identityRef.current = identity
      const cursor = cursorState.key === identity ? cursorState.cursor : null
      const requestKey = JSON.stringify([identity, cursor, retry])

      React.useEffect(() => {
        const request = ++requestRef.current
        let alive = true
        setArmed('')
        setError('')
        setBusy(false)
        if (!books.length) {
          setSnapshot({ key: requestKey, loading: false, items: [], total: null, totalExact: false })
          return () => { alive = false }
        }
        setSnapshot(previous => ({ ...(previous?.identity === identity ? previous : reviewCache.current.get(identity)), identity, key: requestKey, loading: true }))
        const targets = books.filter(lib => !cursor || cursor[lib.id])
        const read = async lib => {
          const result = await call('listEntityMergeReviews', {
            libraryId: lib.id, ...(sessionId && !aggregate && lib.id === (initialLibraryId || enabledLibraries[0]?.id) ? { sessionId } : {}), limit: 20,
            ...(cursor?.[lib.id] ? { cursor: cursor[lib.id] } : {}),
          })
          return { ...result, libraryId: lib.id }
        }
        const fetchPages = async () => {
          const results = new Array(targets.length)
          let index = 0
          await Promise.all(Array.from({ length: Math.min(4, targets.length) }, async () => {
            while (alive && requestRef.current === request && index < targets.length) {
              const i = index++
              try { results[i] = { status: 'fulfilled', value: await read(targets[i]) } }
              catch (reason) { results[i] = { status: 'rejected', reason } }
            }
          }))
          return results
        }
        void fetchPages().then(results => {
          if (!alive || requestRef.current !== request) return
          const pages = results.filter(row => row.status === 'fulfilled').map(row => row.value)
          const failures = results.flatMap((row, index) => row.status === 'rejected'
            ? [`${libraryOptionLabel(targets[index], enabledLibraries)}: ${String(row.reason?.message || row.reason)}`] : [])
          const exact = !cursor && !failures.length && pages.every(page => page.totalExact === true && Number.isSafeInteger(page.total) && page.total >= 0)
          const next = Object.fromEntries(pages.filter(page => typeof page.nextCursor === 'string' && page.nextCursor)
            .map(page => [page.libraryId, page.nextCursor]))
          const pageItems = pages.flatMap(page => (Array.isArray(page.items) ? page.items : []).map(item => ({ ...item, libraryId: page.libraryId })))
          const prevCached = cursor ? reviewCache.current.get(identity) : null
          const isAppend = Boolean(cursor && prevCached?.items?.length)
          let mergedItems = pageItems
          if (isAppend) {
            const seenKeys = new Set(prevCached.items.map(item => String(item.id || item.key || JSON.stringify([item.fromId, item.toId, item.name]))))
            const extra = pageItems.filter(item => {
              const k = String(item.id || item.key || JSON.stringify([item.fromId, item.toId, item.name]))
              if (seenKeys.has(k)) return false
              seenKeys.add(k); return true
            })
            mergedItems = [...prevCached.items, ...extra]
          }
          const totalExact = isAppend ? Boolean(prevCached.totalExact) : exact
          const nextSnapshot = {
            identity, key: requestKey,
            loading: false,
            items: mergedItems,
            total: totalExact ? (isAppend && prevCached.total != null ? prevCached.total : pages.reduce((sum, page) => sum + page.total, 0)) : null,
            totalExact,
            nextCursor: Object.keys(next).length ? next : (isAppend ? prevCached.nextCursor || null : null),
          }
          reviewCache.current.set(identity, nextSnapshot)
          while (reviewCache.current.size > 8) reviewCache.current.delete(reviewCache.current.keys().next().value)
          setSnapshot(nextSnapshot)
          setError(failures.join('\n'))
        }).catch(failure => {
          if (!alive || requestRef.current !== request) return
          setSnapshot({ key: requestKey, loading: false, items: [], total: null, totalExact: false, nextCursor: null })
          setError(String(failure?.message || failure))
        })
        return () => {
          alive = false
          if (requestRef.current === request) requestRef.current++
        }
      }, [call, identity, activeLibraryId, sessionId, cursor, retry])

      React.useEffect(() => {
        if (!armed) return undefined
        const timer = setTimeout(() => setArmed(''), 2500)
        return () => clearTimeout(timer)
      }, [armed])

      const current = snapshot?.identity === identity ? snapshot : reviewCache.current.get(identity) || null
      const loading = !current || current.key !== requestKey || current.loading
      const pending = (Array.isArray(current?.items) ? current.items : []).filter(item =>
        item && item.pending !== false && (!item.status || item.status === 'pending' || item.status === 'pending_review'))
      const shown = pending.length
      const total = Number.isSafeInteger(current?.total) ? current.total : shown
      const countLabel = current?.totalExact
        ? t('entityReviewCountExact').replace('{shown}', String(shown)).replace('{total}', String(total))
        : t('entityReviewCountApprox').replace('{shown}', String(shown))

      const runAction = async (item, action) => {
        const source = entityOf(item, 'source')
        const target = entityOf(item, 'target')
        const token = item.reviewToken
        if (!/^[a-f0-9]{64}$/i.test(token || '') || !source.id || !target.id || source.id === target.id) {
          setError(t('entityReviewMissingToken'))
          setArmed('')
          return
        }
        const itemLibraryId = item.libraryId
        if (!books.some(lib => lib.id === itemLibraryId) || busy || loading) return
        const key = JSON.stringify([identity, itemLibraryId, source.id, target.id, token, action])
        if (armed !== key) { setArmed(key); return }
        setArmed('')
        setBusy(true)
        setError('')
        setNotice('')
        try {
          if (action === 'merge') {
            await call('mergeEntities', {
              libraryId: itemLibraryId, ...(sessionId && !aggregate && itemLibraryId === (initialLibraryId || enabledLibraries[0]?.id) ? { sessionId } : {}), targetId: target.id, sourceIds: [source.id], reviewToken: token,
            })
          } else {
            const result = await call('setEntityMergeRejection', {
              libraryId: itemLibraryId, ...(sessionId && !aggregate && itemLibraryId === (initialLibraryId || enabledLibraries[0]?.id) ? { sessionId } : {}), sourceId: source.id, targetId: target.id,
              reviewToken: token, rejected: true, confirmed: true,
            })
            if (result?.ok !== true || result.rejected !== true) throw new Error(t('scopeNotApplied'))
          }
          notifyMemoryWrite('relation', itemLibraryId)
          if (identityRef.current !== identity) return
          setNotice(t(action === 'merge' ? 'entityReviewMergeDone' : 'entityReviewExcludeDone'))
          setCursorState({ key: identity, cursor: null })
          setRetry(value => value + 1)
        } catch (failure) {
          if (identityRef.current === identity) setError(String(failure?.message || failure))
        } finally { if (identityRef.current === identity) setBusy(false) }
      }
      const candidateCard = item => renderEntityReviewCandidateCard({
        key: entityReviewCandidateKey(identity, item), item, identity, enabledLibraries, armed, busy, loading, runAction, t,
      })

      return h(Section, {
        title: t('entityReviewTitle'), desc: t('entityReviewDesc'), icon: GlyphLayers,
        right: h(Button, { style: S.ghost, disabled: busy || loading, onClick: () => { setArmed(''); setCursorState({ key: identity, cursor: null }); setRetry(value => value + 1) } }, t('refresh')),
      },
      enabledLibraries.length
        ? h('label', { className: 'dshm-entity-review-toolbar' },
          h('span', null, t('entityReviewLibrary')),
          h('select', { className: 'dshm-setting-input', value: activeLibraryId, 'aria-label': t('entityReviewLibrary'),
            onChange: event => { setArmed(''); setCursorState({ key: '', cursor: null }); setLibraryId(event.target.value) } },
          enabledLibraries.length > 1 ? h('option', { value: 'all' }, t('allLibraries')) : null,
          enabledLibraries.map(lib => h('option', { key: lib.id, value: lib.id }, libraryOptionLabel(lib, enabledLibraries)))))
        : h('div', { style: S.muted }, t('entityReviewEmpty')),
      h('div', { className: 'dshm-entity-review-status', role: 'status' },
        current && activeLibraryId ? h('span', null, countLabel) : null,
        loading ? h('span', null, t('entityReviewLoading')) : null),
      initiallyDisabled ? h('div', { className: 'dshm-settings-note', role: 'status', style: { marginTop: 8 } }, t('entityReviewFolderDisabled')) : null,
      error ? h('div', { className: 'dshm-error', role: 'alert', style: { marginTop: 8, overflowWrap: 'anywhere' } }, `${t('entityReviewError')}: ${error}`) : null,
      notice ? h('div', { role: 'status', style: { ...S.muted, margin: '8px 0', color: V.accent } }, notice) : null,
      h('div', { className: 'dshm-entity-review-content', 'aria-busy': loading },
      activeLibraryId && !error && pending.length === 0 ? h(Empty, null, t(loading ? 'entityReviewLoading' : 'entityReviewAllEmpty')) : null,
      h('div', { className: 'dshm-entity-review-list' }, pending.filter(item => item.reviewState === 'human').map(candidateCard)),
      pending.some(item => item.reviewState !== 'human') ? h('details', { className: 'dshm-entity-review-auto' },
        h('summary', null, t('entityReviewModel'), ' · ', String(pending.filter(item => item.reviewState !== 'human').length)),
        h('p', { className: 'dshm-settings-note' }, t('entityReviewAutoHint')),
        h('div', { className: 'dshm-entity-review-list' }, pending.filter(item => item.reviewState !== 'human').map(candidateCard))) : null,
      current?.nextCursor ? h(Button, { style: { ...S.ghost, marginTop: 8 }, disabled: busy || loading, onClick: () => {
        setArmed(''); setCursorState({ key: identity, cursor: current.nextCursor })
      } }, t('entityReviewMore')) : null))
    }

    function wallPoolOf(item) {
      return memoryPool(item)
    }

    function wallInScope(item, scope) {
      return scope === 'global' ? item.libraryId === null : item.libraryId !== null
    }

    function wallItemKey(item) {
      return (item.libraryId || 'global') + ':' + item.id
    }

    function wallLayerMatch(item, value) {
      return value === 'all' || (value === 'anchor' ? item.layer === 'must_remember' && wallPoolOf(item) === 'active' : item.layer === value)
    }

    function filterWallItems(items, scope, pool, layer) {
      const scoped = items.filter(item => wallInScope(item, scope))
      const rows = scoped.filter(item => wallPoolOf(item) === pool)
      const visible = rows.filter(item => wallLayerMatch(item, layer))
      return { scoped, rows, visible }
    }

    function wallDraftOf(file) {
      return {
        title: file.title || '',
        content: file.content || '',
        tags: (Array.isArray(file.tags) ? file.tags : []).join(', '),
        openLoop: file.openLoop === true,
        disclosure: file.disclosure || 'can_tell',
        confidence: typeof file.confidence === 'number' ? String(file.confidence) : '',
        // The date is the field most likely to be wrong (a day, a year, a one-off
        // versus a recurring anniversary), so the panel must be able to correct it.
        salientDate: file.salientDate || '',
      }
    }

    function wallAffectText(shown, t) {
      if (!shown) return ''
      const tag = emotionTagText(shown.emotion)
      return [tag ? `${t('moodTag')} ${tag}` : '', emotionMetaText(shown, t)]
        .filter(Boolean).join(' · ')
    }

    function WallCover({ item }) {
      const [failed, setFailed] = React.useState(false)
      const cover = (item.attachments || []).find(entry => entry.url && !entry.hidden && !entry.missing)
      if (!cover || failed) return null
      return h('span', { className: 'dshm-wall-cover' },
        h('img', { src: cover.url, alt: '', loading: 'lazy', onError: () => setFailed(true) }),
        item.attachmentCount > 1 ? h('span', { className: 'dshm-wall-cover-count dshm-media-badge' }, h(GlyphImage, { size: 12 }), item.attachmentCount) : null)
    }

    function MemoryWallPanel({ call, libraries, revision, stamp, onOpen, t, indexed = null, focus = null, onNotice = null, initialLibraryId = '' }) {
      // 成功提示走宿主面板的 notice 通道（spec §6.2）：失败仍走本面板的 error 通道，
      // 同一动作只走一条。onNotice 缺省时静默（面板也可能在无 notice 通道的宿主里用）。
      const notice = (message) => { if (typeof onNotice === 'function' && message) onNotice(message) }
      const [libraryId, setLibraryId] = React.useState(initialLibraryId || '')
      const [multiBlocked, setMultiBlocked] = React.useState(false)
      const [pool, setPool] = React.useState('active')
      const [layer, setLayer] = React.useState('all')
      // 域筛选交给服务端：记忆墙首批 100 条、续页 300 条，客户端筛完再看计数会骗人。
      const [wallDomain, setWallDomain] = React.useState('')
      const [query, setQuery] = React.useState('')
      const wallQuery = useDebouncedValue(query.trim())
      const [error, setError] = React.useState('')
      const [version, setVersion] = React.useState(0)
      // 组分类：私有 / 全局两块，默认私有、私有靠前。全局条目内容只读（curator 写），
      // 但生命周期（归档/恢复/删除）与私有同权，多选两块都生效。
      const [scope, setScope] = React.useState('private')
      const [multi, setMulti] = React.useState(false)
      const [selectedIds, setSelectedIds] = React.useState(() => new Set())
      const [wallBusy, setWallBusy] = React.useState(false)
      const [deleteArmedMulti, setDeleteArmedMulti] = React.useState(false)
      const firstLibraryId = libraries?.[0]?.id || ''
      const pager = useMemoryPages({ call, method: 'browseWall', rowsKey: 'items', firstLimit: 100,
        enabled: query.trim() === wallQuery,
        payload: { libraryId: libraryId || null, domain: wallDomain || undefined, query: wallQuery || undefined,
          status: memoryPoolStatus(pool) }, refreshKey: `${revision ?? ''}:${stamp ?? ''}:${version}`,
        onFailure: failure => {
          if (!libraryId && firstLibraryId && /forbidden|403/i.test(String(failure?.message || failure))) {
            setMultiBlocked(true); setLibraryId(firstLibraryId)
            return true
          }
          return false
        } })
      const data = pager.data
      // 二次确认不能无限期挂着：照 LexiconPanel / SettingsPage 的口径 2.5s 自动复原，
      // 切池/层级/查询时立即失效，避免回来一次点击就批量删除。
      React.useEffect(() => {
        if (!deleteArmedMulti) return undefined
        const timer = setTimeout(() => setDeleteArmedMulti(false), 2500)
        return () => clearTimeout(timer)
      }, [deleteArmedMulti])
      React.useEffect(() => { setDeleteArmedMulti(false) }, [pool, layer, query, selectedIds])
      // Opens in place instead of jumping to the browser: one card, one request, and
      // the wall stays where the reader left it. `null` means the drawer is closed.
      const [detail, setDetail] = React.useState(null)
      const [detailClosing, setDetailClosing] = React.useState(false)
      const detailRequest = React.useRef(0)
      const detailCloseTimer = React.useRef(null)
      const [deleteArmed, setDeleteArmed] = React.useState(false)
      React.useEffect(() => {
        if (!deleteArmed) return undefined
        const timer = setTimeout(() => setDeleteArmed(false), 2500)
        return () => clearTimeout(timer)
      }, [deleteArmed])
      const reload = () => setVersion(value => value + 1)
      const finishDetailClose = () => {
        if (detailCloseTimer.current === null) return
        clearTimeout(detailCloseTimer.current)
        detailCloseTimer.current = null
        setDetail(null)
        setDetailClosing(false)
        setDeleteArmed(false)
      }
      const closeDetail = () => {
        if (detailCloseTimer.current !== null) return
        detailRequest.current++
        setDeleteArmed(false)
        setDetailClosing(true)
        const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
        detailCloseTimer.current = setTimeout(finishDetailClose, reduced ? 0 : 240)
      }
      React.useEffect(() => () => {
        detailRequest.current++
        clearTimeout(detailCloseTimer.current)
      }, [])
      // 全局记忆页"查看此记忆"的落点：带着 id 进来，定位到对应块并直接开抽屉。
      React.useEffect(() => {
        if (!focus?.id) return
        setMulti(false)
        setSelectedIds(new Set())
        setScope(focus.libraryId ? 'private' : 'global')
        void openDetail({ id: focus.id, libraryId: focus.libraryId || null, title: focus.title || focus.id })
      }, [focus])
      React.useEffect(() => {
        if (!detail) return undefined
        const onKey = (event) => { if (event.key === 'Escape') closeDetail() }
        const previous = document.body.style.overflow
        document.body.style.overflow = 'hidden'
        window.addEventListener('keydown', onKey)
        return () => {
          window.removeEventListener('keydown', onKey)
          document.body.style.overflow = previous
        }
      }, [Boolean(detail)])

      const items = Array.isArray(data?.items) ? data.items : []
      const { scoped, rows, visible } = filterWallItems(items, scope, pool, layer)
      const selectedRows = candidates => candidates.filter(item => selectedIds.has(wallItemKey(item)))

      const patchDraft = (patch) => setDetail(prev => prev && prev.draft
        ? { ...prev, draft: { ...prev.draft, ...patch } }
        : prev)
      const openDetail = async (item) => {
        const request = ++detailRequest.current
        clearTimeout(detailCloseTimer.current)
        detailCloseTimer.current = null
        setDetailClosing(false)
        setDeleteArmed(false)
        setDetail({ request, item, file: null, draft: null, busy: true, error: '', readonly: !item.libraryId })
        try {
          if (item.libraryId) {
            const res = await call('getMemory', { libraryId: item.libraryId, id: item.id })
            if (request !== detailRequest.current) return
            const file = { id: res.id, libraryId: res.libraryId, ...res.entry, attachments: res.attachments || [] }
            setDetail({ request, item, file, draft: wallDraftOf(file), busy: false, error: '', readonly: false })
            return
          }
          const res = await call('listGlobal', {})
          if (request !== detailRequest.current) return
          const file = (res.files || []).find(entry => entry.id === item.id) || null
          setDetail({ request, item, file, draft: null, busy: false, error: file ? '' : t('memoryMissing'), readonly: true })
        } catch (failure) {
          if (request === detailRequest.current) setDetail(prev => prev ? { ...prev, busy: false, error: String(failure?.message || failure) } : prev)
        }
      }
      const refreshDetail = async (current) => {
        const res = await call('getMemory', { libraryId: current.item.libraryId, id: current.item.id })
        const file = { id: res.id, libraryId: res.libraryId, ...res.entry, attachments: res.attachments || [] }
        if (current.request === detailRequest.current) setDetail({ ...current, file, draft: wallDraftOf(file), busy: false, error: '' })
        reload()
      }
      // 全局条目没有 getMemory 路由：刷新重拉 listGlobal（管理面不过滤状态，
      // 归档后仍读得到），内容保持只读。
      const refreshGlobalDetail = async (current) => {
        const res = await call('listGlobal', {})
        const file = (res.files || []).find(entry => entry.id === current.item.id) || null
        if (current.request === detailRequest.current) setDetail({ ...current, file, draft: null, busy: false, error: file ? '' : t('memoryMissing'), readonly: true })
        reload()
      }
      const saveDetail = async () => {
        const current = detail
        if (!current?.file || current.readonly || !current.draft) return
        setDetail({ ...current, busy: true, error: '' })
        try {
          const draft = current.draft
          const patch = {
            title: draft.title,
            content: draft.content,
            tags: draft.tags.split(',').map(value => value.trim()).filter(Boolean),
            openLoop: draft.openLoop,
            disclosure: draft.disclosure,
            // Empty string is the "clear the date" sentinel the RPC understands.
            salientDate: String(draft.salientDate || '').trim(),
          }
          const confidence = draft.confidence === '' ? NaN : Number(draft.confidence)
          if (Number.isFinite(confidence)) patch.confidence = Math.max(0, Math.min(1, confidence))
          await call('updateMemory', { libraryId: current.item.libraryId, id: current.item.id, patch })
          await refreshDetail(current)
          notice(t('memorySaved'))
        } catch (failure) {
          if (current.request === detailRequest.current) setDetail(prev => prev ? { ...prev, busy: false, error: String(failure?.message || failure) } : prev)
        }
      }
      const setDetailStatus = async (status) => {
        const current = detail
        if (!current?.file) return
        setDetail({ ...current, busy: true, error: '' })
        try {
          if (current.item.libraryId) {
            await call('updateMemory', { libraryId: current.item.libraryId, id: current.item.id, patch: { status } })
            await refreshDetail(current)
          } else {
            if (status === 'archived') await call('archiveMemory', { scope: 'global', id: current.item.id })
            else await call('updateMemory', { scope: 'global', id: current.item.id, patch: { status: 'active' } })
            await refreshGlobalDetail(current)
          }
          // 归档/恢复/保存是三个不同结果，同一条通知通道但各说各话。
          notice(status === 'archived' ? t('memoryArchived') : status === 'active' ? t('memoryRestored') : t('memorySaved'))
        } catch (failure) {
          if (current.request === detailRequest.current) setDetail(prev => prev ? { ...prev, busy: false, error: String(failure?.message || failure) } : prev)
        }
      }
      const deleteDetail = async () => {
        const current = detail
        if (!current?.file || current.file.status !== 'archived') return
        setDetail({ ...current, busy: true, error: '' })
        try {
          await call('deleteMemory', {
            ...(current.item.libraryId ? { libraryId: current.item.libraryId } : { scope: 'global' }),
            id: current.item.id, confirmed: true,
          })
          if (current.request === detailRequest.current) closeDetail()
          setDeleteArmed(false)
          notifyMemoryWrite('memory', current.item.libraryId || null)
          notice(t('memoryDeleted'))
          reload()
        } catch (failure) {
          if (current.request === detailRequest.current) setDetail(prev => prev ? { ...prev, busy: false, error: String(failure?.message || failure) } : prev)
        }
      }
      // 待复核记忆在抽屉里直接拍板（私有与全局都支持）：与墙内其它写操作同一
      // 管理面授权模型，不带 sessionId；全局条目不带 libraryId 走全局复核路由。
      const resolveDetailReview = async (action) => {
        const current = detail
        if (!current?.item || current.item.status !== 'pending_review') return
        setDetail({ ...current, busy: true, error: '' })
        try {
          await call('resolveReview', {
            id: current.item.id, action,
            ...(current.item.libraryId ? { libraryId: current.item.libraryId } : {}),
          })
          if (current.request === detailRequest.current) closeDetail()
          notifyMemoryWrite('review', current.item.libraryId || null)
          notice(action === 'accept' ? t('reviewAccepted') : t('reviewRejected'))
          reload()
        } catch (failure) {
          if (current.request === detailRequest.current) setDetail(prev => prev ? { ...prev, busy: false, error: String(failure?.message || failure) } : prev)
        }
      }

      // —— 多选批量操作（私有与全局同权；全局走显式 scope:'global' 管理面路由）——
      // 逐条走既有 RPC（updateMemory patch.status / archiveMemory / deleteMemory），
      // 循环里失败的条目记下来一次性报错：部分成功不能说成全部成功，也不该让一条失败吞掉其余的成果。
      const exitMulti = () => { setMulti(false); setSelectedIds(new Set()); setDeleteArmedMulti(false) }
      const bulkApply = async (action) => {
        const targets = selectedRows(visible).filter(item => action === 'archive'
          ? ['active', 'inactive'].includes(wallPoolOf(item))
          : action === 'restore' || action === 'delete' ? item.status === 'archived' : false)
        if (targets.length === 0) return
        setWallBusy(true); setError('')
        let done = 0
        const failures = []
        for (const item of targets) {
          try {
            const global = !item.libraryId
            const target = global ? { scope: 'global' } : { libraryId: item.libraryId }
            if (action === 'delete') await call('deleteMemory', { ...target, id: item.id, confirmed: true })
            else if (global && action === 'archive') await call('archiveMemory', { ...target, id: item.id })
            else await call('updateMemory', { ...target, id: item.id, patch: { status: action === 'archive' ? 'archived' : 'active' } })
            done += 1
          } catch (failure) { failures.push(`${item.title || item.id}: ${String(failure?.message || failure)}`) }
        }
        setWallBusy(false)
        setDeleteArmedMulti(false)
        setSelectedIds(new Set())
        if (done > 0) { notifyMemoryWrite('memory', scope === 'global' ? null : (libraryId || null)); reload() }
        // 部分成功不说成全部成功：有失败只走 error（带 done/total 前缀），全成功才报 notice。
        if (failures.length > 0) setError(`${done}/${targets.length} · ` + failures.slice(0, 3).join('；'))
        else if (done > 0) notice(t('bulkDone').replace('{n}', String(done)))
      }

      const shown = detail ? { ...detail.item, ...(detail.file || {}) } : null
      // 详情抽屉与卡片共用同一份情绪行：四轴构成 + 激活/掌控/来源，缺哪段就少哪段。
      const affectText = wallAffectText(shown, t)
      const detailForm = detail && detail.file && !detail.readonly
        ? h('div', { className: 'dshm-drawer-form' },
          h('input', {
            style: S.input, value: detail.draft.title, placeholder: t('memoryTitle'),
            'aria-label': t('memoryTitle'), onChange: (event) => patchDraft({ title: event.target.value }),
          }),
          h('textarea', {
            style: { ...S.textarea, minHeight: 170 }, value: detail.draft.content,
            'aria-label': t('memoryContent'), onChange: (event) => patchDraft({ content: event.target.value }),
          }),
          h('input', {
            style: S.input, value: detail.draft.tags, placeholder: 'tag1, tag2',
            'aria-label': t('tagsLabel'), onChange: (event) => patchDraft({ tags: event.target.value }),
          }),
          h('label', { className: 'dshm-drawer-field' },
            h('span', { className: 'dshm-drawer-label' }, t('salientDateLabel')),
            h('input', {
              style: S.input, value: detail.draft.salientDate || '', placeholder: t('salientDatePlaceholder'),
              onChange: (event) => patchDraft({ salientDate: event.target.value }),
            })),
          h('div', { className: 'dshm-drawer-inline' },
            h('label', { className: 'dshm-drawer-field' },
              h('span', { className: 'dshm-drawer-label' }, t('disclosureLabel')),
              h('select', {
                style: S.input,
                value: detail.draft.disclosure,
                onChange: (event) => patchDraft({ disclosure: event.target.value }),
              }, ['can_tell', 'only_if_asked', 'never_say'].map(value => h('option', { key: value, value }, enumText(t, DISCLOSURE_LABELS, value))))),
            h('label', { className: 'dshm-drawer-field is-narrow' },
              h('span', { className: 'dshm-drawer-label' }, t('confidenceLabel')),
              h('input', {
                style: S.input, type: 'number', min: 0, max: 1, step: 0.05,
                value: detail.draft.confidence,
                onChange: (event) => patchDraft({ confidence: event.target.value }),
              })),
            h('div', { className: 'dshm-drawer-switch' },
              h(Toggle, {
                checked: detail.draft.openLoop === true,
                label: t('openLoopTag'),
                onChange: (value) => patchDraft({ openLoop: value }),
              }),
              h('span', null, t('openLoopTag')))),
          h('div', { className: 'dshm-drawer-note' },
            t('decay') + ' ' + Math.round((Number(shown.decay) || 0) * 100) + '% · ' +
            (shown.updatedAt ? String(shown.updatedAt).slice(0, 16).replace('T', ' ') : '')),
          affectText ? h('div', { className: 'dshm-drawer-note' }, affectText) : null)
        : detail && detail.file && detail.readonly
          ? (() => {
            // 全局条目内容只读（spec §6.7 UI）：详情抽屉里只读展示 links / absorbedFrom，
            // 不提供编辑、不提供手动全局关联；生命周期按钮（归档/恢复/删除）与私有同权。
            // links 移除按钮在全局页（F1 接入）。
            const absorbed = Array.isArray(detail.file.absorbedFrom) ? detail.file.absorbedFrom : []
            const links = Array.isArray(detail.file.links) ? detail.file.links : []
            return h(React.Fragment, null,
              h('p', { className: 'dshm-drawer-copy' }, detail.file.content || shown.preview),
              absorbed.length || links.length
                ? h('div', { className: 'dshm-drawer-note', style: { lineHeight: 1.7 } },
                  absorbed.length
                    ? h('div', null, h('strong', null, t('absorbSourcesTag').replace('{n}', String(absorbed.length))),
                      h('div', { style: { marginTop: 2 } }, absorbed.slice(0, 8).join('、'),
                        absorbed.length > 8 ? `… +${absorbed.length - 8}` : ''))
                    : null,
                  links.length
                    ? h('div', { style: absorbed.length ? { marginTop: 6 } : null },
                      h('strong', null, `${t('absorbLinksLabel')} · ${links.length}`),
                      h('div', { style: { marginTop: 2 } }, links.slice(0, 8).map((link, index) =>
                        h('div', { key: `${link.id || index}` }, `· ${link.kind || 'related'} → ${link.to || '?'}`)),
                      links.length > 8 ? h('div', null, `… +${links.length - 8}`) : null))
                    : null)
                : null,
              h('p', { className: 'dshm-drawer-note' }, t('globalReadOnly')))
          })()
          : detail && detail.busy
            ? h(Empty, null, t('loading'))
            : null

      const detailView = detail
        ? h('div', {
          className: 'dshm-drawer-backdrop' + (detailClosing ? ' is-closing' : ''),
          onClick: (event) => { if (event.target === event.currentTarget) closeDetail() },
          onAnimationEnd: (event) => { if (event.target === event.currentTarget && event.animationName === 'dshm-fade-out') finishDetailClose() },
        },
        h('aside', {
          className: 'dshm-drawer',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': shown.title || shown.id,
          inert: detailClosing ? INERT_ATTR : undefined,
        },
        h('div', { className: 'dshm-drawer-head' },
          h('div', { style: { minWidth: 0, flex: 1 } },
            h('div', { className: 'dshm-overline' },
              (shown.libraryId ? shown.libraryName : t('globalMemory')) + ' · ' + enumText(t, LAYER_LABELS, shown.layer)),
            h('h3', { className: 'dshm-drawer-title' }, shown.title || shown.id),
            h('div', { className: 'dshm-drawer-meta' },
              h(Tag, { tone: shown.source === 'imagined' ? 'warn' : (shown.source === 'user_said' ? 'info' : undefined) },
                enumText(t, SOURCE_LABELS, shown.source)),
              h(Tag, null, enumText(t, STATUS_LABELS, shown.status)),
              // 「这条记忆来自哪个域」是用户判断它为什么会出现在这里的第一线索；
              // 私有条目取 browseWall 的归一值，全局条目取 listGlobal 的 stamp 或 unknown。
              h(Tag, { title: t('wallDomainHint') }, domainText(t, shown.domain || detail.item?.domain || 'general')),
              // 这条记忆有没有进向量库，直接写在条目上（remember 提交成功后落盘）。
              shown.vector
                ? h(Tag, { tone: 'info' }, `${t('vectorIndexedTag')}${shown.vector.model ? ' · ' + shown.vector.model : ''}${shown.vector.generation ? ' · g' + shown.vector.generation : ''}`)
                : (() => {
                  // 迁移写库不碰索引，老条目没有 entry.vector；用账本判断它是否已入当前代际。
                  const bucketKey = detail.item.libraryId || 'global'
                  const ids = indexed && Array.isArray(indexed[bucketKey]) ? indexed[bucketKey] : null
                  return ids && ids.includes(detail.item.id) ? h(Tag, { tone: 'info' }, t('vectorIndexedMigrated')) : null
                })(),
              shown.openLoop ? h(Tag, null, t('openLoopTag')) : null,
              shown.marginalized ? h(Tag, null, t('marginalizedTag')) : null)),
          h('button', { type: 'button', className: 'dshm-x', 'aria-label': t('close'), onClick: closeDetail }, '×')),
        detail.error ? h('div', { className: 'dshm-error', role: 'alert' }, detail.error) : null,
        detailForm,
        detail.file && !detail.readonly ? h(MemoryAttachments, { items: detail.file.attachments, t, initialOpen: true }) : null,
        h('div', { className: 'dshm-drawer-actions' },
          shown.status === 'pending_review'
            ? h(Button, { primary: true, disabled: detail.busy, onClick: () => { void resolveDetailReview('accept') } }, t('accept'))
            : null,
          shown.status === 'pending_review'
            ? h(Button, { style: S.ghost, disabled: detail.busy, onClick: () => { void resolveDetailReview('reject') } }, t('reject'))
            : null,
          !detail.readonly
            ? h(Button, { primary: true, disabled: detail.busy, onClick: () => { void saveDetail() } }, t('save'))
            : null,
          detail.file && !(detail.readonly && detail.file.status === 'pending_review')
            ? h(Button, {
              style: S.ghost,
              disabled: detail.busy,
              onClick: () => { void setDetailStatus(detail.file.status === 'archived' ? 'active' : 'archived') },
            }, detail.file.status === 'archived' ? t('restore') : t('archive'))
            : null,
          detail.file?.status === 'suppressed'
            ? h(Button, { style: S.ghost, disabled: detail.busy, onClick: () => { void setDetailStatus('active') } }, t('restore'))
            : null,
          detail.file?.status === 'archived'
            ? deleteArmed
              ? h(React.Fragment, null,
                h(Button, {
                  style: { ...S.ghost, color: V.danger, borderColor: V.danger },
                  disabled: detail.busy,
                  onClick: () => { void deleteDetail() },
                }, t('confirmDelete')),
                h(Button, { style: S.ghost, disabled: detail.busy, onClick: () => setDeleteArmed(false) }, t('cancelDelete')))
              : h(Button, {
                style: { ...S.ghost, color: V.danger },
                disabled: detail.busy,
                title: t('browseArchivedHint'),
                onClick: () => setDeleteArmed(true),
              }, t('deleteForever'))
            : null,
          h(Button, {
            style: S.ghost,
            onClick: () => { const item = detail.item; closeDetail(); onOpen(item) },
          }, t('openInBrowser')),
          h(Button, { style: S.ghost, onClick: closeDetail }, t('close')))))
        : null

      // Category filters used to reuse the compact nav pills (2px gap, 30px high) and
      // stacked directly on top of each other. Give every group its own segmented
      // control, a label and breathing room so the state/layer filters are distinct.
      const wallTabGroup = (items, current, onSelect, { label = '', className = '', marginTop = 0, extra = null } = {}) => h('div', {
        className: `dshm-seg-group ${className}`.trim(),
        style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', margin: `${marginTop}px 0 0` },
      },
        label ? h('span', { style: { ...S.muted, fontSize: 11.5, minWidth: 30 } }, label) : null,
        h('div', {
          role: 'tablist',
          'aria-label': label || undefined,
          className: 'dshm-seg',
          style: {
            display: 'inline-flex', flexWrap: 'wrap', alignItems: 'stretch', gap: 4,
            padding: 4, maxWidth: '100%', boxSizing: 'border-box',
            border: `1px solid ${V.borderSoft}`, borderRadius: V.radius, background: V.surface,
          },
        }, items.map(([value, text]) => {
          const selected = current === value
          return h('button', {
            key: value, type: 'button', role: 'tab', 'aria-selected': selected,
            className: 'dshm-nav-item',
            style: {
              height: 34, minHeight: 34, padding: '0 14px', border: 0, borderRadius: V.radiusSm,
              background: selected ? V.accentSoft : 'transparent',
              color: selected ? V.accent : V.textDim,
              fontWeight: selected ? 650 : 500, fontSize: 12.5, lineHeight: 1.2,
              cursor: 'pointer', whiteSpace: 'nowrap',
              transition: 'background .18s ease, color .18s ease',
            },
            onClick: () => onSelect(value),
          }, text)
        })),
        extra)

      const counted = count => t('memoryLoaded') + ' ' + count
      const scopeItems = [['private', 'wallScopePrivate'], ['global', 'wallScopeGlobal']]
        .map(([value, key]) => [value, t(key) + ' (' + counted(items.filter(item => wallInScope(item, value)).length) + ')'])
      const poolItems = [['active', 'browseActiveTab'], ['archived', 'browseArchivedTab'], ['review', 'poolReview'], ['inactive', 'poolInactive']]
        .map(([value, key]) => [value, t(key) + ' (' + counted(scoped.filter(item => wallPoolOf(item) === value).length) + ')'])
      const layerItems = ['all', 'must_remember', 'long_term', 'short_term', 'anchor']
        .map(value => [value, (value === 'all' ? t('wallAllLayers') : enumText(t, LAYER_LABELS, value)) + ' (' + counted(rows.filter(item => wallLayerMatch(item, value)).length) + ')'])
      const selectedLibrary = libraries.find((lib) => lib.id === libraryId) || null
      const librarySelect = scope === 'private' && libraries.length
        ? h('select', {
          value: libraryId,
          title: selectedLibrary?.scopeKey || t('currentLibrary'),
          'aria-label': t('currentLibrary'),
          style: { ...S.input, flex: '0 1 220px', minWidth: 150, maxWidth: 260 },
          onChange: (event) => {
            const value = event.target.value
            setLibraryId(value)
            if (value) setMultiBlocked(false)
          },
        },
        h('option', { value: '', disabled: multiBlocked }, t('allLibraries')),
        libraries.map((lib) => h('option', { key: lib.id, value: lib.id }, libraryOptionLabel(lib, libraries))))
        : null
      // 域候选来自服务端的完整并集（不受当前筛选影响），所以选了某个域之后仍能换。
      const domainOptions = [...new Set([...(Array.isArray(data?.domains) ? data.domains : []), wallDomain].filter(Boolean))].sort()
      const domainSelect = h('select', {
        value: wallDomain,
        title: t('wallDomainHint'),
        'aria-label': t('wallFilterDomain'),
        style: { ...S.input, flex: '0 1 150px', minWidth: 130, maxWidth: 220 },
        onChange: (event) => setWallDomain(event.target.value),
      },
      h('option', { value: '' }, t('wallDomainAll')),
      domainOptions.map(value => h('option', { key: value, value }, domainText(t, value))))
      const hasOptionControls = true
      const multiToggle = h(Button, {
        'aria-pressed': multi,
        style: multi ? { ...S.ghost, color: V.accent, borderColor: V.accent } : S.ghost,
        onClick: () => { if (multi) exitMulti(); else setMulti(true) },
      }, multi ? t('wallMultiExit') : t('multiSelect'))
      const multiActions = multi ? (() => {
        const chosen = selectedRows(visible)
        const archiveN = chosen.filter(item => ['active', 'inactive'].includes(wallPoolOf(item))).length
        const restoreN = chosen.filter(item => item.status === 'archived').length
        const deleteN = restoreN
        const deleteTargets = JSON.stringify(chosen.filter(item => item.status === 'archived').map(wallItemKey))
        return h(React.Fragment, null,
          h('span', { style: S.muted }, t('wallSelected').replace('{n}', String(chosen.length))),
          h(Button, { style: S.ghost, disabled: chosen.length === visible.length, onClick: () => setSelectedIds(new Set(visible.map(wallItemKey))) }, t('wallSelectAll')),
          h(Button, { style: S.ghost, disabled: chosen.length === 0, onClick: () => setSelectedIds(new Set()) }, t('wallClearSelection')),
          h(Button, { style: S.ghost, disabled: wallBusy || archiveN === 0, onClick: () => { void bulkApply('archive') } }, t('archive') + ` (${archiveN})`),
          h(Button, { style: S.ghost, disabled: wallBusy || restoreN === 0, onClick: () => { void bulkApply('restore') } }, t('restore') + ` (${restoreN})`),
          deleteArmedMulti === deleteTargets
            ? h(React.Fragment, null,
              h(Button, { style: { ...S.ghost, color: V.danger, borderColor: V.danger }, disabled: wallBusy || deleteN === 0, onClick: () => { void bulkApply('delete') } }, t('confirmDelete') + ` (${deleteN})`),
              h(Button, { style: S.ghost, disabled: wallBusy, onClick: () => setDeleteArmedMulti(false) }, t('cancelDelete')))
            : h(Button, { style: { ...S.ghost, color: V.danger }, disabled: wallBusy || deleteN === 0, title: t('browseArchivedHint'), onClick: () => setDeleteArmedMulti(deleteTargets) }, t('deleteForever') + ` (${deleteN})`))
      })() : null

      return h('div', { className: 'dshm-wall' },
        error || data.errors?.length ? h('p', { className: 'dshm-error', role: 'alert' }, error || t('wallReadError')) : null,
        h(React.Fragment, null,
          // 组分类：私有 / 全局（默认私有、私有靠前）。计数按各自的块算，切换即重置多选。
            // The library selector belongs to the scope row, not the search row: it
            // narrows the same private block the two tabs switch between.
            wallTabGroup(scopeItems, scope, (value) => { setScope(value); exitMulti() }, { label: t('wallFilterScope'), marginTop: 10, extra: librarySelect }),
            h('div', { className: 'dshm-graph-tools', style: { marginTop: 10, marginBottom: 0 } },
              h('input', {
                type: 'search',
                style: { ...S.input, width: '100%', flex: '1 1 100%' },
                value: query, placeholder: t('searchMemories'), 'aria-label': t('searchMemories'),
                onChange: event => setQuery(event.target.value),
              })),
            hasOptionControls ? h('div', {
              className: 'dshm-graph-tools',
              role: multi ? 'toolbar' : undefined,
              'aria-label': multi ? t('multiSelect') : undefined,
              style: { marginTop: 8, marginBottom: 0 },
            },
              // 多选对私有与全局同权：全局走 scope:'global' 管理面路由。
              multiToggle,
              multiActions,
              multiBlocked && scope === 'private' ? h('span', { style: S.muted, role: 'status' }, t('wallAllBlocked')) : null,
              data?.total > items.length ? h('span', { style: S.muted }, t('wallLimit') + ` (${items.length}/${data.total})`) : null) : null,
            wallTabGroup(poolItems, pool, setPool, { label: t('wallFilterStatus'), marginTop: 12 }),
            wallTabGroup(layerItems, layer, setLayer, { label: t('wallFilterLayer'), marginTop: 10, extra: domainSelect }),
            visible.length ? h('div', { className: 'dshm-wall-grid' }, visible.map(item =>
              h('button', {
                key: wallItemKey(item), type: 'button', className: 'dshm-wall-item' + (multi && selectedIds.has(wallItemKey(item)) ? ' is-selected' : ''),
                style: multi && selectedIds.has(wallItemKey(item)) ? { outline: '2px solid ' + V.accent, outlineOffset: -2 } : undefined,
                onClick: () => {
                  // 多选模式下点卡片 = 勾选/取消勾选；正常模式打开抽屉。
                  if (multi) {
                    setSelectedIds(prev => { const next = new Set(prev); if (next.has(wallItemKey(item))) next.delete(wallItemKey(item)); else next.add(wallItemKey(item)); return next })
                    return
                  }
                  void openDetail(item)
                },
              },
                multi ? h(Tag, { tone: selectedIds.has(wallItemKey(item)) ? 'info' : null }, selectedIds.has(wallItemKey(item)) ? '✓' : '□') : null,
                h(WallCover, { item }),
                h('div', { className: 'dshm-wall-meta' }, h('span', null, item.libraryId ? item.libraryName : t('globalMemory')), h('span', null, enumText(t, LAYER_LABELS, item.layer))),
                h('strong', null, item.title || item.id),
                h('p', null, item.preview),
                h('div', { className: 'dshm-wall-tags' },
                  h(Tag, null, enumText(t, SOURCE_LABELS, item.source)),
                  // 域筛选关着时才在卡面出域；筛完每张卡同一个域，再写一遍只是噪音。
                  !wallDomain ? h(Tag, { title: t('wallDomainHint') }, domainText(t, item.domain || 'general')) : null,
                  item.status !== 'active' ? h(Tag, { tone: 'warn' }, enumText(t, STATUS_LABELS, item.status)) : null,
                  item.openLoop ? h(Tag, null, t('openLoopTag')) : null,
                  item.attachmentCount ? h(Tag, { title: t('attachmentsLabel') }, h('span', { className: 'dshm-media-badge' }, h(GlyphImage, { size: 12 }), item.attachmentCount)) : null),
                h('meter', { min: 0, max: 1, value: item.decay, 'aria-label': t('decay') }))))
              : h(Empty, null, pager.loading ? t('loading') : t('noMemoriesView')),
            h(MemoryPageMore, { pager, loaded: items.length, t })),
        detailView)
    }

    function hitsTotal(entry) {
      const counts = entry.hitCounts && typeof entry.hitCounts === 'object' ? entry.hitCounts : {}
      return (Number(counts.candidate) || 0) + (Number(counts.injection) || 0) + (Number(counts.query) || 0)
    }

    function clipText(value, max) {
      const text = String(value ?? '')
      return text.length > max ? text.slice(0, max) + '…' : text
    }

    function draftOf(entry) {
      return {
        meaning: entry.meaning || '',
        usage: entry.usage || '',
        aliases: (Array.isArray(entry.aliases) ? entry.aliases : []).join(', '),
        examples: (Array.isArray(entry.examples) ? entry.examples : []).join('\n'),
        sensitivity: entry.sensitivity || 'normal',
        strength: typeof entry.strength === 'number' ? String(entry.strength) : '',
      }
    }

    function splitList(value, limit) {
      return String(value || '').split(',').map((item) => item.trim()).filter(Boolean).slice(0, limit)
    }

    function splitExamples(value) {
      return String(value || '').split('\n').map((item) => item.trim()).filter(Boolean).slice(0, 8)
    }

    function strengthOf(value) {
      if (String(value ?? '').trim() === '') return undefined
      const number = Number(value)
      return Number.isFinite(number) ? Math.max(0, Math.min(1, number)) : undefined
    }

    const LEXICON_KIND_LABELS = { slang: 'lexiconKindSlang', meme: 'lexiconKindMeme', trigger: 'lexiconKindTrigger', term: 'lexiconKindTerm' }
    // 公开生命周期两档：页签文案带计数占位符，数字来自 RPC 的 statusCounts。
    const LEXICON_TAB_LABELS = { active: 'lexiconTabActive', archived: 'lexiconTabArchived' }
    // 全局词典的保留存储名，与服务端 lib/lexicon.js 的 GLOBAL_LEXICON_ID 同一个值：
    // 私有库 id 恒为 `lib_<hex>`，所以它不可能撞上某本私有库。
    const GLOBAL_LEXICON_ID = 'global'
    // 「全部词典」聚合浏览的保留作用域名，与服务端 lib/lexicon.js 的 ALL_LEXICON_ID 同值：
    // 合并全局词典与所有私有库供只读浏览；写操作按词条所属库路由。
    const ALL_LEXICON_ID = 'all'
    const EMPTY_LEXICON_DRAFT = { term: '', kind: 'term', meaning: '', usage: '', aliases: '', examples: '' }

    // 词典页（§2.4）：公开生命周期只有 active / archived，卡片流对齐记忆墙的
    // 交互约定（筛选/分页都在 RPC 侧完成，每页 50 条，客户端不缓存全量），但没有审核
    // ——模型写入直接生效，用户只做编辑 / 归档 / 恢复 / 删除。归档与恢复可逆、一击
    // 生效；删除是管理面独有的永久动作，两段确认。带 sourceMemoryId 的词条可跳回
    // 记忆墙对应条目（wallFocus 接力棒，见 SettingsPage）。
    // 作用域选择器与记忆墙节点图同一个做法：「全局词典」是选择器里的第一项，不是一个
    // 私有库，所以没有库时这一页照样可用（全局词典由用户手写，不依赖任何库）。
    function LexiconPanel({ call, libraries, t, onFocusMemory, sessionId }) {
      const [libraryId, setLibraryId] = React.useState('')
      const [data, setData] = React.useState(null)
      const [status, setStatus] = React.useState('active')
      const [kind, setKind] = React.useState('')
      const [domain, setDomain] = React.useState('')
      const [queryInput, setQueryInput] = React.useState('')
      const [query, setQuery] = React.useState('')
      const [page, setPage] = React.useState(1)
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const [notice, setNotice] = React.useState('')
      const [editingId, setEditingId] = React.useState('')
      const [editDraft, setEditDraft] = React.useState(null)
      // 编辑抽屉的头部要显示词条标题/类型/来源书：翻页后卡片可能不在当前页，
      // 所以打开时把整条存下来，不依赖 items 里还找得到它。
      const [editingTerm, setEditingTerm] = React.useState(null)
      const [creating, setCreating] = React.useState(false)
      const [newDraft, setNewDraft] = React.useState(EMPTY_LEXICON_DRAFT)
      const [multi, setMulti] = React.useState(false)
      const [selectedIds, setSelectedIds] = React.useState(() => new Set())
      const [deleteArmed, setDeleteArmed] = React.useState('')
      const [armedBulk, setArmedBulk] = React.useState('')
      // 宿主拒绝多库聚合读（403）时禁用「全部词典」选项，与记忆墙 multiBlocked 同一退路。
      const [allBlocked, setAllBlocked] = React.useState(false)

      // 宿主可能把面板与别的块并排渲染；读取状态时保持类型收窄，坏形状按空值处理，
      // 不在渲染期抛错（设置页任何一块抛错整页都会变空白）。
      const safeNewDraft = newDraft && typeof newDraft === 'object' ? newDraft : EMPTY_LEXICON_DRAFT
      const safeQueryInput = typeof queryInput === 'string' ? queryInput : ''
      const chosenIds = () => selectedIds instanceof Set ? selectedIds : new Set()

      const activeLib = libraryId || libraries[0]?.id || GLOBAL_LEXICON_ID
      const isGlobalLib = activeLib === GLOBAL_LEXICON_ID
      const isAllLib = activeLib === ALL_LEXICON_ID
      // 聚合视图里每张卡片来自不同的书：编辑/归档/删除必须路由回词条所属的那一本，
      // 不能拿 activeLib（'all' 是保留作用域名，不是存储）去写。
      const bookOf = (e) => (isAllLib ? (e?.libraryId || GLOBAL_LEXICON_ID) : activeLib)
      // 页面可以选择任意库，全部读写统一走管理面 capability，不能携带当前会话的单库凭据。
      // 词条来自哪一本：全局词典用保留名，私有库用库名（回退到服务端给的 name / id）。
      // 卡片标签与编辑抽屉头部共用。
      const bookLabelOf = (e) => (e?.libraryId === GLOBAL_LEXICON_ID
        ? t('lexiconGlobalScope')
        : (libraries.find((lib) => lib.id === e?.libraryId)?.name || e?.libraryName || e?.libraryId || ''))
      const emptyView = { items: [], total: 0, page: 1, pages: 1, counts: {}, statusCounts: { active: 0, archived: 0 } }
      const loadSeq = React.useRef(0)
      const loadKey = JSON.stringify([activeLib, page, status, kind, query, domain, sessionId])
      // load 的依赖里不放 libraries/t：它们可能每次渲染都是新引用（`|| []`、bind），
      // 进了依赖会让 load 每渲染重建 → effect 重跑 → 再渲染，形成循环。用 ref 读最新值。
      const loadProps = React.useRef({ libraries, t, key: loadKey })
      loadProps.current = { libraries, t, key: loadKey }
      const load = React.useCallback(async () => {
        if (loadProps.current.key !== loadKey) return
        if (!activeLib) { setData(emptyView); return }
        const seq = ++loadSeq.current
        const current = () => seq === loadSeq.current && loadProps.current.key === loadKey
        setBusy(true)
        try {
          // 只取当前页、当前页签：状态页签、kind、搜索、分页全在 RPC 侧收窄，
          // 客户端不缓存任何全量词条列表。翻页/新建后并发的旧请求用代次抑制。
          // 「全部词典」是跨库聚合管理视图：与记忆墙 browseWall 同模型，不带 sessionId
          // （会话凭据表达不了多库授权），由宿主 capability 把关。
          const res = await call('lexiconList', {
            libraryId: activeLib, page, pageSize: 50,
            status, kind: kind || undefined, q: query || undefined, domain: domain || undefined,
          })
          if (!current()) return
          setData(res || emptyView)
          setError('')
          if (isAllLib && Array.isArray(res?.errors) && res.errors.length > 0) {
            setNotice(loadProps.current.t('lexiconAllPartial').split('{books}').join(res.errors.map((x) => x.libraryId).join(', ')))
          }
        } catch (e) {
          if (!current()) return
          const message = String(e?.message || e)
          if (isAllLib && /forbidden|403/i.test(message)) {
            const books = loadProps.current.libraries
            setAllBlocked(true)
            setLibraryId(books[0]?.id || GLOBAL_LEXICON_ID)
            setPage(1)
            return
          }
          setError(message)
        } finally {
          if (current()) setBusy(false)
        }
      }, [call, activeLib, page, status, kind, query, domain, sessionId])
      React.useEffect(() => { void load(); return () => { loadSeq.current++ } }, [load])
      React.useEffect(() => {
        if (!error && !notice) return undefined
        const timer = setTimeout(() => { setError(''); setNotice('') }, 2600)
        return () => clearTimeout(timer)
      }, [error, notice])
      // 编辑抽屉与记忆详情抽屉同一交互：Escape 关闭（backdrop 点击也能关）。
      React.useEffect(() => {
        if (!editingId) return undefined
        const onKey = (event) => { if (event.key === 'Escape') { setEditingId(''); setEditDraft(null); setEditingTerm(null) } }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [editingId])
      // 两段确认要能自行退场：armed 不会一直挂着；切页签/筛选/动作也会显式清掉。
      React.useEffect(() => {
        if (!deleteArmed && !armedBulk) return undefined
        const timer = setTimeout(() => { setDeleteArmed(''); setArmedBulk('') }, 2500)
        return () => clearTimeout(timer)
      }, [deleteArmed, armedBulk])
      React.useEffect(() => { setArmedBulk('') }, [selectedIds])

      const resetSelection = () => { setSelectedIds(new Set()); setDeleteArmed(''); setArmedBulk('') }
      const resetTransient = () => { setEditingId(''); setEditDraft(null); setCreating(false); setMulti(false); resetSelection() }
      const changeLibrary = (value) => { setLibraryId(value); setDomain(''); setPage(1); resetTransient() }
      const changeStatus = (value) => {
        if (value === status) return
        setStatus(value); setPage(1); setEditingId(''); setEditDraft(null); resetSelection()
      }
      const changeFilter = (setter) => (value) => { setter(value); setPage(1); setEditingId(''); setEditDraft(null); resetSelection() }
      const applySearch = () => { setQuery(safeQueryInput.trim()); setPage(1); setEditingId(''); setEditDraft(null); resetSelection() }
      const closeEdit = () => { setEditingId(''); setEditDraft(null); setEditingTerm(null) }
      const toggleEdit = (e) => {
        if (editingId === e.id) { closeEdit(); return }
        setCreating(false)
        setEditingId(e.id)
        setEditingTerm(e)
        setEditDraft(draftOf(e))
      }
      const act = async (fn) => {
        setBusy(true)
        try { await fn() } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
      }
      const saveEdit = () => {
        const current = editingId
        const draft = editDraft
        if (!current || !draft) return
        const patch = {
          meaning: draft.meaning,
          usage: draft.usage,
          aliases: splitList(draft.aliases, 20),
          examples: splitExamples(draft.examples),
          sensitivity: draft.sensitivity,
        }
        const strength = strengthOf(draft.strength)
        if (strength !== undefined) patch.strength = strength
        const row = (Array.isArray(data?.items) ? data.items : []).find((x) => x.id === current)
        // 固定用抽屉打开时的词条所属库：聚合页翻页/换筛选后当前页找不到该词时不能回退成 global。
        const book = bookOf(editingTerm || row)
        return act(async () => {
          await call('lexiconUpdate', { libraryId: book, termId: current, patch })
          setEditingId(''); setEditDraft(null); setEditingTerm(null); setDeleteArmed(''); setArmedBulk('')
          notifyMemoryWrite('lexicon', book)
          setNotice(t('lexiconSaveDone'))
          setError('')
          await load()
        })
      }
      // 归档 / 恢复（§2.4）：可逆的一击动作，不走审核、不产生 revision。
      const setLifecycle = (e, action) => {
        setDeleteArmed(''); setArmedBulk('')
        const book = bookOf(e)
        return act(async () => {
          await call(action === 'archive' ? 'lexiconArchive' : 'lexiconRestore', { libraryId: book, termId: e.id })
          notifyMemoryWrite('lexicon', book)
          setNotice(action === 'archive' ? t('lexiconArchiveDone') : t('lexiconRestoreDone'))
          setError('')
          await load()
        })
      }
      // 删除是永久动作，只走管理面：两段确认由卡片按钮负责，这里只发 RPC。
      const deleteTerm = (e) => {
        setDeleteArmed(''); setArmedBulk('')
        const book = bookOf(e)
        return act(async () => {
          await call('lexiconDelete', { libraryId: book, termId: e.id })
          notifyMemoryWrite('lexicon', book)
          setNotice(t('lexiconDeleted').split('{n}').join('1'))
          setError('')
          await load()
        })
      }
      const submitNew = () => {
        const draft = safeNewDraft
        if (!String(draft.term || '').trim() || !String(draft.meaning || '').trim()) return
        return act(async () => {
          await call('lexiconAdd', {
            libraryId: activeLib,
            term: draft.term, kind: draft.kind, meaning: draft.meaning, usage: draft.usage,
            aliases: splitList(draft.aliases, 20), examples: splitExamples(draft.examples),
          })
          setCreating(false)
          setNewDraft({ ...EMPTY_LEXICON_DRAFT, kind: draft.kind })
          notifyMemoryWrite('lexicon', activeLib)
          setNotice(t('lexiconAddDone'))
          setError('')
          // 新词条总是 active：留在归档页签会看不见刚写入的词，切回使用中。
          setStatus('active')
          setPage(1)
          await load()
        })
      }
      const exitMulti = () => { setMulti(false); resetSelection() }
      const bulkApply = (action) => {
        const wanted = action === 'archive' ? 'active' : action === 'restore' ? 'archived' : null
        const rows = (Array.isArray(data?.items) ? data.items : []).filter((e) => chosenIds().has(e.id) && (!wanted || (e.status || 'active') === wanted))
        if (!rows.length) return
        // 与记忆墙的 bulkApply 同一约定：部分成功不能说成全部成功——成功数进 notice，
        // 失败明细进 error（带 done/total 前缀），两列分开读。
        return act(async () => {
          let done = 0
          const failures = []
          for (const row of rows) {
            try {
              const book = bookOf(row)
              if (action === 'delete') await call('lexiconDelete', { libraryId: book, termId: row.id })
              else await call(action === 'archive' ? 'lexiconArchive' : 'lexiconRestore', { libraryId: book, termId: row.id })
              done += 1
            } catch (failure) { failures.push(`${row.term || row.id}: ${String(failure?.message || failure)}`) }
          }
          setArmedBulk(''); setDeleteArmed(''); setSelectedIds(new Set())
          if (done > 0) {
            notifyMemoryWrite('lexicon', activeLib)
            await load()
            setNotice(action === 'delete'
              ? t('lexiconDeleted').split('{n}').join(String(done))
              : action === 'archive'
                ? t('lexiconArchivedCount').split('{n}').join(String(done))
                : t('lexiconRestoredCount').split('{n}').join(String(done)))
          }
          if (failures.length > 0) setError(`${done}/${rows.length} · ` + failures.slice(0, 3).join('；'))
        })
      }
      const toggleSelect = (id) => setSelectedIds((prev) => {
        const next = prev instanceof Set ? new Set(prev) : new Set()
        if (next.has(id)) next.delete(id); else next.add(id)
        return next
      })

      const items = Array.isArray(data?.items) ? data.items : []
      const counts = data?.counts && typeof data.counts === 'object' ? data.counts : {}
      const statusCounts = data?.statusCounts && typeof data.statusCounts === 'object' ? data.statusCounts : { active: 0, archived: 0 }
      // The old row reused the generic nav pills (2px gap, 30px high) and sat directly
      // above the count tags, so the two rows read as one cramped button cluster. Keep
      // the state switch as its own segmented control and give the counts their own
      // line; the kind counts are real filter chips, not decoration.
      const statusTabs = h('div', {
        role: 'tablist',
        'aria-label': t('lexiconStatus'),
        style: {
          display: 'inline-flex', flexWrap: 'wrap', alignItems: 'stretch', gap: 4,
          padding: 4, margin: '2px 0 12px', maxWidth: '100%', boxSizing: 'border-box',
          border: `1px solid ${V.borderSoft}`, borderRadius: V.radius, background: V.surface,
        },
      }, Object.entries(LEXICON_TAB_LABELS).map(([value, key]) => {
        const selected = status === value
        return h('button', {
          key: value, type: 'button', role: 'tab', 'aria-selected': selected,
          className: 'dshm-nav-item',
          style: {
            height: 36, minHeight: 36, padding: '0 16px', border: 0, borderRadius: V.radiusSm,
            background: selected ? V.accentSoft : 'transparent',
            color: selected ? V.accent : V.textDim,
            fontWeight: selected ? 650 : 500, fontSize: 12.5, lineHeight: 1.2,
            cursor: 'pointer', whiteSpace: 'nowrap',
            transition: 'background .18s ease, color .18s ease, box-shadow .18s ease',
          },
          onClick: () => changeStatus(value),
        }, t(key).split('{n}').join(String(statusCounts[value] ?? 0)))
      }))
      const countsRow = h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, margin: '0 0 14px' } },
        h('span', { style: { ...S.muted, marginRight: 2 } }, t('lexiconTotal').split('{total}').join(String(data?.total ?? 0))),
        Object.entries(LEXICON_KIND_LABELS).map(([value, key]) => {
          const selected = kind === value
          const n = Number(counts[value]) || 0
          return h('button', {
            key: value, type: 'button',
            'aria-pressed': selected,
            title: `${t(key)} · ${n}`,
            style: {
              display: 'inline-flex', alignItems: 'center', gap: 6,
              minHeight: 30, padding: '0 11px', borderRadius: 999,
              border: `1px solid ${selected ? V.accent : V.borderSoft}`,
              background: selected ? V.accentSoft : V.surfaceRaised,
              color: selected ? V.accent : V.textDim,
              cursor: 'pointer', fontSize: 11.5, lineHeight: 1, whiteSpace: 'nowrap',
              transition: 'background .18s ease, border-color .18s ease, color .18s ease',
            },
            onClick: () => changeFilter(setKind)(selected ? '' : value),
          }, t(key), h('b', { style: { fontWeight: 650, color: selected ? V.accent : V.text } }, String(n)))
        }))
      const filterRow = h('div', { className: 'dshm-graph-tools', style: { flexWrap: 'wrap', marginTop: 0 } },
        h('select', { value: domain, title: t('wallDomainHint'), 'aria-label': t('wallFilterDomain'),
          onChange: event => changeFilter(setDomain)(event.target.value) },
        h('option', { value: '' }, t('wallDomainAll')),
        [...new Set([...(Array.isArray(data?.domains) ? data.domains : []), domain].filter(Boolean))].sort()
          .map(value => h('option', { key: value, value },
            domainText(t, value) + ` (${Number(data?.domainCounts?.[value]) || 0})`))),
        h('input', {
          type: 'search', style: S.input, value: safeQueryInput, placeholder: t('lexiconSearch'),
          'aria-label': t('lexiconSearch'),
          onChange: (e) => setQueryInput(e.target.value),
          onKeyDown: (e) => { if (e.key === 'Enter') applySearch() },
        }),
        h(Button, { style: S.ghost, onClick: applySearch, disabled: busy }, t('logRefresh')),
        // 聚合视图没有唯一写入目标：新建按钮只在具体某一本（全局/私有库）时出现。
        isAllLib ? null : h(Button, { style: S.ghost, onClick: () => { setCreating((v) => !v); setEditingId(''); setEditDraft(null); setDeleteArmed(''); setArmedBulk('') } }, t('lexiconNew')),
        activeLib ? h(Button, { style: S.ghost, onClick: () => (multi ? exitMulti() : setMulti(true)), disabled: busy }, t('multiSelect')) : null)
      const newForm = creating
        ? h('div', { style: { ...S.item, display: 'block' } },
          h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
            h('input', { style: { ...S.input, flex: '1 1 160px' }, value: safeNewDraft.term, placeholder: t('lexiconTerm'), 'aria-label': t('lexiconTerm'), onChange: (e) => setNewDraft({ ...safeNewDraft, term: e.target.value }) }),
            h('select', { style: S.input, value: safeNewDraft.kind, 'aria-label': t('lexiconKind'), onChange: (e) => setNewDraft({ ...safeNewDraft, kind: e.target.value }) },
              Object.entries(LEXICON_KIND_LABELS).map(([value, key]) => h('option', { key: value, value }, t(key))))),
          h('textarea', { style: { ...S.textarea, minHeight: 54, marginTop: 8 }, value: safeNewDraft.meaning, placeholder: t('lexiconMeaning'), 'aria-label': t('lexiconMeaning'), onChange: (e) => setNewDraft({ ...safeNewDraft, meaning: e.target.value }) }),
          h('input', { style: { ...S.input, marginTop: 8 }, value: safeNewDraft.usage, placeholder: t('lexiconUsage'), 'aria-label': t('lexiconUsage'), onChange: (e) => setNewDraft({ ...safeNewDraft, usage: e.target.value }) }),
          h('input', { style: { ...S.input, marginTop: 8 }, value: safeNewDraft.aliases, placeholder: t('lexiconAliases'), 'aria-label': t('lexiconAliases'), onChange: (e) => setNewDraft({ ...safeNewDraft, aliases: e.target.value }) }),
          h('textarea', { style: { ...S.textarea, minHeight: 54, marginTop: 8 }, value: safeNewDraft.examples, placeholder: t('lexiconExamples'), 'aria-label': t('lexiconExamples'), onChange: (e) => setNewDraft({ ...safeNewDraft, examples: e.target.value }) }),
          h('div', { style: { display: 'flex', gap: 8, marginTop: 8 } },
            h(Button, { primary: true, disabled: busy || !String(safeNewDraft.term || '').trim() || !String(safeNewDraft.meaning || '').trim(), onClick: () => void submitNew() }, t('lexiconCreate')),
            h(Button, { style: S.ghost, disabled: busy, onClick: () => setCreating(false) }, t('cancelDelete'))))
        : null
      // 编辑抽屉（2026-11-15）：照记忆详情卡的做法在右侧栏展开，取代卡片内向下展开——
      // 内联表单只有卡片宽、释义/例句挤在一起看不全。抽屉给足纵向空间，字段逐行排布，
      // 头部显示词条标题/类型/来源书，底部保存/取消。背景与记忆抽屉同款（不透明）。
      const editDrawer = editingId && editingTerm && editDraft && typeof editDraft === 'object'
        ? h('div', {
          className: 'dshm-drawer-backdrop',
          onClick: (event) => { if (event.target === event.currentTarget) closeEdit() },
        },
        h('aside', {
          className: 'dshm-drawer',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': t('lexiconEdit'),
        },
        h('div', { className: 'dshm-drawer-head' },
          h('div', { style: { minWidth: 0, flex: 1 } },
            h('div', { className: 'dshm-overline' }, bookLabelOf(editingTerm) || t('lexiconScope')),
            h('h3', { className: 'dshm-drawer-title' }, editingTerm.term || editingTerm.id),
            h('div', { className: 'dshm-drawer-meta' },
              h(Tag, null, enumText(t, LEXICON_KIND_LABELS, editingTerm.kind)),
              h(Tag, { title: t('wallDomainHint') }, domainText(t, editingTerm.domain || (bookOf(editingTerm) === GLOBAL_LEXICON_ID ? 'unknown' : 'general'))),
              editingTerm.sensitivity === 'sensitive' ? h(Tag, { tone: 'warn' }, t('lexiconSensitive')) : null)),
          h('button', { type: 'button', className: 'dshm-x', 'aria-label': t('close'), onClick: closeEdit }, '×')),
        h('div', { className: 'dshm-drawer-form' },
          h('label', { className: 'dshm-drawer-field' },
            h('span', { className: 'dshm-drawer-label' }, t('lexiconMeaning')),
            h('textarea', { style: { ...S.textarea, minHeight: 120 }, value: editDraft.meaning, 'aria-label': t('lexiconMeaning'), onChange: (event) => setEditDraft({ ...editDraft, meaning: event.target.value }) })),
          h('label', { className: 'dshm-drawer-field' },
            h('span', { className: 'dshm-drawer-label' }, t('lexiconUsage')),
            h('input', { style: S.input, value: editDraft.usage, 'aria-label': t('lexiconUsage'), onChange: (event) => setEditDraft({ ...editDraft, usage: event.target.value }) })),
          h('label', { className: 'dshm-drawer-field' },
            h('span', { className: 'dshm-drawer-label' }, t('lexiconAliases')),
            h('input', { style: S.input, value: editDraft.aliases, placeholder: 'alias1, alias2', 'aria-label': t('lexiconAliases'), onChange: (event) => setEditDraft({ ...editDraft, aliases: event.target.value }) })),
          h('label', { className: 'dshm-drawer-field' },
            h('span', { className: 'dshm-drawer-label' }, t('lexiconExamples')),
            h('textarea', { style: { ...S.textarea, minHeight: 96 }, value: editDraft.examples, 'aria-label': t('lexiconExamples'), onChange: (event) => setEditDraft({ ...editDraft, examples: event.target.value }) })),
          h('div', { className: 'dshm-drawer-inline' },
            h('label', { className: 'dshm-drawer-field' },
              h('span', { className: 'dshm-drawer-label' }, t('lexiconSensitivity')),
              h('select', { style: S.input, value: editDraft.sensitivity, 'aria-label': t('lexiconSensitivity'), onChange: (event) => setEditDraft({ ...editDraft, sensitivity: event.target.value }) },
                h('option', { value: 'normal' }, t('lexiconNormal')),
                h('option', { value: 'sensitive' }, t('lexiconSensitive')))),
            h('label', { className: 'dshm-drawer-field is-narrow' },
              h('span', { className: 'dshm-drawer-label' }, t('lexiconStrength')),
              h('input', { style: S.input, type: 'number', min: 0, max: 1, step: 0.05, value: editDraft.strength, 'aria-label': t('lexiconStrength'), onChange: (event) => setEditDraft({ ...editDraft, strength: event.target.value }) })))),
        h('div', { className: 'dshm-drawer-actions' },
          h(Button, { primary: true, disabled: busy, onClick: () => void saveEdit() }, t('save')),
          h(Button, { style: S.ghost, disabled: busy, onClick: closeEdit }, t('cancelDelete')))))
        : null
      // 卡片流（§2.4）：term 是标题，meaning 是正文（≤120 字），usage/aliases 是次要行；
      // 命中三计数与 strength 同记忆墙一样不抢标题的位置。
      const renderCard = (e) => {
        const aliases = Array.isArray(e.aliases) ? e.aliases : []
        const armed = deleteArmed === e.id
        const selection = chosenIds()
        const hits = e.hitCounts && typeof e.hitCounts === 'object' ? e.hitCounts : {}
        const hitsTitle = t('lexiconHitsDetail')
          .split('{candidate}').join(String(Number(hits.candidate) || 0))
          .split('{injection}').join(String(Number(hits.injection) || 0))
          .split('{query}').join(String(Number(hits.query) || 0))
        // 聚合视图里标注词条来自哪一本（编辑抽屉头部也用同一个 helper）。
        const bookLabel = bookLabelOf(e)
        return h('div', {
          key: e.id,
          style: { ...S.item, display: 'flex', flexDirection: 'column', gap: 7, minHeight: 150, ...(multi && selection.has(e.id) ? { outline: '2px solid ' + V.accent, outlineOffset: -2 } : {}) },
        },
        h('div', { style: { display: 'flex', gap: 7, alignItems: 'center', flexWrap: 'wrap' } },
          multi ? h('input', { type: 'checkbox', checked: selection.has(e.id), 'aria-label': e.term || e.id, onChange: () => toggleSelect(e.id), style: { margin: 0, accentColor: V.accent, flexShrink: 0 } }) : null,
          h('strong', { style: { fontSize: 15, fontWeight: 650, lineHeight: 1.3, overflowWrap: 'anywhere', flex: '1 1 120px' } }, e.term || e.id),
          h(Tag, null, enumText(t, LEXICON_KIND_LABELS, e.kind)),
          !domain ? h(Tag, { title: t('wallDomainHint') }, domainText(t, e.domain || (bookOf(e) === GLOBAL_LEXICON_ID ? 'unknown' : 'general'))) : null,
          isAllLib && bookLabel ? h(Tag, null, bookLabel) : null,
          e.sensitivity === 'sensitive' ? h(Tag, { tone: 'warn' }, t('lexiconSensitive')) : null),
        h('p', { style: { margin: 0, fontSize: 12.5, lineHeight: 1.55, overflowWrap: 'anywhere', display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden' } },
          clipText(e.meaning, 120) || '—'),
        e.usage ? h('div', { style: { ...S.muted, overflowWrap: 'anywhere' } }, `${t('lexiconCardUsage')} · ${clipText(e.usage, 80)}`) : null,
        aliases.length ? h('div', { style: { ...S.muted, overflowWrap: 'anywhere' } }, `${t('lexiconCardAliases')} · ${aliases.slice(0, 4).join(', ')}`) : null,
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginTop: 'auto' } },
          h('span', { style: S.muted, title: hitsTitle }, `⌁ ${hitsTotal(e)}`),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flex: '1 1 90px', minWidth: 70 } },
            h(Bar, { value: e.strength ?? 0, title: `${t('lexiconStrength')} ${Math.round((Number(e.strength) || 0) * 100)}%` })),
          e.sourceMemoryId ? h(Button, {
            style: { ...S.ghost, padding: '1px 7px', flexShrink: 0 },
            title: t('lexiconSourceMemory'),
            onClick: () => onFocusMemory?.({ id: e.sourceMemoryId, libraryId: isAllLib ? (e.libraryId === GLOBAL_LEXICON_ID ? null : e.libraryId) : (isGlobalLib ? null : activeLib), title: e.term || e.id, at: Date.now() }),
          }, t('lexiconSourceMemory')) : null),
        h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' } },
          h(Button, { style: { ...S.ghost, padding: '2px 9px' }, disabled: busy, onClick: () => { setDeleteArmed(''); setArmedBulk(''); toggleEdit(e) } }, t('lexiconEdit')),
          // 归档 / 恢复是一击可逆动作；删除才要两段确认。
          h(Button, { style: { ...S.ghost, padding: '2px 9px' }, disabled: busy, onClick: () => void setLifecycle(e, status === 'archived' ? 'restore' : 'archive') },
            status === 'archived' ? t('lexiconRestore') : t('lexiconArchive')),
          armed
            ? h(React.Fragment, null,
              h(Button, { style: { ...S.ghost, color: V.danger, borderColor: V.danger, padding: '2px 9px' }, disabled: busy, onClick: () => void deleteTerm(e) }, t('confirmDelete')),
              h(Button, { style: { ...S.ghost, padding: '2px 9px' }, disabled: busy, onClick: () => setDeleteArmed('') }, t('cancelDelete')))
            : h(Button, { style: { ...S.ghost, color: V.danger, padding: '2px 9px' }, disabled: busy, title: t('lexiconDeleteHint'), onClick: () => { setArmedBulk(''); setDeleteArmed(e.id) } }, t('lexiconDelete'))))
      }
      const selectedRows = items.filter((e) => chosenIds().has(e.id))
      const multiBar = multi
        ? (() => {
          const action = status === 'archived' ? 'restore' : 'archive'
          const actionLabel = action === 'archive' ? t('lexiconArchive') : t('lexiconRestore')
          const actionCount = selectedRows.filter((e) => (e.status || 'active') === (action === 'archive' ? 'active' : 'archived')).length
          const bulkButton = (value, label, count, danger) => {
            const targetKey = JSON.stringify([value, selectedRows.map(e => [bookOf(e), e.id, e.status])])
            const armed = armedBulk === targetKey
            return h(Button, {
              style: { ...S.ghost, ...(danger ? { color: V.danger } : {}), ...(armed ? { borderColor: danger ? V.danger : V.accent } : {}) },
              disabled: busy || count === 0,
              title: value === 'delete' ? t('lexiconDeleteHint') : undefined,
              onClick: () => {
                setDeleteArmed('')
                if (!armed) { setArmedBulk(targetKey); return }
                setArmedBulk('')
                void bulkApply(value)
              },
            }, (armed ? (value === 'delete' ? t('confirmDelete') : t('confirmAction')) : label) + ` (${count})`)
          }
          return h('div', { className: 'dshm-graph-tools', role: 'toolbar', 'aria-label': t('multiSelect') },
            h('span', { style: S.muted }, t('wallSelected').replace('{n}', String(selectedRows.length))),
            h(Button, { style: S.ghost, disabled: selectedRows.length === items.length, onClick: () => setSelectedIds(new Set(items.map((e) => e.id))) }, t('wallSelectAll')),
            h(Button, { style: S.ghost, disabled: selectedRows.length === 0, onClick: () => resetSelection() }, t('wallClearSelection')),
            // 批量归档/恢复/删除都是两段确认：第一次点只是 arm 当前动作。
            bulkButton(action, actionLabel, actionCount, false),
            bulkButton('delete', t('lexiconDelete'), selectedRows.length, true),
            armedBulk ? h(Button, { style: S.ghost, disabled: busy, onClick: () => setArmedBulk('') }, t('cancelDelete')) : null,
            h(Button, { style: S.ghost, onClick: exitMulti }, t('wallMultiExit')))
        })()
        : null
      const pager = h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginTop: 10 } },
        h(Button, { style: S.ghost, disabled: busy || Boolean(editingId) || (data?.page || 1) <= 1, onClick: () => setPage(Math.max(1, (data?.page || 1) - 1)) }, t('lexiconPrev')),
        h('span', { style: S.muted }, t('lexiconPageOf').split('{page}').join(String(data?.page || 1)).split('{pages}').join(String(data?.pages || 1))),
        h(Button, { style: S.ghost, disabled: busy || Boolean(editingId) || (data?.page || 1) >= (data?.pages || 1), onClick: () => setPage((data?.page || 1) + 1) }, t('lexiconNext')),
        busy ? h('span', { style: S.muted }, t('loading')) : null)

      return h(React.Fragment, null,
        h(Section, {
          title: t('lexiconScope'),
          desc: t('descLexicon'),
          icon: GlyphStack,
          right: h(Button, { style: S.ghost, onClick: () => { setPage(1); resetTransient(); return load() }, disabled: busy }, t('refresh')),
        },
        h('div', { className: 'dshm-field dshm-field-wide', style: S.row },
          h('span', { className: 'dshm-field-label', style: S.label }, t('currentLibrary')),
          h('select', {
            // value 用 activeLib 而不是 libraryId：没选过也要显示真正在看的这一本
            // （没有私有库时就是全局词典），否则选择器和数据会各说各话。
            style: { ...S.input, flex: 1 }, value: activeLib,
            title: isAllLib ? t('lexiconAllScope') : isGlobalLib ? t('lexiconGlobalScope') : (libraries.find((lib) => lib.id === activeLib)?.scopeKey || t('currentLibrary')),
            onChange: (e) => changeLibrary(e.target.value),
          },
          // 「全部词典」是跨库聚合视图，与全局词典一样不是私有库；宿主拒绝多库读时禁用。
          h('option', { value: ALL_LEXICON_ID, disabled: allBlocked }, t('lexiconAllScope')),
          h('option', { value: GLOBAL_LEXICON_ID }, t('lexiconGlobalScope')),
          libraries.map((lib) => h('option', { key: lib.id, value: lib.id }, libraryOptionLabel(lib, libraries))))),
        // 口径说明（样式与记忆设置页的开关说明同一款）：浏览只看一本，注入与模型检索
        // 按召回作用域合并——不解释清楚，用户会以为「跨库了却没看见别的库的词」。
        h('div', { className: 'dshm-settings-note', style: { ...S.muted, marginTop: 6, lineHeight: 1.55 } },
          isAllLib ? t('lexiconAllHint') : isGlobalLib ? t('lexiconGlobalHint') : t('lexiconBrowseScopeHint')),
        libraries.length === 0 ? h('div', { style: { ...S.muted, marginTop: 4 } }, t('lexiconNoLibrary')) : null,
        h(React.Fragment, null, statusTabs, countsRow, filterRow, multiBar, newForm,
            error && typeof error === 'string' ? h('div', { className: 'dshm-error', role: 'alert' }, error) : null,
            notice && typeof notice === 'string' ? h('div', { style: { ...S.muted, marginTop: 6, color: V.accent } }, notice) : null,
            items.length === 0
              ? h(Empty, null, query || kind || domain ? t('lexiconNoMatch')
                : status === 'archived' ? t('lexiconArchivedEmpty') : t('lexiconEmpty'))
              : h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(280px, 100%), 1fr))', gap: 10, marginTop: 10 } }, items.map(renderCard)),
            pager)),
        editDrawer)
    }

    function settingsArchivedMemoryRow(file, {
      t, busy, browseBusy, deleteArmed, setDeleteArmed, restoreMemory, deleteMemoryForever,
    }) {
      const sourceLabels = { user_said: 'sourceUserSaid', inferred: 'sourceInferred', imagined: 'sourceImagined', told: 'sourceTold' }
      return h('div', { key: file.id, style: S.item },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center' } },
          h('div', { style: S.row },
            h(Tag, null, enumText(t, LAYER_LABELS, file.layer || 'long_term')),
            h(Tag, { tone: 'warn' }, enumText(t, STATUS_LABELS, file.status || 'archived')),
            h(Tag, { tone: file.source === 'imagined' ? 'warn' : (file.source === 'user_said' ? 'info' : undefined) },
              enumText(t, sourceLabels, file.source || 'inferred')),
            file.updatedAt ? h('span', { style: S.muted }, String(file.updatedAt).slice(0, 10)) : null),
          h('div', { style: { display: 'flex', gap: 6, flexShrink: 0 } },
            h(Button, { onClick: () => restoreMemory(file.id), disabled: busy || browseBusy, style: S.ghost }, t('restore')),
            deleteArmed === file.id
              ? h(React.Fragment, null,
                h(Button, {
                  onClick: () => deleteMemoryForever(file.id),
                  disabled: busy || browseBusy,
                  style: { ...S.ghost, color: V.danger, borderColor: V.danger },
                }, t('confirmDelete')),
                h(Button, { onClick: () => setDeleteArmed(''), disabled: browseBusy, style: S.ghost }, t('cancelDelete')))
              : h(Button, {
                onClick: () => setDeleteArmed(file.id),
                disabled: busy || browseBusy,
                title: t('browseArchivedHint'),
                style: { ...S.ghost, color: V.danger },
              }, t('deleteForever')))),
        file.title ? h('div', { style: { marginTop: 6 } }, h('strong', null, file.title)) : null,
        h('div', { style: { ...S.muted, marginTop: 4, whiteSpace: 'pre-wrap' } }, String(file.content || '').slice(0, 400)))
    }

    function SettingsBrowserSection({
      t, state, busy, browseLibId, setBrowseLibId, browseQuery, setBrowseQuery, browseDomain, setBrowseDomain,
      browseView, setBrowseView, browsePager, browseFiles, browseSource, newMem, setNewMem, addMemory,
      consolidateButton, importLibraryNow, exportLibraryNow, openBrowser, browseBusy, deleteArmed, setDeleteArmed,
      restoreMemory, deleteMemoryForever, cardSave, cardArchive, cardResolve, cardLoadFull,
      standalone, setPage, browserPage, graphPage, openWebUiPage,
    }) {
      const browseShown = browseFiles.filter(file => memoryPool(file) === browseView)
      const archivedRow = (file) => settingsArchivedMemoryRow(file, {
        t, busy, browseBusy, deleteArmed, setDeleteArmed, restoreMemory, deleteMemoryForever,
      })
      return h(React.Fragment, null,
        h(Section, { title: t('newMemory') },
          h('input', {
            style: { ...S.input, width: '100%' }, value: newMem.title, placeholder: t('memoryTitle'),
            onChange: (e) => setNewMem((prev) => ({ ...prev, title: e.target.value })),
          }),
          h('textarea', {
            style: { ...S.textarea, marginTop: 6, minHeight: 80 }, value: newMem.content, placeholder: t('memoryContent'),
            onChange: (e) => setNewMem((prev) => ({ ...prev, content: e.target.value })),
          }),
          h('div', { className: 'dshm-inline-form', style: { display: 'flex', gap: 8, alignItems: 'center', marginTop: 8 } },
            h('input', {
              style: { ...S.input, flex: '1 1 150px', minWidth: 0 }, value: newMem.salientDate,
              placeholder: t('salientDatePlaceholder'),
              onChange: (e) => setNewMem((prev) => ({ ...prev, salientDate: e.target.value })),
            }),
            h('select', {
              style: S.input, value: newMem.layer,
              onChange: (e) => setNewMem((prev) => ({ ...prev, layer: e.target.value })),
            }, ['long_term', 'short_term', 'must_remember'].map((v) => h('option', { key: v, value: v }, enumText(t, LAYER_LABELS, v)))),
            h(Button, { onClick: addMemory, disabled: busy || browseBusy || !newMem.content.trim(), primary: true }, t('add')))),
        h(Section, {
          title: t('browser'),
          desc: t('descBrowser'),
          right: h('div', { style: { display: 'flex', gap: 8, flexShrink: 0 } },
            consolidateButton(browseLibId),
            h(Button, { onClick: () => importLibraryNow(), disabled: !browseLibId || browseBusy, style: S.ghost, title: t('importHint') }, t('importJson')),
            h(Button, { onClick: () => exportLibraryNow(), disabled: !browseLibId, style: S.ghost }, t('export')),
            h(Button, { onClick: () => exportLibraryNow({ includeAttachments: true }), disabled: !browseLibId, title: t('exportZip') }, t('exportZip')),
            h(Button, { onClick: () => openBrowser(browseLibId), disabled: busy || !browseLibId, primary: true }, t('reload'))),
        },
        h('div', { className: 'dshm-field dshm-field-wide', style: S.row },
          h('span', { className: 'dshm-field-label', style: S.label }, t('currentLibrary')),
          h('select', {
            style: { ...S.input, flex: 1 }, value: browseLibId,
            title: (state.libraries || []).find((lib) => lib.id === browseLibId)?.scopeKey || t('currentLibrary'),
            onChange: (e) => { setBrowseLibId(e.target.value); setBrowseQuery(''); setBrowseDomain('') },
          }, (state.libraries || []).map((l) => h('option', { key: l.id, value: l.id }, libraryOptionLabel(l, state.libraries || []))))),
        browseView === 'relations' ? null : h('div', { className: 'dshm-field dshm-field-wide', style: S.row },
          h('span', { className: 'dshm-field-label', style: S.label }, t('browseSearch')),
          h('input', {
            style: { ...S.input, flex: 1 }, type: 'search', value: browseQuery,
            placeholder: t('browseSearchPlaceholder'), 'aria-label': t('browseSearch'),
            onChange: (e) => setBrowseQuery(e.target.value),
          }),
          h('select', { value: browseDomain, title: t('wallDomainHint'), 'aria-label': t('wallFilterDomain'),
            onChange: event => setBrowseDomain(event.target.value) },
          h('option', { value: '' }, t('wallDomainAll')),
          [...new Set([...(browsePager.data.domains || []), browseDomain].filter(Boolean))].sort()
            .map(value => h('option', { key: value, value }, domainText(t, value)))),
          h('span', { className: 'dshm-settings-note', role: 'status' },
            `${t('memoryLoaded')} ${browseFiles.length} / ${browsePager.data.total}`),
          browseQuery
            ? h(Button, { style: S.ghost, onClick: () => setBrowseQuery(''), title: t('browseSearchClear') }, t('browseSearchClear'))
            : null),
        browseSource === 'index'
          ? h('div', { style: { ...S.muted, marginTop: 6 } }, t('browserIndexOnly'))
          : null,
        h('div', { className: 'dshm-nav-list is-row', role: 'tablist', style: { marginTop: 10 } },
          [['active', t('browseActiveTab')], ['archived', t('browseArchivedTab')], ['review', t('poolReview')], ['inactive', t('poolInactive')], ['relations', t('relations')]].map((pair) => {
            const value = pair[0]
            const count = browseFiles.filter(file => memoryPool(file) === value).length
            return h('button', {
              key: value,
              type: 'button',
              role: 'tab',
              'aria-selected': browseView === value,
              className: `dshm-nav-item${browseView === value ? ' on' : ''}`,
              onClick: () => { setBrowseView(value); setDeleteArmed('') },
            }, value === 'relations' ? pair[1] : pair[1] + ' (' + t('memoryLoaded') + ' ' + count + ')')
          })),
        browseView === 'archived' && browseShown.length > 0
          ? h('div', { style: { ...S.muted, marginTop: 6 } }, t('browseArchivedHint'))
          : null,
        browseView === 'relations'
          ? h('div', { className: 'dshm-graph-tools' },
            h(Tag, null, libraryOptionLabel((state.libraries || []).find(lib => lib.id === browseLibId) || { id: browseLibId }, state.libraries || [])),
            h(Button, { primary: true, disabled: !browseLibId, title: t('openGraphStudioHint'), onClick: () => {
              if (standalone) setPage(graphPage)
              else openWebUiPage('graph', { libraryId: browseLibId })
            } }, t('openGraphStudio')))
          : browseShown.length === 0
          ? h(Empty, null, browsePager.loading ? t('loading') : browseView === 'archived' ? t('browseArchivedEmpty') : t('noMemoriesView'))
          : h('div', { style: { ...S.list, marginTop: 10 } },
            browseShown.map(browseView === 'archived' ? archivedRow : (file) => h(BrowserMemoryCard, {
              key: file.id,
              file,
              t,
              busy,
              browseBusy,
              onSave: cardSave,
              onArchive: cardArchive,
              onResolve: cardResolve,
              onLoadFull: cardLoadFull,
            }))),
        browseView !== 'relations' ? h(MemoryPageMore, { pager: browsePager, loaded: browseFiles.length, t }) : null))
    }

    function settingsGroup(title, desc, ...rows) {
      return h(Section, { title, desc }, h('div', { className: 'dshm-settings-grid' }, rows))
    }

    function settingsVectorAmount(bytes) {
      const value = Number(bytes) || 0
      if (value >= 1048576) return `${(value / 1048576).toFixed(value >= 10485760 ? 0 : 1)} MB`
      if (value >= 1024) return `${Math.max(1, Math.round(value / 1024))} KB`
      return `${value} B`
    }
    function settingsVectorSpeed(bytesPerSecond) {
      const value = Number(bytesPerSecond) || 0
      if (value <= 0) return ''
      return `${(value / 1048576).toFixed(value >= 1048576 ? 1 : 2)} MB/s`
    }
    function settingsProgressSpeed(key, bytes, provided, speedMap) {
      const fromBackend = Number(provided) || 0
      if (!key) return fromBackend
      const now = Date.now()
      const previous = speedMap.get(key)
      let sampled = 0
      if (previous && now > previous.at && bytes >= previous.bytes) {
        const elapsed = (now - previous.at) / 1000
        if (elapsed >= 0.5) sampled = (bytes - previous.bytes) / elapsed
      }
      speedMap.set(key, { bytes, at: now })
      return fromBackend > 0 ? fromBackend : sampled
    }

    function settingsVectorProgress(progress, migration = false, key = '', t, speedMap) {
      if (!progress) return null
      const total = Number(migration ? progress.total : progress.totalBytes) || 0
      const done = Number(migration ? progress.completed : progress.bytes) || 0
      const label = t(migration ? 'managedVectorRebuilding' : 'managedVectorProgress')
      const current = migration ? progress.current?.itemId : progress.current
      const percent = !migration && total > 0 ? Math.min(100, Math.floor(done / total * 100)) : null
      const speed = migration ? 0 : settingsProgressSpeed(key, done, progress.speedBps, speedMap)
      const amount = migration
        ? `${done} / ${total}`
        : `${percent == null ? '' : percent + '% · '}${settingsVectorAmount(done)} / ${total > 0 ? settingsVectorAmount(total) : '?'}${speed > 0 ? ' · ' + settingsVectorSpeed(speed) : ''}`
      return h('div', { className: 'dshm-vector-progress' },
        h('div', { role: 'status', 'aria-live': 'polite' }, `${label}: ${amount}${migration ? ` · ${t('managedVectorGeneration')} ${progress.generation} · ${progress.stage}` : ''}`),
        h('progress', { max: total || 1, value: total > 0 ? Math.min(done, total) : undefined, 'aria-label': label }),
        current ? h('div', { style: S.muted }, `${t('managedVectorCurrent')}: ${current}`) : null)
    }

    function SettingsConnectionSection({
      t, memoryBackend, configBusy, setBackend, vectorSource, busy, setEmbedSource, isLocalEmbed,
      memuConfig, draft, setConfig, configNotice, saveConfig, testConfig, clearKey,
      vectorOperation, localVector, vectorBusy, vectorCanSwitch, vectorTarget, vectorNeedsRebuild,
      managedVectorSwitch, managedVectorAutoRebuild, managedVectorRollback,
      actionLabel, vectorError, runtimeState, runtimeSources, chosenRuntimeSource, setRuntimeSource,
      setActionArmed, managedVectorRuntimeInstall, controlRuntime, vectorProvider, setVectorProvider,
      managedVectorDownload, managedVectorSelect, progressSpeedRef,
    }) {
      const vector = localVector.vector || {}
      const autoRebuildKey = vectorNeedsRebuild
        ? [
          vectorTarget,
          vector.requested?.fingerprint || '',
          vector.active?.fingerprint || '',
          Number(vector.pendingWrites) || 0,
          ...(Array.isArray(vector.missingLibraries) ? vector.missingLibraries : []),
        ].join(':')
        : ''
      const autoRebuildKeyRef = React.useRef('')
      React.useEffect(() => {
        if (memoryBackend !== 'api' || !isLocalEmbed || !autoRebuildKey || !vectorNeedsRebuild || !vectorCanSwitch || vectorBusy) return
        if (autoRebuildKeyRef.current === autoRebuildKey) return
        autoRebuildKeyRef.current = autoRebuildKey
        void managedVectorAutoRebuild()
      }, [memoryBackend, isLocalEmbed, autoRebuildKey, vectorNeedsRebuild, vectorCanSwitch, vectorBusy, managedVectorAutoRebuild])
      const renderVectorProgress = (progress, migration = false, key = '') =>
        settingsVectorProgress(progress, migration, key, t, progressSpeedRef.current)
      return h(React.Fragment, null,
        h(Section, {
          title: t('memoryBackend'),
          desc: memoryBackend === 'api' ? t('backendApiHint') : t('backendAgentHint'),
        },
        h('div', { style: { ...S.row, marginTop: 4 } },
          h('div', { className: 'dshm-nav-list is-row', role: 'tablist' },
            [['agent', t('backendAgent')], ['api', t('backendApi')]].map(([value, label]) => h('button', {
              key: value,
              type: 'button',
              role: 'tab',
              'aria-selected': memoryBackend === value,
              disabled: configBusy,
              className: `dshm-nav-item${memoryBackend === value ? ' on' : ''}`,
              onClick: () => setBackend(value),
            }, label)))),
        memoryBackend === 'api' ? h(Field, { label: t('vectorSource') },
          h('div', { className: 'dshm-nav-list is-row', role: 'tablist', 'aria-label': t('vectorSource') },
            [['local', t('vectorSourceLocal')], ['api', t('vectorSourceApi')]].map(([value, label]) => h('button', {
              key: value, type: 'button', role: 'tab', title: label, 'aria-selected': vectorSource === value,
              disabled: configBusy || busy, className: `dshm-nav-item${vectorSource === value ? ' on' : ''}`, onClick: () => setEmbedSource(value),
            }, label))), h('div', { style: S.muted }, t('vectorSourceHint'))) : null,
        memoryBackend === 'api' && !isLocalEmbed
          ? h(React.Fragment, null,
            h('div', { style: S.muted }, `${t('configPath')}: ${memuConfig.path || '—'}`),
            h(Field, { label: t('provider') },
              h('select', { style: S.input, value: draft.provider, onChange: (e) => setConfig('provider', e.target.value) },
                (memuConfig.providers || ['openai', 'jina', 'voyage', 'doubao', 'openrouter']).map((p) => h('option', { key: p, value: p }, p)))),
            h(Field, { label: t('model') }, h('input', { style: S.input, value: draft.model, placeholder: 'default', onChange: (e) => setConfig('model', e.target.value) })),
            h(Field, { label: t('baseUrl') }, h('input', { style: S.input, value: draft.baseUrl, placeholder: 'default', onChange: (e) => setConfig('baseUrl', e.target.value) })),
            h(Field, { label: t('apiKey') }, h('input', {
              type: 'password',
              style: S.input,
              value: draft.apiKey,
              placeholder: memuConfig.hasKey ? t('keyConfigured') : t('keyMissing'),
              onChange: (e) => setConfig('apiKey', e.target.value),
            })),
            h('div', { style: { ...S.muted, marginTop: 12, lineHeight: 1.55 } }, t('summaryHint')))
          : null,
        configNotice ? h('div', { style: { ...S.muted, marginTop: 6 } }, configNotice) : null,
        memoryBackend === 'api' && !isLocalEmbed
          ? h('div', { className: 'dshm-cta-row' },
            h(Button, { onClick: saveConfig, disabled: configBusy, primary: true, className: 'dshm-primary-lg' }, t('saveConfig')),
            h(Button, { onClick: testConfig, disabled: configBusy }, t('testConfig')),
            h(Button, { onClick: clearKey, disabled: configBusy, style: S.ghost }, t('clearKey')))
          : null),
        memoryBackend === 'api' && isLocalEmbed ? h(Section, {
          title: t('managedVector'),
          desc: t('managedVectorHint'),
          right: h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' } },
            vectorOperation ? h('span', { role: 'status', 'aria-live': 'polite' }, h(Tag, { tone: 'info' }, `${t('managedVectorStatus')}: ${t(vectorOperation)}`)) : null,
            localVector.vector?.active ? h(Tag, { tone: 'info' }, `${t('managedVectorActive')}: ${localVector.vector.active.catalogId}${localVector.vector.active.generation ? ' · g' + localVector.vector.active.generation : ''}`) : null,
            localVector.vector?.requested ? h(Tag, { tone: 'warn' }, `${t('managedVectorRequested')}: ${localVector.vector.requested.catalogId || ''}`) : null,
            h(Tag, localVector.vector?.active ? { tone: 'info' } : null,
              `${t('vectorRouteLabel')}: ${localVector.vector?.active ? (vectorSource === 'api' ? t('vectorRouteRemote') : t('vectorRouteLocal')) : t('vectorRouteLexical')}`)),
        },
          // 全页只有一个显眼的主操作。条件不满足时保持可见但禁用，并把原因写在旁边：
          // 把按钮藏起来，用户只会看到“什么都没发生”。
          h('div', { className: 'dshm-cta-row' },
            h(Button, {
              onClick: managedVectorSwitch,
              disabled: vectorBusy || !vectorCanSwitch || !vectorTarget,
              primary: true,
              className: 'dshm-primary-lg',
              title: t(vectorCanSwitch ? 'managedVectorSwitch' : 'managedVectorSwitchBlocked'),
            }, actionLabel('switch', t('managedVectorSwitch'))),
            localVector.vector?.active
              ? h(Button, { onClick: managedVectorRollback, disabled: vectorBusy, title: t('managedVectorRollback'), style: S.ghost }, actionLabel('rollback', t('managedVectorRollback')))
              : null,
            h('span', { style: { ...S.muted, color: vectorCanSwitch ? V.textDim : V.warn } },
              t(vectorCanSwitch ? 'managedVectorPrerequisites' : 'managedVectorSwitchBlocked'))),
          // 重建进度单独成块。三种终态分开渲染：committed 是“已切换”，failed 是失败，
          // preparing/syncing 才是进行中。之前把 active.lastMigration 也当进度，成功之后
          // 还会一直显示“重建中 8/8”，让人无法判断到底切没切。
          (() => {
            const activeVector = localVector.vector?.active || null
            const pending = localVector.vector?.pending
            if (!pending) {
              const last = activeVector?.lastMigration || null
              if (!activeVector) return null
              return h('div', { className: 'dshm-step dshm-rebuild' },
                h('div', { className: 'dshm-step-head' },
                  h('span', { className: 'dshm-step-title' }, t('vectorRebuildTitle')),
                  h(Tag, { tone: 'info' }, t('vectorStageCommitted')),
                  activeVector.generation ? h(Tag, null, `${t('managedVectorGeneration')} ${activeVector.generation}`) : null,
                  activeVector.fingerprint ? h('span', { style: S.muted }, String(activeVector.fingerprint).slice(0, 8)) : null),
                last ? h('div', { style: { fontSize: 12.5 } }, `${t('vectorSwitchWrote')} ${last.committed || 0}${last.total ? ' / ' + last.total : ''}`) : null,
                (() => {
                  const counts = localVector.vector?.indexed
                  const total = counts ? Object.values(counts).reduce((sum, ids) => sum + (Array.isArray(ids) ? ids.length : 0), 0) : null
                  return total === null ? null : h('div', { style: S.muted }, `${t('vectorIndexedNow')} ${total} ${t('vectorIndexedUnit')}`)
                })(),
                h('div', { style: S.muted }, t('vectorSwitchDoneHint')))
            }
            const progress = pending.report?.progress || null
            const status = String(pending.status || '')
            const failedItems = Array.isArray(pending.error?.failedItems) ? pending.error.failedItems : []
            const total = Number(progress?.total) || 0
            const done = Number(progress?.completed) || 0
            const committed = Number(progress?.committed) || 0
            const generation = progress?.generation ?? pending.generation
            const fingerprint = progress?.fingerprint ?? pending.fingerprint
            const head = (label, tone) => h('div', { className: 'dshm-step-head' },
              h('span', { className: 'dshm-step-title' }, t('vectorRebuildTitle')),
              label ? h(Tag, tone ? { tone } : null, label) : null,
              generation ? h(Tag, null, `${t('managedVectorGeneration')} ${generation}`) : null,
              fingerprint ? h('span', { style: S.muted }, String(fingerprint).slice(0, 8)) : null)
            if (status === 'committed') {
              return h('div', { className: 'dshm-step dshm-rebuild' },
                head(t('vectorStageCommitted'), 'info'),
                h('div', { style: { fontSize: 12.5 } }, `${t('managedVectorCommitted')} ${done}${total ? ' / ' + total : ''}`),
                h('div', { style: S.muted }, t('vectorSwitchDoneHint')))
            }
            if (status === 'aborted') {
              return h('div', { className: 'dshm-step dshm-rebuild' },
                head(t('managedVectorAborted'), 'warn'),
                h('div', { style: S.muted }, t('vectorAbortedHint')))
            }
            if (status === 'failed') {
              return h('div', { className: 'dshm-step dshm-rebuild' },
                head(t('vectorStageFailed'), 'warn'),
                total ? h('div', { style: S.muted }, `${t('managedVectorCommitted')} ${committed} / ${total}`) : null,
                failedItems.length
                  ? h('div', { style: { ...S.muted, color: V.danger, display: 'flex', flexDirection: 'column', gap: 2 } },
                    failedItems.slice(0, 6).map(item => h('div', { key: String(item.itemId || item.libraryId) + item.code },
                      `${item.itemId || item.libraryId || '?'} · ${item.code} · ${item.message || ''}`)))
                  : null)
            }
            return h('div', { className: 'dshm-step dshm-rebuild' },
              head(progress ? t('vectorStageSyncing') : null, 'info'),
              renderVectorProgress(progress, true),
              h('div', { className: 'dshm-rebuild-meta' },
                committed ? h('span', null, `${t('managedVectorCommitted')} ${committed}`) : null,
                progress?.skipped ? h('span', null, `${t('managedVectorSkipped')} ${progress.skipped}`) : null,
                progress?.failed ? h('span', { style: { color: V.danger } }, `${t('managedVectorFailedCount')} ${progress.failed}`) : null,
                progress?.current?.itemId ? h('span', { style: S.muted }, String(progress.current.itemId)) : null),
              failedItems.length
                ? h('div', { style: { ...S.muted, color: V.danger, display: 'flex', flexDirection: 'column', gap: 2 } },
                  failedItems.slice(0, 6).map(item => h('div', { key: String(item.itemId || item.libraryId) + item.code },
                    `${item.itemId || item.libraryId || '?'} · ${item.code} · ${item.message || ''}`)))
                : null)
          })(),
          (() => {
            const failure = vectorError || localVector.vector?.pending?.error?.message || ''
            if (!failure) return null
            return h('div', { role: 'alert', style: { ...S.muted, color: V.danger, marginTop: 4 } },
              h('strong', null, `${t('managedVectorFailure')}: `), failure)
          })(),
          // 步骤 1：运行环境
          (() => {
            const runtime = runtimeState
            const busyRuntime = ['downloading', 'verifying', 'installing'].includes(runtime.status)
            const downloading = runtime.status === 'downloading'
            const paused = runtime.status === 'paused'
            const stopped = runtime.status === 'stopped'
            const ready = runtime.ready === true
            const label = ready
              ? (runtime.source === 'env' ? t('managedVectorRuntimeConfigured') : t('managedVectorRuntimeInstalled'))
              : runtime.status === 'unsupported' ? t('managedVectorRuntimeUnsupported')
                : runtime.status === 'failed' ? t('managedVectorRuntimeFailed')
                  : paused ? t('managedVectorPaused')
                    : stopped ? t('managedVectorStopped')
                      : busyRuntime ? t('managedVectorRuntimeInstalling') : t('managedVectorRuntimeMissing')
            const announce = busyRuntime || paused || stopped || Boolean(runtime.error?.message)
            return h('div', { className: 'dshm-step', ...(announce ? { role: 'status', 'aria-live': 'polite' } : {}) },
              h('div', { className: 'dshm-step-head' },
                h('span', { className: 'dshm-step-title' }, '1 · ' + t('managedVectorRuntimeTitle')),
                h(Tag, ready ? { tone: 'info' } : { tone: 'warn' }, label)),
              ready
                ? h('div', { style: S.muted }, runtime.version ? `v${runtime.version}` : t('managedVectorReady'))
                : h('div', { style: S.muted }, t('managedVectorRuntimeHint')),
              !ready && runtime.status !== 'unsupported' && runtimeSources.length > 1
                ? h(React.Fragment, null,
                  h('div', { className: 'dshm-nav-list is-row', role: 'tablist', 'aria-label': t('managedVectorRuntimeSource') },
                    runtimeSources.map(item => h('button', {
                      key: item.id,
                      type: 'button',
                      role: 'tab',
                      title: t('managedVectorRuntimeSourceHint'),
                      'aria-selected': chosenRuntimeSource === item.id,
                      disabled: vectorBusy,
                      className: `dshm-nav-item${chosenRuntimeSource === item.id ? ' on' : ''}`,
                      onClick: () => { setRuntimeSource(item.id); setActionArmed('') },
                    }, item.label))),
                  h('div', { style: { ...S.muted, marginTop: 4, lineHeight: 1.5 } }, t('managedVectorRuntimeSourceHint')))
                : null,
              downloading
                ? h('div', { className: 'dshm-step-actions' },
                  h(Button, { onClick: () => controlRuntime('pause'), style: S.ghost, title: t('managedVectorPause') }, t('managedVectorPause')),
                  h(Button, { onClick: () => controlRuntime('stop'), style: S.ghost, title: t('managedVectorStop') }, t('managedVectorStop')))
                : !ready && runtime.status !== 'unsupported'
                  ? h('div', { className: 'dshm-step-actions' },
                    h(Button, {
                      onClick: managedVectorRuntimeInstall,
                      disabled: vectorBusy,
                      primary: true,
                      title: paused || stopped ? t('managedVectorResume') : t('managedVectorRuntimeInstall'),
                    }, actionLabel('runtime', paused || stopped ? t('managedVectorResume') : t('managedVectorRuntimeInstall'))))
                  : null,
              runtime.error?.message ? h('div', { style: { ...S.muted, color: V.danger } }, runtime.error.message) : null,
              renderVectorProgress(runtime.progress, false, 'runtime'))
          })(),
          // 步骤 2：模型
          h('div', { className: 'dshm-step' },
            h('div', { className: 'dshm-step-head' },
              h('span', { className: 'dshm-step-title' }, '2 · ' + t('managedVectorModelsTitle')),
              h(Tag, null, String((localVector.catalog || []).length))),
            (localVector.catalog || []).length === 0
              ? h('div', { style: S.muted }, t('managedVectorNoCatalog'))
              : h('div', { className: 'dshm-model-grid' }, (localVector.catalog || []).map(entry => {
                const install = localVector.installations?.[entry.id] || {}
                const isActive = localVector.vector?.active?.catalogId === entry.id
                const isRequested = localVector.vector?.requested?.catalogId === entry.id
                const canSelect = install.installed === true && install.fingerprintMatches !== false
                const pendingArtifact = entry.availability === 'pending' || (entry.pendingReasons || []).length > 0
                const providers = entry.providers || []
                const chosenSource = providers.some(item => item.id === vectorProvider[entry.id])
                  ? vectorProvider[entry.id] : providers[0]?.id || ''
                const working = ['downloading', 'verifying'].includes(install.status)
                const retry = ['failed', 'degraded', 'cancelled'].includes(install.status)
                const statusKey = install.installed ? 'managedVectorInstalled'
                  : pendingArtifact ? 'managedVectorPending'
                    : ({ absent: 'managedVectorNotDownloaded', downloading: 'managedVectorDownloading',
                        verifying: 'managedVectorVerifying', failed: 'managedVectorDownloadFailed',
                        degraded: 'managedVectorNeedsDownload', cancelled: 'managedVectorDownloadCancelled' })[install.status]
                      || (entry.availability === 'available' ? 'managedVectorNotDownloaded' : 'managedVectorUnavailable')
                const downloadLabel = working ? t(statusKey) : t(retry ? 'managedVectorDownloadRetry' : 'managedVectorDownload')
                const bytes = Number(entry.totalBytes)
                const sizeText = bytes > 0
                  ? (bytes >= 1048576 ? `${(bytes / 1048576).toFixed(bytes >= 10485760 ? 0 : 1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`)
                  : t('managedVectorSizePending')
                return h('div', { key: entry.id, className: 'dshm-model' },
                  h('div', null,
                    h('div', { className: 'dshm-step-title' }, entry.displayName || entry.id),
                    h('div', { className: 'dshm-model-meta' },
                      h(Tag, null, `${entry.dimension || '?'}d`),
                      (entry.languages || []).length ? h(Tag, null, (entry.languages || []).join(' · ')) : null,
                      h(Tag, null, sizeText),
                      h(Tag, install.installed || working ? { tone: 'info' } : pendingArtifact || retry ? { tone: 'warn' } : null, t(statusKey)),
                      isActive ? h(Tag, { tone: 'info' }, t('managedVectorActive')) : null,
                      isRequested ? h(Tag, { tone: 'warn' }, t('managedVectorRequested')) : null)),
                  h('div', { className: 'dshm-model-footer' },
                    h('div', { className: 'dshm-model-sources' },
                      h('span', { className: 'dshm-model-source-label' }, t('managedVectorSource')),
                      providers.length > 1
                        ? h('div', { className: 'dshm-nav-list is-row', role: 'tablist', 'aria-label': `${t('managedVectorSource')} · ${entry.displayName || entry.id}` },
                          providers.map(item => h('button', {
                            key: item.id, type: 'button', role: 'tab', title: t('managedVectorSourceHint'),
                            'aria-selected': chosenSource === item.id,
                            disabled: vectorBusy || install.installed,
                            className: `dshm-nav-item${chosenSource === item.id ? ' on' : ''}`,
                            onClick: () => { setVectorProvider(current => ({ ...current, [entry.id]: item.id })); setActionArmed('') },
                          }, item.label)))
                        : h('span', { title: t('managedVectorSourceHint') }, providers[0]?.label || t('managedVectorNoSource'))),
                    h('div', { className: 'dshm-step-actions' },
                      !install.installed && entry.availability === 'available' && !pendingArtifact
                        ? h(Button, { onClick: () => managedVectorDownload(entry.id, chosenSource),
                          disabled: vectorBusy || working || !providers.length,
                          title: providers.length ? downloadLabel : t('managedVectorNoSource') },
                          working ? downloadLabel : actionLabel(`download:${entry.id}`, downloadLabel))
                        : null,
                      canSelect && !isActive
                        ? h(Button, { onClick: () => managedVectorSelect(entry.id), disabled: vectorBusy || isRequested,
                          title: t(isRequested ? 'managedVectorSelected' : 'managedVectorSelect') },
                          t(isRequested ? 'managedVectorSelected' : 'managedVectorSelect'))
                        : null)),
                  install.error?.message || (entry.pendingReasons || []).length
                    ? h('div', { className: 'dshm-model-error', role: 'status' }, install.error?.message || (entry.pendingReasons || []).join('；'))
                    : null,
                  renderVectorProgress(install.progress, false, 'model:' + entry.id))
              })))
        ) : null,

      )
    }

    function SettingsEngineSection({
      t, engine, busy, setupEngine, refresh, engineStatusText, switchEngine, actionLabel,
      engineSizes, engineVersions, versionInfo, versionBusy, loadVersions, latestVersions,
      backups, backupsLoaded, loadBackups, pruneVersions, restoreBackup, deleteBackupNow,
      legacyRuntime, openLegacyRuntimeModal, removeVersion,
    }) {
      const renderEngineVersion = (v) => h('div', { key: v.version, style: S.item },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center' } },
          h('div', { style: S.row },
            h('strong', null, v.version),
            v.current ? h(Tag, null, t('engineCurrentTag')) : null,
            v.recommended ? h(Tag, null, t('engineRecommendedTag')) : null,
            v.installed ? null : h(Tag, null, t('engineNotInstalledRow')),
            // "installed" ≠ "usable": a legacy engine directory can remain after its
            // interpreter vanished. Only a probe says it can actually run.
            v.installed && v.usable === true ? h(Tag, null, t('engineUsableTag')) : null,
            v.installed && v.usable === false ? h(Tag, { style: { borderColor: V.danger, color: V.danger } }, v.probeError || t('engineBrokenTag')) : null,
            v.installed && v.usable === null ? h(Tag, null, t('engineUnprobedTag')) : null),
          h('div', { style: { display: 'flex', gap: 6, flexShrink: 0 } },
            v.current || !v.installed || v.legacy ? null : h(Button, {
              onClick: () => switchEngine(v.version),
              disabled: busy,
              primary: true,
            }, actionLabel('switch:' + v.version, t('engineSwitchTo'))),
            !v.installed || v.current ? null : h(Button, {
              onClick: () => removeVersion(v.version),
              disabled: busy,
              style: S.ghost,
            }, actionLabel('version:' + v.version, t('engineRemoveVersion'))))),
        h('div', { style: S.muted }, [
          v.installedAt ? `${t('engineInstalledAt')}: ${String(v.installedAt).slice(0, 19).replace('T', ' ')}` : null,
          v.mirror ? `${t('engineSourceLabel')}: ${v.mirror}` : null,
          typeof (engineSizes[v.version] ?? v.sizeBytes) === 'number'
            ? `${Math.round((engineSizes[v.version] ?? v.sizeBytes) / 1024 / 1024)} MB`
            : null,
          v.probeAt ? `${t('engineProbedAt')}: ${String(v.probeAt).slice(0, 19).replace('T', ' ')}` : null,
        ].filter(Boolean).join(' · ') || '—'))

      const ENGINE_STEP_ORDER = ['resolving-python', 'creating-venv', 'installing-deps', 'verifying', 'backing-up', 'ready']
      const ENGINE_STEP_LABELS = {
        'resolving-python': 'stepResolvingPython',
        'creating-venv': 'stepCreatingVenv',
        'installing-deps': 'stepInstallingDeps',
        verifying: 'stepVerifying',
        'backing-up': 'stepBackingUp',
        ready: 'stepReady',
        failed: 'stepFailed',
      }
      const engineStepBase = String(engine.state?.step || '').split(':')[0]
      const engineStepIndex = ENGINE_STEP_ORDER.indexOf(engineStepBase)
      const engineProgress = engine.status === 'ready'
        ? 100
        : engine.status === 'installing'
          ? (engineStepIndex >= 0 ? Math.round(((engineStepIndex + 1) / ENGINE_STEP_ORDER.length) * 100) : 5)
          : 0
      const engineStepLabel = ENGINE_STEP_LABELS[engineStepBase] ? t(ENGINE_STEP_LABELS[engineStepBase]) : engineStepBase
      const engineElapsed = engine.state?.startedAt
        ? Math.max(0, Math.round((Date.now() - Date.parse(engine.state.startedAt)) / 1000))
        : null
      let installProgress = null
      if (engine.status === 'installing' || engine.status === 'error') {
        const logLines = (engine.logTail || []).slice(-6).join('\n')
        const statusText = engine.status === 'error'
          ? t('engineError')
          : `${engineProgress}%${engineElapsed == null ? '' : ` · ${t('installElapsed')} ${engineElapsed}s`}`
        installProgress = h('div', { style: { ...S.item, margin: '10px 0', padding: 12 } },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center' } },
            h('strong', { style: { fontSize: 12.5 } }, `${t('installStep')}: ${engineStepLabel || '…'}`),
            h('span', { style: S.muted }, statusText)),
          h('div', { style: { ...S.bar, marginTop: 8 } },
            h('div', { style: { ...S.barFill, width: `${Math.max(4, engineProgress)}%` } })),
          logLines
            ? h('div', { style: { marginTop: 10 } },
              h('div', { style: { ...S.muted, marginBottom: 4 } }, t('installLog')),
              h('pre', {
                style: {
                  margin: 0, padding: 8, borderRadius: V.radiusSm, background: V.surfaceRaised,
                  color: V.textDim, fontSize: 11, lineHeight: 1.45, maxHeight: 120,
                  overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-all',
                },
              }, logLines))
            : null)
      }

      const legacyRuntimeBlock = legacyRuntime?.available
        ? h('div', { className: 'dshm-settings-note', role: 'status', style: { marginTop: 10 } },
          h('strong', null, t('legacyRuntimeAvailable')),
          h('div', { style: { marginTop: 4 } }, t('legacyRuntimeHint')),
          h('div', { style: { ...S.muted, marginTop: 5 } },
            `${legacyRuntime.candidates?.length || 0} · ${settingsVectorAmount(legacyRuntime.totalBytes || 0)}`),
          h('div', { className: 'dshm-cta-row', style: { marginTop: 8 } },
            h(Button, { onClick: openLegacyRuntimeModal, disabled: busy, style: S.ghost }, t('legacyRuntimeOpen'))))
        : null

      return h(React.Fragment, null,
        h(Section, {
          title: t('engine'),
          desc: t('descOverview'),
          right: h('div', { style: { display: 'flex', gap: 8 } },
            h(Button, {
              onClick: setupEngine, disabled: busy || engine.status === 'installing', primary: true,
            }, engine.installed ? t('engineRepair') : t('engineInstall')),
            h(Button, { onClick: refresh, style: S.ghost }, t('refresh'))),
        },
        h('div', { style: S.row },
          h(Tag, null, engineStatusText),
          h('span', { style: S.muted }, engine.installed ? t('engineIsInstalled') : t('engineNotInstalled')),
          h('span', { style: S.muted }, `${t('current')}: ${engine.currentVersion || '—'}`),
          h('span', { style: S.muted }, `${t('recommended')}: ${engine.recommendedVersion || '?'}`)),
        installProgress,
        engine.state?.error ? h('div', { style: { color: V.danger, fontSize: 12 } }, engine.state.error) : null,
        h('div', { style: { ...S.muted, marginTop: 8, lineHeight: 1.5 } }, engine.updateWarning || t('warning')),
        legacyRuntimeBlock),

        settingsGroup(t('settingsGroupEngine'), t('settingsGroupEngineDesc'),
          h('p', { className: 'dshm-settings-note' }, t('builtinEngineHint'))),

        h(Section, { title: t('engineVersionHistory'), desc: t('engineVersionHint') },
          engineVersions.length === 0
            ? h(Empty, null, t('engineNoVersions'))
            : h('div', { style: S.list }, engineVersions.map(renderEngineVersion))),

        h(Section, {
          title: t('engineLatestVersions'),
          desc: t('engineLatestHint'),
          right: h(Button, {
            onClick: () => loadVersions(true), disabled: versionBusy, style: S.ghost,
          }, versionBusy ? t('engineQuerying') : t('engineQueryVersions')),
        },
        !versionInfo
          ? h('div', { style: S.muted }, t('engineQuerying'))
          : versionInfo.ok === false
            ? h('div', { style: { ...S.muted, color: V.danger } },
              `${t('engineQueryFailed')}${versionInfo.errors?.length ? ` · ${versionInfo.errors[0]}` : ''}`)
            : latestVersions.length === 0
              ? h('div', { style: S.muted }, t('engineQueryFailed'))
              : h('div', { style: S.list }, latestVersions.map((version) => h('div', {
                key: version, style: S.item,
              },
              h('div', { style: S.row },
                h('strong', null, version),
                version === versionInfo.latest ? h(Tag, null, t('engineLatestTag')) : null,
                version === engine.currentVersion ? h(Tag, null, t('engineCurrentTag')) : null),
              h('div', { style: S.muted }, `${versionInfo.source || 'PyPI'} · ${String(versionInfo.fetchedAt || '').slice(0, 19).replace('T', ' ')}`))))),

        h(Section, {
          title: t('backups'),
          desc: t('descBackups'),
          right: h('div', { style: { display: 'flex', gap: 8 } },
            h(Button, { onClick: () => { void loadBackups() }, disabled: busy, style: S.ghost }, t('refresh')),
            h(Button, { onClick: pruneVersions, disabled: busy, style: S.ghost }, t('enginePrune'))),
        },
        !backupsLoaded
          ? h('div', { style: S.muted }, t('loading'))
          : backups.length === 0
            ? h(Empty, null, t('noBackups'))
            : h('div', { style: S.list }, backups.slice(0, 20).map((b) => h('div', { key: b.name, style: S.item },
              h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center' } },
                h('div', null,
                  h('strong', null, String(b.createdAt).slice(0, 19).replace('T', ' ')),
                  h('div', { style: S.muted },
                    [b.engine?.version ? `engine ${b.engine.version}` : null,
                      typeof b.files === 'number' ? `${b.files} files` : null,
                      typeof b.bytes === 'number' ? `${Math.round(b.bytes / 1024)} KB` : null,
                      b.hasManifest ? null : t('backupNoManifest')].filter(Boolean).join(' · '))),
                h('div', { style: { display: 'flex', gap: 6, flexShrink: 0 } },
                  h(Button, { onClick: () => restoreBackup(b.name), disabled: busy, style: S.ghost }, actionLabel('restore:' + b.name, t('backupRestore'))),
                  h(Button, {
                    onClick: () => deleteBackupNow(b.name),
                    disabled: busy,
                    style: { ...S.ghost, color: V.danger },
                  }, actionLabel('backup:' + b.name, t('backupDelete'))))))))),

      )
    }

    function settingsFolderSessionRow(session, { t, folders, busy, setSessionSwitch }) {
      const folder = folders.find((item) => item.scopeKey === session.effective?.folder?.scopeKey) || null
      const blockedPrivate = folder && folder.useLibrary === false
      const blockedGlobal = folder && folder.useGlobal === false
      return h('div', { key: session.sessionId, className: 'dshm-folder-session', style: { ...S.item, display: 'flex', justifyContent: 'space-between', gap: 10, alignItems: 'center' } },
        h('div', { className: 'dshm-folder-main', style: { minWidth: 0 } },
          h('div', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, session.title || t('untitledSession')),
          h('div', { style: S.row },
            h(Tag, null, domainText(t, session.domain)),
            session.lastTurnAt ? h('span', { style: S.muted }, new Date(session.lastTurnAt).toLocaleDateString()) : null)),
        h('div', { className: 'dshm-folder-switches', style: { display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 } },
          h(CheckRow, {
            label: t('folderPrivate'),
            checked: session.effective?.useLibrary ?? session.useLibrary,
            disabled: busy || blockedPrivate,
            title: blockedPrivate ? t('folderSwitchOff') : t('folderPrivateHint'),
            onChange: (value) => setSessionSwitch(session, 'useLibrary', value),
          }),
          h(CheckRow, {
            label: t('folderGlobal'),
            checked: session.effective?.useGlobal ?? session.useGlobal,
            disabled: busy || blockedGlobal,
            title: blockedGlobal ? t('folderSwitchOff') : t('folderGlobalHint'),
            onChange: (value) => setSessionSwitch(session, 'useGlobal', value),
          })))
    }

    function settingsFolderRow(folder, {
      t, folderBusy, expandedFolders, folderSessions, folders,
      setFolderPolicy, toggleFolder, busy, setSessionSwitch,
    }) {
      const disabled = folderBusy === folder.scopeKey
      const switchRow = (key, labelKey, hintKey) => h('div', {
        className: 'dshm-folder-switch',
        style: { display: 'flex', alignItems: 'center', gap: 7 },
        title: t(hintKey),
      },
        h(Toggle, {
          checked: folder[key] !== false,
          disabled,
          label: `${folder.title} · ${t(labelKey)}`,
          onChange: (value) => setFolderPolicy(folder, key, value),
        }),
        h('span', { style: { ...S.muted, whiteSpace: 'nowrap' } }, t(labelKey)))
      const expanded = expandedFolders.has(folder.scopeKey)
      const rows = folderSessions[folder.scopeKey]
      return h('div', { key: folder.scopeKey },
        h('div', {
          title: folder.path || folder.title,
          className: 'dshm-folder-row',
          style: { ...S.item, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 },
        },
        h('div', { className: 'dshm-folder-main', style: { display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 } },
          h('button', {
            type: 'button',
            'aria-expanded': expanded,
            title: t('folderExpand'),
            style: { ...S.ghost, border: 0, background: 'transparent', cursor: 'pointer', padding: '0 2px', color: 'inherit', fontSize: 12 },
            onClick: () => toggleFolder(folder),
          }, expanded ? '▾' : '▸'),
          h('strong', {
            style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
          }, folder.title),
          folder.registered ? null : h(Tag, null, t('folderMissing'))),
        h('div', { className: 'dshm-folder-switches', style: { display: 'flex', alignItems: 'center', gap: 16, flexShrink: 0 } },
          switchRow('useLibrary', 'folderPrivate', 'folderPrivateHint'),
          switchRow('useGlobal', 'folderGlobal', 'folderGlobalHint'))),
        expanded
          ? h('div', { style: { ...S.list, margin: '6px 0 10px 12px', paddingLeft: 10, borderLeft: `2px solid ${V.border}` } },
            !rows ? h('div', { style: S.muted }, t('loading'))
              : rows.length === 0
                ? h('div', { style: S.muted }, t('folderNoSessions'))
                : rows.map((session) => settingsFolderSessionRow(session, { t, folders, busy, setSessionSwitch })))
          : null)
    }

    function SettingsFoldersSection({
      t, folders, foldersLoaded, folderBusy, expandedFolders, folderSessions,
      loadFolders, setFolderPolicy, toggleFolder, setSessionSwitch, busy,
    }) {
      const folderContext = { t, folderBusy, expandedFolders, folderSessions, folders, setFolderPolicy, toggleFolder, busy, setSessionSwitch }
      return h(Section, {
        title: t('pageFolders'),
        desc: t('descFolders'),
        right: h(Button, {
          onClick: () => { void loadFolders() },
          disabled: busy,
          style: S.ghost,
        }, t('refresh')),
      },
        !foldersLoaded
          ? h(Empty, null, t('loading'))
          : folders.length === 0
            ? h(Empty, null, t('folderEmpty'))
            : h('div', { style: S.list }, folders.map((folder) => settingsFolderRow(folder, folderContext))))
    }

    function settingsGlobalPage({
      t, globalFiles, busy, undoAbsorb, setGlobalStatus, deleteGlobalEntry, removeGlobalLink,
      setWallFocus, setPage, memoriesPage, actionLabel, reviews, loadReviews, resolveReview,
      reviewDrafts, setReviewDrafts, startSelectedCuration, selected, sessions, curationParent,
      curationSelection, setCurationParent, setSelected, job, settings, setSetting,
    }) {
      const renderGlobalItem = (f) => {
        // 集合记忆（spec §6.7 UI）：absorbedFrom → 「集合记忆 · N 条来源」Tag +
        // 「撤销合并」两段确认按钮（resolveReview action:'undo-absorb'）。links
        // 只读展示 + 「移除」（resolveReview action:'unlink'），不提供手动全局关联。
        // 生命周期与私有同权：归档/恢复单击，永久删除两段确认（仅已归档条目）。
        const absorbed = Array.isArray(f.absorbedFrom) ? f.absorbedFrom : []
        const links = Array.isArray(f.links) ? f.links : []
        const titleOf = (id) => (globalFiles.find((item) => item.id === id)?.title) || id
        return h('div', { key: f.id, style: S.item },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 8 } },
          h('strong', null, f.title || f.id),
          h('div', { style: { display: 'flex', gap: 6, flexShrink: 0, flexWrap: 'wrap', justifyContent: 'flex-end' } },
            h(Tag, null, domainText(t, f.domain)),
            h(Tag, null, `conf ${f.confidence ?? '?'}`),
            f.status && f.status !== 'active' ? h(Tag, { tone: 'warn' }, enumText(t, STATUS_LABELS, f.status)) : null,
            links.length ? h(Tag, { tone: 'info' }, t('linkCountTag').replace('{n}', String(links.length))) : null,
            absorbed.length ? h(Tag, { tone: 'info' }, t('absorbSourcesTag').replace('{n}', String(absorbed.length))) : null,
            // 撤销合并：两段确认（点一次变为「确认此操作？」，再点才发请求）。
            absorbed.length
              ? h(Button, {
                style: S.ghost,
                title: t('absorbUndo'),
                disabled: busy,
                onClick: () => { void undoAbsorb(f.id) },
              }, actionLabel('undo-absorb:' + f.id, t('absorbUndo')))
              : null,
            f.status === 'archived'
              ? h(Button, { style: S.ghost, disabled: busy, onClick: () => { void setGlobalStatus(f.id, 'active') } }, t('restore'))
              : f.status !== 'pending_review'
                ? h(Button, { style: S.ghost, disabled: busy, onClick: () => { void setGlobalStatus(f.id, 'archived') } }, t('archive'))
                : null,
            f.status === 'archived'
              ? h(Button, {
                style: { ...S.ghost, color: V.danger },
                disabled: busy,
                title: t('browseArchivedHint'),
                onClick: () => { void deleteGlobalEntry(f.id) },
              }, actionLabel('global-delete:' + f.id, t('deleteForever')))
              : null,
            // 查看此记忆：切到 MemU 记忆页的全局块并直接打开对应条目的抽屉。
            h(Button, {
              style: S.ghost,
              title: t('viewMemory'),
              onClick: () => { setWallFocus({ id: f.id, libraryId: null, title: f.title || f.id, at: Date.now() }); setPage(memoriesPage) },
            }, t('viewMemory')))),
        h('div', { style: { ...S.muted, marginTop: 4, whiteSpace: 'pre-wrap' } },
          String(f.content || '').slice(0, 400)),
        links.length
          ? h('div', { style: { ...S.muted, marginTop: 4 } },
            links.slice(0, 8).map((link) => h('div', { key: link.id || (link.to + ':' + link.kind), style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
              h('span', null, `${link.kind || 'related'} · ${titleOf(link.to)}`),
              h(Button, {
                style: { ...S.ghost, padding: '1px 6px' },
                disabled: busy,
                onClick: () => { void removeGlobalLink(link) },
              }, actionLabel('unlink:' + (link.id || ''), t('relationRemove'))))),
            links.length > 8 ? h('div', null, `… +${links.length - 8}`) : null)
          : null
      )
      }

      const renderSessionChoice = (s) => h('label', {
        key: s.id,
        style: { ...S.item, display: 'flex', gap: 8, alignItems: 'flex-start' },
      },
        h('input', {
          type: 'checkbox',
          checked: selected.includes(s.id),
          onChange: (e) => { curationSelection.current = null; setSelected((prev) => e.target.checked ? [...prev, s.id] : prev.filter((id) => id !== s.id)) },
        }),
        h('div', { style: { minWidth: 0 } },
          h('div', null, sessionLabel(s), s.live ? h('span', { style: S.muted }, ' · live') : null),
          h('div', { style: S.muted }, `${s.cwd || '—'} · ${s.agentPreset || 'general'}`))
      )

      const renderReviewItem = (r) => {
        // 集合吸收提案（spec §6.7 UI）：pendingAbsorb → 「集合吸收 · N 条」Tag +
        // 来源标题列表（≤6，从 globalFiles 的 id→标题映射）；accept 恒为 replace
        // （合并稿不能与自己的来源并存，服务端对 coexist 直接抛错），所以隐藏
        // 复核方式选择器；保留 accept/reject，不做批量接受。
        const absorbSources = r.pendingAbsorb && Array.isArray(r.pendingAbsorb.sourceIds) ? r.pendingAbsorb.sourceIds : []
        const titleOf = (id) => {
          const file = (globalFiles || []).find((item) => item.id === id)
          return (file && (file.title || file.id)) || id
        }
        return h('div', { key: r.id, style: S.item },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center' } },
          h('div', { style: { minWidth: 0 } },
            h('strong', null, r.title || r.id),
            h('div', { style: S.row },
              h(Tag, { tone: r.libraryId ? 'info' : undefined }, r.libraryId ? t('reviewScopePrivate') : (r.domain || 'unknown')),
              r.pendingAbsorb ? h(Tag, { tone: 'info' }, t('absorbTag').replace('{n}', String(absorbSources.length + 1))) : null,
              r.reviewReason ? h(Tag, null, `${t('reviewReason')}: ${r.reviewReason}`) : null,
              typeof r.confidence === 'number' ? h(Tag, null, `conf ${r.confidence}`) : null)),
          h('div', { style: { display: 'flex', gap: 6, flexShrink: 0 } },
            h(Button, { onClick: () => resolveReview(r, 'accept'), disabled: busy, primary: true }, t('accept')),
            h(Button, { onClick: () => resolveReview(r, 'reject'), disabled: busy, style: S.ghost }, t('reject')))),
        absorbSources.length
          ? h('div', { style: { ...S.muted, marginTop: 4, lineHeight: 1.6 } },
            absorbSources.slice(0, 6).map((id) => h('div', { key: id }, `· ${titleOf(id)}`)),
            absorbSources.length > 6 ? h('div', null, `… +${absorbSources.length - 6}`) : null)
          : null,
        h('div', { style: { ...S.muted, marginTop: 6, whiteSpace: 'pre-wrap' } }, String(r.content || '').slice(0, 800)),
        // 集合吸收的 accept 固定 replace：不渲染 coexist 选择器。
        !r.pendingAbsorb
          ? h('div', { className: 'dshm-graph-tools' },
            h('select', { title: t('reviewResolution'), value: reviewDrafts[r.id]?.resolution || 'replace',
              onChange: event => setReviewDrafts(previous => ({ ...previous, [r.id]: { ...previous[r.id], resolution: event.target.value } })) },
              h('option', { value: 'replace' }, t('reviewReplace')), h('option', { value: 'coexist' }, t('reviewCoexist'))),
            reviewDrafts[r.id]?.resolution === 'coexist' ? h('input', { placeholder: t('reviewConditions'), value: reviewDrafts[r.id]?.reason || '',
              onChange: event => setReviewDrafts(previous => ({ ...previous, [r.id]: { ...previous[r.id], reason: event.target.value } })) }) : null)
          : null,
        (r.evidence || []).length > 0
          ? h('div', { style: { ...S.muted, marginTop: 6, lineHeight: 1.6 } },
            r.evidence.map((e, i) => h('div', { key: `${r.id}-ev-${i}` }, `· ${e.sessionId}：${String(e.quote || '').slice(0, 160)}`)))
          : null)
      }

      return h(React.Fragment, null,
        h(Section, {
          title: `${t('reviews')} (${reviews.length})`,
          right: h(Button, { onClick: loadReviews, disabled: busy, style: S.ghost }, t('refresh')),
        },
          reviews.length === 0
            ? h(Empty, null, t('reviewsEmpty'))
            : h('div', { style: S.list }, reviews.map(renderReviewItem))),
        h(Section, { title: t('globalMemory'), desc: t('descGlobal') },
          globalFiles.length === 0
            ? h(Empty, null, t('noGlobal'))
            : h('div', { style: S.list }, globalFiles.map(renderGlobalItem))
        ),
        h(Section, {
          title: t('curation'),
          right: h(Button, {
            onClick: startSelectedCuration,
            disabled: busy || selected.length === 0 || !sessions.some((x) => x.id === curationParent && x.live),
            primary: true,
          }, `${t('startCuration')} (${selected.length})`),
        },
          !sessions.some((x) => x.live) ? h('div', { style: S.muted }, t('noLiveSession')) : null,
          h(Field, { label: t('curationExecutor') },
            h('select', { className: 'dshm-setting-input', value: sessions.some((x) => x.id === curationParent && x.live) ? curationParent : '',
              'aria-label': t('curationExecutor'), disabled: !sessions.some((x) => x.live),
              onChange: (e) => { curationSelection.current = null; setCurationParent(e.target.value) } },
              h('option', { value: '' }, t('curationExecutorPick')),
              sessions.filter((x) => x.live).map((s) => h('option', { key: s.id, value: s.id }, sessionLabel(s))))),
          h('p', { className: 'dshm-settings-note' }, t('curationExecutorHint')),
          h('div', { className: 'dshm-settings-note' }, t('curationSources')),
          h('div', { style: { ...S.list, maxHeight: 320, overflow: 'auto', marginTop: 8 } },
            sessions.filter((x) => x.origin !== 'subagent').map(renderSessionChoice)
          ),
          job ? h('div', { style: { ...S.muted, marginTop: 8 } },
            `${job.status}${job.step ? ` · ${job.step}` : ''}`,
            job.error ? h('div', { style: { color: V.danger } }, job.error) : null) : null
        ),
        // 审核模式使用设置页 globalBlock；侧栏对应块只读。
        h(Section, { title: t('curatorReview'), desc: t('descCuratorReview') },
          h(Field, { label: t('curatorReview') },
            h('select', {
              style: S.input,
              value: settings.curatorReviewMode || 'auto',
              onChange: (e) => setSetting('curatorReviewMode', e.target.value),
            },
            h('option', { value: 'auto' }, t('curatorReviewAuto')),
            h('option', { value: 'review-all' }, t('curatorReviewAll')))))
      )
    }

    function settingsPromptsPage({
      t, prompts, promptScope, setPromptScope, promptPage, setPromptPage, promptDomains, newDomainId,
      setNewDomainId, addDomainPage, removeDomainPage, busy, actionLabel, actionArmed, drafts, setDrafts,
      savePrompt, resetPrompt, resetAllPrompts,
    }) {
      const renderPromptItem = (p) => h('div', { key: p.key, style: S.item },
        h('div', { className: 'dshm-prompt-head' },
          h('div', { className: 'dshm-prompt-meta' },
            h('strong', null, p.title || p.key),
            h('div', { style: S.muted }, p.description || ''),
            h('div', { style: S.row },
              h(Tag, null, p.domain ? domainText(t, p.domain) : t('promptGroupGeneral')),
              h(Tag, null, p.source === 'user' ? t('promptCustom') : t('promptDefault')),
              p.inheritedFrom ? h(Tag, null, t('promptInherited')) : null,
              p.defaultUpdated ? h(Tag, null, t('promptUpdated')) : null,
              h('span', { style: S.muted }, `${t('variables')}: ${(p.variables || []).join(', ') || '—'}`))),
          h('div', { className: 'dshm-prompt-actions' },
            h(Button, { onClick: () => savePrompt(p.key), disabled: busy }, t('promptSave')),
            h(Button, { onClick: () => resetPrompt(p.key), disabled: busy }, t('promptReset')))),
        h('textarea', {
          style: { ...S.textarea, marginTop: 8 },
          value: drafts[p.key] ?? p.text ?? '',
          onChange: (e) => setDrafts((prev) => ({ ...prev, [p.key]: e.target.value })),
        }))

      const promptScopeTabs = h('div', { className: 'dshm-nav-list is-row', role: 'tablist', style: { marginBottom: 10 } },
        [['private', t('promptScopePrivate')], ['global', t('promptScopeGlobal')]].map(([value, label]) => h('button', {
          key: value,
          type: 'button',
          role: 'tab',
          'aria-selected': promptScope === value,
          className: `dshm-nav-item${promptScope === value ? ' on' : ''}`,
          onClick: () => setPromptScope(value),
        }, label)))

      const scopedPrompts = prompts.filter((p) => (p.scope || 'private') === promptScope)
      // Pages are a list you pick from, not three hardcoded segments. A page only
      // appears when the current scope actually has prompts for it, so 全局 shows
      // just 通用 (the curator is not domain-layered).
      const pageIds = ['general', ...promptDomains.filter((d) => scopedPrompts.some((p) => p.domain === d))]
      const activePage = pageIds.includes(promptPage) ? promptPage : 'general'
      const pagePrompts = scopedPrompts.filter((p) => (activePage === 'general' ? !p.domain : p.domain === activePage))
      const pageLabel = (id) => (id === 'general' ? t('promptGroupGeneral') : domainText(t, id))

      // One row per type page: the page itself is a tab, the remove control sits
      // outside it. A nested role="button" inside a <button> is not reachable by
      // keyboard and is invalid markup, so the two are siblings.
      const promptPageList = h('div', { className: 'dshm-nav-list dshm-prompt-pages', role: 'tablist' },
        pageIds.map((id) => {
          const removable = id !== 'general' && promptScope === 'private'
          return h('div', {
            key: id,
            style: { display: 'flex', alignItems: 'center', gap: 2 },
          },
          h('button', {
            type: 'button',
            role: 'tab',
            'aria-selected': activePage === id,
            className: `dshm-nav-item${activePage === id ? ' on' : ''}`,
            style: { flex: '1 1 auto', minWidth: 0 },
            onClick: () => setPromptPage(id),
          }, pageLabel(id)),
          removable
            ? h('button', {
              type: 'button',
              className: 'dshm-x',
              title: actionLabel('domain:' + id, t('promptDomainRemove')),
              'aria-label': `${t('promptDomainRemove')} ${pageLabel(id)}`,
              onClick: () => void removeDomainPage(id),
            }, actionArmed === 'domain:' + id ? '?' : '×')
            : null)
        }))

      const promptPageBody = h('div', { className: 'dshm-prompt-body' },
        pagePrompts.length === 0
          ? h(Empty, null, t('promptPageEmpty'))
          : h('div', { style: { ...S.list, gap: 14 } }, pagePrompts.map(renderPromptItem)))

      return h(Section, { title: t('prompts'), desc: t('descPrompts'), right: h(Button, { onClick: resetAllPrompts, disabled: busy, style: S.ghost }, t('promptResetAll')) },
        promptScopeTabs,
        h('div', { className: 'dshm-prompt-layout' },
          h('div', { className: 'dshm-prompt-pages-wrap' },
            promptPageList,
            promptScope === 'private'
              ? h('div', { className: 'dshm-prompt-new' },
                h('input', {
                  style: { ...S.input, minWidth: 0, width: 88, padding: '4px 7px', fontSize: 12 },
                  placeholder: t('promptDomainNew'),
                  value: newDomainId,
                  onChange: (e) => setNewDomainId(e.target.value),
                  onKeyDown: (e) => { if (e.key === 'Enter') void addDomainPage() },
                }),
                h(Button, { onClick: addDomainPage, disabled: busy || !newDomainId.trim(), style: S.ghost }, '+'))
              : null),
          promptPageBody))
    }

    function SettingsGlobalPromptsSection(props) {
      return props.mode === 'prompts' ? settingsPromptsPage(props) : settingsGlobalPage(props)
    }

    function settingsHelpPage({
      t, helpStep, setHelpStep, setPage, PAGE, helpReportText, setHelpReportText,
      copyText, call, setNotice, setError,
    }) {
      const helpStepTargets = [
        { key: 'helpStep1', to: PAGE.libraries },
        { key: 'helpStep2', to: null }, // 绑定发生在会话侧，页面里只能给文案指引
        { key: 'helpStep3', to: PAGE.settings },
        { key: 'helpStep4', to: PAGE.memories },
        { key: 'helpStep5', to: PAGE.lexicon },
        { key: 'helpStep6', to: PAGE.connection },
        { key: 'helpStep7', to: PAGE.graph },
      ]
      const helpStepIndex = Math.max(0, helpStepTargets.findIndex(step => step.key === helpStep))
      const helpLesson = helpStepTargets[helpStepIndex]
      const helpTopics = ['helpScopes', 'helpTitleCards', 'helpArchiveDelete', 'helpVector', 'helpAutoLink', 'helpLabels', 'helpSidebar', 'helpFaq']
      const helpTopic = (key, content) => h('div', { key, 'data-help-topic': key }, content)
      const copyDiagnostics = async () => {
        setHelpReportText('')
        try {
          const report = await call('getDiagnosticReport', { limit: 100 })
          if (report?.redacted !== true || typeof report.text !== 'string' || !report.text) throw new Error(t('diagReportUnavailable'))
          const ok = await copyText(report.text)
          if (!ok) setHelpReportText(report.text)
          setNotice(ok ? t('copied') : t('copyFailed'))
        } catch (failure) { setError(String(failure?.message || failure)) }
      }
      // 教程状态与记忆设置分开；主题索引在页内滚动，不改独立页的 hash 路由。
      const helpPara = key => h('p', { style: { ...S.muted, margin: '0 0 6px', fontSize: 12.5, lineHeight: 1.7 } }, t(key))
      const helpBullets = keys => h('ul', {
        style: { margin: '0 0 6px', padding: '0 0 0 18px', fontSize: 12.5, lineHeight: 1.7 },
      }, keys.map(key => h('li', { key, style: { marginBottom: 3 } }, t(key))))
      const helpCell = { borderBottom: `1px solid ${V.borderSoft}`, padding: '6px 8px', textAlign: 'left', verticalAlign: 'top' }
      const helpTable = rows => h('table', {
        'data-help-table': 'labels',
        style: { width: '100%', borderCollapse: 'collapse', fontSize: 12, lineHeight: 1.6 },
      },
      h('thead', null, h('tr', null,
        h('th', { style: { ...helpCell, fontWeight: 600, whiteSpace: 'nowrap' } }, t('helpLabelColLabel')),
        h('th', { style: { ...helpCell, fontWeight: 600 } }, t('helpLabelColMeaning')))),
      h('tbody', null, rows.map(([label, meaning, rowKey]) => h('tr', { key: rowKey, 'data-help-row': rowKey },
        h('td', { style: { ...helpCell, overflowWrap: 'anywhere', fontFamily: 'var(--dshm-mono)' } }, label),
        h('td', { style: { ...helpCell, overflowWrap: 'anywhere' } }, meaning)))))
      const helpLabelRows = [
        [t('helpLabelSource'), t('helpLabelSourceMeaning'), 'helpLabelSource'],
        [t('helpLabelLayer'), t('helpLabelLayerMeaning'), 'helpLabelLayer'],
        [t('helpLabelOpenLoop'), t('helpLabelOpenLoopMeaning'), 'helpLabelOpenLoop'],
        [t('helpLabelMarginalized'), t('helpLabelMarginalizedMeaning'), 'helpLabelMarginalized'],
        [t('helpLabelDate'), t('helpLabelDateMeaning'), 'helpLabelDate'],
        [t('helpLabelAttachment'), t('helpLabelAttachmentMeaning'), 'helpLabelAttachment'],
        [t('helpLabelVector'), t('helpLabelVectorMeaning'), 'helpLabelVector'],
        [t('helpLabelReviewRisk'), t('helpLabelReviewRiskMeaning'), 'helpLabelReviewRisk'],
        [t('helpLabelLexicon'), t('helpLabelLexiconMeaning'), 'helpLabelLexicon'],
      ]
      return h(React.Fragment, null,
        h(Section, { title: t('helpQuickStart'), desc: t('helpTutorialDesc'), icon: GlyphLayers },
          h('div', { className: 'dshm-help-guide' },
            h('ol', { className: 'dshm-help-steps', 'aria-label': t('helpTutorialSteps') },
              helpStepTargets.map((step, index) => h('li', { key: step.key },
                h('button', { type: 'button', 'aria-current': step.key === helpLesson.key ? 'step' : undefined,
                  'aria-controls': 'dshm-help-lesson', title: t(step.key + 'Title'), onClick: () => setHelpStep(step.key) },
                h('span', { className: 'dshm-help-number', 'aria-hidden': true }, String(index + 1)), t(step.key + 'Title'))))),
            h('article', { className: 'dshm-help-lesson', id: 'dshm-help-lesson', 'aria-live': 'polite', 'aria-atomic': true },
              h('div', { className: 'dshm-help-progress' }, `${t('helpTutorialProgress')} ${helpStepIndex + 1} / ${helpStepTargets.length}`),
              h('h3', null, t(helpLesson.key + 'Title')),
              h('p', { 'data-help-action': helpLesson.key }, t(helpLesson.key)),
              h('dl', null,
                h('dt', null, t('helpTutorialExpected')), h('dd', null, t(helpLesson.key + 'Expected')),
                h('dt', null, t('helpTutorialTrouble')), h('dd', null, t(helpLesson.key + 'Trouble'))),
              h('div', { className: 'dshm-help-actions' },
                helpLesson.to !== null ? h(Button, { primary: true, onClick: () => setPage(helpLesson.to) }, t('helpGoTo')) : null,
                h(Button, { onClick: () => setPage(PAGE.diagnostics) }, t('helpTutorialDiagnose'))),
              h('div', { className: 'dshm-help-actions' },
                h(Button, { disabled: helpStepIndex === 0, onClick: () => setHelpStep(helpStepTargets[Math.max(0, helpStepIndex - 1)].key) }, t('helpTutorialPrevious')),
                h(Button, { disabled: helpStepIndex === helpStepTargets.length - 1, onClick: () => setHelpStep(helpStepTargets[Math.min(helpStepTargets.length - 1, helpStepIndex + 1)].key) }, t('helpTutorialNext')))))),
        h(Section, { title: t('helpTutorialReference'), desc: t('helpTutorialReferenceHint'), icon: GlyphQuestion },
          h('nav', { className: 'dshm-help-topics', 'aria-label': t('helpTutorialReference') }, helpTopics.map(key =>
            h('button', { key, type: 'button', onClick: () => document.querySelector(`[data-help-topic="${key}"]`)?.scrollIntoView?.({ block: 'start', behavior: 'auto' }) }, t(key))))),
        helpTopic('helpScopes', h(Section, { title: t('helpScopes'), desc: t('helpScopesDesc'), icon: GlyphFolder },
          helpPara('helpScopesChain'),
          h('div', { style: S.row }, ['useLibrary', 'useGlobal', 'effectiveScope'].map(key => h(Tag, { key, tone: 'info' }, key))),
          helpPara('helpScopesPrivate'),
          helpPara('helpScopesGlobal'),
          helpPara('helpScopesWhere'),
          h('div', { style: { ...S.muted, margin: '8px 0 4px', fontWeight: 600 } }, t('helpScopesPitfallsTitle')),
          helpBullets(['helpScopesPitfall1', 'helpScopesPitfall2', 'helpScopesPitfall3']))),
        helpTopic('helpTitleCards', h(Section, { title: t('helpTitleCards'), icon: GlyphLayers },
          helpPara('helpTitleCardsBody'),
          helpPara('helpTitleCardsRecall'),
          helpPara('helpTitleCardsRule'))),
        helpTopic('helpArchiveDelete', h(Section, { title: t('helpArchiveDelete'), icon: GlyphStack },
          helpBullets(['helpArchiveDeleteArchive', 'helpArchiveDeleteDelete', 'helpArchiveDeleteLexicon',
            'helpArchiveDeleteAbsorb', 'helpArchiveDeleteSessionGone']))),
        helpTopic('helpVector', h(Section, { title: t('helpVector'), icon: GlyphGauge },
          helpPara('helpVectorSetup'),
          helpPara('helpVectorCount'),
          helpPara('helpVectorFallback'),
          helpPara('helpVectorRebuild'))),
        helpTopic('helpAutoLink', h(Section, { title: t('helpAutoLink'), icon: GlyphGlobe },
          helpPara('helpAutoLinkRule'),
          h('div', { style: S.row }, h(Tag, { tone: 'info' }, 'source=auto'), h(Tag, null, 'memu_private_link_suggest')),
          helpPara('helpAutoLinkHub'),
          helpPara('helpAutoLinkWorker'),
          helpPara('helpAutoLinkSafety'))),
        helpTopic('helpLabels', h(Section, { title: t('helpLabels'), desc: t('helpLabelsDesc'), icon: GlyphText },
          helpTable(helpLabelRows))),
        helpTopic('helpSidebar', h(Section, { title: t('helpSidebar'), desc: t('helpSidebarDesc'), icon: GlyphSliders },
          helpBullets(['helpSidebarAlerts', 'helpSidebarReview', 'helpSidebarRunLog',
            'helpSidebarReviewMode', 'helpSidebarFirstRun', 'helpSidebarFallback', 'helpSidebarScope']))),
        helpTopic('helpFaq', h(Section, { title: t('helpFaq'), icon: GlyphQuestion },
          [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map(n => h('details', { key: 'helpFaq' + n, style: { margin: '0 0 8px' } },
            h('summary', { style: { cursor: 'pointer', fontSize: 12.5, fontWeight: 600, lineHeight: 1.5 } }, t('helpFaq' + n)),
            h('div', { style: { ...S.muted, marginTop: 5, fontSize: 12, lineHeight: 1.7 } }, t('helpFaq' + n + 'A')))))),
        h(Section, { title: t('helpFeedback'), icon: GlyphGlobe },
          h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
            h(Button, {
              primary: true,
              title: t('helpOpenIssue'),
              onClick: () => { try { window.open('https://github.com/Tkingxiao/dsh-memu-memory/issues/new', '_blank') } catch {} },
            }, t('helpOpenIssue')),
            h(Button, { style: S.ghost, onClick: () => { void copyDiagnostics() } }, t('helpCopyDiagnostics')),
            h(Button, {
              style: S.ghost,
              title: t('helpDocs'),
              onClick: () => { try { window.open('https://github.com/Tkingxiao/dsh-memu-memory#readme', '_blank') } catch {} },
            }, t('helpDocs'))),
          helpReportText ? renderReportTextArea(t, helpReportText) : null))
    }

    function settingsLogsPage({
      t, logRows, logKind, setLogKind, logQueryInput, setLogQueryInput, logQuery, setLogQuery,
      logBusy, logStats, logNotice, setLogNotice, copyText, broadcastMemoryWrite, call, loadLogs,
      setBrowseLibId, setPage, browserPage, openBrowser,
    }) {
      const downloadLogs = () => {
        try {
          const blob = new Blob([logRows.map(row => JSON.stringify(row)).join('\n')], { type: 'application/x-ndjson' })
          const url = URL.createObjectURL(blob)
          const link = document.createElement('a')
          link.href = url
          link.download = `dsh-memu-activity-${new Date().toISOString().slice(0, 10)}.jsonl`
          link.click()
          setTimeout(() => URL.revokeObjectURL(url), 1000)
        } catch (error) { setLogNotice(String(error?.message || error)) }
      }
      const LOG_KIND_LABELS = {
        recall: t('logKindRecall'), write: t('logKindWrite'), consolidate: t('logKindConsolidate'),
        curate: t('logKindCurate'), vector: t('logKindVector'), error: t('logKindError'), system: t('logKindSystem'), check: t('logKindCheck'),
        wake: t('logKindWake'),
      }
      return h(React.Fragment, null,
        h(Section, {
          title: t('pageLogs'),
          desc: t('descLogs'),
          right: h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
            h(Button, {
              style: S.ghost,
              onClick: async () => {
                const ok = await copyText(logRows.map(row => JSON.stringify(row)).join('\n'))
                setLogNotice(ok ? t('copied') : t('copyFailed'))
              },
            }, t('logCopyAll')),
            h(Button, { style: S.ghost, onClick: downloadLogs }, t('logDownload')),
            h(Button, {
              style: S.ghost,
              onClick: async () => {
                try {
                  await call('clearActivityLog', { confirmed: true })
                  // 跨面板即时生效：侧边栏的整理提醒不用等下一个 20s 轮询。
                  broadcastMemoryWrite('logs-cleared')
                  await loadLogs()
                } catch (error) { setLogNotice(String(error?.message || error)) }
              },
            }, t('logClear'))),
        },
        h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 10 } },
          h('select', {
            style: S.input,
            'aria-label': t('pageLogs'),
            value: logKind,
            onChange: (event) => setLogKind(event.target.value),
          },
          h('option', { value: '' }, t('logAllKinds')),
          ['recall', 'write', 'consolidate', 'curate', 'vector', 'error', 'check', 'wake'].map(kind => h('option', { key: kind, value: kind }, LOG_KIND_LABELS[kind]))),
          h('input', {
            style: S.input,
            value: logQueryInput,
            placeholder: t('logSearch'),
            'aria-label': t('logSearch'),
            onChange: (event) => setLogQueryInput(event.target.value),
            onKeyDown: (event) => { if (event.key === 'Enter') setLogQuery(logQueryInput) },
          }),
          h(Button, { onClick: () => { if (logQueryInput === logQuery) void loadLogs(); else setLogQuery(logQueryInput) }, disabled: logBusy }, t('logRefresh'))),
        logStats
          ? h('div', { style: S.muted }, `${logStats.total} / ${logStats.capped} · ${Math.max(1, Math.round((logStats.bytes || 0) / 1024))} KB`)
          : null,
        logNotice ? h('div', { style: { ...S.muted, marginTop: 6, color: V.accent } }, logNotice) : null,
        logRows.length === 0
          ? h(Empty, null, t('logEmpty'))
          : h('div', { style: S.list }, logRows.map(row => h('div', { key: row.id, style: S.item, className: logRowClass(row) },
            h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center' } },
              h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', minWidth: 0, flexWrap: 'wrap' } },
                h(Tag, null, LOG_KIND_LABELS[row.kind] || row.kind),
                logRowState(row) === 'failed' ? h(Tag, { tone: 'danger', title: t('logStateFailedHint') }, t('logStateFailed')) : null,
                logRowState(row) === 'degraded' ? h(Tag, { tone: 'warn', title: t('logDegradedHint') }, t('logDegraded')) : null,
                h('span', { style: S.muted }, new Date(row.at).toLocaleString()),
                // 整理/提炼日志挂上会话标题与文件夹名，裸 id 只做回退：日志页要回答
                // "这是哪个对话、哪个库"，光靠 sessionId 后 10 位查不动。
                row.sessionTitle
                  ? h('span', { style: { fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 260 }, title: row.sessionId || '' }, row.sessionTitle)
                  : row.sessionId ? h('span', { style: S.muted }, row.sessionId.slice(-10)) : null,
                row.libraryName
                  ? h(Tag, null, row.libraryName)
                  : row.libraryId ? h('span', { style: S.muted }, row.libraryId) : null),
              h('div', { style: { display: 'flex', gap: 6, flexShrink: 0 } },
                row.libraryId ? h(Button, {
                  style: S.ghost,
                  // 纠错入口：从日志直接回到这条记忆所在的库，按 id 搜到它再改。
                  onClick: () => { setBrowseLibId(row.libraryId); setPage(browserPage); void openBrowser(row.libraryId) },
                }, t('logLocate')) : null,
                h(Button, {
                  style: S.ghost,
                  onClick: async () => {
                    const ok = await copyText(JSON.stringify(row, null, 2))
                    setLogNotice(ok ? t('copied') : t('copyFailed'))
                  },
                }, t('logCopyOne')))),
            h('div', { className: logMessageClass(row), style: { marginTop: 4, whiteSpace: 'pre-wrap' } }, row.message),
            Array.isArray(row.refs) && row.refs.length
              ? h('div', { style: { ...S.muted, marginTop: 4 } }, row.refs.join(' · '))
              : null,
            row.detail
              ? h('pre', { style: { ...S.muted, margin: '6px 0 0', fontSize: 11, whiteSpace: 'pre-wrap', wordBreak: 'break-all' } }, JSON.stringify(row.detail).slice(0, 600))
              : null)))))
    }

    function SettingsHelpLogsSection(props) {
      return props.mode === 'logs' ? settingsLogsPage(props) : settingsHelpPage(props)
    }

    const renderReportTextArea = (t, text) => h('div', { 'data-report-fallback': true },
      h('p', { className: 'dshm-diag-note' }, t('diagReportFallback')),
      h('textarea', { readOnly: true, rows: 5, 'aria-label': t('diagReportText'), value: text,
        onFocus: event => event.target.select(), style: { ...S.input, width: '100%', boxSizing: 'border-box', userSelect: 'text' } }))

    function settingsLibrariesPage({
      t, call, standalone, currentPage, librariesPage, state, busy, newLibName, setNewLibName,
      createLibrary, refresh, consolidateButton, openBrowserFromLibrary, archiveLibrary,
      restoreLibraryNow, deleteLibraryNow, actionLabel,
    }) {
      const renderLibraryItem = (lib) => h('div', { key: lib.id, style: S.item },
        h('div', { className: 'dshm-library-head' },
          h('div', { className: 'dshm-library-identity' },
            h('strong', null, lib.name || lib.id),
            h('div', { style: S.muted }, lib.id)),
          h('div', { className: 'dshm-library-actions' },
            consolidateButton(lib.id),
            h(Button, { onClick: () => openBrowserFromLibrary(lib.id) }, t('browse')),
            h(Button, { onClick: () => archiveLibrary(lib.id), disabled: busy }, t('archive')))),
        h('div', { className: 'dshm-library-scope', style: S.muted }, `${t('scope')}: ${lib.scopeKey || '—'}`),
        h('div', { style: S.row },
          h(Tag, null, `${t('privateCount')}: ${lib.privateCount ?? 0}`),
          h(Tag, null, `${t('pinned')}: ${lib.pinnedCount ?? 0}`),
          h(Tag, null, `${t('bound')}: ${lib.boundSessions ?? 0}`)))

      const renderArchivedItem = (lib) => h('div', { key: lib.id, style: S.item },
        h('div', { className: 'dshm-library-head' },
          h('div', { className: 'dshm-library-identity' },
            h('strong', null, lib.name || lib.id),
            h('div', { style: S.muted }, `${t('scope')}: ${lib.scopeKey || '—'}`)),
          h('div', { className: 'dshm-library-actions' },
            h(Button, { onClick: () => restoreLibraryNow(lib.id), disabled: busy, style: S.ghost }, t('restore')),
            h(Button, { onClick: () => deleteLibraryNow(lib), disabled: busy, style: S.ghost }, actionLabel('library:' + lib.id, t('deleteLibrary'))))),
        h('div', { style: S.row },
          lib.scopeMissing ? h(Tag, null, t('scopeMissing')) : null,
          h(Tag, null, `${t('privateCount')}: ${lib.privateCount ?? 0}`),
          lib.archivedAt ? h('span', { style: S.muted }, `${String(lib.archivedAt).slice(0, 10)}`) : null))

      return h(React.Fragment, null,
        standalone && currentPage === librariesPage ? h(SessionActionsPanel, { call, libraries: state.libraries || [], refreshKey: `${state.revision}:${state.stamp}`, t }) : null,
        h(Section, { title: t('newLibrary') },
          h('div', { style: S.row },
            h('input', {
              style: { ...S.input, flex: 1 }, value: newLibName, placeholder: t('name'),
              onChange: (e) => setNewLibName(e.target.value),
            }),
            h(Button, { onClick: createLibrary, disabled: busy || !newLibName.trim(), primary: true }, t('create')))),
        h(Section, { title: t('libraries'), desc: t('descLibraries'), right: h(Button, { onClick: refresh, style: S.ghost }, t('refresh')) },
          (state.libraries || []).length === 0
            ? h(Empty, null, t('noLibraries'))
            : h('div', { style: S.list }, (state.libraries || []).map(renderLibraryItem))),
        h(Section, { title: `${t('archivedLibraries')} (${(state.archivedLibraries || []).length})`, desc: t('archivedHint') },
          (state.archivedLibraries || []).length === 0
            ? h(Empty, null, t('noArchived'))
            : h('div', { style: S.list }, (state.archivedLibraries || []).map(renderArchivedItem))))
    }

    function SettingsLibrariesSection(props) {
      if (props.mode === 'browser') return SettingsBrowserSection(props)
      if (props.mode === 'folders') return SettingsFoldersSection(props)
      return settingsLibrariesPage(props)
    }

    function SettingsEntityMergeReviewPanelPage({
      t, state, call, entryLibraryId, browseLibId, localVector, wallFocus, setNotice,
      setBrowseLibId, setPage, browserPage, globalPage, openBrowser, librariesPage, helpPage,
    }) {
      const firstRunCard = (state.libraries || []).length === 0
        ? h(Section, { title: t('firstRunTitle'), desc: t('firstRunDesc'), icon: GlyphLayers },
          h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
            h(Button, { primary: true, onClick: () => setPage(librariesPage) }, t('firstRunGoLibraries')),
            h(Button, { style: S.ghost, onClick: () => setPage(helpPage) }, t('firstRunGuide'))))
        : null
      return h(React.Fragment, null, firstRunCard,
        h(EntityMergeReviewPanel, { call, libraries: state.libraries || [], initialLibraryId: entryLibraryId, t }),
        h(MemoryWallPanel, { call, libraries: state.libraries || [], revision: state.revision, stamp: state.stamp, t,
          indexed: localVector.vector?.indexed || null,
          focus: wallFocus,
          initialLibraryId: browseLibId,
          onNotice: setNotice,
          onOpen: item => {
            if (item.libraryId) { setBrowseLibId(item.libraryId); setPage(browserPage); void openBrowser(item.libraryId) }
            else setPage(globalPage)
          } }))
    }

    function SettingsGraphSection({
      t, standalone, call, state, browseLibId, graphNavHidden, setGraphNavHidden, openGraphStudioLabel,
    }) {
      return standalone
        ? h(GraphStudioPanel, {
          call, libraries: state.libraries || [], revision: state.revision, stamp: state.stamp, t,
          initialLibraryId: browseLibId,
          navHidden: graphNavHidden, onToggleNav: () => setGraphNavHidden(value => !value),
        })
        : h(Section, { title: t('pageGraph'), desc: t('descGraph'), icon: GlyphChart },
          h('div', { style: S.row },
            h(Button, { primary: true, title: t('openGraphStudioHint'),
              onClick: () => openWebUiPage('graph') }, openGraphStudioLabel)))
    }

    function createSettingsPageActions({
      call, t, setError, setNotice, setBusy, confirmAction, actionLabel, refresh, broadcastMemoryWrite,
      setPromptDomains, setNewDomainId, setPromptPage, promptPage, newDomainId, loadPrompts,
      setExpandedFolders, expandedFolders, loadFolderSessions,
      setResetArmed, resetArmed, flushSettings,
      refreshEngine, engine, setState,
      setLegacyRuntimeToken, setLegacyRuntime, setLegacyRuntimeModalOpen,
      legacyRuntime, legacyRuntimeToken,
      setBackups, drafts, setDrafts, loadBackups,
      state, forkKeyDraft, setForkDiscoverBusy, setForkDiscoverNote, setForkDiscoverModels,
      setSetting, setConfigNotice,
      newLibName, setNewLibName, setFolders, setFolderBusy,
      setBrowseLibId, browseLibId, browsePager, setPage, browserPage, setDeleteArmed,
      busy, setBrowseBusy, browseBusy, newMem, setNewMem, notifyMemoryWrite,
      sessionId, reviewDrafts, loadReviews,
      setGlobalFiles, setGlobalLoaded,
      setConfigDraft, draft, isLocalEmbed, memuConfig, vectorSource,
      setConfigBusy, setVectorOperation, setVectorError,
      vectorCanSwitch, vectorTarget, vectorForceRebuild, vectorNeedsRebuild, chosenRuntimeSource,
      setIntegrationBusy, setIntegrationConfirm, integrationBusy, adoptState,
      failedPatch, setFailedPatch, pendingSettings,
    }) {
      const addDomainPage = async () => {
        const value = String(newDomainId || '').trim().toLowerCase()
        if (!value) return
        setBusy(true)
        setError('')
        try {
          const res = await call('addPromptDomain', { domain: value })
          setPromptDomains(res?.domains || [])
          setNewDomainId('')
          setPromptPage(value)
          await loadPrompts()
        } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
      }
      const removeDomainPage = async (domain) => {
        if (!confirmAction('domain:' + domain)) return
        setBusy(true)
        try {
          const res = await call('removePromptDomain', { domain })
          setPromptDomains(res?.domains || [])
          if (promptPage === domain) setPromptPage('general')
          await loadPrompts()
        } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
      }

      const toggleFolder = (folder) => {
        const key = folder.scopeKey
        const willExpand = !expandedFolders.has(key)
        setExpandedFolders((prev) => {
          const next = new Set(prev)
          if (willExpand) next.add(key)
          else next.delete(key)
          return next
        })
        if (willExpand) void loadFolderSessions(key)
      }

      const setSessionSwitch = async (s, field, value) => {
        setBusy(true)
        try {
          await call('setSessionScope', { sessionId: s.sessionId, [field]: value })
          const scopeKey = s.effective?.folder?.scopeKey
          if (scopeKey) await loadFolderSessions(scopeKey)
        } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
      }

      const resetSettingsNow = async () => {
        if (!resetArmed) { setResetArmed(true); return }
        setResetArmed(false)
        await flushSettings()
        setBusy(true)
        setError('')
        try {
          await call('resetSettings', {})
          broadcastMemoryWrite('settings')
          await refresh()
        } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
      }
      const applyRpProfileNow = async () => {
        if (!confirmAction('rp-profile')) return
        await flushSettings()
        setBusy(true)
        setError('')
        try {
          await call('applyRpProfile', {})
          broadcastMemoryWrite('settings')
          await refresh()
          setNotice(t('rpProfileApplied'))
        } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
      }
      const setupEngine = async () => {
        setBusy(true)
        setError('')
        try {
          const res = await call('setup', { force: true })
          if (res?.engine) setState((prev) => (prev ? { ...prev, engine: res.engine } : prev))
          else await refreshEngine()
        } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
      }
      const switchEngine = async (version) => {
        const target = (engine.versions || []).find((v) => v.version === version)
        if (!target || !target.installed) {
          setError(t('engineSwitchBlocked').split('{action}').join(engine.installed ? t('engineRepair') : t('engineInstall')))
          return
        }
        if (target.current) return
        if (!confirmAction('switch:' + version)) return
        setBusy(true)
        setError('')
        try {
          await call('switchEngine', { version })
          await refresh()
        } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
      }
      const removeVersion = async (version) => {
        if (!confirmAction('version:' + version)) return
        setBusy(true)
        setError('')
        try {
          const res = await call('removeEngineVersion', { version })
          if (res?.ok === false) setError(res.error || 'remove failed')
          await refresh()
        } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
      }
      const pruneVersions = async () => {
        setBusy(true)
        setError('')
        try {
          const res = await call('pruneEngineVersions', { keep: 3 })
          setNotice(t('enginePruneDone')
            .split('{removed}').join(String((res?.removed || []).length))
            .split('{kept}').join(String((res?.kept || []).length)))
          await refresh()
        } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
      }
      const reviewLegacyRuntime = async () => {
        setBusy(true)
        setError('')
        try {
          const result = await call('removeLegacyRuntime', {})
          setLegacyRuntimeToken(result?.token || '')
          const candidates = Array.isArray(result?.candidates) ? result.candidates : legacyRuntime?.candidates || []
          setLegacyRuntime({
            ...(legacyRuntime || {}),
            ...(result || {}),
            candidates,
            available: result?.available === true || result?.confirmationRequired === true || candidates.length > 0,
          })
          setLegacyRuntimeModalOpen(true)
        } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
      }
      const deleteLegacyRuntime = async () => {
        if (!legacyRuntimeToken) return
        setBusy(true)
        setError('')
        try {
          const result = await call('removeLegacyRuntime', { confirmed: true, token: legacyRuntimeToken })
          if (result?.ok === false) {
            throw new Error((result.failed || []).map(item => item.error).filter(Boolean).join('; ') || t('legacyRuntimeDelete'))
          }
          const remaining = Array.isArray(result?.remaining) ? result.remaining : []
          setLegacyRuntime({
            available: remaining.length > 0,
            candidates: remaining,
            totalBytes: Number(result?.totalBytes) || 0,
          })
          setLegacyRuntimeToken('')
          setLegacyRuntimeModalOpen(false)
          await refresh()
          setNotice(t('legacyRuntimeDeleted'))
        } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
      }
      const keepLegacyRuntime = () => {
        rememberLegacyRuntimeKept(legacyRuntime)
        setLegacyRuntimeToken('')
        setLegacyRuntimeModalOpen(false)
        setNotice(t('legacyRuntimeKept'))
      }
      const openLegacyRuntimeModal = () => {
        setLegacyRuntimeToken('')
        setError('')
        setLegacyRuntimeModalOpen(true)
      }
      const restoreBackup = async (name) => {
        if (!confirmAction('restore:' + name)) return
        setBusy(true)
        setError('')
        try {
          await call('restoreBackup', { name })
          setNotice(t('backupRestored'))
          await refresh()
          await loadBackups()
        } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
      }
      const deleteBackupNow = async (name) => {
        if (!confirmAction('backup:' + name)) return
        setBusy(true)
        setError('')
        try {
          const res = await call('deleteBackup', { name })
          setBackups(res?.backups || [])
        } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
      }
      const savePrompt = async (key) => {
        setBusy(true)
        try {
          await call('savePrompt', { key, text: drafts[key] || '' })
          await loadPrompts()
        } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
      }
      const resetPrompt = async (key) => {
        setBusy(true)
        try {
          await call('resetPrompt', { key })
          setDrafts((prev) => { const next = { ...prev }; delete next[key]; return next })
          await loadPrompts()
        } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
      }
      const resetAllPrompts = async () => {
        setBusy(true)
        try {
          await call('resetAllPrompts', {})
          setDrafts({})
          await loadPrompts()
        } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
      }

      const discoverConsolidationModels = async () => {
        setForkDiscoverBusy(true)
        setForkDiscoverNote('')
        try {
          const res = await call('discoverForkModels', {
            baseURL: state?.settings?.consolidationCustomBaseURL || '',
            api: state?.settings?.consolidationCustomApi || 'openai-completions',
            apiKey: forkKeyDraft,
            useStoredKey: !forkKeyDraft,
          })
          if (res?.ok === true) {
            const models = Array.isArray(res.models) ? res.models : []
            setForkDiscoverModels(models)
            setForkDiscoverNote(t('consolidationDiscoverDone').replace('{n}', String(models.length)))
          } else {
            setForkDiscoverNote(res?.reason ? `${t('consolidationDiscoverFailed')} · ${res.reason}` : t('consolidationDiscoverFailed'))
          }
        } catch (e) {
          setForkDiscoverNote(`${t('consolidationDiscoverFailed')} · ${String(e?.message || e)}`)
        } finally {
          setForkDiscoverBusy(false)
        }
      }
      const setBackend = (backend) => {
        setSetting('memoryBackend', backend)
        setConfigNotice('')
      }
      const createLibrary = async () => {
        const name = newLibName.trim()
        if (!name) return
        setBusy(true)
        try {
          await call('createLibrary', { name })
          setNewLibName('')
          await refresh()
        } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
      }
      const setFolderPolicy = async (folder, key, value) => {
        setFolderBusy(folder.scopeKey)
        setError('')
        try {
          const res = await call('setFolderPolicy', { scopeKey: folder.scopeKey, [key]: value })
          if (Array.isArray(res?.folders)) setFolders(res.folders)
          broadcastMemoryWrite('folders', folder.scopeKey)
          await refresh()
        } catch (e) { setError(`${t('folderSaveFailed')}: ${String(e?.message || e)}`) } finally { setFolderBusy('') }
      }
      const archiveLibrary = async (libraryId) => {
        setBusy(true)
        try {
          await call('archiveLibrary', { libraryId })
          if (browseLibId === libraryId) setBrowseLibId('')
          await refresh()
        } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
      }
      const restoreLibraryNow = async (libraryId) => {
        setBusy(true)
        try {
          await call('restoreLibrary', { libraryId })
          await refresh()
        } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
      }
      const deleteLibraryNow = async (lib) => {
        if (!confirmAction('library:' + lib.id)) return
        setBusy(true)
        try {
          await call('deleteLibrary', { libraryId: lib.id })
          if (browseLibId === lib.id) setBrowseLibId('')
          await refresh()
        } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
      }
      const openBrowser = async (libraryId) => {
        const id = libraryId || browseLibId
        if (!id) return
        setDeleteArmed('')
        if (id !== browseLibId) { setBrowseLibId(id); return }
        await browsePager.reload()
      }
      const openBrowserFromLibrary = (libraryId) => {
        setPage(browserPage)
        void openBrowser(libraryId)
      }
      const consolidateLibrary = async (libraryId) => {
        if (!libraryId || !confirmAction('consolidate:' + libraryId)) return
        setBusy(true)
        try {
          const res = await call('listSessions', { limit: 200 })
          const targets = (res?.sessions || []).filter(row => row.libraryId === libraryId)
          if (!targets.length) { setError(t('consolidateNone')); return }
          let started = 0, running = 0, failed = 0
          for (const row of targets.slice(0, 5)) {
            try {
              const one = await call('generatePrivate', { sessionId: row.id })
              if (one?.toolsPaused) {
                failed++
                if (one.error) setError(one.error)
                break
              }
              if (one?.ok === true) started++
              else if (one?.running) running++
              else failed++
            } catch { failed++ }
          }
          const rest = Math.max(0, targets.length - started - running - failed)
          setNotice(t('consolidateStarted')
            .replace('{started}', String(started))
            .replace('{running}', String(running))
            .replace('{failed}', String(failed))
            .replace('{rest}', rest > 0 ? t('consolidateRest').replace('{n}', String(rest)) : ''))
        } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
      }
      const consolidateButton = (libraryId, style = S.ghost) => h(Button, {
        style, disabled: busy || !libraryId, title: t('consolidateHint'),
        onClick: () => { void consolidateLibrary(libraryId) },
      }, actionLabel('consolidate:' + libraryId, t('consolidateNow')))

      const addMemory = async () => {
        if (!browseLibId || !newMem.content.trim()) return
        setBrowseBusy(true)
        try {
          const payload = { libraryId: browseLibId, content: newMem.content, title: newMem.title, layer: newMem.layer }
          const dated = String(newMem.salientDate || '').trim()
          if (dated) payload.salientDate = dated
          if (payload.layer === 'must_remember') {
            payload.pinReason = 'user_explicit_note'
            payload.pinSource = 'user_explicit'
          }
          const created = await call('addMemory', payload)
          if (created?.deduped === true) {
            setError(t('dedupedNotice').replace('{id}', created.existingId || '?'))
            return
          }
          notifyMemoryWrite('memory', browseLibId)
          setNotice(t('memorySaved'))
          setNewMem({ title: '', content: '', layer: 'long_term', salientDate: '' })
          await openBrowser(browseLibId)
        } catch (e) { setError(String(e?.message || e)) } finally { setBrowseBusy(false) }
      }
      const saveMemory = async (id, patch) => {
        if (!patch || Object.keys(patch).length === 0) return
        setBrowseBusy(true)
        try {
          await call('updateMemory', { libraryId: browseLibId, id, patch })
          notifyMemoryWrite('memory', browseLibId)
          setNotice(t('memorySaved'))
          await openBrowser(browseLibId)
        } catch (e) { setError(String(e?.message || e)) } finally { setBrowseBusy(false) }
      }
      const archiveMemory = async (id) => {
        setBrowseBusy(true)
        try {
          await call('archiveMemory', { libraryId: browseLibId, id })
          notifyMemoryWrite('memory', browseLibId)
          setNotice(t('memoryArchived'))
          await openBrowser(browseLibId)
        } catch (e) { setError(String(e?.message || e)) } finally { setBrowseBusy(false) }
      }
      const restoreMemory = async (id) => {
        setBrowseBusy(true)
        try {
          await call('updateMemory', { libraryId: browseLibId, id, patch: { status: 'active' } })
          notifyMemoryWrite('memory', browseLibId)
          setNotice(t('memoryRestored'))
          await openBrowser(browseLibId)
        } catch (e) { setError(String(e?.message || e)) } finally { setBrowseBusy(false) }
      }
      const deleteMemoryForever = async (id) => {
        setBrowseBusy(true)
        setError('')
        try {
          await call('deleteMemory', { libraryId: browseLibId, id, confirmed: true })
          notifyMemoryWrite('memory', browseLibId)
          setNotice(t('memoryDeleted'))
          setDeleteArmed('')
          await openBrowser(browseLibId)
        } catch (e) { setError(String(e?.message || e)) } finally { setBrowseBusy(false) }
      }
      const resolveReview = async (item, action) => {
        setBusy(true)
        try {
          await call('resolveReview', {
            id: item.id,
            action,
            resolution: reviewDrafts[item.id]?.resolution || 'replace',
            reason: reviewDrafts[item.id]?.reason || '',
            ...(item.libraryId ? { libraryId: item.libraryId } : { sessionId: sessionId || undefined }),
          })
          notifyMemoryWrite('review', item.libraryId || null)
          await loadReviews()
          await refresh()
          if (item.libraryId && browseLibId === item.libraryId) await openBrowser(item.libraryId)
        } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
      }
      const cardActions = {
        save: saveMemory,
        archive: archiveMemory,
        resolve: (id, kind) => resolveReview({ id, libraryId: browseLibId }, kind),
        loadFull: async (file) => {
          const res = await call('getMemory', { libraryId: file.libraryId || browseLibId, id: file.id })
          return res?.entry?.content ?? ''
        },
      }

      const undoAbsorb = async (id) => {
        if (!confirmAction('undo-absorb:' + id)) return
        setBusy(true)
        try {
          await call('resolveReview', { id, action: 'undo-absorb', sessionId: sessionId || undefined })
          setNotice(t('absorbUndone'))
          const res = await call('listGlobal', {})
          setGlobalFiles((res.files || []))
          setGlobalLoaded(true)
          await loadReviews()
        } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
      }
      const removeGlobalLink = async (link) => {
        const linkId = String(link?.id || '')
        if (!linkId || !confirmAction('unlink:' + linkId)) return
        setBusy(true)
        try {
          await call('resolveReview', { linkId, action: 'unlink', sessionId: sessionId || undefined })
          setNotice(t('linkRemoved'))
          const res = await call('listGlobal', {})
          setGlobalFiles(res.files || [])
          setGlobalLoaded(true)
          await loadReviews()
        } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
      }
      const refreshGlobalList = async () => {
        const res = await call('listGlobal', {})
        setGlobalFiles(res.files || [])
        setGlobalLoaded(true)
      }
      const setGlobalStatus = async (id, status) => {
        setBusy(true)
        try {
          if (status === 'archived') await call('archiveMemory', { scope: 'global', id, sessionId: sessionId || undefined })
          else await call('updateMemory', { scope: 'global', id, patch: { status: 'active' }, sessionId: sessionId || undefined })
          setNotice(status === 'archived' ? t('memoryArchived') : t('memoryRestored'))
          notifyMemoryWrite('memory', null)
          await refreshGlobalList()
        } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
      }
      const deleteGlobalEntry = async (id) => {
        if (!confirmAction('global-delete:' + id)) return
        setBusy(true)
        try {
          await call('deleteMemory', { scope: 'global', id, confirmed: true, sessionId: sessionId || undefined })
          setNotice(t('memoryDeleted'))
          notifyMemoryWrite('memory', null)
          await refreshGlobalList()
        } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
      }
      const exportLibraryNow = async ({ libraryId = browseLibId, includeAttachments = false } = {}) => {
        if (!libraryId) return
        setBrowseBusy(true)
        try {
          const data = await call('exportLibrary', { libraryId, includeAttachments, delivery: includeAttachments ? 'download' : undefined })
          if (data.downloadUrl) {
            const link = document.createElement('a')
            link.href = data.downloadUrl; link.download = data.filename; link.click()
          } else {
            const blob = data.base64
              ? new Blob([Uint8Array.from(atob(data.base64), char => char.charCodeAt(0))], { type: 'application/zip' })
              : new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
            const url = URL.createObjectURL(blob)

            const a = document.createElement('a')
            a.href = url
            a.download = data.filename || `dsh-memu-memory-${libraryId}.json`
            a.style.display = 'none'
            document.body.appendChild(a)
            a.click()
            setTimeout(() => { try { a.remove(); URL.revokeObjectURL(url) } catch {} }, 30000)
          }
          setNotice(t('exportStarted').replace('{file}', data.filename || ''))
        } catch (e) { setError(String(e?.message || e)) } finally { setBrowseBusy(false) }
      }
      const importLibraryNow = ({ libraryId = browseLibId } = {}) => {
        if (!libraryId) return
        const input = document.createElement('input')
        input.type = 'file'
        input.accept = 'application/json,.json,application/zip,.zip'
        input.onchange = async () => {
          const file = input.files && input.files[0]
          if (!file) return
          setBrowseBusy(true)
          setNotice('')
          setError('')
          try {
            const payload = { libraryId }
            let res
            if (file.name.toLowerCase().endsWith('.zip')) {
              const response = await fetch('/dsh-memu-memory/import/' + encodeURIComponent(libraryId) + '.zip', {
                method: 'POST', credentials: 'same-origin', body: file, headers: { 'content-type': 'application/zip' },
              })
              const result = await response.json()
              if (!result.ok) throw new Error(result.error?.message || 'Archive import failed')
              res = result.value
            } else {
              payload.memories = await file.text()
              res = await call('importMemories', payload)
            }
            const c = res.counts || {}
            const skipped = (c.duplicate || 0) + (c.invalid || 0) + (c.dead || 0) + (c.expired || 0)
            const adjusted = c.downgraded || 0
            setNotice(`${t('importDone')}: +${res.imported || 0} / −${skipped}${adjusted ? ` · ${t('importAdjusted')}: ${adjusted}` : ''}`)
            if (res.engineWarning) setError(`${t('importEngineWarning')}: ${res.engineWarning}`)
            notifyMemoryWrite('import', libraryId)
            await openBrowser(libraryId)
            await refresh()
          } catch (e) { setError(String(e?.message || e)) } finally { setBrowseBusy(false) }
        }
        input.click()
      }

      const setConfig = (key, value) => setConfigDraft((prev) => ({
        ...(prev || draft), [key]: value,
      }))
      const saveConfig = async () => {
        setConfigBusy(true)
        setConfigNotice('')
        try {
          await call('saveMemuConfig', {
            provider: draft.provider,
            model: draft.model,
            baseUrl: draft.baseUrl,
            apiKey: draft.apiKey,
          })
          setConfigDraft((prev) => ({ ...(prev || draft), apiKey: '' }))
          setConfigNotice(t('configSaved'))
          await refresh()
        } catch (e) { setError(String(e?.message || e)) } finally { setConfigBusy(false) }
      }
      const testConfig = async () => {
        setConfigBusy(true)
        setConfigNotice('')
        try {
          if (isLocalEmbed) {
            const localRes = await call('testLocalVector', {})
            setConfigNotice(`${t('testOk')}${localRes?.dimension ? ` (${localRes.dimension}d)` : ''}`)
          } else {
            const result = await call('testMemuConfig', {})
            setConfigNotice(`${t('testOk')} (${result.files} file${result.files === 1 ? '' : 's'})`)
          }
        } catch (e) {
          const message = String(e?.message || e)
          const targetBase = String(draft.baseUrl || memuConfig.baseUrl || '').trim()
          const isLoopbackRemote = !isLocalEmbed && /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(targetBase)
          if (isLoopbackRemote && /Connection error|ECONNREFUSED|fetch failed|timed out/i.test(message)) {
            setConfigNotice(t('testConnectionHint')
              .split('{url}').join(targetBase || memuConfig.localBaseUrl || '')
              .split('{model}').join(draft.model || memuConfig.model || memuConfig.localModel || ''))
          } else {
            setError(message)
          }
        } finally { setConfigBusy(false) }
      }
      const clearKey = async () => {
        setConfigBusy(true)
        setConfigNotice('')
        try {
          await call('saveMemuConfig', { clearKey: true })
          await refresh()
        } catch (e) { setError(String(e?.message || e)) } finally { setConfigBusy(false) }
      }
      const setEmbedSource = async (source) => {
        if (source === vectorSource) return
        setConfigBusy(true)
        setConfigNotice('')
        try {
          await call('setEmbeddingSource', { source })
          setConfigDraft(null)
          setConfigNotice(t('embedSourceSwitched'))
          await refresh()
        } catch (e) { setError(String(e?.message || e)) } finally { setConfigBusy(false) }
      }
      const managedVectorAction = async (endpoint, payload = {}) => {
        const labels = {
          downloadLocalVectorModel: 'managedVectorDownload',
          selectLocalVectorModel: 'managedVectorSelect',
          switchLocalVectorProfile: 'managedVectorSwitch',
          rollbackLocalVectorProfile: 'managedVectorRollback',
          installLocalVectorRuntime: 'managedVectorRuntimeInstall',
        }
        setBusy(true)
        setVectorOperation(labels[endpoint] || endpoint)
        setError('')
        setNotice('')
        setVectorError('')
        try {
          const result = await call(endpoint, payload)
          if (endpoint === 'installLocalVectorRuntime' && result?.paused) {
            setNotice(`${t('managedVectorStatus')}: ${t('managedVectorPaused')}`)
          } else if (endpoint === 'installLocalVectorRuntime' && result?.stopped) {
            setNotice(`${t('managedVectorStatus')}: ${t('managedVectorStopped')}`)
          } else {
            setNotice(`${t('managedVectorStatus')}: ${t(labels[endpoint] || 'managedVectorStatus')}`)
          }
        } catch (e) {
          const message = String(e?.message || e)
          setVectorError(message)
          setError(message)
        } finally {
          await refresh()
          setBusy(false)
          setVectorOperation('')
        }
      }
      const managedVectorDownload = async (id, provider) => {
        if (!confirmAction(`download:${id}`)) return
        await managedVectorAction('downloadLocalVectorModel', { id, confirmed: true, ...(provider ? { provider } : {}) })
      }
      const managedVectorSelect = async (id) => managedVectorAction('selectLocalVectorModel', { id })
      const managedVectorSwitch = async () => {
        if (!vectorCanSwitch) { setVectorError(t('managedVectorSwitchBlocked')); return }
        if (!confirmAction('switch')) return
        await managedVectorAction('switchLocalVectorProfile', {
          confirmed: true, id: vectorTarget, force: vectorForceRebuild,
        })
      }
      const managedVectorAutoRebuild = async () => {
        if (!vectorNeedsRebuild || !vectorCanSwitch || !vectorTarget) return
        await managedVectorAction('switchLocalVectorProfile', {
          confirmed: true, id: vectorTarget, force: vectorForceRebuild,
        })
      }
      const managedVectorRollback = async () => {
        if (!confirmAction('rollback')) return
        await managedVectorAction('rollbackLocalVectorProfile', { confirmed: true })
      }
      const managedVectorRuntimeInstall = async () => {
        if (!confirmAction('runtime')) return
        await managedVectorAction('installLocalVectorRuntime', {
          confirmed: true,
          ...(chosenRuntimeSource ? { source: chosenRuntimeSource } : {}),
        })
      }
      const controlRuntime = async (action) => {
        try {
          await call('installLocalVectorRuntime', { action })
          await refresh()
        } catch (e) {
          setVectorError(String(e?.message || e))
          setError(String(e?.message || e))
        }
      }

      const confirmIntegration = async (integration) => {
        setIntegrationBusy(true)
        try {
          const result = await call('setMemoryIntegration', { id: integration.id, enabled: integration.enabled, confirmed: true })
          notifyMemoryWrite('integration')
          adoptState(await call('getSettingsState', {}))
          setIntegrationConfirm(null)
          if (result?.awaitingConfirmation) setError(t('memoryConsumerAwaitingHint'))
        } catch (error) {
          setError(String(error?.message || error))
          adoptState(await call('getSettingsState', {}))
        } finally { setIntegrationBusy(false) }
      }
      const retryFailedPatch = () => {
        if (!failedPatch) return
        pendingSettings.current = { ...failedPatch, ...pendingSettings.current }
        setFailedPatch(null)
        void flushSettings()
      }
      const discardFailedPatch = () => setFailedPatch(null)

      return {
        addDomainPage, removeDomainPage, toggleFolder, setSessionSwitch,
        resetSettingsNow, applyRpProfileNow, setupEngine, switchEngine, removeVersion, pruneVersions,
        reviewLegacyRuntime, deleteLegacyRuntime, keepLegacyRuntime, openLegacyRuntimeModal,
        restoreBackup, deleteBackupNow, savePrompt, resetPrompt, resetAllPrompts,
        discoverConsolidationModels, setBackend, createLibrary, setFolderPolicy,
        archiveLibrary, restoreLibraryNow, deleteLibraryNow, openBrowser, openBrowserFromLibrary,
        consolidateButton, addMemory, archiveMemory, restoreMemory, deleteMemoryForever,
        resolveReview, undoAbsorb, removeGlobalLink, setGlobalStatus, deleteGlobalEntry,
        exportLibraryNow, importLibraryNow,
        setConfig, saveConfig, testConfig, clearKey, setEmbedSource,
        managedVectorDownload, managedVectorSelect, managedVectorSwitch, managedVectorAutoRebuild, managedVectorRollback,
        managedVectorRuntimeInstall, controlRuntime, confirmIntegration,
        retryFailedPatch, discardFailedPatch, cardActions,
      }
    }

    const SETTINGS_PAGE_INDEX = Object.freeze({
      overview: 0,
      connection: 1,
      settings: 2,
      folders: 3,
      libraries: 4,
      browser: 5,
      global: 6,
      prompts: 7,
      stats: 8,
      memories: 9,
      graph: 10,
      logs: 11,
      lexicon: 12,
      help: 13,
      diagnostics: 14,
    })

    function settingsPageFromHash(standalone, hash) {
      if (!standalone) return SETTINGS_PAGE_INDEX.overview
      const name = String(hash || '').replace(/^#\/settings\//, '')
      return SETTINGS_PAGES.includes(name) ? SETTINGS_PAGES.indexOf(name) : SETTINGS_PAGE_INDEX.memories
    }

    function settingsEngineVersions(engine) {
      if ((engine.versions || []).length > 0) return engine.versions
      if (!engine.currentVersion) return []
      return [{
        version: engine.currentVersion,
        installed: true,
        current: true,
        recommended: engine.currentVersion === engine.recommendedVersion,
        installedAt: engine.currentInstalledAt || engine.state?.finishedAt || null,
        mirror: engine.currentMirror || null,
      }]
    }

    function settingsEngineStatus(t, engine) {
      if (engine.status === 'ready') return t('engineReady')
      if (engine.status === 'installing') return t('engineInstalling')
      if (engine.status === 'error') return t('engineError')
      return t('engineIdle')
    }

    function createSettingsPageDefs(t) {
      const pageDefs = [
        { label: t('pageOverview'), overline: 'ENGINE', desc: t('descOverview'), icon: GlyphGauge },
        { label: t('pageConnection'), overline: 'CONNECTION', desc: t('descConnection'), icon: GlyphGlobe },
        { label: t('pageSettings'), overline: 'BEHAVIOUR', desc: t('descSettings'), icon: GlyphSliders },
        { label: t('pageFolders'), overline: 'SCOPE', desc: t('descFolders'), icon: GlyphFolder },
        { label: t('pageLibraries'), overline: 'LIBRARIES', desc: t('descLibraries'), icon: GlyphStack },
        { label: t('pageBrowser'), overline: 'BROWSE', desc: t('descBrowser'), icon: GlyphSearch },
        { label: t('pageGlobal'), overline: 'GLOBAL', desc: t('descGlobal'), icon: GlyphGlobe },
        { label: t('pagePrompts'), overline: 'PROMPTS', desc: t('descPrompts'), icon: GlyphText },
        { label: t('pageStats'), overline: 'STATS', desc: t('descStats'), icon: GlyphChart },
      ]
      pageDefs.push({ label: t('pageMemories'), overline: 'MEMU', desc: t('descMemories'), icon: GlyphLayers })
      pageDefs.push({ label: t('pageGraph'), overline: 'GRAPH', desc: t('descGraph'), icon: GlyphChart })
      pageDefs.push({ label: t('pageLogs'), overline: 'ACTIVITY', desc: t('descLogs'), icon: GlyphText })
      pageDefs.push({ label: t('pageLexicon'), overline: 'LEXICON', desc: t('descLexicon'), icon: GlyphStack })
      pageDefs.push({ label: t('pageHelp'), overline: 'GUIDE', desc: t('descHelp'), icon: GlyphQuestion })
      pageDefs.push({ label: t('pageDiagnostics'), overline: 'DIAGNOSTICS', desc: t('descDiagnostics'), icon: GlyphGauge })
      return pageDefs
    }

    function deriveSettingsPageView({ state, versionInfo, runtimeSource, busy, vectorOperation, configDraft, t }) {
      const engine = state.engine || {}
      const engineVersions = settingsEngineVersions(engine)
      const settings = state.settings || {}
      const memoryBackend = settings.memoryBackend === 'api' ? 'api' : 'agent'
      const latestVersions = (versionInfo?.versions || []).slice(0, 3)
      const memuConfig = state.memuConfig || { providers: [] }
      const localVector = state.localVector || { catalog: [], installations: {}, vector: {} }
      const vector = localVector.vector || {}
      const vectorMigrationRunning = ['preparing', 'prepared'].includes(vector.pending?.status)
      const vectorBusy = busy || Boolean(vectorOperation)
        || ['downloading', 'verifying', 'installing'].includes(localVector.runtime?.status)
        || Object.values(localVector.installations || {}).some(item => ['downloading', 'verifying'].includes(item.status))
        || vectorMigrationRunning
      const requestedModel = vector.requested?.catalogId
      const activeModel = vector.active?.catalogId
      const vectorTarget = requestedModel || activeModel || ''
      const requestedInstall = localVector.installations?.[vectorTarget] || {}
      const vectorCanSwitch = localVector.runtime?.ready === true
        && requestedInstall.installed === true && requestedInstall.fingerprintMatches !== false
      const requestedDiffers = Boolean(requestedModel && (
        requestedModel !== activeModel
        || (vector.requested?.fingerprint && vector.active?.fingerprint
          && vector.requested.fingerprint !== vector.active.fingerprint)
      ))
      const vectorNeedsRebuild = Boolean(vectorCanSwitch && !vector.pending && (
        requestedDiffers
        || Number(vector.pendingWrites) > 0
        || (Array.isArray(vector.missingLibraries) && vector.missingLibraries.length > 0)
      ))
      const vectorForceRebuild = Boolean(activeModel && !requestedDiffers)
      const runtimeState = localVector.runtime || {}
      const runtimeSources = Array.isArray(runtimeState.sources) ? runtimeState.sources : []
      const chosenRuntimeSource = runtimeSource || runtimeState.downloadSource || runtimeSources[0]?.id || ''
      const vectorSource = settings.vectorSource || memuConfig.source || 'local'
      const isLocalEmbed = vectorSource === 'local'
      const draft = configDraft || {
        provider: memuConfig.provider || 'openai',
        model: memuConfig.model || '',
        baseUrl: memuConfig.baseUrl || '',
        apiKey: '',
      }
      return {
        engine, engineVersions, settings, memoryBackend, latestVersions, memuConfig, localVector,
        vectorBusy, vectorCanSwitch, vectorTarget, vectorForceRebuild, vectorNeedsRebuild,
        runtimeState, runtimeSources, chosenRuntimeSource,
        vectorSource, isLocalEmbed, draft, engineStatusText: settingsEngineStatus(t, engine),
      }
    }

    async function settingsCopyText(value) {
      const text = String(value ?? '')
      try { await navigator.clipboard.writeText(text); return true } catch {}
      let area
      try {
        area = document.createElement('textarea')
        area.value = text
        area.style.position = 'fixed'
        area.style.opacity = '0'
        document.body.appendChild(area)
        area.select()
        return document.execCommand('copy')
      } catch { return false } finally { area?.remove() }
    }

    function settingsPageShell({
      t, embedded, standalone, page, setPage, pageDefs, pageBlocks,
      graphNavHidden, setGraphNavHidden, navListRef,
      engineStatusText, recommendedVersion,
      legacyRuntimeModal, integrationConfirm, integrationBusy, setIntegrationConfirm, confirmIntegration,
      notice, error, failedPatch, retryFailedPatch, discardFailedPatch,
      startupAlerts, dismissAlerts,
    }) {
      const active = pageDefs[page] || pageDefs[0]
      const graphWide = standalone && page === SETTINGS_PAGE_INDEX.graph
      const startupAlertCard = startupAlerts.length
        ? h(Section, {
          title: t('diagAlertTitle'),
          desc: t('diagAlertDesc'),
          right: h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
            h(Button, { onClick: () => { void dismissAlerts(true) } }, t('diagAlertOpen')),
            h(Button, { style: S.ghost, onClick: () => { void dismissAlerts(false) } }, t('diagAlertLater'))),
        }, h('div', { style: S.list }, startupAlerts.slice(0, 4).map(alert => h('div', { key: alert.key || alert.code, style: S.item },
          h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
            h(Tag, { tone: 'danger' }, alert.level || 'error'),
            h('span', { style: { fontFamily: 'monospace', fontSize: 12 } }, alert.code),
            Number(alert.count) > 1 ? h('span', { style: S.muted }, `x${alert.count}`) : null),
          h('div', { style: { marginTop: 4 } }, alert.message)))))
        : null
      return h('div', {
        className: `dshm-root${graphWide ? ' is-graph-wide' : ''}${graphWide && graphNavHidden ? ' is-graph-navless' : ''}`,
        'data-dshm-surface': embedded ? 'sidebar' : 'dialog',
        style: { '--dshm-nav-h': `${NAV_ITEM_H}px`, '--dshm-nav-gap': `${NAV_GAP}px` },
      },
      legacyRuntimeModal,
      integrationConfirm ? h(Modal, { title: `${integrationConfirm.label} · ${t(integrationConfirm.enabled ? 'memoryConsumerConfirm' : 'memoryConsumerReturn')}`,
        onClose: () => { if (!integrationBusy) setIntegrationConfirm(null) },
        footer: h(React.Fragment, null,
          h(Button, { disabled: integrationBusy, onClick: () => setIntegrationConfirm(null) }, t('cancelDelete')),
          h(Button, { primary: true, disabled: integrationBusy, onClick: () => { void confirmIntegration(integrationConfirm) } }, t(integrationConfirm.enabled ? 'memoryConsumerConnect' : 'memoryConsumerDisconnect'))) }, h('p', null, t('memoryConsumerDetails'))) : null,
      h('div', { className: 'dshm-shell' },
        h('nav', { className: 'dshm-nav', role: 'tablist', 'aria-orientation': 'vertical' },
          graphWide ? h('button', {
            type: 'button', className: 'dshm-nav-handle',
            title: graphNavHidden ? t('gsShowNav') : t('gsHideNav'),
            'aria-label': graphNavHidden ? t('gsShowNav') : t('gsHideNav'),
            'aria-expanded': String(!graphNavHidden),
            onClick: () => setGraphNavHidden(value => !value),
          }, graphNavHidden ? '›' : '‹') : null,
          h('div', { className: 'dshm-brand' },
            h('div', { className: 'dshm-brand-tile' }, h('img', {
              src: '/dsh-memu-memory/ui-assets/icon.png', alt: '', width: 32, height: 32,
              onError: (event) => { if (event?.currentTarget) event.currentTarget.style.visibility = 'hidden' },
            })),
            h('div', { style: { minWidth: 0 } },
              h('div', { className: 'dshm-brand-name' }, t('nav')),
              h('div', { className: 'dshm-brand-tag' }, 'MEMORY'))),
          h('div', { ref: navListRef, className: `dshm-nav-list${embedded ? ' is-row' : ''}` },
            h('div', {
              className: 'dshm-nav-ind',
              style: { transform: `translateY(${page * (NAV_ITEM_H + NAV_GAP)}px)` },
              'aria-hidden': true,
            }),
            pageDefs.map((p, i) => h('button', {
              key: p.overline,
              type: 'button',
              role: 'tab',
              'aria-selected': page === i,
              className: `dshm-nav-item${page === i ? ' on' : ''}`,
              onClick: () => setPage(i),
            }, h(p.icon, { size: 15 }), h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis' } }, p.label))))),
        h('div', { className: 'dshm-page', key: `dshm-page-${page}` },
          h('header', { className: 'dshm-head' },
            h('div', { className: 'dshm-overline' }, active.overline),
            h('h2', { className: 'dshm-h1' }, active.label),
            h('p', { className: 'dshm-desc' }, active.desc),
            h('div', { className: 'dshm-status', style: { marginTop: 8 } },
              h(Tag, null, engineStatusText),
              h('span', null, ` ${t('recommended')} ${recommendedVersion || '?'}`),
              embedded || standalone ? null : h(Button, {
                onClick: () => { openWebUiPage(SETTINGS_PAGES[page]) },
                style: { ...S.ghost, marginLeft: 'auto' },
                title: t('openWebUiHint'),
              }, t('openMemu')))),
          notice ? h('div', { style: { padding: '8px 12px 0', fontSize: 12, color: V.accent } }, notice) : null,
          error ? h('div', { className: 'dshm-error' }, error) : null,
          failedPatch ? h('div', { className: 'dshm-error', style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
            h('span', null, t('settingsUnsaved')),
            h(Button, { style: S.ghost, onClick: retryFailedPatch }, t('settingsRetry')),
            h(Button, { style: S.ghost, onClick: discardFailedPatch }, t('settingsDiscard'))) : null,
          page === SETTINGS_PAGE_INDEX.overview ? startupAlertCard : null,
          pageBlocks[page] || null)))
    }

    function SettingsSettingsSection({
      t, settings, forkCatalog, forkCatalogState, forkKeyDraft, setForkKeyDraft,
      forkDiscoverBusy, forkDiscoverNote, forkDiscoverModels, discoverConsolidationModels,
      setSetting, resetSettingsNow, busy, resetArmed, state, integrationBusy, setIntegrationConfirm,
      applyRpProfileNow, actionLabel,
    }) {
      // —— 整理 fork 的模型选择（三模式）行 ——————————————————————————————
      // 行随 consolidationModelMode 条件渲染：inherit 只露模式选择；host 露宿主目录的
      // provider/model 两行（目录拿不到就降级成 provider/model 手填，同样写
      // consolidationModel，用户不被卡死）；custom 露接入点四件套（这台宿主确认挂不了
      // custom 时整组降级为一行说明）。curatorModel 是全局提炼的模型，与这里的私有
      // 整理模型是两条路，恒常显示。
      const consolidationMode = settings.consolidationModelMode || 'inherit'
      const consolidationModelValue = String(settings.consolidationModel || '')
      const consolidationSlash = consolidationModelValue.indexOf('/')
      const consolidationProvider = consolidationSlash > 0 ? consolidationModelValue.slice(0, consolidationSlash) : ''
      const consolidationModelId = consolidationSlash > 0 ? consolidationModelValue.slice(consolidationSlash + 1) : ''
      const forkProviders = Array.isArray(forkCatalog?.providers) ? forkCatalog.providers : []
      const forkCatalogReady = forkCatalogState === 'loaded' && forkProviders.length > 0
      const forkProviderIds = forkCatalogReady ? forkProviders.map((p) => String(p?.id || '')).filter(Boolean) : []
      const forkModelEntries = forkCatalogReady ? (forkProviders.find((p) => p?.id === consolidationProvider)?.models || []) : []
      const forkOptionLabel = (item) => (item?.name && item.name !== item.id ? `${item.name} (${item.id})` : String(item?.id || ''))
      // 下拉要能显示当前值：已有 consolidationModel 但不在目录里（宿主 route 下线）时
      // 把当前值补成一个选项，显示与状态不脱节。
      const providerChoices = []
      if (!consolidationProvider) providerChoices.push({ id: '', label: t('consolidationProviderPick') })
      if (consolidationProvider && !forkProviderIds.includes(consolidationProvider)) providerChoices.push({ id: consolidationProvider, label: consolidationProvider })
      for (const id of forkProviderIds) providerChoices.push({ id, label: forkOptionLabel(forkProviders.find((p) => p?.id === id)) })
      const modelChoices = []
      if (!consolidationModelId) modelChoices.push({ id: '', label: t('consolidationModelPick') })
      if (consolidationModelId && !forkModelEntries.some((m) => m?.id === consolidationModelId)) modelChoices.push({ id: consolidationModelId, label: consolidationModelId })
      for (const m of forkModelEntries) modelChoices.push({ id: m.id, label: forkOptionLabel(m) })
      const consolidationModelRows = []
      if (consolidationMode === 'host') {
        if (forkCatalogReady) {
          consolidationModelRows.push(
            h(Field, { key: 'field-model-row-1',  label: t('consolidationHostProvider') },
              h('select', { style: S.input, value: consolidationProvider, onChange: (e) => {
                const provider = e.target.value
                if (!provider) { setSetting('consolidationModel', null); return }
                // 换 provider 顺手选它的第一个模型，避免留下 "<provider>/" 这种
                // 解析不过的中间态；该 provider 没目录时才留半截让用户接着选。
                const first = forkProviders.find((p) => p?.id === provider)?.models?.[0]?.id || ''
                setSetting('consolidationModel', first ? `${provider}/${first}` : `${provider}/`)
              } },
                providerChoices.map((choice) => h('option', { key: choice.id, value: choice.id }, choice.label)))),
            h(Field, { key: 'field-model-row-2',  label: t('consolidationHostModel') },
              h('select', { style: S.input, value: consolidationModelId, onChange: (e) => {
                if (!e.target.value || !consolidationProvider) return
                setSetting('consolidationModel', `${consolidationProvider}/${e.target.value}`)
              } },
                modelChoices.map((choice) => h('option', { key: choice.id, value: choice.id }, choice.label)))),
            h('div', { className: 'dshm-settings-note', style: { ...S.muted, marginTop: 6, lineHeight: 1.55 } }, t('consolidationHostHint')))
        } else {
          consolidationModelRows.push(
            h(Field, { key: 'field-model-row-3',  label: t('consolidationHostModel') },
              h('input', { type: 'text', style: S.input, placeholder: 'provider/model', value: consolidationModelValue,
                onChange: (e) => setSetting('consolidationModel', e.target.value || null) })),
            h('div', { className: 'dshm-settings-note', style: { ...S.muted, marginTop: 6, lineHeight: 1.55 } },
              forkCatalogState === 'loading' ? t('consolidationCatalogLoading') : t('consolidationCatalogDegraded')))
        }
      }
      if (consolidationMode === 'custom') {
        if (forkCatalog && forkCatalog.customAvailable === false) {
          consolidationModelRows.push(h('div', { className: 'dshm-settings-note', style: { ...S.muted, marginTop: 6, lineHeight: 1.55 } }, t('consolidationCustomUnavailable')))
        } else {
          const customModelId = String(settings.consolidationCustomModel || '')
          // key 永不回显明文：占位只给「已配置」+ 服务端打码尾 4 位；草稿有输入才写
          // setSetting（留空/删光 = 保留原值，因为后端对空串的语义是清空）。
          const keyConfigured = settings.hasConsolidationCustomApiKey === true || Boolean(String(settings.consolidationCustomApiKey || ''))
          const keyTail = String(settings.consolidationCustomApiKeyTail || '')
          const keyPlaceholder = keyConfigured
            ? t('consolidationKeyKeep') + (keyTail && keyTail !== '****' ? ` ····${keyTail}` : '')
            : t('consolidationKeyEmpty')
          const discovered = Array.isArray(forkDiscoverModels) ? forkDiscoverModels : []
          const customModelChoices = []
          if (!customModelId) customModelChoices.push({ id: '', label: t('consolidationModelPick') })
          if (customModelId && !discovered.some((m) => m?.id === customModelId)) customModelChoices.push({ id: customModelId, label: customModelId })
          for (const m of discovered) customModelChoices.push({ id: m.id, label: forkOptionLabel(m) })
          consolidationModelRows.push(
            h(Field, { key: 'field-model-row-4',  label: t('baseUrl') },
              h('input', { type: 'text', style: S.input, placeholder: 'http://127.0.0.1:8899', value: settings.consolidationCustomBaseURL || '',
                onChange: (e) => setSetting('consolidationCustomBaseURL', e.target.value) })),
            h(Field, { key: 'field-model-row-5',  label: t('apiKey') },
              h('input', { type: 'password', style: S.input, autoComplete: 'new-password', placeholder: keyPlaceholder, value: forkKeyDraft,
                onChange: (e) => { const next = e.target.value; setForkKeyDraft(next); if (next) setSetting('consolidationCustomApiKey', next) } })),
            h(Field, { key: 'field-model-row-6',  label: t('consolidationCustomModel') },
              discovered.length
                ? h('select', { style: S.input, value: customModelId, onChange: (e) => { if (e.target.value) setSetting('consolidationCustomModel', e.target.value) } },
                    customModelChoices.map((choice) => h('option', { key: choice.id, value: choice.id }, choice.label)))
                : h('input', { type: 'text', style: S.input, placeholder: 'GLM-5.3-Flash', value: customModelId,
                    onChange: (e) => setSetting('consolidationCustomModel', e.target.value) })),
            h(Field, { key: 'field-model-row-7',  label: t('consolidationCustomApiLabel'), controlOnly: true },
              h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', minWidth: 0 } },
                h('select', { style: S.input, value: settings.consolidationCustomApi || 'openai-completions', onChange: (e) => setSetting('consolidationCustomApi', e.target.value) },
                  ['openai-completions', 'openai-responses', 'anthropic-messages'].map((v) => h('option', { key: v, value: v }, v))),
                forkCatalog?.discoveryAvailable === true
                  ? h(Button, { onClick: discoverConsolidationModels, disabled: forkDiscoverBusy, title: t('consolidationDiscover') },
                    forkDiscoverBusy ? t('loading') : t('consolidationDiscover'))
                  : null,
                forkDiscoverNote ? h('span', { style: S.muted, role: 'status' }, forkDiscoverNote) : null)),
            h('div', { className: 'dshm-settings-note', style: { ...S.muted, marginTop: 6, lineHeight: 1.55 } }, t('consolidationCustomHint')))
        }
      }

      // —— 后台复核的模型选择 ——————————————————————————————————————————
      // 与整理 fork 的三模式分开：复核只有"跟随主宿主"(空串) 与"指名一个宿主 route"
      // 两种。目录拿不到时降级成 provider/model 手填，不把设置页卡死。
      const reviewModelValue = String(settings.reviewModel || '')
      const reviewSlash = reviewModelValue.indexOf('/')
      const reviewProvider = reviewSlash > 0 ? reviewModelValue.slice(0, reviewSlash) : ''
      const reviewModelId = reviewSlash > 0 ? reviewModelValue.slice(reviewSlash + 1) : ''
      const reviewModelEntries = forkCatalogReady ? (forkProviders.find((p) => p?.id === reviewProvider)?.models || []) : []
      const reviewProviderChoices = [{ id: '', label: t('reviewModelInherit') }]
      if (reviewProvider && !forkProviderIds.includes(reviewProvider)) reviewProviderChoices.push({ id: reviewProvider, label: reviewProvider })
      for (const id of forkProviderIds) reviewProviderChoices.push({ id, label: forkOptionLabel(forkProviders.find((p) => p?.id === id)) })
      const reviewModelChoices = []
      if (reviewModelId && !reviewModelEntries.some((m) => m?.id === reviewModelId)) reviewModelChoices.push({ id: reviewModelId, label: reviewModelId })
      for (const m of reviewModelEntries) reviewModelChoices.push({ id: m.id, label: forkOptionLabel(m) })
      const reviewModelRows = []
      if (forkCatalogReady) {
        reviewModelRows.push(
          h(Field, { key: 'field-model-row-8',  label: t('reviewModel') },
            h('select', { style: S.input, value: reviewProvider, onChange: (e) => {
              const provider = e.target.value
              if (!provider) { setSetting('reviewModel', ''); return }
              const first = forkProviders.find((p) => p?.id === provider)?.models?.[0]?.id || ''
              setSetting('reviewModel', first ? `${provider}/${first}` : `${provider}/`)
            } },
              reviewProviderChoices.map((choice) => h('option', { key: choice.id, value: choice.id }, choice.label)))),
          reviewProvider
            ? h(Field, { key: 'field-model-row-9',  label: t('consolidationHostModel') },
                h('select', { style: S.input, value: reviewModelId, onChange: (e) => {
                  if (!e.target.value || !reviewProvider) return
                  setSetting('reviewModel', `${reviewProvider}/${e.target.value}`)
                } },
                  reviewModelChoices.map((choice) => h('option', { key: choice.id, value: choice.id }, choice.label))))
            : null)
      } else {
        reviewModelRows.push(
          h(Field, { key: 'field-model-row-10',  label: t('reviewModel') },
            h('input', { type: 'text', style: S.input, placeholder: 'provider/model', value: reviewModelValue,
              onChange: (e) => setSetting('reviewModel', e.target.value) })),
          forkCatalogState === 'loading'
            ? h('div', { className: 'dshm-settings-note', style: { ...S.muted, marginTop: 6, lineHeight: 1.55 } }, t('consolidationCatalogLoading'))
            : null)
      }

      // 页首精简头部：标题 + 一句话说明 + 恢复默认。保存机制保持原样：设置项即时保存
      //（250ms trailing debounce + pagehide flush），页首不放「保存」按钮——改动落盘
      // 由 debounce 兜底；「恢复默认」仍是两段确认后调 resetSettings RPC。
      return h(React.Fragment, null, h(Section, {
        title: t('settingsTuning'),
        right: h('div', { style: { display: 'flex', gap: 6, flexShrink: 0 } },
          h(Button, { onClick: resetSettingsNow, disabled: busy, style: S.ghost, title: resetArmed ? t('settingsResetConfirm') : t('settingsReset') }, resetArmed ? t('settingsResetConfirm') : t('settingsReset'))),
      },
        h('div', { className: 'dshm-settings-note', style: { ...S.muted, lineHeight: 1.55 } }, t('settingsHeaderNote'))),
      settingsGroup(t('settingsGroupRecall'), t('settingsGroupRecallDesc'),
        h(Field, { label: t('autoInject') },
          h('select', { style: S.input, value: settings.autoInject || 'smart', onChange: (e) => setSetting('autoInject', e.target.value) },
            ['smart', 'anchor-only', 'per-turn', 'off'].map((v) => h('option', { key: v, value: v }, enumText(t, INJECT_LABELS, v))))),
        // 下面这些 ?? 回落值必须与 lib/state.js 的 DEFAULT_SETTINGS 一致：浏览器 bundle 不能
        // import 服务端模块，这里是客户端唯一的一份副本。它只在首次 getState 回来之前显示，
        // 但用户恰好在这段窗口里点「保存」就会把回落值持久化，等于悄悄改掉默认值。
        // 一致性由 tests/ui-defaults.test.mjs 守着。
        h(Field, { label: t('privateTopK') }, h('input', { type: 'number', style: S.input, value: settings.privateTopK ?? 3, onChange: (e) => setSetting('privateTopK', Number(e.target.value)) })),
        h(Field, { label: t('globalTopK') }, h('input', { type: 'number', style: S.input, value: settings.globalTopK ?? 2, onChange: (e) => setSetting('globalTopK', Number(e.target.value)) })),
        // Keep the explanation beside the switch, not on its own grid row: the
        // short text stays visible and the full four-line detail lives in the
        // tooltip, so the numeric fields start immediately after this row.
        h(Field, { label: t('domainIsolation') },
          h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0, flexWrap: 'wrap' } },
            h(Toggle, { checked: settings.domainIsolation !== false, label: t('domainIsolation'), onChange: value => setSetting('domainIsolation', value) }),
            h('span', {
              title: t('domainIsolationHint'),
              style: { ...S.muted, fontSize: 11, lineHeight: 1.35, whiteSpace: 'nowrap' },
            }, t('domainIsolationShort')))),
        h(Field, { label: t('crossLibraryRecall') },
          h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0, flexWrap: 'wrap' } },
            h(Toggle, { checked: settings.crossLibraryRecall === true, label: t('crossLibraryRecall'), onChange: value => setSetting('crossLibraryRecall', value) }),
            h('span', {
              title: t('crossLibraryRecallHint'),
              style: { ...S.muted, fontSize: 11, lineHeight: 1.35, whiteSpace: 'nowrap' },
            }, t('crossLibraryRecallShort')))),
        h(Field, { label: t('anchorTokens') }, h('input', { type: 'number', style: S.input, value: settings.anchorTokens ?? 800, onChange: (e) => setSetting('anchorTokens', Number(e.target.value)) })),
        h(Field, { label: t('turnTokens') }, h('input', { type: 'number', style: S.input, value: settings.turnTokens ?? 300, onChange: (e) => setSetting('turnTokens', Number(e.target.value)) })),
        h(Field, { label: t('injectionTotalTokens') }, h('input', { type: 'number', style: S.input, value: settings.injectionTotalTokens ?? 2200, onChange: (e) => setSetting('injectionTotalTokens', Number(e.target.value)) })),
        h(Field, { label: t('dedupeTurns') }, h('input', { type: 'number', style: S.input, value: settings.dedupeTurns ?? 32, onChange: (e) => setSetting('dedupeTurns', Number(e.target.value)) })),
        h(Field, { label: t('globalEveryNTurns') }, h('input', { type: 'number', style: S.input, value: settings.globalEveryNTurns ?? 6, onChange: (e) => setSetting('globalEveryNTurns', Number(e.target.value)) })),
        h(Field, { label: t('minUserChars') }, h('input', { type: 'number', style: S.input, value: settings.minUserChars ?? 6, onChange: (e) => setSetting('minUserChars', Number(e.target.value)) })),
        h(Field, { label: t('relevanceThreshold') }, h('input', { type: 'number', step: '0.05', min: 0, max: 1, style: S.input, value: settings.relevanceThreshold ?? 0.65, onChange: (e) => setSetting('relevanceThreshold', Number(e.target.value)) })),
        h(Field, { label: t('randomCueChance') }, h('input', { type: 'number', step: '0.01', min: 0, max: 1, style: S.input, value: settings.randomCueChance ?? 0.02, onChange: (e) => setSetting('randomCueChance', Number(e.target.value)) })),
        h(Field, { label: t('freshnessHint') }, h(Toggle, { checked: settings.freshnessHint !== false, label: t('freshnessHint'), onChange: value => setSetting('freshnessHint', value) })),
        h(Field, { label: t('freshnessDays') }, h('input', { type: 'number', min: 1, max: 3650, style: S.input, value: settings.freshnessDays ?? 30, onChange: (e) => setSetting('freshnessDays', Number(e.target.value)) })),
        h('div', { className: 'dshm-settings-note', style: { ...S.muted, marginTop: 6, lineHeight: 1.55 } }, t('freshnessHintHint')),
        h(Field, { label: t('habitsInjection') }, h(Toggle, { checked: settings.habitsInjection !== false, label: t('habitsInjection'), onChange: value => setSetting('habitsInjection', value) }))),
      settingsGroup(t('settingsGroupCuration'), t('settingsGroupCurationDesc'),
        h(Field, { label: t('sleepConsolidation') }, h(Toggle, { checked: settings.sleepConsolidation === true, label: t('sleepConsolidation'), onChange: value => setSetting('sleepConsolidation', value) })),
        h(Field, { label: t('sleepAfterIdleMinutes') }, h('input', { type: 'number', min: 1, style: S.input, value: settings.sleepAfterIdleMinutes ?? 45, onChange: (e) => setSetting('sleepAfterIdleMinutes', Number(e.target.value)) })),
        h(Field, { label: t('autoCurateEveryHours') }, h('input', { type: 'number', min: 0, style: S.input, value: settings.autoCurateEveryHours ?? 0, onChange: (e) => setSetting('autoCurateEveryHours', Number(e.target.value)) })),
        h(Field, { label: t('autoCurateSessionLimit') }, h('input', { type: 'number', min: 1, max: 10, style: S.input, value: settings.autoCurateSessionLimit ?? 8, onChange: (e) => setSetting('autoCurateSessionLimit', Number(e.target.value)) })),
        h(Field, { label: t('autoLinkMode') },
          h('select', { style: S.input, value: settings.autoLinkMode || 'suggest', onChange: (e) => setSetting('autoLinkMode', e.target.value) },
            h('option', { value: 'suggest' }, t('autoLinkSuggest')),
            h('option', { value: 'deterministic' }, t('autoLinkDeterministic')),
            h('option', { value: 'off' }, t('autoLinkOff')))),
        h('div', { className: 'dshm-settings-note', style: { ...S.muted, marginTop: 6, lineHeight: 1.55 } }, t('autoLinkHint')),
        h(Field, { label: t('autoReviewAnchors') }, h(Toggle, { checked: settings.autoReviewAnchors !== false, label: t('autoReviewAnchors'), onChange: value => setSetting('autoReviewAnchors', value) })),
        // 复核节奏：默认 12 小时一批 8 条，两项都可自定义且不设上限。输入框清空时
        // 不写 0（后端只收 ≥1），保留上一个有效值，避免一次误删就报设置校验错。
        h(Field, { label: t('reviewIntervalHours') }, h('input', { type: 'number', min: 1, style: S.input, value: settings.reviewIntervalHours ?? 12, onChange: (e) => { const value = Number(e.target.value); if (Number.isFinite(value) && value >= 1) setSetting('reviewIntervalHours', value) } })),
        h(Field, { label: t('reviewBatchSize') }, h('input', { type: 'number', min: 1, style: S.input, value: settings.reviewBatchSize ?? 8, onChange: (e) => { const value = Number(e.target.value); if (Number.isFinite(value) && value >= 1) setSetting('reviewBatchSize', value) } })),
        h('div', { className: 'dshm-settings-note', style: { ...S.muted, marginTop: 6, lineHeight: 1.55 } }, t('reviewScheduleHint')),
        ...reviewModelRows,
        h('div', { className: 'dshm-settings-note', style: { ...S.muted, marginTop: 6, lineHeight: 1.55 } }, t('reviewModelHint')),
        // 升级后的一次性碎片自愈。默认开，但只合"可证明"的那一类；相似候选永远等人工确认。
        h(Field, { label: t('autoRepairEntityFragments') }, h(Toggle, { checked: settings.autoRepairEntityFragments !== false, label: t('autoRepairEntityFragments'), onChange: value => setSetting('autoRepairEntityFragments', value) })),
        h('div', { className: 'dshm-settings-note', style: { ...S.muted, marginTop: 6, lineHeight: 1.55 } }, t('autoRepairEntityFragmentsHint')),
        h(Field, { label: h('span', { style: { color: V.danger } }, t('consolidationRunner'), h('span', { style: { marginLeft: 6, fontWeight: 600 } }, t('consolidationRunnerExperimental'))) },
          h('select', { style: S.input, value: settings.consolidationRunner || 'fork', onChange: (e) => setSetting('consolidationRunner', e.target.value) },
            h('option', { value: 'fork' }, t('consolidationRunnerFork')),
            h('option', { value: 'worker' }, t('consolidationRunnerWorker')))),
        h('div', { className: 'dshm-settings-note', style: { ...S.muted, marginTop: 6, lineHeight: 1.55 } }, t('consolidationRunnerHint')),
        h(Field, { label: t('consolidationTurnLog') }, h('select', { className: 'dshm-setting-input', 'aria-label': t('consolidationTurnLog'), value: settings.consolidationTurnLog || 'on',
          onChange: e => setSetting('consolidationTurnLog', e.target.value) },
          h('option', { value: 'on' }, t('turnLogOn')), h('option', { value: 'off' }, t('turnLogOff')))),
        h(Field, { label: t('consolidationTurnLogTools') }, h('select', { className: 'dshm-setting-input', 'aria-label': t('consolidationTurnLogTools'), value: settings.consolidationTurnLogTools || 'none',
          onChange: e => setSetting('consolidationTurnLogTools', e.target.value) },
          h('option', { value: 'none' }, t('turnLogNone')), h('option', { value: 'errors' }, t('turnLogErrors')), h('option', { value: 'summary' }, t('turnLogSummary')))),
        h(Field, { label: t('consolidationModelMode') },
          h('select', { style: S.input, value: consolidationMode, onChange: (e) => setSetting('consolidationModelMode', e.target.value) },
            h('option', { value: 'inherit' }, t('consolidationModeInherit')),
            h('option', { value: 'host' }, t('consolidationModeHost')),
            h('option', { value: 'custom' }, t('consolidationModeCustom')))),
        h(Field, { label: t('consolidationReasoningEffort') },
          h('select', { style: S.input, value: settings.consolidationReasoningEffort || 'low', onChange: (e) => setSetting('consolidationReasoningEffort', e.target.value) },
            h('option', { value: 'inherit' }, t('consolidationReasoningInherit')),
            h('option', { value: 'off' }, t('consolidationReasoningOff')),
            h('option', { value: 'low' }, t('consolidationReasoningLow')),
            h('option', { value: 'medium' }, t('consolidationReasoningMedium')),
            h('option', { value: 'high' }, t('consolidationReasoningHigh')))),
        h('div', { className: 'dshm-settings-note', style: { ...S.muted, marginTop: 6, lineHeight: 1.55 } }, t('consolidationReasoningHint')),
        ...consolidationModelRows,
        h(Field, { label: t('curatorModel') }, h('input', { type: 'text', style: S.input, placeholder: 'provider/model', value: settings.curatorModel || '', onChange: (e) => setSetting('curatorModel', e.target.value || null) })),
        h('div', { className: 'dshm-settings-note', style: { ...S.muted, marginTop: 6, lineHeight: 1.55 } }, t('curatorModelHint')),
        h(Field, { label: t('salientWake') },
          h('select', { style: S.input, value: settings.salientWake || 'off', onChange: (e) => setSetting('salientWake', e.target.value) },
            h('option', { value: 'off' }, t('salientWakeOff')),
            h('option', { value: 'schedule' }, t('salientWakeSchedule')))),
        h(Field, { label: t('salientWakeHour') }, h('input', { type: 'time', style: S.input, value: settings.salientWakeHour || '09:00', onChange: (e) => setSetting('salientWakeHour', e.target.value) })),
        h(Field, { label: t('salientWakeTimeZone') }, h('input', { type: 'text', style: S.input, placeholder: 'Asia/Shanghai', value: settings.salientWakeTimeZone || '', onChange: (e) => setSetting('salientWakeTimeZone', e.target.value) })),
        h('div', { className: 'dshm-settings-note', style: { ...S.muted, marginTop: 6, lineHeight: 1.55 } }, t('salientWakeHint'))),
      settingsGroup(t('settingsGroupSession'), t('settingsGroupSessionDesc'),
        h(Field, { label: t('newSessionPrompt') }, h(Toggle, { checked: settings.newSessionPromptDismissed !== true, label: t('newSessionPrompt'), onChange: value => setSetting('newSessionPromptDismissed', !value) })),
        h(Field, { label: t('newSessionDefault') }, h('select', { className: 'dshm-setting-input', 'aria-label': t('newSessionDefault'), value: settings.newSessionDefault || 'off',
          onChange: e => setSetting('newSessionDefault', e.target.value) },
          h('option', { value: 'off' }, t('sessionDefaultOff')), h('option', { value: 'auto' }, t('sessionDefaultAuto')),
          h('option', { value: 'global' }, t('sessionDefaultGlobal')), h('option', { value: 'both' }, t('sessionDefaultBoth')))),
        h(Field, { label: t('sidebarSettings') }, h(Toggle, { checked: settings.sidebarSettings === true, label: t('sidebarSettings'), onChange: value => setSetting('sidebarSettings', value) }))),
      settingsGroup(t('settingsGroupIntegration'), t('settingsGroupIntegrationDesc'),
        ...(state.integrations || []).map(integration => h(Field, { key: integration.id, label: integration.label, controlOnly: true },
          h('div', { className: 'dshm-library-actions' },
            h('span', null, integration.label),
            h('span', { role: 'status' }, integration.pending ? t('memoryConsumerAwaiting') : integration.paused ? t('memoryConsumerPaused') : integration.connected ? t('memoryConsumerConnected') : integration.compatible ? t('memoryConsumerDetected') : t('memoryConsumerIncompatible')),
            h(Button, { disabled: integrationBusy || !integration.compatible, onClick: async () => {
              setIntegrationConfirm({ ...integration, enabled: integration.paused ? integration.transfer?.to === 'memu' : !integration.connected })
            } }, t(integration.paused ? 'memoryConsumerRetry' : integration.connected ? 'memoryConsumerDisconnect' : 'memoryConsumerConnect'))),
          integration.transfer?.phase === 'complete' ? h('p', { className: 'dshm-hint' }, integration.transfer.backup) : null,
          integration.lastError ? h('p', { className: 'dshm-error', role: 'alert' }, integration.lastError) : null)),
        h(Field, { label: t('inboundToolNames') }, h(InboundToolsInput, {
          names: settings.inboundToolNames || [], onChange: values => setSetting('inboundToolNames', values),
        }))),
      settingsGroup(t('settingsGroupRecallEnhance'), t('settingsGroupRecallEnhanceDesc'),
        h(Field, { label: t('rerankMode') },
          h('select', { style: S.input, value: settings.rerankMode || 'bounded', onChange: (e) => setSetting('rerankMode', e.target.value) },
            h('option', { value: 'off' }, t('rerankModeOff')),
            h('option', { value: 'bounded' }, t('rerankModeBounded')),
            h('option', { value: 'precision' }, t('rerankModePrecision')))),
        h(Field, { label: t('explicitConfidenceGate') }, h(Toggle, { checked: settings.explicitConfidenceGate !== false, label: t('explicitConfidenceGate'), onChange: value => setSetting('explicitConfidenceGate', value) })),
        h('div', { className: 'dshm-settings-note', style: { ...S.muted, marginTop: 6, lineHeight: 1.55 } }, t('recallEnhanceHint')),
        h(Field, { label: t('rpProfile'), controlOnly: true },
          h(Button, { onClick: applyRpProfileNow, disabled: busy, style: S.ghost, title: t('rpProfileHint') },
            actionLabel('rp-profile', t('rpProfileApply'))))),
        settingsGroup(t('settingsGroupRecallEnhance'), t('settingsGroupRecallEnhanceDesc'),
          h(Field, { label: t('confidenceThreshold') }, h('input', { type: 'number', step: '0.01', min: 0, max: 1, style: S.input, value: settings.confidenceThreshold ?? 0.40, onChange: (e) => setSetting('confidenceThreshold', Number(e.target.value)) })),
          h(Field, { label: t('adaptiveVectorPolicy') }, h(Toggle, { checked: settings.adaptiveVectorPolicy !== false, label: t('adaptiveVectorPolicy'), onChange: value => setSetting('adaptiveVectorPolicy', value) })),
          h(Field, { label: t('vectorQueryTimeoutMs') }, h('input', { type: 'number', min: 100, max: 15000, style: S.input, value: settings.vectorQueryTimeoutMs ?? 1200, onChange: (e) => setSetting('vectorQueryTimeoutMs', Number(e.target.value)) })),
          h(Field, { label: t('automaticVectorTimeoutMs') }, h('input', { type: 'number', min: 100, max: 15000, style: S.input, value: settings.automaticVectorTimeoutMs ?? 400, onChange: (e) => setSetting('automaticVectorTimeoutMs', Number(e.target.value)) })),
          h(Field, { label: t('vectorCandidateK') }, h('input', { type: 'number', min: 5, max: 50, style: S.input, value: settings.vectorCandidateK ?? 24, onChange: (e) => setSetting('vectorCandidateK', Number(e.target.value)) })),
          h(Field, { label: t('rerankCandidateK') }, h('input', { type: 'number', min: 5, max: 80, style: S.input, value: settings.rerankCandidateK ?? 40, onChange: (e) => setSetting('rerankCandidateK', Number(e.target.value)) })),
          h(Field, { label: t('queryEmbedCacheSize') }, h('input', { type: 'number', min: 0, max: 1024, style: S.input, value: settings.queryEmbedCacheSize ?? 128, onChange: (e) => setSetting('queryEmbedCacheSize', Number(e.target.value)) })),
          h(Field, { label: t('explicitOneHopExpansion') }, h(Toggle, { checked: settings.explicitOneHopExpansion === true, label: t('explicitOneHopExpansion'), onChange: value => setSetting('explicitOneHopExpansion', value) }))),
        settingsGroup(t('midTurnRecall'), t('midTurnHint'),
          h(Field, { label: t('midTurnRecall') }, h(Toggle, { checked: settings.midTurnRecall !== false, label: t('midTurnRecall'), onChange: value => setSetting('midTurnRecall', value) })),
          h(Field, { label: t('midTurnMinSteps') }, h('input', { className: 'dshm-setting-input', type: 'number', min: 1, max: 64, value: settings.midTurnMinSteps ?? 4, onChange: e => setSetting('midTurnMinSteps', Number(e.target.value)) })),
          h(Field, { label: t('midTurnMinUnits') }, h('input', { className: 'dshm-setting-input', type: 'number', min: 1, max: 200, value: settings.midTurnMinUnits ?? 3, onChange: e => setSetting('midTurnMinUnits', Number(e.target.value)) })),
          h(Field, { label: t('midTurnMinChars') }, h('input', { className: 'dshm-setting-input', type: 'number', min: 0, max: 200000, value: settings.midTurnMinChars ?? 6000, onChange: e => setSetting('midTurnMinChars', Number(e.target.value)) })),
          h(Field, { label: t('midTurnMaxPerTurn') }, h('input', { className: 'dshm-setting-input', type: 'number', min: 1, max: 10, value: settings.midTurnMaxPerTurn ?? 2, onChange: e => setSetting('midTurnMaxPerTurn', Number(e.target.value)) })),
          h(Field, { label: t('midTurnCooldownMs') }, h('input', { className: 'dshm-setting-input', type: 'number', min: 0, max: 600000, value: settings.midTurnCooldownMs ?? 60000, onChange: e => setSetting('midTurnCooldownMs', Number(e.target.value)) })),
          h(Field, { label: t('midTurnTokens') }, h('input', { className: 'dshm-setting-input', type: 'number', min: 120, max: 2000, value: settings.midTurnTokens ?? 400, onChange: e => setSetting('midTurnTokens', Number(e.target.value)) })),
          h(Field, { label: t('midTurnFullUnits') }, h('input', { className: 'dshm-setting-input', type: 'number', min: 1, max: 200, value: settings.midTurnFullUnits ?? 6, onChange: e => setSetting('midTurnFullUnits', Number(e.target.value)) })),
          h(Field, { label: t('midTurnFullChars') }, h('input', { className: 'dshm-setting-input', type: 'number', min: 0, max: 200000, value: settings.midTurnFullChars ?? 15000, onChange: e => setSetting('midTurnFullChars', Number(e.target.value)) }))),
        settingsGroup(t('settingsGroupLifecycle'), t('settingsGroupLifecycleDesc'),
          h(Field, { label: t('mustRememberCap') }, h('input', { type: 'number', style: S.input, value: settings.mustRememberCap ?? 12, onChange: (e) => setSetting('mustRememberCap', Number(e.target.value)) })),
          h(Field, { label: t('shortTermTtlHours') }, h('input', { type: 'number', min: 0, style: S.input, value: settings.shortTermTtlHours ?? 72, onChange: (e) => setSetting('shortTermTtlHours', Number(e.target.value)) })),
          h(Field, { label: t('expiredDraftRetentionDays') }, h('input', { className: 'dshm-setting-input', type: 'number', min: 1, max: 36500, value: settings.expiredDraftRetentionDays ?? 30, onChange: e => setSetting('expiredDraftRetentionDays', Number(e.target.value)) })),
          h(Field, { label: t('openLoopRemindDays') }, h('input', { type: 'number', min: 1, max: 365, style: S.input, value: settings.openLoopRemindDays ?? 7, onChange: (e) => setSetting('openLoopRemindDays', Number(e.target.value)) })),
          h(Field, { label: t('overdueCommitmentRemindDays'), hint: t('overdueCommitmentRemindHint') }, h('input', { type: 'number', min: 1, max: 365, style: S.input, value: settings.overdueCommitmentRemindDays ?? 3, onChange: (e) => setSetting('overdueCommitmentRemindDays', Number(e.target.value)) })),
          h(Field, { label: t('expiredShortTermRecallDays'), hint: t('expiredShortTermRecallHint') }, h('input', { type: 'number', min: 0, max: 30, style: S.input, value: settings.expiredShortTermRecallDays ?? 3, onChange: (e) => setSetting('expiredShortTermRecallDays', Number(e.target.value)) })),
          h(Field, { label: t('purgeArchivedAfterDays') }, h('input', { type: 'number', min: 0, style: S.input, value: settings.purgeArchivedAfterDays ?? 0, onChange: (e) => setSetting('purgeArchivedAfterDays', Number(e.target.value)) }))),
        settingsGroup(t('settingsGroupRetention'), t('settingsGroupRetentionDesc'),
          h(Field, { label: t('retentionDryRun') }, h(Toggle, { checked: settings.retentionDryRun !== false, label: t('retentionDryRun'), onChange: value => setSetting('retentionDryRun', value) })),
          h('div', { className: 'dshm-settings-note', style: { ...S.muted, marginTop: 6, lineHeight: 1.55 } }, t('retentionHint')),
          h(Field, { label: t('retentionBoundTurnLogsEnabled') }, h(Toggle, { checked: settings.retentionBoundTurnLogsEnabled !== false, label: t('retentionBoundTurnLogsEnabled'), onChange: value => setSetting('retentionBoundTurnLogsEnabled', value) })),
          h(Field, { label: t('retentionBoundTurnLogDays') }, h('input', { type: 'number', min: 1, max: 36500, style: S.input, value: settings.retentionBoundTurnLogDays ?? 30, onChange: e => setSetting('retentionBoundTurnLogDays', Number(e.target.value)) })),
          h(Field, { label: t('retentionOrphanTurnLogsEnabled') }, h(Toggle, { checked: settings.retentionOrphanTurnLogsEnabled === true, label: t('retentionOrphanTurnLogsEnabled'), onChange: value => setSetting('retentionOrphanTurnLogsEnabled', value) })),
          h(Field, { label: t('retentionOrphanTurnLogDays') }, h('input', { type: 'number', min: 1, max: 36500, style: S.input, value: settings.retentionOrphanTurnLogDays ?? 90, onChange: e => setSetting('retentionOrphanTurnLogDays', Number(e.target.value)) })),
          h(Field, { label: t('retentionMaintenanceLedgerEnabled') }, h(Toggle, { checked: settings.retentionMaintenanceLedgerEnabled !== false, label: t('retentionMaintenanceLedgerEnabled'), onChange: value => setSetting('retentionMaintenanceLedgerEnabled', value) })),
          h(Field, { label: t('retentionMaintenanceLedgerDays') }, h('input', { type: 'number', min: 1, max: 36500, style: S.input, value: settings.retentionMaintenanceLedgerDays ?? 180, onChange: e => setSetting('retentionMaintenanceLedgerDays', Number(e.target.value)) })),
          h(Field, { label: t('retentionSessionBindingsEnabled') }, h(Toggle, { checked: settings.retentionSessionBindingsEnabled === true, label: t('retentionSessionBindingsEnabled'), onChange: value => setSetting('retentionSessionBindingsEnabled', value) })),
          h(Field, { label: t('retentionSessionBindingDays') }, h('input', { type: 'number', min: 1, max: 36500, style: S.input, value: settings.retentionSessionBindingDays ?? 180, onChange: e => setSetting('retentionSessionBindingDays', Number(e.target.value)) })),
          h(Field, { label: t('retentionVectorPruneEnabled') }, h(Toggle, { checked: settings.retentionVectorPruneEnabled !== false, label: t('retentionVectorPruneEnabled'), onChange: value => setSetting('retentionVectorPruneEnabled', value) })),
          h(Field, { label: t('retentionVectorKeepGenerations') }, h('input', { type: 'number', min: 1, max: 100, style: S.input, value: settings.retentionVectorKeepGenerations ?? 2, onChange: e => setSetting('retentionVectorKeepGenerations', Number(e.target.value)) })),
          h(Field, { label: t('retentionVectorDays') }, h('input', { type: 'number', min: 1, max: 36500, style: S.input, value: settings.retentionVectorDays ?? 7, onChange: e => setSetting('retentionVectorDays', Number(e.target.value)) }))),
        settingsGroup(t('settingsGroupEnhance'), t('settingsGroupEnhanceDesc'),
          h(Field, { label: t('evidenceEnabled') }, h(Toggle, { checked: settings.evidenceEnabled !== false, label: t('evidenceEnabled'), onChange: value => setSetting('evidenceEnabled', value) })),
          h(Field, { label: t('evidenceRetentionDays') }, h('input', { type: 'number', min: 0, max: 36500, style: S.input, value: settings.evidenceRetentionDays ?? 180, onChange: e => setSetting('evidenceRetentionDays', Number(e.target.value)) })),
          h(Field, { label: t('evidenceMaxTextChars') }, h('input', { type: 'number', min: 64, max: 200000, style: S.input, value: settings.evidenceMaxTextChars ?? 12000, onChange: e => setSetting('evidenceMaxTextChars', Number(e.target.value)) })),
          h(Field, { label: t('evidenceMaxSegmentMB') }, h('input', { type: 'number', min: 1, max: 1024, style: S.input, value: settings.evidenceMaxSegmentMB ?? 32, onChange: e => setSetting('evidenceMaxSegmentMB', Number(e.target.value)) })),
          h(Field, { label: t('workingSetEnabled') }, h(Toggle, { checked: settings.workingSetEnabled !== false, label: t('workingSetEnabled'), onChange: value => setSetting('workingSetEnabled', value) })),
          h(Field, { label: t('workingSetTokens') }, h('input', { type: 'number', min: 40, max: 2000, style: S.input, value: settings.workingSetTokens ?? 350, onChange: e => setSetting('workingSetTokens', Number(e.target.value)) })),
          h(Field, { label: t('socialLedgerEnabled') }, h(Toggle, { checked: settings.socialLedgerEnabled !== false, label: t('socialLedgerEnabled'), onChange: value => setSetting('socialLedgerEnabled', value) })),
          h(Field, { label: t('socialLedgerRetentionDays') }, h('input', { type: 'number', min: 1, max: 3650, style: S.input, value: settings.socialLedgerRetentionDays ?? 90, onChange: e => setSetting('socialLedgerRetentionDays', Number(e.target.value)) })),
          h(Field, { label: t('outboundGuardEnabled') }, h(Toggle, { checked: settings.outboundGuardEnabled !== false, label: t('outboundGuardEnabled'), onChange: value => setSetting('outboundGuardEnabled', value) })),
          h(Field, { label: t('outboundGuardCodeGuard') }, h(Toggle, { checked: settings.outboundGuardCodeGuard !== false, label: t('outboundGuardCodeGuard'), onChange: value => setSetting('outboundGuardCodeGuard', value) })),
          h(Field, { label: t('outboundGuardThreshold') }, h('input', { type: 'number', min: 0.2, max: 1, step: 0.01, style: S.input, value: settings.outboundGuardThreshold ?? 0.72, onChange: e => setSetting('outboundGuardThreshold', Number(e.target.value)) })),
          h(Field, { label: t('outboundGuardTools') }, h(CommaListInput, {
            style: S.input,
            placeholder: 'qq_send, send_message',
            values: settings.outboundGuardTools || [],
            maxItems: 20,
            validateItem: (item) => /^[A-Za-z0-9_.:/-]{1,160}$/.test(item),
            onChange: (next) => setSetting('outboundGuardTools', next),
          })),
          h(Field, { label: t('outboundGuardEvidence') }, h(Toggle, { checked: settings.outboundGuardEvidence === true, label: t('outboundGuardEvidence'), onChange: value => setSetting('outboundGuardEvidence', value) })),
          h(Field, { label: t('retentionSoftFade') }, h(Toggle, { checked: settings.retentionSoftFade === true, label: t('retentionSoftFade'), onChange: value => setSetting('retentionSoftFade', value) })),
          h(Field, { label: t('continuityEnabled') }, h(Toggle, { checked: settings.continuityEnabled !== false, label: t('continuityEnabled'), onChange: value => setSetting('continuityEnabled', value) })),
          h(Field, { label: t('referBackEnabled') }, h(Toggle, { checked: settings.referBackEnabled === true, label: t('referBackEnabled'), onChange: value => setSetting('referBackEnabled', value) }))),
        settingsGroup(t('activeMemoryPolicy'), t('activeMemoryPolicyHint'),
          ...[['activeMemoryMinScore', 0.8, 0, 10, 0.05], ['activeMemoryStarvationMinutes', 180, 1, 1440, 1],
            ['activeMemoryCooldownMinutes', 60, 0, 10080, 1], ['activeMemoryRecallCooldownMinutes', 15, 0, 10080, 1]]
            .map(([key, fallback, min, max, step]) => h(Field, { key, label: t(key) }, h('input', {
              type: 'number', min, max, step, 'aria-label': t(key), style: S.input, value: settings[key] ?? fallback,
              onChange: event => setSetting(key, Number(event.target.value)),
            })))),
        settingsGroup(t('policyReadonly'), t('policyReadonlyHint'),
          ...['unpinBudgetPerSession', 'unpinCooldownMinutes'].map(key => h(Field, { key, label: t(key) },
            h('output', { 'aria-label': t(key) }, settings[key] == null ? '—' : String(settings[key]))))))
    }

    function SettingsStatsSection({
      t, state, statsLibId, setStatsLibId, statsBusy, setStatsBusy, loadStatsFor, statsData, call, notifyMemoryWrite, setError,
    }) {
      const archiveStale = async (id) => {
        if (!statsLibId) return
        setStatsBusy(true)
        try {
          await call('archiveMemory', { libraryId: statsLibId, id })
          notifyMemoryWrite('memory', statsLibId)
          await loadStatsFor(statsLibId)
        } catch (e) { setError(String(e?.message || e)) } finally { setStatsBusy(false) }
      }

      const statCell = (key, label, value, hint) => h('div', { key, className: 'dshm-stat' },
        h('div', { className: 'dshm-stat-v' }, String(value)),
        h('div', { className: 'dshm-stat-k' }, label),
        hint ? h('div', { className: 'dshm-stat-note' }, hint) : null)

      // Empty libraries must render zeros, not NaN or a blank chart: every number
      // below comes from the server's zero-filled series, and Math.max(...[]) is -Infinity.
      const statsShown = statsData && (statsData.libraryId === statsLibId) ? statsData : null
      return h(React.Fragment, null,
        h(Section, {
          title: t('statsScope'),
          icon: GlyphChart,
          right: h(Button, {
            onClick: () => { if (statsLibId) void loadStatsFor(statsLibId) },
            disabled: statsBusy || !statsLibId,
            style: S.ghost,
          }, t('refresh')),
        },
        h('div', { className: 'dshm-field dshm-field-wide', style: S.row },
          h('span', { className: 'dshm-field-label', style: S.label }, t('currentLibrary')),
          h('select', {
            style: { ...S.input, flex: 1 },
            value: statsLibId,
            title: (state.libraries || []).find((lib) => lib.id === statsLibId)?.scopeKey || t('currentLibrary'),
            onChange: (e) => setStatsLibId(e.target.value),
          }, (state.libraries || []).map((l) => h('option', { key: l.id, value: l.id }, libraryOptionLabel(l, state.libraries || []))))),
        !statsLibId
          ? h(Empty, null, t('statsNoLibrary'))
          : !statsShown
            ? h(Empty, null, statsBusy ? t('loading') : t('statsNoLibrary'))
            : statsShown.available === false
              ? h(Empty, null, t('statsUnavailable'))
              : h(React.Fragment, null,
                h('div', { className: 'dshm-muted', style: { marginTop: 8 } },
                  t('statsWindow').split('{days}').join(String(statsShown.windowDays ?? 30))),
                h('div', { className: 'dshm-stats-row' },
                  statCell('written', t('statsWritten'), statsShown.totals?.written ?? 0),
                  statCell('injected', t('statsInjected'), statsShown.totals?.injected ?? 0),
                  statCell('recalled', t('statsRecalled'), statsShown.totals?.recalled ?? 0),
                  statCell('archived', t('statsArchived'), statsShown.totals?.archived ?? 0)))),

        h(Section, { title: t('statsActivity'), desc: t('statsActivityHint'), icon: GlyphChart },
          statsShown && statsShown.available !== false
            ? h(ActivityBars, { days: statsShown.days, label: t('statsActivity'), emptyLabel: t('statsActivityEmpty') })
            : h(Empty, null, t('statsUnavailable'))),

        h(Section, { title: t('statsDistribution'), desc: t('statsDistributionHint'), icon: GlyphSearch },
          statsShown && statsShown.available !== false && (Array.isArray(statsShown.distribution) && statsShown.distribution.length > 0)
            ? (statsShown.distribution.some((point) => point.injectCount > 0)
              ? h(React.Fragment, null,
                h(HitScatter, { points: statsShown.distribution, label: t('statsDistribution') }),
                h('div', { className: 'dshm-muted', style: { marginTop: 6 } },
                  t('statsShown').split('{shown}').join(String(statsShown.distribution.length))
                    .split('{total}').join(String(statsShown.distributionTotal))))
              : h(Empty, null, t('statsScatterIdle')))
            : h(Empty, null, t('statsDistributionEmpty'))),

        h(Section, { title: t('statsHealth'), icon: GlyphLayers },
          statsShown && statsShown.available !== false
            ? h(React.Fragment, null,
              h('div', { className: 'dshm-stats-row' },
                statCell('active', t('statsActive'), statsShown.health?.active ?? 0),
                statCell('marginalized', t('marginalizedTag'), statsShown.health?.marginalized ?? 0),
                statCell('archived', t('stArchived'), statsShown.health?.archived ?? 0),
                statCell('pending', t('stPendingReview'), statsShown.health?.pendingReview ?? 0),
                statCell('strength', t('statsAvgStrength'), statsShown.health?.avgStrength ?? 0)),
              h('div', { className: 'dshm-subhead' }, t('statsStale')),
              (!Array.isArray(statsShown.stale) || statsShown.stale.length === 0)
                ? h(Empty, null, t('statsStaleEmpty'))
                : h('div', { style: S.list }, (statsShown.stale || []).map((row) => h('div', {
                  key: row.id,
                  style: { ...S.item, display: 'flex', alignItems: 'center', gap: 10 },
                },
                h('div', { style: { minWidth: 0, flex: 1 } },
                  h('div', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, row.title || row.id),
                  h('div', { style: S.muted },
                    row.daysSinceTouch === 0
                      ? t('statsStaleToday')
                      : t('statsStaleDays').split('{days}').join(String(row.daysSinceTouch)))),
                h(Button, { onClick: () => void archiveStale(row.id), disabled: statsBusy, style: S.ghost }, t('archive'))))))
            : h(Empty, null, t('statsUnavailable'))),

        h(Section, { title: t('statsRatio'), desc: t('statsRatioHint'), icon: GlyphGauge },
          statsShown && statsShown.available !== false
            ? h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' } },
              h('div', { className: 'dshm-stat-v', style: { fontSize: 26 } },
                `${statsShown.ratio?.written ?? 0} : ${statsShown.ratio?.injected ?? 0}`),
              (statsShown.ratio?.written ?? 0) > (statsShown.ratio?.injected ?? 0)
                ? h(Tag, { tone: 'warn' }, t('statsRatioBusy'))
                : null,
              h('span', { style: S.muted },
                t('statsWindow').split('{days}').join(String(statsShown.ratio?.windowDays ?? statsShown.windowDays ?? 30))))
            : h(Empty, null, t('statsUnavailable'))))
    }

    function SettingsPage({ ctx, t, embedded, standalone = false }) {
      const PAGE = SETTINGS_PAGE_INDEX
      const call = useRpc(ctx)
      const sessionId = useCurrentSession(ctx)
      const [state, setState] = React.useState(null)
      const [prompts, setPrompts] = React.useState([])
      const [promptsLoaded, setPromptsLoaded] = React.useState(false)
      const [drafts, setDrafts] = React.useState({})
      const [sessions, setSessions] = React.useState([])
      const [globalFiles, setGlobalFiles] = React.useState([])
      const [globalLoaded, setGlobalLoaded] = React.useState(false)
      const [selected, setSelected] = React.useState([])
      const [curationParent, setCurationParent] = React.useState('')
      const [job, setJob] = React.useState(null)
      const [error, setError] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [vectorOperation, setVectorOperation] = React.useState('')
      const [integrationConfirm, setIntegrationConfirm] = React.useState(null)
      const [integrationBusy, setIntegrationBusy] = React.useState(false)
      const [vectorError, setVectorError] = React.useState('')
      // 每张卡片各自记下载来源；没选过就用目录的默认顺序（第一个已固定的 provider）。
      const [vectorProvider, setVectorProvider] = React.useState({})
      const [runtimeSource, setRuntimeSource] = React.useState('')
      // Polling gives us bytes every 2.5s; this turns consecutive samples into a
      // client-side MB/s fallback when the backend has not produced one yet.
      const progressSpeedRef = React.useRef(new Map())
      // 全局记忆页"查看此记忆"的接力棒：带着 id 切到 MemU 记忆页，墙直接开对应抽屉。
      const [wallFocus, setWallFocus] = React.useState(null)
      // 关系图谱是沉浸式页面：默认解除 980px 宽度锁，用户还能收起左导航腾满宽度。
      const [graphNavHidden, setGraphNavHidden] = React.useState(false)
      // Success messages need their own slot: reusing `error` would paint a good
      // outcome in red and make the next real failure easy to miss.
      const [notice, setNotice] = React.useState('')
      const [configDraft, setConfigDraft] = React.useState(null)
      const [configBusy, setConfigBusy] = React.useState(false)
      const [configNotice, setConfigNotice] = React.useState('')
      const [page, setPage] = React.useState(() => settingsPageFromHash(standalone, standalone ? window.location.hash : ''))
      // 窄屏导航是横向滚动的标签条：切页后把当前标签滚进可视区，
      // 否则点了右侧的页再回来时高亮项停在屏外，看起来像没选中。
      const navListRef = React.useRef(null)
      React.useEffect(() => {
        const list = navListRef.current
        if (!list || list.scrollWidth <= list.clientWidth + 2) return
        const item = list.querySelector('.dshm-nav-item.on')
        if (!item) return
        const left = item.offsetLeft - (list.clientWidth - item.offsetWidth) / 2
        try { list.scrollTo({ left: Math.max(0, left), behavior: 'smooth' }) } catch { list.scrollLeft = Math.max(0, left) }
      }, [page, Boolean(state)])
      const curationKey = JSON.stringify([curationParent, selected, page])
      const curationSelection = React.useRef(null)
      if (curationSelection.current?.key !== curationKey) curationSelection.current = { key: curationKey }
      const curationOwner = curationSelection.current
      const curationPending = React.useRef(false)
      React.useEffect(() => () => { curationSelection.current = null }, [])
      const pendingSettings = React.useRef({})
      // 保存失败的 patch 单独存放：绝不放回 pending（否则 adoptState 每次心跳把
      // 失败值盖到服务端返回值上，永远回滚不了），并驱动一个不自动消失的标记。
      const [failedPatch, setFailedPatch] = React.useState(null)
      // Hook order is a contract: every hook below must run on every render,
      // including the loading branch (`if (!state) return ...` further down).
      // Putting these next to the other state declarations is what keeps the
      // count stable — a hook after that early return is React error #310.
      const [logKind, setLogKind] = React.useState('')
      const [logQueryInput, setLogQueryInput] = React.useState('')
      const [logQuery, setLogQuery] = React.useState('')
      const [logRows, setLogRows] = React.useState([])
      const [logStats, setLogStats] = React.useState(null)
      const [logBusy, setLogBusy] = React.useState(false)
      const [logNotice, setLogNotice] = React.useState('')
      const logLoadSeq = React.useRef(0)
      const loadLogs = React.useCallback(async () => {
        const seq = ++logLoadSeq.current
        setLogBusy(true)
        try {
          const data = await call('getActivityLog', { limit: 300, kind: logKind || undefined, q: logQuery || undefined })
          if (seq !== logLoadSeq.current) return
          setLogRows(Array.isArray(data?.events) ? data.events : [])
          setLogStats(data?.stats || null)
          setLogNotice('')
        } catch (error) { if (seq === logLoadSeq.current) setLogNotice(String(error?.message || error)) } finally { if (seq === logLoadSeq.current) setLogBusy(false) }
      }, [call, logKind, logQuery])
      React.useEffect(() => { if (page === PAGE.logs) void loadLogs() }, [page, loadLogs])
      // ------------------------------------------------ 诊断（2026-11-21）
      // 与活动日志完全分开的一套状态：活动日志讲"记忆发生了什么"，诊断讲"插件自己哪里
      // 坏了"。故障取证需要 stderr 尾巴、目录和修复动作，塞进日志只会把日志淹掉。
      const [diagRows, setDiagRows] = React.useState([])
      const [diagStats, setDiagStats] = React.useState(null)
      const [diagEnv, setDiagEnv] = React.useState(null)
      const [diagReport, setDiagReport] = React.useState(null)
      const [reportFallback, setReportFallback] = React.useState(false)
      const [helpReportText, setHelpReportText] = React.useState('')
      // The page already fetched a bounded, server-redacted snapshot. Invoke
      // native sharing directly in the click gesture, before any asynchronous RPC.
      const reportReady = diagReport?.redacted === true && typeof diagReport.text === 'string' && diagReport.text.length > 0
      const reportName = `dsh-memu-memory-diagnostics-${String(diagReport?.generatedAt || '').replace(/[^0-9T]/g, '') || 'report'}.json`
      const shareFile = React.useMemo(() => {
        if (!reportReady || typeof navigator === 'undefined' || typeof navigator.share !== 'function' || typeof File !== 'function') return null
        try {
          const file = new File([diagReport.text], reportName, { type: 'application/json' })
          return navigator.canShare?.({ files: [file] }) ? file : null
        } catch { return null }
      }, [diagReport, reportReady, reportName])
      const [diagBusy, setDiagBusy] = React.useState(false)
      const [diagNotice, setDiagNotice] = React.useState('')
      const [diagLevel, setDiagLevel] = React.useState('')
      const [diagQueryInput, setDiagQueryInput] = React.useState('')
      const appliedDiagFilter = React.useRef({ level: '', q: '' })
      const [helpStep, setHelpStep] = React.useState('helpStep1')
      const diagRequest = React.useRef(0)
      // 启动提醒：只在主页弹一次；确认后写进服务端的 acknowledged.json，之后的"新"按
      // 累积次数判断，所以同一问题不会每次开机都弹。
      const [startupAlerts, setStartupAlerts] = React.useState([])
      // The report and environment are independent of the record filters. Replacing
      // their results must not trigger another check or overwrite a repair receipt.
      const loadDiagnostics = React.useCallback(async ({ recordsOnly = false, withCheck = true } = {}) => {
        const request = ++diagRequest.current
        const { level, q } = appliedDiagFilter.current
        setDiagBusy(true)
        try {
          const pending = [call('getDiagnostics', { limit: 100, level: level || undefined, q: q || undefined })]
          if (!recordsOnly) {
            pending.push(call('getDiagnosticReport', { limit: 100 }))
            if (withCheck) pending.push(call('runEnvironmentCheck', {}))
          }
          const results = await Promise.allSettled(pending)
          if (request !== diagRequest.current) return
          const data = results[0].value
          setDiagRows(Array.isArray(data?.items) ? data.items : [])
          setDiagStats(data?.stats || null)
          if (!recordsOnly) {
            setDiagReport(results[1].value?.redacted === true ? results[1].value : null)
            setReportFallback(false)
            if (withCheck) setDiagEnv(results[2].value || null)
          }
          setDiagNotice(results.filter(result => result.status === 'rejected').map(result => String(result.reason?.message || result.reason)).join('; '))
        } catch (error) { if (request === diagRequest.current) setDiagNotice(String(error?.message || error)) }
        finally { if (request === diagRequest.current) setDiagBusy(false) }
      }, [call])
      const filterDiagnostics = (level, q) => {
        if (diagBusy) return
        setDiagLevel(level)
        appliedDiagFilter.current = { level, q }
        void loadDiagnostics({ recordsOnly: true })
      }
      React.useEffect(() => {
        if (page !== PAGE.diagnostics) return undefined
        void loadDiagnostics()
        return () => { diagRequest.current++ }
      }, [loadDiagnostics, page])
      const runRepair = React.useCallback(async (actions) => {
        if (!Array.isArray(actions) || !actions.length) return
        setDiagBusy(true)
        try {
          const outcome = await call('repairEnvironment', { actions, confirmed: true })
          const failed = (outcome?.results || []).filter(result => !result.ok)
          const message = failed.length
            ? `${t('diagRepairFailedMsg')}: ${failed.map(result => `${result.action} ${result.detail}`).join('; ')}`
            : t('diagRepairDone')
          setDiagEnv(outcome?.after || null)
          await loadDiagnostics({ withCheck: !outcome?.after })
          setDiagNotice(message)
        } catch (error) { setDiagNotice(String(error?.message || error)) } finally { setDiagBusy(false) }
      }, [call, loadDiagnostics, t])
      React.useEffect(() => {
        let alive = true
        void (async () => {
          try {
            const data = await call('getDiagnosticAlerts', {})
            if (alive) setStartupAlerts(Array.isArray(data?.alerts) ? data.alerts : [])
          } catch {}
        })()
        return () => { alive = false }
      }, [call])
      const dismissAlerts = async (openDiagnostics) => {
        const keys = startupAlerts.map(alert => alert.key).filter(Boolean)
        setStartupAlerts([])
        try { await call('acknowledgeDiagnostics', { keys }) } catch {}
        if (openDiagnostics) setPage(PAGE.diagnostics)
      }
      const settingsTimer = React.useRef(null)
      const saveChain = React.useRef(Promise.resolve())
      const [resetArmed, setResetArmed] = React.useState(false)
      const [actionArmed, setActionArmed] = React.useState('')
      const confirmAction = key => {
        if (actionArmed !== key) { setActionArmed(key); return false }
        setActionArmed('')
        return true
      }
      const actionLabel = (key, label) => actionArmed === key ? t('confirmAction') : label
      React.useEffect(() => {
        if (!error && !notice && !configNotice) return undefined
        const timer = setTimeout(() => { setError(''); setNotice(''); setConfigNotice('') }, 2600)
        return () => clearTimeout(timer)
      }, [error, notice, configNotice])
      const [folders, setFolders] = React.useState([])
      const [foldersLoaded, setFoldersLoaded] = React.useState(false)
      const [folderBusy, setFolderBusy] = React.useState('')
      const [expandedFolders, setExpandedFolders] = React.useState(() => new Set())
      const [folderSessions, setFolderSessions] = React.useState({})
      const [newLibName, setNewLibName] = React.useState('')
      const [entryLibraryId] = React.useState(() => standalone ? new URLSearchParams(window.location.search).get('libraryId') || '' : '')
      const [browseLibId, setBrowseLibId] = React.useState(entryLibraryId)
      const reviewsRequest = React.useRef(0)
      const statsRequest = React.useRef(0)
      const [browseBusy, setBrowseBusy] = React.useState(false)
      // 'active' | 'archived'. Archiving used to be a one-way door in the UI: the entry
      // stayed in the same list with a different tag, so the mess you were trying to
      // tidy up never actually left. Two lists, and only the archived one offers delete.
      const [browseView, setBrowseView] = React.useState('active')
      const [browseQuery, setBrowseQuery] = React.useState('')
      const [browseDomain, setBrowseDomain] = React.useState('')
      const browseSearch = useDebouncedValue(browseQuery.trim())
      const browsePager = useMemoryPages({ call, method: 'browseLibrary', rowsKey: 'files', nextLimit: 120,
        enabled: page === PAGE.browser && !!browseLibId && browseQuery.trim() === browseSearch,
        payload: { libraryId: browseLibId, query: browseSearch || undefined,
          domain: browseDomain || undefined, status: memoryPoolStatus(browseView) },
        refreshKey: `${state?.revision ?? ''}:${state?.stamp ?? ''}` })
      const browseFiles = browsePager.data.files || []
      const browseSource = browsePager.data.source || ''
      // Permanent deletion is two clicks, and only for the row that was armed.
      const [deleteArmed, setDeleteArmed] = React.useState('')
      React.useEffect(() => {
        if (!actionArmed && !deleteArmed) return undefined
        const timer = setTimeout(() => { setActionArmed(''); setDeleteArmed('') }, 2500)
        return () => clearTimeout(timer)
      }, [actionArmed, deleteArmed])
      // A memory with a date is the common case for a real plan ("明天考试"), so the
      // create form asks for it up front instead of leaving the field to the RPC.
      const [newMem, setNewMem] = React.useState({ title: '', content: '', layer: 'long_term', salientDate: '' })
      const [reviews, setReviews] = React.useState([])
      const [reviewDrafts, setReviewDrafts] = React.useState({})
      const [versionInfo, setVersionInfo] = React.useState(null)
      const [versionBusy, setVersionBusy] = React.useState(false)
      const [backups, setBackups] = React.useState([])
      const [backupsLoaded, setBackupsLoaded] = React.useState(false)
      const [engineSizes, setEngineSizes] = React.useState({})
      const [legacyRuntime, setLegacyRuntime] = React.useState(null)
      const [legacyRuntimeToken, setLegacyRuntimeToken] = React.useState('')
      const [legacyRuntimeModalOpen, setLegacyRuntimeModalOpen] = React.useState(false)
      const [promptPage, setPromptPage] = React.useState('general')
      const [promptScope, setPromptScope] = React.useState('private')
      const [promptDomains, setPromptDomains] = React.useState([])
      const [newDomainId, setNewDomainId] = React.useState('')
      // Statistics page: one library at a time, fetched on demand (it reads the
      // whole index for the scatter, so it is not part of the first paint).
      const [statsLibId, setStatsLibId] = React.useState('')
      const [statsData, setStatsData] = React.useState(null)
      const [statsBusy, setStatsBusy] = React.useState(false)
      // Which snapshot the painted settings belong to (task E). Refetched only when
      // the marker moves, so a write made in another window lands within one beat.
      const markerRef = React.useRef(null)
      // 整理 fork 的宿主模型目录（listForkModelOptions）：切到 host/custom 时懒加载一次并
      // 缓存。失败只置 error 状态，相关行降级为手填输入——用户不被卡死。
      const [forkCatalog, setForkCatalog] = React.useState(null)
      const [forkCatalogState, setForkCatalogState] = React.useState('idle')
      // custom 模式的 key 草稿：密码框只养草稿，留空或删光都不覆盖已存的 key
      //（后端 updateSettings 对空串的语义是「清空」，所以 UI 只在有输入时才写）。
      const [forkKeyDraft, setForkKeyDraft] = React.useState('')
      const [forkDiscoverBusy, setForkDiscoverBusy] = React.useState(false)
      const [forkDiscoverNote, setForkDiscoverNote] = React.useState('')
      React.useEffect(() => {
        if (!forkDiscoverNote) return undefined
        const timer = setTimeout(() => setForkDiscoverNote(''), 2600)
        return () => clearTimeout(timer)
      }, [forkDiscoverNote])
      const [forkDiscoverModels, setForkDiscoverModels] = React.useState(null)
      const forkCatalogLoadingRef = React.useRef(false)

      const adoptState = (value) => {
        setState({ ...value, settings: { ...value?.settings, ...pendingSettings.current } })
        markerRef.current = sidebarMarker(value)
        setLegacyRuntime(value?.legacyRuntime || null)
        setBrowseLibId((prev) => prev || value?.libraries?.[0]?.id || '')
        if (value?.memuConfig) {
          setConfigDraft((prev) => prev || {
            provider: value.memuConfig.provider || 'openai',
            model: value.memuConfig.model || '',
            baseUrl: value.memuConfig.baseUrl || '',
            apiKey: '',
          })
        }
      }

      // The first paint only needs settings, libraries, and engine status. Loading
      // prompts, global files, sessions, reviews, and job history here is what made
      // opening MemU settings feel stuck: five RPCs, two of them full scans.
      const refreshSeqRef = React.useRef(0)
      const refresh = React.useCallback(async () => {
        const seq = ++refreshSeqRef.current
        try {
          const next = await call('getSettingsState', {})
          if (seq !== refreshSeqRef.current) return true
          adoptState(next)
          return true
        } catch (e) {
          setError(String(e?.message || e))
          return false
        }
      }, [call])
      const flushSettings = React.useCallback(() => {
        clearTimeout(settingsTimer.current)
        const patch = pendingSettings.current
        if (!Object.keys(patch).length) return saveChain.current
        pendingSettings.current = {}
        saveChain.current = saveChain.current.catch(() => {}).then(async () => {
          let error
          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              await call('setSettings', { patch })
              // 成功保存的键从失败暂存里剔除：残留 failedPatch 不会在之后「重试保存」时把旧非法值写回。
              setFailedPatch(prev => {
                if (!prev) return null
                const next = { ...prev }
                for (const key of Object.keys(patch)) delete next[key]
                return Object.keys(next).length ? next : null
              })
              broadcastMemoryWrite('settings')
              return
            } catch (failure) { error = failure }
          }
          setFailedPatch(prev => ({ ...(prev || {}), ...patch }))
          console.warn('dsh-memu-memory: settings save failed after retry')
          setError(String(error?.message || error))
          void refresh()
        })
        return saveChain.current
      }, [call, refresh])
      React.useEffect(() => {
        const flush = () => { void flushSettings() }
        window.addEventListener?.('pagehide', flush)
        return () => { window.removeEventListener?.('pagehide', flush); clearTimeout(settingsTimer.current); flush() }
      }, [flushSettings])
      // 宿主模型目录懒加载：切到 host/custom 时拉一次，缓存在组件状态里，之后不再重复
      // 拉取。目录不可用时降级为手动填写，保持设置页可用。
      const loadForkCatalog = React.useCallback(async () => {
        if (forkCatalogLoadingRef.current) return
        forkCatalogLoadingRef.current = true
        setForkCatalogState('loading')
        try {
          setForkCatalog(await call('listForkModelOptions', {}))
          setForkCatalogState('loaded')
        } catch {
          setForkCatalog(null)
          setForkCatalogState('error')
        } finally {
          forkCatalogLoadingRef.current = false
        }
      }, [call])
      React.useEffect(() => {
        if (!standalone) return undefined
        const sync = () => {
          const index = SETTINGS_PAGES.indexOf(String(window.location.hash || '').replace(/^#\/settings\//, ''))
          if (index >= 0) setPage(index)
        }
        window.addEventListener('hashchange', sync)
        return () => window.removeEventListener('hashchange', sync)
      }, [standalone])
      React.useEffect(() => {
        if (standalone) {
          window.history.replaceState(null, '', '#/settings/' + SETTINGS_PAGES[page])
          window.dispatchEvent?.(new Event('dsh-memu-memory:navigation'))
        }
      }, [standalone, page])
      React.useEffect(() => {
        if (!resetArmed) return undefined
        const timer = setTimeout(() => setResetArmed(false), 2500)
        return () => clearTimeout(timer)
      }, [resetArmed])

      const refreshEngine = React.useCallback(async () => {
        try {
          const engine = await call('getEngine', {})
          setState((prev) => (prev ? { ...prev, engine } : prev))
        } catch {}
      }, [call])

      const loadPrompts = React.useCallback(async () => {
        try {
          const res = await call('getPrompts', {})
          const list = res?.prompts || []
          setPrompts(list)
          setPromptDomains(res?.domains || [])
          setDrafts((prev) => {
            const next = { ...prev }
            for (const p of list) if (next[p.key] === undefined) next[p.key] = p.text
            return next
          })
          setPromptsLoaded(true)
        } catch (e) { setError(String(e?.message || e)) }
      }, [call])

      const loadSessions = React.useCallback(async () => {
        try {
          const res = await call('listSessions', { limit: 80 })
          setSessions(res?.sessions || [])
        } catch (e) { setError(String(e?.message || e)) }
      }, [call])

      const loadGlobal = React.useCallback(async () => {
        try {
          const res = await call('listGlobal', {})
          setGlobalFiles(res?.files || [])
          setGlobalLoaded(true)
        } catch (e) { setError(String(e?.message || e)) }
      }, [call])

      // Two queues: the global curator's and the currently browsed library's. They
      // are shown in one list because "something needs a human decision" is one job,
      // and each row says which library it came from.
      const loadReviews = React.useCallback(async () => {
        const requestId = ++reviewsRequest.current
        try {
          const [globalQueue, privateQueue] = await Promise.all([
            call('listReviews', sessionId ? { sessionId } : {}),
            browseLibId
              ? call('listReviews', { libraryId: browseLibId })
              : Promise.resolve({ items: [] }),
          ])
          if (requestId !== reviewsRequest.current) return
          setReviews([...(privateQueue?.items || []), ...(globalQueue?.items || [])])
        } catch (e) { if (requestId === reviewsRequest.current) setError(String(e?.message || e)) }
      }, [call, browseLibId, sessionId])
      React.useEffect(() => { setReviews([]) }, [sessionId])

      const loadFolders = React.useCallback(async () => {
        try {
          const res = await call('listFolders', {})
          setFolders(res?.folders || [])
          setFoldersLoaded(true)
        } catch (e) { setError(String(e?.message || e)) }
      }, [call])

      const loadStatsFor = React.useCallback(async (libraryId) => {
        const requestId = ++statsRequest.current
        if (!libraryId) { setStatsData(null); return }
        setStatsBusy(true)
        try {
          const next = await call('getStats', { libraryId, days: 30 })
          if (requestId === statsRequest.current) setStatsData(next && typeof next === 'object' ? { ...next, libraryId } : next)
        } catch (e) {
          if (requestId === statsRequest.current) {
            setError(String(e?.message || e))
            setStatsData(null)
          }
        } finally { if (requestId === statsRequest.current) setStatsBusy(false) }
      }, [call])

      const loadFolderSessions = React.useCallback(async (scopeKey) => {
        try {
          const res = await call('listFolderSessions', { scopeKey })
          setFolderSessions((prev) => ({ ...prev, [scopeKey]: res?.sessions || [] }))
        } catch (e) { setError(String(e?.message || e)) }
      }, [call])

      const loadVersions = React.useCallback(async (force = false) => {        setVersionBusy(true)
        try {
          setVersionInfo(await call('listVersions', { force }))
        } catch (e) {
          setVersionInfo({ ok: false, versions: [], errors: [String(e?.message || e)] })
        } finally { setVersionBusy(false) }
      }, [call])

      React.useEffect(() => { void refresh() }, [refresh])
      // Changes made in the standalone WebUI arrive on the shared channel; refetch
      // so a switch the user just flipped there is not shown as stale here.
      React.useEffect(() => {
        const onWrite = () => { void refresh() }
        memoryWriteListeners.add(onWrite)
        return () => { memoryWriteListeners.delete(onWrite) }
      }, [refresh])
      // Writes we cannot hear about over the channel — a tool call, a curator job,
      // another host process — land through the on-disk half of the marker.
      const vectorWorking = !!vectorOperation || ['downloading', 'verifying', 'installing'].includes(state?.localVector?.runtime?.status || '') || Object.values(state?.localVector?.installations || {}).some(item => ['downloading', 'verifying'].includes(item.status)) || ['preparing', 'prepared', 'syncing', 'switching'].includes(state?.localVector?.vector?.pending?.status)
      useMemoryBeat({ call, markerRef, onBeat: refresh, force: vectorWorking })
      // 引擎体积与可安装版本只在总览页的引擎卡消费：首屏（记忆墙）不为它们
      // 多发两个 RPC——宿主桥接可能串行处理请求，慢一个就拖住整页首帧。
      // 体积要遍历旧版引擎目录，打开总览页后再问；安装完成后版本号变化会重问。
      React.useEffect(() => {
        if (page !== PAGE.overview) return undefined
        let alive = true
        void (async () => {
          try {
            const res = await call('getEngineSizes', {})
            if (alive && res?.sizes) setEngineSizes(res.sizes)
          } catch {}
        })()
        return () => { alive = false }
      }, [call, page, state?.engine?.currentVersion])
      // Ask once on open, in the background: the page paints from cached state and
      // the version card fills in when the available-version query completes.
      React.useEffect(() => { if (page === PAGE.overview) void loadVersions(false) }, [page, loadVersions])
      React.useEffect(() => {
        if (state?.engine?.status !== 'installing') return undefined
        const id = setInterval(() => { void refreshEngine() }, 1200)
        return () => clearInterval(id)
      }, [state?.engine?.status, refreshEngine])
      React.useEffect(() => {
        if (page === PAGE.folders && !foldersLoaded) void loadFolders()
        else if (page === PAGE.prompts && !promptsLoaded) void loadPrompts()
        else if (page === PAGE.global) {
          if (!globalLoaded) void loadGlobal()
          void loadSessions()
          void loadReviews()
        }
      }, [page, foldersLoaded, promptsLoaded, globalLoaded, loadFolders, loadPrompts, loadGlobal, loadSessions, loadReviews])
      // host 需要 provider/model 枚举，custom 需要 customAvailable/discoveryAvailable
      // 能力位——三态不在 inherit 时目录才值得拉（一次，之后吃缓存）。设置页还要给
      // "复核模型"提供同一份目录，所以在设置页也拉一次（仍然只拉一次）。
      React.useEffect(() => {
        const mode = state?.settings?.consolidationModelMode || 'inherit'
        if (mode !== 'host' && mode !== 'custom' && page !== PAGE.settings) return
        if (forkCatalogState === 'idle') void loadForkCatalog()
      }, [page, state?.settings?.consolidationModelMode, forkCatalogState, loadForkCatalog])
      // Statistics are per library and read the whole index for the scatter, so they
      // load only when that page is open. Every settings refresh (a heartbeat heard a
      // write) re-reads them, which is what keeps the page honest.
      React.useEffect(() => {
        if (page !== PAGE.stats) return
        const target = statsLibId || state?.libraries?.[0]?.id || ''
        if (!target) return
        if (target !== statsLibId) { setStatsLibId(target); return }
        void loadStatsFor(target)
      }, [page, statsLibId, (state?.libraries || []).map((l) => l.id).join(','), loadStatsFor])
      React.useEffect(() => {
        if (job?.status !== 'running') return undefined
        const id = setInterval(async () => {
          try {
            const next = await call('jobStatus', { jobId: job.id })
            if (next) setJob(next)
            if (next && next.status !== 'running') {
              await refresh()
              await loadGlobal()
            }
          } catch {}
        }, 2000)
        return () => clearInterval(id)
      }, [job?.status, job?.id, call, refresh, loadGlobal])
      // Cross-window sync. Another window, or the sidebar itself, can flip a session's
      // scopes while this panel sits open, and a stale list reads as "my change did
      // nothing". Poll only the folders that are actually expanded; a global timer
      // would re-read every folder on the machine forever.
      const expandedKey = Array.from(expandedFolders).sort().join('|')
      React.useEffect(() => {
        if (page !== PAGE.folders || !expandedKey) return undefined
        const keys = expandedKey.split('|')
        let alive = true
        const id = setInterval(() => {
          if (!alive) return
          // Sequential on purpose: one folder at a time keeps a slow disk from
          // turning five folders into a burst of parallel scans.
          void (async () => {
            for (const key of keys) {
              if (!alive) return
              await loadFolderSessions(key)
            }
          })()
        }, 5000)
        return () => { alive = false; clearInterval(id) }
      }, [page, expandedKey, loadFolderSessions])

      // Defaults live on the server (state.js DEFAULT_SETTINGS): the page asks for
      // them rather than carrying a second copy that would drift from the code.
      const loadBackups = React.useCallback(async () => {
        try {
          const res = await call('listBackups', {})
          setBackups(res?.backups || [])
        } catch (e) { setError(String(e?.message || e)) }
      }, [call])
      // Declared after loadBackups: an effect that depends on it must live below
      // its declaration, or the first render hits the temporal dead zone.
      React.useEffect(() => {
        // Backups are only shown on the overview page; load them once, lazily.
        if (page !== 0 || backupsLoaded) return
        setBackupsLoaded(true)
        void loadBackups()
      }, [page, backupsLoaded, loadBackups])
      const startSelectedCuration = async () => {
        if (curationSelection.current !== curationOwner || curationPending.current) return
        const parent = sessions.find((s) => s.id === curationParent && s.live)?.id
        if (!parent) { setError(t('curationExecutorPick')); return }
        const sessionIds = [...selected]
        if (sessionIds.length === 0) return
        curationPending.current = true
        setBusy(true)
        try {
          const created = await call('generateGlobal', { sessionId: parent, sessionIds })
          if (curationSelection.current !== curationOwner) return
          setJob(created)
          setSelected([])
          await refresh()
        } catch (e) {
          if (curationSelection.current === curationOwner) setError(String(e?.message || e))
        } finally { curationPending.current = false; setBusy(false) }
      }
      const setSetting = (key, value) => {
        setState((prev) => prev ? { ...prev, settings: { ...prev.settings, [key]: value } } : prev)
        setFailedPatch(prev => {
          if (!prev || !(key in prev)) return prev
          const next = { ...prev }; delete next[key]
          return Object.keys(next).length ? next : null
        })
        pendingSettings.current = { ...pendingSettings.current, [key]: value }
        clearTimeout(settingsTimer.current)
        settingsTimer.current = setTimeout(() => { void flushSettings() }, 250)
      }
      // 卡片回调必须引用稳定，否则 React.memo 在每次父渲染时都会失效。动作实现
      // ref 保存当前渲染闭包中的 call / browseLibId，向组件提供稳定的转发器。
      const cardActionsRef = React.useRef({})
      const cardSave = React.useCallback((id, patch) => cardActionsRef.current.save(id, patch), [])
      const cardArchive = React.useCallback((id) => cardActionsRef.current.archive(id), [])
      const cardResolve = React.useCallback((id, kind) => cardActionsRef.current.resolve(id, kind), [])
      const cardLoadFull = React.useCallback((file) => cardActionsRef.current.loadFull(file), [])

      if (!state) return h('div', { style: S.page }, error || t('loading'))

      const {
        engine, engineVersions, settings, memoryBackend, latestVersions, memuConfig, localVector,
        vectorBusy, vectorCanSwitch, vectorTarget, vectorForceRebuild, vectorNeedsRebuild,
        runtimeState, runtimeSources, chosenRuntimeSource,
        vectorSource, isLocalEmbed, draft, engineStatusText,
      } = deriveSettingsPageView({ state, versionInfo, runtimeSource, busy, vectorOperation, configDraft, t })
      const settingsActions = createSettingsPageActions({
        call, t, setError, setNotice, setBusy, confirmAction, actionLabel, refresh, broadcastMemoryWrite,
        setPromptDomains, setNewDomainId, setPromptPage, promptPage, newDomainId, loadPrompts,
        setExpandedFolders, expandedFolders, loadFolderSessions, setResetArmed, resetArmed, flushSettings,
        refreshEngine, engine, setState, setLegacyRuntimeToken, setLegacyRuntime, setLegacyRuntimeModalOpen,
        legacyRuntime, legacyRuntimeToken, setBackups, drafts, setDrafts, loadBackups, state, forkKeyDraft,
        setForkDiscoverBusy, setForkDiscoverNote, setForkDiscoverModels, setSetting, setConfigNotice,
        newLibName, setNewLibName, setFolders, setFolderBusy, setBrowseLibId, browseLibId, browsePager,
        setPage, browserPage: PAGE.browser, setDeleteArmed, busy, setBrowseBusy, browseBusy, newMem, setNewMem,
        notifyMemoryWrite, sessionId, reviewDrafts, loadReviews, setGlobalFiles, setGlobalLoaded,
        setConfigDraft, draft, isLocalEmbed, memuConfig, vectorSource, setConfigBusy, setVectorOperation,
        setVectorError, vectorCanSwitch, vectorTarget, vectorForceRebuild, vectorNeedsRebuild,
        chosenRuntimeSource, setIntegrationBusy, setIntegrationConfirm,
        integrationBusy, adoptState, failedPatch, setFailedPatch, pendingSettings,
      })
      const {
        addDomainPage, removeDomainPage, toggleFolder, setSessionSwitch, resetSettingsNow, applyRpProfileNow,
        setupEngine, switchEngine, pruneVersions, removeVersion, reviewLegacyRuntime, deleteLegacyRuntime, keepLegacyRuntime,
        openLegacyRuntimeModal, restoreBackup, deleteBackupNow, savePrompt, resetPrompt, resetAllPrompts,
        discoverConsolidationModels, setBackend, createLibrary, setFolderPolicy, archiveLibrary,
        restoreLibraryNow, deleteLibraryNow, openBrowser, openBrowserFromLibrary, consolidateButton,
        addMemory, restoreMemory, deleteMemoryForever, resolveReview, undoAbsorb, removeGlobalLink,
        setGlobalStatus, deleteGlobalEntry, exportLibraryNow, importLibraryNow, setConfig, saveConfig,
        testConfig, clearKey, setEmbedSource, managedVectorDownload, managedVectorSelect, managedVectorSwitch,
        managedVectorAutoRebuild,
        managedVectorRollback, managedVectorRuntimeInstall, controlRuntime, retryFailedPatch,
        discardFailedPatch,
      } = settingsActions
      cardActionsRef.current = settingsActions.cardActions


      const legacyRuntimeModal = legacyRuntimeModalOpen
        ? h(LegacyRuntimeModal, {
          status: legacyRuntime, token: legacyRuntimeToken, busy, error, t,
          onKeep: keepLegacyRuntime,
          onClose: keepLegacyRuntime,
          onReview: reviewLegacyRuntime,
          onDelete: deleteLegacyRuntime,
        })
        : null

      const engineBlock = h(SettingsEngineSection, {
        t, engine, busy, setupEngine, refresh, engineStatusText, switchEngine, actionLabel,
        engineSizes, engineVersions, versionInfo, versionBusy, loadVersions, latestVersions,
        backups, backupsLoaded, loadBackups, pruneVersions, restoreBackup, deleteBackupNow,
        legacyRuntime, openLegacyRuntimeModal, removeVersion,
      })

      const connectionBlock = h(SettingsConnectionSection, {
        t, memoryBackend, configBusy, setBackend, vectorSource, busy, setEmbedSource, isLocalEmbed,
        memuConfig, draft, setConfig, configNotice, saveConfig, testConfig, clearKey,
        vectorOperation, localVector, vectorBusy, vectorCanSwitch, vectorTarget, vectorNeedsRebuild,
        managedVectorSwitch, managedVectorAutoRebuild, managedVectorRollback,
        actionLabel, vectorError, runtimeState, runtimeSources, chosenRuntimeSource, setRuntimeSource,
        setActionArmed, managedVectorRuntimeInstall, controlRuntime, vectorProvider, setVectorProvider,
        managedVectorDownload, managedVectorSelect, progressSpeedRef,
      })

      const settingsBlock = h(SettingsSettingsSection, {
        t, settings, forkCatalog, forkCatalogState, forkKeyDraft, setForkKeyDraft,
        forkDiscoverBusy, forkDiscoverNote, forkDiscoverModels, discoverConsolidationModels,
        setSetting, resetSettingsNow, busy, resetArmed, state, integrationBusy, setIntegrationConfirm,
        applyRpProfileNow, actionLabel,
      })

      const librariesBlock = h(SettingsLibrariesSection, {
        mode: 'libraries',
        t, call, standalone, currentPage: page, librariesPage: PAGE.libraries, state, busy,
        newLibName, setNewLibName, createLibrary, refresh, consolidateButton,
        openBrowserFromLibrary, archiveLibrary, restoreLibraryNow, deleteLibraryNow, actionLabel,
      })

      const globalBlock = h(SettingsGlobalPromptsSection, {
        mode: 'global',
        t, globalFiles, busy, undoAbsorb, setGlobalStatus, deleteGlobalEntry, removeGlobalLink,
        setWallFocus, setPage, memoriesPage: PAGE.memories, actionLabel,
        reviews, loadReviews, resolveReview, reviewDrafts, setReviewDrafts,
        startSelectedCuration, selected, sessions, curationParent, curationSelection, setCurationParent,
        setSelected, job, settings, setSetting,
      })

      const promptsBlock = h(SettingsGlobalPromptsSection, {
        mode: 'prompts',
        t, prompts, promptScope, setPromptScope, promptPage, setPromptPage, promptDomains,
        newDomainId, setNewDomainId, addDomainPage, removeDomainPage, busy, actionLabel,
        actionArmed, drafts, setDrafts, savePrompt, resetPrompt, resetAllPrompts,
      })

      const browserBlock = h(SettingsBrowserSection, {
        t, state, busy, browseLibId, setBrowseLibId, browseQuery, setBrowseQuery, browseDomain,
        setBrowseDomain, browseView, setBrowseView, browsePager, browseFiles, browseSource,
        newMem, setNewMem, addMemory, consolidateButton, importLibraryNow, exportLibraryNow,
        openBrowser, browseBusy, deleteArmed, setDeleteArmed, restoreMemory, deleteMemoryForever,
        cardSave, cardArchive, cardResolve, cardLoadFull, standalone, setPage,
        browserPage: PAGE.browser, graphPage: PAGE.graph, openWebUiPage,
      })

      const foldersBlock = h(SettingsFoldersSection, {
        t, folders, foldersLoaded, folderBusy, expandedFolders, folderSessions,
        loadFolders, setFolderPolicy, toggleFolder, setSessionSwitch, busy,
      })

      const statsBlock = h(SettingsStatsSection, {
        t, state, statsLibId, setStatsLibId, statsBusy, setStatsBusy, loadStatsFor, statsData,
        call, notifyMemoryWrite, setError,
      })

      const copyText = settingsCopyText
      const pageDefs = createSettingsPageDefs(t)
      const memoriesBlock = h(SettingsEntityMergeReviewPanelPage, {
        t, state, call, entryLibraryId, browseLibId, localVector, wallFocus, setNotice,
        setBrowseLibId, setPage, browserPage: PAGE.browser, globalPage: PAGE.global,
        openBrowser, librariesPage: PAGE.libraries, helpPage: PAGE.help,
      })
      const graphBlock = h(SettingsGraphSection, {
        t, standalone, call, state, browseLibId, graphNavHidden, setGraphNavHidden,
        openGraphStudioLabel: t('openGraphStudio'),
      })
      // 词典页：sourceMemoryId →「来源记忆 ↗」复用全局记忆页的 wallFocus 接力棒，
      // 跳到 MemU 记忆页并直接打开对应条目的抽屉。
      const lexiconBlock = h(LexiconPanel, {
        call,
        libraries: state.libraries || [],
        t,
        sessionId,
        onFocusMemory: (term) => {
          setWallFocus({ id: term.id, libraryId: term.libraryId || null, title: term.title || term.id, at: Date.now() })
          setPage(PAGE.memories)
        },
      })

      // 帮助页：快速开始、功能说明、常见问题与反馈入口。
      // 页面跳转复用 setPage；诊断统一取服务端脱敏报告，不在浏览器拼接配置或库名。
      const helpBlock = h(SettingsHelpLogsSection, {
        mode: 'help',
        t, helpStep, setHelpStep, setPage, PAGE, helpReportText, setHelpReportText,
        copyText, call, setNotice, setError,
      })

      const logsBlock = h(SettingsHelpLogsSection, {
        mode: 'logs',
        t, logRows, logKind, setLogKind, logQueryInput, setLogQueryInput, logQuery, setLogQuery,
        logBusy, logStats, logNotice, setLogNotice, copyText, broadcastMemoryWrite, call, loadLogs,
        setBrowseLibId, setPage, browserPage: PAGE.browser, openBrowser,
      })
      // 诊断页。三块拼起来：环境自检（前提项，逐项带修复按钮）、启动提醒（主页也复用
      // 同一份数据）、诊断记录（插件内部错误，不进 WebUI 常规日志）。
      // 这里的 JSX 一律拆成独立变量再组装——嵌套 h() 写到七八层时括号没法数，之前就
      // 在这里写崩过一次语法。
      const diagLevelLabel = (level) => (level === 'error' ? t('diagLevelError')
        : level === 'warn' ? t('diagLevelWarn')
          : level === 'info' ? t('diagLevelInfo') : String(level || ''))
      const diagTone = (level) => (level === 'error' ? 'danger' : level === 'warn' ? 'warn' : undefined)
      const diagMuted = { ...S.muted, marginTop: 4, whiteSpace: 'pre-wrap', wordBreak: 'break-all' }
      const diagLayerNames = { host: t('diagLayerHost'), plugin: t('diagLayerPlugin'), engine: t('diagLayerEngine'), vector: t('diagLayerVector'), state: t('diagLayerState'), rpc: t('diagLayerRpc'), workers: t('diagLayerWorkers') }
      const diagStatusNames = { observed: t('diagStatusObserved'), unknown: t('diagStatusUnknown'), skipped: t('diagStatusSkipped'), 'not-built': t('diagStatusNotBuilt'), absent: t('diagStatusAbsent'), error: t('diagStatusError'), degraded: t('diagStatusDegraded') }
      const diagTechnical = (label, value) => value == null || typeof value === 'object' && !Object.keys(value).length ? null : h('details', { className: 'dshm-diag-details' },
        h('summary', null, label), h('pre', null, typeof value === 'string' ? value : JSON.stringify(value, null, 2)))
      const diagEventDetails = entry => Object.fromEntries(Object.entries(entry).filter(([key]) => key !== 'lastAtMs'))
      const downloadDiagnosticReport = () => {
        if (!reportReady) return
        setReportFallback(true) // A WebView can silently swallow a successful click.
        try {
          const link = document.createElement('a')
          if (!('download' in link)) return
          const url = URL.createObjectURL(new Blob([diagReport.text], { type: 'application/json;charset=utf-8' }))
          try {
            link.href = url
            link.download = reportName
            document.body.appendChild(link)
            link.click()
          } finally { link.remove(); setTimeout(() => URL.revokeObjectURL(url), 30000) }
        } catch { setDiagNotice(t('diagReportFallback')) }
      }
      const shareDiagnosticReport = async () => {
        if (!shareFile || !reportReady) return
        try { await navigator.share({ files: [shareFile] }) }
        catch (error) { if (error?.name !== 'AbortError') setReportFallback(true) }
      }
      const diagButtons = h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
        h(Button, { onClick: () => { void loadDiagnostics() }, disabled: diagBusy }, t('diagRefresh')),
        (diagEnv?.autoRepairs || []).length > 0
          ? h(Button, {
            style: S.ghost,
            disabled: diagBusy,
            onClick: () => { void runRepair(diagEnv.autoRepairs) },
          }, t('diagRepairAll'))
          : null,
        h(Button, { style: S.ghost, disabled: diagBusy || !reportReady, onClick: async () => {
          if (!reportReady) return
          const ok = await copyText(diagReport.text)
          if (!ok) setReportFallback(true)
          setDiagNotice(ok ? t('copied') : t('copyFailed'))
        } }, t('diagCopyAll')),
        shareFile ? h(Button, { onClick: shareDiagnosticReport, disabled: diagBusy }, t('diagReportShare')) : null,
        h(Button, { onClick: downloadDiagnosticReport, disabled: diagBusy || !reportReady }, t('diagReportDownload')),
        h(Button, {
          style: S.ghost,
          onClick: async () => {
            if (!confirmAction('clear-diagnostics')) return
            try {
              await call('clearDiagnostics', { confirmed: true })
              await loadDiagnostics()
            } catch (error) { setDiagNotice(String(error?.message || error)) }
          },
        }, actionLabel('clear-diagnostics', t('diagClear'))))
      const diagRuntime = diagReport?.runtime
      const diagFact = (label, value) => h('div', { key: label }, h('dt', null, label), h('dd', null, value || t('diagStatusUnknown')))
      const diagRuntimeSection = h(Section, { title: t('diagReportTitle'), desc: t('diagReportDesc'), right: diagButtons },
        diagNotice ? h('div', { className: 'dshm-diag-note', role: 'status' }, diagNotice) : null,
        h('p', { className: 'dshm-diag-note' }, t('diagReportPrivacy')),
        reportReady && reportFallback ? renderReportTextArea(t, diagReport.text) : null,
        diagRuntime ? h('dl', { className: 'dshm-diag-facts' },
          diagFact(t('diagReportHost'), diagRuntime.host?.version),
          diagFact(t('diagReportPlugin'), diagRuntime.plugin?.version),
          diagFact(t('diagReportNode'), [diagRuntime.node?.version, diagRuntime.node?.modules].filter(Boolean).join(' / ')),
          diagFact(t('diagReportOs'), [diagRuntime.os?.platform, diagRuntime.os?.arch, diagRuntime.os?.release].filter(Boolean).join(' ')),
          diagFact(t('diagReportSource'), diagRuntime.host?.source),
          diagFact(t('diagReportTime'), diagReport.generatedAt)) : h(Empty, null, diagBusy ? t('diagCheckRunning') : t('diagReportUnavailable')),
        Object.entries(diagReport?.components || {}).map(([key, layer]) => h('article', { key, className: 'dshm-diag-layer', 'data-diag-layer': key },
          h('div', { className: 'dshm-diag-head' },
            h('h3', null, diagLayerNames[key] || key),
            h(Tag, { tone: layer.status === 'error' ? 'danger' : layer.status === 'degraded' ? 'warn' : undefined }, diagStatusNames[layer.status] || layer.status)),
          layer.code ? h('p', { className: 'dshm-diag-code' }, layer.code) : null,
          layer.error?.message ? h('p', null, layer.error.message) : null,
          layer.action ? h('p', null, `${t('diagHint')}: ${layer.action}`) : null,
          diagTechnical(t('diagReportDetails'), { source: layer.source, evidence: layer.evidence, error: layer.error, retry: layer.retry }))),
        diagTechnical(t('diagReportLimitations'), diagReport?.health?.limitations))
      const diagEnvRow = (entry) => h('div', { key: entry.id, style: S.item },
        h('div', { className: 'dshm-diag-head' },
          h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', minWidth: 0 } },
            h(Tag, { tone: diagTone(entry.level) }, diagLevelLabel(entry.level)),
            h('span', null, entry.title),
            entry.manual && entry.repair ? h(Tag, null, t('diagManual')) : null),
          entry.repair
            ? h(Button, { style: S.ghost, disabled: diagBusy, onClick: () => { if (confirmAction('repair:' + entry.repair)) void runRepair([entry.repair]) } }, actionLabel('repair:' + entry.repair, t('diagRepair')))
            : null),
        entry.detail ? h('div', { style: diagMuted }, entry.detail) : null,
        entry.repair ? h('div', { style: diagMuted }, `${t('diagAction')}: ${entry.repair}`) : null,
        entry.hint ? h('div', { style: diagMuted }, `${t('diagHint')}: ${entry.hint}`) : null)
      const diagEnvList = (diagEnv?.items || []).length
        ? h('div', { style: S.list }, (diagEnv?.items || []).map(diagEnvRow))
        : h(Empty, null, diagBusy ? t('diagCheckRunning') : t('diagNoCheck'))
      const diagEnvSection = h(Section, {
        title: t('diagEnvTitle'),
        desc: t('diagEnvDesc'),
      },
      // 展示已探测到的宿主接口形状，供核对 docs/host-versions.md §13.6。
      state?.hostSurface ? h('div', {
        style: { ...S.muted, marginBottom: 8, fontFamily: 'monospace', fontSize: 12, overflowWrap: 'anywhere' },
        title: t('diagHostSurfaceHint'),
      }, `${t('diagHostSurface')} ${Object.entries(state.hostSurface).map(([key, value]) => `${key}=${value}`).join(' ')}`) : null,
      diagEnvList)
      const diagEventRow = (entry) => h('div', { key: entry.id, style: S.item },
        h('div', { className: 'dshm-diag-head' },
          h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', minWidth: 0 } },
            h(Tag, { tone: diagTone(entry.level) }, diagLevelLabel(entry.level)),
            h(Tag, null, entry.scope),
            h('span', { className: 'dshm-diag-code' }, entry.code),
            Number(entry.count) > 1 ? h('span', { style: S.muted }, `x${entry.count}`) : null,
            h('span', { style: S.muted }, new Date(entry.lastAt || entry.at).toLocaleString())),
          h(Button, {
            style: S.ghost,
            onClick: async () => {
              const ok = await copyText(JSON.stringify(diagEventDetails(entry), null, 2))
              setDiagNotice(ok ? t('copied') : t('copyFailed'))
            },
          }, t('logCopyOne'))),
        h('div', { style: { marginTop: 4, whiteSpace: 'pre-wrap' } }, entry.message),
        h('div', { className: 'dshm-diag-note' }, `${t(entry.level === 'info' ? 'diagReportComponent' : 'diagReportLayer')}: ${diagLayerNames[entry.layer] || entry.layer || entry.scope || '-'}${entry.operation ? ` · ${t('diagReportOperation')}: ${entry.operation}` : ''}`),
        entry.source ? h('div', { className: 'dshm-diag-code' }, `${t('diagReportSource')}: ${entry.source}`) : null,
        entry.correlationId ? h('div', { className: 'dshm-diag-code' }, `${t('diagReportCorrelation')}: ${entry.correlationId}`) : null,
        entry.hint ? h('div', { style: diagMuted }, `${t('diagHint')}: ${entry.hint}`) : null,
        entry.action ? h('div', { className: 'dshm-diag-note' }, `${t('diagHint')}: ${entry.action}`) : null,
        entry.retry && entry.level !== 'info' ? h('div', { className: 'dshm-diag-note' }, `${t('diagReportRetry')}: ${entry.retry.retryable ? t('diagReportRetryAllowed') : t('diagReportRetryManual')}${entry.retry.afterMs != null ? ` · ${t('diagReportRetryAfter')}: ${entry.retry.afterMs}` : ''}`) : null,
        entry.repair
          ? h('div', { style: { marginTop: 6 } },
            h(Button, { style: S.ghost, disabled: diagBusy, onClick: () => { if (confirmAction('repair:' + entry.repair)) void runRepair([entry.repair]) } }, actionLabel('repair:' + entry.repair, `${t('diagRepair')}: ${entry.repair}`)))
          : null,
        diagTechnical(t('diagReportCause'), entry.error),
        diagTechnical(t('diagReportContext'), entry.context),
        diagTechnical(t('diagReportDetails'), diagEventDetails(entry)))
      const diagFilters = h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 10 } },
        h('select', {
          style: S.input,
          'aria-label': t('diagEventsTitle'),
          value: diagLevel,
          disabled: diagBusy,
          onChange: (event) => filterDiagnostics(event.target.value, appliedDiagFilter.current.q),
        },
        h('option', { value: '' }, t('diagAllLevels')),
        h('option', { value: 'error' }, t('diagLevelError')),
        h('option', { value: 'warn' }, t('diagLevelWarn')),
        h('option', { value: 'info' }, t('diagLevelInfo'))),
        h('input', {
          style: S.input,
          value: diagQueryInput,
          placeholder: t('diagSearch'),
          'aria-label': t('diagSearch'),
          onChange: (event) => setDiagQueryInput(event.target.value),
          onKeyDown: (event) => { if (event.key === 'Enter') filterDiagnostics(diagLevel, diagQueryInput) },
        }),
        h(Button, { onClick: () => filterDiagnostics(diagLevel, diagQueryInput), disabled: diagBusy }, t('diagRefresh')),
        diagStats
          ? h('div', { style: S.muted }, `${diagStats.total} · error ${diagStats.counts?.error || 0} / warn ${diagStats.counts?.warn || 0}`)
          : null)
      const diagEventsSection = h(Section, { title: t('diagEventsTitle'), desc: t('diagEventsDesc') },
        diagFilters,
        diagRows.length === 0
          ? h(Empty, null, t('diagEmpty'))
          : h('div', { style: S.list }, diagRows.map(diagEventRow)))
      const diagnosticsBlock = h(React.Fragment, null, diagRuntimeSection, diagEnvSection, diagEventsSection)
      const pageBlocks = [engineBlock, connectionBlock, settingsBlock, foldersBlock, librariesBlock, browserBlock, globalBlock, promptsBlock, statsBlock, memoriesBlock, graphBlock, logsBlock, lexiconBlock, helpBlock, diagnosticsBlock]

      return settingsPageShell({
        t, embedded, standalone, page, setPage, pageDefs, pageBlocks, graphNavHidden, setGraphNavHidden,
        navListRef, engineStatusText, recommendedVersion: engine.recommendedVersion,
        legacyRuntimeModal, integrationConfirm, integrationBusy, setIntegrationConfirm,
        confirmIntegration: settingsActions.confirmIntegration, notice, error, failedPatch,
        retryFailedPatch, discardFailedPatch, startupAlerts, dismissAlerts,
      })
    }

    // 整理提醒：跨会话（不按当前对话过滤），放在记忆设置卡之下、整理记录之上。
    // 默认收起只显示最新一条（有失败优先失败），点头部展开成失败/成功两列（各最新 6 条）。
    // 失败列带"清除失败记录"：只删 consolidate 且 ok=false 的日志行，成功流水不动。
    function ConsolidationAlerts({ feed, t, onJump, onClear }) {
      const [open, setOpen] = React.useState(false)
      if (!feed) return null
      const failures = Array.isArray(feed.failures) ? feed.failures : []
      const successes = Array.isArray(feed.successes) ? feed.successes : []
      if (failures.length === 0 && successes.length === 0) return null
      const shortId = (id) => String(id || '').slice(-8)
      const label = (row) => row.sessionTitle || shortId(row.sessionId)
      const when = (row) => {
        try { return new Date(row.at).toLocaleString([], { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) } catch { return row.at }
      }
      const rowEl = (row, tone) => h('div', { key: row.id, className: 'dshm-consolidation-row' },
        h('div', { className: 'dshm-consolidation-identity' },
          h(Tag, { tone: tone === 'fail' ? 'warn' : undefined }, tone === 'fail' ? t('consolidateFailed') : t('consolidateDone')),
          h('span', { className: 'dshm-consolidation-label', title: label(row) }, label(row))),
        h('div', { className: 'dshm-consolidation-meta' },
          h('span', { className: 'dshm-consolidation-time' }, when(row)),
          tone === 'fail' ? h(Button, {
            style: S.ghost,
            title: t('consolidateJumpHint'),
            onClick: () => onJump(row),
          }, '↗') : null),
        tone === 'fail' && row.message
          ? h('div', { className: 'dshm-consolidation-message', title: row.message }, row.message)
          : null)
      const column = (title, rows, tone) => h('div', { className: 'dshm-consolidation-column' },
        h('div', { className: 'dshm-consolidation-column-head' },
          h('span', { className: tone === 'fail' ? 'dshm-consolidation-failed' : undefined }, title),
          tone === 'fail' && failures.length > 0 ? h(Button, {
            style: S.ghost,
            title: t('consolidateClearHint'),
            onClick: onClear,
          }, t('consolidateClear')) : null),
        rows.length === 0
          ? h('div', { style: S.muted }, '—')
          : h('div', { className: 'dshm-consolidation-rows' }, rows.map(row => rowEl(row, tone))))
      const latest = failures.length > 0 ? failures[0] : successes[0]
      const latestTone = failures.length > 0 ? 'fail' : 'ok'
      const head = h('button', {
        type: 'button',
        'aria-expanded': open,
        title: open ? t('consolidateCollapse') : t('consolidateExpand'),
        onClick: () => setOpen(v => !v),
        className: 'dshm-consolidation-head',
      },
      h('span', { className: 'dshm-consolidation-title' }, t('consolidateFeedTitle')),
      failures.length > 0 ? h(Tag, { tone: 'warn' }, t('consolidateFailedCount').replace('{n}', String(failures.length))) : null,
      h('span', { className: 'dshm-consolidation-toggle' }, open ? t('consolidateCollapse') : t('consolidateExpand')))
      return h('div', { className: 'dshm-consolidation', role: 'status' },
        head,
        open
          ? h('div', { className: 'dshm-consolidation-columns' },
            column(t('consolidateFailedCol'), failures, 'fail'),
            column(t('consolidateOkCol'), successes, 'ok'))
          : h('div', { className: 'dshm-consolidation-latest' }, rowEl(latest, latestTone)))
    }

    function renderEntityReviewReminder(t, libraryId, onOpen, onLater) {
      if (!libraryId) return null
      return h('section', { role: 'status', style: { ...S.section, border: `1px solid ${V.warn}`, borderLeftWidth: 4 } },
        h('strong', { style: { display: 'block', overflowWrap: 'anywhere' } }, t('entityReviewSidebarTitle')),
        h('div', { style: { ...S.muted, marginTop: 5, lineHeight: 1.5, overflowWrap: 'anywhere' } }, t('entityReviewSidebarDesc')),
        h('div', { style: { display: 'flex', gap: 7, flexWrap: 'wrap', marginTop: 9 } },
          h(Button, { primary: true, onClick: onOpen }, t('entityReviewSidebarOpen')),
          h(Button, { style: S.ghost, onClick: onLater }, t('entityReviewSidebarLater'))))
    }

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

    function renderRunRow(row, t) {
      return h('div', { key: row.id, style: S.item },
        h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
          h(Tag, null, runKindLabel(t, row.kind)),
          h('span', { style: S.muted }, new Date(row.at).toLocaleTimeString())),
        h('div', { style: { marginTop: 2, whiteSpace: 'pre-wrap', fontSize: 12 } }, row.message))
    }

    function renderPrivateItem(f, t, boundLibraryId, onArchive) {
      return h('div', { key: f.id, style: S.item },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 8 } },
          h('strong', null, f.title || f.id),
          h('div', { style: { display: 'flex', gap: 6, flexShrink: 0 } },
            h(Tag, null, enumText(t, LAYER_LABELS, f.layer || 'long_term')),
            // Cross-library rows carry the owning library; the sidebar is narrow,
            // so only rows that do not belong to the bound library get the tag.
            f.libraryName && f.libraryId && f.libraryId !== boundLibraryId
              ? h(Tag, { tone: 'info' }, f.libraryName)
              : null,
            f.marginalized ? h(Tag, null, t('marginalizedTag')) : null,
            f.openLoop ? h(Tag, null, t('openLoopTag')) : null,
            // The sidebar is narrow, so only the two values that change how a memory
            // must be handled get a tag: a quote may be repeated verbatim, an invented
            // one must not be presented as fact. `inferred` is the default here.
            f.source === 'user_said' ? h(Tag, { tone: 'info' }, enumText(t, SIDEBAR_SOURCE_LABELS, 'user_said')) : null,
            f.source === 'imagined' ? h(Tag, { tone: 'warn' }, enumText(t, SIDEBAR_SOURCE_LABELS, 'imagined')) : null)),
        typeof f.decay === 'number'
          ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, margin: '8px 0 2px' } },
            h('span', { style: { ...S.muted, minWidth: 64 } }, t('decay')),
            h(Bar, { value: f.decay }))
          : null,
        h('div', { style: { ...S.muted, marginTop: 4, whiteSpace: 'pre-wrap' } }, String(f.preview ?? f.content ?? '').slice(0, 500)),
        f.marginalReason ? h('div', { style: { ...S.muted, marginTop: 4, fontStyle: 'italic' } }, `“${f.marginalReason}”`) : null,
        h('div', { style: { marginTop: 6 } }, h(Button, { onClick: () => onArchive(f.id, f.libraryId || null), style: S.ghost }, t('archive'))))
    }

    function renderGlobalItem(f, t) {
      return h('div', { key: f.id, style: S.item },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 8 } },
          h('strong', null, f.title || f.id),
          h(Tag, null, domainText(t, f.domain))),
        h('div', { style: { ...S.muted, marginTop: 4, whiteSpace: 'pre-wrap' } }, String(f.preview ?? f.content ?? '').slice(0, 400)))
    }

    function renderSessionChoice(s, t, checked, onToggle) {
      return h('label', {
        key: s.id,
        style: { ...S.item, display: 'flex', gap: 8, alignItems: 'flex-start' },
      },
      h('input', {
        type: 'checkbox',
        checked,
        onChange: (event) => onToggle(s.id, event.target.checked),
      }),
      h('div', { style: { minWidth: 0 } },
        h('div', null, sessionLabel(s), s.live ? h('span', { style: S.muted }, ' · live') : null),
        h('div', { style: S.muted }, `${s.cwd || '—'} · ${s.agentPreset || 'general'}`)))
    }

    // better-sidebar renders tabs of its own, outside the host's slot system. It
    // hands every tab body the authoritative `scope` of the conversation that tab
    // belongs to (`TabComponentProps.scope.sessionId`); the live store only says
    // which conversation is *on screen*. Using the latter meant a panel could
    // paint one conversation's switches while writing another's — the user turned
    // private memory off, the panel answered "on" after the next refresh, and the
    // conversation kept injecting. Prefer the tab's own scope; the live store
    // stays a fallback for hosts that pass none.
    function BetterSidebarMemoryTab({ ctx, t, ...props }) {
      const live = useCurrentSession(ctx)
      const scoped = props?.scope?.sessionId || props?.sessionId || null
      return h(MemoryTab, { ctx, t, sessionId: scoped || live })
    }

    function MemoryTab({ ctx, t, sessionId }) {
      const call = useRpc(ctx)
      const sessionsState = useSessionList(ctx)
      const [state, setState] = React.useState(null)
      const [privateFiles, setPrivateFiles] = React.useState([])
      const [globalFiles, setGlobalFiles] = React.useState([])
      const [sessions, setSessions] = React.useState([])
      const [selected, setSelected] = React.useState([])
      const [job, setJob] = React.useState(null)
      const [error, setError] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [notice, setNotice] = React.useState('')
      const [tabPage, setTabPage] = React.useState(0)
      const hasConfigPage = !!state?.sidebarSettings
      // pages 从 4 变 3 时把 tabPage 钳回有效范围，避免停留空内容且无高亮。
      React.useEffect(() => { setTabPage(p => Math.min(p, hasConfigPage ? 3 : 2)) }, [hasConfigPage])
      // Distinguishes "not fetched yet" from "fetched, genuinely empty": showing
      // an empty state while the first request is in flight is what made a
      // full library look like it had nothing for a few seconds.
      // Which conversation the fetched data belongs to. A boolean let the previous
      // chat's memories show under the new chat until its own fetch landed.
      const [loadedFor, setLoadedFor] = React.useState(null)
      const loaded = loadedFor === sessionId
      // 首查失败要落成一个**可重试**的状态，而不是退回骨架屏：骨架屏唯一的定时通道
      // （useMemoryBeat）在首查成功前根本不轮询，失败就再也没人叫醒它。
      const [loadFailed, setLoadFailed] = React.useState(false)
      // 首帧还没拿到这一屏的数据时什么都不许断言：`loaded` 只看「哪条会话的数据」，
      // 还要看数据在不在——切会话后首查失败时旧代码会拿上一条会话的 payload 画画。
      const screenReady = loaded && state !== null
      const [sessionsLoaded, setSessionsLoaded] = React.useState(false)
      // Which snapshot the painted data belongs to, so the shared beat can tell
      // "nothing changed" from "refetch".
      const markerRef = React.useRef(null)
      // 宿主 call 不保序、会话切换不卸载面板：用单调代次只让最后一次 refresh 落地，
      // finally 也不再把旧 sessionId 写回 loadedFor。
      const refreshRequest = React.useRef(0)
      const currentSession = React.useRef(sessionId)
      currentSession.current = sessionId
      const [entityReviewReminder, setEntityReviewReminder] = React.useState(null)
      const [snoozedEntityReviewKey, setSnoozedEntityReviewKey] = React.useState('')
      const entityReviewRequest = React.useRef(0)
      const loadEntityReviewReminder = React.useCallback(async (libraryId) => {
        const request = ++entityReviewRequest.current
        if (!libraryId) { setEntityReviewReminder(null); return }
        try {
          const result = await call('listEntityMergeReviews', { libraryId, sessionId, limit: 1, reviewState: 'human' })
          if (request !== entityReviewRequest.current || currentSession.current !== sessionId) return
          const rows = (Array.isArray(result?.items) ? result.items : []).filter(item =>
            item && item.pending !== false && (!item.status || item.status === 'pending' || item.status === 'pending_review'))
          const total = Number.isSafeInteger(result?.total) && result.total >= 0 ? result.total : null
          const first = rows[0]
          const signature = JSON.stringify([libraryId, total, result?.totalExact === true,
            first?.sourceId || first?.source?.id || first?.sourceEntity?.id || '',
            first?.targetId || first?.target?.id || first?.targetEntity?.id || '', first?.reviewToken || ''])
          setEntityReviewReminder({ libraryId, signature, pending: rows.length > 0 || total > 0 })
        } catch {
          if (request === entityReviewRequest.current && currentSession.current === sessionId) setEntityReviewReminder(null)
        }
      }, [call, sessionId])
      const loadEntityReviewReminderRef = React.useRef(loadEntityReviewReminder)
      loadEntityReviewReminderRef.current = loadEntityReviewReminder

      const refresh = React.useCallback(async () => {
        if (!sessionId || currentSession.current !== sessionId) return
        const requestId = ++refreshRequest.current
        // One round trip for the whole first screen. Previews are capped
        // server-side, so opening a 500-entry library no longer ships every body.
        try {
          const st = await call('getSidebarState', { sessionId, limit: 60 })
          let files = st.private?.items || []
          // Older servers painted a bound-library-only preview. Ask `listPrivate`
          // for the cross-library list only in that case; a current server says
          // crossLibrary:true and already returned the same rows in one trip.
          if (st.private && st.private.crossLibrary !== true) {
            const privateList = await call('listPrivate', { sessionId, limit: 60, previewChars: 160 }).catch(() => null)
            if (privateList?.files) files = privateList.files
          }
          if (requestId !== refreshRequest.current || currentSession.current !== sessionId) return
          setState({
            ...st,
            pinnedCount: st.private?.pinned ?? 0,
            privateCount: files.length,
            globalCount: st.global?.active ?? 0,
          })
          setPrivateFiles(files)
          setGlobalFiles(st.global?.items || [])
          markerRef.current = sidebarMarker(st)
          const privateEnabled = st.effective?.useLibrary
            ?? (st.binding?.useLibrary !== false && st.folder?.useLibrary !== false)
          void loadEntityReviewReminderRef.current?.(privateEnabled ? st.binding?.libraryId || '' : '')
          setError('')
          setLoadFailed(false)
        } catch (e) {
          if (requestId !== refreshRequest.current || currentSession.current !== sessionId) return
          // 失败不是「这条对话没有记忆」：清掉上一条会话留下的 payload（否则开关会
          // 拿上一条会话的现值），并落成可重试的错误卡而不是骨架屏。
          setState(null)
          setPrivateFiles([])
          setGlobalFiles([])
          setLoadFailed(true)
          setError(String(e?.message || e))
          return false
        } finally {
          // 失败也是一次「问过了」：落定 loadedFor 让面板离开骨架屏，改画可重试的
          // 错误卡（否则首查失败会永久停在 loading——骨架屏没有任何定时通道能救）。
          if (requestId === refreshRequest.current && currentSession.current === sessionId) setLoadedFor(sessionId)
        }
      }, [call, sessionId])

      const loadSidebarSessions = React.useCallback(async () => {
        setSessionsLoaded(true)
        try {
          const res = await call('listSessions', { limit: 80 })
          setSessions(res?.sessions || [])
        } catch (e) { setError(String(e?.message || e)) }
      }, [call])

      // The conversation picker belongs to the Global tab only, so its (slow)
      // session listing is deferred until that tab is actually opened.
      React.useEffect(() => {
        // Below, a render without a session returns before `pages` is built; an
        // effect scheduled by that render still runs, and reading `pages` from it
        // is a temporal-dead-zone error ("Cannot access 'pages' before
        // initialization") shown inside the sidebar. No session, no panel — leave.
        if (!sessionId) return
        if (pages[tabPage]?.key !== 'global' || sessionsLoaded || !loaded) return
        void loadSidebarSessions()
      }, [sessionId, tabPage, sessionsLoaded, loaded, loadSidebarSessions])

      React.useEffect(() => { void refresh() }, [refresh])
      // Slow path: writes we cannot hear about — the model calling
      // memu_private_remember mid-turn, a curator job, a second window. The shared
      // beat polls the cheap marker and refetches only when it moved; a hidden
      // panel sends nothing and refetches once on return.
      useMemoryBeat({ call, markerRef, onBeat: refresh })
      React.useEffect(() => {
        if (job?.status !== 'running') return undefined
        const id = setInterval(async () => {
          try {
            const next = await call('jobStatus', { jobId: job.id })
            if (next) setJob(next)
            if (next && next.status !== 'running') await refresh()
          } catch {}
        }, 2000)
        return () => clearInterval(id)
      }, [job?.status, job?.id, call, refresh])
      // Old conversations were bound before folders existed, so their library still
      // says Default/__default__. Opening the sidebar is the moment we finally know
      // the cwd; repair the label in place once, without creating a new library.
      const repairedDefault = React.useRef(new Set())
      React.useEffect(() => {
        const binding = state?.binding
        const cwd = sessionsState.byId?.[sessionId]?.cwd
        const scopeKey = binding?.scopeKey
        if (!screenReady || repairedDefault.current.has(sessionId) || !binding?.libraryId || scopeKey !== '__default__' || !cwd) return
        repairedDefault.current.add(sessionId)
        void call('initSession', { sessionId, cwd, createLibrary: false })
          .then(() => refresh())
          .catch((e) => setError(String(e?.message || e)))
      }, [screenReady, state?.binding?.scopeKey, sessionsState.byId, sessionId, call, refresh])

      // 整理记录：点击后显示在按钮下方，替代原来那行"已在后台子会话里整理"的提示。
      // 数据来自活动日志（getActivityLog），所以整理进行中能看到"已开始"，结束后能看到
      // 完成/超时/失败和写入的记录，刷新页面也不会丢。
      // Hook 必须在该组件的每个渲染路径上都执行：`if (!sessionId) return ...` 在其后，
      // 所以这三个 hook 只能放在那行提前 return 之前（否则就是 React #310）。
      const [runLog, setRunLog] = React.useState([])
      const runLogSeq = React.useRef(0)
      const loadRunLog = React.useCallback(async () => {
        if (!sessionId) return
        const seq = ++runLogSeq.current
        try {
          const data = await call('getActivityLog', { sessionId, limit: 12 })
          if (seq === runLogSeq.current) setRunLog(Array.isArray(data?.events) ? data.events : [])
        } catch {}
      }, [call, sessionId])
      React.useEffect(() => {
        runLogSeq.current += 1
        setRunLog([])
        void loadRunLog()
        return () => { runLogSeq.current += 1 }
      }, [loadRunLog])
      React.useEffect(() => {
        if (!busy || !sessionId) return undefined
        const timer = setInterval(() => { void loadRunLog() }, 1500)
        return () => clearInterval(timer)
      }, [busy, sessionId, loadRunLog])

      // 整理提醒（跨会话）：挂载即拉一次，之后单一慢轮询；busy 时提高频率但
      // 绝不叠加第二个定时器（约定 §7.4）。不依赖 sessionId —— 没选中对话也要显示。
      const [feed, setFeed] = React.useState(null)
      const loadFeed = React.useCallback(async () => {
        try { setFeed(await call('getConsolidationFeed', { limit: 6 })) } catch {}
      }, [call])
      React.useEffect(() => {
        void loadFeed()
        // unref：浏览器里没有这个方法（可选调用跳过），Node 测试环境里别让轮询拖住进程退出。
        const timer = setInterval(() => { void loadFeed() }, busy ? 4000 : 20000)
        try { timer.unref?.() } catch {}
        return () => clearInterval(timer)
      }, [busy, loadFeed])
      // Instant path: another pane wrote a memory — or the WebUI cleared the
      // activity log (kind: 'logs-cleared'): the consolidation feed must empty
      // the same instant instead of waiting for the next 20s poll.
      React.useEffect(() => {
        const onWrite = () => { void refresh(); void loadFeed() }
        memoryWriteListeners.add(onWrite)
        return () => { memoryWriteListeners.delete(onWrite) }
      }, [refresh, loadFeed])
      const jumpToLibrary = React.useCallback((row) => {
        // 对应记忆界面 = 这条记忆所在的库；没带 libraryId（全局/旧事件）就落到总览。
        openWebUiPage(row?.libraryId ? 'browser' : 'memories', { libraryId: row?.libraryId || null })
      }, [])
      const clearFailures = React.useCallback(async () => {
        // 只删 consolidate 且 ok=false 的行；成功流水与其余日志不动。结果直接回填 feed。
        try {
          const result = await call('clearConsolidationFailures')
          if (result?.cleared) setNotice(t('consolidateCleared').replace('{n}', String(result.cleared)))
          if (result?.feed) setFeed(result.feed)
        } catch (e) { setError(String(e?.message || e)) }
      }, [call, t])
      const alertBlock = h(ConsolidationAlerts, { feed, t, onJump: jumpToLibrary, onClear: clearFailures })

      // （保持单行提前 return：tests/hook-order.test.mjs 以这一行锚定 hook 顺序守卫。）
      // 没有当前对话（独立 WebUI / 手机端原生界面接管时的常态）：明确说"记忆默认
      // 关闭"，而不是永久骨架屏，也不去猜一个对话把全部记忆铺出来。
      if (!sessionId) return h('div', { style: S.tab },
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8, padding: '16px 14px' } },
          h('div', { style: { ...S.muted, fontWeight: 600 } }, t('noConversation')),
          h('div', { style: { ...S.muted, lineHeight: 1.55 } }, t('noConversationHint'))))
      const binding = state?.binding
      const summary = sessionsState.byId?.[sessionId]
      const scopeKey = String(binding?.scopeKey || '')
      // Never fall back to scopeKey='__default__': that placeholder is the very
      // string the user should not see. Prefer the live conversation's cwd.
      const scopeLeaf = scopeKey && scopeKey !== '__default__' ? scopeKey : ''
      // The folder name is the scope; a full path is noise in a narrow panel.
      const folderLeaf = String(summary?.cwd || scopeLeaf).split(/[\\/]/).filter(Boolean).pop()
      const bindingLabel = summary ? sessionLabel(summary) : t('currentConversation')
      const effective = state?.effective || null
      const folderPolicy = state?.folder || null

      const init = async () => {
        setBusy(true)
        try {
          await call('initSession', { sessionId, cwd: summary?.cwd })
          await refresh()
        } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
      }
      const setScope = async (key, value) => {
        setBusy(true)
        try {
          const res = await call('setSessionScope', { sessionId, [key]: value })
          if (currentSession.current !== sessionId) return
          const refreshed = await refresh()
          if (refreshed === false || currentSession.current !== sessionId) return
          // The server clamps against the folder policy; say so rather than
          // letting the checkbox appear to bounce back on its own.
          const clamped = Array.isArray(res?.clamped) && res.clamped.some((item) => item.field === key)
          const effective = res?.effective
          // Read the answer back. A write that lands on another conversation (or
          // is refused) used to look like a switch with no effect: it snapped back
          // after the next refresh and the conversation kept injecting. Silence is
          // the worst outcome here, so say it and leave a log line to find later.
          if (!clamped && effective && typeof effective[key] === 'boolean' && effective[key] !== value) {
            const detail = `${key}=${value} → effective.${key}=${effective[key]} · session=${String(sessionId).slice(-12)}`
            setError(`${t('scopeNotApplied')}（${detail}）`)
            void call('logClientEvent', { sessionId, kind: 'error', message: t('scopeNotApplied'), detail }).catch(() => {})
          } else {
            setError('')
            setNotice(clamped ? t('clampedNotice') : '')
          }
        } catch (e) {
          if (currentSession.current === sessionId) setError(String(e?.message || e))
        } finally { setBusy(false) }
      }
      const setDomain = async (domain) => {
        setBusy(true)
        try {
          await call('setDomain', { sessionId, domain })
          await refresh()
        } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
      }
      const organize = async () => {
        setBusy(true)
        setNotice('')
        try {
          const result = await call('generatePrivate', { sessionId })
          // 失败不再走顶部提示：活动日志里有完整原因和 fork id，面板就在下面。
          if (result?.ok !== true && result?.error) setError(result.error)
        } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false); void loadRunLog() }
      }
      const startCuration = async () => {
        if (selected.length === 0) return
        setBusy(true)
        try {
          const created = await call('generateGlobal', { sessionId, sessionIds: selected })
          setJob(created)
          setSelected([])
          await refresh()
        } catch (e) { setError(String(e?.message || e)) } finally { setBusy(false) }
      }
      const archive = async (id, rowLibraryId = null) => {
        try {
          // 跨库共享行带自己的 libraryId：用管理面单库调用（不带会话凭据避免跨库绑定拦截），避免在绑定库按同前缀误归档。
          await call('archiveMemory', rowLibraryId ? { libraryId: rowLibraryId, id } : { sessionId, id })
          await refresh()
        } catch (e) { setError(String(e?.message || e)) }
      }

      // 侧栏的「整理记录」只放正常流水：失败已经由上方「整理提醒」负责（跨会话、可清除、
      // 可跳转），在这里再重复一遍只会让 5 行里挤满红字。红色与「失败/降级」标签只在
      // WebUI › 全部日志 里出现——那里才是按时间翻全部事件的地方。
      const sidebarRuns = runLog.filter((row) => logRowState(row) !== 'failed')

      const reminder = screenReady && binding?.libraryId && entityReviewReminder?.libraryId === binding.libraryId
        && entityReviewReminder.pending && snoozedEntityReviewKey !== entityReviewReminder.signature
      const entityReviewReminderBlock = reminder
        ? renderEntityReviewReminder(t, binding.libraryId,
          () => openWebUiPage('memories', { libraryId: binding.libraryId }),
          () => setSnoozedEntityReviewKey(entityReviewReminder.signature))
        : null

      // 加载完成前不能由 null binding 判定未绑定，避免短暂显示错误的初始化提示。
      // 加载失败时显示可重试错误；成功后再根据绑定状态渲染。
      const bindingBlock = loaded && loadFailed
        ? h(Section, { title: t('currentConversation') },
          h('div', { style: { ...S.muted, marginBottom: 8, color: V.danger } }, error || t('scopeNotApplied')),
          h(Button, { onClick: refresh, primary: true }, t('settingsRetry')))
        : !screenReady
        ? h(Section, { title: t('currentConversation') }, h(Empty, null, t('loading')))
        : !binding
        ? h(Section, { title: t('noBinding') },
          h(Button, { onClick: init, disabled: busy || !summary?.cwd, primary: true }, t('initMemory')),
          // A library is a folder, so an unset workspace is a real blocker, not a
          // detail to discover by clicking.
          !summary?.cwd ? h('div', { style: { ...S.muted, marginTop: 8 } }, t('needsWorkspaceFirst')) : null)
        : h(React.Fragment, null,
          h('div', { style: S.section },
          // Both layers off in the folder: say so, instead of showing two dead
          // checkboxes the user cannot explain.
          effective && !effective.enabled
            ? h('div', { style: { ...S.muted, marginBottom: 8, color: V.danger } },
              t(folderPolicy?.useLibrary === false && folderPolicy?.useGlobal === false ? 'folderNoMemory' : 'conversationNoMemory'))
            : null,
          h('div', { style: S.row },
            h(Tag, null, domainText(t, state?.domain || 'general')),
            h(Tag, null, `pinned ${state?.pinnedCount ?? 0}`)),
          h('div', { className: 'dshm-sidebar-switches' },
          h('div', { className: 'dshm-session-switch' },
            h('span', null, t('usePrivate')),
            h(Toggle, {
              checked: effective ? effective.useLibrary : binding.useLibrary !== false,
              // The folder is the ceiling: a blocked switch is shown disabled with
              // the reason, not silently switched off.
              disabled: busy || (folderPolicy && folderPolicy.useLibrary === false),
              label: t('usePrivate'),
              title: folderPolicy && folderPolicy.useLibrary === false ? t('folderSwitchOff') : t('usePrivate'),
              onChange: (value) => setScope('useLibrary', value),
            })),
          h('div', { className: 'dshm-session-switch' },
            h('span', null, t('useGlobal')),
            h(Toggle, {
              checked: effective ? effective.useGlobal : binding.useGlobal !== false,
              disabled: busy || (folderPolicy && folderPolicy.useGlobal === false),
              label: t('useGlobal'),
              title: folderPolicy && folderPolicy.useGlobal === false ? t('folderSwitchOff') : t('useGlobal'),
              onChange: (value) => setScope('useGlobal', value),
            }))),
          h(Field, { label: t('domain'), controlOnly: true }, h('select', { style: S.input, 'aria-label': t('domain'), value: state?.domain || 'general', onChange: (e) => setDomain(e.target.value) },
            ['general', ...(state?.domains || []), state?.domain].filter((d, i, list) => d && list.indexOf(d) === i)
              .map((d) => h('option', { key: d, value: d }, domainText(t, d))))),
          h('div', { style: { display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' } },
            h(Button, { onClick: organize, disabled: busy, primary: true }, t('organize'))),
          entityReviewReminderBlock,
          // 整理提醒在记忆设置卡之下、整理记录之上：跨会话的失败提醒离整理入口最近，
          // 但不再压住页头。数据不按当前对话过滤，展开后失败/成功两列各看最新 6 条。
          alertBlock,
          h('div', { style: { marginTop: 12 } },
            h('button', {
              type: 'button',
              title: t('runLogOpen'),
              onClick: () => { openWebUiPage('logs') },
              style: {
                display: 'flex', alignItems: 'center', gap: 6, width: '100%',
                marginBottom: 4, padding: 0, border: 0, background: 'transparent',
                color: 'inherit', font: 'inherit', textAlign: 'left', cursor: 'pointer',
              },
            },
            h('span', { style: { ...S.muted, fontWeight: 600 } }, t('runLogTitle')),
            h('span', { style: { marginLeft: 'auto', fontSize: 11, fontWeight: 600, color: V.accent } }, t('runLogOpen') + ' ↗')),
            sidebarRuns.length === 0
              ? h('div', { style: S.muted }, t('runLogEmpty'))
              : h('div', { style: S.list }, sidebarRuns.slice(0, 5).map((row) => renderRunRow(row, t))))),
        // 作用域放在控制卡之后：它是一组低频字段，先让用户看到记忆开关和整理入口。
        h(ContextScope, { key: JSON.stringify([sessionId, binding?.memoryContext]), binding, sessionId, call, t, onChanged: refresh })
      )

      const privateBlock = h(Section, { title: `${t('privateMemory')} (${screenReady ? privateFiles.length : '…'})` },
        !screenReady
          ? h(Empty, null, t('loading'))
          : privateFiles.length === 0
            ? h(Empty, null, t('noPrivate'))
            : h('div', { style: S.list }, privateFiles.map((f) => renderPrivateItem(f, t, state?.binding?.libraryId, archive))))

      const globalBlock = h(React.Fragment, null,
        h(Section, { title: `${t('globalMemory')} (${screenReady ? globalFiles.length : '…'})` },
          !screenReady
            ? h(Empty, null, t('loading'))
            : globalFiles.length === 0
              ? h('div', { style: S.muted }, t('noGlobal'))
              : h('div', { style: S.list }, globalFiles.map((f) => renderGlobalItem(f, t)))),
        h(Section, {
          title: t('curation'),
          right: h(Button, { onClick: startCuration, disabled: busy || selected.length === 0, primary: true }, `${t('startCuration')} (${selected.length})`),
        },
        !sessionsLoaded
          ? h('div', { style: S.muted }, t('loading'))
          : sessions.filter((s) => s.origin !== 'subagent').map((s) => renderSessionChoice(
            s, t, selected.includes(s.id), (id, checked) => setSelected((previous) =>
              checked ? [...previous, id] : previous.filter((selectedId) => selectedId !== id)))),
        job ? h('div', { style: { ...S.muted, marginTop: 8 } },
          `${job.status}${job.step ? ` · ${job.step}` : ''}`,
          job.error ? h('div', { style: { color: V.danger } }, job.error) : null) : null))

      const pages = [
        { key: 'binding', label: t('pageBinding'), node: bindingBlock },
        { key: 'private', label: t('pagePrivate'), node: privateBlock },
        { key: 'global', label: t('pageGlobal'), node: globalBlock },
        // The whole settings surface, embedded: the same component, so there is no
        // second set of rules to drift.
        ...(hasConfigPage ? [{ key: 'config', label: t('pageConfig'), node: h(SettingsPage, { ctx, t, embedded: true }) }] : []),
      ]
      const tabIndex = Math.min(tabPage, pages.length - 1)

      return h('div', { className: 'dshm-tab', style: S.tab },
        h('div', { className: 'dshm-tab-top', style: S.topBar },
          // Two layers, folder then conversation. The full path is deliberately
          // absent: the folder name is the scope, and a path is noise here.
          h('div', { style: S.topBarRow },
            h('div', { style: { minWidth: 0, overflow: 'hidden' } },
              h('div', { style: S.muted }, t('layerFolder')),
              h('strong', { style: { fontSize: 13, display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, folderLeaf || t('unnamedLibrary')),
              h('div', { style: { ...S.muted, marginTop: 6 } }, t('layerConversation')),
              h('div', { style: { fontSize: 12.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, bindingLabel)),
            h('div', { style: { display: 'flex', gap: 6, flexShrink: 0, alignItems: 'flex-start' } },
              // Straight to the standalone page: same data and RPC, but with room
              // for the full settings surface.
              h(Button, {
                onClick: () => { openWebUiPage() },
                style: S.ghost,
                title: t('openWebUiHint'),
              }, t('openMemu')),
              h(Button, { onClick: refresh, style: S.ghost }, t('refresh')))),
          h('div', { className: 'dshm-nav-list is-row', role: 'tablist' },
            pages.map((p, i) => h('button', {
              key: p.key,
              type: 'button',
              role: 'tab',
              'aria-selected': tabIndex === i,
              className: `dshm-nav-item${tabIndex === i ? ' on' : ''}`,
              onClick: () => setTabPage(i),
            }, p.label)))),
        error ? h('div', { style: { ...S.muted, padding: '8px 12px 0', color: V.danger } }, error) : null,
        notice ? h('div', { style: { ...S.muted, padding: '8px 12px 0' } }, notice) : null,
        h('div', { className: 'dshm-tab-body', style: S.tabBody }, pages[tabIndex]?.node || null))
    }

    function buildPromptCards(t, folder) {
      const privateBlocked = folder ? folder.useLibrary === false : false
      const globalBlocked = folder ? folder.useGlobal === false : false
      return [
        {
          id: 'none',
          title: t('memOffTitle'),
          desc: t('memOffDesc'),
          disabled: false,
        },
        {
          id: 'auto',
          title: t('memPrivateTitle'),
          desc: privateBlocked ? t('memBlockedByFolder') : t('memPrivateDesc'),
          disabled: privateBlocked,
        },
        {
          id: 'global',
          title: t('memGlobalTitle'),
          desc: globalBlocked ? t('memBlockedByFolder') : t('memGlobalDesc'),
          disabled: globalBlocked,
        },
        {
          id: 'both',
          title: t('memBothTitle'),
          desc: privateBlocked || globalBlocked ? t('memBlockedByFolder') : t('memBothDesc'),
          disabled: privateBlocked || globalBlocked,
        },
      ]
    }

    function renderPromptCards(t, folder, choice, busy, onChoose) {
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8, marginTop: 12 } },
        buildPromptCards(t, folder).map((card) => h('button', {
          key: card.id,
          type: 'button',
          role: 'radio',
          className: 'dshm-prompt-card',
          'aria-checked': choice === card.id,
          disabled: busy || card.disabled,
          onClick: () => onChoose(card.id),
          style: {
            position: 'relative',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'flex-start',
            gap: 3,
            textAlign: 'left',
            width: '100%',
            padding: '11px 14px 11px 34px',
            borderRadius: 10,
            border: `1px solid ${choice === card.id ? V.accent : V.border}`,
            background: choice === card.id ? V.accentSoft : 'transparent',
            color: 'inherit',
            cursor: card.disabled ? 'default' : 'pointer',
            opacity: card.disabled ? 0.5 : 1,
          },
        },
        h('span', {
          style: {
            position: 'absolute', left: 12, top: 15, width: 14, height: 14,
            borderRadius: '50%', border: `1.5px solid ${choice === card.id ? V.accent : V.border}`,
          },
        }, choice === card.id ? h('span', { style: { position: 'absolute', inset: 3, borderRadius: '50%', background: V.accent } }) : null),
        h('strong', { style: { fontSize: 13 } }, card.title),
        h('span', { style: { ...S.muted, lineHeight: 1.55 } }, card.desc))))
    }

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

    function renderDomainSelector(t, domains, domain, busy, onDomainChange) {
      return h('div', { style: { marginTop: 12 } },
        h(Field, { label: t('domain'), hint: t('domainPromptHint'), controlOnly: true },
          h('select', {
            // 只让选择器自己那块可点：早先 flex:1 会把整行都撑成它的点击区，
            // 弹窗里看起来像「领域」占了半屏，点空白也会展开下拉。
            className: 'dshm-prompt-domain',
            style: { ...S.input, flex: '0 0 auto', width: 200 },
            'aria-label': t('domain'),
            value: domain,
            disabled: busy,
            onChange: (event) => onDomainChange(event.target.value),
          }, [...new Set([...(domains || []), domain])].map((value) => h('option', { key: value, value }, domainText(t, value))))))
    }

    function renderScopeFieldset(t, memoryContext, busy, onFieldChange) {
      return h('fieldset', { className: 'dshm-prompt-scope', disabled: busy },
        h('legend', null, t('contextScope')),
        h('div', { className: 'dshm-scope-form' },
          CONTEXT_SCOPE_FIELDS.map((key) => h('label', { key, className: 'dshm-scope-field' },
            h('span', null, t(key)),
            h('input', {
              name: key,
              'aria-label': t(key),
              maxLength: 128,
              value: memoryContext[key] || '',
              onChange: (event) => onFieldChange(key, event.target.value),
            }))),
          h('p', { className: 'dshm-scope-hint' }, t('contextScopeHint'))))
    }

    function renderAdvancedLibraryPicker(t, libraries, pick, libraryId, newName, onPickChange, onLibraryChange, onNameChange) {
      return h('details', { className: 'dshm-prompt-advanced', style: { marginTop: 10 } },
        h('summary', { style: { ...S.muted, cursor: 'pointer' } }, t('advanced')),
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8, marginTop: 8 } },
          // A separate radio group from the cards above: choosing a library must
          // not overwrite which layers the card above already asked for. That
          // overwrite was the bug — clicking "existing library" sent the whole
          // choice to 'existing', which the confirm branch did not handle, so no
          // scope was written and the folder policy checked both switches.
          h('label', { style: S.row }, h('input', { type: 'radio', name: 'memu-library', checked: pick === 'folder', onChange: () => onPickChange('folder') }), t('folderLibrary')),
          h('label', { style: S.row }, h('input', { type: 'radio', name: 'memu-library', checked: pick === 'existing', onChange: () => onPickChange('existing') }), t('chooseLibrary')),
          pick === 'existing' ? h('select', {
            style: { ...S.input, marginLeft: 24 }, value: libraryId,
            title: libraries.find((lib) => lib.id === libraryId)?.scopeKey || t('currentLibrary'),
            onChange: (event) => onLibraryChange(event.target.value),
          }, libraries.map((lib) => h('option', { key: lib.id, value: lib.id }, libraryOptionLabel(lib, libraries)))) : null,
          h('label', { style: S.row }, h('input', { type: 'radio', name: 'memu-library', checked: pick === 'new', onChange: () => onPickChange('new') }), t('createLibrary')),
          pick === 'new' ? h('input', { style: { ...S.input, marginLeft: 24 }, placeholder: t('name'), value: newName, onChange: (event) => onNameChange(event.target.value) }) : null))
    }

    // One card = one pair of switches. The card the user clicks, the binding
    // written on confirm, and the two checkboxes the sidebar then shows are the
    // same three ideas, so the mapping lives in one place: any drift shows up as
    // a switch that says the opposite of the card that was picked.
    const LAYERS_OF = {
      none: { useLibrary: false, useGlobal: false },
      auto: { useLibrary: true, useGlobal: false },
      global: { useLibrary: false, useGlobal: true },
      both: { useLibrary: true, useGlobal: true },
    }
    // Only the layers survive "remember my choice"; a one-off pick does not.
    const PREFERENCE_OF = { none: 'off', auto: 'auto', global: 'global', both: 'both' }
    const CARD_OF = { off: 'none', auto: 'auto', global: 'global', both: 'both' }

    function NewSessionGate({ ctx, t, suppressed = false }) {
      const current = useCurrentSession(ctx)
      const list = useSessionList(ctx)
      const call = useRpc(ctx)
      const decided = React.useRef(new Set())
      const knownSessions = React.useRef(null)
      // 已见过的空白会话即使抢先发了消息，也不能丢失尚未作答的询问。
      const pending = React.useRef(new Set())
      const visited = React.useRef(null)
      const deferred = React.useRef(null)
      const failures = React.useRef(new Map())
      const [prompt, setPrompt] = React.useState(null)
      // 默认停在「关闭」：看不见这个弹窗的端（手机原生界面盖住 web）不该被默认全开。
      const [choice, setChoice] = React.useState('none')
      // The card picks the layers; this only picks *which* library carries them.
      // Keeping the two apart is what stops an advanced pick from silently
      // meaning "and whatever the folder policy says about the other switch".
      const [pick, setPick] = React.useState('folder')
      const [libraryId, setLibraryId] = React.useState('')
      const [newName, setNewName] = React.useState('')
      const [dontShow, setDontShow] = React.useState(false)
      // The domain decides both the prompt variant and the memory filter. It
      // used to live only in the sidebar, which is exactly the switch people
      // forget after starting a coding session in an RP workspace.
      const [domain, setDomain] = React.useState('rp')
      const [memoryContext, setMemoryContext] = React.useState({})
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')

      const summary = current ? list.byId?.[current] : null
      const summaryCwd = summary?.cwd
      const summaryBlank = summary?.blank
      const summaryOrigin = summary?.origin

      const hasSummary = Boolean(summary)
      const promptSessionId = prompt?.sessionId

      React.useEffect(() => {
        const ids = new Set([...(Array.isArray(list.ids) ? list.ids : []), ...Object.keys(list.byId || {})])
        if (!ids.size) return
        // 首次列表是历史基线；只有此后新增的会话才可在非空白时进入询问。
        if (!knownSessions.current) {
          knownSessions.current = ids
          return
        }
        for (const id of ids) {
          if (knownSessions.current.has(id)) continue
          knownSessions.current.add(id)
          if (list.byId?.[id]?.origin !== 'subagent') pending.current.add(id)
        }
      }, [list])

      React.useEffect(() => {
        if (suppressed) return
        if (visited.current !== current) {
          visited.current = current
          deferred.current = null
          failures.current.delete(current)
        }
        if (!current || !hasSummary) return
        if (summaryOrigin === 'subagent') { decided.current.add(current); return }
        if (summaryBlank === true) pending.current.add(current)
        if (!pending.current.has(current)) return
        if (deferred.current === current || decided.current.has(current)) return
        if (!summaryCwd || promptSessionId === current) return
        let cancelled = false
        let retryTimer = null
        const check = async () => {
          if (cancelled) return
          try {
            const st = await call('getSessionPromptState', { sessionId: current, cwd: summaryCwd })
            if (cancelled) return
            if (st.binding?.scopeKey === '__default__') {
              await call('initSession', { sessionId: current, cwd: summaryCwd, createLibrary: false })
              if (cancelled) return
            }
            if (st.binding?.domainSource === 'chosen') {
              failures.current.delete(current)
              decided.current.add(current)
              return
            }
            const scopeChosen = st.binding && st.binding.scopeSource !== 'auto'
              && (typeof st.binding.useLibrary === 'boolean' || typeof st.binding.useGlobal === 'boolean')
            if (st.shouldPrompt === false) {
              failures.current.delete(current)
              decided.current.add(current)
              return
            }
            // 「不再询问」只对「文件夹已经替你定好两层」的情况静默套默认值：那种文件夹本来
            // 就没有可选项。其余情况仍然问一次，否则点过「不再询问」之后新会话永远拿不到选择
            // 机会（用户的实际情况就是开关是关的、却没有弹窗）。
            const folderPinned = typeof st.folder?.useLibrary === 'boolean' && typeof st.folder?.useGlobal === 'boolean'
            if (st.settings?.newSessionPromptDismissed && (scopeChosen || folderPinned)) {
              const card = CARD_OF[String(st.settings?.newSessionDefault || 'off')] || 'none'
              const layers = scopeChosen
                ? { useLibrary: st.binding.useLibrary !== false, useGlobal: st.binding.useGlobal !== false }
                : LAYERS_OF[card]
              await call('initSession', { sessionId: current, cwd: summaryCwd, createLibrary: layers.useLibrary })
              if (cancelled) return
              if (!scopeChosen) await call('setSessionScope', { sessionId: current, ...layers })
              if (cancelled) return
              failures.current.delete(current)
              decided.current.add(current)
              return
            }
            failures.current.delete(current)
            setError('')
            const defaultChoice = scopeChosen
              ? st.binding.useLibrary !== false ? st.binding.useGlobal !== false ? 'both' : 'auto'
                : st.binding.useGlobal !== false ? 'global' : 'none'
              : CARD_OF[String(st.settings?.newSessionDefault || 'off')] || 'none'
            setPrompt({
              sessionId: current,
              cwd: summaryCwd,
              libraries: (st.libraries || []).filter((l) => l.scopeKey !== '__default__'),
              domains: Array.isArray(st.domains) && st.domains.length ? st.domains : ['rp', 'coding', 'general', 'mixed'],
              folder: st.folder || null,
              memoryContext: st.binding?.memoryContext || {},
              sceneTime: st.binding?.sceneTime || null,
              defaultChoice,
            })
            setChoice(defaultChoice)
            setPick('folder')
            setDomain(st.binding?.messageChannel ? st.binding.domainOverride || st.binding.domain || 'general' : 'rp')
            setMemoryContext(st.binding?.memoryContext || {})
            setLibraryId((st.libraries || []).find((l) => l.scopeKey !== '__default__')?.id || '')
            // 询问一旦发出，这个对话就先停在「关闭」：手机端的原生界面会把 web
            // 弹窗整个盖住，未作答的对话不该因为文件夹策略的默认值而全开。这里只
            // 写关闭，不写任何开启决定；作答时 confirm 会写回用户真正选的那一层。
            if (!scopeChosen) {
              try {
                if (!st.binding) await call('initSession', { sessionId: current, cwd: summaryCwd, createLibrary: false })
                if (cancelled) return
                await call('setSessionScope', { sessionId: current, useLibrary: false, useGlobal: false, source: 'default-off' })
              } catch (writeError) {
                // 写不进就保持现状：默认值不该把询问本身卡死。
                if (!cancelled) setError(String(writeError?.message || writeError))
              }
              if (cancelled) return
            }
          } catch (e) {
            if (cancelled) return
            const count = (failures.current.get(current)?.count || 0) + 1
            const delay = Math.min(30_000, 1_000 * 2 ** Math.min(count - 1, 5))
            failures.current.set(current, { count, retryAt: Date.now() + delay })
            setError(String(e?.message || e))
            retryTimer = setTimeout(check, delay)
            void call('logClientEvent', { sessionId: current, kind: 'error', message: '新会话记忆询问检查失败，将自动重试', detail: String(e?.message || e) }).catch(() => {})
          }
        }
        const delay = Math.max(0, (failures.current.get(current)?.retryAt || 0) - Date.now())
        if (delay) retryTimer = setTimeout(check, delay)
        else void check()
        return () => { cancelled = true; clearTimeout(retryTimer) }
      }, [current, hasSummary, summaryCwd, summaryBlank, summaryOrigin, promptSessionId, suppressed, call])

      const confirm = async () => {
        if (!prompt) return
        setBusy(true)
        setError('')
        try {
          const context = normalizeScopeContext(memoryContext, t)
          // The card decides the two layers, and it decides them on *every*
          // branch. Leaving either one unwritten is what let ensureSession fill
          // it from the folder policy, so "private memory only" came back as
          // both switches checked in the sidebar.
          const layers = LAYERS_OF[choice] || LAYERS_OF.none
          // The advanced pick only says which library carries the private layer;
          // with no private layer there is nothing to point at.
          const target = layers.useLibrary ? pick : 'folder'
          if (target === 'existing' && libraryId) {
            await call('initSession', { sessionId: prompt.sessionId, cwd: prompt.cwd, libraryId })
          } else if (target === 'new' && newName.trim()) {
            const lib = await call('createLibrary', { name: newName.trim(), cwd: prompt.cwd })
            await call('initSession', { sessionId: prompt.sessionId, cwd: prompt.cwd, libraryId: lib.id })
          } else {
            // The folder's own library, created only when the private layer is
            // actually on: "no memory" and "global only" must not mint one.
            await call('initSession', { sessionId: prompt.sessionId, cwd: prompt.cwd, createLibrary: layers.useLibrary })
          }
          // Always write both switches, so the sidebar reflects the card and not
          // a policy default.
          await call('setSessionScope', { sessionId: prompt.sessionId, ...layers })
          if (CONTEXT_SCOPE_FIELDS.some(key => context[key] !== (prompt.memoryContext[key] || ''))) {
            const saved = await call('setMemoryContext', { sessionId: prompt.sessionId, context, sceneTime: prompt.sceneTime })
            if (CONTEXT_SCOPE_FIELDS.some(key => (saved?.memoryContext?.[key] || '') !== context[key])) throw new Error(t('contextNotApplied'))
            notifyMemoryWrite('context', saved?.libraryId)
          }
          // The domain is written in the same confirm as the memory layers, so
          // the prompt cannot leave the new conversation on the old default.
          await call('setDomain', { sessionId: prompt.sessionId, domain })
          if (dontShow) {
            // Never suppress a scope draft that failed to save. Only the layer
            // preference survives dismissal, not this conversation's role IDs.
            const preference = PREFERENCE_OF[choice]
            await call('setSettings', {
              patch: preference
                ? { newSessionPromptDismissed: true, newSessionDefault: preference }
                : { newSessionPromptDismissed: true },
            })
          }
          decided.current.add(prompt.sessionId)
          setPrompt(null)
        } catch (e) {
          setError(String(e?.message || e))
        } finally {
          setBusy(false)
        }
      }
      const later = async () => {
        if (!prompt) return
        // Dismissing the prompt must never create a library: record only the
        // "don't show again" preference and leave the session unbound.
        try {
          if (dontShow) await call('setSettings', { patch: { newSessionPromptDismissed: true } })
        } catch (e) {
          setError(String(e?.message || e))
        }
        // 宿主复用空白会话；“稍后”只在本次停留期间抑制询问。
        deferred.current = prompt.sessionId
        setPrompt(null)
      }

      if (suppressed || !prompt || prompt.sessionId !== current) return null
      const libraries = prompt.libraries || []
      const folder = prompt.folder || null
      return h(Modal, {
        title: t('memoryPromptTitle'),
        onClose: later,
        className: 'dshm-new-session',
        footer: [
          h(Button, { key: 'later', onClick: later, disabled: busy }, t('later')),
          h(Button, { key: 'ok', onClick: confirm, disabled: busy || (pick === 'existing' && !libraryId) || (pick === 'new' && !newName.trim()), primary: true }, t('confirm')),
        ],
      },
      h('div', { style: { ...S.muted, lineHeight: 1.6 } }, t('memoryPromptBody')),
      error ? h('div', { style: { color: V.danger, fontSize: 12, marginTop: 8 } }, error) : null,
      renderDomainSelector(t, prompt.domains || [], domain, busy, setDomain),
      renderScopeFieldset(t, memoryContext, busy, (key, value) =>
        setMemoryContext((previous) => ({ ...previous, [key]: value }))),
      renderPromptCards(t, folder, choice, busy, setChoice),
      // Existing/new library choice is a power feature; most people want the
      // folder's own library, so it stays collapsed.
      renderAdvancedLibraryPicker(t, libraries, pick, libraryId, newName, setPick, setLibraryId, setNewName),
      h('div', { className: 'dshm-prompt-remember', style: { ...S.row, marginTop: 12 } },
        h(Toggle, { checked: dontShow === true, label: t('rememberChoice'), onChange: setDontShow }),
        h('span', null, t('rememberChoice'))))
    }

    let ReactDOM = null
    try { ReactDOM = require('react-dom/client') } catch {}

    function MainGate({ ctx, t }) {
      const [legacyModalOpen, setLegacyModalOpen] = React.useState(false)
      return h(React.Fragment, null,
        h(NewSessionGate, { ctx, t, suppressed: legacyModalOpen }),
        h(LegacyRuntimeGate, { ctx, t, onOpenChange: setLegacyModalOpen }))
    }

    const name = NS
    const mountStandalone = (container, options = {}) => {
      let sequence = 0
      const ctx = {
        standalone: true, get: () => undefined,
        connection: { rpc: { call: async (_path, endpoint, payload) => {
          const response = await fetch('/dsh-memu-memory/' + endpoint, {
            method: 'POST', credentials: 'same-origin', keepalive: true,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ type: 'client-request', rpcId: 'standalone-' + (++sequence), method: endpoint, payload: payload || {} }),
          })
          const rawText = await response.text()
          let envelope = null
          try { envelope = JSON.parse(rawText) } catch {}
          if (!envelope) throw new Error('HTTP ' + response.status + ': ' + String(rawText || '').slice(0, 200))
          if (response.status === 401 || response.status === 403) {
            throw new Error(String(envelope.error?.message || rawText || 'unauthorized').slice(0, 300) + ' (HTTP ' + response.status + ')')
          }
          if (!envelope.result) {
            throw new Error(envelope.error?.message || ('Invalid RPC response: ' + response.status))
          }
          return envelope.result
        } } },
      }
      const dictionary = String(navigator.language || '').startsWith('zh') ? zh : en
      const t = key => dictionary[key] || key
      const style = document.createElement('style')
      style.textContent = UI_CSS
      document.head.appendChild(style)
      const root = ReactDOM.createRoot(container)
      root.render(options.sessionId ? h(MemoryTab, { ctx, t, sessionId: options.sessionId }) : h(SettingsPage, { ctx, t, embedded: false, standalone: true }))
      return () => { root.unmount(); style.remove() }
    }
    const inject = ['slots', 'locale', 'connection', 'sessions']

    const apply = function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-memu-memory: locale')
      const t = ctx.locale.bind(NS)

      ctx.effect(() => {
        const style = document.createElement('style')
        style.setAttribute('data-dsh-memu-memory', 'ui')
        style.textContent = UI_CSS
        document.head.appendChild(style)
        return () => style.remove()
      }, 'dsh-memu-memory: settings stylesheet')

      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: NS,
        order: 45,
        label: () => t('nav'),
        locale: NS,
        inject: () => ({ ctx, t }),
      }, SettingsPage))

      // One tab, not two. When dsh-better-sidebar is installed it hosts the panel
      // itself, and its start list shows both registries — so keeping the native
      // tab as well produced two identical "MemU 记忆" entries.
      let nativeDispose = null
      let nativeScope = null

      const betterSidebarOf = (scope) => {
        try {
          const service = scope.get?.('betterSidebar') || scope.betterSidebar
          return service && typeof service.registerTab === 'function' ? service : null
        } catch {
          return null
        }
      }

      const mountNativeTab = () => {
        if (nativeDispose || !nativeScope) return
        if (betterSidebarOf(nativeScope)) return
        nativeDispose = nativeScope.sidebarRightTabs.register({
          id: TAB_ID,
          kind: TAB_KIND,
          title: () => t('nav'),
          guide: [{
            id: 'memory',
            order: 60,
            title: () => t('nav'),
            description: () => t('guideDesc'),
            icon: GlyphStack,
          }],
        })
      }

      const unmountNativeTab = () => {
        if (!nativeDispose) return
        try { nativeDispose() } catch {}
        nativeDispose = null
      }

      ctx.inject(['sidebarRightTabs'], (scope) => {
        nativeScope = scope
        scope.effect(() => {
          mountNativeTab()
          return unmountNativeTab
        }, 'dsh-memu-memory: sidebar tab')
        scope.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: TAB_ID,
        }, (props) => h(MemoryTab, { ...props, ctx, t }))), 'dsh-memu-memory: sidebar tab body')
      })

      // Optional third-party panel: dsh-better-sidebar. If it is not installed the
      // inject callback simply never runs, and the native sidebar tab above is all
      // there is. Never import its package — the client bundle purity gate rejects
      // value imports from plugins we do not depend on.
      try {
        ctx.inject?.(['betterSidebar'], (scope) => {
          const service = betterSidebarOf(scope)
          if (!service) return
          // Registered after us? The native tab is already visible; drop it now so
          // the two never coexist.
          unmountNativeTab()
          scope.effect(() => service.registerTab({
            id: `${NS}:memory-better`,
            title: () => t('nav'),
            order: 55,
            single: true,
            // better-sidebar hands every tab body its own props, including
            // `scope.sessionId`. Dropping them here left the panel with no way to
            // know which conversation its tab belonged to, so it fell back to the
            // on-screen conversation and wrote the switches to the wrong one.
            component: (props) => h(BetterSidebarMemoryTab, { ...props, ctx, t }),
          }) ?? null, 'dsh-memu-memory: better-sidebar tab')
        })
      } catch (error) {
        void error
      }

      if (ReactDOM?.createRoot && typeof document !== 'undefined') {
        ctx.inject(['sessions'], (scope) => {
          const container = document.createElement('div')
          container.setAttribute('data-dsh-memu-memory-gate', '')
          document.body.append(container)
          const root = ReactDOM.createRoot(container)
          root.render(h(MainGate, { ctx: scope, t }))
          scope.effect(() => () => {
            try { root.unmount() } catch {}
            container.remove()
          }, 'dsh-memu-memory: new session gate')
        })
      }
    }

    exports.name = name
    exports.mountStandalone = mountStandalone
    exports.inject = inject
    exports.apply = apply
    return module.exports
  },
})
