# Direct QUIC audio and video preview

Use `portal-media` to send an encoded MPEG transport stream from one computer to another. It shares the regular Portal identity format and peer discovery. It runs separately from the room and file workers. The public installers do not include this experiment.

**Latest is the default.** Senders and receivers keep one pending picture and up to two short audio units each. Each track moves forward independently. A new picture replaces an unfinished older one immediately. A stalled player may skip pictures when it catches up. Use a low-buffer player because Portal cannot flush data already inside a decoder, OS pipe or sound device.

## Build and try it

From a [configured checkout](development.md#build-from-source) on macOS or Linux, install a recent stable Rust toolchain with Cargo on the build machine. The adapter builds from the pinned [Cargo lockfile](../dev/media/Cargo.lock). Use the resulting executable on the same target platform.

```sh
./portal-dev media-build
./portal-dev media-test
```

The second command also needs Node.js 22+ and recent FFmpeg with lavfi, libx264, libopus and readrate controls. It generates four seconds of test patterns and a tone, streams them at playback speed between two fresh identities, counts emitted units and decodes the output. No microphone, camera or personal media is used.

On a Mac with VideoToolbox, compare the hardware encoder using the same test. Software fallback is disabled for this run.

```sh
PORTAL_MEDIA_ENCODER=h264_videotoolbox ./portal-dev media-test
```

For a live pipeline, replace `-c:v libx264 -preset veryfast -tune zerolatency` with `-c:v h264_videotoolbox -allow_sw 0 -realtime 1 -bf 0`. Keep the pixel format, transport options and keyframe interval. `first_output_ms` in the local test runs from encoder launch to the first encoded bytes emitted by the receiver. It excludes connection setup and display latency.

## Two machines

Put the matching `portal-media` executable on each machine. Run `portal-media id` in a private working directory on each side. Use the same directory for the subsequent command. Exchange only the public keys. Stop any other Portal listener using the same identity or create a separate identity for media.

On the sender, start a source you have permission to share. Replace the uppercase key placeholders with the other machine's public key. For a local clip with both audio and video, use FFmpeg to pace and encode it.

```sh
ffmpeg -nostdin -v error -re -i clip.mp4 -map 0:v:0 -map 0:a:0 \
  -c:v libx264 -pix_fmt yuv420p -preset veryfast -tune zerolatency -g 1 \
  -b:v 5M -c:a libopus -b:a 64k -muxdelay 0 -pes_payload_size 0 \
  -omit_video_pes_length 0 -mpegts_flags +pat_pmt_at_frames -f mpegts pipe:1 |
  portal-media send RECEIVER_KEY
```

Wait for `LISTENING`. On the receiving machine, choose a fresh output path.

```sh
portal-media recv SENDER_KEY > received.ts
```

For live viewing with an optional player, use this receiver command instead.

```sh
portal-media recv SENDER_KEY | ffplay -flags low_delay -framedrop -i pipe:0
```

FFmpeg is optional at runtime. If your application already emits paced 188-byte MPEG-TS packets, pipe them directly into `portal-media send`. Pace the input at its natural rate. Dumping an entire file into latest mode can discard most of it. The live profile expects one independently decodable frame per length-delimited PES, 188-byte TS packets, video PID 256, audio PID 257 and PMT PID 4096. Keep each PES payload below 65,535 bytes including its optional PES header. If the encoder exceeds that limit, lower its bitrate or resolution. Independent H.264 frames cost more bandwidth at comparable quality. Use [live folder sync](guide.md#live-folder-sync) when every byte must arrive.

## Network behavior

1. [Blood](../dev/media/host.blood) checks the peer key and exchanges per-session public certificates and UDP ports over the pinned HyperDHT connection. Only the observed IPv4 address is used. The control connection then closes.
2. The receiver connects to the sender's new UDP port. The [Quinn adapter](../dev/media/src/lib.rs) uses mutual TLS with ephemeral certificates and checks each leaf against the certificate exchanged by Portal. No long-term Portal private key is passed to the adapter.
3. [Latest mode](../dev/media/src/latest.rs) uses `portal-live/1`. Each [QUIC datagram](https://www.rfc-editor.org/rfc/rfc9221.html) carries a track, sequence, fragment number, unit length and up to six TS packets. The sender queues media without awaiting capacity or delivery. There is no media retransmission, gap timer or repair pass. QUIC still handles congestion and transport acknowledgments. A reliable stream signals start and end only.
4. If a fragment goes missing, the receiver discards the incomplete unit when a newer unit on that track arrives. Out-of-order fragments of the current unit can still complete it. The source and sink drop queued audio older than 40 ms and queued video older than 65 ms. These are local queue limits. They do not bound network or display latency.
5. Media goes to stdout and diagnostics go to stderr at the end. Compare `LATEST` and `PLAYED`. `incomplete` counts partial units and `superseded` counts replacements and expired units. Entirely missing units never enter the receiver's counts. `rtt_us` estimates transport round-trip time and excludes capture, buffering, decoding and display.

## Optional checked mode

Add `--checked` after the key on **both** commands to use the earlier transport for conventional MPEG-TS sources. It uses `portal-ts/2`, bounded reordering, one parity packet per eight data packets and an end-of-stream count. It waits up to 45 ms on a sequence gap. Multiple missing packets per group can still lose data. Run `PORTAL_MEDIA_MODE=checked ./portal-dev media-test` for a strict byte comparison. This mode and latest mode negotiate distinct protocols.

Start on a shared LAN. HyperDHT still needs discovery connectivity. The sender's additional UDP port must be reachable. HyperDHT hole punching does not automatically open that port. No ICE, media relay, adaptive encoding or built-in device capture is included. The route label describes the rendezvous endpoint. A direct connection across arbitrary NATs is unverified.

## Reproduce a LAN trial

Use the [existing peer test setup](development.md#checkpoint-tests-on-real-peers) with a matching Linux media build named `portal-media-x64` or `portal-media-arm` under `dev/metal/bin/`.

```sh
./portal-dev media-test --node steamdeck-2 --require-lan
```

Dialtone stages the binary and starts the receiver. Media travels over the Portal QUIC connection. The remote test checks the receiver's complete-unit counts. In checked mode it compares SHA-256 and decodes the matching input locally. Neither remote test requires a decoder on the receiving device. The test removes its temporary directories.
