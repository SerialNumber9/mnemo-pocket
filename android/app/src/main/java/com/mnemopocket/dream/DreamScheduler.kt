package com.mnemopocket.dream

import android.content.Context
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import java.util.concurrent.TimeUnit

/**
 * Registers the periodic DreamWorker tick.
 *
 * `ENABLED` is the native half of a two-layer kill switch (docs §6); the JS
 * half is `HEADLESS_DREAM_ENABLED` in src/platform/headlessDreamTask.ts. Both
 * must be flipped together — there is no cross-language single source of truth.
 *
 * KEEP: an existing "mnemo-dream" periodic work (e.g. from a previous install
 * run) is not reset, so repeated Application startups cannot shift the
 * schedule window.
 */
object DreamScheduler {
  /**
   * Off by default. Turning this on is only the first step: the device-side
   * checks in docs §5 must pass first, because on Android 8+ the worker's
   * startService may be silently blocked (see DreamWorker).
   */
  const val ENABLED = false

  private const val UNIQUE_WORK_NAME = "mnemo-dream"
  private const val MIN_PERIOD_MINUTES = 15L

  fun schedule(context: Context) {
    if (!ENABLED) return
    val request =
        PeriodicWorkRequestBuilder<DreamWorker>(MIN_PERIOD_MINUTES, TimeUnit.MINUTES).build()
    WorkManager.getInstance(context)
        .enqueueUniquePeriodicWork(UNIQUE_WORK_NAME, ExistingPeriodicWorkPolicy.KEEP, request)
  }
}
