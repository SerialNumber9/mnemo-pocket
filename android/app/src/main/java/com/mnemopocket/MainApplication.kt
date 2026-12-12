package com.mnemopocket

import android.app.Application
import com.facebook.react.PackageList
import com.facebook.react.ReactApplication
import com.facebook.react.ReactHost
import com.facebook.react.ReactNativeApplicationEntryPoint.loadReactNative
import com.facebook.react.defaults.DefaultReactHost.getDefaultReactHost
import com.mnemopocket.dream.DreamScheduler

class MainApplication : Application(), ReactApplication {

  override val reactHost: ReactHost by lazy {
    getDefaultReactHost(
      context = applicationContext,
      packageList =
        PackageList(this).packages.apply {
          add(MnemoDevicePackage())
          add(MnemoDownloadPackage())
        },
    )
  }

  override fun onCreate() {
    super.onCreate()
    loadReactNative(this)
    // No-op while DreamScheduler.ENABLED is false. This is the only call site;
    // without it flipping the switch would never take effect.
    if (DreamScheduler.ENABLED) DreamScheduler.schedule(this)
  }
}
