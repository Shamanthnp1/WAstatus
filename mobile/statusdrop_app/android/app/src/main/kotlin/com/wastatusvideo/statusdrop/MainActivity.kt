package com.wastatusvideo.statusdrop

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.graphics.BitmapFactory
import android.graphics.ImageDecoder
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.Build
import android.provider.OpenableColumns
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.EventChannel
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import java.io.File
import java.util.UUID
import java.util.concurrent.Executors

class MainActivity : FlutterActivity() {
    companion object {
        const val METHOD_CHANNEL = "com.wastatusvideo.statusdrop/video"
        const val EVENT_CHANNEL = "com.wastatusvideo.statusdrop/video_events"
        const val MAX_FILES = 3
        const val PICK_VIDEOS_REQUEST = 4107
        const val PICK_PHOTOS_REQUEST = 4109
        // 4108 is taken by SelfHostChannel.
        const val PICK_AUDIO_REQUEST = 4110
        private const val MAX_AUDIO_BYTES = 200L * 1024L * 1024L
        private val PHOTO_MIME_TYPES = arrayOf("image/jpeg", "image/png", "image/webp", "image/heic", "image/heif")
        // Small app state (for example, whether the rating prompt was shown).
        private const val APP_PREFS = "app"
        private const val APP_STATE_KEY = "state"
        // The Google Play listing. Only the global edition is on Play.
        private const val PLAY_PACKAGE = "com.wastatusvideo.statusdrop"
    }

