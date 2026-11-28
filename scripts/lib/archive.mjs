// Archives without dependencies: SHA-256 digests, the zip a plugin release
// ships, and the gzipped tar that the Canvas MCP package comes in.
import { createHash } from 'node:crypto'
import { crc32, deflateRawSync, gunzipSync } from 'node:zlib'

export const sha256 = data => createHash('sha256').update(data).digest('hex')

// Every entry carries the same date, so the same files always make the same zip.
const DOS_DATE_1980_01_01 = (1 << 5) | 1
const UTF8_NAMES = 0x0800
const DEFLATE = 8

// A zip of [{ name, data, executable? }], in the given order.
export function zip(entries) {
  const records = []
  const directory = []
  let offset = 0
  for (const { name, data, executable } of entries) {
    const nameBytes = Buffer.from(name, 'utf8')
    const compressed = deflateRawSync(data, { level: 9 })
    const crc = crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(UTF8_NAMES, 6)
    local.writeUInt16LE(DEFLATE, 8)
    local.writeUInt16LE(DOS_DATE_1980_01_01, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    records.push(local, nameBytes, compressed)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE((3 << 8) | 20, 4) // made by Unix, zip 2.0
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(UTF8_NAMES, 8)
    central.writeUInt16LE(DEFLATE, 10)
    central.writeUInt16LE(DOS_DATE_1980_01_01, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(compressed.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(nameBytes.length, 28)
    central.writeUInt32LE(((executable ? 0o100755 : 0o100644) << 16) >>> 0, 38) // a regular file and its permissions
    central.writeUInt32LE(offset, 42)
    directory.push(central, nameBytes)
    offset += local.length + nameBytes.length + compressed.length
  }
  const centralDirectory = Buffer.concat(directory)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralDirectory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...records, centralDirectory, end])
}

// The regular files of a gzipped tar as [{ path, data }]. Reads ustar and GNU
// headers, with pax and GNU long names.
export function untarGz(buffer) {
  const tar = gunzipSync(buffer)
  const files = []
  let longName
  for (let offset = 0; offset + 512 <= tar.length; ) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every(byte => byte === 0)) break
    const size = Number.parseInt(field(header, 124, 12).trim() || '0', 8)
    const type = String.fromCharCode(header[156])
    const data = tar.subarray(offset + 512, offset + 512 + size)
    offset += 512 + Math.ceil(size / 512) * 512
    if (type === 'x') {
      longName = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(data.toString('utf8'))?.[1] ?? longName
    } else if (type === 'L') {
      longName = field(data, 0, data.length)
    } else if (type === '0' || type === '\0') {
      const prefix = field(header, 257, 5) === 'ustar' ? field(header, 345, 155) : ''
      const name = field(header, 0, 100)
      files.push({ path: longName ?? (prefix ? `${prefix}/${name}` : name), data: Buffer.from(data) })
      longName = undefined
    } else if (type !== 'g') {
      longName = undefined
    }
  }
  return files
}

function field(buffer, start, length) {
  const bytes = buffer.subarray(start, start + length)
  const end = bytes.indexOf(0)
  return bytes.subarray(0, end === -1 ? bytes.length : end).toString('utf8')
}
