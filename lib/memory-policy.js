import fs from 'node:fs'

export const FACTUAL_POLICY = 'factual-continuity-v1'

export function memorySettings(binding, settings) {
  return binding?.memoryIntegration?.policy === FACTUAL_POLICY
    ? { ...settings, habitsInjection: false, randomCueChance: 0, crossLibraryRecall: false }
    : settings
}

export function policyPrompt(binding, key, vars, fallback) {
  if (binding?.memoryIntegration?.policy !== FACTUAL_POLICY) return fallback()
  if (!['system-guide', 'private-policy', 'private-consolidation'].includes(key)) return fallback()
  const text = fs.readFileSync(new URL(`./prompts/${key}.continuity.md`, import.meta.url), 'utf8')
    .replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (match, name) => Object.hasOwn(vars || {}, name) ? String(vars[name] ?? '') : match)
  return { text }
}
