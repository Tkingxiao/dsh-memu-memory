import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function findCachedChromiumExecutable() {
  const roots = [...new Set([
    path.join(os.homedir(), '.cache', 'ms-playwright'),
    '/root/.cache/ms-playwright',
  ])]
  const candidates = []
  for (const root of roots) {
    let entries = []
    try { entries = fs.readdirSync(root, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const match = /^(chromium(?:_headless_shell)?)-(\d+)$/.exec(entry.name)
      if (!match) continue
      const rev = Number(match[2])
      const isShell = match[1] === 'chromium_headless_shell'
      const dir = path.join(root, entry.name)
      let subdirs = []
      try { subdirs = fs.readdirSync(dir, { withFileTypes: true }) } catch { continue }
      for (const sub of subdirs) {
        if (!sub.isDirectory()) continue
        const exeNames = isShell
          ? ['chrome-headless-shell', 'headless_shell', 'chrome-headless-shell.exe']
          : ['chrome', 'chrome.exe', 'Chromium']
        for (const exeName of exeNames) {
          const full = path.join(dir, sub.name, exeName)
          try {
            if (fs.statSync(full).isFile()) candidates.push({ rev, isShell, path: full })
          } catch {}
        }
        // macOS app bundle layout
        const macExe = path.join(dir, sub.name, 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing')
        try {
          if (fs.statSync(macExe).isFile()) candidates.push({ rev, isShell, path: macExe })
        } catch {}
      }
    }
  }
  candidates.sort((a, b) => b.rev - a.rev || (a.isShell === b.isShell ? 0 : a.isShell ? -1 : 1))
  return candidates[0]?.path || null
}

/**
 * Resolve Playwright chromium.launch() options portably across Windows, Linux and macOS.
 */
export function resolveBrowserLaunchOptions({ channelEnv = 'UI_BROWSER_CHANNEL', defaultWindowsChannel = 'msedge', defaultExecutablePath = null } = {}) {
  const explicitChannel = channelEnv ? String(process.env[channelEnv] || '').trim() : ''
  if (explicitChannel) return { headless: true, channel: explicitChannel }
  const chromePath = String(process.env.CHROME_PATH || '').trim()
  if (chromePath && fs.existsSync(chromePath)) return { headless: true, executablePath: chromePath }
  if (process.platform === 'win32' && defaultWindowsChannel) return { headless: true, channel: defaultWindowsChannel }
  if (defaultExecutablePath && fs.existsSync(defaultExecutablePath)) return { headless: true, executablePath: defaultExecutablePath }
  const cached = findCachedChromiumExecutable()
  if (cached) return { headless: true, executablePath: cached }
  return { headless: true }
}
