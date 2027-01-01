#!/usr/bin/env node
'use strict';

// Live 2-peer integration test for compact binary Portal telemetry (TS1/THW1/TQ1/TR1/TTQ1/TTR1):
//   Act 1: Local --self-check & per-process GPU top
//   Act 2: Live 2-peer binary THW1/TS1 sync + lazy binary TTQ1/TTR1 remote top (0 KV writes, 0 JSON)
//   Act 3: Live 2-peer smart pruned binary mesh queries (--bottom/--top/--sum, 0 KV writes)

const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '../..');
const PORTAL = path.join(REPO, process.platform === 'win32' ? 'portal.exe' : 'portal');
const TELEM = path.join(REPO, process.platform === 'win32' ? 'portal-telemetry.exe' : 'portal-telemetry');

function run(bin, args, cwd) {
  return execFileSync(bin, args, { cwd, encoding: 'utf8', timeout: 30000 });
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function waitFor(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = fn();
      if (res) return res;
    } catch (_) {}
    sleep(250);
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-telemetry-bin-'));
const peerA = path.join(tmp, 'peer-a');
const peerB = path.join(tmp, 'peer-b');
fs.mkdirSync(peerA);
fs.mkdirSync(peerB);

let workerB = null;
try {
  // Act 1: Local binary self-check & local top (--sort gpu)
  const sc = run(TELEM, ['--self-check'], peerA).trim();
  assert(sc.includes('OK portal-telemetry') && sc.includes('ts1=') && sc.includes('thw1='), `unexpected self-check: ${sc}`);
  const localTop = run(TELEM, ['top', '--limit', '8', '--sort', 'gpu', '--portal', PORTAL], peerA);
  assert(localTop.includes('TOP ') && localTop.includes('GPU%') && localTop.includes('VRAM'), 'expected GPU top columns');
  console.log(`PASS Act 1: ${sc}`);

  // Act 2: Live 2-peer binary THW1/TS1 sync + lazy binary TTQ1/TTR1 remote top (0 KV writes)
  run(PORTAL, ['init'], peerA);
  const pkA = run(PORTAL, ['id'], peerA).trim();
  const pkB = run(PORTAL, ['id'], peerB).trim();
  run(PORTAL, ['invite', pkB], peerA);
  run(PORTAL, ['join', pkA], peerB);
  run(PORTAL, ['watch', 'start'], peerA);
  run(PORTAL, ['watch', 'start'], peerB);

  waitFor(() => run(PORTAL, ['status'], peerB).includes('writer=true'), 20000, 'peer-b grant');

  workerB = spawn(TELEM, ['run', '--host', 'remote-b', '--interval', '2', '--portal', PORTAL], { cwd: peerB, stdio: 'ignore' });
  const hwVal = waitFor(() => {
    const out = run(PORTAL, ['ls', 'telemetry/remote-b/hw'], peerA).trim();
    return out.includes('telemetry/remote-b/hw') ? out : '';
  }, 15000, 'peer-b binary THW1 synced');
  // Confirm KV value is compact binary THW1 (magic 54485731), NOT JSON ('{')!
  const hwHex = hwVal.split('\t')[1] || '';
  assert(hwHex.startsWith('54485731'), `expected binary THW1 hex, got: ${hwHex.slice(0, 24)}`);
  assert(!hwHex.includes('{'), 'expected zero JSON in telemetry KV');

  // Confirm binary TS1 sample replicated over rolling feed
  const feedHex = waitFor(() => {
    const out = run(PORTAL, ['feed', 'read', 'telemetry', '--since', '60', '--hex'], peerA).trim();
    return out.includes('54533100') ? out : '';
  }, 15000, 'peer-b binary TS1 feed replicated');
  assert(feedHex.includes('54533100'), 'expected binary TS1 magic in rolling feed');

  // Capture Autobase event count before running lazy top + smart queries (must stay 0 growth!)
  const eventsBefore = run(PORTAL, ['status'], peerA);
  const remoteTop = run(TELEM, ['top', '--host', 'remote-b', '--limit', '8', '--sort', 'gpu', '--timeout', '12', '--portal', PORTAL], peerA);
  assert(remoteTop.includes('TOP remote-b'), `expected remote-b top, got:\n${remoteTop}`);
  assert(remoteTop.includes('GPU%') && remoteTop.includes('sort=gpu'), 'expected GPU sort on remote-b');
  console.log(`PASS Act 2: binary THW1 (${hwHex.length / 2}B) + TS1 synced; lazy binary TTQ1/TTR1 top answered from remote-b`);

  // Act 3: Live 2-peer smart pruned binary mesh queries (TQ1/TR1 over ephemeral telemetry-q feed)
  const qCpu = run(TELEM, ['query', '--top', '2', 'cpu_pct', '--agg', 'p95', '--window', '1h', '--timeout', '4', '--portal', PORTAL], peerA);
  assert(qCpu.includes('PORTAL QUERY top 2 cpu_pct (agg=p95') && qCpu.includes('remote-b'), `expected remote-b in top cpu query:\n${qCpu}`);
  assert(qCpu.includes('binary TQ1/TR1, 0 KV writes'), 'expected binary TQ1/TR1 efficiency line');

  const qGpu = run(TELEM, ['query', '--bottom', '2', 'gpu_pct', '--agg', 'avg', '--window', '1h', '--timeout', '4', '--portal', PORTAL], peerA);
  assert(qGpu.includes('PORTAL QUERY bottom 2 gpu_pct'), `expected bottom gpu query:\n${qGpu}`);

  const qSum = run(TELEM, ['query', '--sum', 'mem_used_mb', '--agg', 'now', '--window', '5m', '--timeout', '4', '--portal', PORTAL], peerA);
  assert(qSum.includes('SUM = ') && qSum.includes('MB'), `expected fleet memory sum:\n${qSum}`);

  // Confirm ZERO permanent Autobase KV events were added by top + 3 smart queries!
  const eventsAfter = run(PORTAL, ['status'], peerA);
  assert.equal(eventsAfter, eventsBefore, `expected 0 KV log growth from top & queries!\nbefore: ${eventsBefore}\nafter: ${eventsAfter}`);
  console.log(`PASS Act 3: smart binary TQ1/TR1 queries (--top cpu p95, --bottom gpu, --sum mem) verified with 0 KV growth`);
  console.log('TELEMETRY-TEST OK (3/3 acts passed)');
} finally {
  if (workerB) {
    try { workerB.kill('SIGTERM'); } catch (_) {}
  }
  for (const dir of [peerA, peerB]) {
    try { run(PORTAL, ['watch', 'stop'], dir); } catch (_) {}
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}
