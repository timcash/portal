// End-to-end 6-act Agent Job Handoff storyline (local 2-peer or real multi-host over Dialtone).
// Dialtone is used strictly for remote staging and process control; every room event, KV update
// and file block travels directly over encrypted Portal HyperDHT connections.
const { execFile, spawn } = require('node:child_process')
const { promisify } = require('node:util')
const { createHash, randomBytes } = require('node:crypto')
const {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync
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
    node: null,
    binDir: resolve(__dirname, '../metal/bin'),
    legionMain: false,
    requireLan: false,
    json: false
  }
  while (args.length) {
    const flag = args.shift()
    switch (flag) {
      case '--node':
        opts.node = args.shift()
        check(Object.hasOwn(targets, opts.node), 'Unknown target node: ' + opts.node)
        break
      case '--bin-dir':
        opts.binDir = resolve(args.shift())
        break
      case '--legion-main':
        opts.legionMain = true
        break
      case '--require-lan':
        opts.requireLan = true
        break
      case '--json':
        opts.json = true
        break
      case '-h':
      case '--help':
        console.log('Usage: ./portal-dev workflow-test [--node NAME [--legion-main] [--require-lan] [--bin-dir DIR]] [--json]')
        process.exit(0)
      default:
        throw Error('Unknown workflow-test option: ' + flag)
    }
  }
  check(!opts.requireLan || opts.node, '--require-lan requires --node NAME')
  return opts
}

function classifyRoute (line) {
  if (/\blan=1\b|\broute=lan\b/.test(line)) return 'lan'
  if (/\bhost=1\b|\broute=host\b/.test(line)) return 'host'
  if (/\bdirect=1\b|\broute=direct\b/.test(line)) return 'direct'
  return 'unknown'
}

function extractView (text) {
  const v = text.match(/VIEW ([0-9a-f]{64})/)?.[1]
  check(isKey(v), 'Missing VIEW hash')
  return v
}

async function waitUntil (fn, label, timeoutMs = 90000, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = await fn()
    if (val) return val
    await sleep(intervalMs)
  }
  throw Error('Timed out waiting for ' + label)
}

