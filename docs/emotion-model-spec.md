# 情绪模型规范：四项构成与双辅助轴

适用范围：私有记忆的本地情绪读取、记忆写入与召回排序；不扩展全局记忆。

本文定义当前数据契约、来源规则与兼容边界。修改实现时，应同时核对本地读取、写入、后台整理、JSON 整理协议和展示。

## 1. 目标与边界

### 1.1 目标

1. 在不调用模型的前提下，读取四项情绪构成、arousal 和 dominance。
2. 保留现有 valence 读写兼容性，并为旧条目提供确定的降级路径。
3. 让情绪对召回的影响有界、可关闭、可回归测试。
4. 让后台整理、JSON 整理协议和前台写入明确区分情绪来源。

### 1.2 非目标

- 不给全局记忆增加情绪字段。
- 不把情绪写入注入文本或记忆正文。
- 不改变 peak、confidence、accuracyOf、negativityBias 的既有语义。
- 不引入模型调用或真实模型标注作为运行时依赖。
- WebUI 提供只读展示，不提供情绪编辑控件。

## 2. 实现边界

| 位置 | 职责 |
|---|---|
| `lib/core/semantics/mood.js`（`lib/mood.js` 兼容导出） | 四轴读取、归一化、派生 valence、门控与衰减 |
| `lib/inject.js` | 从当前人类消息采样，不用重复投放的历史消息刷新心情 |
| `lib/storage/session-state-store.js`、`lib/storage/session-binding-store.js` | 保存会话 mood 的兼容字段与四轴数据，区分领域和角色边界 |
| `lib/memory.js` | 解析写入来源、保存条目情绪 |
| `lib/application/recall-service.js`、`lib/core/recall/scoring.js` | 判断当前心情是否有效，计算私有召回偏置 |
| `lib/tools.js` | 暴露工具可表达的参数，区分省略与显式中性 |
| `lib/prompts.js` | 整理 JSON 协议与情绪字段口径（远程/非工具路径共用） |
| `lib/application/consolidation-execution-service.js`、`lib/integration-service.js` | 后台整理与外部事件投影都隔离父会话的即时 mood |
| `lib/rpc.js`、`lib/client.js` | 投影字段与只读展示 |

定位实现时按符号搜索，不依赖固定行号。

## 3. 规范化数据契约

### 3.1 情绪构成

使用四个固定轴：joy、anger、sorrow、fear。

有效的非空 emotion 满足：
- 四个键都存在；值必须是有限数。
- 每个值必须大于等于 0。
- 四项之和必须大于 0；写入前归一化到和为 1。
- 归一化误差要求 abs(sum - 1) < 1e-9。

emotion: null 是规范的中性表示。为了兼容工具调用，显式全零对象也接受，但在校验后规范化为 null；它不能被当作四轴全都有少量情绪。

非法输入必须拒绝并在错误中包含 emotion：缺键、非有限数、负数、数组、字符串以及除显式全零外的非正和都不能静默修复。实现可对极小浮点误差使用固定容差，但不得把负数 clamp 成合法值。

### 3.2 强度与掌控感

| 字段 | 范围 | 缺失默认 | 说明 |
|---|---:|---:|---|
| arousal | 0..1 | 0.35 | 情绪激活程度；显式 0 保留为 0 |
| dominance | -1..1 | 0 | 主动/失控程度；显式 0 保留为 0 |

缺失和显式值必须区分：缺失使用默认值，显式 arousal: 0 或 dominance: 0 不得被 || 覆盖。

内部存储、工具和远程协议统一使用字段 dominance，不再引入 mood_dominance。若未来必须兼容该别名，只能在输入边界映射一次，内部和输出只保留 dominance。

### 3.3 记忆条目字段

| 字段 | 类型/范围 | 说明 |
|---|---|---|
| emotion | 四轴对象或 null | 事件的情绪构成 |
| arousal | 0..1 | 事件激活程度 |
| dominance | -1..1 | 事件中的主动/失控程度 |
| emotionSource | model/session/content/unknown | 系统审计字段 |
| moodValence | -1..1 | 派生的旧路径兼容投影 |
| peak | boolean | 保持现有语义 |

