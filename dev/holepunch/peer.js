// This peer runs in Bare. Its stdin/stdout carry only local application
// requests and observations. All peer data crosses a Hyperswarm connection.
const process = require('bare-process')
const { Buffer } = require('bare-buffer')
const Corestore = require('corestore')
const Hyperswarm = require('hyperswarm')
const Autobase = require('autobase')
const Hyperbee = require('hyperbee')
const send = row => process.stdout.write(JSON.stringify(row) + '\n')
const hex = key => key.toString('hex')
const key = text => Buffer.from(text, 'hex')

async function main () {
  const [, , role, noise, writer] = process.argv
  const store = new Corestore('./store')
  await store.ready()
  const pair = await store.createKeyPair('comparison')
  const local = await Autobase.getLocalKey(store)
  if (role === 'init') {
    send({ noise: hex(pair.publicKey), writer: hex(local) })
    return store.close()
  }

  const owner = role === 'serve' ? hex(local) : writer
  const base = new Autobase(store, role === 'serve' ? null : key(writer), {
    valueEncoding: 'json',
    open: store => new Hyperbee(store.get('events'), { keyEncoding: 'utf-8', valueEncoding: 'json' }),
    async apply (nodes, db, host) {
      for (const { value, from } of nodes) {
        if (!value) continue
        if (value.grant) {
          if (hex(from.key) === owner) await host.addWriter(key(value.grant), { indexer: false })
        } else {
          const name = value.kv ? 'state' : 'chat/' + value.text
          await db.put(name, { text: value.text, writer: hex(from.key) })
        }
      }
    }
  })
  await base.ready()
  if (hex(base.local.key) !== hex(local) || hex(base.key) !== owner) throw Error('Unexpected writer')
  if (role === 'serve') await base.append({ grant: writer })
  const swarm = new Hyperswarm({ keyPair: pair, firewall: pk => hex(pk) !== noise })
  let connected = false
  let ready = false
  let cursor = 1
  let drain = Promise.resolve()
  function update () {
    if (!ready && connected && base.writable) {
      ready = true
      send({ ready: true })
    }
    // This scenario has one writer at a time, including the burst. Read
    // actual materialized KV entries, never an uncommitted apply callback.
    drain = drain.then(async () => {
      const end = base.view.version
      const changes = []
      while (cursor < end) {
        const row = await base.view.getBySeq(cursor++)

        if (row.value.writer !== writer) continue
        if (row.key === 'state') {
          const entry = await base.view.get('state')
          send({ state: entry.value.text })
        } else changes.push(row.value.text)
      }
      if (changes.length) send({ events: changes })
    })
  }
  base.on('update', update)
  swarm.on('connection', socket => {
    if (hex(socket.remotePublicKey) !== noise) return socket.destroy()
    store.replicate(socket)
    connected = true
    update()
  })
  if (role === 'serve') await swarm.listen()
  else swarm.joinPeer(key(noise))

  let queue = Promise.resolve()
  let input = ''
  process.stdin.on('data', chunk => {
    input += chunk.toString()
    while (input.includes('\n')) {
      const i = input.indexOf('\n')
      const request = JSON.parse(input.slice(0, i))
      input = input.slice(i + 1)
      queue = queue.then(async () => {
        await base.append(request)
        send({ stored: request.text })
      })
    }
  })
  process.stdin.on('end', async () => {
    await queue
    await swarm.destroy()
    await drain
    await base.close()
    await store.close()
    process.exit(0)
  })
}
main().catch(err => { console.error(err.message); process.exit(1) })
