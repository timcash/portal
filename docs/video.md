# Hype & Telemetry Video Creation

This guide documents the visual direction, data discipline, and local Blood-ecosystem pipeline used to produce Portal hype videos, explainers, and tactical telemetry briefings.

## Visual Direction

Portal videos should look like a **hard sci-fi tactical command-center game** rather than a cute mascot cartoon or generic slide deck:

- **Digital Voxel & Cellular-Automaton Aesthetic:** Represent nodes, agents, and distributed state as sharp, angular **3D micro-voxels** operating on a **Conway's Game of Life (`B3/S23`)** cellular lattice. Teleportation and state transitions dissolve and reform as digital glider/voxel patterns rather than organic or cartoon characters.
- **H3 Hexagonal Planet:** Show global deployments on a holographic **Uber H3 geodesic hex-tiled Earth** hovering over an obsidian command console, highlighting active regional H3 cells (for example US-West `822837fffffffff`, Europe `821f9ffffffffff`, Asia `822f5ffffffffff`) joined by crisp geodesic relay arcs.
- **Command-Center HUD:** Use dark obsidian backdrops (`#04080E`), chamfered translucent HUD panels (`#070E18DC`), phosphor cyan (`#38F3FF`), emerald (`#34F5A4`), and amber (`#FFB84D`) telemetry accents, animated ratio bar gauges, rotating H3 hex targeting reticles, and live-stepping Conway's Game of Life voxel matrices.
- **Numbers & Verified Measurements Only:** Every spoken line and on-screen figure must come directly from the checked-out codebase and reproducible test runs — never fabricated or rounded into marketing claims.

## Mandatory Pre-Production Measurements

Before scripting or rendering, collect fresh numbers directly from the repository and benchmark CLI:

```sh
# 1. Exact codebase size & binary footprint
find src dev -name '*.blood' -not -path '*/target/*' | sort | xargs wc -l | tail -n 5
find src -name '*.blood' | sort | xargs wc -l | tail -n 3
ls -lh portal && stat -f '%z bytes' portal
blood --version && git rev-parse --short HEAD

# 2. Automated tests, lint, and dead-code check
./portal-dev verify

# 3. Real benchmarks (Portal vs Holepunch, Chord scale, checkpoints, feeds)
./portal-dev compare --rounds 2 --messages 128 --probes 12 --kv-probes 12 --json > comparison.jsonl
./portal-dev compare-report comparison.jsonl
./portal-dev scale-test --writers 24
./portal-dev storage-test
```

Pin every number in the script and HUD (LOC, file/package counts, binary byte sizes, RTT p50/p95, msg/s, Chord links vs full mesh, convergence ms, median RSS, checkpoint reopen speedup, feed chunk/budget limits, gate counts, and test totals) to those measured outputs.

## Built-In Blood Video Generator (`./portal-dev video`)

The repository ships a pure **Blood `0.0.30`** Bloodshot project generator in [dev/video/](../dev/video/):

```sh
./portal-dev video wide --sheet      # 1920x1080 15 s overview hype cut + contact sheet + QA
./portal-dev video square --sheet    # 1080x1080 social cut
./portal-dev video tall --sheet      # 1080x1920 vertical cut
./portal-dev video explain --sheet   # 1920x1080 60 s 6-chapter architecture explainer
./portal-dev video all --sheet       # Render all hype shapes
```

Outputs are written to `dev/video/out/` (gitignored `.json`, `.mp4`, and `-sheet.png`).

## Full Local Production Stack (Voice + Music/SFX + Video)

For narrated command-center briefings and custom hype reels, combine three local Blood-ecosystem tools — zero cloud APIs or paid TTS services required.

### 1. Voiceover: Witness `v0.3.0` (`Harper` Voice)

