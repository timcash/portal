// Shared multi-host KV store test: all selected hosts join ONE Portal room,
// write concurrently (including a contested shared key and an offline edit),
// and independently audit that every host converges to the exact same KV state
// and 64-character VIEW hash.
const { execFile, spawn } = require('node:child_process')
const { promisify } = require('node:util')
const { createHash, randomBytes } = require('node:crypto')
const {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync
} = require('node:fs')
const { homedir, tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const { createInterface } = require('node:readline')
const { once } = require('node:events')
const { setTimeout: sleep } = require('node:timers/promises')

const exec = promisify(execFile)
const cli = process.env.DIALTONE_BIN || join(homedir(), '.dialtone/bin/dialtone')
const metalState = join(homedir(), '.dialtone-metal')
const localExe = resolve(process.platform === 'win32' ? 'portal.exe' : 'portal')
const targets = {
  'vm-us': 'x64', 'vm-asia': 'x64', 'vm-eu': 'x64',
  'steamdeck-2': 'x64', 'cell001-debug-1': 'x64',
  'jetson-13': 'arm', 'jetson-9': 'arm', revpi210503: 'arm', 'quest-3s': 'arm',
  'build-1': 'windows', 'legion-metal': 'windows'
}

const sha256 = buf => createHash('sha256').update(buf).digest('hex')
const isKey = s => /^[0-9a-f]{64}$/.test(s)
const check = (ok, msg) => { if (!ok) throw Error(msg) }
const now = () => performance.now()
const elapsed = t => Math.round(now() - t)

function parseArgs (args) {
  const opts = {
    nodes: [],
    owner: 'local',
    binDir: resolve(__dirname, '../metal/bin'),
    legionMain: false,
    json: false
  }
  while (args.length) {
    const flag = args.shift()
    switch (flag) {
      case '--node': {
        const name = args.shift()
        check(Object.hasOwn(targets, name) && !opts.nodes.includes(name), 'Unknown or duplicate node: ' + name)
        opts.nodes.push(name)
        break
      }
      case '--owner': {
        const o = args.shift()
        check(o === 'local' || Object.hasOwn(targets, o), 'Owner must be local or a supported host')
        opts.owner = o
        break
      }
      case '--bin-dir':
        opts.binDir = resolve(args.shift())
        break
      case '--legion-main':
        opts.legionMain = true
        break
      case '--json':
        opts.json = true
        break
      case '-h':
      case '--help':
        console.log('Usage: ./portal-dev fleet-test [--owner local|NAME] [--node NAME ...] [--legion-main] [--bin-dir DIR] [--json]')
        process.exit(0)
      default:
        throw Error('Unknown fleet-test option: ' + flag)
    }
  }
  return opts
}

function parseWatchStatus (line) {
  const num = k => Number(line.match(new RegExp(`\\b${k}=(\\d+)\\b`))?.[1] || 0)
  return {
    running: line.startsWith('running '),
    connected: num('connected'),
    peers: num('peers'),
    events: num('events'),
    lan: num('lan'),
    host: num('host'),
    direct: num('direct')
  }
}

function extractView (text) {
  const v = text.match(/VIEW ([0-9a-f]{64})/)?.[1]
  check(isKey(v), 'Missing VIEW hash')
  return v
}

async function waitUntil (fn, label, timeoutMs = 120000, intervalMs = 400) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = await fn()
    if (val) return val
    await sleep(intervalMs)
  }
  throw Error('Timed out waiting for ' + label)
}

async function dtExec (args, main = false) {
  const env = { ...process.env, DIALTONE_STATE_DIR: main ? join(homedir(), '.dialtone') : metalState }
  try {
    return (await exec(cli, args, { env, timeout: 135000, maxBuffer: 4 << 20 })).stdout.trim()
  } catch (e) {
    const text = (e.stdout || '') + (e.stderr || '')
    const note = /approval required/i.test(text) ? 'approval required'
      : /requires direct connections/i.test(text) ? 'direct path unavailable'
        : 'exit ' + (Number(e.code) || 'unavailable')
    throw Error('Dialtone ' + note)
  }
}

