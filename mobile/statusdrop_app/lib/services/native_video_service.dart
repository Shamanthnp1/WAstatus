import 'dart:async';

import 'package:flutter/services.dart';

import '../models/native_video_event.dart';
import '../models/photo_music.dart';
import '../models/processed_clip.dart';
import '../models/quality_profile.dart';
import '../models/video_source.dart';

class NativeVideoService {
  NativeVideoService({MethodChannel? methods, EventChannel? events})
    : _methods = methods ?? const MethodChannel(_methodChannelName),
      _events = events ?? const EventChannel(_eventChannelName);

  static const _methodChannelName = 'com.wastatusvideo.statusdrop/video';
  static const _eventChannelName = 'com.wastatusvideo.statusdrop/video_events';

  final MethodChannel _methods;
  final EventChannel _events;

  Stream<NativeVideoEvent>? _eventStream;

  Stream<NativeVideoEvent> get events => _eventStream ??= _events
      .receiveBroadcastStream()
      .map(
        (event) =>
            NativeVideoEvent.fromMap(Map<Object?, Object?>.from(event as Map)),
      )
      .asBroadcastStream();

  Future<List<VideoSource>> pickVideos({int maxFiles = 3}) =>
      _pick('pickVideos', maxFiles);

  /// Photos become 5-second video clips (profile photo5).
  Future<List<VideoSource>> pickPhotos({int maxFiles = 10}) =>
      _pick('pickPhotos', maxFiles);

  Future<List<VideoSource>> _pick(String method, int maxFiles) async {
    final result = await _methods.invokeListMethod<Object?>(method, {
      'maxFiles': maxFiles,
    });
    return (result ?? const [])
        .map(
          (item) =>
              VideoSource.fromMap(Map<Object?, Object?>.from(item! as Map)),
        )
        .toList(growable: false);
  }

  Future<void> startProcessing({
    required List<VideoSource> videos,
    required QualityProfile profile,
  }) => _methods.invokeMethod<void>('startProcessing', {
    'videos': videos.map((video) => video.toMap()).toList(growable: false),
    'profile': profile.id,
  });

  Future<List<ProcessedClip>> getProcessedClips() async {
    final result = await _methods.invokeListMethod<Object?>(
      'getProcessedClips',
    );
    return (result ?? const [])
        .map(
          (item) =>
              ProcessedClip.fromMap(Map<Object?, Object?>.from(item! as Map)),
        )
        .toList(growable: false);
  }

  Future<void> cancelProcessing() =>
      _methods.invokeMethod<void>('cancelProcessing');

  Future<void> clearProcessedClips() =>
      _methods.invokeMethod<void>('clearProcessedClips');

  Future<void> deleteCachedFile(String path) =>
      _methods.invokeMethod<void>('deleteCachedFile', {'path': path});

  Future<void> openExternalUrl(Uri uri) =>
      _methods.invokeMethod<void>('openExternalUrl', {'url': uri.toString()});

  /// Small app state as JSON (for example, rating-prompt progress).
  Future<String?> getAppState() => _methods.invokeMethod<String>('getAppState');

  Future<void> setAppState(String json) =>
      _methods.invokeMethod<void>('setAppState', {'json': json});

  Future<void> clearCache() => _methods.invokeMethod<void>('clearCache');

  /// Opens the phone's file picker for a song. Null if the user backs out.
  Future<PhotoMusic?> pickAudio() async {
    final result = await _methods.invokeMapMethod<Object?, Object?>(
      'pickAudio',
    );
    return result == null ? null : PhotoMusic.fromPicked(result);
  }

  /// Loudness of the song, [AudioWaveform.levelsPerSecond] levels a second.
  Future<AudioWaveform> audioWaveform(String path) async {
    final result = await _methods.invokeMapMethod<Object?, Object?>(
      'audioWaveform',
      {'path': path},
    );
    return AudioWaveform(
      levelsPerSecond: (result!['levelsPerSecond']! as num).toInt(),
      levels: [
        for (final level in result['levels']! as List)
          (level as num).toDouble(),
      ],
    );
  }

  Future<void> audioLoad(String path) =>
      _methods.invokeMethod<void>('audioLoad', {'path': path});

  Future<void> audioPlay(double seconds) => _methods.invokeMethod<void>(
    'audioPlay',
    {'ms': (seconds * 1000).round()},
  );

  Future<void> audioPause() => _methods.invokeMethod<void>('audioPause');

  Future<void> audioSeek(double seconds) => _methods.invokeMethod<void>(
    'audioSeek',
    {'ms': (seconds * 1000).round()},
  );

  /// Playback position in seconds, or null when not playing.
  Future<double?> audioPosition() async {
    final ms = await _methods.invokeMethod<int>('audioPosition');
    return ms == null || ms < 0 ? null : ms / 1000;
  }

  Future<void> audioRelease() => _methods.invokeMethod<void>('audioRelease');
}

class AudioWaveform {
  const AudioWaveform({required this.levelsPerSecond, required this.levels});

  final int levelsPerSecond;

  /// 0..1 each.
  final List<double> levels;
}
