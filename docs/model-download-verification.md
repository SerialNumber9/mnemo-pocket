# On-demand model download verification

Scope: regression coverage only; production downloader/engine/UI changes live on
the core, engine, and hub branches.

## Coverage

- `src/core/__tests__/modelDownload.test.ts` (from `feature/model-download-core`)
  covers private-directory validation, state transitions, resume/dedupe/cancel,
  size/ETag/SHA checks, and error/delete/redownload flows.
- `src/platform/__tests__/downloadCoordinator.test.ts` adds edge cases around the
  coordinator: private-path enforcement at construction (including
  `/data/local/tmp` and external-storage rejection), identical retry requests for
  native resume, cancel-without-delete, error classification, late/terminal
  progress events, delete-before-redownload, and listener lifecycle. These run
  under the `platform` Jest project (RN preset, since the module imports
  `react-native`).
- `src/platform/__tests__/downloadBridge.test.ts` exercises `nativeDownloadBridge`
  against a fake `NativeModules.MnemoDownload` through the real
  `NativeEventEmitter`: forwarding, progress delivery/removal, rejection
  propagation, the fail-closed paths when the module is absent, and
  `fallbackModelsDir`.
- `src/platform/__tests__/nativeDownloadContract.test.ts` reads
  `MnemoDownloadModule.kt` and pins the native invariants the JS contract depends
  on: private `filesDir/models`, `.part` + `Range`/`If-Match` resume, restart when
  `Range` is ignored, etag-change rejection, cooperative cancel, size → SHA-256 →
  ETag validation, HF-https-only source, safe flat file names, sidecar cleanup,
  chunk clamping, and the `MnemoDownloadProgress` event.
- `__tests__/ModelHubDownloads.test.tsx` covers the RN Model Hub contract:
  manual download trigger, progress/error labels, cancel/delete buttons, and
  disabled busy state. The mocked context keeps it independent of native code.
- `__tests__/App.test.tsx` covers App startup: native device info, download
  bridge, LLM engine, and SQLite are mocked; the render timeout is 15000ms.
  Assertions bound device-info/listener calls to at most one, so a startup
  effect loop fails instead of timing out.
- `docs/android-download-device-checklist.md` is the on-device verification
  checklist (HF download, resume, cancel, delete/redownload, permissions, low
  storage, weak network) that covers what Jest cannot execute.

## Commands

```bash
npm test -- --runInBand
npm run typecheck
npm run lint
```

`jest.config.js` defines three projects: `core` (node environment),
`app` (`__tests__/**/*.test.tsx`), and `platform`
(`src/platform/**/__tests__/**/*.test.ts`). The `platform` project uses the RN
preset because `modelDownloadBridge.ts` imports `react-native`; do not move those
tests under `src/core` or they will fail to resolve `NativeModules`.

Run the full suite at least three consecutive times when validating the App
render: Jest's 5s default masked intermittent slow starts in earlier full runs.
`App.test.tsx` should complete well under its explicit 15000ms timeout; a hang
now indicates a real render loop rather than slow native initialization.

## Known behavior pinned by the new tests (report, do not fix here)

- `fallbackModelsDir()` returns `device.modelsDir` for any platform when the
  snapshot provides one (the `Platform.OS !== 'android'` branch still yields the
  dir), and returns `''` for an empty-string `modelsDir` rather than `null`.
- `ModelDownloadCoordinator.pathFor()` passes `modelsDir` through verbatim, so a
  trailing slash produces a double slash. The native module resolves the final
  path from `filesDir`, so this is cosmetic; normalise in a follow-up if it
  matters to logging.
- `MnemoDownloadModule` has an empty `if` block guarding stale partials
  (`partial.exists() && existingEtag == null && …`). It is a no-op today; a
  follow-up should either delete the stale partial or document why it is kept.

## Expected merge conflicts

- `src/core/__tests__/modelDownload.test.ts`, `src/platform/modelDownload.ts`,
  `src/core/device/tiers.ts`: already present from the merged core commit.
- `__tests__/ModelHubScreen.test.tsx` from `shou/mnemo-ui` replaces the older
  context-based hub API with a `downloadController` prop and may conflict with
  `__tests__/ModelHubDownloads.test.tsx` on the hub contract. Drop or rewrite
  this test if the controller-based UI wins the merge.
- `__tests__/App.test.tsx` will conflict with any branch that also edits the
  render test; keep the native mocks and 15000ms timeout.
