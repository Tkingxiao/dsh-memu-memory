# P4 图谱分层与渲染

## 经典圆环恢复（2026-11-30 当前 WebUI）

关系图谱画布使用 `getGraph({overview:true,layout:'classic',libraryId,...})`，从首批起每批最多3000个真实节点，读到 `nextOffset:null` 后合成完整授权快照；全局索引和跨私有库画布同样读完。分页期间 revision 改变会报错，旧请求按查询与导航生命周期失效。经典响应为 `mode:'classic'`，不含网格 x/y；`bbox` 是聚合模型的历史范围，不能当作经典布局的实际坐标。经典模式忽略视口、簇与焦点选择，范围仍由库、域、会话和权限确定；搜索仍在服务端匹配。

经典页只要求边的起点在当前页，终点必须在同一授权查询的全部结果内，搜索时也保留跨页连线；其他 detail 消费者维持两端在当前页的原契约。前端完整拼页后才交给 `layoutFlower`，大图也不走矩形 Worker 预布局。实体、普通节点与远景点均画圆形；缩放和平移只改变相机，不再换成 bbox 子图。适应全图和最小缩放按经典布局的实际范围计算，可低于旧的 0.06 下限，物理仍与相机无关。

最多12个连通簇时，最大的簇留在中心，其外围节点依据中心花瓣的真实外缘、节点半径和各簇节点数沿弧长分配位置。外围簇优先填内圈，放不下时向外加圈；大簇分到更宽弧段，小簇使用较窄弧段，不再为整张外簇盘预留空半径。可变空隙和节点分离只按世界坐标计算，不读相机缩放。`tests/graph-view-geometry.test.mjs` 覆盖不同簇规模、中心边缘间距及外围节点相交；中心花瓣自身的大规模密集连接仍可能重叠，完整环形轮廓也不等于每个节点在适应全图下都可读。

管理列表继续有界 detail 分页，原聚合接口保留供其他调用方使用。完整经典画布的加载量与浏览器内存随 N+E 增长；下文历史聚合／规则网格的性能记录不代表经典全图的性能保证。本次 `scripts/check-classic-graph-browser.mjs` 使用独立临时库、真实 RPC 和实际 bundle，检查 3405 个节点、3397 条边在 1440px／390px 下分页完整、圆形绘制、全图入框、缩放不换数、搜索清空恢复相机，以及适应全图不重新请求数据并保留世界坐标；它是功能验收，不是十万节点性能测量。

## 集成契约

复用现有 `getGraph` RPC，不增加方法或模型工具。默认（不传 `overview:true`）保留旧图接口。

```js
getGraph({ overview: true, libraryId, domain, limit: 200, offset: 0 })
getGraph({ overview: true, scope: 'global', domain })
getGraph({ overview: true, libraryId, clusterId, limit: 3000 })
getGraph({ overview: true, libraryId, bbox: { minX, minY, maxX, maxY }, zoom: 1, limit: 3000 })
getGraph({ overview: true, libraryId, query, limit: 3000, offset: 0 })
```

返回 `{overview:true,mode:'clusters'|'detail'|'classic',revision,scope,positionScope,nodes,edges,clusters,totals,total,bbox,domains,limit,offset,nextOffset,truncated,clusterId,focusId}`。下列聚合／detail 选择规则适用于未传 `layout:'classic'` 的调用。

- `totals` 是权限及域过滤后的整图计数：`nodes/edges/memories/entities/missing/clusters/components`；`total` 是本次 bbox/cluster 查询的候选数。
- 簇节点 `kind:'cluster'`，含 `id/clusterId/componentId/count/title/representativeId/domain/domains/strength/averageDecay/x/y/bbox`。`strength/averageDecay` 是成员读取时平均强度，不是新写入的事实。
- 同一成员集合有稳定 SHA-256 派生簇 ID；先做确定性连通分量，超过 1000 成员的分量按稳定 ID 顺序分块。分块不是语义社区结论。
- 首层单批最多 200 簇；展开/近景单批最多 3000 节点。`nextOffset` 支持继续取批，不能拿首批个数冒充总量。
- `bbox` 用服务端预布局的世界坐标，支持对象或 `[minX,minY,maxX,maxY]`，非法坐标拒绝。`zoom>=1` 且传 bbox 选择近景；低 zoom 只返回与 bbox 相交的簇。返回的 `bbox` 是整图范围。
- 聚合边只有 `from/to/kind:'aggregate'/count/source`；详细边保留原证据元数据，仅返回两端都在本批的边。
- 无权访问的成员在聚类前就过滤，不用聚合计数、占位节点、代表标题或跨域边泄漏；权限完全复用原图规则（包括无会话管理读取口径）。不存在的簇和无权限簇同样报错。
- `query` 是可选字符串；原始输入与 NFKC 归一化后的长度均不得超过 256，服务端再 `trim().toLowerCase()`，非法类型或超长值在构建授权模型前拒绝。非空查询在完整授权模型上匹配节点 `id/title`，以及已记录边的 `note/kind/source/rule/evidence` 键和值；不读取记忆正文或任意 `content/body`。边元数据命中会返回其两端节点，结果按 `limit`（详情上限 3000）与 `offset` 分页，`total` 是当前授权搜索模型的匹配总数，`nextOffset/truncated` 表示是否还有页。
- 非空 `query` 进入 detail 搜索分支，服务端不再用旧的 `bbox/zoom/clusterId/focusId` 限制结果，响应中的 `clusterId/focusId` 为 `null`；空白查询等同不传 `query`，恢复正常概览／簇／视口选择。

