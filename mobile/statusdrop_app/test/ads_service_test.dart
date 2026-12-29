import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:statusdrop/edition.dart';
import 'package:statusdrop/services/ads_service.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  const channel = MethodChannel('com.wastatusvideo.statusdrop/ads');
  final calls = <String>[];
  Map<String, Object?> reply = {};

  setUp(() {
    calls.clear();
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async {
          calls.add(call.method);
          return reply;
        });
  });

  tearDown(() {
    Edition.current = Edition.global;
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, null);
  });

  test('the Play build never calls the ads channel', () async {
    Edition.current = Edition.global;
    final ads = AdsService();
    expect((await ads.status()).configured, isFalse);
    final (outcome, _) = await ads.showRewarded();
    expect(outcome, AdOutcome.unavailable);
    expect(calls, isEmpty);
  });

  test(
    'MAX: a completed ad gives a pass until the time the phone saved',
    () async {
      Edition.current = Edition.max;
      final until = DateTime.now().add(const Duration(hours: 24));
      reply = {
        'configured': true,
        'passUntilMs': until.millisecondsSinceEpoch,
        'consentAsked': true,
        'outcome': 'completed',
      };
      final (outcome, status) = await AdsService().showRewarded();
      expect(outcome, AdOutcome.completed);
      expect(status.passActiveAt(DateTime.now()), isTrue);
      expect(
        status.passActiveAt(until.add(const Duration(minutes: 1))),
        isFalse,
      );
    },
  );

  test('MAX: skipped and failed ads', () async {
    Edition.current = Edition.max;
    reply = {'configured': true, 'outcome': 'skipped'};
    expect((await AdsService().showRewarded()).$1, AdOutcome.skipped);
    reply = {'configured': true, 'outcome': 'unavailable'};
    expect((await AdsService().showRewarded()).$1, AdOutcome.unavailable);
  });

  test('MAX: a broken channel means "no ad", never an error', () async {
    Edition.current = Edition.max;
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (_) async {
          throw PlatformException(code: 'X');
        });
    expect((await AdsService().showRewarded()).$1, AdOutcome.unavailable);
    expect((await AdsService().status()).configured, isFalse);
  });
}
