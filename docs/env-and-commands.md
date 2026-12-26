# 环境与命令 — dsh-memu-memory

搭环境、跑命令或排查内置引擎时读这一份。

## 9. 环境与命令

### 9.1 Windows 命令环境

在空环境或受控执行环境中启动子进程时，应显式提供 Windows 必需的环境变量，并按实际安装路径填写：

```js
const env = {
  ELECTRON_RUN_AS_NODE: "1", SystemDrive: "C:", SystemRoot: "C:/Windows",
  PATH: "C:/Windows/system32",
  TEMP: "C:/Users/<you>/AppData/Local/Temp", TMP: <同上>,
  USERPROFILE: "C:/Users/<you>", APPDATA: ..., LOCALAPPDATA: ..., HOME: ...
};
execFile(process.execPath, ["--check", "lib/x.js"], { cwd, env });
```

**进程与路径**：工具不在 PATH 时使用其安装路径；系统命令可使用 `C:/Windows/system32/` 下的完整路径。临时目录使用有效绝对路径，JavaScript 路径字符串优先使用正斜杠。仓库状态以 Git 结果为准。

**文本格式**：仓库文本统一使用 UTF-8 / CRLF，由 `.editorconfig` 与 `.gitattributes` 约束。精确修改前读取当前版本，匹配不唯一时重新定位；二进制资源不参与换行转换。文件操作使用 OPS，进程命令用于构建、测试及 Git 检查。

### 9.1.1 链路回放巡检

```bash
npm run replay
```

`scripts/replay.mjs`：不走测试框架，按生产代码路径端到端重放七条链路（事实级去重工具层、PTC 整理成功/失败、整理提醒与日志页数据、侧边栏提醒块真实渲染、向量计数账本+戳、MemU 记忆页分组/多选/查看跳转）。只有 `lib/memu.js` 的引擎边界使用内存桩，其余全是真实模块；退出码 0 = 全部检查点通过。它验证插件侧组合链路，不代表真实向量推理或宿主请求已通过验证。

### 9.1.2 自动关联迁移（v3）

```bash
node scripts/rebuild-auto-links.mjs                       # 默认 dry-run：只读索引/实体，打印旧 auto 边、实体分级计划与“确认前 N 个队列实体”的提及边预估
node scripts/rebuild-auto-links.mjs --apply               # 先整库备份，再删全部 source:'auto' 旧边、落实体状态、为已确认实体重建确定性边
node scripts/rebuild-auto-links.mjs --library lib_x --json
node scripts/rebuild-auto-links.mjs --include-archived    # 连归档库一起处理（默认只跑未归档库）
```

迁移后把设置里的 `autoLinkMode` 从 `suggest` 切到 `deterministic`；候选确认在节点图页「待确认实体」。脚本只删 `source:'auto'` 边，非 auto（手动/worker）边、正文、向量、附件与 `link-suppression.json` 一律不动；apply 在同一轮里为**已确认**实体重建确定性边（设计 §14 原文要求 S3 不建边，实现把 S3+S4 的“已确认”部分合并，未确认的名字仍等人工），apply 后重跑 dry-run 应显示 legacy 0。回滚 = 恢复 `backups/` 里最近一次备份（脚本没有独立 rollback 子命令）。单个库的实体文件损坏只记进 `failures` 并继续跑其余库，`--json` 的 `ok` 为 false、进程退出码非 0。建议在 DSH 关闭时运行（S0 的“冻结整理”没有单独开关，脚本只负责备份）。

### 9.2 本地 link 到 DSH profile

`~/.dsh/profiles/<profile>/package.json` 里 `"dsh-memu-memory": "link:<absolute-plugin-directory>"` 并加入 `dsh.profile.bundles`。是符号链接 → 改源码即刻生效（无 bundle 缓存）。`lstat` 验证是否 symlink（§3.10）。

### 9.3 内置引擎与旧运行时清理

当前引擎固定为 Node 内置 `node:sqlite` + FTS5（`ENGINE_VERSION = builtin-sqlite-fts5`），由
`lib/builtin-engine.js` 在内存库中创建 FTS5 表并查询自检。没有安装步骤、下载镜像、venv 或 Python
子进程；`package.json` 要求 Node `>=22.13.0`。`setupEngine` / `reinstall-engine` 只重新执行探测，
失败时看已登记诊断和 `node --version`，不要把旧 Python 安装链重新接回来。

旧数据目录中的 `engine/<旧版本>`（含 `venv` 或形似版本号）、`engine/runtime/uv` 与
`engine/runtime/python` 只作为遗留文件识别：

