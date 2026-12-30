# Portal

**Hosts** run one precompiled `portal` binary. It can check a direct connection once or keep listening in the foreground for a specific peer. **Developers** use [`./portal-dev`](#develop) in a source checkout to set up libraries, run tests and build that binary.

Peers find each other over the public HyperDHT network and check each other's public keys. Connection checks exchange 64 numbered requests and replies. The source build also supports [multiwriter chat](#share-a-chat-room), [background replication](#watch-a-room), a [replicated key–value store](#replicated-keyvalue-store) and [one-way folder sync](#sync-a-folder). No account or developer toolchain is required on a host.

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

The v0.3.0 installers provide connectivity checks only. For chat, KV, folder sync and relay checks, use the [source build](#develop) on both peers.

## Share a chat room

Use a source build on every peer. Run the commands in a **private working directory per device**, using the same directory each time. One directory holds one identity and one room. On Unix, create it with `mkdir -m 700 my-room` and enter it with `cd my-room`. On Windows, choose a folder inside your private user profile. Put the executable on your PATH or use its full path.

### Watch a room

Run `portal id` on both machines and exchange the public keys through a trusted channel. Substitute those 64-character keys for `OWNER_KEY` and `B_KEY`. Keep `.peer-seed` private. Skip creation, invitation and join steps for an existing room.

On the owner machine, create the room and start the background worker.

```sh
portal init
portal invite B_KEY
portal watch start
```

On B, pin the owner and open a live message stream.

```sh
portal join OWNER_KEY
portal watch
```

Now run `portal chat "Hello from A"` on the owner machine. B prints one JSON object per line. Applications can pipe stdout to a JSON Lines reader. Diagnostics go to stderr. A row looks like this with the hashes shortened for display.

```json
{"id":"b8d2…","writer":"912f…","seq":2,"topic":"messages","text":"Hello from A"}
```

| Command | What happens |
| --- | --- |
| `portal watch` | Starts the worker if needed and streams new local and remote chat messages. |
| `portal watch --topic notes` | Follows just `notes`. Send one with `portal core append notes "First note"`. |
| `portal watch start` | Starts one detached worker per room directory. Safe to repeat. |
| `portal watch status` | Reports listener state, connected peers, known peers and event count. |
| `portal watch stop` | Stops this directory’s worker. Attached message streams exit. |
| `portal watch --stdio` | [Keep one process open](#persistent-application-api) for reads, writes and live notifications. |
| `portal watch run` | Runs the worker in the foreground with connection diagnostics, useful under a supervisor. |

Ctrl+C in a subscriber detaches that reader. The worker keeps syncing chat, topics, grants and KV changes in the background. Multiple readers can follow independently. Use `portal tail robots/1475/status` for a live view of a single replicated key. The worker does not sync folders or start automatically after a reboot.

**Delivery.** Each subscription starts at the end of the verified local journal. It includes offline messages that arrive during catch-up. Messages already on disk are available through `portal log` or `portal core read notes`. Within a newly received batch, parents come first. Late arrivals may change the final ordering. Use the full event `id` to deduplicate when combining history and a live subscription. Topic selection filters output only. Every writer receives the whole room.

**Discovery.** Run a worker on each device. The owner can invite additional writers while running. A joiner first connects to its pinned owner to receive its signed grant. Once writers know each other’s grants, they can connect directly through HyperDHT even while the owner is offline. The [worker](src/mesh.blood) exchanges writer summaries and missing signed records, sends idle keepalives and retries unavailable peers. It requires a direct path. A running worker can still have zero connected peers. Check `portal status` for `writer=true` and compare `VIEW` hashes after catch-up.

### Persistent application API

In the source build, launch `portal watch --stdio` as a child process in a private room directory with piped stdin and stdout. It owns the room worker. Use `portal watch stop` first if a detached worker is running. Other short-lived CLI commands can still write to the room.

Try this in a new directory with the source-built executable on PATH. For a live session keep the input pipe open.

```sh
portal init
printf '%s\n' \
  '{"id":1,"args":["chat","Online"]}' \
  '{"id":2,"args":["batch","put","robot/state","moving","put","robot/zone","A"]}' \
  '{"id":3,"args":["get","robot/state"]}' | portal watch --stdio
```

Send UTF-8 JSON Lines up to 32 KiB per line with a unique positive integer `id`. The `args` array accepts `chat`, `core append`, `put`, `del`, `batch` and single-key `get` using the CLI argument order. Room permissions and record limits still apply. Drain stdout continuously while sending. Match responses by `kind` and `id` because notifications can arrive between replies.

| Output kind | Meaning |
|---|---|
| `reply` | Request ID, `ok` and string `result`. A successful write returns the signed event ID after the local commit record is atomically replaced. A successful read returns the current value. Errors include a reason. Unparseable or oversized requests use ID 0. |
| `status` | Counts of `connected` peers, known `peers` and `events`, plus a `writer` authorization flag. A joiner should wait for `writer: true` before writing. |
| `event` | New local or remote chat and topic records with `writer`, `seq`, `topic`, `text` and event `id`. |
| `kv` | Winning changes with `writer`, event `id`, `key`, `value` and `deleted`. Only the final operation on each key in a batch is visible. |

The worker loads the local checkpoint, verifies any newer events, caches current key values and streams new changes without replaying old records. Use `get` for the initial value. Ordinary CLI writes are picked up by a journal check. The worker verifies new peer records before publishing them and restores the previous snapshot if a patch fails validation.

Closing stdin stops the worker. A successful local reply does not guarantee delivery to other machines. Keep the worker running until the receiving application acknowledges delivery if that matters. Treat a process exit without a reply as an uncertain outcome and check history before retrying. Diagnostics go to stderr. The API uses inherited pipes and adds no local listening port or runtime package.

### Manual first exchange

For a one-time exchange, use the following commands with the workers stopped. Use one network listener per identity.

Run `portal id` on each machine and exchange the public keys through a trusted channel. Replace `OWNER_KEY` and `B_KEY` below with those 64-character public keys. Never send the seed. Each writer must have its own identity.

On A, create the room, authorize B and wait for a connection.

```sh
portal init
portal invite B_KEY
portal chat "Welcome to the room"
portal serve B_KEY
```

On B, after A prints `LISTENING`, pin A's key and fetch the signed grant and history.

```sh
portal join OWNER_KEY
portal sync OWNER_KEY
portal log
```

Each exchange is bidirectional and exits. Run `init` and `join` only once. To add C, A runs `portal invite C_KEY`, then A and C repeat the first exchange. Sync B with A again so B knows C is authorized. The owner grants write access to the whole room. There is no revocation in this prototype.

### Write offline, then reconnect

On B, while disconnected, run `portal chat "Written on B"`. On A, run `portal chat "Written on A"`. Reconnect and run `portal serve B_KEY` on A and `portal sync OWNER_KEY` on B. Compare the output of these commands on both machines.

```sh
portal log
portal peers
portal status
```

Both logs should list both messages in the same order. The `VIEW` hashes should match. Repeat the exchange without writing. Expect `sent_bytes=0 received_bytes=0` for the event payloads. Peers still exchange summaries and acknowledgements. Once writers know each other's grants they can exchange directly, even when A is offline.

### Named topics

```sh
portal core append notes "Try a three-peer test"
portal core read notes
```

Topics are created on first use. Use 1–32 lowercase ASCII letters, digits, dashes or underscores. `portal chat` and `portal log` use the `messages` topic. Each writer has a single signed sequence across topics and grants, so the numbers in a topic can have gaps. All writers receive **all topics and prior history**. `portal peers` lists authorized writers, including offline ones.

### Storage and replication

- [Core records](src/core.blood) carry a room ID, author, sequence, parent IDs, topic and UTF-8 text. Portal signs them with Ed25519 and identifies the signed bytes with BLAKE2b-256 using the existing libsodium library. Only the owner can authorize a new writer. The writer's first event references that grant. Later events reference its preceding event. Local appends also cite the other writer tips visible at the time.
- [Replication](src/replicate.blood) uses a pinned direct HyperDHT stream. Both peers advertise sequence numbers and tip hashes, exchange only missing records, validate signatures and dependencies, and compare the merged history hash. A peer can forward signed messages from an offline third party. A fork in a single writer's history stops the exchange.
- The chat order sorts by causal height and then event ID. Parents are always earlier than their children. Concurrent messages can move when another peer catches up. There is no global clock or finality checkpoint.
- [Workspace commands](src/chat.blood) verify the log when reading it. The [segmented journal](src/store.blood) appends new records under the room lock. The identity in `.peer-seed` and local history are unencrypted on disk. Use a private directory, avoid copying the identity to another writer and keep backups. The protocol cannot detect every local rollback without another copy.
- Limits are 16 writers including the owner, 65,536 events including grants, 4,096 UTF-8 bytes per message and 16 MiB per room. Messages are single-line. This is a Portal-specific prototype inspired by Hypercore and Autobase. It has no Hypercore wire compatibility, Automerge document editing or relay support for room data.

#### Upgrading a room

Stop the old worker and back up both `.peer-seed` and the entire `.portal/` directory together before upgrading. The new executable reads existing rooms. The first write or incoming update copies their verified records to segments and replaces the legacy file with a commit record. **This is a one-way workspace migration.** Earlier binaries cannot open migrated rooms. Upgrade every peer before exceeding the previous 4,096-event or 2 MiB limit.

Each `.portal/segments/N.seg` holds up to 256 KiB. Records can span segments. Portal writes only the new suffix, then atomically publishes the 80-byte `.portal/cores` file with the owner, committed size, event count and a hash chain over the physical record order. Existing readers can finish reading an older prefix. A running worker verifies only new records on refresh. Opening a room still reads its committed bytes and keeps the history in memory. A valid local checkpoint saves the cost of replaying every signature and KV operation.

After a process interruption, bytes past the published end are ignored and replaced when the writer reaches them. A missing, truncated or corrupt committed history fails verification. Restore a consistent backup if this happens. Atomic publication does not force the data to stable media on each write. Sudden power loss can still lose data.

For throughput, send several JSON lines together through `watch --stdio`. Portal groups up to 32 consecutive writes already available in the same pipe read and returns their individual replies after publication. Reads flush preceding writes. Each request has its own signed record and error handling. Use an explicit KV `batch` for all-or-nothing changes to multiple keys.

Replicas transfer large backlogs in acknowledged pieces and verify the complete patch before publication. The 2 MiB frame bound stays independent of the room limit. A peer may buffer a full patch during catch-up.

#### Checkpoints and independent verification

The worker and CLI automatically try to save a [local checkpoint](src/checkpoint.blood) after 2,048 additional events. A large incoming patch can cross the threshold in one commit. These commands work in a room directory.

| Command | Behavior |
|---|---|
| `portal status` | Prints the view hash and counts of events restored from the checkpoint and verified individually since it was saved. |
| `portal checkpoint` | Checks all signatures and dependencies, then atomically replaces the local index. Requires a segmented room containing at least one event. |
| `portal audit` | Ignores the index, verifies the entire committed history, and prints the independently computed view hash. |

The disposable `.portal/checkpoint` file contains a prefix digest, event offsets, IDs, causal heights and a key index including deletion winners. A keyed BLAKE2b tag ties the index to the local identity. Opening a room checks the tag and hashes the exact committed prefix, then checks each newer signed record. A missing, foreign or damaged index falls back to a full replay. Invalid committed records still fail verification. A failed automatic checkpoint never undoes a journal commit. Run `portal checkpoint` to rebuild explicitly.

Keep the index private. It contains unencrypted values. It never goes to peers. The fast path assumes exclusive control of the local identity and cannot detect rollback to a whole older copy. Use `portal audit` to check a local history independently of its cache and compare the view with another trusted writer.

**Command distinction** — `portal sync KEY` exchanges signed room events in both directions. `portal sync KEY DIR` pulls a folder snapshot in one direction. Each needs its matching server command.

## Replicated key–value store

Use a build that supports `portal put` on **every writer before the first KV write**. Older room builds reject the new signed event type. The v0.3.0 installers do not include rooms or KV.

Run `portal init` once in a new private directory, or use your existing room. Commands work offline. Start with a key, then update two related keys in one transaction.

```sh
portal put robots/1475/status idle
portal get robots/1475/status
portal batch put robots/1475/status working put robots/1475/job "weld 42"
portal ls robots/1475/
portal history robots/1475/status
```

The listing is sorted by key. A tab separates each key from its value.

```text
robots/1475/job     weld 42
robots/1475/status  working
```

| Command | Behavior |
|---|---|
| `portal put KEY VALUE` | Set or replace a text value. An empty value is valid. |
| `portal get KEY` | Print just the value and a newline. A missing key returns a nonzero exit code. |
| `portal del KEY` | Remove the key from current reads. Previous values remain in history. |
| `portal ls [PREFIX]` | List all live keys or only those beginning with the exact prefix. |
| `portal range FROM TO` | List keys in the half-open interval `[FROM, TO)`. |
| `portal batch put KEY VALUE del KEY ...` | Apply up to 64 ordered writes and deletes as one signed event. A malformed operation rejects the whole batch. |
| `portal tail KEY [--new]` | [Follow a key](#tail-a-key) in the local room. |
| `portal history [KEY]` | Show event ID, writer and sequence, operation, key and optional value in replay order. |
| `portal diff FROM_ID [TO_ID]` | Compare two event snapshots, defaulting the second to the current merged state. Minus rows show old values and plus rows show new values. |

You can also prefix these commands with `kv`, as in `portal kv get robots/1475/status`.

### Tail a key

In an initialized room, run this in one terminal and leave it open.

```sh
portal tail robots/1475/status
```

In a second terminal in the same working directory, try these writes.

```sh
portal put robots/1475/status idle
portal batch put robots/1475/status starting put robots/1475/status working
portal del robots/1475/status
```

The first terminal prints tab-separated rows. A batch emits only the final operation on the watched key.

```text
put     robots/1475/status    idle
put     robots/1475/status    working
del     robots/1475/status
```

- By default you get the current value first if present. Use `portal tail robots/1475/status --new` for future commits only. Missing and deleted keys wait for a put. An empty value has an empty third field.
- Tailing follows one exact key until Ctrl+C. It checks the local journal every 100 ms without taking the writer lock. It also processes incoming changes when `portal watch` or a separate `portal sync` publishes them. It doesn't initiate a sync.
- Each new winning commit emits one row, even if it sets the same value again. An older record arriving later cannot roll back the displayed value. Use `portal history KEY` for every operation, including superseded writes. If the room file is truncated or its history changes under the reader, the tail stops.

#### Stream directly from another computer

Use a streaming-capable build at both ends. Choose an existing authorized room writer as the reader. On the source, replace `READER_KEY` with its public key.

```sh
portal stream robots/1475/status READER_KEY
```

When the source prints `LISTENING`, run this on the reader from the directory holding that identity. Substitute the source's public key.

```sh
portal tail robots/1475/status --peer SOURCE_KEY
```

The source checks both identities against room membership and requires the exact same key name. The pinned direct connection carries the current value if present, followed by live updates and keepalives. The reader displays the source's projection without saving the room or independently verifying its event history. Room membership still grants full-room access through ordinary sync. Don't invite a writer solely for limited read access.

The listener accepts one session. Stop with Ctrl+C. After a disconnect, restart both commands to resume from the current value. Missed updates are not replayed by the direct stream. Use ordinary room sync to retrieve history.

### Read earlier values

Copy a full 64-character event ID from the first column of `portal history` or the last field of a write receipt. Use the first put's ID in place of `EVENT_ID` below. A room's `VIEW` checksum identifies the whole merged history and is **not** an event ID.

```sh
portal get robots/1475/status --at EVENT_ID
portal ls robots/ --at EVENT_ID
portal diff EVENT_ID
```

The first command reads `idle`. The diff shows the job and status changes. The `--at` option also works with `range` and `history`. A snapshot includes the selected event and everything it depends on. New concurrent arrivals cannot change that snapshot.

### Exchange offline edits

Follow the [room setup](#share-a-chat-room). Run `portal watch start` on both devices for continuous replication, or use `portal serve B_KEY` on A and `portal sync OWNER_KEY` on B for a single exchange. Both modes replicate chat and KV events together. All authorized writers can read and change every key. Prefixes organize keys and confer no permissions. Values and history are stored unencrypted on disk. A delete cannot erase data already shared.

Each peer applies the same signed events in causal order. Separate keys merge independently. If two writers change one key offline, the later operation in the room's deterministic order wins, including a delete. The order uses causal height then event hash, independent of local wall clocks. Inspect both operations using `history` and submit another write after syncing to resolve a conflict.

The [Blood implementation](src/kv.blood) borrows the ordered key, range, batch and versioned read ideas from [Hyperbee](https://github.com/holepunchto/hyperbee). Portal verifies its existing signed history and rebuilds an in-memory `std.BTreeMap` for each indexed read. There is no separate database to configure. Startup and replay cost grow with history. The on-disk and network formats are specific to Portal.

Use nonblank UTF-8 keys of up to 256 bytes. Keys and values are single-line text without control characters. A transaction must fit in 4,096 bytes after JSON encoding, including the operation names, quotes and escapes. The existing room limits apply across topics and keys.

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
| `./portal-dev test` | Run release tests for the host and test driver |
| `./portal-dev check` | Run the compiler checks and lint |
| `./portal-dev build` | Compile the local host executable |
| `./portal-dev api-test` | Exercise the real piped API with Node.js 22+ and no npm dependencies |
| `./portal-dev metal-test --list` | Show supported live Dialtone peers without starting a trial |
| `./portal-dev storage-test` | Measure local write speed, reopen 8,192 records, test recovery and migrate a legacy room |
| `./portal-dev verify` | Run tests, checks, build, CLI smoke test and offline system test |
| `./portal-dev system-test` | Exercise the release binary with concurrent writers and a live KV reader |
| `./portal-dev system-test --live` | Also test discovery, replication, disconnects and end-to-end delivery |

To build directly after setup, run `blood build --release -o portal` (Windows output `portal.exe`). The developer CLI stays in the repository.

Start in [main.blood](src/main.blood) to change the message format or session loop. [native.blood](src/native.blood) handles callbacks and bounded buffers. The [folder code](src/folder.blood) handles scanning and conflict checks. The [transfer protocol](src/sync.blood) uses the same pinned stream. Update [folder_tests.blood](src/folder_tests.blood) and [wire_tests.blood](src/wire_tests.blood) alongside the protocol. See [native builds and licenses](NATIVE.md) for the pinned libraries and relinking instructions.


### Checkpoint tests on real peers

Run from Rosie with an existing Dialtone session. The [network test driver](dev/metal/test.cjs) uses Node.js 22+ built-ins locally. Remote hosts need Dialtone and their standard shell tools. The CLI builds the local executable and stages matching prebuilt host binaries from `dev/metal/bin` or `--bin-dir DIR`. Use `portal-x64` and `portal-arm` for Linux x86-64 and AArch64 and `portal.exe` for Windows x64. Build those binaries from the same revision with the [native dependency patch](NATIVE.md) before testing a new release. These artifacts are ignored by Git.

```sh
./portal-dev metal-test --list
./portal-dev metal-test --node vm-us --node jetson-9
./portal-dev metal-test --storage-only --legion-main
./portal-dev metal-test --node cell001-debug-1 --owner vm-us
./portal-dev metal-test --legion-main --jobs 3 --owner-for cell001-debug-1=jetson-9 > network.jsonl
```

The driver checks the probe in `~/.dialtone-metal` and selects online names from the explicit platform list in the driver. No new peer is automatically trusted. Repeat `--node` for strict selection. A requested offline target fails the command. On Rosie, `--legion-main` explicitly selects the existing authorized `legion` alias on the main channel for the same Windows workstation. Other peers stay on metal. The driver never joins a channel, requests privileges or restarts Dialtone.

To isolate disk and signature checks from connectivity problems, `--storage-only` runs a four-event fixture locally on each selected remote host. It checks a deletion, offline append, audit, cache corruption, rebuild and signed grant rejection. It skips the large automatic checkpoint, discovery and replication tests. These results are labeled separately.

By default, Rosie owns the room. With `--owner`, a separate online node grants access to both writers. The test requires all three histories to agree after both replication rounds. A three-writer result proves convergence, but does not identify which pair carried each event. Select targets distinct from the owner. Repeat `--owner-for TARGET=OWNER` to override ownership for individual trials in the same run. This keeps the other rooms on the two-writer test.

Each target has a new private trial directory. Dialtone delivers a SHA-256 checked executable and runs commands. Portal carries the signed history over HyperDHT. The test checks automatic indexing after more than 2 MiB of replication, a deleted key, a one-record offline suffix, full audit, damaged checkpoint fallback, explicit rebuild and a restarted worker returning the offline value. Each participating writer must agree on the signed view. Finally, with the target worker stopped, the test corrupts the first signed grant in the disposable room. Both indexed startup and independent audit must reject it with a signature error. Tests use disposable identities and remove trial files on normal completion. A forced interruption can leave a trial directory. Check the reported host and directory before manual cleanup.

Each JSON result includes the target and management channel. On a stalled, disconnected trial the driver can restart its own isolated Portal watcher after 16 seconds, within a 90-second polling budget. The result records any such retries in `restarts` and any delayed stops in `slow_stops`. `audit_ms` and `cached_ms` time separate commands on the target for the same 2,058-event history. They include process startup and view hashing. `catchup_ms` includes management and polling time. One observation per target is a smoke test. For repeated local measurements use `storage-test`. A failed check or cleanup sets a nonzero exit code.

### Storage performance

The [storage driver](dev/storage/test.cjs) uses Node.js 22+ built-ins and disposable directories. It times 128 writes of 240 bytes each at several history sizes through the real piped worker. JSON output measures local replies. Startup and peer delivery are outside the timing window.

```sh
./portal-dev storage-test
./portal-dev storage-test --single
./portal-dev storage-test --limits
./portal-dev storage-test --baseline /path/to/previous/portal
./portal-dev storage-test --live
```

The `restart` row compares six alternating indexed opens and audits of 8,192 events in separate processes. The test also damages a checkpoint, then a committed record, in its disposable fixture and checks that only the former recovers automatically.

The default sends eight requests at a time. `--single` waits for each reply. `--limits` fills separate rooms to the event and byte ceilings, verifies the next write is rejected and checks the reopened history. The optional baseline must support `watch --stdio` and legacy rooms. It gets identical signed starting histories up to the previous limit. The live test also checks both manual and continuous replication of a backlog larger than 2 MiB using new local identities and public HyperDHT discovery.

### System tests and performance

Run the same workload before and after a change, using the same machine and message count.

```sh
./portal-dev system-test
./portal-dev system-test --live --messages 512 --json > before.jsonl
# Make a change, then repeat the same run.
./portal-dev system-test --live --messages 512 --json > after.jsonl
./portal-dev system-test --live --max-p95-ms 500
```

The [Blood test driver](dev/src/main.blood) runs the actual release executable in a new private temporary directory. It uses four concurrent CLI processes to append 256 messages by default. Set `--messages` from 4 through 512 to change each burst. The test checks every message, then verifies atomic batches, exact-key filtering, delete and recreate through a running `portal tail` process. This part works offline and runs in `./portal-dev verify`.

The [live scenario](dev/src/live.blood) starts three separate identities **on this machine** using the public HyperDHT network. It needs outbound UDP. Concurrent start requests must produce a working room. The third peer must stay empty and reject writes until the owner grants access. The test waits for all three peers to connect and checks the signed history hashes after the burst. It stops the owner, sends a KV update between the other writers, restarts the owner and checks every expected chat notification for omissions and duplicates. The wrapper stops the temporary workers on exit. If a stop fails it reports the directory and retains it for recovery.

| Metric | Measurement |
|---|---|
| `local_append`, `live_append` | Per-command wall times, including process startup, verification, lock contention and disk writes. Throughput divides the number of writes by elapsed burst time. |
| `first_connection` | Time from requesting the first workers to observing a connection on both sides. |
| `live_delivery` | 20 sequential chats from launching the sender to observing a message in the other peer’s JSON output. The driver checks output every 10 ms. |
| `burst_convergence` | Time from launching the live burst through confirming equal event counts and history hashes on all three peers. |
| `recovery` | Time from restarting the owner through reconnection, history comparison and stream checks. |

`--json` writes one JSON object per metric on stdout. Progress and failures go to stderr. Latencies use nearest-rank percentiles in milliseconds. `--max-p95-ms` makes a live delivery regression above your chosen limit fail the run. A nonzero exit also signals invalid options, a timeout, a failed check or a cleanup failure. Discovery time varies with network conditions. Repeat the runs before treating small differences as improvements. These timings describe a local multi-process workload and do not measure cross-region or cross-NAT performance.

### Compare Portal with Holepunch

From a development checkout with the Portal SDK installed, run the two stacks on fresh, independent pairs of peers.

```sh
./portal-dev compare
./portal-dev compare --rounds 2 --messages 32 --probes 10 --json > comparison.jsonl
./portal-dev compare --only holepunch
./portal-dev compare --only portal
./portal-dev compare --only portal-cli
```

This optional lab needs Node.js 22+ and npm on the development machines. First use installs [locked dependencies](dev/holepunch/package-lock.json) inside the lab and builds the Portal host. The distributed host executable and installers have no dependency on Node or Bare. The command uses public HyperDHT discovery and needs UDP connectivity even for two peers on one machine.

* **Portal** keeps one compiled `portal watch --stdio` process per peer open for replication, writes, reads and notifications.
* **Portal CLI** is available with `--only portal-cli` for comparison. It uses a foreground worker, separate chat and KV subscribers and a new CLI process for each write.
* **Holepunch** runs a [separate application in Bare](dev/holepunch/peer.js). It uses [Hyperswarm](https://github.com/holepunchto/hyperswarm) with pinned Noise keys, [Corestore](https://github.com/holepunchto/corestore) and Hypercore replication, an [Autobase](https://github.com/holepunchto/autobase) owner granting a second writer, and a [Hyperbee](https://github.com/holepunchto/hyperbee) view. An already-running Bare process handles writes. The view reader assumes the scripted turn order and a single sender during the burst.
* The [Node driver](dev/holepunch/compare.cjs) controls processes and measures wall time. Each stack delivers its own data over its own connections. The experiment compares application paths, including command startup costs when using `portal-cli`. It cannot isolate network transport, database or language performance.

Each round uses new identities and disk stores. Odd rounds run Portal first and even rounds run Holepunch first. The default is one round. Use 1–10 rounds, 1–50 probes and 1–512 burst messages. Each JSON line describes one successful stack and round. A failed peer, missing message, duplicate, incorrect KV read or timeout fails the command. Check the exit status before comparing results.

| Output | What the initiating host times |
|---|---|
| `startup_ms` | Endpoint startup through discovery, writer authorization and the first confirmed warmup message. Excludes preparation of identities and dependencies. |
| `samples_ms`, `p50_ms`, `p95_ms` | Sequential application round trips. The other writer must observe each message through its view and persist its reply. Percentiles use nearest rank. |
| `append_ms` | Time to complete the local burst with up to four requests outstanding. |
| `confirmed_ms`, `confirmed_per_s` | Burst start through receipt of a reply after the other application has read every numbered message. |
| `kv_ms` | A KV write through the peer reading the expected value and the sender receiving its chat acknowledgement. |

#### Run across hosts

Prepare both development checkouts at the same revision with `./portal-dev setup` if the SDK is missing, then `./portal-dev compare --setup`. The responder needs Node on its noninteractive PATH or an executable named `node` next to `compare.cjs`. No permanent benchmark service is required.

```sh
# Linux or macOS. The remote directory is relative to the remote home.
./portal-dev compare --node vm-us --remote-dir portal/dev/holepunch --rounds 2 --json
# Windows. Supply an absolute working directory.
./portal-dev compare --node legion --windows --remote-dir 'C:/Users/timca/builds/portal/dev/holepunch'
```

The initiator uses the existing Dialtone CLI and channel. Set `DIALTONE_BIN` or `DIALTONE_STATE_DIR` when needed. Dialtone starts the remote responder, exchanges public test identities and returns its exit status. Portal and Hyperswarm carry the measured messages. The responder stores disposable identities in a private `trial-*` directory. Normal cleanup removes the trial directories and leaves the developer packages available for another run. After a forced interruption, check for abandoned trial directories before sharing a workspace.
