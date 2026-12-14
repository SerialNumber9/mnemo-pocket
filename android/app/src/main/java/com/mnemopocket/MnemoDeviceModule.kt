package com.mnemopocket

import android.app.ActivityManager
import android.content.ComponentCallbacks2
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.os.BatteryManager
import android.os.Debug
import android.os.Process
import android.os.StatFs
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.modules.core.DeviceEventManagerModule
import java.io.File

/**
 * Exposes Android hardware profiling (RAM, Vulkan GPU, battery, RSS),
 * model directory path, free disk space, and onTrimMemory pressure events to JS.
 */
class MnemoDeviceModule(private val reactCtx: ReactApplicationContext) :
  ReactContextBaseJavaModule(reactCtx), ComponentCallbacks2 {

  override fun getName(): String = "MnemoDevice"

  override fun initialize() {
    super.initialize()
    reactCtx.applicationContext.registerComponentCallbacks(this)
  }

  override fun invalidate() {
    reactCtx.applicationContext.unregisterComponentCallbacks(this)
    super.invalidate()
  }

  @ReactMethod
  fun getDeviceInfo(promise: Promise) {
    try {
      val am = reactCtx.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
      val mi = ActivityManager.MemoryInfo()
      am.getMemoryInfo(mi)

      val hasVulkan =
        reactCtx.packageManager.hasSystemFeature(PackageManager.FEATURE_VULKAN_HARDWARE_LEVEL)
      val rss = readProcessRss(am)

      val map = Arguments.createMap().apply {
        putDouble("totalRamBytes", mi.totalMem.toDouble())
        putDouble("availRamBytes", mi.availMem.toDouble())
        putDouble("rssBytes", rss.bytes.toDouble())
        putString("rssSource", rss.source)
        putBoolean("gpuAccel", hasVulkan)
        putString("modelsDir", "${reactCtx.filesDir.absolutePath}/models")
        putString("snapshotsDir", "${reactCtx.filesDir.absolutePath}/kv_snapshots")
      }
      promise.resolve(map)
    } catch (e: Exception) {
      promise.reject("DEVICE_INFO_ERR", e)
    }
  }

  private data class RssReading(val bytes: Long, val source: String)

  /**
   * The RSS budget uses PSS as its estimate. Ask the system about our own PID
   * because the direct Debug probe can report zero in a release process.
   */
  private fun readProcessRss(manager: ActivityManager? = null): RssReading {
    val amKb = try {
      val am = manager ?: reactCtx.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
      am.getProcessMemoryInfo(intArrayOf(Process.myPid()))
        .firstOrNull()?.totalPss?.toLong() ?: 0L
    } catch (_: Exception) {
      0L
    }
    if (amKb > 0L) return RssReading(amKb * 1024L, "activity_manager")

    val debuggable = (reactCtx.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0
    if (debuggable) {
      val debugKb = try {
        Debug.getPss()
      } catch (_: Exception) {
        0L
      }
      if (debugKb > 0L) return RssReading(debugKb * 1024L, "debug_pss")
    }
    return RssReading(0L, "none")
  }

  @ReactMethod
  fun getRssReading(promise: Promise) {
    try {
      val rss = readProcessRss()
      val map = Arguments.createMap().apply {
        putDouble("bytes", rss.bytes.toDouble())
        putString("source", rss.source)
      }
      promise.resolve(map)
    } catch (e: Exception) {
      promise.reject("RSS_ERR", e)
    }
  }

  @ReactMethod
  fun getProcessRss(promise: Promise) {
    try {
      promise.resolve(readProcessRss().bytes.toDouble())
    } catch (e: Exception) {
      promise.reject("RSS_ERR", e)
    }
  }

  // Older JS bundles use this name and need the same release-safe probe.
  @ReactMethod
  fun getRssBytes(promise: Promise) = getProcessRss(promise)

  @ReactMethod
  fun getPowerState(promise: Promise) {
    try {
      val intent = reactCtx.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
      val status = intent?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) ?: -1
      val charging =
        status == BatteryManager.BATTERY_STATUS_CHARGING ||
          status == BatteryManager.BATTERY_STATUS_FULL
      val level = intent?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
      val scale = intent?.getIntExtra(BatteryManager.EXTRA_SCALE, 100) ?: 100
      val pct = if (level >= 0 && scale > 0) level.toDouble() / scale.toDouble() else 1.0

      val map = Arguments.createMap().apply {
        putBoolean("charging", charging)
        putDouble("batteryLevel", pct)
      }
      promise.resolve(map)
    } catch (e: Exception) {
      promise.reject("POWER_ERR", e)
    }
  }

  /**
   * Free bytes available on the volume that holds `path`.
   *
   * The path need not exist yet (`filesDir/models` is created on first
   * download): walk up to the nearest existing ancestor so a not-yet-created
   * models directory still reports its real volume. Resolves a Double because
   * the JS bridge only carries doubles.
   */
  @ReactMethod
  fun getFreeSpace(path: String, promise: Promise) {
    try {
      if (path.isBlank()) throw IllegalArgumentException("Path is required")
      var target = File(path)
      while (!target.exists()) {
        target = target.parentFile
          ?: throw IllegalArgumentException("No existing ancestor for $path")
      }
      val stat = StatFs(target.absolutePath)
      promise.resolve(stat.availableBytes.toDouble())
    } catch (e: Exception) {
      promise.reject("FREE_SPACE_ERR", e)
    }
  }

  @ReactMethod
  fun addListener(eventName: String) {}

  @ReactMethod
  fun removeListeners(count: Int) {}

  /** True when [path] is an existing file inside this app's private files directory. */
  @ReactMethod
  fun fileExists(path: String, promise: Promise) {
    try {
      val safe = resolveAppPrivate(path)
      promise.resolve(safe.isFile)
    } catch (e: Exception) {
      promise.reject("ARCHIVE_FS_ERR", e)
    }
  }

  /** Creates [path] (and parents) as a directory inside app-private storage. */
  @ReactMethod
  fun makeDirs(path: String, promise: Promise) {
    try {
      val safe = resolveAppPrivate(path)
      if (!safe.isDirectory && !safe.mkdirs()) {
        throw IllegalStateException("无法创建目录：${safe.absolutePath}")
      }
      promise.resolve(null)
    } catch (e: Exception) {
      promise.reject("ARCHIVE_FS_ERR", e)
    }
  }

  /** Overwrites [path] with UTF-8 [contents]; parents must exist already. */
  @ReactMethod
  fun writeTextFile(path: String, contents: String, promise: Promise) {
    try {
      val safe = resolveAppPrivate(path)
      safe.writeText(contents, Charsets.UTF_8)
      promise.resolve(null)
    } catch (e: Exception) {
      promise.reject("ARCHIVE_FS_ERR", e)
    }
  }

  @ReactMethod
  fun readTextFile(path: String, promise: Promise) {
    try {
      val safe = resolveAppPrivate(path)
      promise.resolve(safe.readText(Charsets.UTF_8))
    } catch (e: Exception) {
      promise.reject("ARCHIVE_FS_ERR", e)
    }
  }

  /** Lists `.json` export files under app-private `<filesDir>/<subDir>`, newest first. */
  @ReactMethod
  fun listArchiveExports(subDir: String, promise: Promise) {
    try {
      val array = Arguments.createArray()
      val dir = resolveAppPrivate("${reactCtx.filesDir.absolutePath}/$subDir")
      if (dir.isDirectory) {
        dir
          .listFiles()
          ?.filter { it.isFile && it.name.endsWith(".json") }
          ?.sortedWith(compareByDescending<File> { it.lastModified() }.thenByDescending { it.name })
          ?.forEach { file ->
            array.pushMap(
              Arguments.createMap().apply {
                putString("name", file.name)
                putDouble("size", file.length().toDouble())
                putDouble("mtimeMs", file.lastModified().toDouble())
              }
            )
          }
      }
      promise.resolve(array)
    } catch (e: Exception) {
      promise.reject("ARCHIVE_FS_ERR", e)
    }
  }

  /**
   * Resolves a user-supplied path and refuses anything outside `filesDir`.
   * The UI only ever shows app-private paths, but this guards a hand-typed
   * path from reading/writing elsewhere in the sandbox (or the models dir).
   */
  private fun resolveAppPrivate(path: String): File {
    val root = reactCtx.filesDir.canonicalFile
    val target = File(path).canonicalFile
    if (target != root && !target.path.startsWith(root.path + File.separator)) {
      throw SecurityException("路径必须位于应用私有目录内")
    }
    return target
  }

  override fun onTrimMemory(level: Int) {
    if (level >= ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW) {
      reactCtx
        .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
        .emit("MnemoTrimMemory", level)
    }
  }

  override fun onConfigurationChanged(newConfig: Configuration) {}

  @Deprecated("Deprecated in Java")
  override fun onLowMemory() {
    onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL)
  }
}
