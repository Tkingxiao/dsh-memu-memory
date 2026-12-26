# 客户端约定 — dsh-memu-memory

动 UI 时读这一份，全部是硬约束。

## 7. 客户端约定（硬约束）

记忆库页顶部的会话设置按「选择会话、绑定记忆库、使用范围、领域与上下文、整理动作」分组。刷新/绑定按钮随对应控件自然宽度排布；私有/全局范围开关紧跟文字，间距10px，不用 `space-between` 拉到行尾。窄屏自动堆叠，仍使用同一份组件。

侧栏范围开关的行使用普通容器与文字 `span`，不能用 `Field` 的原生 `label` 包住按钮，否则整行点击会被浏览器转发为按钮激活。开关继续提供名称、`role=switch` 与键盘操作。新会话弹窗直接展示四个消息/角色边界输入，与领域、记忆层和库在同一次确认内写入；复用 `setMemoryContext` 并核对返回值，失败保留弹窗和草稿。角色等 ID 不进入「记住选择」默认值；隐藏的上下文属性与场景时间保持原值。

新会话弹窗（及同款 `Modal`）挂在独立 root 上，不在 `.dshm-root` 容器里，所以它的窄屏规则只能写在 `UI_CSS` 末尾的 `@media (max-width:560px)`：底部抽屉（铺满宽度、顶部 18px 圆角、`safe-area-inset-bottom`）、角色边界输入单列、领域下拉满宽、底部按钮等宽 ≥42px；≤680px 高度时再把卡片说明行压成三行。

主界面全局门控 `MainGate` 挂在 `[data-dsh-memu-memory-gate]` 的独立 React root 中，组合新会话询问与旧版运行时清理弹窗。两者做单向互斥：旧运行时弹窗打开时，新会话询问暂停检测和渲染，关闭后恢复，避免两个 overlay 叠放或询问被中途替换；两类弹窗都复用共享 `Modal`（`role="dialog"`、`aria-modal="true"`），窄屏规则仍只走 `UI_CSS` 末尾的 `@media (max-width:560px)`。

侧栏的实体候选提醒卡保持 v1.6.3 正式版样式：`role="status"`、`1px solid` warn 边框加 `borderLeftWidth: 4`，并复用 `S.section`；不要改成紧凑卡片样式。

前端源码在 `lib/client-src/` 按领域模块维护（标准 ESM 单行命名 import、尾部 `export { ... }`、禁止循环依赖与跨模块未声明引用）；改完必须 `npm run build:client` 重新生成 `lib/client.js`（宿主 `__ModuleLoader__` 单闭包产物，勿手改），`npm run check` 会拦截产物漂移。

未选择对话时记忆面板显示「未选择对话 / 记忆默认关闭」的空态，不再渲染骨架屏，也不去猜一个对话把全部记忆铺开。新会话询问弹窗的默认卡是「关闭」，且弹窗一发出就把该对话的两层开关压到关闭——手机端 web 面板被原生界面替换、弹窗看不见时，未作答的对话不能默认全开。

新会话弹窗必须先判断新旧，再查询配置：首次非空列表是历史基线；只有本次观察到的空白会话，或此后新增的会话 ID 才可进入询问。初始已有内容的会话无论绑定和开关如何都不发起弹窗 RPC，不应用记住的默认值。列表首次异步加载不算新建；新会话发出首条消息不会丢失待答资格。

图谱只展示未退出生命周期的记忆及其边；归档条目仍在记忆管理页可恢复/删除，不出现在私有或全局图谱。没有边的活跃记忆是合法孤立节点，不在画布上叠加空边提示；真正空图由 GraphCanvas 自身展示空状态。

### 7.1 两个壳、一份实现

设置页 = 左侧导航（158px + 品牌块 + 品牌色滑动指示条）+ 卡片式页面；侧边栏 `MemoryTab` = 顶部分段壳。**同一个 `SettingsPage` 也嵌进侧边栏**（`embedded` → `data-dshm-surface="sidebar"`），所以总设置只有一份实现，**不要另写一套侧边栏设置面板**。

结构契约：`.dshm-root > .dshm-shell > (.dshm-nav + .dshm-page)`；导航含 `.dshm-brand` / `.dshm-nav-ind`（`translateY(page * (38+4))`）/ `.dshm-nav-item`；页面含 `.dshm-head`（`.dshm-overline` + `.dshm-h1` + `.dshm-desc`）。`@container` 在 620px 以下把左导航塌成横向标签。

