import { Inflate } from 'fflate'
import { CatalogSummary } from './signals.mjs'
import { transcriptReader } from './conversations.mjs'
import { mailReader } from './mail.mjs'
import { calendarFile } from './ical.mjs'
import { period, summarizeBusy } from './times.mjs'

const MiB = 1024 ** 2
const MAX_ANALYZED = 768 * MiB
const MAX_ENTRY_COUNT = 60000
const fail = (type = 'zip') => {
  throw Error(type)
}
const within = (n, max = 16 * 1024 * MiB) => Number.isSafeInteger(n) && n >= 0 && n <= max
const little = (data) => new DataView(data.buffer, data.byteOffset, data.byteLength)
const u16 = (v, p) => v.getUint16(p, true)
const u32 = (v, p) => v.getUint32(p, true)
const u64 = (v, p) => Number(v.getBigUint64(p, true))
const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let j = 0; j < 8; j++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1
  return n
})
export function crc32(bytes, init = 0) {
  let hash = init ^ 0xffffffff
  for (let i = 0; i < bytes.length; i++) hash = crcTable[(hash ^ bytes[i]) & 255] ^ (hash >>> 8)
  return (hash ^ 0xffffffff) >>> 0
}
async function bytes(file, at, n) {
  if (!within(at) || !within(n, 25 * MiB) || at + n > file.size) fail()
  const a = new Uint8Array(await file.slice(at, at + n).arrayBuffer())
  if (a.length !== n) fail()
  return a
}
function entryKind(source, path, inZip) {
  const name = path.split('/').at(-1).toLowerCase()
  const ext = name.split('.').at(-1)
  if (source === 'mailFile') return ['mbox', 'eml'].includes(ext) ? ext : null
  if (source === 'calendarFile') return ['ics', 'ical'].includes(ext) ? 'ics' : null
  if (!['json', 'jsonl', 'ndjson', 'html', 'htm', 'md', 'txt'].includes(ext)) return null
  if (!inZip) return ext
  if (
    /^(?:conversations?|chats?|chat_history|messages|chat_data|chatgpt|claude|export|chat|gemini)(?:[-_ .]\d+)?\.(?:json|jsonl|ndjson|html|htm|txt|md)$/i.test(
      name,
    )
  )
    return ext
  if (/^(?:my ?activity|activity)\.(?:json|html|htm)$/i.test(name) && /gemini|bard/i.test(path))
    return ext
  if (/^rollout-[\w-]+\.jsonl$/i.test(name)) return ext
  return null
}
function safePath(path) {
  return (
    !/[\x00-\x1f\\]/.test(path) &&
    !path.startsWith('/') &&
    !path.split('/').some((k) => k === '..' || k === '.' || k === '__MACOSX') &&
    path.length <= 900
  )
}
async function zipEntries(file, source) {
  const size = file.size
  if (size < 22) fail()
  const tailLength = Math.min(size, 65535 + 22 + 20)
  const tail = little(await bytes(file, size - tailLength, tailLength))
  let at = tailLength - 22
  for (; at >= 0; at--)
    if (u32(tail, at) === 0x06054b50 && at + 22 + u16(tail, at + 20) === tailLength) break
  if (at < 0 || u16(tail, at + 4) || u16(tail, at + 6) || u16(tail, at + 8) !== u16(tail, at + 10)) fail()
  let count = u16(tail, at + 10),
    length = u32(tail, at + 12),
    pos = u32(tail, at + 16)
  if (count === 0xffff || length === 0xffffffff || pos === 0xffffffff) {
    if (
      at < 20 ||
      u32(tail, at - 20) !== 0x07064b50 ||
      u32(tail, at - 16) !== 0 ||
      u32(tail, at - 4) !== 1
    )
      fail()
    const end = little(await bytes(file, u64(tail, at - 12), 56))
    if (u32(end, 0) !== 0x06064b50 || u32(end, 16) || u32(end, 20) || u64(end, 24) !== u64(end, 32))
      fail()
    count = u64(end, 32)
    length = u64(end, 40)
    pos = u64(end, 48)
  }
  if (
    !within(count, MAX_ENTRY_COUNT) ||
    !within(length, 24 * MiB) ||
    !within(pos) ||
    pos + length > size - tailLength + at
  )
    fail('limit')
  const directory = await bytes(file, pos, length),
    d = little(directory)
  const entries = [],
    taken = new Set()
  let off = 0
  for (let i = 0; i < count; i++) {
    if (off + 46 > length || u32(d, off) !== 0x02014b50) fail()
    const flags = u16(d, off + 8),
      type = u16(d, off + 10),
      crc = u32(d, off + 16),
      n = u16(d, off + 28),
      ex = u16(d, off + 30),
      cm = u16(d, off + 32)
    let packed = u32(d, off + 20),
      unpacked = u32(d, off + 24),
      start = u32(d, off + 42)
    const nameAt = off + 46
    off = nameAt + n + ex + cm
    if (off > length || n > 4096) fail()
    const rawName = directory.slice(nameAt, nameAt + n)
    const path = new TextDecoder().decode(rawName)
    if (!safePath(path)) continue
    const kind = entryKind(source, path, true)
    if (!kind) continue
    if (flags & 0x41 || type === 99) fail('encrypted')
    if (type !== 0 && type !== 8) fail()
    if (taken.has(path)) fail()
    taken.add(path)
    for (let x = nameAt + n; x + 4 <= nameAt + n + ex; ) {
      const tag = u16(d, x),
        sz = u16(d, x + 2)
      x += 4
      if (x + sz > nameAt + n + ex) fail()
      if (tag === 1) {
        let j = x
        const wide = () => {
          if (j + 8 > x + sz) fail()
          j += 8
          return u64(d, j - 8)
        }
        if (unpacked === 0xffffffff) unpacked = wide()
        if (packed === 0xffffffff) packed = wide()
        if (start === 0xffffffff) start = wide()
      }
      x += sz
    }
    if (
      !within(start) ||
      !within(packed, MAX_ANALYZED) ||
      !within(unpacked, MAX_ANALYZED) ||
      start + packed > pos
    )
      fail('limit')
    if ((type === 0 && packed !== unpacked) || !unpacked) continue
    if (unpacked > Math.max(8 * MiB, packed * 250)) fail('limit')
    entries.push({ file, kind, path, rawName, crc, flags, type, packed, unpacked, start, limit: pos })
  }
  if (source !== 'chats') return entries
  const hasJson = entries.some((e) => /conversations?[-_ .\d]*\.json$/i.test(e.path))
  return entries.filter((e) => !(hasJson && /(?:^|\/)chat\.html$/i.test(e.path)))
}
async function readEntry(e, receive, progress) {
  let offset = 0
  if (e.rawName) {
    const local = little(await bytes(e.file, e.start, 30))
    if (
      u32(local, 0) !== 0x04034b50 ||
      u16(local, 8) !== e.type ||
      u16(local, 6) !== e.flags ||
      u16(local, 26) !== e.rawName.length
    )
      fail()
    const original = await bytes(e.file, e.start + 30, e.rawName.length)
    if (original.some((v, i) => v !== e.rawName[i])) fail()
    offset = e.start + 30 + u16(local, 26) + u16(local, 28)
    if (offset + e.packed > e.limit) fail()
  }
  let total = 0,
    crc = 0
  const decoder = new TextDecoder('utf-8')
  const feed = (chunk, done) => {
    total += chunk.length
    if (total > e.unpacked) fail('limit')
    if (e.rawName) crc = crc32(chunk, crc)
    const str = decoder.decode(chunk, { stream: !done })
    receive(str, done)
    progress(chunk.length)
  }
  const inflater = e.type === 8 ? new Inflate(feed) : null
  const chunkSize = e.type === 8 ? 16384 : 128 * 1024
  for (let i = 0; i < e.packed; i += chunkSize) {
    const buf = await bytes(e.file, offset + i, Math.min(chunkSize, e.packed - i)),
      last = i + buf.length === e.packed
    if (inflater) inflater.push(buf, last)
    else feed(buf, last)
  }
  if (e.unpacked !== total || (e.rawName && e.crc !== crc)) fail()
}
export async function examine(files, { source, zone, now, progress = () => {}, ...options }) {
  if (
    !['chats', 'calendarFile', 'mailFile'].includes(source) ||
    !Array.isArray(files) ||
    !files.length ||
    files.length > 64
  )
    fail('format')
  const entries = []
  for (const file of files) {
    if (!within(file.size) || !file.name || !file.size) fail('limit')
    if (/\.zip$/i.test(file.name)) {
      for (const entry of await zipEntries(file, source)) {
        if (entries.length >= 10000) fail('limit')
        entries.push(entry)
      }
    } else {
      const kind = entryKind(source, file.name, false)
      if (!kind) fail('format')
      entries.push({ file, kind, path: file.name, type: 0, packed: file.size, unpacked: file.size })
    }
  }
  if (!entries.length) fail('missing')
  const total = entries.reduce((n, e) => n + e.unpacked, 0)
  if (total > MAX_ANALYZED || entries.length > 10000) fail('limit')
  const summary = new CatalogSummary()
  const range = source === 'calendarFile' ? period(zone, now, options) : null
  let used = 0,
    step = -1,
    index = 0
  const periods = []
  for (const e of entries) {
    const scope = { series: 'data' + index++, unit: 0, gemini: /gemini|bard/i.test(e.path) }
    let raw = ''
    if (range && e.unpacked > 24 * MiB) fail('limit')
    const read = range
      ? (s, last) => {
          raw += s
          if (last) {
            for (const p of calendarFile(raw, range)) {
              if (periods.length >= 60000) fail('limit')
              periods.push(p)
            }
            raw = ''
          }
        }
      : source === 'mailFile'
        ? mailReader(e.kind, scope, summary)
        : transcriptReader(e.kind, scope, summary)
    await readEntry(e, read, (n) => {
      used += n
      const percent = Math.min(100, Math.floor((used * 100) / total))
      if (percent > step) {
        step = percent
        progress(percent)
      }
    })
  }
  if (range) return { source, ...summarizeBusy(periods, range), files: entries.length }
  if (!summary.processed) fail('noMessages')
  return { source, ...summary.finish(), files: entries.length }
}
