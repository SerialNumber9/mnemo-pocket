package com.mnemopocket.dream

import android.content.Context
import android.content.Intent
import android.util.Log
import androidx.work.Worker
import androidx.work.WorkerParameters

/**
 * Periodic worker behind the background-extraction scheduling
 * (docs/background-extraction-scheduling.md §6).
 *
 * Safety boundary — the native side must NEVER:
 *   - read or write the memory database (the JS/op-sqlite layer owns it),
 *   - access the network.
 *
 * Model use moved: this worker never loads a model. The JS headless task it
 * wakes may load the *background* GGUF, but only in the no-UI case and only
 * after the switch/backlog/model/battery gates, and it unloads immediately
 * when the cycle ends.
 *
 * Unverified on device: on Android 8+ the background execution limits may make
 * `startService` throw `IllegalStateException` every time, in which case this
 * worker quietly does nothing. That is the first item on the device checklist.
 * A fallback (not implemented here) is a `CoroutineWorker` that calls
 * `setForeground` first, or moving the work into a `JobService`.
 */
class DreamWorker(appContext: Context, params: WorkerParameters) : Worker(appContext, params) {

  override fun doWork(): Result {
    if (!DreamScheduler.ENABLED) {
      Log.i("MnemoDreamWorker", "disabled")
      return Result.success()
    }
    return try {
      applicationContext.startService(
          Intent(applicationContext, DreamHeadlessService::class.java))
      Log.i("MnemoDreamWorker", "started DreamHeadlessService")
      Result.success()
    } catch (e: Exception) {
      // Background start restrictions: report the cause explicitly rather than
      // just logging the exception, and return success so WorkManager does not
      // turn a blocked start into a retry storm.
      Log.w("MnemoDreamWorker", "startService blocked by background limits", e)
      Result.success()
    }
  }
}
