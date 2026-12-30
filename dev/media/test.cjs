// FFmpeg is a lab signal source and independent decoder, never a runtime dependency.
const { spawn, execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { mkdtempSync, mkdirSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const { once } = require('node:events')
const { setTimeout: sleep } = require('node:timers/promises')
const exe = resolve('portal-media')
const check = (ok, stage) => { if (!ok) throw Error(stage) }
const id = cwd => execFileSync(exe, ['id'], { cwd, timeout: 10000, encoding: 'utf8' }).trim()
const hash = b => createHash('sha256').update(b).digest('hex')
const checked = process.env.PORTAL_MEDIA_MODE === 'checked'
const modeFlags = checked ? ['--checked'] : []
const encoder = process.env.PORTAL_MEDIA_ENCODER || 'libx264'
check(['libx264', 'h264_videotoolbox'].includes(encoder), 'unsupported encoder')
const flags = encoder === 'libx264'
  ? ['-preset', 'veryfast', '-tune', 'zerolatency']
  : ['-allow_sw', '0', '-realtime', '1', '-bf', '0']
const sourceArgs = [
  '-nostdin', '-v', 'error', '-re', '-readrate_initial_burst', '0.01', '-readrate_catchup', '1', '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=30',
  '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '4',
  '-c:v', encoder, ...flags, '-g', checked ? '30' : '1',
  '-pix_fmt', 'yuv420p', '-b:v', checked ? '3M' : '5M', '-c:a', 'libopus', '-b:a', '64k',
  '-omit_video_pes_length', '0', '-pes_payload_size', '0', '-mpegts_flags', '+pat_pmt_at_frames',
  '-muxdelay', '0', '-f', 'mpegts', 'pipe:1'
]
function decode (input) {
  const decoded = execFileSync('ffmpeg', ['-nostdin', ...(checked ? ['-xerror'] : []), '-v', 'fatal', '-i', 'pipe:0',
    '-map', '0:v', '-map', '0:a', '-f', 'framehash', 'pipe:1'], { input, encoding: 'utf8', timeout: 15000 })
  const frames = (decoded.match(/^0,/gm) || []).length
  const audio = (decoded.match(/^1,/gm) || []).length
  check(checked ? frames === 120 && audio > 180 : frames >= 90 && audio >= 100, 'decode')
  return { video_frames: frames, audio_frames: audio }
}
async function trial (cwd, peerKey, result, remote) {
  result.policy = checked ? 'checked' : 'latest'
  result.encoder = encoder
  const children = []
  const senderKey = id(cwd)
  const start = (cmd, args, dir) => {
    const child = spawn(cmd, args, { cwd: dir, timeout: 80000 })
    children.push(child)
    child.log = ''
    child.stderr.on('data', b => { child.log += b })
    child.stdin.on('error', () => {})
    child.done = once(child, 'close').then(([rc]) => rc, () => -1)
    return child
  }
  const received = [], sent = []
  let remoteDone, remoteError, client, first, began
  try {
    const sender = start(exe, ['send', peerKey, ...modeFlags], cwd)
    const until = async pattern => {
      const end = Date.now() + 45000
      while (!pattern.test(sender.log)) {
        if (remoteError) throw remoteError
        check(sender.exitCode == null && (!client || client.exitCode == null) && Date.now() < end, 'peer setup')
        await sleep(4)
      }
    }
    result.stage = 'listen'
    await until(/LISTENING/)
    await sleep(1200)
    result.stage = 'mutual authentication'
    if (remote) {
      remoteDone = remote(senderKey, checked)
      remoteDone.catch(e => { remoteError = e })
    } else {
      client = start(exe, ['recv', senderKey, ...modeFlags], join(cwd, 'receiver'))
      client.stdout.on('data', b => { first ??= performance.now(); received.push(b) })
    }
    await until(/QUIC authenticated/)
    result.route = sender.log.match(/route=(\w+)/)?.[1]
    result.stage = 'real-time media'
    began = performance.now()
    const codec = start('ffmpeg', sourceArgs, cwd)
    codec.stdout.on('data', b => sent.push(b))
    codec.stdout.pipe(sender.stdin)
    check(await codec.done === 0, 'encoder')
    check(await sender.done === 0, 'send')
    result.elapsed_ms = Math.round(performance.now() - began)
    if (!checked) {
      result.stage = 'latest playback'
      const stats = sender.log.match(/LATEST bytes=(\d+) datagrams=(\d+) video=(\d+) audio=(\d+) superseded=(\d+) rtt_us=(\d+)/)
      check(stats, 'latest stats')
      result.bytes = Number(stats[1])
      result.datagrams = Number(stats[2])
      result.sent_video = Number(stats[3])
      result.sent_audio = Number(stats[4])
      result.replaced_source = Number(stats[5])
      result.rtt_ms = Number(stats[6]) / 1000
      let report
      if (remote) report = await remoteDone
      else {
        check(await client.done === 0, 'receive')
        result.first_output_ms = Math.round(first - began)
        check(first - began < 3500, 'no live output')
        report = client.log
        Object.assign(result, decode(Buffer.concat(received)))
      }
      const played = report.match(/PLAYED video=(\d+) audio=(\d+) incomplete=(\d+) superseded=(\d+)/)
      check(played, 'playback stats')
      result.output_video = Number(played[1])
      result.output_audio = Number(played[2])
      result.incomplete = Number(played[3])
      result.replaced_sink = Number(played[4])
      check(result.output_video >= 90 && result.output_audio >= 100, 'latest delivery')
      delete result.stage
      return
    }
    const stats = sender.log.match(/SENT bytes=(\d+) datagrams=(\d+) received=(\d+) rtt_us=(\d+)/)
    check(stats, 'transport stats')
    result.bytes = Number(stats[1])
    result.datagrams = Number(stats[2])
    result.parity = Math.ceil(result.datagrams / 8)
    result.repaired = Number(sender.log.match(/repaired=(\d+)/)?.[1])
    result.missing = result.datagrams - Number(stats[3])
    result.rtt_ms = Number(stats[4]) / 1000
    const expected = Buffer.concat(sent)
    result.stage = 'verify'
    if (remote) {
      const report = await remoteDone
      check(report.trim().split(/\s+/).pop() === hash(expected), 'remote digest')
      result.hash_match = true
      Object.assign(result, decode(expected))
    } else {
      check(await client.done === 0, 'recv')
      const data = Buffer.concat(received)
      result.first_output_ms = Math.round(first - began)
      check(first - began < 3500, 'no live output')
      check(data.equals(expected), 'media mismatch')
      result.hash_match = true
      Object.assign(result, decode(data))
    }
    check(result.bytes === expected.length && result.missing === 0 && result.datagrams > 0, 'incomplete')
    delete result.stage
  } finally {
    for (const child of children) if (child.exitCode == null) child.kill()
    await Promise.all(children.map(child => child.done))
    if (remoteDone) await remoteDone.catch(() => {})
  }
}
module.exports = { trial }
if (require.main === module) {
  const cwd = mkdtempSync(join(tmpdir(), 'portal-media-'))
  mkdirSync(join(cwd, 'receiver'))
  const result = { mode: 'media', passed: false }
  trial(cwd, id(join(cwd, 'receiver')), result).then(() => { result.passed = true }, () => {
    process.exitCode = 1
  }).finally(() => {
    rmSync(cwd, { recursive: true, force: true })
    console.log(JSON.stringify(result))
  })
}
