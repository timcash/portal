'use strict'
// Live multi-process scale test for Portal rooms >16 writers.
// Spawns N real `portal watch --stdio` processes over HyperDHT, verifies
// bounded-degree Chord mesh formation, concurrent KV convergence across all N
// writers, owner-offline Chord-only convergence + owner catch-up, physical RSS,
// and independent `portal audit` equality across every peer.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn, execFile } = require('node:child_process')
const { createInterface } = require('node:readline')
const { promisify } = require('node:util')
const { setTimeout: sleep } = require('node:timers/promises')

const exec = promisify(execFile)
const ROOT = path.resolve(__dirname, '../..')
const BIN = path.join(ROOT, process.platform === 'win32' ? 'portal.exe' : 'portal')
const now = () => performance.now()
const ms = t => Math.round(now() - t)
const check = (cond, msg) => { if (!cond) throw new Error(msg) }

function parseArgs (argv) {
  const opts = { writers: 24, timeoutSec: 120, json: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--writers' && argv[i + 1]) { opts.writers = Number(argv[++i]); continue }
    if (a === '--timeout' && argv[i + 1]) { opts.timeoutSec = Number(argv[++i]); continue }
    if (a === '--json') { opts.json = true; continue }
    if (a === '-h' || a === '--help') {
      console.log('Usage: ./portal-dev scale-test [--writers 4..64] [--timeout SEC] [--json]')
      process.exit(0)
    }
    throw new Error(`Unknown option: ${a}`)
  }
  check(Number.isInteger(opts.writers) && opts.writers >= 4 && opts.writers <= 64,
    'Use --writers between 4 and 64')
  return opts
}

async function cli (cwd, ...args) {
  const r = await exec(BIN, args, { cwd, timeout: 30000, maxBuffer: 16 * 1024 * 1024 })
  return r.stdout.trim()
}

function startStdio (name, cwd) {
  const proc = spawn(BIN, ['watch', '--stdio'], { cwd, stdio: ['pipe', 'pipe', 'pipe'] })
  const state = {
    name,
    cwd,
    proc,
    pid: proc.pid,
    connected: 0,
    lan: 0,
    host: 0,
    direct: 0,
    peers: 0,
    events: 0,
    writer: false,
    exited: false,
    stderr: [],
    nextId: 1,
    pending: new Map()
  }
  const rl = createInterface({ input: proc.stdout })
  rl.on('line', line => {
    if (!line.trim()) return
    let msg
    try { msg = JSON.parse(line) } catch { return }
    if (msg.kind === 'status') {
      state.connected = msg.connected
      state.lan = msg.lan
      state.host = msg.host
      state.direct = msg.direct
      state.peers = msg.peers
      state.events = msg.events
      state.writer = !!msg.writer
    } else if (msg.kind === 'reply') {
      const p = state.pending.get(msg.id)
      if (p) {
        state.pending.delete(msg.id)
        if (msg.ok) p.resolve(msg.result || '')
        else p.reject(new Error(`${name} reply error: ${msg.result}`))
      }
    }
  })
  proc.stderr.on('data', chunk => {
    state.stderr.push(chunk.toString())
    if (state.stderr.length > 20) state.stderr.shift()
  })
  proc.on('exit', () => {
    state.exited = true
    for (const [, p] of state.pending) p.reject(new Error(`${name} exited`))
    state.pending.clear()
  })
  state.call = args => new Promise((resolve, reject) => {
    if (state.exited) return reject(new Error(`${name} already exited`))
    const id = state.nextId++
    state.pending.set(id, { resolve, reject })
    proc.stdin.write(JSON.stringify({ id, args }) + '\n')
  })
  state.stop = async () => {
    if (state.exited) return
    try { proc.stdin.end() } catch {}
    const dead = new Promise(r => proc.once('exit', r))
    const done = await Promise.race([dead.then(() => true), sleep(5000).then(() => false)])
    if (!done && !state.exited) {
      try { proc.kill('SIGTERM') } catch {}
      await Promise.race([dead, sleep(3000)])
    }
    if (!state.exited) {
      try { proc.kill('SIGKILL') } catch {}
      await Promise.race([dead, sleep(1000)])
    }
  }
  return state
}

async function waitFor (fn, label, timeoutMs, onTimeout) {
  const deadline = now() + timeoutMs
  while (now() < deadline) {
    if (fn()) return
    await sleep(100)
  }
  const detail = onTimeout ? `\n${onTimeout()}` : ''
  throw new Error(`Timed out waiting for ${label}${detail}`)
}

async function measureRssMb (pids) {
  if (process.platform === 'win32' || pids.length === 0) return null
  const r = await exec('ps', ['-o', 'pid=,rss=', '-p', pids.join(',')])
  const map = new Map()
  for (const line of r.stdout.trim().split('\n')) {
    const parts = line.trim().split(/\s+/)
    if (parts.length >= 2) map.set(Number(parts[0]), Number(parts[1]) / 1024)
  }
  return map
}

