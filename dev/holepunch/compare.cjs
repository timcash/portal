// Node orchestrates experiments only. Each peer runs either the unmodified
// Portal executable or the Bare application. No test payloads use Dialtone.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn, execFile } = require('node:child_process')
const { promisify } = require('node:util')
const { createInterface } = require('node:readline')
const { setTimeout: sleep } = require('node:timers/promises')
const { randomBytes } = require('node:crypto')
const { encodeCall, attachFrameReader } = require('../workflow/stdio_codec.cjs')
const exec = promisify(execFile)
const bare = require('bare-runtime')()
const peer = path.join(__dirname, 'peer.js')
const exe = process.platform === 'win32' ? 'portal.exe' : 'portal'
const portal = process.env.PORTAL_BIN || (fs.existsSync(path.join(__dirname,exe))
  ? path.join(__dirname,exe) : path.resolve(__dirname,'../..',exe))
const engines = ['portal', 'holepunch']
const supported = [...engines, 'portal-cli']
const clock = () => performance.now()
const ms = t => Math.round(clock() - t)
const parse = s => JSON.parse(s.trim())
const key = /^[0-9a-f]{64}$/
const check = (b, reason) => { if (!b) throw Error(reason) }
const children = new Set()
const stop = () => { for (const p of children) p.kill() }
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { stop(); process.exit(130) })
function cli (cwd, ...args) {
  return exec(portal, args, { cwd, timeout: 15000 }).then(r => r.stdout.trim())
}

function descriptor (s) {
  const d = parse(Buffer.from(s, 'base64url').toString())
  for (const k of ['portal', 'noise', 'writer']) check(key.test(d[k]), 'Invalid test peer')
  return d
}
async function prepare (dir) {
  fs.mkdirSync(dir, { mode: 0o700 })
  const pub = parse((await exec(bare, [peer, 'init'], { cwd: dir, timeout: 30000 })).stdout)
  const encoded = Buffer.from(JSON.stringify({
    noise: pub.noise, writer: pub.writer, portal: await cli(dir, 'id')
  })).toString('base64url')
  descriptor(encoded)
  return encoded
}

function percentile (samples, n) {
  const sorted = samples.slice().sort((a, b) => a - b)
  return sorted[Math.ceil(sorted.length * n / 100) - 1]
}

