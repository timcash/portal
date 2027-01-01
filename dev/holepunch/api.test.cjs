// Exercise the shipping process boundary with built-in modules only.
const test = require('node:test')
const assert = require('node:assert/strict')
const { spawn, execFileSync } = require('node:child_process')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { once } = require('node:events')
const { frame, encodeCall, createFrameQueue } = require('../workflow/stdio_codec.cjs')
const exe = join(__dirname, '../..', process.platform === 'win32' ? 'portal.exe' : 'portal')

test('framed input, commit notifications, external writes and restart', { timeout: 15000 }, async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'portal-api-'))
  const cli = (...args) => execFileSync(exe, args, { cwd, timeout: 5000, encoding: 'utf8' }).trim()
  let p
  t.after(async () => {
    if (p && p.exitCode === null && !p.signalCode) {
      const ended = once(p, 'close')
      p.kill()
      await ended
    }
    rmSync(cwd, { recursive: true, force: true })
  })
  function start () {
    p = spawn(exe, ['watch', '--stdio'], { cwd, stdio: ['pipe', 'pipe', 'inherit'] })
    const stream = createFrameQueue(p.stdout)
    return async function next () {
      for (;;) {
        const row = await stream.next()
        assert.equal(row.done, false, 'unexpected EOF')
        const msg = row.value
        if (msg.kind !== 'status') return msg
      }
    }
  }
  async function stop () {
    const closed = once(p, 'close')
    p.stdin.end()
    assert.deepEqual(await closed, [0, null])
  }
  const line = (id, ...args) => encodeCall(id, args)
  cli('init')
  const read = start()
  // Valid PWC1 frame larger than one read chunk (9.5 KB batch), followed by bad frames.
  const bigBatch = ['batch']
  for (let i = 0; i < 40; i++) bigBatch.push('put', 'warm/' + i, 'x'.repeat(200))
  p.stdin.write(encodeCall(1, ['chat', 'first']))
  const chat = await read()
  assert.equal(chat.ok, true)
  const event = await read()
  assert.equal(event.id, chat.result)
  assert.equal(event.text, 'first')
  p.stdin.write(Buffer.concat([frame(Buffer.from('bad')), line(2, 'core'), line(3, 'get', '')]))
  for (const id of [0, 2, 3]) {
    const r = await read()
    assert.equal(r.ok, false)
    assert.equal(r.id, id)
  }
  p.stdin.write(Buffer.concat([line(4, 'batch', 'put', 'k', 'hidden', 'put', 'k', 'visible'), line(5, 'get', 'k')]))
  const batch = await read()
  const update = await read()
  assert.equal(update.kind, 'kv')
  assert.equal(update.value, 'visible')
  assert.equal(update.id, batch.result)
  assert.deepEqual(await read(), { kind: 'reply', ok: true, id: 5, result: 'visible' })
  cli('chat', 'external')
  assert.equal((await read()).text, 'external')
  await stop()
  assert.equal(cli('get', 'k'), 'visible')
  const again = start()
  p.stdin.write(line(6, 'get', 'k'))
  assert.deepEqual(await again(), { kind: 'reply', ok: true, id: 6, result: 'visible' })
  p.stdin.write(Buffer.concat([
    line(7, 'put', 'k', 'before'), line(8, 'chat', ''),
    line(9, 'put', 'k', 'after'), line(10, 'get', 'k')
  ]))
  const replies = []
  const values = []
  while (replies.length < 4) {
    const m = await again()
    if (m.kind === 'reply') replies.push(m)
    if (m.kind === 'kv') values.push(m.value)
  }
  assert.deepEqual(replies.map(r => [r.id, r.ok]), [[7, true], [8, false], [9, true], [10, true]])
  assert.equal(replies[3].result, 'after')
  assert.deepEqual(values, ['before', 'after'])
  p.stdin.write(Buffer.concat([
    line(11, 'batch', 'put', 'jobs/42/state', 'queued', 'put', 'jobs/42/assignee', 'worker', 'put', 'jobs/99/state', 'idle'),
    line(12, 'ls', 'jobs/42/'), line(13, 'range', 'jobs/42/a', 'jobs/42/z'), line(14, 'ls')
  ]))
  const scanReplies = []
  while (scanReplies.length < 4) {
    const m = await again()
    if (m.kind === 'reply') scanReplies.push(m)
  }
  assert.equal(scanReplies[0].ok, true)
  assert.equal(scanReplies[1].result, 'jobs/42/assignee\tworker\njobs/42/state\tqueued\n')
  assert.equal(scanReplies[2].result, 'jobs/42/assignee\tworker\njobs/42/state\tqueued\n')
  assert.equal(scanReplies[3].result, 'jobs/42/assignee\tworker\njobs/42/state\tqueued\njobs/99/state\tidle\nk\tafter\n')
  // Oversized frame header (>32768) returns error id=0 cleanly
  const badLen = Buffer.alloc(4)
  badLen.writeUInt32BE(40000, 0)
  p.stdin.write(badLen)
  const over = await again()
  assert.equal(over.ok, false)
  assert.equal(over.id, 0)
  assert.ok(bigBatch.length > 0)
  await stop()
  assert.equal(cli('get', 'k'), 'after')
})