**窄屏层（手机）= 一套原生 App 规格，不是把桌面版压窄**：写在 `UI_CSS` 末尾、只存在于 `@container (max-width:620px/430px)` 里，选择器统一用 `:is(.dshm-root.dshm-root,.dshm-tab.dshm-tab)`——`.dshm-root.dshm-root` 用来压过独立壳的 `html[data-standalone] …`（b+1 相同、c 更大，否则内边距/高度会被壳规则抢回桌面值）；`.dshm-tab.dshm-tab` 让侧边栏 `MemoryTab`（它没有 `.dshm-root` 包裹，自带 `container-type:inline-size`）用同一套规则。`@container` 不能查询容器自身，所以 `.dshm-root` 自己的内边距只能借 `@media`。要点：导航变单行、可横向滑动的实心胶囊标签条（吸顶、无 `backdrop-filter`——常驻模糊违反 §7. 的空闲合成约束）；`Field` 翻成「标签在上、控件满宽」，带开关的行走左右两端对齐；输入/下拉 44px、按钮 ≥42px、开关用伪元素把热区扩到 44px；卡片右侧批量操作整行下移、三个以上排两列；记忆墙单列；详情抽屉从右侧改为**底部弹出面板**（圆角 + 把手 + 吸底操作栏）；关系图谱顶栏按 `order` 收成三行、控件 38px。新增 `dshm-field` / `dshm-seg` / `dshm-seg-group` / `dshm-inline-form` / `dshm-tab-top` 类名只是给窄屏 CSS 一个抓手，宽屏外观不变。

**MemU 引擎** 页展示内置 `node:sqlite` + FTS5 探测状态、备份/恢复与旧运行时手动清理入口。旧版
`memoryMode` 下拉、自动安装、Python 包索引、引擎下载源和自定义镜像均已退役并列入
`REMOVED_LEGACY_SETTING_KEYS`，不得重新渲染成控件。旧运行时清理复用一次性预览 token 与二次确认；
「保留」或关闭弹窗不调用删除接口，也不得触碰 `downloads/` 当前向量运行时。

记忆设置的「会话与界面」「集成」「内部策略（只读）」与其他设置组保持同级；`settingsGroup` 的网格只承载本组字段或说明，不嵌入其他 `Section`。结构回归核对各组字段归属，桌面浏览器另核对同宽对齐、行内溢出与即时保存，避免括号闭合错误把分组挤进双列单元格。

向量模型卡片始终显示来源：单一来源使用文本，多来源使用已有分段控件；来源与操作在卡片底部对齐。安装状态经 zh/en 翻译，不展示 `absent` 等内部值。下载/校验期间锁住模型与运行时的重复下载和切换，暂停/停止继续可用；待切换模型使用禁用的「已选待切换」按钮。更换模型/运行时下载来源清除此前的下载确认。共享 `Button` 透传 `className` 与 `title`。隔离浏览器回归：`node --import ./tests/loader-register.mjs scripts/check-client-browser.mjs --vector-only`；下载/选择响应为模拟，不作为真实制品下载或推理验收。

**`ctx` 是 Cordis 服务代理，不要读自定义属性。** 宿主里的 `ctx.standalone` 会抛 `cannot get property "standalone" without inject`，且是在 `useState` 初始化时抛，直接把整个设置页渲染成空白。独立页标识必须由 `mountStandalone` 作为 **prop** 传给 `SettingsPage`（`standalone: true`，默认 `false`）；`tests/webui.test.mjs` 静态拦复发。

### 7.2 颜色

只走**真实存在**的 DSH token：`bg-base`、`bg-layer-1..4`、`border-l1..l4`、`label-primary(-inverted)`、`label-secondary`、`label-error`、`brand-primary`、`brand-text`。写不存在的 token **不报错**，只会永远落到硬编码兜底色，换主题时特别难看。改色前先确认 token 名。

