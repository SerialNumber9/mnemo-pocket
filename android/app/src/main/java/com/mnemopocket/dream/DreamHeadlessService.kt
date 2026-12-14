package com.mnemopocket.dream

import android.content.Intent
import com.facebook.react.HeadlessJsTaskService
import com.facebook.react.bridge.Arguments
import com.facebook.react.jstasks.HeadlessJsTaskConfig

/**
 * Hosts the `MnemoDream` JS headless task (docs/background-extraction-scheduling.md §6).
 *
 * The JS side decides everything: it no-ops while the App UI is alive, probes
 * the backlog read-only, and only then loads the background GGUF. Native only
 * wakes the process and hands over control.
 *
 * Two things here are load-bearing and must not be "optimised":
 *
 *  - `isAllowedInForeground = true`. RN's `HeadlessJsTaskContext.startTask`
 *    uses `check()`: with the flag false and a RESUMED host it throws
 *    `IllegalStateException` on the UI thread — a process crash, not a
 *    skipped task. Foreground avoidance is JS case A, not this flag.
 *  - The wake lock acquired by `startTask` needs `android.permission.WAKE_LOCK`
 *    in the merged manifest (declared in AndroidManifest.xml). Without it the
 *    acquire throws `SecurityException` on the main thread.
 */
class DreamHeadlessService : HeadlessJsTaskService() {
  override fun getTaskConfig(intent: Intent?): HeadlessJsTaskConfig {
    return HeadlessJsTaskConfig(
        "MnemoDream",
        Arguments.createMap(),
        // Explicit 10 minutes. The default (0) means "no timeout", so one
        // wedged cycle would pin the React instance forever.
        10 * 60_000L,
        // MUST stay true — false crashes on a RESUMED host (see class doc).
        true,
    )
  }
}
