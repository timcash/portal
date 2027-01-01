# Portal

Connect two computers by exchanging public keys. Portal uses HyperDHT to find the other machine and prefers a reachable LAN connection when it detects a shared network. Each machine runs one native executable.

[Agents](#use-portal-with-agents) · [LAN](#lan-preference) · [Relays](#host-your-own-relay) · [Install](#install-v054) · [Connect two machines](#connect-two-machines) · [Build from source](#build-from-source) · [User guide](docs/guide.md) · [Developer guide](docs/development.md) · [Workflows](docs/workflows.md) · [Benchmarks](docs/benchmarks.md) · [Video](docs/video.md)

| Choose a build | What you can do |
|---|---|
| [Released CLI · v0.5.4](https://github.com/timcash/portal/releases/tag/v0.5.4) | Direct P2P with LAN preference, 64-writer Chord overlay, auto-merging KV (`put`/`get`/`ls`/`range`/`batch`/`--at`), rolling signed feeds (`portal feed`), built-in redacted mesh logs (`portal logs`), interactive 7-tab `portal tui`, lazy host `portal top`, live folder sync, `watch --stdio` agent API, OS boot persistence (`portal service`), and KV-driven signed A/B plugins (`portal plugin`). |
| [Source build · main](#build-from-source) | Build directly from Blood 0.0.30 and run the developer test/benchmark/video CLI (`./portal-dev`). |
| [Signed plugins (`video`, `telemetry`, `agent`, `compute`, `markdown`)](docs/guide.md#run-as-a-boot-service-and-manage-kv-driven-ab-plugins) | End-to-end QUIC live video (`portal-media`), fleet telemetry & lazy `top` (`portal-telemetry`), distributed AI coding agents (`portal-agent`), multi-host compute (`portal-compute`), and async/live Fugue CRDT collaborative Markdown (`portal-markdown`, `arXiv:2305.00583`) — all configured purely in Portal KV with zero local config files. |

## Install v0.5.4

Run one command on each machine. The installer checks the archive’s SHA-256, installs the host binary for your account and runs `portal --help`. It updates your PATH for this session and future terminals. No administrator access or developer tools are required.

**Windows 10/11 x64 · PowerShell**

```powershell
irm https://raw.githubusercontent.com/timcash/portal/v0.5.4/install.ps1 | iex
```

**macOS 15+ on Apple silicon or Linux · Bash or Zsh**

```sh
source /dev/stdin <<< "$(curl -fsSL https://raw.githubusercontent.com/timcash/portal/v0.5.4/install.sh)"
```

**Bootstrap a room with KV-driven default plugins + per-host desired state (zero config files):**

```sh
portal init --defaults                  # Seeds signed plugin index + room default `telemetry` in KV
portal plugin enable video --host build-1 send RECEIVER_KEY   # Desired state for build-1 only
portal watch start                      # Replicates KV, installs/A/B-updates plugins, logs lifecycle events
portal tui                              # 7-tab live dashboard (Overview, Peers, KV, Chat, Feeds, Plugins, Logs)
portal logs tail --app plugin           # Stream signed, secret-redacted plugin & mesh logs
portal top --host build-1               # Lazy on-demand OS & process top with p50/p95 CPU & RAM
```

<details>
<summary>Download sizes, supported CPUs and install locations</summary>

The installers use built-in PowerShell commands or standard Unix tools (curl, tar with gzip, and sha256sum or shasum). If you downloaded [install.sh](install.sh) yourself, use `source ./install.sh` for immediate access. It also accepts wget if curl is absent. On Windows the [PowerShell installer](install.ps1) uses your local Programs folder. On Unix the destination is `~/.local/bin`. The installer recognizes previous releases and refuses to overwrite unrelated binaries. Set `PORTAL_NO_PROFILE=1` to skip persistent PATH changes. A custom `PREFIX` on Unix or `PORTAL_HOME` on Windows also skips them.

| Manual download | Archive | Executable | Runtime |
|---|---|---|---|
| [macOS ARM64](https://github.com/timcash/portal/releases/download/v0.5.4/portal-macos-arm64.tar.gz) | 965 KB | 2.1 MB | Apple system libraries |
| [Linux x64](https://github.com/timcash/portal/releases/download/v0.5.4/portal-linux-x64.tar.gz) | 1.3 MB | 2.7 MB | glibc 2.35+, x86-64 |
| [Linux ARM64](https://github.com/timcash/portal/releases/download/v0.5.4/portal-linux-arm64.tar.gz) | 1.2 MB | 2.4 MB | glibc 2.35+, ARM64 |
| [Windows x64](https://github.com/timcash/portal/releases/download/v0.5.4/portal-windows-x64.zip) | 1.1 MB | 2.4 MB | Windows 10/11 system DLLs, x64 |

[Release checksums](https://github.com/timcash/portal/releases/download/v0.5.4/SHA256SUMS) cover all host and signed plugin archives (`video`, `telemetry`, `agent`, `compute`, `markdown`). You only need the matching host archive if you prefer to install manually.

</details>

## Connect two machines

Use a private directory on each computer. Portal creates a different identity in each directory. Stay there when you run the rest of the commands.

**macOS and Linux**

```sh
mkdir -p -m 700 "$HOME/.local/share/portal-test"
cd "$HOME/.local/share/portal-test"
portal id
```

**Windows PowerShell**

```powershell
New-Item -ItemType Directory -Force "$HOME\portal-test" | Out-Null
Set-Location "$HOME\portal-test"
portal id
```

Exchange the two 64-character **public keys** through a trusted channel. Replace the placeholders below with the other computer’s key. Keep the unencrypted `.peer-seed` file private.

| Step | Computer A | Computer B |
|---|---|---|
| 1 | Run `portal listen B_PUBLIC_KEY` | Wait for A to print `LISTENING`. |
| 2 | Leave the listener open. | Run `portal dial A_PUBLIC_KEY`. |
| 3 | Compare the `session` fingerprints. | Confirm both terminals show `64 exchanges` and `PASS`. |

For repeated checks, use `portal daemon B_PUBLIC_KEY` on A. It handles one session at a time in the foreground. Wait for `LISTENING` before each dial. Press Ctrl+C to stop.

**If it times out**, check the keys, working directories and outbound UDP access. Discovery and NAT traversal use public infrastructure. Some firewalls and NATs prevent a direct path. The source build can [test a specific relay](docs/guide.md#relay-a-connection-check) for connection checks only.

## Build from source

For rooms, key-value replication and folder transfers, build `main` on each device or copy a matching host executable to it. The [developer guide](docs/development.md#build-from-source) covers Blood 0.0.30, native toolchains and the [native patch used in network tests](NATIVE.md#hyperdht-callback-lifetime).

```sh
git clone https://github.com/timcash/portal.git
cd portal
./portal-dev setup
./portal-dev verify
./portal --help
```

`portal-dev` stays in the checkout. Use the full path to the built `portal` executable in your room directory, or put it first on PATH. Check that `portal --help` lists `watch` before continuing.

## Use Portal with agents

Two agents can coordinate a job without sharing a login. A **planner** publishes the input, a **worker** reports progress, and both can inspect the signed history. Install [v0.5.4](#install-v054) or use the [source build](#build-from-source) on both devices.

| Data | Portal commands | What gets shared |
|---|---|---|
| Files | `share`, `sync KEY DIR` | Stream changes with `--live` or copy once. Each agent has ordinary local files. |
| Task state | `put`, `get`, `batch`, `tail` | Current values, atomic updates and version history replicated by the room worker. |
| Conversation | `chat`, `log`, `watch` | Signed messages that can be written offline and delivered after reconnecting. |

### 1. Pair the agents

Give each agent its own private directory. Run `portal id` in each directory and exchange **only** the public keys. Substitute the actual keys for `PLANNER_KEY` and `WORKER_KEY`. Keep using the same directories across restarts.

| Planner | Worker |
|---|---|
| `portal init` | |
| `portal invite WORKER_KEY` | `portal join PLANNER_KEY` |
| `portal watch start` | `portal watch start` |
| Check `portal watch status`. | Wait for `portal status` to show `writer=true`. |

Each agent can use its local CLI while the background worker syncs the room. A successful write confirms a local commit. Have the other agent acknowledge important work.

### 2. Hand off a job with KV and chat

The planner publishes both fields in one signed event, announces the job and follows its status.

```sh
portal batch put jobs/42/assignee worker put jobs/42/state queued
portal chat "Job 42 is ready. Review the input files."
portal tail jobs/42/state
```

On the worker, read the assignment after it arrives and acknowledge it.

```sh
portal log
portal get jobs/42/assignee
portal put jobs/42/state working
portal chat "I picked up job 42."
```

Use `portal watch` for incoming chat. Ctrl+C detaches a reader and leaves replication running. An agent process can instead own the worker via [`portal watch --stdio`](docs/guide.md#persistent-application-api) and exchange JSON Lines over pipes. Stop the detached worker in that directory first. For example, send these two lines and match replies by `id`.

```jsonl
{"id":1,"args":["get","jobs/42/state"]}
{"id":2,"args":["chat","Review started."]}
```

**Coordination rule.** Assign one writer per job field when possible. Concurrent offline edits to one key resolve in deterministic event order. A pair of `get` and `put` commands cannot reserve an exclusive lock. Use `portal history jobs/42/state` to inspect competing writes.

### 3. Share a working folder

Use a second private directory per agent for file transfers so the room workers can stay online. Run `portal id` there and exchange these **file-transfer keys**. The folder commands use those keys directly, independent of room membership. Put only the job’s intended inputs in the planner’s `./outbox/42` directory. Keep the identity and room directories outside the shared tree.

| Step | Planner’s file terminal | Worker’s file terminal |
|---|---|---|
| Offer | `portal share WORKER_FILE_KEY ./outbox/42` | Wait for `LISTENING`. |
| Pull | Leave the command running. | `portal sync PLANNER_FILE_KEY ./input-42` |
| Return results | Wait for the worker’s `LISTENING`, then run `portal sync WORKER_FILE_KEY ./result-42`. | Put the finished files in `./output-42` and run `portal share PLANNER_FILE_KEY ./output-42`. |

Look for `PASS` on both ends for a one-time copy. For continuous updates, add **`--live` on both machines**. Use matching source builds and leave the two commands running.

```sh
# Planner, from its private file-transfer directory
portal share WORKER_FILE_KEY ./outbox/42 --live

# Worker, from its own file-transfer directory
portal sync PLANNER_FILE_KEY ./input-42 --live
```

Save a file on the planner. The worker can open it directly from disk as soon as Portal verifies and replaces it. Each completed batch prints `SYNC`. Nearby peers prefer LAN automatically. Press Ctrl+C on both machines to stop.

[Live folder sync](docs/guide.md#live-folder-sync) is one-way. Give each folder a single writer. Use separate folders for results. Source deletions leave the copy in place, and conflicting destination edits stop the receiver. There is no shared mount or distributed lock.

Back in the worker’s **room** directory, report completion.

```sh
portal batch put jobs/42/state done put jobs/42/result result-42
portal chat "Job 42 complete. The planner has the results."
```

The planner can inspect `portal ls jobs/42/` and compare `portal audit` output with the worker after sync. Use `portal watch stop` on both devices when finished. Treat received messages and files as untrusted input. Verify the sender and review instructions before executing anything.

## LAN preference

The source build prefers a reachable local IPv4 path when HyperDHT recognizes peers behind the same NAT. Use the same keys and commands on Wi-Fi, Ethernet or across the internet. A failed local path can retry with ordinary NAT traversal. Portal keeps the same key pins on every attempt.

- **One connection.** Check the `OPEN` line for `route=lan` on both endpoints. `route=host` means the same machine, `route=direct` means a different subnet and `route=unknown` means Portal could not classify the endpoint.
- **Room workers.** Run `portal watch status`. For a two-device room, `connected=1` and `lan=1` on both sides indicate that the selected peer addresses match local interface subnets. The `host` and `direct` counts distinguish other connections.
- **Discovery.** The first lookup still uses public HyperDHT. Two devices on an isolated LAN cannot count on discovering each other offline. Guest Wi-Fi isolation, multiple routers and VPN interfaces can affect the chosen path. The route label describes the selected endpoint at connection time.

## Host your own relay

For **shared chat and KV** between agents that cannot reach each other, use a trusted, always-on third writer as the room owner. Run `portal init`, invite each agent with `portal invite AGENT_KEY`, then run `portal watch start` on the owner. Each agent joins the owner’s key and starts its own worker. Each must be able to reach the owner. The owner can store and forward signed events while the agents are online at different times. It can read the entire room and write to it. Folder transfers still require a direct path.

For a **connection check** through a relay, use the source build on three machines. Use a separate private directory on each, run `portal id` and exchange the three public keys. Start the commands in order.

| Machine | Command | Wait for |
|---|---|---|
| Relay | `portal relay A_KEY B_KEY` | `RELAY listening pinned=2` |
| A | `portal listen B_KEY --via RELAY_KEY` | `LISTENING` |
| B | `portal dial A_KEY --via RELAY_KEY` | Matching session fingerprints and `PASS` on A and B |

Both endpoints need outbound UDP connectivity to the relay. The relay handles one pinned pair and forwards the encrypted check. It cannot carry room or folder traffic. Use Ctrl+C to stop it or follow the [Linux user service instructions](docs/guide.md#linux-user-service) to keep it running.

## How replication works

```mermaid
flowchart LR
  A["CLI or app"] --> B["Local signed journal"]
  B <--> C["Portal worker"]
  C <-->|"Missing signed events"| D["Peer worker"]
  D <--> E["Peer journal"]
  B --> F["Local checkpoint and key index"]
  E --> G["Peer checkpoint and key index"]
```

Each writer signs its own sequence of events. Peers exchange summaries, request missing records and verify signatures and dependencies before accepting them. A checkpoint lets Portal reopen a verified history without repeating every signature check. Each device keeps its own checkpoint.

- **Trust.** Every writer receives the entire room history. The owner can add writers. There is no revocation yet. Identities, messages and indexes are unencrypted on disk.
- **Limits.** Up to 64 writers (full mesh up to 16, automatic $O(\log N)$ Chord overlay above 16), 65,536 events and 16 MiB per room. [Back up older rooms before migration](docs/guide.md#upgrading-a-room).
- **Compatibility.** Portal uses HyperDHT for peer connections and its own room protocol. The [Holepunch comparison](docs/development.md#compare-portal-with-holepunch) runs a separate Bare application.

## What to try next

| Task | Starting point |
|---|---|
| Send chat messages or follow a topic | [Watch a room](docs/guide.md#watch-a-room) |
| Connect an application over JSON Lines | [Persistent API](docs/guide.md#persistent-application-api) |
| Update several keys together or inspect earlier values | [Key-value store](docs/guide.md#replicated-key-value-store) |
| Pull changed files without deleting local copies | [Folder sync](docs/guide.md#sync-a-folder) |
| Rebuild an index or independently check every signature | [Checkpoints and audit](docs/guide.md#checkpoints-and-independent-verification) |
| Test a change locally or on real hosts | [Development loop](docs/development.md#development-loop) |

## Measured performance

On an Apple silicon Mac, opening an 8,192-event room took **16.8 ms** with its checkpoint and **283.2 ms** for a full audit. Those are medians from six launches per mode. The **16.9×** difference applies to local startup. Network transfer and peer discovery were outside that timing.

All 11 remote targets passed the [replication and recovery trial](docs/benchmarks.md) in the final run. One target required three retries and a third writer. The report includes per-device timings, earlier connection failures and reproduction commands.
