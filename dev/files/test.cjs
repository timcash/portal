// Exercise real OS notifications, disk publication and encrypted peer traffic.
// The remote wrapper runs only in a new disposable metal-test directory.
const fs = require('node:fs')
const { createHash, randomBytes } = require('node:crypto')
const { spawn, execFileSync } = require('node:child_process')
const { join, resolve } = require('node:path')
const { tmpdir } = require('node:os')
const { once } = require('node:events')
const { createInterface } = require('node:readline')
const { setTimeout: sleep } = require('node:timers/promises')
const exe = resolve(process.platform === 'win32' ? 'portal.exe' : 'portal')
const hash = b => createHash('sha256').update(b).digest('hex')
const check = (test, code) => { if (!test) throw Error(code) }
const id = cwd => execFileSync(exe, ['id'], { cwd, encoding: 'utf8', timeout: 8000 }).trim()

function localReceiver (cwd) {
  const root = join(cwd, 'inbox')
  fs.mkdirSync(root)
  fs.writeFileSync(join(root, 'blocked'), 'local')
  const key = id(cwd)
  return {
    key,
    start (sender) {
      const p = spawn(exe, ['sync', sender, 'inbox', '--live'], { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
      let output = ''
      for (const stream of [p.stdout, p.stderr]) stream.on('data', chunk => { output += chunk })
      return {
        done: once(p, 'close').then(([code]) => {
          if (code !== 40 || !output.includes('Local conflict at blocked')) {
            throw Error('conflict exit ' + code + ' matched=' + output.includes('Local conflict at blocked'))
          }
          check(fs.readFileSync(join(root, 'blocked'), 'utf8') === 'local', 'overwritten')
          check(!fs.existsSync(join(root, '.private')), 'private')
          check(fs.statSync(join(root, 'empty')).size === 0, 'empty')
          return ['large', 'nested/note', 'batch/63', 'keep'].map(f => hash(fs.readFileSync(join(root, f))))
        }),
        stop: () => { if (p.exitCode == null) p.kill() }
      }
    }
  }
}

function remoteReceiver (key, run) {
  return {
    key,
    // Reverse the roles on a separate folder. Trigger a same-length save
    // only after the first publication, and time it on the remote writer.
    reverse (reader) {
      check(/^[0-9a-f]{64}$/.test(reader), 'identity')
      return run(`cd "$d"; mkdir -p send/nested; printf first > send/nested/file
./portal share ${reader} send --live >writer.log 2>&1 & pid=$!
trap 'kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true' EXIT
await_save() {
  i=0
  until test "$(grep -c '^SYNC ' writer.log || true)" -ge "$1"; do
    kill -0 "$pid"; i=$((i+1)); test "$i" -lt 900 || exit 20; sleep 0.05
  done
}
await_save 1
t=$(date +%s%N)
printf other > send/nested/file
await_save 2
echo "TIMER $t $(date +%s%N)"`,
      String.raw`Set-Location $d; New-Item -ItemType Directory -Path send/nested -Force | Out-Null
Set-Content send/nested/file -Encoding Ascii -NoNewline -Value first
$p=Start-Process -FilePath "$d\portal.exe" -ArgumentList 'share','${reader}','send','--live' -WorkingDirectory $d -NoNewWindow -RedirectStandardOutput "$d\writer.log" -RedirectStandardError "$d\writer.err" -PassThru
function Wait-PortalSave($count) {
  $until=(Get-Date).AddSeconds(45)
  while(@(Select-String -Path writer.log -Pattern '^SYNC ').Count -lt $count) {
    if($p.HasExited -or (Get-Date) -gt $until){throw 'writer timeout'}
    Start-Sleep -Milliseconds 50
  }
}
try {
  Wait-PortalSave 1
  $t=[Diagnostics.Stopwatch]::StartNew()
  Set-Content send/nested/file -Encoding Ascii -NoNewline -Value other
  Wait-PortalSave 2
  Write-Output ("MS "+$t.ElapsedMilliseconds)
} finally {if(!$p.HasExited){$p.Kill()};$p.WaitForExit()}`)
    },
    start (sender) {
      check(/^[0-9a-f]{64}$/.test(sender), 'identity')
      const done = run(`cd "$d"; mkdir inbox; printf local > inbox/blocked
rc=0; timeout 90 ./portal sync ${sender} inbox --live >client.log 2>&1 || rc=$?
test "$rc" = 40; grep -q 'Local conflict at blocked' client.log
test "$(cat inbox/blocked)" = local; test ! -e inbox/.private
test -f inbox/empty && test ! -s inbox/empty
sha256sum inbox/large inbox/nested/note inbox/batch/63 inbox/keep | awk '{print $1}'`,
      String.raw`Set-Location $d; New-Item -ItemType Directory inbox | Out-Null
Set-Content -Path inbox/blocked -NoNewline -Value local
$p=Start-Process -FilePath "$d\portal.exe" -ArgumentList 'sync','${sender}','inbox','--live' -WorkingDirectory $d -NoNewWindow -RedirectStandardOutput "$d\out.log" -RedirectStandardError "$d\err.log" -PassThru
$null=$p.Handle
if(!$p.WaitForExit(90000)){$p.Kill();exit 15}
$p.WaitForExit()
if(!(Select-String -Path err.log -SimpleMatch 'Local conflict at blocked' -Quiet)){exit 16}
if($null -eq $p.ExitCode){exit 18}
if($p.ExitCode -ne 40){exit 19}
if((Get-Content inbox/blocked -Raw) -ne 'local' -or (Test-Path inbox/.private) -or (Get-Item inbox/empty).Length -ne 0){exit 17}
foreach($f in @('large','nested/note','batch/63','keep')){(Get-FileHash "inbox/$f").Hash}`)
        .then(output => output.toLowerCase().split(/\s+/))
      return { done, stop: () => {} }
    }
  }
}

async function exercise (cwd, receiver, result, requireLan = false) {
  const root = join(cwd, 'src')
  fs.mkdirSync(root)
  const put = (name, data) => fs.writeFileSync(join(root, name), data)
  const big = randomBytes(4 * 1024 * 1024)
  const pick = join(root, 'large')
  put('large', big)
  put('empty', '')
  put('keep', 'retain')
  put('.private', 'hidden')
  const sender = id(cwd)
  const server = spawn(exe, ['share', receiver.key, 'src', '--live'], { cwd, stdio: ['ignore', 'pipe', 'ignore'] })
  const closed = once(server, 'close')
  const queue = []
  let listening = false
  createInterface({ input: server.stdout }).on('line', line => {
    if (line === 'LISTENING') listening = true
    if (line.startsWith('OPEN ')) result.route = line.match(/route=(\w+)/)?.[1]
    const m = line.match(/^SYNC files=(\d+) skipped=(\d+) bytes=(\d+) index_bytes=(\d+) elapsed_ms=(\d+)$/)
    if (m) queue.push({ files: +m[1], bytes: +m[3], index: +m[4], ms: +m[5] })
  })
  const deadline = Date.now() + 85000
  let client, ended = false
  const wait = async ready => {
    while (!ready()) {
      check(!ended && server.exitCode == null && Date.now() < deadline, 'delivery')
      await sleep(2)
    }
  }
  const next = async () => { await wait(() => queue.length); return queue.shift() }
  try {
    result.stage = 'listen'
    await wait(() => listening)
    await sleep(1200)
    result.stage = 'initial copy'
    client = receiver.start(sender)
    client.done.then(() => { ended = true }, () => { ended = true })
    const initial = await next()
    check(initial.files === 3 && initial.bytes === big.length + 6, 'initial')
    result.initial_ms = initial.ms
    result.stage = 'block edit'
    const start = performance.now()
    const fd = fs.openSync(pick, 'r+')
    const offset = 1712345
    big.writeUInt32LE((big.readUInt32LE(offset) ^ 0xffffffff) >>> 0, offset)
    try { fs.writeSync(fd, big, offset, 4, offset) } finally { fs.closeSync(fd) }
    const edit = await next()
    result.edit_ms = Math.round(performance.now() - start)
    result.edit_bytes = edit.bytes
    result.index_bytes = edit.index
    check(edit.files === 1 && edit.bytes === 65536, 'block')
    result.stage = 'aligned append'
    fs.appendFileSync(pick, 'end')
    check((await next()).bytes === 3, 'append')
    result.stage = 'atomic save and nested files'
    fs.mkdirSync(join(root, '.stage'))
    put('.stage/note', 'one')
    fs.renameSync(join(root, '.stage'), join(root, 'nested'))
    await next()
    const times = []
    for (let i = 0; i < 7; i++) {
      const t = performance.now()
      put('.save', 'edit' + i)
      fs.renameSync(join(root, '.save'), join(root, 'nested/note'))
      check((await next()).bytes === 5, 'rename')
      times.push(Math.round(performance.now() - t))
    }
    result.save_ms = times
    result.save_median_ms = [...times].sort((a, b) => a - b)[3]
    result.stage = 'small files'
    fs.mkdirSync(join(root, '.batch'))
    for (let i = 0; i < 64; i++) put('.batch/' + i, 'data' + i)
    fs.renameSync(join(root, '.batch'), join(root, 'batch'))
    const batch = await next()
    check(batch.files === 64 && batch.bytes === 374, 'batch')
    result.batch_ms = batch.ms
    result.stage = 'retain deleted source and reject destination conflict'
    fs.unlinkSync(join(root, 'keep'))
    check((await next()).files === 0, 'retention')
    put('blocked', 'remote')
    await wait(() => ended)
    const actual = await client.done
    const expected = [hash(fs.readFileSync(pick)), hash('edit6'), hash('data63'), hash('retain')]
    check(JSON.stringify(actual) === JSON.stringify(expected), 'contents')
    if (requireLan) check(result.route === 'lan', 'LAN route required')
    result.conflict_protected = true
    delete result.stage
  } finally {
    server.kill()
    await closed
    if (client) {
      client.stop()
      await client.done.catch(() => {})
    }
  }
}
async function reverse (cwd, receiver, result, requireLan) {
  result.stage = 'remote nested save'
  const writer = receiver.reverse(id(cwd))
  writer.catch(() => {})
  await sleep(1800)
  const p = spawn(exe, ['sync', receiver.key, 'returned', '--live'], { cwd, stdio: ['ignore', 'pipe', 'ignore'] })
  const closed = once(p, 'close')
  createInterface({ input: p.stdout }).on('line', line => {
    if (line.startsWith('OPEN ')) result.return_route = line.match(/route=(\w+)/)?.[1]
  })
  try {
    const output = await writer
    const clock = output.match(/TIMER (\d{19}) (\d{19})/)
    const ms = clock ? Number(BigInt(clock[2]) - BigInt(clock[1])) / 1e6 : Number(output.match(/MS (\d+)/)?.[1])
    if (Number.isFinite(ms)) result.return_save_ms = Math.round(ms)
    check(fs.readFileSync(join(cwd, 'returned/nested/file'), 'utf8') === 'other', 'remote save')
    if (requireLan) check(result.return_route === 'lan', 'LAN route required')
    result.return_verified = true
    delete result.stage
  } finally {
    p.kill()
    await closed
  }
}

module.exports = { exercise, remoteReceiver, reverse }
if (require.main === module) {
  const cwd = fs.mkdtempSync(join(tmpdir(), 'portal-files-'))
  const destination = fs.mkdtempSync(join(tmpdir(), 'portal-inbox-'))
  const result = { mode: 'files', passed: false }
  exercise(cwd, localReceiver(destination), result).then(() => { result.passed = true }, e => {
    console.error(e.message.slice(0,120))
    process.exitCode = 1
  }).finally(() => {
    for (const dir of [cwd, destination]) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
    console.log(JSON.stringify(result))
  })
}
