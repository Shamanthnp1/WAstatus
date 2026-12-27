package com.wastatusvideo.statusdrop

import android.media.MediaMetadataRetriever
import android.media.MediaPlayer
import com.arthenica.ffmpegkit.FFmpegKit
import com.arthenica.ffmpegkit.ReturnCode
import java.io.File
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.UUID
import kotlin.math.abs
import kotlin.math.max

/**
 * Music for photo clips: reads how long a song is, draws its waveform, and
 * plays the part the user picked. Files live in cacheDir/selected.
 */
object AudioTools {
    /** Longest song the editor opens. */
    const val MAX_AUDIO_SECONDS = 30.0 * 60.0

    /** Waveform resolution: one level per 50 ms. */
    const val LEVELS_PER_SECOND = 20
    private const val DECODE_RATE = 4000

    fun durationSeconds(file: File): Double {
        val retriever = MediaMetadataRetriever()
        return try {
            retriever.setDataSource(file.absolutePath)
            (retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull() ?: 0L) / 1000.0
        } catch (_: Exception) {
            0.0
        } finally {
            retriever.release()
        }
    }

    /**
     * Loudness levels (0..1), LEVELS_PER_SECOND per second. Decodes the song
     * to low-rate mono PCM with FFmpeg, then takes the peak of each window.
     * Blocking: call it off the main thread.
     */
    fun waveform(file: File, workDir: File): List<Double> {
        workDir.mkdirs()
        val pcm = File(workDir, "wave_${UUID.randomUUID()}.raw")
        try {
            val session = FFmpegKit.executeWithArguments(
                arrayOf(
                    "-y", "-hide_banner", "-loglevel", "error",
                    "-i", file.absolutePath,
                    "-vn", "-ac", "1", "-ar", DECODE_RATE.toString(),
                    "-f", "s16le", "-acodec", "pcm_s16le",
                    pcm.absolutePath,
                ),
            )
            require(ReturnCode.isSuccess(session.returnCode) && pcm.length() > 0) {
                "This audio file could not be read. Try an MP3 or M4A."
            }
            val window = DECODE_RATE / LEVELS_PER_SECOND
            val levels = ArrayList<Double>((pcm.length() / 2 / window + 1).toInt())
            RandomAccessFile(pcm, "r").use { input ->
                val bytes = ByteArray(window * 2 * 256)
                var peak = 0
                var inWindow = 0
                while (true) {
                    val read = input.read(bytes)
                    if (read <= 0) break
                    val samples = ByteBuffer.wrap(bytes, 0, read - read % 2).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer()
                    while (samples.hasRemaining()) {
                        peak = max(peak, abs(samples.get().toInt()))
                        inWindow += 1
                        if (inWindow == window) {
                            levels.add(peak.toDouble())
                            peak = 0
                            inWindow = 0
                        }
                    }
                }
                if (inWindow > 0) levels.add(peak.toDouble())
            }
            // Scale to the loud parts, not to one spike.
            val sorted = levels.sorted()
            val reference = sorted.getOrElse((sorted.size * 0.98).toInt().coerceAtMost(sorted.size - 1)) { 1.0 }
                .coerceAtLeast(1.0)
            return levels.map { (it / reference).coerceIn(0.0, 1.0) }
        } finally {
            pcm.delete()
        }
    }
}

/** One preview player for the music editor. Main thread only. */
class AudioPreviewPlayer {
    private var player: MediaPlayer? = null
    private var loadedPath: String? = null

    fun load(path: String) {
        if (loadedPath == path && player != null) return
        release()
        player = MediaPlayer().apply {
            setDataSource(path)
            prepare()
        }
        loadedPath = path
    }

    fun play(startMs: Int) {
        val p = requireNotNull(player) { "No audio is loaded." }
        p.seekTo(startMs.toLong(), MediaPlayer.SEEK_CLOSEST)
        p.start()
    }

    fun pause() {
        player?.takeIf { it.isPlaying }?.pause()
    }

    fun seek(ms: Int) {
        player?.seekTo(ms.toLong(), MediaPlayer.SEEK_CLOSEST)
    }

    /** Position in ms, or -1 when nothing is playing. */
    fun position(): Int {
        val p = player ?: return -1
        return if (p.isPlaying) p.currentPosition else -1
    }

    fun release() {
        player?.release()
        player = null
        loadedPath = null
    }
}