**详情/编辑抽屉必须不透明**（`.dshm-drawer`，记忆详情卡与词典编辑共用）：DSW 的 `bg-layer-*` 按设计是半透明层色，主题插件 `dsh-any-background` 还会按滑块把它们接管得更透——直接用 `background:var(--dsw-alias-bg-layer-1)` 做抽屉底板，阅读/编辑面会透出背后的遮罩与页面。做法是把主题层色叠在 `light-dark(#ffffff,#1b1d23)` 实底上（`background:linear-gradient(层色,层色),light-dark(...)`，前置 `background-color:#fff` 兜底老引擎）：主题插件接管时层色已被它的 dialog 豁免臂（`[role=dialog][aria-modal=true]:not([aria-labelledby])`）钉成不透明字面量，盖住实底显示主题色；未接管时半透明层色叠在实底上仍不透明。所以抽屉 aside 必须带 `role="dialog" aria-modal="true"` 且用 `aria-label`（**不是** `aria-labelledby`，写了就掉出豁免臂）。别把抽屉背景改回单层 `bg-layer-*`。

### 7.3 控件纪律

- **不新增内联 `S.*` 样式**（旧的在逐块删，不留双轨）；样式一律走 `dshm-` 作用域 CSS。
- 「这几项里选一个」= `.dshm-nav-list` + `.dshm-nav-item`（页内横排加 `is-row`）。**不写第二套分段/下划线样式**。
- 动作按钮 = `Button`（`.dshm-btn`，**必须透传 `title`**，漏掉整个界面的悬浮提示静默失效）；开关 = `Toggle`；行内删除/关闭 = `.dshm-x`。
- `<button>` 里**不许**再嵌 `role="button"`（键盘够不到）。
- 破坏性操作 = **二次点击**（文案变「确认…？」，2.5s 复原），不用 `globalThis.confirm`、不用 modal。
- 图片组用已有 SVG glyph 图片图标、数量与转向箭头；按钮提供 `aria-expanded` / `aria-controls`。首次展开才挂载缩略图，收起时保留节点，以有限 grid 行高过渡折叠，关闭区域设 `inert` / `aria-hidden`。记忆抽屉退场结束才卸载，提供有界定时兜底，复开取消旧计时，过期读写回包不得重开旧详情；均服从减少动态效果设置。隔离浏览器验证：`node --import ./tests/loader-register.mjs scripts/check-media-browser.mjs`，截图与空闲合成探针记录进 `logs/media-*`。
- **实体合并先由整理 worker 按证据裁决**：只用当前任务可见的记忆与关系；明确同一才合并，明确不同才排除。名称相似或兄妹等亲属关系本身不足以裁决，身份严重错配风险或证据不足时 `hold`。未裁决候选在空闲时自动交给所属会话的模型，复用现有整理执行器，每批最多4对，不按单条候选新建 fork。人工 `hold` 队列放在 MemU 记忆页，DSH 侧边栏给显眼提醒，诊断页不承载候选队列；人工合并/排除仍须二次点击、校验 `reviewToken`，并用一行回执说明影响面（`S.muted` + `V.accent`，自清），数字取 RPC 返回值，**不估算**。关联建议仍是只读候选，由现有关系管理流程处理。语义见 `docs/memory-semantics.md` §8.14。
- **失败只在 WebUI「全部日志」标红**：活动日志三档 = 失败（`ok===false` 或 `level==='error'`）/ 降级（`level==='warn'` 且没失败）/ 常规，判据集中在 `logRowState`；总日志页用作用域 CSS `.dshm-logrow.is-failed` / `.is-degraded`，并且**同时给文字 Tag**（`logStateFailed`/`logDegraded` + hover 说明）——颜色不能是唯一通道。**侧栏「整理记录」不放失败行**（它只显示正常流水；失败由上方跨会话的「整理提醒」负责，别在两处重复标红），所以侧栏既不过 `logRowClass` 也不上色。判据别写成只看 `level==='error'`：整理超时记的是 `warn + ok=false`，那样失败会长得和正常行一样。
- 「整理提醒」按卡片可用宽度自动分列，窄侧栏必须堆叠。会话身份与时间/跳转操作分行；只截断标题和错误正文，不用行级 `overflow:hidden` 裁掉操作按钮。中英文 240–900px 下都需检查完整标签、非零标题宽度和可点击的跳转/清除按钮。
- 设置项 = 即时保存 + 250ms trailing debounce，一次重试 + `console.warn`，`pagehide` 时 flush。反馈用 toast（2.6s），不用常驻 error/notice 字符串。

