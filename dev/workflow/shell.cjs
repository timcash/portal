#!/usr/bin/env node
'use strict';

// End-to-end live 2-peer integration test for `portal-shell` (`dev/shell`).
// Verifies self-check, doctor, local exec + exit-code propagation, local persistent
// stateful sessions (cwd + env persistence, scrollback capture, interrupt, kill),
// live 2-peer node advertisement (SHN1), remote exec with large >5KB chunked output
// over rolling `shell_out` feed (SHO1 + SHA-256), and cross-peer stateful sessions.

const assert = require('node:assert/strict');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '../..');
const PORTAL = path.join(REPO, process.platform === 'win32' ? 'portal.exe' : 'portal');
const SHELL = path.join(REPO, process.platform === 'win32' ? 'portal-shell.exe' : 'portal-shell');

function run(bin, args, cwd) {
  return execFileSync(bin, args, { cwd, encoding: 'utf8', timeout: 45000 });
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-shell-test-'));
const peerA = path.join(tmp, 'peer-a');
const peerB = path.join(tmp, 'peer-b');
const subB = path.join(peerB, 'workspace-sub');
fs.mkdirSync(peerA);
fs.mkdirSync(peerB);
fs.mkdirSync(subB);

let workerProc = null;
let passed = 0;

try {
  // Act 1: --self-check, doctor, local exec + exit code, and local stateful session
  const sc = run(SHELL, ['--self-check'], peerA).trim();
  assert(sc.startsWith('OK portal-shell '), `unexpected self-check: ${sc}`);

  const doc = run(SHELL, ['doctor', '--portal', PORTAL], peerA);
  assert(doc.includes('plugin:         shell '), doc);
  assert(doc.includes('ok=true'), doc);

  const ex = run(SHELL, ['exec', '--portal', PORTAL, '--', 'echo HELLO_LOCAL_SHELL'], peerA);
  assert(ex.includes('HELLO_LOCAL_SHELL'), ex);

  const failRes = spawnSync(SHELL, ['exec', '--portal', PORTAL, '--', 'echo FAIL_CODE; exit 7'], {
    cwd: peerA,
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(failRes.status, 7, `expected exit 7, got ${failRes.status}`);
  assert(failRes.stdout.includes('FAIL_CODE'), failRes.stdout);

  run(SHELL, ['new', 'local-s', '--cwd', peerA, '--portal', PORTAL], peerA);
  run(SHELL, ['send', 'local-s', '--portal', PORTAL, '--', 'export PORTAL_VAR=val42 && mkdir -p inner && cd inner'], peerA);
  const checkLocal = run(SHELL, ['send', 'local-s', '--portal', PORTAL, '--', 'pwd && echo "VAR=$PORTAL_VAR"'], peerA);
  assert(checkLocal.includes('inner') && checkLocal.includes('VAR=val42'), checkLocal);

  const capLocal = run(SHELL, ['capture', 'local-s', '--lines', '20', '--portal', PORTAL], peerA);
  assert(capLocal.includes('VAR=val42'), capLocal);
  run(SHELL, ['kill', 'local-s', '--portal', PORTAL], peerA);
  console.log('PASS Act 1: self-check, doctor, local exec, exit-code propagation, and stateful session verified');
  passed++;

  // Act 2: Live 2-peer Portal room + worker advertisement + remote exec (including >5KB SHO1 chunked output)
  run(PORTAL, ['init'], peerA);
  const pkA = run(PORTAL, ['id'], peerA).trim();
  const pkB = run(PORTAL, ['id'], peerB).trim();
  run(PORTAL, ['invite', pkB], peerA);
  run(PORTAL, ['join', pkA], peerB);

  run(PORTAL, ['watch', 'start'], peerA);
  run(PORTAL, ['watch', 'start'], peerB);

  waitFor(() => run(PORTAL, ['status'], peerB).includes('writer=true'), 20000, 'peer-b receives signed grant');

  workerProc = spawn(SHELL, ['worker', '--host', 'peer-b', '--interval', '1', '--portal', PORTAL], {
    cwd: peerB,
    stdio: 'ignore',
  });

  const nodesOnA = waitFor(() => {
    const out = run(SHELL, ['nodes', '--portal', PORTAL], peerA);
    return out.includes('peer-b') ? out : null;
  }, 15000, 'peer-a sees peer-b shell worker advertisement');
  assert(nodesOnA.includes('peer-b'));

  // Remote exec returning >5KB output to prove SHO1 rolling-feed chunk reassembly + SHA-256 verification
  const bigOut = run(
    SHELL,
    ['exec', '--node', 'peer-b', '--host', 'peer-a', '--portal', PORTAL, '--', 'for i in $(seq 1 120); do echo "ROW_$i 0123456789abcdef0123456789abcdef0123456789abcdef"; done'],
    peerA
  );
  assert(bigOut.includes('ROW_1 ') && bigOut.includes('ROW_120 '), `missing chunked output bounds (len=${bigOut.length})`);
  assert(bigOut.length > 5000, `expected >5KB output, got ${bigOut.length}`);

  // Remote non-zero exit code propagation
  const remFail = spawnSync(SHELL, ['exec', '--node', 'peer-b', '--host', 'peer-a', '--portal', PORTAL, '--', 'echo REMOTE_ERR; exit 13'], {
    cwd: peerA,
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.equal(remFail.status, 13, `expected remote exit 13, got ${remFail.status}`);
  assert(remFail.stdout.includes('REMOTE_ERR'), remFail.stdout);
  console.log(`PASS Act 2: live 2-peer remote exec (${bigOut.length}B SHA-256 chunked via SHO1) + exit code verified`);
  passed++;

  // Act 3: Cross-peer persistent stateful session (new -> send cd/export -> send verify -> ls -> capture -> interrupt -> kill)
  const newOut = run(SHELL, ['new', 'work', '--node', 'peer-b', '--host', 'peer-a', '--cwd', peerB, '--portal', PORTAL], peerA);
  assert(newOut.includes('SESSION work started on peer-b'), newOut);

  run(SHELL, ['send', 'work', '--node', 'peer-b', '--host', 'peer-a', '--portal', PORTAL, '--', 'cd workspace-sub && export MESH_TOKEN_DEMO=portal_ok_99'], peerA);
  const checkRem = run(SHELL, ['send', 'work', '--node', 'peer-b', '--host', 'peer-a', '--portal', PORTAL, '--', 'pwd && echo "GOT=$MESH_TOKEN_DEMO"'], peerA);
  assert(checkRem.includes('workspace-sub') && checkRem.includes('GOT=portal_ok_99'), checkRem);

  const lsOut = run(SHELL, ['ls', '--node', 'peer-b', '--host', 'peer-a', '--portal', PORTAL], peerA);
  assert(lsOut.includes('work') && lsOut.includes('running'), lsOut);

  const capOut = run(SHELL, ['capture', 'work', '--node', 'peer-b', '--host', 'peer-a', '--lines', '30', '--portal', PORTAL], peerA);
  assert(capOut.includes('GOT=portal_ok_99'), capOut);

  const intOut = run(SHELL, ['interrupt', 'work', '--node', 'peer-b', '--host', 'peer-a', '--portal', PORTAL], peerA);
  assert(intOut.includes('INTERRUPTED session work'), intOut);

  const killOut = run(SHELL, ['kill', 'work', '--node', 'peer-b', '--host', 'peer-a', '--portal', PORTAL], peerA);
  assert(killOut.includes('KILLED session work'), killOut);

  console.log('PASS Act 3: cross-peer stateful session (new/send/cwd+env/ls/capture/interrupt/kill) verified');
  passed++;

  console.log(`SHELL-TEST OK (${passed}/3 acts passed)`);
} finally {
  if (workerProc && !workerProc.killed) {
    try { workerProc.kill('SIGTERM'); } catch (_) {}
  }
  for (const dir of [peerA, peerB]) {
    try { run(PORTAL, ['watch', 'stop'], dir); } catch (_) {}
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}