## 聚合视图接法（其他调用方）

以下保留聚合视图的接法；当前 `GraphStudioPanel` 画布以文首经典圆环契约为准。聚合调用使用 `overview:true`，将返回的 `nodes/edges` 原样给 GraphCanvas；统计栏读 `totals`，不要读 `nodes.length` 充当全图规模。

点击 `kind==='cluster'` 的节点时保留 `libraryId/scope/domain/sessionId` 与原权限凭据，传 `clusterId:node.clusterId`。普通节点仍走详情/聚焦。返回全图时清 `clusterId/focusId`。

`createGraphView(canvas,{onViewport})` 在相机变化时通知 `{zoom,bbox:{minX,minY,maxX,maxY}}`，控制器的 `viewport()` 返回相同结构。视口请求需 trailing debounce，并用请求序号或 revision 丢弃过期响应；不要在绘制回调里无条件取数。传给画布的对象应保留 `overview`；为兼容只透传 nodes/edges 的调用，所有节点均有有限 x/y 时也按已布局坐标处理。

图谱搜索把输入原样交给服务端 `query`（服务端负责 NFKC／trim／lowercase 与 256 长度守卫），不要在画布上把已加载节点当作搜索全集。输入变化立即使旧请求失效，250ms trailing debounce 后才发下一次请求；带非空 `query` 的请求不携带旧 `bbox/zoom/clusterId`，并用请求序号／revision 丢弃迟到响应。清空搜索时回到原 `positionScope`，并由 GraphCanvas 在 update guard 内用搜索前保存的 `viewport()` 调用 `setViewport` 恢复实际相机；程序恢复不触发新的 `onViewport` 取数循环。搜索结果仍受当前权限、库、域和完整 memory context 约束，`total` 读取服务端搜索总量而不是当前画布节点数。

`view.setViewport(view.viewport())` 是真实引擎的同步相机恢复接口，返回是否接受的布尔值；也支持 `{x,y,zoom}`，其中 x/y 是 CSS 像素相机偏移。zoom 必须是 `[0.06,5]` 内的有限数值（经典模式用按全图范围计算的自适应下限），bbox 四边有限且严格有序，派生视口不可溢出或因数值精度退化；非法输入（含字符串、混用 bbox 与 x/y）及已销毁控制器返回 false，且无副作用。恢复保存的 zoom 和世界坐标左上角，画布尺寸变化后右下角按当前尺寸重算。程序恢复不触发 onViewport，避免搜索清空时再次取数；仅 zoom 改变时通知 onZoom，相同相机不额外产帧。它保留 positionScope、世界坐标、pin、anchor 和局部碰撞会话，重基进行中的拖拽／平移／双指手势，并取消可能自动 fit 的迟到 Worker 请求，不重新加热物理。UI 继续在 update guard 内调用即可。

2026-11-30 此接口已 build:graph（`recovery-p4-viewport-build-r1.log`，exit 0），真实引擎专项 `recovery-p4-viewport-tests-r1.log` 为 **51/51 pass、0 fail、0 skipped，exit 0**，含真实 bundle 控制器。中央统一 CRLF 并 build 后，六引擎文件仍与 scale-r6 完全一致；获独占安静窗口后仅复测一次 physics final-r10，**strict exit 0 / 七场景 targetsMet:true**，相机／屏幕恢复误差均为 0、无 viewport 回发、pin／物理保持、单次恢复绘制及零闲帧。原 physics-r9 仍保留 **exit 1 / targetsMet:false**（3k 桌面近景 pan P95 20.7ms）；该轮与 UI QA 重叠，不能擦掉失败或断言为必由争用引起。scale-r6 按 main 授权在六文件同指纹前提下沿用 **exit 0 / 八场景 targetsMet:true**，未重跑，也不改写原并发测量口径。最终量化结果、限制与 freeze 清单见文末「setViewport 最终冻结」；准确 API／完整 hash 见 `logs/recovery-p4-viewport-interface.md`。

簇展开后可由 UI 在数据到达时调用 `apiRef.current.fit()`；普通心跳不得反复 fit。把多库节点 ID 加前缀时，仍保留原始 `clusterId`，并以节点的 `libraryId` 路由展开。

`positionScope` 是完整权限视图键的稳定不透明摘要；revision、分页或视口变化不改它，库或权限上下文变化会改它。单库原样透传；多库合成画布需要控制器生成自己的稳定 scope。引擎用它隔离最多 4096 个离屏固定坐标，避免把另一权限视图的位置带回来。左拖释放保持世界坐标，`anchored/positionFixed` 不等于右键显式 pin；刷新和视口切换不会抹掉该坐标，切权限 scope 清除。

## 缓存与后续底座

聚类与邻接按 `indexReadRevision` 缓存；实体 sidecar 另以纳秒 mtime/ctime、大小及 inode 失效。缓存键包含数据目录、库、会话、完整 memoryContext、域和孤立实体选项，读取前始终执行原作用域守卫。graph-overview 与 recallRelations 倒排共用最多32项、估算合计48MiB、TTL120秒；不是每库48MiB，多个权限视图竞争同一上限。recallRelations 不再使用无上限 Map 或仅 mtime/size 的签名，无 revision 的调用方快照不留存。读错误不缓存为空图。模型内 CSR（Uint32 offsets + edge 索引）用于聚类、经典全图分页和派生故障回退；经典模式已持有完整 canonical 模型，不再额外打开磁盘邻接，其他 detail/focus 路径仍校验派生文件。估算不能冒充 RSS 上限，其他派生缓存和 canonical index 必须合并核算。

