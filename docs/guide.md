# Portal user guide

[Overview and installation](../README.md) · [Build from source](development.md#build-from-source) · [Measurements](benchmarks.md)

These commands require the source build on all participating devices. If you have an older room, [back it up before writing](#upgrading-a-room).

- [Create a room and watch messages](#share-a-chat-room)
- [Embed Portal using JSON Lines](#persistent-application-api)
- [Sync manually](#manual-first-exchange) or [write offline](#write-offline-then-reconnect)
- [Understand the journal](#storage-and-replication) and [verify a checkpoint](#checkpoints-and-independent-verification)
- [Read and write keys](#replicated-key-value-store), [stream changes](#tail-a-key) or [read earlier values](#read-earlier-values)
- [Copy a folder](#sync-a-folder) or [stream saves](#live-folder-sync)
- [Relay a connection check](#relay-a-connection-check)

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
| `portal watch status` | Reports listener state, connected peers, known peers, event count and [LAN route counts](../README.md#lan-preference). |
| `portal watch stop` | Stops this directory’s worker. Attached message streams exit. |
| `portal watch --stdio` | [Keep one process open](#persistent-application-api) for reads, writes and live notifications. |
| `portal service install [NAME]` | Registers this room as an OS login/boot service (macOS LaunchAgent, Linux `systemd --user` + linger, Windows Scheduled Task + Run key) so it restarts automatically after reboots or crashes. |
| `portal service status \| restart \| uninstall [NAME]` | Checks, restarts or removes the registered OS service (default name: `default`). |
| `portal watch run` | Runs the worker in the foreground with connection diagnostics, useful under a supervisor. |

Ctrl+C in a subscriber detaches that reader. The worker keeps syncing chat, topics, grants and KV changes in the background. Multiple readers can follow independently. Use `portal tail robots/1475/status` for a live view of a single replicated key. The worker does not sync folders or start automatically after a reboot.

**Delivery.** Each subscription starts at the end of the verified local journal. It includes offline messages that arrive during catch-up. Messages already on disk are available through `portal log` or `portal core read notes`. Within a newly received batch, parents come first. Late arrivals may change the final ordering. Use the full event `id` to deduplicate when combining history and a live subscription. Topic selection filters output only. Every writer receives the whole room.

**Discovery.** Run a worker on each device. The owner can invite additional writers while running. A joiner first connects to its pinned owner to receive its signed grant. Once writers know each other’s grants, they can connect directly through HyperDHT even while the owner is offline. The [worker](../src/mesh.blood) exchanges writer summaries and missing signed records, sends idle keepalives and retries unavailable peers. It requires a direct path. A running worker can still have zero connected peers. Check `portal status` for `writer=true` and compare `VIEW` hashes after catch-up.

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

Send UTF-8 JSON Lines up to 32 KiB per line with a unique positive integer `id`. The `args` array accepts `chat`, `core append`, `put`, `del`, `batch`, single-key `get`, prefix `ls [PREFIX]` and half-open `range FROM TO` using the CLI argument order (historical `--at` reads remain CLI-only). Room permissions and record limits still apply. Drain stdout continuously while sending. Match responses by `kind` and `id` because notifications can arrive between replies.

| Output kind | Meaning |
|---|---|
| `reply` | Request ID, `ok` and string `result`. A successful write returns the signed event ID after the local commit record is atomically replaced. A successful read returns the current value. Errors include a reason. Unparseable or oversized requests use ID 0. |
| `status` | Counts of `connected` peers, known `peers`, `events` and connected routes (`lan`, `host`, `direct`), plus a `writer` authorization flag. Unclassified connections count only toward `connected`. A joiner should wait for `writer: true` before writing. |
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

- [Core records](../src/core.blood) carry a room ID, author, sequence, parent IDs, topic and UTF-8 text. Portal signs them with Ed25519 and identifies the signed bytes with BLAKE2b-256 using the existing libsodium library. Only the owner can authorize a new writer. The writer's first event references that grant. Later events reference its preceding event. Local appends also cite the other writer tips visible at the time.
- [Replication](../src/replicate.blood) uses a pinned direct HyperDHT stream. Both peers advertise sequence numbers and tip hashes, exchange only missing records, validate signatures and dependencies, and compare the merged history hash. A peer can forward signed messages from an offline third party. A fork in a single writer's history stops the exchange.
- The chat order sorts by causal height and then event ID. Parents are always earlier than their children. Concurrent messages can move when another peer catches up. There is no global clock or finality checkpoint.
- [Workspace commands](../src/chat.blood) verify the log when reading it. The [segmented journal](../src/store.blood) appends new records under the room lock. The identity in `.peer-seed` and local history are unencrypted on disk. Use a private directory, avoid copying the identity to another writer and keep backups. The protocol cannot detect every local rollback without another copy.
- Limits are 64 writers including the owner (full mesh up to 16, automatic power-of-two Chord overlay above 16), 65,536 events including grants, 4,096 UTF-8 bytes per message and 16 MiB per room. Messages are single-line. This is a Portal-specific prototype inspired by Hypercore and Autobase. It has no Hypercore wire compatibility, Automerge document editing or relay support for room data.

#### Upgrading a room

Stop the old worker and back up both `.peer-seed` and the entire `.portal/` directory together before upgrading. The new executable reads existing rooms. The first write or incoming update copies their verified records to segments and replaces the legacy file with a commit record. **This is a one-way workspace migration.** Earlier binaries cannot open migrated rooms. Upgrade every peer before exceeding the previous 4,096-event or 2 MiB limit.

Each `.portal/segments/N.seg` holds up to 256 KiB. Records can span segments. Portal writes only the new suffix, then atomically publishes the 80-byte `.portal/cores` file with the owner, committed size, event count and a hash chain over the physical record order. Existing readers can finish reading an older prefix. A running worker verifies only new records on refresh. Opening a room still reads its committed bytes and keeps the history in memory. A valid local checkpoint saves the cost of replaying every signature and KV operation.

After a process interruption, bytes past the published end are ignored and replaced when the writer reaches them. A missing, truncated or corrupt committed history fails verification. Restore a consistent backup if this happens. Atomic publication does not force the data to stable media on each write. Sudden power loss can still lose data.

For throughput, send several JSON lines together through `watch --stdio`. Portal groups up to 32 consecutive writes already available in the same pipe read and returns their individual replies after publication. Reads flush preceding writes. Each request has its own signed record and error handling. Use an explicit KV `batch` for all-or-nothing changes to multiple keys.

Replicas transfer large backlogs in acknowledged pieces and verify the complete patch before publication. The 2 MiB frame bound stays independent of the room limit. A peer may buffer a full patch during catch-up.

#### Checkpoints and independent verification

The worker and CLI automatically try to save a [local checkpoint](../src/checkpoint.blood) after 2,048 additional events. A large incoming patch can cross the threshold in one commit. These commands work in a room directory.

| Command | Behavior |
|---|---|
| `portal status` | Prints the view hash and counts of events restored from the checkpoint and verified individually since it was saved. |
| `portal checkpoint` | Checks all signatures and dependencies, then atomically replaces the local index. Requires a segmented room containing at least one event. |
| `portal audit` | Ignores the index, verifies the entire committed history, and prints the independently computed view hash. |

The disposable `.portal/checkpoint` file contains a prefix digest, event offsets, IDs, causal heights and a key index including deletion winners. A keyed BLAKE2b tag ties the index to the local identity. Opening a room checks the tag and hashes the exact committed prefix, then checks each newer signed record. A missing, foreign or damaged index falls back to a full replay. Invalid committed records still fail verification. A failed automatic checkpoint never undoes a journal commit. Run `portal checkpoint` to rebuild explicitly.

Keep the index private. It contains unencrypted values. It never goes to peers. The fast path assumes exclusive control of the local identity and cannot detect rollback to a whole older copy. Use `portal audit` to check a local history independently of its cache and compare the view with another trusted writer.

**Command distinction** — `portal sync KEY` exchanges signed room events in both directions. `portal sync KEY DIR` pulls a folder snapshot in one direction. Each needs its matching server command.

## Replicated key-value store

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

The [Blood implementation](../src/kv.blood) borrows the ordered key, range, batch and versioned read ideas from [Hyperbee](https://github.com/holepunchto/hyperbee). Portal verifies its existing signed history and rebuilds an in-memory `std.BTreeMap` for each indexed read. There is no separate database to configure. Startup and replay cost grow with history. The on-disk and network formats are specific to Portal.

Use nonblank UTF-8 keys of up to 256 bytes. Keys and values are single-line text without control characters. A transaction must fit in 4,096 bytes after JSON encoding, including the operation names, quotes and escapes. The existing room limits apply across topics and keys.

## Sync a folder

Use the new `portal` executable on both machines. Without `--live`, each command handles one snapshot and exits. The sender only offers files to the receiver whose public key you specify. The receiver chooses the local destination. Both use a direct, encrypted HyperDHT connection.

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

### Live folder sync

Use the same identities as above. Keep the sender and receiver in their own private working directories. Start A first and wait for `LISTENING`.

```sh
# A owns the source folder
portal share PUBLIC_KEY_OF_B ./projects --live

# B keeps a local copy
portal sync PUBLIC_KEY_OF_A ./projects-copy --live
```

Both peers need a matching build and the same mode. After the initial copy, save a file on A and watch for another `SYNC` line. Applications on B can use ordinary filesystem operations. Press Ctrl+C on both ends to stop. A lost connection triggers a reconnect and a new comparison. To resume after quitting, rerun both commands with the same keys and directories. If a local edit conflicts, move that copy aside and restart the receiver.

- The sender combines bursts of OS notifications, checks file metadata and reuses hashes of unchanged files. It checks for missed changes every four seconds, falls back to 500 ms checks when watching is unavailable and periodically refreshes hashes. Rapid edits can collapse into one update. This follows file contents, not every write.
- A single changed file up to 16 KiB can travel with the index update. Larger files use fixed 64 KiB blocks. The receiver reuses matching blocks at the same offsets. Inserting bytes near the beginning can shift many blocks. Up to 1 MiB of requested data, including multiple files, travels per window.
- B assembles each file in a temporary file and checks the entire digest before publishing it. Allow space for both copies of the largest file. An application holding the old file open may need to reopen the path. A rename on A leaves the old name on B.
- `SYNC` reports files updated, files skipped and content bytes. `index_bytes` counts the index patch. Neither count includes transport overhead. Sender `elapsed_ms` covers scanning through acknowledgment and excludes notification delay and connection setup.

### What gets copied

- Regular files and directories, including empty ones. File permissions, timestamps and ownership stay local. Dot-prefixed entries (including `.peer-seed` and `.git`), entries flagged hidden on the sender, symlinks and special files are skipped. Hard-linked source files are refused. Review the visible files before sharing, since Portal does not use ignore files.
- B compares BLAKE2b-256 hashes and requests only missing or changed files. In one-time mode, each changed file is sent in full in blocks of up to 256 KiB, verified and atomically replaced. B saves the sender key and verified index in `.portal-sync` inside the copy. Keep that file for subsequent runs.
- Files removed on A stay on B. A missing file on B is restored. If B already has different content that doesn't match the previous sync, the run stops. Move the local version aside to keep it and retry. A different sender requires a separate destination.
- Use private, stable directories on both machines. Avoid concurrent writers and untrusted local access. The operation is atomic per file. If interrupted, completed files and directories remain. Repeat both commands to pick up missing files.

Both modes use a direct connection and keep changes one-way. The room worker runs separately. Limits per folder are 4,096 entries, 16 MiB per file, 256 MiB total file contents and a 2 MiB index. Relative paths are UTF-8 with up to 32 components and 1,024 bytes. Portable naming rules reject case collisions, traversal and Windows device names. One-time copies have a 15-minute budget. Live sessions stay open between batches. Both modes limit individual frame waits to 30 seconds.

## Relay a connection check

For agent rooms, see [using an always-on writer](../README.md#host-your-own-relay). This experimental relay feature is in the source build. The v0.3.0 installers still provide the direct-only CLI. Use a relay-capable build on all three machines. With no `--via`, peers keep the existing direct-only behavior.

Run each command from its own private directory with a stable identity. Set `umask 077` on Unix before creating the identity. Get each machine’s public key with `portal id`, then exchange only those public keys through a trusted channel. The shell variables below stand for the full public keys of the listener, dialer and relay.

1. On the relay, run `portal relay "$LISTENER_KEY" "$DIALER_KEY"`. Wait for `RELAY listening pinned=2`.
2. On the listener, run `portal listen "$DIALER_KEY" --via "$RELAY_KEY"`. Wait for `LISTENING`.
3. On the dialer, run `portal dial "$LISTENER_KEY" --via "$RELAY_KEY"`.
4. Check both endpoints for matching session fingerprints, 64 exchanges and PASS. The relay should report FORWARDED, 2,956 bytes in one direction and 2,912 in the other, then return to listening. Those are application bytes and exclude lower-level overhead.

`--via` forces a specific route. Each endpoint opens a pinned HyperDHT connection to the relay. The relay allows one pair at a time and forwards only the bounded Portal check transcript. Both endpoints must reach the relay over UDP. This does not automatically fail over or provide a general-purpose tunnel. A missing partner times out, so start the checks close together. For repeated checks, use `portal daemon` in place of `portal listen`.

Endpoints authenticate fresh box keys with signed messages bound to the role, intended peer and relay. The [Blood relay implementation](../src/relay.blood) calls the bundled libsodium library. The relay sees the endpoint identities, timing, frame lengths and signed public handshake material. It forwards the encrypted words. This framing has not had an independent security review. A relay can still drop traffic. A successful check of a forced route does not prove a direct route would have failed.

### Linux user service

Use [ops/portal-relay.service](../ops/portal-relay.service) on a system with a running systemd user manager. Put the executable in `~/.local/share/portal-metal/portal` inside a mode 700 directory. Create `peers.env` there with two lines, `PEER_A=` and `PEER_B=`, each followed by the respective 64-character public key. Keep the relay identity in that same private directory. Copy the unit into `~/.config/systemd/user/` and run

```sh
systemctl --user daemon-reload
systemctl --user enable --now portal-relay.service
systemctl --user status portal-relay.service
journalctl --user -u portal-relay.service -n 10
```

Restart only the Portal unit after updating the pins. Stop and disable with `systemctl --user disable --now portal-relay.service`. Check that the user manager persists after logout if continuous operation is needed.

## Run as a boot service and manage KV-driven A/B plugins

Register the room worker with your operating system so Portal restarts on reboot or crash:

```sh
portal service install [NAME]
portal service status [NAME]
portal service restart [NAME]
portal service uninstall [NAME]
```

Portal stores **all** plugin configuration in replicated Portal KV — there is no `.portal/plugins.json` file. Every room can define a **default set of plugins** asked of new and existing hosts (`plugins/defaults/<name>`), plus **per-host desired state and overrides** (`plugins/desired/@<host>/<name>`):

```sh
# 1. Initialize a room with the official signed plugin index + default telemetry plugin
portal init --defaults
# Or configure an existing room (omit URL to use the official signed latest index + defaults)
portal plugin init
portal plugin init https://example.com/plugins-index.json --signing-key SIGNER_PORTAL_ID --interval 60
portal plugin index

# 2. Manage the room's default plugin set (loaded automatically by every host joining the room)
portal plugin defaults
portal plugin default add telemetry run --interval auto
portal plugin default remove telemetry

# 3. Customize desired state for a specific host (overrides or extends room defaults on that host only)
portal plugin enable video --host build-1 send RECEIVER_KEY
portal plugin disable telemetry --host build-1
portal plugin unset telemetry --host build-1   # Revert build-1 back to the room default

# 4. Inspect, manually install, test, update, rollback, or sign an index
portal plugin status
portal plugin install video
portal plugin run video --self-check
portal plugin update [NAME]
portal plugin rollback NAME
portal plugin sign plugins-index.json
```

Each plugin maintains two local slots (`.portal/plugins/<name>/slots/{a,b}` plus `state.json`). Under `portal watch` / `portal service`, updates stage into the inactive slot, verify the Ed25519 index signature, SHA-256 digest and `<binary> --self-check`, then flip the active slot with `pending: true`. Staying healthy promotes the new slot (`pending: false`); crashing early automatically rolls back to the previous slot and records `failed_sha256` to prevent crash loops. All lifecycle transitions (`installed`, `started`, `promoted`, `rolled-back`, `exited`, `error`) are emitted to the built-in `logs` feed.

## Built-in mesh logs (`portal logs`), TUI (`portal tui`), and lazy `portal top`

`portal logs` is built directly into the core `portal` binary and backed by Portal's rolling sparse signed `logs` feed (1 h default retention, 30 s hot tail, lazy backfill, automatic secret redaction, **0** Autobase KV/room log growth):

```sh
portal logs query --since 10m --app plugin
portal logs tail --host build-1 --level warn
portal logs query --grep timeout -i --json
portal logs emit app info "deployment healthy"
portal logs pull --since 1h
portal logs local [PLUGIN_NAME [-n LINES]]
```

Inspect the entire room interactively with the pure-Blood 7-tab terminal dashboard:

```sh
portal tui                    # Tabs: 1 Overview (fleet telemetry), 2 Peers, 3 KV, 4 Chat, 5 Feeds, 6 Plugins, 7 Logs
portal tui --once --tab logs  # Single non-interactive snapshot
```

Request an on-demand OS & process snapshot (`p50`/`p95` CPU & RAM, PID, executable basename only — never full argv) from any host running the `telemetry` plugin without background process-table polling:

```sh
portal top --host build-1 --sort cpu --limit 10
portal top --host vm-eu --sort mem --limit 15
```

## Collaborative Markdown editing (`markdown` plugin · Fugue CRDT)

The signed `markdown` plugin (`portal-markdown`, pure Blood implementing the [Fugue List CRDT, arXiv:2305.00583](https://arxiv.org/abs/2305.00583)) lets every writer in a Portal room edit shared Markdown documents asynchronously (including offline) or live from any text editor with **maximal non-interleaving** and deterministic conflict resolution:

```sh
# Enable as a room default (every host loads it automatically from KV) or install locally
portal plugin install markdown
portal plugin run markdown --self-check

# Create and collaboratively edit a shared Markdown doc over Portal's signed log (md-<doc>)
portal plugin run markdown create notes --text "# Fleet Notes\n\n## Updates\n"
portal plugin run markdown append notes "- rosie: online"
portal plugin run markdown insert notes --at 24 "- build-1: RTX 5090 ready\n"
portal plugin run markdown edit notes --replace "# Fleet Notes" --with "# Fleet Notes (Live)"
portal plugin run markdown cat notes
portal plugin run markdown status notes

# Live bidirectional `.md` file sync — edit `notes.md` in any editor while peers edit concurrently!
portal plugin run markdown sync notes ./notes.md
```

Each edit produces surgical line-LCS + scalar-diff Fugue tree operations stored as signed `portal core append md-<doc>` events. Concurrent insertions at the exact same position form disjoint subtrees ordered deterministically by `(replica, counter)`, so passages never interleave and every peer converges to the exact same document hash regardless of delivery order or offline duration.

## Rolling sparse append-only feeds (`portal feed`)

For continuous time-series streams (such as host telemetry or sensor logs) that should never bloat the permanent room journal (`.portal/cores`), each authorized writer can append to per-topic rolling signed feeds (`.portal/feeds/<name>/<writer>/<chunk>.fseg`):

```sh
portal feed append telemetry '{"cpu":12}' --retain 3600
portal feed read telemetry --since 30
portal feed heads telemetry
portal feed cadence
portal feed pull telemetry WRITER_KEY --since 3600
```

- Old 64-record chunks outside `--retain` (default 1 hour) are pruned locally while `seq` and `prev_hash` stay monotonic forever.
- `portal watch` eagerly gossips only the hot 30-second tail across the Chord overlay under a dynamic mesh-wide byte budget (4 KB/s/node; cadence scales from 2 s up to 30 s with writer count).
- Older history (e.g., the full 1-hour window) is pulled lazily on demand with `portal feed pull` without broadcasting history to the rest of the mesh.

### Metal test bench

[ops/portal-metal](../ops/portal-metal) is an optional operator script for the configured Mac and Steam Deck test pair. It uses Dialtone for remote command execution and the Portal executable for all test traffic. Install the script as `~/.local/bin/portal-metal`. Each endpoint uses its own `~/.local/share/portal-metal/` directory containing the binary and local identity. On the Mac, place independently verified public keys there in `mac.pub`, `steamdeck-2.pub`, `vm-us.pub`, `vm-eu.pub` and `vm-asia.pub`. Do not copy identity files between hosts. Keep machine-specific files outside git.

```sh
portal-metal status
portal-metal test direct
portal-metal test us
portal-metal test eu
portal-metal test asia
portal-metal test all
```

The reported average divides the dialer's measured exchange duration by 64. It includes application and network time, excluding discovery and connection setup. Status queries report service state only. Use the test commands to verify traffic.
