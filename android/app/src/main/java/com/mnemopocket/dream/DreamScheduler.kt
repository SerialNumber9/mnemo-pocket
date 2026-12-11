package com.mnemopocket.dream

import android.content.Context
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import java.util.concurrent.TimeUnit

/**
 * Registers the periodic DreamWorker tick. Currently NOT called from anywhere:
 * see docs/background-extraction-scheduling.md §7 — enabling this requires the
 * CI (dependency resolution / manifest merge) and on-device checks to pass
 * first. To enable, add `DreamScheduler.schedule(this)` inside
 * `MainApplication.onCreate()`.
 *
 * KEEP: an existing "mnemo-dream" periodic work (e.g. from a previous install
 * run) is not reset, so repeated Application startups cannot shift the
 * schedule window.
 */
object DreamScheduler {
  private const val UNIQUE_WORK_NAME = "mnemo-dream"
  private const val MIN_PERIOD_MINUTES = 15L

  fun schedule(context: Context) {
    val request =
        PeriodicWorkRequestBuilder<DreamWorker>(MIN_PERIOD_MINUTES, TimeUnit.MINUTES).build()
    WorkManager.getInstance(context)
        .enqueueUniquePeriodicWork(UNIQUE_WORK_NAME, ExistingPeriodicWorkPolicy.KEEP, request)
  }
}