### 7.4 数据与刷新

- **保存/设置类改动必须通知**：`notifyMemoryWrite(kind, libraryId)` 先跑同窗口监听（毫秒），再向 `BroadcastChannel("dsh-memu-memory")` 广播 `{ type: "memory-write", kind, libraryId, at }`，让另一份文档（WebUI 新标签 / overlay iframe / 另一个宿主窗口）立刻重取；本地已刷新的写（设置保存、复位、后端切换、文件夹策略）用 `broadcastMemoryWrite` 只通知别人，避免刷两遍。接收端只跑本地监听 / 重渲染，**不广播回去**、**不从消息取数据**——消息只叫醒心跳，事实永远从 RPC 取。
- **一切轮询走心跳**：面板同步一律 `useMemoryBeat`，不各写 `setInterval`。心跳载荷**只许** `{ revisionOnly: true }`，返回**只许** `{ revision, stamp }`。
- 侧边栏首屏只允许 **1 个 RPC**（`getSidebarState`），默认预览 60 条且不读记忆全文；列表项预览就地截断，完整计数不受预览条数限制。
- **记忆墙／浏览库真实分页**：`browseWall` 首屏请求 100 条，`browseLibrary` 首屏请求 60 条，`IntersectionObserver` 确认触底后才请求下一页（墙 300、浏览库 120）；无 observer 时保留「显示更多」。不得后台循环全拉，也不设 40 批／12000 条假上限。续页透传首屏 `snapshotRevision`；`MEMORY_CHANGED` 或快照／总数／页内容异常必须丢弃旧页，从 offset 0 最多自动重启两次，仍冲突则显示错误并由用户刷新，不能去重后冒充完整快照。搜索 250ms trailing debounce 后交给 RPC；域、原始状态筛选也走 RPC，切换条件／离页／卸载使旧请求失效。追加页不重置滚动位置或已有卡片 key，卡片草稿仍下沉在 `BrowserMemoryCard` 内并 `React.memo`。`total` 是服务端当前查询总量，未读完的池／层／作用域局部计数必须标「已加载」，不得把局部计数伪装成整库结果。
- 列表排序口径 = **新到旧**（`updatedAt || createdAt` 降序，tie-break id），服务端 `privateListView` 统一排；引擎与索引都不保证顺序，界面不要自己另排一套。
- **正文按需补全**：列表返回的 `content` 只是截断预览，`truncated: true` 时卡片聚焦正文必须先用 `getMemory` 补拉全文（拉取期间输入框只读）。绝不能让截断版进编辑路径——那等于用户改一个字就丢掉尾部。
- 筛选是**两个独立维度，各自独占**：池（在用 / 已归档）× 层（全部 / 永久 / 长期 / 短期 / 锚点）。**所有选项恒定列出**；归档不是叠加开关。归档／待复核池在服务端按原始状态分页；在用／失效的到期语义与层、作用域仍按已加载条目判断，局部数字明确标「已加载」。切换服务端条件重启首屏，归档／恢复后重新获取快照，不能沿用写前的 offset。
- 反面语义设置项（如 `newSessionPromptDismissed`）在 WebUI 必须 `settingRow(..., { invert: true })`，否则开关显示与宿主页面相反。
- **跨库聚合视图不带 sessionId**：记忆墙「全部记忆库」（`browseWall` 无 libraryId）与词典页「全部词典」（`lexiconList` 传 `libraryId:'all'`）都是管理面聚合读，会话凭据表达不了多库授权——省略 sessionId 走宿主 capability；宿主 403 时退回单库并禁用聚合选项（`multiBlocked` / `allBlocked`），不让整页空。聚合里的写操作按条目所属库路由（词典 `bookOf`），不能拿保留作用域名（`all`）去写。

实体待处理区默认聚合全部记忆库，显式带库的深链接仍定位该库；逐条显示所属库，合并/排除按条目所属库和当前 `reviewToken` 写回。模型待办默认折叠并自动执行，侧边栏只提醒人工 `hold`；跨库分页最多4个并发读取，部分失败须显示错误，不能冒充精确空队列。图谱管理的目标库可独立选全部，每页60条，先读有界元数据再读本页覆盖的库；新增时另选具体库，不以 `all` 写入。

