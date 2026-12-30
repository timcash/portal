# Portal

Connect two computers by exchanging public keys. Portal finds the other machine through HyperDHT and tries to open a direct connection. Each machine runs one native executable.

[Install](#install-v030) · [Connect two machines](#connect-two-machines) · [Build from source](#build-from-source) · [User guide](docs/guide.md) · [Developer guide](docs/development.md) · [Benchmarks](docs/benchmarks.md)

| Choose a build | What you can do |
|---|---|
| [Released CLI · v0.3.0](https://github.com/timcash/portal/releases/tag/v0.3.0) | Check a direct connection, verify both endpoints and keep a listener running. |
| [Source build · main](#build-from-source) | Also exchange signed messages, replicate a key-value store, stream updates, copy folders and test a relay. |

## Install v0.3.0

Run one command on each machine. The installer checks the archive’s SHA-256, installs the host binary for your account and runs `portal --help`. It updates your PATH for this session and future terminals. No administrator access or developer tools are required.

**Windows 10/11 x64 · PowerShell**

```powershell
irm https://raw.githubusercontent.com/timcash/portal/v0.3.0/install.ps1 | iex
```

**macOS 15+ on Apple silicon or Linux · Bash or Zsh**

```sh
source /dev/stdin <<< "$(curl -fsSL https://raw.githubusercontent.com/timcash/portal/v0.3.0/install.sh)"
```

<details>
<summary>Download sizes, supported CPUs and install locations</summary>

The installers use built-in PowerShell commands or standard Unix tools (curl, tar with gzip, and sha256sum or shasum). If you downloaded [install.sh](install.sh) yourself, use `source ./install.sh` for immediate access. It also accepts wget if curl is absent. On Windows the [PowerShell installer](install.ps1) uses your local Programs folder. On Unix the destination is `~/.local/bin`. The installer recognizes the previous release and refuses to overwrite unrelated binaries. Set `PORTAL_NO_PROFILE=1` to skip persistent PATH changes. A custom `PREFIX` on Unix or `PORTAL_HOME` on Windows also skips them.

| Manual download | Archive | Executable | Runtime |
|---|---|---|---|
| [macOS ARM64](https://github.com/timcash/portal/releases/download/v0.3.0/portal-macos-arm64.tar.gz) | 509 KB | 1.16 MB | Apple system libraries |
| [Linux x64](https://github.com/timcash/portal/releases/download/v0.3.0/portal-linux-x64.tar.gz) | 1.27 MB | 2.67 MB | Static, x86-64-v3 including Steam Deck |
| [Linux ARM64](https://github.com/timcash/portal/releases/download/v0.3.0/portal-linux-arm64.tar.gz) | 1.16 MB | 2.31 MB | Static, ARM64 |
| [Windows x64](https://github.com/timcash/portal/releases/download/v0.3.0/portal-windows-x64.zip) | 618 KB | 1.41 MB | Windows 10/11 system DLLs, x86-64-v3 |

[Release checksums](https://github.com/timcash/portal/releases/download/v0.3.0/SHA256SUMS) cover the archives. You only need the matching host archive if you prefer to install manually.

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

For rooms, key-value replication and folder transfers, build `main` on each device or copy a matching host executable to it. The [developer guide](docs/development.md#build-from-source) covers Blood 0.0.23, native toolchains and the [native patch used in network tests](NATIVE.md#hyperdht-callback-lifetime).

```sh
git clone https://github.com/timcash/portal.git
cd portal
./portal-dev setup
./portal-dev verify
./portal --help
```

`portal-dev` stays in the checkout. Use the full path to the built `portal` executable in your room directory, or put it first on PATH. Check that `portal --help` lists `watch` before continuing.

## Try a replicated room

Start in a fresh private directory on each device. Run `portal id` on both and exchange those public keys. Use a separate room for each group of writers.

| Step | A · owner | B · second writer |
|---|---|---|
| Create | `portal init` | |
| Authorize | `portal invite B_PUBLIC_KEY` | `portal join A_PUBLIC_KEY` |
| Connect | `portal watch start` | `portal watch start` |
| Check access | `portal watch status` | Wait for `portal status` to show `writer=true`. |
| Write | `portal put robot/state idle` | After sync, `portal get robot/state` prints `idle`. |
| Stream | Run `portal tail robot/state` and leave it open. | Run `portal put robot/state moving`. |
| Verify | Press Ctrl+C, then run `portal audit`. | Run `portal audit` and compare the two `VIEW` hashes after sync. |

A sees the change as B writes it. Stop the background workers with `portal watch stop` on both computers. Authorized writers can keep writing offline. Restart both workers to exchange the missing events.

### How it works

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
- **Limits.** Up to 16 writers, 65,536 events and 16 MiB per room. [Back up older rooms before migration](docs/guide.md#upgrading-a-room).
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
