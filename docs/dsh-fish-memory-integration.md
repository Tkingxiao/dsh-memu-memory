# dsh-fish 日常记忆接管

MemU 实现 `dsh.memory-integration` v1，向 dsh-fish 的可选 `fishMemory` 服务注册；同时公开 `memoryIntegration` 服务，兼容相反的加载顺序。没有 dsh-fish 时不改变普通 MemU 的使用方式。

dsh-fish 会话使用按身份隔离的专属库。连接只能由主人在 dsh-fish 设置页确认：插件调用 requestConnection 只登记待确认请求，不迁移、不改配置；主人确认后才走迁移事务。主会话和整理 worker 共同校验运行期授权、父会话代际及频道范围。普通 MemU 会话不能指定专属库，dsh-fish 也不能访问普通库或全局记忆。dsh-fish 的事实连续性规则按绑定选用，不影响普通 RP 规则。身份、成长事件和原文档案仍归 dsh-fish。

连接迁入、断开迁回均为用户在 dsh-fish 设置页确认的搬移。每次先持久化并读回校验备份，再验证未激活目标，才删除源端日常记忆。失败保留进度、暂停记忆服务，在 dsh-fish 设置中重试同一目标或放弃；来源未清理时不能直接切回。原生 dsh-fish 账本只追加，保留成长证据；MemU 的记忆编号不能充当 `ev_*`。

`integration-backups/` 中的 JSON 包含校验和和完整便携快照，不参与召回。迁回会清理专属库的原始索引、图谱/媒体/词典侧文件、附件、派生召回索引和向量数据库；向量从恢复后的条目重建。原始会话转录不参与全局整理。卸载插件仅撤权，不自动迁移或删库。

其他后端可遵循 dsh-fish 的 `docs/记忆后端协议.md`，通过 manifest 能力、消费方描述符和统一迁移端点接入，不需要仿冒 MemU 名称或导入 MemU 内部实现。

## 2026-12-11 协议复核与迁移恢复

2026-12-11 重新核对远端 main，适配基线更新为 fish `7be8bc9a1f1a22b4cf14477bc9cf90bc274c85ef` 的公开 v1 协议，包含已合入的 PR #233 原生主人输入与共享保护修复。生产代码仅通过可选服务交互；联调脚本为搭建合成数据夹具才读取指定 fish 仓库。

- `requestConnection` 返回拒绝时向界面报告原错误；待确认期间仍可重新申请，fish 会合并重复请求，避免拒绝后按钮永久锁住。确认执行或事务开始后清理 MemU 的待确认显示。
- 暂停同时阻止句柄操作和已注册的运行期授权；目标激活回调完成时，仍须等待 fish 提交并解冻，再由下一轮绑定会话。旧 worker 不因持久绑定残留而恢复授权。
- `stage` 在建立库或写状态前校验身份、事务、编号和附件。保存条目、附件、侧文件后，重新导出整个目标快照并核对 SHA-256；`activate` 再核对持久回执。激活成功的同一事务可以重复调用，不覆盖后续新记忆。
- 未知快照字段、条目字段、附件元数据、索引元数据与扩展原样保留；迁移读取原始索引，不把运行期的旧可见范围归一化写成历史事实。保存元数据中的 JSON 字段顺序，兼容协议当前直接对 `JSON.stringify` 求哈希的口径。
- 同一事务的备份只能重用同一快照，不覆盖已有恢复副本。旧版没有 `stagedHash` 的暂存连接，从本端已校验备份恢复回执和字段布局；缺备份、哈希不符或目标被改动时拒绝激活，保持暂停。
- 迁回清理在派生索引删除前先核对来源；目标暂存重试保留原会话绑定，以便恢复既有作用域。普通 MemU 库不会作为 fish 的自动迁移来源。
- 损坏或被隔离的原始索引会阻止导出，不把读取失败当成空库备份或清理。

fish main `7be8bc9` 的 `acceptHuman(message, sessionId)` 接收仍由 fish 所有、登记为主人桌面且未启用共享保护的普通网页 `kind:user + rpcId + clientTimeZone` 输入；群房、外客房、已释放、上一局和来源登记为群友或机器的输入继续拒绝。MemU 传递真实会话编号并遵守消费者授权。旧 main `ab0dfe7` 仍拒绝这类原生输入，只有已登记的主人 `/say` 等路径可用；升级 MemU 不会覆盖旧 fish 的判据。

原生输入烟测带 `--require-native-recall`，同时核对 fish 的 `beforeMemoryStep` 实际调用后端 `ingest`、模型请求中的真实记忆编号与持久整理证据，共享态则断言无摄入、无证据。工具面可见、回合完成或 MemU 自行保存证据，都不能代替这条真实调用链。旧版 fish 的烟测不加此标记，并明确报告 `nativeOwnerAutomaticRecall: false`。

在仓库根运行，输出保留完整日志：

```powershell
node scripts/check-fish-integration.mjs > logs/fish-adaptation-service-smoke.log 2>&1
node --import ./tests/loader-register.mjs scripts/check-fish-integration-browser.mjs > logs/fish-adaptation-browser.log 2>&1
node scripts/check-fish-live-host.mjs "C:\Users\12997\AppData\Roaming\in.dsh-plug.dsh-launcher\homes\0.2.2-rc.5-2" > logs/fish-adaptation-live-host.log 2>&1
# 指定最新 main 的 fish 检出，并将原生自动召回列为必过项：
node scripts/check-fish-integration.mjs --fish "<fish检出目录>" --require-native-recall --report logs/fish-native-service.json > logs/fish-native-service.log 2>&1
node scripts/check-fish-live-host.mjs "<日常宿主home>" --fish "<fish检出目录>" --require-native-recall > logs/fish-native-live-host.log 2>&1
```

服务烟测使用已安装宿主的 Cordis 与真实 peers，覆盖加载顺序、确认、历史记忆迁入迁回、激活中断、重载后继续同一事务与账本不改写。浏览器夹具接受第一个位置参数指定 fish 检出，通过注册时返回的 owner API 接线真实观测路由。独立宿主脚本复制两插件到新的 `logs/fish-live-host-*`，使用合成数据及本地假模型，核对主人认证、HTTP 迁移、页面和会话日志中的实际记忆编号；报告记录 fish 来源与提供者文件哈希，不写指定日常宿主配置、不使用其凭据。
