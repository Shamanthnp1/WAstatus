package com.wastatusvideo.statusdrop

import android.app.Activity
import io.flutter.plugin.common.BinaryMessenger

/**
 * Global (Google Play) edition: Google Play updates the app. The MAX
 * edition's version in src/max updates MAX from its GitHub releases.
 */
@Suppress("UNUSED_PARAMETER")
class UpdateChannel(activity: Activity) {
    fun register(messenger: BinaryMessenger) = Unit

    fun dispose() = Unit
}