function startStdioWorker (cwd) {
  const proc = spawn(localExe, ['watch', '--stdio'], { cwd, stdio: ['pipe', 'pipe', 'pipe'] })
  const replies = new Map()
  let status = { connected: 0, lan: 0, host: 0, direct: 0, peers: 0, events: 0, writer: false }
  let failure = null
  let seq = 0

  proc.on('error', e => { failure = e })
  createInterface({ input: proc.stdout }).on('line', line => {
    try {
      const msg = JSON.parse(line)
      if (msg.kind === 'reply') replies.set(msg.id, msg)
      else if (msg.kind === 'status') status = msg
    } catch (e) { failure = e }
  })

  return {
    get status () { return status },
    async request (args, timeoutMs = 15000) {
      const id = ++seq
      proc.stdin.write(JSON.stringify({ id, args }) + '\n')
      const res = await waitUntil(() => {
        if (failure) throw failure
        if (proc.exitCode !== null) throw Error('local stdio exited ' + proc.exitCode)
        return replies.get(id)
      }, 'local stdio ' + args[0], timeoutMs, 10)
      replies.delete(id)
      check(res.ok, 'local stdio ' + args[0] + ' failed: ' + res.result)
      return res.result
    },
    async stop () {
      if (proc.exitCode !== null) return
      const closed = once(proc, 'close')
      proc.stdin.end()
      await Promise.race([closed, sleep(8000)])
      if (proc.exitCode === null) {
        proc.kill()
        await closed
      }
    }
  }
}

function createLocalHost (root) {
  const dir = join(root, 'rosie-room')
  mkdirSync(dir, { mode: 0o700 })
  let stdio = null
  const cmd = (...args) => exec(localExe, args, { cwd: dir, timeout: 30000 }).then(r => r.stdout.trim())
  return {
    name: 'rosie',
    arch: `${process.platform}-${process.arch}`,
    channel: 'local',
    isLocal: true,
    async stage () {},
    cmd,
    async startWatch () {
      stdio = startStdioWorker(dir)
    },
    async watchStatus () {
      if (!stdio) return { running: false, connected: 0, peers: 0, events: 0, lan: 0, host: 0, direct: 0 }
      return { running: true, ...stdio.status }
    },
    async stdioRequest (args) {
      check(stdio, 'local stdio not running')
      return stdio.request(args)
    },
    async stopWatch () {
      if (stdio) {
        await stdio.stop()
        stdio = null
      }
    },
    async timed (action) {
      const t = now()
      const text = await cmd(action)
      return { text, ms: elapsed(t) }
    },
    async cleanup () {
      if (stdio) await stdio.stop().catch(() => {})
    }
  }
}

