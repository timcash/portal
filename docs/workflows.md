# Multi-host workflows and test matrix

[Overview](../README.md) · [Developer guide](development.md) · [User guide](guide.md) · [Benchmarks](benchmarks.md)

Portal ships a single executable that combines signed rooms, a replicated key-value store, live folder sync and an embedded JSON Lines API. Rather than testing each feature only in isolation, `./portal-dev workflow-test` runs one continuous **Planner → Worker → Audit** storyline locally or across two real machines.

## The 6-act storyline (`workflow-test`)

Two independent processes — a **Planner** (local host, driving `portal watch --stdio`) and a **Worker** (local or remote `#metal` peer) — coordinate a complete job without a shared login, shared filesystem or central server. Each peer keeps separate private directories for its room identity and its file-transfer identity so room replication stays online while files transfer.

```mermaid
sequenceDiagram
  participant P as Planner (watch --stdio)
  participant W as Worker (local or #metal host)
  Note over P,W: Act 1 — Pair & authorize
  P->>W: init + invite WORKER_KEY / join PLANNER_KEY
  P<<->>W: HyperDHT room workers connect (writer=true, route check)
  Note over P,W: Act 2 — Dispatch job
  P->>W: Atomic KV batch (state=queued, assignee, input_sha256) + chat
  Note over P,W: Act 3 — Live input handoff
  P->>W: share outbox/42 --live → sync input-42 --live (256 KiB)
  P->>W: 4-byte in-place patch → incremental SYNC (64 KiB block reuse)
  Note over P,W: Act 4 — Progress, prefix queries & offline resilience
  W->>P: put state=working + chat → Planner queries ls/range via --stdio
  W->>W: watch stop → offline put offline_check=ok + offline chat
  W->>P: watch start → reconnect & replicate offline suffix
  Note over P,W: Act 5 — Return artifacts & close job
  W->>P: share output-42 → sync result-42 (report.txt)
  W->>P: Atomic batch (state=done, result_sha256) + chat → SHA-256 verified
  Note over P,W: Act 6 — Time-travel, diff, checkpoint & audit
  P<<->>W: get --at E_DISPATCH, diff E_DISPATCH, checkpoint, independent audit (equal VIEW)
```

| Act | Portal features exercised | Pass assertion |
|---|---|---|
| **1. Pair & authorize** | `id`, `init`, `invite`, `join`, `watch --stdio`, `watch start`, LAN/direct route classification | Both workers report `connected=1`, `writer=true`, and `--require-lan` passes when requested. |
| **2. Dispatch job** | Atomic `batch` (`@kv1`), signed `chat`, real HyperDHT catch-up | Worker reads `jobs/42/state=queued`, matching `input_sha256`, and dispatch chat. |
| **3. Live input handoff** | `share --live`, `sync --live`, OS file notifications, 64 KiB block reuse | Initial sync completes; 4-byte edit in 256 KiB transfers exactly `65,536` content bytes; worker SHA-256 matches patched input. |
| **4. Progress & offline sync** | Live `kv` / `event` notifications, `--stdio` `ls` & `range`, `watch stop`/`start`, offline append | Planner verifies `ls jobs/42/` and `range` over `--stdio`; worker's offline KV + chat arrive cleanly after reconnect. |
| **5. Return artifacts & close** | One-time `share`/`sync` return transfer, atomic completion `batch`, end-to-end digest binding | Returned `report.txt` on Planner matches both the worker's signed `result_sha256` and the patched input digest. |
| **6. Time-travel & audit** | `get --at`, `diff`, `checkpoint`, independent `audit` | Both hosts read `queued` at `E_DISPATCH`, produce identical `diff` output, and compute identical 64-character `VIEW` hashes. |

### Run the storyline

```sh
# Local 2-peer run (no remote hosts required)
./portal-dev workflow-test

# Cross-OS macOS <-> Windows (requires portal/dev/metal/bin/portal.exe)
./portal-dev workflow-test --node legion-metal --legion-main
./portal-dev workflow-test --node build-1

# Cross-OS macOS <-> Linux LAN or WAN (requires portal/dev/metal/bin/portal-x64)
./portal-dev workflow-test --node steamdeck-2 --require-lan
./portal-dev workflow-test --node vm-us --json
```

