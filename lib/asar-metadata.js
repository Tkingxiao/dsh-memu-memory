import fs from 'node:fs'
import path from 'node:path'

// Read bounded package metadata from the running archive, without extracting it
// or relying on Electron's patched fs (the host can run in plain Node mode).
export function asarPackageAncestry(entrypoint) {
  const match = String(entrypoint || '').match(/^(.*\.asar)[\\/](.+)$/i)
  if (!match) return []
  const archive = fs.realpathSync(match[1])
  const parts = match[2].split(/[\\/]/)
  if (parts.some(part => !part || part === '.' || part === '..')) return []
  const fd = fs.openSync(archive, 'r')
  try {
    const size = fs.fstatSync(fd).size
    const read = (offset, length) => {
      if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || offset + length > size) throw new Error('invalid archive metadata range')
      const buffer = Buffer.alloc(length)
      let received = 0
      while (received < length) {
        const count = fs.readSync(fd, buffer, received, length - received, offset + received)
        if (!count) throw new Error('incomplete archive metadata')
        received += count
      }
      return buffer
    }
    const prefix = read(0, 8)
    const headerSize = prefix.readUInt32LE(4)
    if (prefix.readUInt32LE(0) !== 4 || headerSize < 8 || headerSize > 8 * 1024 * 1024) return []
    const header = read(8, headerSize)
    const jsonSize = header.readUInt32LE(4)
    if (jsonSize > header.length - 8) return []
    const tree = JSON.parse(header.toString('utf8', 8, 8 + jsonSize))
    const lookup = segments => {
      let node = tree
      for (const segment of segments) {
        if (!node?.files || !Object.hasOwn(node.files, segment)) return null
        node = node.files[segment]
        if (!node || node.link) return null
      }
      return node
    }
    const entry = lookup(parts)
    if (!entry || entry.files || !Number.isSafeInteger(entry.size)) return []
    const packages = []
    for (let depth = parts.length - 1; depth >= Math.max(0, parts.length - 12); depth--) {
      const segments = [...parts.slice(0, depth), 'package.json']
      const node = lookup(segments)
      if (!node || node.unpacked || !Number.isSafeInteger(node.size) || node.size < 0 || node.size > 256 * 1024 || !/^\d+$/.test(node.offset)) continue
      const value = JSON.parse(read(8 + headerSize + Number(node.offset), node.size).toString('utf8'))
      packages.push({ file: path.join(archive, ...segments), name: typeof value.name === 'string' ? value.name : '', version: typeof value.version === 'string' ? value.version : null })
    }
    return packages
  } finally { fs.closeSync(fd) }
}
