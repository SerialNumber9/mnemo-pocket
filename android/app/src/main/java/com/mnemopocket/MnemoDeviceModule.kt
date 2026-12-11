package com.mnemopocket

import android.app.ActivityManager
import android.content.ComponentCallbacks2
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.os.BatteryManager
import android.os.Debug
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.modules.core.DeviceEventManagerModule

/**
 * Exposes Android hardware profiling (RAM, Vulkan GPU, battery, RSS),
 * model directory path, and onTrimMemory pressure events to JS.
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
      val rssBytes = Debug.getPss() * 1024L

      val map = Arguments.createMap().apply {
        putDouble("totalRamBytes", mi.totalMem.toDouble())
        putDouble("availRamBytes", mi.availMem.toDouble())
        putDouble("rssBytes", rssBytes.toDouble())
        putBoolean("gpuAccel", hasVulkan)
        putString("modelsDir", "${reactCtx.filesDir.absolutePath}/models")
        putString("snapshotsDir", "${reactCtx.filesDir.absolutePath}/kv_snapshots")
      }
      promise.resolve(map)
    } catch (e: Exception) {
      promise.reject("DEVICE_INFO_ERR", e)
    }
  }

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

  @ReactMethod
  fun addListener(eventName: String) {}

  @ReactMethod
  fun removeListeners(count: Int) {}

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
