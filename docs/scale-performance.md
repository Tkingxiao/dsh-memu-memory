# 规模性能、只读索引与派生缓存

## P1 契约与范围

`readPrivateIndex(libraryId)` / `readGlobalIndex()` 返回进程内共享的深冻结视图。常规缓存命中只做文件 stat 与取视图，不克隆正文；禁止修改或直接保存视图。纯读调用方只克隆最终返回的少量结果，使公开 list/recall/提醒结果仍可由消费者修改。`loadPrivateIndex` / `loadGlobalIndex` 继续提供独立可变快照，写入基线保持原始文件内容，用锁内逐条 CAS 合并独立条目修改、拒绝同条目并发冲突。旧 visibility 的升级仅发生于视图；单纯读取不会重写真实库，后续普通写入才持久化升级。

设置环境变量 `DSH_MEMU_INDEX_COW=0` 后重启，可退回双克隆基线与独立可变读取快照；不迁移或删除数据。默认开启的改动不放宽可见性、context/knownBy、disclosure、有效日期或维护资格门。

已迁移 `lib/memory.js` 内召回源读取、跨库读取、结果校验、索引列表与精确读取、补偿前后状态对照、到期承诺/开放事项/cue 候选。写入、复核、归档、删除/恢复、import 及访问/注入记账保留可变快照。低频管理预览、写入前检查及其他模块消费者仍走兼容 API。`rpc.js:browseWall` 与现有 `graph.js:getGraph` 没有在本阶段改写；它们仍可克隆或扫描整库，不能据热只读指标推断面板已常数化。

后续P2/P3/P4已接入只读分页、图谱概览和rt，以上“本阶段”仅指历史P1。当前超过2048条的大库源端BM25回退/影子oracle逐文档计算完整授权N/df/totalLen，只保留本次查询与证据词候选，不再物化第二份全库corpus。公式、分词、日期加成、原始tie顺序不变；这是有界内存回退，不是低延迟索引替代品。`tests/rt-index-integration.test.mjs`核对独立buildCorpus/BM25数值及off/shadow/on实际ID/日期/evidence一致。默认shadow仍有完整源端扫描成本，不能把on模式热读延迟宣传为默认shadow延迟。

## 修订、衰减与资格

词法 corpus 的正文/tag/context 等语义指纹移至冷加载入库和成功写入时计算；热读通过对象修订取键，不再逐次 hash 全部正文。注入/访问次数与向量观测字段不改变词法正文修订；访问次数仍影响强度，语义结果缓存沿用原有写入 revision 失效。

修订键另含宿主日历日与精确 expiresAt 区间：常规取键 O(1)，跨过期边界或时钟回退时二分查找下一个边界。valid_from/valid_to 与 expiresAt 的资格谓词依旧逐次执行，不受衰减时间桶延迟。按 binding/session/context/sceneTime/automatic/disclosure/speaker 与来源库组合区分 corpus；不可见条目在进入 BM25 文档频率统计之前剔除。

`decayStrength` 以冻结条目身份（可变条目用相关标量签名）加一小时时间桶保存派生分数；日期解析可复用，但无有效日期仍沿用原有“无年龄”回退。不修改 updatedAt、事实、状态或强度落盘字段。WeakMap 只挂在已有条目生命周期上，每条目至多保留一份派生记录；不额外强持有记忆正文。

## 有界缓存与诊断

统一实现见 `lib/bounded-cache.js`；不新增依赖。LRU 同时限制条数、估算字节和非滑动 TTL：

| 缓存 | 上限估算字节 | 最多项 | TTL |
|---|---:|---:|---:|
| index | 256 MiB | 64 | 300 s |
| lexicalCorpus | 96 MiB | 32 | 60 s |
| recall | 16 MiB | 256 | 120 s |
| rtIndex snapshots | 96 MiB | 16 | 60 s |
| rtIndex term blocks | 8 MiB | 512 | 60 s |
| rtQueryViews | 32 MiB | 32 | 60 s |
| indexPages | 24 MiB | 32 | 60 s |
| backupRetentionDigests | 2 MiB | 4096 | 120 s |
| graphOverview | 48 MiB | 32 | 120 s |
| graphAdjacency metadata | 16 MiB | 32 | 120 s |
| lexiconRecall selections | 8 MiB | 64 | 60 s |
| lexiconRtControllers | 256 KiB | 32 | 300 s |
| lexiconRtQueue | 128 KiB | 32 | 120 s |