管理页只显示管理目标库选择器，画布库选择器与边来源控件随画布显示。类型/状态使用 `getGraph` 的 `nodeKind` / `nodeStatus` 在授权与域过滤之后、分页之前筛选，聚合库计数也是筛选总数；改条件回到第一页并使旧请求失效。本页排序仍明确标注为本页排序。长节点 ID 显示首尾片段，悬停可看完整值；名称单行省略时悬停可查看完整名称，减少窄屏同前缀条目的辨认成本。底栏不重复放「总览」，工具栏「适应全图」兼容从展开分支回到全图。
排序选择器旁需显示「排序方式」，避免把当前排序值误看成另一个筛选条件。

管理列表传 `management:true`，直接返回有界 detail 页，复用当前授权模型及其内存 CSR；每次仍核对源索引和实体指纹，不按筛选结果缓存授权。单库只读一页，跨库每库先读一条计数，再读本页所需库，单条小库可复用首读。管理/待审页面不启动隐藏画布的全图查询；返回画布后再同步最新条件。

破坏性操作只有在存在当前选中节点时才进入红色二次确认；空选择的删除按钮保持禁用并使用普通动作名称。

### 7.5 文案与结构

- 文案同时进 `zh` / `en`；加 `t("key")` 后跑 `node scripts/check-i18n.mjs`。
- 列表会话一律 `sessionLabel(s)`，不铺 `session-…` 全长 id；侧边栏第一层只显示文件夹 **basename**（**不显示完整路径**）。
- 页序 = `pageDefs` = `pageBlocks` 三处一致。每页拆 `xxxBlock` + `renderXxxItem`，别在一个 `h(...)` 里堆几十层括号。
- `tests/client-render.test.mjs` 覆盖各设置页与侧边栏的渲染：渲染期抛错或文本出现 `[object Object]` 即失败。
- WebUI 打开路径只有一条 `openWebUiPage()`（先新标签，被拦截再用应用内 overlay）。**禁止同标签导航兜底**——会卸载宿主 SPA，「返回」变成整页刷新。

### 7.6 关系图谱工作台（`lib/webui/graph-view.js` + `GraphStudioPanel`）

「待审管理」是与「关系图 / 管理」并列的全宽页面，入口紧接「管理」右边，不嵌入节点检查器或管理分支侧栏。页面按名称确认、候选提名、合并核对、处理记录四类分开计数；名称待办只统计未复核的 provisional 实体，加上合并候选，不能把统计候选词当作已存在实体。列表支持搜索、多选和批量取消/确认/统一类型/选择主节点合并，右侧按需读取记忆依据、编辑名称/别名/类型；保存候选草稿不确认实体。取消与待补证持久保存在处理记录，可恢复审核；证据变化后重新进入队列。部分批量失败必须给出成功/失败数和逐项原因，不能声称原子完成。库切换、分类切换和过期详情请求不得改写当前选择；模型回答不得覆盖人工刚作出的取消、暂缓或草稿编辑。隔离浏览器验证入口：`scripts/check-memory-review-browser.mjs`。

待审列表首屏显示100项，列表自身触底后每次追加100项，保留手动加载入口。名称队列不等待合并扫描完成；同库后台刷新保留当前列表、已显示条数和滚动位置。详情底部区分「保存草稿」与「确认实体」，未改动时禁用保存，未保存修改时禁用确认；证据区有完整边界、标题和独立滚动。实体待处理区保留状态行与最小内容高度，切库只复用该库的有界缓存，异步回包仍校验归属。

