# 图谱契约、分层与渲染边界

本文记录当前关系图谱的读取契约、缓存/持久邻接边界、画布渲染与可复现工装。实现分在
`lib/graph.js`、`lib/graph-overview.js`、`lib/graph-adjacency-index.js`、
`lib/webui/graph-view.js` / `graph-local-physics.js` / `graph-webgl-renderer.js` 与
`lib/client-src/graph/`。

## 经典全图与概览接口

当前画布调用 `getGraph({ overview: true, layout: 'classic', libraryId, ... })`，从首批起每批最多
3000 个真实节点，自动读到 `nextOffset: null` 后拼成完整授权快照；全局与跨私有库画布同样读完。
分页期间 revision 改变会报错，旧请求按查询与导航生命周期失效。经典响应为 `mode: 'classic'`，
不含服务端网格 `x/y`；`bbox` 仍表示聚合模型范围，不是经典节点坐标。经典模式忽略视口、簇与焦点，
范围只由库、域、会话与权限确定；搜索仍在服务端匹配。

非经典调用继续支持原 `overview: true` 契约：

```js
getGraph({ overview: true, libraryId, domain, limit: 200, offset: 0 })
getGraph({ overview: true, scope: 'global', domain })
getGraph({ overview: true, libraryId, clusterId, limit: 3000 })
getGraph({ overview: true, libraryId, bbox: { minX, minY, maxX, maxY }, zoom: 1, limit: 3000 })
getGraph({ overview: true, libraryId, query, limit: 3000, offset: 0 })
```

- `totals` 是权限与域过滤后的整图计数；`total` 是当前查询候选数。首批簇上限 200，
  展开/近景节点上限 3000；`nextOffset/truncated` 表示还有后续页。
- 簇节点 `kind: 'cluster'`，带稳定派生 ID、成员数、代表节点、域、强度与聚合坐标；同一成员集合
  得到稳定 SHA-256 ID。先做确定性连通分量，超过 1000 成员的分量按稳定 ID 分块，分块不是语义社区。
- 聚合边只有 `from/to/kind:'aggregate'/count/source`；详细边保留原证据元数据，并保持授权、
  完整 context/domain 边界。无权访问的成员在进入聚类前过滤，不返回占位节点、代表标题或跨域边。
- `query` 为可选字符串，原始与 NFKC 规范化长度均不超过 256；服务端匹配节点 `id/title` 及已记录边的
  `note/kind/source/rule/evidence`，不读取记忆正文。非空查询走 detail 搜索分支，不携带旧
  `bbox/zoom/clusterId/focusId`；搜索期间 `clusterId/focusId` 为 `null`。
- `bbox` 可使用对象或 `[minX,minY,maxX,maxY]`，非法/反向坐标拒绝；`zoom>=1` 的 bbox 为近景选择，
  低 zoom 只返回相交簇。`nodeKind/nodeStatus` 在授权与域过滤后、分页前执行；管理列表走
  `management: true` 的有界 detail 分页。
- 经典页只要求边的起点在当前页、终点属于同一授权查询全集，因此跨页连线完整；其他 detail
  消费者维持两端都在当前页的原契约。

## 画布与物理约束

- **经典布局**：完整快照交给 `layoutFlower`，不走矩形 Worker 预布局；最多 12 簇时，外围弧段从中心
  花瓣真实外缘起算，按节点半径、簇大小与圆周弧长由内向外填充，不为整簇盘预留空环。实体、普通
  节点与远景点均为圆形；适应全图与最小缩放按实际范围计算，可低于旧 `0.06`，但不改世界坐标。
- **相机不进入物理**：缩放只影响绘制与命中半径；斥力、弹簧原长和硬分离阈值始终使用世界坐标与
  节点半径。`tests/graph-view.test.mjs` 防止把相机缩放重新交给物理。
- **完整连通分量拖动**：普通左拖不再按 384 节点/8192 边截断。pointermove 只移动拖点，分支由按
  拓扑深度阻尼的形状弹簧与连线约束跟随；连线限制相对初始几何的形变（原长 40%，至少 12、最多 64
  世界单位），既有长边保持原长。松手固定拖点，分支释放动能并收敛；下一次拖动可牵引普通软落点，
  右键锁定点不被解除；取消恢复全部已触及节点。
