<div align="center">

<h1>MnemoPocket</h1>

<p><strong>Local-first on-device AI companion engine for Android — chat, memory, and inference all stay on your phone</strong></p>

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache%202.0-blue.svg" alt="License: Apache-2.0" /></a>
  <img src="https://img.shields.io/badge/Platform-Android%20(API%2024%2B)-3DDC84?logo=android&logoColor=white" alt="Platform: Android" />
  <img src="https://img.shields.io/badge/React%20Native-0.89.0-61DAFB?logo=react&logoColor=black" alt="React Native 0.89.0" />
  <img src="https://img.shields.io/badge/TypeScript-6.0-3178C6?logo=typescript&logoColor=white" alt="TypeScript 6.0" />
</p>

<p>
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
</p>

</div>

---

MnemoPocket is an **Android-only** React Native app (React Native 0.89.0 + React 19.3.0, New Architecture) built around a unit-testable TypeScript **memory kernel**. It profiles device hardware to pick local GGUF models, distills conversations in the background into structured facts and episodic memories, and combines FTS5 + vector search for hybrid recall so your companion remembers what matters over time.

## Key Features

### Local Models & Hardware Tiering

On first launch, MnemoPocket reads total device RAM and Vulkan/GPU acceleration support to recommend a tier (users can manually override it in Model Hub):

| Tier | Criteria (`src/core/device/tiers.ts`) | Foreground Model | Background Model | `n_ctx` |
| --- | --- | --- | --- | --- |
| Tier 1 | Total RAM ≤ 8 GiB, or no GPU accel | Qwen3.5 0.8B `Q8_0` | Shared foreground (time-sliced mutex) | 3072 |
| Tier 2 | 8 GiB < RAM ≤ 12 GiB with GPU accel | Qwen3.5 2B `Q8_0` | Qwen3.5 0.8B `Q8_0` | 4096 |
| Tier 3 | RAM > 12 GiB (not flagged non-flagship SoC) | Qwen3.5 4B `Q8_0` | Qwen3.5 2B `Q8_0` | 4096 |

RAM classification adds a 0.5 GiB tolerance (8 GB phones typically report ~7.4 GiB) and targets a peak RSS budget below 55% of physical memory.

### Background Memory Extraction

- `BackgroundDreamer`: Reads unprocessed dialogue windows, runs JSON-schema-constrained extraction on the background model, and writes facts, episodic capsules, mood deltas, and future event triggers.
- `AutoDreamScheduler`: Triggers after 60 s in the background; backs off exponentially (60 s → 300 s) when skipped (battery ≤ 30% and unplugged, no persona, or foreground busy); drains backlog up to 5 rounds per background session.
- `ResourceMutex`: Ensures foreground and background models never co-reside in RAM. If the user sends a message during extraction, foreground requests preemption via `engine.stop()`; extraction aborts cleanly **without writing partial results** so messages stay queued for retry.
- Android `onTrimMemory` cancels pending timers and aborts in-flight extraction.

### Memory Kernel: Fact Graph + Hybrid Retrieval

- `FactStore`: Structured facts (`entity` / `attribute` / `value`). Matching values reinforce confidence; high-confidence conflicts supersede old facts; low-confidence conflicts are stored as `uncertain` while keeping the valid fact intact; user-edited or locked facts are never overwritten by background extraction.
- `EpisodicStore`: Hybrid retrieval combining Top-10 FTS5 (`trigram` tokenizer) + Top-10 vector search (`bge-small-zh`). Scoring weights cosine similarity (0.65) + BM25 (0.35), multiplied by category half-life decay (chitchat 7 d / habits 45 d / life events 365 d) and access-count boost. Automatically falls back to pure FTS when `sqlite-vec` or the embedding model is unavailable.
- A 300 ms typing pause triggers lookahead prefetching so recalled context is ready before send.
- Session KV snapshots are saved under app-private `kv_snapshots` to cut cold-start prefill latency.

### Proactive Care

- Future events extracted in the background enter `TriggerStore` (`pending → ready`). Due triggers appear as dismissible cards in the chat view: tap to receive or dismiss to ignore.
- Personas maintain `valence` / `intimacy` / `trust` state vectors that map into mood labels injected into prompt assembly.

### Memory Inspector & Archive Import/Export