`getState.recallCache.caches` 与 `recallCacheStats().caches` 仅暴露数值缓存统计；`getState.rtIndex` 另有构建、回退和影子比对计数，不含键、库 id、标题或正文。估算包含 Map/Set 和 TypedArray；`bytes` 不是 V8 精确堆大小，更不是进程 RSS。当前表中派生缓存容量合计 346.375 MiB，另计真源 index 256 MiB 和词典真源快照 64 MiB；词典与记忆共用底座snapshot/term预算，不重复增加一套96/8 MiB。图邻接元数据独立16MiB预算，磁盘双槽合计至多256MiB、最多16个身份，不保留整张边表或正文。另有一个小型在途词典构建任务估算。写入快照、JSON 解析、调用方强引用和 GC 峰值不在保留缓存容量中，不能直接据此认定实际派生层常驻内存已达标。下文 P1 历史测量仍保留其当时的 128/32 MiB 配置。

**单项超限降级**：大于 maxBytes 的索引/corpus/结果不进入相应缓存，oversized 自增；仍按原路径正确返回。本次调用不丢事实，也不将已有大索引拆分。后续索引读取可能重新 parse/hash/freeze，不能称为热命中；词法 corpus 同理重新构建。容量/TTL 驱逐可观测，缓存不会为了“大库热读”暗中突破预算。本轮 100k fixture 未触发超限，不能据此保证任意 100k 正文或附件规模都能保留；超限分支由有界缓存单元测试验证，真实超大索引反复冷载尚未单独压测。

## 可重复测量

```bash
npm run bench:scale -- --label local --out logs/scale-local > logs/scale-local.log 2>&1
npm run bench:scale -- --sizes 1000,5000 --samples 7 --seed 1444 --label compare --out logs/scale-compare > logs/scale-compare.log 2>&1
npm run bench:scale -- --sizes 20000,100000 --samples 3 --operations coldLoad,hotRead,privateList,browseWall,getGraph --label large-read --out logs/scale-large-read > logs/scale-large-read.log 2>&1
```

默认 N=1000/5000/20000/100000，固定 seed=1444。每规模在独立进程与唯一临时 DSH_MEMU_HOME 中构造数据，结束仅清理该进程自己创建的临时目录；不访问生产库或网络。fixture 为 40–600 字符、60–95% CJK、6 域、secret/shared/shared+character 三个可见性带、10% 附件（其中 30% 缺失）、0.3N 实体、1.2N 边和 5000 词条，gold=false。第三带是 context 限制，不是重新引入第三种落盘 visibility 枚举。

冷加载最多 3 个独立子进程，计时包括首次读盘、parse、规范化和缓存接纳，排除模块导入。其他操作先预热，记录 P50/P95/min/max；remember 不预热，每次插入新记忆，计入真实去重、全量 JSON 持久化、sidecar 与活动记录，不以 saveIndex 或 mock 延迟替代。召回清结果缓存、保留预热 corpus；列表 page=40、现有图谱 limit=200。宿主服务采用仓库测试 loader 桩，其余存储/记忆/RPC 处理链真实执行。

每次保留 JSON + Markdown + 命令日志，记录 Node/平台/seed/时间/源文件 SHA256/索引回退开关/缓存指标与 RSS。`--operations` 以逗号指定操作，未选项明确记为 unavailable/not measured；尚未实现的 getGraphOverview 始终 unavailable。本阶段尚无其性能结果。RSS 是测量末值，peakRss 是进程累计峰值，没有强制 GC，不能当作长期驻留量。3 或 7 个样本只提供本机工程比较，不是统计 SLA。

## P1 历史证据（Node 24.15.0 / Windows）

优化前完整 1k/5k 基线：`logs/p1-baseline.json`、`.md` 与 `logs/p1-baseline-run2.log`，退出码 0。优化后同规格：`logs/p1-optimized.json`、`.md` 与 `.log`，退出码 0。7 样本、冷读 3 样本，单位 ms，单元格 P50 / P95：

