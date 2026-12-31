// Pool raw latencies, never the percentiles from individual trials.
const { readFileSync } = require('node:fs')
const check = (ok, msg) => { if (!ok) throw Error(msg) }
const positive = n => Number.isSafeInteger(n) && n > 0
const duration = n => Number.isSafeInteger(n) && n >= 0
const timings = a => Array.isArray(a) && a.length && a.every(duration)

function report (rows) {
  const targets = new Map()
  check(rows.length, 'No results')
  for (const row of rows) {
    const {target, round, engine, count, confirmed_ms, samples_ms, kv_samples_ms} = row
    check(typeof target === 'string' && /^[A-Za-z0-9_-]+$/.test(target) && positive(round), 'Invalid target or round')
    check(['portal','holepunch'].includes(engine), 'Expected portal and holepunch')
    check(positive(count) && positive(confirmed_ms) && timings(samples_ms) && timings(kv_samples_ms), 'Invalid or missing timing samples')
    if (!targets.has(target)) targets.set(target, new Map())
    const trials = targets.get(target)
    if (!trials.has(round)) trials.set(round, {})
    const pair = trials.get(round)
    check(!pair[engine], 'Duplicate trial for ' + target + ' round ' + round)
    pair[engine] = row
  }
  const lines = ['| Target | Engine | Rounds | Chat p50 / p95 ms | KV p50 / p95 ms | Confirmed messages/s |',
    '|---|---|---:|---:|---:|---:|']
  for (const [target, trials] of targets) {
    const pairs = [...trials.values()]
    check(pairs.every(p => p.portal && p.holepunch), 'Incomplete pair for ' + target)
    const workload = r => [r.count, r.samples_ms.length, r.kv_samples_ms.length].join('/')
    check(pairs.every(p => Object.values(p).every(r => workload(r) === workload(pairs[0].portal))), 'Mixed workloads for ' + target)
    for (const engine of ['portal', 'holepunch']) {
      const group = pairs.map(p => p[engine])
      const latency = k => {
        const a = group.flatMap(r => r[k]).sort((a,b) => a-b)
        return [50,95].map(p => a[Math.ceil(p * a.length / 100) - 1]).join(' / ')
      }
      const total = k => group.reduce((sum,r) => sum + r[k], 0)
      const rate = Math.round(total('count') * 1000 / total('confirmed_ms'))
      lines.push('| ' + [target, engine, group.length, latency('samples_ms'), latency('kv_samples_ms'), rate].join(' | ') + ' |')
    }
  }
  return lines.join('\n')
}

if (require.main === module) {
  try {
    const files = process.argv.slice(2)
    check(files.length, 'Pass one or more compare --json files')
    console.log(report(files.flatMap(f => readFileSync(f,'utf8').split(/\r?\n/).filter(Boolean).map(s => JSON.parse(s)))))
  } catch (e) {
    console.error('FAIL', e instanceof SyntaxError ? 'Invalid JSON line' : e.message)
    process.exitCode = 1
  }
}
module.exports = report