    private val ioExecutor = Executors.newSingleThreadExecutor()
    // Waveforms take a second or two; kept off the picker's executor.
    private val audioExecutor = Executors.newSingleThreadExecutor()
    private val previewPlayer = AudioPreviewPlayer()
    // Self-host delivery in the MAX edition; an empty stand-in in global.
    private val selfHostChannel = SelfHostChannel(this)
    // Rewarded ads in MAX; an empty stand-in in global.
    private val adsChannel = AdsChannel(this)
    // MAX updates itself from GitHub releases; Play updates global.
    private val updateChannel = UpdateChannel(this)
    private var eventSink: EventChannel.EventSink? = null
    private var pendingPickResult: MethodChannel.Result? = null
    private var pendingMaxFiles = MAX_FILES
    private val videoProcessor by lazy {
        LocalVideoProcessor(applicationContext) { event ->
            runOnUiThread { eventSink?.success(event) }
        }
    }

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)

        EventChannel(flutterEngine.dartExecutor.binaryMessenger, EVENT_CHANNEL)
            .setStreamHandler(object : EventChannel.StreamHandler {
                override fun onListen(arguments: Any?, events: EventChannel.EventSink?) {
                    eventSink = events
                }

                override fun onCancel(arguments: Any?) {
                    eventSink = null
                }
            })

        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, METHOD_CHANNEL)
            .setMethodCallHandler(::handleMethodCall)

        selfHostChannel.register(flutterEngine.dartExecutor.binaryMessenger)
        adsChannel.register(flutterEngine.dartExecutor.binaryMessenger)
        updateChannel.register(flutterEngine.dartExecutor.binaryMessenger)
    }

    private fun handleMethodCall(call: MethodCall, result: MethodChannel.Result) {
        when (call.method) {
            "platformReady" -> result.success(true)
            "pickVideos" -> pickVideos(call, result)
            "pickPhotos" -> pickPhotos(call, result)
            "startProcessing" -> startProcessing(call, result)
            "getProcessedClips" -> result.success(videoProcessor.getProcessedClips())
            "cancelProcessing" -> {
                videoProcessor.cancel()
                result.success(null)
            }
            "clearProcessedClips" -> clearProcessedClips(result)
            "openExternalUrl" -> openExternalUrl(call, result)
            "getAppState" -> result.success(
                getSharedPreferences(APP_PREFS, Context.MODE_PRIVATE).getString(APP_STATE_KEY, null),
            )
            "setAppState" -> {
                val json = call.argument<String>("json")
                if (json == null || json.length > 4096) {
                    result.error("INVALID_STATE", "App state is missing or too large.", null)
                    return
                }
                getSharedPreferences(APP_PREFS, Context.MODE_PRIVATE)
                    .edit().putString(APP_STATE_KEY, json).apply()
                result.success(null)
            }
            "deleteCachedFile" -> deleteCachedFile(call, result)
            "clearCache" -> clearAppCache(result)
            "pickAudio" -> pickAudio(result)
            "audioWaveform" -> audioWaveform(call, result)
            "audioLoad", "audioPlay", "audioPause", "audioSeek", "audioPosition", "audioRelease" ->
                handlePreview(call, result)
            else -> result.notImplemented()
        }
    }

    @Suppress("DEPRECATION")
    private fun pickAudio(result: MethodChannel.Result) {
        if (pendingPickResult != null) {
            result.error("PICK_IN_PROGRESS", "The picker is already open.", null)
            return
        }
        pendingPickResult = result
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "audio/*"
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        try {
            startActivityForResult(intent, PICK_AUDIO_REQUEST)
        } catch (error: Exception) {
            pendingPickResult = null
            result.error("PICKER_UNAVAILABLE", "No music picker is available on this device.", null)
        }
    }

    private fun copyPickedAudio(uri: Uri): Map<String, Any?> {
        val originalName = queryDisplayName(uri) ?: "music_${System.currentTimeMillis()}.mp3"
        val safeName = originalName.replace(Regex("[^A-Za-z0-9._-]"), "_").takeLast(120).ifBlank { "music.mp3" }
        val target = File(File(cacheDir, "selected").apply { mkdirs() }, "${UUID.randomUUID()}_$safeName")
        try {
            contentResolver.openInputStream(uri).use { input ->
                requireNotNull(input) { "The selected music could not be opened." }
                target.outputStream().use { output ->
                    val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
                    var total = 0L
                    while (true) {
                        val read = input.read(buffer)
                        if (read < 0) break
                        total += read
                        require(total <= MAX_AUDIO_BYTES) { "This music file is larger than 200 MB." }
                        output.write(buffer, 0, read)
                    }
                }
            }
            val seconds = AudioTools.durationSeconds(target)
            require(seconds >= 1.0) { "\"$originalName\" is not music StatusDrop can play. Try an MP3 or M4A." }
            require(seconds <= AudioTools.MAX_AUDIO_SECONDS) { "Choose music shorter than 30 minutes." }
            return mapOf(
                "path" to target.absolutePath,
                "name" to originalName,
                "durationSeconds" to seconds,
            )
        } catch (error: Exception) {
            target.delete()
            throw error
        }
    }

    /** A file this app copied into cacheDir/selected, or an error. */
    private fun selectedFile(path: String?): File {
        val root = File(cacheDir, "selected").canonicalFile
        val file = File(requireNotNull(path) { "No file was given." }).canonicalFile
        require(file.path.startsWith(root.path + File.separator) && file.isFile) {
            "The music file is no longer available. Choose it again."
        }
        return file
    }

    private fun audioWaveform(call: MethodCall, result: MethodChannel.Result) {
        val file = try {
            selectedFile(call.argument<String>("path"))
        } catch (error: IllegalArgumentException) {
            result.error("INVALID_AUDIO", error.message, null)
            return
        }
        audioExecutor.execute {
            try {
                val levels = AudioTools.waveform(file, File(cacheDir, "work"))
                runOnUiThread {
                    result.success(mapOf("levelsPerSecond" to AudioTools.LEVELS_PER_SECOND, "levels" to levels))
                }
            } catch (error: Exception) {
                runOnUiThread { result.error("WAVEFORM_FAILED", error.message ?: "Could not read this music.", null) }
            }
        }
    }

    private fun handlePreview(call: MethodCall, result: MethodChannel.Result) {
        try {
            when (call.method) {
                "audioLoad" -> previewPlayer.load(selectedFile(call.argument<String>("path")).absolutePath)
                "audioPlay" -> previewPlayer.play(call.argument<Int>("ms") ?: 0)
                "audioPause" -> previewPlayer.pause()
                "audioSeek" -> previewPlayer.seek(call.argument<Int>("ms") ?: 0)
                "audioPosition" -> {
                    result.success(previewPlayer.position())
                    return
                }
                "audioRelease" -> previewPlayer.release()
            }
            result.success(null)
        } catch (error: Exception) {
            result.error("AUDIO_PREVIEW_FAILED", error.message ?: "Could not play this music.", null)
        }
    }

    override fun onPause() {
        previewPlayer.pause()
        super.onPause()
    }

    private fun startProcessing(call: MethodCall, result: MethodChannel.Result) {
        try {
            videoProcessor.start(
                rawVideos = call.argument<List<Any?>>("videos"),
                profileId = call.argument<String>("profile"),
            )
            result.success(null)
        } catch (error: IllegalStateException) {
            result.error("PROCESSING_BUSY", error.message, null)
        } catch (error: IllegalArgumentException) {
            result.error("INVALID_PROCESSING_REQUEST", error.message, null)
        }
    }

    private fun openExternalUrl(call: MethodCall, result: MethodChannel.Result) {
        val url = call.argument<String>("url")
        val uri = url?.let(Uri::parse)
        val scheme = uri?.scheme?.lowercase()
        val host = uri?.host?.lowercase()
        val path = uri?.path.orEmpty().trimEnd('/')
        val mailAddress = uri?.schemeSpecificPart
            ?.substringBefore('?')
            ?.lowercase()

        val allowed = when {
            scheme == "https" && host == "wa.me" -> true
            scheme == "https" && host == "ig.me" && path == "/m/xd.sapphire" -> true
            // The StatusDrop community server (permanent invite).
            scheme == "https" && host == "discord.gg" && path == "/aT4TNMQEK8" -> true
            scheme == "https" && host in setOf("wastatusvideo.com", "www.wastatusvideo.com") &&
                path in setOf("/privacy.html", "/max") -> true
            // The Play listing, to rate the app. market:// opens the Play Store app.
            scheme == "market" && host == "details" &&
                uri?.getQueryParameter("id") == PLAY_PACKAGE -> true
            scheme == "https" && host == "play.google.com" && path == "/store/apps/details" &&
                uri?.getQueryParameter("id") == PLAY_PACKAGE -> true
            scheme == "https" && host == "github.com" &&
                path == "/Shamanthnp1/WAstatus/tree/main/mobile/statusdrop_app" -> true
            scheme == "mailto" && mailAddress == "shamanthnadumane@gmail.com" -> true
            else -> false
        }
        if (uri == null || !allowed) {
            result.error("INVALID_URL", "This external link is not allowed.", null)
            return
        }

        try {
            val action = if (scheme == "mailto") Intent.ACTION_SENDTO else Intent.ACTION_VIEW
            startActivity(Intent(action, uri))
            result.success(null)
        } catch (error: Exception) {
            result.error("OPEN_URL_FAILED", "Could not open this link on your phone.", null)
        }
    }

    @Suppress("DEPRECATION")
    private fun pickVideos(call: MethodCall, result: MethodChannel.Result) {
        if (pendingPickResult != null) {
            result.error("PICK_IN_PROGRESS", "The video picker is already open.", null)
            return
        }
        pendingPickResult = result
        pendingMaxFiles = (call.argument<Int>("maxFiles") ?: MAX_FILES).coerceIn(1, MAX_FILES)

        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "video/*"
            putExtra(Intent.EXTRA_ALLOW_MULTIPLE, pendingMaxFiles > 1)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
        }
        try {
            startActivityForResult(intent, PICK_VIDEOS_REQUEST)
        } catch (error: Exception) {
            pendingPickResult = null
            result.error("PICKER_UNAVAILABLE", "No video picker is available on this device.", null)
        }
    }

    @Suppress("DEPRECATION")
    private fun pickPhotos(call: MethodCall, result: MethodChannel.Result) {
        if (pendingPickResult != null) {
            result.error("PICK_IN_PROGRESS", "The picker is already open.", null)
            return
        }
        pendingPickResult = result
        pendingMaxFiles = (call.argument<Int>("maxFiles") ?: LocalVideoProcessor.MAX_PHOTO_FILES)
            .coerceIn(1, LocalVideoProcessor.MAX_PHOTO_FILES)

        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "image/*"
            putExtra(Intent.EXTRA_MIME_TYPES, PHOTO_MIME_TYPES)
            putExtra(Intent.EXTRA_ALLOW_MULTIPLE, pendingMaxFiles > 1)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        try {
            startActivityForResult(intent, PICK_PHOTOS_REQUEST)
        } catch (error: Exception) {
            pendingPickResult = null
            result.error("PICKER_UNAVAILABLE", "No photo picker is available on this device.", null)
        }
    }

    @Deprecated("Uses the Android document picker callback supported by FlutterActivity")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (requestCode == PICK_AUDIO_REQUEST) {
            val result = pendingPickResult
            pendingPickResult = null
            val uri = data?.data
            if (result == null) return
            if (resultCode != Activity.RESULT_OK || uri == null) {
                result.success(null)
                return
            }
            ioExecutor.execute {
                try {
                    val audio = copyPickedAudio(uri)
                    runOnUiThread { result.success(audio) }
                } catch (error: Exception) {
                    runOnUiThread { result.error("PICK_FAILED", error.message ?: "Could not read the selected music.", null) }
                }
            }
            return
        }
        if (requestCode != PICK_VIDEOS_REQUEST && requestCode != PICK_PHOTOS_REQUEST) {
            super.onActivityResult(requestCode, resultCode, data)
            return
        }
        val photos = requestCode == PICK_PHOTOS_REQUEST
        val maxFiles = if (photos) LocalVideoProcessor.MAX_PHOTO_FILES else MAX_FILES

        val result = pendingPickResult
        pendingPickResult = null
        if (result == null) return
        if (resultCode != Activity.RESULT_OK) {
            result.success(emptyList<Map<String, Any?>>())
            return
        }

        val uris = mutableListOf<Uri>()
        val clipData = data?.clipData
        if (clipData != null) {
            for (index in 0 until clipData.itemCount) {
                uris.add(clipData.getItemAt(index).uri)
            }
        } else {
            data?.data?.let(uris::add)
        }

        if (uris.isEmpty()) {
            result.success(emptyList<Map<String, Any?>>())
            return
        }

        val selected = uris.take(pendingMaxFiles.coerceIn(1, maxFiles))
        ioExecutor.execute {
            val videos = mutableListOf<Map<String, Any?>>()
            try {
                selected.forEach { uri -> videos.add(if (photos) copyPickedPhoto(uri) else copyPickedVideo(uri)) }
                runOnUiThread { result.success(videos) }
            } catch (error: Exception) {
                videos.forEach { video ->
                    (video["path"] as? String)?.let { path -> File(path).delete() }
                }
                runOnUiThread {
                    result.error(
                        "PICK_FAILED",
                        error.message ?: "Could not read the selected ${if (photos) "photo" else "video"}.",
                        null,
                    )
                }
            }
        }
    }

    private fun copyPickedVideo(uri: Uri): Map<String, Any?> {
        try {
            contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
        } catch (_: SecurityException) {
            // Some document providers grant only temporary permission; copying now is sufficient.
        }

        val originalName = queryDisplayName(uri) ?: "video_${System.currentTimeMillis()}.mp4"
        val safeName = originalName
            .replace(Regex("[^A-Za-z0-9._-]"), "_")
            .takeLast(120)
            .ifBlank { "video.mp4" }
        val selectedDir = File(cacheDir, "selected").apply { mkdirs() }
        val target = File(selectedDir, "${UUID.randomUUID()}_$safeName")

        try {
            contentResolver.openInputStream(uri).use { input ->
                requireNotNull(input) { "The selected video could not be opened." }
                target.outputStream().use { output -> input.copyTo(output) }
            }

            if (target.length() <= 0) {
                error("The selected video is empty.")
            }

            val metadata = readVideoMetadata(target)
            return mapOf(
                "id" to UUID.randomUUID().toString(),
                "path" to target.absolutePath,
                "name" to originalName,
                "sizeBytes" to target.length(),
                "durationSeconds" to metadata.durationSeconds,
                "width" to metadata.width,
                "height" to metadata.height,
            )
        } catch (error: Exception) {
            target.delete()
            throw error
        }
    }

    private fun copyPickedPhoto(uri: Uri): Map<String, Any?> {
        val originalName = queryDisplayName(uri) ?: "photo_${System.currentTimeMillis()}.jpg"
        val safeName = originalName
            .replace(Regex("[^A-Za-z0-9._-]"), "_")
            .takeLast(120)
            .ifBlank { "photo.jpg" }
        val selectedDir = File(cacheDir, "selected").apply { mkdirs() }
        val target = File(selectedDir, "${UUID.randomUUID()}_$safeName")

        try {
            contentResolver.openInputStream(uri).use { input ->
                requireNotNull(input) { "The selected photo could not be opened." }
                target.outputStream().use { output -> input.copyTo(output) }
            }
            if (target.length() <= 0) error("The selected photo is empty.")

            // Size from the header only. EXIF rotation is applied later, when
            // the frame is drawn.
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeFile(target.absolutePath, bounds)
            var width = bounds.outWidth
            var height = bounds.outHeight
            if (width <= 0 || height <= 0) {
                // Some formats (older HEIC encoders) only decode through ImageDecoder.
                try {
                    ImageDecoder.decodeBitmap(ImageDecoder.createSource(target)) { decoder, info, _ ->
                        width = info.size.width
                        height = info.size.height
                        decoder.setTargetSampleSize(16)
                        decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
                    }.recycle()
                } catch (_: Exception) {
                    width = 0
                    height = 0
                }
            }
            if (width <= 0 || height <= 0) {
                error("\"$originalName\" is not a photo StatusDrop can read. Try a JPEG or PNG.")
            }
            return mapOf(
                "id" to UUID.randomUUID().toString(),
                "path" to target.absolutePath,
                "name" to originalName,
                "sizeBytes" to target.length(),
                "durationSeconds" to null,
                "width" to width,
                "height" to height,
                "kind" to "photo",
            )
        } catch (error: Exception) {
            target.delete()
            throw error
        }
    }

    private fun queryDisplayName(uri: Uri): String? =
        contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)
            ?.use { cursor ->
                if (!cursor.moveToFirst()) return@use null
                val index = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                if (index < 0) null else cursor.getString(index)
            }

    private fun readVideoMetadata(file: File): VideoMetadata {
        val retriever = MediaMetadataRetriever()
        return try {
            retriever.setDataSource(file.absolutePath)
            val durationMs = retriever
                .extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)
                ?.toLongOrNull()
                ?: 0L
            var width = retriever
                .extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH)
                ?.toIntOrNull()
                ?: 0
            var height = retriever
                .extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT)
                ?.toIntOrNull()
                ?: 0
            val rotation = retriever
                .extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_ROTATION)
                ?.toIntOrNull()
                ?: 0
            if (rotation == 90 || rotation == 270) {
                val oldWidth = width
                width = height
                height = oldWidth
            }
            VideoMetadata(durationMs / 1000.0, width, height)
        } finally {
            retriever.release()
        }
    }

    private fun clearProcessedClips(result: MethodChannel.Result) {
        if (videoProcessor.isProcessing) {
            result.error("PROCESSING_BUSY", "Cancel processing before changing the selection.", null)
            return
        }
        ioExecutor.execute {
            try {
                videoProcessor.clearProcessedOutputs()
                runOnUiThread { result.success(null) }
            } catch (error: Exception) {
                runOnUiThread { result.error("CLEAR_PROCESSED_FAILED", error.message, null) }
            }
        }
    }

    private fun deleteCachedFile(call: MethodCall, result: MethodChannel.Result) {
        if (videoProcessor.isProcessing) {
            result.error("PROCESSING_BUSY", "Wait for processing to finish before removing files.", null)
            return
        }
        val path = call.argument<String>("path")
        if (path.isNullOrBlank()) {
            result.error("INVALID_PATH", "A cached file path is required.", null)
            return
        }
        ioExecutor.execute {
            try {
                val deleted = deleteIfInsideCache(path)
                runOnUiThread { result.success(deleted) }
            } catch (error: Exception) {
                runOnUiThread { result.error("DELETE_FAILED", error.message, null) }
            }
        }
    }

    private fun clearAppCache(result: MethodChannel.Result) {
        if (videoProcessor.isProcessing) {
            result.error("PROCESSING_BUSY", "Cancel processing before clearing files.", null)
            return
        }
        ioExecutor.execute {
            try {
                videoProcessor.clearProcessedOutputs()
                listOf("selected", "processed").forEach { name ->
                    File(cacheDir, name).deleteRecursively()
                }
                runOnUiThread { result.success(null) }
            } catch (error: Exception) {
                runOnUiThread { result.error("CLEAR_FAILED", error.message, null) }
            }
        }
    }

    private fun deleteIfInsideCache(path: String): Boolean {
        val file = File(path).canonicalFile
        val ownedRoots = listOf("selected", "processed").map { name ->
            File(cacheDir, name).canonicalFile
        }
        require(ownedRoots.any { root -> file.path.startsWith(root.path + File.separator) }) {
            "Refusing to delete a file outside StatusDrop media storage."
        }
        return !file.exists() || file.delete()
    }

    override fun onDestroy() {
        pendingPickResult?.error("ACTIVITY_DESTROYED", "The picker was closed.", null)
        pendingPickResult = null
        videoProcessor.shutdown()
        selfHostChannel.dispose()
        adsChannel.dispose()
        updateChannel.dispose()
        previewPlayer.release()
        audioExecutor.shutdownNow()
        ioExecutor.shutdownNow()
        super.onDestroy()
    }

    private data class VideoMetadata(
        val durationSeconds: Double,
        val width: Int,
        val height: Int,
    )
}
