// No replication. Time one command through a pipe and back before sending the next.
const { spawn, execFileSync } = require('node:child_process')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { createInterface } = require('node:readline')
const { once } = require('node:events')
const assert = require('node:assert/strict')
const bare = require('bare-runtime')()
const { encodeCall, createFrameQueue } = require('../workflow/stdio_codec.cjs')
const portal = join(__dirname,'../..',process.platform === 'win32' ? 'portal.exe' : 'portal')
const engines = ['portal','autobase','hyperbee']
const count = 512
const key = i => 'item/' + String(i).padStart(4,'0')
const value = (i,pass) => (pass + '-' + i).padEnd(64,'x')

async function trial (engine, round) {
  const cwd = mkdtempSync(join(tmpdir(),'portal-kv-'))
  try {
    if (engine === 'portal') execFileSync(portal,['init'],{cwd,timeout:10000})
    async function worker (run) {
      const isPortal = engine === 'portal'
      const [bin,...args] = isPortal ? [portal,'watch','--stdio'] : [bare,join(__dirname,'kv-peer.js'),engine]
      const child = spawn(bin,args,{cwd,stdio:['pipe','pipe','inherit'],timeout:60000})
      const done = once(child,'close')
      const lines = isPortal ? createFrameQueue(child.stdout) : createInterface({input:child.stdout})[Symbol.asyncIterator]()
      let id = 0
      async function call (...args) {
        if (isPortal) child.stdin.write(encodeCall(++id,args))
        else child.stdin.write(JSON.stringify({id:++id,args})+'\n')
        for (;;) {
          const next = await lines.next()
          assert(!next.done,engine+' stopped before replying')
          const msg = isPortal ? next.value : JSON.parse(next.value)
          if (msg.kind !== 'reply') continue
          assert.equal(msg.id,id)
          assert.equal(msg.ok,true)
          return msg.result
        }
      }
      try { await run(call) } finally {
        child.stdin.end()
        const [code] = await done
        assert.equal(code,0,engine+' failed to close')
      }
    }
    const result = {engine,round,count}
    await worker(async call => {
      for (let i=0;i<16;i++) await call('put','warm/'+i,value(i,0))
      for (const action of ['insert','overwrite','read']) {
        const start = performance.now()
        for (let j=0;j<count;j++) {
          const i = (j * 317) % count
          if (action === 'read') assert.equal(await call('get',key(i)),value(i,2))
          else await call('put',key(i),value(i,action === 'insert' ? 1 : 2))
        }
        result[action+'_ms'] = +(performance.now()-start).toFixed(3)
      }
    })
    await worker(async call => {
      for (let i=0;i<count;i++) assert.equal(await call('get',key(i)),value(i,2))
    })
    console.log(JSON.stringify({...result,reopened:count}))
  } finally { rmSync(cwd,{recursive:true,force:true,maxRetries:3}) }
}

async function main () {
  for (let round=1;round<=engines.length;round++) {
    for (const engine of engines) await trial(engine,round)
    engines.push(engines.shift())
  }
}
main().catch(e => { console.error(e.message); process.exitCode=1 })