emotionSource 不属于普通用户可编辑字段：model 表示工具参数显式提供；session 表示允许继承当前会话 mood；content 表示从记忆正文读取；unknown 表示没有足够证据。

旧条目没有 emotion 时保持原样，不从旧 valence 反推四轴。

## 4. 本地读取算法

### 4.1 readMood 返回值

返回值保留 valence，并包含四轴与辅助字段：

{ valence, emotion, arousal, dominance }

现有否定预处理必须保留。读取按句切分，在每句内取各轴的最大命中权重，再按规则合并；不得继续使用会把多个命中平均到接近中性的旧算法。

- 缓和词按所在分句生效：有点、稍微、一点点、a bit、somewhat。
- 一点都、一点也不、一点也没不属于缓和词。
- 强度词和重复标点可以提高 arousal，但必须有明确上限。情绪分句后的连续问号或感叹号可将峰值提高到 0.8；中性分句、被否定的情绪和引文中的标点不能单独提高强度。
- 未命中可靠情绪词时返回 emotion: null，而不是强行生成均匀分布。
- 单字要结合语境：“气！”“我很累”有情绪，“语气”“客气”“烟火气”“困难”“累计”不单独提供情绪证据。否定只作用于相邻表达：“不累，别担心”不产生负面读数，“不困，但很难过”仍保留难过，“不开心”仍按负向表达处理。

### 4.2 dominance

使用可解释的词表加构成先验：

dominance = clamp(lexicalDominance + 0.4 * (anger - fear), -1, 1)

词表中存在歧义词时，不能把结果宣称为事实；dominance 只作为有界排序辅助。词表测试必须覆盖高控制、低控制、怒和惧的相反方向。

### 4.3 派生 valence

派生 valence 使用以下固定系数：

raw = 0.8 * joy - 0.8 * anger - 0.8 * sorrow - 0.8 * fear
moodValence = clamp(raw, -1, 1)

这保证纯怒、纯哀和纯惧为负，纯喜为正；emotion 的构成仍由四轴本身表达，valence 只是旧路径的兼容投影。所有纯轴和代表性复合轴都必须有单元测试，不能同时保留与该结论冲突的经验公式。

### 4.4 衰减

情绪构成不按比例衰减；强度和掌控感衰减回基线：

fade = 0.5 ** (minutes / 90)
arousal = 0.35 + (arousal - 0.35) * fade
dominance = dominance * fade

当 fade < 0.35 时，emotion 变为 null。边界是严格小于；fade === 0.35 仍保留构成。即使 emotion 变为 null，arousal 和 dominance 仍返回并继续衰减。

### 4.5 会话采样

采样只看本轮新的人类消息，不把为短句召回补入的上文当作当前感受。图片消息只读用户附文；文件名等元数据可用于检索，但纯图片不覆盖心情或刷新时间戳。重投规则或锚点时，新的有效输入仍要采样；重放同一消息不能刷新旧心情的时间戳。普通短句未达采样条件时不覆盖当前读数。

切换有效领域、频道、角色、世界、分支或重建同名会话时，旧边界的即时读数不再适用。重复保存相同边界、更新知情集合或场景日期不清空读数。这些规则不修改已存记忆。

## 5. 召回语义与兼容降级

### 5.1 新路径

双方都有合法 emotion 时：

overlap(p, q) = sum(min(p[i], q[i]))
moodBias = 1 + 0.3 * fab * (2 * overlap - 1)

moodBias 必须限制在 [0.7, 1.3]。dominance 双方都有有限值时：

domBias = 1 + 0.2 * (0.5 - abs(entry.dominance - context.dominance) / 2)

domBias 必须限制在 [0.9, 1.1]。任一 dominance 缺失或非法时，domBias 必须为 1，而不是传播 NaN。

### 5.2 旧路径

