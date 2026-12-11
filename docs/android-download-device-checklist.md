# Android device verification checklist: on-demand GGUF download

Use this checklist to verify the behavior of the native downloader from
`android/app/src/main/java/com/mnemopocket/MnemoDownloadModule.kt` on a real
device. The Jest suite (`src/platform/__tests__/`) pins the JS contract and the
Kotlin invariants, but Range handling, filesystem layout, permissions, and
storage-pressure behavior can only be confirmed on-device.

App id: `com.mnemopocket`
Private models directory: `/data/user/0/com.mnemopocket/files/models`
(referred to below as `$MODELS`). Nothing may be written to
`/data/local/tmp`, `/sdcard`, or any world-readable path.

Remote sources (checked into `src/core/device/tiers.ts`):

| Model     | File (flat name in `$MODELS`)           | Size (bytes) | SHA-256             |
| --------- | --------------------------------------- | ------------ | ------------------- |
| 0.8B      | `Qwen3.5-0.8B-Unredacted-MAX.Q8_0.gguf` | 811843584    | `f76bec02…53bf59`   |
| 2B        | `Qwen3.5-2B-Unredacted-MAX.Q8_0.gguf`   | 2012012544   | `96b8c31a…f7278944` |
| 4B        | `Qwen3.5-4B-Unredacted-MAX.Q8_0.gguf`   | 4482402720   | `1dbef110…43f1398`  |
| embedding | `bge-small-zh-v1.5-q8_0.gguf`           | 26472640     | `5a88d266…abb12039` |

## 0. Setup

- [ ] `adb devices` shows the target device; `adb shell getprop ro.build.version.sdk` ≥ 24.
- [ ] Install a debug build: `npm run android`.
- [ ] Terminal A: `adb logcat -s ReactNativeJS:V MnemoDownload:V AndroidRuntime:E`.
- [ ] Terminal B (inspect private storage; debug builds are debuggable):
      `adb shell run-as com.mnemopocket ls -la files/models`.
- [ ] Note free space: `adb shell df -h /data`.
- [ ] Baseline: `$MODELS` is empty (or only contains files you expect).

Record the device model, Android version, and network used for each run.

## 1. Hugging Face download (happy path)

Trigger a download from Model Hub → 按需下载 → 下载.

- [ ] Progress text advances (`下载中 N% (x/y MB)`); total matches the table above.
- [ ] Only user action starts the transfer — opening the hub does not download.
- [ ] During transfer, `$MODELS` contains `<file>.part` (and no `.meta` yet):
      `adb shell run-as com.mnemopocket ls -la files/models`.
- [ ] No file appears under `/data/local/tmp`:
      `adb shell ls -la /data/local/tmp` (should not list any `.gguf`/`.part`).
- [ ] On completion, `<file>.part` is replaced by `<file>` and `<file>.meta` exists.
- [ ] `adb shell run-as com.mnemopocket stat -c %s files/models/<file>` equals the expected size.
- [ ] UI shows `已下载`; the file appears under `已下载模型` with the right MB.
- [ ] `.part`/`.meta` never appear in the installed list.
- [ ] Because the request carries `sha256`, a corrupted transfer must fail with
      an integrity error and leave no final file (see §6).

## 2. Resume (Range) behavior

The native module resumes from the existing `.part` offset and sends
`Range: bytes=<offset>-` plus `If-Match: <etag>` when an etag is known.

- [ ] Start the 2B (or 4B) download and let progress pass ~30%.
- [ ] Force-stop the app mid-transfer: `adb shell am force-stop com.mnemopocket`.
- [ ] Confirm a non-empty partial remains:
      `adb shell run-as com.mnemopocket stat -c %s files/models/<file>.part`.
- [ ] Relaunch, open Model Hub, tap 下载 again.
- [ ] The transfer resumes: first progress event is near the previous byte count,
      not 0. Verify with `adb logcat` progress lines and/or a proxy (see §8).
- [ ] A request sent to the server includes `Range: bytes=<offset>-` (proxy or
      `tcpdump`); the response is `206 Partial Content` with a `Content-Range`.
- [ ] Final file size and SHA-256 match the table; `.part` is gone.
- [ ] If the server ignores Range (returns `200`), the download restarts cleanly
      from 0 and still finishes with the correct size/hash.
- [ ] If the remote changed while paused (etag mismatch), the download fails with
      「Remote model changed while resuming」 rather than appending bad bytes;
      tapping 下载 again restarts from a clean state.

## 3. Cancel

- [ ] Start a download, let it reach ~20%, tap 取消.
- [ ] Within a few seconds no further progress events arrive in `adb logcat`.
- [ ] UI shows `已取消（可重试，断点保留）`.
- [ ] `<file>.part` still exists and its size is stable (poll twice).
- [ ] No final `<file>` exists and no `.meta` was written.
- [ ] Network traffic for that transfer stops (`adb shell` proxy counters or the
      progress log going quiet).
