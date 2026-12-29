# Portal

**Hosts** run one precompiled `portal` binary. It can check a direct connection once or keep listening in the foreground for a specific peer. **Developers** use [`./portal-dev`](#develop) in a source checkout to set up libraries, run tests and build that binary.

Peers find each other over the public HyperDHT network and check each other's public keys. Connection checks exchange 64 numbered requests and replies. The source build also supports [one-way folder sync](#sync-a-folder) between two peers. No account or developer toolchain is required on a host.

## Install

Run one command in a regular terminal. It installs the prebuilt host CLI, checks the archive against its pinned SHA-256, runs `portal --help` and enables `portal` in the current terminal and future sessions. No administrator access, developer tools, separate networking libraries or Visual C++ Redistributable installation is required.

**Windows 10/11 x64 · PowerShell**

```powershell
irm https://raw.githubusercontent.com/timcash/portal/v0.3.0/install.ps1 | iex
```

**macOS 15+ on Apple silicon or Linux · Bash or Zsh**

```sh
source /dev/stdin <<< "$(curl -fsSL https://raw.githubusercontent.com/timcash/portal/v0.3.0/install.sh)"
```

The installers use built-in PowerShell commands or standard Unix tools (curl, tar with gzip, and sha256sum or shasum). If you downloaded [install.sh](install.sh) yourself, use `source ./install.sh` for immediate access. It also accepts wget if curl is absent. On Windows the [PowerShell installer](install.ps1) uses your local Programs folder. On Unix the destination is `~/.local/bin`. The installer recognizes the previous release and refuses to overwrite unrelated binaries. Set `PORTAL_NO_PROFILE=1` to skip persistent PATH changes. A custom `PREFIX` on Unix or `PORTAL_HOME` on Windows also skips them.

| Manual download | Archive | Executable | Runtime |
|---|---|---|---|
| [macOS ARM64](https://github.com/timcash/portal/releases/download/v0.3.0/portal-macos-arm64.tar.gz) | 509 KB | 1.16 MB | Apple system libraries |
| [Linux x64](https://github.com/timcash/portal/releases/download/v0.3.0/portal-linux-x64.tar.gz) | 1.27 MB | 2.67 MB | Static, x86-64-v3 including Steam Deck |
| [Linux ARM64](https://github.com/timcash/portal/releases/download/v0.3.0/portal-linux-arm64.tar.gz) | 1.16 MB | 2.31 MB | Static, ARM64 |
| [Windows x64](https://github.com/timcash/portal/releases/download/v0.3.0/portal-windows-x64.zip) | 618 KB | 1.41 MB | Windows 10/11 system DLLs, x86-64-v3 |

[Release checksums](https://github.com/timcash/portal/releases/download/v0.3.0/SHA256SUMS) cover the archives. You only need the matching host archive if you prefer to install manually.

## Connect two machines

On **each machine**, open a private writable directory. Stay in that directory for the entire test. On macOS or Linux you can use

```sh
mkdir -p -m 700 "$HOME/.local/share/portal-test"
cd "$HOME/.local/share/portal-test"
portal id
```

On Windows, run `portal id` in PowerShell. The command prints a 64-character public key. Exchange the two public keys through a trusted channel. **Keep the local file `.peer-seed` private.** It contains the unencrypted identity. The working directory determines which identity you use.

1. On A, type `portal listen` followed by a space. Copy all 64 characters from B’s `portal id` output, paste them after the command and press Enter.
2. Once A prints `LISTENING`, type `portal dial` on B, add a space, paste A’s public key and press Enter.
3. Check that both ends print the same `session` fingerprint, `64 exchanges` and `PASS`.

In direct mode the command fails if the transport reports a data-relay attempt. Discovery and NAT traversal may still contact public infrastructure. If setup times out, check that both peers used the correct keys and that their networks permit UDP. Some NATs and firewalls prevent a direct connection.

### Run the listener as a daemon

On A, run `portal daemon PUBLIC_KEY_OF_B` instead of `portal listen PUBLIC_KEY_OF_B`. Wait for `LISTENING` before each dial from B. The daemon accepts one session at a time, then advertises again using the same identity. Stop it with Ctrl+C. It runs in the foreground and is never installed as a startup service. Use a fixed private working directory if you run it under a supervisor.

The v0.3.0 installers provide connectivity checks only. For folder sync and relay checks, use the [source build](#develop) on both peers.

## Sync a folder

Use the new `portal` executable on both machines. Each command handles one snapshot and exits. The sender only offers files to the receiver whose public key you specify. The receiver chooses the local destination. Both use a direct, encrypted HyperDHT connection.

1. Run `portal id` in a private working directory on each machine and exchange the public keys as described above. Keep using those same working directories. Use a separate folder for the data.
2. On A, replace `PUBLIC_KEY_OF_B` with B's 64-character public key and start the share.

   ```sh
   portal share PUBLIC_KEY_OF_B ./projects
   ```

3. After A prints `LISTENING`, run this on B using A's public key. Portal creates the destination folder if its parent exists.

   ```sh
   portal sync PUBLIC_KEY_OF_A ./projects-copy
   ```

4. Look for matching session fingerprints, the `SYNC` summary and `PASS` on both sides. Repeat both commands to update the copy. With identical files you should see `files=0` and `bytes=0`. Bytes count file contents only. Peers still exchange the index and requests.

### What gets copied

- Regular files and directories, including empty ones. File permissions, timestamps and ownership stay local. Dot-prefixed entries (including `.peer-seed` and `.git`), entries flagged hidden on the sender, symlinks and special files are skipped. Hard-linked source files are refused. Review the visible files before sharing, since Portal does not use ignore files.
- B compares BLAKE2b-256 hashes and requests only missing or changed files. Each changed file is sent in full in blocks of up to 256 KiB, verified and atomically replaced. B saves the sender key and verified index in `.portal-sync` inside the copy. Keep that file for subsequent runs.
- Files removed on A stay on B. A missing file on B is restored. If B already has different content that doesn't match the previous sync, the run stops. Move the local version aside to keep it and retry. A different sender requires a separate destination.
- Use private, stable directories on both machines. Avoid concurrent writers and untrusted local access. The operation is atomic per file. If interrupted, completed files and directories remain. Repeat both commands to pick up missing files.

This first version supports direct connections only. It runs on demand, with no background watcher, automatic deletions or two-way merge. Limits per snapshot are 4,096 entries, 16 MiB per file, 256 MiB total file contents and a 2 MiB index. Relative paths are UTF-8 with up to 32 components and 1,024 bytes. Portable naming rules reject case collisions, traversal and Windows device names. The transfer has a 15-minute budget and a 30-second timeout per frame.

## Relay a connection check

This experimental feature is in the source build. The v0.3.0 installers still provide the direct-only CLI. Use a relay-capable build on all three machines. With no `--via`, peers keep the existing direct-only behavior.

Run each command from its own private directory with a stable identity. Set `umask 077` on Unix before creating the identity. Get each machine’s public key with `portal id`, then exchange only those public keys through a trusted channel. The shell variables below stand for the full public keys of the listener, dialer and relay.

1. On the relay, run `portal relay "$LISTENER_KEY" "$DIALER_KEY"`. Wait for `RELAY listening pinned=2`.
2. On the listener, run `portal listen "$DIALER_KEY" --via "$RELAY_KEY"`. Wait for `LISTENING`.
3. On the dialer, run `portal dial "$LISTENER_KEY" --via "$RELAY_KEY"`.
4. Check both endpoints for matching session fingerprints, 64 exchanges and PASS. The relay should report FORWARDED, 2,956 bytes in one direction and 2,912 in the other, then return to listening. Those are application bytes and exclude lower-level overhead.

`--via` forces a specific route. Each endpoint opens a pinned HyperDHT connection to the relay. The relay allows one pair at a time and forwards only the bounded Portal check transcript. Both endpoints must reach the relay over UDP. This does not automatically fail over or provide a general-purpose tunnel. A missing partner times out, so start the checks close together. For repeated checks, use `portal daemon` in place of `portal listen`.

Endpoints authenticate fresh box keys with signed messages bound to the role, intended peer and relay. The [Blood relay implementation](src/relay.blood) calls the bundled libsodium library. The relay sees the endpoint identities, timing, frame lengths and signed public handshake material. It forwards the encrypted words. This framing has not had an independent security review. A relay can still drop traffic. A successful check of a forced route does not prove a direct route would have failed.

### Linux user service

Use [ops/portal-relay.service](ops/portal-relay.service) on a system with a running systemd user manager. Put the executable in `~/.local/share/portal-metal/portal` inside a mode 700 directory. Create `peers.env` there with two lines, `PEER_A=` and `PEER_B=`, each followed by the respective 64-character public key. Keep the relay identity in that same private directory. Copy the unit into `~/.config/systemd/user/` and run

```sh
systemctl --user daemon-reload
systemctl --user enable --now portal-relay.service
systemctl --user status portal-relay.service
journalctl --user -u portal-relay.service -n 10
```

Restart only the Portal unit after updating the pins. Stop and disable with `systemctl --user disable --now portal-relay.service`. Check that the user manager persists after logout if continuous operation is needed.

### Metal test bench

[ops/portal-metal](ops/portal-metal) is an optional operator script for the configured Mac and Steam Deck test pair. It uses Dialtone for remote command execution and the Portal executable for all test traffic. Install the script as `~/.local/bin/portal-metal`. Each endpoint uses its own `~/.local/share/portal-metal/` directory containing the binary and local identity. On the Mac, place independently verified public keys there in `mac.pub`, `steamdeck-2.pub`, `vm-us.pub`, `vm-eu.pub` and `vm-asia.pub`. Do not copy identity files between hosts. Keep machine-specific files outside git.

```sh
portal-metal status
portal-metal test direct
portal-metal test us
portal-metal test eu
portal-metal test asia
portal-metal test all
```

The reported average divides the dialer's measured exchange duration by 64. It includes application and network time, excluding discovery and connection setup. Status queries report service state only. Use the test commands to verify traffic.

## Develop

Install [Blood 0.0.23](https://github.com/anomalyco/blood/releases/tag/v0.0.23) with its native toolchain. Use Clang 16 or newer on Linux. On Windows, use Git Bash with Blood, LLVM and the Windows SDK available.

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
| `./portal-dev test` | Run the release tests |
| `./portal-dev check` | Run the compiler checks and lint |
| `./portal-dev build` | Compile the local host executable |
| `./portal-dev verify` | Run tests, checks, build and a CLI smoke test |

To build directly after setup, run `blood build --release -o portal` (Windows output `portal.exe`). The developer CLI stays in the repository.

Start in [main.blood](src/main.blood) to change the message format or session loop. [native.blood](src/native.blood) handles callbacks and bounded buffers. The [folder code](src/folder.blood) handles scanning and conflict checks. The [transfer protocol](src/sync.blood) uses the same pinned stream. Update [folder_tests.blood](src/folder_tests.blood) and [wire_tests.blood](src/wire_tests.blood) alongside the protocol. See [native builds and licenses](NATIVE.md) for the pinned libraries and relinking instructions.
