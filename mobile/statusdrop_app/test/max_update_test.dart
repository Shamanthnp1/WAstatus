import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:statusdrop/edition.dart';
import 'package:statusdrop/services/max_update_service.dart';
import 'package:statusdrop/widgets/max_update_gate.dart';

const _sha = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const _url =
    'https://github.com/Shamanthnp1/WAstatus/releases/download/v1.3.0/StatusDrop-MAX.apk';

Map<String, Object?> _json({
  String latest = '1.3.0',
  String minimum = '1.2.0',
  String url = _url,
  String sha256 = _sha,
}) => {
  'latest': latest,
  'minimum': minimum,
  'url': url,
  'sha256': sha256,
  'sizeBytes': 115343360,
  'notes': 'Faster sending.',
};

MaxRelease _release({String latest = '1.3.0', String minimum = '1.2.0'}) =>
    MaxRelease.tryParse(_json(latest: latest, minimum: minimum))!;

class _FakeUpdater implements MaxUpdater {
  _FakeUpdater(
    this.release, {
    this.allowed = true,
    this.failDownload = false,
    this.laterValue,
  });

  MaxRelease? release;
  bool allowed;
  bool failDownload;
  (String, DateTime)? laterValue;
  Completer<void>? downloadGate;
  int checks = 0;
  int downloads = 0;
  int installs = 0;
  int settingsOpened = 0;
  int clears = 0;

  @override
  Future<MaxRelease?> fetchRelease() async {
    checks += 1;
    return release;
  }

  @override
  Future<String> download(
    MaxRelease release, {
    void Function(int received, int total)? onProgress,
  }) async {
    downloads += 1;
    onProgress?.call(50 * 1024 * 1024, 110 * 1024 * 1024);
    await downloadGate?.future;
    if (failDownload) {
      throw const MaxUpdateException(
        'The downloaded update didn\'t match. Try again.',
      );
    }
    return '/cache/update/StatusDrop-MAX.apk';
  }

  @override
  Future<bool> canInstall() async => allowed;

  @override
  Future<void> openInstallSettings() async => settingsOpened += 1;

  @override
  Future<void> install(String path) async => installs += 1;

  @override
  Future<(String, DateTime)?> later() async => laterValue;

  @override
  Future<void> setLater(String version, DateTime until) async =>
      laterValue = (version, until);

  @override
  Future<void> clear() async => clears += 1;
}

Widget _app(_FakeUpdater updater, {String current = '1.2.0'}) => MaterialApp(
  builder: (context, child) => MaxUpdateGate(
    updater: updater,
    currentVersion: current,
    openWebsite: () async {},
    child: child!,
  ),
  home: const Scaffold(body: Text('home')),
);

