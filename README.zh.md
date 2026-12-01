<p align="center">
  <img src="assets/icon-256.png" width="88" height="88" alt="dsh-memu-memory">
</p>

<h1 align="center">dsh-memu-memory</h1>

<p align="center">
  给 <b>DeepSeek Harness</b> 的本地优先记忆插件 —— 按文件夹共享、按对话绑定、由 agent 自己写、
  在后台整理，并且对「它不知道的事」保持诚实。
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-memu-memory"><img alt="npm version" src="https://img.shields.io/npm/v/dsh-memu-memory?color=4d6bfe"></a>
  <a href="https://www.npmjs.com/package/dsh-memu-memory"><img alt="npm monthly downloads" src="https://img.shields.io/npm/dm/dsh-memu-memory?color=4d6bfe"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/npm/l/dsh-memu-memory?color=4d6bfe"></a>
  <a href="package.json"><img alt="DSH: >=0.2.0-rc.1" src="https://img.shields.io/badge/DSH-%E2%89%A50.2.0--rc.1-4d6bfe"></a>
  <a href="package.json"><img alt="Node: >=20.9" src="https://img.shields.io/badge/Node-%E2%89%A520.9-4d6bfe"></a>
</p>

<p align="center">
  <a href="README.md">English</a> | 中文
</p>

---

`dsh-memu-memory` 面向长篇 RP 与陪伴对话，给 DSH 一份「像记忆」的记忆，而不是一本日志：三种留存层会淡；首轮有锚点，普通回合首步召回，长工具回合可受控中途补充；来源不能被悄悄从「我推断」升级成「对方说过」；互相矛盾的记忆会挂起等待裁决，明确标成同一事实的两个版本则并排保留并给出冲突卡，而不是被悄悄合并；几乎相同的事实只入一条、召回时同簇只占一席；关系可以是一条带证据的边。说话人、角色、世界线与剧情分支构成硬边界，角色「知道什么」与实际发生过什么分开保存。

默认**本地优先**。`agent` 后端把完整正文放在 JSON 索引里、用词法检索——不需要 Python、embedding 服务或 API key。`api` 后端才把检索交给可选的、锁定版本的 MemU 引擎（向量）。MemU 是「想要就用」的后端，不是插件能否启动的前提。

