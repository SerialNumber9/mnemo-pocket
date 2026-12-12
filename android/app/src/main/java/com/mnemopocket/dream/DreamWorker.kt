package com.mnemopocket.dream

import android.content.Context
import android.util.Log
import androidx.work.Worker
import androidx.work.WorkerParameters

/**
 * Periodic no-op worker behind the background-extraction scheduling evaluation
 * (docs/background-extraction-scheduling.md).
 *
 * Safety boundary — this worker must NEVER:
 *   - read or write the memory database (it lives in the JS/op-sqlite layer and
 *     is not reachable from native anyway),
 *   - load the llama model (a freshly spawned process has no controlled model
 *     state, and loading here would break the foreground/background engine
 *     exclusion enforced by ResourceMutex),
 *   - perform any network access.
 *
 * The headless-JS trigger is intentionally left unimplemented: how/whether a
 * Worker may startService a HeadlessJsTaskService subclass under background
 * start restrictions has to be verified on a real device first. Until then
 * this worker only proves that WorkManager wakes the process on schedule.
 */
class DreamWorker(appContext: Context, params: WorkerParameters) : Worker(appContext, params) {

  override fun doWork(): Result {
    Log.i("MnemoDreamWorker", "periodic tick")
    // TODO("Trigger the headless extraction path once verified on-device:
    //  startService(Intent(applicationContext, DreamHeadlessService::class.java))
    //  where DreamHeadlessService extends HeadlessJsTaskService and returns a
    //  HeadlessJsTaskConfig for a JS-registered task key. See the evaluation
    //  doc §2 for the exact API chain and its unverified assumptions.")
    return Result.success()
  }
}
