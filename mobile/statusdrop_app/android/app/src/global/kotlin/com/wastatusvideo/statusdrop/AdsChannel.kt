package com.wastatusvideo.statusdrop

import android.app.Activity
import io.flutter.plugin.common.BinaryMessenger

/**
 * Global (Google Play) edition: no ads and no ad SDK. The MAX edition's
 * version in src/max shows Unity rewarded ads. The Dart side never calls
 * this channel in this edition.
 */
@Suppress("UNUSED_PARAMETER")
class AdsChannel(activity: Activity) {
    fun register(messenger: BinaryMessenger) = Unit

    fun dispose() = Unit
}
