import 'dart:async';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../models/photo_music.dart';
import '../models/video_source.dart';
import '../services/native_video_service.dart';
import '../widgets/music_range_selector.dart';

/// What the editor returns: the music to keep, or null to remove it.
/// Backing out returns no result at all.
class MusicEditorResult {
  const MusicEditorResult(this.music);

  final PhotoMusic? music;
}

/// Picks the part of a song a photo plays. The part's length is the clip's
/// length (1 to 29 seconds). The preview plays the part on a loop.
class MusicEditorScreen extends StatefulWidget {
  const MusicEditorScreen({
    super.key,
    required this.photo,
    required this.music,
    required this.videoService,
  });

  final VideoSource photo;
  final PhotoMusic music;
  final NativeVideoService videoService;

  @override
  State<MusicEditorScreen> createState() => _MusicEditorScreenState();
}

class _MusicEditorScreenState extends State<MusicEditorScreen> {
  late PhotoMusic _music = widget.music;
  AudioWaveform? _waveform;
  String? _error;
  bool _playing = false;
  double? _playhead;
  bool _dragging = false;
  Timer? _poll;
  bool _closing = false;

  /// Songs copied while the editor was open. The ones not kept are deleted.
  final Set<String> _seenPaths = {};

  NativeVideoService get _audio => widget.videoService;

  @override
  void initState() {
    super.initState();
    unawaited(_open(_music));
  }

  @override
  void dispose() {
    _poll?.cancel();
    unawaited(_audio.audioRelease().catchError((_) {}));
    super.dispose();
  }

  Future<void> _open(PhotoMusic music) async {
    _seenPaths.add(music.path);
    setState(() {
      _music = music;
      _waveform = null;
      _error = null;
    });
    await _stop();
    try {
      final results = await Future.wait([
        _audio.audioWaveform(music.path),
        _audio.audioLoad(music.path),
      ]);
      if (!mounted || _music.path != music.path) return;
      setState(() => _waveform = results.first as AudioWaveform);
      await _play();
    } catch (error) {
      if (!mounted) return;
      setState(() => _error = _message(error));
    }
  }

  static String _message(Object error) =>
      error is PlatformException && (error.message?.isNotEmpty ?? false)
      ? error.message!
      : 'This music could not be opened. Try an MP3 or M4A.';

  Future<void> _play() async {
    try {
      await _audio.audioPlay(_music.startSeconds);
    } catch (_) {
      return;
    }
    if (!mounted) return;
    setState(() {
      _playing = true;
      _playhead = _music.startSeconds;
    });
    _poll?.cancel();
    _poll = Timer.periodic(const Duration(milliseconds: 50), (_) => _tick());
  }

  Future<void> _tick() async {
    final position = await _audio.audioPosition().catchError((_) => null);
    if (!mounted || !_playing) return;
    if (position == null) {
      // Stopped by the system (for example the app went to the background).
      _poll?.cancel();
      setState(() {
        _playing = false;
        _playhead = null;
      });
      return;
    }
    if (position >= _music.endSeconds && !_dragging) {
      // Loop the part.
      await _audio.audioSeek(_music.startSeconds).catchError((_) {});
      if (mounted) setState(() => _playhead = _music.startSeconds);
      return;
    }
    setState(() => _playhead = position);
  }

  Future<void> _stop() async {
    _poll?.cancel();
    await _audio.audioPause().catchError((_) {});
    if (mounted) {
      setState(() {
        _playing = false;
        _playhead = null;
      });
    }
  }