async function endpoint (dir, role, engine, other, count, probes, updates = 1) {
  check(Number.isInteger(updates) && updates >= 1 && updates <= 50, 'Choose 1..50 KV probes')
  const value = i => updates === 1 ? 'updated' : 'updated-' + i
  const ack = i => updates === 1 ? 'kv-ok' : 'kv-ok-' + i
  const server = role === 'serve'
  check(supported.includes(engine) && ['serve','connect'].includes(role), 'Invalid test role')
  check(Number.isInteger(count) && count >= 1 && count <= 512 && Number.isInteger(probes) && probes >= 1 && probes <= 50, 'Invalid workload')
  const start = clock()
  const incoming = new Set()
  const stored = new Set()
  let ready = false
  let failure
  let task
  let worker
  let kvReader
  const isPortal = engine !== 'holepunch'
  const api = engine === 'portal'
  const replies = new Map()
  let serial = 0
  async function request (args) {
    const id = ++serial
    task.stdin.write(encodeCall(id, args))
    await wait(() => replies.has(id), 'API reply')
    const res = replies.get(id)
    replies.delete(id)
    check(res.ok, 'API request failed: ' + res.result)
    return res.result
  }
  const fail = e => { failure = e }
  async function wait (fn, stage, limit = 30000) {
    const deadline = clock() + limit
    while (!fn()) {
      if (failure) throw failure
      check(clock() < deadline, engine + ' timed out during ' + stage + ' (received ' + incoming.size + ', stored ' + stored.size + ')')
      await sleep(2)
    }
    if (failure) throw failure
  }
  function launch (exe, args, line, diagnostic) {
    const p = spawn(exe, args, { cwd: dir, stdio: ['pipe','pipe','pipe'] })
    children.add(p)
    p.on('error', fail)
    p.stdin.on('error', fail)
    p.on('exit', code => {
      children.delete(p)
      fail(Error(engine + ' child exited ' + code))
    })
    for (const [stream, callback] of [[p.stdout,line],[p.stderr,diagnostic]]) {
      createInterface({ input: stream }).on('line', value => {
        try { callback?.(value) } catch (e) { fail(e) }
      })
    }
    return p
  }
  function receive (text) {
    check(!incoming.has(text), 'Duplicate notification ' + text)
    incoming.add(text)
  }
  async function send (text, kv = false) {
    if (api) return request(kv ? ['put','state',text] : ['chat',text])
    if (isPortal) return kv ? cli(dir, 'put', 'state', text) : cli(dir, 'chat', text)
    task.stdin.write(JSON.stringify({ text, kv }) + '\n')
    await wait(() => stored.has(text), 'local append')
  }
  const received = (s, limit) => wait(() => incoming.has(s), 'receiving ' + s, limit)
  try {
    if (isPortal) {
      if (server) {
        await cli(dir,'init')
        await cli(dir,'invite',other.portal)
      } else await cli(dir,'join',other.portal)
      if (api) {
        const p = spawn(portal,['watch','--stdio'],{ cwd: dir, stdio: ['pipe','pipe','pipe'] })
        children.add(p)
        p.on('error', fail)
        p.stdin.on('error', fail)
        p.on('exit', code => { children.delete(p); fail(Error(engine + ' child exited ' + code)) })
        attachFrameReader(p.stdout, msg => {
          if (msg.kind === 'status') ready = msg.connected === 1 && msg.writer
          if (msg.kind === 'reply') replies.set(msg.id, msg)
          if (msg.writer !== other.portal) return
          if (msg.kind === 'event') receive(msg.text)
          if (msg.kind === 'kv' && msg.key === 'state' && !msg.deleted) receive(msg.value)
        }, fail)
        task = p
      } else {
        let running = false
        worker = launch(portal,['watch','run'], s => { running = true; if (s.includes('connected=1 ')) ready = true })
        await wait(() => running, 'worker startup')
        let subscribed = false
        task = launch(portal,['watch'], s => {
          const parts = s.split('\t')
          if (parts.length >= 5 && parts[1] === other.portal) receive(parts.slice(4).join('\t'))
        }, s => { if (s.includes('Following messages')) subscribed = true })
        await wait(() => subscribed, 'subscriber')
        if (server) {
          kvReader = launch(portal,['tail','state'], s => {
            if (s.startsWith('put\tstate\t')) receive(s.slice('put\tstate\t'.length))
          })
        }
      }
    } else {
      task = launch(bare,[peer,role,other.noise,other.writer], line => {
        const m = parse(line)
        if (m.ready) ready = true
        if (m.stored) stored.add(m.stored)
        if (m.state) receive(m.state)
        if (m.events) m.events.forEach(receive)
      }, s => { if (process.env.PORTAL_DEBUG) console.error(s.replace(/[a-zA-Z0-9_-]{40,}/g, '[redacted]')) })
    }
    await wait(() => ready, 'discovery or writer grant', 90000)
    if (server) {
      await received('warm')
      await send('online')
      for (let i = 0; i < probes; i++) {
        await received('ping-' + i)
        await send('pong-' + i)
      }
      for (let i = 0; i < count; i++) await received('burst-' + i)
      check(incoming.size === 1 + probes + count, 'Unexpected event count')
      await send('replicated')
      // One outstanding overwrite at a time. Bare reports the value read
      // from Hyperbee, and Portal must also read its materialized state.
      for (let i = 0; i < updates; i++) {
        await received(value(i))
        if (isPortal) check((api ? await request(['get','state']) : await cli(dir,'get','state')) === value(i), 'Incorrect KV state')
        await send(ack(i))
      }
      await received('finished')
      return
    }
    await send('warm')
    await received('online')
    const startup = ms(start)
    const samples = []
    for (let i = 0; i < probes; i++) {
      const t = clock()
      await send('ping-' + i)
      await received('pong-' + i)
      samples.push(ms(t))
    }
    const burst = clock()
    let cursor = 0
    await Promise.all(Array.from({length: 4}, async () => {
      while (cursor < count) await send('burst-' + cursor++)
    }))
    const append = ms(burst)
    await received('replicated')
    const confirmed = ms(burst)
    const kvSamples = []
    for (let i = 0; i < updates; i++) {
      const kv = clock()
      await send(value(i), true)
      await received(ack(i))
      kvSamples.push(ms(kv))
    }
    check(incoming.size === probes + 2 + updates, 'Unexpected replies')
    await send('finished')
    // Keep the sender online until the responder has read the last record.
    await sleep(1800)
    return { engine, count, startup_ms: startup, p50_ms: percentile(samples, 50), p95_ms: percentile(samples, 95),
      append_ms: append, confirmed_ms: confirmed, confirmed_per_s: Math.round(count * 1000 / Math.max(1,confirmed)),
      kv_ms: kvSamples[0], kv_p50_ms: percentile(kvSamples, 50), kv_p95_ms: percentile(kvSamples, 95),
      kv_samples_ms: kvSamples, samples_ms: samples }
  } finally {
    if (worker) await cli(dir,'watch','stop').catch(() => {})
    if (task && !worker) task.stdin.end()
    if (task && !worker && task.exitCode === null) {
      for (let i=0; i<50 && task.exitCode === null; i++) await sleep(20)
    }
    for (const p of [task,worker,kvReader]) if (p && children.has(p)) p.kill()
  }
}

