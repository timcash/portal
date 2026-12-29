# Portal

**Hosts** run one precompiled `portal` binary. It can check a direct connection once or keep listening in the foreground for a specific peer. **Developers** use [`./portal-dev`](#develop) in a source checkout to set up libraries, run tests and build that binary.

Peers find each other over the public HyperDHT network and check each other's public keys. Each session exchanges 64 numbered requests and replies. No account or developer toolchain is required on a host.

## Install

Run this once in Bash or Zsh on Apple silicon or Linux, or in Git Bash on Windows.

```sh
source /dev/stdin <<< "$(curl -fsSL https://raw.githubusercontent.com/timcash/portal/v0.2.1/install.sh)"
```

The [installer](install.sh) detects the CPU and OS, verifies the archive's SHA-256 and puts `portal` in `~/.local/bin`. It enables `portal` immediately, checks `portal --help`, and adds the directory to your Bash or Zsh startup file only if missing. It won't replace a different binary. Set `PORTAL_NO_PROFILE=1` to skip the startup file change. A custom `PREFIX` also skips it. To use a downloaded installer in the current shell, run `source ./install.sh`.

| Download | Archive | Executable | Requirements |
|---|---|---|---|
| [macOS ARM64](https://github.com/timcash/portal/releases/download/v0.2.0/portal-macos-arm64.tar.gz) | 508 KB | 1.16 MB | Apple silicon, macOS 15 or newer |
| [Linux x64](https://github.com/timcash/portal/releases/download/v0.2.0/portal-linux-x64.tar.gz) | 809 KB | 1.69 MB | Includes Steam Deck, glibc 2.36+ and libgcc_s |
| [Linux ARM64](https://github.com/timcash/portal/releases/download/v0.2.0/portal-linux-arm64.tar.gz) | 739 KB | 1.45 MB | glibc 2.36+ and libgcc_s |
| [Windows x64](https://github.com/timcash/portal/releases/download/v0.2.0/portal-windows-x64.zip) | 586 KB | 1.31 MB | Microsoft Visual C++ x64 runtime |

On Windows, extract the ZIP into a private folder and run `.\portal.exe` there in PowerShell. [Release checksums](https://github.com/timcash/portal/releases/download/v0.2.0/SHA256SUMS) cover all downloads.

## Connect two machines

On **each machine**, open a private writable directory. Stay in that directory for the entire test. On macOS or Linux you can use

```sh
mkdir -p -m 700 "$HOME/.local/share/portal-test"
cd "$HOME/.local/share/portal-test"
portal id
```

On Windows, run `.\portal.exe id`. The command prints a 64-character public key. Exchange the two public keys through a trusted channel. **Keep the local file `.peer-seed` private.** It contains the unencrypted identity. The working directory determines which identity you use.

1. On A, type `portal listen` followed by a space. Copy all 64 characters from B’s `portal id` output, paste them after the command and press Enter.
2. Once A prints `LISTENING`, type `portal dial` on B, add a space, paste A’s public key and press Enter.
3. Check that both ends print the same `session` fingerprint, `64 exchanges` and `PASS`.

The command fails if the transport reports a data-relay attempt. Discovery and NAT traversal may still contact public infrastructure. If setup times out, check that both peers used the correct keys and that their networks permit UDP. Some NATs and firewalls prevent a direct connection.

### Run the listener as a daemon

On A, run `portal daemon PUBLIC_KEY_OF_B` instead of `portal listen PUBLIC_KEY_OF_B`. Wait for `LISTENING` before each dial from B. The daemon accepts one session at a time, then advertises again using the same identity. Stop it with Ctrl+C. It runs in the foreground and is never installed as a startup service. Use a fixed private working directory if you run it under a supervisor.

The host CLI performs connectivity checks only. It provides no remote shell, file transfers or tunnel.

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

Start in [main.blood](src/main.blood) to change the message format or session loop. [native.blood](src/native.blood) handles callbacks and bounded buffers. Update [wire_tests.blood](src/wire_tests.blood) alongside the protocol. See [native builds and licenses](NATIVE.md) for the pinned libraries and relinking instructions.
