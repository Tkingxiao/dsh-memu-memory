// 全局图（lib/global-graph.js，F1 包）：resolveReview 的 unlink 动作按需加载。
// 与词典核心同样的按需模式：只有全局图的边操作需要加载完整实现，
// 加载或导出失败时路由返回可读错误。
let globalGraphModulePromise = null
function globalGraphApi() {
  if (!globalGraphModulePromise) {
    globalGraphModulePromise = import('../../../global-graph.js').then((mod) => {
      if (typeof mod.removeGlobalLink !== 'function') throw new Error('removeGlobalLink not exported yet')
      if (typeof mod.getGlobalGraph !== 'function') throw new Error('getGlobalGraph not exported yet')
      return mod
    }).catch((error) => {
      globalGraphModulePromise = null
      throw error
    })
  }
  return globalGraphModulePromise
}

export { globalGraphApi, globalGraphModulePromise }
