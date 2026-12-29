import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

/// Where MAX learns about new versions. Published with the website.
final Uri maxVersionFile = Uri.parse(
  'https://wastatusvideo.com/max-version.json',
);

/// Updates are downloaded only from this repo's GitHub releases.
const maxReleasePrefix =
    'https://github.com/Shamanthnp1/WAstatus/releases/download/';

/// Debug builds only: a version file on a test server on the computer
/// (`adb reverse`), for example
/// `--dart-define=MAX_VERSION_URL=http://127.0.0.1:8765/max-version.json`.
const _debugVersionUrl = String.fromEnvironment('MAX_VERSION_URL');
const _debugHost = 'http://127.0.0.1:';

bool _allowedUrl(String url) =>
    url.startsWith(maxReleasePrefix) ||
    (kDebugMode && url.startsWith(_debugHost));

final _versionPattern = RegExp(r'^\d+(\.\d+){0,3}$');
final _sha256Pattern = RegExp(r'^[0-9a-f]{64}$');

/// Compares "1.2.0"-style versions number by number ("1.10" > "1.9").
int compareVersions(String a, String b) {
  final left = a.split('.').map(int.parse).toList();
  final right = b.split('.').map(int.parse).toList();
  for (var i = 0; i < 4; i++) {
    final l = i < left.length ? left[i] : 0;
    final r = i < right.length ? right[i] : 0;
    if (l != r) return l.compareTo(r);
  }
  return 0;
}

enum MaxUpdateNeed {
  /// This is the newest version.
  none,

  /// A newer version: the user may update now or later.
  optional,

  /// This version is below the minimum: the app can't be used until updated.
  required,
}

/// The newest MAX, as described by [maxVersionFile].
class MaxRelease {
  const MaxRelease({
    required this.latest,
    required this.minimum,
    required this.url,
    required this.sha256,
    this.sizeBytes = 0,
    this.notes = '',
  });

  /// Null when anything is missing or not as expected: then nobody is asked
  /// to update.
  static MaxRelease? tryParse(Object? json) {
    if (json is! Map) return null;
    final latest = json['latest'];
    final minimum = json['minimum'];
    final url = json['url'];
    final sha256 = json['sha256'];
    if (latest is! String || !_versionPattern.hasMatch(latest)) return null;
    if (minimum is! String || !_versionPattern.hasMatch(minimum)) return null;
    if (compareVersions(minimum, latest) > 0) return null;
    if (url is! String || !_allowedUrl(url)) return null;
    if (sha256 is! String || !_sha256Pattern.hasMatch(sha256)) return null;
    final size = json['sizeBytes'];
    final notes = json['notes'];
    return MaxRelease(
      latest: latest,
      minimum: minimum,
      url: url,
      sha256: sha256,
      sizeBytes: size is num && size > 0 ? size.toInt() : 0,
      notes: notes is String ? notes.trim() : '',
    );
  }

  final String latest;
  final String minimum;
  final String url;
  final String sha256;
  final int sizeBytes;
  final String notes;

  MaxUpdateNeed needFor(String current) {
    if (!_versionPattern.hasMatch(current)) return MaxUpdateNeed.none;
    if (compareVersions(current, minimum) < 0) return MaxUpdateNeed.required;
    if (compareVersions(current, latest) < 0) return MaxUpdateNeed.optional;
    return MaxUpdateNeed.none;
  }
}

/// A step of the update that failed, with a message for the user.
class MaxUpdateException implements Exception {
  const MaxUpdateException(this.message);

  final String message;

  @override
  String toString() => message;
}

/// Checks, downloads and installs MAX updates. Replaced by a fake in tests.
abstract class MaxUpdater {
  /// Null if the version file can't be read (offline, website down).
  Future<MaxRelease?> fetchRelease();

  /// Downloads and checks the APK. Returns its path on the phone.
  Future<String> download(
    MaxRelease release, {
    void Function(int received, int total)? onProgress,
  });

  /// Whether Android lets MAX install updates (asked once per phone).
  Future<bool> canInstall();

  Future<void> openInstallSettings();

  /// Opens Android's installer. Android then asks "Update this app?".
  Future<void> install(String path);

  /// The version the user put off with "Later", and until when.
  Future<(String, DateTime)?> later();

  Future<void> setLater(String version, DateTime until);

  /// Deletes a downloaded APK that is no longer needed.
  Future<void> clear();
}