持久邻接已实际接入 private/global 的非经典 overview：`getGraphAdjacency` 在这些请求中打开并校验授权视图；detail 用一次 `selectMany({outgoing: ids})` 读边，focus 按每层 BFS 一次双向批读（深度最多 2），最后一次批读提取本页诱导边。批量行按原提取 ordinal 与当前 canonical 元数据的端点/kind 再核对，证据、标题不从旧文件取。非经典路径热模型命中也检查磁盘；缺失、过期、同长外改或读取中途损坏，当次 warn 并回到当前授权拓扑，尝试原子重建供下一请求使用。首轮 source 句柄不逐节点扫描，直接走模型 CSR。

Jason 模块将真实 `edges.idx` 放在 `rt/graph-adjacency/<permission-identity>/slot-{0,1}/`，含版本化边记录、出入 CSR offsets/行序表；checksum 保护 pointer、manifest、节点字典和边文件。双槽发布、fsync/rename、完整权限 key、source revision、sidecar signature、链接拒绝和安全回收由模块守卫。只持久化 ID/kind/ordinal，不持久化正文/标题/note/evidence 或原始权限键。派生文件可删可重建，源 JSON 是唯一事实。

独立持久元数据缓存最多16MiB/32项/120秒，不留整张边表；与上述48MiB分开计，图侧共64MiB的估算留存预算。磁盘命名空间另限16个身份和256MiB，两者不能混作内存上限。canonical index、其他 derived cache、临时构建 Buffer 和浏览器布局仍由中央合计；没有应用 <400MiB 的保证。活跃外进程占有发布锁时，读取和替换各有500ms等待预算，独立实测约1022.41ms后回源，保留对方锁和活跃发布，不能用普通热读值掩盖该争用代价。

### 十库经典全图读取优化（2026-12-01）

`scripts/bench-all-libraries.mjs` 使用独立临时数据、10库各3405节点，按真实跨库分页交错读取。优化前首批200、4项缓存且每页访问磁盘邻接；优化后首批3000、32项共享缓存且经典页复用模型CSR。字节预算不变，完整返回34050节点、34040边。

| 本机服务端采样 | 优化前 | 优化后 |
|---|---:|---:|
| 首次完整读取 | 8235.96 ms | 326.35 ms |
| 重复读取 | 6401.83 ms | 143.42 ms |
| 再次重复读取 | 6199.45 ms | 145.58 ms |
| 每轮请求 | 30 | 20 |

原始输出为 `logs/all-libraries-before.log`、`logs/all-libraries-after.log`。这是本机服务端测量，不含网络和布局。真实共享UI/RPC/bundle另用 `scripts/check-classic-graph-browser.mjs` 验证10库5250节点、5233边：1440px切到全部库277ms，390px为236ms，每次11个请求，节点身份不冲突且全部入框。截图和报告为 `logs/classic-graph-*-all-libraries.png` 与 `logs/classic-graph-browser-report.json`。它不代表任意库大小、硬件或十万节点全图的延迟保证；管理列表仍按60条分页。

冷构建仍从只读 canonical index 和 sidecar 提取授权图，完整聚类遍历 N+E（另有排序），冷文件校验也需全量 I/O。此处已接真实持久边表，但尚未把冷授权提取切到 P2 heads，不能宣称冷聚类 O(子图)。本分支不编辑 `lib/rt-index`。

## 渲染与降级