| N | 操作 | 优化前 | 优化后 |
|---:|---|---:|---:|
| 1000 | coldLoad | 44.805 / 44.984 | 37.358 / 37.571 |
| 1000 | hotRead | 13.438 / 19.562 | 0.222 / 0.366 |
| 1000 | lexicalRecall | 37.465 / 41.865 | 4.994 / 6.289 |
| 1000 | privateList | 15.901 / 19.143 | 2.015 / 2.268 |
| 1000 | remember | 188.725 / 242.024 | 161.106 / 189.046 |
| 5000 | coldLoad | 169.504 / 176.030 | 132.016 / 140.814 |
| 5000 | hotRead | 98.492 / 132.706 | 0.226 / 0.441 |
| 5000 | lexicalRecall | 256.073 / 276.564 | 22.193 / 26.086 |
| 5000 | privateList | 121.846 / 134.567 | 7.288 / 7.844 |
| 5000 | browseWall | 303.619 / 356.728 | 151.743 / 174.969 |
| 5000 | getGraph | 131.758 / 166.785 | 65.217 / 85.863 |
| 5000 | remember | 1005.355 / 1174.150 | 810.573 / 875.833 |

1k RSS 276.3→278.7 MiB、峰值 282.5→281.8 MiB；5k RSS 836.3→573.9 MiB、峰值 857.8→591.5 MiB。整库 JSON 同步写入仍为 O(N)，5k remember P95 仍为 875.8 ms，远未达到 25 ms。不得将这组收益表述为常数写入。

20k/100k 只读补测见 `logs/p1-large-read.json`、`.md`、`.log`，退出码 0；3 样本、seed 相同，未测 hotMutableLoad、lexicalRecall、remember，overview 未实现：

| N | coldLoad P50/P95 | hotRead P50/P95 | privateList P50/P95 | browseWall P50/P95 | getGraph P50/P95 |
|---:|---:|---:|---:|---:|---:|
| 20000 | 619.984 / 637.053 | 0.327 / 0.448 | 24.940 / 31.434 | 664.951 / 682.228 | 281.801 / 292.525 |
| 100000 | 2669.641 / 3358.226 | 0.317 / 0.473 | 155.098 / 155.652 | 3344.681 / 3762.122 | 1621.207 / 2334.745 |

各次运行末缓存读数如下，bytes 为估算，命中/未中为整个 worker 累计（含 fixture 操作），不是仅计时循环：

| N | 缓存 | size | bytes / maxBytes | hits / misses | evictions / oversized |
|---:|---|---:|---:|---:|---:|
| 1000 | index | 1 | 1900272 / 268435456 | 63 / 15 | 0 / 0 |
| 1000 | lexicalCorpus | 1 | 27797686 / 134217728 | 7 / 1 | 0 / 0 |
| 5000 | index | 1 | 9439162 / 268435456 | 63 / 15 | 0 / 0 |
| 5000 | lexicalCorpus | 1 | 123524512 / 134217728 | 7 / 1 | 0 / 0 |
| 20000 | index | 1 | 38365938 / 268435456 | 16 / 4 | 0 / 0 |
| 100000 | index | 1 | 192220904 / 268435456 | 16 / 4 | 0 / 0 |

这些 lexical 路由测量没有启用语义结果缓存：recall 各规模均 size/bytes/hits/misses/evictions/oversized=0，maxBytes=33554432；20k/100k 未测词法，因此 lexicalCorpus 同样全为 0、maxBytes=134217728。三个缓存的 expirations 均为 0。5k corpus 已约 117.8 MiB，接近 128 MiB 上限，不能外推 100k 词法缓存能接纳。

20k 索引缓存估算 36.6 MiB、100k 183.3 MiB，均小于 256 MiB，oversized=0；词法与召回结果缓存未启用。20k 末 RSS / 峰值 502.6 / 546.2 MiB，100k 为 1909.7 / 2223.9 MiB。100k 热只读命中表现良好只适用于此可接纳 fixture；分页排序、墙与图谱的全量扫描/克隆仍慢，未达到所有 100k 端到端性能目标。