- **固定步长与零闲帧**：物理按 60Hz 积分，每次 rAF 最多补 3 步；暂停后不补积压。冷却完成、
  无交互时不申请下一帧；缩略图只跟随主画布 `onPaint`，不自行轮询。
- **降级与上限**：Worker/Blob/CSP/畸形坐标/5 秒超时同步回退主线程；Worker 只做初始预布局，不承担
  交互积分。超过 20000 节点尝试离屏 WebGL2 instanced points，失败则回退 Canvas，超量时普通点降级到
  约 8000 并保留交互邻居。全屏可解约束下仍可能出现重叠或 `convergenceLimited`；密集图成本随完整
  连通分量增长，不能把 3k 结果外推到任意 20k/100k 交互。

## 缓存与持久邻接

- `graphOverview` 与 `recallRelations` 共享一个最多 32 项、估算 48 MiB、TTL 120 秒的有界缓存；
  它按库、会话、完整 context/domain 与权限视图隔离，读取前仍执行作用域守卫。
- `graphAdjacency` 元数据缓存独立最多 16 MiB / 32 项 / 120 秒，不保留整张边表或正文。
- 持久邻接放在 `<dataDir>/rt/graph-adjacency/<permission-identity>/slot-{0,1}/`，含 checksum 保护的
  pointer/manifest/节点字典/出入 CSR 边文件；只保存 ID、kind 与 original ordinal，可删可重建，
  JSON 仍是唯一事实源。命名空间最多 16 个身份、磁盘双槽合计至多 256 MiB。
- 非经典 overview/detail/focus 读取会校验授权视图与源指纹，缺失、过期、同长外改或中途损坏时
  回退当前授权拓扑并尝试原子重建。经典模式已持有完整 canonical 模型与 CSR，不再额外打开磁盘邻接。
- 缓存字节是估算，不是 V8 精确堆大小或进程 RSS；canonical index、图模型、构建临时量、浏览器内存与
  GC 峰值必须分开核算。

## 可复现测量

```powershell
npm run build:graph
node --import ./tests/loader-register.mjs --test tests/graph-overview.test.mjs tests/graph-view.test.mjs tests/graph-view-scale.test.mjs tests/graph-view-geometry.test.mjs tests/graph.test.mjs tests/global-graph.test.mjs tests/graph-import-diagnostic.test.mjs
node scripts/check-classic-graph-browser.mjs
node --import ./tests/loader-register.mjs scripts/check-graph-browser.mjs --scale --strict
node --expose-gc --import ./tests/loader-register.mjs scripts/graph-scale-memory.mjs
node --import ./tests/loader-register.mjs scripts/graph-service-bench.mjs --strict
node scripts/graph-physics-bench.mjs --strict
node scripts/bench-all-libraries.mjs
```

浏览器工装启动隔离服务与临时数据，不改用户库；严格模式在性能目标未达标时退出 1。截图、轨迹和
当前源码/bundle 指纹由脚本生成的报告保留，不写入运行中用户目录。

当前可复核边界（Windows / Node 24.15 / 本机浏览器，合成负载，非 SLA）：

- 3k 近景与 20k 总览的拖动/缩放帧间隔 P95 在本机可达 6–10 ms；20k 按下首次反馈约 25–27 ms，
  不能宣称所有交互延迟都低于 20 ms。近景首屏为加载后再 `zoom=1` 的既定口径。
- 100k 聚合/近景压力工装中，服务端冷派生约 1.1–1.5 秒、首次浏览器冷域请求约 1 秒、模型估算
  留存约 40 MiB；这含预写入 canonical index，不是磁盘冷启动或应用总内存保证。20k/390px
  规则格状场景可能留下有界重叠或饱和诊断，不能只看帧率称为通过。
- 十库 5250 节点、5233 边的浏览器经典全图读取约 236–277 ms、每次 11 个请求；完整经典画布内存
  仍随 N+E 增长，不代表十万节点全图有相同延迟或内存上界。

验证主要看：节点/边零丢失与授权隔离、分页期间 revision 失效、跨页边、拖动手势与取消恢复、
冷却后零闲帧、几何重叠/收敛诊断、WebGL/Worker 降级、以及 `graph bundle --check` 漂移门禁。
