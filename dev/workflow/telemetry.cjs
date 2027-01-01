#!/usr/bin/env node
'use strict';

// Live 2-peer integration test for `portal-telemetry top` (lazy on-demand OS
// & process inspection with p50/p95 CPU & RAM over Portal Autobase KV).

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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-telemetry-top-'));
const peerA = path.join(tmp, 'peer-a');
const peerB = path.join(tmp, 'peer-b');
fs.mkdirSync(peerA);
fs.mkdirSync(peerB);

let workerB = null;
try {
  // Act 1: Local top (CPU sort & MEM sort)
  const localTop = JSON.parse(run(TELEM, ['top', '--limit', '8', '--sort', 'mem', '--json', '--portal', PORTAL], peerA));
  assert(localTop.proc_total > 0, 'expected >0 OS processes');
  assert(localTop.procs.length > 0 && localTop.procs.length <= 8);
  assert(localTop.procs[0].pid > 0);
  if (localTop.procs.length >= 2) {
    assert(localTop.procs[0].rss_mb >= localTop.procs[1].rss_mb, 'expected descending RSS sort');
  }
  console.log(`PASS Act 1: local top returned ${localTop.procs.length}/${localTop.proc_total} procs (top RSS=${localTop.procs[0].name} ${localTop.procs[0].rss_mb}MB)`);

  // Act 2: Live 2-peer lazy remote `top` request/response over Portal KV
  run(PORTAL, ['init'], peerA);
  const pkA = run(PORTAL, ['id'], peerA).trim();
  const pkB = run(PORTAL, ['id'], peerB).trim();
  run(PORTAL, ['invite', pkB], peerA);
  run(PORTAL, ['join', pkA], peerB);
  run(PORTAL, ['watch', 'start'], peerA);
  run(PORTAL, ['watch', 'start'], peerB);

  waitFor(() => run(PORTAL, ['status'], peerB).includes('writer=true'), 20000, 'peer-b grant');

  // Start telemetry worker on peerB (publishes rolling feed + lazily answers top_req)
  workerB = spawn(TELEM, ['run', '--host', 'remote-b', '--interval', '2', '--portal', PORTAL], { cwd: peerB, stdio: 'ignore' });
  waitFor(() => run(PORTAL, ['ls', 'telemetry/remote-b/hw'], peerA).includes('remote-b'), 15000, 'peer-b hw synced');

  // Verify zero top_res keys exist before anyone asks (truly lazy!)
  const beforeRes = run(PORTAL, ['ls', 'telemetry/top_res/'], peerA).trim();
  assert.equal(beforeRes, '', 'expected zero top_res before lazy request');

  // Now lazily request remote-b's OS state + process list from peerA!
  const remoteTop = JSON.parse(
    run(TELEM, ['top', '--host', 'remote-b', '--limit', '10', '--sort', 'cpu', '--timeout', '15', '--json', '--portal', PORTAL], peerA)
  );
  assert.equal(remoteTop.host, 'remote-b');
  assert(remoteTop.proc_total > 0);
  assert(remoteTop.procs.length > 0 && remoteTop.procs.length <= 10);
  assert(remoteTop.samples_1h >= 1);
  console.log(`PASS Act 2: lazy remote top from remote-b delivered ${remoteTop.procs.length}/${remoteTop.proc_total} procs (cpu=${remoteTop.cpu_pct}% p95=${remoteTop.cpu_p95}%, mem=${remoteTop.mem_pct}% p95=${remoteTop.mem_p95}%)`);
  console.log('TELEMETRY-TEST OK (2/2 acts passed)');
} finally {
  if (workerB) {
    try { workerB.kill('SIGTERM'); } catch (_) {}
  }
  for (const dir of [peerA, peerB]) {
    try { run(PORTAL, ['watch', 'stop'], dir); } catch (_) {}
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}