读路径必须使用唯一分流：
1. 双方都有合法 emotion：使用 overlap；
2. 否则双方都有可用 legacy valence：使用既有 moodCongruence/fadedValence；
3. 否则：情绪乘数为 1。

旧条目不反推 emotion。新字段接入召回后，必须验证旧条目、旧会话 mood 和缺失字段不会产生 NaN。

### 5.3 门控

门控是三条独立条件的 OR：

emotionActive = (emotion !== null && maxShare(emotion) >= 0.35) || abs(arousal - 0.35) >= 0.1 || abs(dominance) >= 0.25

emotion === null 只会关闭第一条，不会关闭 arousal 或 dominance 两条。必须测试 null+高 arousal 开启、null+高 dominance 开启、全基线关闭，以及非空低 share。

arousal intensity 代理应使用 max(arousal, maxShare(emotion), legacyValenceProxy, peak ? 1 : 0)；没有 emotion 时只使用旧字段和 arousal。

## 6. 写入、远程和 fork 语义

### 6.1 工具参数

核心写入接口支持 `emotion: object|null`、`arousal: number` 与 `dominance: number`。宿主工具 schema 中 emotion 为对象；需要明确中性时使用全零对象，由核心规范化为 null，不要求工具 schema 接受 null。

remember 省略 emotion 时按 §6.3 的来源优先级解析；显式 null 或全零对象表示中性。emotion 描述记忆所述事件，而非整理时的心情；未显式标注情绪的工程事实（`owner=about_project`）保持中性。

update 省略字段时保留原值；核心接口显式 null 清除 emotion 并将来源设为 unknown，显式对象使用相同校验与归一化。更新情绪或单值时，只要仍有四轴构成，投影就以构成为准。没有构成时允许编辑旧单值，范围为 [-1, 1]；清除构成但未提供单值时投影归零。

### 6.2 整理 JSON 协议

非工具整理路径的 JSON 输出只包含一个对象，字段使用统一名称；协议文案在 `lib/prompts.js`：

{ memories: [{ title, content, emotion: null, arousal: 0.35, dominance: 0, mood_valence: 0, source: inferred, visibility: shared }] }

visibility 只允许当前代码支持的 shared 或 secret；不得再使用已废弃的 session。缺字段时回落到兼容默认；字段存在但非法时应记录可诊断错误并拒绝该条，不静默改成合法情绪。

### 6.3 事件来源与会话隔离

后台整理和外部事件投影都有各自的事件时间。它们的临时绑定显式设置 `mood: null`，避免把当前对话的心情写成另一次事件的感受。投影不更改父会话，普通会话写入仍按下列规则处理。

新记忆只选一个情绪来源，按以下顺序判断：

1. 显式 `emotion` 记作 `model`，包括明确中性的 null 或四项全零。它们不会再从会话或正文取值。
2. 允许继承的会话按实际写入时刻执行 §4.4 的衰减。仅当四轴构成仍有效时记作 `session`，继承衰减后的唤醒度和掌控感。过期或没有有效时间戳时不继承，事件日期不用于给心情续期。
3. 正文有可靠情绪时使用该事件自己的读数，记作 `content`。否则记作 `unknown`，缺省为 `emotion=null`、`moodValence=0`、`arousal=0.35`、`dominance=0`。

在有效域 `coding` 中，省略 `owner` 仍存为 `me`，但跳过步骤 2；明确给出 `me`、`us` 或 `about_user` 的人物体验仍可继承。各域的 `about_project` 工程事实都不从会话或正文推断情绪。以上限制只管写入，不关闭当前心情对召回排序的作用。

显式辅助轴优先于自动读数，含显式 0。存在四轴构成时，兼容投影由构成派生；旧会话只有 valence 时保留召回兼容，不把该值当作新事件的情绪证据。已存条目不按新规则重算。

## 7. 集成约束

- 本地读取保留 valence 返回值，新增字段不得破坏旧会话 mood 的读取。
- 召回使用 §5 的唯一分流和有界乘数；修改读取结果可能改变排序，需要对应回归用例。
- 写入、远程协议、RPC 与只读展示使用相同字段名和归一化规则。
- 后台 fork 的 mood 来源与父会话隔离，emotionSource 由系统解析而非普通更新参数指定。