[Witness](https://github.com/chris9154/witness/releases/tag/v0.3.0) (MIT) is a prebuilt Blood binary running the 112 MB **Phonon** model locally on CPU (~25–40× realtime, 24 kHz mono WAV).

1. **Download and verify SHA-256** against the release `SHA256SUMS` (never pipe an installer into a shell):
   - macOS Apple Silicon: `witness-0.3.0-macos-arm64.tar.gz`
   - Linux x86_64: `witness-0.3.0-linux-x86_64.tar.gz`
   - Windows x86_64: `witness-0.3.0-windows-x86_64.zip`

   ```sh
   mkdir -p ./witness
   curl -fsSL -o ./witness/witness-0.3.0-macos-arm64.tar.gz \
     https://github.com/chris9154/witness/releases/download/v0.3.0/witness-0.3.0-macos-arm64.tar.gz
   curl -fsSL -o ./witness/SHA256SUMS \
     https://github.com/chris9154/witness/releases/download/v0.3.0/SHA256SUMS
   (cd ./witness && grep witness-0.3.0-macos-arm64.tar.gz SHA256SUMS | shasum -a 256 -c -)
   tar -xzf ./witness/witness-0.3.0-macos-arm64.tar.gz -C ./witness
   ln -sf witness-0.3.0-macos-arm64/witness ./witness/witness
   ```

2. **Fetch Phonon once and verify `Harper`:**

   ```sh
   ./witness/witness --version
   ./witness/witness voices | grep -i harper
   ./witness/witness get
   ./witness/witness --check --voice Harper
   ```

3. **Generate speech and verify non-silent audio:**
   - Witness refuses to overwrite an existing file (`rm -f` first).
   - Exit code must be `0` (`3` means a sentence came out silent).
   - Use `--seed N` for deterministic takes, `--file -` for stdin, and check `ffmpeg -af volumedetect` (target mean around `-20` to `-25 dB`).
   - Wrap this in a small `say-harper "text" [out.wav|out.mp3] [--seed N]` script that deletes any existing target, passes `--voice Harper`, supports `-` stdin via `--file -`, and optionally converts `.mp3` via `ffmpeg`.

### 2. Tactical Score & Foley SFX: Bloodsynth `0.23.0`

[Bloodsynth](https://github.com/LordEmonad/bloodsynth) renders 48 kHz stereo float32 synthesizer music and physical/UI soundscapes completely offline.

- **Isolated toolchain:** Build Bloodsynth inside its own checkout with its pinned Blood `0.0.23` `.toolchain/bin/blood` so Portal's default Blood `0.0.30` toolchain remains untouched.
- **Polyphonic Tactical Score (`forge preset` + `forge render`):**
  - Export JSON templates with `bloodsynth forge preset <ID>`, set `"note"` (MIDI pitch) and `"duration_ms"`, and render deterministic WAV tones via `bloodsynth forge render <preset.json> <out.wav>`.
  - Recommended sci-fi command-center palette (e.g., D minor @ 120 BPM):
    - `#276` *Deep Bass Pulse* (driving 8th-note sub pulse)
    - `#776` *Deep Machine Pulse* (syncopated metallic telemetry percussion)
    - `#82` *Wired Glass Pulse* (crisp arpeggio sequencer)
    - `#426` *Deep Strings Swell* (dark tactical pad)
- **Sample-Accurate Telemetry & Scene-Switch SFX (`sound sheet`):**
  - Author a JSON cue sheet (`schema: 1`, `frames` at 48 kHz, millisecond `at: { ticks, scale: 1000 }`) using built-in Bloodsynth voices (`Sub drop`, `Latch`, `Sweep`, `Key tick`, `Click`, `Confirm`, `Mechanism`, `Riser`, `Zip`, `Glide`) and render with:

  ```sh
  bloodsynth sound sheet sfx-sheet.json sfx.wav --master
  ```

### 3. Compositing, Cellular Grids & QA: Bloodshot `0.1.2`

[Bloodshot](https://github.com/anomalyco/bloodshot) composites 3D plates, vector HUDs, live Conway's Game of Life grids, H3 hex overlays, and multi-track audio deterministically on Metal.

#### Critical Bloodshot Invariants

Keep every project within Bloodshot's strict preflight rules:

| Constraint | Rule | Practical Pattern |
|---|---|---|
| **Simultaneous video layers** | **≤ 64** per frame on Metal | Batch static grid lines, borders, and Conway's Game of Life cells into multi-subpath `path` clips instead of one `solid` per cell. |
| **Vector `path` limits** | Requires `"viewbox": [W, H]` and **1..256 commands** per path | Split dense Game of Life generations into ≤ 48 live cells (`48 × 5 = 240` commands) across 1–2 tracks. |
| **Text lines & wrapping** | **≤ 16 lines** per clip; **no automatic word-wrap** | Insert explicit `\n` breaks and run an automated horizontal/vertical overflow check before rendering. |
| **Zero font substitution** | CoreText fallback fails preflight | Query exact PostScript names via `bloodshot project fonts --search <name>` (`Menlo-Bold`, `Menlo-Regular`, `Futura-CondensedExtraBold`) and stick to native glyphs / ASCII. |
| **Track non-overlap** | Clips on the same `track` cannot overlap in time | Keep border bars, HUD layers, and stepped Game of Life chunks on distinct tracks. |
| **Audio fade & ducking** | `audio_qa` rejects `sof_chop` / `eof_chop` | Duck music under Harper with `gain_db` keyframes (`-15 dB` under voice, `-8` to `-9.5 dB` between sectors) and give full-length music/SFX tracks `fade_in >= 10` and `fade_out >= 14` frames. |

#### Render, QA & Contact Sheet Checklist

Never ship a video without running all four checks and visually inspecting the rendered contact sheet:

```sh
# 1. Preflight & integrated loudness check
bloodshot project validate project.json --preflight
bloodshot project loudness project.json --target -16 --ceiling -1

# 2. Render master on Metal & package fast-start H.264 for playback/web
bloodshot project render project.json -o master.mp4
ffmpeg -y -hide_banner -loglevel error -i master.mp4 \
  -c:v libx264 -crf 20 -preset medium -pix_fmt yuv420p \
  -c:a copy -movflags +faststart final.mp4

# 3. Picture + Audio QA (must report BOTH picture_qa PASS and audio_qa PASS)
bloodshot audio final.mp4 --replace --out final-audio.wav
bloodshot qa --video final.mp4 --audio final-audio.wav

# 4. Generate a labeled contact sheet and visually inspect every frame
bloodshot sheet --in final.mp4 --frames 240,980,1700,2480 --cols 2 --tile-w 640 --labels --out sheet.png
```

Confirm on the contact sheet that:
- Zero text lines clip or overflow their HUD panel borders.
- Ratio bar gauges and sequential gate ticks align cleanly inside blank line spacing without touching text.
- Bottom sector progress indicators align directly beneath their labels.
- Live Conway's Game of Life grids and H3 hexagonal overlays remain sharp and unobstructed over the 3D background plates.
