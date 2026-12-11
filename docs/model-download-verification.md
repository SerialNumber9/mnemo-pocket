# On-demand model download verification

Scope: regression coverage only; production downloader/engine/UI changes live on
the core, engine, and hub branches.

## Coverage

- `src/core/__tests__/modelDownload.test.ts` (from `feature/model-download-core`)
  covers private-directory validation, state transitions, resume/dedupe/cancel,
  size/ETag/SHA checks, and error/delete/redownload flows.
- `__tests__/ModelHubDownloads.test.tsx` covers the RN Model Hub contract:
  manual download trigger, progress/error labels, cancel/delete buttons, and
  disabled busy state. The mocked context keeps it independent of native code.
- `__tests__/App.test.tsx` covers App startup: native device info, download
  bridge, LLM engine, and SQLite are mocked; the render timeout is 15000ms.
  Assertions bound device-info/listener calls to at most one, so a startup
  effect loop fails instead of timing out.

## Commands

```bash
npm test -- --runInBand
npm run typecheck
npm run lint
```

Run the full suite at least three consecutive times when validating the App
render: Jest's 5s default masked intermittent slow starts in earlier full runs.
`App.test.tsx` should complete well under its explicit 15000ms timeout; a hang
now indicates a real render loop rather than slow native initialization.

## Expected merge conflicts

- `src/core/__tests__/modelDownload.test.ts`, `src/platform/modelDownload.ts`,
  `src/core/device/tiers.ts`: already present from the merged core commit.
- `__tests__/ModelHubScreen.test.tsx` from `shou/mnemo-ui` replaces the older
  context-based hub API with a `downloadController` prop and may conflict with
  `__tests__/ModelHubDownloads.test.tsx` on the hub contract. Drop or rewrite
  this test if the controller-based UI wins the merge.
- `__tests__/App.test.tsx` will conflict with any branch that also edits the
  render test; keep the native mocks and 15000ms timeout.