- Six tabs: Valid Profile, Episodic Capsules, Uncertain (with badge count), Locked, Supersession Timeline, and Mood Dashboard.
- Edit facts (auto-locked on save), delete, unlock, accept/discard uncertain facts, delete episodic capsules, and inspect attribute history.
- Versioned JSON archives export to `<filesDir>/exports/` with timestamped filenames; imports deduplicate deterministically and only fill missing rows without overwriting local edits.

### Model Download Manager

- `ModelDownloadCoordinator`: Manual downloads with resumable transfers (`Range` / `If-Match`), cancel, delete, and retry.
- Pre-checks free disk space (`model size + 512 MiB` headroom) before starting.
- Verifies integrity via size → SHA-256 → ETag; files are stored strictly under app-private `files/models`.
- Automatically rebinds foreground/background engines and the embedder after install or deletion.

## Architecture

```text
┌───────────────────────────┬──────────────────────────────────┐
│ src/ui —— React Native UI                                    │
│   ChatScreen · MemoryInspector · ModelHub                    │
│   AppContext: wires engines, DB, mutex, scheduler, downloads │
└───────────────────────────┬──────────────────────────────────┘
                            │
┌───────────────────────────▼──────────────────────────────────┐
│ src/core —— Pure TypeScript (unit-tested in Node)            │
│                                                              │
│  orchestrator/  chat → prefetch → prompt → inference → DB    │
│  extraction/    BackgroundDreamer / AutoDreamScheduler       │
│  memory/        FactStore · EpisodicStore · TriggerStore     │
│  prompt/        token budget & ChatML assembly               │
│  device/tiers   hardware tiering & model catalog             │
│  runtime/       ResourceMutex (fg/bg exclusion)              │
│  db/            SqlDriver abstraction + schema / migrations  │
└───────────────────────────┬──────────────────────────────────┘
                            │
┌───────────────────────────▼──────────────────────────────────┐
│ src/platform —— Native Adapters                              │
│  op-sqlite (FTS5 / sqlite-vec) · llama.rn (GGUF)             │
│  Android modules: device info / downloader / archive I/O     │
└──────────────────────────────────────────────────────────────┘
```

## Quick Start

Requirements:

- Node.js ≥ 22.11.0 (`engines` in `package.json`)
- JDK 17, Android SDK (`compileSdk` / `targetSdk` 37, `minSdk` 24)
- NDK 28.2.13676358, CMake 3.30.5 (for compiling `llama.cpp` and `op-sqlite`)

```bash
npm install

# Build debug APK (requires Android SDK)
cd android && ./gradlew assembleDebug

# Or install on a connected device / start Metro
npm run android
```

You can also open `android/` directly in Android Studio.

Release builds require signing: configure `storeFile` / `storePassword` / `keyAlias` / `keyPassword` in `android/keystore.properties` (git-ignored) or via `MNEMO_KEYSTORE_FILE`, `MNEMO_KEYSTORE_PASSWORD`, `MNEMO_KEY_ALIAS`, `MNEMO_KEY_PASSWORD`. Release builds fail fast if signing is missing and never fall back to the debug keystore.

## Testing & Checks

```bash
npm test -- --runInBand   # 3 Jest projects: core (Node), app (RN), platform (RN)
npm run test:core         # pure TS memory kernel only
npm run typecheck         # tsc --noEmit
npm run lint              # eslint .
```

CI workflows:

- `.github/workflows/ci.yml`: Runs doc-ref checks, typecheck, lint, and tests on Node 22.
- `.github/workflows/android.yml`: Builds debug and release APKs with pinned SDK / NDK / CMake versions and uploads artifacts.

## Models & Privacy

- Models are downloaded on demand in GGUF format from public Hugging Face repositories:
  - Chat models: `prithivMLmods/Qwen3.5-abliterated-MAX-AIO-GGUF`
  - Embedding model (optional): `CompendiumLabs/bge-small-zh-v1.5-gguf`
- **Zero telemetry or cloud uploads**: aside from user-initiated model downloads, all chats, facts, memories, embeddings, and exports stay strictly on device.

## License

Released under the [Apache-2.0](LICENSE) License, Copyright © 2026 SerialNumber9.

Model weights are not distributed with this repository; downloaded GGUF weights remain subject to their respective Hugging Face repository licenses.

## Disclaimer

- Local model outputs may be inaccurate, incomplete, or outdated and do not constitute medical, legal, or financial advice.
- This project uses abliterated / uncensored models; users are solely responsible for evaluating output appropriateness and safety.