> **版本：** 1.4.6。使用说明见 [`docs/`](docs/)，开发索引见 [`AGENTS.md`](AGENTS.md)。升级前请备份 `~/.dsh/dsh-memu-memory`；存储与集成边界见[兼容性与边界](#兼容性与边界)。

## 界面

以下截图均为真实 WebUI 在隔离示例数据上的画面，不是任何人的真实记忆。

<table>
  <tr>
    <td align="center"><img src="assets/screenshots/webui-memory.jpg" width="470" alt="记忆墙"><br/><em>MemU WebUI · 跨库记忆墙</em></td>
    <td align="center"><img src="assets/screenshots/drawer.jpg" width="470" alt="原地详情"><br/><em>不离开记忆墙就能编辑、归档、恢复</em></td>
  </tr>
  <tr>
    <td align="center"><img src="assets/screenshots/relations.jpg" width="470" alt="关系图谱工作台"><br/><em>全屏关系图谱 · 画布与检视面板</em></td>
    <td align="center"><img src="assets/screenshots/settings.jpg" width="470" alt="设置"><br/><em>注入、预算、留存与自动化</em></td>
  </tr>
  <tr>
    <td align="center"><img src="assets/screenshots/stats.jpg" width="470" alt="统计"><br/><em>每日活跃、命中分布与归档候选</em></td>
    <td align="center"><img src="assets/screenshots/webui-dark.jpg" width="470" alt="深色主题"><br/><em>深色主题 · 同一套层次与动效</em></td>
  </tr>
  <tr>
    <td align="center"><img src="assets/screenshots/libraries.jpg" width="470" alt="会话记忆设置"><br/><em>会话绑定 · 紧邻文字的范围开关</em></td>
    <td align="center"><img src="assets/screenshots/mobile.jpg" width="360" alt="窄屏"><br/><em>窄屏 · 侧栏折成横向标签</em></td>
  </tr>
</table>

## 它记住什么

- **三层，一条时间线。** `short_term` 草稿默认 72 小时到期；`long_term` 是记忆主体；`must_remember` 需要理由与来源，按 365 天半衰并带 0.35 强度地板，可以**边缘化**，但不会为腾名额被自动删除。
- **大库纯读减少整库复制。** 内部冻结视图与有界缓存减少重复召回开销，调用方仍拿独立结果。列表和记忆墙按带修订号的快照分页；图谱按授权分页拼回完整的经典圆环，管理列表保留有界分页。可重建的倒排/正文索引支持 `off`、`shadow`（默认）和 `on`；产物缺失或损坏时带诊断回退真库，并排队后台重建。冷排序目录、图谱派生与同步整库 JSON 写入仍有线性成本。容量、回退和实测边界见[规模性能说明](docs/scale-performance.md)与[派生索引契约](docs/rt-index.md)。
- **召回是一个瞬间，不是一次倾倒。** 新会话或压缩后的第一个回合得到锚点块（pin / core / global 分段预算）；普通回合首步至多召回一次，真实 inbound 人类消息批次与长工具回合的受控中途补充可追加召回。中途补充默认每回合最多两次，与 guide、首步及 inbound 共用同一宿主回合总预算；宿主接纳后才保留扣额，未接纳则释放预留。去重与 token 预算由代码执行，不交给提示词自觉。
- **不可见的记忆挤不掉可见的。** 私库词法召回（含混合召回的词法分支）在构建评分语料之前就应用会话可见性、说话人与披露资格；隐藏条目不参与词频统计，也不能触发高频剪枝。显式读取保留原有读取资格。
- **词典可以按概念召回。** 没说出词面时，也能通过释义命中；独立词典腿每回合最多两槽，并服从同一份总注入预算。自动输出排除 secret 与敏感释义，同域跨库和全局规则与记忆一致；管理页支持域筛选，并按真实来源编辑。详见[词典召回契约](docs/lexicon-recall.md)。
- **日期要么是纪念日，要么是一天。** `MM-DD` 每年复发（生日）；`YYYY-MM-DD` 在前一天和当天各响一次，之后就算用过了。说「今天 / 明天 / 下周X / 月底」的相对日期会按这一轮的场景时间换算成绝对日期再存；说「明天」的记忆存成带年份的日期，不会变成每年都冒出来的周年。
- **记忆会不均匀地淡。** 新近、访问次数、峰终、首因、习惯化、闪光灯记忆的准确度共同参与强度。情绪用四项构成（joy / anger / sorrow / fear，和为 1）加唤醒度 `arousal`（强度）与掌控感 `dominance` 描述；「嫉妒」这类复合情绪是四项的具名混合比例，不是新维度。情绪只影响召回排序：不进注入文本，也不改记忆正文。门控是三条独立条件的 OR——主导项占比 ≥ 0.35、`|arousal − 0.35| ≥ 0.1`、`|dominance| ≥ 0.25`；三条都不满足时两项乘数恒为 1。旧条目没有 emotion 时继续走原来的 valence 路径，不从旧 valence 反推四轴。一条生动但可能记错的记忆会显示「细节未必准」，而不是假装确定。
- **来源是事实，不是文风。** 每条记忆带 `source` / `source_kind`（`user_said` / `assistant_said` / `told` / `imagined` / `inferred` / `tool`）、`speaker_id`、`confidence`、`accuracy` 与说出口径。模糊的推断不能冒充原话，助手自己的承诺和计划也不能记成用户说的。
- **矛盾不会被悄悄合并。** 普通矛盾仍进入 `pending_review`：不注入、不召回，只出现在复核队列，等人或整理作业裁决。写入方明确把两种说法标成同一事实的版本（`conflicts_with`）时，两条都保持 active、一起召回并注入一张冲突卡；显式 `supersedes` 才退休旧条，正文不删。
- **移植读取有身份边界。** 无会话适配器通过 `dsh-memu-memory/port` 读取时，列表与召回只返回具备读取资格、非 secret、且不受频道/角色/世界/分支/knownBy 限制的条目；原始引擎结果和不可见关系占位不外泄。原始索引与删除生命周期能力保留在内部管理面，WebUI 仍可管理 secret、归档和待复核条目。契约见 [移植说明](docs/mcp-porting.md)。
- **域和角色共同限定记忆。** 默认开启按域隔离，精确原文读取、锚点、压缩回放、日期提醒与整理上下文都遵守同一判定。同域召回可以跨文件夹共享；Coding 还按项目收窄，Mixed 单向读取 RP / Coding。同域里的不同角色仍须在侧栏「消息与角色作用域」填写不同的 `characterId`，频道 / 世界线 / 分支与 `knownBy` 继续收窄。无域旧记忆保持共享，升级不代替用户分类；关闭域隔离则恢复按库读取。详见[作用域语义](docs/memory-semantics.md#815-域隔离默认与跨库召回关闭域隔离时的备选)。
- **秘密不进自动输出。** `secret` 条目仍可在允许的域与 context 内主动检索。旧的 `visibility: 'session'` 读时归一为 `shared` 并保留 `context`；`node scripts/migrate-visibility.mjs` 仅在 `--apply` 且备份后重写存量。
- **人与故事是有结构的。** 群聊用稳定的 `speakerId` / `channelId`，不拿显示名当身份；RP 用 `characterId` / `worldId` / `branchId` 隔离知识。关系边有理由和置信度，实体改名不动记忆正文，关系当前状态（熟悉、信任、温度、边界、承诺）是带证据和历史快照。
- **关联只来自已确认的实体与字段证据。** 设置里的「自动关联」默认只出候选、不写边；你确认过的实体名/别名才会把已有记忆的提及连起来（`entity-mention`），冲突/取代/同 `fact_key` 的相邻版本则建立字段证据边。词面相似、共享 token 与向量永远不建边；候选队列在节点图页审核。旧库的统计噪声边用 `node scripts/rebuild-auto-links.mjs` 先 dry-run、确认后 `--apply`（自动备份）清理；删掉的自动边会写进抑制表，不会复活。
- **图片是指针加描述，不是假装能看图。** 附件按 SHA-256 去重、有配额、分三级留存；没有描述时只记「收到一张图片」，绝不编造画面。
- **附件缺失是可逆的证据折扣。** 全部引用文件都缺失时，召回强度与展示准确度采用同一小幅折扣；文件恢复即撤回派生折扣，不改写真库事实。
- **反馈不越过绑定边界。** `memu_private_feedback` 只记录当前绑定私库的确认、否认或不相关反馈，并要求观察依据；否认可令条目边缘化，不删除或改写事实。被去重拒绝的更新保留为可复核草稿。详见[记忆语义](docs/memory-semantics.md)。
- **整理在后台。** 整理跑在种子 fork 子会话里，不会在你的待发区多出一轮；失败退避重试，不伪记成功。不支持的思考档位组合会跨重启记住，下次 fork/新 worker 会移除该档位，继承来的值也检查；新服务商/模型/档位组合仍可能首次失败后才学习。

### 生命周期维护与图片引用投放

独立维护队列可以在没有新对话时复查已有承诺、未完事项和已结束的有效窗口；遵守私有作用域与披露边界，公平轮转，记录缺证据原因。模型只做无工具复查，应用结果前检查源证据与记忆版本；仅日期经过不能证明未兑现，助手单方面声称完成也需要确认。`memu_status` 显示当前绑定库的队列计数，后台模型复查受 `sleepConsolidation` 总开关约束。

`open_loop` 不再自动生成承诺或把事件日当截止日；更新缺字段保持，宿主工具通过 `clear_commitment_due`、`clear_commitment` 明确清空。图片文件仍按 SHA 去重，每次消息里的引用保留事件身份；同块重复展示合并，新消息重发同图仍有效，只有宿主接纳后才消费真正展示的引用。

实现与验收要求见[`docs/memory-semantics.md`](docs/memory-semantics.md) §8.19 与[`docs/troubleshooting.md`](docs/troubleshooting.md)。历史审计要求显式指定插件数据目录，仅读不写：`node scripts/audit-memory-lifecycle.mjs --help`。

### 后台整理触发规则

整理启动前按新增证据评分：真人回合 `H`、内容量 `C`、有效工具工作单元 `U`；`score = 0.35*min(H/3,2) + 0.45*min(C/4000,2) + 0.20*min(U/20,2)`，默认门槛 0.8。成功工具结果按去重后计入 `C`，每项最多 2000 字符。

空闲 15 分钟后，小会话可以在未达分数门槛时唤醒；2000 条事件以上的转录仍要求证据达标。待整理区间超过 600 事件时独立触发检查；近期整理或召回会抑制重复空闲作业。

## 一个 WebUI

侧边栏只留**一个**入口：**MemU WebUI**。记忆墙与全部设置在同一套导航内，支持深链，如 `#/settings/memories`、`#/settings/folders`、`#/settings/stats`。

**私有 / 全局分组与多选。** 「MemU 记忆」页按 **私有 / 全局** 分块（默认私有），私有块支持**多选**：批量归档、恢复、彻底删除（两段确认），一条失败不影响其余成果。「全局记忆」页每条记忆带「查看此记忆」，点击直达 MemU 记忆页对应条目。

**原地操作。** 点记忆卡片会从右侧滑出详情抽屉：完整正文，以及决定它行为的字段——标题、正文、标签、说出口径、置信度、未了之事——外加保存、归档、恢复，以及需要重编辑时的「在记忆浏览中打开」。已归档的记忆可以直接在抽屉里删除：第一次点击只是准备，第二次才真正删除。全局记忆的正文仍由整理器书写、在抽屉里只读，但归档、恢复与两段确认的永久删除与私有记忆同权，并给出跳转。筛选条件与滚动位置保持不动。带图片的卡片会把第一张可用附件作为封面，抽屉里展开完整图片组；`secret` 与 `never_say` 条目不会拿到像素 URL，只显示标签占位。

**图谱单独一页。** 「关系图谱」是 WebUI 里一个全屏页面（`#/settings/graph`）：左边画布、右边检视面板，列表视图在同页的**管理**页签下，用的是同一套筛选。来源（全部 / 仅自动 / 仅手动）、规则、记忆库与搜索都在收窄同一份数据，不是要记得切换的模式；设置里的「关系图谱」只有一个按钮，点了直达这一页。范围选择器的**全部记忆库**聚合私有库，同 id 节点按所属库区分，编辑按节点真实所属库写入，新增须选择目标库；没有私有库时才回退到只读全局索引。画布恢复旧版花瓣圆环与圆形节点，自动读完当前授权范围的分页，并保留跨页连线；缩放和平移只改变视角，适应全图与最小缩放按实际范围调整。完整图谱的加载时间与浏览器内存随所选数据规模增长，聚合接口与管理列表的有界分页仍保留；离屏固定坐标使用按授权视图区分的有界缓存。

图谱用的是**自研的连续力导向引擎**，bundle 里没有第三方运行时：同一视图作用域内，后台数据刷新保留节点位置与视角，冷却后停止自行申请帧。拖点带领整个连通簇弹性跟随，后续分支有滞后和阻尼，连线有延伸限制；不再用 384 节点或 8192 条边截断连通分支，只有实际碰撞才会唤醒无关簇。拖动稳定后会暂停申请帧，继续移动鼠标时沿用同一物理会话；减少动态效果设置不会启动持续动画。松手后拖点保持落位，后面的分支继续追上；下一次拖动可牵引以前的普通落点，右键锁定点仍保持固定。密集图或相互冲突的固定位置可能留下重叠，完整连通分量的模拟开销也会增加，详见[实测与限制](docs/graph-scale.md)。斥力、连线距离、向心力在面板里可调，标签自动避让，缩略图只在主画布重绘后才更新。缩到最小时节点在屏幕上必然会压在一起——间距是世界坐标里的，要拉开簇请用斥力/连线距离，而不是缩放。设置里的「关系图谱」只有一个按钮，点开就是 WebUI 的全屏图谱页，那里还能新增/编辑/删除节点，并按生成这条边的规则筛选。图谱布局只表达已记录的关联，不会推断或写入新的关系。实体可以直接在图谱里删除（仍被引用时会明确拒绝）；永久删除一条记忆会连带清理指向它的边与孤立实体，孤立节点有启动扫描自动回收。节点图页会列出**实体合并候选**（同 kind、名称包含或写法相近），供整理 worker 与用户核对；整理时优先依据当前任务可见的记忆和关系证据自动裁决：明确同一才合并，明确不同才排除。名称相似或兄妹关系本身不足以证明同一身份；身份严重错配风险或证据不足时转为 `hold`，由用户复核。合并只改指向并合并别名，不删除记忆。

**待 AI 处理的候选自动交给对应会话的模型。** 空闲维护复用已有整理执行器，每批最多4对，无需手动提交；明确同一才合并，明确不同才排除，身份风险或证据不足才持久保存为 `hold`。该流程服从「空闲整理」开关，失败退避重试，不推进正常对话整理的检查点。MemU 记忆页默认可看「全部记忆库」，每对候选标明所属库；侧边栏只提醒需要人工复核的 `hold`，未变化的保留证据不会反复提交，有新证据才重新交给模型。人工合并或排除仍需二次确认和有效签名。裁决在本库保存；排除可恢复，合并不删除记忆。

**运行时恢复后自动消除旧提醒。** 历史 `LOCAL_VECTOR_RUNTIME_ABSENT` 只有在本地向量实际返回正确维度的健康检查结果后才自动确认，诊断记录保留，新故障仍会提示；安装镜像逐源回退时也显式覆盖继承的Python镜像，单源命令抛错不再阻断后续来源。

图谱管理的目标库也能独立选「全部记忆库」，每行标明所属库，按60条有界分页；新增节点仍须选定具体库。候选每批最多返回20对、最多比较4096对，大库可继续扫描；只有 `totalExact` 为真时 `total` 才是精确总数。经典画布从首批起按最多3000个节点读取，并跨库复用有容量限制的派生缓存；完整画布的加载与内存仍随数据量增长，实测见[跨库性能](docs/graph-scale.md)。

| 页面 | 用途 |
|---|---|
| MemU 记忆 | 私有/全局分组记忆墙、来源/状态/库名/预览、原地详情、多选批量操作、节点图统一视图 |
| 引擎与连接 | 可选 MemU 引擎的安装与切换、embedding 配置、备份恢复；本地运行时下载显示 MB/s，可选 npmjs / npmmirror，支持暂停、停止与续传 |
| 记忆设置 | 注入模式、token 预算、topK、同领域跨库召回、相关度下限、留存、未了之事复提节奏、时效提示、日期唤醒、自动化 |
| 文件夹 | 文件夹级私有/全局上限，展开对话修改各自选择 |
| 记忆库 | 分行选择会话与绑定库，紧邻文字的范围开关、领域及上下文设置；新建、改名、归档、恢复、显式删除 |
| 记忆浏览 | 全文编辑、附件、复核池、有界图谱、JSON/ZIP 导入导出 |
| 全局记忆 | 分域全局记忆、证据、复核队列与独立 curator，每条可跳转到记忆墙查看 |
| 提示词 | 通用 / RP / Coding / Mixed 变体，覆盖与单项恢复；未作答会话按预设/目录识别领域，并可在首次弹窗里直接选择 |
| 统计 | 每日活跃、命中分布、库健康度、最久没被想起的 5 条、7 天写读比 |

设置项即时保存（250ms 防抖），跨窗口约 2.5 秒同步；工具调用或另一个窗口的写入也会被心跳发现。WebUI 优先在新标签页打开，被拦截时退回应用内 overlay，不卸载宿主 SPA。支持浅色、深色、减少动效与窄屏。「整理提醒」在窄侧栏中自动堆叠，会话标题保持可见，时间与跳转按钮另起一行。

### 注入 token 预算

`anchorTokens` 与 `turnTokens` 分别约束锚点与召回内容（均默认 800）。`injectionTotalTokens` 限制同一宿主回合新增的全部记忆 plugin 消息（默认 2000），涵盖 guide、首步、inbound 与中途补充；召回预算与 `midTurnTokens` 是独立子上限，仍服从同 turn 总额。实际记忆块 token 尚未验证，整请求 usage 单独观察，不据此伪造记忆专属校准；详见[预算与测量边界](docs/token-budget.md)。

### 带时间的记忆（1.2.3）

- **召回过时会说一句。** 进入本回合的召回条目若带时间敏感信号——一次性日期已经过了、标题/正文里有「最新 / 现在 / 价格 / 版本」这类词、或条目年龄超过 `freshnessDays`——就在召回块尾追加一行**条件式**提示：「会话里有可用的搜索工具就先核实，没有就如实说明可能过时」。它不声称工具一定存在；预算装不下时丢提示，召回照常。
- **带日期的约定会再问一次。** `open_loop` 条目的 `YYYY-MM-DD` 过期后，每隔 `openLoopRemindDays`（默认 7 天）重新提一次，并带上日期与「已经过了」；没日期的承诺保持原样（提过一次就静默）。结案须有明确用户源证据，并通过版本与作用域校验。
- **可选的到点唤醒。** `salientWake`（默认**关闭**）会让插件通过宿主的定时任务，在日子当天把绑定会话唤醒并开一整轮。那一回合只带唤醒正文本身（召回与纪念日块不会运行），任务在宿主的定时任务界面可见、需要宿主进程活着。属实验特性，真机验证前保持默认关闭。

### 领域提示词

常驻指南、写入策略和整理提示词按当前会话领域选择；本地工具整理和远程 JSON 整理共用领域正文，各自使用实际支持的输出协议。未选择领域的新会话按预设/目录识别：含 RP 标记的名称走 RP，普通目录走 Coding，无目录走 General。弹窗初始选项仍为 RP，确认才成为显式选择；Coding、Mixed 与自定义页保持启用。「稍后」只推迟到离开后再次进入，检查失败会退避重试而不算作答。首次被观察为空白的会话，即使首条消息早于目录信息到达，也保留询问机会；不会追问历史会话。

| 领域 | 记忆重点 |
|---|---|
| Coding | 需求/验收、接口与调用链、不变量、根因与方案取舍、验证状态和接续点；工程笔记不写角色心理。必要代码保留最小片段与精确语义，不整页复制源码，也不因字数裁掉关键条件。 |
| RP | 有依据的瞬间、人物自己的反应、称呼与习惯、承诺、界限和关系修复；让回忆影响当下选择，不机械复述，不编造事实或自动升级亲密。 |
| Mixed | 模板要求按当前事项分开处理技术、人物与 OOC；不会自动更改会话领域。tags 只辅助检索，不代替 context 权限与知情边界。 |
| 通用 | 中性的事实、偏好、决定及理由、承诺与限制，不默认进入 RP。 |

新版默认提示词不会覆盖已有自定义文本；「默认已更新」提示会一直保留到保存该项或恢复默认。在「提示词」中逐项比较、合并或恢复，不必清空记忆库。领域路由和输出协议有自动回归测试，实际“人味”和长期记忆质量仍需真实对话评估，不能由模板测试保证。

## 安装

### 环境要求

| | |
|---|---|
| DSH | `>=0.2.0-rc.1`（web profile；2026-11-05 在 `0.2.2-rc.1` 上实测） |
| Node.js | `>=20.9` |
| 操作系统 | Windows / macOS / Linux（跟随 DSH web 宿主） |
| 可选引擎 | 仅在选择向量后端时需要 Python 3.11+。默认后端不需要 Python、embedding 服务或 API key。 |

### 方式一 — npm（推荐）

```sh
dsh plugin --profile web add dsh-memu-memory
dsh web
```

安装或更新后**重启宿主**。插件会出现在 **设置 → MemU**，右侧栏会出现 **MemU WebUI** 按钮。

> 如果你用的不是 `web` profile，把 `web` 换成你的 profile 名。较旧的 DSH CLI 也接受不带 profile 的 `dsh plugin add dsh-memu-memory`。

### 方式二 — npx（不全局安装）

```sh
npx @deepseek-ai/dsh plugin --profile web add dsh-memu-memory
npx @deepseek-ai/dsh web
```

### 方式三 — 本地源码（开发）

`lib/` 中的大部分 JS 直接运行，仓库**只有一个构建步骤：图谱引擎 bundle**；修改 `lib/webui/graph-view.js` 或其引擎模块后，先运行 `npm run build:graph`。克隆后把 checkout link 进 DSH profile，并加入 bundle：

```sh
git clone <本仓库地址> dsh-memu-memory
cd dsh-memu-memory
npm ci --legacy-peer-deps
```

在 profile 的 `package.json` 中：

```json
{
  "dependencies": {
    "dsh-memu-memory": "link:/你的绝对路径/dsh-memu-memory"
  },
  "dsh": {
    "profile": {
      "bundles": ["dsh-memu-memory"]
    }
  }
}
```

然后重启 DSH，装载符号链接的 checkout。图谱源码改动须先重建再重启；单独重启不会重新生成 `graph-view.bundle.js`。

### 可选 — 向量引擎（MemU）

默认 `agent` 后端不用这一步也能完整使用。可在 **设置 → MemU → 引擎与连接** 里安装，或在终端运行：

```sh
npx --package dsh-memu-memory dsh-memu-memory-setup
```

它会：

- 把锁定版本 `memu-cli==0.11.0b3` 装进 `~/.dsh/dsh-memu-memory/engine/<version>/venv`；
- 不装进系统 Python 或用户 site-packages，venv 里不留 `pip`；
- 按顺序尝试 PyPI 镜像（用户配置 → 清华 → 阿里 → pypi.org）；
- 没有可用 Python/pip 时，使用放在插件目录里的**锁定版本 uv**，不改系统 `PATH`；
- 下载约 150 MB，跑真实 smoke，并保留上一版本以便回滚。

默认 `memoryBackend="agent"` 使用词法召回，不调用 embedding 服务。启用向量库需选择 `memoryBackend="api"`，再以 `vectorSource="local"` 选择受管本地 embedding，或以 `vectorSource="api"` 选择已配置的兼容 embedding 端点（端点也可位于 localhost）。两种来源都接入 MemU 存储与检索；仅安装 MemU 引擎不会开启向量。

`memoryMode`（`local` / `cloud`）是 MemU 存储兼容设置，不是 embedding 开关或来源选择；保留 cloud 选项不意味着受管本地推理可被称为离线云存储。总结生成与向量路由独立：常规私有整理使用 Agent fork，显式远程总结动作使用其聊天端点，再经统一记忆写入路径提交。召回不使用 LLM 重排，也不会以 LLM 作为失败回退。精确记忆 id 仍走直达路径，插件不维护平行的向量数据库。

模型下载、运行时加载和 profile 切换须通过制品校验与迁移门槛。DSH rc.5 上的 **R3 pre-freeze 隔离实测**已使用既有本地运行时、模型与隔离数据库副本执行原生 embedding 和 MemU retrieve（49 项检查），见「实测证据与边界」；该轮未重新下载制品，也未覆盖全部切换/迁移路径。**最终验收仍待中央同一冻结树结果**，不能把 R3 写成最终通过。candidate 或 `pending` artifact 不代表可用。

## 第一次使用

1. 安装后重启 DSH。
2. 从右侧栏打开 **MemU WebUI**（或设置 → MemU）。
3. 新会话会问一次：这个对话要不要记忆——只用私有 / 只用全局 / 私有 + 全局 / 不用。「记住我的选择」之后不再问。选哪张卡就**同时定下两个开关**，侧边栏显示的就是你点的那张卡；高级区块里「选已有记忆库 / 新建记忆库」只改记忆落在哪个库，不改这两个开关。
4. 如果想按文件夹设上限，去 **文件夹**：文件夹可以禁止私有或全局记忆，对话里的开关会受这个上限约束。
5. 正常对话。私有记忆由 agent 自己写；**MemU 记忆** 墙用来审阅、编辑、归档、连边和导出。

文件夹策略是**上限，不是初值**：关掉文件夹开关会立刻夹住其中所有对话，重新打开则恢复每个对话自己的选择。两个开关都关的文件夹不弹窗、不建库、不注入。

## 模型工具

当前模型工具面共 17 个：

| 工具 | 作用 |
|---|---|
| `memu_private_remember` | 写私有记忆，支持来源、留存层、说出口径、可见性、标签、未了之事与附件引用 |
| `memu_private_remember_batch` | 用共享 `defaults` 批量写入私有记忆，逐项返回结果 |
| `memu_private_recall` | 关键词片段及独立词典区（最多 2 条、`[lex:termId]` 引用与 `matchedBy`），或精确 id 正文页（`view`、`offset`、`limitChars`、`revision`、可选允许的 `libraryId`）；搜索 `topK` 为 1–20 行硬上限，冲突只附关系指针 |
| `memu_private_list` | 列出当前作用域可用的记忆 |
| `memu_private_update` | 编辑，但不能绕过永久准入、复核或可见性规则 |
| `memu_private_feedback` | 凭明确反馈与理由记录确认、否认或无关，仅当前绑定私库；不从沉默推断、不删除记忆 |
| `memu_private_archive` | 归档，不删除 |
| `memu_private_unpin` | 用第一人称理由、配额和冷却边缘化一条永久记忆 |
| `memu_private_link` | 用证据连接记忆/实体，或更新关系快照；可裁决 `memu_private_link_suggest` 的不确定候选；不能删边 |
| `memu_private_link_suggest` | 为本轮整理写入的 id 刷新确定性边（已确认实体提及 / 字段证据），只返回不确定候选 |
| `memu_private_entity_merge_suggest` | 分批读取相似实体候选，并附带当前可见的关联记忆摘要和关系证据；名称只用于发现候选 |
| `memu_private_entity_merge_decide` | 使用当前 review token 和可见证据，对单个候选合并、排除或暂缓；置信度不足时转为暂缓 |
| `memu_lexicon_search` | 搜索准入的私有与全局词典：按域隔离时包含同域词典，即使该库没有普通记忆；旧口径才由跨库开关决定 |
| `memu_lexicon_propose` | 在绑定私库新增或更新词条，不写全局词典；普通条目即时有效，敏感触发词仍仅由用户管理 |
| `memu_global_recall` / `memu_global_list` | 按 domain 读取全局记忆；recall 支持片段或带版本的精确 id 正文页，不扩大既有准入 |
| `memu_status` | 存储健康、同步心跳、召回状态与图片回合状态 |

主 agent **没有**全局写入工具；全局记忆只由独立的 curator 生产。

## 隐私、权限与数据

**存在哪里。** 所有数据都在 `~/.dsh/dsh-memu-memory/`（或 `$DSH_MEMU_MEMORY_HOME`；没有新 `state.json` 时仍兼容旧的 `$DSH_MEMU_HOME` 与 `~/.dsh/dsh-memu`）：

```text
~/.dsh/dsh-memu-memory/
├─ state.json                 设置、文件夹策略、会话绑定
├─ index/<libraryId>.json     私有记忆正文（唯一真相源）
├─ index/global.json          全局记忆
├─ index/*.stats.json         按日计数（90 天滚动）
├─ index/*.media.json         附件元数据与引用计数
├─ index/*.entities.json      实体与关系快照
├─ attachments/<libId>/<sha256>.<ext>
├─ libraries/*.sqlite3        可选向量层（加速，不是真相）
├─ engine/<version>/venv      可选 MemU 引擎
├─ prompts/                   用户提示词覆盖
├─ backups/                   显式备份与切换前快照
└─ logs/                      仅安装日志
```

- **正文与图片在磁盘上不加密。** 目录位于你的 home 下。如果这不可接受，请不要把秘密写进记忆，并给磁盘开启系统级加密。
- **图片是用户主动选择的隐私数据。** 只采集宿主已准入的附件；`secret` 条目的附件不会通过只读路由返回；`never_say` 的 caption 不会回显。视觉描述服务默认启用，但只有在你配置端点后才会发送图片，可能产生费用；不会自动使用宿主凭据。
- **网络。** 没有遥测。外部请求只发生在：(a) 可选引擎安装器从你配置的镜像下载 Python 包/uv；(b) 你配置的 embedding 端点；(c) 可选的远程总结模型；(d) 你配置的视觉端点（默认启用；未配置端点前不会发起请求）。默认后端的记忆操作不发起外部请求。
- **Shell 与文件系统。** 可选引擎安装器在私有 venv 里使用 Python/pip（必要时用插件目录内的锁定 uv），不修改系统 Python、不装全局包、不改 `PATH`。记忆写入只发生在数据目录内；配置写入使用临时文件 + rename。
- **备份按运行时验证 venv。** Linux 的 Python 符号链接可正常使用，前提是 `sys.prefix` 指向所选的 `engine/` 内 venv。非空 SQLite 仍须在线快照并通过完整性检查；失败探测下一次立即重试，解释器或 venv 配置修复后会重新校验已缓存的成功结果。支持数据根目录的 Windows 短路径别名，备份目录重定向仍拒绝；诊断报告多次读取仍保留脱敏后的文件与行号。
- **删除。** 归档只是移出检索；永久删除是另一个受保护的、只对已归档条目开放的动作。删除对话只解绑，不删除记忆库。删除记忆库需要确认，并会先备份。

## 长工具回合中的外部消息

原生首步与 inbound 共用接纳凭据：记忆消息已进入历史后，人类消息事件迟到也不会再次触发同一轮召回，跨回合和重启同样生效。未经宿主证明的原生旧队列保留待重试，只有原始人类输入再次出现或被宿主接纳时才可召回；未接纳的失败提案仍能重试。预算中省略的图片引用保持各自的待处理归属。

第三方工具可以持续 waiting，让一个宿主 turn 保持打开。收到一批新的真实人类消息后，
本插件在下一次模型步骤前做一次有预算的增量召回，不另起模型调用，也不强制结束大回合。
同回合中的原生用户消息直接支持；普通日志、sleep 完成文本、失败工具结果和空轮询不触发。
这里不依赖或修改某个具体 waiting 插件。

推荐由接收插件在其自有 `ToolResult.meta.memoryInbound` 中提供这个完整对象：

```js
const batch = {
  type: 'dsh-memu-memory/inbound-batch',
  version: 1,
  producer: 'my-message-transport',
  batchId: 'delivery-42',
  messages: [{
    id: 'remote-message-18',
    role: 'user',
    context: { channelId: 'room-1', speakerId: 'person-7' },
    content: [{ type: 'text', text: '上次说的部署脚本在哪里？' }],
  }],
}
// 保留原始模型可见内容和原有元信息，不伪造一条 user/message。
return { content: originalContent, meta: { ...originalMeta, memoryInbound: batch } }
```

频道、角色、世界线和分支必须匹配会话已配置的记忆作用域；不知道的身份不要猜。
图片只能使用宿主已经准入的 `{ type: 'image', attachment: hostAdmittedRef }`，不传路径、URL 或像素字节。
若接收工具无法返回 meta，可把完整协议对象作为 JSON 文本返回，并在**外部消息工具白名单**里填写准确工具名。
不会从日志、代码围栏或未获准工具中抽取协议。

进程内也可导入 `dsh-memu-memory/integration` 的 `ingestInboundBatch`，
调用 `ingestInboundBatch({ sessionId, batch, ctx, session })`。
这只登记记忆工作：接收插件仍负责向模型交付原始新消息，不唤醒 agent、不新建用户回合、不替 agent 写事实记忆。

去重按 producer、频道、说话人和消息 id；换 batchId 重发不会重复处理同一消息。
去重窗口及全局 N 轮节奏按人类消息批次推进，不依赖一直不变的宿主 turn。
队列最多 32 条消息 / 8 张图 / 96 KB，单个外部文本块最多 4000 字符；超限明确拒绝，不静默丢旧消息，发送方应拆批。
召回失败保留队列并退避 30 秒，取消的步骤不消费；处理中又到达的新消息留给下一步。
运行中的 agent（包括 waiting 工具）和有待处理消息的会话不做睡眠整理；
静默窗口从真实消息活动或 agent 回到 idle 起算。
`memu_status` 的 `inbound` 显示待处理数量、逻辑计数与最近结果，`inbound_error` 显示降级原因。

## 兼容性与边界

- **宿主：** DSH `>=0.2.0-rc.1`，只使用公开扩展点（工具、注入、会话查询、子代理、slot、带前缀的 HTTP 路由），不修改宿主源码。核心面（13 个 `memu_*` 工具、guide 注入、设置页、右侧栏、前缀 RPC）已在 2026-11-05 的 `0.2.2-rc.1` 上实测，核对表见 [`docs/host-adaptation.md`](docs/host-adaptation.md)。可选的日期唤醒使用 `0.2.2` 起的宿主级 `ctx.schedule` 任务表；在 `0.2.0`–`0.2.1`（会话级提醒 API）上会识别出旧形状、跳过并只警告一次，不会每轮重试。
- **召回质量：** 默认后端是词法检索。语义召回取决于可选引擎和你选择的 embedding 模型；插件无法提升一个它不拥有的模型。没有跑过 LongMemEval、长期群聊/RP A/B 或「拟人度」评分——测试数量不是质量分数。明确的主题词法断层可压过名次归一后的弱竞争者；可识别的 QQ 包装和回复风格样板不参与断层证据，但不宣称理解任意样板或所有语言。
- **没有云同步、账号或跨设备同步。** 这是本地插件，没有服务端身份。
- **没有视觉时：** 图片记忆只是「指针 + 人写的描述」。插件不会声称看过像素。
- **v4 污染会话：** 历史 `format v4 message requires a producer-owned source kind` 行只能诊断，不能改写；插件不会编辑私有会话文件。
- **人格预设：** 注入监听、guide 投放与最终工具面分别验证。插件把监听挂到当前 agent context，并按条件在回合首步投放 `<memory-guide rules="…">`。工具可用性由预设声明与宿主 scope 决定，应在目标宿主核对实际请求工具表；插件使用公开扩展点，不修改预设文件。
- **通道复用会话 id + 切域重投：** IM 通道（`dsh-channel` 等）用确定性会话 id（`qq-dm-<uid>`）跨重启复用，宿主重建同名新会话时转录是空的。插件按宿主会话身份（`session.createdAt`；宿主不暴露时看回合号是否回到 1 加首条消息 id）比对绑定上的会话戳，换代就清掉上一代的 `guideRulesKey`/`anchorPushed` 并重新投放规则与锚点（1.4.1 起）；在此之前，这类会话可能整段都收不到 `<memory-guide>`。**切换记忆领域**同样重投：规则消息、锚点、当日纪念日、未了之事与时段氛围都按领域过滤，切域后全部按新领域重新投一次。规则消息的投放也与召回解耦：召回抛错不再连带吞掉它。
- **逾期与过时的收尾：** 短期草稿到期即退出召回，再保留 30 天后自动归档（不删除，正文仍可升回 `long_term`）；逾期承诺每回合最多提示 3 条、带日期的未了之事每天最多提一次，整理任务书会带上"欠账单列"要求按转录证据结案（`done`/`cancelled`/`expired`），周期扫描只写提示、永不改状态；`valid_to` 已过的条目不进召回，整理时归档或补正窗口。承诺是否兑现是事实问题，插件不替你裁决。
- **编码域的整理精度：** 种子保留对编码域更宽——带工具调用的回合一律保留（上限 120，默认 60），工具结果保留 2200 字、调用参数 1000 字；worker 路径的 turn-log 工具行 600 字、参数 400 字（默认 160/120），turn-log 关闭时的兜底压缩 1400/700（默认 400/300）。RP/通用域保持原额度；整窗仍受 500 事件、12k 文本/条、4000 字/条记录的总闸。
- **相对日期在写入时结算：** 「今天 / 明天 / 后天 / today / tomorrow」加上一个月日落成带年份的日期；只说「下个月某天」的记忆不产生日期，也不替它编一个。已经按 `MM-DD` 写进去的旧条目不会被改写——这条只对新写入生效。
- **不在范围：** 云端 MemU 联调、旧条目的 source 回填、已写坏 v4 消息的自动修复。

## 开发与验证

```sh
npm ci --legacy-peer-deps
npm run build:graph                       # 修改图谱源码后重建随包分发的离线资源
npm test                                  # 全量测试；真实引擎用例在未配置时按设计跳过
npm run check                             # 语法 + i18n 键对齐 + package.json
node scripts/acceptance-local.mjs         # 50 条自动验收
node scripts/migrate-visibility.mjs       # 报告（--apply 才重写）仍存着旧 session 级别的库
node --import ./tests/loader-register.mjs scripts/preview.mjs --port 7789
node scripts/make-readme-shots.mjs        # 对着上面这个预览重录本文档的截图
```

预览会在隔离示例数据上启动真实 WebUI：`http://127.0.0.1:7789/dsh-memu-memory/ui#/settings/memories`。

预览运行后，可在另一终端执行 `npm run test:graph-browser -- http://127.0.0.1:7789/dsh-memu-memory/ui#/settings/memories`，验证 200 节点、桌面/窄屏、拖拽、刷新稳定性、主题与加载重试。首次使用需执行 `npx playwright install chromium`；Windows 也可设置 `GRAPH_BROWSER_CHANNEL=msedge` 使用已安装的 Edge。压力数据仅在测试浏览器内拦截，不写入记忆库。图谱运行时不依赖 CDN，bundle 内不含第三方运行时代码，这一点记录在 `lib/webui/graph-LICENSE.txt`。

测试包含两条可选真实引擎集成用例：curator 写入需设置 `DSH_MEMU_TEST_ENGINE_PYTHON`，备份 venv/WAL 需设置 `DSH_MEMU_BACKUP_REAL_ENGINE=1`，环境未配置时明确跳过。自动验收由 `node scripts/acceptance-local.mjs` 执行；协议测试与真实模型语义质量验证分别进行。

## 文档

- 版本记录：[`CHANGELOG.md`](CHANGELOG.md)

[`AGENTS.md`](AGENTS.md) 是给改这个仓库的人的索引：哪个问题去哪份文件。
细节在 [`docs/`](docs/)：排错、改动流程、宿主事实，以及 UI、记忆语义与环境规则。

## 许可

[MIT](LICENSE) © dsh-memu-memory contributors。

可以自由使用、修改、分发和商用，只需保留版权声明与许可声明。软件按**现状**提供，不附带任何担保。

---

如果这个插件对你有用，欢迎带着宿主版本与最小复现来提 issue——记忆问题在同时有对话记录与存储状态时最好定位。
