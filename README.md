# Link

`peer` is a small command-line tool for testing a direct connection between two machines. The peers find each other through the public HyperDHT network, check each other's public keys, exchange 64 numbered requests and replies, then exit. Each executable embeds the networking libraries. No account or background service is needed.

## Install

On Apple silicon or Linux, run this in a terminal with curl and tar installed.

```sh
curl -fsSL https://raw.githubusercontent.com/timcash/link/v0.1.0/install.sh | sh
export PATH="$HOME/.local/bin:$PATH"
```

The [installer](install.sh) detects the CPU and OS, verifies the archive's SHA-256 and puts `peer` in `~/.local/bin`. Set `PREFIX` to choose another location. It won't replace a different binary.

| Download | Requirements |
|---|---|
| [macOS ARM64](https://github.com/timcash/link/releases/download/v0.1.0/peer-macos-arm64.tar.gz) | Apple silicon, macOS 15 or newer |
| [Linux x64](https://github.com/timcash/link/releases/download/v0.1.0/peer-linux-x64.tar.gz) | Includes Steam Deck, glibc 2.36+ and libgcc_s |
| [Linux ARM64](https://github.com/timcash/link/releases/download/v0.1.0/peer-linux-arm64.tar.gz) | glibc 2.36+ and libgcc_s |
| [Windows x64](https://github.com/timcash/link/releases/download/v0.1.0/peer-windows-x64.zip) | Microsoft Visual C++ x64 runtime |

On Windows, extract the ZIP into a private folder and run `.\\peer.exe` there in PowerShell. [Release checksums](https://github.com/timcash/link/releases/download/v0.1.0/SHA256SUMS) cover all downloads.

## Connect two machines

On **each machine**, open a private writable directory. Stay in that directory for the entire test. On macOS or Linux you can use

```sh
mkdir -p -m 700 "$HOME/.local/share/link-test"
cd "$HOME/.local/share/link-test"
peer id
```

On Windows, run `.\\peer.exe id`. The command prints a 64-character public key. Exchange the two public keys through a trusted channel. **Keep the local file `.peer-seed` private.** It contains the unencrypted identity. The working directory determines which identity you use.

1. On A, run `peer listen PUBLIC_KEY_OF_B`. Replace the placeholder with B's key.
2. Once A prints `LISTENING`, run `peer dial PUBLIC_KEY_OF_A` on B with A's key.
3. Check that both ends print the same `session` fingerprint, `64 exchanges` and `PASS`.

The command fails if the transport reports a data-relay attempt. Discovery and NAT traversal may still contact public infrastructure. If setup times out, check that both peers used the correct keys and that their networks permit UDP. Some NATs and firewalls prevent a direct connection.

## Develop

Install [Blood](https://github.com/anomalyco/blood/releases/tag/v0.0.23) 0.0.23 and its native toolchain. On Linux use Clang 16 or newer. Then run

```sh
git clone https://github.com/timcash/link.git
cd link
./install.sh --dev
blood test --release
blood check
blood lint
blood build --release -o peer
./peer id
```

`--dev` fetches only the matching static libraries and notices into `vendor/`. It leaves an existing vendor directory untouched. On Windows extract the [Windows SDK](https://github.com/timcash/link/releases/download/v0.1.0/peer-sdk-windows-x64.zip) into the checkout so the libraries land in `vendor/lib`. Run the same Blood commands from a developer shell using `-o peer.exe`.

Start in [main.blood](src/main.blood) to change the message format or session loop. [native.blood](src/native.blood) handles callbacks and bounded buffers. Update [wire_tests.blood](src/wire_tests.blood) alongside the protocol. See [native builds and licenses](NATIVE.md) for the pinned libraries and relinking instructions.

This experimental CLI runs one fixed connectivity check per invocation. It doesn't provide a remote shell, file transfer or persistent tunnel.
