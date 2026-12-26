// 词典容量与长度上限（§1.2）。刻意不接 settings：容量是存储安全边界，不该被运行时配置放宽。
export const TERM_MAX_CHARS = 80
export const MEANING_MAX_CHARS = 500
export const USAGE_MAX_CHARS = 300
export const ALIAS_MAX_COUNT = 8
export const ALIAS_MAX_CHARS = 80
export const EXAMPLE_MAX_COUNT = 5
export const EXAMPLE_MAX_CHARS = 200
export const EVIDENCE_MAX_COUNT = 10
export const EVIDENCE_QUOTE_MAX_CHARS = 200

// 匹配流水线常量（§3.1-§3.2）。threshold 0.60 由标注样本校准。
export const LEXICON_DICE_THRESHOLD = 0.6
export const LEXICON_MAX_BUCKETS = 16
export const LEXICON_MAX_CANDIDATES = 64
export const LEXICON_MAX_TERMS = 8
// 词面包含（includes）命中的最小规范化长度：单字词在 CJK 里到处出现，放进精确层
// 只会制造噪声。等值匹配（整句恰好等于词条）不受此限制。
export const LEXICON_MIN_INCLUDE_LEN = 2
// 前缀桶宽度：词条侧取 normalizedTerm 的前 2 字符做桶键，文本侧穷举 2 字符窗口。
export const BUCKET_WIDTH = 2

// 频率先验：三计数的写入上限与 Wilson 下界的 z 值。上限挡住
// 病态数据把 effective 因子顶出 [0.85,1.00] 的界；z=1.96 即 95% 单侧置信。
export const HIT_COUNT_CAP = 1_000_000
export const WILSON_Z = 1.96

export const KINDS = ['slang', 'meme', 'trigger', 'term']
// 公开生命周期只有两态（§2.1）。pending/rejected 仍是磁盘上可能存在的 legacy 状态，
// 但新调用方不能把词条写成它们（见 upsertLexiconTerm 的 status 收口）。
export const PUBLIC_STATUSES = ['active', 'archived']
export const SOURCES = ['user', 'curator', 'model-proposal']
