# Developing Portal

[Overview](../README.md) · [User guide](guide.md) · [Workflows & matrix](workflows.md) · [Test results](benchmarks.md) · [Native dependencies](../NATIVE.md)

The repository has two entry points. [`portal`](../src/main.blood) is the host program. [`portal-dev`](../portal-dev) runs builds, tests and comparisons from a checkout.

[Build](#build-from-source) · [Development loop](#development-loop) · [Real peers](#checkpoint-tests-on-real-peers) · [Storage](#storage-performance) · [Live tests](#system-tests-and-performance) · [Holepunch comparison](#compare-portal-with-holepunch)

## Build from source

Install [Blood 0.0.30](https://github.com/anomalyco/blood/releases/tag/v0.0.30) with its native toolchain. Both the host and developer packages pin this version (`package.blood` uses Blood 0.0.29+ per-target `Ffi.links`). With an existing Blood installation, run `blood toolchain install 0.0.30` once and verify `blood --version` from the checkout. Use Apple Clang 17+ on macOS arm64, Clang 18+ on Linux arm64, and Clang 16+ on Linux x64. On Windows, use Git Bash with Blood, LLVM and the Windows SDK available.

```sh
git clone https://github.com/timcash/portal.git
cd portal
./portal-dev setup
./portal-dev verify
./portal --help
```

| Developer command | Purpose |
|---|---|
| `./portal-dev setup` | Verify and unpack the platform SDK into `vendor/` once |
| `./portal-dev test` | Run release tests for the host and test driver |
| `./portal-dev check` | Run the compiler checks and lint |
| `./portal-dev build` | Compile the local host executable |
| `./portal-dev api-test` | Exercise the real piped API with Node.js 22+ and no npm dependencies |
| `./portal-dev compare` | Compare application round trips and confirmed throughput with the upstream Holepunch stack |
| `./portal-dev metal-test --list` | Show supported live Dialtone peers without starting a trial |
| `./portal-dev media-build` | Build the optional [QUIC media executable](media.md) (`portal-media`) |
| `./portal-dev media-test` | Stream live H.264 and Opus, compare bytes and verify decoding |
| `./portal-dev telemetry-build` / `telemetry-test` | Build & test `portal-telemetry` (1 h rolling metrics, hardware/USB/GPU inventory, lazy `portal top`) |
| `./portal-dev agent-build` / `agent-test` | Build & test `portal-agent` (distributed AI coding agents with zero-secret credential wrapping) |
| `./portal-dev compute-build` / `compute-test` | Build & test `portal-compute` (distributed `primes`, `pi`, and `hash` workers over Portal KV) |
| `./portal-dev markdown-build` / `markdown-test` | Build & test `portal-markdown` (Fugue CRDT `arXiv:2305.00583` collaborative Markdown editing & live `.md` sync) |
| `./portal-dev screen-build` / `screen-test` | Build & test `portal-screen` (cross-platform click/type/hotkey, region screenshots, native OCR, app focus, window tiling/arrangement, MP4 recording & live QUIC desktop streaming) |
| `./portal-dev shell-build` / `shell-test` | Build & test `portal-shell` (remote `exec` and persistent stateful shell sessions `new`/`send`/`capture`/`ls`/`interrupt`/`kill` across any peers in a Portal room) |
| `./portal-dev plugin-test` | Run the 8-act KV-only plugin test suite (room defaults, per-host desired state, A/B swap, rollback, signatures, logs) |
| `./portal-dev logs-test` | Test built-in `portal logs` (secret redaction, rolling-feed replication, 0 KV growth, live `tail`) |
| `./portal-dev feed-test` | Test rolling sparse signed feeds (30 s hot tail, lazy backfill, chunk pruning, dynamic cadence) |
| `./portal-dev file-test` | Exercise OS file events, block reuse and verified writes between two temporary folders |
| `./portal-dev workflow-test` | Run the end-to-end 6-act [Planner → Worker → Audit storyline](workflows.md) locally or against a remote `#metal` peer |
| `./portal-dev fleet-test` | Join all online `#metal` hosts into one shared multiwriter KV room, write concurrently + offline, and audit identical `VIEW` hashes |
| `./portal-dev scale-test` | Spawn 4–64 live `portal watch --stdio` peers locally to test Chord overlay formation, concurrent KV convergence, owner-offline resilience, and RSS |
| `./portal-dev video` | Generate and render Bloodshot overview/explainer videos (`wide`, `square`, `tall`, `explain`, or `all`) plus contact sheets and QA (see [docs/video.md](video.md)) |
| `./portal-dev storage-test` | Measure local write speed, reopen 8,192 records, test recovery and migrate a legacy room |
| `./portal-dev verify` | Run tests, checks, build, CLI smoke test and offline system test |
| `./portal-dev system-test` | Exercise the release binary with concurrent writers and a live KV reader |
| `./portal-dev system-test --live` | Also test discovery, replication, disconnects and end-to-end delivery |

To build directly after setup, run `blood build --release -o portal` (Windows output `portal.exe`). The developer CLI stays in the repository.

Start in [main.blood](../src/main.blood) to change the message format or session loop. [native.blood](../src/native.blood) handles callbacks and bounded buffers. The [folder code](../src/folder.blood) handles scanning and conflict checks. The [transfer protocol](../src/sync.blood) uses the same pinned stream. Update [folder_tests.blood](../src/folder_tests.blood) and [wire_tests.blood](../src/wire_tests.blood) alongside the protocol. See [native builds and licenses](../NATIVE.md) for the pinned libraries and relinking instructions.


## Development loop

1. Reproduce the behavior in a temporary room. Add a Blood regression test next to the feature or a process-level scenario in [the test driver](../dev/src/main.blood).
2. Run `./portal-dev verify` for every change. For changes to the pipe protocol, run `./portal-dev api-test` too.
3. Exercise the affected behavior. Use [storage tests](#storage-performance) for journal changes and [live tests](#system-tests-and-performance) for discovery and replication. Compare against a baseline with the same message count and hardware.
4. For a cross-platform change, build matching host binaries and run the [remote trials](#checkpoint-tests-on-real-peers). Keep the JSON Lines output and check the exit status. Record timeouts and retries alongside the passing results.

The SDK installed by `setup` predates the [HyperDHT callback lifetime fix](../NATIVE.md#hyperdht-callback-lifetime). Apply that patch and relink the native archive to reproduce the network test builds. The patch does not change the protocol.

## Live filesystem tests

```sh
./portal-dev file-test
./portal-dev file-test --node steamdeck-2 --require-lan
./portal-dev file-test --node jetson-9 --node vm-us
./portal-dev file-test --node legion-metal --legion-main
```

Run with Node.js 22+ and network access. The local command runs two real processes with disposable identities. Remote trials use the same staging and cleanup as the [real-peer tests](#checkpoint-tests-on-real-peers) below. Rebuild matching remote binaries first. Each remote trial also reverses the roles on a separate folder to test the remote filesystem watcher. `--require-lan` checks the local route for both connections.

The [driver](../dev/files/test.cjs) checks a four-byte in-place edit in 4 MiB, a block-aligned append, nested atomic saves, a 64-file burst, retained deletions, hidden and empty files, destination conflicts and final content hashes. `save_ms` times seven individual saves from the local write through the receiver acknowledgment. `initial_ms` and `batch_ms` start at the sender scan. `return_save_ms` is a coarse check of a remote same-length edit, including up to one 50 ms polling interval.

Follow the code from [filesystem notifications](../src/file_watch.blood) through [fingerprints and index deltas](../src/file_index.blood), [block requests and publication](../src/file_stream.blood) and [the live session](../src/file_live.blood). Add protocol regression cases in [file_tests.blood](../src/file_tests.blood).

## Checkpoint tests on real peers

Run from Rosie with an existing Dialtone session. The [network test driver](../dev/metal/test.cjs) uses Node.js 22+ built-ins locally. Remote hosts need Dialtone and their standard shell tools. The CLI builds the local executable and stages matching prebuilt host binaries from `dev/metal/bin` or `--bin-dir DIR`. Use `portal-x64` and `portal-arm` for Linux x86-64 and AArch64 and `portal.exe` for Windows x64. Build those binaries from the same revision with the [native dependency patch](../NATIVE.md) before testing a new release. These artifacts are ignored by Git.

```sh
./portal-dev metal-test --list
./portal-dev metal-test --node vm-us --node jetson-9
./portal-dev metal-test --node steamdeck-2 --require-lan
./portal-dev metal-test --storage-only --legion-main
./portal-dev metal-test --node cell001-debug-1 --owner vm-us
./portal-dev metal-test --legion-main --jobs 3 --owner-for cell001-debug-1=jetson-9 > network.jsonl
```

The driver checks the probe in `~/.dialtone-metal` and selects online names from the explicit platform list in the driver. No new peer is automatically trusted. Repeat `--node` for strict selection. A requested offline target fails the command. On Rosie, `--legion-main` explicitly selects the existing authorized `legion` alias on the main channel for the same Windows workstation. Other peers stay on metal. The driver never joins a channel, requests privileges or restarts Dialtone.

A two-peer trial records the initial and return paths in `routes`. Each observation comes from both workers while the connection is open. Use `--require-lan` with explicit `--node` targets on the local subnet. It fails unless **both endpoints** report LAN addresses in **both rounds**. It requires updated binaries on both machines. This check excludes storage-only and three-writer tests, where a direct path between the two particular hosts cannot be inferred.

To isolate disk and signature checks from connectivity problems, `--storage-only` runs a four-event fixture locally on each selected remote host. It checks a deletion, offline append, audit, cache corruption, rebuild and signed grant rejection. It skips the large automatic checkpoint, discovery and replication tests. These results are labeled separately.

By default, Rosie owns the room. With `--owner`, a separate online node grants access to both writers. The test requires all three histories to agree after both replication rounds. A three-writer result proves convergence, but does not identify which pair carried each event. Select targets distinct from the owner. Repeat `--owner-for TARGET=OWNER` to override ownership for individual trials in the same run. This keeps the other rooms on the two-writer test.

Each target has a new private trial directory. Dialtone delivers a SHA-256 checked executable and runs commands. Portal carries the signed history over HyperDHT. The test checks automatic indexing after more than 2 MiB of replication, a deleted key, a one-record offline suffix, full audit, damaged checkpoint fallback, explicit rebuild and a restarted worker returning the offline value. Each participating writer must agree on the signed view. Finally, with the target worker stopped, the test corrupts the first signed grant in the disposable room. Both indexed startup and independent audit must reject it with a signature error. Tests use disposable identities and remove trial files on normal completion. A forced interruption can leave a trial directory. Check the reported host and directory before manual cleanup.

Each JSON result includes the target and management channel. On a stalled, disconnected trial the driver can restart its own isolated Portal watcher after 16 seconds, within a 90-second polling budget. The result records any such retries in `restarts` and any delayed stops in `slow_stops`. `audit_ms` and `cached_ms` time separate commands on the target for the same 2,058-event history. They include process startup and view hashing. `catchup_ms` includes management and polling time. One observation per target is a smoke test. For repeated local measurements use `storage-test`. A failed check or cleanup sets a nonzero exit code.

## Storage performance

The [storage driver](../dev/storage/test.cjs) uses Node.js 22+ built-ins and disposable directories. It times 128 writes of 240 bytes each at several history sizes through the real piped worker. JSON output measures local replies. Startup and peer delivery are outside the timing window.

```sh
./portal-dev storage-test
./portal-dev storage-test --single
./portal-dev storage-test --limits
./portal-dev storage-test --baseline /path/to/previous/portal
./portal-dev storage-test --live
```

The `restart` row compares six alternating indexed opens and audits of 8,192 events in separate processes. The test also damages a checkpoint, then a committed record, in its disposable fixture and checks that only the former recovers automatically.

The default sends eight requests at a time. `--single` waits for each reply. `--limits` fills separate rooms to the event and byte ceilings, verifies the next write is rejected and checks the reopened history. The optional baseline must support `watch --stdio` and legacy rooms. It gets identical signed starting histories up to the previous limit. The live test also checks both manual and continuous replication of a backlog larger than 2 MiB using new local identities and public HyperDHT discovery.

## System tests and performance

Run the same workload before and after a change, using the same machine and message count.

```sh
./portal-dev system-test
./portal-dev system-test --live --messages 512 --json > before.jsonl
# Make a change, then repeat the same run.
./portal-dev system-test --live --messages 512 --json > after.jsonl
./portal-dev system-test --live --max-p95-ms 500
```

The [Blood test driver](../dev/src/main.blood) runs the actual release executable in a new private temporary directory. It uses four concurrent CLI processes to append 256 messages by default. Set `--messages` from 4 through 512 to change each burst. The test checks every message, then verifies atomic batches, exact-key filtering, delete and recreate through a running `portal tail` process. This part works offline and runs in `./portal-dev verify`.

The [live scenario](../dev/src/live.blood) starts three separate identities **on this machine** using the public HyperDHT network. It needs outbound UDP. Concurrent start requests must produce a working room. The third peer must stay empty and reject writes until the owner grants access. The test waits for all three peers to connect and checks the signed history hashes after the burst. It stops the owner, sends a KV update between the other writers, restarts the owner and checks every expected chat notification for omissions and duplicates. The wrapper stops the temporary workers on exit. If a stop fails it reports the directory and retains it for recovery.

| Metric | Measurement |
|---|---|
| `local_append`, `live_append` | Per-command wall times, including process startup, verification, lock contention and disk writes. Throughput divides the number of writes by elapsed burst time. |
| `first_connection` | Time from requesting the first workers to observing a connection on both sides. |
| `live_delivery` | 20 sequential chats from launching the sender to observing a message in the other peer’s JSON output. The driver checks output every 10 ms. |
| `burst_convergence` | Time from launching the live burst through confirming equal event counts and history hashes on all three peers. |
| `recovery` | Time from restarting the owner through reconnection, history comparison and stream checks. |

`--json` writes one JSON object per metric on stdout. Progress and failures go to stderr. Latencies use nearest-rank percentiles in milliseconds. `--max-p95-ms` makes a live delivery regression above your chosen limit fail the run. A nonzero exit also signals invalid options, a timeout, a failed check or a cleanup failure. Discovery time varies with network conditions. Repeat the runs before treating small differences as improvements. These timings describe a local multi-process workload and do not measure cross-region or cross-NAT performance.

## Compare Portal with Holepunch

From a development checkout with the Portal SDK installed, run the two stacks on fresh, independent pairs of peers.

```sh
./portal-dev compare
./portal-dev compare --rounds 2 --messages 128 --probes 12 --kv-probes 12 --json > comparison.jsonl
./portal-dev compare-report comparison.jsonl
./portal-dev compare --only holepunch
./portal-dev compare --only portal
./portal-dev compare --only portal-cli
```

This optional lab needs Node.js 22+ and npm on the development machines. First use installs [locked dependencies](../dev/holepunch/package-lock.json) inside the lab and builds the Portal host. The distributed host executable and installers have no dependency on Node or Bare. The command uses public HyperDHT discovery and needs UDP connectivity even for two peers on one machine.

* **Portal** keeps one compiled `portal watch --stdio` process per peer open for replication, writes, reads and notifications.
* **Portal CLI** is available with `--only portal-cli` for comparison. It uses a foreground worker, separate chat and KV subscribers and a new CLI process for each write.
* **Holepunch** runs a [separate application in Bare](../dev/holepunch/peer.js). It uses [Hyperswarm](https://github.com/holepunchto/hyperswarm) with pinned Noise keys, [Corestore](https://github.com/holepunchto/corestore) and Hypercore replication, an [Autobase](https://github.com/holepunchto/autobase) owner granting a second writer, and a [Hyperbee](https://github.com/holepunchto/hyperbee) view. An already-running Bare process handles writes. The view reader assumes the scripted turn order and a single sender during the burst.
* The [Node driver](../dev/holepunch/compare.cjs) controls processes and measures wall time. Each stack delivers its own data over its own connections. The experiment compares application paths, including command startup costs when using `portal-cli`. It cannot isolate network transport, database or language performance.

Each round uses new identities and disk stores. Odd rounds run Portal first and even rounds run Holepunch first. The default is one round. Use 1–10 rounds, 1–50 chat probes, 1–50 KV probes (default 1) and 1–512 burst messages. Each JSON line describes one successful stack and round. A failed peer, missing message, duplicate, incorrect KV read or timeout fails the command. Check the exit status before comparing results.

| Output | What the initiating host times |
|---|---|
| `startup_ms` | Endpoint startup through discovery, writer authorization and the first confirmed warmup message. Excludes preparation of identities and dependencies. |
| `samples_ms`, `p50_ms`, `p95_ms` | Sequential application round trips. The other writer must observe each message through its view and persist its reply. Percentiles use nearest rank. |
| `append_ms` | Time to complete the local burst with up to four requests outstanding. |
| `confirmed_ms`, `confirmed_per_s` | Burst start through receipt of a reply after the other application has read every numbered message. |
| `kv_ms`, `kv_samples_ms`, `kv_p50_ms`, `kv_p95_ms` | First sample, all samples and percentiles for sequential overwrites of one key. Each write waits for the remote application to read the expected value and acknowledge it via chat. |

`compare-report` accepts one or more JSONL files from successful paired runs. It pools individual latency samples per target and divides total messages by total confirmed burst time. It rejects missing partners, duplicate rounds, mixed workloads on one target and single-engine trials. Use a fresh output file per target. The development CLI and remote responder need matching versions for repeated KV probes.

These timings include discovery for startup and the application, local persistence, network and view updates for each request. The small-message burst has up to four submissions in flight. Bare queues individual Autobase appends. Real connections, routing and background load can change between rounds. To measure database performance separately, run a local storage workload with matching durability, history size, key distribution and batching.

### Compare local KV operations

Run `./portal-dev compare --local-kv > kv.jsonl` on one machine. This uses the same locked developer dependencies and the built host. Each process receives one request at a time over JSON lines. No peer joins the room.

The three engines are Portal's persistent application API, a single writer with Autobase maintaining a Hyperbee view, and standalone Hyperbee on a named Corestore core. The harness rotates the order for three rounds. Each fresh store gets 16 warm-up writes, then 512 distinct inserts, 512 overwrites and 512 verified reads in a fixed permutation with 64-byte values. The worker restarts and reads back every final value before reporting success. The nine lines contain the elapsed milliseconds per phase. Divide 512,000 by the median phase time for operations per second.

This measures the application paths with their usual indexing, notification and persistence behavior. The Portal process handles change events and uses an in-memory projection. Hyperbee alone has no Autobase writer coordination. Reopening after graceful shutdown checks persistence but cannot establish crash durability.

### Run across hosts

Prepare both development checkouts at the same revision with `./portal-dev setup` if the SDK is missing, then `./portal-dev compare --setup`. The responder needs Node on its noninteractive PATH or an executable named `node` next to `compare.cjs`. No permanent benchmark service is required.

```sh
# Linux or macOS. The remote directory is relative to the remote home.
./portal-dev compare --node vm-us --remote-dir portal/dev/holepunch --rounds 2 --json
# Windows. Supply an absolute working directory.
./portal-dev compare --node legion --windows --remote-dir 'C:/Users/USERNAME/builds/portal/dev/holepunch'
```

The initiator uses the existing Dialtone CLI and channel. Set `DIALTONE_BIN` or `DIALTONE_STATE_DIR` when needed. Dialtone starts the remote responder, exchanges public test identities and returns its exit status. Portal and Hyperswarm carry the measured messages. The responder stores disposable identities in a private `trial-*` directory. Normal cleanup removes the trial directories and leaves the developer packages available for another run. After a forced interruption, check for abandoned trial directories before sharing a workspace.

## Test the plugin system and A/B rollback

Run `./portal-dev plugin-test` to execute the 6-act live integration suite ([dev/workflow/plugin.cjs](../dev/workflow/plugin.cjs)):

1. Signs a local HTTP plugin index with `portal plugin sign` and installs the real QUIC `video` (`portal-media`) binary, verifying SHA-256 and `portal plugin run video --self-check`.
2. Enables a supervised worker plugin under `portal watch start` and confirms slot `a` promotion (`pending=false`).
3. Publishes a new version and confirms automatic A/B rollover (`a -> b`) and promotion with zero manual intervention.
4. Publishes a crashing version and confirms automatic rollback (`a -> b`) plus `failed_sha256` pinning without crash-loop oscillation.
5. Confirms tampered index signatures and mismatched binary SHA-256 digests are rejected without touching the active slot.
6. Disables the plugin and stops the watcher cleanly.