各 JSON 的 sourceFingerprint 固定对应当次运行源码，不回写为最终版本。大规模记录早于最后的“无日期条目衰减 fallback”与“全局 hybrid 资格缓存键”守卫修正，fixture 每条均有有效日期且使用私库 lexical 路由，两项修正均不作用于此次合成数据；最终正确性以随后专项与集成回归日志为准。所有数据均为 synthetic，未声称人工 gold、召回质量、真实宿主、真实 provider 或 Linux 实测结果。

## 侧栏、归档与删除实测（2026-12-02）

侧栏走真实 `getSidebarState` RPC：复用冻结索引分页目录及完整授权计数，只复制和投影当前预览页，关闭域隔离时也不再触发客户端的第二次私库列表请求。首次建立目录仍需过滤和排序。归档在索引锁内准备写入时只复制目标条目；记忆墙的纯 `status=archived` 编辑同样跳过 embedding commit，保留写队列、复核门、内容修订和作用域检查。整库 JSON 的序列化、落盘与派生通知成本仍然存在。

删除减少了预检查、附件对账、孤儿实体检查的重复正文复制；旧安全备份保留清理可以复用身份与纳秒变更时间均未变化的已核验摘要。每次删除仍显式确认并新建完整安全备份；显式校验、恢复和 SQLite 快照不复用摘要。共享图片和归档引用继续保护原图，未引用原图的清理意图仍持久化。

同机 Node v24.15.0 / Windows、seed=1444、每规模独立临时数据、7 次样本、附加 16 MiB 不解码的附件负载。以下命令的 `--label` / `--out` 分别使用 `lifecycle-before` 和 `lifecycle-final`：

```bash
node --import ./tests/loader-register.mjs scripts/scale-bench.mjs --sizes 1000,5000 --samples 7 --operations sidebar,archive,delete --attachment-mib 16 --label lifecycle-final --out logs/lifecycle-final > logs/lifecycle-final.log 2>&1
```

两次运行均退出 0，JSON 中 `sourceStable=true`；源码指纹保持各自测量时的值。报告为 `logs/lifecycle-before.{json,md,log}` 与 `logs/lifecycle-final.{json,md,log}`。这两次侧栏测量均使用当时的默认预览 120 条；随后默认值调整为侧栏 60 条、MemU 记忆页首批 100 条，未据此改写历史耗时。单位 ms，单元格 P50 / P95：

| N | 操作 | 优化前 | 最终优化后 |
|---:|---|---:|---:|
| 1000 | sidebar RPC | 18.668 / 20.226 | 4.734 / 5.557 |
| 1000 | archive RPC | 80.700 / 106.904 | 47.906 / 61.498 |
| 1000 | delete RPC（含新备份） | 495.892 / 504.874 | 416.596 / 467.300 |
| 5000 | sidebar RPC | 91.891 / 109.690 | 7.020 / 7.342 |
| 5000 | archive RPC | 376.116 / 405.708 | 170.997 / 184.592 |
| 5000 | delete RPC（含新备份） | 1094.363 / 1271.355 | 820.290 / 986.001 |

5k 的上述中位耗时分别减少约 92%、55%、25%。侧栏样本是在源索引及目录预热后的 RPC，不包含浏览器渲染、宿主启动、首次加载/迁移或网络传输；报告内 `firstCallMs` 同样不代表进程冷启动首屏。归档/删除不预热，每次操作不同条目，断言真实状态落盘，删除结果必须带安全备份。归档测的是 `archiveMemory`；记忆墙纯状态编辑的向量调用次数与资格门另由 `tests/managed-memory.test.mjs` 验证，不把它冒充同一条计时路径。

此次使用词法后端与仓库宿主 loader 桩；存储、索引、RPC、备份和删除链真实执行，没有测真实 MemU/Python 向量 forget、provider、Linux 或真实宿主首屏。新备份复制量、历史备份数、缓存到期、磁盘速度、全量 JSON 写入以及外部向量删除都会影响实际耗时；7 个样本是工程比较，不是 SLA，也不是所有写操作的常数时间保证。
