import { register } from 'node:module'

// 仓库测试以「新会话两层默认开」为基线（历史用例都按这个前提写）；生产默认是
// off（未作答的新会话不默认开记忆），默认关闭由专门的用例显式设置后覆盖。
process.env.DSH_MEMU_TEST_DEFAULT_SCOPE ||= 'both'

register(new URL('./loader.mjs', import.meta.url))