- 经典画布直接使用原花瓣圆环。其他已布局的 overview/detail 直接用服务端世界坐标，不做花瓣重排；其他无坐标的大图（默认 >=500）由 Blob Worker 一次预布局，后续图变化只接纳最新序号的坐标补丁，保持已有节点和固定点。Worker 不承担交互期积分，拖拽仍在主线程模拟完整连通分量和实际碰撞唤醒的邻居。
- Worker/Blob/URL 能力缺失、CSP、错误、坐标畸形、5 秒超时都会同步确定性降级，可从 `diagnostics()` 与 `onDiagnostic` 查看原因；dispose 终止 worker 并回收 object URL。
- 物理网格与命中网格用两级数值 Map，不依赖 8192 等固定 stride，负坐标和大坐标不碰撞；桶循环复用。物理按固定 60Hz 步长积分，每次 rAF 最多补 3 步；高刷新率不能加速弹簧，暂停后不补积压时间。碰撞查询范围由两端世界半径决定，先用平方距离排除无接触节点。
- 普通左拖统一使用完整连通分量，不再以 384 个节点或 8192 条边截断。pointermove 只移动拖点，形状弹簧按拓扑深度产生滞后和阻尼，连线约束限制相对初始几何的形变（原长的 40%，最少12、最多64世界单位），避免快速拖动留下过长连线。松手保持拖点，分支继续追上；后期放开方向约束，仅保留长度上限，给密集碰撞留出弯曲空间。原图已有的长边保留自己的原长，不把预布局强行缩成短边。
- 右键锁定点不被其他拖动解除；普通落点属于软锚点，下次拖动同分量时可被牵引，旧固定坐标缓存同步失效。无关簇只在实际碰撞时唤醒；释放后接触分支的弱弹簧先退场，形状力后退场，硬碰撞与连线长度投影持续到稳定，后期只要求圆形节点不重叠。已脱离接触的外来节点退役，完整拓扑成员不退役；取消日志保留全部已触及节点。`topologyNodes`、`maxExtension`、`unresolved/hardOverlaps/maxPenetration/convergenceLimited` 分别报告拓扑范围、超长残余、接触与收敛结果。可选 `maxNodes/maxEdges` 只供显式受限的接触求解，不截断拓扑；默认不设容量上限。
- 按住拖动时稳定后停止申请帧，下一次 pointermove 唤醒同一会话。释放通常预算120步，可处理的残余运动/碰撞最多延长到240步，减少动态效果时同步运行同一预算。不可解的固定点碰撞保留诊断并停止。指针捕获丢失不是松手；窗口事件继续跟踪直到真实 `pointerup` / `pointercancel`。完整连通分量开销随节点、边与碰撞密度增长；下方旧版384活动节点的帧耗时不代表当前大连通簇性能，也不承诺任意密集20k图每帧小于20ms。
- 拖动静态背景最多 16MiB，动态层重画所有活动成员及相接边，保留手动虚线、规则色与箭头；远簇仍保留。Worker 补丁、native hold/pin/relayout 以及刷新删除都会同步或失效障碍索引，取消拖动恢复局部节点，不产生幽灵障碍。没有静态 fixed-node 拖动替代路径，`diagnostics().fixedNodeDrag` 始终为 false。
- Canvas 视口裁剪后再绘制。远景点云省略普通边、标签与描边，簇保持数量标记；近景保持标签避让、键盘、tooltip、命中迟滞和右键固定。冷却后不自续帧，缩略图仍跟随 onPaint。
- >20000 节点尝试独立离屏 WebGL2 instanced points，经 drawImage 合到原 2D canvas，原截图和缩略图可继续使用。缺能力/初始化失败/丢上下文就回 Canvas；超量降级至最多约 8000 个普通点（交互焦点邻居额外保留）。这不扩大服务端单次 3000 近景节点上限，也不等同承诺任意密集 20k 图的物理性能。

## 可复现工装

连续重抓的连线约束也使用原始 `baseLen`：保存的方向参考向量最多等长于原始弹簧，再计算本次形变额度。前一次拖动未收敛时重新抓取，不会将已用的松弛量变成新原长。`tests/graph-view-geometry.test.mjs` 在距离滑杆40/100/220三档连续重抓10次，逐次断言原始长度上限和落点不回弹。

2026-12-01 弹性拖动回归：`tests/graph-view-geometry.test.mjs` 检查分支滞后/过冲/衰减、释放落点不动、700分支且超过8192边全量跟随、旧软落点/显式锁定/取消恢复，以及20k图中1000节点分量的碰撞收敛。`tests/graph-view.test.mjs` 比较60/120Hz模拟时钟。`node scripts/check-graph-elastic-browser.mjs > logs/graph-elastic-browser.log 2>&1` 通过真实鼠标轨迹验证561节点、桌面/390px/减少动态效果三场景，产出 `logs/graph-elastic-browser-report.json`（源码与bundle指纹、轨迹、连线、重叠、空闲帧）及拖动/落位截图。

```powershell
npm run build:graph > logs/recovery-p4-build.log 2>&1
node --import ./tests/loader-register.mjs --test tests/graph-overview.test.mjs tests/graph-view.test.mjs tests/graph-view-scale.test.mjs tests/graph.test.mjs tests/global-graph.test.mjs tests/graph-import-diagnostic.test.mjs > logs/recovery-p4-targeted.log 2>&1
$env:GRAPH_BROWSER_CHANNEL='msedge'
node --import ./tests/loader-register.mjs scripts/check-graph-browser.mjs --scale --strict > logs/recovery-p4-scale.log 2>&1
node --expose-gc --import ./tests/loader-register.mjs scripts/graph-scale-memory.mjs > logs/recovery-p4-memory.log 2>&1
node --import ./tests/loader-register.mjs scripts/graph-service-bench.mjs --strict > logs/recovery-p4-service.log 2>&1
node scripts/graph-physics-bench.mjs --strict > logs/recovery-p4-physics.log 2>&1
```

`--scale` 自起隔离 HTTP 服务和临时 JSON 库，不接触宿主；不传该参数仍是原来的真实 WebUI 回归。浏览器 channel 也可选已有 Chrome 或 Playwright Chromium。严格模式遇性能目标不达标返回 1，非严格模式照样记录每个目标真假。工装实测 fetch/parse/update/paint、缩放和实际鼠标拖拽的绘制间隔 P95、像素非空、零闲帧、键盘/tooltip；Worker 实际运行和禁用、WebGL2 实际运行和禁用分别留证。

2026-11-30，Windows / Node v24.15.0 / 本机 Edge headless，阶段证据：

