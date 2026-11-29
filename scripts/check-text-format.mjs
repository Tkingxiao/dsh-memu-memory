import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const TEXT_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.json', '.jsonl', '.lock', '.md', '.yml', '.yaml', '.py', '.txt', '.css', '.html', '.svg', '.toml', '.xml'])
const ROOT_TEXT = new Set(['LICENSE', '.gitignore', '.gitattributes', '.editorconfig', '.npmignore', '.nvmrc'])

export function inspectTextFormat(buffer) {
  if (buffer.includes(0)) return { binary: true, valid: true, lf: 0, loneCr: 0 }
  const text = buffer.toString('utf8')
  if (!Buffer.from(text, 'utf8').equals(buffer)) return { binary: false, valid: false, encoding: false, lf: 0, loneCr: 0 }
  const lf = (text.match(/(?<!\r)\n/g) || []).length
  const loneCr = (text.match(/\r(?!\n)/g) || []).length
  return { binary: false, valid: !lf && !loneCr, encoding: true, lf, loneCr }
}

function fallbackFiles(root) {
  const result = []
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.isFile()) result.push(entry.name)
    else if (entry.isDirectory() && ['lib', 'scripts', 'tests', 'docs', 'assets', '.github'].includes(entry.name)) {
      for (const file of fs.readdirSync(path.join(root, entry.name), { recursive: true, withFileTypes: true })) {
        if (file.isFile()) result.push(path.relative(root, path.join(file.parentPath ?? file.path, file.name)))
      }
    }
  }
  return result
}

export function checkTextFormat(root) {
  let files
  try { files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).split('\0').filter(Boolean) }
  catch { files = fallbackFiles(root) }
  const failures = []
  let checked = 0
  for (const file of files) {
    if (!TEXT_EXTENSIONS.has(path.extname(file).toLowerCase()) && !ROOT_TEXT.has(file)) continue
    const absolute = path.join(root, file)
    if (!fs.existsSync(absolute)) continue
    const info = inspectTextFormat(fs.readFileSync(absolute))
    if (info.binary) continue
    checked++
    if (!info.valid) failures.push({ file, reason: info.encoding === false ? 'invalid UTF-8' : 'expected CRLF line endings' })
  }
  return { ok: failures.length === 0, checked, failures }
}

export function main(root = path.resolve(import.meta.dirname, '..')) {
  const result = checkTextFormat(root)
  for (const item of result.failures) console.error(item.file + ': ' + item.reason)
  console.log('text format: ' + result.checked + ' file(s), ' + result.failures.length + ' failure(s)')
  if (!result.ok) process.exitCode = 1
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