void main() {
  group('versions', () {
    test('compares number by number', () {
      expect(compareVersions('1.2.0', '1.2.0'), 0);
      expect(compareVersions('1.2', '1.2.0'), 0);
      expect(compareVersions('1.10.0', '1.9.9'), greaterThan(0));
      expect(compareVersions('1.1.0', '1.2.0'), lessThan(0));
      expect(compareVersions('2.0.0', '1.99.99'), greaterThan(0));
    });

    test('says what this version needs', () {
      final release = _release(latest: '1.3.0', minimum: '1.2.1');
      expect(release.needFor('1.2.0'), MaxUpdateNeed.required);
      expect(release.needFor('1.2.1'), MaxUpdateNeed.optional);
      expect(release.needFor('1.3.0'), MaxUpdateNeed.none);
      expect(release.needFor('1.4.0'), MaxUpdateNeed.none);
      expect(release.needFor('not a version'), MaxUpdateNeed.none);
    });
  });

  group('version file', () {
    test('reads a valid file', () {
      final release = MaxRelease.tryParse(_json())!;
      expect(release.latest, '1.3.0');
      expect(release.minimum, '1.2.0');
      expect(release.url, _url);
      expect(release.sizeBytes, 115343360);
      expect(release.notes, 'Faster sending.');
    });

    test('refuses downloads from anywhere but GitHub releases', () {
      for (final url in [
        'https://example.com/StatusDrop-MAX.apk',
        'http://github.com/Shamanthnp1/WAstatus/releases/download/v1/a.apk',
        'https://github.com/someone/WAstatus/releases/download/v1/a.apk',
        'https://github.com/Shamanthnp1/WAstatus/archive/main.zip',
      ]) {
        expect(MaxRelease.tryParse(_json(url: url)), isNull, reason: url);
      }
    });

    test('refuses a bad checksum, bad versions or a minimum above latest', () {
      expect(MaxRelease.tryParse(_json(sha256: 'abc')), isNull);
      expect(MaxRelease.tryParse(_json(sha256: _sha.toUpperCase())), isNull);
      expect(MaxRelease.tryParse(_json(latest: 'v1.3')), isNull);
      expect(MaxRelease.tryParse(_json(minimum: '1.4.0')), isNull);
      expect(MaxRelease.tryParse('not a map'), isNull);
      expect(MaxRelease.tryParse({'latest': '1.3.0'}), isNull);
    });

    test('the service reads the file and gives up quietly offline', () async {
      final ok = MaxUpdateService(fetchText: (_) async => jsonEncode(_json()));
      expect((await ok.fetchRelease())?.latest, '1.3.0');

      final offline = MaxUpdateService(
        fetchText: (_) async => throw Exception('offline'),
      );
      expect(await offline.fetchRelease(), isNull);

      final garbage = MaxUpdateService(fetchText: (_) async => '<html>');
      expect(await garbage.fetchRelease(), isNull);
    });

    test('the service passes download errors on with their message', () async {
      TestWidgetsFlutterBinding.ensureInitialized();
      const channel = MethodChannel('test/max_update');
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(channel, (call) async {
            if (call.method == 'download') {
              expect(call.arguments, {'url': _url, 'sha256': _sha});
              throw PlatformException(
                code: 'DOWNLOAD_FAILED',
                message: 'The downloaded update didn\'t match. Try again.',
              );
            }
            return null;
          });
      addTearDown(
        () => TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
            .setMockMethodCallHandler(channel, null),
      );
      final service = MaxUpdateService(channel: channel);
      await expectLater(
        service.download(_release()),
        throwsA(
          isA<MaxUpdateException>().having(
            (error) => error.message,
            'message',
            contains('didn\'t match'),
          ),
        ),
      );
    });
  });

  group('MaxUpdateGate', () {
    setUp(() => Edition.current = Edition.max);
    tearDown(() => Edition.current = Edition.global);

    testWidgets('Play build: never checks', (tester) async {
      Edition.current = Edition.global;
      final updater = _FakeUpdater(_release(minimum: '1.3.0'));
      await tester.pumpWidget(_app(updater));
      await tester.pumpAndSettle();
      expect(updater.checks, 0);
      expect(find.text('Update StatusDrop MAX'), findsNothing);
    });

    testWidgets('up to date: opens, and an old download is deleted', (
      tester,
    ) async {
      final updater = _FakeUpdater(_release(latest: '1.2.0'));
      await tester.pumpWidget(_app(updater));
      await tester.pumpAndSettle();
      expect(find.text('home'), findsOneWidget);
      expect(find.text('Update StatusDrop MAX'), findsNothing);
      expect(updater.clears, 1);
    });

    testWidgets('website unreachable: opens', (tester) async {
      final updater = _FakeUpdater(null);
      await tester.pumpWidget(_app(updater));
      await tester.pumpAndSettle();
      expect(find.text('Update StatusDrop MAX'), findsNothing);
    });

    testWidgets('newer version: Later hides it for a day', (tester) async {
      final updater = _FakeUpdater(_release());
      await tester.pumpWidget(_app(updater));
      await tester.pumpAndSettle();
      expect(find.text('Update StatusDrop MAX'), findsOneWidget);
      expect(find.textContaining('1.3.0 is ready'), findsOneWidget);
      await tester.tap(find.text('Later'));
      await tester.pumpAndSettle();
      expect(find.text('Update StatusDrop MAX'), findsNothing);
      expect(updater.laterValue?.$1, '1.3.0');
      expect(
        updater.laterValue!.$2.difference(DateTime.now()).inHours,
        inInclusiveRange(23, 24),
      );
    });

    testWidgets('put off with Later: not asked again for that version', (
      tester,
    ) async {
      final updater = _FakeUpdater(
        _release(),
        laterValue: ('1.3.0', DateTime.now().add(const Duration(hours: 5))),
      );
      await tester.pumpWidget(_app(updater));
      await tester.pumpAndSettle();
      expect(find.text('Update StatusDrop MAX'), findsNothing);
    });

    testWidgets('a newer version than the one put off is shown', (
      tester,
    ) async {
      final updater = _FakeUpdater(
        _release(latest: '1.4.0'),
        laterValue: ('1.3.0', DateTime.now().add(const Duration(hours: 5))),
      );
      await tester.pumpWidget(_app(updater));
      await tester.pumpAndSettle();
      expect(find.text('Update StatusDrop MAX'), findsOneWidget);
    });

    testWidgets('below the minimum: no Later, app covered', (tester) async {
      final updater = _FakeUpdater(_release(minimum: '1.3.0'));
      await tester.pumpWidget(_app(updater));
      await tester.pumpAndSettle();
      expect(find.textContaining('no longer supported'), findsOneWidget);
      expect(find.text('Later'), findsNothing);
      expect(find.text('Download from wastatusvideo.com/max'), findsOneWidget);
      expect(find.text('home'), findsNothing);
    });

    testWidgets('Update downloads with progress and opens the installer', (
      tester,
    ) async {
      final updater = _FakeUpdater(_release(minimum: '1.3.0'))
        ..downloadGate = Completer<void>();
      await tester.pumpWidget(_app(updater));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Update now'));
      await tester.pump();
      expect(find.text('Downloading 50 of 110 MB'), findsOneWidget);
      expect(find.byType(LinearProgressIndicator), findsOneWidget);
      updater.downloadGate!.complete();
      await tester.pumpAndSettle();
      expect(updater.installs, 1);
      // Back without updating: the installer opens again from here.
      await tester.tap(find.text('Install update'));
      await tester.pumpAndSettle();
      expect(updater.installs, 2);
    });

    testWidgets('no install permission yet: asks for it, then installs', (
      tester,
    ) async {
      final updater = _FakeUpdater(_release(), allowed: false);
      await tester.pumpWidget(_app(updater));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Update now'));
      await tester.pumpAndSettle();
      expect(find.textContaining('Allow from this source'), findsOneWidget);
      await tester.tap(find.text('Allow'));
      await tester.pumpAndSettle();
      expect(updater.settingsOpened, 1);
      expect(updater.installs, 0);

      // The user switches it on in Settings and comes back.
      updater.allowed = true;
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.hidden);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.hidden);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pumpAndSettle();
      expect(updater.installs, 1);
      expect(find.text('Install update'), findsOneWidget);
    });

    testWidgets('a failed download can be tried again', (tester) async {
      final updater = _FakeUpdater(_release(), failDownload: true);
      await tester.pumpWidget(_app(updater));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Update now'));
      await tester.pumpAndSettle();
      expect(find.textContaining('didn\'t match'), findsOneWidget);
      expect(updater.installs, 0);
      updater.failDownload = false;
      await tester.tap(find.text('Try again'));
      await tester.pumpAndSettle();
      expect(updater.downloads, 2);
      expect(updater.installs, 1);
    });
  });
}
