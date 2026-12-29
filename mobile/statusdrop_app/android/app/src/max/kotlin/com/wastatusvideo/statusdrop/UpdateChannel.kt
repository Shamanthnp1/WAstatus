package com.wastatusvideo.statusdrop

import android.app.Activity
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import androidx.core.content.FileProvider
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicLong

/**
 * MAX edition: updates itself from the GitHub release named in
 * wastatusvideo.com/max-version.json (read on the Dart side).
 *
 * The APK is downloaded only from this repo's GitHub releases, checked
 * against the SHA-256 in the version file, and handed to Android's own
 * installer. Android also refuses an update that isn't signed with the same
 * key as the installed app, so a swapped file can't replace MAX.
 */
class UpdateChannel(private val activity: Activity) {
    companion object {
        const val CHANNEL = "com.wastatusvideo.statusdrop/max_update"
        private const val RELEASE_PREFIX = "https://github.com/Shamanthnp1/WAstatus/releases/download/"
        private const val MAX_BYTES = 400L * 1024L * 1024L
        private const val APK_NAME = "StatusDrop-MAX.apk"
        private const val APK_MIME = "application/vnd.android.package-archive"
    }

    private val executor = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())
    private val received = AtomicLong(0)
    private val total = AtomicLong(0)
    @Volatile private var downloading = false

    private val debuggable: Boolean
        get() = (activity.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0

    private val updateDir: File
        get() = File(activity.cacheDir, "update")

    // Read only when Dart asks: the activity has no context while it is
    // being constructed (see AdsChannel).
    private val prefs by lazy { activity.getSharedPreferences("update", Activity.MODE_PRIVATE) }

    fun register(messenger: BinaryMessenger) {
        MethodChannel(messenger, CHANNEL).setMethodCallHandler(::handle)
    }

    fun dispose() {
        executor.shutdownNow()
    }

    private fun handle(call: MethodCall, result: MethodChannel.Result) {
        when (call.method) {
            "download" -> download(call, result)
            "progress" -> result.success(mapOf("received" to received.get(), "total" to total.get()))
            "canInstall" -> result.success(activity.packageManager.canRequestPackageInstalls())
            "openInstallSettings" -> {
                try {
                    activity.startActivity(
                        Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${activity.packageName}")),
                    )
                    result.success(null)
                } catch (error: Exception) {
                    result.error("SETTINGS_UNAVAILABLE", "Open Settings > Apps > StatusDrop MAX > Install unknown apps.", null)
                }
            }
            "install" -> install(call, result)
            // "Later" on the update prompt: not asked again for this version
            // until the time passes.
            "getLater" -> result.success(
                mapOf(
                    "version" to prefs.getString("laterVersion", "").orEmpty(),
                    "untilMs" to prefs.getLong("laterUntil", 0L),
                ),
            )
            "setLater" -> {
                prefs.edit()
                    .putString("laterVersion", call.argument<String>("version").orEmpty())
                    .putLong("laterUntil", call.argument<Number>("untilMs")?.toLong() ?: 0L)
                    .apply()
                result.success(null)
            }
            // Up to date: the downloaded APK (about 110 MB) is not needed.
            "clear" -> {
                if (!downloading) executor.execute { updateDir.deleteRecursively() }
                result.success(null)
            }
            else -> result.notImplemented()
        }
    }

    /** Only this repo's releases; a local test server in debug builds. */
    private fun allowed(url: String): Boolean =
        url.startsWith(RELEASE_PREFIX) || (debuggable && url.startsWith("http://127.0.0.1:"))

    private fun download(call: MethodCall, result: MethodChannel.Result) {
        val url = call.argument<String>("url").orEmpty()
        val sha256 = call.argument<String>("sha256").orEmpty().lowercase(Locale.US)
        if (!allowed(url) || !Regex("^[0-9a-f]{64}$").matches(sha256)) {
            result.error("INVALID_UPDATE", "The update information is not valid.", null)
            return
        }
        if (downloading) {
            result.error("UPDATE_BUSY", "The update is already downloading.", null)
            return
        }
        downloading = true
        received.set(0)
        total.set(0)
        executor.execute {
            val target = File(updateDir, APK_NAME)
            val partial = File(updateDir, "$APK_NAME.part")
            try {
                // Already downloaded (the installer was closed, or the app
                // restarted): install the same file again.
                if (target.isFile && sha256Of(target) == sha256) {
                    received.set(target.length())
                    total.set(target.length())
                    main.post { result.success(target.absolutePath) }
                    return@execute
                }
                updateDir.mkdirs()
                partial.delete()
                val connection = (URL(url).openConnection() as HttpURLConnection).apply {
                    connectTimeout = 30_000
                    readTimeout = 60_000
                    instanceFollowRedirects = true
                }
                try {
                    require(connection.responseCode == 200) { "The download failed (${connection.responseCode})." }
                    val length = connection.contentLengthLong
                    require(length <= MAX_BYTES) { "The update file is too large." }
                    total.set(length.coerceAtLeast(0))
                    val digest = MessageDigest.getInstance("SHA-256")
                    connection.inputStream.use { input ->
                        partial.outputStream().use { output ->
                            val buffer = ByteArray(64 * 1024)
                            while (true) {
                                val read = input.read(buffer)
                                if (read < 0) break
                                output.write(buffer, 0, read)
                                digest.update(buffer, 0, read)
                                require(received.addAndGet(read.toLong()) <= MAX_BYTES) { "The update file is too large." }
                            }
                        }
                    }
                    require(hex(digest.digest()) == sha256) { "The downloaded update didn't match. Try again." }
                } finally {
                    connection.disconnect()
                }
                target.delete()
                require(partial.renameTo(target)) { "Could not save the update." }
                main.post { result.success(target.absolutePath) }
            } catch (error: Exception) {
                partial.delete()
                val message = when (error) {
                    is IllegalArgumentException -> error.message
                    else -> "The update couldn't be downloaded. Check your internet connection and try again."
                }
                main.post { result.error("DOWNLOAD_FAILED", message, null) }
            } finally {
                downloading = false
            }
        }
    }

    /** The installer that came with the phone (see <queries> in the manifest). */
    private fun systemInstaller(intent: Intent): String? {
        val pm = activity.packageManager
        val matches = if (Build.VERSION.SDK_INT >= 33) {
            pm.queryIntentActivities(
                intent,
                PackageManager.ResolveInfoFlags.of(PackageManager.MATCH_SYSTEM_ONLY.toLong()),
            )
        } else {
            @Suppress("DEPRECATION")
            pm.queryIntentActivities(intent, PackageManager.MATCH_SYSTEM_ONLY)
        }
        // "android" is the work-profile forwarder (Personal/Work tabs).
        return matches.map { it.activityInfo.packageName }.firstOrNull { it != "android" }
    }

    private fun hex(bytes: ByteArray): String = bytes.joinToString("") { "%02x".format(it) }

    private fun sha256Of(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buffer = ByteArray(64 * 1024)
            while (true) {
                val read = input.read(buffer)
                if (read < 0) break
                digest.update(buffer, 0, read)
            }
        }
        return hex(digest.digest())
    }

    private fun install(call: MethodCall, result: MethodChannel.Result) {
        val file = File(call.argument<String>("path").orEmpty()).canonicalFile
        if (!file.path.startsWith(updateDir.canonicalPath + File.separator) || !file.isFile) {
            result.error("INVALID_UPDATE", "Download the update again.", null)
            return
        }
        try {
            val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.updates", file)
            val intent = Intent(Intent.ACTION_VIEW)
                .setDataAndType(uri, APK_MIME)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            // Android's own installer, not an "Open with" list that includes
            // file managers and third-party APK installers.
            systemInstaller(intent)?.let { intent.setPackage(it) }
            activity.startActivity(intent)
            result.success(null)
        } catch (error: Exception) {
            result.error("INSTALL_FAILED", "Android's installer couldn't be opened.", null)
        }
    }
}
