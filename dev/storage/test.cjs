// Built-in Node modules only. Exercise the real host and disposable identities.
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { spawn, execFileSync } = require('node:child_process')
const { createInterface } = require('node:readline')
const { once } = require('node:events')
const { setTimeout: sleep } = require('node:timers/promises')
const assert = require('node:assert/strict')
const { encodeCall, createFrameQueue } = require('../workflow/stdio_codec.cjs')
const exe = path.resolve(process.platform === 'win32' ? 'portal.exe' : 'portal')
const args = process.argv.slice(2)
const live = args.includes('--live')
const limits = args.includes('--limits')
const depth = args.includes('--single') ? 1 : 8
const old = args.indexOf('--baseline')
const baseline = old < 0 ? null : path.resolve(args[old + 1])
if (old >= 0) args.splice(old, 2)
assert(args.every(a => ['--live', '--single', '--limits'].includes(a)), 'Expected [--baseline PATH] [--single] [--limits] [--live]')
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-store-'))
const active = new Set()
const dir = name => fs.mkdtempSync(path.join(root, name))
const run = (cwd, ...argv) => execFileSync(exe, argv, { cwd, timeout: 100000, encoding: 'utf8' }).trim()
const view = cwd => run(cwd, 'status').match(/VIEW (\w{64})/)[1]
function child (bin, cwd, ...argv) {
  const p = spawn(bin, argv, { cwd, stdio: ['pipe', 'pipe', 'inherit'] })
  active.add(p)
  p.done = once(p, 'close').then(([code]) => { active.delete(p); return code })
  p.stdin.on('error', () => {}) // reported via process exit
  return p
}
function cleanup () {
  for (const p of active) p.kill()
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { cleanup(); process.exit(1) })
const timeout = setTimeout(() => { cleanup(); throw Error('storage test deadline') }, 240000)

async function write (bin, cwd, windows, limitText) {
  const p = child(bin, cwd, 'watch', '--stdio')
  const rows = createFrameQueue(p.stdout)
  async function next (kind) {
    for (;;) {
      const item = await rows.next()
      assert(!item.done, 'worker closed during ' + kind)
      const m = item.value
      if (m.kind === kind) return m
    }
  }
  const state = await next('status')
  let index = state.events
  for (const [count, label] of windows) {
    const before = index
    const start = performance.now()
    while (index < before + count) {
      const end = Math.min(index + depth, before + count)
      const chunks = []
      for (let id = index + 1; id <= end; id++) {
        chunks.push(encodeCall(id, ['chat', limitText || String(id).padStart(240, 'x')]))
      }
      p.stdin.write(Buffer.concat(chunks))
      while (index < end) {
        const m = await next('reply')
        assert.equal(m.id, ++index)
        if (limitText && index === before + count) {
          assert.equal(m.ok, false)
          assert.match(m.result, /exceeds/)
        } else assert(m.ok, m.result)
      }
    }
    const ms = performance.now() - start
    if (label) console.log(JSON.stringify({ engine: label, depth, before, count, ms: +ms.toFixed(2), per_s: Math.round(count * 1000 / ms) }))
  }
  p.stdin.end()
  p.stdout.resume()
  assert.equal(await p.done, 0)
}

async function replicate (a) {
  const b = dir('sync')
  const c = dir('watch')
  const owner = run(a, 'id')
  for (const d of [b, c]) run(d, 'join', owner)
  // Grants deliberately come after multiple MiB of data.
  run(a, 'invite', run(b, 'id'))
  const server = child(exe, a, 'serve', run(b, 'id'))
  for await (const line of createInterface({ input: server.stdout })) {
    if (line.includes('LISTENING')) break
  }
  // The previous worker just unannounced the same identity. Discovery
  // may briefly return the old address. Never retry a connected exchange.
  for (let attempt = 0; ; attempt++) {
    await sleep(1500)
    try { run(b, 'sync', owner); break } catch (e) {
      if (e.status !== 16 || attempt >= 2 || server.exitCode !== null) throw e
      console.error('Retrying discovery before handshake')
    }
  }
  assert.equal(await server.done, 0)
  assert.equal(view(b), view(a))
  console.error('PASS  Manual catch-up and matching signed views')
  run(a, 'invite', run(c, 'id'))
  const expected = view(a)
  const peers = [a, c].map(d => child(exe, d, 'watch', '--stdio'))
  for (const p of peers) p.stdout.resume()
  const until = Date.now() + 90000
  while (view(c) !== expected) {
    assert(Date.now() < until && peers.every(p => p.exitCode == null), 'watch catch-up timed out')
    await sleep(250)
  }
  for (const p of peers) p.stdin.end()
  for (const p of peers) assert.equal(await p.done, 0)
  assert.equal(view(c), expected)
  console.error('PASS  Watch catch-up and matching signed views')
}

