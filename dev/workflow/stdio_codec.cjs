'use strict'

// Shared typed binary packet codec for Portal `watch --stdio` (`PWC1`/`PWR1`/`PWS1`/`PWE1`/`PWK1`),
// signed plugin index (`PIX1`), and plugin slot state (`PSL1`). Zero JSON on the wire.

const MAGIC_CALL  = 0x50574331 // PWC1
const MAGIC_REPLY = 0x50575231 // PWR1
const MAGIC_STATE = 0x50575331 // PWS1
const MAGIC_EVENT = 0x50574531 // PWE1
const MAGIC_KV    = 0x50574B31 // PWK1
const MAGIC_PIX1  = 0x50495831 // PIX1
const MAGIC_PSL1  = 0x50534C31 // PSL1

function str8Buf (s) {
  const raw = Buffer.from(String(s || ''), 'utf8').subarray(0, 255)
  return Buffer.concat([Buffer.from([raw.length]), raw])
}

function str16Buf (s) {
  const raw = Buffer.from(String(s || ''), 'utf8').subarray(0, 65535)
  const h = Buffer.alloc(2)
  h.writeUInt16BE(raw.length, 0)
  return Buffer.concat([h, raw])
}

function readStr8 (buf, state) {
  const n = buf[state.at++]
  const s = buf.toString('utf8', state.at, state.at + n)
  state.at += n
  return s
}

function readStr16 (buf, state) {
  const n = buf.readUInt16BE(state.at)
  state.at += 2
  const s = buf.toString('utf8', state.at, state.at + n)
  state.at += n
  return s
}

function readStr32 (buf, state) {
  const n = buf.readUInt32BE(state.at)
  state.at += 4
  const s = buf.toString('utf8', state.at, state.at + n)
  state.at += n
  return s
}

function frame (payload) {
  const hdr = Buffer.alloc(4)
  hdr.writeUInt32BE(payload.length, 0)
  return Buffer.concat([hdr, payload])
}

function encodeCall (id, args) {
  const parts = []
  const hdr = Buffer.alloc(14)
  hdr.writeUInt32BE(MAGIC_CALL, 0)
  hdr.writeBigUInt64BE(BigInt(id), 4)
  hdr.writeUInt16BE(args.length, 12)
  parts.push(hdr)
  for (const a of args) parts.push(str16Buf(a))
  return frame(Buffer.concat(parts))
}

function decodePacket (buf) {
  if (buf.length < 4) throw new Error('Truncated binary stdio packet')
  const magic = buf.readUInt32BE(0)
  if (magic === MAGIC_REPLY) {
    const id = Number(buf.readBigUInt64BE(4))
    const ok = buf[12] !== 0
    const st = { at: 13 }
    const result = readStr32(buf, st)
    return { kind: 'reply', id, ok, result }
  }
  if (magic === MAGIC_STATE) {
    return {
      kind: 'status',
      connected: buf.readUInt32BE(4),
      lan: buf.readUInt32BE(8),
      host: buf.readUInt32BE(12),
      direct: buf.readUInt32BE(16),
      peers: buf.readUInt32BE(20),
      events: buf.readUInt32BE(24),
      writer: buf[28] !== 0
    }
  }
  if (magic === MAGIC_EVENT) {
    const seq = Number(buf.readBigUInt64BE(4))
    const writer = buf.subarray(12, 44).toString('hex')
    const id = buf.subarray(44, 76).toString('hex')
    const st = { at: 76 }
    const topic = readStr8(buf, st)
    const text = readStr16(buf, st)
    return { kind: 'event', seq, writer, id, topic, text }
  }
  if (magic === MAGIC_KV) {
    const writer = buf.subarray(4, 36).toString('hex')
    const id = buf.subarray(36, 68).toString('hex')
    const deleted = buf[68] !== 0
    const st = { at: 69 }
    const key = readStr16(buf, st)
    const value = readStr16(buf, st)
    return { kind: 'kv', writer, id, deleted, key, value }
  }
  throw new Error('Unknown binary stdio packet magic: 0x' + magic.toString(16))
}

function attachFrameReader (stream, onMsg, onErr) {
  let buf = Buffer.alloc(0)
  stream.on('data', chunk => {
    buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk])
    while (buf.length >= 4) {
      const len = buf.readUInt32BE(0)
      if (buf.length < 4 + len) break
      const body = buf.subarray(4, 4 + len)
      buf = buf.subarray(4 + len)
      try {
        onMsg(decodePacket(body))
      } catch (e) {
        if (onErr) onErr(e)
        else throw e
      }
    }
  })
}

function createFrameQueue (stream) {
  const queue = []
  const waiters = []
  let ended = false
  let err = null
  const flush = () => {
    while (waiters.length > 0 && (queue.length > 0 || ended || err)) {
      const w = waiters.shift()
      if (err) w.reject(err)
      else if (queue.length > 0) w.resolve({ done: false, value: queue.shift() })
      else w.resolve({ done: true, value: undefined })
    }
  }
  attachFrameReader(
    stream,
    msg => { queue.push(msg); flush() },
    e => { err = e; flush() }
  )
  stream.on('end', () => { ended = true; flush() })
  stream.on('close', () => { ended = true; flush() })
  stream.on('error', e => { err = e; flush() })
  return {
    next () {
      if (queue.length > 0) return Promise.resolve({ done: false, value: queue.shift() })
      if (err) return Promise.reject(err)
      if (ended) return Promise.resolve({ done: true, value: undefined })
      return new Promise((resolve, reject) => waiters.push({ resolve, reject }))
    }
  }
}

function encodePluginIndex (idx) {
  const parts = []
  const hdr = Buffer.alloc(8)
  hdr.writeUInt32BE(MAGIC_PIX1, 0)
  hdr.writeUInt32BE(idx.version || 1, 4)
  parts.push(hdr)
  parts.push(str8Buf(idx.published_at || ''))
  const np = Buffer.alloc(2)
  np.writeUInt16BE(idx.plugins.length, 0)
  parts.push(np)
  for (const p of idx.plugins) {
    parts.push(str8Buf(p.name))
    parts.push(str8Buf(p.version))
    parts.push(str16Buf(p.description || ''))
    const nt = Buffer.alloc(2)
    nt.writeUInt16BE(p.targets.length, 0)
    parts.push(nt)
    for (const t of p.targets) {
      parts.push(str8Buf(t.platform))
      parts.push(str16Buf(t.url))
      parts.push(str8Buf(t.sha256))
      parts.push(str8Buf(t.exe))
    }
  }
  return Buffer.concat(parts)
}

function decodeSlotState (buf) {
  if (buf.length < 18 || buf.readUInt32BE(0) !== MAGIC_PSL1) {
    throw new Error('Invalid PSL1 slot state')
  }
  const pending = (buf[4] & 1) !== 0
  const failures = buf.readUInt32BE(5)
  const st = { at: 9 }
  const active = readStr8(buf, st)
  const active_version = readStr8(buf, st)
  const active_sha256 = readStr8(buf, st)
  const active_exe = readStr8(buf, st)
  const prev_slot = readStr8(buf, st)
  const prev_version = readStr8(buf, st)
  const prev_sha256 = readStr8(buf, st)
  const prev_exe = readStr8(buf, st)
  const failed_sha256 = readStr8(buf, st)
  return {
    active, active_version, active_sha256, active_exe,
    prev_slot, prev_version, prev_sha256, prev_exe,
    pending, failures, failed_sha256
  }
}

module.exports = {
  frame,
  encodeCall,
  decodePacket,
  attachFrameReader,
  createFrameQueue,
  encodePluginIndex,
  decodeSlotState
}