- `logs/recovery-p4-targeted-r3.log`：60 tests / 60 pass / 0 fail / 0 skipped，exit 0。
- `logs/recovery-p4-scale-r4.log`：100k/99900 边聚合为 100 簇，服务端冷派生 1361.87ms、热 P95 6.14ms；该轮浏览器簇请求使用已缓存派生视图，不能拿 144.60ms 冒充冷派生端到端耗时。后续工装已把首次浏览器请求换成尚未缓存的域视图，复测结果另记。
- 同轮 3k 近景首屏 61.70ms（1440×900）/53.90ms（390×844），缩放 P95 6.20/5.80ms，拖拽绘制间隔 P95 12.80/12.00ms；Worker 3k 场景拖拽 12.50/11.30ms；20001 节点 WebGL2/Canvas 降级场景拖拽 15.70/17.60ms，全部像素、键盘/tooltip、零闲帧验证通过。它们是合成布局的本机证据，不是所有硬件或图密度的保证。
- `logs/recovery-p4-memory-r1.log`：100k 节点独立进程，canonical index 已预热，显式 GC 后图派生缓存增量 heap 40.51MiB、external 1.14MiB；缓存估算 38.74MiB、5 次热读命中。此脚本当次整个测试进程 RSS 362.74MiB 包含 canonical index 和模块等，**不得据此宣称应用总内存 <400MiB**。总缓存预算及多库/多权限视图并发峰值由集成方统一验收。

## 历史阶段验收（r8/r5；2026-11-30，当前以末节 r10/r6 为准）

本节的 physics-r8 与 scale-r5 是 setViewport 接入前的历史浏览器证据，保留用于追溯，不代表当前引擎的最终认证；当前 physics-r10 与沿用的 scale-r6 见后文「setViewport 最终冻结」。旧失败、并发口径和当时的源码指纹均不改写。

最终浏览器结果以 `logs/recovery-p4-scale-final.log` 为准，严格模式 **exit 1 / targetsMet:false**。该轮将首次浏览器 overview 请求换成未缓存的 `coding` 域视图，包含冷派生构建、序列化、fetch、parse、update 和首次 onPaint；canonical index 已由隔离 fixture 写入预热，不能当作磁盘冷启动证据。

| 场景 | 视口 | 首次 onPaint（ms） | 缩放帧间隔 P95（ms） | 拖拽帧间隔 P95（ms） | 目标 |
| --- | --- | ---: | ---: | ---: | --- |
| 100k 节点 → 100 簇，冷派生请求 | 1440×900 | 1075.90 | 6.30 | 11.00 | 通过 |
| 3000 近景节点 | 1440×900 | 54.80 | 6.30 | 12.40 | 通过 |
| 3000 近景节点，禁 Worker/WebGL | 390×844 | 53.80 | 5.80 | 12.50 | 通过 |
| 3000 旧图，实际 Worker 预布局 | 1440×900 | 67.70 | 6.10 | 12.40 | 通过 |
| 3000 旧图，Worker 缺失降级 | 390×844 | 67.80 | 5.80 | 11.90 | 通过 |
| 20001 节点，可选 WebGL2 | 1440×900 | 212.70 | 11.10 | 23.60 | 拖拽未达标 |
| 20001 节点，Canvas 降级 | 390×844 | 259.20 | 6.60 | 25.70 | 拖拽未达标 |

目标为首屏 <2000ms、缩放及拖拽帧间隔 P95 <20ms。所有场景的像素非空、tooltip、键盘和零闲帧断言通过；这不抵消最后两项性能失败。测量记录的是实际 onPaint 间隔，未独立采集平均 FPS，不能将 `1000/P95` 当作实测平均 FPS。每场景 42 个拖拽绘制样本；合成图、本机 Edge headless、无 CPU 限速，不外推真实稠密图、完整宿主 UI 或其它设备。

同轮服务端 100k 冷派生 1482.73ms、热读 P95 2.79ms；簇视图缓存估算 40.48MiB，48MiB 上限、10 次命中。与内存脚本的 38.74MiB 估算差异来自 fixture 字段及标题，不应混用为同一份内存样本。缓存上限是所有图视图合计的估算留存预算，不限制构建期间临时峰值，也不是所有 derived cache 的总上限。

本轮其它结果：

- `logs/recovery-p4-targeted-final.log`：60 tests / 60 pass / 0 fail / 0 skipped，exit 0，包含最后的已布局坐标兼容改动。
- `logs/recovery-p4-acceptance-final.log`：50/50 passed、0 failed、0 left for a human，exit 0；本轮未另跑完整 `npm test`，整树集成回归仍由主代理负责。
- `logs/recovery-p4-build-final.log`：`npm run build:graph` 成功；`logs/recovery-p4-check-final.log` 中 graph bundle 校验通过。
- `logs/recovery-p4-check-final.log`：exit 1，唯一失败为 `test-tracking`，共享仓库 13 个新增测试未跟踪或未暂存（含 P4 的 `graph-overview` 和 `graph-view-scale`）；语法、文本格式、i18n、bundle 和其余检查均通过。P4 未自行修改共享暂存区。
- `logs/recovery-p4-diff-final.log`：已有 P4 跟踪文件及共享 RPC 的 `git diff --check` 通过。
- 截图仍使用 `logs/recovery-p4-{overview,near,worker,large}-{1440,390}.png` 命名，存在的相应文件现为最终轮结果，会覆盖 r4 同名截图。

该历史阶段的集成剩余项包括 `onViewport`、持久边表和 >20k 交互；它们不再代表后续状态。当前 UI 已有 onViewport 转发及取数接线，由 UI agent 验证完整页面；本代理验证引擎控制器、独立真实浏览器及 graph 服务，不拿独立画布工装冒充完整宿主 UI 验收。新状态见本文前部契约与下节证据。

