// A local Bare responder for the same sequential pipe requests as Portal.
const process = require('bare-process')
const Corestore = require('corestore')
const Autobase = require('autobase')
const Hyperbee = require('hyperbee')
const open = core => new Hyperbee(core, {keyEncoding:'utf-8', valueEncoding:'utf-8'})

async function main () {
  const store = new Corestore('./store')
  await store.ready()
  const base = process.argv[2] === 'autobase' ? new Autobase(store, null, {
    valueEncoding:'json', open: view => open(view.get('kv')),
    async apply (nodes, db) {
      for (const {value} of nodes) if (value) await db.put(value.key, value.text)
    }
  }) : null
  if (base) await base.ready()
  const db = base ? base.view : open(store.get({name:'kv'}))
  await db.ready()
  async function handle ({id,args:[op,key,text]}) {
    let result
    if (op === 'get') result = (await db.get(key))?.value
    else if (op === 'put') {
      if (base) await base.append({key,text})
      else await db.put(key,text)
    } else throw Error('Unexpected command')
    process.stdout.write(JSON.stringify({kind:'reply',id,ok:true,result}) + '\n')
  }
  let input = ''
  let work = Promise.resolve()
  process.stdin.on('data', chunk => {
    input += chunk.toString()
    for (let i; (i = input.indexOf('\n')) >= 0;) {
      const line = input.slice(0,i)
      input = input.slice(i+1)
      work = work.then(() => handle(JSON.parse(line)))
    }
  })
  process.stdin.on('end', async () => {
    await work
    if (base) await base.close()
    else await db.close()
    await store.close()
  })
}
main().catch(e => { console.error(e.message); process.exit(1) })