Dialtone is used only to stage the SHA-256-verified binary into a disposable directory and invoke the worker CLI. No private seeds, room journals, KV values or file payloads travel through Dialtone. All temporary directories and workers are cleaned up on exit.

## Multi-host test matrix

Run tests from the lowest tier upward so local regressions fail fast before touching remote peers.

| Tier | Scope | Command(s) | Requirements | What it proves |
|---|---|---|---|---|
| **0. Fast offline** | Unit tests, lint, CLI, pipe API, local storage | `./portal-dev verify`<br>`./portal-dev api-test`<br>`./portal-dev storage-test --limits` | Blood `0.0.30`, local SDK, Node 22+ | Core protocol invariants, `watch --stdio` framing (`get`/`ls`/`range`/writes), 65,536-event & 16 MiB ceilings, corrupt-index recovery. |
| **1. Local live P2P** | Multi-process loopback over public HyperDHT | `./portal-dev workflow-test`<br>`./portal-dev plugin-test`<br>`./portal-dev logs-test`<br>`./portal-dev feed-test`<br>`./portal-dev telemetry-test`<br>`./portal-dev compute-test`<br>`./portal-dev agent-test`<br>`./portal-dev system-test --live --messages 128`<br>`./portal-dev file-test`<br>`./portal-dev storage-test --live`<br>`./portal-dev media-test` | Outbound UDP (+ Rust & FFmpeg for `media-test`) | End-to-end 6-act storyline, KV-only room-default & per-host A/B plugins, redacted rolling logs & feeds, lazy `portal top`, distributed compute & agents, 3-writer late grant & owner recovery, OS file events & conflict protection, >2 MiB backlog catch-up, QUIC H.264/Opus datagrams. |
| **2. Cross-OS single pair** | macOS ↔ Windows or macOS ↔ Linux | `./portal-dev workflow-test --node legion-metal --legion-main`<br>`./portal-dev workflow-test --node build-1`<br>`./portal-dev metal-test --node steamdeck-2 --require-lan`<br>`./portal-dev file-test --node legion-metal --legion-main` | Staged target binary in `dev/metal/bin/` (`portal.exe`, `portal-x64`, or `portal-arm`) + `#metal` / main Dialtone | Real cross-OS room/KV/file interop, LAN route selection (`--require-lan`), Windows/Linux filesystem watchers, 2,058-event catch-up, tamper rejection. |
| **3. Fleet & benchmarks** | Shared multiwriter KV across all hosts, multi-region WAN, Holepunch comparison, relay bench | `./portal-dev fleet-test --legion-main`<br>`./portal-dev fleet-test --owner vm-us --legion-main`<br>`./portal-dev scale-test --writers 64`<br>`./portal-dev metal-test --storage-only --legion-main`<br>`./portal-dev metal-test --legion-main --jobs 3`<br>`./portal-dev compare --local-kv`<br>`./portal-dev compare --node legion --windows --remote-dir 'C:/Users/timca/builds/portal-comparison/bench-028-f14a9b' --rounds 2 --messages 128 --probes 12 --kv-probes 12 --json > legion-compare.jsonl`<br>`./portal-dev compare-report legion-compare.jsonl`<br>`portal-metal test all` | Matching target binaries across architectures; remote Holepunch responder for cross-host `compare` | Every online host writing concurrently into one shared KV room (up to 64 writers via automatic Chord overlay), contested-key convergence, offline recovery, fleet audit, Holepunch latency/throughput, direct vs. relayed RTT. |

### Binary staging checklist (`dev/metal/bin/`)

| File | Architectures / `#metal` hosts |
|---|---|
| `portal-x64` | Linux x86-64: `vm-us`, `vm-eu`, `vm-asia`, `steamdeck-2`, `cell001-debug-1` |
| `portal-arm` | Linux ARM64: `jetson-13`, `jetson-9`, `revpi210503`, `quest-3s` |
| `portal.exe` | Windows x64: `build-1`, `legion-metal` (`--legion-main` uses `legion` on main channel) |

Check currently reachable targets before running Tier 2 or Tier 3:

```sh
./portal-dev metal-test --list
```