此前 P4 阶段写入范围包含 `lib/graph-overview.js`、`lib/graph.js`、`lib/global-graph.js` 与图引擎、工装等；共享 `lib/rpc.js` 仅改 P4 的 import 与既有 `getGraph` case 内 overview 分支。2026-11-30 本次有界碰撞修复只冻结 physics/graph-view/工装及本文档，不再冻结 backend：overview 与其测试现由 Lagrange 负责，main 继续负责候选管理，client 由 Averroes 接续。没有修改 client、候选区域、`lib/rt-index`、宿主或真实记忆数据；没有提交或发布。

## 真实物理与持久邻接收口（2026-11-30）

以下是后续真实物理版本的证据，取代上面的历史阶段结论。所有浏览器数据为本机 Windows / Node v24.15.0 / Edge headless、无 CPU 限速的合成负载；FPS 是实际 onPaint 平均回调率，不是显示器刷新率，不能由 1000/P95 换算。

`logs/recovery-p4-physics-browser-final-r8.log`（历史）：有界碰撞修复后严格模式 exit 0，七场景 `targetsMet:true`。3k 负载含 18,744 条边，20,001 负载含 124,960 条边；每 250 节点一簇，含密集局部连接和高阶 hub。它们有预布局种子，但拖动期间真正运行弹簧、斥力和碰撞，并检查邻居位移，不能用静态种子替代真实力学。其后 setViewport 接入并由 r10 重测，r8 不再是当前证据轮次。

| 场景 | 初始首屏 ms | 拖动 P95 ms | 平移 P95 ms | 缩放 P95 ms | 拖动 onPaint FPS | 实际移动邻居 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 3k / 1440×900 总览 | 222.20 | 6.70 | 11.30 | 5.80 | 181.82 | 115 |
| 3k / 390×844 Canvas 总览 | 101.80 | 6.80 | 11.30 | 5.80 | 180.18 | 161 |
| 3k / 1440×900 reduced motion | 95.10 | 6.60 | 5.90 | 5.90 | 180.21 | 115 |
| 3k / 1440×900 近景 zoom=1 | 105.30 | 6.00 | 12.50 | 6.40 | 181.01 | 100 |
| 3k / 390×844 近景 zoom=1 | 92.00 | 5.90 | 11.10 | 6.20 | 180.49 | 100 |
| 20,001 / 1440×900 可选 WebGL2 | 474.50 | 10.10 | 11.30 | 6.30 | 180.28 | 146 |
| 20,001 / 390×844 Canvas fallback | 483.00 | 10.70 | 11.80 | 6.40 | 178.79 | 181 |

表中近景首屏仍指先加载初始布局的 fetch/parse/update/首次 onPaint，随后才把相机变成 zoom=1，不冒充独立近景重新加载耗时。七场景都断言释放位置误差 0、pointer 位移正确、世界圆重叠 0、额外间距收敛、无容量饱和、离屏后固定坐标恢复、tooltip/键盘、相机通知和冷却后零闲帧。拖动前后强像素与 12×8 区域覆盖也有断言，防止只剩拖点或远景消失仍被算作非空。

可选 20k 的按下首次反馈仍为 32.4/27.9ms，不能声称所有交互延迟都 <20ms。主测默认 3k 近景按下首次反馈为 18.2/15.2ms。整图 relayout/力滑杆的 20k 浏览器性能未作承诺；达到每帧 384 活动节点或 8192 相接边的拖动仍保留饱和历史，只有分帧传播真正收敛后当前限制才解除，不保证任意密度都零碰撞。互相重合的旧 pin 或整个活动前沿均有接触等不可解约束会保留残余与 `convergenceLimited` 并停止产帧。

`logs/recovery-p4-scale-final-r4.log` 是额外的 100k 聚合/旧图/规则格状拓扑工装，已补冷却后的几何守卫，**严格模式 exit 1 / targetsMet:false**。100k/99,900 边聚为 100 簇，服务端首次派生含发布 1187.83ms、热 overview P95 123.29ms；首次浏览器冷域请求 1207.50ms，包含派生/序列化/fetch/parse/update/paint，canonical index 已由 fixture 写入接纳，仍不是磁盘冷启动。所有八场景的首屏和拖动/缩放 P95 目标通过，但 20,001 节点的 390px Canvas 规则格状场景释放后有 1 对世界圆重叠，并显式 `saturated:true/convergenceLimited:true`；不能把该工装只按帧率称为通过。该轮默认 3k 和真实 Worker/禁 Worker 场景的冷却后重叠均为 0、无饱和，几何守卫通过。其它 20k 场景几何通过不消除这个失败边界。较早 `scale-final-r3` 的 `targetsMet:true` 只包含旧首屏/帧目标，不能用它覆盖新增几何失败。

本次定位与修复取代该失败作为当前状态，保留 r4 历史：`logs/recovery-p4-capacity-diagnosis-r1.log` 在每 pointermove 1/2/3/4 帧下都复现同一对 `mem-000000`（固定拖点）与 `mem-002731`（未入活动集的自由节点），穿透 11.541997，边集只有 402，根因为沿路成员耗尽 384 名额，而非 8192 边上限。原场景、世界半径、阈值、路径均未改；新增两条确定性回归先在修复前失败，完整日志 `recovery-p4-capacity-before-r1.log`。释放后的有界退役使自由终点可被唤醒；旧 pin 和固定拖点不移动，取消恢复包括退役成员，并有背景缓存版本和幽灵障碍守卫。

