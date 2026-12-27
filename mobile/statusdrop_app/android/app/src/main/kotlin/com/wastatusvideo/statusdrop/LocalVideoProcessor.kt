package com.wastatusvideo.statusdrop

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ColorSpace
import android.graphics.ImageDecoder
import android.graphics.Paint
import android.graphics.Rect
import android.media.MediaMetadataRetriever
import android.os.PowerManager
import com.arthenica.ffmpegkit.FFmpegKit
import com.arthenica.ffmpegkit.FFmpegSession
import com.arthenica.ffmpegkit.FFmpegSessionCompleteCallback
import com.arthenica.ffmpegkit.LogCallback
import com.arthenica.ffmpegkit.ReturnCode
import com.arthenica.ffmpegkit.StatisticsCallback
import java.io.File
import java.security.MessageDigest
import java.util.Locale
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import kotlin.math.ceil
import kotlin.math.min

/** Runs one bounded, sequential FFmpeg job and owns all generated app-cache files. */
class LocalVideoProcessor(
    context: Context,
    private val emitOnPlatformThread: (Map<String, Any?>) -> Unit,
) {
    companion object {
        private const val MAX_FILES = 3
        const val MAX_PHOTO_FILES = 10
        private const val MAX_TOTAL_BYTES = 500L * 1024L * 1024L

        // 10 minutes of selected video; the half second covers container rounding.
        private const val MAX_TOTAL_VIDEO_SECONDS = 600.5
        private const val MAX_OUTPUT_CLIPS = 24
// A photo with music lasts as long as the chosen part of the song.
private const val PHOTO_MIN_SECONDS = 1.0
private const val PHOTO_MAX_SECONDS = 29.0
        private const val MAX_ATTEMPTS = 3
        private const val WAKE_LOCK_WINDOW_MS = 30L * 60L * 1000L
    }

    private val cacheDir = context.cacheDir
    private val processingExecutor = Executors.newSingleThreadExecutor()
    private val progressLock = Any()
    private val wakeLock = context.getSystemService(PowerManager::class.java).newWakeLock(
        PowerManager.PARTIAL_WAKE_LOCK,
        "StatusDrop::LocalCompression",
    )

    @Volatile
    var isProcessing: Boolean = false
        private set

    @Volatile
    private var cancelRequested = false

    private var terminalCommitted = false

    @Volatile
    private var activeSessionId: Long? = null

    @Volatile
    private var publishedClips: List<Map<String, Any?>> = emptyList()

    private var lastProgress = 0.0

    @Synchronized
    fun start(rawVideos: List<*>?, profileId: String?) {
        check(!isProcessing) { "A video job is already running." }
        val profile = EncodingProfile.fromId(profileId)
            ?: throw IllegalArgumentException("Unknown quality profile.")
        val noun = if (profile.isPhoto) "photo" else "video"
        val maxFiles = if (profile.isPhoto) MAX_PHOTO_FILES else MAX_FILES
        val sourceArguments = rawVideos?.toList()
            ?: throw IllegalArgumentException("Choose at least one $noun.")
        require(sourceArguments.isNotEmpty()) { "Choose at least one $noun." }
        require(sourceArguments.size <= maxFiles) { "Choose no more than $maxFiles ${noun}s." }

        isProcessing = true
        cancelRequested = false
        terminalCommitted = false
        activeSessionId = null
        publishedClips = emptyList()
        synchronized(progressLock) { lastProgress = 0.0 }

        processingExecutor.execute {
            runJob(sourceArguments, profile)
        }
    }

    fun getProcessedClips(): List<Map<String, Any?>> = publishedClips.map { HashMap(it) }

    @Synchronized
    fun cancel() {
        if (!isProcessing || terminalCommitted) return
        cancelRequested = true
        activeSessionId?.let(FFmpegKit::cancel)
    }

    @Synchronized
    fun clearProcessedOutputs() {
        check(!isProcessing) { "Cannot clear files while processing." }
        publishedClips = emptyList()
        File(cacheDir, "processed").deleteRecursively()
    }

    fun shutdown() {
        cancel()
        processingExecutor.shutdownNow()
    }

    private fun runJob(rawVideos: List<*>, profile: EncodingProfile) {
        val outputDir = File(cacheDir, "processed")
        try {
            ensureWakeLock()
            outputDir.deleteRecursively()
            require(outputDir.mkdirs() || outputDir.isDirectory) {
                "Could not prepare private processing storage."
            }

            val sources = if (profile.isPhoto) parsePhotoSources(rawVideos, profile) else parseSources(rawVideos)
            val plans = createPlans(sources, profile)
            val sourceNoun = when {
                profile.isPhoto && sources.size == 1 -> "photo"
                profile.isPhoto -> "photos"
                sources.size == 1 -> "video"
                else -> "videos"
            }
            emit(
                type = "started",
                message = "Compressing ${sources.size} $sourceNoun into ${plans.size} ${if (plans.size == 1) "clip" else "clips"}.",
                progress = 0.0,
                currentClip = 0,
                totalClips = plans.size,
            )

            val totalDuration = plans.sumOf { it.durationSeconds }.coerceAtLeast(0.001)
            var completedDuration = 0.0
            val completed = mutableListOf<Map<String, Any?>>()

            plans.forEachIndexed { index, plan ->
                throwIfCancelled()
                val order = index + 1
                val output = File(
                    outputDir,
                    if (profile.isPhoto) {
                        String.format(Locale.US, "%03d_photo_%s.mp4", order, safeBaseName(plan.source.name))
                    } else {
                        String.format(
                            Locale.US,
                            "%03d_%02d_%s_part_%03d.mp4",
                            order,
                            plan.sourceIndex + 1,
                            safeBaseName(plan.source.name),
                            plan.partIndex + 1,
                        )
                    },
                )

                // A photo is first drawn onto the 1152x1920 canvas, then
                // FFmpeg turns that still frame into a short video.
                val frame = if (profile.isPhoto) renderPhotoFrame(plan, profile, outputDir) else null
                val acceptedAttempt = try {
                    encodeWithRetries(
                        plan = plan,
                        output = output,
                        profile = profile,
                        completedDuration = completedDuration,
                        totalDuration = totalDuration,
                        currentClip = order,
                        totalClips = plans.size,
                        frame = frame,
                    )
                } finally {
                    frame?.delete()
                }
                throwIfCancelled()

                val metadata = readMetadata(output)
                val clip = mapOf<String, Any?>(
                    "order" to order,
                    "path" to output.absolutePath,
                    "name" to output.name,
                    "sizeBytes" to output.length(),
                    "durationSeconds" to metadata.durationSeconds,
                    "sha256" to sha256(output),
                )
                completed.add(clip)
                completedDuration += plan.durationSeconds
                reportProgress(
                    progress = completedDuration / totalDuration,
                    message = "Clip $order of ${plans.size} is ready.",
                    currentClip = order,
                    totalClips = plans.size,
                    type = "clipReady",
                    payload = mapOf("clip" to clip, "attempt" to acceptedAttempt),
                )
            }

            throwIfCancelled()
            if (!publishSuccessfulResult(completed)) {
                throw ProcessingCancelledException()
            }
            emit(
                type = "completed",
                message = "Local compression complete.",
                progress = 1.0,
                currentClip = plans.size,
                totalClips = plans.size,
            )
        } catch (_: ProcessingCancelledException) {
            publishedClips = emptyList()
            outputDir.deleteRecursively()
            emit(
                type = "cancelled",
                message = "Processing cancelled. Selected videos were kept.",
                progress = currentProgress(),
            )
        } catch (error: InterruptedException) {
            Thread.currentThread().interrupt()
            publishedClips = emptyList()
            outputDir.deleteRecursively()
            emit(
                type = "cancelled",
                message = "Processing cancelled. Selected videos were kept.",
                progress = currentProgress(),
            )
        } catch (error: LinkageError) {
            publishedClips = emptyList()
            outputDir.deleteRecursively()
            emit(
                type = "error",
                message = "The local video engine could not start on this device.",
                progress = currentProgress(),
            )
        } catch (error: Exception) {
            publishedClips = emptyList()
            outputDir.deleteRecursively()
            if (cancelRequested) {
                emit(
                    type = "cancelled",
                    message = "Processing cancelled. Selected videos were kept.",
                    progress = currentProgress(),
                )
            } else {
                emit(
                    type = "error",
                    message = error.message?.takeIf { it.isNotBlank() }
                        ?: "Video processing failed. Try the 720p option.",
                    progress = currentProgress(),
                )
            }
        } finally {
            activeSessionId = null
            cancelRequested = false
            isProcessing = false
            if (wakeLock.isHeld) wakeLock.release()
        }
    }

    private fun parseSources(rawVideos: List<*>): List<SourceVideo> {
        val selectedRoot = File(cacheDir, "selected").canonicalFile
        var totalBytes = 0L
        var totalSeconds = 0.0
        return rawVideos.mapIndexed { index, raw ->
            throwIfCancelled()
            val map = raw as? Map<*, *>
                ?: throw IllegalArgumentException("Video ${index + 1} has invalid details.")
            val path = map["path"] as? String
                ?: throw IllegalArgumentException("Video ${index + 1} has no local path.")
            val file = File(path).canonicalFile
            require(file.path.startsWith(selectedRoot.path + File.separator)) {
                "Video ${index + 1} is outside private app storage."
            }
            require(file.isFile && file.length() > 0L) {
                "Video ${index + 1} is no longer available. Choose it again."
            }
            totalBytes += file.length()
            require(totalBytes <= MAX_TOTAL_BYTES) {
                "Selected videos exceed the 500 MB limit."
            }
            val metadata = readMetadata(file)
            require(
                metadata.durationSeconds > 0.0 && metadata.width > 0 && metadata.height > 0,
            ) {
                "Could not read playable video content from video ${index + 1}."
            }
            totalSeconds += metadata.durationSeconds
            require(totalSeconds <= MAX_TOTAL_VIDEO_SECONDS) {
                "Selected videos are longer than the 10-minute total limit."
            }
            SourceVideo(
                file = file,
                name = (map["name"] as? String)?.takeIf { it.isNotBlank() }
                    ?: "video_${index + 1}.mp4",
                durationSeconds = metadata.durationSeconds,
            )
        }
    }

    private fun parsePhotoSources(rawVideos: List<*>, profile: EncodingProfile): List<SourceVideo> {
        val selectedRoot = File(cacheDir, "selected").canonicalFile
        var totalBytes = 0L
        return rawVideos.mapIndexed { index, raw ->
            throwIfCancelled()
            val map = raw as? Map<*, *>
                ?: throw IllegalArgumentException("Photo ${index + 1} has invalid details.")
            val path = map["path"] as? String
                ?: throw IllegalArgumentException("Photo ${index + 1} has no local path.")
            val file = File(path).canonicalFile
            require(file.path.startsWith(selectedRoot.path + File.separator)) {
                "Photo ${index + 1} is outside private app storage."
            }
            require(file.isFile && file.length() > 0L) {
                "Photo ${index + 1} is no longer available. Choose it again."
            }
            totalBytes += file.length()
            require(totalBytes <= MAX_TOTAL_BYTES) {
                "Selected photos exceed the 500 MB limit."
            }
            val music = parsePhotoMusic(map["music"], index + 1, selectedRoot)
            SourceVideo(
                file = file,
                name = (map["name"] as? String)?.takeIf { it.isNotBlank() }
                    ?: "photo_${index + 1}.jpg",
                durationSeconds = music?.lengthSeconds ?: profile.clipSeconds.toDouble(),
                music = music,
            )
        }
    }

    /** The part of a song chosen in the music editor, checked again here. */
    private fun parsePhotoMusic(raw: Any?, photoNumber: Int, selectedRoot: File): PhotoMusic? {
        val map = raw as? Map<*, *> ?: return null
        val path = map["path"] as? String
            ?: throw IllegalArgumentException("The music of photo $photoNumber is missing.")
        val file = File(path).canonicalFile
        require(file.path.startsWith(selectedRoot.path + File.separator) && file.isFile) {
            "The music of photo $photoNumber is no longer available. Choose it again."
        }
        val start = (map["startSeconds"] as? Number)?.toDouble() ?: -1.0
        val end = (map["endSeconds"] as? Number)?.toDouble() ?: -1.0
        val length = end - start
        require(start >= 0.0 && length >= PHOTO_MIN_SECONDS - 0.01 && length <= PHOTO_MAX_SECONDS + 0.01) {
            "The music of photo $photoNumber must be 1 to ${PHOTO_MAX_SECONDS.toInt()} seconds long."
        }
        return PhotoMusic(file = file, startSeconds = start, lengthSeconds = length.coerceIn(PHOTO_MIN_SECONDS, PHOTO_MAX_SECONDS))
    }

    /**
     * Decodes a photo (JPEG, PNG, WebP, HEIC; EXIF rotation applied) and draws
     * it centred on a black canvas the size of the profile. Like the video
     * path's scale+pad+crop, it is fitted into the 9:16 box (fitHeight) and
     * whatever sticks out above and below the canvas is cut off. Saved as
     * lossless PNG for FFmpeg.
     */
    private fun renderPhotoFrame(plan: ClipPlan, profile: EncodingProfile, dir: File): File {
        val photoNumber = plan.sourceIndex + 1
        val decoded = try {
            ImageDecoder.decodeBitmap(ImageDecoder.createSource(plan.source.file)) { decoder, info, _ ->
                val width = info.size.width
                val height = info.size.height
                require(width > 0 && height > 0) { "Photo $photoNumber is empty." }
                val scale = min(profile.width.toDouble() / width, profile.fitHeight.toDouble() / height)
                decoder.setTargetSize(
                    (width * scale).toInt().coerceIn(1, profile.width),
                    (height * scale).toInt().coerceIn(1, profile.fitHeight),
                )
                decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
                decoder.setTargetColorSpace(ColorSpace.get(ColorSpace.Named.SRGB))
            }
        } catch (error: IllegalArgumentException) {
            throw error
        } catch (error: Exception) {
            throw IllegalArgumentException("Photo $photoNumber could not be read. Try a JPEG or PNG copy.", error)
        }
        val canvasBitmap = Bitmap.createBitmap(profile.width, profile.height, Bitmap.Config.ARGB_8888)
        try {
            val canvas = Canvas(canvasBitmap)
            canvas.drawColor(Color.BLACK)
            val left = (profile.width - decoded.width) / 2
            val top = (profile.height - decoded.height) / 2
            canvas.drawBitmap(
                decoded,
                null,
                Rect(left, top, left + decoded.width, top + decoded.height),
                Paint(Paint.FILTER_BITMAP_FLAG or Paint.ANTI_ALIAS_FLAG),
            )
            val frame = File(dir, String.format(Locale.US, "frame_%03d.png", photoNumber))
            frame.outputStream().buffered().use { output ->
                check(canvasBitmap.compress(Bitmap.CompressFormat.PNG, 100, output)) {
                    "Photo $photoNumber could not be prepared."
                }
            }
            return frame
        } finally {
            decoded.recycle()
            canvasBitmap.recycle()
        }
    }

    private fun createPlans(
        sources: List<SourceVideo>,
        profile: EncodingProfile,
    ): List<ClipPlan> {
        if (profile.isPhoto) {
            require(sources.isNotEmpty()) { "Choose at least one photo." }
            // As long as the photo's music, or profile.clipSeconds without it.
            return sources.mapIndexed { index, source ->
                ClipPlan(
                    source = source,
                    sourceIndex = index,
                    partIndex = 0,
                    startSeconds = 0.0,
                    durationSeconds = source.durationSeconds,
                )
            }
        }
        val plans = mutableListOf<ClipPlan>()
        sources.forEachIndexed { sourceIndex, source ->
            val count = ceil(source.durationSeconds / profile.clipSeconds).toInt().coerceAtLeast(1)
            repeat(count) { partIndex ->
                val start = partIndex * profile.clipSeconds.toDouble()
                val remaining = source.durationSeconds - start
                if (remaining > 0.01) {
                    plans.add(
                        ClipPlan(
                            source = source,
                            sourceIndex = sourceIndex,
                            partIndex = partIndex,
                            startSeconds = start,
                            durationSeconds = min(profile.clipSeconds.toDouble(), remaining),
                        ),
                    )
                }
            }
        }
        require(plans.isNotEmpty()) { "No playable video content was found." }
        require(plans.size <= MAX_OUTPUT_CLIPS) {
            "These videos would create more than $MAX_OUTPUT_CLIPS clips. Choose shorter videos."
        }
        return plans
    }

    private fun encodeWithRetries(
        plan: ClipPlan,
        output: File,
        profile: EncodingProfile,
        completedDuration: Double,
        totalDuration: Double,
        currentClip: Int,
        totalClips: Int,
        frame: File?,
    ): Int {
        var lastFailure = "FFmpeg could not create this clip."
        val capText = String.format(Locale.US, "%.1f MB", profile.maxClipBytes / 1_000_000.0)
        for (attemptIndex in 0 until MAX_ATTEMPTS) {
            throwIfCancelled()
            ensureWakeLock()
            output.delete()
            val attempt = RetryAttempt.forIndex(attemptIndex, profile)
            emit(
                type = "progress",
                message = if (attemptIndex == 0) {
                    "Compressing clip $currentClip of $totalClips."
                } else {
                    "Optimizing clip $currentClip to fit WhatsApp (attempt ${attemptIndex + 1} of $MAX_ATTEMPTS)."
                },
                progress = currentProgress(),
                currentClip = currentClip,
                totalClips = totalClips,
            )

            val outcome = runFfmpegAttempt(
                command = if (frame != null) {
                    buildPhotoCommand(frame, output, plan, profile, attempt)
                } else {
                    buildCommand(plan, output, profile, attempt)
                },
                attemptIndex = attemptIndex,
                completedDuration = completedDuration,
                clipDuration = plan.durationSeconds,
                totalDuration = totalDuration,
                currentClip = currentClip,
                totalClips = totalClips,
            )
            throwIfCancelled()

            if (outcome.success && output.isFile) {
                lastFailure = when {
                    output.length() <= 0L -> "Clip $currentClip was empty after encoding."
                    output.length() > profile.maxClipBytes ->
                        "Clip $currentClip remained larger than $capText after $MAX_ATTEMPTS attempts."
                    isConformingOutput(output, plan.durationSeconds) -> return attemptIndex + 1
                    else -> "Clip $currentClip was incomplete after encoding."
                }
            } else if (outcome.message.isNotBlank()) {
                lastFailure = outcome.message
            }
        }
        output.delete()
        throw IllegalStateException(lastFailure)
    }

    private fun runFfmpegAttempt(
        command: String,
        attemptIndex: Int,
        completedDuration: Double,
        clipDuration: Double,
        totalDuration: Double,
        currentClip: Int,
        totalClips: Int,
    ): AttemptOutcome {
        val completedSession = AtomicReference<FFmpegSession?>()
        val latestEncodedSeconds = AtomicReference(0.0)
        val completionLatch = CountDownLatch(1)
        val session = FFmpegKit.executeAsync(
            command,
            FFmpegSessionCompleteCallback { finished ->
                completedSession.set(finished)
                completionLatch.countDown()
            },
            LogCallback { },
            StatisticsCallback { statistics ->
                latestEncodedSeconds.set(
                    (statistics.time.toDouble() / 1000.0).coerceIn(0.0, clipDuration),
                )
            },
        )
        activeSessionId = session.sessionId

        val previewBase = when (attemptIndex) {
            0 -> 0.0
            1 -> 0.75
            else -> 0.85
        }
        val previewSpan = when (attemptIndex) {
            0 -> 0.75
            else -> 0.10
        }
        while (!completionLatch.await(250, TimeUnit.MILLISECONDS)) {
            if (cancelRequested) {
                FFmpegKit.cancel(session.sessionId)
            } else {
                val encodedFraction = latestEncodedSeconds.get() / clipDuration
                val previewFraction = previewBase + encodedFraction * previewSpan
                reportProgress(
                    progress = (completedDuration + clipDuration * previewFraction) / totalDuration,
                    message = "Compressing clip $currentClip of $totalClips.",
                    currentClip = currentClip,
                    totalClips = totalClips,
                )
            }
        }
        if (activeSessionId == session.sessionId) activeSessionId = null

        val finished = completedSession.get() ?: session
        val returnCode = finished.returnCode
        if (cancelRequested || ReturnCode.isCancel(returnCode)) {
            throw ProcessingCancelledException()
        }
        return if (ReturnCode.isSuccess(returnCode)) {
            AttemptOutcome(success = true, message = "")
        } else {
            AttemptOutcome(
                success = false,
                message = "FFmpeg failed while creating clip $currentClip (code ${returnCode?.value ?: "unknown"}).",
            )
        }
    }

    private fun buildCommand(
        plan: ClipPlan,
        output: File,
        profile: EncodingProfile,
        attempt: RetryAttempt,
    ): String {
        // Fit into the 9:16 box, pad, then crop the box to the output height
        // (a no-op when the profile is itself 9:16).
        val filter = "scale=w=${profile.width}:h=${profile.fitHeight}:force_original_aspect_ratio=decrease," +
            "pad=${profile.width}:${profile.fitHeight}:(ow-iw)/2:(oh-ih)/2," +
            "crop=${profile.width}:${profile.height}," +
            "scale=trunc(iw/2)*2:trunc(ih/2)*2," +
            // Write the square-pixel tag. Without it, WhatsApp re-encodes even
            // a 1152x1920 clip to 720p when it is forwarded to Status.
            "setsar=1"
        return listOf(
            "-y",
            "-hide_banner",
            "-loglevel", "warning",
            "-ss", decimal(plan.startSeconds),
            "-t", decimal(plan.durationSeconds),
            "-i", quote(plan.source.file.absolutePath),
            "-map", "0:v:0",
            "-map", quote("0:a:0?"),
            "-sn",
            "-dn",
            "-vf", quote(filter),
            "-c:v", "libx264",
            // The website does not pass -preset, so libx264 uses medium.
            // Keep it explicit on Android so both paths use the same profile.
            "-preset", "medium",
            "-pix_fmt", "yuv420p",
            "-color_range", "tv",
            "-color_primaries", "bt470bg",
            "-color_trc", "bt709",
            "-colorspace", "bt470bg",
            "-crf", attempt.crf.toString(),
            "-maxrate", "${attempt.maxRateKbps}k",
            "-bufsize", "${attempt.bufferKbps}k",
            "-g", "250",
            "-profile:v", "high",
            "-level:v", profile.level,
            "-x264-params", "sei=0",
            "-r", "29.97",
            "-c:a", "aac",
            "-ar", "44100",
            "-ac", "2",
            "-b:a", "128k",
            "-brand", "isom",
            "-movflags", "+faststart",
            "-f", "mp4",
            "-threads", "2",
            quote(output.absolutePath),
        ).joinToString(" ")
    }

    /**
     * Still photo -> video. Same container, codec, level, colour tags, frame
     * rate and audio format as the video path (so the server and WhatsApp see
     * an ordinary clip), plus x264's still-image tuning. A static frame costs
     * almost nothing after the first keyframe, so the photo profile can use a
     * lower CRF for a sharper picture at a small size. The silent stereo AAC
     * track keeps WhatsApp treating it as a normal video.
     */
    private fun buildPhotoCommand(
        frame: File,
        output: File,
        plan: ClipPlan,
        profile: EncodingProfile,
        attempt: RetryAttempt,
    ): String {
        val length = plan.durationSeconds
        val music = plan.source.music
        // The chosen part of the song, with a short fade in and out so it
        // doesn't start or stop with a click. apad + -t keep the exact length.
        val audioInput = if (music != null) {
            listOf(
                "-ss", decimal(music.startSeconds),
                "-t", decimal(length),
                "-i", quote(music.file.absolutePath),
            )
        } else {
            listOf(
                "-f", "lavfi",
                "-t", decimal(length),
                "-i", quote("anullsrc=channel_layout=stereo:sample_rate=44100"),
            )
        }
        val audioFilter = if (music != null) {
            val fadeOut = min(1.0, length / 4)
            listOf(
                "-af",
                quote(
                    "afade=t=in:st=0:d=${decimal(min(0.15, length / 4))}," +
                        "afade=t=out:st=${decimal(length - fadeOut)}:d=${decimal(fadeOut)},apad",
                ),
            )
        } else {
            emptyList()
        }
        return (listOf(
            "-y",
            "-hide_banner",
            "-loglevel", "warning",
            "-loop", "1",
            "-framerate", "29.97",
            "-t", decimal(length),
            "-i", quote(frame.absolutePath),
        ) + audioInput + listOf(
            "-map", "0:v:0",
            "-map", "1:a:0",
            "-vf", quote("scale=out_color_matrix=bt601:out_range=tv,format=yuv420p,setsar=1"),
        ) + audioFilter + photoEncodeOptions(output, profile, attempt, length)).joinToString(" ")
    }

    private fun photoEncodeOptions(
        output: File,
        profile: EncodingProfile,
        attempt: RetryAttempt,
        length: Double,
    ): List<String> = listOf(
        "-c:v", "libx264",
        "-preset", "medium",
        "-tune", "stillimage",
        "-pix_fmt", "yuv420p",
        "-color_range", "tv",
        "-color_primaries", "bt470bg",
        "-color_trc", "bt709",
        "-colorspace", "bt470bg",
        "-crf", attempt.crf.toString(),
        "-maxrate", "${attempt.maxRateKbps}k",
        "-bufsize", "${attempt.bufferKbps}k",
        "-g", "250",
        "-profile:v", "high",
        "-level:v", profile.level,
        "-x264-params", "sei=0",
        "-r", "29.97",
        "-c:a", "aac",
        "-ar", "44100",
        "-ac", "2",
        "-b:a", "128k",
        "-t", decimal(length),
        "-brand", "isom",
        "-movflags", "+faststart",
        "-f", "mp4",
        "-threads", "2",
        quote(output.absolutePath),
    )

    private fun isConformingOutput(output: File, expectedDurationSeconds: Double): Boolean {
        val metadata = try {
            readMetadata(output)
        } catch (_: IllegalArgumentException) {
            return false
        }
        val durationTolerance = min(1.0, (expectedDurationSeconds * 0.05).coerceAtLeast(0.15))
        return metadata.width > 0 &&
            metadata.height > 0 &&
            metadata.durationSeconds > 0.0 &&
            metadata.durationSeconds >= expectedDurationSeconds - durationTolerance &&
            metadata.durationSeconds <= expectedDurationSeconds + 1.0
    }

    private fun readMetadata(file: File): MediaMetadata {
        val retriever = MediaMetadataRetriever()
        return try {
            retriever.setDataSource(file.absolutePath)
            val durationMs = retriever
                .extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)
                ?.toLongOrNull()
                ?: 0L
            val width = retriever
                .extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH)
                ?.toIntOrNull()
                ?: 0
            val height = retriever
                .extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT)
                ?.toIntOrNull()
                ?: 0
            MediaMetadata(
                durationSeconds = durationMs / 1000.0,
                width = width,
                height = height,
            )
        } catch (error: Exception) {
            throw IllegalArgumentException("${file.name} is not a readable video.", error)
        } finally {
            retriever.release()
        }
    }

    private fun sha256(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().buffered().use { input ->
            val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
            while (true) {
                val count = input.read(buffer)
                if (count < 0) break
                digest.update(buffer, 0, count)
            }
        }
        return digest.digest().joinToString("") { byte -> "%02x".format(byte) }
    }

    private fun reportProgress(
        progress: Double,
        message: String,
        currentClip: Int,
        totalClips: Int,
        type: String = "progress",
        payload: Map<String, Any?> = emptyMap(),
    ) {
        val monotonicProgress = synchronized(progressLock) {
            val bounded = progress.coerceIn(0.0, 1.0)
            if (bounded > lastProgress) lastProgress = bounded
            lastProgress
        }
        emit(type, message, monotonicProgress, currentClip, totalClips, payload)
    }

    private fun currentProgress(): Double = synchronized(progressLock) { lastProgress }

    private fun emit(
        type: String,
        message: String,
        progress: Double,
        currentClip: Int = 0,
        totalClips: Int = 0,
        payload: Map<String, Any?> = emptyMap(),
    ) {
        emitOnPlatformThread(
            mapOf(
                "type" to type,
                "message" to message,
                "progress" to progress.coerceIn(0.0, 1.0),
                "currentClip" to currentClip,
                "totalClips" to totalClips,
                "payload" to payload,
            ),
        )
    }

    @Synchronized
    private fun publishSuccessfulResult(clips: List<Map<String, Any?>>): Boolean {
        if (cancelRequested) return false
        publishedClips = clips.toList()
        terminalCommitted = true
        return true
    }

    private fun ensureWakeLock() {
        if (wakeLock.isHeld) wakeLock.release()
        wakeLock.acquire(WAKE_LOCK_WINDOW_MS)
    }

    private fun throwIfCancelled() {
        if (cancelRequested || Thread.currentThread().isInterrupted) {
            throw ProcessingCancelledException()
        }
    }

    private fun safeBaseName(name: String): String = name
        .substringBeforeLast('.')
        .replace(Regex("[^A-Za-z0-9_-]"), "_")
        .trim('_')
        .take(50)
        .ifBlank { "video" }

    private fun quote(value: String): String = "'${value.replace("'", "'\\''")}'"

    private fun decimal(value: Double): String = String.format(Locale.US, "%.3f", value)

    private data class SourceVideo(
        val file: File,
        val name: String,
        val durationSeconds: Double,
        /** Photos only: music, which also sets the clip's length. */
        val music: PhotoMusic? = null,
    )

    private data class PhotoMusic(
        val file: File,
        val startSeconds: Double,
        val lengthSeconds: Double,
    )

    private data class ClipPlan(
        val source: SourceVideo,
        val sourceIndex: Int,
        val partIndex: Int,
        val startSeconds: Double,
        val durationSeconds: Double,
    )

    private data class MediaMetadata(
        val durationSeconds: Double,
        val width: Int,
        val height: Int,
    )

    private data class AttemptOutcome(val success: Boolean, val message: String)

    // Must match QualityProfile (Dart) and PROFILES in src/server/mobileUpload.js.
    private data class EncodingProfile(
        val id: String,
        val width: Int,
        val height: Int,
        val clipSeconds: Int,
        val crf: Int,
        val maxRateKbps: Int,
        val bufferKbps: Int,
        val maxClipBytes: Long = 15_800_000L,
        val isPhoto: Boolean = false,
        val level: String = "4.0",
    ) {
        /**
         * Height of the 9:16 box the picture is fitted into before it is
         * cropped to [height]. For 1152x1920 that box is 1152x2048, so a 9:16
         * source fills the width and loses 64 px at the top and bottom.
         */
        val fitHeight: Int get() = maxOf(height, (width * 16 / 9 + 1) / 2 * 2)

        companion object {
            // Full HD is 1152x1920, not 1080x1920: WhatsApp on some phones
            // re-encodes 1080-wide clips to 720p when they are forwarded to
            // Status, and leaves 1152-wide ones alone. 1152x1920 is 8,640
            // macroblocks, over level 4.0's 8,192, so it needs level 4.2.
            private val profiles = listOf(
                EncodingProfile("hd29", 1152, 1920, 29, 23, 3800, 5700, level = "4.2"),
                // No splitting up to WhatsApp's 90-second Status limit, at the
                // hd29 bitrate: up to about 44 MB per clip.
                EncodingProfile(
                    "hd90", 1152, 1920, 89, 23, 3800, 5700,
                    maxClipBytes = 60_000_000L,
                    level = "4.2",
                ),
                EncodingProfile("long59", 720, 1280, 59, 24, 2200, 3300),
                EncodingProfile("photo5", 1152, 1920, 5, 18, 3800, 5700, isPhoto = true, level = "4.2"),
            )

            fun fromId(id: String?): EncodingProfile? = profiles.firstOrNull { it.id == id }
        }
    }

    private data class RetryAttempt(
        val crf: Int,
        val maxRateKbps: Int,
        val bufferKbps: Int,
    ) {
        companion object {
            fun forIndex(index: Int, profile: EncodingProfile): RetryAttempt {
                val rateFactor = when (index) {
                    0 -> 1.0
                    1 -> 0.90
                    else -> 0.72
                }
                val crfIncrease = when (index) {
                    0 -> 0
                    1 -> 1
                    else -> 3
                }
                return RetryAttempt(
                    crf = profile.crf + crfIncrease,
                    maxRateKbps = (profile.maxRateKbps * rateFactor).toInt(),
                    bufferKbps = (profile.bufferKbps * rateFactor).toInt(),
                )
            }
        }
    }

    private class ProcessingCancelledException : RuntimeException()
}
