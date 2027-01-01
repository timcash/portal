# Portal checkpoint benchmarks

[Overview](../README.md) · [Run the tests](development.md#checkpoint-tests-on-real-peers) · [Storage format](guide.md#storage-and-replication)

The [tested revision](https://github.com/timcash/portal/commit/451ad3b423fdad5dbca8f9b1e9fc83fb40af3885) passed the final replication and recovery run on **11 of 11 remote hosts**. The separate storage-only run also passed on all 11. These measurements describe the source build with the [native cleanup patch](../NATIVE.md#hyperdht-callback-lifetime). The v0.3.0 release predates rooms and checkpoints.

## Local restart cost

On an Apple silicon Mac, the storage test opened the same 8,192-event room in a fresh process six times per command, alternating the order. Every command returned the same history hash.

| Command | Median | Individual times in ms |
|---|---:|---|
| `portal status` | 16.8 ms | 16.89, 16.74, 16.72, 16.77, 16.85, 16.84 |
| `portal audit` | 283.2 ms | 284.78, 316.32, 283.76, 282.39, 282.34, 282.67 |

The 327,832-byte checkpoint reduced median startup time by a factor of 16.9. Both paths read the committed journal and keep the history in memory. Indexed startup authenticates the checkpoint, hashes the covered bytes and verifies any newer signed records. An audit independently verifies every record. This comparison measures local opening cost only.

## Remote replication and recovery

Each row represents a fresh room in one run. Dialtone deployed SHA-256 checked binaries and ran the commands. Portal transferred the signed history over HyperDHT. The coordinator was a Mac. Ten targets used the metal management channel. Legion used its authorized main alias.

| Target | Catch-up (s) | Full audit (ms) | Indexed (ms) | Worker retries |
|---|---:|---:|---:|---:|
| `build-1` | 7.75 | 157 | 31 | 0 |
| `cell001-debug-1` | 68.70 | 244 | 29 | 3 |
| `jetson-13` | 6.88 | 336 | 30 | 0 |
| `jetson-9` | 8.65 | 337 | 29 | 0 |
| `legion-metal` | 8.58 | 161 | 25 | 0 |
| `quest-3s` | 4.51 | 233 | 25 | 0 |
| `revpi210503` | 7.51 | 491 | 19 | 0 |
| `steamdeck-2` | 8.16 | 255 | 28 | 0 |
| `vm-asia` | 7.52 | 269 | 27 | 0 |
| `vm-eu` | 7.48 | 223 | 33 | 0 |
| `vm-us` | 8.16 | 217 | 27 | 0 |

Catch-up includes worker startup, management calls, polling, retries and stopping the worker. Audit and indexed times are single command launches on the remote host with the same 2,058 events. Use repeated measurements before drawing conclusions about small differences between devices.

**Connection caveat.** Earlier attempts to reach `cell001-debug-1` timed out with the Mac, US and EU hosts as owners. In the final run, `jetson-9` owned that room. The test needed three worker retries and one delayed stop. Matching audits prove all three writers converged. They cannot tell us which pair carried each message.

### What a pass means

1. The target received 2,057 events over the network, including a deleted key and more than 2 MiB of history. Portal automatically built a local index.
2. The target wrote one more event offline. Reopening the room restored 2,057 events and verified one new record.
3. The test damaged the disposable checkpoint. Portal verified all 2,058 records and returned the same history hash.
4. The target rebuilt the checkpoint, restarted its worker and sent its offline write back. Every participant independently audited the same history.
5. With the target worker stopped, the test altered a signed grant. Both indexed startup and a full audit rejected the changed record. Each trial removed its temporary files.

## Reproduce

Run the local checks in a [development checkout](development.md#build-from-source).

```sh
./portal-dev verify
./portal-dev api-test
./portal-dev storage-test --limits --live
./portal-dev system-test --live --messages 128
```

The following commands require the [configured test hosts and matching platform builds](development.md#checkpoint-tests-on-real-peers). Check the discovered targets before comparing counts. The default set includes only supported peers that are online.

```sh
./portal-dev metal-test --list
./portal-dev metal-test --legion-main --storage-only > storage.jsonl
./portal-dev metal-test --legion-main --jobs 3 --owner-for cell001-debug-1=jetson-9 > network.jsonl
```

## LAN route checks

In a separate test of the LAN-aware build, the Mac and Steam Deck both reported `lan` on the initial sync and again after restarting the worker. The US cloud host, Jetson 9 and two Windows hosts reported `direct` at both ends. Each pair independently verified the same 2,058 events within its room. The US host also failed a deliberate `--require-lan` check, as expected for a remote connection.

The route check compares the peer address selected by HyperDHT with the device’s IPv4 interfaces and subnet masks when the stream opens. It does not measure the physical path of every packet or test internet-free discovery. See [the test setup](development.md#checkpoint-tests-on-real-peers) to repeat it.

## Blood 0.0.30 end-to-end & Holepunch comparison (Apple silicon Mac)

Measured on Blood `0.0.30` (`portal` executable `2.1 MB`, `portal-markdown` `507 KB`) against the upstream Holepunch stack (Autobase, Hyperbee, Hypercore, Corestore, Hyperswarm):

### Portal vs Holepunch (`./portal-dev compare --rounds 2 --messages 128 --probes 12 --kv-probes 12`)

| Target | Engine | Rounds | Chat p50 / p95 ms | KV p50 / p95 ms | Confirmed messages/s |
|---|---|---:|---:|---:|---:|
| local | **Portal** | 2 | **6 / 14** | **9 / 15** | **1,080** |
| local | Holepunch | 2 | 24 / 34 | 17 / 24 | 300 |

### Local KV (`./portal-dev compare --local-kv`, 512 keys, 3 rounds)

| Engine | Insert (ms) | Overwrite (ms) | Reopen & read 512 keys (ms) |
|---|---:|---:|---:|
| **Portal** | 569 – 822 | 520 – 694 | **23.4 – 35.2** |
| Autobase | 1,264 – 1,490 | 1,333 – 1,726 | 60.3 – 71.2 |
| Hyperbee (single-writer) | 215 – 253 | 155 – 228 | 47.2 – 80.2 |

### Storage, Live P2P, and 24-Writer Chord Scale (`storage-test`, `system-test --live`, `scale-test --writers 24`)

- **Segmented local writes (`storage-test`):** `3,711 – 4,529 writes/s` sustained up to 8,064 existing events; 8,192-event reopen `25.1 ms` indexed vs `370.4 ms` full audit (**14.8× faster**).
- **Live 3-writer HyperDHT (`system-test --live --messages 128`):** `live_delivery` p50 `74 ms` / p95 `92 ms`; `live_append` p50 `23 ms` / p95 `35 ms` (`166/s`); `burst_convergence` `995 ms`; offline recovery `3,697 ms`.
- **24-writer live Chord overlay (`scale-test --writers 24`):** `79` peer links (vs `276` full-mesh), **8.0 MB** median RSS (`8.2 MB` max), 24-writer concurrent KV convergence in **111 ms**, owner-offline Chord-only convergence in **104 ms**, 24/24 independent audits matched.