`logs/recovery-p4-scale-final-r5.log`（历史）：相同八场景严格模式 **exit 0 / targetsMet:true**。原 20k/390px 失败场景首屏 167.20ms，拖动帧 P95 8.60ms、缩放帧 P95 6.30ms、拖动 onPaint 177.33 FPS；释放后世界重叠 0、间距残余 0、`convergenceLimited:false/capacityLimited:false`。`saturated:true` 历史没有清除，记录退役 383 次、最终活动 5 个、累计实际移动 385 个节点。工装仍对完整世界图做原几何断言，并新增明确的当前残余检查；不再拿历史容量命中直接冒充当前失败。100k 服务端首次派生 1144.59ms、热 overview P95 110.91ms，首次浏览器冷域请求 975.40ms，冷启动口径与 r4 相同。最终窄屏截图 `logs/recovery-p4-large-390.png` 已实看，远景仍为原工装规则网格，修复不改种子或隐藏节点。其后六引擎指纹保持一致，scale-r6 被授权沿用；r5 不再是当前 scale 证据轮次。

`logs/recovery-p4-capacity-tests-r2.log`：图引擎专项 **46 tests / 46 pass / 0 fail / 0 skipped，exit 0**。扩大合跑 `logs/recovery-p4-combined-final-r2.log` 为 **198 tests / 196 pass / 1 fail / 1 skipped，exit 1**；失败是 `graph-cascade.test.mjs` 的升级整理“备份可用时允许写入”断言，未在本轮物理范围修改。单独复跑该项 `logs/recovery-p4-cascade-isolated-r1.log` 为 **1/1，exit 0**，不能据此把合跑改称全绿，交中央统一核对。新增取消守卫首轮曾因 fixture 缺省字段与显式 undefined 的对象等价断言失败（`capacity-tests-r1.log`），按引擎真实节点形状显式初始化后重跑通过；几何断言未放松。

最终截图已实看：

- `logs/recovery-p4-physics-3000-1440-motion-near-drag.png`：近景拖动中的真实活动邻居与相接边。
- `logs/recovery-p4-physics-3000-390-motion-near.png`：窄屏释放后标签、节点和边。
- `logs/recovery-p4-physics-20001-1440-motion-drag.png`：WebGL2 总览拖动时远簇保持非空、未只剩拖点。

`logs/recovery-p4-service-final-r1.log`：实际 private graph 服务、3k/18,744 边，首次提取/聚类/发布 202.90ms；三次热 detail 为 224.63/223.77/234.52ms（P95 234.52ms），每次 13 open、322 lstat、2999 read；focus 深度 1、88 节点/268 边为 191.09ms。读的是真实 `edges.idx`，不是只测纯模型。该日志保留后端与工装前后 SHA-256，`unchanged:true`。旧逐节点实现的同图基线为 166,605.66ms、483,228 lstat，见 `recovery-p4-adjacency-service-baseline.log`；基线非严格模式 exit 0 只表示脚本完成，`detailUnder2s:false` 明确失败。

`logs/recovery-p4-combined-final-r1.log`：graph 服务、持久邻接、几何、渲染、旧图与 auto-link 守卫合跑 **161 tests / 160 pass / 0 fail / 1 skipped，exit 0**。唯一 skip 是 Windows 不承诺 POSIX 0600 模式位，symlink/junction/hardlink 守卫实际运行。覆盖管理/session/context/domain 物理视图隔离、index 同长外改并恢复 mtime、sidecar 改名、无写入到期失效、读取中途损坏的同请求回源、私有/全局真实区段读取、canonical 证据 ordinal、recallRelations 旧弱签名回归及无 revision 快照不缓存。Jason 模块与 Lagrange 独立复核的冻结/争用证据见 `logs/recovery-p4-adjacency-interface.md`；这里不把双方重复跑到的用例相加成新覆盖。

`logs/recovery-p4-memory-final-r3.log`：100k 单独进程，先发布、再实际载入持久元数据后显式 GC，增量 retained heap 42.42MiB、external 1.91MiB；模型缓存估算 39.50MiB，持久元数据约 6.66MiB。该次测试进程 RSS 366.54MiB，包含 canonical cache 和模块且受临时分配影响，**不是应用总内存 <400MiB 的保证**。graph 两个估算缓存上限仍合计 64MiB，没有因加入 recallRelations 再增加一份预算。早先 `memory-final-r2` 在载入持久元数据前取样，不用它声称已测全部邻接留存。

历史失败完整保留：physics r1 曾有 0.238 世界单位重叠；r4 曾有 3k 桌面近景平移 P95 23.7ms；adjacency integration r2 的旧逐记录 IO 断言不兼容合并读取；integration r4 曾误用不存在的 `state.peekBinding`；targeted r3 曾撞上共享 RPC 尚未补齐的实体候选导出；scale r1 曾在真实释放碰撞还未结束时按固定 50ms 判闲。修复与重跑不抹掉这些日志。

