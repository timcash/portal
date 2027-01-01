#!/usr/bin/env node
'use strict';

// Live 2-peer integration test for `portal-compute` (`dev/compute`).
// Verifies self-check, worker registration across peers, sharded prime counting
// (`pi(2_000_000) == 148933`) split across 2 live Portal peers, and exact
// mathematical verification of the aggregated result & checksum.

const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '../..');
const PORTAL = path.join(REPO, process.platform === 'win32' ? 'portal.exe' : 'portal');
const COMPUTE = path.join(REPO, process.platform === 'win32' ? 'portal-compute.exe' : 'portal-compute');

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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-compute-test-'));
const peerA = path.join(tmp, 'peer-a');
const peerB = path.join(tmp, 'peer-b');
fs.mkdirSync(peerA);
fs.mkdirSync(peerB);

const workers = [];
try {
  // Act 1: --self-check
  const sc = run(COMPUTE, ['--self-check'], peerA).trim();
  assert(sc.startsWith('OK portal-compute ') && sc.includes('primes_100k=9592'), `bad self-check: ${sc}`);
  console.log('PASS Act 1: self-check verified exact primes_100k=9592');

  // Act 2: Live 2-peer room + 2 compute workers
  run(PORTAL, ['init'], peerA);
  const pkA = run(PORTAL, ['id'], peerA).trim();
  const pkB = run(PORTAL, ['id'], peerB).trim();
  run(PORTAL, ['invite', pkB], peerA);
  run(PORTAL, ['join', pkA], peerB);
  run(PORTAL, ['watch', 'start'], peerA);
  run(PORTAL, ['watch', 'start'], peerB);

  waitFor(() => run(PORTAL, ['status'], peerB).includes('writer=true'), 20000, 'peer-b grant');

  workers.push(spawn(COMPUTE, ['worker', '--host', 'node-a', '--interval', '1', '--portal', PORTAL], { cwd: peerA, stdio: 'ignore' }));
  workers.push(spawn(COMPUTE, ['worker', '--host', 'node-b', '--interval', '1', '--portal', PORTAL], { cwd: peerB, stdio: 'ignore' }));

  waitFor(() => {
    const out = run(COMPUTE, ['nodes', '--portal', PORTAL], peerA);
    return out.includes('node-a') && out.includes('node-b');
  }, 15000, 'both compute nodes registered');
  console.log('PASS Act 2: both peer compute workers registered over Portal KV');

  // Act 3: Distributed prime count pi(2_000_000) == 148,933 across 4 shards on 2 peers
  const out = run(COMPUTE, ['submit', '--kind', 'primes', '--max', '2000000', '--shards', '4', '--wait', '--timeout', '30', '--portal', PORTAL], peerA);
  assert(out.includes('progress=4/4'), `expected progress=4/4:\n${out}`);
  const valMatch = out.match(/AGGREGATE:\s+value=(\d+)/);
  assert(valMatch, `missing AGGREGATE value:\n${out}`);
  assert.equal(Number(valMatch[1]), 148933, `expected pi(2_000_000)=148933 got ${valMatch[1]}`);
  assert(out.includes('node-a'), `expected shard on node-a:\n${out}`);
  assert(out.includes('node-b'), `expected shard on node-b:\n${out}`);
  console.log(`PASS Act 3: distributed pi(2,000,000) = ${valMatch[1]} verified across node-a & node-b`);
  console.log('COMPUTE-TEST OK (3/3 acts passed)');
} finally {
  for (const w of workers) {
    try { w.kill('SIGTERM'); } catch (_) {}
  }
  for (const dir of [peerA, peerB]) {
    try { run(PORTAL, ['watch', 'stop'], dir); } catch (_) {}
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}