- 插件加载后由 DSH 主界面 `MainGate` / `LegacyRuntimeGate` 提示；WebUI 引擎页只保留手动入口，
  不自动弹窗。升级与启动路径绝不自动删除这些目录，也不触碰 `downloads/` 内的当前向量运行时或
  记忆索引。
- `lib/legacy-runtime.js` 只接受 `engine/` 下真实目录，不跟随符号链接或 junction。清理必须先取得
  一次性预览 token（5 分钟 TTL，服务端最多保存 32 个），再显式二次确认；取消或关闭提示不调用删除，
  也不会把关闭动作记成永久保留。
- `listEngineVersions` 会把旧目录标为 `legacy-python`，但 `switchEngineVersion` 只接受内置版本。
  旧目录应通过上述带确认的清理入口或明确的手动 prune 处理，不能在故障恢复脚本里顺手删除。
- 整库删除、集成迁移、证据/向量/孤儿日志保留期清理、备份创建与恢复也会校验受管子目录的真实路径。
  `index/`、`lexicon/`、`attachments/`、`evidence/`、`libraries/` 或 `backups/` 若被符号链接/junction
  重定向到数据根外，相关操作会拒绝，不会读取、覆盖或删除链接目标。

备份/恢复仍以 JSON 真相源、词典、证据、维护账本与向量/状态数据库为对象。涉及写入数据的修复动作
必须由诊断页确认；不要手动删除仍被活进程持有的 `*.lock`。

### 9.4 内置引擎事实

- 探针：`probeBuiltinSqlite({ force })` 验证 `node:sqlite` 可打开、FTS5 可建可查；成功结果按进程
  缓存，强制探测会重跑。返回 `sqliteVersion`、`fts5` 与错误原因。
- 状态与切换：`engineStatus()` 返回 `ready`/`error` 和当前内置版本；`switchEngineVersion` 只接受
  `builtin-sqlite-fts5`；`fetchAvailableVersions` 不发网络请求，只返回内置版本。强制
  `ensureEngine` 会把损坏的旧 `engine/current.json` / `state.json` 改名为 `*.repaired-*` 隔离，
  不删除旧版本目录。
- SQLite 镜像：`<dataDir>/memu-unified.sqlite3` 由 `lib/sqlite-store.js` 维护，JSON 文件继续
  保留为真源；旧向量库的 `memu_recall_files` 缺少 `UNIQUE(name)` 时按需补索引。含历史重复名时，
  读取只取 `updated_at DESC, id DESC` 的最新行；下一次写入同名记录会在事务内清理被取代的重复行及
  segments（见 `docs/plugin-upgrade-compat.md`）。
- `lib/memu.js` 已是纯 Node 的嵌入/存储适配层：本地向量走受管 ONNX worker，远程向量走 OpenAI
  兼容 HTTP `/embeddings`。不再有 `memu-cli`、Python 解释器或常驻 CLI 进程。

### 9.5 受管本地向量模型与运行时

**不再需要手工环境变量**：运行时（`onnxruntime-node` 1.31.1 + `onnxruntime-common` + `@huggingface/tokenizers`）由插件按 catalog pin 装进 `<dataDir>/downloads/embeddings/runtime/`，规格见 §14.13。`DSH_MEMU_EMBED_RUNTIME_DIR` 只剩「显式覆盖」用途：指向的目录里没有那三个包时会被忽略（`warn`）并回落到受管目录；也不需要 Ollama。

```bash
node scripts/local-runtime-install.mjs                      # 只读：打印 pin 的制品、状态、已装 checks
node scripts/local-runtime-install.mjs --download           # 显式联网装（≈ 设置页「安装运行时」）
node scripts/local-runtime-install.mjs --download --cache <dir>   # 用离线 tarball 装，仍按 pin 校验 bytes/sha256
node scripts/local-runtime-install.mjs --target <dir> --platform win32-x64 --id <modelId> --shallow
```

状态 `installed / absent / unsupported / downloading / paused / stopped / verifying / installing / failed / cancelled`；`unsupported` = catalog 没 pin 该平台原生库（如 `darwin-x64`）。装失败只 `warn` + 回词法召回，不会自动改用云端 embedding。