- **默认画布保留经典花瓣圆环与圆形节点。** `getGraph({overview:true,layout:'classic'})` 自动读完授权范围内的分页，保留跨页连线，再将完整快照交给经典布局。经典响应不带网格坐标，不走矩形 Worker 预布局；缩放和平移不能发视口请求替换完整图谱。最多12簇时，外围弧段从中心花瓣真实外缘开始，按节点半径、簇大小与圆周弧长分配，多圈由内向外填充；布局只用世界坐标，不留整簇盘的空环，也不让缩放驱动物理。最小缩放按全图范围自适应，实体与远景点也必须为圆形。管理列表仍使用原有有界 detail 分页，不能被画布全量加载逻辑接管；中心花瓣的超大密集簇可能仍有重叠，见 `docs/graph-scale.md`。浏览器回归使用隔离数据的 `scripts/check-classic-graph-browser.mjs`。
- **按域过滤走服务端，不走画布。** 图谱工作台的域输入框（`gsDomain`）把值原样交给 `getGraph`/`getGlobalGraph` 的 `domain` 参数，归一化口径与 `lib/graph.js:graphDomain` 一致（NFKC + trim + lowercase，缺失时私有读 `general`、全局读 `unknown`）；返回的 `domains` 是**筛选前**的并集，所以下拉永远还能换回别的域。引擎 `graph-view.js` 对域一无所知，也不该知道——分色/分块布局需要重打 bundle 且没有验证收益。记忆墙的域筛选同理（`browseWall` 的 `domain` 参数 + item 上的 `domain` 字段），不要在前端筛完再报计数。
- **物理不许读相机。** 力导向里的斥力、弹簧原长、硬分离阈值一律用**世界坐标 + 节点半径**；物理阈值若随缩放反向扩大，会导致最小缩放下节点持续相互排斥、布局无法收敛。缩放只影响**绘制**与**命中半径**。`tests/graph-view.test.mjs` 钉死两件事：`setScale` 之类把相机交给物理的入口不许回来，`relayout()` 后位移必须逐窗衰减且不留重合。
- **拖点领先，分支弹性跟随。** 普通左拖使用同一套完整连通分量求解，不按节点/边数量截断；pointermove 只改变拖点，分支通过有阻尼的形状弹簧与连线约束跟上，不给整簇硬加同一位移。连线允许的形变按世界原长计算；松手固定拖点，继续释放分支动能。下一次拖动释放以前的软落点，但不解除右键锁定；取消恢复全部已触及节点。物理按固定 60Hz 步长运行，每次 rAF 至多补 3 步，不能随高刷新率加速。`Shift` 明确保留整簇平移。
- **改引擎必须重打包。** 浏览器加载的是 `lib/webui/graph-view.bundle.js`，不是源码；`npm run build:graph` 忘了跑，源码修复在真实页面上根本不存在，而单测照绿（它 import 的是源码）。`npm run check` 现在比对两者字节，漂移即红。
- **冷下来就要零帧。** 渲染循环只在 `layout.active`（alpha 高于地板）或交互期申请下一帧；呼吸微动也只在模拟活着时画。每帧无条件 `requestAnimationFrame` 会让 GPU 占用一路爬升且不回落。
- **命中判定带迟滞。** 最小缩放下相邻节点在屏幕上只差 1–2px，纯「最近距离」会在两者之间反复跳；`hit(p, prefer)` 必须优先保留上一个目标（`tests/graph-view.test.mjs` 用 1px 抖动断言）。
- **`is-graph-wide` 只属于独立外壳**（`standalone && page === PAGE.graph`）。那套样式为全屏画布把导航改成 158px 竖排，套到宿主设置页上就会把原本横排的导航整片掰竖。宿主那一页只给一个按钮，点了走 `openWebUiPage('graph')`。
- **缩到最小节点必然在屏幕上压在一起**：绘制半径有 2.5px 下限，而世界间距不变。这不是 bug，别去动物理补偿；要拉开簇就用「斥力 / 连线距离」滑杆，它们改的才是世界尺度。
- **缩略图只跟主画布重绘**：`createGraphView` 的 `onPaint` 计数不变就不 `drawImage`，否则缩略图按自己的节奏重画，和主画布对不上。
- **整理入口不新增 RPC**：「立即整理」= `listSessions`（带 `libraryId`）筛出该库绑定的会话，再逐个调用侧边栏同一个 `generatePrivate`，两段确认。UI 专用的写方法同时也是一条模型能调的写路径，能复用就别新开。

### 7.7 合成负载（GPU 占用）

空闲期持续产帧会增加合成负载。检查 WebUI 空闲开销时，应同时观察帧计数、活动动画与 GPU 指标，不能仅凭利用率判断。