class MaxUpdateService implements MaxUpdater {
  MaxUpdateService({
    MethodChannel? channel,
    Future<String> Function(Uri url)? fetchText,
  }) : _channel = channel ?? const MethodChannel(_name),
       _fetchText = fetchText ?? _httpGet;

  static const _name = 'com.wastatusvideo.statusdrop/max_update';
  final MethodChannel _channel;
  final Future<String> Function(Uri url) _fetchText;

  static Uri get _versionUrl =>
      kDebugMode && _debugVersionUrl.startsWith(_debugHost)
      ? Uri.parse(_debugVersionUrl)
      : maxVersionFile;

  static Future<String> _httpGet(Uri url) async {
    final client = HttpClient()
      ..connectionTimeout = const Duration(seconds: 10);
    try {
      final request = await client.getUrl(url);
      request.headers.set(HttpHeaders.cacheControlHeader, 'no-cache');
      final response = await request.close().timeout(
        const Duration(seconds: 15),
      );
      if (response.statusCode != HttpStatus.ok) {
        await response.drain<void>();
        throw HttpException('HTTP ${response.statusCode}', uri: url);
      }
      return await response
          .transform(utf8.decoder)
          .join()
          .timeout(const Duration(seconds: 15));
    } finally {
      client.close(force: true);
    }
  }

  @override
  Future<MaxRelease?> fetchRelease() async {
    try {
      final text = await _fetchText(_versionUrl);
      if (text.length > 64 * 1024) return null;
      return MaxRelease.tryParse(jsonDecode(text));
    } catch (_) {
      return null;
    }
  }

  @override
  Future<String> download(
    MaxRelease release, {
    void Function(int received, int total)? onProgress,
  }) async {
    Timer? timer;
    if (onProgress != null) {
      timer = Timer.periodic(const Duration(milliseconds: 300), (_) async {
        try {
          final map = await _channel.invokeMapMethod<String, Object?>(
            'progress',
          );
          onProgress(
            (map?['received'] as num?)?.toInt() ?? 0,
            (map?['total'] as num?)?.toInt() ?? 0,
          );
        } catch (_) {
          // Only the progress bar misses a step.
        }
      });
    }
    try {
      final path = await _channel.invokeMethod<String>('download', {
        'url': release.url,
        'sha256': release.sha256,
      });
      if (path == null || path.isEmpty) {
        throw const MaxUpdateException(
          'The update couldn\'t be downloaded. Try again.',
        );
      }
      return path;
    } on PlatformException catch (error) {
      throw MaxUpdateException(
        error.message ?? 'The update couldn\'t be downloaded. Try again.',
      );
    } finally {
      timer?.cancel();
    }
  }

  @override
  Future<bool> canInstall() async {
    try {
      return await _channel.invokeMethod<bool>('canInstall') ?? false;
    } catch (_) {
      return false;
    }
  }

  @override
  Future<void> openInstallSettings() async {
    try {
      await _channel.invokeMethod<void>('openInstallSettings');
    } on PlatformException catch (error) {
      throw MaxUpdateException(
        error.message ??
            'Open Settings > Apps > StatusDrop MAX > Install unknown apps.',
      );
    }
  }

  @override
  Future<void> install(String path) async {
    try {
      await _channel.invokeMethod<void>('install', {'path': path});
    } on PlatformException catch (error) {
      throw MaxUpdateException(
        error.message ?? 'Android\'s installer couldn\'t be opened.',
      );
    }
  }

  @override
  Future<(String, DateTime)?> later() async {
    try {
      final map = await _channel.invokeMapMethod<String, Object?>('getLater');
      final version = map?['version'];
      final until = (map?['untilMs'] as num?)?.toInt() ?? 0;
      if (version is! String || version.isEmpty || until <= 0) return null;
      return (version, DateTime.fromMillisecondsSinceEpoch(until));
    } catch (_) {
      return null;
    }
  }

  @override
  Future<void> setLater(String version, DateTime until) async {
    try {
      await _channel.invokeMethod<void>('setLater', {
        'version': version,
        'untilMs': until.millisecondsSinceEpoch,
      });
    } catch (_) {
      // Asked again next time the app opens.
    }
  }

  @override
  Future<void> clear() async {
    try {
      await _channel.invokeMethod<void>('clear');
    } catch (_) {
      // The file stays in the cache; Android may clear it.
    }
  }
}
