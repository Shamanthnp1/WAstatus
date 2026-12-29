package com.wastatusvideo.statusdrop

import android.app.Activity
import android.content.Context
import android.content.pm.ApplicationInfo
import android.os.Handler
import android.os.Looper
import com.unity3d.ads.IUnityAdsInitializationListener
import com.unity3d.ads.IUnityAdsLoadListener
import com.unity3d.ads.IUnityAdsShowListener
import com.unity3d.ads.UnityAds
import com.unity3d.ads.UnityAdsShowOptions
import com.unity3d.ads.metadata.MetaData
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel

/**
 * MAX edition: one Unity rewarded ad unlocks 24 hours of sending.
 *
 * The pass is kept on the phone (MAX has no server account). If no ad can be
 * shown (no fill, offline, Unity unreachable), the caller lets the user send
 * anyway: an ad problem must never block a delivery.
 */
class AdsChannel(private val activity: Activity) {
    companion object {
        const val CHANNEL = "com.wastatusvideo.statusdrop/ads"

        /**
         * Unity Ads Android Game ID (Unity Cloud > Monetization > Ad units).
         * Not a secret: it is in every app that shows Unity ads. Empty turns
         * the ads (and the 24-hour pass) off.
         */
        private const val UNITY_GAME_ID = "800566599"
        private const val PLACEMENT = "Rewarded_Android"
        private const val PASS_MS = 24L * 60L * 60L * 1000L
        private const val LOAD_TIMEOUT_MS = 20_000L
        private const val PREFS = "ads"
        private const val PASS_UNTIL = "passUntil"
        private const val CONSENT = "personalised"
    }

    private enum class InitState { IDLE, STARTING, READY, FAILED }

    // Lazy: this object is made before the activity has a context.
    private val prefs by lazy { activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE) }
    private val main = Handler(Looper.getMainLooper())
    private var initState = InitState.IDLE
    private val afterInit = mutableListOf<(Boolean) -> Unit>()
    private var pending: MethodChannel.Result? = null
    private var attempt = 0

    private val testMode: Boolean
        get() = (activity.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0

    fun register(messenger: BinaryMessenger) {
        MethodChannel(messenger, CHANNEL).setMethodCallHandler(::handle)
    }

    fun dispose() {
        pending = null
        main.removeCallbacksAndMessages(null)
    }

    private fun handle(call: MethodCall, result: MethodChannel.Result) {
        when (call.method) {
            "status" -> result.success(status())
            "setConsent" -> {
                prefs.edit().putBoolean(CONSENT, call.argument<Boolean>("personalised") == true).apply()
                applyConsent()
                result.success(status())
            }
            "showRewarded" -> showRewarded(result)
            else -> result.notImplemented()
        }
    }

    private fun status(): Map<String, Any?> = mapOf(
        "configured" to UNITY_GAME_ID.isNotBlank(),
        "passUntilMs" to prefs.getLong(PASS_UNTIL, 0L),
        "consentAsked" to prefs.contains(CONSENT),
        "personalised" to prefs.getBoolean(CONSENT, false),
        "testMode" to testMode,
    )

    /** GDPR and US-state privacy signals, before ads load. Off unless the user said yes. */
    private fun applyConsent() {
        val personalised = prefs.getBoolean(CONSENT, false)
        MetaData(activity.applicationContext).apply {
            set("gdpr.consent", personalised)
            commit()
        }
        MetaData(activity.applicationContext).apply {
            set("privacy.consent", personalised)
            commit()
        }
    }

    private fun ensureInitialized(done: (Boolean) -> Unit) {
        when (initState) {
            InitState.READY -> return done(true)
            InitState.STARTING -> {
                afterInit.add(done)
                return
            }
            InitState.IDLE, InitState.FAILED -> Unit
        }
        initState = InitState.STARTING
        afterInit.add(done)
        applyConsent()
        UnityAds.initialize(
            activity.applicationContext,
            UNITY_GAME_ID,
            testMode,
            object : IUnityAdsInitializationListener {
                override fun onInitializationComplete() {
                    main.post { finishInit(true) }
                }

                override fun onInitializationFailed(
                    error: UnityAds.UnityAdsInitializationError?,
                    message: String?,
                ) {
                    main.post { finishInit(false) }
                }
            },
        )
    }

    private fun finishInit(ok: Boolean) {
        initState = if (ok) InitState.READY else InitState.FAILED
        val waiting = afterInit.toList()
        afterInit.clear()
        waiting.forEach { it(ok) }
    }

    private fun showRewarded(result: MethodChannel.Result) {
        if (UNITY_GAME_ID.isBlank()) {
            result.success(outcome("unavailable"))
            return
        }
        if (pending != null) {
            result.error("AD_BUSY", "An ad is already loading.", null)
            return
        }
        pending = result
        val thisAttempt = ++attempt
        main.postDelayed({ if (thisAttempt == attempt) finish("unavailable") }, LOAD_TIMEOUT_MS)
        ensureInitialized { ok ->
            if (thisAttempt != attempt) return@ensureInitialized
            if (!ok) return@ensureInitialized finish("unavailable")
            UnityAds.load(PLACEMENT, object : IUnityAdsLoadListener {
                override fun onUnityAdsAdLoaded(placementId: String?) {
                    main.post { if (thisAttempt == attempt && pending != null) show(thisAttempt) }
                }

                override fun onUnityAdsFailedToLoad(
                    placementId: String?,
                    error: UnityAds.UnityAdsLoadError?,
                    message: String?,
                ) {
                    main.post { if (thisAttempt == attempt) finish("unavailable") }
                }
            })
        }
    }

    private fun show(thisAttempt: Int) {
        // Loaded in time: the ad can take as long as it needs from here.
        main.removeCallbacksAndMessages(null)
        UnityAds.show(activity, PLACEMENT, UnityAdsShowOptions(), object : IUnityAdsShowListener {
            override fun onUnityAdsShowFailure(
                placementId: String?,
                error: UnityAds.UnityAdsShowError?,
                message: String?,
            ) {
                main.post { if (thisAttempt == attempt) finish("unavailable") }
            }

            override fun onUnityAdsShowStart(placementId: String?) = Unit

            override fun onUnityAdsShowClick(placementId: String?) = Unit

            override fun onUnityAdsShowComplete(
                placementId: String?,
                state: UnityAds.UnityAdsShowCompletionState?,
            ) {
                main.post {
                    if (thisAttempt != attempt) return@post
                    if (state == UnityAds.UnityAdsShowCompletionState.COMPLETED) {
                        prefs.edit().putLong(PASS_UNTIL, System.currentTimeMillis() + PASS_MS).apply()
                        finish("completed")
                    } else {
                        finish("skipped")
                    }
                }
            }
        })
    }

    private fun outcome(value: String): Map<String, Any?> = status() + ("outcome" to value)

    private fun finish(value: String) {
        val result = pending ?: return
        pending = null
        attempt += 1
        result.success(outcome(value))
    }
}