`scripts/graph-artifact-provenance.mjs` 在性能工装开始时实际运行 bundle 漂移校验、保存所有引擎模块及 bundle 的 SHA-256，结束时核对文件未改且 HTTP 实际服务的 bundle Buffer 与同一指纹吻合。该历史阶段 physics r8 与 scale r5 的引擎指纹相同，均含 `bundleMatchesSource:true/buildCheckExit:0/unchangedAndServedBundleVerified:true`；加入 setViewport 后最终证据已改为下节的 physics-r10／scale-r6。当前源码及工装冻结指纹见 `logs/recovery-p4-physics-freeze-final.json`，仅覆盖图引擎/测试/工装/本文档；不占用 Lagrange 的 overview 或 main 的 graph 候选区域。旧服务与内存测量属于各自当时源代码的独立证据，不在本次物理清单冒充重新认证。

实体管理与 UI 接续建议：复用 `listEntities/createEntity/renameEntity/deleteEntity/mergeEntities/suggestEntityMerges/confirmEntities/linkEntries/unlinkEntry/purgeAutoLinks/clearLinkSuppression`；候选只展示、逐条二次确认，影响数取 RPC。候选拒绝/恢复由 main 在既有 entities sidecar 中按锁保存，前端由 Averroes 接续，本代理不改 client。完整宿主 UI、中央全量 npm test/acceptance/check 由 main 最终统一验收，以上专项和独立浏览器工装不替代整树结论。

## setViewport 最终冻结（2026-11-30）

中央完成统一 CRLF／`build:graph`（`logs/recovery-final-build-r1.log`，exit 0）后，明确暂停其他 owner 的浏览器／测试／性能作业，提供独占窗口。本代理只运行一次原 `node scripts/graph-physics-bench.mjs --strict`，未改 fixture、场景、采样或 `<20ms` 断言；`logs/recovery-p4-physics-browser-final-r10.log` 为 **实际 exit 0、七场景 targetsMet:true**。实际进程退出记录见 `logs/recovery-p4-physics-r10-exit.json`，六文件运行前核对见 `logs/recovery-p4-physics-r10-preflight.json`。

| 场景 | 初始首屏 ms | 拖动 P95 ms | 平移 P95 ms | 缩放 P95 ms | 拖动 onPaint FPS | 移动邻居 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 3k / 1440×900 总览 | 167.20 | 6.80 | 6.10 | 6.00 | 165.59 | 115 |
| 3k / 390×844 总览 | 97.10 | 6.60 | 10.90 | 5.90 | 179.66 | 161 |
| 3k / 1440×900 reduced motion | 91.50 | 6.30 | 6.00 | 5.90 | 179.93 | 115 |
| 3k / 1440×900 近景 zoom=1 | 105.90 | 7.00 | 13.50 | 7.00 | 180.70 | 100 |
| 3k / 390×844 近景 zoom=1 | 107.20 | 6.40 | 11.40 | 6.30 | 180.59 | 100 |
| 20,001 / 1440×900 WebGL2 | 452.40 | 9.80 | 11.30 | 6.10 | 180.31 | 146 |
| 20,001 / 390×844 Canvas | 430.00 | 8.80 | 11.20 | 6.10 | 178.22 | 182 |

七场景世界重叠／`unresolved` 均 0，释放位置误差 0，真实局部邻居移动；恢复的 zoom／bbox 与屏幕位置误差均 0，世界坐标／pin／anchor／物理诊断不变，`viewportEchoes:0`，相机恢复只绘制一次，冷却后零闲帧。按下反馈另测：3k 近景 16.1/15.2ms，可选 20k 为 25.1/27.1ms，仍不能宣称所有输入延迟均 <20ms。FPS 仍是本机 Edge headless 的 onPaint 回调率，不是显示器刷新率；近景首屏仍按最初加载后再 zoom=1 的既定口径，不外推硬件或任意图密度。最终三张近景／窄屏／20k 拖动截图已实看，路径沿用前节，对应文件现在为 r10。

scale-r6 未重跑。运行前与结束后的六文件指纹均与它及 physics-r10 完全相同，按 main 授权保留 `logs/recovery-p4-scale-final-r6.log` 的八场景 **exit 0 / targetsMet:true**。原失败的 20,001/390px 规则格状场景：首屏 163.30ms、拖动 P95 9.20ms、缩放 P95 6.30ms、拖动 onPaint 177.32 FPS；世界重叠／残余 0，保留 `saturated:true` 历史且 `capacityLimited:false`。此处的原测并发 UI QA 事实不变，也未重新测当前 backend 服务性能；不将保留证据冒充本次独占 scale 重跑。

physics-r9 原失败完整保留：同一引擎／工装的 3k 桌面近景 pan P95 20.7ms、strict exit 1；同时存在 UI QA，只有这次受控独占 r10 按原阈值通过，不能据此断言争用是唯一原因。原几何／容量限制、不可解 pin、20k 按下延迟、应用总内存和中央验收边界继续有效。

`scripts/graph-freeze-manifest.mjs` 现在核对 physics-r10、沿用的 scale-r6、七组真实相机恢复审计、实际退出记录和六文件前后一致，保留 r9 与旧 combined 失败为历史证据。冻结输出仍为 `logs/recovery-p4-physics-freeze-final.json`，执行日志 `logs/recovery-p4-physics-freeze-r10.log`。这里只修改 owned 文档／freeze 脚本与 logs，六引擎源码／bundle 未再改动；未重启重型测试，中央可继续整树验收。