  Future<void> _change() async {
    final PhotoMusic? picked;
    try {
      picked = await _audio.pickAudio();
    } catch (error) {
      if (mounted) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text(_message(error))));
      }
      return;
    }
    if (picked != null && mounted) await _open(picked);
  }

  /// Deletes the songs copied here that the photo won't use.
  void _cleanUp({String? keep}) {
    final saved = widget.photo.music?.path;
    for (final path in _seenPaths) {
      if (path != keep && path != saved) {
        unawaited(_audio.deleteCachedFile(path).catchError((_) {}));
      }
    }
  }

  void _close(MusicEditorResult? result) {
    if (_closing) return;
    _closing = true;
    _poll?.cancel();
    unawaited(_audio.audioPause().catchError((_) {}));
    _cleanUp(keep: result?.music?.path);
    Navigator.of(context).pop(result);
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final waveform = _waveform;
    return PopScope(
      canPop: false,
      onPopInvokedWithResult: (didPop, _) {
        if (!didPop) _close(null);
      },
      child: Scaffold(
        appBar: AppBar(
          leading: IconButton(
            tooltip: 'Close without saving',
            icon: const Icon(Icons.close),
            onPressed: () => _close(null),
          ),
          title: const Text('Music for this photo'),
        ),
        body: SafeArea(
          child: ListView(
            padding: const EdgeInsets.fromLTRB(20, 8, 20, 24),
            children: [
              Center(
                child: ConstrainedBox(
                  constraints: BoxConstraints(
                    maxHeight: MediaQuery.sizeOf(context).height * 0.34,
                  ),
                  child: AspectRatio(
                    aspectRatio: 1152 / 1920,
                    child: ClipRRect(
                      borderRadius: BorderRadius.circular(16),
                      child: ColoredBox(
                        color: Colors.black,
                        child: Image.file(
                          File(widget.photo.path),
                          fit: BoxFit.contain,
                          cacheWidth: 600,
                          errorBuilder: (_, _, _) => const Icon(
                            Icons.image_outlined,
                            color: Colors.white54,
                            size: 48,
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
              const SizedBox(height: 20),
              Row(
                children: [
                  Icon(
                    Icons.music_note_rounded,
                    color: theme.colorScheme.primary,
                  ),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(
                      _music.name,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: theme.textTheme.titleSmall,
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 12),
              SizedBox(
                height: 128,
                child: _error != null
                    ? Center(
                        child: Text(
                          _error!,
                          textAlign: TextAlign.center,
                          style: TextStyle(color: theme.colorScheme.error),
                        ),
                      )
                    : waveform == null
                    ? const Center(child: CircularProgressIndicator())
                    : MusicRangeSelector(
                        key: ValueKey(_music.path),
                        levels: waveform.levels,
                        levelsPerSecond: waveform.levelsPerSecond,
                        songSeconds: _music.songSeconds,
                        start: _music.startSeconds,
                        end: _music.endSeconds,
                        minSeconds: PhotoMusic.minSeconds,
                        maxSeconds: PhotoMusic.maxSeconds,
                        playhead: _playhead,
                        onChangeStart: () => _dragging = true,
                        onChanged: (start, end) => setState(
                          () => _music = _music.copyWith(
                            startSeconds: start,
                            endSeconds: end,
                          ),
                        ),
                        onChangeEnd: (_, _) {
                          _dragging = false;
                          // Hear the new part straight away.
                          unawaited(_play());
                        },
                      ),
              ),
              const SizedBox(height: 10),
              Row(
                children: [
                  Text(
                    _clock(_music.startSeconds),
                    style: theme.textTheme.bodySmall,
                  ),
                  const Spacer(),
                  Text(
                    '${_music.lengthSeconds.toStringAsFixed(1)} s clip',
                    style: theme.textTheme.labelLarge,
                  ),
                  const Spacer(),
                  Text(
                    _clock(_music.endSeconds),
                    style: theme.textTheme.bodySmall,
                  ),
                ],
              ),
              const SizedBox(height: 6),
              Text(
                'Drag the edges to set where the music starts and ends, or drag the window to move it. Swipe the waveform to scroll. The photo lasts as long as the music (up to 29 seconds).',
                style: theme.textTheme.bodySmall?.copyWith(
                  color: theme.colorScheme.onSurfaceVariant,
                ),
              ),
              const SizedBox(height: 20),
              Wrap(
                spacing: 10,
                runSpacing: 10,
                alignment: WrapAlignment.center,
                children: [
                  FilledButton.tonalIcon(
                    onPressed: waveform == null
                        ? null
                        : _playing
                        ? _stop
                        : _play,
                    icon: Icon(
                      _playing ? Icons.pause_rounded : Icons.play_arrow_rounded,
                    ),
                    label: Text(_playing ? 'Pause' : 'Play'),
                  ),
                  OutlinedButton.icon(
                    onPressed: _change,
                    icon: const Icon(Icons.library_music_outlined),
                    label: const Text('Change'),
                  ),
                  TextButton.icon(
                    onPressed: () => _close(const MusicEditorResult(null)),
                    icon: const Icon(Icons.delete_outline_rounded),
                    label: const Text('Discard'),
                  ),
                  FilledButton.icon(
                    onPressed: waveform == null
                        ? null
                        : () => _close(MusicEditorResult(_music)),
                    icon: const Icon(Icons.check_rounded),
                    label: const Text('Save'),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}

String _clock(double seconds) {
  final whole = seconds.floor();
  final tenths = ((seconds - whole) * 10).floor();
  return '${whole ~/ 60}:${(whole % 60).toString().padLeft(2, '0')}.$tenths';
}
