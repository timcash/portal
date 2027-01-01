// Dialtone is used for deployment and supervision only. The trial sends no
// replicated journal, checkpoint or private identity through the management channel.
const { execFile, spawn } = require('node:child_process')
const { promisify } = require('node:util')
const { randomBytes, createHash } = require('node:crypto')
const { mkdtempSync, readFileSync, rmSync } = require('node:fs')
const { homedir, tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const { createInterface } = require('node:readline')
const { once } = require('node:events')
const { setTimeout: sleep } = require('node:timers/promises')
const { encodeCall, createFrameQueue } = require('../workflow/stdio_codec.cjs')
const exec = promisify(execFile)
const cli = process.env.DIALTONE_BIN || join(homedir(), '.dialtone/bin/dialtone')
const state = join(homedir(), '.dialtone-metal')
const host = resolve(process.platform === 'win32' ? 'portal.exe' : 'portal')
const targets = {
  'vm-us': 'x64', 'vm-asia': 'x64', 'vm-eu': 'x64',
  'steamdeck-2': 'x64', 'cell001-debug-1': 'x64',
  'jetson-13': 'arm', 'jetson-9': 'arm', revpi210503: 'arm', 'quest-3s': 'arm',
  'build-1': 'windows', 'legion-metal': 'windows'
}
const check = (ok, stage) => { if (!ok) throw new Error(stage) }
const opts = { bin: join(__dirname, 'bin'), names: [], owners: new Map(), jobs: 3, main: false }
function options (args) {
  while (args.length) {
    switch (args.shift()) {
      case '--node': {
        const name = args.shift()
        check(Object.hasOwn(targets, name) && !opts.names.includes(name), 'Unknown or duplicate node')
        opts.names.push(name)
        break
      }
      case '--bin-dir': opts.bin = resolve(args.shift()); break
      case '--owner-for': {
        const [target, owner, extra] = (args.shift() || '').split('=')
        check(Object.hasOwn(targets, target) && Object.hasOwn(targets, owner) &&
          !opts.owners.has(target) && extra === undefined, 'Choose TARGET=OWNER')
        opts.owners.set(target, owner)
        break
      }
      case '--owner':
        opts.owner = args.shift()
        check(Object.hasOwn(targets, opts.owner), 'Choose a supported owner')
        break
      case '--legion-main': opts.main = true; break
      case '--storage-only': opts.storage = true; break
      case '--require-lan': opts.requireLan = true; break
      case '--media': opts.media = true; break
      case '--files': opts.files = true; break
      case '--list': opts.list = true; break
      case '--jobs': opts.jobs = Number(args.shift()); break
      default: throw Error('Unknown metal-test option')
    }
  }
  check(!opts.media || (!opts.files && !opts.storage && !opts.owner && !opts.owners.size &&
    opts.names.length && opts.names.every(n => targets[n] !== 'windows')), 'Choose Linux media targets')
  check(!opts.files || (!opts.storage && !opts.owner && !opts.owners.size && opts.names.length), 'Choose explicit file test targets')
  check(!opts.requireLan || (!opts.storage && !opts.owner && !opts.owners.size && opts.names.length),
    'Choose explicit two-peer targets for --require-lan')
  check(!opts.storage || (!opts.owner && !opts.owners.size), 'Choose storage-only or a replicated room')
  check(Number.isInteger(opts.jobs) && opts.jobs >= 1 && opts.jobs <= 5, 'Choose 1–5 jobs')
}
// Never propagate child errors containing raw commands, tickets, or daemon output.
async function dt (args, main = false) {
  const env = { ...process.env, DIALTONE_STATE_DIR: main ? join(homedir(), '.dialtone') : state }
  try {
    return (await exec(cli, args, { env, timeout: 135000, maxBuffer: 4 << 20 })).stdout.trim()
  } catch (e) {
    const text = (e.stdout || '') + (e.stderr || '')
    if (Number(e.code) === 40 && text.includes('Invalid record size or signature')) throw Error('signature rejected')
    const note = /approval required/i.test(text) ? 'approval required'
      : /requires direct connections/i.test(text) ? 'direct path unavailable'
        : 'exit ' + (Number(e.code) || 'unavailable')
    throw Error('Dialtone ' + note)
  }
}
const blobs = new Map()
async function artifact (arch, main) {
  const file = join(opts.bin, opts.media ? 'portal-media-' + arch : arch === 'windows' ? 'portal.exe' : 'portal-' + arch)
  const buf = readFileSync(file)
  const hash = createHash('sha256').update(buf).digest('hex')
  const key = hash + main
  if (!blobs.has(key)) blobs.set(key, dt(['blob', 'share', file], main))
  const output = await blobs.get(key)
  const ticket = (output.match(/(?:[a-zA-Z0-9+-]+:\/\/|blob)[^\s"'<>]+/g) || []).sort((a, b) => b.length - a.length)[0]
  check(ticket && !ticket.includes("'"), 'blob share')
  return { hash, ticket, size: buf.length }
}
function peer (name, trial) {
  const arch = targets[name]
  const win = arch === 'windows'
  const main = name === 'legion-metal' && opts.main
  const node = main ? 'legion' : name
  const flags = win ? ['--powershell', '--cwd', 'C:\\Users'] : []
  const root = win ? "$ErrorActionPreference='Stop'; $d=Join-Path $HOME '" + trial + "'; "
    : 'set -eu; umask 077; d="$HOME/' + trial + '"; '
  const run = (sh, ps) => dt(['exec', '--node', node, ...flags, '--timeout', '2m', '--', root + (win ? ps : sh)], main)
  const command = (...args) => {
    check(args.every(a => /^[a-zA-Z0-9_/-]+$/.test(a)), 'unsafe test argument')
    const argv = args.join(' ')
    return run('cd "$d"; ./portal ' + argv, 'Set-Location $d; .\\portal.exe ' + argv + '; exit $LASTEXITCODE')
  }
  return {
    channel: main ? 'main' : 'metal', command,
    mediaReceive: (pk, checked) => {
      check(key(pk) && !win, 'media peer')
      return run(`cd "$d"; rc=0; timeout 75 ./portal recv ${pk} ${checked ? '--checked' : ''} > received.ts 2>recv.log || rc=$?
if test "$rc" -ne 0; then
  if grep -q '^LOOKUP callback=102$' recv.log; then exit 102; fi
  if grep -q '^LOOKUP callback=10[56]$' recv.log; then exit 105; fi
  exit "$rc"
fi
grep -E '^(RECEIVED|PLAYED) ' recv.log
sha256sum received.ts | awk '{print $1}'`)
    },
    fileReceiver: pk => require('../files/test.cjs').remoteReceiver(pk, run),
    async stage () {
      const { hash, ticket, size } = await artifact(arch, main)
      await run(`mkdir "$d"; cd "$d"
"$HOME/.dialtone/bin/dialtone" blob pull '${ticket}' --force >/dev/null 2>&1 || true
f=$(find "$HOME/.dialtone" -type f -size ${size}c -exec sha256sum {} + 2>/dev/null | awk '$1=="${hash}"{print $2;exit}')
test -n "$f"; cp "$f" portal; chmod 700 portal
test "$(sha256sum portal | awk '{print $1}')" = "${hash}"`,
      String.raw`New-Item -ItemType Directory -Path $d | Out-Null
& "$HOME\.dialtone\bin\dialtone.exe" blob pull '${ticket}' --force *> $null
$f=Get-ChildItem "$HOME\.dialtone" -File -Recurse -ErrorAction SilentlyContinue | Where-Object {$_.Length -eq ${size} -and (Get-FileHash -LiteralPath $_.FullName).Hash -eq '${hash}'} | Select-Object -First 1
if(!$f){exit 9}
Set-Location $d
Copy-Item -LiteralPath $f.FullName -Destination portal.exe
if((Get-FileHash portal.exe).Hash -ne '${hash}'){exit 10}`)
    },
    async timed (action) {
      check(['audit', 'status'].includes(action), 'unknown timing')
      const text = await run(`cd "$d"; t=$(date +%s%N); ./portal ${action}; echo "TIMER $t $(date +%s%N)"`,
        String.raw`Set-Location $d; $timer=[Diagnostics.Stopwatch]::StartNew(); .\portal.exe ${action}; if($LASTEXITCODE -ne 0){exit 11}; $timer.Stop(); Write-Output ("MS "+$timer.ElapsedMilliseconds)`)
      const clock = text.match(/TIMER (\d{19}) (\d{19})/)
      const ms = win ? Number(text.match(/MS (\d+)/)?.[1]) : clock ? Number(BigInt(clock[2]) - BigInt(clock[1])) / 1e6 : NaN
      return { text, ms: Number.isFinite(ms) && ms >= 0 ? Math.round(ms) : null }
    },
    // Byte 80 is in the first signed grant's ASCII public key. A zero
    // there always changes the signed bytes and leaves framing intact.
    damageGrant: () => run('cd "$d"; dd if=/dev/zero of=.portal/segments/0.seg bs=1 seek=80 count=1 conv=notrunc 2>/dev/null',
      String.raw`$path=Join-Path $d '.portal/segments/0.seg'; $f=[IO.File]::OpenWrite($path); try { $f.Position=80; $f.WriteByte(0) } finally { $f.Dispose() }`),
    corrupt: () => run('cd "$d"; printf broken >.portal/checkpoint', "Set-Location $d; Set-Content -NoNewline -Path .portal/checkpoint -Value broken"),
    clean: () => run('if test -d "$d"; then cd "$d"; if test -e .portal/watch.lock; then ./portal watch stop >/dev/null; fi; cd "$HOME"; rm -rf "$d"; fi; test ! -e "$d"',
      String.raw`if(Test-Path $d){ Set-Location $d; if(Test-Path .portal/watch.lock){ .\portal.exe watch stop | Out-Null; if($LASTEXITCODE -ne 0){exit 11} }; Set-Location $HOME; Remove-Item -LiteralPath $d -Force -Recurse }; if(Test-Path $d){exit 12}`)
  }
}
const key = s => /^[0-9a-f]{64}$/.test(s)
function snapshot (text, expected) {
  const v = text.match(/VIEW ([0-9a-f]{64})/)?.[1]
  check(key(v) && (!expected || expected === v), 'history mismatch')
  return v
}
async function until (test) {
  const end = Date.now() + 90000
  while (!(await test())) {
    check(Date.now() < end, 'deadline')
    await sleep(650)
  }
}
async function seed (p, start) {
  const rows = createFrameQueue(p.stdout)
  const read = async kind => {
    for (;;) {
      const row = await rows.next()
      check(!row.done, 'local worker closed')
      const msg = row.value
      if (msg.kind === kind) return msg
    }
  }
  while (!(await read('status')).writer) {}
  const payload = randomBytes(768).toString('base64')
  for (let i = start; i <= 2056; i += 8) {
    const end = Math.min(i + 8, 2057)
    for (let j = i; j < end; j++) {
      const args = j === 2056 ? ['batch', 'put', 'test/key', 'live', 'del', 'test/old']
        : j === start ? ['put', 'test/old', 'old'] : ['chat', payload + j]
      p.stdin.write(encodeCall(j, args))
    }
    for (let j = i; j < end; j++) {
      const m = await read('reply')
      check(m.ok && m.id === j, 'seed reply')
    }
  }
  p.stdout.resume()
}
async function cleanTrial (target) {
  // An in-flight connect may outlast the CLI's first stop request.
  // The trial directory and stop request are both idempotent.
  try { await target.clean() } catch (e) {
    if (e.message !== 'Dialtone exit 40' && e.message !== 'Dialtone exit 11') throw e
    await sleep(2000)
    await target.clean()
  }
}
async function trial (name) {
  const id = 'portal-trial-' + randomBytes(10).toString('hex')
  const remote = peer(name, id)
  // Optionally test a separate owner distributing authorized history.
  const roomOwner = opts.owners.get(name) || opts.owner
  const third = roomOwner ? peer(roomOwner, id + '-owner') : null
  const cwd = mkdtempSync(join(tmpdir(), 'portal-metal-'))
  const local = async (...args) => (await exec(host, args, { cwd, timeout: 30000 })).stdout.trim()
  const cmd = remote.command
  async function stopTrialWorker () {
    try {
      await cmd('watch', 'stop')
    } catch (e) {
      // The detached process may still be draining a failed connection
      // after the eight-second CLI wait. Never kill an unrelated worker.
      if (e.message !== 'Dialtone exit 40') throw e
      result.slow_stops = (result.slow_stops || 0) + 1
      for (let i = 0; i < 20; ++i) {
        if (await cmd('watch', 'status') === 'stopped') return
        await sleep(500)
      }
      throw Error('worker stop timeout')
    }
  }
  async function syncUntil (checkDelivery) {
    await cmd('watch', 'start')
    let lastStart = Date.now()
    await until(async () => {
      const line = await cmd('watch', 'status')
      check(line !== 'stopped' && proc.exitCode == null, 'worker stopped')
      if (await checkDelivery(line)) {
        if (!third) {
          const localLine = await local('watch', 'status')
          const classify = state => /\blan=1\b/.test(state) ? 'lan'
            : /\bhost=1\b/.test(state) ? 'host'
              : /\bdirect=1\b/.test(state) ? 'direct' : 'unknown'
          const observed = { local: classify(localLine), remote: classify(line) }
          result.routes ??= []
          result.routes.push(observed)
          if (opts.requireLan) check(observed.local === 'lan' && observed.remote === 'lan', 'LAN route required')
        }
        return true
      }
      // A direct NAT mapping can remain unusable across repeated attempts.
      // Retry with a fresh socket only while disconnected, keeping the room.
      if (line.includes('connected=0 ') && Date.now() - lastStart > 16000) {
        await stopTrialWorker()
        await cmd('watch', 'start')
        lastStart = Date.now()
        result.restarts = (result.restarts || 0) + 1
      }
      return false
    })
    await stopTrialWorker()
  }
  const result = { name, channel: remote.channel, passed: false }
  let proc
  let step = 'deploy'
  try {
    await remote.stage()
    step = 'identity'
    const guest = await cmd('id')
    if (opts.media) {
      result.mode = 'media'
      step = 'media transfer'
      check(key(guest), 'public identity')
      try { await require('../media/test.cjs').trial(cwd, guest, result, remote.mediaReceive) }
      catch (e) { step = result.stage || 'media trial'; throw e }
      if (opts.requireLan) check(result.route === 'lan', 'LAN route required')
      result.passed = true
      return
    }
    if (opts.files) {
      result.mode = 'files'
      check(key(guest), 'public identity')
      const files = require('../files/test.cjs')
      const receiver = remote.fileReceiver(guest)
      try {
        await files.exercise(cwd, receiver, result, opts.requireLan)
        await files.reverse(cwd, receiver, result, opts.requireLan)
      } catch (e) { step = result.stage || 'file trial'; throw e }
      result.passed = true
      return
    }
    const owner = await local('id')
    check(key(owner) && key(guest), 'public identities')
    let original
    const prefix = opts.storage ? 3 : 2057
    if (opts.storage) {
      result.mode = 'storage-only'
      step = 'local fixture'
      await cmd('init')
      await cmd('invite', owner)
      await cmd('put', 'test/old', 'old')
      await cmd('batch', 'put', 'test/key', 'live', 'del', 'test/old')
      original = snapshot(await cmd('audit'))
      snapshot(await cmd('checkpoint'), original)
    } else {
      if (third) {
        result.room_owner = roomOwner
        result.owner_channel = third.channel
        await third.stage()
        const pk = await third.command('id')
        check(key(pk), 'owner identity')
        await third.command('init')
        await third.command('invite', owner)
        await third.command('invite', guest)
        await local('join', pk)
        await cmd('join', pk)
        await third.command('watch', 'start')
      } else {
        await local('init')
        await local('invite', guest)
        await cmd('join', owner)
      }
      step = 'seed'
      proc = spawn(host, ['watch', '--stdio'], { cwd, stdio: ['pipe', 'pipe', 'ignore'] })
      proc.stdin.on('error', () => {})
      proc.done = once(proc, 'close')
      const timer = setTimeout(() => proc.kill(), 100000)
      try { await seed(proc, third ? 2 : 1) } finally { clearTimeout(timer) }
      original = snapshot(await local('audit'))
      if (third) {
        step = 'owner catch-up'
        await until(async () => (await third.command('watch', 'status')).includes('events=2057'))
        snapshot(await third.command('audit'), original)
      }
      step = 'initial replication'
      const t = Date.now()
      await syncUntil(line => /events=2057\b/.test(line))
      result.catchup_ms = Date.now() - t
      step = 'automatic index'
      const status = await cmd('status')
      snapshot(status, original)
      const counts = status.match(/INDEX restored=(\d+) verified=(\d+)/)
      check(counts && +counts[1] >= 2048 && +counts[1] + +counts[2] === 2057, 'automatic index')
      if (+counts[2] > 0) snapshot(await cmd('checkpoint'), original)
    }
    check(await cmd('ls', 'test/') === 'test/key\tlive', 'tombstone view')
    step = 'offline suffix'
    await cmd('put', 'test/reply', 'received')
    const partial = await cmd('status')
    check(partial.includes(`INDEX restored=${prefix} verified=1`), 'one verified suffix')
    const expected = snapshot(partial)
    check(expected !== original, 'missing offline append')
    const audit = await remote.timed('audit')
    result.audit_ms = audit.ms
    snapshot(audit.text, expected)
    step = 'corrupt cache fallback'
    await remote.corrupt()
    const recovered = await cmd('status')
    check(recovered.includes(`INDEX restored=0 verified=${prefix + 1}`), 'full verification')
    snapshot(recovered, expected)
    step = 'rebuild'
    snapshot(await cmd('checkpoint'), expected)
    const {text: restored, ms} = await remote.timed('status')
    result.cached_ms = ms
    check(restored.includes(`INDEX restored=${prefix + 1} verified=0`), 'rebuilt index')
    snapshot(restored, expected)
    if (!opts.storage) {
      step = 'restart and return replication'
      await syncUntil(async () => (await local('watch', 'status')).includes('events=2058'))
      check(await local('get', 'test/reply') === 'received', 'reply value')
      snapshot(await local('audit'), expected)
      if (third) {
        await until(async () => (await third.command('watch', 'status')).includes('events=2058'))
        snapshot(await third.command('audit'), expected)
      }
    }
    step = 'signed grant tamper rejection'
    await remote.damageGrant()
    for (const action of ['status', 'audit']) {
      const rejected = await cmd(action).then(() => false, e => {
        if (e.message !== 'signature rejected') throw e
        return true
      })
      check(rejected, 'accepted damaged history')
    }
    result.tamper_rejected = true
    result.events = prefix + 1
    result.view = expected
    result.passed = true
  } catch (e) {
    result.stage = step
    if (['LAN route required', 'worker stopped', 'worker stop timeout', 'history mismatch', 'local worker closed', 'seed reply'].includes(e.message)) result.error = e.message
    else if (/^Dialtone (approval required|direct path unavailable|exit [0-9]+)$/.test(e.message)) result.error = e.message
    else if (e.message === 'deadline') result.error = 'timeout'
  } finally {
    if (proc) {
      proc.stdin.end()
      const timer = setTimeout(() => proc.kill(), 5000)
      await proc.done.catch(() => {})
      clearTimeout(timer)
    }
    try { rmSync(cwd, { recursive: true, force: true, maxRetries: 3 }) } catch { result.passed = false; result.localCleanup = false }
    if (third) {
      try { await cleanTrial(third) } catch { result.passed = false; result.ownerDirectory = id + '-owner' }
    }
    try { await cleanTrial(remote); result.cleaned = true } catch {
      result.passed = false
      result.cleaned = false
      result.directory = id
    }
    console.log(JSON.stringify(result))
    if (!result.passed) process.exitCode = 1
  }
}
async function main () {
  options(process.argv.slice(2))
  const { probe } = JSON.parse(await dt(['probe', '--json']))
  const healthy = code => Array.isArray(probe?.checks) && probe.checks.some(c => c.code === code && c.ok)
  check(healthy('MSH') && healthy('NBR') && Array.isArray(probe?.beats), 'mesh probe')
  const online = Object.keys(targets).filter(n => probe.beats.some(b => b.ok && b.peer === n))
  if (opts.list) return console.log(JSON.stringify({ online }))
  const queue = opts.names.length ? opts.names : online
  for (const target of opts.owners.keys()) check(queue.includes(target), 'Choose a selected target')
  for (const name of queue) {
    const owner = opts.owners.get(name) || opts.owner
    if (owner) check(online.includes(owner) && name !== owner, 'Choose a distinct online owner')
  }
  check(queue.length && queue.every(n => online.includes(n)), 'requested peer offline')
  await Promise.all(Array.from({ length: opts.jobs }, async () => {
    while (queue.length) await trial(queue.shift())
  }))
}
main().catch(e => {
  const stage = e.stack?.match(/test[.]cjs:(\d+)/)?.[1]
  const known = /^(Dialtone |mesh probe|requested peer offline|Unknown or duplicate node|Choose |Unknown metal-test option)/.test(e.message)
  console.error(known ? e.message : 'Check platform builds and command options at test.cjs line ' + stage)
  process.exitCode = 1
})