**下载源与续传（设置页）**：运行时三个 tarball 默认从 `npmjs` 取，也可选 `npmmirror（国内镜像）`；每个源都必须返回与 catalog pin 一致的 `bytes`/`sha256`，换源不会换运行时树。下载进度显示百分比、已下载/总量（MB）与实时速度（MB/s）。`暂停`/`停止`只中断传输、不发布 active；已下载字节保存在 `<runtimeRoot>/.cache/<artifact>-<sha256>.tgz.part`，继续/换源/重启后用 HTTP `Range` 从该偏移续传。旧版本留在 `.staging/install-*/.artifacts/*.tgz` 的部分下载会在下一次安装时被接管；校验失败才删除坏 part。

#### 9.5.1 五条已核实模型（2026-11-02）

每条都 pin 在来源仓库的 HEAD commit，逐文件 `bytes/sha256` 与文件清单双向核对一致，再用受管 ORT 树真跑推理（单位范数、重复编码余弦 1.0）。BGE / MiniLM / e5 走 ModelScope 直连（2026-10-30 的核实口径）；两张 Qwen3 卡片的导出仓库在 ModelScope 上不存在（只读核对 `record not found`），所以走 hf-mirror，`huggingface.co` 源站作为可选项。

| catalog id | 制品 | 维度 / 窗口 | pooling | 前缀 |
|---|---:|---|---|---|
| `bge-small-zh-v1.5-int8` | 24.6 MB | 512 / 512 | cls + L2 | 无 |
| `all-minilm-l6-v2-int8` | 23.9 MB | 384 / 512 | mean + L2 | 无 |
| `multilingual-e5-small` | 135.4 MB | 384 / 512 | mean + L2 | `query: ` / `passage: ` |
| `qwen3-embedding-0.6b-int8` | 600.2 MB | 1024 / 4096 | last + L2 | 官方 `Instruct: …\nQuery:` / 无 |
| `qwen3-embedding-0.6b-q4f16` | 541.8 MB | 1024 / 4096 | last + L2 | 同上 |

延迟那一列是**同一批文本、同一个受管 ORT 树**上重测的（29 / 380 / 1520 字三段中文），所以五行之间可以直接比：Qwen3 int8 一次编码是另外三款的 18–195 倍，q4f16 还要再慢一截、加载慢 5.5 倍。

**角色通道**：MemU embeddings 请求只有 `{model, input, encoding_format}`，无独立 role 字段。非对称前缀模型通过 model 后缀区分 `:query` 与 `:passage`，worker 按 profile 的 `prefixes` 施加前缀；缺少必需角色时返回 `LOCAL_VECTOR_ROLE_REQUIRED`。BGE/MiniLM 等两侧前缀相同的模型可使用裸 model id。角色要求由 `prefixes.query !== prefixes.document` 派生，前缀纳入向量空间指纹。

**下载来源（provider）**：默认使用 catalog 中首个已固定来源，设置页可选择其它已声明来源。来源切换不改变向量空间，各文件仍须通过同一 bytes/sha256 校验。缺少 `content-length` 表示长度未知；见证制品的可用来源须由 `origin.providers` 显式声明。

**Qwen3 向量空间隔离**：int8 使用 per-tensor QInt8；q4f16 使用 int4、block_size=128 与 float16 激活，量化配置不同，须使用独立条目和数据库。两者使用 opset 21、`input_ids` 与 `attention_mask`，按最后一个非 pad token 池化，导出图的 batch 固定为 1。工作窗口设为 4096，以控制单次请求开销；窗口和量化参数均纳入指纹。

```bash
node scripts/local-vector-verify.mjs                                        # 只读：五条目录条目的 manifest/来源/已装 deep 校验
node scripts/local-vector-verify.mjs --download --id all-minilm-l6-v2-int8   # 显式联网装该模型（默认落 .tmp-* 临时根）
node scripts/local-vector-verify.mjs --download --id qwen3-embedding-0.6b-int8 --target <dataDir>/downloads/embeddings
```

`--target` 指到插件数据目录就等于设置页的「下载并校验」；该脚本从不写 active profile。到设置页选择已核验模型会自动触发重建；重建按钮用于失败重试或手动强制当前模型。

### 9.6 注入链路验证

**目的**：注入「发了什么」不等于「模型收到了什么」。这三件脚本只量最后一环——真正发给模型的请求里出现了哪些记忆块、出现几次。它们**不是运行时依赖**，`lib/` 永不 import，日志只记长度/哈希与标记计数（不记正文）。

