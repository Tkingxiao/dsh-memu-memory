// Host-owned fork seed loading stays behind the host adapter boundary.
// The package is optional for the plugin's core paths, so a missing export or
// import failure is represented as an unavailable capability.
export async function loadForkSeedBuilder() {
  try {
    const mod = await import('@deepseek-ai/dsh-session')
    return typeof mod?.buildForkSeed === 'function' ? mod.buildForkSeed : null
  } catch {
    return null
  }
}