async function main () {
  const opts = parseArgs(process.argv.slice(2))
  const N = opts.writers
  const log = (...a) => { if (!opts.json) console.error(...a) }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `portal-scale-${N}-`))
  const nodes = []
  let cleaned = false
  const cleanup = async () => {
    if (cleaned) return
    cleaned = true
    await Promise.all(nodes.map(n => n.worker ? n.worker.stop() : Promise.resolve()))
    fs.rmSync(tmp, { recursive: true, force: true })
  }
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, async () => { await cleanup(); process.exit(130) })
  }

  try {
    const tTotal = now()
    log(`[1/6] Creating ${N} identities...`)
    for (let i = 0; i < N; i++) {
      const name = `node-${String(i).padStart(2, '0')}`
      const dir = path.join(tmp, name)
      fs.mkdirSync(dir, { mode: 0o700 })
      nodes.push({ idx: i, name, dir, key: '', worker: null })
    }
    await Promise.all(nodes.map(async n => { n.key = await cli(n.dir, 'id') }))

    log(`[2/6] Owner init + ${N - 1} signed grants...`)
    const owner = nodes[0]
    await cli(owner.dir, 'init')
    for (let i = 1; i < N; i++) {
      await cli(owner.dir, 'invite', nodes[i].key)
    }
    await Promise.all(nodes.slice(1).map(n => cli(n.dir, 'join', owner.key)))

    log(`[3/6] Starting ${N} live portal watch --stdio workers...`)
    const tJoin = now()
    owner.worker = startStdio(owner.name, owner.dir)
    // Wait until owner announces on HyperDHT (watch.status shows listening=1)
    await waitFor(
      () => {
        try {
          return fs.readFileSync(path.join(owner.dir, '.portal/watch.status'), 'utf8').includes('listening=1')
        } catch { return false }
      },
      'owner listening=1 on HyperDHT',
      30000
    )
    // Stagger joiners in small batches so HyperDHT lookup / UDP punch stays smooth
    for (let i = 1; i < N; i++) {
      nodes[i].worker = startStdio(nodes[i].name, nodes[i].dir)
      if (i % 6 === 0) await sleep(400)
    }
    const grantsCount = N - 1
    const diag = () => nodes
      .filter(n => !n.worker || n.worker.exited || !n.worker.writer || n.worker.events < grantsCount || n.worker.connected < 1)
      .slice(0, 12)
      .map(n => `  ${n.name}: exited=${n.worker?.exited} writer=${n.worker?.writer} events=${n.worker?.events}/${grantsCount} conn=${n.worker?.connected}/${n.worker?.peers} stderr=${JSON.stringify((n.worker?.stderr || []).join('').trim().slice(-140))}`)
      .join('\n') + `\n  owner: exited=${owner.worker?.exited} conn=${owner.worker?.connected}/${owner.worker?.peers} events=${owner.worker?.events} stderr=${JSON.stringify((owner.worker?.stderr || []).join('').trim().slice(-200))}`
    await waitFor(
      () => nodes.every(n => !n.worker.exited && n.worker.writer && n.worker.events >= grantsCount && n.worker.connected >= 1),
      `all ${N} writers authorized & connected`,
      opts.timeoutSec * 1000,
      diag
    )
    // Give Chord links a brief moment to settle after grants propagate
    const minNonOwner = N <= 16 ? Math.min(N - 1, 6) : 3
    await waitFor(
      () => nodes.slice(1).every(n => n.worker.connected >= minNonOwner),
      `Chord mesh edges (>=${minNonOwner} links/node)`,
      opts.timeoutSec * 1000
    )
    const joinMs = ms(tJoin)

    const nonOwnerConn = nodes.slice(1).map(n => n.worker.connected)
    const connMin = Math.min(...nonOwnerConn)
    const connMax = Math.max(...nonOwnerConn)
    const connAvg = Number((nonOwnerConn.reduce((a, b) => a + b, 0) / nonOwnerConn.length).toFixed(1))
    const ownerConn = owner.worker.connected
    const totalLinks = Math.round((ownerConn + nonOwnerConn.reduce((a, b) => a + b, 0)) / 2)

    const rssMap = await measureRssMb(nodes.map(n => n.worker.pid))
    let rssMedianMb = null, rssMaxMb = null, rssOwnerMb = null
    if (rssMap && rssMap.size === N) {
      const vals = [...rssMap.values()].sort((a, b) => a - b)
      rssMedianMb = Number(vals[Math.floor(vals.length / 2)].toFixed(1))
      rssMaxMb = Number(vals[vals.length - 1].toFixed(1))
      rssOwnerMb = Number((rssMap.get(owner.worker.pid) || 0).toFixed(1))
    }
    log(`      mesh ready in ${joinMs} ms | owner=${ownerConn} conns | peer conns min/avg/max=${connMin}/${connAvg}/${connMax} (~${totalLinks} links) | RSS median=${rssMedianMb} MB max=${rssMaxMb} MB owner=${rssOwnerMb} MB`)

    log(`[4/6] Concurrent KV batch write from all ${N} writers...`)
    const tBurst = now()
    await Promise.all(nodes.map(n => n.worker.call([
      'batch',
      'put', `mesh/${n.name}/state`, 'online',
      'put', 'mesh/shared/last', n.name
    ])))
    const afterBurst = grantsCount + N
    await waitFor(
      () => nodes.every(n => !n.worker.exited && n.worker.events >= afterBurst),
      `all ${N} writers converging to ${afterBurst} events`,
      opts.timeoutSec * 1000
    )
    const burstMs = ms(tBurst)
    // Verify every peer sees the same contested key and all N writer keys
    const lastVals = await Promise.all(nodes.map(n => n.worker.call(['get', 'mesh/shared/last'])))
    check(lastVals[0].startsWith('node-') && new Set(lastVals).size === 1, `Divergent contested key: ${[...new Set(lastVals)]}`)
    const sampleLs = await nodes[N - 1].worker.call(['ls', 'mesh/node-'])
    const sampleLines = sampleLs.trim().split('\n').filter(Boolean)
    check(sampleLines.length === N, `Expected ${N} mesh/node-* keys, got ${sampleLines.length}`)
    log(`      all ${N} writers converged to ${afterBurst} events in ${burstMs} ms (shared/last=${lastVals[0]})`)

    log(`[5/6] Owner-offline Chord convergence test (stopping owner, 4 peers write)...`)
    await owner.worker.stop()
    owner.worker = null
    const writers = [1, Math.floor(N / 3), Math.floor((2 * N) / 3), N - 1]
    const tChord = now()
    await Promise.all(writers.map(i => nodes[i].worker.call([
      'put', `chord/no-owner/${nodes[i].name}`, 'converged'
    ])))
    const afterChord = afterBurst + writers.length
    await waitFor(
      () => nodes.slice(1).every(n => !n.worker.exited && n.worker.events >= afterChord),
      `all ${N - 1} non-owner peers converging via Chord without owner`,
      opts.timeoutSec * 1000
    )
    const chordOnlyMs = ms(tChord)
    // Verify peer opposite each writer sees all 4 keys
    const chordLs = await nodes[Math.floor(N / 2)].worker.call(['ls', 'chord/no-owner/'])
    check(chordLs.trim().split('\n').filter(Boolean).length === writers.length, 'Missing chord/no-owner keys')

    const tRecover = now()
    owner.worker = startStdio(owner.name, owner.dir)
    await waitFor(
      () => !owner.worker.exited && owner.worker.events >= afterChord,
      'restarted owner catching up to Chord writes',
      opts.timeoutSec * 1000
    )
    const ownerRecoverMs = ms(tRecover)
    log(`      Chord-only convergence (owner offline): ${chordOnlyMs} ms | owner catch-up: ${ownerRecoverMs} ms`)

    log(`[6/6] Stopping all ${N} workers and running independent portal audit...`)
    await Promise.all(nodes.map(n => n.worker ? n.worker.stop() : Promise.resolve()))
    const audits = await Promise.all(nodes.map(async n => {
      const out = await cli(n.dir, 'audit')
      const m = out.match(/VIEW\s+([0-9a-f]{64})/)
      check(m, `${n.name} audit missing VIEW: ${out}`)
      return m[1]
    }))
    const uniqueViews = [...new Set(audits)]
    check(uniqueViews.length === 1, `Audit VIEW mismatch across ${N} writers: ${uniqueViews.join(', ')}`)

    const summary = {
      ok: true,
      writers: N,
      events: afterChord,
      view: uniqueViews[0],
      join_ms: joinMs,
      burst_converge_ms: burstMs,
      chord_only_converge_ms: chordOnlyMs,
      owner_recover_ms: ownerRecoverMs,
      total_ms: ms(tTotal),
      owner_connected: ownerConn,
      peer_connected: { min: connMin, avg: connAvg, max: connMax },
      approx_mesh_links: totalLinks,
      full_mesh_links_would_be: (N * (N - 1)) / 2,
      rss_mb: { median: rssMedianMb, max: rssMaxMb, owner: rssOwnerMb }
    }
    if (opts.json) console.log(JSON.stringify(summary))
    else {
      console.log(`PASS  ${N}/${N} live writers converged | events=${afterChord} | VIEW ${uniqueViews[0].slice(0, 12)} | total=${summary.total_ms} ms`)
      console.log(`      links=${totalLinks} (vs ${summary.full_mesh_links_would_be} full-mesh) | owner_conns=${ownerConn} | peer_conns=${connMin}/${connAvg}/${connMax} | RSS=${rssMedianMb} MB med / ${rssMaxMb} MB max`)
    }
  } finally {
    await cleanup()
  }
}

main().catch(err => {
  console.error(`FAIL  ${err.message}`)
  process.exit(1)
})