- [ ] Tapping 下载 again resumes from the retained `.part` (see §2).
- [ ] Cancel on an idle model (no active transfer) is a no-op — no crash.

## 4. Delete / redownload

- [ ] With a completed model installed, tap 删除.
- [ ] `$MODELS` no longer contains `<file>`, `<file>.part`, or `<file>.meta`:
      `adb shell run-as com.mnemopocket ls -la files/models`.
- [ ] UI returns to `未下载`; the model disappears from `已下载模型`.
- [ ] Delete while a transfer is in progress cancels it first, then removes files;
      no orphan `.part` remains.
- [ ] Tap 下载 again → full redownload completes; size and SHA-256 match.
- [ ] Delete one model does not touch the others in `$MODELS`.

## 5. Permissions / storage location

The manifest requests only `android.permission.INTERNET`; no external storage
permission should be needed because everything stays in app-private storage.

- [ ] `adb shell dumpsys package com.mnemopocket | grep -i permission` shows
      `INTERNET` and no `WRITE_EXTERNAL_STORAGE`/`READ_EXTERNAL_STORAGE`/`MANAGE_EXTERNAL_STORAGE`.
- [ ] Downloads succeed with no runtime permission prompt.
- [ ] All model files live under `/data/user/0/com.mnemopocket/files/models`
      (owner `u0_aXXX`, not world-readable). Spot-check with:
      `adb shell run-as com.mnemopocket ls -la files/models`.
- [ ] `adb shell ls -la /data/local/tmp` and `/sdcard/Download` do not contain
      model files after a full cycle.
- [ ] On Android 13+, notifications/other prompts are unrelated to downloads (no
      storage prompt appears).
- [ ] App still downloads after a cold boot / fresh install with default grants.

## 6. Integrity, size and ETag validation

- [ ] Tamper test: with a paused `.part`, append junk bytes
      (`adb shell run-as com.mnemopocket sh -c 'echo junk >> files/models/<file>.part'`)
      then resume. The size/SHA check must fail with an integrity/size error and
      no final file is produced.
- [ ] Local file already present but wrong size → a re-download replaces it
      (validation checks size first, then SHA-256, then ETag).
- [ ] Corrupt the remote view with an HTTP proxy (truncate the response). Expect
      `Model size mismatch` or `Integrity check failed`; the `.part` remains but
      never becomes a final file.
- [ ] A `.meta` with a different URL is not reused for a new URL (fresh etag
      path).

## 7. Low storage

- [ ] Fill `/data` until < 1 GB free: `adb shell df -h /data`; keep the 4B model
      (~4.2 GB) as the test target.
- [ ] Start the download. Expect a clean failure (`失败：…`) from the native
      write/rename, not an app crash or ANR.
- [ ] The app remains responsive; the Model Hub still renders.
- [ ] Free space, tap 下载 again; the download completes.
- [ ] No partial corruption is left installed: a failed run must not show
      `已下载` and must not load into the engine.
- [ ] Restart the app while storage is nearly full: startup still succeeds and
      falls back to the mock engine.

## 8. Weak network

Simulate with the emulator/device network settings, or a proxy/throttle
(`adb shell settings put global http_proxy …` or an on-device proxy app).

- [ ] Throttle to ~2G (e.g. 100 kbps): progress updates remain smooth and the UI
      stays responsive (chunked 1 MiB reads keep memory bounded).
- [ ] Airplane mode mid-download → download fails with an error state; `.part`
      is retained.
- [ ] Restore network and retry → resumes from the retained offset (Range 206).
- [ ] Flip Wi-Fi ↔ cellular mid-download → either resumes or fails cleanly; no
      half-written final file.
- [ ] High-latency server (add 2–5 s latency): the 20 s connect / 60 s read
      timeouts do not fire spuriously; a genuinely stalled server eventually
      fails instead of hanging forever.
- [ ] Rapid start/cancel/start cycles do not wedge the active-file lock
      (`activeFiles`); a later 下载 still starts, and there is no
      "download already running" stuck state.

## 9. Expected-failure / negative checks

- [ ] A non-HF URL is rejected by the native parser (error text: only Hugging
      Face HTTPS sources are allowed); no file is written.
- [ ] A file name containing `/`, `\`, or `..` is rejected (error text: invalid
      model file name).
- [ ] With the native module absent (e.g. unit-test build), the UI shows the
      unsupported message rather than crashing.
- [ ] App startup with no models does not auto-download; model status is `未下载`.

## Reporting

For each failure include: device/Android version, network profile, step,
`adb logcat` excerpt, `adb shell run-as com.mnemopocket ls -la files/models`
output, and free-space reading. File a bug with the exact step number from this
checklist.