// Persistent JSON Lines client wrapping `portal watch --stdio`.
function startStdioWorker (cwd) {
  const proc = spawn(localExe, ['watch', '--stdio'], { cwd, stdio: ['pipe', 'pipe', 'pipe'] })
  const replies = new Map()
  const events = []
  const kvUpdates = []
  let status = { connected: 0, lan: 0, host: 0, direct: 0, peers: 0, events: 0, writer: false }
  let stderr = ''
  let failure = null
  let seq = 0

  proc.on('error', e => { failure = e })
  proc.stderr.on('data', d => { stderr += d.toString() })
  createInterface({ input: proc.stdout }).on('line', line => {
    try {
      const msg = JSON.parse(line)
      if (msg.kind === 'reply') replies.set(msg.id, msg)
      else if (msg.kind === 'status') status = msg
      else if (msg.kind === 'event') events.push(msg)
      else if (msg.kind === 'kv') kvUpdates.push(msg)
    } catch (e) { failure = e }
  })

  return {
    get status () { return status },
    get events () { return events },
    get kvUpdates () { return kvUpdates },
    async request (args, timeoutMs = 15000) {
      const id = ++seq
      proc.stdin.write(JSON.stringify({ id, args }) + '\n')
      const res = await waitUntil(() => {
        if (failure) throw failure
        if (proc.exitCode !== null) throw Error('planner stdio exited ' + proc.exitCode + ' ' + stderr.trim())
        return replies.get(id)
      }, 'stdio reply ' + args[0], timeoutMs, 10)
      replies.delete(id)
      check(res.ok, 'stdio ' + args[0] + ' failed: ' + res.result)
      return res.result
    },
    async waitFor (pred, label, timeoutMs = 60000) {
      return waitUntil(() => {
        if (failure) throw failure
        if (proc.exitCode !== null) throw Error('planner stdio exited ' + proc.exitCode + ' ' + stderr.trim())
        return pred()
      }, label, timeoutMs, 50)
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

function createLocalWorker (root) {
  const roomDir = join(root, 'worker-room')
  const fileDir = join(root, 'worker-files')
  mkdirSync(roomDir, { mode: 0o700 })
  mkdirSync(fileDir, { mode: 0o700 })
  const runIn = (cwd, args, timeout = 30000) =>
    exec(localExe, args, { cwd, timeout }).then(r => r.stdout.trim())

  return {
    name: 'local-worker',
    channel: 'local',
    async stage () {},
    roomCmd: (...args) => runIn(roomDir, args),
    fileId: () => runIn(fileDir, ['id']),
    async pullLiveAndVerify (plannerFileKey) {
      const inputDir = join(fileDir, 'input-42')
      const p = spawn(localExe, ['sync', plannerFileKey, inputDir, '--live'], {
        cwd: fileDir, stdio: ['ignore', 'pipe', 'pipe']
      })
      let out = ''
      let err = ''
      let syncs = 0
      const done = new Promise((resolveDone, rejectDone) => {
        p.on('error', rejectDone)
        createInterface({ input: p.stdout }).on('line', line => {
          out += line + '\n'
          if (line.startsWith('SYNC ')) {
            syncs += 1
            if (syncs >= 2) p.kill()
          }
        })
        p.stderr.on('data', d => { err += d.toString() })
        p.on('close', () => {
          if (syncs < 2) rejectDone(Error('local file sync incomplete: ' + err.trim()))
          else resolveDone()
        })
      })
      return {
        async waitAndHash () {
          await done
          const data = readFileSync(join(inputDir, 'dataset.bin'))
          const spec = readFileSync(join(inputDir, 'spec.txt'), 'utf8')
          return {
            datasetSha: sha256(data),
            specOk: spec.includes('job=42'),
            route: classifyRoute(out)
          }
        },
        stop () { if (p.exitCode === null) p.kill() }
      }
    },
    async writeReport (patchedSha) {
      const outDir = join(fileDir, 'output-42')
      mkdirSync(outDir, { recursive: true })
      const content = `job=42\nworker=local-worker\ninput_sha256=${patchedSha}\nstatus=verified\n`
      writeFileSync(join(outDir, 'report.txt'), content)
      return sha256(Buffer.from(content))
    },
    startReturnShare (plannerFileKey) {
      const outDir = join(fileDir, 'output-42')
      const p = spawn(localExe, ['share', plannerFileKey, outDir], {
        cwd: fileDir, stdio: ['ignore', 'pipe', 'pipe']
      })
      let listening = false
      let err = ''
      createInterface({ input: p.stdout }).on('line', line => {
        if (line === 'LISTENING') listening = true
      })
      p.stderr.on('data', d => { err += d.toString() })
      const closed = once(p, 'close').then(([code]) => {
        check(code === 0, 'worker return share exited ' + code + ' ' + err.trim())
      })
      return {
        waitListening: () => waitUntil(() => listening || p.exitCode !== null, 'worker share LISTENING', 30000, 50)
          .then(() => check(listening, 'worker share failed before LISTENING: ' + err.trim())),
        done: closed,
        stop () { if (p.exitCode === null) p.kill() }
      }
    },
    async cleanup () {
      if (existsSync(join(roomDir, '.portal/watch.lock'))) {
        await runIn(roomDir, ['watch', 'stop']).catch(() => {})
      }
    }
  }
}

function createRemoteWorker (opts) {
  const arch = targets[opts.node]
  const win = arch === 'windows'
  const main = opts.node === 'legion-metal' && opts.legionMain
  const node = main ? 'legion' : opts.node
  const trialId = 'portal-wf-' + randomBytes(6).toString('hex')
  const dtFlags = win ? ['--powershell', '--cwd', 'C:\\Users'] : []

  async function dt (args) {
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

  function run (sh, ps) {
    const prefix = win
      ? "$ErrorActionPreference='Stop'; $d=Join-Path $HOME '" + trialId + "'; "
      : 'set -eu; umask 077; d="$HOME/' + trialId + '"; '
    return dt(['exec', '--node', node, ...dtFlags, '--timeout', '2m', '--', prefix + (win ? ps : sh)])
  }

  function safeArgs (args) {
    check(args.every(a => /^[a-zA-Z0-9_./:@ =-]+$/.test(a)), 'unsafe workflow argument')
    return args
  }

  function psQuote (a) { return "'" + a.replace(/'/g, "''") + "'" }
  function shQuote (a) { return "'" + a.replace(/'/g, "'\\''") + "'" }

  function roomCmd (...args) {
    safeArgs(args)
    const sh = 'cd "$d/room"; ../portal ' + args.map(shQuote).join(' ')
    const ps = 'Set-Location "$d\\room"; & "$d\\portal.exe" ' + args.map(psQuote).join(' ') + '; exit $LASTEXITCODE'
    return run(sh, ps)
  }

  return {
    name: opts.node,
    channel: main ? 'main' : 'metal',
    async stage () {
      const binFile = join(opts.binDir, arch === 'windows' ? 'portal.exe' : 'portal-' + arch)
      check(existsSync(binFile), 'Missing staged binary: ' + binFile)
      const buf = readFileSync(binFile)
      const hash = sha256(buf)
      const shared = await dt(['blob', 'share', binFile])
      const ticket = (shared.match(/iroh-blobs:\/\/[^\s"'<>]+/g) || [])[0]
      check(ticket && !ticket.includes("'"), 'blob share failed')
      await run(
        `mkdir -p "$d/room" "$d/files"
"$HOME/.dialtone/bin/dialtone" blob pull '${ticket}' --force >/dev/null 2>&1 || true
f=$(find "$HOME/.dialtone" -type f -size ${buf.length}c -exec sha256sum {} + 2>/dev/null | awk '$1=="${hash}"{print $2;exit}')
test -n "$f"; cp "$f" "$d/portal"; chmod 700 "$d/portal"
test "$(sha256sum "$d/portal" | awk '{print $1}')" = "${hash}"`,
        String.raw`New-Item -ItemType Directory -Path "$d\room","$d\files" -Force | Out-Null
& "$HOME\.dialtone\bin\dialtone.exe" blob pull '${ticket}' --force *> $null
$f=Get-ChildItem "$HOME\.dialtone" -File -Recurse -ErrorAction SilentlyContinue | Where-Object {$_.Length -eq ${buf.length} -and (Get-FileHash -LiteralPath $_.FullName).Hash -eq '${hash}'} | Select-Object -First 1
if(!$f){exit 9}
Copy-Item -LiteralPath $f.FullName -Destination "$d\portal.exe"
if((Get-FileHash "$d\portal.exe").Hash -ne '${hash}'){exit 10}`
      )
    },
    roomCmd,
    fileId: () => run(
      'cd "$d/files"; ../portal id',
      'Set-Location "$d\\files"; & "$d\\portal.exe" id; exit $LASTEXITCODE'
    ),
    async pullLiveAndVerify (plannerFileKey) {
      check(isKey(plannerFileKey), 'planner file key')
      const promise = run(
        `cd "$d/files"
../portal sync ${plannerFileKey} input-42 --live >sync.out 2>sync.err & pid=$!
trap 'kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true' EXIT
i=0
until test "$(grep -c '^SYNC ' sync.out || true)" -ge 2; do
  kill -0 "$pid" 2>/dev/null || exit 21
  i=$((i+1)); test "$i" -lt 1200 || exit 22
  sleep 0.05
done
kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true
grep '^OPEN ' sync.out | head -n 1 || true
echo "SHA=$(sha256sum input-42/dataset.bin | awk '{print $1}')"
grep -q 'job=42' input-42/spec.txt && echo "SPEC=ok"`,
        String.raw`Set-Location "$d\files"
$p=Start-Process -FilePath "$d\portal.exe" -ArgumentList 'sync','${plannerFileKey}','input-42','--live' -WorkingDirectory "$d\files" -NoNewWindow -RedirectStandardOutput "$d\files\sync.out" -RedirectStandardError "$d\files\sync.err" -PassThru
$until=(Get-Date).AddSeconds(60)
try {
  while(@(Select-String -Path sync.out -Pattern '^SYNC ' -ErrorAction SilentlyContinue).Count -lt 2) {
    if($p.HasExited -or (Get-Date) -gt $until){exit 21}
    Start-Sleep -Milliseconds 50
  }
} finally { if(!$p.HasExited){$p.Kill()}; $p.WaitForExit() }
Select-String -Path sync.out -Pattern '^OPEN ' | Select-Object -First 1 -ExpandProperty Line
Write-Output ("SHA=" + (Get-FileHash input-42\dataset.bin -Algorithm SHA256).Hash.ToLower())
if((Get-Content input-42\spec.txt -Raw) -match 'job=42'){ Write-Output 'SPEC=ok' }`
      )
      return {
        async waitAndHash () {
          const out = await promise
          const datasetSha = out.match(/SHA=([0-9a-f]{64})/)?.[1]
          check(isKey(datasetSha), 'missing remote dataset sha')
          return {
            datasetSha,
            specOk: out.includes('SPEC=ok'),
            route: classifyRoute(out)
          }
        },
        stop () {}
      }
    },
    async writeReport (patchedSha) {
      check(isKey(patchedSha), 'patched sha')
      const out = await run(
        `mkdir -p "$d/files/output-42"
printf 'job=42\nworker=${opts.node}\ninput_sha256=${patchedSha}\nstatus=verified\n' > "$d/files/output-42/report.txt"
sha256sum "$d/files/output-42/report.txt" | awk '{print $1}'`,
        String.raw`New-Item -ItemType Directory -Path "$d\files\output-42" -Force | Out-Null
$txt="job=42` + '`n' + `worker=${opts.node}` + '`n' + `input_sha256=${patchedSha}` + '`n' + `status=verified` + '`n' + String.raw`"
[IO.File]::WriteAllText("$d\files\output-42\report.txt", $txt, [Text.UTF8Encoding]::new($false))
(Get-FileHash "$d\files\output-42\report.txt" -Algorithm SHA256).Hash.ToLower()`
      )
      const digest = out.trim().split(/\s+/).pop()
      check(isKey(digest), 'missing remote report sha')
      return digest
    },
    startReturnShare (plannerFileKey) {
      check(isKey(plannerFileKey), 'planner file key')
      const env = { ...process.env, DIALTONE_STATE_DIR: main ? join(homedir(), '.dialtone') : metalState }
      const prefix = win
        ? "$ErrorActionPreference='Stop'; $d=Join-Path $HOME '" + trialId + "'; "
        : 'set -eu; umask 077; d="$HOME/' + trialId + '"; '
      const body = win
        ? `Set-Location "$d\\files"; & "$d\\portal.exe" share '${plannerFileKey}' output-42; exit $LASTEXITCODE`
        : `cd "$d/files"; timeout 90 ../portal share ${plannerFileKey} output-42`
      const p = spawn(cli, ['exec', '--node', node, ...dtFlags, '--timeout', '2m', '--', prefix + body], {
        env, stdio: ['ignore', 'pipe', 'pipe']
      })
      let listening = false
      let failed = null
      p.on('error', e => { failed = e })
      createInterface({ input: p.stdout }).on('line', line => {
        if (line.trim() === 'LISTENING') listening = true
      })
      const done = once(p, 'close').then(([code]) => {
        if (failed) throw failed
        check(code === 0, 'remote worker return share exited ' + code)
      })
      done.catch(() => {})
      return {
        waitListening: async () => {
          await waitUntil(() => listening || p.exitCode !== null || failed, 'remote share LISTENING', 45000, 50)
          if (failed) throw failed
          check(listening, 'remote share exited before LISTENING (' + p.exitCode + ')')
        },
        done,
        stop () { if (p.exitCode === null) p.kill() }
      }
    },
    async cleanup () {
      await run(
        `if test -d "$d"; then
  if test -e "$d/room/.portal/watch.lock"; then (cd "$d/room" && ../portal watch stop >/dev/null 2>&1 || true); fi
  rm -rf "$d"
fi`,
        String.raw`if(Test-Path $d){
  if(Test-Path "$d\room\.portal\watch.lock"){ Set-Location "$d\room"; & "$d\portal.exe" watch stop *> $null }
  Set-Location $HOME
  Remove-Item -LiteralPath $d -Force -Recurse -ErrorAction SilentlyContinue
}`
      ).catch(() => {})
    }
  }
}

async function runWorkflow (opts) {
  const root = mkdtempSync(join(tmpdir(), 'portal-workflow-'))
  const plannerRoom = join(root, 'planner-room')
  const plannerFiles = join(root, 'planner-files')
  mkdirSync(plannerRoom, { mode: 0o700 })
  mkdirSync(plannerFiles, { mode: 0o700 })

  const plannerCli = (cwd, ...args) =>
    exec(localExe, args, { cwd, timeout: 30000 }).then(r => r.stdout.trim())

  const worker = opts.node ? createRemoteWorker(opts) : createLocalWorker(root)
  const acts = []
  const logAct = (num, title, ms, detail) => {
    acts.push({ act: num, title, ms, detail })
    if (!opts.json) {
      console.log(`ACT ${num}/6  ${title.padEnd(40)}  PASS (${ms} ms)  ${detail}`)
    }
  }

  let stdio
  let shareProc
  let remotePull
  let returnShare
  const started = now()

  try {
    // ── ACT 1: Pair & Authorize ─────────────────────────────────────────────
    let t = now()
    await worker.stage()
    const [plannerKey, workerKey, plannerFileKey, workerFileKey] = await Promise.all([
      plannerCli(plannerRoom, 'id'),
      worker.roomCmd('id'),
      plannerCli(plannerFiles, 'id'),
      worker.fileId()
    ])
    check(isKey(plannerKey) && isKey(workerKey) && plannerKey !== workerKey, 'invalid room keys')
    check(isKey(plannerFileKey) && isKey(workerFileKey), 'invalid file keys')

    await plannerCli(plannerRoom, 'init')
    await plannerCli(plannerRoom, 'invite', workerKey)
    await worker.roomCmd('join', plannerKey)

    stdio = startStdioWorker(plannerRoom)
    await worker.roomCmd('watch', 'start')
    await stdio.waitFor(() => stdio.status.connected === 1 && stdio.status.writer, 'planner connection', 75000)
    const workerStatus = await waitUntil(async () => {
      const s = await worker.roomCmd('watch', 'status')
      return s.includes('connected=1 ') ? s : null
    }, 'worker connection', 75000, 400)
    await waitUntil(async () => (await worker.roomCmd('status')).includes('writer=true'), 'worker grant', 30000, 300)

    const plannerRoute = stdio.status.lan ? 'lan' : stdio.status.host ? 'host' : stdio.status.direct ? 'direct' : 'unknown'
    const workerRoute = classifyRoute(workerStatus)
    if (opts.requireLan) check(plannerRoute === 'lan' && workerRoute === 'lan', `expected lan/lan, got ${plannerRoute}/${workerRoute}`)
    logAct(1, 'Pair & authorize room writers', elapsed(t), `route=${plannerRoute}/${workerRoute} worker=${worker.name}`)

    // ── ACT 2: Dispatch Job (Atomic KV Batch + Chat) ────────────────────────
    t = now()
    const outbox = join(plannerFiles, 'outbox-42')
    mkdirSync(outbox, { mode: 0o700 })
    const dataset = randomBytes(256 * 1024)
    const initialSha = sha256(dataset)
    writeFileSync(join(outbox, 'spec.txt'), 'job=42\noperation=verify-and-summarize\n')
    writeFileSync(join(outbox, 'dataset.bin'), dataset)

    const dispatchEvent = await stdio.request([
      'batch',
      'put', 'jobs/42/state', 'queued',
      'put', 'jobs/42/assignee', worker.name,
      'put', 'jobs/42/input_sha256', initialSha,
      'put', 'jobs/42/spec', 'spec.txt'
    ])
    check(isKey(dispatchEvent), 'dispatch event id')
    await stdio.request(['chat', 'Dispatching job 42'])

    await waitUntil(async () => {
      try {
        const state = await worker.roomCmd('get', 'jobs/42/state')
        const sha = await worker.roomCmd('get', 'jobs/42/input_sha256')
        if (state !== 'queued' || sha !== initialSha) return false
        const workerLog = await worker.roomCmd('log')
        return workerLog.includes('Dispatching job 42')
      } catch { return false }
    }, 'worker job dispatch receipt (batch + chat)', 30000, 200)
    logAct(2, 'Dispatch job via atomic batch + chat', elapsed(t), `event=${dispatchEvent.slice(0, 12)}`)

    // ── ACT 3: Live Input Folder Handoff + 64 KiB Block Reuse ───────────────
    t = now()
    shareProc = spawn(localExe, ['share', workerFileKey, outbox, '--live'], {
      cwd: plannerFiles, stdio: ['ignore', 'pipe', 'pipe']
    })
    let shareListening = false
    const syncLines = []
    let shareErr = ''
    createInterface({ input: shareProc.stdout }).on('line', line => {
      if (line === 'LISTENING') shareListening = true
      if (line.startsWith('SYNC ')) syncLines.push(line)
    })
    shareProc.stderr.on('data', d => { shareErr += d.toString() })
    await waitUntil(() => shareListening || shareProc.exitCode !== null, 'planner share LISTENING', 30000, 50)
    check(shareListening, 'planner share failed: ' + shareErr.trim())

    remotePull = await worker.pullLiveAndVerify(plannerFileKey)
    await waitUntil(() => syncLines.length >= 1, 'initial input folder SYNC', 45000, 50)

    // Patch 4 bytes inside block 2 (offset 131072) to verify 64 KiB block reuse.
    const patched = Buffer.from(dataset)
    patched.writeUInt32BE((patched.readUInt32BE(131072) ^ 0xdeadbeef) >>> 0, 131072)
    const patchedSha = sha256(patched)
    writeFileSync(join(outbox, 'dataset.bin'), patched)

    await waitUntil(() => syncLines.length >= 2, 'incremental block-reuse SYNC', 30000, 50)
    const editBytes = Number(syncLines[1].match(/\bbytes=(\d+)\b/)?.[1] || -1)
    check(editBytes === 65536, `expected 65536 reused-block bytes, got ${editBytes} (${syncLines[1]})`)
    const pullInfo = await remotePull.waitAndHash()
    check(pullInfo.datasetSha === patchedSha && pullInfo.specOk, 'worker dataset verification failed')
    shareProc.kill()
    await once(shareProc, 'close')
    shareProc = null
    logAct(3, 'Live input handoff + 64 KiB block reuse', elapsed(t), `edit_bytes=${editBytes} route=${pullInfo.route}`)

    // ── ACT 4: Execute, Query Prefix via --stdio & Survive Offline Edit ─────
    t = now()
    await worker.roomCmd('put', 'jobs/42/state', 'working')
    await worker.roomCmd('chat', 'Processing job 42')
    await stdio.waitFor(
      () => stdio.kvUpdates.some(u => u.key === 'jobs/42/state' && u.value === 'working'),
      'planner working state'
    )
    const prefixList = await stdio.request(['ls', 'jobs/42/'])
    check(prefixList.includes('jobs/42/state\tworking\n') && prefixList.includes('jobs/42/assignee\t' + worker.name + '\n'),
      'stdio ls prefix mismatch')
    const rangeList = await stdio.request(['range', 'jobs/42/a', 'jobs/42/s'])
    check(rangeList.includes('jobs/42/assignee\t') && !rangeList.includes('jobs/42/state\t'), 'stdio range mismatch')

    const resultSha = await worker.writeReport(patchedSha)

    // Worker goes offline, commits signed KV + chat offline, then reconnects.
    await worker.roomCmd('watch', 'stop')
    await worker.roomCmd('put', 'jobs/42/offline_check', 'ok')
    await worker.roomCmd('chat', 'Worker offline checkpoint')
    await worker.roomCmd('watch', 'start')
    await stdio.waitFor(
      () => stdio.kvUpdates.some(u => u.key === 'jobs/42/offline_check' && u.value === 'ok'),
      'planner offline_check catch-up',
      75000
    )
    await stdio.waitFor(
      () => stdio.events.some(e => e.text === 'Worker offline checkpoint'),
      'planner offline chat catch-up',
      30000
    )
    logAct(4, 'Progress, stdio ls/range & offline sync', elapsed(t), 'offline_kv=ok')

    // ── ACT 5: Return Output Artifacts & Close Job ──────────────────────────
    t = now()
    returnShare = worker.startReturnShare(plannerFileKey)
    await returnShare.waitListening()
    const resultDir = join(plannerFiles, 'result-42')
    await exec(localExe, ['sync', workerFileKey, resultDir], { cwd: plannerFiles, timeout: 90000 })
    await returnShare.done
    returnShare = null

    await worker.roomCmd('batch', 'put', 'jobs/42/state', 'done', 'put', 'jobs/42/result_sha256', resultSha)
    await worker.roomCmd('chat', 'Job 42 complete')
    await stdio.waitFor(
      () => stdio.kvUpdates.some(u => u.key === 'jobs/42/state' && u.value === 'done'),
      'planner job done',
      30000
    )
    await stdio.waitFor(
      () => stdio.events.some(e => e.text === 'Job 42 complete'),
      'planner completion chat',
      30000
    )
    const signedResultSha = await stdio.request(['get', 'jobs/42/result_sha256'])
    const returnedBytes = readFileSync(join(resultDir, 'report.txt'))
    check(sha256(returnedBytes) === signedResultSha && signedResultSha === resultSha, 'returned artifact hash mismatch')
    check(returnedBytes.toString('utf8').includes(`input_sha256=${patchedSha}`), 'report missing patched input digest')
    logAct(5, 'Return output artifact & close job', elapsed(t), `result_sha=${resultSha.slice(0, 12)}`)

    // ── ACT 6: Time-Travel, Diff, Checkpoint & Independent Audit ────────────
    t = now()
    await stdio.stop()
    stdio = null
    await worker.roomCmd('watch', 'stop')

    const [pAt, wAt, pDiff, wDiff] = await Promise.all([
      plannerCli(plannerRoom, 'get', 'jobs/42/state', '--at', dispatchEvent),
      worker.roomCmd('get', 'jobs/42/state', '--at', dispatchEvent),
      plannerCli(plannerRoom, 'diff', dispatchEvent),
      worker.roomCmd('diff', dispatchEvent)
    ])
    check(pAt === 'queued' && wAt === 'queued', 'time-travel snapshot mismatch')
    check(pDiff === wDiff && pDiff.includes('-\tjobs/42/state\tqueued') && pDiff.includes('+\tjobs/42/state\tdone') &&
      pDiff.includes('+\tjobs/42/offline_check\tok'), 'diff mismatch')

    await Promise.all([
      plannerCli(plannerRoom, 'checkpoint'),
      worker.roomCmd('checkpoint')
    ])
    const [pAudit, wAudit] = await Promise.all([
      plannerCli(plannerRoom, 'audit'),
      worker.roomCmd('audit')
    ])
    const plannerView = extractView(pAudit)
    const workerView = extractView(wAudit)
    check(plannerView === workerView, 'VIEW hash mismatch after independent audit')
    logAct(6, 'Time-travel, diff, checkpoint & audit', elapsed(t), `view=${plannerView.slice(0, 12)}`)

    const summary = {
      mode: 'workflow',
      target: worker.name,
      channel: worker.channel,
      passed: true,
      routes: { planner: plannerRoute, worker: workerRoute, files: pullInfo.route },
      total_ms: elapsed(started),
      view: plannerView,
      acts
    }
    if (opts.json) console.log(JSON.stringify(summary))
    else console.log(`PASS  6/6 workflow acts verified (${worker.name}, ${summary.total_ms} ms, VIEW ${plannerView.slice(0, 16)}...)`)
  } finally {
    if (shareProc && shareProc.exitCode === null) shareProc.kill()
    if (remotePull) remotePull.stop()
    if (returnShare) returnShare.stop()
    if (stdio) await stdio.stop().catch(() => {})
    await worker.cleanup()
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  }
}

runWorkflow(parseArgs(process.argv.slice(2))).catch(e => {
  console.error('FAIL', e.message)
  process.exitCode = 1
})