function createRemoteHost (name, opts, trialId, blobCache) {
  const arch = targets[name]
  const win = arch === 'windows'
  const main = name === 'legion-metal' && opts.legionMain
  const node = main ? 'legion' : name
  const dtFlags = win ? ['--powershell', '--cwd', 'C:\\Users'] : []

  const run = (sh, ps) => {
    const prefix = win
      ? "$ErrorActionPreference='Stop'; $d=Join-Path $HOME '" + trialId + "'; "
      : 'set -eu; umask 077; d="$HOME/' + trialId + '"; '
    return dtExec(['exec', '--node', node, ...dtFlags, '--timeout', '2m', '--', prefix + (win ? ps : sh)], main)
  }

  const psQuote = a => "'" + a.replace(/'/g, "''") + "'"
  const shQuote = a => "'" + a.replace(/'/g, "'\\''") + "'"

  const cmd = (...args) => {
    check(args.every(a => /^[a-zA-Z0-9_./:@ =-]+$/.test(a)), 'unsafe fleet argument')
    return run(
      'cd "$d"; ./portal ' + args.map(shQuote).join(' '),
      'Set-Location $d; .\\portal.exe ' + args.map(psQuote).join(' ') + '; exit $LASTEXITCODE'
    )
  }

  async function shareArtifact () {
    const key = arch + ':' + main
    if (!blobCache.has(key)) {
      const binFile = join(opts.binDir, arch === 'windows' ? 'portal.exe' : 'portal-' + arch)
      check(existsSync(binFile), 'Missing staged binary: ' + binFile)
      const buf = readFileSync(binFile)
      const hash = sha256(buf)
      blobCache.set(key, dtExec(['blob', 'share', binFile], main).then(out => {
        const ticket = (out.match(/iroh-blobs:\/\/[^\s"'<>]+/g) || [])[0]
        check(ticket && !ticket.includes("'"), 'blob share failed')
        return { hash, size: buf.length, ticket }
      }))
    }
    return blobCache.get(key)
  }

  return {
    name,
    arch: arch === 'windows' ? 'windows-x64' : 'linux-' + arch,
    channel: main ? 'main' : 'metal',
    isLocal: false,
    async stage () {
      const { hash, size, ticket } = await shareArtifact()
      await run(
        `mkdir -p "$d"; cd "$d"
"$HOME/.dialtone/bin/dialtone" blob pull '${ticket}' --force >/dev/null 2>&1 || true
f=$(find "$HOME/.dialtone" -type f -size ${size}c -exec sha256sum {} + 2>/dev/null | awk '$1=="${hash}"{print $2;exit}')
test -n "$f"; cp "$f" portal; chmod 700 portal
test "$(sha256sum portal | awk '{print $1}')" = "${hash}"`,
        String.raw`New-Item -ItemType Directory -Path $d -Force | Out-Null
& "$HOME\.dialtone\bin\dialtone.exe" blob pull '${ticket}' --force *> $null
$f=Get-ChildItem "$HOME\.dialtone" -File -Recurse -ErrorAction SilentlyContinue | Where-Object {$_.Length -eq ${size} -and (Get-FileHash -LiteralPath $_.FullName).Hash -eq '${hash}'} | Select-Object -First 1
if(!$f){exit 9}
Copy-Item -LiteralPath $f.FullName -Destination "$d\portal.exe"
if((Get-FileHash "$d\portal.exe").Hash -ne '${hash}'){exit 10}`
      )
    },
    cmd,
    startWatch: () => cmd('watch', 'start'),
    async watchStatus () {
      return parseWatchStatus(await cmd('watch', 'status'))
    },
    async stopWatch () {
      try {
        await cmd('watch', 'stop')
      } catch (e) {
        if (e.message !== 'Dialtone exit 40') throw e
        for (let i = 0; i < 20; i++) {
          if ((await cmd('watch', 'status')) === 'stopped') return
          await sleep(500)
        }
        throw Error('worker stop timeout on ' + name)
      }
    },
    async timed (action) {
      const text = await run(
        `cd "$d"; t=$(date +%s%N); ./portal ${action}; echo "TIMER $t $(date +%s%N)"`,
        String.raw`Set-Location $d; $sw=[Diagnostics.Stopwatch]::StartNew(); .\portal.exe ${action}; if($LASTEXITCODE -ne 0){exit 11}; $sw.Stop(); Write-Output ("MS "+$sw.ElapsedMilliseconds)`
      )
      const clock = text.match(/TIMER (\d{19}) (\d{19})/)
      const ms = win ? Number(text.match(/MS (\d+)/)?.[1])
        : clock ? Math.round(Number(BigInt(clock[2]) - BigInt(clock[1])) / 1e6) : null
      return { text, ms }
    },
    async cleanup () {
      await run(
        `if test -d "$d"; then
  cd "$d"
  if test -e .portal/watch.lock; then ./portal watch stop >/dev/null 2>&1 || true; fi
  cd "$HOME"; rm -rf "$d"
fi`,
        String.raw`if(Test-Path $d){
  Set-Location $d
  if(Test-Path .portal\watch.lock){ .\portal.exe watch stop *> $null }
  Set-Location $HOME
  Remove-Item -LiteralPath $d -Force -Recurse -ErrorAction SilentlyContinue
}`
      ).catch(() => {})
    }
  }
}

async function main () {
  const opts = parseArgs(process.argv.slice(2))
  const { probe } = JSON.parse(await dtExec(['probe', '--json'], false))
  const healthy = code => Array.isArray(probe?.checks) && probe.checks.some(c => c.code === code && c.ok)
  check(healthy('MSH') && healthy('NBR') && Array.isArray(probe?.beats), 'mesh probe unhealthy')
  const online = Object.keys(targets).filter(n => probe.beats.some(b => b.ok && b.peer === n))
  const selected = opts.nodes.length ? opts.nodes : online
  check(selected.length > 0 && selected.every(n => online.includes(n)), 'One or more requested peers are offline')
  if (opts.owner !== 'local') check(selected.includes(opts.owner), 'Owner must be in the selected fleet')
  check(selected.length + 1 <= 16, 'Portal rooms support at most 16 writers')

  const root = mkdtempSync(join(tmpdir(), 'portal-fleet-'))
  const trialId = 'portal-fleet-' + randomBytes(6).toString('hex')
  const blobCache = new Map()
  const local = createLocalHost(root)
  const remotes = selected.map(n => createRemoteHost(n, opts, trialId, blobCache))
  const all = [local, ...remotes]
  const owner = opts.owner === 'local' ? local : remotes.find(h => h.name === opts.owner)
  const members = all.filter(h => h !== owner)
  const started = now()
  const stages = []
  const logStage = (num, title, ms, detail) => {
    stages.push({ stage: num, title, ms, detail })
    if (!opts.json) console.log(`STAGE ${num}/5  ${title.padEnd(42)}  PASS (${ms} ms)  ${detail}`)
  }

  try {
    // ── STAGE 1: Stage binaries & collect identities ────────────────────────
    let t = now()
    await Promise.all(all.map(h => h.stage()))
    const keys = new Map()
    await Promise.all(all.map(async h => {
      const pk = await h.cmd('id')
      check(isKey(pk), 'invalid public key on ' + h.name)
      keys.set(h.name, pk)
    }))
    logStage(1, 'Stage binaries & collect identities', elapsed(t), `hosts=${all.length} owner=${owner.name}`)

    // ── STAGE 2: Create one shared room, invite all writers & connect ───────
    t = now()
    await owner.cmd('init')
    const ownerKey = keys.get(owner.name)
    for (const m of members) await owner.cmd('invite', keys.get(m.name))
    await Promise.all(members.map(m => m.cmd('join', ownerKey)))

    await Promise.all(all.map(h => h.startWatch()))
    const grantCount = members.length
    await waitUntil(async () => {
      const states = await Promise.all(all.map(async h => {
        const ws = await h.watchStatus()
        const st = h.isLocal ? null : await h.cmd('status')
        const authorized = h.isLocal ? ws.writer : st.includes('writer=true')
        return ws.running && ws.connected >= 1 && authorized && ws.events >= grantCount
      }))
      return states.every(Boolean)
    }, 'all hosts authorized & connected to shared room', 120000, 600)
    logStage(2, 'Join one shared room & authorize writers', elapsed(t), `writers=${all.length} grants=${grantCount}`)

    // ── STAGE 3: Concurrent multi-host KV writes (including contested key) ──
    t = now()
    await Promise.all(all.map(async h => {
      const batch = [
        'batch',
        'put', `fleet/${h.name}/status`, 'online',
        'put', `fleet/${h.name}/arch`, h.arch,
        'put', `fleet/${h.name}/seq`, '1',
        'put', 'fleet/shared/last_writer', h.name
      ]
      if (h.isLocal) {
        await h.stdioRequest(batch)
        await h.stdioRequest(['chat', `hello from ${h.name}`])
      } else {
        await h.cmd(...batch)
        await h.cmd('chat', `hello from ${h.name}`)
      }
    }))
    const afterConcurrent = grantCount + all.length * 2
    await waitUntil(async () => {
      const counts = await Promise.all(all.map(async h => (await h.watchStatus()).events))
      return counts.every(n => n === afterConcurrent)
    }, `concurrent convergence (${afterConcurrent} events)`, 120000, 500)
    logStage(3, 'Concurrent KV writes from all hosts', elapsed(t), `events=${afterConcurrent} writers=${all.length}`)

    // ── STAGE 4: Offline KV write & reconnect inside shared room ────────────
    t = now()
    const offlineHost = remotes.find(h => h.name === 'steamdeck-2') || remotes[0]
    await offlineHost.stopWatch()
    await offlineHost.cmd(
      'batch',
      'put', `fleet/${offlineHost.name}/seq`, '2',
      'put', `fleet/${offlineHost.name}/offline`, 'recovered'
    )
    await offlineHost.cmd('chat', `offline update from ${offlineHost.name}`)
    await offlineHost.startWatch()

    const expectedEvents = afterConcurrent + 2
    await waitUntil(async () => {
      const counts = await Promise.all(all.map(async h => (await h.watchStatus()).events))
      return counts.every(n => n === expectedEvents)
    }, `fleet convergence after offline edit (${expectedEvents} events)`, 120000, 500)

    const liveRoutes = new Map()
    await Promise.all(all.map(async h => {
      liveRoutes.set(h.name, await h.watchStatus())
    }))

    // Verify prefix scan directly over Rosie's persistent --stdio BTreeMap projection.
    const stdioListing = await local.stdioRequest(['ls', 'fleet/'])
    for (const h of all) {
      check(stdioListing.includes(`fleet/${h.name}/status\tonline\n`), 'missing host in stdio ls: ' + h.name)
    }
    check(stdioListing.includes(`fleet/${offlineHost.name}/offline\trecovered\n`), 'missing offline key in stdio ls')
    logStage(4, 'Offline KV edit & full fleet catch-up', elapsed(t), `offline_host=${offlineHost.name} events=${expectedEvents}`)

    // ── STAGE 5: Stop workers, checkpoint & independently audit every host ──
    t = now()
    await Promise.all(all.map(h => h.stopWatch()))
    const perHost = await Promise.all(all.map(async h => {
      await h.cmd('checkpoint')
      const [listing, winner, audit, cached] = await Promise.all([
        h.cmd('ls', 'fleet/'),
        h.cmd('get', 'fleet/shared/last_writer'),
        h.timed('audit'),
        h.timed('status')
      ])
      const view = extractView(audit.text)
      const cachedView = extractView(cached.text)
      check(view === cachedView, 'audit vs cached VIEW mismatch on ' + h.name)
      const ws = liveRoutes.get(h.name)
      return {
        name: h.name,
        arch: h.arch,
        channel: h.channel,
        connected: ws.connected,
        lan: ws.lan,
        direct: ws.direct,
        audit_ms: audit.ms,
        cached_ms: cached.ms,
        winner,
        listing,
        view
      }
    }))

    const refView = perHost[0].view
    const refWinner = perHost[0].winner
    const refListing = perHost[0].listing
    for (const row of perHost) {
      check(row.view === refView, `VIEW mismatch on ${row.name}: ${row.view} != ${refView}`)
      check(row.winner === refWinner, `contested key mismatch on ${row.name}: ${row.winner} != ${refWinner}`)
      check(row.listing === refListing, `fleet/ KV listing mismatch on ${row.name}`)
    }
    logStage(5, 'Checkpoint & independent audit all hosts', elapsed(t), `winner=${refWinner} view=${refView.slice(0, 12)}`)

    const summary = {
      mode: 'fleet',
      owner: owner.name,
      hosts: all.length,
      events: expectedEvents,
      offline_host: offlineHost.name,
      contested_winner: refWinner,
      view: refView,
      total_ms: elapsed(started),
      passed: true,
      stages,
      peers: perHost.map(({ listing, ...rest }) => rest)
    }
    if (opts.json) {
      console.log(JSON.stringify(summary))
    } else {
      console.log('')
      console.log('| Host | Arch | Connected (LAN / Direct) | Audit ms | Indexed ms | VIEW |')
      console.log('|---|---|---:|---:|---:|---|')
      for (const r of summary.peers) {
        console.log(`| ${r.name} | ${r.arch} | ${r.connected} (${r.lan} / ${r.direct}) | ${r.audit_ms} | ${r.cached_ms} | \`${r.view.slice(0, 12)}\` |`)
      }
      console.log(`\nPASS  ${all.length}/${all.length} hosts converged on ONE shared KV store (${expectedEvents} events, winner=${refWinner}, ${summary.total_ms} ms)`)
    }
  } finally {
    await Promise.all(all.map(h => h.cleanup()))
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  }
}

main().catch(e => {
  console.error('FAIL', e.message)
  process.exitCode = 1
})