| 工具 | 量的是 | 覆盖不到 |
|---|---|---|
| `scripts/simulate-injection.mjs` | 插件自己决定了什么：真实 `lib/inject.js` + 真实 `registerInjection('agent/pre-step')`，打在临时库与临时 `DSH_MEMU_HOME` 上 | 宿主的消息组装、真实模型的 tool 轮 |
| `scripts/mock-llm.mjs` | 收到请求时数标记 + `--report` 出「每轮 × 块矩阵」 | 它只是端点，不产生轮次 |
| `scripts/drive-session.mjs` | 真机上把轮次灌进绑定会话 | 需要宿主用假模型（见下） |

```bash
npm run simulate:injection                              # 50 轮离线基线，临时目录，cue 概率置 0 便于复现
node scripts/simulate-injection.mjs --turns 20 --out ./sim-run --json
node scripts/mock-llm.mjs --port 8123 --log ./mock-llm-<日期>.jsonl      # 伪 OpenAI 端点，只监听 127.0.0.1，无鉴权
node scripts/mock-llm.mjs --reply-file ./tests/fixtures/mock-llm/reply.txt --port 8123 --log ./mock.jsonl
node scripts/mock-llm.mjs --report ./mock-llm-<日期>.jsonl > mock-llm-report-<日期>.md
node scripts/drive-session.mjs --session <id> --turns 50 --dry-run       # 只打印将要发的请求，不发
node scripts/drive-session.mjs --session <id> --turns 50 \
  --base http://127.0.0.1:<gateway 端口> --allow-api-route --requests-out ./requests.jsonl
```

- **离线模拟器**（1.2.4）在临时 `DSH_MEMU_HOME` 里播种一份"每种块各有一条"的库（明天/今天/已过期的带日期未了之事、年度纪念日、时效词、四个月前的旧条目、近似重复主题对），跑 N 轮，把每次组装好的请求打给本地伪端点，产出 `report.md` / `mock-llm.jsonl` / `settings-snapshot.json` 与一行 JSON 摘要。退出码 `0` / `2` 用法错 / `3` **注入链路自己报了 warn**（模拟器把 warn 当失败，不当噪声）。它**不是真机证据**：宿主侧的折叠、真实模型的 tool 轮都不在里面；两边对不上时以真机为准。
- 真机用法：DSH 的 provider profile 把 `baseURL` 指到 `http://127.0.0.1:8123/v1`（provider 配置在 `~/.dsh/profiles/<profile>/cordis.patch.yml` 的 `llm-pi-ai`，`- id/config` 是**整份替换不是合并**，改完要重启该 profile 的宿主），测试会话绑定一个手写播种库，再用 `drive-session.mjs` 灌轮数。
- 标记表 pin 在 `scripts/mock-llm.mjs` 的 `MARKERS`（`MARKER_SET_VERSION` 记插件版本）。**改 `lib/inject.js` 的块标记必须同处更新并 bump 版本**，否则报告把新块记成 0。回归见 `tests/simulate-injection.test.mjs`：它钉的是量具属性（guide 只在首轮一次、标题卡 `body lines` 必须为 0、日志里不许出现正文），不是某次的注入计数。
- `drive-session.mjs` 走宿主公开的 `sessionController.prompt`（`POST <base>/api/session/prompt` 的 Connection carrier 形状），并且**默认拒绝发送**：没有 `--allow-api-route` 就打印等价的手工请求并退出码 3。轮结束只认持久 session log 里本轮 `turn/end` 的 `reason.kind === 'completed'`。
- 退出码：`0` 全部完成 / `1` 某轮或传输失败 / `2` 用法错 / `3` 未授权传输（手工降级）/ `4` 观察不到 session log。

- 这条链上有两个坑，踩过一次写在这里：① `- id/config` 是**整份替换**，profile 里声明 provider 就得把 `providers` 写全；非推理模型的 `reasoningEfforts` 必须是 `false`，写成 `{off: null}` 会被判 `INVALID_CONFIG`（**回合在发出请求前就中止，所以零花费、零外发**，但看着像"没反应"）。② 宿主源码树 `packages/boot/app-boot/lib/` 是过期构建（`src` 支持 patch 路径列表，`lib` 不支持）→ 从源码起会崩；用已安装版本目录里的 `@deepseek-ai/dsh/lib/bin.js`。
- 注入回滚按宿主是否接纳对应消息判定。未接纳的失败回合恢复一次性内容，已经接纳的消息保留记账，避免重投；机制见 `docs/troubleshooting.md` §3.24。
- 数据是**要丢弃的**：报告文件名带日期，别把捕获的对话提交进仓库，也别把伪端点当日常后端。

---