- **装饰层不许有无限动画。** 全屏模糊光斑、品牌图标浮动、状态点脉冲这类 `animation: … infinite` 会让合成器永远不睡。要动效只给交互触发的一次性动画；boot 遮罩例外（ready 后 900ms 移除）。`will-change`  likewise 不许常驻在装饰层上。
- **模糊只给小 chrome。** `backdrop-filter` 只允许 topbar 与 boot 卡；rail、卡片、抽屉、全屏遮罩一律不用——背后只要有东西在动，这些面每帧重算模糊，成本相乘。遮罩用纯色 scrim 就够。
- **缩略图/副画布由主画布 `onPaint` 驱动**，不许自己 `setInterval` 轮询；主画布冷下来不重绘，副画布就一帧不画。
- **改完要量**：`node scripts/check-idle-compositing.mjs`（先起预览）用 CDP screencast 数帧 + `document.getAnimations()`，空闲 fps > 2 即 FAIL。静态守卫在 `tests/webui.test.mjs` 的 `the shell keeps no always-on compositor drivers`。
- **对照环境要先验**：若桌面本身被别的进程钉住时钟（不开浏览器也高频），真 GPU 前后对照在那台机器上无效；以帧计数为准，或到「关面板立刻回落」的宿主上复测。

### 7.8 教程与技术诊断

- 教程先给七步任务：建库、绑定、注入、写入/纠正、词典、真实向量、关系管理。每步必须同时回答“做什么、在哪里确认成功、失败先查什么”。切换教程只改本地步骤状态，不写记忆、设置或会话绑定；独立WebUI不虚构当前会话，绑定步骤明确回到会话侧。
- 当前步骤可直接选择，也可上一/下一步；主题索引页内滚动，不覆盖 `#/settings/help` 路由。桌面双列、窄屏两列步骤加单列正文；按钮和长错误可换行，不设固定正文高度。
- 七步教程的“真实向量”一步必须区分内置 `node:sqlite` + FTS5、本地向量运行时、模型文件、active
  向量代际、索引重建和实际命中；“安装完成”不能作为成功标志。关系管理一步必须说明候选证据、
  合并/排除/`hold` 的边界及记忆页/侧边栏的人工入口。每一步的失败入口都应能跳到诊断，绑定步骤除外，
  因为绑定发生在 DSH 会话侧。
- 诊断按需加载：只进入诊断页才请求诊断列表、环境自检与技术报告；其他页不启动这组磁盘检查。请求序号使旧筛选/离页响应失效。报告的采集时间与证据来源必须显示，`unknown`、`skipped`、`not-built`与明确故障分开，文件存在不等于端到端运行成功。
- `getDiagnosticReport` 是帮助页和诊断页共同的支持报告出口。前端仅复制/下载服务端 `redacted:true` 的 `text`，不拼接 settings、库名、路径、配置、正文或对话。过滤后的诊断列表不能冒充完整报告；报告有自己的有界条目数和采集时刻。
- 版本、宿主能力、引擎/向量/状态/RPC/worker证据分层展示；错误的code、操作、关联号、cause、调用位置、上下文、重试与修复建议应可查。技术细节默认折叠；服务端已经限长的错误不能再在浏览器无提示切掉尾部。清空诊断与逐项修复均须二次点击，修复结果保留回执并刷新证据。
- 诊断报告复制与下载必须使用同一份服务端 `text`，校验脱敏标记后直接输出，复制和下载内容字节一致；单条事件复制只能作为辅助，不能替代完整支持报告。引擎错误至少要能从页面找到稳定 code、原因、cause/stack、operation、关联号、重试建议和修复动作，不能只显示通用失败文案。
- 诊断列表和持久化均最多 100 条；超限淘汰最旧记录，不保留轮转档案。60 秒内重复记录合并并更新最新细节，顺序按最近出现时间；清理已淘汰项的确认计数，避免新故障被旧确认压住。升级裁剪在插件启动/下一次写入执行，报告读取保持只读。空上下文不显示 `{}` 折叠区；token 固定计数可从既有 detail 重建上下文。信息记录显示所属组件，不显示故障重试提示；完整细节与单条复制均包含脱敏事件元数据和 detail。

---


### 脱敏报告的设备兼容

使用服务端已经生成的脱敏 JSON。点击时直接下载文件或通过 `navigator.canShare` 验证后调用系统文件分享，保留浏览器的用户操作上下文。分享取消不触发下载。下载被 WebView 吞掉或分享失败时，可选中只读文本复制。导出不拼接原始设置、记忆或聊天内容。