async function runPair (c, round) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'portal-pair-'))
  const a = path.join(root,'a')
  const b = path.join(root,'b')
  const id = 'trial-' + randomBytes(8).toString('hex')
  const dest = c.node || 'local'
  const remote = async args => {
    const win = c.windows
    const dir = c.remoteDir
    const valid = win ? /^[A-Za-z]:[\\/][a-zA-Z0-9_ .\\/-]+$/.test(dir)
      : dir.split('/').every(segment => /^[a-zA-Z0-9_-]+$/.test(segment))
    check(valid && /^[a-zA-Z0-9_-]+$/.test(c.node), 'Invalid target or remote path')
    check(args.every(s => /^[a-zA-Z0-9_-]+$/.test(s)), 'Invalid command')
    const cli = process.env.DIALTONE_BIN || path.join(os.homedir(),'.dialtone','bin','dialtone')
    const script = win
      ? 'node compare.cjs ' + args.join(' ') + '; exit $LASTEXITCODE'
      : 'cd "$HOME/' + dir + '" && if [ -x ./node ]; then runner=./node; else runner=node; fi && "$runner" compare.cjs ' + args.join(' ')
    const opts = win ? ['--powershell','--cwd',dir] : []
    const result = await exec(cli,['exec','--node',c.node,...opts,'--timeout','4m','--',script],{timeout:250000}).catch(err=>{
      if (process.env.PORTAL_DEBUG) {
        for (const line of (err.stdout+'\n'+err.stderr).split('\n')) {
          if (/^(FAIL|Error|fatal|Assertion|[A-Z_]+:)/.test(line) && !/token|secret|invite|dt-|config[.]json|blob/i.test(line)) console.error(line.replace(/[a-zA-Z0-9_-]{40,}/g,'[redacted]').slice(0,180))
        }
      }
      throw err
    })
    return result.stdout.trim()
  }
  try {
    // Finish creating local files before starting a remote command that
    // may fail immediately. Cleanup must never race an unfinished prepare.
    const pubB = await prepare(b)
    const pubA = c.node ? await remote(['prepare',id]) : await prepare(a)
    const owner = descriptor(pubA)
    const guest = descriptor(pubB)
    for (const engine of c.engines) {
      console.error(dest + '  round ' + round + '  running ' + engine)
      const responder = c.node
        ? remote(['serve',id,engine,pubB,String(c.count),String(c.probes),String(c.updates)])
        : endpoint(a,'serve',engine,guest,c.count,c.probes,c.updates)
      const [server,client] = await Promise.allSettled([responder,endpoint(b,'connect',engine,owner,c.count,c.probes,c.updates)])
      if (server.status === 'rejected') throw server.reason
      if (client.status === 'rejected') throw client.reason
      const row = { target:dest, round, ...client.value }
      if (c.json) console.log(JSON.stringify(row))
      else console.log(engine.padEnd(12)+'  ready '+row.startup_ms+'ms  RTT p50 '+row.p50_ms+'ms  p95 '+row.p95_ms+'ms  '+row.count+' confirmed in '+row.confirmed_ms+'ms  KV p50 '+row.kv_p50_ms+'ms  p95 '+row.kv_p95_ms+'ms')
    }
  } finally {
    try {
      if (c.node) await remote(['cleanup',id])
    } finally {
      fs.rmSync(root, {recursive:true, force:true, maxRetries:3})
    }
  }
}

async function main (args) {
  if (['prepare','serve','cleanup'].includes(args[0])) {
    const [mode,id,engine,encoded,n,p,k=1] = args
    check(/^trial-[0-9a-f]{16}$/.test(id),'Invalid test directory')
    const dir=path.join(__dirname,id)
    if (mode==='prepare') console.log(await prepare(dir))
    if (mode==='serve') await endpoint(dir,mode,engine,descriptor(encoded),Number(n),Number(p),Number(k))
    if (mode==='cleanup') fs.rmSync(dir,{recursive:true,force:true,maxRetries:3})
    return
  }
  const c={ count:32, probes:10, updates:1, rounds:1, engines:engines.slice() }
  for (let i=0; i<args.length; i++) {
    switch(args[i]) {
      case '--node': c.node=args[++i]; break
      case '--remote-dir': c.remoteDir=args[++i]; break
      case '--windows': c.windows=true; break
      case '--json': c.json=true; break
      case '--rounds': c.rounds=Number(args[++i]); break
      case '--messages': c.count=Number(args[++i]); break
      case '--kv-probes': c.updates=Number(args[++i]); break
      case '--probes': c.probes=Number(args[++i]); break
      case '--only': c.engines=[args[++i]]; break
      default: throw Error('Unknown option')
    }
  }
  check(c.engines.every(e=>supported.includes(e)) && Number.isInteger(c.count) && c.count>=1 && c.count<=512 &&
    Number.isInteger(c.probes) && c.probes>=1 && c.probes<=50, 'Choose 1..512 messages and 1..50 probes')
  check(Number.isInteger(c.updates) && c.updates >= 1 && c.updates <= 50, 'Choose 1..50 KV probes')
  check(!!c.node===!!c.remoteDir && (!c.windows || c.node), 'Use --node with --remote-dir')
  check(Number.isInteger(c.rounds) && c.rounds>=1 && c.rounds<=10, 'Choose 1..10 rounds')
  for (let round=1; round<=c.rounds; round++) {
    await runPair(c,round)
    c.engines.reverse()
  }
}
main(process.argv.slice(2)).catch(e=>{
  console.error('FAIL',e.cmd ? 'Child command failed ('+e.code+')' : e.message)
  stop()
  process.exitCode=1
})