function reopen (room, expected) {
  const index = path.join(room, '.portal', 'checkpoint')
  const status = run(room, 'status')
  const m = status.match(/INDEX restored=(\d+) verified=(\d+)/)
  assert(m && +m[1] > 0 && +m[1] + +m[2] === 8192, 'missing automatic checkpoint')
  assert(run(room, 'checkpoint').endsWith('VIEW ' + expected))
  const timings = { status: [], audit: [] }
  for (let i = 0; i < 6; i++) {
    for (const action of i % 2 ? ['status', 'audit'] : ['audit', 'status']) {
      const start = performance.now()
      const output = run(room, action)
      timings[action].push(+(performance.now() - start).toFixed(2))
      assert(output.endsWith('VIEW ' + expected))
      if (action === 'status') assert(output.includes('restored=8192 verified=0'))
    }
  }
  console.log(JSON.stringify({ engine: 'restart', events: 8192, index_bytes: fs.statSync(index).size,
    cached_ms: timings.status, audit_ms: timings.audit }))
  const saved = fs.readFileSync(index)
  const bad = Buffer.from(saved)
  bad[120] ^= 1
  fs.writeFileSync(index, bad)
  assert(run(room, 'status').includes('restored=0 verified=8192'))
  assert.equal(view(room), expected)
  fs.writeFileSync(index, saved)
  const part = path.join(room, '.portal', 'segments', '0.seg')
  const original = fs.readFileSync(part)
  const corrupt = Buffer.from(original)
  corrupt[200] ^= 1
  fs.writeFileSync(part, corrupt)
  assert.throws(() => execFileSync(exe, ['status'], { cwd: room, stdio: 'pipe', timeout: 30000 }),
    err => err.status === 40 && /signature/.test(err.stderr.toString()))
  fs.writeFileSync(part, original)
  assert.equal(view(room), expected)
  console.error('PASS  Repeated opens, corrupt index fallback and corrupt committed data rejection')
}

async function main () {
  const a = dir('primary')
  run(a, 'init')
  const windows = [[128, 'segments'], [1792], [128, 'segments'], [1920], [128, 'segments']]
  await write(exe, a, [...windows, [3968], [128, 'segments']])
  const store = path.join(a, '.portal')
  const head = fs.readFileSync(path.join(store, 'cores'))
  const parts = path.join(store, 'segments')
  assert.equal(head.length, 80)
  assert.equal(head.readUInt32BE(44), 8192)
  const bytes = Buffer.concat(Array.from({ length: fs.readdirSync(parts).length },
    (_, i) => fs.readFileSync(path.join(parts, i + '.seg'))))
  assert.equal(bytes.length + 32, head.readUInt32BE(40))
  assert(bytes.length > 2 ** 21)
  const expected = view(a)
  reopen(a, expected)
  console.error('PASS  Reopened 8192 events in ' + fs.readdirSync(parts).length + ' segments')
  // A partial write beyond the published end must stay invisible on restart.
  const last = path.join(parts, Math.floor((bytes.length - 1) / 262144) + '.seg')
  fs.appendFileSync(last, Buffer.alloc(1024, 0xff))
  assert.equal(view(a), expected)
  run(a, 'put', 'after-crash', 'ok')
  assert.equal(run(a, 'get', 'after-crash'), 'ok')
  assert(fs.statSync(last).size < bytes.length % 262144 + 1024)
  console.error('PASS  Ignored and repaired an interrupted append')
  // Build a private legacy fixture from the exact same signed prefix. Only
  // one writer runs at a time. Never send these duplicate test keys to peers.
  function fixture (n) {
    const d = dir('legacy')
    fs.mkdirSync(path.join(d, '.portal'), { mode: 0o700 })
    fs.copyFileSync(path.join(a, '.peer-seed'), path.join(d, '.peer-seed'))
    let pos = 0
    for (let i = 0; i < n; i++) pos += 4 + bytes.readUInt32BE(pos)
    fs.writeFileSync(path.join(d, '.portal', 'cores'), Buffer.concat([head.subarray(8, 40), bytes.subarray(0, pos)]))
    return d
  }
  const prior = fixture(4096)
  const signed = view(prior)
  if (baseline) {
    for (const n of [0, 1920, 3968]) {
      const d = fixture(n)
      await write(baseline, d, [[128, 'snapshot']])
      assert.equal(view(d), view(fixture(n + 128)))
    }
  }
  run(prior, 'put', 'migration', 'yes')
  assert.equal(run(prior, 'get', 'migration'), 'yes')
  assert.notEqual(view(prior), signed)
  assert.deepEqual(fs.readFileSync(path.join(prior, '.portal', 'segments', '0.seg')), bytes.subarray(0, 262144))
  console.error('PASS  Legacy room migration and preserved signed prefix')
  if (limits) {
    // The first record has no parent. Later chat records include a 32-byte
    // parent ID, making the framed overhead 182 bytes including the topic.
    for (const size of [2, 4096]) {
      const d = dir('limit')
      const count = Math.min(65536, Math.floor((16 * 1024 * 1024) / (182 + size)))
      run(d, 'init')
      await write(exe, d, [[count + 1]], 'a'.repeat(size))
      assert(run(d, 'status').includes('EVENTS ' + count + ' BYTES ' + count * (182 + size) + '\n'))
      console.error('PASS  Reopened ' + count + ' records of ' + size + ' bytes after rejecting overflow')
    }
  }
  if (live) await replicate(a)
}
main().catch(e => { console.error(e.message); process.exitCode = 1 }).finally(async () => {
  clearTimeout(timeout)
  cleanup()
  await Promise.allSettled([...active].map(p => p.done))
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 })
})