## 8. 验收标准

- 有效 emotion 归一后和为 1，所有分量非负。
- 缺键、负数、非有限数、数组和非法 dominance 被拒绝。
- 全零输入规范化为 null；null 不生成均匀分布。
- 四个纯轴的 derived valence 方向正确；复合轴结果可复算。
- overlap 自反、对称且在 [0,1]；bias 范围始终满足上界。
- 门控测试覆盖 null、高 arousal、高 dominance 和低 share。
- decay 在 0.35 两侧有明确、稳定结果。
- readMood(...).valence 继续存在；旧 setSessionMood({ valence, arousal }) 继续可读。
- 旧条目无 emotion 时不反推四轴。
- 远程缺字段可解析，非法字段可诊断拒绝。
- 整理和外部投影不继承父即时 mood；未显式标注的工程事实保持中性。用新鲜和已过期的父心情分别测试，防止衰减掩盖隔离失效。
- remember -> list -> update -> recall 往返保留字段和来源。

项目门禁：node --check changed JS files；npm test 必须 exit 0（允许明确列出的 skipped）；node scripts/acceptance-local.mjs；npm run check；git diff --check。文档中的测试数字不是永久常量，报告必须记录本次实际结果，不得以 fail 0 替代成功退出。

## 9. 风险与默认决策

- 词典推断不是事实识别；dominance 只能作为低权重排序信号。
- 四轴归一化会丢失强弱，强弱由 arousal 承载。
- fade < 0.35 有离散边界；实现不得私自改变契约。
- 远程模型可能输出不符合协议的 JSON；严格校验优先于尽量解析。

默认决策：四轴为 joy/anger/sorrow/fear；保留 valence；dominance 作为有界召回辅助轴；门控阈值 0.35；保留旧条目的兼容读取路径；WebUI 只读；远程和工具统一使用 dominance。

## 附录 A：初始词表与测试样例

初始词表至少覆盖：
- joy：开心、高兴、太好了、喜欢、爱、满意、惊喜、谢谢、期待；
- anger：气、烦、讨厌、气死、烦死、离谱、凭什么、受不了、恨；
- sorrow：难过、失望、崩溃、委屈、心疼、累、困、没意思；
- fear：害怕、恐慌、焦虑、担心、紧张、慌、吓死、不敢、万一；
- compounds：尴尬、嫉妒等必须有明确词条或明确组合规则，不能只出现在测试期望中。

复合预设是可解释的初始建议，不是硬编码事实：

| 表达 | 建议构成 | 建议 dominance |
|---|---|---:|
| 委屈 | sorrow 0.70 / anger 0.30 | -0.4 |
| 尴尬 | sorrow 0.50 / fear 0.50 | -0.5 |
| 嫉妒 | anger 0.50 / sorrow 0.30 / fear 0.20 | -0.1 |
| 心疼 | sorrow 0.80 / joy 0.20 | -0.2 |
| 不甘 | anger 0.60 / sorrow 0.40 | +0.4 |

验收样例必须把期望写成可计算范围：分别统计主导轴准确率、null precision/recall、arousal 误差和 dominance 误差；复合情绪允许 top-2 轴集合匹配并记录容差。

## 附录 B：维护检查清单

- normalizeEmotion、derivedValence、overlap 与门控真值表符合本文。
- remember 与 update 的省略、null、全零对象语义分别校验。
- 远程字段名与 visibility 枚举一致。
- 旧 index、旧 binding 与后台 fork 具备兼容用例。
- 以测试进程退出码和当次报告判断结果，不复制历史通过数量。

## 10. 兼容不变量

- derivedValence 使用 `0.8 * (joy - anger - sorrow - fear)`。
- 明确中性不能被省略语义或会话情绪覆盖。
- dominance 缺失或非法时，dominanceBias 返回 1。
- 卡片与抽屉只读展示 arousal、dominance、emotionSource。
